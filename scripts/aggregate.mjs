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
import { relevanceOf } from "./lib/relevance.mjs";
import { dedupe, regionOf } from "./lib/dedup.mjs";
import { buildIcs } from "./lib/ics-builder.mjs";
import { buildRss } from "./lib/rss-builder.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TIME_ZONE = "America/Denver";
const WINDOW_DAYS = 90;
// The offline build is byte-deterministic so CI diffs stay quiet.
const OFFLINE_NOW = new Date("2026-01-01T00:00:00.000Z");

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
  };
}

// --------------------------------------------------------------------------
// Fetching

/** Fetches one feed, fail-open: null on any problem, with a note on stderr. */
async function fetchFeed(source) {
  try {
    const res = await fetch(source.feed_url, {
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
  const feedSources = sources.filter((s) => s.feed_url);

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

  // A city named in the location fixes the region (the Colorado Startups
  // definitions); the source's region is only the fallback.
  for (const e of all) {
    const inferred = regionOf(e.location);
    if (inferred) e.region = inferred;
  }
  const events = dedupe(all.filter((e) => e.title && e.start));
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
  await mkdir(dist, { recursive: true });
  await writeFile(path.join(dist, "events.json"), `${JSON.stringify(doc, null, 2)}\n`);
  await writeFile(path.join(dist, "calendar.ics"), buildIcs(events, { now: buildNow }));
  await writeFile(path.join(dist, "feed.xml"), buildRss(events, { now: buildNow }));
  console.log(
    `aggregate: ${doc.mode}: ${doc.counts.events} events from ${doc.counts.sources} sources` +
      (offline ? "" : ` (${doc.counts.feedsRead} feeds read, ${doc.counts.feedsFailed} failed)`),
  );
  console.log("aggregate: wrote dist/events.json, dist/calendar.ics, dist/feed.xml");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`aggregate: failed: ${err.message}`);
    process.exit(1);
  });
}
