// Builds dist/feed.xml: an RSS 2.0 feed of upcoming events. Standard library
// only; XML escaped by hand.
//
// Two rules keep the feed honest for readers:
//   expired events never appear; an event in progress right now does, and an
//   all-day event counts as live through the end of its last day in
//   America/Denver
//   pubDate only appears when the start is not in the future; a future
//   pubDate makes some readers hold the item back, and the start already
//   sits in the description

import { zonedToUtc } from "./ics-parser.mjs";

const DAY = 86_400_000;
const TIME_ZONE = "America/Denver";
const CHANNEL_TITLE = "Colorado Startups Events";
const CHANNEL_LINK = "https://coloradostartups.org/event-calendar/";
const CHANNEL_DESCRIPTION =
  "Colorado startup, founder and tech events, aggregated and deduplicated by Eventus, an AI-powered Hero Agent run by Colorado Startups.";

/** Escapes the five XML entities. */
export function escapeXml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** RFC 822 date text for RSS, as "Tue, 03 Nov 2026 15:00:00 GMT". */
function rssDate(ms) {
  return new Date(ms).toUTCString();
}

/**
 * The instant the event is over, in ms, or null when nothing parses. An
 * all-day event ends at midnight after its final day in America/Denver (its
 * end date is inclusive). An event with no end is instantaneous at its start.
 */
export function endMsOf(event) {
  if (event.allDay && /^\d{4}-\d{2}-\d{2}$/.test(event.end ?? "")) {
    return zonedToUtc(Date.parse(`${event.end}T00:00:00Z`) + DAY, TIME_ZONE);
  }
  const end = Date.parse(event.end ?? "");
  if (!Number.isNaN(end)) return end;
  if (event.allDay && /^\d{4}-\d{2}-\d{2}$/.test(event.start ?? "")) {
    return zonedToUtc(Date.parse(`${event.start}T00:00:00Z`) + DAY, TIME_ZONE);
  }
  const start = Date.parse(event.startUtc ?? event.start ?? "");
  return Number.isNaN(start) ? null : start;
}

/** True when the event is already over at nowMs. In-progress events are not expired. */
export function isExpired(event, nowMs) {
  const endMs = endMsOf(event);
  return endMs !== null && endMs < nowMs;
}

function itemXml(event, nowMs) {
  const link = event.url || CHANNEL_LINK;
  const guid = `eventus:${String(event.id ?? `${event.title}#${event.start}`).replace(/[^A-Za-z0-9._#-]+/g, "-")}`;
  const startMs = Date.parse(event.startUtc ?? event.start ?? "");
  // A future start is not a pubDate: readers would delay showing the item.
  const pubDate = !Number.isNaN(startMs) && startMs <= nowMs ? `<pubDate>${rssDate(startMs)}</pubDate>` : "";
  const bits = [];
  if (event.location) bits.push(`Where: ${event.location}`);
  if (event.start) bits.push(`When: ${event.start}`);
  if (event.organizer) bits.push(`Organizer: ${event.organizer}`);
  const description = escapeXml(bits.join(" | ") || event.title);
  return [
    "    <item>",
    `      <title>${escapeXml(event.title)}</title>`,
    `      <link>${escapeXml(link)}</link>`,
    `      <guid isPermaLink="false">${escapeXml(guid)}</guid>`,
    pubDate && `      ${pubDate}`,
    `      <description>${description}</description>`,
    event.category ? `      <category>${escapeXml(event.category)}</category>` : "",
    "    </item>",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * The RSS 2.0 text for a list of events, capped at 100 after the expired
 * ones drop out.
 * @param {object[]} events events with title, start, end, url, location
 * @param {{ now?: Date }} opts a fixed build date for deterministic output
 */
export function buildRss(events, { now = new Date() } = {}) {
  const nowMs = now.getTime();
  const live = events.filter((e) => !isExpired(e, nowMs));
  const items = live
    .slice(0, 100)
    .map((e) => itemXml(e, nowMs))
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${escapeXml(CHANNEL_TITLE)}</title>
    <link>${escapeXml(CHANNEL_LINK)}</link>
    <description>${escapeXml(CHANNEL_DESCRIPTION)}</description>
    <language>en-us</language>
    <lastBuildDate>${rssDate(nowMs)}</lastBuildDate>
    <ttl>360</ttl>
${items}
  </channel>
</rss>
`;
}
