<div align="center">

# equity-watch

**Price alerts that don't stop at "it fired."**

A self-hosted alert engine for US equities. It watches price levels, trailing stops,
volume and moving averages against Schwab market data, and every firing lands in a
**revisit queue**: a ranked list of levels that got taken out and now need a decision.
A static browser dashboard shows the queue, your holdings and every live alert, and
lets you act on them from any device, or lets an AI agent act on them for you, with
your approval, through WebMCP in the browser or an MCP server.

![Node 26](https://img.shields.io/badge/node-26-339933?logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)
![Market data: Schwab](https://img.shields.io/badge/market%20data-Schwab%20API-00A0DF)
![AWS optional](https://img.shields.io/badge/AWS-S3%20%C2%B7%20CloudFront%20%C2%B7%20SQS-FF9900?logo=amazonwebservices&logoColor=white)
![Docker](https://img.shields.io/badge/docker-ready-2496ED?logo=docker&logoColor=white)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)

[Quick start](#quick-start) · [How it works](#how-it-works) · [Worked example](#a-worked-example) · [Alerts](docs/ALERTS.md) · [Holdings](docs/HOLDINGS.md) · [Dashboard](docs/DASHBOARD.md) · [MCP server](docs/MCP.md) · [Docker](docker/README.md) · [Architecture](docs/ARCHITECTURE.md)

<img src="docs/images/queue-row.png" alt="A revisit queue row: priority 70, the English headline, the new and held tags, the fired line with a suggested level, price since the fire, the position, why it ranks where it does, and the Details, Chart, Re-suggest, Apply and Dismiss actions with how long a dismissal waits" width="900">

<sub>Screenshots come from the test fixture server. Every symbol, level and position in them is invented.</sub>

</div>

With a Webull API key it also keeps your positions in step with your Webull accounts,
and can send stop, buy and sell orders from the page behind an authenticator code.

Built to replace a capped, paid alert subscription. Everything that holds state
(alerts, positions, the queue) lives in flat JSON files on one machine. The cloud
only holds a rendered copy of what that machine published, plus a mailbox of
changes waiting to be collected.

## What it uses

Only Schwab is required. Everything else is optional, and the engine runs without it.

| What | Service | Needed? |
|---|---|---|
| Quotes, daily and minute bars, market hours | [Charles Schwab Trader API](https://developer.schwab.com/), Market Data product | **Yes.** Free with a Schwab account. OAuth login in a browser, renewed weekly. See [`docs/SETUP.md`](docs/SETUP.md) |
| Sector, industry and listing exchange | [Financial Modeling Prep](https://site.financialmodelingprep.com/) | Optional. Free tier, 250 calls/day, cached locally. Without it, chart links fall back to the bare symbol |
| Charts | [TradingView](https://www.tradingview.com/) | Links and the free embeddable chart widget. No account or key |
| Positions, cash and orders | [Webull OpenAPI](https://developer.webull.com/) | Optional. Syncs lots, sales, cash and open stops from mapped accounts every check; orders from the page go through an always-on watcher. Login approved in the Webull app. See [`docs/HOLDINGS.md`](docs/HOLDINGS.md#syncing-from-webull) |
| Dashboard hosting | AWS S3 + CloudFront | Optional. The page is static files; a CloudFormation template is included (`infra/`) |
| Editing from the dashboard | AWS Lambda (Node 24) + SQS FIFO | Optional. Changes queue in the cloud and the local machine collects them |
| Custom domain | AWS Route 53 + Certificate Manager | Optional. Otherwise the site serves from its `*.cloudfront.net` URL |
| Scheduled runs | Windows Task Scheduler, cron, or Docker | One of them, to run unattended |
| Run monitoring | [healthchecks.io](https://healthchecks.io) or any ping URL | Optional dead-man's switch for scheduled runs |
| AI agents | [WebMCP](https://github.com/webmachinelearning/webmcp) (Chrome 149+, behind a flag) or any [MCP](https://modelcontextprotocol.io/) client | Optional. The same tools either way; see [Agents](#agents-webmcp-and-mcp) |
| Importing existing data | TradingView alert CSV exports, Webull holdings CSV exports | One-time migration only. With the Webull API, `holdings sync` replaces the CSV import |

The CLI is TypeScript on Node.js 26, with [commander](https://github.com/tj/commander.js),
[csv-parse](https://csv.js.org/parse/)/[csv-stringify](https://csv.js.org/stringify/),
the AWS SDK v3 (S3, CloudFront, SQS) and the
[MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk). `.env` is
read by Node itself (`process.loadEnvFile`).
The dashboard is plain HTML, CSS and JavaScript with no framework or bundler; it
loads Archivo from Google Fonts and decrypts private holdings and stories in the
browser with WebCrypto. Tests use [Vitest](https://vitest.dev/) and [Playwright](https://playwright.dev/).

---

## Quick start

`docs/SETUP.md` covers registering the Schwab app and the one-time OAuth login. Then:

```bash
npm install
npm run build
node dist/cli.js schwab-login        # interactive OAuth; re-run weekly
node dist/cli.js alert add GMED 80.5
node dist/cli.js alert check
node dist/cli.js dashboard
```

The examples here spell out `node dist/cli.js`. `npm link` gets you `equity-watch ...`
instead, and `npm run cli -- alert check` runs from `src/` via `tsx` and skips the
build. Every command and command group (`alert`, `alert revisit`, `holdings`,
`holdings stop`, `orders`, `ops`, `spreads`, `webull`, `profile`) supports `--help`. A bare ticker is a shortcut
for "show me everything on this symbol": `node dist/cli.js TSLA`.

To run it unattended, register `scripts\check-and-publish.ps1` with Task Scheduler
(or `scripts/check-and-publish.sh` with cron); see [`docs/SCHEDULING.md`](docs/SCHEDULING.md).
On a Docker host, `docker/` runs the same loop in one container, with the order
watcher and the MCP server as optional services beside it; see
[`docker/README.md`](docker/README.md).

### Command map

| command | what it does |
|---|---|
| `<SYMBOL>` | Show one ticker's alerts |
| `schwab-login` | Interactive Schwab OAuth login; needed again every 7 days |
| `webull-login` | Create a Webull token, approved with a code in the Webull app if Webull asks; lasts while it is used |
| **Alerts** | |
| `alert add` / `edit` / `remove` / `list` | Manage static, trailing, volume, and moving-average alerts |
| `alert check` | One polling pass against live quotes — **this is what the scheduler runs** |
| `alert seed` | One-time migration of the two TradingView CSV exports |
| `alert migrate-directions` | One-time upgrade of stores written before directions existed |
| **The revisit queue** | |
| `alert revisit list` | List entries in queue order |
| `alert revisit relevel` | Fetch bars, propose new levels |
| `alert revisit apply <id>` | Move the alert to the proposed level and close the entry |
| `alert revisit dismiss <id> [--days N]` | Take the entry off the queue for N trading days, leave the alert alone |
| `alert revisit rules` | Apply the queue rules now, on the last regular-session trade (the check does this in the session) |
| **Holdings** | |
| `holdings sync` | Bring Webull-kept positions in line with Webull and record each account's cash (`--dry-run` to preview) |
| `webull accounts` | List the Webull account ids, for `WEBULL_ACCOUNTS` |
| `holdings import` | One-time import of Webull holdings CSV exports |
| `holdings add-lot` / `list` | Record and review purchase lots |
| `holdings cover` | Give every uncovered position a starting alert |
| `holdings check` | The three basis-relative conditions |
| `holdings stop add` / `list` / `remove` | Record stops for positions Webull doesn't keep (not live-monitored) |
| **Orders** | |
| `orders totp-setup` | Make the authenticator secret every order needs a code from |
| `orders watch` | The always-on service that sends orders queued from the page |
| **Spread stops** | |
| `spreads sync` / `check` / `list` | Stop levels for option spreads from spread-book ([details](docs/SPREADS.md)) |
| **Output** | |
| `dashboard` | The periodic document: terminal view, JSON, static site, or S3 publish |
| `analyze` | Breakout-confirm a TradingView CSV (`--csv`) or your own triggers (`--from-alerts`) |
| **Dashboard edits** | |
| `ops pull` | Apply changes queued from the browser (no-op without `OPS_QUEUE_URL`) |
| `ops apply` | Apply one op from a JSON file, no AWS involved |
| **Agents** | |
| `mcp` | Serve the dashboard's agent tools over MCP: stdio, or Streamable HTTP with `--http` |
| **Reference data** | |
| `beta [symbols...]` | Write Schwab's beta per symbol as JSON for another program ([details](docs/BETA.md)) |
| `profile fetch` / `list` / `show` | Sector/industry/exchange cache from Financial Modeling Prep |

Flags that recur across groups: `--alerts-file`, `--revisits-file`, `--holdings-file`,
`--config`, `--cache-dir`/`--no-cache`, `--profile-cache-dir`, and
`--app-key`/`--app-secret`/`--token-path` (or `SCHWAB_APP_KEY` / `SCHWAB_APP_SECRET`
in `.env`).

---

## How it works

One scheduled script on one machine does everything, every 15 minutes through the
trading day. Each run is a fixed sequence of commands, and the order is the point:

```
   ┌───────────────────────────────────────────────────────────────┐
   │  every 15 min (cron, Docker, or Task Scheduler)                │
   │                                                                │
   │  1. ops pull        apply edits you queued from the dashboard  │
   │  2. holdings sync   bring Webull-kept positions and cash in    │
   │                     line with Webull (skipped if unconfigured) │
   │  3. spreads sync    take spread-book's stop levels             │
   │  4. holdings cover  give any uncovered position a first alert  │
   │  5. alert check     poll quotes → fire alerts → append to queue│
   │  6. spreads check   the same for the spread stops              │
   │  7. dashboard --publish --skip-unchanged  → the browser page   │
   └───────────────────────────────────────────────────────────────┘

   alerts.json   revisits.json   holdings.json     ← all local, never uploaded
```

- **`ops pull` runs first** so the same run's `alert check` evaluates the changes you
  just made from the page.
- **`holdings sync` comes before `holdings cover`** so a position bought at Webull
  is recorded, and gets a starting alert, in the same cycle.
- **`holdings cover` sits before the check** so a lot you added from the page gets a
  starting alert in the same cycle.
- **Orders don't wait for any of this.** `orders watch` runs all the time beside the
  schedule and sends an order within seconds of it being queued.
- **`alert check`** exits without spending a quote request when the market is closed.
- **`dashboard --publish --skip-unchanged`** decides whether anything happened
  *before* fetching quotes, so a quiet run costs zero API calls.

**Alerts never disarm.** A firing appends to the revisit queue and the alert keeps
watching at its original level, so nothing stops being monitored while an entry sits
there waiting for you. Re-fire suppression, per kind, is in
[`docs/ALERTS.md`](docs/ALERTS.md#alerts-never-disarm).

## A worked example

One alert on AA, from typing it to deciding what to do about it.

**1. You add it.** AA is trading around 38, and you want to hear about 43.

```bash
node dist/cli.js alert add AA 43
```

The alert is recorded as a **below-side** alert watching for an **upward** crossing.
The side is inferred from the live price; you never pick it.

**2. The scheduled runs poll it.** Each `alert check` fetches one quote batch covering
every live alert and position, sees AA below 43, and does nothing. Those runs publish
nothing, because nothing changed.

**3. It fires.** AA trades 44.10. In that one run, automatically: a revisit entry is
appended to `revisits.json` recording the level, the trigger price, the session and
the alert's condition *in words as it stood at that moment*; the alert **stays live at
43**; `reports/alert_triggers_<timestamp>.csv` is written; and the dashboard is
published, so an open tab toasts it. If AA crossed back under 43 within the next
`holdDays` trading days, that crossing would be **folded onto this same entry** as the
reversal rather than queued separately.

**4. You ask what to do about it.** Nothing re-levels itself, so the queue waits for
you. *Suggest level* on the row pulls daily bars for that entry, proposes a level and
scores it; *Apply → 55* takes it. The same thing over the whole queue, from the CLI:

```bash
node dist/cli.js alert revisit relevel
node dist/cli.js alert revisit apply rv0000a1
```

Either way the alert moves to 55, its crossing baseline is re-seeded so it doesn't
fire just because the level moved, and the entry closes as `applied` with the move
recorded. Both run the same code, so both propose the same level.

**5. It fires again, and this one needs a decision.** AA takes out 55 too, at 55.60.
The queue row is the whole verdict in one place: priority, the English headline, the
`new` tag because it fired in the last two trading days, the `held` tag because AA is in
`holdings.json`, what has happened since, and why it ranks where it does:

![A revisit queue row: priority 70, the headline, the new and held tags, the fired line with a suggested level, price since the fire, the position, what the suggestion was read off, why it ranks where it does, and the Details, Chart, Re-suggest, Apply and Dismiss actions with how long a dismissal waits](docs/images/queue-row.png)

The priority is not a recommendation to buy. It ranks what most deserves your
attention. New fires go to the top, and fires that ran 2% past their level within two
days go above those. Next come reminders: dismissals whose wait ran out while price
kept going. Then drifts: alerts on symbols you don't hold whose price went 3 ATRs the other
way. A held position adds to any of them. Dismiss takes a row off the queue for a
number of trading days, never for good. [`docs/ALERTS.md`](docs/ALERTS.md#what-is-in-the-queue-and-in-what-order)
has the rules and their settings.

**6. Details, if the headline isn't enough.** *Details* opens the trigger drawer.
Everything here except the current price was recorded when it fired, so it stays true
even after you move or delete the alert:

![The trigger details drawer: when it fired and in which session, status, the condition at trigger time, price and level at trigger, direction, the breakout verdict, move past level, volume vs normal, the priority and why, the suggested level, the watch-history line, and the position](docs/images/trigger-details.png)

**7. The story is the part a flat list hides.** Two fires with the re-level between
them, which is the chase the queue exists to make visible, and your own buys and sales
threaded through it (in bold, so they stand out from the fires), so you can see what you did around each fire. "Holding AA" on a
fire means you held it *then*. Stories are published only inside the encrypted
holdings vault, so they appear once editing is unlocked and never on the public page.

![A story: AA has fired 2 times since Sep 20, walking its level from 43 up to 55, with 1 still open, followed by the dated sequence: started watching, bought and added to the position (both in bold), fired while held, the re-level, and fired again](docs/images/story.png)

**8. You decide, from the page this time.** With editing unlocked, the alert's drawer
carries an edit form, price and volume together. (The queue row's *Suggest level* and
*Apply* from step 4 are the shortcut when you agree with what it proposes; this is
for when you don't.)

![The alert edit form: a Level field, a Fires on select, a Volume mode select, a volume amount field, a window select, Queue edit and Remove alert buttons, and a note that the edit is applied at the next scheduled check and rejected if the alert changes before then](docs/images/alert-edit.png)

**9. Nothing pushes to the machine, so the page says when.** *Queue edit* posts the op
and the row says what it is waiting for, from the scheduler's own next-run time:

![A pending row: the pending tag, edit AA level 55 to 61, queued just now, a Forget button, and the line Applies at the next check, 4:47 PM (in 9 min)](docs/images/pending.png)

The header carries it too, so a drained queue still answers "when does this refresh?":

![The header line reading Updated just now, next check 4:48 PM](docs/images/updated.png)

**10. The next run closes the loop.** Its `ops pull` applies the edit (closing the
alert's open queue entries), `alert check` evaluates AA against the new level in the
same run, and the publish carries the result back, so the pending row resolves into
applied or rejected with a reason. How that round trip works:
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md#closing-the-loop).

## What runs by itself, and what you do

### Automatic, every scheduled run

| | |
|---|---|
| Applying dashboard edits | `ops pull` drains the SQS queue until it is empty and logs every result |
| Webull sync | `holdings sync`: each Webull-kept position's buys and sales become lots and sales, its open stops are copied onto it, and each account's cash and BIL are recorded, with a warning when cash runs low or margin is used |
| Covering new positions | `holdings cover` gives any held symbol with no live alert a starting level |
| Polling | `alert check`: one quote batch for every live alert and position, gated on Schwab's real market hours (half days included) |
| Firing and queueing | triggers append to `revisits.json` with a snapshot of the alert as it was |
| Spread stops | `spreads sync` and `spreads check`: stop levels for option spreads from spread-book, watched like static levels, for its real book and, kept apart and tagged *paper*, its paper trades ([docs/SPREADS.md](docs/SPREADS.md)) |
| Publishing | `dashboard --publish --skip-unchanged`, which skips quotes entirely on a quiet run |
| The page itself | re-fetches `dashboard.json` every minute, toasts new triggers, counts down to the next check |
| Orders (always on) | `orders watch` sends what the page queues after checking the authenticator code, and sets a buy's stop once the buy fills ([docs/HOLDINGS.md](docs/HOLDINGS.md#orders)) |

Also automatic, but **only while a browser tab is open**: OS notifications for new
triggers (background tab, other window, or minimized, but not once the tab is closed;
that would need Web Push, which nothing sends yet).

### Things you do

| | how often |
|---|---|
| `schwab-login` | **weekly.** Schwab's refresh token lives 7 days and only an interactive browser flow renews it |
| `webull-login` | when the Holdings page says "Webull login needed". The token lasts until 15 days pass unused, and the sync uses it every check |
| `npm run build` | after any change under `src/`. The scheduled task runs `dist/`, not `src/` |
| `alert revisit relevel`, or *Suggest level* on a queue row | when you want proposed levels and priority scores. The scheduled run does **not** do this: an entry has no `suggestedLevel` or priority until you ask, per entry from the page or over the whole queue from the CLI |
| `alert revisit apply` / `dismiss`, or *Apply* / *Dismiss* on the page | deciding what to do about a queue entry. Nothing ever re-levels itself |
| `holdings check` | the three basis-relative conditions; not in the scheduled run, and daily is plenty. The page shows the two of them that are state rather than events |
| `analyze` | breakout-confirming a batch of triggers, once or twice a day at most |
| `profile fetch` | topping up the sector/exchange cache (250/day free tier) |
| `holdings add-lot` | for positions Webull doesn't keep. Webull-kept ones follow the account, and a position new at Webull waits on the page for **Adopt** |

Two deliberate non-features, so you don't go looking for them:

- **There is no "apply now" button.** The page is static files on S3 and the Lambda
  can only write to SQS; nothing in AWS can reach the machine. A queued edit lands at
  the next scheduled check, and the page's job is to say when
  ([why](docs/ARCHITECTURE.md#state-is-local-the-cloud-is-a-mailbox)).
- **A hand-entered stop is a record, not an order.** Nothing fires when price crosses
  one. Stops on Webull-kept positions are real Webull orders, which Webull executes.

---

## The four alert kinds

`alerts.json` is the source of truth. It exists partly because TradingView has no API
to read your pending alerts back out.

```bash
# Static: fires when price crosses a level in the watched direction (up by default)
node dist/cli.js alert add GMED 80.5
node dist/cli.js alert add --symbol AAPL --level 150 --direction down    # or: either

# Trailing: fires on a rise of N% or $N off the low since it was set (or a fall off the high)
node dist/cli.js alert add --symbol AAPL --trail-percent 3 --direction up

# Volume: an absolute share count (2.5M) or a multiple of typical volume; standalone,
# or after a static/trailing alert's or moving-average cross's price condition
node dist/cli.js alert add --symbol AAPL --volume-at-least 2.5M
node dist/cli.js alert add --symbol AAPL --level 150 --volume-ratio 1.5

# Moving average: fires on a cross of, or touch of, an SMA/EMA
node dist/cli.js alert add --symbol AAPL --ma sma200@1W
```

Three rules that surprise people:

- **Side is inferred, and it is not the direction.** Above or below is worked out
  from the live price when you add it. A level *below* the price with the default
  `--direction up` fires only when price drops under it and comes back up through it.
- **One live alert per symbol and side.** `alert add` and the dashboard replace the
  existing one (you typed the level you want); `alert seed` and `holdings cover` keep
  whichever is closer to the price.
- **Prefer `--volume-ratio` to an absolute volume.** A fixed threshold rots silently as
  liquidity changes; an imported one fired on 82 of 82 sessions.

All four kinds can also be added and edited from the dashboard, with the same
validation: the New alert form takes a kind and shows only the fields it needs.

![The Alerts table with one row per kind: a static alert with an edit pending tag, a price-AND-volume alert, a standalone volume alert, a moving-average alert and a trailing alert, the last two showing a moving level](docs/images/alerts-table.png)

Everything else (volume windows and baselines, moving-average semantics, market hours,
the revisit queue and its scoring, `alert seed`) is in
[`docs/ALERTS.md`](docs/ALERTS.md).

## Deploying the dashboard (optional)

`infra/cloudformation.yaml` creates a private S3 bucket, a CloudFront distribution,
and a publish-only IAM user. Put the stack's settings in `.env` (see
[`.env.example`](.env.example) for the full list) and deploy with the script:

```bash
./scripts/deploy-stack.sh              # or: .\scripts\deploy-stack.ps1
./scripts/deploy-stack.sh --dry-run    # print the resolved parameters, deploy nothing
```

It reads every parameter from `.env` — bucket, region, ops token, custom domain,
hosted zone, basic auth — and a `Key=Value` argument overrides one for that run.
Then copy the stack outputs into `.env` (`S3_BUCKET`, `AWS_REGION`,
`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`). The script prints every output but the
secret key, so it never lands in scrollback or a log; read that one once with

```bash
aws cloudformation describe-stacks --stack-name <stack> \
  --query "Stacks[0].Outputs[?OutputKey=='SecretAccessKey'].OutputValue" --output text
```

**Rotating the key:** bump `PUBLISH_KEY_SERIAL` in `.env` and deploy. CloudFormation
creates a new key and deletes the old one in the same update, so publishing and
`ops pull` fail until the new key is in `.env` and whatever publishes (the Docker
container, `docker compose up -d`) has restarted with it.

**Use the script rather than `aws cloudformation deploy` by hand.** Every parameter
in the template defaults to empty or false, so a deploy that omits one *clears it on
the live stack*: leave `EnableOps` out and the Lambda, the queue and `/api/*` are
deleted; leave `CustomDomain` out and the alias and its certificate go with it.
Nothing warns you, and the site looks fine until the next queued edit vanishes. The
script passes all of them every time, and refuses to deploy if a value the live
stack has set would resolve to empty here.

A custom domain is optional — leave `CUSTOM_DOMAIN` empty and the site serves from
the distribution's `*.cloudfront.net` URL. With one set, the template requests a
certificate and adds the alias record, and the first deploy waits a few minutes on
DNS validation. `HOSTED_ZONE_ID` must be the **public** Route 53 zone; a private zone
of the same name is easy to pick by mistake and works for neither.

- **Preview locally first:** `node dist/cli.js dashboard --site site`, then serve
  `site/` with any static server.
- **Publish:** `node dist/cli.js dashboard --publish --skip-unchanged --quiet`.
- **Editing from the page** needs `OPS_QUEUE_URL` and a 32+ character `OPS_TOKEN` in
  `.env`. Generate the token with `openssl rand -hex 32`; a memorable one makes the
  holdings vault brute-forceable.
- **The site is public by default.** Alerts, levels, triggers, and *which* symbols you
  hold are visible to anyone with the URL; share counts, basis, value, stops, and
  the stories of when you bought and sold are not published in the clear. Turn on basic auth if that isn't acceptable. The full model:
  [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md#what-the-token-protects-and-what-it-doesnt).

## Agents (WebMCP and MCP)

The dashboard's reads and queued edits are also **tools an AI agent can call**:
reading the queue, adding or editing alerts, applying a suggested level, and, only if
you allow it, your holdings. There is one set of tools (`web/webmcp.js`) and two ways
to reach it:

- **In the browser, through [WebMCP](https://github.com/webmachinelearning/webmcp).**
  The page registers the tools with the browser, for an assistant working beside you
  in the tab. Today that means Chrome with `chrome://flags/#enable-webmcp-testing`;
  DevTools → Application → WebMCP lists and runs them.
  [Details](docs/DASHBOARD.md#agent-tools-webmcp).
- **Anywhere else, through MCP.** `node dist/cli.js mcp` serves the same tools to
  Claude Code (stdio) or Open WebUI (`--http`), reading the published site and queueing
  through the same `/api/ops` with the ops token from `.env`.
  [Details](docs/MCP.md).

Whichever way it arrives:

- **Every change needs your approval.** The page shows its own dialog; the MCP server
  asks through the client (MCP elicitation). On the page you can switch that off
  with *Agent changes without asking*.
- **An agent queues changes like the page does.** They apply at the next scheduled
  check, and the tool answers "queued", never "done".
- **Holdings stay off by default.** An agent sees positions only after you tick
  "Agents may see holdings" on the page, or start the server with `--allow-holdings`,
  because tool output goes to the agent's model.
- **Agents can't place orders.** There are no order tools, on purpose; orders go only
  from the page, with an authenticator code.

## When something breaks

- **Everything that needs a quote exits with code 3, or the page says "checks paused,
  login expired".** The Schwab login lapsed (they last 7 days). Log in again for the
  machine that runs the checks, and only that one: a login elsewhere likely revokes it.
  Run `node dist/cli.js schwab-login` there. If the checks run in Docker, run this from
  your checkout instead, which uses the paste-back flow because the container has no
  browser:

  ```bash
  # Add -H ssh://user@host after docker, or set DOCKER_HOST, if the container runs on another machine
  docker compose -f docker/docker-compose.yaml run --rm cli schwab-login
  ```

  Queued edits wait and are applied on the next run. Why it behaves this way:
  [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md#when-the-schwab-login-expires).
- **The Holdings page says "Webull login needed".** The Webull token died. Run
  `webull-login` where the sync runs (`docker compose ... run --rm cli webull-login` in
  Docker) and, if Webull asks for approval, enter its code in the Webull app within 5
  minutes. Until then Holdings shows what Webull last said, and orders are refused.
- **A code change didn't show up on the page.** Nothing rebuilds `dist/` for you. Run
  `npm run build`, and the next check publishes. A field that arrives empty is usually
  a stale `dist/`, not missing data.
- **A command "worked" but printed nothing.** On Windows, check for output, not just
  exit code 0, and see `CLAUDE.md` before touching `src/entrypoint.ts`. An importer
  that finds zero rows is usually being fed the wrong TradingView CSV schema.
- **A queued edit is still "pending".** It applies at the next scheduled check; the
  page shows when. If that time has passed, the scheduled task isn't running.

---

## Reference

| doc | covers |
|---|---|
| [`docs/SETUP.md`](docs/SETUP.md) | Schwab app registration, `.env`, first login, FMP key |
| [`docs/SCHEDULING.md`](docs/SCHEDULING.md) | Task Scheduler / cron setup and the reasoning |
| [`docker/README.md`](docker/README.md) | Running the scheduled loop in a container, and moving existing state into it |
| [`docs/ALERTS.md`](docs/ALERTS.md) | Alert kinds in depth, volume baselines, moving averages, market hours, re-fire rules, the revisit queue and its scoring, `alert seed` |
| [`docs/HOLDINGS.md`](docs/HOLDINGS.md) | Lots and stops, `holdings cover`, the Webull sync and import, orders and their checks, basis-relative alerts |
| [`docs/DASHBOARD.md`](docs/DASHBOARD.md) | Terminal and browser dashboard, views, notifications, headlines and stories, the WebMCP tools |
| [`docs/MCP.md`](docs/MCP.md) | The MCP server: access flags, approval, running it for Claude Code and Open WebUI |
| [`docs/SPREADS.md`](docs/SPREADS.md) | Spread stops from spread-book: the shared files (real and paper), `spreads sync` and `spreads check`, what is kept apart from the main book |
| [`docs/BETA.md`](docs/BETA.md) | `beta`: the betas file for another program, its guarantees and exit codes |
| [`docs/ANALYSIS.md`](docs/ANALYSIS.md) | `analyze` breakout confirmation, `analysis.config.json` tuning, the FMP profile cache |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | The Lambda/SQS edit round trip, the encrypted holdings vault, the Schwab login expiry, encryption and threat model |

## Development

```bash
npm test          # eslint over web/ and src/, typecheck of src/ and tests/, then vitest
npm run lint      # eslint alone
npm run typecheck
npm run test:ui   # Playwright tests of the page; with Google Chrome installed, also its real WebMCP
npx tsx playwright/agentEval.ts [--via mcp]   # a local model (Ollama) driving the agent tools
```

Real financial data stays out of git (`holdings.json`, `alerts.json`, `revisits.json`,
`webull_*.csv`); the tests run against anonymized fixtures in `tests/fixtures/`.
`analysis.config.json` must stay in the repo root.

**`CLAUDE.md` documents the patterns in this codebase that look wrong and are
load-bearing. Read it before refactoring anything here.** It also covers regenerating
the README screenshots (`playwright/screenshots.ts`).

## License

[AGPL-3.0](LICENSE). You can use, change and self-host it. If you run a modified version as a service for other people, you must publish your changes under the same license.

## Disclaimer

A personal tool, not a trading system. Priority scores rank what most deserves your
attention, not what to buy or sell, and nothing here is investment advice. Market data
comes from Schwab as-is; check a level against your broker before acting on it.
