# Eventus App Blueprint (`$99` Store Kit & Open Engine)

**Bundle ID:** `org.coloradostartups.eventusapp` | **Private Companion:** `Colorado-Startups/events-pro` | **Public Engine:** `Colorado-Startups/events`

```mermaid
flowchart LR
  OSS["1. Colorado-Startups/events<br/>OSS Aggregator + Worker"] --> APP["Eventus App<br/>$99 Mac & Windows Store"]
  APP -->|"Quest 1-2"| GH["Buyer GitHub Repo<br/>sources.yaml + blueprints/eventus.yaml"]
  APP -->|"Quest 3-4 · PKCE"| CF["Buyer $0 Cloudflare Worker<br/>HTML + JSON + ICS + RSS + 6h Cron"]
  APP -->|"Quest 5 · Keyless"| AI["8 Allowed AI Desktop Apps<br/>Streamable HTTP /mcp"]
```

## Five-Quest Onboarding Loop

| Quest | Action | Result | Cost |
| ---: | --- | --- | ---: |
| 1 | Connect GitHub & fork `events` | Personal or org repository ready | `$0` |
| 2 | Pick event sources in `sources.yaml` | Custom city and sector feeds configured | `$0` |
| 3 | Deploy Cloudflare Worker (`worker/`) | Live `/`, `/events.json`, `/calendar.ics`, `/feed.xml` | `$0` Free Tier |
| 4 | Enable 6h Cron (`0 */6 * * *`) | `scheduled()` heartbeat or rebuild webhook alongside `sync.yml` | `$0` Free Tier |
| 5 | Copy `/mcp` URL into AI Desktop App | Keyless 5-tool read-only event queries | `$0` |

## Architecture Summary

| Surface | Path | Output |
| --- | --- | --- |
| Declarative config | [`blueprints/eventus.yaml`](../blueprints/eventus.yaml) | Companion bundle ID, quests, regions, schedule |
| Edge Worker | [`worker/src/index.mjs`](../worker/src/index.mjs) | HTML calendar, JSON, RFC 5545 ICS, RSS, `/mcp` |
| Worker config | [`worker/wrangler.jsonc`](../worker/wrangler.jsonc) | Cloudflare Worker + `0 */6 * * *` cron |
| Verification | [`worker/test/worker.test.mjs`](../worker/test/worker.test.mjs) | Node test suite covering all HTTP & MCP routes |
