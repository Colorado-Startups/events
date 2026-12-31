#!/usr/bin/env node
// aggregate.mjs: the Eventus pipeline. Reads the sources in sources.yaml,
// expands every ICS feed it can fetch, merges the curated community events,
// filters for Colorado startup relevance, deduplicates across sources and
// writes dist/events.json, dist/calendar.ics and dist/feed.xml.
//
//   node scripts/aggregate.mjs --offline   build from data/community-events.json
//                                          alone; deterministic, no network (CI)
//   node scripts/aggregate.mjs             live: fetch every feed_url fail-open
//
// Zero dependencies, Node 20+ standard library only.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFeed } from "./lib/ics-parser.mjs";
import { isLumaUrl, resolveLumaFeedUrl } from "./lib/luma.mjs";
import { relevanceOf } from "./lib/relevance.mjs";
import { dedupe, regionOf } from "./lib/dedup.mjs";
import { buildIcs, regionCalName } from "./lib/ics-builder.mjs";
import { buildRss } from "./lib/rss-builder.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TIME_ZONE = "America/Denver";
const WINDOW_DAYS = 90;
// The offline build is byte-deterministic so CI diffs stay quiet.
const OFFLINE_NOW = new Date("2026-01-01T00:00:00.000Z");
export const LOCKED_REGIONS = [
  "photon-mountain",
  "fluxon-ridge",
  "plasma-prairie",
  "neuron-basin",
  "graviton-upland",
  "therma-mesa",
  "zeolite-plateau",
];

// --------------------------------------------------------------------------
// sources.yaml: a flat list of key-value maps, parsed without a dependency

/** Reads the flat `- key: value` list structure of sources.yaml. */
export function parseSourcesYaml(text) {
  const sources = [];
  let current = null;
  for (const raw of String(text).split("\n")) {
    if (!raw.trim() || raw.trimStart().startsWith("#")) continue;
    const item = /^-\s+([a-z_]+):\s*(.*)$/.exec(raw.trim());
    if (item) {
      current = {};
      sources.push(current);
      current[item[1]] = scalar(item[2]);
      continue;
    }
    const kv = /^([a-z_]+):\s*(.*)$/.exec(raw.trim());
    if (kv && current) current[kv[1]] = scalar(kv[2]);
  }
  return sources;
}

