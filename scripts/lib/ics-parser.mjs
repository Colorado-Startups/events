// A small iCalendar (RFC 5545) reader and occurrence expander for the
// Eventus pipeline: line unfolding, properties, VEVENTs, time zones and the
// recurrence rules the feeds use. Standard library only, so CI needs no
// package install. Ported from the Colorado Startups website's events
// scripts, which are proven against the live community calendar feed.
//
// Times are handled as "civil" milliseconds: the wall-clock time of an event,
// written as if it were UTC. Recurrence runs on civil time, so a 6 PM weekly
// meetup stays at 6 PM across a daylight saving change, the way RFC 5545
// section 3.3.10 asks. Each instance is then turned into a real instant with
// the event's own time zone.
//
// Time zones come from the IANA data in Node's Intl, not from the feed's
// VTIMEZONE blocks. A TZID Intl does not know falls back to the calendar's
// own zone, and the read notes it.

const DAY = 86_400_000;
const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const SUPPORTED_RULE_PARTS = new Set(["FREQ", "INTERVAL", "COUNT", "UNTIL", "BYDAY", "BYMONTHDAY", "BYMONTH", "WKST"]);

/** The feed could not be read as a calendar. */
export class IcsError extends Error {}

// --------------------------------------------------------------------------
// Lines and properties

/** Joins folded lines (a line break followed by one space or tab). */
export function unfold(text) {
  return String(text).replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "");
}

/**
 * Reads one content line: NAME;PARAM=value;PARAM="quoted":VALUE.
 * Returns null for a line that does not parse.
 */
export function parseLine(line) {
  const head = /^[A-Za-z0-9-]+/.exec(line);
  if (!head) return null;
  const name = head[0].toUpperCase();
  const params = {};
  let i = head[0].length;
  while (line[i] === ";") {
    const eq = line.indexOf("=", i + 1);
    if (eq < 0) return null;
    const read = readParamValue(line, eq + 1);
    if (!read) return null;
    params[line.slice(i + 1, eq).toUpperCase()] = read.value;
    i = read.end;
  }
  if (line[i] !== ":") return null;
  return { name, params, value: line.slice(i + 1) };
}

/** One parameter value from index i: quoted parts and comma lists, up to the next ; or :. Null for an unclosed quote. */
function readParamValue(line, i) {
  let value = "";
  for (;;) {
    if (line[i] === '"') {
      const close = line.indexOf('"', i + 1);
      if (close < 0) return null;
      value += line.slice(i + 1, close);
      i = close + 1;
    } else {
      while (i < line.length && line[i] !== ";" && line[i] !== ":" && line[i] !== ",") value += line[i++];
    }
    if (line[i] !== ",") return { value, end: i };
    value += ",";
    i++;
  }
}

/** Undoes TEXT escaping: \n, \N, \, \; and \\. */
export function unescapeText(value) {
  return String(value).replace(/\\([\\;,nN])/g, (_, c) => (c === "n" || c === "N" ? "\n" : c));
}

/**
 * Splits a feed into the calendar's own properties and its VEVENTs. Only
 * properties that sit directly in a VEVENT are kept, so a VALARM's
 * DESCRIPTION never replaces the event's.
 * @returns {{ props: Record<string, object[]>, events: Record<string, object[]>[] }}
 */
export function parseCalendar(text) {
  const state = { stack: [], props: {}, events: [], current: null, sawCalendar: false };
  for (const raw of unfold(text).split("\n")) {
    const line = raw.trim() ? parseLine(raw) : null;
    if (!line) continue;
    if (line.name === "BEGIN") beginComponent(state, line.value);
    else if (line.name === "END") endComponent(state);
    else addProperty(state, line);
  }
  if (!state.sawCalendar) throw new IcsError("not an iCalendar feed (no BEGIN:VCALENDAR)");
  return { props: state.props, events: state.events };
}

/** BEGIN: VCALENDAR marks the feed; a VEVENT directly inside it starts an event. */
function beginComponent(state, value) {
  const kind = value.trim().toUpperCase();
  state.stack.push(kind);
  if (kind === "VCALENDAR") state.sawCalendar = true;
  if (kind === "VEVENT" && state.stack.length === 2 && state.stack[0] === "VCALENDAR") state.current = {};
}

