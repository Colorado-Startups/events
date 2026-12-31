// The Eventus test suite: node --test scripts/test.mjs
// Proves the relevance filter beats generic-aggregator noise, the
// deduplicator merges cross-source copies, the ICS builder emits valid
// RFC 5545 output, and the offline build produces valid dist files.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { relevanceOf, isRelevant } from "./lib/relevance.mjs";
import { dedupe, sameEvent, normalizeTitle, cityOf, regionOf } from "./lib/dedup.mjs";
import { buildIcs, escapeText, foldLine, utcStamp } from "./lib/ics-builder.mjs";
import { buildRss, escapeXml, isExpired, endMsOf } from "./lib/rss-builder.mjs";
import { validUrl } from "./lib/ics-builder.mjs";
import { handle as mcpHandle, answerTool, negotiateProtocol } from "../mcp/stdio-server.mjs";
import { parseSourcesYaml, applyVenueGeo, isFeedCapableSource, resolveFeedUrl, LOCKED_REGIONS } from "./aggregate.mjs";
import { isLumaUrl, extractLumaCalendarId, lumaIcsUrl, resolveLumaFeedUrl } from "./lib/luma.mjs";
import {
  parseIssueForm,
  slugifySourceId,
  isPublicIp,
  isSafePublicHttpsUrl,
  deriveMeetupFeedUrl,
  findDuplicateSource,
  fetchPublicIcs,
  probeEntry,
  validateAndBuildSource,
  formatSourceYaml,
} from "./onboard-source.mjs";
import { EventEmitter } from "node:events";
import { readFeed, parseCalendar, parseRrule, expandRrule, zonedToUtc } from "./lib/ics-parser.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// --------------------------------------------------------------------------
// Relevance: accepts real Colorado startup events

test("relevance: Boulder Open Coffee Club is accepted from its trusted feed", () => {
  const verdict = relevanceOf(
    { title: "Boulder Open Coffee Club (BOCC)", location: "Boulder, CO" },
    { trusted: true },
  );
  assert.equal(verdict.accept, true);
});

test("relevance: Boulder Open Coffee passes even untrusted, on geo plus open coffee signal", () => {
  const verdict = relevanceOf(
    { title: "Boulder Open Coffee Club (BOCC)", location: "1515 Walnut St, Boulder, CO 80302" },
    { trusted: false },
  );
  assert.equal(verdict.accept, true, verdict.reason);
});

test("relevance: Denver AI Demo Night is accepted untrusted", () => {
  const verdict = relevanceOf({
    title: "Denver AI Demo Night",
    location: "ID345, 3960 High St, Denver, CO 80205",
  });
  assert.equal(verdict.accept, true, verdict.reason);
});

test("relevance: Mines Startup Forum is accepted untrusted", () => {
  const verdict = relevanceOf({
    title: "Beck Venture Center Startup Forum: Smart Money Investor Panel",
    location: "Beck Venture Center, 1700 Washington Ave, Golden, CO 80401, USA",
  });
  assert.equal(verdict.accept, true, verdict.reason);
});

test("relevance: a Colorado ZIP alone is enough geography", () => {
  const verdict = relevanceOf({ title: "Startup Pitch Night", location: "The Warehouse, 80205" });
  assert.equal(verdict.accept, true, verdict.reason);
});

// --------------------------------------------------------------------------
// Relevance: rejects generic-aggregator noise

const NOISE = [
  ["Speed Dating, But Better!", "speed dating", "Denver, CO 80205"],
  ["Yoga for You", "yoga", "Boulder, CO"],
  ["Fall 2026 Tuition & Fee Bill", "tuition", "Denver, CO"],
  ["A Closer Look at Fossils", "fossils", "Denver Museum, 2001 Colorado Blvd, Denver, CO 80205"],
  ["Coping with Chronic Illness NAMI-NYC", "chronic illness", "New York, NY"],
];

for (const [title, , location] of NOISE) {
  test(`relevance: rejects noise "${title}" even from a trusted feed`, () => {
    const verdict = relevanceOf({ title, location }, { trusted: true });
    assert.equal(verdict.accept, false, `"${title}" must be rejected, got: ${verdict.reason}`);
  });
}

test("relevance: rejects out-of-state events without Colorado geography", () => {
  const verdict = relevanceOf({ title: "Startup Founder Mixer", location: "Austin, TX" });
  assert.equal(verdict.accept, false);
  assert.match(verdict.reason, /outside colorado/i);
});

test("relevance: rejects events with no startup signal even in Colorado", () => {
  const verdict = relevanceOf({ title: "Community Potluck Dinner", location: "Boulder, CO 80302" });
  assert.equal(verdict.accept, false);
  assert.match(verdict.reason, /no startup signal/i);
});

test("relevance: rejects events with no Colorado geography", () => {
  const verdict = relevanceOf({ title: "Startup Mixer", location: "The Big City" });
  assert.equal(verdict.accept, false);
  assert.match(verdict.reason, /no colorado geography/i);
});

test("relevance: isRelevant is the boolean wrapper", () => {
  assert.equal(isRelevant({ title: "Denver AI Demo Night", location: "Denver, CO" }), true);
  assert.equal(isRelevant({ title: "Yoga for You", location: "Denver, CO" }, { trusted: true }), false);
});

// --------------------------------------------------------------------------
// Deduplication

test("dedup: merges the same event listed in Meetup and Google Calendar", () => {
  const meetup = {
    id: "meetup:123",
    title: "Boulder Open Coffee Club (BOCC)",
    start: "2026-11-03T08:00:00-07:00",
    startUtc: "2026-11-03T15:00:00.000Z",
    location: "1515 Walnut St, Boulder, CO 80302",
    url: "https://www.meetup.com/boulder-open-coffee/events/123",
    source_name: "Boulder Open Coffee Club",
  };
  const google = {
    id: "abc@example.invalid#2026-11-03T08:00:00-07:00",
    title: "Boulder Open Coffee Club (BOCC)",
    start: "2026-11-03T08:00:00-07:00",
    startUtc: "2026-11-03T15:00:00.000Z",
    location: "Virtual and in person (check registration)",
    url: "https://www.meetup.com/boulder-open-coffee/",
    source_name: "Colorado Startups Community Calendar",
  };
  const out = dedupe([meetup, google]);
  assert.equal(out.length, 1, "the two copies must merge into one");
  assert.ok(out[0].merged_sources.includes("Colorado Startups Community Calendar"));
  assert.ok(out[0].merged_sources.includes("Boulder Open Coffee Club"));
});

