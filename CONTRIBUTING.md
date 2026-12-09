# Contributing

```mermaid
flowchart LR
  I["Issue or idea"] --> F["Fork or branch"]
  F --> E["Edit"]
  E --> V["Run the 4 verify commands"]
  V --> S["git commit -s"]
  S --> P["Open the PR"]
  P --> G["CI green + review"]
  G --> M["Squash merge"]
```

## The four gates

| Gate | Command |
| --- | --- |
| Text gate self-test | `python3 -I tools/checks.py --self-test` |
| Text gate | `python3 -I tools/checks.py` |
| Offline build | `node scripts/aggregate.mjs --offline` |
| Behavior tests | `node --test scripts/test.mjs` |

All pass locally before you push. Node 20+ and Python 3, nothing to install.

## The fast paths

| Change | Steps |
| --- | --- |
| Add an event | use the [submit-event issue](../../issues/new?template=submit-event.yml); a maintainer adds it to `data/community-events.json` |
| Add a feed | use the [add-source issue](../../issues/new?template=add-source.yml); a maintainer adds it to `sources.yaml` |
| Fix the pipeline | branch, edit `scripts/`, add a failing test first, verify, PR |

## Rules in one table

| Rule | Why |
| --- | --- |
| First-party public sources only | the feed owner controls the facts |
| No em dashes or en dashes | house style, machine-checked |
| Write "Colorado", never the abbreviation, in prose | house style |
| Sign off with `git commit -s` | the DCO check requires it |
| Say when an AI agent helped | honest attribution |
| No contact data, no secrets in git | `tools/checks.py` refuses them |
| Zero runtime dependencies | CI stays fast and offline-safe |

## Commit sign-off

```bash
git commit -s -m "Add the Fort Collins startup coffee feed"
```

The `-s` adds the `Signed-off-by` line the DCO check reads.
