# The dashboard

Reference for the terminal `dashboard` command and the browser site built from the
same document. Editing, the queue behind it, and the security model are in
[ARCHITECTURE.md](ARCHITECTURE.md).

The three CSV writers this project also has (`breakout_report_*`,
`alert_triggers_*`, `holdings_alerts_*`) are event logs: each covers one subsystem
and is only written when something fired. A periodic dashboard needs the opposite —
one document, emitted on a schedule, that's just as meaningful on a quiet day as on
a busy one.

```bash
node dist/cli.js dashboard                        # terminal view + reports/dashboard_<timestamp>.json
node dist/cli.js dashboard --quiet --out out.json
node dist/cli.js dashboard --approaching --within-pct 3 --limit 40
```

Six sections, in the order they print:

1. **Summary** — live alerts, symbols covered, open vs. actionable queue entries,
   triggers in the last `--window-days` (default 7), positions held, and how many
   alerts had no quote this run.
2. **Revisit queue** — what needs a decision, ranked by the queue rules, each row carrying its
   proposed level and the signal breakdown behind its score. Every open entry,
   unless `--limit` caps it: the site only publishes every 15 minutes or so, so a
   capped queue made anyone clearing it in one sitting stop and wait for the rest.
3. **Stories** — tickers that have fired more than once, or once around a buy or
   sale, threaded into a narrative (below). Every such ticker has one; the
   terminal prints the latest five, and the page shows each in its drawers.
4. **Approaching** — *off by default*; pass `--approaching`. Live alerts within
   `--within-pct` (default 5%) of firing, sorted by distance, capped at `--limit`
   (default 25) with the true total reported. The arrow carries the side, so a downside alert
   reads unambiguously (`WFC 90.48 ↓ 90.40` needs price to *fall*); a negative
   distance means the price condition is already met and the alert is only still
   live because a volume gate hasn't caught up.

   It defaults off *in the terminal* because on a 500-alert book roughly a hundred
   names sit within a few percent of firing at any moment — that's a readout of
   market noise, not a list of things to do. The revisit queue says what actually
   *happened*, which is the part worth a glance. The browser build always includes
   it and folds it away instead, which is the same bargain in a medium that can
   collapse a section.

   That is safe for `--skip-unchanged` only because `approaching` and
   `approachingTotal` are both in `VOLATILE_KEYS`: list *membership* moves with the
   quote, so without them a quote-less build and a real one would fingerprint
   differently and every run would publish.
5. **Quiet** — names watched a long time that have never fired and have barely
   moved: alert slots you could spend elsewhere.
6. **Holdings** — each position against blended basis with current value.

JSON rather than CSV because it's a nested document with per-row signal breakdowns
meant to be fed to something, not opened in a spreadsheet. One Schwab quote request
covers every live alert and position; if that request fails, the document still
renders without live prices rather than failing the run.

## Browser dashboard (`web/`, `src/web/`)

The same document, rendered as a static site you can leave open in a tab:

```bash
node dist/cli.js dashboard --site site          # writes site/ (index.html, app.js, sw.js, dashboard.json)
cd site && python3 -m http.server 8000          # preview at http://localhost:8000
node dist/cli.js dashboard --publish --skip-unchanged --quiet   # sync to S3 (implies --site site)
```

The page itself is fixed; only `dashboard.json` changes between runs, and the page
re-fetches it every minute. It adds a `recentTriggers` list to the document (every
firing in the window, newest first, any status) because the revisit queue is
priority-sorted and capped, so it can't tell you what's *new*. Open entries older
than the window are included too, so every queue row has details to open.

**Views.** The left rail (a top bar on a phone) switches between **Overview**, **Revisit queue** (`#/queue`),
**Alerts** (`#/alerts`), and — once editing is unlocked — **Holdings** (`#/holdings`). All are routes in the same page, so polling and
notifications keep running on any of them. Each view's count sits beside it in
the rail, so the rail doubles as the day's scoreboard.

**Pending changes** fold up under the rail's "next check" line: a closed drawer,
"N pending changes", listing every change this browser has queued and not yet seen
applied, so one can be found again after its toast is gone. Each row links to what
it changes (the fire, the alert, or the position; an add goes to the Alerts view).
It is the page's own record of what it sent, not a read of SQS, and it disappears
when nothing is waiting.

