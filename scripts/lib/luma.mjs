// luma.mjs: zero-dependency helpers for resolving public Luma calendar URLs
// (https://luma.com/<slug> or https://lu.ma/<slug>) to their public RFC 5545
// ICS feed URL (https://api2.luma.com/ics/get?entity=calendar&id=cal-...).

const LUMA_HOSTS = new Set(["luma.com", "www.luma.com", "lu.ma", "www.lu.ma"]);
const CALENDAR_ID_RE = /^cal-[A-Za-z0-9]{10,40}$/;
const NEXT_DATA_RE = /<script\s+id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i;
const CALENDAR_API_ID_RE = /"calendar_api_id"\s*:\s*"(cal-[A-Za-z0-9]{10,40})"/;
const API_ID_RE = /"api_id"\s*:\s*"(cal-[A-Za-z0-9]{10,40})"/;
const MAX_HTML_BYTES = 5 * 1024 * 1024;
const USER_AGENT = "eventus/1.0 (coloradostartups.org; events aggregator)";

/** True only for credential-free, default-port HTTPS URLs on official Luma domains. */
export function isLumaUrl(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s"'<>\u0000-\u001f\u007f]/.test(trimmed)) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port !== "") return false;
  return LUMA_HOSTS.has(parsed.hostname.toLowerCase());
}

/**
 * Extracts a public Luma calendar API ID (cal-...) from Luma calendar HTML.
 * Parses __NEXT_DATA__ when present and requires initialData.kind === "calendar"
 * so discover or event pages never match an unrelated host's calendar.
 */
export function extractLumaCalendarId(html) {
  if (typeof html !== "string" || !html) return null;
  const nextDataMatch = NEXT_DATA_RE.exec(html);
  if (nextDataMatch?.[1]) {
    try {
      const parsed = JSON.parse(nextDataMatch[1]);
      const initialData = parsed?.props?.pageProps?.initialData;
      if (initialData && typeof initialData === "object") {
        if (initialData.kind !== "calendar") return null;
        const candidate = initialData.data?.calendar?.api_id;
        return typeof candidate === "string" && CALENDAR_ID_RE.test(candidate) ? candidate : null;
      }
    } catch {
      return null;
    }
  }
  const calApiId = CALENDAR_API_ID_RE.exec(html);
  if (calApiId?.[1]) return calApiId[1];
  const apiId = API_ID_RE.exec(html);
  return apiId?.[1] ?? null;
}

/** Builds the canonical public Luma ICS URL for a validated calendar ID. */
export function lumaIcsUrl(calendarId) {
  if (typeof calendarId !== "string" || !CALENDAR_ID_RE.test(calendarId)) return null;
  return `https://api2.luma.com/ics/get?entity=calendar&id=${calendarId}`;
}

/** Reads a Fetch Response body as UTF-8 text, aborting if it exceeds maxBytes. */
export async function readResponseTextCapped(res, maxBytes = MAX_HTML_BYTES) {
  const declared = Number(res.headers?.get?.("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`response exceeds ${maxBytes} bytes`);
  }
  if (!res.body?.getReader) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`response exceeds ${maxBytes} bytes`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`response exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

/**
 * Resolves a public Luma calendar page URL to its public ICS feed URL.
 * Fail-open: returns null on invalid URLs, HTTP errors, timeouts, or missing IDs.
 */
export async function resolveLumaFeedUrl(sourceUrl, fetchImpl = fetch) {
  if (!isLumaUrl(sourceUrl)) return null;
  try {
    let current = sourceUrl.trim();
    let res = null;
    for (let hops = 0; hops < 4; hops += 1) {
      res = await fetchImpl(current, {
        headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml" },
        signal: AbortSignal.timeout(20_000),
        redirect: "manual",
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers?.get?.("location");
        await res.body?.cancel?.().catch(() => {});
        if (!location) return null;
        const nextUrl = new URL(location, current).href;
        if (!isLumaUrl(nextUrl)) return null;
        current = nextUrl;
        continue;
      }
      break;
    }
    if (!res || !res.ok) {
      await res?.body?.cancel?.().catch(() => {});
      return null;
    }
    const html = await readResponseTextCapped(res, MAX_HTML_BYTES);
    const id = extractLumaCalendarId(html);
    return lumaIcsUrl(id);
  } catch {
    return null;
  }
}
