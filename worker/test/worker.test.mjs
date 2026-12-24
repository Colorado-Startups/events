import test from "node:test";
import assert from "node:assert/strict";

import worker, { createWorkerApp } from "../src/index.mjs";

test("worker renders accessible Brand Navy HTML calendar overview at /", async () => {
  const res = await worker.fetch(new Request("https://events.example.com/"));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  const html = await res.text();
  assert.match(html, /Eventus Calendar Hub/);
  assert.match(html, /#001970/);
});

test("worker serves events.json, calendar.ics, and feed.xml cleanly", async () => {
  const jsonRes = await worker.fetch(new Request("https://events.example.com/events.json"));
  assert.equal(jsonRes.status, 200);
  const data = await jsonRes.json();
  assert.ok(Array.isArray(data.events) && data.events.length >= 15);

  const icsRes = await worker.fetch(new Request("https://events.example.com/calendar.ics"));
  assert.equal(icsRes.status, 200);
  const ics = await icsRes.text();
  assert.match(ics, /BEGIN:VCALENDAR/);

  const rssRes = await worker.fetch(new Request("https://events.example.com/feed.xml"));
  assert.equal(rssRes.status, 200);
  const rss = await rssRes.text();
  assert.match(rss, /<rss version="2\.0">/);
});

test("worker handles Streamable HTTP /mcp GET discovery and POST JSON-RPC calls", async () => {
  const app = createWorkerApp();
  const disc = await app.fetch(new Request("https://events.example.com/mcp"));
  assert.equal(disc.status, 200);
  const meta = await disc.json();
  assert.equal(meta.name, "eventus");
  assert.equal(meta.readOnly, true);

  const init = await app.fetch(
    new Request("https://events.example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
    }),
  );
  assert.equal(init.status, 200);
  const initBody = await init.json();
  assert.equal(initBody.result.protocolVersion, "2025-11-25");

  const list = await app.fetch(
    new Request("https://events.example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    }),
  );
  assert.equal(list.status, 200);
  const listBody = await list.json();
  assert.equal(listBody.result.tools.length, 5);

  const search = await app.fetch(
    new Request("https://events.example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "events_by_region", arguments: { region: "photon-mountain" } } }),
    }),
  );
  assert.equal(search.status, 200);
  const searchBody = await search.json();
  const parsed = JSON.parse(searchBody.result.content[0].text);
  assert.equal(parsed.region, "photon-mountain");
  assert.ok(parsed.count >= 1);
});

test("worker rejects non-object JSON-RPC, strips unsafe HTML hrefs, and runs scheduled()", async () => {
  const app = createWorkerApp({
    generatedAt: "2026-12-10T00:00:00.000Z",
    counts: { sources: 1 },
    events: [
      {
        id: "ev-xss",
        title: "Pitch Night",
        start: "2026-12-12T18:00:00-07:00",
        region: "photon-mountain",
        url: "javascript:alert(1)",
      },
    ],
  });

  const html = await (await app.fetch(new Request("https://events.example.com/"))).text();
  assert.ok(!html.includes("javascript:alert(1)"));
  assert.match(html, /Eventus is a Hero Agent run by Colorado Startups\. It is read-only, powered by AI/);

  const badRpc = await app.fetch(
    new Request("https://events.example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "null",
    }),
  );
  assert.equal(badRpc.status, 200);
  const badBody = await badRpc.json();
  assert.equal(badBody.error.code, -32600);

  let waited = false;
  await app.scheduled({ cron: "0 */6 * * *" }, {}, { waitUntil: () => { waited = true; } });
  assert.equal(waited, true);
});

test("worker filters expired events from HTML/RSS and scopes calendar_subscribe_links to origin", async () => {
  const clockPastEnd = () => new Date("2026-12-20T00:00:00.000Z");
  const app = createWorkerApp(
    {
      generatedAt: "2026-12-01T00:00:00.000Z",
      counts: { sources: 2 },
      events: [
        {
          id: "ev-past",
          title: "Expired Event",
          start: "2026-12-10T17:00:00-07:00",
          end: "2026-12-10T19:00:00-07:00",
          region: "photon-mountain",
          url: "https://events.example.com/past",
        },
        {
          id: "ev-future",
          title: "Upcoming Event",
          start: "2026-12-22T17:00:00-07:00",
          end: "2026-12-22T19:00:00-07:00",
          region: "photon-mountain",
          url: "https://events.example.com/future",
        },
      ],
    },
    clockPastEnd,
  );

  const html = await (await app.fetch(new Request("https://buyer.example.org/"))).text();
  assert.ok(!html.includes("Expired Event"));
  assert.ok(html.includes("Upcoming Event"));

  const rss = await (await app.fetch(new Request("https://buyer.example.org/feed.xml"))).text();
  assert.ok(!rss.includes("Expired Event"));
  assert.ok(rss.includes("Upcoming Event"));

  const subRes = await app.fetch(
    new Request("https://buyer.example.org/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "calendar_subscribe_links", arguments: {} } }),
    }),
  );
  const subPayload = JSON.parse((await subRes.json()).result.content[0].text);
  assert.equal(subPayload.links.ics, "https://buyer.example.org/calendar.ics");
  assert.equal(subPayload.links.apple, "webcal://buyer.example.org/calendar.ics");

  const logs = [];
  const origLog = console.log;
  console.log = (entry) => logs.push(entry);
  try {
    await app.scheduled(
      { cron: "0 */6 * * *" },
      { REBUILD_WEBHOOK_URL: "https://secret.example.invalid/token/do-not-log" },
      { waitUntil: () => {} },
    );
  } finally {
    console.log = origLog;
  }
  assert.equal(logs.length, 1);
  assert.ok(logs[0].includes('"target":"rebuild-webhook"'));
  assert.ok(!logs[0].includes("do-not-log"));
});
