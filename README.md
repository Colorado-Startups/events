# Colorado Startups Events + Eventus

**One calendar for every startup event in Colorado. One MCP server for every AI desktop app.**

```mermaid
flowchart LR
  A["16 public feeds<br/>Luma, Meetup, ICS, web"] --> B["aggregate.mjs<br/>every 6 hours"]
  C["data/community-events.json<br/>curated seed"] --> B
  B --> D["relevance filter<br/>Colorado + startup only"]
  D --> E["dedup<br/>same event, many sources"]
  E --> F["dist/events.json"]
  E --> G["dist/calendar.ics"]
  E --> H["dist/feed.xml"]
  F --> I["Eventus MCP<br/>read-only, 5 tools"]
  G --> J["your calendar app"]
  H --> K["your RSS reader"]
  I --> L["7 AI desktop apps"]
```

> **Eventus is an AI agent run by Colorado Startups.** It reads public feeds. It never registers you, emails you or sells data.

| KPI | Value |
| --- | --- |
| Event sources | 16 |
| Sync cadence | every 6 hours |
| Runtime dependencies | 0 (Node 20+ standard library) |
| AI apps supported | 7 |
| Cost to subscribe | $0 |

## Subscribe in one click

| Calendar app | Link |
| --- | --- |
| Google Calendar | [Add to Google](https://calendar.google.com/calendar/render?cid=webcal%3A%2F%2Fcoloradostartups.org%2Fcalendar.ics) |
| Apple iCal | [webcal://coloradostartups.org/calendar.ics](webcal://coloradostartups.org/calendar.ics) |
| Outlook 365 | [Add to Outlook 365](https://outlook.office.com/calendar/0/addfromweb?url=webcal%3A%2F%2Fcoloradostartups.org%2Fcalendar.ics&name=Colorado%20Startups%20Events) |
| Outlook.com | [Add to Outlook.com](https://outlook.live.com/calendar/0/addfromweb?url=webcal%3A%2F%2Fcoloradostartups.org%2Fcalendar.ics&name=Colorado%20Startups%20Events) |
| Any RFC 5545 client | `https://coloradostartups.org/calendar.ics` |

The calendar refreshes itself every 6 hours (`REFRESH-INTERVAL:PT6H`).

## Connect Eventus to your AI app

**MCP endpoint:** `https://coloradostartups.org/mcp/eventus` (streamable HTTP, read-only, no login)

### Claude Desktop and Claude Code

```bash
claude mcp add --transport http eventus https://coloradostartups.org/mcp/eventus
```

Or add this repo as a plugin marketplace in Claude Code: `/plugin marketplace add Colorado-Startups/events`, then install `eventus`.

### OpenCode Desktop

In `opencode.json`:

```json
{
  "mcp": {
    "servers": {
      "eventus": {
        "type": "remote",
        "url": "https://coloradostartups.org/mcp/eventus",
        "oauth": false
      }
    }
  }
}
```

### Devin Desktop

```bash
devin mcp add -s user eventus https://coloradostartups.org/mcp/eventus
```

### Zed Desktop

In `settings.json` under `context_servers`:

```json
{
  "context_servers": {
    "eventus": {
      "url": "https://coloradostartups.org/mcp/eventus"
    }
  }
}
```

### Goose Desktop

Add an extension of type **Streamable HTTP** with endpoint `https://coloradostartups.org/mcp/eventus`. No authentication.

### Copilot in VS Code

In `.vscode/mcp.json` (workspace) under `servers`, or in your global `mcpServers` setting:

```json
{
  "servers": {
    "eventus": {
      "type": "http",
      "url": "https://coloradostartups.org/mcp/eventus"
    }
  }
}
```

### Gemini Desktop

In `settings.json` under `mcpServers`:

```json
{
  "mcpServers": {
    "eventus": {
      "httpUrl": "https://coloradostartups.org/mcp/eventus"
    }
  }
}
```

### Offline option

`node scripts/aggregate.mjs --offline` then point any stdio MCP client at `node mcp/stdio-server.mjs`. Same five tools, zero network.

## What Eventus answers

| Tool | Question it answers |
| --- | --- |
| `search_events` | "Any AI meetups in Boulder this month?" |
| `this_week` | "What startup events happen this week?" |
| `events_by_region` | "What is happening in Colorado Springs?" |
| `calendar_subscribe_links` | "How do I get this in my calendar?" |
| `event_details` | "Tell me more about that one." |

## Regions

| Region | Slug | Domain | Cities / Geography |
| --- | --- | --- | --- |
| Photon Mountain | `photon-mountain` | `photonmountain.co` | Boulder, Golden, Arvada, Denver |
| Space Peak | `space-peak` | `spacepeak.co` | Colorado Springs, Fountain |
| Fusion Canyon | `fusion-canyon` | `fusioncanyon.co` | Fort Collins, Loveland, Windsor |
| Genome Basin | `genome-basin` | `genomebasin.co` | Aurora (Fitzsimons / CU Anschutz) |
| Aero Plateau | `aero-plateau` | `aeroplateau.co` | Centennial, Englewood, Lone Tree, Aurora Airport / DIA corridor |
| Therma Mesa | `therma-mesa` | `thermamesa.co` | Durango, Cortez, Pagosa Springs, Telluride, Southwest Colorado |
| Statewide | `statewide` | [coloradostartups.org](https://coloradostartups.org/) | Online and statewide events across Colorado |

## Why not a generic city feed

| Generic aggregator noise | Eventus |
| --- | --- |
| "Speed Dating, But Better!" | rejected: hard blocklist |
| "Yoga for You" | rejected: hard blocklist |
| "Fall 2026 Tuition and Fee Bill" | rejected: hard blocklist |
| "A Closer Look at Fossils" | rejected: hard blocklist |
| Boulder Open Coffee, Denver AI demo nights, Mines startup forums | accepted, deduplicated, in your calendar |

The filter is in [`scripts/lib/relevance.mjs`](scripts/lib/relevance.mjs). The proof is in [`scripts/test.mjs`](scripts/test.mjs).

## Contribute

| You want to | Do this |
| --- | --- |
| Add an event | [Open a submit-event issue](../../issues/new?template=submit-event.yml) |
| Add a whole feed or org | [Open an add-source issue](../../issues/new?template=add-source.yml) |
| Report a bug | [Open a bug issue](../../issues/new?template=bug.yml) |
| Fix or extend the pipeline | Read [CONTRIBUTING.md](CONTRIBUTING.md), branch, PR |
| Track the roadmap | [Project board #20](https://github.com/orgs/Colorado-Startups/projects/20) |

## Verify locally

```bash
python3 -I tools/checks.py --self-test
python3 -I tools/checks.py
node scripts/aggregate.mjs --offline
node --test scripts/test.mjs
```

## Layout

| Path | What it is |
| --- | --- |
| `sources.yaml` | the registry of public event feeds |
| `data/community-events.json` | curated seed events |
| `scripts/` | the zero-dependency Node pipeline |
| `mcp/stdio-server.mjs` | the optional local offline MCP server |
| `plugins/eventus/` | the plugin package (marketplace, MCP config, skill) |
| `server.json` | the MCP Registry listing |
| `dist/` | build output: events.json, calendar.ics, feed.xml |

License: CC0-1.0 for content, 0BSD for code ([LICENSES/0BSD.txt](LICENSES/0BSD.txt)).
