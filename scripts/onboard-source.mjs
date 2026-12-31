#!/usr/bin/env node
// onboard-source.mjs: validates and optionally appends a recurring event source
// submitted through .github/ISSUE_TEMPLATE/add-source.yml.
//
//   ISSUE_BODY="..." node scripts/onboard-source.mjs --probe --write --output-json /tmp/onboard.json
//
// Zero dependencies, Node 20+ standard library only.

import { lookup as dnsLookup } from "node:dns/promises";
import { readFile, writeFile } from "node:fs/promises";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LOCKED_REGIONS, parseSourcesYaml } from "./aggregate.mjs";
import { readFeed } from "./lib/ics-parser.mjs";
import { resolveLumaFeedUrl } from "./lib/luma.mjs";
import { relevanceOf } from "./lib/relevance.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SOURCES_PATH = path.join(ROOT, "sources.yaml");
const TIME_ZONE = "America/Denver";
const WINDOW_DAYS = 90;
const MAX_FEED_BYTES = 5 * 1024 * 1024;
const VALID_KINDS = new Set(["ics", "luma", "meetup", "eventbrite", "web"]);
const VALID_REGIONS = new Set([...LOCKED_REGIONS, "statewide"]);
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const UNSAFE_TEXT_RE = /["'\\\u0000-\u001f\u007f\u0085\u2028\u2029]/;
const UNSAFE_URL_CHAR_RE = /[\s"'<>|\u0000-\u001f\u007f]/;
const MEETUP_GROUP_RE = /^https:\/\/(?:www\.)?meetup\.com\/([A-Za-z0-9][A-Za-z0-9_-]{1,100})\/?$/i;
const YAML_RESERVED_RE = /^(?:true|false|null|~|yes|no|on|off|[+-]?\d+(?:\.\d+)?)$/i;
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
  const slug = String(name ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  if (!slug) return "";
  return YAML_RESERVED_RE.test(slug) ? `src-${slug}` : slug;
}

function isPrivateIpv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1 192.0.2.0/24
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3 203.0.113.0/24
  if (a >= 224) return true; // multicast & reserved
  return false;
}

/** Parses a zone-free IPv6 literal into 8 canonical 16-bit integer groups. */
function parseIpv6Groups(raw) {
  if (raw.includes("%")) return null;
  let working = raw;
  const lastColon = working.lastIndexOf(":");
  if (working.includes(".")) {
    const v4Part = working.slice(lastColon + 1);
    if (net.isIP(v4Part) !== 4) return null;
    const octets = v4Part.split(".").map(Number);
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = working.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side) => {
    if (!side) return [];
    const tokens = side.split(":");
    const nums = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      nums.push(Number.parseInt(token, 16));
    }
    return nums;
  };

  if (halves.length === 2) {
    const left = parseSide(halves[0]);
    const right = parseSide(halves[1]);
    if (!left || !right || left.length + right.length >= 8) return null;
    return [...left, ...new Array(8 - left.length - right.length).fill(0), ...right];
  }

  const groups = parseSide(working);
  return groups && groups.length === 8 ? groups : null;
}

function groupsToIpv4(g6, g7) {
  return `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
}

/** True only when an IPv4 or IPv6 literal is globally routable (RFC 6890). */
export function isPublicIp(address) {
  const raw = String(address ?? "").trim().toLowerCase();
  if (!raw || raw.includes("%")) return false;
  const version = net.isIP(raw);
  if (version === 4) return !isPrivateIpv4(raw);
  if (version !== 6) return false;

  const g = parseIpv6Groups(raw);
  if (!g) return false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g;
  const topZero6 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;

  if (topZero6) return false; // ::/96 (unspecified, loopback, IPv4-compatible)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return !isPrivateIpv4(groupsToIpv4(g6, g7)); // ::ffff:0:0/96 IPv4-mapped
  }
  // Only IANA Global Unicast (2000::/3) is globally routable; blocks ::/96,
  // 64:ff9b::/96, 100::/64, fc00::/7, fe80::/10, fec0::/10, ff00::/8, etc.
  if ((g0 & 0xe000) !== 0x2000) return false;
  if (g0 === 0x2001 && g1 === 0x0000) return false; // Teredo 2001::/32
  if (g0 === 0x2001 && g1 === 0x0db8) return false; // documentation 2001:db8::/32
  if (g0 === 0x2002) return false; // 6to4 2002::/16 (can embed private IPv4)
  return true;
}

/** Strict public HTTPS URL check rejecting credentials, ports, localhost, and IP literals. */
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
  if (parsed.port !== "") return false;
  const host = parsed.hostname.toLowerCase();
  if (!host || !host.includes(".") || host.endsWith(".")) return false;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return false;
  }
  if (host.startsWith("[") || host.endsWith("]")) return false;
  if (net.isIP(host) !== 0) return false;
  return true;
}

/** Derives Meetup's public iCal feed URL from a Meetup group page URL. */
export function deriveMeetupFeedUrl(rawUrl) {
  if (!isSafePublicHttpsUrl(rawUrl)) return null;
  const parsed = new URL(rawUrl.trim());
  const match = MEETUP_GROUP_RE.exec(`${parsed.origin}${parsed.pathname}`);
  if (!match?.[1]) return null;
  return `https://www.meetup.com/${match[1]}/events/ical/`;
}

