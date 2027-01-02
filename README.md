# Colorado Startups Events (Customer #1 of Calendriel)

**One calendar for every startup and investor event in Colorado. Powered by [Colorado-Startups/calendriel](https://github.com/Colorado-Startups/calendriel).**

```mermaid
flowchart LR
  ENG["Colorado-Startups/calendriel<br/>product.lock + bump.yml"] -->|"Customer #1 Config"| BP["blueprints/calendriel.yaml<br/>7 Locked Regions + Statewide"]
  A["36 public feeds<br/>Luma, Meetup, ICS, web"] --> B["aggregate.mjs<br/>every 6 hours"]
  C["data/community-events.json<br/>curated seed"] --> B
  B --> D["relevance filter<br/>Colorado + startup only"]
  D --> E["dedup<br/>same event, many sources"]
  E --> F["dist/events.json + dist/calendar.ics + dist/feed.xml"]
  F --> I["Calendriel MCP (/mcp/calendriel)<br/>+ /mcp/eventus alias"]
  I --> L["8 AI desktop apps"]
```

> **Calendriel is an open-source Hero Agent from Colorado Startups. It runs in your own AI tool and can make mistakes, so verify event dates, times, locations, and organizer links before attending.** **Eventus** (the `/mcp/eventus` compatibility alias) is a Hero Agent run by Colorado Startups. It is read-only, powered by AI, can make mistakes, and answers only from Colorado startup event data ([`Colorado-Startups/brand@v6.1.0`](https://github.com/Colorado-Startups/brand/releases/tag/v6.1.0), Decisions 147 and 151 to 154; Calendriel Portrait A & Knowstor in `61797e5`, Decisions 155 and 156). It never registers you, emails you or sells data.

| KPI | Value |
| --- | --- |
| Upstream engine | [`Colorado-Startups/calendriel`](https://github.com/Colorado-Startups/calendriel) (`product.lock`) |
| Event sources | 36 |
| Sync cadence | every 6 hours |
| Runtime dependencies | 0 (Node 24+ standard library) |
| AI apps supported | 8 |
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

**MCP endpoint:** `https://coloradostartups.org/mcp/calendriel` (streamable HTTP, read-only, free [Colorado Startups](https://coloradostartups.org/login/) OAuth 2.1 account required)

### Claude Desktop and Claude Code

```bash
claude mcp add --transport http eventus https://coloradostartups.org/mcp/calendriel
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
        "url": "https://coloradostartups.org/mcp/calendriel"
      }
    }
  }
}
```

### Devin Desktop

```bash
devin mcp add -s user eventus https://coloradostartups.org/mcp/calendriel
```

### Zed Desktop

In `settings.json` under `context_servers`:

```json
{
  "context_servers": {
    "eventus": {
      "url": "https://coloradostartups.org/mcp/calendriel"
    }
  }
}
```

### Goose Desktop

Add an extension of type **Streamable HTTP** with endpoint `https://coloradostartups.org/mcp/calendriel`. Sign in with your free Colorado Startups account via OAuth 2.1.

### Copilot in VS Code

In `.vscode/mcp.json` (workspace) under `servers`, or in your global `mcpServers` setting:

```json
{
  "servers": {
    "eventus": {
      "type": "http",
      "url": "https://coloradostartups.org/mcp/calendriel"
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
      "httpUrl": "https://coloradostartups.org/mcp/calendriel"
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
| Fluxon Ridge | `fluxon-ridge` | `fluxon-ridge.coloradostartups.org` | Colorado Springs, Fountain |
| Plasma Prairie | `plasma-prairie` | `plasma-prairie.coloradostartups.org` | Fort Collins, Loveland, Windsor |
| Neuron Basin | `neuron-basin` | `neuron-basin.coloradostartups.org` | Aurora (Fitzsimons / CU Anschutz) |
| Graviton Upland | `graviton-upland` | `graviton-upland.coloradostartups.org` | Centennial, Englewood, Lone Tree, Aurora Airport / DIA corridor |
| Therma Mesa | `therma-mesa` | `thermamesa.co` | Durango, Cortez, Pagosa Springs, Telluride, Southwest Colorado |
| Zeolite Plateau | `zeolite-plateau` | `zeolite-plateau.coloradostartups.org` | Grand Junction, Fruita, Palisade, Western Slope |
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
node tools/checks.ts --self-test
node tools/checks.ts
node scripts/aggregate.mjs --offline
node --test scripts/test.mjs
node --test worker/test/worker.test.mjs
```

## Layout

| Path | What it is |
| --- | --- |
| `product.lock` & `.github/workflows/bump.yml` | upstream pin to `Colorado-Startups/calendriel` |
| `blueprints/calendriel.yaml` | Customer #1 topic, 7 locked regions + statewide, endpoints |
| `sources.yaml` | the registry of 36 public event feeds |
| `data/community-events.json` | curated seed events |
| `scripts/` | the zero-dependency Node pipeline |
| `mcp/stdio-server.mjs` | the optional local offline MCP server |
| `plugins/eventus/` | the plugin package (compatibility marketplace & skill) |
| `server.json` | the MCP Registry listing |
| `dist/` | build output: events.json, calendar.ics, feed.xml |

License: CC0-1.0 for content ([LICENSE](LICENSE)), Apache-2.0 and 0BSD for code ([LICENSES/Apache-2.0.txt](LICENSES/Apache-2.0.txt), [LICENSES/0BSD.txt](LICENSES/0BSD.txt)).