/** END: closing a top-level VEVENT keeps it. */
function endComponent(state) {
  const kind = state.stack.pop();
  if (kind === "VEVENT" && state.current && state.stack.length === 1) {
    state.events.push(state.current);
    state.current = null;
  }
}

/** A property, filed under the event or the calendar it sits directly in; one inside a VALARM or VTIMEZONE is dropped. */
function addProperty(state, line) {
  const { stack } = state;
  const top = stack[stack.length - 1];
  if (top === "VEVENT" && state.current && stack.length === 2) (state.current[line.name] ??= []).push(line);
  else if (top === "VCALENDAR" && stack.length === 1) (state.props[line.name] ??= []).push(line);
}

/** The first value of a property, or undefined. */
export function first(event, name) {
  return event[name]?.[0];
}

/** A TEXT property, unescaped and trimmed, or "". */
export function textOf(event, name) {
  const p = first(event, name);
  return p ? unescapeText(p.value).trim() : "";
}

// --------------------------------------------------------------------------
// Time zones

const formatters = new Map();

/** True when Intl knows the zone. */
function isKnownZone(tz) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function formatterFor(tz) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(tz, f);
  }
  return f;
}

/** The wall-clock time in tz at a real instant, as civil ms. */
export function civilInZone(utcMs, tz) {
  if (tz === "UTC") return utcMs;
  const parts = {};
  for (const p of formatterFor(tz).formatToParts(new Date(utcMs))) parts[p.type] = p.value;
  return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
}

/** The real instant of a wall-clock time in tz. */
export function zonedToUtc(civilMs, tz) {
  if (tz === "UTC") return civilMs;
  let utc = civilMs - (civilInZone(civilMs, tz) - civilMs);
  // A second pass settles times near a daylight saving change.
  const again = civilMs - (civilInZone(utc, tz) - utc);
  if (again !== utc) utc = again;
  return utc;
}