test("dedup: two unrelated online events with the same generic title stay separate", () => {
  const at = (id, url) => ({
    id,
    title: "Founder Office Hours",
    start: "2026-11-10T12:00:00-07:00",
    startUtc: "2026-11-10T19:00:00.000Z",
    location: "Online",
    url,
    source_name: id,
  });
  // Same title, same start time, neither names a city, and the event pages
  // differ: no positive evidence, no merge.
  const out = dedupe([at("org-a", "https://lu.ma/office-hours-a"), at("org-b", "https://lu.ma/office-hours-b")]);
  assert.equal(out.length, 2);
  // Sharing only a platform host (both on lu.ma) is not evidence either.
  const hosted = dedupe([at("org-a", "https://meetup.com/alpha/events/1"), at("org-b", "https://meetup.com/beta/events/2")]);
  assert.equal(hosted.length, 2);
  // The identical canonical page, trailing slash and casing aside, is proof enough.
  const same = dedupe([at("org-a", "https://lu.ma/Office-Hours/"), at("org-b", "https://lu.ma/office-hours")]);
  assert.equal(same.length, 1);
});

test("dedup: a Meetup group URL and its occurrence URL are positive evidence", () => {
  const fromGroupPage = {
    id: "g1",
    title: "Boulder Open Coffee Club (BOCC)",
    start: "2026-11-03T08:00:00-07:00",
    startUtc: "2026-11-03T15:00:00.000Z",
    location: "Online",
    url: "https://www.meetup.com/boulder-open-coffee/",
    source_name: "calendar",
  };
  const fromMeetupFeed = {
    id: "m1",
    title: "Boulder Open Coffee Club (BOCC)",
    start: "2026-11-03T08:00:00-07:00",
    startUtc: "2026-11-03T15:00:00.000Z",
    location: "",
    url: "https://www.meetup.com/boulder-open-coffee/events/317000000/",
    source_name: "meetup",
  };
  // Neither copy names a city; the group-prefix URL match is the evidence.
  const out = dedupe([fromGroupPage, fromMeetupFeed]);
  assert.equal(out.length, 1, "the group page and its occurrence page deduplicate");
  // A different group never prefixes this way.
  const other = { ...fromMeetupFeed, id: "m2", url: "https://www.meetup.com/denver-tech-coffee/events/317000000/" };
  assert.equal(dedupe([fromGroupPage, other]).length, 2, "another group's event stays separate");
  // The match direction does not matter.
  assert.equal(dedupe([fromMeetupFeed, fromGroupPage]).length, 1);
});

test("dedup: events 20 minutes apart merge; 45 minutes apart do not", () => {
  const base = {
    title: "Vibe AI Meetup",
    location: "ID345, Denver, CO 80205",
    url: "https://letsvibe.org/",
    source_name: "a",
  };
  const at = (iso) => ({ ...base, start: iso, id: iso });
  const close = dedupe([at("2026-11-04T17:00:00-07:00"), at("2026-11-04T17:20:00-07:00")]);
  assert.equal(close.length, 1);
  const far = dedupe([at("2026-11-04T17:00:00-07:00"), at("2026-11-04T17:45:00-07:00")]);
  assert.equal(far.length, 2);
});

test("dedup: same title and time in different cities stays split", () => {
  const at = (city) => ({
    title: "Founders Coffee",
    start: "2026-11-05T09:00:00-07:00",
    location: `Main St, ${city}, CO`,
    source_name: city,
  });
  const out = dedupe([at("Denver"), at("Boulder")]);
  assert.equal(out.length, 2);
});

test("dedup: different titles never merge", () => {
  assert.equal(sameEvent({ title: "AI Night", start: "2026-11-04T17:00:00-07:00" }, { title: "Pitch Night", start: "2026-11-04T17:00:00-07:00" }), false);
});

test("dedup: normalizeTitle ignores case, punctuation and apostrophes", () => {
  assert.equal(normalizeTitle("Let’s Vibe: AI Power-Hour!"), normalizeTitle("lets vibe ai power hour"));
});

test("dedup: cityOf finds Colorado cities", () => {
  assert.equal(cityOf("ID345, 3960 High St, Denver, CO 80205"), "denver");
  assert.equal(cityOf("3650 N Nevada Ave, Colorado Springs, CO 80907"), "colorado springs");
  assert.equal(cityOf(""), "");
});

test("regions: the locked Colorado Startups definitions map places to regions", () => {
  for (const city of ["Boulder", "Golden", "Arvada", "Denver"]) {
    assert.equal(regionOf(`${city}, CO`), "photon-mountain", `${city} is photon-mountain`);
  }
  for (const city of ["Colorado Springs", "Fountain"]) {
    assert.equal(regionOf(`${city}, CO`), "fluxon-ridge", `${city} is fluxon-ridge`);
  }
  for (const city of ["Fort Collins", "Loveland", "Windsor"]) {
    assert.equal(regionOf(`${city}, CO`), "plasma-prairie", `${city} is plasma-prairie`);
  }
  for (const place of ["Fitzsimons Innovation Community, CO", "CU Anschutz Medical Campus, CO", "Anschutz Medical Campus, Aurora, CO"]) {
    assert.equal(regionOf(place), "neuron-basin", `${place} is neuron-basin`);
  }
  for (const place of ["Centennial, CO", "Englewood, CO", "Lone Tree, CO", "Aurora Airport corridor, CO", "DIA, Denver, CO", "Denver International Airport, CO"]) {
    assert.equal(regionOf(place), "graviton-upland", `${place} is graviton-upland`);
  }
  for (const place of ["Durango, CO", "Cortez, CO", "Pagosa Springs, CO", "Telluride, CO", "Southwest Colorado"]) {
    assert.equal(regionOf(place), "therma-mesa", `${place} is therma-mesa`);
  }
  assert.equal(regionOf("online"), "", "no mapped place means no inference");
});

test("regions: offline build labels Denver split and Golden events via venue-geo polygons", () => {
  const doc = JSON.parse(readFileSync(path.join(ROOT, "dist", "events.json"), "utf8"));
  const denver = doc.events.find((e) => /denver/i.test(e.location ?? ""));
  const golden = doc.events.find((e) => /golden/i.test(e.location ?? ""));
  assert.equal(denver?.region, "neuron-basin", `${denver?.title} in East Denver is neuron-basin`);
  assert.equal(golden?.region, "photon-mountain", `${golden?.title} in Golden is photon-mountain`);
  const springs = doc.events.find((e) => /colorado springs/i.test(e.location ?? ""));
  assert.equal(springs?.region, "fluxon-ridge", `${springs?.title} in Colorado Springs is fluxon-ridge`);
  const rino = doc.events.find((e) => /3000 lawrence/i.test(e.location ?? ""));
  const du = doc.events.find((e) => /university of denver/i.test(e.location ?? ""));
  assert.equal(rino?.region, "neuron-basin");
  assert.equal(du?.region, "neuron-basin");

  const validRegions = new Set([...LOCKED_REGIONS, "statewide"]);
  const venueGeo = JSON.parse(readFileSync(path.join(ROOT, "data", "venue-geo.json"), "utf8"));
  const venueMap = new Map(Object.entries(venueGeo.venues));
  for (const [k, v] of venueMap.entries()) {
    if (v && typeof v === "object" && "region" in v && v.region !== undefined) {
      assert.ok(validRegions.has(String(v.region)), `venue-geo ${k} has invalid region ${v.region}`);
    }
  }
  const englewood = applyVenueGeo(
    {
      id: "guild-test",
      title: "Guild Meetup",
      start: "2026-11-10T17:00:00-07:00",
      location: "The Guild, 3435 S Inca St Apt C, Englewood, CO 80110, USA",
      region: "statewide",
    },
    venueMap,
  );
  assert.equal(englewood.region, "neuron-basin");
  assert.equal(englewood.placement, "inside");

  const outside = applyVenueGeo(
    {
      id: "ski-test",
      title: "Ski Day",
      start: "2027-01-15T08:00:00-07:00",
      location: "Copper Mountain, CO 80443, USA",
      region: "statewide",
    },
    venueMap,
  );
  assert.equal(outside.region, "statewide");
  assert.equal(outside.placement, "elsewhere");
});