function scalar(text) {
  const v = String(text ?? "").trim();
  if (v === "true") return true;
  if (v === "false") return false;
  if (!v) return undefined;
  return v.replace(/^["']|["']$/g, "");
}

// --------------------------------------------------------------------------
// Event records

let seq = 0;
function geoFields(src) {
  const out = {};
  if (typeof src?.address === "string" && src.address.trim()) out.address = src.address.trim();
  if (
    typeof src?.lat === "number" &&
    Number.isFinite(src.lat) &&
    Math.abs(src.lat) <= 90 &&
    typeof src?.lon === "number" &&
    Number.isFinite(src.lon) &&
    Math.abs(src.lon) <= 180
  ) {
    out.lat = src.lat;
    out.lon = src.lon;
  }
  if (typeof src?.geo_source === "string" && src.geo_source.trim()) out.geo_source = src.geo_source.trim();
  if (typeof src?.placement === "string" && src.placement.trim()) out.placement = src.placement.trim();
  if (typeof src?.distance_km === "number" && Number.isFinite(src.distance_km)) out.distance_km = src.distance_km;
  return out;
}

/** Shapes one occurrence of one feed series into an event record. */
function recordFromOccurrence(source, feedSource, occurrence) {
  return {
    id: `${source.uid}#${occurrence.start}`,
    title: source.title,
    start: occurrence.start,
    end: occurrence.end,
    allDay: occurrence.allDay,
    startUtc: new Date(occurrence.startUtc).toISOString(),
    location: source.location ?? "",
    url: source.url ?? "",
    description: String(source.description ?? "").slice(0, 1500),
    inPerson: Boolean(source.inPerson),
    organizer: feedSource.name,
    source_name: feedSource.name,
    category: feedSource.default_category ?? "community",
    region: feedSource.region ?? "statewide",
    ...geoFields(source),
  };
}

/** A curated community event record, normalized to the same shape. */
function recordFromCommunity(event) {
  seq += 1;
  return {
    id: event.id ?? `community:${seq}`,
    title: event.title,
    start: event.start,
    end: event.end ?? event.start,
    allDay: Boolean(event.allDay),
    startUtc: Number.isNaN(Date.parse(event.start)) ? undefined : new Date(event.start).toISOString(),
    location: event.location ?? "",
    url: event.url ?? "",
    description: String(event.description ?? "").slice(0, 1500),
    inPerson: Boolean(event.inPerson),
    organizer: event.organizer ?? "",
    source_name: event.source_name ?? "community",
    category: event.category ?? "community",
    region: event.region ?? "statewide",
    ...geoFields(event),
  };
}

function normVenueKey(text) {
  return String(text ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

async function readVenueGeo(root = ROOT) {
  try {
    const raw = await readFile(path.join(root, "data", "venue-geo.json"), "utf8");
    const parsed = JSON.parse(raw);
    const out = new Map();
    for (const [key, val] of Object.entries(parsed?.venues ?? {})) {
      if (val && typeof val === "object") out.set(normVenueKey(key), val);
    }
    return out;
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return new Map();
    }
    throw err;
  }
}

export function applyVenueGeo(event, venues) {
  if (!event.location || event.placement === "inside" || event.placement === "surrounding") return event;
  const hit = venues.get(normVenueKey(event.location));
  if (!hit) return event;
  const next = { ...event, ...geoFields(hit) };
  if (typeof hit.region === "string" && hit.region.trim()) next.region = hit.region.trim();
  return next;
}

// --------------------------------------------------------------------------
// Fetching

/** True when a source has an explicit ICS feed_url or a supported Luma URL. */
export function isFeedCapableSource(source) {
  return Boolean(source?.feed_url) || (source?.kind === "luma" && isLumaUrl(source?.url));
}

/** Resolves a source's ICS feed URL directly or via Luma auto-discovery. */
export async function resolveFeedUrl(source, fetchImpl = fetch) {
  if (source?.feed_url) return source.feed_url;
  if (source?.kind === "luma" && isLumaUrl(source?.url)) {
    return await resolveLumaFeedUrl(source.url, fetchImpl);
  }
  return null;
}

/** Fetches one feed, fail-open: null on any problem, with a note on stderr. */
async function fetchFeed(source, fetchImpl = fetch) {
  const feedUrl = await resolveFeedUrl(source, fetchImpl);
  if (!feedUrl) {
    console.error(`aggregate: warn: ${source.id}: could not resolve feed URL; skipped`);
    return null;
  }
  try {
    const res = await fetchImpl(feedUrl, {
      headers: { "user-agent": "eventus/1.0 (coloradostartups.org; events aggregator)" },
      signal: AbortSignal.timeout(20_000),
      redirect: "follow",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } catch (err) {
    console.error(`aggregate: warn: ${source.id}: fetch failed (${err.message}); skipped`);
    return null;
  }
}

/** The windowed events of one ICS feed source, relevance-filtered. */
function eventsFromFeed(text, source, window) {
  const trusted = source.trusted_startup_org === true;
  const { sources, occurrences, notes } = readFeed(text, window);
  for (const note of notes) console.error(`aggregate: note: ${source.id}: ${note.uid}: ${note.reason}`);
  const out = [];
  const dropped = [];
  for (const occ of occurrences) {
    const src = sources[occ.sourceIndex];
    const record = recordFromOccurrence(src, source, occ);
    const verdict = relevanceOf(record, { trusted });
    if (verdict.accept) out.push(record);
    else dropped.push(`${record.title} (${verdict.reason})`);
  }
  for (const title of [...new Set(dropped)]) console.error(`aggregate: filtered out of ${source.id}: ${title}`);
  return out;
}

// --------------------------------------------------------------------------
// The pipeline

async function readCommunity() {
  const text = await readFile(path.join(ROOT, "data", "community-events.json"), "utf8");
  const doc = JSON.parse(text);
  return (doc.events ?? []).map(recordFromCommunity).filter((e) => {
    const verdict = relevanceOf(e, { trusted: true });
    if (!verdict.accept) console.error(`aggregate: community event filtered: ${e.title} (${verdict.reason})`);
    return verdict.accept;
  });
}

export async function aggregate({ offline = false, now = new Date() } = {}) {
  const fixed = offline;
  const buildNow = fixed ? OFFLINE_NOW : now;
  const sourcesText = await readFile(path.join(ROOT, "sources.yaml"), "utf8");
  const sources = parseSourcesYaml(sourcesText);
  const feedSources = sources.filter(isFeedCapableSource);
  const venues = await readVenueGeo();

  const all = await readCommunity();
  const stats = { feedsRead: 0, feedsFailed: 0 };

  if (!offline) {
    const fromMs = now.getTime();
    const toMs = fromMs + WINDOW_DAYS * 86_400_000;
    const window = { fromMs, toMs, timeZone: TIME_ZONE };
    for (const source of feedSources) {
      const text = await fetchFeed(source);
      if (text === null) {
        stats.feedsFailed += 1;
        continue;
      }
      try {
        all.push(...eventsFromFeed(text, source, window));
        stats.feedsRead += 1;
      } catch (err) {
        stats.feedsFailed += 1;
        console.error(`aggregate: warn: ${source.id}: not a readable feed (${err.message}); skipped`);
      }
    }
  }

  // Apply verified venue coordinates and polygon placement when available;
  // only fall back to city-string matching when placement is unset.
  const enriched = all.map((raw) => {
    const e = applyVenueGeo(raw, venues);
    if (e.placement !== "inside" && e.placement !== "surrounding") {
      const inferred = regionOf(e.location);
      if (inferred) e.region = inferred;
    }
    return e;
  });
  const events = dedupe(enriched.filter((e) => e.title && e.start));
  const doc = {
    generatedAt: buildNow.toISOString(),
    mode: offline ? "offline" : "live",
    timeZone: TIME_ZONE,
    counts: { events: events.length, sources: sources.length, feedsRead: stats.feedsRead, feedsFailed: stats.feedsFailed },
    events,
  };
  return { doc, events, buildNow };
}

async function main(argv) {
  const offline = argv.includes("--offline");
  const { doc, events, buildNow } = await aggregate({ offline });
  const dist = path.join(ROOT, "dist");
  const calDir = path.join(dist, "calendars");
  await mkdir(calDir, { recursive: true });
  await writeFile(path.join(dist, "events.json"), `${JSON.stringify(doc, null, 2)}\n`);
  await writeFile(path.join(dist, "calendar.ics"), buildIcs(events, { now: buildNow }));
  for (const regionId of LOCKED_REGIONS) {
    const regional = events.filter((e) => e.region === regionId);
    await writeFile(
      path.join(calDir, `${regionId}.ics`),
      buildIcs(regional, { now: buildNow, calName: regionCalName(regionId) }),
    );
  }
  await writeFile(path.join(dist, "feed.xml"), buildRss(events, { now: buildNow }));
  console.log(
    `aggregate: ${doc.mode}: ${doc.counts.events} events from ${doc.counts.sources} sources` +
      (offline ? "" : ` (${doc.counts.feedsRead} feeds read, ${doc.counts.feedsFailed} failed)`),
  );
  console.log("aggregate: wrote dist/events.json, dist/calendar.ics, dist/calendars/*.ics, dist/feed.xml");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`aggregate: failed: ${err.message}`);
    process.exit(1);
  });
}
