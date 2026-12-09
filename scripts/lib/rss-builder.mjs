// Builds dist/feed.xml: an RSS 2.0 feed of upcoming events, newest build
// first. Standard library only; XML escaped by hand.

const CHANNEL_TITLE = "Colorado Startups Events";
const CHANNEL_LINK = "https://coloradostartups.org/event-calendar/";
const CHANNEL_DESCRIPTION =
  "Colorado startup, founder and tech events, aggregated and deduplicated by Eventus, an AI agent run by Colorado Startups.";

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

function itemXml(event, now) {
  const link = event.url || CHANNEL_LINK;
  const guid = `eventus:${String(event.id ?? `${event.title}#${event.start}`).replace(/[^A-Za-z0-9._#-]+/g, "-")}`;
  const startMs = Date.parse(event.startUtc ?? event.start ?? "");
  const when = Number.isNaN(startMs) ? "" : `<pubDate>${rssDate(startMs)}</pubDate>`;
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
    when && `      ${when}`,
    `      <description>${description}</description>`,
    event.category ? `      <category>${escapeXml(event.category)}</category>` : "",
    "    </item>",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * The RSS 2.0 text for a list of events, most recent first, capped at 100.
 * @param {object[]} events events with title, start, url, location
 * @param {{ now?: Date }} opts a fixed build date for deterministic output
 */
export function buildRss(events, { now = new Date() } = {}) {
  const items = events.slice(0, 100).map((e) => itemXml(e, now)).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${escapeXml(CHANNEL_TITLE)}</title>
    <link>${escapeXml(CHANNEL_LINK)}</link>
    <description>${escapeXml(CHANNEL_DESCRIPTION)}</description>
    <language>en-us</language>
    <lastBuildDate>${rssDate(now.getTime())}</lastBuildDate>
    <ttl>360</ttl>
${items}
  </channel>
</rss>
`;
}
