#!/usr/bin/env node
// mcp/stdio-server.mjs: the optional local, offline Eventus MCP server.
// Speaks MCP (JSON-RPC 2.0) over stdin and stdout, reading the build output
// in dist/events.json. Zero dependencies; Node 20+ standard library only.
//
// Run `node scripts/aggregate.mjs --offline` first, then point any MCP
// client at this file as a stdio server. The hosted, always-fresh version
// lives at https://coloradostartups.org/mcp/eventus; this local copy exists
// for offline use and for testing.
//
// Eventus is an AI agent run by Colorado Startups. Read-only: it lists
// events, it never registers, emails or writes anything.

import { createInterface } from "node:readline";
import { readFileSync, existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIST = path.join(ROOT, "dist", "events.json");

export const SERVER_INFO = {
  name: "eventus-local",
  version: "1.0.0",
  title: "Eventus by Colorado Startups (local, offline)",
};

const ICS_URL = "https://coloradostartups.org/calendar.ics";
const WEBCAL_URL = "webcal://coloradostartups.org/calendar.ics";
const SUBSCRIBE_LINKS = {
  google: "https://calendar.google.com/calendar/render?cid=" + encodeURIComponent(WEBCAL_URL),
  apple: WEBCAL_URL,
  outlook:
    "https://outlook.live.com/calendar/0/addfromweb?url=" +
    encodeURIComponent(WEBCAL_URL) +
    "&name=Colorado%20Startups%20Events",
  outlook365:
    "https://outlook.office.com/calendar/0/addfromweb?url=" +
    encodeURIComponent(WEBCAL_URL) +
    "&name=Colorado%20Startups%20Events",
  ics: ICS_URL,
};

const REGIONS = {
  "photon-mountain": "Boulder, Golden, Arvada, Denver",
  "space-peak": "Colorado Springs, Fountain",
  "fusion-canyon": "Fort Collins, Loveland, Windsor",
  "genome-basin": "Aurora (Fitzsimons / CU Anschutz)",
  "aero-plateau": "Centennial, Englewood, Lone Tree, Aurora Airport / DIA corridor",
  "therma-mesa": "Durango, Cortez, Pagosa Springs, Telluride, Southwest Colorado",
  statewide: "online and statewide events across Colorado",
};

export const TOOLS = [
  {
    name: "search_events",
    description: "Search Colorado startup events by topic, city or organizer.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "text to match in title, location, organizer or description" },
        limit: { type: "number", description: "max results, 1 to 25, default 10" },
      },
      required: ["query"],
    },
  },
  {
    name: "this_week",
    description: "Colorado startup events in the next 7 days.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "events_by_region",
    description: "Colorado startup events in one locked region: photon-mountain, space-peak, fusion-canyon, genome-basin, aero-plateau, therma-mesa or statewide.",
    inputSchema: {
      type: "object",
      properties: {
        region: {
          type: "string",
          enum: Object.keys(REGIONS),
          description: Object.entries(REGIONS)
            .map(([slug, where]) => `${slug}: ${where}`)
            .join("; "),
        },
      },
      required: ["region"],
    },
  },
  {
    name: "calendar_subscribe_links",
    description: "One-click calendar subscribe links for Google, Apple and Outlook.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "event_details",
    description: "Full details of one event by its id.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
];

function loadEvents() {
  if (!existsSync(DIST)) {
    return { error: "dist/events.json is missing; run `node scripts/aggregate.mjs --offline` first", events: [] };
  }
  try {
    const doc = JSON.parse(readFileSync(DIST, "utf8"));
    return { events: doc.events ?? [], generatedAt: doc.generatedAt };
  } catch (err) {
    return { error: `dist/events.json does not parse (${err.message})`, events: [] };
  }
}

const DAY = 86_400_000;
const TIME_ZONE = "America/Denver";

const asText = (obj) => ({ content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }] });

// Denver wall-clock conversion, standard library only: same idea as the
// pipeline's zonedToUtc, duplicated here so this runner stays self-contained.
function denverUtc(civilMs) {
  const parts = {};
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const at = (ms) => {
    for (const p of fmt.formatToParts(new Date(ms))) parts[p.type] = p.value;
    return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  };
  let utc = civilMs - (at(civilMs) - civilMs);
  const again = civilMs - (at(utc) - utc);
  return again !== utc ? again : utc;
}

/**
 * The instant the event is over, in ms, or null when nothing parses. An
 * all-day event ends at midnight after its final day in America/Denver.
 */
