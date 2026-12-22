# Notes for agents working in this project

Common mistakes and surprises. Add to this whenever something in the
project catches you off guard.

## Where things live, and what must stay in the root

Tidied 2026-09-21: `SETUP.md`, `SCHEDULING.md` and `USER_CHANGE_EVENTS_PLAN.md`
moved to `docs/`, and `cloudformation.yaml` to `infra/`. If you move anything
else, note that `tests/lambdaContract.test.ts` reads the template by path and
`README.md`'s deploy command names it by path too.

The README is deliberately a short front door (quick start, worked example, deploy
command, troubleshooting). Per-feature reference lives in `docs/ALERTS.md`,
`HOLDINGS.md`, `DASHBOARD.md`, `ANALYSIS.md` and `ARCHITECTURE.md` (split out
2026-09-21). Put new detail there, not back in the README, and say a thing once:
the README had let "alerts never disarm" and "no apply-now button" spread to four
places each.

Three things in the root are **not** clutter and must not be moved:

- **`analysis.config.json`** is the default `--config` path in `src/cli.ts`,
  it is committed, and `docs/SCHEDULING.md` tells you a fresh clone already
  has it. Moving it breaks the scheduled task and every existing install.
- **The gitignored state files** — `alerts.json`, `revisits.json`, `auto.log.jsonl`,
  `holdings.json`, `ops.log.jsonl`, `webull_*.csv`, `tradingview-*.csv` — are
  the CLI's default paths. The scheduled task runs with the repo as its
  working directory and passes no `--*-file` flags.
- **`web/` stays outside `src/`** for the reason in the dashboard section:
  `tsc` doesn't copy non-TS files, and `../../web/` resolves correctly from
  both `src/web/site.ts` (tsx) and `dist/web/site.js`.

## There are THREE different TradingView CSV schemas, and they are not interchangeable

`src/parse.ts` (`parseAlerts`) understands exactly one of them. The other
two produce **zero `Alert` records with no error** — `parseAlerts` reads
`row["Ticker"]` and `row["Time"]`, and when those column names are absent
every row hits a bare `continue`. Downstream this surfaces as a cheerful
"No numeric price-level alerts found to import" or an empty report, not as
a failure. Do not assume a file is empty or unsupported because a command
reported nothing.

| File | Columns | `parseAlerts` |
|---|---|---|
| `tests/fixtures/sample_alerts.csv` | `Alert ID, Ticker, Name, Description, Time, Webhook status` | works |
| `tradingview-alert-log.csv` | `Symbol, Alert Date, Alert Time, Description` | **0 rows** |
| `tradingview-alerts.csv` | `Symbol, Description, Status, Last Triggered` | **0 rows** |

Differences that matter beyond the column names:

- **No `Alert ID`** in the newer exports. `history.ts` upserts by alert id,
  so anything importing these needs a synthesized stable key (symbol +
  level + timestamp) or it will duplicate across runs.
- **Split date/time** (`Alert Date` + `Alert Time`) in **Mountain time**
  (`America/Denver`, the TradingView account's display zone), versus a single
  ISO-8601 UTC `Time` column in the older export. This note used to say "local
  exchange time", and `seed.ts` used to parse these as UTC. Both were wrong. See
  "Three time zones" below for the evidence.
- **No exchange prefix** on `Symbol` (`AAPL`, not `BATS:AAPL`), though the
  `SYMBOL, TIMEFRAME` form (`"CDRE, 1D"`) still appears. `splitTicker`'s
  regex already tolerates both.
- `tradingview-alerts.csv` is a **different kind of thing entirely**: it is
  the list of *configured, still-pending* alerts (alert state), not a log
  of alerts that fired (alert events). Every model in this project assumes
  events. `Last Triggered` is blank for alerts that have never fired, and
  is formatted `Mon 27 Jul '26 07:30:12` — not ISO.

## Three time zones, never interchangeable

`src/timezone.ts` explains the rule. In short:

- **Market logic uses `America/New_York` explicitly:** trading dates, session
  checks, intraday bar buckets, time-of-day volume baselines, the end of a
  "today" window. Never UTC dates (`toISOString().slice(0, 10)`) and never the
  machine's zone. UTC midnight falls during after-hours trading (19:00 or 20:00
  Eastern), and a UTC clock time shifts by an hour at every DST change.
- **TradingView exports are in `America/Denver`** (`TRADINGVIEW_EXPORT_TIME_ZONE`
  in `seed.ts`). Verified 2026-09-13: half the alert log sits in the 07:00 hour,
  59 rows at exactly 7:30 (the 9:30 Eastern open), and Schwab minute bars show
  the logged crossings at 13:30 UTC, with no bars at all at 07:30 UTC.
- **The machine's zone** (Mountain with DST, both in WSL and on Windows) is only
  for what a person reads locally: terminal output, report file names, "today"
  as a default input.

Daily bars are stamped at the **start** of the trading day (Eastern midnight),
so compare them to an intraday instant by trading date, not by timestamp.
`closeOnOrAfter` compared timestamps and returned the next day's close for any
intraday time.

## The CLI must actually run on Windows, where a silent no-op looks like success

`src/cli.ts` only runs its program when `isEntryPoint(import.meta.url)` is
true. It used to compare `import.meta.url === \`file://${process.argv[1]}\``,
which **never matches under Windows Node**: argv[1] is `C:\...\cli.js`, and
the URL is `file:///C:/.../cli.js`. Every command, `--help` included, exited 0
having printed and done nothing. A scheduled task would have reported success
every 15 minutes while checking no alerts. The same comparison also failed
when the CLI ran through a symlinked directory. `src/entrypoint.ts` compares
real paths. Don't simplify it back to a string compare.

When verifying anything on Windows, check for **output**, not just exit code 0.

## Nothing rebuilds `dist/` for you, and a stale one publishes a partial document

