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
import { buildRss, escapeXml } from "./lib/rss-builder.mjs";
import { parseSourcesYaml } from "./aggregate.mjs";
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

test("regions: the Colorado Startups definitions map cities to regions", () => {
  // photon-mountain: Boulder, Golden, Arvada and Denver metro cities
  for (const city of ["Denver", "Boulder", "Golden", "Arvada", "Lakewood", "Westminster", "Broomfield", "Englewood", "Littleton"]) {
    assert.equal(regionOf(`${city}, CO`), "photon-mountain", `${city} is photon-mountain`);
  }
  // fusion-canyon: Northern Colorado
  for (const city of ["Fort Collins", "Loveland", "Windsor"]) {
    assert.equal(regionOf(`${city}, CO`), "fusion-canyon", `${city} is fusion-canyon`);
  }
  // space-peak: the Pikes Peak area
  for (const city of ["Colorado Springs", "Fountain"]) {
    assert.equal(regionOf(`${city}, CO`), "space-peak", `${city} is space-peak`);
  }
  assert.equal(regionOf("online"), "", "no city means no inference");
});

test("regions: offline build labels Denver and Golden events photon-mountain", () => {
  const doc = JSON.parse(readFileSync(path.join(ROOT, "dist", "events.json"), "utf8"));
  const denver = doc.events.find((e) => /denver/i.test(e.location ?? ""));
  const golden = doc.events.find((e) => /golden/i.test(e.location ?? ""));
  assert.equal(denver?.region, "photon-mountain", `${denver?.title} in Denver is photon-mountain`);
  assert.equal(golden?.region, "photon-mountain", `${golden?.title} in Golden is photon-mountain`);
  const springs = doc.events.find((e) => /colorado springs/i.test(e.location ?? ""));
  assert.equal(springs?.region, "space-peak", `${springs?.title} in Colorado Springs is space-peak`);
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
  const xml = buildRss(SAMPLE, { now: new Date("2026-01-01T00:00:00Z") });
  assert.match(xml, /<rss version="2\.0">/);
  assert.match(xml, /<title>Colorado Startups Events<\/title>/);
  assert.match(xml, /<item>/);
  assert.match(xml, /<pubDate>Tue, 03 Nov 2026 23:00:00 GMT<\/pubDate>/);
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
    assert.ok(["photon-mountain", "space-peak", "fusion-canyon", "statewide"].includes(s.region), `${s.id} region is valid`);
    assert.equal(typeof s.trusted_startup_org, "boolean", `${s.id} trusted_startup_org is boolean`);
    assert.ok(s.default_category, `${s.id} has a default_category`);
  }
  const ids = sources.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, "ids are unique");
  const ics = sources.find((s) => s.id === "colorado-startups-calendar");
  assert.match(ics.feed_url, /^https:\/\/calendar\.google\.com\//);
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