// --------------------------------------------------------------------------
// ICS builder

const SAMPLE = [
  {
    id: "community:test-event",
    title: "Test, Event; with punctuation",
    start: "2026-11-03T16:00:00-07:00",
    end: "2026-11-03T18:00:00-07:00",
    allDay: false,
    location: "ID345, 3960 High St, Denver, CO 80205",
    url: "https://example.com/event",
    organizer: "Example Org",
    source_name: "Example Source",
    category: "tech",
    description: "Line one\nLine two",
  },
];

test("ics: builder emits the calendar envelope Eventus promises", () => {
  const ics = buildIcs(SAMPLE, { now: new Date("2026-01-01T00:00:00Z") });
  assert.match(ics, /^BEGIN:VCALENDAR\r\n/);
  assert.match(ics, /VERSION:2\.0\r\n/);
  assert.match(ics, /PRODID:-\/\/Colorado Startups\/\/Eventus Calendar\/\/EN\r\n/);
  assert.match(ics, /X-WR-CALNAME:Colorado Startups Events\r\n/);
  assert.match(ics, /X-WR-TIMEZONE:America\/Denver\r\n/);
  assert.match(ics, /REFRESH-INTERVAL;VALUE=DURATION:PT6H\r\n/);
  assert.match(ics, /END:VCALENDAR\r\n$/);
});

test("ics: every line is at most 75 octets and folds use CRLF plus one space", () => {
  const long = { ...SAMPLE[0], title: "A very long startup event title that keeps going and going well past seventy five octets so the folder must engage" };
  const ics = buildIcs([long], { now: new Date("2026-01-01T00:00:00Z") });
  for (const line of ics.split("\r\n")) {
    assert.ok(new TextEncoder().encode(line).length <= 75, `line too long: ${line.slice(0, 40)}`);
  }
  assert.ok(ics.includes("\r\n "), "at least one folded continuation line exists");
});

test("ics: foldLine never splits mid-character for multibyte input", () => {
  const folded = foldLine(`SUMMARY:${"é".repeat(60)}`);
  for (const line of folded.split("\r\n")) {
    assert.ok(new TextEncoder().encode(line).length <= 75);
  }
  assert.equal(folded.replace(/\r\n /g, ""), `SUMMARY:${"é".repeat(60)}`);
});

test("ics: text is escaped per RFC 5545 section 3.3.11", () => {
  assert.equal(escapeText("a,b;c\\d\ne"), "a\\,b\\;c\\\\d\\ne");
  const ics = buildIcs(SAMPLE, { now: new Date("2026-01-01T00:00:00Z") });
  assert.match(ics, /SUMMARY:Test\\, Event\\; with punctuation/);
  // Folding may split a long line; unfolding must recover the escaped text whole.
  const unfolded = ics.replace(/\r\n[ \t]/g, "");
  assert.match(unfolded, /Line one\\nLine two/);
});

test("ics: times are UTC stamps with the trailing Z", () => {
  const ics = buildIcs(SAMPLE, { now: new Date("2026-01-01T00:00:00Z") });
  assert.match(ics, /DTSTART:20261103T230000Z\r\n/);
  assert.match(ics, /DTEND:20261104T010000Z\r\n/);
  assert.equal(utcStamp("2026-11-03T16:00:00-07:00"), "20261103T230000Z");
});

test("ics: a timed event with end at or before its start is instantaneous", () => {
  const flat = { ...SAMPLE[0], start: "2026-11-03T16:00:00-07:00", end: "2026-11-03T16:00:00-07:00" };
  const backwards = { ...SAMPLE[0], end: "2026-11-03T15:00:00-07:00" };
  for (const ev of [flat, backwards]) {
    const ics = buildIcs([ev], { now: new Date("2026-01-01T00:00:00Z") });
    assert.match(ics, /DTSTART:20261103T230000Z/);
    assert.ok(!ics.includes("DTEND"), "no DTEND for an instantaneous event");
  }
  const normal = buildIcs(SAMPLE, { now: new Date("2026-01-01T00:00:00Z") });
  assert.match(normal, /DTEND:20261104T010000Z/, "a real end still serializes");
});

test("ics: URL is a raw URI, never TEXT-escaped, and bad URIs drop out", () => {
  const withCommas = { ...SAMPLE[0], url: "https://example.com/e?a=1,b=2;x=3" };
  const ics = buildIcs([withCommas], { now: new Date("2026-01-01T00:00:00Z") });
  assert.match(ics, /URL:https:\/\/example\.com\/e\?a=1,b=2;x=3\r\n/, "commas and semicolons stay raw");
  assert.ok(!ics.includes("URL:https://example.com/e?a=1\\,"), "no backslash escaping on a URL");
  assert.equal(validUrl("https://example.com/x,y;z"), "https://example.com/x,y;z");
  assert.equal(validUrl("javascript:alert(1)"), "", "non-http(s) schemes are rejected");
  assert.equal(validUrl("ftp://example.com/x"), "", "ftp is rejected");
  assert.equal(validUrl("https://example.com/a\nb"), "", "raw LF is rejected");
  assert.equal(validUrl("https://example.com/a\rb"), "", "raw CR is rejected");
  assert.equal(validUrl("not a url"), "");
  const bad = buildIcs([{ ...SAMPLE[0], url: "javascript:alert(1)" }], { now: new Date("2026-01-01T00:00:00Z") });
  assert.ok(!/^URL:/m.test(bad), "a rejected URL never reaches the calendar");
});

