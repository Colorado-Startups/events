#!/usr/bin/env node
// mcp/stdio-server.mjs: the optional local, offline Eventus MCP server.
// Speaks MCP (JSON-RPC 2.0) over stdin and stdout, reading the build output
// in dist/events.json. Zero dependencies; Node 20+ standard library only.
//
// Run `node scripts/aggregate.mjs --offline` first, then point any MCP
// client at this file as a stdio server. The hosted, always-fresh version
// lives at https://coloradostartups.org/mcp/calendriel (free Colorado Startups OAuth 2.1 account); this local copy exists
// for offline use and for testing.
//
// Eventus is an AI-powered Hero Agent run by Colorado Startups. Read-only: it lists
// events, it never registers, emails or writes anything.

import { createInterface } from "node:readline";
import { readFileSync, existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { answerTool, endMsOf, negotiateProtocol, SERVER_INFO, TOOLS } from "./core.mjs";

export { answerTool, endMsOf, negotiateProtocol, SERVER_INFO, TOOLS };

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIST = path.join(ROOT, "dist", "events.json");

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

function callTool(name, args = {}, now = () => new Date()) {
  const { events, error, generatedAt } = loadEvents();
  if (error) return { content: [{ type: "text", text: error }] };
  return answerTool(name, args, events, now, { generatedAt });
}

function reply(id, result) {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message) {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

function handle(message) {
  let req;
  try {
    req = JSON.parse(message);
  } catch {
    return replyError(null, -32700, "parse error");
  }
  if (!req || typeof req !== "object" || Array.isArray(req)) {
    return replyError(null, -32600, "invalid request");
  }
  const { id, method, params } = req;
  switch (method) {
    case "initialize":
      return reply(id, {
        protocolVersion: negotiateProtocol(params?.protocolVersion),
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions:
          "Eventus is a Hero Agent run by Colorado Startups. It is read-only, powered by AI, can make mistakes, and answers only from Colorado startup event data.",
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
