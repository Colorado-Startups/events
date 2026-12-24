// Eventus Worker: $0 Cloudflare Free Edge host for HTML calendar hub,
// events.json, RFC 5545 calendar.ics, RSS feed.xml, and Streamable HTTP /mcp.
// Runs completely in-memory with zero filesystem or Node-runtime reads at request time.

import distEvents from "../../dist/events.json" with { type: "json" };
import { buildIcs, validUrl } from "../../scripts/lib/ics-builder.mjs";
import { buildRss, isExpired } from "../../scripts/lib/rss-builder.mjs";
import { answerTool, ICS_URL, negotiateProtocol, TOOLS } from "../../mcp/core.mjs";

const WORKER_SERVER_INFO = {
  name: "eventus",
  version: "1.0.2",
  title: "Eventus by Colorado Startups",
};

const WORKER_INSTRUCTIONS =
  "Eventus is a Hero Agent run by Colorado Startups. It is read-only, powered by AI, can make mistakes, and answers only from Colorado startup event data.";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Session-Id",
};

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderHtml(bundle, origin, nowMs = Date.now()) {
  const events = (bundle.events ?? []).filter((ev) => !isExpired(ev, nowMs));
  const counts = new Map();
  for (const ev of events) counts.set(ev.region || "statewide", (counts.get(ev.region || "statewide") ?? 0) + 1);
  const regionRows = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([slug, n]) => `<tr><td><code>${esc(slug)}</code></td><td>${n}</td></tr>`)
    .join("");
  const eventRows = events
    .slice(0, 25)
    .map((ev) => {
      const safeUrl = validUrl(ev.url);
      return (
        `<li><strong>${esc(ev.title)}</strong> <span class="meta">${esc(ev.start)} | ${esc(ev.region || "statewide")}</span>` +
        (safeUrl ? ` <a href="${esc(safeUrl)}" rel="noopener">Details</a>` : "") +
        `</li>`
      );
    })
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Eventus Hub | Startup Events</title>
<style>
:root{color-scheme:only light;--bg:#FFFFFF;--surface:#F2F4F8;--ink:#001970;--dim:#384C8F;--rule:#D6DAE8;--gold:#FFD100}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,sans-serif}
main{max-width:56rem;margin:0 auto;padding:2rem 1rem}
.card{background:var(--surface);border:1px solid var(--rule);border-radius:10px;padding:1rem;margin:1rem 0}
.kpis{display:flex;gap:1rem;flex-wrap:wrap}
.kpi{background:var(--bg);border:1px solid var(--rule);border-radius:8px;padding:.75rem 1rem}
.btn{display:inline-block;background:var(--gold);color:var(--ink);font-weight:700;padding:.5rem .9rem;border-radius:6px;text-decoration:none}
table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:.4rem;border-bottom:1px solid var(--rule)}
.meta{color:var(--dim);font-size:.9rem}
</style>
</head>
<body>
<main>
<h1>Eventus Calendar Hub</h1>
<p>Eventus is a Hero Agent run by Colorado Startups. It is read-only, powered by AI, can make mistakes, and answers only from Colorado startup event data.</p>
<div class="kpis">
  <div class="kpi"><strong>${events.length}</strong> events indexed</div>
  <div class="kpi"><strong>${bundle.counts?.sources ?? 0}</strong> public sources</div>
  <div class="kpi"><strong>${esc(origin)}/mcp</strong> Streamable HTTP MCP</div>
</div>
<div class="card">
  <h2>Subscribe &amp; API Feeds</h2>
  <p><a class="btn" href="/calendar.ics">Subscribe calendar.ics</a> <a href="/events.json">events.json</a> | <a href="/feed.xml">feed.xml</a></p>
</div>
<div class="card">
  <h2>Events by Region</h2>
  <table><thead><tr><th>Region</th><th>Events</th></tr></thead><tbody>${regionRows}</tbody></table>
</div>
<div class="card">
  <h2>Upcoming Preview</h2>
  <ul>${eventRows}</ul>