**The queue strip** runs across the top of every view: each open revisit as one
cell (symbol, direction and level, a dot when held, `↩` when reversed), in the
queue view's order. A cell opens the Revisit queue view, scrolled to and
highlighting that entry, in one tab reused across clicks (`equity-watch-queue`, like
the `held` tag), so the view you are watching isn't navigated away. It sticks while
you scroll, so any decision is one tap away. "N to decide" is `summary.openRevisits`, the same
number as the rail and the overview tile.

- **Overview** — the summary tiles, recent triggers, holdings (when published),
  approaching, and quiet watches. Recent triggers shows the last two trading days
  (by Eastern date, weekdays only, so Monday includes Friday) and folds the rest
  behind **Show N more**; the section count is still every fire.
- **Approaching** — live alerts closest to firing, collapsed behind a fold on the
  Overview. The arrow carries the side, so a downside alert reads unambiguously
  (`MSFT 420.00 ↓ 400.00` needs price to *fall*), and a negative distance means the
  price condition is already met and only a volume gate is holding it. Folded for
  the same reason it is off by default in the terminal: on a 500-alert book roughly
  a hundred names sit within a few percent of firing at any moment, which is a
  readout of market noise rather than a list of things to do.
- **Revisit queue** — new and accelerating fires, reminders and drifts, in the order
  docs/ALERTS.md "What is in the queue" gives, each tagged *accelerating*, *new*,
  *kept going* or *drifted*. It is the one view built to be acted
  on. Each row has *Details*, *Chart*, and, once editing is unlocked, the whole
  decision: **Suggest level** (a `revisit.relevel` op, which fetches that symbol's
  bars and proposes a level for that one entry), **Apply → 61** once
  there is a suggestion (a `revisit.apply` op, which re-levels the alert and closes
  the symbol's open entries), and **Dismiss** (a `revisit.dismiss` op, which closes
  that one entry and leaves the alert alone). The select beside Dismiss is how long
  before it may come back (`params.days`, 1 to 90; no `days` is the configured default). There is no "for good". Any other change to the symbol (an
  alert added, edited or removed, or a lot or stop changed) also takes all of its
  rows off the queue; see docs/ALERTS.md.

  A drift row arrives with its proposed level already set (Basis: "1.5 ATR above
  price, rounded up to 25¢"), so its Apply is there from the start. When any drift
  rows can be applied, **Apply all N drift levels** above the queue opens a table of
  them first, as Update stops does: each alert's level now, the proposed level (every
  row ticked, and free to type over), the move, the new level's distance from the
  price in ATRs, and the basis. **Move N alerts** queues an apply for each ticked row
  left at its proposal, and an edit of the level for each one typed over. Rows whose
  alert or entry is already waiting on a change are left out.

  Under the level it says what the suggestion was read off — "Basis: 60d high" —
  because the number alone isn't something you can disagree with. When a fire can't
  have a suggestion it says why instead: a moving average's level *is* the average,
  and a downward fire would invert the alert (`relevel` only ever proposes levels
  above price).

  Only one of the three is offered at a time: while a change to an entry is queued
  the row shows its pending tag and no buttons, because a second decision would be
  made against a state that is about to change.
- **Stories** have no view of their own (removed 2026-10-07). A symbol's story
  is told where it's about: the **Story** section of a fire's drawer and an
  alert's drawer, and the last band of an expanded position on Holdings. Every
  symbol with a story has one there; a story starts with a symbol's second fire,
  or its first fire once you've bought or sold it. Unlocked only: stories are
  published inside the encrypted `vault.json`, never in `dashboard.json`, so a
  locked page shows no Story section. A site with no ops token configured
  publishes no vault, and so shows no stories.
