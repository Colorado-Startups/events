// mcp/core.mjs: pure, dependency-free Eventus MCP definitions and tool logic.
// Zero Node builtins or import.meta.url so both Node stdio and Cloudflare Workers
// (workerd) share one implementation cleanly.

export const SERVER_INFO = {
  name: "eventus-local",
  version: "1.0.0",
  title: "Eventus by Colorado Startups (local, offline)",
};

export const ICS_URL = "https://coloradostartups.org/calendar.ics";
export function subscribeLinksFor(icsUrl = ICS_URL) {
  const webcalUrl = String(icsUrl || ICS_URL).replace(/^https?:\/\//i, "webcal://");
  return {
    google: "https://calendar.google.com/calendar/render?cid=" + encodeURIComponent(webcalUrl),
    apple: webcalUrl,
    outlook:
      "https://outlook.live.com/calendar/0/addfromweb?url=" +
      encodeURIComponent(webcalUrl) +
      "&name=Colorado%20Startups%20Events",
    outlook365:
      "https://outlook.office.com/calendar/0/addfromweb?url=" +
      encodeURIComponent(webcalUrl) +
      "&name=Colorado%20Startups%20Events",
    ics: icsUrl || ICS_URL,
  };
}

export const SUBSCRIBE_LINKS = subscribeLinksFor(ICS_URL);

export const REGIONS = {
  "photon-mountain": "Boulder, Golden, Arvada, Denver",
  "fluxon-ridge": "Colorado Springs, Fountain",
  "plasma-prairie": "Fort Collins, Loveland, Windsor",
  "neuron-basin": "Aurora (Fitzsimons / CU Anschutz)",
  "graviton-upland": "Centennial, Englewood, Lone Tree, Aurora Airport / DIA corridor",
  "therma-mesa": "Durango, Cortez, Pagosa Springs, Telluride, Southwest Colorado",
  "zeolite-plateau": "Grand Junction, Fruita, Palisade, Western Slope",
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
    description: "Colorado startup events in one locked region: photon-mountain, fluxon-ridge, plasma-prairie, neuron-basin, graviton-upland, therma-mesa, zeolite-plateau or statewide.",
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

const DAY = 86_400_000;
const TIME_ZONE = "America/Denver";
export const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const asText = (obj) => ({ content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }] });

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
  const utc = civilMs - (at(civilMs) - civilMs);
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

/** The tool logic, pure for tests and Cloudflare Workers: events and clock come in as arguments. */
export function answerTool(name, args = {}, events = [], now = () => new Date(), meta = {}) {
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
      return asText({
        links: subscribeLinksFor(meta?.calendarUrl ?? ICS_URL),
        note: "The ICS link works in any RFC 5545 client; refresh is every 6 hours.",
      });
    case "event_details": {
      const hit = events.find((e) => e.id === args.id);
      return hit ? asText(hit) : asText(`no event with id "${args.id}"; search first and copy the id exactly`);
    }
    default:
      return { content: [{ type: "text", text: `unknown tool "${name}"` }], isError: true };
  }
}

/** The protocol version to answer with: the client's when supported, else the newest we speak. */
export function negotiateProtocol(requested) {
  return SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
}