`check-and-publish.ps1` builds only when `dist\cli.js` is **missing** (its header
says to run `npm run build` yourself after new code), and the scheduled task runs
`dist\`, not `src\`. So a source change that `npm test` proves correct — tests run
through vitest/tsx off `src/` — still publishes the *old* document until someone
compiles.

The failure mode is quiet and looks like data loss rather than a stale build. When
`accounts` was added to `HoldingRow` (2026-09-19), the page rendered every position's
account as `—`, exactly as it would if the labels had never been set; all 42 lots had
them. The page can't tell a field the publisher never wrote from one that is genuinely
empty, and it shouldn't — its fallback for documents published before a field existed
is the same code path.

After changing anything under `src/` that the page reads: `npm run build`, then let
the next check publish (a new stable field changes the fingerprint, so
`--skip-unchanged` does not suppress it). When a field arrives empty, check
`dist/` for it before suspecting the data.

## `classifyDescription` handles shapes the old regexes dropped

It originally missed four rows out of 671, all now handled — but the reasons
are worth knowing before you touch those regexes:

- `ACI Crossing Up 14.10` / `CHEF Crossing Down 91.00` — the directional
  variants. These carry a stated direction, which is strictly better than the
  side-inference-from-live-price `addAlert` otherwise does, so the
  `direction` field should be preferred wherever it is set.
- `UNP Crossing 277.50 AND Volume Crossing 3 M on UNP, 1D` — a compound
  price-AND-volume alert. `VOLUME_CROSS_RE` is `^Volume`-anchored so it
  misses, and the plain price regex is end-anchored while this ends with the
  chart's `on UNP, 1D` suffix. **The compound check must stay ordered before
  the plain price check.** It classifies as `price_cross` (not a new type) so
  the breakout pipeline still judges it, with the volume half exposed
  separately as `andVolume`.
- `AGNC, 1D Exiting rectangle` — a drawing/pattern alert, now its own
  `pattern` type rather than falling through to `other`.

## Volumes are numbers everywhere; "2.5M" is only an edge

`src/volume.ts` is the one algorithm, used on input (`parseVolume`) and output
(`formatVolume`). Nothing in a store, an op's params, or a document holds a
suffixed string: the engine compares and divides these numbers (`observed >=
required`, the observed ratio on a trigger), so a stored `"2.5M"` would have to
be re-parsed at each of those sites. The only persisted formatted volume is
`RevisitEntry.condition`, which is a recorded sentence, not a number.

Three things that bite:

- **`formatVolume` is lossy and `volumeInputValue` is not.** Display rounds to
  two decimals (1,234,567 reads "1.23M"). A form field must be prefilled with
  `volumeInputValue`, which only uses a suffix when it is exact and falls back
  to the plain integer — otherwise opening an alert's edit form and saving it
  untouched would silently rewrite 1,234,567 as 1,230,000. The round-trip is
  asserted in `tests/volume.test.ts`.
- **`web/app.js` carries a hand-copy of all three functions.** The page is
  served as plain files with no bundler, so it cannot import `src/volume.ts`,
  and it must accept and render exactly what the worker does. `tests/volume.test.ts`
  evaluates the block out of `app.js` and diffs both against a table of cases —
  the same trick the vault key prefix uses. Change one, change the other.
  It replaced `Intl` compact notation, which was locale-dependent ("2.5 k" in
  some locales) and so could never match the worker's rendering anyway.
- **The suffix is for share counts only, never a ratio.** "1.5M x normal
  volume" is meaningless, so the edit form parses by mode and the two modes have
  their own rejection messages. The amount field is a **text** input for the
  same reason: an `<input type="number">` reports `""` for "2.5M", which would
  swallow the shorthand silently.

`describeVolumeCondition` now says "volume >= 2.5M shares today" where it used
to say "volume >= 2500000 today". That function is `expect.condition`, the
queued-edit conflict guard, so every edit queued before that deploy was rejected
once — expected, per the ops section below.

`src/parse.ts` has its own K/M/B handling for TradingView descriptions, and
deliberately keeps it: those units are captured mid-regex as part of much larger
description patterns (`VOLUME_CROSS_RE`, `COMPOUND_PRICE_VOLUME_RE`) that
classify 671 rows, not parsed from a standalone field. `src/alerts/report.ts`
also stays numeric — it writes a CSV for a spreadsheet, not a sentence.

## Alerts never disarm — `status` is only `live` or `cancelled`

There is no "armed" or "triggered" status any more. A trigger appends to the
revisit queue (`revisits.json`) and the alert keeps watching. Two things
follow that are easy to get wrong:

- **Don't filter on `status === "triggered"`** to find things that fired —
  that state doesn't exist. Read the revisit queue instead.
- **`loadAlerts` normalizes old stores** (`normalizeAlert` in
  `src/alerts/models.ts`): legacy `"armed"` and `"triggered"` both become
  `"live"`. Without that, every previously-triggered alert would silently
  drop out of `checkAlerts`.

Re-fire suppression differs per kind and is *not* uniform: static alerts use
`lastKnownSide` plus direction and follow-up folding (next section), trailing alerts reset `extremePrice`, and volume conditions
use `mutedUntil` because a crossed volume threshold stays crossed and would
otherwise fire on every poll.

## Price first, then volume: `primed` is the state, and it must never count earlier volume

Since 2026-10-02 (the user's rule; docs/ALERTS.md "Price first, then volume") an
alert with a price and a volume condition needs them in that order. Things that
look simplifiable and aren't:

- **`primed` replaced the stale-`lastKnownSide` trick.** A static alert used to
  leave `lastKnownSide` behind on a crossing that lacked volume, so the next check
  re-saw the "crossing". Now the crossing moves the side and sets
  `primed: {at, price, direction}`, and a crossing back clears it. Alerts left
  stale-pending by the old code re-detect the crossing on their first check and
  prime from then, so no migration was needed.
- **Volume is measured from `primed.at`, never over the plain window.**
  `volumeSinceSatisfied` cuts any window that reaches back past the crossing and
  only falls through to `volumeSatisfied` when the whole window is after it. The
  quote's `totalVolume` includes the morning, so it can never stand in for "since
  the crossing" on the crossing's own day. The crossing's own minute bar is
  excluded: it is the price event, not volume after it.
- **A cut ratio window is compared with the same stretch of normal**, not the full
  window's baseline (time of day within a session, proportional across sessions).
  One hour against a full day's normal could almost never pass.
- **Volume is judged once per check, after the whole path.** Static and trailing
  alerts with a volume condition fire at most once a check; without one they
  still fire inline per crossing, unchanged.
- **The fire is dated by whichever check confirmed it.** Primed and confirmed in
  one check: dated at the crossing, as before. Primed earlier: dated now, at the
  quote, with `RevisitEntry.priceMet` holding the crossing. `triggerHeadline`
  says "with volume following ..." from that, and the drawer shows both.
- **Only a volume change keeps a prime through an edit** (`keepsPrime` in
  `editAlert`). A moved level, a new trail or average, or dropping the volume
  condition re-seeds or leaves nothing to wait for.
- **`AlertRow.primed` is deliberately not in `VOLATILE_KEYS`.** It changes on a
  crossing or a reversion, both events, and an alert starting to wait is news.
- **Moving-average touches refuse a volume condition** (`TOUCH_VOLUME`, one string
  for validation and `editAlert`). A touch has no far side to wait on. The user
  expects to revisit this.
- **Conditions say ", then volume >= ...", not " AND "**, which rejected every edit
  queued before that deploy once (the `expect.condition` guard), as expected.

## A trailing alert's `near` is stored, but nothing accepts it any more

`--near` was removed from every add path on 2026-10-01 (CLI, page, ops, agent
tool): it set the starting low *and*, by which side of the live price it sat on,
the direction, and the user found that made no sense. A trailing add now takes a
required `direction` (`up` = rise off the low, `down` = fall off the high) and
starts from the live price. `TrailingAlert.near` still exists and is written
(the live price at creation) because old alerts carry it and
`describeAlertCondition` says "started near X", which is the edit conflict
guard. Don't rename the field without a migration, and don't bring the input
back. A queued op that still sends `near` is rejected as an unknown field.

## The one-alert-per-symbol+side rule is settled differently per caller

`addAlert` takes an `onConflict` option (2026-09-16), and the two callers that
pass `"replace"` are not an oversight:

- **`alert seed` and `holdings cover` use the default `"keep-closest"`**: a
  candidate farther from the live price than the live alert already on that
  side is rejected. A bulk re-level of hundreds of TradingView rows must not
  talk an existing, nearer alert outwards. (`holdings cover` only ever touches
  symbols with no live alert, so it never reaches the rule.)
- **`alert add` and the dashboard's queued `alert.add` pass `"replace"`**: a
  typed level is a stated intention, not a suggestion. `alert add EIPI 25`
  cancels the alert at 28 rather than making the user run `alert remove` first.

Don't collapse these back into one policy, and don't move the choice into
`parseAddInput` — the parser is shared by the CLI and the page precisely so
both *validate* identically; the conflict policy is the caller's, not the
input's. The CLI and ops messages both name the replaced alert's condition
(`describeAlertCondition`), because under `"replace"` the thing being cancelled
may be the nearer of the two and the user should see what they gave up.

## Static alerts watch one direction, and crossings back fold onto the fire

Until 2026-09-14 a static alert fired on *any* change of `lastKnownSide`, so
it fired both ways. `side` was never a direction: it only records where price
was at creation, for the one-alert-per-symbol+side rule. In real data, levels
chopped across every 15-30 minutes, and each crossing became its own queue entry.
The narrative called the crossing back "slipped below support".

- **`StaticAlert.direction`** is `up` (default), `down`, or `either`. The
  user set every existing alert to `up`. Don't infer a direction from `side`.
- **Crossings inside the reversion window fold onto the fire** as
  `RevisitEntry.followUps`. The window is `holdDays` trading days, and the
  fire's own day is day 0. Both directions fold, with no volume check. The
  first follow-up against the fire is the reversal (`reversalOf` in
  `src/alerts/reversion.ts`). That is the signal the user wants.
- **Only an open fire folds** (the user's rule, 2026-10-28). The queue is for
  notices, and a refire is one; a dismissal answers its row, never the next fire.
  So after a dismissal (or a closure by acting on the symbol) a watched crossing
  fires again inside the window, and a counter-crossing records nothing.
  `latestFireOf` itself doesn't filter on status; the engine checks `open`.
- **One row per alert.** A new fire closes the alert's open fire or drift
  (`supersedeOpenEntries`): status `dismissed`, `snoozeDays: null`, and
  `supersededBy`. That last field is what keeps the story from saying "you left
  the level where it was" and the drawer from saying "Dismissed". Stop-outs stay.
- **Outside the window**, a crossing against `direction` records nothing. "It
  is below the alert now" is explicitly not news.
- **Don't say "support" or "resistance".** To the user those mean a level the
  market has tested repeatedly, not an alert they typed. Say "crossed above 50".
- **Legacy entries**: `alert migrate-directions` marked old follow-up entries
  with `followUpOf` (skip them everywhere). It also dismissed open
  counter-direction entries outside any window. Don't count `followUpOf`
  entries as triggers.
- The trading-day count skips weekends but knows no holidays, so a holiday
  stretches the window by a day. MA and trailing alerts don't fold follow-ups.
- `analyzeAlert` is direction-aware. Before this, a downward trigger was judged
  as an upside breakout, so a real close below the level got `NO_CLOSE_CONFIRM`.

## Schwab's `/markets` response keys the product two different ways

`GET /marketdata/v1/markets?markets=equity&date=...` returns
`{"equity": {"EQ": {...}}}` on a trading day but `{"equity": {"equity": {...}}}`
on a closed one, and `sessionHours` is absent entirely when closed. Reading
either literal key breaks on half the days of the year, so `parseMarketHours`
takes whatever single product object is present.

Do **not** hardcode 09:30-16:00 in place of this call. Half days are real:
2026-11-27 has `regularMarket` ending 13:00 and `postMarket` ending 17:00.

Session boundaries are shared, not gapped — `preMarket.end` equals
`regularMarket.start`. `sessionAt` therefore checks regular first so a
boundary instant resolves to the more significant session.

## Narrative text is template-based on purpose

`src/narrative.ts` generates the dashboard's English. Do not replace it with
a model call: the output describes money decisions, renders unattended on a
device with no way to verify it, and every claim is read straight off a
recorded verdict. The phrasing is load-bearing — "broke resistance" is only
emitted where the verdict supports it, and `NO_CLOSE_CONFIRM` must never be
described as a breakout.

## The browser dashboard's publish fingerprint must ignore anything price-derived

`dashboard --publish --skip-unchanged` fingerprints a build made with **no
quotes** and compares it to the last publish, so a quiet cron run spends zero
API calls. That only works if the fingerprint of a quote-less build equals the
fingerprint of the real one. `VOLATILE_KEYS` in `src/web/site.ts` lists every
field that moves with price or the clock. If you add a price-dependent field to
the `Dashboard` document, add its key there or every run will publish (the
`dashboardFingerprint` test in `tests/dashboard.test.ts` will catch it only if
its fixture exercises the field).

**A list whose *membership* follows the quote counts too, not just a number.**
The site build passes `includeApproaching: true` (2026-09-21, since the page now
renders it), and a quote-less build has *no* approaching rows while the real one
has some — the `withinPct` filter is the difference. `approaching` and
`approachingTotal` were already in `VOLATILE_KEYS`, which is the only reason
turning it on didn't publish on every single run. There is a test for exactly
that now; don't remove either key.

Two fields are deliberately **not** volatile even though they sit next to ones
that are: `RevisitRow.alertCondition` (it changes only when someone edits the
alert, which is news) and `AlertRow.ma` (a spec, not a level — unlike
`movingLevel` beside it, none of it moves with price).

**Holdings are removed from the published JSON, not hidden by the page.** The
site has no login by default (`EnableBasicAuth=false`), so `dashboard.json` is
public. With `web.holdings` off, `siteDocument` (`src/web/site.ts`) empties the
holdings rows before writing *and* before fingerprinting.

**The unlocked page gets holdings from `vault.json`, encrypted.** With
`OPS_QUEUE_URL` and a 32+ character `OPS_TOKEN` in `.env`, `dashboard` publishes
positions, lots, and stops AES-256-GCM sealed under a key derived from the ops
token (`src/web/vault.ts`). The page decrypts them in the browser after unlocking
(`openVault` in `web/app.js`). Two things break silently if you touch them:

- **The key prefix must match byte for byte** in `vault.ts` (`KEY_CONTEXT`) and
  `app.js` (`VAULT_KEY_CONTEXT`). A NUL character once slipped into one of them.
  Node's own round-trip still passed; only the WebCrypto test in
  `tests/holdingsOps.test.ts`, which reads the prefix out of `app.js`, caught it.
- **Fingerprint the plaintext, never the sealed document.** Every seal uses a fresh
  IV, so the ciphertext changes every run. `siteFingerprint` takes
  `vaultContents`; hashing `vault.json` would publish on every check.

The line the user drew (2026-09-12): **size and value are private, being held
is not.** "Holding MKS broke support" and "held position" in priority
breakdowns are fine to publish. Stories are not published at all outside the
vault (see "A story's buys are derived" below). Share counts, basis,
market value, and stops are not. If you add a field carrying any of those
outside `holdings`, strip it in `siteDocument` too. The `siteDocument` tests in
`tests/dashboard.test.ts` check the JSON for `shares`/`basis`/`marketValue` keys.

That rule is why the details drawer's **Position** row is assembled in the
browser (`positionValue` in `web/app.js`) out of `holdingRows()`, and not read
off the trigger or alert row. The obvious implementation - hang shares, basis,
and value on `TriggerRow` in `dashboard.ts` so the drawer can just print them -
publishes every held position's size in `dashboard.json` on a site with no
login. A `heldPosition` boolean is the *only* holdings fact that may travel in
a published document, and both `TriggerRow` and `AlertRow` carry one so the
tag reads the same locked as unlocked; everything with a number in it comes
from the decrypted vault (or from the document only when `web.holdings` is
on), so the Position row is simply absent on the public page. The **Story**
section in the same drawer reads the decrypted vault's `stories`, so it is
absent on the public page too.

The `held` tag is a link, not a label: `#/holdings/<symbol>` with
`target="equity-watch-holdings"`, so every click lands in one reused tab rather
than navigating the overview away or piling up tabs (same trick as the chart
link's `CHART_TARGET`). It calls `stopPropagation` but **not** `preventDefault`
- the browser's own window targeting is what reuses the tab, and preventing the
default would turn it back into an in-place navigation. `parseRoute` therefore
returns a `focus` for base views, and only a base route may change it: a drawer
route has `base: null` and must not clear the highlight it is sitting on.

The queue strip's cells work the same way (2026-10-12): `#/queue/<id>`,
`target="equity-watch-queue"`, and the queue view highlights and scrolls to that
entry (`focusedRevisit`). They used to open the trigger drawer over the current view.

Two more things that look wrong and aren't:

- **No CloudFront invalidation.** The congress project's publisher invalidates
  `/*` on every publish. This one can publish every few minutes, and
  invalidations past 1,000 paths/month are billed, so it uploads everything with
  `Cache-Control: no-cache` instead. Don't port the invalidation back.
- **`web/` sits outside `src/`** and is resolved as `../../web/` from the module,
  which is correct from both `src/web/site.ts` (tsx) and `dist/web/site.js`.
  `tsc` does not copy non-TS files, which is why the assets aren't under `src/`.

## An author `display` rule silently defeats the `hidden` attribute

`el.hidden = true` sets the attribute, and the UA stylesheet's
`[hidden] { display: none }` is what acts on it — at **specificity 0-1-0**. Any
author rule that sets `display` on a class the element also carries wins the tie,
and the element stays on screen with `hidden` set. Nothing errors; the attribute is
right there in the DOM when you inspect it.

Four places in `web/index.html` have hit this. Three are written
`.x:not([hidden]) { display: … }` for that reason: `.chart-panel`, `.ops-form` (a
stop's Edit form) and `.field` (the New alert form's per-kind groups). The fourth
is the rail's Holdings link, guarded by `.site-nav a[hidden] { display: none }`:
without it the rail offered Holdings on a page with no holdings behind it. If you
add a `display` to a class that anything toggles with `.hidden`, do the same.

Only a browser catches it. `node --check` and a DOM query both report the element as
present-and-hidden; Playwright's `toBeHidden()` is what fails. Both instances above
were found by a test that was written to assert something else.

## The page's design: three colours, and a holdings layout done in CSS

The page adopted the "Desk" design on 2026-09-23 (a left rail whose counts are the
scoreboard, a sticky queue strip, Archivo throughout). Things that will bite:

- **Every colour comes from three inputs**, `--p-ground`, `--p-ink`, `--p-signal`,
  set by `web/palette.js` from `data-palette` on `<html>` or a saved choice. The
  rest are `color-mix` derivations in `:root`, and light mode swaps ground and
  ink. Add a colour as a mix of those three, never as a hex, or it won't follow a
  palette change. There are deliberately no separate up/down colours: up is the
  signal, down is dimmed ink, and the bar's side already says which.
- **The expanded position's bands are CSS over `positionDetail`'s markup.**
  `.detail-cols` and `.actions` are `display: contents`, so their children land
  in `.position-detail`'s grid; the band labels are pseudo-elements. Wrapping
  `.stops`, `.alert-col` or the two action buttons in another element breaks the
  grid placement silently. Change the markup and the grid together.
- **Counts are bare numbers** (`48`, `25 of 48`), not `(48)`. The rail sets them
  as the biggest type in it.

## `th { position: sticky }` never did anything on the page's tables

The rule has been in `web/index.html` all along and looks like it pins the
header row. It can't: a sticky element sticks to its nearest *scrolling*
ancestor, and every table sits in a `.table-wrap` with `overflow-x: auto` (so it
can scroll sideways on a phone; Alerts overflows even at 1100px). That wrapper
never scrolls vertically, so the header went off the top with the page.

The Alerts and Holdings header rows are pinned by a **copy**: `.table-head`, a
sticky element above each wrapper, holds a clone of the header row that
`syncTableHead` in `web/app.js` rebuilds to the real cells' widths, and the
wrapper is pulled up under it by the header's height so the copy covers the real
row exactly. The real row stays for screen readers and column sizing; a click on
the copy is passed to the real cell. Things that bite:

- **The first version moved the real `<thead>` from a scroll handler** and it
  visibly bounced: the browser scrolls on its own thread and the handler lands a
  frame later. Don't go back to that. Only *sideways* scrolling is followed by
  script now.
- **The card must be `overflow: clip`, not `hidden`.** `hidden` makes the card a
  scroller too, and the copy would stick to it instead of the page.
- **Anything that changes column widths must call `syncTableHead`.** A
  `ResizeObserver` catches size changes and a view being shown; a re-sort can
  move widths without resizing the table, so both renders call it themselves.
- **Tests must click the copy** (`#holdings-head th`), not `#holdings thead th`:
  the real cell is underneath, and Playwright refuses a click another element
  would intercept.
- Style for the header by table id has to name both, e.g.
  `:is(#alerts-table, #alerts-head) th`.

## Holdings need HTTPS or localhost to appear at all

The vault is decrypted with WebCrypto, which browsers only expose in a secure
context. Over plain `http://<machine>:<port>` from a phone, `crypto.subtle` is
undefined, the vault never opens, and the page correctly hides Holdings - which
looks exactly like a layout bug hiding the nav link (2026-09-23). The published
site is HTTPS, so this only bites local servers: check `isSecureContext` first.

## A change to `web/` alone doesn't make the next run publish

`siteFingerprint` hashes the documents, not the page assets, so a check that
finds nothing new skips publishing even when `index.html` or `app.js` changed.
The new page goes out with the next publish that happens for any other reason,
at most `--max-stale-minutes` later. To ship a page change now, run
`dashboard --publish` without `--skip-unchanged`.

## Labels must reference their control, not wrap it

`field()` in `web/app.js` renders `<label for=…>` beside the control rather than
around it. Wrapping associates them too, but then the label's *text* is its whole
text content — and for a `<select>` that includes **every option**. A "Kind" select
offering "Price level" therefore answered to the accessible name "Level", colliding
with the actual Level field: `getByLabel("Level")` matched two elements, and a
screen reader would read the same collision out loud.

Two related traps in the same area, both of which cost a test run:

- **`getByRole("button", { name: "Move" })` also matches "Remove".** Playwright's
  name matching is substring by default. A stop's Edit button is called "Edit" both
  because that is what a lot row calls the same control and because "Move" next to
  "Remove" is ambiguous to anything matching by name.
- **`<input type="number" step="1">` hands validation to the browser.** A
  non-integer never reaches the submit handler, so the form's own message never
  appears and the user gets a native bubble in a page that styles errors itself.
  The moving-average period field deliberately has no `step`.

## The Alerts page's A-Z rail is sized from the window, and hides when it would lie

`renderAlphaRail` in `web/app.js`. Three decisions that look like bugs:

- **It is hidden under every sort but `symbol`.** Under "closest to level" or
  "most triggered" the rows are in no alphabetical order, so a tab marked M
  would scroll to an arbitrary row. Hiding it is the honest option.
- **Whether there is a rail at all is decided by the whole alert list; which
  tabs are *enabled* is decided by the filtered rows.** Basing both on the
  filter makes the rail vanish as soon as a search narrows to one initial,
  shifting the table sideways under the cursor and taking the navigation away
  exactly when it is in use. A letter nothing matches is rendered disabled, so
  the rail keeps its shape while you type.
- **It draws twice.** There is no way to know how tall a tab is without
  rendering one, so the first pass lays out all 27 and the second regroups to
  whatever `railCapacity` measures. Below 27 the letters go into consecutive
  ranges ("C–E"), sized by letters spanned rather than by alerts held — the
  rail is a map of the alphabet, and someone looking for MSFT wants the tab
  covering M wherever it happens to fall. It regroups on `resize`, debounced.

Symbols can start with a digit, `$` or `^` (`SYMBOL_RE` allows it), so `#` is a
real bucket, not a placeholder.

## Dashboard edits are queued, and the op log is what makes them safe to retry

The page adds and edits alerts by POSTing to `/api/ops` (a Lambda behind the
same CloudFront distribution). That puts an op on an SQS FIFO queue, and
`ops pull` applies it at the start of the next scheduled check (`src/ops/`).
Things that look simplifiable and aren't:

- **Don't rely on SQS deduplication.** It lasts five minutes, and an add isn't
  idempotent. `applyOp` checks `ops.log.jsonl` for the op id first, and a
  message is deleted only after its result is logged. Remove either and a crash
  mid-apply adds the alert twice.
- **A rejection is a result, an exception is not.** Bad input, a stale page, or
  the engine saying no gets logged and deleted. A thrown error (Schwab login
  expired) propagates, and `pullOps` stops with that op and everything after it
  still queued, because a later edit may target an alert an earlier add creates.
- **Edits target by id only.** `findAlert` also accepts a ticker. Don't pass an
  op's target through it, or an edit can land on a different alert on that symbol.
- **Acting on a symbol closes all of its open revisit entries**, wherever it is
  done (the user's rule: 2026-09-18 for an alert's own entries on edit, widened
  on 2026-10-05 to the whole symbol, and to adds, removes, `revisit.apply`, and
  every lot and position change). `closeRevisitsForSymbol` is the one
  function that does it. `closeSymbolRevisits` in `src/ops/apply.ts` calls it
  for ops, and the CLI's `alert add/edit/remove`, `alert revisit apply` and
  `holdings add-lot` call it directly.
  **Stop changes close nothing** (the user's call, 2026-11-05: adjusting a stop
  is risk upkeep, not a decision about the symbol). That covers the `stop.*`
  ops, `holdings stop add/remove`, the Webull order ops, and stops the sync
  mirrors from the app; don't add stop-change detection to the sync. The
  `stop.*` values stay in `ClosingChange` because older entries carry them.
  `holdings import` and the cover *sweep* deliberately don't: they are bulk or
  automatic, not a decision about a symbol. Since 2026-11-05 two automatic paths
  do, because each follows from one (the user's call, after a COTY buy in the
  Webull app left its 7:30 fire on top of the queue): `holdings sync` closes on
  every booked buy and non-stop sale (`syncClosures`; a stop fill queues its own
  stop-out instead, so it runs before `queueStopOuts`), and `holdings cover`
  closes when it applies a purchase's alert move (`purchaseClosure`, the same
  closure as the page's edit or add). The buy usually closes them first as
  `lot.add` (which the story leaves to `holdingLines`), so the move's own
  closure is told only when a fire landed between the buy and the move.
  - **`applied`, never `dismissed`, and no invented move.** A dismissed entry's
    story line is "you left the level where it was", which is false after a
    removed alert or a new lot. Only the moved alert's entries get
    `appliedFrom`/`appliedTo`. "Re-levelled N times" counts distinct moves,
    not applied entries.
  - **`closedBy` is what the story tells** (`closingChange` in
    `src/narrative.ts`). Every entry a change closes gets the *same* closure,
    including `moved` when a static level moved (`editClosure`), so the line
    doesn't depend on which entry sorts first: a sibling alert's entry carries
    no `appliedFrom` but its closure still tells the move. Keyed by change,
    `resolvedAt` and alert, so it is told once. Lot adds and removals tell
    nothing here, because `holdingLines` already tells them from the lots
    (dated at purchase), and a second line would tell the same buy twice.
    `applyRevisitLevel` closes its own entry through `closeRevisitsForSymbol`
    too, rather than `resolveRevisit`, so it gets the same closure and timestamp
    as its siblings.
  - **Holdings op messages say "Its open revisits were closed." with no ids.**
    Revisit ids contain digits, and holdings results are public and must have
    none (a test asserts it).
  - **An edit names no entry, and `target.revisitId` is ignored** (2026-09-22).
    A trigger panel used to send it, and `applyEdit` checked the entry existed,
    belonged to that alert, and was still open *before* editing. That guard
    outlived its purpose and contradicted the rule above: edit twice before the
    next drain, and the second op was rejected ("Revisit … is already applied")
    because the first edit had closed the very entry the panel was sitting on.
    Submitting a change is the decision, so it must not be refused for that.
    Staleness is still guarded by `expect.condition` in `guardedAlert`, which
    is about the alert rather than the queue. Don't reintroduce a queue-state
    guard on an edit.
  - That is why `ApplyContext` carries a `revisitsFile`; both `ops pull` and
    `ops apply` pass `--revisits-file` through, defaulting to `revisits.json`.
- **Nothing can push to the machine, so there is no "apply now" button.** The
  page is static on S3/CloudFront and the Lambda can only write to SQS; the
  drain happens when the Windows task next runs `ops pull`. A button would need
  either an always-on local watcher long-polling SQS (explicitly not the design
  — see the header of `src/ops/pull.ts`) or an inbound path to the machine.
  What the page does instead is *say when*, from two sources in order.
  - **`opsNextCheckAt` is the scheduler's own answer**, not an inference:
    `check-and-publish.ps1` reads `(Get-ScheduledTaskInfo).NextRunTime` and
    passes it as `dashboard --next-check`. It already accounts for both the
    repetition and the daily window, so at 18:10 it is tomorrow's 01:55 rather
    than 18:25. **Don't derive this from market hours instead.** The task
    window only happens to bracket extended hours (01:55 MT = 03:55 ET, 18:10
    MT = 20:10 ET); that is how the task is configured, not something the code
    knows, and `ops pull` has no hours gate at all — a queued edit lands at the
    next check whether or not the market is open.
  - **The page only trusts it while it is still in the future.** A quiet run
    publishes nothing (`--skip-unchanged`), so it goes stale by up to
    `--max-stale-minutes` with the task running perfectly; treating a past
    value as "the check didn't run" would cry wolf. Past that it falls back to
    the cadence `ops pull` measured for itself (`drainIntervalMinutes`,
    `src/ops/schedule.ts`, published as `opsIntervalMinutes`), which counts
    down and then warns. The `.sh`/cron path passes no `--next-check` and lives
    on that fallback entirely.
  - **The cadence is a median, never a mean or the last gap.** The scheduled
    task has a daily window (01:55–18:10 as of 2026-09-16, `PT15M` repeating
    for `PT16H20M`), so one gap per night is ~8 hours. A mean would read that
    as the cadence and promise "applies in ~1 hr" all the next day.
  - **Past the cadence the page warns instead of counting down.** This is the
    case that prompted it (2026-09-16): nine ops sat queued all evening because
    the window had closed, and the page said only "pending". `OPS_OVERDUE_FACTOR`
    in `web/app.js` is the grace before a late run is called stopped.
  - **The header carries it too, not just a pending change.** `renderUpdated`
    appends "next check 1:55 AM" beside the document's age. The first cut put
    it only on pending rows, which meant a drained queue left the page showing
    nothing but "Updated 14 min ago" — and the age alone can't answer "when
    does this refresh?", since a quiet run publishes nothing and an hour-old
    document is normal. `nextCheckText`/`checkIsOverdue` are the one place the
    two sources and the staleness rule live; the pending note calls them too.
  - **A quiet stretch is not a stopped task.** With `--skip-unchanged` a
    healthy document can be up to `--max-stale-minutes` old, so the overdue
    allowance is that skip window (`opsMaxStaleMinutes`) plus
    `OPS_OVERDUE_FACTOR` intervals. The first version used only the intervals
    (30 min at a 30-min skip window) and said "no check since 11:25" while
    every run was succeeding (2026-09-18). A passed `opsNextCheckAt` is
    stepped forward on the cadence (`projectedNextCheck`), which is only safe
    because `shouldPublish` always publishes the run whose next check is
    further off than the skip window, i.e. the one that closes the daily
    window. `shouldPublish` also allows a minute of slack: runs publish a few
    seconds in, so a strict `>= 30` saw 29.97 and waited another interval.
  - `opsIntervalMinutes` and `opsNextCheckAt` are in `VOLATILE_KEYS` alongside
    `opsProcessedThrough`: all three advance with the clock every run, so
    fingerprinting any of them would publish every run.
- **The pending list is shared by every tab through `localStorage`** (2026-10-12).
  `pendingOps` is only a tab's copy: it is re-read (`syncPending`) before each
  change, and the `storage` event re-renders when another tab changes it. Before
  that it was read once at load, so an open tab never showed what another
  queued, and its next save wrote its stale list over the other's entries (the
  change still applied, but its tag and result toast were lost). Any new code that
  changes `pendingOps` must `syncPending()` first, especially after an `await`.
  The ops token and the MCP server's pending file are not synced this way.