export function normalizeUrlForDedup(rawUrl) {
  if (!rawUrl) return "";
  try {
    const parsed = new URL(String(rawUrl).trim());
    parsed.hash = "";
    let host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    if (host.startsWith("www.")) host = host.slice(4);
    if (host === "lu.ma") host = "luma.com";
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.protocol}//${host}${pathname}${parsed.search}`;
  } catch {
    return String(rawUrl).trim().toLowerCase().replace(/\/+$/, "");
  }
}

/** Finds an existing source matching by id, normalized url, or normalized feed_url. */
export function findDuplicateSource(candidate, existingSources = []) {
  const normUrl = normalizeUrlForDedup(candidate?.url);
  const normFeed = candidate?.feed_url ? normalizeUrlForDedup(candidate.feed_url) : "";
  return existingSources.find((s) => {
    if (candidate?.id && s.id === candidate.id) return true;
    if (normUrl && s.url && normalizeUrlForDedup(s.url) === normUrl) return true;
    if (normFeed && s.feed_url && normalizeUrlForDedup(s.feed_url) === normFeed) return true;
    return false;
  }) ?? null;
}

function formatYamlScalar(value) {
  const clean = String(value ?? "").replace(/[\r\n\u0000-\u001f\u007f\u0085\u2028\u2029]/g, " ").trim();
  const needsQuotes =
    YAML_RESERVED_RE.test(clean) ||
    clean.includes(": ") ||
    clean.endsWith(":") ||
    clean.includes("#") ||
    /^[-?:,[\]{}&*!|>'"%@`]/.test(clean);
  if (needsQuotes) {
    return `"${clean.replaceAll('"', "")}"`;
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
    errors.push("Organization or feed name must be plain single-line text without quotes, backslashes, or control characters.");
  }
  if (EMAIL_RE.test(name)) {
    errors.push("Organization or feed name must not contain an email address.");
  }
  if (!isSafePublicHttpsUrl(url)) {
    errors.push("Public page must be a valid public HTTPS URL on the default port without credentials.");
  } else if (EMAIL_RE.test(url)) {
    errors.push("Public page URL must not contain an email address.");
  }
  if (feedUrl && !isSafePublicHttpsUrl(feedUrl)) {
    errors.push("ICS feed URL must be a valid public HTTPS URL on the default port without credentials.");
  } else if (feedUrl && EMAIL_RE.test(feedUrl)) {
    errors.push("ICS feed URL must not contain an email address.");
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

  const duplicate = findDuplicateSource(entry, existingSources);
  if (duplicate) {
    return {
      status: "duplicate",
      errors: [`This source already exists in sources.yaml as \`${duplicate.id}\`.`],
      entry: duplicate,
      requestedTrusted,
    };
  }

  return { status: "ready", errors: [], entry, requestedTrusted };
}

async function resolvePublicAddress(hostname, lookupFn = dnsLookup) {
  const records = await lookupFn(hostname, { all: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`DNS lookup returned no addresses for ${hostname}`);
  }
  for (const record of records) {
    if (!isPublicIp(record.address)) {
      throw new Error(`refusing non-public IP address for ${hostname}`);
    }
  }
  const chosen = records[0];
  return { address: chosen.address, family: chosen.family || (net.isIP(chosen.address) === 6 ? 6 : 4) };
}

function httpsGetPinned(parsed, pinned, timeoutMs = 15_000, maxBytes = MAX_FEED_BYTES, requestFn = https.request) {
  return new Promise((resolve, reject) => {
    const req = requestFn(
      {
        protocol: "https:",
        hostname: parsed.hostname,
        servername: parsed.hostname,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        agent: false,
        timeout: timeoutMs,
        headers: {
          host: parsed.hostname,
          "user-agent": USER_AGENT,
          accept: "text/calendar,text/plain,*/*",
        },
        lookup: (_host, options, cb) => {
          if (typeof options === "function") {
            options(null, pinned.address, pinned.family);
            return;
          }
          if (options && options.all) {
            cb(null, [{ address: pinned.address, family: pinned.family }]);
            return;
          }
          cb(null, pinned.address, pinned.family);
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = res.headers?.location ? String(res.headers.location) : "";
        if (status >= 300 && status < 400) {
          res.destroy();
          resolve({ status, location, body: "" });
          return;
        }
        const declared = Number(res.headers?.["content-length"] ?? 0);
        if (Number.isFinite(declared) && declared > maxBytes) {
          res.destroy();
          reject(new Error(`response exceeds ${maxBytes} bytes`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            reject(new Error(`response exceeds ${maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({ status, location, body: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("request timed out"));
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * Fetches a public HTTPS ICS feed while validating DNS once per hop and pinning
 * the verified IP directly onto the TLS socket to prevent DNS rebinding.
 */
export async function fetchPublicIcs(feedUrl, { requestFn = https.request, lookupFn = dnsLookup, maxBytes = MAX_FEED_BYTES } = {}) {
  let current = feedUrl;
  for (let hops = 0; hops < 4; hops += 1) {
    if (!isSafePublicHttpsUrl(current)) {
      throw new Error("feed URL is not a safe public HTTPS URL");
    }
    const parsed = new URL(current);
    const pinned = await resolvePublicAddress(parsed.hostname, lookupFn);
    const res = await httpsGetPinned(parsed, pinned, 15_000, maxBytes, requestFn);
    if (res.status >= 300 && res.status < 400) {
      if (!res.location) throw new Error(`HTTP ${res.status} redirect without location`);
      current = new URL(res.location, current).href;
      continue;
    }
    if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
    return res.body;
  }
  throw new Error("too many redirects");
}

/** Probes an entry's feed URL (resolving Luma/Meetup automatically) and counts upcoming events. */
export async function probeEntry(
  entry,
  now = new Date(),
  { resolveLumaFn = resolveLumaFeedUrl, fetchIcsFn = fetchPublicIcs } = {},
) {
  let resolvedFeedUrl = entry.feed_url ?? null;
  if (!resolvedFeedUrl && entry.kind === "luma") {
    resolvedFeedUrl = await resolveLumaFn(entry.url);
    if (!resolvedFeedUrl) {
      return {
        ok: false,
        probeStatus: "luma_resolve_failed",
        error: "Could not resolve a public Luma calendar ICS feed from that URL.",
      };
    }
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
  if (EMAIL_RE.test(resolvedFeedUrl)) {
    return { ok: false, probeStatus: "email_in_feed_url", error: "Resolved feed URL must not contain an email address." };
  }

  try {
    const text = await fetchIcsFn(resolvedFeedUrl);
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
      const postProbeDup = findDuplicateSource(result.entry, existingSources);
      if (postProbeDup) {
        result.status = "duplicate";
        result.errors = [`This source already exists in sources.yaml as \`${postProbeDup.id}\`.`];
        result.entry = postProbeDup;
      }
    }
    if (!probe.ok) {
      result.status = "invalid";
      result.errors.push(probe.error ?? `Feed probe failed (${probe.probeStatus}).`);
    }
  }

  let yaml = null;
  if (result.status === "ready") {
    try {
      yaml = formatSourceYaml(result.entry);
    } catch (err) {
      result.status = "invalid";
      result.errors.push(err instanceof Error ? err.message : "Could not format YAML entry safely.");
    }
    if (result.status === "ready" && opts.write) {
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