test("ics: output parses back as a valid calendar with one event", () => {
  const ics = buildIcs(SAMPLE, { now: new Date("2026-01-01T00:00:00Z") });
  const cal = parseCalendar(ics);
  assert.equal(cal.events.length, 1);
  assert.equal(cal.props["X-WR-CALNAME"][0].value, "Colorado Startups Events");
});

// --------------------------------------------------------------------------
// ICS parser

test("parser: expands a weekly recurrence inside the window", () => {
  const feed = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:weekly@test.invalid",
    "SUMMARY:Weekly Coffee",
    "DTSTART;TZID=America/Denver:20261103T080000",
    "DTEND;TZID=America/Denver:20261103T090000",
    "RRULE:FREQ=WEEKLY;COUNT=3",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const window = {
    fromMs: Date.parse("2026-11-01T00:00:00Z"),
    toMs: Date.parse("2026-12-01T00:00:00Z"),
    timeZone: "America/Denver",
  };
  const { occurrences } = readFeed(feed, window);
  assert.equal(occurrences.length, 3);
  assert.equal(occurrences[0].start, "2026-11-03T08:00:00-07:00");
  // November 10 and 17 stay at 8 AM wall clock across the DST change.
  assert.equal(occurrences[1].start, "2026-11-10T08:00:00-07:00");
});

test("parser: a single event with DTSTART plus RDATE and no RRULE emits every date", () => {
  const feed = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:rdate@test.invalid",
    "SUMMARY:Two Session Workshop",
    "DTSTART;TZID=America/Denver:20261103T170000",
    "DTEND;TZID=America/Denver:20261103T190000",
    "RDATE;TZID=America/Denver:20261110T170000",
    "RDATE;TZID=America/Denver:20261103T170000",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const window = {
    fromMs: Date.parse("2026-11-01T00:00:00Z"),
    toMs: Date.parse("2026-12-01T00:00:00Z"),
    timeZone: "America/Denver",
  };
  const { occurrences } = readFeed(feed, window);
  // Two distinct sessions; the RDATE duplicating DTSTART collapses into it.
  assert.equal(occurrences.length, 2);
  assert.equal(occurrences[0].start, "2026-11-03T17:00:00-07:00");
  assert.equal(occurrences[1].start, "2026-11-10T17:00:00-07:00");
});

test("parser: a single event with a matching EXDATE and no RRULE emits nothing", () => {
  const feed = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:exdate@test.invalid",
    "SUMMARY:Cancelled Coffee",
    "DTSTART;TZID=America/Denver:20261103T080000",
    "DTEND;TZID=America/Denver:20261103T090000",
    "EXDATE;TZID=America/Denver:20261103T080000",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const window = {
    fromMs: Date.parse("2026-11-01T00:00:00Z"),
    toMs: Date.parse("2026-12-01T00:00:00Z"),
    timeZone: "America/Denver",
  };
  const { occurrences } = readFeed(feed, window);
  assert.equal(occurrences.length, 0, "the EXDATE removes the only instance");
});

test("parser: RRULE parts it cannot expand are reported, not guessed", () => {
  const rule = parseRrule("FREQ=WEEKLY;BYSETPOS=1");
  assert.ok(rule.unsupported.length > 0);
});

test("parser: expandRrule honors COUNT", () => {
  const rule = parseRrule("FREQ=DAILY;COUNT=5");
  const start = Date.UTC(2026, 10, 3, 8, 0, 0);
  const civils = expandRrule(rule, {
    startCivil: start,
    horizonCivil: start + 90 * 86_400_000,
    toUtc: (c) => zonedToUtc(c, "America/Denver"),
  });
  assert.equal(civils.length, 5);
});

// --------------------------------------------------------------------------
// RSS builder

test("rss: output is a valid RSS 2.0 shell with items", () => {
  // The clock sits inside the event, so it is in progress and its start is past.
  const xml = buildRss(SAMPLE, { now: new Date("2026-11-04T00:00:00Z") });
  assert.match(xml, /<rss version="2\.0">/);
  assert.match(xml, /<title>Colorado Startups Events<\/title>/);
  assert.match(xml, /<item>/);
  assert.match(xml, /<pubDate>Tue, 03 Nov 2026 23:00:00 GMT<\/pubDate>/);
});

test("rss: expired events drop out, in-progress events survive", () => {
  const over = { ...SAMPLE[0], id: "over", title: "Long Over", start: "2026-10-01T10:00:00-06:00", end: "2026-10-01T11:00:00-06:00" };
  const live = { ...SAMPLE[0], id: "live", title: "Happening Now", start: "2026-11-03T20:00:00-07:00", end: "2026-11-04T02:00:00-07:00" };
  const xml = buildRss([over, live], { now: new Date("2026-11-04T00:00:00Z") });
  assert.ok(!xml.includes("Long Over"), "the finished event is filtered out");
  assert.ok(xml.includes("Happening Now"), "the in-progress event stays");
  assert.equal(isExpired(over, Date.parse("2026-11-04T00:00:00Z")), true);
  assert.equal(isExpired(live, Date.parse("2026-11-04T00:00:00Z")), false);
});

test("rss: an all-day event counts as live through its last day in America/Denver", () => {
  const allDay = { ...SAMPLE[0], id: "allday", title: "All Day Thing", allDay: true, start: "2026-11-03", end: "2026-11-03" };
  // 11 PM UTC on November 3 is 4 PM in Denver: the day is not over.
  assert.equal(isExpired(allDay, Date.parse("2026-11-03T23:00:00Z")), false);
  // 8 AM UTC on November 4 is 1 AM in Denver on November 4: the day is over.
  assert.equal(isExpired(allDay, Date.parse("2026-11-04T08:00:00Z")), true);
  assert.equal(endMsOf(allDay), Date.parse("2026-11-04T07:00:00Z"), "midnight after the last day, Denver time");
});

test("rss: a future-dated event carries no pubDate but keeps its start in the description", () => {
  const xml = buildRss(SAMPLE, { now: new Date("2026-01-01T00:00:00Z") });
  assert.ok(xml.includes("<item>"), "the upcoming event still lists");
  assert.ok(!xml.includes("<pubDate>"), "no pubDate for a future start");
  assert.ok(xml.includes("When: 2026-11-03T16:00:00-07:00"), "the start sits in the description");
});

test("rss: XML entities are escaped", () => {
  assert.equal(escapeXml(`a<b>&"c"'`), "a&lt;b&gt;&amp;&quot;c&quot;&apos;");
});

// --------------------------------------------------------------------------
// sources.yaml