- **Dismiss is on the queue row, never the trigger panel.** The "Copy dismiss"
  buttons went on 2026-09-16; a queued `revisit.dismiss` op replaced them on
  2026-09-18. The user asked for it on the revisit queue specifically, so it
  reads as removing that one row: the alert is untouched and its next fire comes
  back as a new entry. Two pending tags, kept apart on purpose: `pendingTag`
  ("edit pending") counts only `alert.*` ops, because a pending dismiss names
  the alert too but doesn't change it; `dismissPending` matches by
  `revisitId`. `rerenderOps` re-renders the queue so either tag appears without
  waiting for a poll. A new op type also needs the Lambda's `TARGET_KEY` in
  `infra/cloudformation.yaml` and a stack deploy, or the page gets "Unknown op type".
- **The alert panel's Remove is a queued `alert.remove`**, not a copied CLI
  command (2026-09-18). It carries `expect.condition` like an edit and deletes
  by id only (never `findAlert`), so a stale panel can't delete what an alert
  has since become. Its pending tag reads "remove pending".
- **The edit form is price + volume for static and volume alerts alike**
  (2026-09-18). Volume-only is its own *Kind* (2026-10-02; an empty level used to
  mean it, silently, and is an error now). `editAlert` converts in place,
  keeping id and history: a level on a volume alert makes it static with the
  volume as its AND condition; `level: null` (`clearLevel`, `--clear-level`)
  makes a static alert with volume a volume alert. The volume alert's panel
  therefore sends `direction` with any new level, since it has none to keep.
  `AlertRow.volume` carries the condition so the form can prefill it; the
  condition text can't be parsed back. Moving averages are editable from the
  page, and since 2026-10-27 the conversion goes both ways: an MA leaving for a
  level, trail or volume-only is first rebuilt as a static alert in `editAlert`
  (placeholder level and side) and then takes the existing static paths, so
  don't give it a fourth copy of the re-seed. The user's view: an edit is a
  change of mind about the symbol, no different from an add.
  Since 2026-10-02 trailing joins in: a *Kind* select switches a static or
  volume alert to trailing (`trail` + required `direction`, starting from the
  live price) and a trailing alert back to static (`level`). A trailing alert
  given a new `direction` flips side and restarts from the live price, so it
  goes through `displaceRival` like a moved level. The form prefills from
  `AlertRow.trail`, not from `condition`, for the same reason as `volume`.
- **The New alert form shares those three controls** (`buildVolumeFields` in
  `web/app.js`), so a new alert can carry an absolute share count and a window,
  not only a ratio. Keep them shared rather than writing a second copy: the two
  forms have to offer the same choices and reject the same input with the same
  words, and it is the page's parse of "2.5M" that decides what number reaches
  the worker. Volume stays optional there — the kind select defaults to "none",
  which is what makes a new alert a plain price alert.
  Note for tests: the add form now has three text inputs, so
  `#alert-add input[type=text]` is ambiguous. Select its fields by label.
- **The volume window is a `<select>`, and what it leaves out is deliberate.**
  It was a free-text `Nunit` spec whose only documentation was a placeholder.
  Option values are still the spec the worker parses, so `""` means today and
  nothing downstream changed. Two rules for editing that list:
  - **No sub-day window past 4 days.** A `s`/`m`/`h` window fetches
    `min(10, max(2, ceil(days) + 1))` days of 1-minute bars, and Schwab's
    `periodType=day` only takes 1-5 or 10 — so a window over 4 days and up to
    8 asks for 6-9 and fails on *every* check (`120h` is the example in the
    moving-average section). Past 8 days it clamps back to 10 and succeeds,
    which makes the broken band easy to miss. Day-unit windows are not
    affected at all: `getDailyBars` sends a date range, not a period count,
    which is why 10 days is offered as `10d` and never as `240h`.
  - **A window the list doesn't offer is preserved, not snapped.** An alert set
    from the CLI can hold `45s`; the select grows an extra option for it, so
    opening an alert's form to read it and saving doesn't quietly re-window it.
    The CLI itself still accepts any `Nunit`, including the ones that fail.
- **Edit forms live in named slots (`editForms`), not one variable.** A slot
  holds one form, so `"drawer"` behaves as the single variable it replaced. An
  expanded holdings row takes `holdings:<alertId>` instead, because several
  positions can be expanded at once and **a DOM element exists in one place**:
  with one shared slot, rendering the second row moves the form out of the
  first, wiping whatever was typed. That is also why `positionDetail`'s cache
  signature includes the symbol's alerts and anything queued against them —
  a cached panel would otherwise keep showing an alert that has since been
  edited. The holdings row's alert pill and its edit form both come from
  `alertsDoc`, which the holdings view already fetches for `uncoveredSymbols`.
- **A reused form loses focus when it is moved, and `keepingFocus` puts it
  back** (2026-10-29). `replaceChildren` with the same form element moves it,
  and moving a focused element out of the document blurs it, so every poll or
  landing result (the toasts made it noticeable) took the cursor out of the
  drawer's edit form mid-word. `render`, `rerenderOps` and the `ensureAlerts`
  refresh run inside `keepingFocus`. A new re-render entry point that can
  re-parent a form needs the same.
- **Both drawers fetch `alerts.json`.** The trigger drawer needs the alert's
  *current* level and direction for the edit form, and `TriggerRow` carries
  neither (it records what fired, not what is set now). `RevisitRow.alertId`
  exists for the same feature: the queue row needs it to show the pending tag.
- **`expect.condition` is the conflict guard**: `describeAlertCondition` as the
  page showed it. If you change that function's wording, every edit queued before
  the deploy is rejected once. That's acceptable, but know it will happen.
- **`revisit.apply` guards on `expect.suggestedLevel` *as well as*
  `expect.condition`, and that second check is not redundant.** The condition
  catches the alert moving; it does not catch the *suggestion* moving. A
  `revisit.relevel` landing between the page rendering and the click would
  otherwise apply a number nobody ever saw. Don't "simplify" it to the one
  guard every other alert-changing op uses.