- **Alerts** — every live alert, from its own `alerts.json`, fetched only while that
  view is open so the every-minute poll of `dashboard.json` stays small. Each row
  shows the condition in words, its level, the current price and distance, how often
  it has fired, and when. You can search, filter by kind, and sort (symbol, closest
  to level, most triggered, recently or least recently fired, vs level or ATRs either way,
  newest). Clicking the "vs level", "ATRs" or "Last fired" header sorts by that column, and
  a second click reverses it; alerts with no value there sort last. A trailing trigger or moving
  average shows as "moving". An A–Z rail appears under the symbol sort. Click a row
  for its details and recent triggers. The header row (Holdings' too) stays pinned under the queue
  strip as you scroll; the search box and the add form above it scroll away.

  The **ATRs** column is the same gap measured in ATR(14), the stock's typical daily
  range, signed like "vs level" (hover a cell for the ATR in dollars). Ten percent is
  a couple of ordinary days for a $1 ticker and weeks of travel for a $300 stock;
  ATRs read the same for both, so sorting by them is the way to find levels price has
  left behind. `alert check` looks each symbol's ATR up once a trading day, from the
  completed daily bars, 60 symbols a run stalest first, so a book of 700 is current
  within three hours of the 4:00 ET pre-market start, well before the open. Until a symbol is looked up its
  cell shows "–". The values are kept in `.cache/atr.json`.

  Each fire in an alert's recent triggers, and a fire's own drawer (**Stop at 2 ATR**),
  says where a stop placed at that moment would have sat: 2 ATR under the trigger
  price, rounded down to $0.05 like every suggested stop. The ATR is ATR(14) as of
  the close before the fire's trading day, what was known then, and is recorded on
  the fire (`RevisitEntry.atr`) by `alert check`: a new fire gets it in the check
  that records it, and older fires are filled newest first, 30 symbol-days a run.
  A fire with no ATR yet says so. It is market data, not a position, so it shows
  locked too.

  ![The Alerts table with one row per kind: a static alert with an edit pending tag, a price-AND-volume alert, a standalone volume alert, a moving-average alert and a trailing alert, the last two showing a moving level](images/alerts-table.png)

  One row per kind, above: the static alert carries an **edit pending** tag, the
  moving-average and trailing rows show their level as **moving**, and the volume
  alert has no level or direction to show at all.
- **Log** — every change made to the alerts without anyone asking at the time, from
  `log.json` (the last 30 days of `auto.log.jsonl`, src/alerts/autoLog.ts): a level
  that followed price once it was 4 ATRs behind (docs/ALERTS.md "Levels that follow
  price"), and the alert `holdings cover` moved or added for a purchase or for a held
  position with none. One accordion per day, today open and the rest collapsed; a day
  you open or close stays that way through a poll. Each row has the time, symbol, kind,
  the sentence the worker wrote, and a link to the alert. The rail counts today's
  changes. Read publicly like `alerts.json`, so a row names levels and never a purchase
  price. A new entry moves the publish fingerprint, so it goes out at the next check.
- **Holdings** — positions, lots, and stops, decrypted from `vault.json` in the
  browser. Only present once editing is unlocked. Each stop has *Edit* and
  *Remove*.

  The toolbar above the table searches by symbol, filters by account (offered
  when positions span more than one), and sorts from a menu (symbol, best or
  worst against basis, largest value, ATR, beta). Clicking a column header sorts
  too; if that leaves a sort the menu doesn't list, the menu shows it as an extra
  choice rather than a stale one.

  A row carries an **alert pill** for every live alert on the symbol —
  `alert ↑ 55`, or `alert ↑ 55 · 1.5x` when it also has a volume condition. It
  is abbreviated on purpose: which way it fires, the level, and the volume, with
  the full sentence as the pill's tooltip. A `~` marks a level that moves on its
  own (a trailing trigger, a moving average), since that is the value as of the
  last check rather than a number anyone typed. Above and below alerts coexist on
  a symbol, so a row can carry more than one pill.

  Expanding a position puts the two decisions it asks for side by side: the
  **stop form on the left, the alert's edit form on the right**. A position with
  no live alert shows **Cover with an alert** (a `holdings.cover` op) in the
  alert column instead. Several positions can be expanded at once, and each keeps
  its own form — what you type in one survives opening another and the
  every-minute poll.

  Rows also carry what `holdings check` would say about them — `+10% over basis`,
  `stagnant` — worked out **in the browser** from the decrypted rows rather than
  published. Both conditions are basis-derived, so publishing them would mean
  sealing them; computing them client-side makes the privacy rule structural. The
  third condition `holdings check` reports, a 3% appreciation band being crossed, is
  deliberately absent: it depends on state in `holdings.json` that never leaves the
  machine, so the browser can't know whether a band has already been reported.
- **Trigger details** (`#/trigger/<id>`) open from any recent trigger, queue row,
  toast, or notification, in a drawer over the current view. They show when it
  fired, its status, the alert's condition at that moment, price vs. level, the
  volume it saw against what was required, the breakout verdict and priority
  breakdown, any suggested level, and a link to the alert.

**Editing.** With the ops stack deployed, everything the CLI does to a *single*
alert, queue entry, lot or stop can be done from the page: add, edit and remove
alerts of all four kinds; suggest a level for a queue entry, apply it, or dismiss
the entry; add and edit lots, sell shares (all or part of a position, at a
price, see [HOLDINGS.md](HOLDINGS.md#selling)); add, edit and remove stops; and
cover an uncovered position. Each change is queued and applied by the next scheduled
`ops pull` — see
[ARCHITECTURE.md](ARCHITECTURE.md#queueing-a-change-lambda--sqs--ops-pull).

The **New alert** form takes a kind: a price level, a trailing distance from a
high/low, a moving average, or *Volume only*, with a volume condition optional on
the first three (counted from the price event; not on a moving-average touch) and
required for the last. An alert waiting on volume is tagged *waiting on volume*
on its row, in its panel and in a holding's Alert band
([ALERTS.md](ALERTS.md#price-first-then-volume)). It shows only the fields that kind needs, and for a moving average only
the one of *Direction* / *Approached* that the trigger uses — a cross watches a
direction, a touch watches which side price came from. A moving average's edit form
is prefilled from the published alert, so opening it to read the spec and saving is
"Nothing changed." rather than a silent rewrite.

An alert's panel, and the Alert band of an expanded holding, have the same *Kind*
choice, a moving average's included (since 2026-10-27): switching a price or volume alert to
*Trailing from a high/low* makes it trailing from the live price when the edit lands,
switching a trailing alert to *Price level* asks for the level, *Volume only* drops
a price or trailing alert's price condition (it needs a volume condition, and an
empty Level box is an error rather than a hidden way to do this), and switching any of
them to *Moving average* sends the whole spec (the add form's defaults, SMA 200 on
daily bars crossing up, until changed). That last one drops a volume condition, and
the form says so before you queue it. A moving average switched to *Price level*
starts with *Fires on* set the way its cross crossed. A trailing alert's direction and distance are
prefilled, and changing its direction restarts it from the live price. A
moving-average cross's direction can be flipped from its panel too.

The edit form reads as "Watch … / and volume …", and beside *Queue edit* it says
what the edit would send ("level 55 → 61", "becomes SMA 50 on daily bars, fires
crossing down"), using the same change list that names the pending row, so the
preview can't describe a different edit from the one queued.

What stays CLI-only is the batch and file work: `alert seed`, `holdings import`,
`alert migrate-directions`, and `profile fetch`. Those are one-time, read files that
live on the machine, or touch every row at once.

**Notifications.** When a trigger id appears that this browser hasn't seen, the page
shows an in-page toast and, if you've clicked *Enable notifications*, an OS
notification when the tab is in the background or the window is unfocused. The tab
title also gains a `(n)` count.

- Works while the tab is **open anywhere** (background tab, other window,
  minimized). Background tabs are throttled to about one poll a minute, which is the
  poll rate anyway.
- Does **not** work once the tab is closed. That needs Web Push (a service-worker
  subscription plus the publisher sending VAPID-signed pushes); `sw.js` is the piece
  that would receive them, but nothing sends them yet.
- Needs HTTPS (or localhost). On iOS, only a home-screen web app can notify.
- The first visit on a browser marks everything already listed as seen, so it
  doesn't open with a week of backlog.

**Holdings and login are both off by default**, and they go together: with
holdings off, share counts, basis, market value, and stops are removed from the
published JSON (why and how:
[ARCHITECTURE.md](ARCHITECTURE.md#holdings-are-encrypted-in-the-browser-not-hidden-by-the-page)).
To turn both back on:

1. Redeploy the stack with `EnableBasicAuth=true BasicAuthUser=… BasicAuthPassword=…`.
2. Add `"web": { "holdings": true }` to `analysis.config.json`.

**Company names.** Rows and drawers show the company name and sector next to the
ticker, from the FMP profile cache (`profiles` on the document). Until 2026-09-21
only the `exchange` on those cached profiles was ever read, so every ticker on the
page was a bare symbol. A symbol with no cached profile still renders as the ticker
alone — run `profile fetch --all-known` to fill the gaps. None of it is
position-derived, so it publishes on the public page like any other alert field.

**Theme.** Dark by default; the Light/Dark button remembers a preference per
browser. Every colour on the page is mixed from three: background, text and
accent (`--p-ground`, `--p-ink`, `--p-signal`), and light mode swaps the first two.
The swatch button in the lower left (`web/palette.js`) picks from presets or any
three colours, remembered per browser; the default is `data-palette` on `<html>`
in `web/index.html`. The accent is spent only on what wants attention: the queue
count and strip, a fresh trigger, a pending change, a warning.

**Publishing.** Deploying the S3/CloudFront stack and copying its outputs into `.env`
is in the [README](../README.md#deploying-the-dashboard-optional).

`--skip-unchanged` publishes only when something happened (a trigger, a status
change, a new suggestion, a holdings change, a new op result) or when the published
prices are older than `--max-stale-minutes` (default 30). It decides *before*
fetching quotes, so a quiet run costs no API calls. Last-publish state lives in
`.cache/web_publish.json`.

`scripts/check-and-publish.ps1` (Windows Task Scheduler) and
`scripts/check-and-publish.sh` (cron/WSL) pair this with the check;
[`SCHEDULING.md`](SCHEDULING.md) has the setup and the reasoning. For cron under WSL:

```
*/2 * * * 1-5 /path/to/repo/scripts/check-and-publish.sh >> /path/to/repo/logs/cron.log 2>&1
```

### Agent tools (WebMCP)

A proof of concept for [WebMCP](https://github.com/webmachinelearning/webmcp), the
browser API that lets a page hand an in-browser agent a set of typed tools.
`web/webmcp.js` registers the page's reads and queued edits as tools; nothing else
changes. There is no new backend, token or op type: a tool can do exactly what the
unlocked page can, through the same `submitOp`, the same `expect` guards and the
same worker-side validation. Where a browser has no WebMCP the page is unchanged
and shows no extra control.

| Tools | Registered when | What they do |
|---|---|---|
| `get_overview`, `list_revisit_queue`, `list_alerts`, `get_alert`, `get_chart_url`, `get_pending_changes`, `list_auto_changes` | always | Read `dashboard.json`, `alerts.json` and `log.json`. Public data only. |
| `add_alert`, `edit_alert`, `remove_alert`, `dismiss_revisit`, `relevel_revisit`, `apply_revisit` | editing is unlocked | Queue the matching op. |
| `list_positions`, `get_position`, `get_stories`, `add_lot`, `edit_lot`, `sell_shares`, `remove_lot`, `remove_position`, `add_stop`, `edit_stop`, `remove_stop`, `cover_position` | editing is unlocked, the vault is open **and** "Agents may see holdings" is ticked | Read the decrypted vault; queue holdings ops. |

Tools come and go with the page's state: locking editing, or unticking the box,
unregisters them at once. A tool also re-checks its own permission when called, for
an agent that kept a reference.

**Every write asks first.** The spec's answer to user consent is still an open issue
(#165), so the page shows its own dialog with the same summary line the pending list
uses, and queues nothing until the person clicks *Queue this change*. Requests are
asked one at a time, Escape declines, and the button ignores a scripted
`element.click()` (`isTrusted`). An agent that drives the browser with real input
events can still press it; the dialog is a check on the tools, not a sandbox for
the agent. A queued change still lands only at the next scheduled check, so a write
tool answers "queued", never "done", and `get_pending_changes` is how an agent learns
the outcome. It lists the same changes as the rail's pending drawer, each with the
symbol, alert id and revisit entry it targets (an add has no alert id until it applies).

**Asking can be switched off.** With editing unlocked, *Agent changes without asking*
in the header queues every agent write with no dialog, and the tool's answer tells
the agent it wasn't asked, so it should report what it queued. The choice is
remembered per browser (like "Agents may see holdings") and only a real click turns
it on. Everything else still applies: argument checks, the refusal of a duplicate,
the lock, and the holdings switch. The MCP server has no such switch; see
[MCP.md](MCP.md#approving-changes).

**The browser can't tell the page an agent gave up.** Chrome 152 calls a tool's
`execute` with its input alone (no `AbortSignal`), and when an agent cancels a call it
is told "Canceled" at once while the page carries on. Approving the still-open dialog
then queued a change the agent believed hadn't happened. So a question expires
unanswered after 2 minutes, and a change identical to one already pending, or still
being asked about, is refused with a pointer to `get_pending_changes` rather than
queued twice.

**The browser doesn't check arguments either.** Chrome passes a wrong type, an unknown
key or a missing required field straight to `execute`, so every call is checked
against the tool's own `inputSchema` first (`checkArgs`) and refused with the reason.
The one leniency is a number sent as a string ("200"), which models do often.

**Holdings are opt-in because the disclosure is new.** The vault is decrypted in the
browser so that no server sees it. A tool's output goes to whatever model the agent
runs on, so the holdings tools stay off until you tick the box in the left rail (a
per-browser choice). Nothing published changes: `dashboard.json` still carries no
holdings or stories, and `tests`/`playwright` assert it.

**Trying it.** Chrome 149+ has WebMCP behind `chrome://flags/#enable-webmcp-testing`,
and Edge 150+ likewise; DevTools then has a WebMCP panel listing the page's tools. To
use it on the deployed site, register its origin for the
[origin trial](https://developer.chrome.com/blog/ai-webmcp-origin-trial) and serve
the token as `<meta http-equiv="origin-trial" content="…">` in `web/index.html`
(it isn't committed: the token is per origin, and the current ones expire
2026-11-17).

**Testing it, three ways:**

- `playwright/tests/webmcp.e2e.ts` runs on Playwright's Chromium, which has no WebMCP,
  so it installs a stand-in `modelContext`. It covers the page's half anywhere.
- `playwright/tests/webmcp.chrome.e2e.ts` runs in the `chrome-webmcp` project: an
  installed Google Chrome launched with `--enable-features=WebMCPTesting,…`, calling
  every tool through the DevTools protocol's `WebMCP` domain (`invokeTool`,
  `toolsAdded`, `toolResponded`), which is the route an agent host takes. `npm run
  test:ui` includes it when Chrome is installed; `PW_CHROME=0` leaves it out.
  `playwright/webmcpAgent.ts` wraps the protocol and records the shapes it was seen
  to use, since they come from Chrome rather than a spec.
- `npx tsx playwright/agentEval.ts` puts a model in the agent's seat (Ollama, default
  `qwen3.6-27b-ctx131k:latest` on `localhost:11434`; `--model`, `--task`, `--repeat`,
  `--no-think`). It gives the model only the tools' own names, descriptions and
  schemas under an app-agnostic prompt, plays the person at the confirm dialog, and
  checks each task against what reached the fake Lambda. Transcripts go to
  `playwright/agent-results/`. It isn't part of `npm test`: it needs a model server
  and takes minutes.

**The API is unsettled.** The spec's current text puts it on `document.modelContext`
and unregisters by aborting the `registerTool` signal; earlier write-ups and previews
use `navigator.modelContext` and `unregisterTool`. `host()`, `add()` and `drop()` in
`web/webmcp.js` handle both and are the only version-specific code.

## Narrative

Every queue row carries a `headline` — a plain-English sentence rather than a row of
numbers, because the target display is a small always-on dashboard (a hacked
Kindle), where "TGT crossed above 110 and closed above it on volume" is readable at
a glance and `verdict=CONFIRMED_BREAKOUT vol=2.4x` is not:

```
 75.3  CTVA crossed above 86 and closed above it on volume, now 6.2% above it
         fired 86 @ 88.4. Suggest moving 86 to 93.
 61.7  TGT crossed above 110 and closed above it on volume, in pre-market, now 3.0% above it
 54.4  Holding MKS crossed above 42, then fell back below it the same day
  5.1  LUMN crossed above 3.5 intraday but closed back below
```

Headlines never say "support" or "resistance". Those words mean a level the market
has tested repeatedly, and an alert level is only a number you picked. A reversal (a
crossing back within the window) is stated on the fire it undoes, with its timing.
With 3 or more crossings, it's summarized as a count instead ("crossing it 4 times
in all, ending above it").

`stories` threads one ticker's repeated triggers together with the re-levels between
them, which is the shape a flat list of events hides — the chase that made you
re-arm the same name five times is the whole reason the queue exists:

```
CTVA has fired 3 times since Aug 20, walking its level from 82.1 up to 86,
with 1 still open.
  Aug 20: CTVA crossed above 82.1 and closed above it on volume, now 1.1% above it.
  Aug 21: you raised the level 82.1 to 84.2.
  Aug 26: CTVA crossed above 84.2 and closed above it on volume, now 1.5% above it.
  Aug 27: you raised the level 84.2 to 86.
  Sep 1:  CTVA crossed above 86 and closed above it on volume, now 6.2% above it.
```

Your position is part of the thread. Each lot bought (on its purchase date) and each
lot removed (when it was removed) is a beat of its own, so the alert history and your
trades read side by side. On the page those beats (buys, sales, stop sales) are bold
in the signal colour (2026-11-05): `holdingLines` marks them `trade: true` on the
`StoryLine`, and every other beat has no flag. A vault sealed before the flag shows
them plain until the next publish.

```
  Sep 17: WAT crossed above 425, then fell back below it the same day.
  Sep 17: you bought WAT: 12 shares at 41.30.
  Sep 22: Holding WAT crossed above 428.5, then fell back below it the same day.
```

The wording is "you bought", "you added to your … position", "you bought …
again", and for a sale "you sold part of your … position" or "you sold your …
position", followed by what was sold:

```
  Oct 7: you sold part of your AA position: 12 shares at 46.34, up 14.0% on what they cost.
```

A buy carries its shares and price per share (averaged when several lots are
bought at once; a lot partly sold since still counts the shares sold from it). A
lot a sale emptied keeps its shares and basis; one removed earlier (before
2026-10-14) has them only from the sale that emptied it, and otherwise a buy beat
containing it stays bare. A sale carries its shares, price, and result against the basis of the lots
it came out of. That is safe only because stories are
published inside the encrypted vault and nowhere else (`dashboard.json` always has
an empty `stories`), and a test checks a sale's line never reaches it. A removal is
called a sale only when one was recorded (from 2026-10-07). A removal with no
price made before 2026-10-14 still reads "you trimmed your … position" or "you
closed your … position", since nothing says whether it was a sale. Since
2026-10-14 a removal with no price leaves nothing in the story at all: it is a
correction of a lot entered by mistake, so the lot's buy beat goes with it.
"Holding X" on a fire means held *when it fired*, not held now. Removals are
recorded from 2026-09-25 (`removedLots` in `holdings.json`); a position removed
before then left no trace. A `holdings import --replace` is a reset, not a sale,
and records nothing.

These are **template-based, not model-generated** (`src/narrative.ts`), and
deliberately so: the lines describe money decisions, render unattended on a device
with no way to check them, and every claim is read straight off a recorded verdict.
That makes them reproducible, free, instant, and incapable of inventing a fact. The
phrasing is also load-bearing. "Closed above it on volume" is only used where the
verdict supports it. Nothing claims a level "held", because no verdict records that.
A `NO_CLOSE_CONFIRM` says "crossed above 3.5 intraday but closed back below" instead.

Written for e-ink: short lines, no colour, no emoji, no box-drawing, nothing that
needs a monospace grid. A renderer can ignore the terminal view entirely and read
`headline` / `action` straight out of the JSON; `stories` is in the local
`dashboard` report and the vault, and empty in the published `dashboard.json`.

## Watch history

Every alert records `watchingSince` and `priceAtWatchStart` when it's created, which
lets the narrative answer a question the trigger itself can't — *was this worth
watching at all*:

```
 75.3  CTVA crossed above 86 and closed above it on volume, now 6.2% above it
         fired 86 @ 88.4. Suggest moving 86 to 93.
         Up 22% since you started watching it, June 2026 or earlier.

QUIET (1 watched a long time, never fired)
  EMB: watching at least since 04/17/26 (148d), never fired, down only 1.8% since.
```

A name qualifies as *quiet* only when it has been watched **45+ days**, has never
fired, **and** has moved less than **5%**. Something that has moved but not crossed
its level is a working alert, not a dead one, so it stays out of the list.

Seeded alerts are backdated: TradingView's exports carry no creation date, so `alert
seed` uses the oldest trigger on record as a lower bound and marks it approximate —
the narrative then says "June 2026 **or earlier**" rather than asserting a start date
it doesn't have. The price at that date is recovered from the daily bars the seed
already fetches for re-levelling; when the date predates that window the price is
left null and the line states the date without claiming a percentage.
