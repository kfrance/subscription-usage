# subscription-usage

This package reads how much of each paid AI subscription has been consumed. It
talks to Anthropic, OpenAI, xAI, and Cursor using each CLI's own on-disk
credentials, asks Google's Antigravity CLI (`agy`) for its own quota reading,
normalizes the answers into a common `UsageSnapshot`, and caches
them so that several processes on one machine share a single reading instead of
competing for the same rate limit.

It exists because two applications need exactly this and used to keep separate
copies of it. LearnWhale's nightly automation uses it to decide which model
families it can still afford to dispatch work to. my-claw uses it to render a
usage panel. Both run on the same machine as the same user, so both are pointed
at the same cache.

## What it does not do

The package owns vendor access and machine-local inventory, and nothing else.
Scheduling, dispatch, eligibility scoring, and budget math belong to LearnWhale.
HTTP routes, the refresh worker, and the UI belong to my-claw. Freshness policy
belongs to whichever application is asking, because the two disagree on purpose:
LearnWhale refuses a stale reading because it gates spending, while my-claw
prefers a stale panel to an empty one.

## Commands

| Command | What it does |
| --- | --- |
| `make setup` | Install dependencies with `npm ci` |
| `make lint` | Run ESLint across the package |
| `make check` | Type-check with `tsc --noEmit` |
| `make test` | Run lint, then the type check, then the test suite |
| `npm run test:live` | Check a vendor's live payload against the provider |

Live tests call real vendor APIs with real credentials, so `make test` excludes
them. Run one when a provider starts failing in a way the fixtures do not
reproduce.

## Exports

The package ships raw TypeScript with no build step, because both consumers run
their code through `tsx`. Imports are namespaced by path; there is no root
barrel export.

| Import | Contents |
| --- | --- |
| `@kfrance/subscription-usage/types` | `UsageSnapshot`, `UsageWindow`, `UsageReset`, `UsageProvider`, `unavailableSnapshot` |
| `@kfrance/subscription-usage/providers` | One provider class per vendor |
| `@kfrance/subscription-usage/cache` | `CachingUsageProvider`, the freshness policies, and `invalidateCachedReading` |
| `@kfrance/subscription-usage/subscriptions` | Reader for the machine-local subscription inventory |
| `@kfrance/subscription-usage/lib` | File locking, atomic writes, command execution |

## Configuration and state

The subscription inventory is read from
`${XDG_CONFIG_HOME:-~/.config}/learnwhale/subscriptions.toml`, overridable with
`LEARNWHALE_AUTOMATION_META_LOOP_SUBSCRIPTIONS_PATH`.

Cached readings live in
`${XDG_STATE_HOME:-~/.local/state}/learnwhale/ai-usage/`, one file per service
plus a small `<service>.invalid.json` recording when a reading was ruled out,
overridable with `AI_USAGE_CACHE_DIR`. The same directory holds `calls.log`, one
JSON line per live call to a vendor (time, service, caller, outcome), moved aside
to `calls.log.1` at 1 MB. That directory is deliberately outside
either application's checkout so both processes find the same readings, and it
sits under `learnwhale/` because that is the path LearnWhale's unattended
automation sandbox already grants write access to.

## Reading rules

Every reader on the machine goes through the cache, so it is the one place live
calls are rationed. No service is called within 90 seconds of the last attempt,
by any process, and not at all during a rate-limit backoff. A caller that cannot
use the stored reading gets the service as unavailable, or, with `maxWaitMs`,
waits for the next allowed call or for another process's reading. How fresh a
reading must be is each caller's `Freshness` policy; `capturedAfterFreshness`
asks for one taken after a given moment.

## Consuming this package

Both applications depend on a specific commit rather than a version, because the
package is never published and carries no version number. See `AGENTS.md` for
how to change the pinned commit and what to do after landing a change here.