- **`ApplyContext.relevel` rejects when absent; `ensureProfile` swallows.** They
  look like the same optional-callback pattern and are opposites. A chart link
  is cosmetic and its op has already landed, so `ensureProfile` catches
  everything. `revisit.relevel` *is* the op — someone asked for a suggestion and
  has to get an answer — so with no market data configured it returns a
  rejection saying so. Copying the swallow would make a re-level silently
  succeed having done nothing.
- **`holdings.cover` takes no `expect` on purpose.** Its rule is "this symbol has
  no live alert", so the handler re-checks the rule; nothing an `expect` could
  assert says more. Its result message also names a number, unlike every other
  holdings op — the alert it creates goes into the public alert book anyway, so
  withholding the level would hide nothing. The basis and share count are still
  never named. (Note the level on an *underwater* position is `basis × 1.1`, so
  the public alert implies the basis; pre-existing, documented in
  docs/ARCHITECTURE.md.)
- **Validation lives in `src/ops/validate.ts`** and the CLI uses it too. Don't
  add a check to `cmdAlertAdd`/`cmdAlertEdit` only, or the page will accept what
  the CLI refuses.
- **The Lambda's handler is inline in `infra/cloudformation.yaml`** and checks shape and
  token only. It can't import from `src/`. All semantic checks happen in the worker.
- **`opResults` is not in `VOLATILE_KEYS`** on purpose: a new result must publish,
  or the page never learns its edit landed.
- **Holdings op results are public, so they carry no numbers.** `opResults` goes
  into `dashboard.json`. The holdings handlers (`src/ops/holdings.ts`) and their
  validators (`parseLotInput` etc.) name the symbol and the field, but never echo a
  share count, basis, or price, not even a rejected one. The page shows details
  from its own record of what it sent. A test asserts that no holdings message
  contains a digit.
- **`ops pull` drains until the queue is empty.** `--max` exists for manual runs;
  it has no default, and the scheduled script passes none. It used to default to
  50, which silently left the rest of a 70-change burst queued until the next run.
  Overrunning the task's ten-minute limit is safe — an interrupted drain resumes —
  but the published result list is capped separately (`recentOpResults`), so a
  burst past that cap still leaves pending rows on the page with no result.
- **Parsing an op checks only its envelope** (id and type). A bad target, expect,
  or params becomes a logged rejection. If it were dropped as malformed, the
  page would wait forever for a result.
- **The page's editing controls have browser tests:** `npm run test:ui`
  (`playwright/`). `playwright/server.ts` builds the documents from fixture
  alerts with the real builders and fakes the Lambda. Specs are `*.e2e.ts`
  because vitest's default pattern would otherwise pick up `*.spec.ts`.
  - **A stale server will serve you yesterday's `src/`.** The config sets
    `reuseExistingServer: !process.env.CI`, and the server reads `src/` once at
    boot, so a run that reuses one left over from an earlier session tests the
    old builders against the new specs. The failure looks exactly like a bug in
    the change under test — a new field arriving empty, say. Before believing
    such a failure, check the builder directly (`npx tsx` a few lines against
    the fixtures) or kill whatever is listening on 4178 and re-run. Editing
    `web/` alone is safe: those files are read per request.

## WebMCP tools are a second door to `submitOp`, and the consent step is ours

`web/webmcp.js` (added 2026-09-29, docs in `docs/DASHBOARD.md`) registers the page's
reads and queued edits as tools for an in-browser agent. Things that look
simplifiable and aren't:

- **Every change to what the page can do must be mirrored in the tools, in the
  same commit** (2026-10-08). The page, the WebMCP tools and `equity-watch mcp`
  are three doors to the same ops, and only the first is one you will be looking
  at. A new op type, a new param on an existing op (`stopHit` on a sale), a new
  read field, or a new guard each needs: the tool's schema and `run` in
  `web/webmcp.js` (which serves both the page and the MCP server), its key in
  `tests/webmcp.test.ts`'s `SAMPLE` (the schema/validator test fails without it),
  and a case in `tests/mcp.test.ts`. An edit that touches only `web/app.js` and
  `src/ops/` leaves agents unable to do what the page does, with no test failing.
  The reverse also holds: a rule enforced in the page's form (the sell band's
  price default) has to be enforced in the tool as well.
- **Every write tool ends in `queue()`, which asks the person first.** The spec has
  no consent mechanism yet (issue #165), so the confirm dialog is the only thing
  between an agent and the ops queue. A new write tool must go through `queue()`,
  never call `api.submit` directly. The dialog ignores non-trusted clicks on purpose.
  The one way past the dialog is the person's own "Agent changes without asking"
  box (`api.autoApprove`, 2026-09-30), checked inside `queue()` so every other guard
  still runs. Its untrusted-click guard is on `click`, not `change`: a scripted
  `element.click()` on a checkbox fires a change event with `isTrusted === true`.
- **A tool must be added to `webmcp.js` for every new op type** (or consciously left
  out): `tests/webmcp.test.ts` asserts the tools' `ops` cover `OP_TYPES` exactly, and
  that every schema property is one the worker's validator accepts (the validators
  reject unknown fields, so a stale schema fails only after an agent tries it).
- **Holdings tools have a second gate** (`holdingsShared`, the "Agents may see
  holdings" box) on top of the open vault. Tool output leaves the browser for the
  agent's model, which the vault's design exists to prevent. Don't fold the gate
  into `canEditHoldings`, which the page's own UI uses.
- **Register through `host()`.** The host object was `navigator.modelContext` and is
  `document.modelContext` in the current spec; registration went from
  `unregisterTool` to an `AbortSignal`. Don't hardcode either.
- **Stable Chromium has no WebMCP; installed Chrome 152 does.** `webmcp.e2e.ts` stubs
  `modelContext` and covers the page's half anywhere. `webmcp.chrome.e2e.ts` (project
  `chrome-webmcp`) drives the real thing through CDP's `WebMCP` domain, and
  `playwright/agentEval.ts` puts an Ollama model in the agent's seat. Playwright's own
  typings for that CDP domain are from an older Chrome and wrong for 152, which is why
  `webmcpAgent.ts` listens untyped.
- **Chrome enforces nothing about a tool call** (verified 2026-09-30 on 152): no
  `inputSchema` check, and `execute(input)` gets no `AbortSignal`, so an agent's
  cancel never reaches the page. `checkArgs`, the confirm expiry and the
  identical-change refusal in `queue()` exist because of that. Don't remove them on
  the grounds that "the browser handles it".