test("sources: the registry parses and meets its contract", () => {
  const sources = parseSourcesYaml(readFileSync(path.join(ROOT, "sources.yaml"), "utf8"));
  assert.ok(sources.length >= 15, "at least 15 sources");
  for (const s of sources) {
    assert.ok(s.id, "every source has an id");
    assert.ok(s.name, `${s.id} has a name`);
    assert.ok(["ics", "luma", "meetup", "eventbrite", "web"].includes(s.kind), `${s.id} kind is valid`);
    assert.match(s.url, /^https:\/\//, `${s.id} url is https`);
    assert.ok(["photon-mountain", "fluxon-ridge", "plasma-prairie", "neuron-basin", "graviton-upland", "therma-mesa", "zeolite-plateau", "statewide"].includes(s.region), `${s.id} region is valid`);
    assert.equal(typeof s.trusted_startup_org, "boolean", `${s.id} trusted_startup_org is boolean`);
    assert.ok(s.default_category, `${s.id} has a default_category`);
  }
  const ids = sources.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, "ids are unique");
  const ics = sources.find((s) => s.id === "colorado-startups-calendar");
  assert.match(ics.feed_url, /^https:\/\/calendar\.google\.com\//);
});

// --------------------------------------------------------------------------
// The local MCP server (mcp/stdio-server.mjs)

test("mcp: initialize negotiates a supported protocol version", () => {
  const ask = (v) =>
    JSON.parse(mcpHandle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: v } })));
  assert.equal(ask("2025-06-18").result.protocolVersion, "2025-06-18", "a supported version is honored");
  assert.equal(ask("2024-11-05").result.protocolVersion, "2024-11-05", "the oldest supported version is honored");
  assert.equal(ask("2099-01-01").result.protocolVersion, "2025-11-25", "an unknown version falls back to the newest supported");
  assert.equal(ask(undefined).result.protocolVersion, "2025-11-25", "a missing version falls back too");
  assert.equal(negotiateProtocol("bogus"), "2025-11-25");
});

test("mcp: initialize discloses Eventus as an AI-powered Hero Agent", () => {
  const res = JSON.parse(mcpHandle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })));
  assert.match(res.result.instructions, /Eventus is a Hero Agent run by Colorado Startups\. It is read-only, powered by AI/);
});

test("mcp: tools/list offers exactly the five documented tools and seven regions", () => {
  const res = JSON.parse(mcpHandle(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })));
  const names = res.result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["calendar_subscribe_links", "event_details", "events_by_region", "search_events", "this_week"]);
  const regionTool = res.result.tools.find((t) => t.name === "events_by_region");
  assert.deepEqual(regionTool.inputSchema.properties.region.enum, [
    "photon-mountain",
    "fluxon-ridge",
    "plasma-prairie",
    "neuron-basin",
    "graviton-upland",
    "therma-mesa",
    "zeolite-plateau",
    "statewide",
  ]);
  assert.match(regionTool.inputSchema.properties.region.description, /Aurora \(Fitzsimons \/ CU Anschutz\)/);
  assert.match(regionTool.inputSchema.properties.region.description, /Aurora Airport \/ DIA corridor/);
});

test("mcp: unknown methods answer a JSON-RPC error, notifications stay silent", () => {
  const err = JSON.parse(mcpHandle(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "resources/list" })));
  assert.equal(err.error.code, -32601);
  assert.equal(mcpHandle(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })), null);
});

test("mcp: this_week keeps in-progress events and drops completed ones, fixed clock", () => {
  const events = [
    {
      id: "done",
      title: "Finished Meetup",
      start: "2026-11-03T08:00:00-07:00",
      end: "2026-11-03T09:00:00-07:00",
      region: "photon-mountain",
    },
    {
      id: "live",
      title: "All Day Hackathon",
      start: "2026-11-03T08:00:00-07:00",
      end: "2026-11-03T23:00:00-07:00",
      region: "photon-mountain",
    },
    {
      id: "allday",
      title: "Demo Day",
      allDay: true,
      start: "2026-11-03",
      end: "2026-11-03",
      region: "photon-mountain",
    },
    {
      id: "soon",
      title: "Pitch Night",
      start: "2026-11-06T17:00:00-07:00",
      end: "2026-11-06T19:00:00-07:00",
      region: "plasma-prairie",
    },
    {
      id: "far",
      title: "Distant Conference",
      start: "2026-12-15T09:00:00-07:00",
      end: "2026-12-15T17:00:00-07:00",
      region: "fluxon-ridge",
    },
  ];
  // Noon in Denver on November 3 (19:00 UTC): Finished Meetup ended at 16:00 UTC.
  const now = () => new Date("2026-11-03T19:00:00Z");
  const res = answerTool("this_week", {}, events, now);
  const payload = JSON.parse(res.content[0].text);
  const ids = payload.events.map((e) => e.id).sort();
  assert.deepEqual(ids, ["allday", "live", "soon"], "completed and far-future events are out; in-progress, all-day and upcoming are in");
});

test("mcp: this_week all-day events end at Denver midnight, not UTC midnight", () => {
  // 2 AM UTC on November 4 is still 7 PM on November 3 in Denver: the all-day
  // event of November 3 is not over yet.
  const events = [{ id: "allday", title: "Demo Day", allDay: true, start: "2026-11-03", end: "2026-11-03", region: "photon-mountain" }];
  const evening = answerTool("this_week", {}, events, () => new Date("2026-11-04T02:00:00Z"));
  assert.equal(JSON.parse(evening.content[0].text).count, 1, "still live at 7 PM Denver");
  const morning = answerTool("this_week", {}, events, () => new Date("2026-11-04T08:00:00Z"));
  assert.equal(JSON.parse(morning.content[0].text).count, 0, "over at 1 AM Denver the next night");
});

// --------------------------------------------------------------------------
// The offline build

test("offline build: produces valid dist/events.json, dist/calendar.ics and dist/feed.xml", () => {
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "aggregate.mjs"), "--offline"], {
    cwd: ROOT,
    stdio: "pipe",
  });
  for (const f of ["events.json", "calendar.ics", "feed.xml"]) {
    assert.ok(existsSync(path.join(ROOT, "dist", f)), `dist/${f} exists`);
  }
  for (const r of LOCKED_REGIONS) {
    const calPath = path.join(ROOT, "dist", "calendars", `${r}.ics`);
    assert.ok(existsSync(calPath), `dist/calendars/${r}.ics exists`);
    const cal = readFileSync(calPath, "utf8");
    assert.match(cal, /X-WR-CALNAME:.*Startup Events/);
    assert.ok(
      cal.includes("BEGIN:VEVENT") || cal.includes("BEGIN:VTIMEZONE"),
      `dist/calendars/${r}.ics must contain at least one RFC 5545 component`,
    );
    for (const line of cal.split("\r\n")) {
      assert.ok(new TextEncoder().encode(line).length <= 75, `regional ics line within 75 octets: ${r}`);
    }
  }
  const doc = JSON.parse(readFileSync(path.join(ROOT, "dist", "events.json"), "utf8"));
  assert.equal(doc.mode, "offline");
  assert.ok(doc.counts.events >= 15, "at least 15 events in the offline build");
  for (const e of doc.events) {
    assert.ok(e.title && e.start, "every event has a title and start");
    assert.ok(e.source_name, "every event names its source");
    assert.ok(e.region, "every event has a region");
    assert.ok(!Number.isNaN(Date.parse(e.start)), `start parses for ${e.title}`);
  }
  const ics = readFileSync(path.join(ROOT, "dist", "calendar.ics"), "utf8");
  assert.match(ics, /REFRESH-INTERVAL;VALUE=DURATION:PT6H/);
  assert.equal((ics.match(/BEGIN:VEVENT/g) ?? []).length, doc.counts.events, "one VEVENT per event");
  for (const line of ics.split("\r\n")) {
    assert.ok(new TextEncoder().encode(line).length <= 75, `ics line within 75 octets: ${line.slice(0, 40)}`);
  }
  const xml = readFileSync(path.join(ROOT, "dist", "feed.xml"), "utf8");
  assert.match(xml, /<rss version="2\.0">/);
  assert.ok((xml.match(/<item>/g) ?? []).length >= 15, "the feed lists the events");
  // Every offline event is curated startup content: none may be blocklist noise.
  for (const e of doc.events) {
    assert.ok(isRelevant(e, { trusted: true }), `${e.title} passes the filter`);
  }
});