export function endMsOf(event) {
  if (event.allDay && /^\d{4}-\d{2}-\d{2}$/.test(event.end ?? "")) {
    return denverUtc(Date.parse(`${event.end}T00:00:00Z`) + DAY);
  }
  const end = Date.parse(event.end ?? "");
  if (!Number.isNaN(end)) return end;
  if (event.allDay && /^\d{4}-\d{2}-\d{2}$/.test(event.start ?? "")) {
    return denverUtc(Date.parse(`${event.start}T00:00:00Z`) + DAY);
  }
  const start = Date.parse(event.startUtc ?? event.start ?? "");
  return Number.isNaN(start) ? null : start;
}

/** The tool logic, pure for tests: events and the clock come in as arguments. */
export function answerTool(name, args, events, now, meta = {}) {
  return toolSwitch(name, args, events, now, meta);
}

function callTool(name, args = {}, now = () => new Date()) {
  const { events, error, generatedAt } = loadEvents();
  if (error) return asText(error);
  return toolSwitch(name, args, events, now, { generatedAt });
}

function toolSwitch(name, args, events, now, meta) {
  switch (name) {
    case "search_events": {
      const q = String(args.query ?? "").toLowerCase().trim();
      const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 25);
      const hits = events
        .filter((e) =>
          [e.title, e.location, e.organizer, e.description, e.category].some((f) => String(f ?? "").toLowerCase().includes(q)),
        )
        .slice(0, limit);
      return asText({ ...meta, count: hits.length, events: hits.map(summaryOf) });
    }
    case "this_week": {
      const nowMs = now().getTime();
      const week = nowMs + 7 * 86_400_000;
      const hits = events.filter((e) => {
        const startMs = Date.parse(e.startUtc ?? e.start ?? "");
        if (Number.isNaN(startMs) || startMs > week) return false;
        // Completed events are out; completion is the end time, and an
        // in-progress or all-day event still counts.
        const endMs = endMsOf(e);
        if (endMs !== null && endMs < nowMs) return false;
        return true;
      });
      return asText({ ...meta, count: hits.length, events: hits.map(summaryOf) });
    }
    case "events_by_region": {
      const region = String(args.region ?? "");
      if (!REGIONS[region]) return asText(`unknown region "${region}"; use one of ${Object.keys(REGIONS).join(", ")}`);
      const hits = events.filter((e) => e.region === region);
      return asText({ ...meta, count: hits.length, region, events: hits.map(summaryOf) });
    }
    case "calendar_subscribe_links":
      return asText({ links: SUBSCRIBE_LINKS, note: "The ICS link works in any RFC 5545 client; refresh is every 6 hours." });
    case "event_details": {
      const hit = events.find((e) => e.id === args.id);
      return hit ? asText(hit) : asText(`no event with id "${args.id}"; search first and copy the id exactly`);
    }
    default:
      return { content: [{ type: "text", text: `unknown tool "${name}"` }], isError: true };
  }
}

function summaryOf(e) {
  return {
    id: e.id,
    title: e.title,
    start: e.start,
    end: e.end,
    location: e.location,
    url: e.url,
    organizer: e.organizer,
    region: e.region,
    category: e.category,
    inPerson: e.inPerson,
  };
}

function reply(id, result) {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message) {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/** The protocol version to answer with: the client's when supported, else the newest we speak. */
export function negotiateProtocol(requested) {
  return SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
}

function handle(message) {
  let req;
  try {
    req = JSON.parse(message);
  } catch {
    return replyError(null, -32700, "parse error");
  }
  const { id, method, params } = req;
  switch (method) {
    case "initialize":
      return reply(id, {
        protocolVersion: negotiateProtocol(params?.protocolVersion),
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions:
          "Eventus is an AI agent run by Colorado Startups. Read-only Colorado startup events from public feeds.",
      });
    case "notifications/initialized":
    case "initialized":
    case "notifications/cancelled":
      return null;
    case "ping":
      return reply(id, {});
    case "tools/list":
      return reply(id, { tools: TOOLS });
    case "tools/call":
      return reply(id, callTool(params?.name, params?.arguments));
    default:
      if (id === undefined) return null; // a notification we do not use
      return replyError(id, -32601, `method not found: ${method}`);
  }
}

export { handle };

/** True when this file is the launched entry point, resolved through symlinks on both sides. */
function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
  }
}

if (isMain()) {
  const rl = createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const out = handle(line);
    if (out) process.stdout.write(`${out}\n`);
  });
}