- **`web/webmcp.js` has two hosts** (2026-09-30): the page, and `equity-watch mcp`
  (`src/mcp/`, docs/MCP.md), which imports the file in Node and serves the same
  TOOLS through `callTool`. Keep the core free of the DOM: the dialog and browser
  registration are the page adapter's; the server asks through MCP elicitation
  via `api.confirm`. Any sentence that names *how* a person grants access or
  approves ("Unlock editing", "--allow-holdings") goes through `api.text`
  (`PAGE_TEXT` is the page's), or one host tells agents about the other's buttons.
  `settlePending` is the one copy of the drain-watermark rule: `app.js` and the
  server's pending file both use it.
- **On stdio, stdout is the protocol.** Anything `equity-watch mcp` prints must
  go to stderr. `tests/mcp.test.ts` spawns the real process and fails on a stray
  line. The CLI's other commands print freely, so watch shared helpers.
- **No native dialogs on the page: no `window.prompt`, `confirm` or `alert`.**
  ChatGPT desktop runs WebMCP but doesn't implement `prompt()`, so the ops token
  prompt left the page impossible to unlock there, with nothing saying why
  (2026-09-30). The token is asked for in `#unlock-dialog`; the agent's confirm is
  in-page too. Tests unlock through `playwright/unlock.ts`, and the unlock-modal
  tests fail on any native dialog.
- **Tools exist before the data does.** They register when the script runs, ahead
  of the first `dashboard.json`. Over the real network an immediate call got "hasn't
  loaded yet"; the local fixture server is always faster, so no test saw it until
  one held the fetch back. Reads go through `loadedDashboard`, which waits for the
  first load. A new tool reading `api.dashboard()` directly will reintroduce it.
- **The New alert form can't add a moving-average *touch* left on its default
  "Either side".** `parseAddInput` accepts only `above|below` for `from` when adding
  (an edit also takes `either`), and the form sends `either`, so the worker rejects it
  ("Invalid --from"). Found while writing the tools, whose `add_alert` schema offers
  `above|below` for that reason. Not fixed.

## README screenshots are generated, and nothing tells you when they rot

`docs/images/*.png` are the fragments embedded in README.md's worked example and
its Alerts-view bullet. They are produced by `playwright/screenshots.ts` against
the same fixture server the e2e suite uses, so they contain only invented
symbols, levels and positions — **never screenshot the real dashboard for docs**,
which would put share counts and basis into git. Regenerate with
`npx tsx playwright/server.ts` in one shell and `npx tsx playwright/screenshots.ts`
in another; the script writes all seven and prints each one's size.

Nothing checks them. A change to `web/app.js`'s row markup, the drawer's fields,
or `narrative.ts`'s wording leaves the README showing the old page with no test
failing, so re-run the script after changing any of those and look at what comes
out. Two things that cost time the first time:

- **`addInitScript` never runs on a hash-only `goto`.** Unlocking editing by
  seeding `localStorage` and then navigating `#/queue` → `#/alert/<id>` leaves
  the page unlocked-but-never-reloaded, and the edit form simply isn't in the
  DOM. The script does an explicit `page.reload()` for that reason.
- **The element you want is usually not the one you named.** `#ops-pending`
  lives inside `view-alerts`, so it is hidden on the overview; the edit form sits
  below the drawer's facts, story and recent triggers, so a shot of
  `#drawer-body` misses it entirely. Both were silent — a hidden element and a
  clipped one, not an error.
- **The drawer animates in, so the context runs with `reducedMotion: "reduce"`.**
  Without it the drawer shot was taken mid-fade and mid-slide: every label was
  cut off on the left and the page behind showed through the text
  (fixed 2026-09-30). Anything else given an entry animation needs the same
  `prefers-reduced-motion` opt-out in `index.html`, or it will do the same.

## The Schwab login expires weekly, and the whole run has to cope with it

Schwab refresh tokens last **7 days** and only the interactive browser flow
(`schwab-login`) renews one — there is no unattended path. So roughly weekly the
scheduled task wakes up with no way to fetch a quote. Everything below exists
because the first failure of this kind (2026-09-19) looked like nothing at all:
`ops pull` stopped, the page kept saying "pending", and no other signal fired.

- **A new login probably revokes the previous one, so keep one machine logged in.**
  On 2026-10-12 nuc1 last refreshed at 13:45:01 MDT, the dev machine ran
  `schwab-login` at 13:47:31 (its token lives in `~/.equity_watch/`, the default
  `--token-path`, not the working directory), and nuc1's next refresh at 14:15
  was refused as "invalid, expired or revoked" (exit 3, every run after). Not
  proven: a 7-day expiry landing in the same half hour would look identical, and
  the token file records no login time. It was first mis-recorded here as "does
  not invalidate" because nuc1 kept working for up to 30 minutes on its already
  fetched access token; a working API call within 30 minutes of a login proves
  nothing. So: never run `schwab-login` on the dev machine while nuc1 matters.
  Try things from the container (`docker compose ... run --rm cli ...`) instead.
- **A long-running process must re-read the token file, never trust its copy.**
  On 2026-12-17 the order watcher, up 13 days, still held the refresh token a
  Monday `schwab-login` had replaced: every scheduled check worked, the watcher's
  renewal was refused, Sell BIL to cover was refused as "login expired", and it
  wrote the expired marker over a healthy login (a false banner one publish
  later). `SchwabAuth.getAccessToken` now reloads the file on every call, and a
  refused refresh marks the login expired only if the file still holds the token
  that was refused. Don't cache the state "for speed"; the file is 300 bytes.
- **Exit code 3 means "the login expired", everywhere.** `SchwabAuthError`
  carries an `expired` flag and the CLI's top-level handler maps it to
  `EXIT_SCHWAB_LOGIN_EXPIRED`. A missing token file counts too: same remedy.
  Don't collapse it back to 1 — both scripts branch on it.
- **Detect the expiry from the whole response body, not a parsed field.**
  Schwab answers a dead refresh token with an envelope whose own `error` says
  `unsupported_token_type`; the real `invalid_grant` is a JSON string nested
  inside a JSON string. `isExpiredRefreshToken` regexes the raw text and
  requires a 400/401, so a 500 stays transient and doesn't send anyone to a
  browser.
- **The marker file is how two processes talk.** The command that hits the wall
  (usually `ops pull`) is not the one that reports it (`dashboard --publish`,
  a separate process). `src/providers/authState.ts` writes
  `schwab_auth_state.json` *beside* the token file — not inside it, because that
  file holds bearer credentials and is written only on a successful exchange.
  It keeps the **first** failure's timestamp; restamping every run would both
  say "expired 0 min ago" forever and publish on every run.
- **The scheduled scripts skip ahead and publish anyway.** `alert check` used to
  `Stop-Run` on any failure, which exited *before* the publish — so the one run
  that knew the login was dead was also the one that couldn't say so. Both
  `check-and-publish.ps1` and `.sh` now skip the quote-needing steps and still
  publish, then exit 3 so the healthcheck ping still reads as a failure.
  `cmdDashboard` already tolerates a dead login: it catches the quote failure
  and renders without live prices.
- **`opsAuthExpiredSince` is deliberately NOT in `VOLATILE_KEYS`.** It is the
  rare field that *must* move the fingerprint, like `opResults` — otherwise the
  page never learns. It's safe there only because it holds the first failure's
  time, so it changes twice per expiry rather than every run.
- **The page stops promising checks it can't make.** With the login expired,
  `nextCheckText` says "checks paused, login expired" instead of counting down
  to a run that will evaluate nothing, and the pending-change note says it is
  waiting on the login rather than "Applies at the next check, in 9 min". The
  banner names the command because nothing can push to the machine — there is
  no button that could work (see the header of `src/ops/pull.ts`).
- **`ops pull` checks the login BEFORE it receives anything.** Receiving is the
  first irreversible step, not applying: an SQS message handed out is invisible
  until it is deleted or released, so a drain that discovers a dead login
  mid-batch leaves the queue *looking empty* for the visibility timeout (120s
  on this queue). That is what happened on 2026-09-19 — a retry printed "No
  queued ops" with eight ops sitting right there, which is indistinguishable
  from a successful drain. `pullOps` takes a `preflight` callback, runs it
  before the first receive, and returns `blocked` without touching the queue.
  `schwabLoginBlocker` in `src/cli.ts` is that check: it calls
  `getAccessToken()`, which is free when the token is fresh and does the
  refresh the first quote would have done anyway.
  - **Only an `expired` failure blocks.** Schwab being down or the network
    being out is transient and may not even affect the ops queued, so the drain
    still tries. And with no Schwab credentials configured at all the check is
    skipped entirely — that is the case `lazyMarketData` exists for, where
    removes, dismisses and holdings ops work with no Schwab setup.
  - **The marker, not the preflight, is why this reports correctly.** Reading
    `authState` instead would miss the first run of every expiry, since nothing
    has failed yet to write it. The preflight's own refresh attempt is what
    sets the marker, which is then what `dashboard --publish` reads later in
    the same run.
  - **A blocked run records no drain watermark.** It exits before `recordDrain`,
    because no drain happened; writing one would tell the page that everything
    queued before it had been applied.
- **A drain that stops partway hands its messages straight back**
  (`OpsQueue.release` → `ChangeMessageVisibility` to 0), both the op that threw
  and the rest of its batch. Best-effort: a failed release only means the
  message waits out the timeout as before, and must never mask the error that
  stopped the drain.
- **Why only *some* ops need a quote:** `alert.add` and `alert.edit` with a level
  need a live quote to set `side`/`lastKnownSide` against the current price.
  `alert.remove`, `revisit.dismiss`, and the holdings ops never touch market
  data. The queue still stops at the first failure, though: FIFO ordering
  matters more (an edit may target an alert an earlier add creates), so nothing
  jumps ahead. Since 2026-09-19 an expired login stops the drain before it
  starts, so those quote-less ops wait too — deliberate, because during an
  expiry no checks run at all and a partial drain would publish some results
  and not others.

## A queue row says what changed since it was queued, and the split is the fingerprint

`RevisitRow` carries two of these, and which is which matters:

- **`updates`** is what a person or the engine *did* since the fire landed in
  the queue: the alert re-levelled, the alert removed or cancelled, further
  crossings folded on past the reversal. These strings are **fingerprinted**, so
  every one of them must be caused by an event, never by the clock or a quote.
  That is why only a **static** alert's level is compared: a trailing alert's
  level and a moving average's are recomputed against price on every check, so
  "the level moved" would be true every run and the page would republish every
  run. (Same reason `movingLevel` is separate from `level`.)
- **`sinceTrigger`** is "price is +6% since it fired", and is in
  `VOLATILE_KEYS` alongside `sinceWatching`. Distinct from `sinceWatching`,
  which measures from when the symbol was first watched, often months earlier.

`triggerAction` now takes the alert's current level, because both sentences it
produces are measured from `levelAtTrigger`: once the alert has been
re-levelled, "Level 50 still stands" is simply false and "Suggest moving 50 to
61" is advice about a level that no longer exists. It returns null in that case
and the `updates` line reports the move. Passing nothing keeps the old
behaviour, which is what the other callers want.

**The position line on a queue row is assembled in the browser**
(`positionNote` in `web/app.js`) out of `holdingRows()`, for exactly the reason
the details drawer's Position row is: share counts, basis, value and stops may
not travel in a published document. On the public page `holdingRows()` is null
and the line is simply absent, leaving the `held` tag — the one holdings fact a
document may carry. Don't "simplify" it by hanging the numbers on `RevisitRow`.

## A story's buys are derived; only sale-emptied lots are stored

Stories weave in each lot bought and removed (`holdingHistory` in
`src/holdings/models.ts`, told by `holdingLines` in `src/narrative.ts`). A buy is
read off the lot itself at its purchase date, so editing a lot's date moves the beat
and imported lots need nothing recorded. A removal can't be read off anything, since
the lot is deleted, so `sellShares` appends each lot a sale empties to
`HoldingsStore.removedLots` (dates, plus count and basis since 2026-10-14; a story
states a buy's size, and holdings.json never leaves the machine).

**A removal with no price is not recorded** (the user's call, 2026-10-14): "Remove
without a sale" is for a lot entered by mistake, so `removeLot` and `removePosition`
leave nothing and the lot's buy beat vanishes from the story with it. Entries
recorded before that (2026-09-25 to 2026-10-14) stay, since a plain removal then
may have been a real exit and can't be told apart. Anything that deletes lots
without going through `sellShares` (`holdings import --replace` does, on purpose)
leaves no trace in the story either. One rough edge: a lot trimmed by a sale and
*then* removed as a mistake keeps its sale line but loses its buy.

Inside a story, "Holding X" means held when that fire happened (`heldAt`), not held
now. Outside stories (trigger rows, the queue) `heldSymbols` is still current.

**Stories travel only in the vault.** `siteDocument` empties `stories` in
`dashboard.json` unconditionally (even with `web.holdings` on), and
`vaultContents` carries them, so the fingerprint still sees a story change through
the vault's plaintext. With no ops token there is no vault and no stories on the
site; the terminal `dashboard` and its local report still have them.

The page shows stories only when the vault is available and editing is unlocked
(`storiesVisible`/`storyFor` in `web/app.js`), and reads them from
`vaultData.stories`.

**There is no Stories view, and the story list is not capped** (both 2026-10-07).
The view showed `storyLimit ?? 5` stories sorted by length, so the same five long
held histories sat there for weeks, and every drawer looked its story up *in those
five*: 113 of 118 symbols with a story showed none. Now `buildDashboard` keeps
every story and `buildStories` sorts held first, then by latest line. A story is
told where it's about: both drawers' Story section and the expanded position's
Story band. Don't reintroduce a cap on the document to shorten a list; the
terminal `dashboard` slices its own five (`TERMINAL_STORIES`).

## Sales ride on the removal ops, and the page previews the worker's lot order

Since 2026-10-07 the page's position panel sells shares instead of removing lots
(docs/HOLDINGS.md "Selling"). Things that look simplifiable and aren't:

- **There is no `position.sell` op.** A `price` in `lot.remove`/`position.remove`
  params makes it a sale (`parseSaleParams`). A new op type would have needed the
  Lambda's `TARGET_KEY` and a stack deploy. Empty params are still a plain
  removal, which is what "Remove without a sale" sends for a lot entered by mistake.
- **The op always carries a price.** "Empty means the current price" is decided
  in the browser (and in `sell_shares`), from the vault's `HoldingRow.price`,
  read at submit time. The worker has no quote to default from, and holdings ops
  deliberately need no market data.
- **`saleOrder` exists twice**, in `src/holdings/engine.ts` and `web/app.js`, and
  `tests/holdings.test.ts` diffs them. The lots table is the preview ("all 10",
  "2 of 5"), so a page that sorted differently would promise one lot and the
  worker would sell another. Its tie-break reads `createdAt`, which is why the
  vault's lots carry it now.
- **A partly sold lot keeps its id and shrinks.** Only emptied lots go into
  `removedLots`. The story learns about the trim from `sales` (`holdingHistory`
  emits a `partial` removal), so `heldAt` and `holdingLines` must not drop a lot
  on a partial event.
- **`sales` holds size and price, so it stays in `holdings.json`.** The page
  doesn't list past sales (the user's call: they are for later analysis and the
  story). The story line is the one place they travel, and it states the shares,
  price and result: "you sold part of your X position: 12 shares at 46.34, up
  14.0% on what they cost". A stop sale also states the stop, against cost, and the
  fill against the stop (`stopText`, 2026-10-27), for judging whether stops sit too
  tight. A buy states its shares and price too (2026-10-14; `HoldingEvent.buy`, a removal records its shares and basis on `RemovedLot` from that date; older removals get them only from the sale that emptied them). Those lines are safe only
  because stories leave the machine solely inside the vault; if stories ever go
  back into `dashboard.json`, the sale and buy text has to come out first. A test in
  `tests/holdingsOps.test.ts` checks the published document for it.

## Trigger details before 2026-09-13 are incomplete, and can't be backfilled

`RevisitEntry.condition` and `RevisitEntry.volume` are recorded by the engine
at trigger time and are optional on purpose. Every entry written before they
existed lacks them, and the information is gone: the engine never saved the
volume it measured, and a removed alert (like MTD's `d297c287`) takes its
condition with it. `buildDashboard` falls back to the alert's *current*
settings and marks `conditionSource: "current"`. The page must keep saying so.
Never present current settings as what the alert was when it fired.

Moving levels on alert rows (trailing triggers, MA averages) live in
`movingLevel`, not `level`, precisely so `VOLATILE_KEYS` can exclude them from
the publish fingerprint. Put a trailing trigger in `level` and every check
republishes.

## Moving-average alerts are evaluated over a price path, not a price

`src/alerts/maEngine.ts` replays the 1-minute bars since `lastEvaluatedAt`, plus
the live quote, on every check. It is tempting to "simplify" this to comparing
the live quote against the average, like a static alert. Don't. The user
explicitly asked for evaluation independent of poll timing: a cross that
reverses between polls must fire, and a 1-minute average must work under a
2-minute poll. Both break with snapshot comparison.

Things that look like bugs and aren't:

- **The level excludes the forming bar** (`levelAt` in
  `src/indicators/movingAverage.ts`). Including it makes the average chase
  the price it's compared against.
- **Crosses use closes, touches use high/low.** A wick through the average is
  a touch, not a cross.
- **Bucketing is by the exchange clock** (`America/New_York`). Schwab stamps
  daily candles at Eastern midnight, which is the previous day's evening in
  some UTC readings. Never bucket by `toISOString().slice(0, 10)`.
- **Schwab's `periodType=day` only accepts `period` 1-5 or 10.** Confirmed
  2026-09-13: `period=6` returns HTTP 400 ("When periodType=day valid val…"),
  `period=5` works. `schwabIntradayPeriod` snaps to the valid values, and
  `MAX_INTRADAY_HISTORY_DAYS` beside it is the 10-day ceiling on minute
  history. **Every** caller must snap. `volumeSatisfied` in `engine.ts` used
  to clamp instead (`min(10, ceil(window / 1 day) + 1)`), so a volume window
  given in seconds, minutes or hours spanning more than 4 days and up to 8
  (e.g. `--volume-period 120h`) asked for 6-9 and failed on every check —
  fixed 2026-09-21. Note how that hid: past 8 days the clamp landed back on
  10 and worked again, so the broken band sat in the middle, and a failing
  check is indistinguishable from a quiet one.

  Snapping keeps the request legal but cannot invent history, so a sub-day
  window longer than `MAX_INTRADAY_HISTORY_DAYS` is now refused by
  `volumePeriod` in `src/ops/validate.ts` (the CLI and the queued op both go
  through it) rather than silently measured against the ten days that exist.
  The message says to give it in days instead, because a `d` window is read
  from `getDailyBars`, which takes a date range and has no such ceiling. That
  asymmetry is why the dashboard's window list offers 10 days as `10d` and
  never as `240h`.

## Static and trailing alerts replay minute bars too, and must never read one twice

Since 2026-10-02 `checkAlerts` judges static and trailing alerts over the
completed minute bars since `lastEvaluatedAt` (`src/alerts/pricePath.ts`, user
docs in docs/ALERTS.md "Between checks"). Before that they compared one quote per
check, which the user had assumed was never the case. Things that look
simplifiable and aren't:

- **Bars or the quote, never both.** The quote falls inside a bar that is still
  forming. Judge the quote now and that bar at the next check, and one move counts
  twice: a static cross, then its own crossing back. When the quote is used the
  watermark becomes now, which can leave up to a minute unseen. That is the right
  side of the trade. Don't "add the live quote to the end of the path" the way
  `maEngine` does.
- **Anything that re-seeds an alert against a live price moves the watermark to
  now**: `addAlert`, a level edit, `applyRevisitLevel`. Otherwise bars from before
  the change are replayed against the new level, and a level moved through the
  price fires on history.
- **Closes only, never highs or lows** (the user's call, 2026-10-02: "I don't want
  to get overwhelmed with noise"). A first version read highs and lows, which
  needed rules for a bar whose order is unknown (a new low and a high 5% above it
  in one bar must not fire). Closes come in order, so that went away. It costs
  nothing in API calls either way, since the fetch is per symbol. Don't bring
  wicks back to "improve resolution" without asking.
- **The fetch is gated twice, for the 120-calls-a-minute limit.** There are 540+
  symbols. `rangeReaches` skips a symbol whose quote range reaches none of its
  alerts, and `barsMayExist` skips everything outside the regular session except
  the first check after a close. The second gate exists because Schwab reports
  `highPrice`/`lowPrice` as **0** overnight for some symbols (ADC, verified
  2026-10-02 02:00 ET), and no range means fetch. Without it every overnight
  check (the container runs `*/15` around the clock) would request bars for all of
  them.
- **One bar fetch per symbol per check, shared** with volume windows and moving
  averages through `sharedIntradayBars`.

## Outside the regular session, the quote is a hint, never a price

Since 2026-10-22 a static or trailing alert in pre- or post-market is judged only
on extended-hours minute bars (`MarketData.getExtendedBars`, `needExtendedHoursData=true`),
never on the quote (docs/ALERTS.md "Between checks"). That morning 14 of 16
pre-market fires had **no** extended-hours bar near the level; ROCK, EQIX, FCPT and
AAT had no pre-market trade at all, yet `lastPrice` said 43.13, 1027.96, 23.34 and
23.02. Things that look simplifiable and aren't:

- **Don't add the quote back as a fallback** when the bars are empty or fail. Empty
  is the common case pre-market, and it is exactly when the quote lies.
  `pricePath(..., quoteUsable=false)` returns no points.
- **The watermark stops a minute short of now** when there are no bars, so a bar
  still forming (or completed but not yet served) is read next check. Setting it
  to now, as the quote path does, would skip the very minute the quote pointed at.
- **The extended fetch is separate from `getIntradayBars`**, which stays
  regular-only: volume baselines and moving averages are measured on regular
  hours, and the shared per-check bar cache would hand them pre-market bars.
- **The quote still gates the fetch** (`quoteReaches`), which is what keeps this
  cheap: only symbols whose quote is past an alert cost a request.
- **Fakes without `getExtendedBars` keep the old behaviour**, which is why most
  engine tests didn't change. Production must wire it (`buildMarketData` and
  `lazyMarketData` in `src/cli.ts`), or the quote is judged pre-market again.
- `RevisitEntry.quote` (venue, bid, ask, last size) and the `?` lines in the check
  output exist to explain the next odd fire. We still don't know what Schwab's
  pre-market `lastPrice` was on 2026-10-22; that's what they're for.

## `.cache/beta/` never expires, and the `beta` command must not touch it

`buildBetaFetcher` caches each symbol's beta in `.cache/beta/<symbol>.json` and
never re-reads Schwab once the file exists. That suits the analysis tolerance and
the holdings page, where a beta moving slowly is fine. It is wrong for
`equity-watch beta`, whose output another program sizes positions by: through the
cache it would serve the first value fetched, for ever, with a fresh
`generatedAt` on top. So that command calls `SchwabProvider.getBetaStrict`
directly and neither reads nor writes the cache. Don't "reuse the fetcher" for it.
Two related traps: `getBeta` returns null for **any** non-OK response (a 429 reads
as "no beta"), which is why the command uses the strict variant and fails the run
rather than writing a null; and the expired-login exit code now lives in
`providers/authState.ts` (`EXIT_SCHWAB_LOGIN_EXPIRED`) so `src/beta.ts` can return
it without importing `cli.ts`. See docs/BETA.md.

## The shared directory is mounted as a directory, labelled `:z`, and owned by uid 1000

`SHARED_DIR` (docker/.env) is mounted at `/shared` on the `equity-watch` and `cli`
services for the betas job, and another container (the options-spread report)
mounts the same host directory. Three things look like tidying and each breaks it:

- **Mount the directory, never `betas.json`.** `writeFileAtomic` makes a temp file
  beside the target and renames it over. With only the file mounted, the temp file
  would be made in the container's own filesystem, and a rename onto a
  bind-mounted file fails.
- **`:z`, not `:Z`.** `:Z` gives the directory a label private to one container, so
  the other is denied on an SELinux host.
- **The host directory must be owned by uid 1000, mode 0755.** The container runs
  as `node` (uid 1000) after `entrypoint.sh`, and that entrypoint only chowns
  `/data`, never `/shared`. The reader runs as root and can write anywhere, which
  hides the problem from its side.

Also: a service's own `volumes:` **replaces** the one it merges from `x-common`
(YAML merge is shallow), so `equity-watch` and `cli` list both mounts through the
`state-volume` and `shared-volume` anchors. Adding `volumes:` to a service without
them silently drops the state mount. And `run-beta.sh` must not touch
`/tmp/last-run` or ping `HEALTHCHECK_URL`: those are the 15-minute check's.

## Spread stops live outside alerts.json on purpose, and absence means "closed"

`src/spreads/` watches stop levels that spread-book (another container on nuc1)
writes to `/shared/spread-alerts.json`. Things that look simplifiable and aren't:

- **Don't move them into `alerts.json` as another kind.** The one-alert-per-symbol+side
  rule, `closeRevisitsForSymbol`, `holdings cover` and the edit ops would each misfire
  on them, and spread-book re-levels every stop twice a day. They are judged by lending
  each one to `checkAlerts` as a throwaway static alert (`spreadCheck.ts`), so the
  crossing rules are the same code; only the watermark and side are copied back, and
  the engine's revisit entries are discarded.
- **The file is desired state, so a missing key cancels.** That is why every guard in
  `parseSpreadFile` refuses the whole file rather than skipping a bad entry (a skipped
  entry would be cancelled), why `complete: false` and an older `generatedAt` change
  nothing, and why `unpriced` keys are kept. Don't "tolerate" a partly bad file.
- **Once per level.** A stop that fired at its current level never fires there again
  (`fireAtLevel`); a new level from the next sync re-arms it. The static engine's own
  "fires again on a genuine re-cross" is deliberately overridden here.
- **The section's row order must not follow the quote.** `spreadStopsSection` sorts by
  fired, then name; the page sorts by distance. Sorting by distance in the document
  would change the fingerprint on every check (see the fingerprint section above).
  `price` and `distancePct` are volatile keys already.
- **No contract count, credit or OptionStrat link in it.** Size and value are private;
  the published records carry per-share prices only. The OptionStrat link opens the saved
  trade, quantity included, so it is a size fact: it rides in the vault (`spreadLinks` in
  `vaultContents`), and the page shows its pill only when unlocked. `SPREAD_BOOK_URL` comes
  from `.env` so the owner's hostname stays out of the repo. Tests in `tests/spreads.test.ts` and
  `playwright/tests/spreadStops.e2e.ts` check both.
- `spreads sync` reads a file and fetches nothing, so the run scripts call it even when
  the Schwab login has expired.
- **Two books, each reconciled only by its own file.** spread-book's paper trades come in
  `paper-spread-alerts.json` (`book: "paper"`, keys prefixed `paper:`). `syncSpreadStops`
  only cancels stops of the file's book, and `syncedFrom` / `paperSyncedFrom` are kept
  apart for the "older file" guard. Don't merge the files or drop the prefix: a paper and
  a real spread on the same strikes would then be one stop, and either file would cancel
  the other book's stops.

## A zero volume baseline must mean "cannot evaluate", never "no threshold"

`requiredVolume` returns `null` for a ratio condition with a zero or missing
baseline, and `volumeSatisfied` treats null as unsatisfied. Returning `0`
instead would mean *any* volume clears the bar, firing every volume alert on
every check. A sub-day window evaluated outside market hours legitimately has
no baseline (there are no bars in "the last hour" at 11pm), so this path is
reached in normal operation, not just on errors.

Baselines are not `avgDaily * days`. A 7-calendar-day window holds about 5
trading days, so multiplying overstates by ~40%; `rollingWindowBaseline`
measures real windows instead. Intraday baselines are matched by time of day
because volume is U-shaped — MSFT's closing hour runs ~2.4x its early
afternoon.

## Orders (`src/orders/`, `orders watch`)

Phases 4-6 of `docs/WEBULL_SYNC_PLAN.md`, built 2026-10-25 before any real
order was sent.

- **Only `src/orders/execute.ts` sends orders**, and only `orders watch` runs it.
  `ops pull` refuses order ops (`src/ops/orderTypes.ts`); the Lambda routes them
  to `OrdersQueue`. Keep `ORDER_OP_TYPES` in step across `orderTypes.ts`, the
  Lambda's `ORDER_TYPES` in `infra/cloudformation.yaml` and `web/app.js`
  (`tests/lambdaContract.test.ts` checks the first two).
- **Agents get no order tools, deliberately.** `tests/webmcp.test.ts` and
  `tests/mcp.test.ts` require a tool for every op type except the orders. Don't
  "complete" the set.
- **The gate's order matters**: kill switch, then the authenticator code (spent
  before anything else, so a refused op still burns it), then account, then the
  daily count. A code is good once.
- **Client order ids are derived from the op id** (`clientOrderId`), and
  `placeOnce` looks the id up before sending. That is what makes a redelivered op
  safe; don't switch to random ids.
- **Published messages carry no account, count or price.** The detail goes to
  the sealed `orders.json` and `orders.log.jsonl` only.
- **BIL is bought at the ask and sold at the bid** (the user's rule, 2026-10-26),
  read from Schwab as the order is sent (`bilPrice`). With no quote it refuses;
  don't fall back to the last price, which is what that rule replaced. The
  context's `bidAsk` throws rather than returning null on a Schwab error, and
  each refusal names its reason: on 2026-11-23 a dead login was swallowed and
  Move to BIL said only "no usable BIL ask", which sent us hunting the spread.
- **A BIL order's session comes from Schwab's market hours** (`bilSession`,
  `OrderContext.marketSession`), not the 09:30-16:00 clock. On 2026-11-27, the
  half day, a Sell BIL to cover at 13:31 New York went out as a `CORE` day order
  half an hour after the close, and Webull refused it
  (`OPENAPI_DAY_ORDER_NOT_ALLOWED_AFT_CORE_TIME_LIMIT`). The clock
  (`inRegularSession`/`inExtendedHours`) is only the fallback when the hours
  can't be read; don't make it the primary again.
- **A buy's stop is never a combo leg** (the user's call, 2026-10-26). The buy
  goes out alone and a `StopFollowUp` in `orders-state.json` waits for the fill;
  `settleFollowUps` (every 30s in the watcher loop) places the stop, or with
  `stopWhole` moves the account's one existing stop over every whole share. Don't
  "save a round trip" by going back to `MASTER`/`STOP_LOSS` combos: they were
  never verified, and a combo stop can't grow the existing stop anyway. The
  follow-up reads quantity from the account each time, so a partial fill or a
  fractional share never puts more under the stop than can be sold.
- **`quote.read` is in `ORDER_OP_TYPES` but is not an order** (2026-10-26). It
  rides the orders queue only because the watcher is the one always-on process
  that can answer within seconds. `handleMessage` intercepts it before the op
  log check: no authenticator code, no daily count, and **never written to
  `ops.log.jsonl`**, whose results are published (a quote per ticket would
  flood `opResults`). Answers live in the watcher's memory (`ctx.quotes`) and go
  out sealed in `orders.json` beside the order results, so every
  `publishStatus` must keep passing them or an order result wipes a quote the
  page is waiting for. The page posts it directly, not through `submitOp`, so it
  never becomes a pending row. `playwright/server.ts` answers it the same way,
  keeping quotes out of `/__ops`, which specs count as queued changes.
- **A sent order stays pending on the page until the vault catches up**
  (2026-10-30, `orderSent`/`settleSentOrders` in `web/app.js`). Its result lands
  in `orders.json` within seconds, but the holdings rows come from the vault,
  which changes only at the next sync and publish. So a successful result marks
  the entry `sentAt` and keeps the "change pending" pill until
  `vaultData.webull.readAt` is later than that. A refusal still clears it at once.
  Sent entries are kept out of `settlePending`'s drain watermark, or the next
  `ops pull` would retire them with an "applied" toast. With Webull reads failing,
  `readAt` stops moving and the pill stays until someone clicks Forget.
- **`stops.update` is several `stop.replace`s under one code** (2026-11-05, the
  Webull panel's Update stops). It branches off in `applyOrderOp` right after the
  code is spent, before the single-account check, because its changes can span
  accounts; each change gets that account check itself and then runs the real
  `replace`, so the guards exist once. It never throws: some stops may already
  have moved, and a retry would only find its code spent. Its target is `{}`
  (`TARGET_KEY` null), and its pending entry carries `symbols` so every position
  it touches shows "change pending" (`pendsOn`). Its message, like every order
  message, carries no digits.
  - **Every row starts ticked, lowerings included** (the user's call). The trail
    hangs off the high close since purchase, which never falls, so a trail under
    the stop is the ATR growing, and the user wants that applied. Don't gate
    lowerings on the `stop tight` flag again (the first cut did).
  - **The arithmetic is shown unrounded, the stop rounded** (`trailFor` returns
    `raw` beside the floored `suggested`). The two disagreeing by a few cents is
    the point, not a bug.
- **A replace that Webull answers with success may not have happened** (found
  2026-11-27). `POST /trading/orders/replace` returned an order id for all 33 stops
  in one update, and 21 still had their old price when read back minutes later. The
  log said "Moved" for all of them, because nothing read the stops back. Webull's
  own app shows the same failure as "invalid parameter", and the user's workaround
  there is to delete the stop and make a new one. `settleStopEdits` now reads every
  replaced stop back (`STOP_CONFIRM_TRIES` reads, a second apart) and hands the
  ones that didn't change to `recreateStop`: cancel, wait for `CANCELLED`, place
  anew (the user's choice over only reporting "not moved"). Things that look
  simplifiable and aren't:
  - **`stops.update` sends every replace first and confirms them together.** One
    `openOrders` read per account covers every stop. Confirming each in turn could
    run past the orders queue's 300 s visibility timeout with 60 stops.
  - **One update takes up to 300 stops** (`MAX_STOP_UPDATES`, in `execute.ts` and
    `app.js`). It was 60 until 2026-12-03, when 69 stops needed moving. The cap is
    there only for the Lambda's `MAX_BODY` (raised to 64 KB at the same time;
    changing it needs a stack deploy). The page checks the cap before sending, so
    an over-long update doesn't spend the code. Don't split an update into
    several requests: each would need its own code. A long update can run past
    the 300 s visibility timeout. That's safe because the watcher handles one
    message at a time and the op log marks the redelivery a duplicate. The page
    waits 20 minutes for a `stops.update` result, against 5 for other orders.
  - **Nothing is placed until the cancel reads `CANCELLED`.** A cancel that isn't
    confirmed, or a stop that reads `FILLED`, is reported and nothing is placed: two
    sell orders on the same shares, or a stop on shares already sold, are worse
    than a stop left at its old price.
  - **When the read-back fails, nothing is cancelled.** The stop may well have moved.
  - **The new client id stays off `OrderOutcome`** (`SettledStop.recreated`),
    because `handleMessage` spreads the outcome into the published op log.
  - **The new stop's client id is seeded from the old one** (`restop:<old id>`), so
    a redelivered op finds it through `placeOnce` rather than placing two.
  - Nothing is known about *why* Webull drops a change. The dropped and applied
    stops looked identical in every field the API returns (same status, `CORE`,
    `GTC`), with no pattern in symbol, account or direction. Today's early close
    turned out to be a red herring: the user sees the same refusals in the app at
    any hour.
- **Suggested stops are rounded down to the nickel** (`stopFloor`, the user's
  rule, 2026-11-05), inside `trailFor`, so every suggestion on the page agrees.
  It floors with an epsilon rather than rounding to cents first: 3.349 is 3.30,
  and 1.15 / 0.05 = 22.999… must not become 1.10.
- **The ticket's marketable limit is only set from a regular-session quote,**
  and never over a limit typed in the ticket or carried from the Add a lot form
  (`priceTyped`). Don't extend it to pre/post: that is when the quote lies (see
  "Outside the regular session" below).

## Node 26, and no dotenv

Since 2026-10-25 the CLI and image run Node 26 (`engines`, `.node-version`,
`docker/Dockerfile`), and `.env` is loaded by `src/env.ts` with Node's own
`process.loadEnvFile`, not the dotenv package. Same rules: an already-set
variable wins, and the parse matched dotenv's on every real .env here. Keep
`import "./env.js"` the first import in cli.ts, so later modules see the
settings when they load.

The ops Lambda stays on `nodejs24.x` until Lambda's Node 26 runtime leaves
public preview (targeted for November 2026); move it then, in
`infra/cloudformation.yaml`, and redeploy the stack.

## Webull's API (`src/providers/webull.ts`, `holdings sync`)

Added 2026-10-25, phases 1 and 2 of `docs/WEBULL_SYNC_PLAN.md`, before there
was an API key: the plan's "Assumptions to check" lists what no real response
has confirmed yet.

- **The four `holding.*` op types need the stack redeployed.** They are in the
  Lambda's inline `TARGET_KEY`, and a stack that predates them answers the
  page's Adopt, Link, Ignore and Unlink with "Unknown op type".
- **A webull holding's lots belong to the sync.** `src/ops/holdings.ts` refuses
  hand edits of them (`isWebullHolding`), and the page hides Edit and Sell. Don't
  add a path that writes them except through `applySyncPlan` and the
  `holding.*` ops.
- **Orders are booked by id with their share count (`Holding.booked`), not by a
  time cutoff.** Webull's history can lag, so an order can appear dated before
  the last run. `linkedAt` only excludes fills that predate Adopt or Link.
- **Order history is selected by placement time, not by last change.** The
  incremental read (`nextReadStart` in `src/holdings/webullOrders.ts`) goes back
  3 days, which never re-reads a GTC stop placed earlier that fills today: it sat
  `SUBMITTED` in the cache, and on 2026-10-27 nine stopped-out positions were
  flagged "no fills to explain it" instead of recorded as sales. The read now
  reaches back to the oldest cached order still working. `--full-history` is the
  manual repair.
- **Positions are read before order history, and fills after `positionsAt` wait
  a run.** The other way round, a fill landing between the two reads was in the
  positions but in no booked order, and the adopt's `linkedAt` predated it, so the
  next sync counted it again (PNR, 2026-10-27: 6 held, "make 12", flagged). The
  plan only judges fills the positions could reflect, and `readAt` is the
  earliest account's `positionsAt`, since adopt and link date from it.
- **`applySyncPlan` applies each holding's changes on a copy** and keeps them
  only if every one succeeds, so a sale the store refuses leaves that holding
  untouched and becomes a flag. It uses `sellFromStore`, the in-memory core of
  `sellShares`, so a sync is one save.
- **The Webull state rides in the vault, and some of its keys are in
  `VOLATILE_KEYS`** (`readAt`, `lastPrice`, `cashEquivalents`,
  `cashEquivalentPrice`, `total`), or every run would publish. `total` is
  generic; if another document field is ever named that, it goes volatile too.

- **Two signature schemes exist; use the documented one.** Webull's docs
  (authentication/signature.md) sign with HMAC-SHA1 over an MD5 body hash, and
  give a worked example that `tests/webull.test.ts` reproduces. Their Python
  SDK quietly signs with HMAC-SHA256 over a SHA-256 body hash, and says so in
  `x-signature-algorithm`, so the server presumably honors that header. Only
  the documented scheme has a test vector, so don't "match the SDK". If the
  first real call gets a 401 for its signature, that is the place to look.
- **`x-timestamp` has no milliseconds** (`2026-10-25T14:00:00Z`), and the
  signed string is percent-encoded like Python's `quote(safe="")`, which also
  encodes `!'()*`. `encodeURIComponent` alone doesn't.
- **Every number arrives as a string**, and a zero `filled_price` means
  nothing filled. The normalizers parse once; nothing downstream should see
  Webull's raw fields.
- **Account ids live in `.env` (`WEBULL_ACCOUNTS`), not
  `analysis.config.json`**, which is committed. The labels are the ones lots
  already carry (`margin`, `roth`).
- **One 401 is not a dead token** (2026-12-22). A single 401 at 05:15 used to mark
  the token `INVALID` in its file, and every later call stopped at that mark without
  asking Webull, so the sync and all orders were down until a manual `webull-login`,
  which got the same token back as good. `afterUnauthorized` now retries reads over
  `AUTH_RETRY_WAITS_MS`, then believes only `/auth/tokens/check`; `activeToken` asks
  it again about a token already marked dead. Don't retry a POST there: it may be
  an order. Don't restamp `WebullState.problem.at` either: it is the first failure's
  time, and moving it would publish on every run.
- **There is no read-only key.** The same key and token can trade. Keep the
  client's methods to what the current phase needs.
- **Unverified until the first real run** (no API key yet): that a position's
  `cost_price` is per share (the reference's example suggests so), and how
  Webull reports a Roth account's balance. Check both against the Webull app
  on the first `holdings sync --dry-run`.

## Webull's holdings export has a wrong `Quantity` column

Webull does not officially support this export and the 2026-09-11 files prove
it: two positions' `Quantity` disagreed with *both* `Market Value / Last Price`
and `Total Cost / Avg Cost`, which agreed with each other. `reconcileQuantity`
therefore derives the count from the cost columns and overrides `Quantity` only
when market value corroborates - one bad cell must not silently rewrite a
position. Do not "simplify" this back to reading `Quantity`.

Rounding is not an error: a 341-share position divides to 340.80 because
`Last Price` is rounded to the cent. The tolerance exists for that.

## The linter: `web/` for the basics, `src/` for the type-aware rules

`eslint.config.js` lints `web/**/*.js` only. `npm test` runs it first, and
`npm run lint` runs it alone.

`src/` gets `recommendedTypeChecked`, which is the only thing eslint offers
there that `tsc --strict` does not. **Three rules are turned down**, each
measured rather than guessed, and each because it fires on a deliberate idiom:

- `no-unused-vars` is configured with `ignoreRestSiblings` and `^_` patterns.
  Destructuring to *omit* keys is how several rows are built, and the discards
  are underscore-prefixed.
- `require-await` is off. An async method implementing an async interface
  (`Notifier.notify`, `MarketData.getQuotes`, `BaselineResolver`) needs no
  await of its own.
- `restrict-template-expressions` allows numbers. `${price}` and `${count}`
  are most of the strings in this codebase.

Everything else it found was real and was fixed rather than suppressed, so it
sits at zero: seven `${err}` interpolations of a caught `unknown` (which print
"[object Object]" for anything thrown that isn't an Error — hence
`src/errorText.ts`), two `new Array(n).fill(null)` widening to `any[]`, an
unchecked `any` from csv-parse, a redundant non-null assertion in
`SchwabAuth.getAccessToken`, and an untyped `JSON.stringify` replacer leaking
`any` out of `stableHash`.

`tests/` and `playwright/` are deliberately **not** linted: they are exercised
by being run.

A caution that survived the measurement. This file documents a dozen patterns
that look wrong and are load-bearing — the real-path compare in
`entrypoint.ts`, `isExpiredRefreshToken` regexing a whole body, `requiredVolume`
returning null rather than 0, the doubled `theme`/`colorTheme` key. **No lint
rule flags any of them**, so the linter is not the risk there; a careless
human refactor is. Don't let a clean lint run stand in for reading this file.

`web/app.js` is the opposite case: ~2,600 lines of plain JS served with no
bundler, so until 2026-09-21 nothing checked it at all. Two bugs in one sitting
made the case, both caught only by a full browser-test run: a `const lot`
shadowing the `lot` parameter of the function it sat in, so every "did this
change?" comparison compared the new values against themselves; and a helper
called before it had actually been written to the file. `no-shadow` and
`no-undef` catch both in milliseconds. Turning it on immediately found two more
shadows of the module-level `shares` formatter, since renamed `sharesText`.

Correctness rules only, no stylistic ones. `no-return-assign` is off because
`return (error.textContent = "...")` is the form every form handler uses.

## Tests were not typechecked until 2026-09-12

`tsconfig.json` has `"include": ["src/**/*.ts"]`, so `tsc -p tsconfig.json`
never saw `tests/`, and vitest transpiles without checking types. Several test
fixtures had silently rotted out of sync with the models. `tsconfig.test.json`
covers both, `npm run typecheck` runs it, and `npm test` runs it before vitest.
If you add a field to an Alert/RevisitEntry/Lot, `npm test` will now tell you
which fixtures need it.

## `holdings cover` takes the higher of price and basis

`coverLevel` is 10% above the *higher* of the current price and the blended
basis (the user's call, 2026-09-16; it was price-only before, and the git
history and this file both used to say basis must never come back).

Above basis, price is the higher reference, so this behaves exactly as the
price-only rule did. Under water it anchors to basis, which is what the user
wants to hear about: clearing cost, not a 10% bounce off a low. The known cost
is a deep loser — at 69% down the level is more than triple the price, so the
alert is effectively silent. It only ever applies to a position with **no live
alert**, which normally means a fresh buy where the two references are close.

`holdings cover` runs in the scheduled script (after `ops pull`, before
`alert check`), so a lot added from the dashboard, a CSV import, or the CLI is
covered the same way within one cycle. It exits before fetching a single quote
when every held symbol already has an alert, so a quiet run costs nothing.

Round *before* comparing any level against a live price. `100 * 1.1` is
`110.00000000000001`, which beats a price of `110` on a raw comparison but
rounds straight back onto it — producing an alert at exactly the live price,
which has no side to fire on and `addAlert` rejects.

## A new lot moves the price alert, but only through `holdings cover`

Since 2026-11-04 every lot bought (`lot.add`, `holdings add-lot`, a Webull sync buy)
sets the symbol's static alert to 10% above the lot's price, removing any volume
condition, or adds one (src/holdings/purchaseAlert.ts, docs/HOLDINGS.md). Things that
look simplifiable and aren't:

- **The lot only records a `pendingPurchase`; `holdings cover` moves the alert.**
  Don't move the alert inline in the `lot.add` handler. It needs a quote after
  `addLot` has written the lot, and a throw there (or `schwabAuth`'s `process.exit`
  with no credentials) stops the drain before the result is logged, so the retry
  adds the lot twice. The sync runs with the login expired, too, and never sees a
  booked buy again.
- **Recorded in `addLot` and on the sync's trial store**, so every manual path gets
  it and a holding the store refuses part-way records nothing. Link and
  `holdings import` deliberately record nothing: they aren't purchases.
- **Adopt records the fills from the last 7 days** (`ADOPT_PURCHASE_DAYS`,
  2026-11-05). It used to record nothing, which missed the commonest buy of all: a
  symbol not already held, bought in the Webull app, reaches the record *only*
  through Adopt (the sync books buys on webull holdings, never on unmatched
  positions). CHTR's buy moved no alert that way. Older fills and the
  average-cost fallback lot (dated today whatever its age) still record nothing.
- **The `lot.add` message says the alert moves "later in this check" with no "10%"**:
  holdings messages are public and must carry no digit.
- **Rejections settle; quote failures wait.** A level equal to the live price fails
  the same way every run.

## Things that exist once, and the reason each one has to

A consolidation pass on 2026-09-21 collapsed several copies. If you find
yourself about to write a second one, these are the reasons not to:

- **`src/round.ts`** is the only rounding for prices and levels. `symbolView.ts`
  used `Number(n.toFixed(2))`, which disagrees with `Math.round(n * 100) / 100`
  on binary edges — and rounding is load-bearing here (see `holdings cover`
  below: round *before* comparing a level against a live price).
- **`tradingViewUrl`** is the only chart-link builder. `engine.ts`,
  `alerts/report.ts` and `holdings/report.ts` each had a private `chartUrl`
  that skipped the exchange prefix *and* the URL encoding, so `BRK/B` came out
  broken and `PPL` opened Pakistan Petroleum. They now pass `null` for the
  exchange, which is the link they always built, only encoded. They take a real
  `exchanges` map since 2026-09-21 — see the TradingView section.
- **`heldSymbolsOf`** (`src/holdings/models.ts`) decides `heldPosition` for
  trigger rows, alert rows and `revisit relevel`. The `held` tag must read the
  same on every view and nothing else ties those three together.
- **`schwabCredentials` / `schwabAuth` / `schwabProvider`** (`cli.ts`) resolve
  the app key once. There were five copies and *three* different "missing
  credentials" messages, so the advice you got depended on which command you
  ran. Two callers deliberately do not exit: `schwabLoginBlocker` returns null
  (no Schwab configured is not a failure for removes and dismisses), and
  `getMarketHoursCached` throws (its caller catches, so `alert check` carries
  on without a session).
- **`guardedAlert`** (`src/ops/apply.ts`) is the by-id-only + `expect.condition`
  check for every op that changes an existing alert. It was copied between
  `applyEdit` and `applyRemove`; a third guarded op type would have been a
  third copy, and a fix to one silently not applied to the other.
- **`sideOf` / `otherSide`** live in `alerts/reversion.ts` rather than
  `narrative.ts`, so the CLI can use them without depending on the narrative
  module.
- **`tests/lambdaContract.test.ts`** reads `infra/cloudformation.yaml` and asserts its
  inline `TARGET_KEY` matches `OP_TYPES`. Nothing tied them before, and the
  e2e suite can't: `playwright/server.ts` fakes the Lambda and falls through to
  a generic success, so a new op type missing from the template passes every
  test and fails only after a deploy.
- **`web/app.js`'s `holdingFor`** is the single place the holdings privacy rule
  is applied on the page: `holdingRows()` is null on a public page, so every
  caller is absent there rather than each remembering to check.
- **`relevelEntry`** (`src/alerts/relevel.ts`) re-levels and re-scores one queue
  entry. `alert revisit relevel` repeats it over the queue; the dashboard's
  `revisit.relevel` op runs it for one row. Two copies would diverge on exactly
  the cases it exists to get right (an MA has no level to re-point, a downward
  fire would invert the alert) and nothing would catch it.
- **`applyRevisitLevel`** (`src/alerts/revisitStore.ts`) is `alert revisit
  apply`'s body, lifted out so `revisit.apply` runs it too. Every refusal is a
  returned reason, not `process.exit`. Extracting it turned up two bugs that
  had been unreachable by tests: re-applying a closed entry overwrote
  `appliedFrom`/`appliedTo`, and a message named `alert relevel`, which is not a
  command.
- **`coverCandidates`** (`src/holdings/cover.ts`) decides who gets a starting
  alert, for both the `holdings cover` sweep and the per-symbol
  `holdings.cover` op. Re-running it *is* that op's conflict guard.

Two that look like duplication and are not: the stop-price messages in the
add-lot form ("or empty for none") and in `stopsBlock` ("Enter a stop price
above 0") differ because the stop is optional in one and required in the
other; and `describeVolumeCondition` / `volumeConditionText` / `volumeText`
render a volume three ways because they are a contract string, a change
summary, and an observation respectively.

## Real financial data stays out of git

`.gitignore` covers `holdings.json`, `alerts.json`, `revisits.json`, and
`webull_*.csv`. The holdings tests run against anonymized fixtures in
`tests/fixtures/webull_*_sample.csv` that reproduce every structural quirk of
the real exports (bad quantity in both directions, rounding noise, a truncated
option symbol, one symbol in two accounts) without containing real positions.
The TradingView exports are trimmed rather than anonymized (they are watchlist
levels, not positions): `tests/fixtures/tradingview_*_sample.csv` are ~70 rows
verbatim from the real files, chosen to preserve every behaviour the seed tests
assert. The full exports and `alerts_in/` stay out of git; nothing depends on
them, and the old six-column schema is specimen'd by `tests/fixtures/sample_alerts.csv`.

## TradingView chart links need an exchange prefix

`chart/?symbol=PPL` opens whatever TradingView ranks first, and its symbol
search (checked 2026-09-13) puts Pakistan Petroleum (PSX) above PPL Corp
(NYSE). `src/tradingview.ts` prefixes the exchange from the FMP profile cache,
using uniquetrades-congress's mapping. FMP calls NYSE Arca ETFs (BIL, VFH, KRE)
`AMEX`, which is also TradingView's prefix for them, so that isn't a bug.

**Schwab's listing overrides the profile's exchange** (2026-12-18,
`src/profiles/listings.ts`). The profile cache never expires, so GM, HLT and LUMN
kept `NYSE` there after moving to Nasdaq, and their charts opened under the wrong
prefix. Every Schwab quote carries `reference.exchangeName` at no extra request;
`alert check` and `dashboard` record it in `.cache/profiles/_listings.json`, and
`knownExchanges` lays it over the profiles. Schwab says "NYSE Arca" where FMP says
`AMEX`, which is why `mapExchange` checks `ARCA` before its NYSE branch. Use
`knownExchanges`, not `exchangesFromProfiles`, for any new chart link.

Profiles cached before 2026-09-13 have no `exchange` key. `profileNeedsFetch`
treats those as missing, so the next `profile fetch --all-known` refetches
them (a `null` exchange means FMP had none, and is not refetched). Until then
those links fall back to the bare symbol, and `dashboard` says how many.

**Every chart link now gets the prefix, not just the dashboard's.** Until
2026-09-21 `engine.ts` (notifications), `alerts/report.ts` and
`holdings/report.ts` each built the URL by hand and could not reach the profile
cache at all. They take an `exchanges` map now — `CheckOptions.exchanges` and a
third argument respectively — which `alert check` and `holdings check` build
with `exchangesFromProfiles(listCachedProfiles(opts.profileCacheDir))`. The map
is optional everywhere: a symbol that isn't in it gets the bare link, as before.

**A symbol new to the stores caches its profile as its op is applied.**
`ApplyContext.ensureProfile` (`src/ops/apply.ts`) is called with the symbol of
every op that lands, and `profileFiller` in `src/cli.ts` is what `ops pull` and
`ops apply` pass. That closes the gap where a symbol added from the dashboard
had no profile — and so a bare, possibly wrong chart link — until someone
remembered to run `profile fetch`. Four things hold it together:

- **It must never throw.** `applyOp` calls it *after* the result is logged and
  swallows everything. A chart link is cosmetic, the op is already applied and
  recorded, and an exception here would stop the drain (CLAUDE.md's rule: an
  exception is not a result) leaving a message that `applyOp` would only ever
  see again as a duplicate — applied, but reported as though it hadn't been.
- **No FMP key means no callback at all**, so `ops pull` gains no requirement.
  The drain still runs with no FMP configured, exactly as before.
- **It spends the same `DailyBudget`** as `profile fetch` (`_budget.json` in the
  profile cache dir), so a burst of adds can't quietly eat the 250/day free
  tier. Out of budget, it says so and leaves the bare link.
- **It runs for every op type, not just adds.** The cache check makes a repeat
  free, and a symbol already in the stores without a profile gets filled in by
  whatever op next touches it — which is the cheap way to drain the backlog of
  profiles cached before the `exchange` key existed.

## Ticker symbols in these exports are not all US listings

`PPL` appears at both `37.14` and `231.55`, and the `231.55` one fired at
03:31 and on a Sunday at 22:51 — it is a foreign listing sharing the
ticker. `ENS` likewise appears at `19.78` and `200.91`. Anything that
groups by bare symbol (the alert engine's symbol+side uniqueness rule, the
profile cache) will silently merge two different instruments. `LKFT` also
has `GLPG Crossing 35.19` as its description — a post-rename row where the
`Symbol` and `Description` disagree.

## The dashboard's TradingView chart panel: studies_overrides is a dead end, use indicators with the right defaults instead

`web/app.js`'s `openChart`/`chartEmbedUrl` load a chart in an iframe pointed
at `https://s.tradingview.com/embed-widget/advanced-chart/#<json>` — the
current URL scheme TradingView's own `embed-widget-advanced-chart.js` builds
(confirmed by reading that script directly: it JSON-stringifies its settings
into the URL hash, not query params). It's the free, unauthenticated,
cross-origin widget — no postMessage API, so the panel can only choose what
`src` to load; it never hears about symbol, timeframe, or indicator changes
made inside it.

`symbol`, `interval`, `autosize`, `hide_side_toolbar`, and
`allow_symbol_change` all work reliably in that hash JSON (verified with
Playwright against the live page, screenshotting the actual rendered iframe,
not just checking the `src` we built). **`studies_overrides` does not.** Every config that included it
rendered as if the hash were empty entirely — light theme, no indicators,
none of the other settings applied either — and on one run the *same* config
without any override-shaped key failed the same way once too. That
inconsistency means it isn't a key-naming problem to chase: this is
flakiness in an undocumented endpoint, not a spec to satisfy. Don't spend
more time on `studies_overrides` here.

The `studies` array itself (no overrides) renders reliably — the fix was
picking a study whose own defaults are already what's wanted, not fighting
to override one. `"STD;MA%Ribbon"` ("Moving Average Ribbon") plots four SMAs
and ships with exactly 20/50/100/200 as its out-of-the-box lengths, so it's
preset in `chartEmbedUrl` with nothing else needed. That id is a Pine
standard-library id, not the legacy `NAME@tv-basicstudies` family (e.g.
`MASimple@tv-basicstudies`) documented elsewhere — found by driving the
chart's own Indicators search in Playwright and reading the real id off the
`create_study` WebSocket frame it sent, not by guessing from tutorials.
If another indicator needs preloading, that's the fastest way to get its
real id and confirm its actual default inputs — searching TradingView's own
docs/tutorials for `tv-basicstudies` names turns up stale or wrong answers.

**The theme goes out under both `theme` and `colorTheme`, and must stay that
way.** `colorTheme` alone was verified rendering dark when the panel landed,
then silently stopped being honored (reported 2026-09-17: charts opened light
while `symbol`, `interval`, the ribbon, and the hidden side toolbar all still
applied — so the hash was still being read and only that one key was being
dropped). `colorTheme` is the key TradingView's *other* embed widgets take
(ticker tape, mini chart, symbol overview); `theme` is the advanced chart's
own, which is likely why `colorTheme` only ever worked here incidentally.
Both parse, so `chartEmbedUrl` sends both and lets whichever the endpoint
currently honors win. Don't collapse them back to one key to tidy up.

Note what that episode says about the whole endpoint: a key that a
screenshot proved working can stop working later with no warning and no
error, while every other key keeps applying. Treat "verified live" here as
true on the day it was checked, not as a standing guarantee — and when a
setting goes wrong, first establish whether the *whole* hash is being ignored
(the `studies_overrides` failure above: light theme **and** no indicators
**and** no other settings) or just one key, because those have opposite
fixes.

Verifying this kind of thing needs an actual browser: `node --check` and
`curl` can confirm markup exists and endpoints return 200, but they can't
tell you a `hidden` attribute isn't visually hidden, that a config key
silently no-ops, or what an indicator's real id and defaults are. Use
Playwright (`playwright/server.ts` builds a fixture server from the real
document builders; `npm run test:ui` runs the suite) — it's already wired up
and can screenshot into cross-origin iframe content, and capture the
WebSocket frames such a page sends, neither of which our own page's JS can
ever read.

One catch: a Claude Code **web/cloud** session can't do that verification at
all — the agent proxy denies `*.tradingview.com` (and the published site),
so the iframe never loads there and only the `src` we build can be checked.
The theme fix above was made from a symptom report under exactly that
limitation. Anything about what the widget actually *renders* has to be
checked from a machine with real network access.

## Production runs in Docker on nuc1 (since 2026-09-28), not on Windows

LAN addresses and hostnames were taken out of tracked files on 2026-10-25 (the
repo is public; they remain in older history). Don't add them back: they live in
the gitignored `docker/.env` and `CLAUDE.local.md`.

The scheduler is the container `equity-watch-equity-watch-1` on nuc1
(`DOCKER_HOST=ssh://core@<nuc1>`; the address is in the gitignored `CLAUDE.local.md`), state in `~/equity-watch/` there
(bind mount, no named volumes; `docker/README.md`). The Windows task
`equity-watch check` is **disabled**, and the Windows checkout's state files are
a stale snapshot from the cutover. Don't re-enable the task without stopping the
container: two schedulers on two copies of `alerts.json` re-fire each other's alerts.

- **Shipping code is now**: push, then `docker compose -f docker/docker-compose.yaml up -d --build`
  with `DOCKER_HOST` set. The image builds `dist/` itself, so the "nothing
  rebuilds `dist/`" trap above does not apply to it. A `web/`-only change still
  waits for the next publish. **`check-and-publish.sh` does not force one**: it
  runs `--skip-unchanged`, which hashes the documents and not `web/`, so inside
  the max-stale window it reports "Skipped publish: unchanged" (found 2026-10-08).
  Force it with `docker compose -f docker/docker-compose.yaml exec -u node
  equity-watch sh -c 'cd "${EQUITY_WATCH_STATE_DIR:-/data}" && node /app/dist/cli.js
  dashboard --site site --publish --quiet'`. The `cd` matters: from `/app` the
  `site` directory can't be created (EACCES).
- **nuc1 has its own `analysis.config.json`, in `STATE_DIR`, and it does not
  follow the repo's.** The container runs from `/data`, so the committed root file
  never reaches it. Found 2026-10-26: nuc1's had `ignoreSymbols` but no
  `cashEquivalents`, so every account's BIL read as $0 and the order watcher would
  have refused Fund from BIL and Sell BIL to cover. A new config key has to be
  added there by hand.
- **`STATE_DIR` (in gitignored `docker/.env`) is required and has no default.**
  Starting the container against an empty directory publishes an empty dashboard
  over the live one. Put state there first.
- **The weekly Schwab login** is `docker compose -f docker/docker-compose.yaml run --rm cli schwab-login`
  (needs a TTY; paste-back flow, no browser in the container).
- **The scheduler is supercronic** running `docker/crontab` (since 2026-09-28; it was
  a sleep loop, `run-loop.sh`). The crontab's `*/15` is the only cadence knob;
  `CHECK_INTERVAL_MINUTES` no longer exists, and `healthcheck.sh` hardcodes the
  50-minute allowance that assumes it. `run-check.sh` (not the crontab) owns the
  heartbeat and `HEALTHCHECK_URL` ping. Unlike the loop, nothing runs at container
  start: the first run is the next quarter hour.
- **The `mcp` service is a second container from the same image** (2026-09-30),
  behind the `mcp` compose profile (`COMPOSE_PROFILES=mcp` in `docker/.env`), on
  the `app-network` macvlan at `MCP_IPV4` (set in `docker/.env`; compose has no default). It overrides the image's
  healthcheck, which watches scheduled runs and would mark it unhealthy. Its
  `--pending-file` must point into `/data`: the default sits beside `dist/`,
  which the `node` user can't write.
- `check-and-publish.sh` passes no `--next-check`, unlike the `.ps1`; the page
  uses the measured cadence instead.

## The queue's order is the queue rules, not the stored `priority`

`src/alerts/queueRules.ts` (2026-10-23, docs/ALERTS.md "What is in the queue"). Before
it, `priority` was set only by `relevel`, which the schedule never runs, so every row
tied and the queue was oldest-first. Things that look simplifiable and aren't:

- **The rank is computed at build time** (`queueRank`), from recorded facts and the
  trading-day clock, never a live price, so a row's `priority`/`why` change on an event
  or a day boundary and the fingerprint stays quiet between. Don't store it, and don't
  feed a live percent into `why`. `RevisitEntry.priority` is now relevel's breakout
  score, shown in details only.
- **The rules run in `alert check`, on `regularPrices` only.** Outside the regular
  session the quote is a hint (the extended-hours section below).
- **A drift is a revisit entry with `reason: "drift"`, not a fire.** `latestFireOf` and
  `foldLegacyRevisits` skip it (or it would swallow follow-ups), `triggersInWindow`
  and stories leave it out, and `isFire` is the test. Any new reader of the queue that
  means "fires" must filter on it.
- **A drift is measured in ATRs and skips held symbols** (2026-12-18, the user's
  ask: percent misjudged a $1 ticker against a $300 stock, and 21 quiet days raised
  a broad drop weeks late). `alert check` refreshes `.cache/atr.json`
  (`src/alerts/symbolAtr.ts`, 60 symbols a run) *before* the rules run, and the
  rules fall back to `driftPct` only for a symbol with no ATR. `dashboard` and
  `alert revisit rules` only read the file; neither fetches. Held symbols are left
  out because their level comes from the purchase (`holdings cover`), and the user
  doesn't reset those after a drop. `RevisitEntry.drift.atrs` is recorded once, like
  `pct`, so the `why` that quotes it stays fingerprint-safe.
- **A drift raised without an ATR gets its proposal later, in `applyQueueRules`**
  (2026-12-22). An open drift blocks a new one, so 15 raised while the ATR cache was
  still filling sat with no level, and the page's **Apply all** button, which counts
  only rows with a proposal, never showed. It is filled once and never refreshed, or
  the changing level would publish on every check.
- **Past `followAtr` (4) a level moves on its own** (`src/alerts/follow.ts`,
  2026-12-18, the user's ask), between the drift threshold (3) and it a drift row
  proposes and waits. It runs in `alert check` *before* the queue rules, so a moved
  alert isn't also raised as a drift, and on `regularPrices` only. It never cancels a
  rival alert (an edit from the page would) and never moves a held symbol. Each move,
  and each alert `holdings cover` moves or adds, is appended to `auto.log.jsonl`
  (`autoLog.ts`) for the page's Log view; its text is published, so it names levels
  and never a purchase price.
- **The Log view reads `log.json`, written with the site** (`writeSite`'s last
  argument, the last 30 days of `auto.log.jsonl`). It is in the fingerprint only when
  non-empty, so a site with no automatic changes hashes as it did before the Log
  existed and the deploy didn't force a publish. The page re-reads it on every poll
  (it is small) for the rail's count of today's changes, and treats a 404 as an empty
  log, since a site published before it has none. `list_auto_changes` is its tool.
- **A dismissal is a wait, never an end** (the user's rule, 2026-10-23: alerts are
  never disarmed). Absent `snoozeDays` (every dismissal before that date) waits the
  default; there is no "never" in the validator, page or tools. Only `null` settles
  one: `closeRevisitsForSymbol` sets it when the symbol is acted on, and a fire sets
  it on the drift it closes. Old counter-direction entries the direction migration
  dismissed stay down because `watchesDirection` must hold.
- **`alert revisit rules` judges on `Quote.regularPrice`** (Schwab's
  `regular.regularMarketLastPrice`), so it can run outside the session. Don't make
  `alert check` use it instead of the session gate without asking: the user chose
  market hours for the scheduled run.
- **A stop-out is a third non-fire, `reason: "stopped"`** (2026-10-27,
  `src/alerts/stopOuts.ts`). `isFire` already excludes it, but code that tests
  `!isFire(e)` to mean "a drift" doesn't: the queue rules skip stopped entries
  outright, and the drift dedupe tests `reason === "drift"`. **Its `triggerPrice`
  is the sale price and must never publish**: `publicPrice` in `dashboard.ts`
  nulls it on both row types and `sinceTrigger` is null, because a fill price with
  its time gives the stop away. The unlocked page reads the numbers from the
  vault's `stopSales` by `saleId`. The MCP queue tool deliberately shows none
  (holdings stay behind `holdingsShared`).
- **`recentTriggers` caps only closed entries.** Every open one must be there: each
  queue row's drawer looks itself up in that list (a 120-fire day pushed IBM's open
  entry past a flat cap of 100, and its drawer said "Trigger not found").