test("venue-geo enrichment preserves geocoded region over city text and emits GEO property", () => {
  const venues = new Map([
    [
      "east denver hub, 100 example ave, denver, co 80230",
      {
        address: "100 Example Ave, Denver, CO 80230",
        lat: 39.72,
        lon: -104.88,
        geo_source: "https://example.com/venue",
        region: "neuron-basin",
        placement: "inside",
        distance_km: 0,
      },
    ],
  ]);
  const enriched = applyVenueGeo(
    {
      id: "geo-test",
      title: "East Denver Bio Night",
      start: "2026-11-10T17:00:00-07:00",
      end: "2026-11-10T19:00:00-07:00",
      location: "East Denver Hub, 100 Example Ave, Denver, CO 80230",
      region: "photon-mountain",
    },
    venues,
  );
  assert.equal(enriched.region, "neuron-basin");
  assert.equal(enriched.placement, "inside");
  assert.equal(enriched.lat, 39.72);
  const regionalIcs = buildIcs([enriched], { now: new Date("2026-01-01T00:00:00Z"), calName: "Neuron Basin Startup Events" });
  assert.match(regionalIcs, /X-WR-CALNAME:Neuron Basin Startup Events/);
  assert.match(regionalIcs, /GEO:39\.72;-104\.88/);
});

test("dedup upgrades fallback region when duplicate carries verified geo placement", () => {
  const merged = dedupe([
    {
      id: "cal:1",
      title: "East Denver Bio Mixer",
      start: "2026-11-10T17:00:00-07:00",
      startUtc: "2026-11-11T00:00:00.000Z",
      location: "East Denver Hub, 100 Example Ave, Denver, CO 80230",
      region: "photon-mountain",
      source_name: "Google Calendar",
    },
    {
      id: "luma:1",
      title: "East Denver Bio Mixer",
      start: "2026-11-10T17:15:00-07:00",
      startUtc: "2026-11-11T00:15:00.000Z",
      location: "East Denver Hub, 100 Example Ave, Denver, CO 80230",
      region: "neuron-basin",
      placement: "inside",
      distance_km: 0,
      address: "100 Example Ave, Denver, CO 80230",
      lat: 39.72,
      lon: -104.88,
      geo_source: "https://example.com/venue",
      source_name: "Luma",
    },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].region, "neuron-basin");
  assert.equal(merged[0].placement, "inside");
  assert.equal(merged[0].lat, 39.72);
  assert.equal(merged[0].distance_km, 0);
  assert.equal(merged[0].geo_source, "https://example.com/venue");
});

// --------------------------------------------------------------------------
// Luma ICS auto-discovery

test("luma: isLumaUrl accepts official HTTPS Luma domains only", () => {
  assert.equal(isLumaUrl("https://luma.com/fw3"), true);
  assert.equal(isLumaUrl("https://www.luma.com/1mcden"), true);
  assert.equal(isLumaUrl("https://lu.ma/coloradostartups"), true);
  assert.equal(isLumaUrl("https://www.lu.ma/startup-community-project"), true);
  assert.equal(isLumaUrl("http://luma.com/fw3"), false);
  assert.equal(isLumaUrl("https://user:pass" + "@" + "luma.com/fw3"), false);
  assert.equal(isLumaUrl("https://luma.com.evil.example/fw3"), false);
  assert.equal(isLumaUrl("https://example.com/fw3"), false);
  assert.equal(isLumaUrl("https://luma.com:8443/fw3"), false);
});

test("luma: extractLumaCalendarId prefers calendar_api_id and rejects non-calendar __NEXT_DATA__ pages", () => {
  assert.equal(
    extractLumaCalendarId('{"api_id":"cal-1234567890abc","calendar_api_id":"cal-C26fNULdOE3mMWX"}'),
    "cal-C26fNULdOE3mMWX",
  );
  assert.equal(extractLumaCalendarId('{"api_id":"cal-z2GdzyNXVYWDkw1"}'), "cal-z2GdzyNXVYWDkw1");
  assert.equal(
    extractLumaCalendarId(
      '<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"initialData":{"kind":"calendar","data":{"calendar":{"api_id":"cal-C26fNULdOE3mMWX"}}}}}}</script>',
    ),
    "cal-C26fNULdOE3mMWX",
  );
  assert.equal(
    extractLumaCalendarId(
      '<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"initialData":{"kind":"discover-place","data":{"events":[{"calendar":{"api_id":"cal-1234567890abc"}}]}}}}</script>',
    ),
    null,
  );
  assert.equal(extractLumaCalendarId("<meta content='cal-HuvYyhQC9ZdBQ3t'>"), null);
  assert.equal(extractLumaCalendarId("<html>no calendar here</html>"), null);
});

test("luma: lumaIcsUrl validates calendar ID format", () => {
  assert.equal(
    lumaIcsUrl("cal-C26fNULdOE3mMWX"),
    "https://api2.luma.com/ics/get?entity=calendar&id=cal-C26fNULdOE3mMWX",
  );
  assert.equal(lumaIcsUrl("not-a-cal"), null);
  assert.equal(lumaIcsUrl("cal-abc&x=1"), null);
});

