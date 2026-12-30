// Builds dist/calendar.ics: one RFC 5545 VCALENDAR of every event in the
// hub, so anyone can subscribe in Google, Apple or Outlook. Standard library
// only.
//
// The output follows the spec closely:
//   CRLF line endings, lines folded at 75 octets (RFC 5545 section 3.1)
//   TEXT escaping for commas, semicolons, backslashes and newlines (3.3.11)
//   UTC DATE-TIME stamps with the trailing Z
//   REFRESH-INTERVAL;VALUE=DURATION:PT6H so clients poll every 6 hours,
//   matching the sync workflow's cron

const PRODID = "-//Colorado Startups//Eventus Calendar//EN";
const CALNAME = "Colorado Startups Events";

const REGION_CALNAME = {
  "photon-mountain": "Photon Mountain Startup Events",
  "fluxon-ridge": "Fluxon Ridge Startup Events",
  "plasma-prairie": "Plasma Prairie Startup Events",
  "neuron-basin": "Neuron Basin Startup Events",
  "graviton-upland": "Graviton Upland Startup Events",
  "therma-mesa": "Therma Mesa Startup Events",
  "zeolite-plateau": "Zeolite Plateau Startup Events",
};

export function regionCalName(regionId) {
  return REGION_CALNAME[regionId] ?? CALNAME;
}

/** Escapes a TEXT value per RFC 5545 section 3.3.11. */
export function escapeText(text) {
  return String(text ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

/** Folds one content line to 75-octet lines: the fold is CRLF plus one space. */
export function foldLine(line) {
  const utf8 = new TextEncoder();
  if (utf8.encode(line).length <= 75) return line;
  const out = [];
  let current = "";
  let width = 0;
  const limit = 75;
  for (const ch of line) {
    const len = utf8.encode(ch).length;
    // The first line may use 75 octets; continuation lines start with a
    // space, so they may add 74.
    const cap = out.length === 0 ? limit : limit - 1;
    if (width + len > cap) {
      out.push(current);
      current = "";
      width = 0;
    }
    current += ch;
    width += len;
  }
  out.push(current);
  return out.join("\r\n ");
}

/** "2026-11-03T08:00:00-07:00" (or a date) as the UTC stamp "20261103T150000Z"; null when unreadable. */
export function utcStamp(value) {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/** A stable UID for an event: its id when safe, else a hash of title and start. */
function uidOf(event) {
  const base = String(event.id || `${event.title}#${event.start}`);
  const safe = base.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 180);
  return `${safe}@eventus.coloradostartups.org`;
}

/**
 * The event URL as a raw URI for the URL property, or "" when it is not a
 * clean http(s) URI. RFC 5545 section 3.3.13 types URL as a URI value, not
 * TEXT: commas and semicolons must not be backslash-escaped, and a value
 * with raw control characters or a non-http(s) scheme is dropped rather
 * than written.
 */
export function validUrl(url) {
  const text = String(url ?? "").trim();
  if (!text || text.length > 500) return "";
  if (/[\u0000-\u0020]/.test(text)) return ""; // control characters and spaces
  let u;
  try {
    u = new URL(text);
  } catch {
    return "";
  }
  if (!/^https?:$/.test(u.protocol)) return "";
  return u.toString();
}

/** One VEVENT for an event, as unfolded content lines. */
function veventLines(event, now) {
  const lines = ["BEGIN:VEVENT", `UID:${uidOf(event)}`];
  const dtstart = utcStamp(event.start);
  if (!dtstart) return [];
  lines.push(`DTSTAMP:${now}`);
  if (event.allDay && /^\d{4}-\d{2}-\d{2}$/.test(event.start)) {
    lines.push(`DTSTART;VALUE=DATE:${event.start.replace(/-/g, "")}`);
    if (event.end && /^\d{4}-\d{2}-\d{2}$/.test(event.end)) {
      // An all-day event's DTEND is exclusive: the day after its last day.
      const endMs = Date.parse(event.end) + 86_400_000;
      lines.push(`DTEND;VALUE=DATE:${new Date(endMs).toISOString().slice(0, 10).replace(/-/g, "")}`);
    }
  } else {
    lines.push(`DTSTART:${dtstart}`);
    // An end at or before the start is no end at all: the event is
    // instantaneous (RFC 5545 section 3.6.1), so DTEND stays out.
    const dtend = utcStamp(event.end);
    const endMs = Date.parse(event.end ?? "");
    if (dtend && !Number.isNaN(endMs) && endMs > Date.parse(event.start)) lines.push(`DTEND:${dtend}`);
  }
  lines.push(`SUMMARY:${escapeText(event.title)}`);
  if (event.location) lines.push(`LOCATION:${escapeText(event.location)}`);
  if (
    typeof event.lat === "number" &&
    Number.isFinite(event.lat) &&
    Math.abs(event.lat) <= 90 &&
    typeof event.lon === "number" &&
    Number.isFinite(event.lon) &&
    Math.abs(event.lon) <= 180
  ) {
    lines.push(`GEO:${event.lat};${event.lon}`);
  }
  const url = validUrl(event.url);
  if (url) lines.push(`URL:${url}`);
  const description = descriptionOf(event);
  if (description) lines.push(`DESCRIPTION:${escapeText(description)}`);
  if (event.category) lines.push(`CATEGORIES:${escapeText(event.category)}`);
  lines.push("END:VEVENT");
  return lines;
}

/** The description subscribers see: organizer, source and region, then the text. */
function descriptionOf(event) {
  const bits = [];
  if (event.organizer) bits.push(`Organizer: ${event.organizer}`);
  if (event.source_name) bits.push(`Source: ${event.source_name}`);
  const body = String(event.description ?? "").trim().slice(0, 1500);
  if (body) bits.push(body);
  return bits.join("\n\n");
}

const DENVER_VTIMEZONE = [
  "BEGIN:VTIMEZONE",
  "TZID:America/Denver",
  "BEGIN:DAYLIGHT",
  "TZOFFSETFROM:-0700",
  "TZOFFSETTO:-0600",
  "TZNAME:MDT",
  "DTSTART:19700308T020000",
  "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
  "END:DAYLIGHT",
  "BEGIN:STANDARD",
  "TZOFFSETFROM:-0600",
  "TZOFFSETTO:-0700",
  "TZNAME:MST",
  "DTSTART:19701101T020000",
  "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
  "END:STANDARD",
  "END:VTIMEZONE",
];

/**
 * The calendar text for a list of events.
 * @param {object[]} events events with title, start, end, location, url
 * @param {{ now?: Date, calName?: string }} opts a fixed DTSTAMP for deterministic output
 */
export function buildIcs(events, { now = new Date(), calName = CALNAME } = {}) {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const head = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${PRODID}`,
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeText(calName)}`,
    "X-WR-TIMEZONE:America/Denver",
    "REFRESH-INTERVAL;VALUE=DURATION:PT6H",
    "X-PUBLISHED-TTL:PT6H",
  ];
  const body = events.flatMap((e) => veventLines(e, stamp));
  // RFC 5545 section 3.4 requires at least one component inside VCALENDAR.
  const components = body.length > 0 ? body : DENVER_VTIMEZONE;
  const lines = [...head, ...components, "END:VCALENDAR"];
  return lines.map(foldLine).join("\r\n") + "\r\n";
}
