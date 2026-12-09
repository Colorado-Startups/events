// The deduplicator: the same meetup often appears in a Meetup feed, a Luma
// page and the community Google Calendar at once. Two events are the same
// when their normalized titles match, their start times are within 30
// minutes of each other, and they agree on a city or a URL. The survivor
// keeps the richest fields and lists every source it came from.

const HALF_HOUR = 30 * 60 * 1000;

/** Title normalized for comparison: lowercase, punctuation out, whitespace collapsed. */
export function normalizeTitle(title) {
  return String(title ?? "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Colorado city and town names, longest first so "colorado springs" beats nothing shorter. */
const CITIES = [
  "colorado springs",
  "greenwood village",
  "fort collins",
  "castle rock",
  "grand junction",
  "wheat ridge",
  "highlands ranch",
  "commerce city",
  "estes park",
  "steamboat springs",
  "manitou springs",
  "denver",
  "boulder",
  "golden",
  "loveland",
  "longmont",
  "lafayette",
  "louisville",
  "broomfield",
  "westminster",
  "arvada",
  "aurora",
  "englewood",
  "littleton",
  "centennial",
  "durango",
  "pueblo",
  "greeley",
  "aspen",
  "breckenridge",
  "nederland",
  "erie",
  "superior",
  "lakewood",
  "thornton",
  "parker",
  "monument",
  "fountain",
  "windsor",
  "vail",
  "telluride",
];

/** The first Colorado city named in a location string, lowercased, or "". */
export function cityOf(location) {
  const text = String(location ?? "").toLowerCase();
  for (const city of CITIES) {
    if (new RegExp(`\\b${city.replace(/ /g, "\\s")}\\b`).test(text)) return city;
  }
  return "";
}

// The Colorado Startups region definitions: which cities belong to which
// region. A location naming one of these cities fixes the event's region;
// anything else falls back to the source's region.
const REGION_CITIES = {
  "photon-mountain": ["denver", "boulder", "golden", "arvada", "lakewood", "westminster", "broomfield", "englewood", "littleton"],
  "fusion-canyon": ["fort collins", "loveland", "windsor"],
  "space-peak": ["colorado springs", "fountain"],
};

/** The region a location string belongs to, or "" when no mapped city is named. */
export function regionOf(location) {
  const text = String(location ?? "").toLowerCase();
  for (const [region, cities] of Object.entries(REGION_CITIES)) {
    for (const city of cities) {
      if (new RegExp(`\\b${city.replace(/ /g, "\\s")}\\b`).test(text)) return region;
    }
  }
  return "";
}

/**
 * The canonical form of an event URL for comparison: lowercase host without
 * "www.", path without trailing slashes, query and fragment dropped. Two
 * events sharing it are linked to the very same page, which is strong
 * evidence in a way sharing a platform host (meetup.com alone) never is.
 */
export function canonicalUrl(url) {
  try {
    const u = new URL(String(url ?? ""));
    if (!/^https?:$/.test(u.protocol)) return "";
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const path = u.pathname.replace(/\/+$/, "").toLowerCase();
    return `${host}${path}`;
  } catch {
    return "";
  }
}

/** The start of an event as ms since the epoch, or null when unreadable. */
function startMsOf(event) {
  const ms = Date.parse(event.startUtc ?? event.start ?? "");
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Meetup cross-posts link the group page in one copy and the event page in
 * the other: "meetup.com/<group>" against "meetup.com/<group>/events/<id>".
 * The group page is the event page's own prefix, so it counts as positive
 * evidence; two different groups on Meetup never prefix this way.
 */
export function meetupGroupMatch(ua, ub) {
  for (const [short, long] of [
    [ua, ub],
    [ub, ua],
  ]) {
    if (!short.startsWith("meetup.com/")) continue;
    const groupPath = short.slice("meetup.com".length);
    if (!/^\/[a-z0-9_-]+$/.test(groupPath)) continue; // a bare group root, nothing deeper
    if (long.startsWith(`${short}/events/`)) return true;
  }
  return false;
}

/**
 * True when two events are the same happening: matching normalized titles,
 * starts within 30 minutes, no conflicting cities, and positive evidence:
 * the same city named in both locations, or the same canonical event URL.
 * Title and time alone never merge: two unrelated online events can share a
 * generic title like "Founder Office Hours" by accident.
 */
export function sameEvent(a, b) {
  const ta = normalizeTitle(a.title);
  const tb = normalizeTitle(b.title);
  if (!ta || ta !== tb) return false;
  const ma = startMsOf(a);
  const mb = startMsOf(b);
  if (ma === null || mb === null || Math.abs(ma - mb) > HALF_HOUR) return false;
  const ca = cityOf(a.location);
  const cb = cityOf(b.location);
  // Both cities known and different: two different happenings.
  if (ca && cb && ca !== cb) return false;
  // Positive evidence, geography first.
  if (ca && cb && ca === cb) return true;
  // Positive evidence, the identical event page second. A shared platform
  // host (both urls on meetup.com) is not evidence at all.
  const ua = canonicalUrl(a.url);
  const ub = canonicalUrl(b.url);
  if (ua && ub && (ua === ub || meetupGroupMatch(ua, ub))) return true;
  return false;
}

/** Merges duplicate b into keeper a: fills gaps, keeps the richer text, records the extra source. */
function mergeInto(a, b) {
  for (const key of ["location", "url", "organizer", "category", "region", "description"]) {
    if (!a[key] && b[key]) a[key] = b[key];
  }
  if ((b.description ?? "").length > (a.description ?? "").length) a.description = b.description;
  if (!a.inPerson && b.inPerson) a.inPerson = true;
  const names = new Set([a.source_name, ...(a.merged_sources ?? []), b.source_name, ...(b.merged_sources ?? [])].filter(Boolean));
  if (names.size > 1) a.merged_sources = [...names].sort();
  return a;
}

/**
 * Dedupes a list of events in place-order, returning the merged list sorted
 * by start time. The first copy of an event is the keeper; later copies
 * merge into it.
 */
export function dedupe(events) {
  const kept = [];
  for (const event of events) {
    const match = kept.find((k) => sameEvent(k, event));
    if (match) mergeInto(match, event);
    else kept.push({ ...event });
  }
  kept.sort((a, b) => (startMsOf(a) ?? 0) - (startMsOf(b) ?? 0) || String(a.title).localeCompare(String(b.title)));
  return kept;
}