test("luma: resolveLumaFeedUrl resolves valid calendars, handles redirects, and fails open", async () => {
  const okFetch = async () =>
    new Response('{"calendar_api_id":"cal-C26fNULdOE3mMWX"}', {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  assert.equal(
    await resolveLumaFeedUrl("https://luma.com/fw3", okFetch),
    "https://api2.luma.com/ics/get?entity=calendar&id=cal-C26fNULdOE3mMWX",
  );
  assert.equal(await resolveLumaFeedUrl("https://example.com/fw3", okFetch), null);

  let step = 0;
  const redirectOk = async (url) => {
    step += 1;
    if (step === 1) {
      return new Response("", { status: 302, headers: { location: "https://luma.com/fw3" } });
    }
    assert.equal(url, "https://luma.com/fw3");
    return new Response('{"calendar_api_id":"cal-C26fNULdOE3mMWX"}', { status: 200 });
  };
  assert.equal(
    await resolveLumaFeedUrl("https://lu.ma/fw3", redirectOk),
    "https://api2.luma.com/ics/get?entity=calendar&id=cal-C26fNULdOE3mMWX",
  );

  const redirectEvil = async () =>
    new Response("", { status: 302, headers: { location: "https://evil.example/fw3" } });
  assert.equal(await resolveLumaFeedUrl("https://luma.com/fw3", redirectEvil), null);

  const tooBig = async () =>
    new Response("x", { status: 200, headers: { "content-length": String(6 * 1024 * 1024) } });
  assert.equal(await resolveLumaFeedUrl("https://luma.com/fw3", tooBig), null);

  const failFetch = async () => new Response("nope", { status: 404 });
  assert.equal(await resolveLumaFeedUrl("https://luma.com/missing", failFetch), null);
});

test("aggregate: isFeedCapableSource and resolveFeedUrl handle explicit and Luma sources", async () => {
  const explicit = { id: "a", kind: "ics", url: "https://example.org", feed_url: "https://example.org/cal.ics" };
  const lumaNoFeed = { id: "b", kind: "luma", url: "https://luma.com/fw3" };
  const webOnly = { id: "c", kind: "web", url: "https://example.org" };
  assert.equal(isFeedCapableSource(explicit), true);
  assert.equal(isFeedCapableSource(lumaNoFeed), true);
  assert.equal(isFeedCapableSource(webOnly), false);

  let called = 0;
  const mockFetch = async () => {
    called += 1;
    return new Response('{"api_id":"cal-C26fNULdOE3mMWX"}', { status: 200 });
  };
  assert.equal(await resolveFeedUrl(explicit, mockFetch), "https://example.org/cal.ics");
  assert.equal(called, 0, "explicit feed_url short-circuits without fetching");
  assert.equal(
    await resolveFeedUrl(lumaNoFeed, mockFetch),
    "https://api2.luma.com/ics/get?entity=calendar&id=cal-C26fNULdOE3mMWX",
  );
  assert.equal(called, 1);
  assert.equal(await resolveFeedUrl(webOnly, mockFetch), null);
});

// --------------------------------------------------------------------------
// Automated new-source onboarding

test("onboard-source: parseIssueForm extracts add-source.yml sections and strips _No response_", () => {
  const body = [
    "### Organization or feed name",
    "Boulder Founder Breakfast",
    "",
    "### Public page",
    "https://luma.com/founder-breakfast",
    "",
    "### ICS or RSS feed URL, if one exists",
    "_No response_",
    "",
    "### Source kind",
    "luma",
    "",
    "### Region",
    "photon-mountain (Boulder, Golden, Arvada, Denver)",
    "",
    "### Is every event this org posts a startup event?",
    "yes: a startup organization",
  ].join("\n");
  assert.deepEqual(parseIssueForm(body), {
    name: "Boulder Founder Breakfast",
    url: "https://luma.com/founder-breakfast",
    feed_url: "",
    kind: "luma",
    region: "photon-mountain (Boulder, Golden, Arvada, Denver)",
    trusted: "yes: a startup organization",
  });
});

test("onboard-source: URL and IP guards reject private, local, credentialed, and non-HTTPS targets", () => {
  assert.equal(isSafePublicHttpsUrl("https://luma.com/fw3"), true);
  assert.equal(isSafePublicHttpsUrl("http://luma.com/fw3"), false);
  assert.equal(isSafePublicHttpsUrl("https://user:pw@example.org/cal.ics"), false);
  assert.equal(isSafePublicHttpsUrl("https://localhost/cal.ics"), false);
  assert.equal(isSafePublicHttpsUrl("https://localhost./cal.ics"), false);
  assert.equal(isSafePublicHttpsUrl("https://sub.localhost/cal.ics"), false);
  assert.equal(isSafePublicHttpsUrl("https://internal.local/cal.ics"), false);
  assert.equal(isSafePublicHttpsUrl("https://internal.local./cal.ics"), false);
  assert.equal(isSafePublicHttpsUrl("https://metadata.google.internal./cal.ics"), false);
  assert.equal(isSafePublicHttpsUrl("https://example.org:22/cal.ics"), false);
  assert.equal(isSafePublicHttpsUrl("https://example.org/a|b"), false);
  assert.equal(isSafePublicHttpsUrl("https://169.254.169.254/latest/meta-data"), false);
  assert.equal(isSafePublicHttpsUrl("https://127.0.0.1/cal.ics"), false);
  assert.equal(isSafePublicHttpsUrl("https://[::1]/cal.ics"), false);
  assert.equal(isPublicIp("8.8.8.8"), true);
  assert.equal(isPublicIp("2606:2800:220:1:248:1893:25c8:1946"), true);
  for (const ip of [
    "10.0.0.1",
    "172.16.0.1",
    "192.0.0.1",
    "192.0.2.1",
    "192.168.1.5",
    "198.18.0.1",
    "198.51.100.1",
    "203.0.113.1",
    "100.64.0.1",
    "0:0:0:0:0:0:0:1",
    "0::1",
    "0:0:0:0:0:0:0:0",
    "0:0:0:0:0:ffff:127.0.0.1",
    "::ffff:127.0.0.1",
    "::127.0.0.1",
    "64:ff9b::127.0.0.1",
    "2002:7f00:0001::1",
    "2001:db8::1",
    "100::1",
    "fc00::1",
    "0fc0::1",
    "00fd::1",
    "0fe8::1",
    "fe80::1",
    "fec0::1",
    "::1%lo0",
    "0:0:0:0:0:0:0:1%lo0",
  ]) {
    assert.equal(isPublicIp(ip), false, `must reject non-public IP ${ip}`);
  }
  assert.equal(deriveMeetupFeedUrl("https://www.meetup.com/boulder-startups/"), "https://www.meetup.com/boulder-startups/events/ical/");
  assert.equal(deriveMeetupFeedUrl("https://www.meetup.com/boulder-startups/?utm_source=share"), "https://www.meetup.com/boulder-startups/events/ical/");
  assert.equal(deriveMeetupFeedUrl("https://example.org/meetup"), null);
});

test("onboard-source: validates, detects cross-host duplicates, blocks email/linebreaks, and round-trips YAML keywords", () => {
  const existing = [
    { id: "fw3", name: "FW3", kind: "luma", url: "https://www.luma.com/fw3", feed_url: "https://api2.luma.com/ics/get?entity=calendar&id=cal-C26fNULdOE3mMWX" },
  ];
  assert.equal(
    validateAndBuildSource(
      { name: "FW3 Copy", url: "https://luma.com/fw3/", kind: "luma", region: "photon-mountain", trusted: "yes: a startup organization" },
      existing,
    ).status,
    "duplicate",
  );
  assert.equal(
    validateAndBuildSource(
      { name: "FW3 LuMa Copy", url: "https://lu.ma/fw3", kind: "luma", region: "photon-mountain" },
      existing,
    ).status,
    "duplicate",
  );
  assert.ok(
    findDuplicateSource(
      { id: "other", url: "https://example.org/fw3", feed_url: "https://api2.luma.com/ics/get?entity=calendar&id=cal-C26fNULdOE3mMWX" },
      existing,
    ),
    "post-probe duplicate detection matches feed_url",
  );

  assert.equal(
    validateAndBuildSource(
      { name: "Test " + "user" + "@" + "example.org", url: "https://example.org/events", kind: "web", region: "statewide" },
      existing,
    ).status,
    "invalid",
  );
  assert.equal(
    validateAndBuildSource(
      { name: "Valid Org", url: "https://example.org/events?u=" + "alice" + "@" + "example.org", kind: "web", region: "statewide" },
      existing,
    ).status,
    "invalid",
  );
  assert.equal(
    validateAndBuildSource(
      { name: "Bad\u2028Name", url: "https://example.org/events", kind: "web", region: "statewide" },
      existing,
    ).status,
    "invalid",
  );
  assert.equal(
    validateAndBuildSource(
      { name: "Foo\\Bar", url: "https://example.org/events", kind: "web", region: "statewide" },
      existing,
    ).status,
    "invalid",
  );
  assert.equal(
    validateAndBuildSource(
      { name: 'Test "quoted" Org', url: "https://example.org/events", kind: "web", region: "statewide" },
      existing,
    ).status,
    "invalid",
  );

  for (const name of ["true", "false", "123", "Foo:", "Front Range AI: Founders"]) {
    const ok = validateAndBuildSource(
      {
        name,
        url: `https://example.org/${slugifySourceId(name) || "org"}`,
        feed_url: "https://example.org/events.ics",
        kind: "ics",
        region: "photon-mountain (Boulder, Golden, Arvada, Denver)",
        trusted: "yes: a startup organization",
      },
      existing,
    );
    assert.equal(ok.status, "ready", name);
    assert.equal(ok.entry.trusted_startup_org, false);
    const yaml = formatSourceYaml(ok.entry);
    const parsed = parseSourcesYaml(yaml);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].name, name);
    assert.equal(parsed[0].trusted_startup_org, false);
    assert.equal(parsed[0].region, "photon-mountain");
  }
});