/** UTC offset of tz at an instant, as "-06:00". */
export function offsetText(utcMs, tz) {
  const minutes = Math.round((civilInZone(utcMs, tz) - utcMs) / 60_000);
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

// --------------------------------------------------------------------------
// Dates and times

const DATE_TIME = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/;

/**
 * Reads a DATE or DATE-TIME value. Floating times take defaultTz.
 * @returns {{ civil: number, tz: string, allDay: boolean, utc: number, unknownZone?: string } | null}
 */
export function parseDateValue(value, params = {}, defaultTz) {
  const m = DATE_TIME.exec(String(value).trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  const allDay = params.VALUE === "DATE" || h === undefined;
  const [hh, mm, ss] = allDay ? [0, 0, 0] : [+h, +mi, +s];
  const civil = Date.UTC(+y, +mo - 1, +d, hh, mm, ss);
  if (Number.isNaN(civil)) return null;
  const { tz, unknownZone } = zoneOf(z, params.TZID, allDay, defaultTz);
  const out = { civil, tz, allDay, utc: zonedToUtc(civil, tz) };
  if (unknownZone) out.unknownZone = unknownZone;
  return out;
}

/** A value's zone: defaultTz for a date, UTC for a trailing Z, else its TZID when Intl knows it (an unknown one is reported). */
function zoneOf(z, tzid, allDay, defaultTz) {
  if (allDay) return { tz: defaultTz };
  if (z) return { tz: "UTC" };
  if (!tzid) return { tz: defaultTz };
  return isKnownZone(tzid) ? { tz: tzid } : { tz: defaultTz, unknownZone: tzid };
}

/** Reads every value of a multi-valued date property such as EXDATE. */
export function parseDateList(props = [], defaultTz) {
  const out = [];
  for (const p of props) {
    for (const v of p.value.split(",")) {
      const d = parseDateValue(v, p.params, defaultTz);
      if (d) out.push(d);
    }
  }
  return out;
}

/** Reads an RFC 5545 DURATION such as PT1H30M or P1D, in ms. Null if bad. */
export function parseDuration(value) {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(String(value).trim());
  if (!m || value.trim() === "P" || /T$/.test(value.trim())) return null;
  const [, sign, w, d, h, mi, s] = m;
  const ms = ((+w || 0) * 7 + (+d || 0)) * DAY + ((+h || 0) * 3600 + (+mi || 0) * 60 + (+s || 0)) * 1000;
  return sign === "-" ? -ms : ms;
}

// --------------------------------------------------------------------------
// Recurrence

/**
 * Reads an RRULE. `unsupported` lists the parts this reader cannot expand;
 * the caller skips such a series instead of guessing its dates.
 */
export function parseRrule(value) {
  const parts = ruleParts(value);
  const unsupported = Object.keys(parts).filter((k) => !SUPPORTED_RULE_PARTS.has(k));
  const freq = parts.FREQ;
  if (!FREQS.includes(freq)) unsupported.push(`FREQ=${freq ?? ""}`);
  const rule = {
    freq,
    interval: parts.INTERVAL ? Number(parts.INTERVAL) : 1,
    count: parts.COUNT ? Number(parts.COUNT) : undefined,
    until: parts.UNTIL,
    byday: parseByday(parts.BYDAY, unsupported),
    bymonthday: ints(parts.BYMONTHDAY),
    bymonth: ints(parts.BYMONTH),
    wkst: parts.WKST ? WEEKDAYS.indexOf(parts.WKST.toUpperCase()) : 1,
    unsupported,
  };
  unsupported.push(...ruleProblems(rule, parts));
  return rule;
}

const FREQS = ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"];
const ints = (text) => (text ? text.split(",").map((x) => Number(x.trim())) : []);

/** An RRULE's KEY=value pairs, keys upper-cased. */
function ruleParts(value) {
  const parts = {};
  for (const piece of String(value).split(";")) {
    const [k, v] = piece.split("=");
    if (k) parts[k.trim().toUpperCase()] = (v ?? "").trim();
  }
  return parts;
}

/** BYDAY as { n, wd }, n 0 for every such weekday. An item it cannot read goes in `unsupported`. */
function parseByday(text, unsupported) {
  const byday = [];
  for (const item of text ? text.split(",") : []) {
    const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(item.trim().toUpperCase());
    if (!m) unsupported.push(`BYDAY=${item}`);
    else byday.push({ n: m[1] ? Number(m[1]) : 0, wd: WEEKDAYS.indexOf(m[2]) });
  }
  return byday;
}

/** The rest of what this reader cannot expand, in the order the checks run. */
function ruleProblems({ freq, interval, count, byday, bymonthday, bymonth, wkst }, parts) {
  const checks = [
    [byday.some((b) => b.n !== 0) && !["MONTHLY", "YEARLY"].includes(freq), "BYDAY with an ordinal"],
    [freq === "YEARLY" && byday.length > 0 && !parts.BYMONTH, "YEARLY BYDAY without BYMONTH"],
    [bymonthday.some((x) => !Number.isInteger(x) || x === 0 || Math.abs(x) > 31), "BYMONTHDAY"],
    [bymonth.some((x) => !Number.isInteger(x) || x < 1 || x > 12), "BYMONTH"],
    [!Number.isInteger(interval) || interval < 1, "INTERVAL"],
    [count !== undefined && (!Number.isInteger(count) || count < 1), "COUNT"],
    [wkst < 0, "WKST"],
  ];
  return checks.filter(([bad]) => bad).map(([, name]) => name);
}

const daysInMonth = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();

/** Day of the month of the nth weekday wd (n < 0 counts from the end), or null. */
export function nthWeekday(y, m, wd, n) {
  const dim = daysInMonth(y, m);
  if (n > 0) {
    const firstWd = new Date(Date.UTC(y, m, 1)).getUTCDay();
    const day = 1 + ((wd - firstWd + 7) % 7) + (n - 1) * 7;
    return day <= dim ? day : null;
  }
  const lastWd = new Date(Date.UTC(y, m, dim)).getUTCDay();
  const day = dim - ((lastWd - wd + 7) % 7) + (n + 1) * 7;
  return day >= 1 ? day : null;
}

/** Candidate days (1-based) in one month for MONTHLY, or a BYMONTH month of YEARLY. */
function daysInPeriodMonth(rule, y, m, startDay) {
  const dim = daysInMonth(y, m);
  const monthDays = rule.bymonthday.map((d) => (d > 0 ? d : dim + d + 1)).filter((d) => d >= 1 && d <= dim);
  let days;
  if (rule.byday.length) {
    days = [];
    for (const { n, wd } of rule.byday) {
      if (n !== 0) {
        const d = nthWeekday(y, m, wd, n);
        if (d) days.push(d);
      } else {
        for (let d = 1; d <= dim; d++) if (new Date(Date.UTC(y, m, d)).getUTCDay() === wd) days.push(d);
      }
    }
    if (rule.bymonthday.length) days = days.filter((d) => monthDays.includes(d));
  } else if (rule.bymonthday.length) {
    days = monthDays;
  } else {
    days = startDay <= dim ? [startDay] : [];
  }
  return [...new Set(days)].sort((a, b) => a - b);
}

/**
 * Civil start times of a recurring series, in order, from DTSTART up to
 * horizonCivil. DTSTART always counts as the first instance (RFC 5545
 * section 3.8.5.3). untilUtc and the rule's COUNT end the series early.
 * @param {ReturnType<typeof parseRrule>} rule
 * @param {{ startCivil: number, horizonCivil: number, untilUtc?: number, toUtc: (civil: number) => number, maxPeriods?: number }} o
 */
export function expandRrule(rule, { startCivil, horizonCivil, untilUtc, toUtc, maxPeriods = 20_000 }) {
  const out = [];
  const start = new Date(startCivil);
  const timeOfDay = startCivil - Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate());
  const done = (civil) =>
    civil > horizonCivil || (untilUtc !== undefined && toUtc(civil) > untilUtc) || (rule.count !== undefined && out.length >= rule.count);
  const accept = (civil) => {
    if (civil < startCivil) return true;
    if (rule.bymonth.length && !rule.bymonth.includes(new Date(civil).getUTCMonth() + 1)) return true;
    if (done(civil)) return false;
    if (out[out.length - 1] !== civil) out.push(civil);
    return true;
  };
  if (!done(startCivil)) out.push(startCivil);

  const period = { start, startDayMs: startCivil - timeOfDay, horizonCivil };
  const daysOf = PERIOD_DAYS[rule.freq] ?? yearlyDays;
  for (let p = 0; p < maxPeriods; p++) {
    const days = daysOf(rule, p, period);
    if (days === null) return out;
    for (const day of days) if (!accept(day + timeOfDay)) return out;
  }
  throw new IcsError(`recurrence ran past ${maxPeriods} periods`);
}

// The candidate days (civil ms at midnight) of period p of a series, in
// order, or null once the period starts past the horizon. `start` is
// DTSTART as a Date, `startDayMs` its midnight.

/** DAILY: one day, kept when it passes BYDAY and BYMONTHDAY. */
function dailyDays(rule, p, { startDayMs, horizonCivil }) {
  const day = startDayMs + p * rule.interval * DAY;
  if (day > horizonCivil) return null;
  const at = new Date(day);
  const dom = at.getUTCDate();
  const dim = daysInMonth(at.getUTCFullYear(), at.getUTCMonth());
  const domOk = !rule.bymonthday.length || rule.bymonthday.some((d) => (d > 0 ? d : dim + d + 1) === dom);
  const wdOk = !rule.byday.length || rule.byday.some((b) => b.wd === at.getUTCDay());
  return wdOk && domOk ? [day] : [];
}

/** WEEKLY: each BYDAY weekday of the week, or DTSTART's. */
function weeklyDays(rule, p, { start, startDayMs, horizonCivil }) {
  const wd0 = start.getUTCDay();
  const weekStart = startDayMs - ((wd0 - rule.wkst + 7) % 7) * DAY + p * rule.interval * 7 * DAY;
  if (weekStart > horizonCivil) return null;
  const wds = rule.byday.length ? rule.byday.map((b) => b.wd) : [wd0];
  return wds.map((wd) => weekStart + ((wd - rule.wkst + 7) % 7) * DAY).sort((a, b) => a - b);
}

/** MONTHLY: the month's candidate days. */
function monthlyDays(rule, p, { start, horizonCivil }) {
  const y = start.getUTCFullYear() + Math.floor((start.getUTCMonth() + p * rule.interval) / 12);
  const m = (start.getUTCMonth() + p * rule.interval) % 12;
  if (Date.UTC(y, m, 1) > horizonCivil) return null;
  return daysInPeriodMonth(rule, y, m, start.getUTCDate()).map((d) => Date.UTC(y, m, d));
}

/** YEARLY: the candidate days of each BYMONTH month, or of DTSTART's month. */
function yearlyDays(rule, p, { start, horizonCivil }) {
  const y = start.getUTCFullYear() + p * rule.interval;
  if (Date.UTC(y, 0, 1) > horizonCivil) return null;
  const months = rule.bymonth.length ? [...rule.bymonth].sort((a, b) => a - b).map((x) => x - 1) : [start.getUTCMonth()];
  return months.flatMap((m) => daysInPeriodMonth(rule, y, m, start.getUTCDate()).map((d) => Date.UTC(y, m, d)));
}

const PERIOD_DAYS = { DAILY: dailyDays, WEEKLY: weeklyDays, MONTHLY: monthlyDays, YEARLY: yearlyDays };

// --------------------------------------------------------------------------
// Occurrences: turning VEVENTs into dated instances
// (ported from the website's events.mjs)

/**
 * Display text for a title or location: whitespace collapsed, and em dashes
 * and spaced en dashes (which the house rules ban) turned into commas.
 */
export function cleanText(text) {
  return String(text ?? "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ")
    .replace(/\s*\u2014\s*/g, ", ")
    .replace(/\s+\u2013\s+/g, ", ")
    .replace(/\s+/g, " ")
    .replace(/^[,\s]+|[,\s]+$/g, "");
}

const URL_ONLY = /^(?:https?:\/\/|www\.)\S+$/i;
export const VIRTUAL = /\b(?:virtual(?:ly)?|online|zoom|webinar|livestream(?:ed)?|live\s+stream|google\s+meet|(?:ms|microsoft)\s+teams)\b/i;
export const IN_PERSON = /\bin[\s-]?person\b|\bhybrid\b/i;
// A ZIP code, or ", CO" / ", Colorado" after a place: enough to give Google
// a postal address rather than a venue nickname.
const ADDRESS = /\b\d{5}(?:-\d{4})?\b|,\s*(?:CO|Colorado)\b/;

/**
 * True when people can attend at a street address we can name. A location
 * that is only a link, names no address, or says virtual without saying in
 * person is not.
 */
export function isInPerson(location) {
  if (!location || URL_ONLY.test(location)) return false;
  if (VIRTUAL.test(location) && !IN_PERSON.test(location)) return false;
  return ADDRESS.test(location);
}

// --------------------------------------------------------------------------
// Links

const EVENT_HOSTS = ["lu.ma", "luma.com", "eventbrite.com", "meetup.com", "partiful.com"];
// Join links, maps and the calendar itself are not event pages.
const NOT_EVENT_PAGES = [
  "meet.google.com",
  "zoom.us",
  "teams.microsoft.com",
  "teams.live.com",
  "maps.google.com",
  "maps.app.goo.gl",
  "goo.gl",
  "calendar.google.com",
];

const onHost = (host, list) => list.some((h) => host === h || host.endsWith(`.${h}`));

/** An http(s) URL, unwrapped from Google's redirect, or null. */
export function cleanUrl(raw) {
  const url = urlOf(raw);
  if (!url) return null;
  if (/^(?:www\.)?google\.com$/.test(url.hostname) && url.pathname === "/url") return redirectTarget(url);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
  const out = url.toString();
  return out.length <= 500 ? out : null;
}

/** The text as a URL, trailing punctuation trimmed and a bare www. given https; null when it does not parse. */
function urlOf(raw) {
  let text = String(raw).replace(/&amp;/g, "&").replace(/[).,;:!?'"\]]+$/, "");
  if (/^www\./i.test(text)) text = `https://${text}`;
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

/** Google's /url?q= redirect: its http(s) target, cleaned, or null. */
function redirectTarget(url) {
  const target = url.searchParams.get("q");
  return target && /^https?:\/\//i.test(target) ? cleanUrl(target) : null;
}

/** Every http(s) link in a block of text or HTML, in order. */
function findLinks(text) {
  const out = [];
  for (const m of String(text ?? "").matchAll(/(?:https?:\/\/|\bwww\.)[^\s"'<>]+/gi)) {
    const url = cleanUrl(m[0]);
    if (url && !out.includes(url)) out.push(url);
  }
  return out;
}

/**
 * The event's page: its URL property, else a Luma, Eventbrite, Meetup or
 * Partiful link from the description, else the first other link that is not
 * a join link or a map, else a location that is only a link.
 */
export function pickUrl({ urlProp, description, location }) {
  const candidates = [urlProp, ...findLinks(description), URL_ONLY.test(location ?? "") ? location : null]
    .map((u) => (u ? cleanUrl(u) : null))
    .filter(Boolean);
  if (urlProp && candidates[0] === cleanUrl(urlProp)) return candidates[0];
  const hostOf = (u) => new URL(u).hostname.toLowerCase();
  const isPage = (u) => !onHost(hostOf(u), NOT_EVENT_PAGES) && !/^\/maps\b/.test(new URL(u).pathname);
  return candidates.find((u) => onHost(hostOf(u), EVENT_HOSTS)) ?? candidates.find(isPage) ?? null;
}

// --------------------------------------------------------------------------
// Occurrence expansion

const uidOf = (ev) => first(ev, "UID")?.value.trim() || "";

/**
 * The source fields of one VEVENT (a series or a single-instance override),
 * shaped for the relevance filter and the snapshot.
 */
function sourceFields(ev) {
  const rawLocation = cleanText(textOf(ev, "LOCATION"));
  const description = textOf(ev, "DESCRIPTION");
  const urlProp = first(ev, "URL")?.value.trim() || null;
  const url = pickUrl({ urlProp, description, location: rawLocation });
  const location = rawLocation && !URL_ONLY.test(rawLocation) ? rawLocation : null;
  return {
    uid: uidOf(ev),
    title: cleanText(textOf(ev, "SUMMARY")),
    location,
    url,
    description,
    inPerson: isInPerson(location),
  };
}

const isHidden = (ev) =>
  /^CANCELLED$/i.test(first(ev, "STATUS")?.value.trim() ?? "") ||
  /^(?:PRIVATE|CONFIDENTIAL)$/i.test(first(ev, "CLASS")?.value.trim() ?? "");

/** Snapshot date text: "2026-10-21T17:30:00-06:00", or "2026-10-21" for a date. */
function isoInZone(utcMs, tz) {
  const civil = new Date(civilInZone(utcMs, tz)).toISOString().slice(0, 19);
  return `${civil}${offsetText(utcMs, tz)}`;
}
const isoDate = (civilMs) => new Date(civilMs).toISOString().slice(0, 10);

// The steps below share one context per read of the feed: the window
// (fromMs, toMs), the calendar's own timeZone, the horizonCivil recurrence
// stops at, and the sources, occurrences and notes the read collects.

function addSource(ctx, ev) {
  ctx.sources.push({ ...sourceFields(ev), recurring: Boolean(first(ev, "RRULE")) });
  return ctx.sources.length - 1;
}

/** Adds one occurrence of a source when it overlaps the window. */
function emit(ctx, sourceIndex, start, durationMs) {
  const { timeZone } = ctx;
  const startUtc = start.allDay ? zonedToUtc(start.civil, timeZone) : start.utc;
  const endUtc = start.allDay ? zonedToUtc(start.civil + durationMs, timeZone) : start.utc + durationMs;
  if (endUtc <= ctx.fromMs || startUtc >= ctx.toMs) return;
  ctx.occurrences.push({
    sourceIndex,
    startUtc,
    endUtc,
    allDay: start.allDay,
    start: start.allDay ? isoDate(start.civil) : isoInZone(startUtc, timeZone),
    // An all-day event's end is its last day, inclusive.
    end: start.allDay ? isoDate(start.civil + durationMs - DAY) : isoInZone(endUtc, timeZone),
  });
}

function durationOf(ctx, ev, start, uid) {
  const dtend = first(ev, "DTEND");
  if (dtend) {
    const ms = endDuration(ctx, dtend, start);
    if (ms !== null) return ms;
    ctx.notes.push({ uid, reason: "DTEND before DTSTART; treated as no end" });
  }
  const dur = first(ev, "DURATION");
  const ms = dur ? parseDuration(dur.value) : null;
  if (ms !== null && ms >= 0) return ms;
  return start.allDay ? DAY : 0;
}

/** The length DTEND gives; null when DTEND is unreadable or before the start. A zero-length all-day event lasts its day. */
function endDuration(ctx, dtend, start) {
  const end = parseDateValue(dtend.value, dtend.params, ctx.timeZone);
  if (!end) return null;
  const ms = start.allDay ? end.civil - start.civil : end.utc - start.utc;
  if (ms > 0) return ms;
  if (ms === 0) return start.allDay ? DAY : 0;
  return null;
}

function startOf(ctx, ev, uid) {
  const dt = first(ev, "DTSTART");
  const start = dt ? parseDateValue(dt.value, dt.params, ctx.timeZone) : null;
  if (!start) ctx.notes.push({ uid, reason: "missing or unreadable DTSTART" });
  else if (start.unknownZone) ctx.notes.push({ uid, reason: `unknown TZID ${start.unknownZone}; read as ${ctx.timeZone}` });
  return start;
}

/**
 * Splits the events into series and single-instance overrides. Overrides go
 * by UID, keyed by the instant of the instance they replace.
 */
function collectOverrides(ctx, events) {
  const overrides = new Map();
  const masters = [];
  for (const ev of events) {
    const rid = first(ev, "RECURRENCE-ID");
    const uid = uidOf(ev);
    if (rid && uid) {
      const at = parseDateValue(rid.value, rid.params, ctx.timeZone);
      if (!at) {
        ctx.notes.push({ uid, reason: `unreadable RECURRENCE-ID ${rid.value}` });
        continue;
      }
      if (!overrides.has(uid)) overrides.set(uid, new Map());
      overrides.get(uid).set(at.allDay ? isoDate(at.civil) : at.utc, ev);
    } else {
      masters.push(ev);
    }
  }
  return { masters, overrides };
}

/**
 * The raw civil times a series' RRULE expands to, or null (with a note)
 * when the rule cannot be expanded. EXDATEs and overrides are not applied
 * here: they apply to the whole recurrence set, RDATEs included.
 */
function expandSeriesCivils(ctx, ev, start) {
  const uid = uidOf(ev);
  const rule = parseRrule(first(ev, "RRULE").value);
  if (rule.unsupported.length) {
    ctx.notes.push({ uid, reason: `recurrence not expanded (${rule.unsupported.join(", ")}); series skipped` });
    return null;
  }
  const untilUtc = untilUtcOf(ctx, rule, start, uid);
  if (untilUtc === null) return null;
  const tz = start.allDay ? ctx.timeZone : start.tz;
  const toUtc = (civil) => zonedToUtc(civil, tz);
  try {
    return expandRrule(rule, { startCivil: start.civil, horizonCivil: ctx.horizonCivil, untilUtc, toUtc });
  } catch (err) {
    ctx.notes.push({ uid, reason: `recurrence not expanded (${err.message}); series skipped` });
    return null;
  }
}

/** The series' end as an instant: undefined with no UNTIL; null, with a note, when UNTIL is unreadable. */
function untilUtcOf(ctx, rule, start, uid) {
  if (!rule.until) return undefined;
  const until = parseDateValue(rule.until, {}, start.tz);
  if (!until) {
    ctx.notes.push({ uid, reason: `unreadable UNTIL ${rule.until}` });
    return null;
  }
  // A date-only UNTIL includes that whole day.
  return until.allDay ? zonedToUtc(until.civil + DAY - 1, start.tz) : until.utc;
}

/** One parsed date value shaped as an instance of the series. */
function instanceFrom(d, start, tz) {
  if (start.allDay) return { civil: d.civil, tz, allDay: true, utc: d.civil };
  return { civil: d.civil, tz: d.tz ?? tz, allDay: false, utc: d.utc };
}

/** One expanded civil time shaped as an instance of the series. */
function instanceFromCivil(civil, start, tz, toUtc) {
  if (start.allDay) return { civil, tz, allDay: true, utc: civil };
  return { civil, tz, allDay: false, utc: toUtc(civil) };
}

/**
 * The recurrence set of an event, RRULE or not (RFC 5545 section 3.8.5.2):
 * DTSTART always counts, the RRULE expansion and every RDATE (DATE and
 * DATE-TIME values) add to it, duplicates collapse by start timestamp, and
 * EXDATEs plus the instances an override in `own` stands in for come out of
 * the combined set. Null when the series cannot be expanded.
 */
function recurrenceSet(ctx, ev, start, own) {
  const tz = start.allDay ? ctx.timeZone : start.tz;
  const toUtc = (civil) => zonedToUtc(civil, tz);
  const candidates = [instanceFrom(start, start, tz)];
  if (first(ev, "RRULE")) {
    const civils = expandSeriesCivils(ctx, ev, start);
    if (civils === null) return null;
    for (const civil of civils) candidates.push(instanceFromCivil(civil, start, tz, toUtc));
  }
  for (const d of parseDateList(ev.RDATE, start.tz)) candidates.push(instanceFrom(d, start, tz));
  return filterInstances(candidates, { ev, start, own });
}

/** The candidates less duplicates, EXDATEs and the dates an override in `own` stands in for. */
function filterInstances(candidates, { ev, start, own }) {
  const exdates = parseDateList(ev.EXDATE, start.tz);
  const exUtc = new Set(exdates.filter((d) => !d.allDay).map((d) => d.utc));
  const exDays = new Set(exdates.filter((d) => d.allDay).map((d) => isoDate(d.civil)));
  const seen = new Set();
  const instances = [];
  for (const inst of candidates) {
    const day = isoDate(inst.civil);
    const key = start.allDay ? `d:${day}` : `t:${inst.utc}`;
    if (seen.has(key)) continue; // one instance per start timestamp
    seen.add(key);
    if (exUtc.has(inst.utc) || exDays.has(day)) continue;
    if (own.has(start.allDay ? day : inst.utc)) continue; // the override stands in for it
    instances.push(inst);
  }
  instances.sort((a, b) => a.utc - b.utc);
  return instances;
}

/** Emits a series, or a single event, under one source. */
function emitSeries(ctx, ev, own) {
  const uid = uidOf(ev);
  const start = startOf(ctx, ev, uid);
  if (!start) return;
  const duration = durationOf(ctx, ev, start, uid);
  const instances = recurrenceSet(ctx, ev, start, own);
  if (!instances?.length || isHidden(ev)) return;
  const sourceIndex = addSource(ctx, ev);
  for (const at of instances) emit(ctx, sourceIndex, at, duration);
}

/** Emits each override, at its own (possibly moved) time, as its own source. */
function emitOverrides(ctx, overrides, masterUids) {
  for (const [uid, byKey] of overrides) {
    if (!masterUids.has(uid)) ctx.notes.push({ uid, reason: "override without its series; listed on its own" });
    for (const ev of byKey.values()) {
      if (isHidden(ev)) continue;
      const start = startOf(ctx, ev, uid);
      if (!start) continue;
      emit(ctx, addSource(ctx, ev), start, durationOf(ctx, ev, start, uid));
    }
  }
}

/**
 * Every occurrence that overlaps [fromMs, toMs), from a parsed calendar.
 * Each occurrence carries `sourceIndex`, the index into `sources`, so the
 * relevance filter runs once per series rather than once per date.
 * @param {ReturnType<typeof parseCalendar>} cal
 * @param {{ fromMs: number, toMs: number, timeZone: string }} window
 */
function occurrencesFrom(cal, { fromMs, toMs, timeZone }) {
  const horizonCivil = civilInZone(toMs, timeZone) + 2 * DAY;
  const ctx = { fromMs, toMs, timeZone, horizonCivil, sources: [], occurrences: [], notes: [] };
  const { masters, overrides } = collectOverrides(ctx, cal.events);
  for (const ev of masters) emitSeries(ctx, ev, overrides.get(uidOf(ev)) ?? new Map());
  emitOverrides(ctx, overrides, new Set(masters.map(uidOf)));
  const { sources, occurrences, notes } = ctx;
  occurrences.sort((a, b) => a.startUtc - b.startUtc || sources[a.sourceIndex].title.localeCompare(sources[b.sourceIndex].title));
  return { sources, occurrences, notes };
}

/** Parses feed text and returns its occurrences in the window. */
export function readFeed(text, window) {
  return occurrencesFrom(parseCalendar(text), window);
}
