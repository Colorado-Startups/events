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

// The locked Colorado Startups region definitions: which cities and places
// belong to which region. A location naming one of them fixes the event's
// region; anything else falls back to the source's region.
const REGION_CITIES = {
  "photon-mountain": ["boulder", "golden", "arvada", "denver"],
  "fluxon-ridge": ["colorado springs", "fountain"],
  "plasma-prairie": ["fort collins", "loveland", "windsor"],
  "neuron-basin": ["aurora"],
  "graviton-upland": ["centennial", "englewood", "lone tree"],
  "therma-mesa": ["durango", "cortez", "pagosa springs", "telluride"],
  "zeolite-plateau": ["grand junction", "fruita", "palisade"],
};

// Specific campuses, airports and regional phrases win before city names:
// DIA is in Denver, and the Fitzsimons and CU Anschutz campuses are in Aurora.
const REGION_PLACES = [
  ["neuron-basin", ["fitzsimons", "anschutz"]],
  ["graviton-upland", ["aurora airport", "denver international airport", "dia"]],
  ["therma-mesa", ["southwest colorado"]],
  ["zeolite-plateau", ["grand valley", "western slope"]],
];

function mentionsPlace(text, place) {
  return new RegExp(`\\b${place.replace(/ /g, "\\s")}\\b`).test(text);
}

/** The region a location string belongs to, or "" when no mapped place is named. */
export function regionOf(location) {
  const text = String(location ?? "").toLowerCase();
  for (const [region, places] of REGION_PLACES) {
    if (places.some((place) => mentionsPlace(text, place))) return region;
  }
  for (const [region, cities] of Object.entries(REGION_CITIES)) {
    if (cities.some((city) => mentionsPlace(text, city))) return region;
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

const isGeocoded = (e) => e?.placement === "inside" || e?.placement === "surrounding";

/** Merges duplicate b into keeper a: fills gaps, prefers verified geocoded placement, keeps the richer text, records the extra source. */
function mergeInto(a, b) {
  if (!isGeocoded(a) && isGeocoded(b)) {
    for (const key of ["region", "placement", "address", "geo_source"]) {
      if (b[key]) a[key] = b[key];
    }
    if (typeof b.lat === "number" && typeof b.lon === "number") {
      a.lat = b.lat;
      a.lon = b.lon;
    }
    if (typeof b.distance_km === "number") a.distance_km = b.distance_km;
  }
  for (const key of ["location", "url", "organizer", "category", "region", "description", "address", "geo_source", "placement"]) {
    if (!a[key] && b[key]) a[key] = b[key];
  }
  if ((a.lat === undefined || a.lon === undefined) && typeof b.lat === "number" && typeof b.lon === "number") {
    a.lat = b.lat;
    a.lon = b.lon;
  }
  if (a.distance_km === undefined && typeof b.distance_km === "number") {
    a.distance_km = b.distance_km;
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