</div>
</main>
</body>
</html>`;
}

function jsonRpcError(id, code, message) {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

function handleMcpMessage(raw, events, meta, now) {
  let req;
  try {
    req = JSON.parse(raw);
  } catch {
    return jsonRpcError(null, -32700, "parse error");
  }
  if (!req || typeof req !== "object" || Array.isArray(req)) {
    return jsonRpcError(null, -32600, "invalid request");
  }
  const { id, method, params } = req;
  switch (method) {
    case "initialize":
      return JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiateProtocol(params?.protocolVersion),
          capabilities: { tools: {} },
          serverInfo: WORKER_SERVER_INFO,
          instructions: WORKER_INSTRUCTIONS,
        },
      });
    case "notifications/initialized":
    case "initialized":
    case "notifications/cancelled":
      return null;
    case "ping":
      return JSON.stringify({ jsonrpc: "2.0", id, result: {} });
    case "tools/list":
      return JSON.stringify({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    case "tools/call":
      return JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: answerTool(params?.name, params?.arguments ?? {}, events, now, meta),
      });
    default:
      if (id === undefined) return null;
      return jsonRpcError(id, -32601, `method not found: ${method}`);
  }
}

export function createWorkerApp(bundle = distEvents, now = () => new Date()) {
  const events = bundle.events ?? [];
  const generatedAt = bundle.generatedAt ? new Date(bundle.generatedAt) : new Date("2026-01-01T00:00:00.000Z");

  return {
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      if (url.pathname === "/" && request.method === "GET") {
        return new Response(renderHtml(bundle, url.origin, now().getTime()), {
          headers: { "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff" },
        });
      }
      if (url.pathname === "/events.json" && request.method === "GET") {
        return new Response(JSON.stringify(bundle, null, 2), {
          headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
        });
      }
      if (url.pathname === "/calendar.ics" && request.method === "GET") {
        return new Response(buildIcs(events, { now: generatedAt }), {
          headers: { "Content-Type": "text/calendar; charset=utf-8", ...CORS_HEADERS },
        });
      }
      if (url.pathname === "/feed.xml" && request.method === "GET") {
        return new Response(buildRss(events, { now: now() }), {
          headers: { "Content-Type": "application/rss+xml; charset=utf-8", ...CORS_HEADERS },
        });
      }
      if (url.pathname === "/mcp") {
        if (request.method === "GET") {
          return new Response(
            JSON.stringify({
              name: WORKER_SERVER_INFO.name,
              title: WORKER_SERVER_INFO.title,
              transport: "streamable-http",
              mcp: `${url.origin}/mcp`,
              readOnly: true,
            }),
            { headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS } },
          );
        }
        if (request.method === "POST") {
          const out = handleMcpMessage(
            await request.text(),
            events,
            { generatedAt: bundle.generatedAt, calendarUrl: `${url.origin}/calendar.ics` },
            now,
          );
          if (out === null) {
            return new Response(null, { status: 202, headers: CORS_HEADERS });
          }
          return new Response(out, {
            headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
          });
        }
      }
      return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    },

    async scheduled(event, env, ctx) {
      const target = typeof env?.REBUILD_WEBHOOK_URL === "string" && validUrl(env.REBUILD_WEBHOOK_URL)
        ? env.REBUILD_WEBHOOK_URL
        : ICS_URL;
      const safeTarget = target === ICS_URL ? ICS_URL : "rebuild-webhook";
      const run = (async () => {
        try {
          const method = target === ICS_URL ? "HEAD" : "POST";
          const res = await fetch(target, { method });
          console.log(JSON.stringify({ cron: event?.cron ?? "manual", target: safeTarget, status: res.status, indexed: events.length }));
        } catch (err) {
          console.log(JSON.stringify({ cron: event?.cron ?? "manual", target: safeTarget, error: err instanceof Error ? err.name : "fetch_error" }));
        }
      })();
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(run);
      await run;
    },
  };
}

export default createWorkerApp();