test("onboard-source: fetchPublicIcs pins DNS, rejects mixed private records, enforces redirect & size caps", async () => {
  const makeMockRequest = (responder) => (opts, onRes) => {
    const req = new EventEmitter();
    req.destroy = (err) => req.emit("error", err ?? new Error("destroyed"));
    req.end = () => {
      // Confirm pinned lookup callback supplies validated IP for both signatures.
      opts.lookup(opts.hostname, {}, (err, addr, fam) => {
        assert.equal(err, null);
        assert.equal(addr, "93.184.216.34");
        assert.equal(fam, 4);
      });
      opts.lookup(opts.hostname, { all: true }, (err, list) => {
        assert.equal(err, null);
        assert.equal(list[0].address, "93.184.216.34");
      });
      const res = new EventEmitter();
      const { statusCode = 200, headers = {}, body = "" } = responder(opts);
      res.statusCode = statusCode;
      res.headers = headers;
      res.resume = () => {};
      res.destroy = () => {};
      onRes(res);
      queueMicrotask(() => {
        if (body) res.emit("data", Buffer.from(body));
        res.emit("end");
      });
    };
    return req;
  };

  await assert.rejects(
    fetchPublicIcs("https://example.org/cal.ics", {
      lookupFn: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
      requestFn: makeMockRequest(() => ({ body: "BEGIN:VCALENDAR" })),
    }),
    /non-public IP/,
  );

  const ok = await fetchPublicIcs("https://example.org/cal.ics", {
    lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    requestFn: makeMockRequest(() => ({ body: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n" })),
  });
  assert.match(ok, /BEGIN:VCALENDAR/);

  let hops = 0;
  await assert.rejects(
    fetchPublicIcs("https://example.org/loop", {
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
      requestFn: makeMockRequest(() => ({ statusCode: 302, headers: { location: `/loop-${++hops}` } })),
    }),
    /too many redirects/,
  );

  await assert.rejects(
    fetchPublicIcs("https://example.org/big.ics", {
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
      maxBytes: 10,
      requestFn: makeMockRequest(() => ({ body: "BEGIN:VCALENDAR-TOO-LARGE" })),
    }),
    /exceeds 10 bytes/,
  );
});

test("onboard-source: probeEntry handles valid ICS, non-ICS, missing ICS feed, and broken Luma page", async () => {
  const icsOk = await probeEntry(
    { name: "Demo", kind: "ics", url: "https://example.org", feed_url: "https://example.org/cal.ics", region: "photon-mountain" },
    new Date("2026-12-01T00:00:00Z"),
    {
      fetchIcsFn: async () => [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:1@example.org",
        "DTSTART:20261210T180000Z",
        "DTEND:20261210T200000Z",
        "SUMMARY:Boulder Startup Pitch Night",
        "LOCATION:Boulder, CO",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    },
  );
  assert.equal(icsOk.ok, true);
  assert.equal(icsOk.probeStatus, "valid_ics");
  assert.equal(icsOk.upcomingAccepted, 1);

  const notIcs = await probeEntry(
    { name: "Bad", kind: "ics", url: "https://example.org", feed_url: "https://example.org/page", region: "photon-mountain" },
    new Date(),
    { fetchIcsFn: async () => "<html>nope</html>" },
  );
  assert.equal(notIcs.ok, false);
  assert.equal(notIcs.probeStatus, "not_ics");

  const missingIcs = await probeEntry({ name: "NoFeed", kind: "ics", url: "https://example.org", region: "photon-mountain" });
  assert.equal(missingIcs.ok, false);
  assert.equal(missingIcs.probeStatus, "missing_feed_url");

  const brokenLuma = await probeEntry(
    { name: "Ghost", kind: "luma", url: "https://luma.com/ghost", region: "photon-mountain" },
    new Date(),
    { resolveLumaFn: async () => null },
  );
  assert.equal(brokenLuma.ok, false);
  assert.equal(brokenLuma.probeStatus, "luma_resolve_failed");
});
