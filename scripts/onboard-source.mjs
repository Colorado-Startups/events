#!/usr/bin/env node
// onboard-source.mjs: validates and optionally appends a recurring event source
// submitted through .github/ISSUE_TEMPLATE/add-source.yml.
//
//   ISSUE_BODY="..." node scripts/onboard-source.mjs --probe --write --output-json /tmp/onboard.json
//
// Zero dependencies, Node 20+ standard library only.

import { lookup as dnsLookup } from "node:dns/promises";
import { readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LOCKED_REGIONS, parseSourcesYaml } from "./aggregate.mjs";
import { readFeed } from "./lib/ics-parser.mjs";
import { readResponseTextCapped, resolveLumaFeedUrl } from "./lib/luma.mjs";
import { relevanceOf } from "./lib/relevance.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SOURCES_PATH = path.join(ROOT, "sources.yaml");
const TIME_ZONE = "America/Denver";
const WINDOW_DAYS = 90;
const MAX_FEED_BYTES = 5 * 1024 * 1024;
const VALID_KINDS = new Set(["ics", "luma", "meetup", "eventbrite", "web"]);
const VALID_REGIONS = new Set([...LOCKED_REGIONS, "statewide"]);
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const UNSAFE_TEXT_RE = /["'\u0000-\u001f\u007f]/;
const UNSAFE_URL_CHAR_RE = /[\s"'<>\u0000-\u001f\u007f]/;
const MEETUP_GROUP_RE = /^https:\/\/(?:www\.)?meetup\.com\/([A-Za-z0-9][A-Za-z0-9_-]{1,100})\/?$/i;
const USER_AGENT = "eventus/1.0 (coloradostartups.org; source onboarding)";

const SECTION_MAP = new Map([
  ["organization or feed name", "name"],
  ["public page", "url"],
  ["ics or rss feed url, if one exists", "feed_url"],
  ["source kind", "kind"],
  ["region", "region"],
  ["is every event this org posts a startup event?", "trusted"],
]);

/** Parses GitHub Issue Form markdown sections into normalized field keys. */
export function parseIssueForm(body) {
  const out = {};
  const lines = String(body ?? "").replace(/\r\n?/g, "\n").split("\n");
  let currentKey = null;
  let buffer = [];

  const flush = () => {
    if (!currentKey) return;
    const raw = buffer.join("\n").trim();
    out[currentKey] = !raw || raw === "_No response_" ? "" : raw;
    buffer = [];
  };

  for (const line of lines) {
    const heading = /^###\s+(.+?)\s*$/.exec(line);
    if (heading) {
      flush();
      currentKey = SECTION_MAP.get(heading[1].toLowerCase()) ?? null;
      continue;
    }
    if (currentKey) buffer.push(line);
  }
  flush();
  return out;
}

/** Converts an organization name into a stable lowercase sources.yaml id. */
export function slugifySourceId(name) {
  return String(name ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

function isPrivateIpv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

/** True only when an IPv4 or IPv6 literal is globally routable (non-private). */
export function isPublicIp(address) {
  const raw = String(address ?? "").trim().toLowerCase();
  const version = net.isIP(raw);
  if (version === 4) return !isPrivateIpv4(raw);
  if (version === 6) {
    if (raw === "::" || raw === "::1") return false;
    if (raw.startsWith("::ffff:")) {
      const mapped = raw.slice(7);
      if (net.isIP(mapped) === 4) return !isPrivateIpv4(mapped);
      return false;
    }
    if (raw.startsWith("fc") || raw.startsWith("fd")) return false;
    if (raw.startsWith("fe8") || raw.startsWith("fe9") || raw.startsWith("fea") || raw.startsWith("feb")) {
      return false;
    }
    if (raw.startsWith("ff")) return false;
    return true;
  }
  return false;
}

/** Strict public HTTPS URL check rejecting credentials, localhost, and IP literals. */
export function isSafePublicHttpsUrl(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || UNSAFE_URL_CHAR_RE.test(trimmed)) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (!host || !host.includes(".")) return false;
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (host.startsWith("[") || host.endsWith("]")) return false;
  if (net.isIP(host) !== 0) return false;
  return true;
}

/** Derives Meetup's public iCal feed URL from a Meetup group page URL. */
export function deriveMeetupFeedUrl(rawUrl) {
  if (!isSafePublicHttpsUrl(rawUrl)) return null;
  const match = MEETUP_GROUP_RE.exec(rawUrl.trim());
  if (!match?.[1]) return null;
  return `https://www.meetup.com/${match[1]}/events/ical/`;
}

function normalizeUrlForDedup(rawUrl) {
  if (!rawUrl) return "";
  try {
    const parsed = new URL(String(rawUrl).trim());
    parsed.hash = "";
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return String(rawUrl).trim().toLowerCase().replace(/\/+$/, "");
  }
}

function formatYamlScalar(value) {
  const clean = String(value ?? "").replace(/[\r\n\u0000-\u001f\u007f]/g, " ").trim();
  if (clean.includes(": ") || clean.includes("#") || /^[-?:,[\]{}&*!|>'"%@`]/.test(clean)) {
    return `"${clean.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  }
  return clean;
}

/** Formats a validated source entry to match sources.yaml style and round-trip cleanly. */
export function formatSourceYaml(entry) {
  const lines = [
    `- id: ${entry.id}`,
    `  name: ${formatYamlScalar(entry.name)}`,
    `  kind: ${entry.kind}`,
    `  url: ${entry.url}`,
  ];
  if (entry.feed_url) lines.push(`  feed_url: ${entry.feed_url}`);
  lines.push(`  region: ${entry.region}`);
  lines.push(`  trusted_startup_org: ${entry.trusted_startup_org ? "true" : "false"}`);
  lines.push(`  default_category: ${entry.default_category}`);
  const block = lines.join("\n");
  const roundTrip = parseSourcesYaml(block);
  if (roundTrip.length !== 1 || roundTrip[0].id !== entry.id || roundTrip[0].name !== entry.name) {
    throw new Error("generated YAML did not round-trip cleanly through parseSourcesYaml");
  }
  return block;
}

/**
 * Validates raw form fields, checks duplicates against existingSources, and
 * produces a safe source entry (always trusted_startup_org: false on intake).
 */
export function validateAndBuildSource(fields, existingSources = [], opts = {}) {
  const errors = [];
  const name = String(fields?.name ?? "").trim();
  const url = String(fields?.url ?? "").trim();
  const feedUrl = String(fields?.feed_url ?? "").trim();
  const kind = String(fields?.kind ?? "").trim().toLowerCase();
  const rawRegion = String(fields?.region ?? "").trim();
  const region = rawRegion.split(/\s+/)[0]?.toLowerCase() ?? "";
  const requestedTrusted = /^yes\b/i.test(String(fields?.trusted ?? "").trim());

  if (name.length < 2 || name.length > 120) {
    errors.push("Organization or feed name must be between 2 and 120 characters.");
  }
  if (UNSAFE_TEXT_RE.test(name) || name.startsWith("-")) {
    errors.push("Organization or feed name must be plain single-line text without quotes or control characters.");
  }
  if (EMAIL_RE.test(name)) {
    errors.push("Organization or feed name must not contain an email address.");
  }
  if (!isSafePublicHttpsUrl(url)) {
    errors.push("Public page must be a valid public HTTPS URL without credentials.");
  }
  if (feedUrl && !isSafePublicHttpsUrl(feedUrl)) {
    errors.push("ICS feed URL must be a valid public HTTPS URL without credentials.");
  }
  if (!VALID_KINDS.has(kind)) {
    errors.push(`Source kind must be one of: ${[...VALID_KINDS].join(", ")}.`);
  }
  if (!VALID_REGIONS.has(region)) {
    errors.push(`Region must be one of: ${[...VALID_REGIONS].join(", ")}.`);
  }

  const id = slugifySourceId(name);
  if (!id || id.length < 2) {
    errors.push("Organization or feed name must produce a valid slug ID.");
  }

  if (errors.length > 0) {
    return { status: "invalid", errors, entry: null, requestedTrusted };
  }

  const normUrl = normalizeUrlForDedup(url);
  const normFeed = feedUrl ? normalizeUrlForDedup(feedUrl) : "";
  const duplicate = existingSources.find((s) => {
    if (s.id === id) return true;
    if (s.url && normalizeUrlForDedup(s.url) === normUrl) return true;
    if (normFeed && s.feed_url && normalizeUrlForDedup(s.feed_url) === normFeed) return true;
    return false;
  });

  if (duplicate) {
    return {
      status: "duplicate",
      errors: [`This source already exists in sources.yaml as \`${duplicate.id}\`.`],
      entry: duplicate,
      requestedTrusted,
    };
  }

  const canonicalUrl = new URL(url).href;
  const canonicalFeedUrl = feedUrl ? new URL(feedUrl).href : undefined;
  const category =
    typeof opts.defaultCategory === "string" && /^[a-z0-9-]+$/.test(opts.defaultCategory)
      ? opts.defaultCategory
      : "community";

  const entry = {
    id,
    name,
    kind,
    url: canonicalUrl,
    ...(canonicalFeedUrl ? { feed_url: canonicalFeedUrl } : {}),
    region,
    trusted_startup_org: false,
    default_category: category,
  };

  return { status: "ready", errors: [], entry, requestedTrusted };
}

async function assertPublicHost(rawUrl, lookupFn = dnsLookup) {
  const parsed = new URL(rawUrl);
  const records = await lookupFn(parsed.hostname, { all: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`DNS lookup returned no addresses for ${parsed.hostname}`);
  }
  for (const record of records) {
    if (!isPublicIp(record.address)) {
      throw new Error(`refusing non-public IP address for ${parsed.hostname}`);
    }
  }
}

async function fetchPublicIcs(feedUrl, { fetchImpl = fetch, lookupFn = dnsLookup } = {}) {
  let current = feedUrl;
  for (let hops = 0; hops < 4; hops += 1) {
    if (!isSafePublicHttpsUrl(current)) {
      throw new Error("feed URL is not a safe public HTTPS URL");
    }
    await assertPublicHost(current, lookupFn);
    const res = await fetchImpl(current, {
      headers: { "user-agent": USER_AGENT, accept: "text/calendar,text/plain,*/*" },
      signal: AbortSignal.timeout(15_000),
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.("location");
      if (!location) throw new Error(`HTTP ${res.status} redirect without location`);
      current = new URL(location, current).href;
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await readResponseTextCapped(res, MAX_FEED_BYTES);
  }
  throw new Error("too many redirects");
}

async function probeEntry(entry, now = new Date()) {
  let resolvedFeedUrl = entry.feed_url ?? null;
  if (!resolvedFeedUrl && entry.kind === "luma") {
    resolvedFeedUrl = await resolveLumaFeedUrl(entry.url);
  } else if (!resolvedFeedUrl && entry.kind === "meetup") {
    resolvedFeedUrl = deriveMeetupFeedUrl(entry.url);
  }

  if (!resolvedFeedUrl) {
    if (entry.kind === "ics") {
      return { ok: false, probeStatus: "missing_feed_url", error: "Kind is ics but no feed URL was provided." };
    }
    return { ok: true, probeStatus: "no_feed_url", feedUrl: null, totalEvents: 0, upcomingAccepted: 0 };
  }

  if (!isSafePublicHttpsUrl(resolvedFeedUrl)) {
    return { ok: false, probeStatus: "unsafe_feed_url", error: "Resolved feed URL is not a safe public HTTPS URL." };
  }

  try {
    const text = await fetchPublicIcs(resolvedFeedUrl);
    if (!text.includes("BEGIN:VCALENDAR")) {
      return { ok: false, probeStatus: "not_ics", feedUrl: resolvedFeedUrl, error: "Feed did not return valid iCalendar data (missing BEGIN:VCALENDAR)." };
    }
    const fromMs = now.getTime();
    const toMs = fromMs + WINDOW_DAYS * 86_400_000;
    const { sources, occurrences } = readFeed(text, { fromMs, toMs, timeZone: TIME_ZONE });
    let upcomingAccepted = 0;
    for (const occ of occurrences) {
      const src = sources[occ.sourceIndex];
      const rec = {
        title: src.title,
        location: src.location ?? "",
        description: src.description ?? "",
        organizer: entry.name,
        region: entry.region,
      };
      if (relevanceOf(rec, { trusted: false }).accept) upcomingAccepted += 1;
    }
    return {
      ok: true,
      probeStatus: "valid_ics",
      feedUrl: resolvedFeedUrl,
      totalEvents: sources.length,
      upcomingEvents: occurrences.length,
      upcomingAccepted,
    };
  } catch (err) {
    return {
      ok: false,
      probeStatus: "error",
      feedUrl: resolvedFeedUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function parseArgs(argv) {
  const opts = { probe: false, write: false, outputJson: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--probe") opts.probe = true;
    else if (arg === "--write") opts.write = true;
    else if (arg === "--output-json" && argv[i + 1]) {
      opts.outputJson = argv[i + 1];
      i += 1;
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const body = process.env.ISSUE_BODY ?? "";
  const existingText = await readFile(SOURCES_PATH, "utf8");
  const existingSources = parseSourcesYaml(existingText);
  const fields = parseIssueForm(body);
  const result = validateAndBuildSource(fields, existingSources);

  let probe = null;
  if (result.status === "ready" && opts.probe) {
    probe = await probeEntry(result.entry);
    if (probe.ok && probe.feedUrl && !result.entry.feed_url) {
      result.entry.feed_url = probe.feedUrl;
    }
    if (!probe.ok) {
      result.status = "invalid";
      result.errors.push(probe.error ?? `Feed probe failed (${probe.probeStatus}).`);
    }
  }

  let yaml = null;
  if (result.status === "ready") {
    yaml = formatSourceYaml(result.entry);
    if (opts.write) {
      const sep = existingText.endsWith("\n") ? "\n" : "\n\n";
      const nextText = `${existingText}${sep}${yaml}\n`;
      parseSourcesYaml(nextText);
      await writeFile(SOURCES_PATH, nextText, "utf8");
    }
  }

  const output = {
    status: result.status,
    errors: result.errors,
    entry: result.entry,
    yaml,
    probe,
    requestedTrusted: result.requestedTrusted,
  };

  if (opts.outputJson) {
    await writeFile(opts.outputJson, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  } else {
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  }
}

const isCli =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  main().catch((err) => {
    console.error(`onboard-source: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
