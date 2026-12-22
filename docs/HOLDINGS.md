# Holdings

Reference for `src/holdings/`. See the [README](../README.md) for where this fits.

A separate, related subsystem that tracks actual positions — share count, cost
basis, and stops — entered manually and stored in `holdings.json` (gitignored, same
treatment as `alerts.json`). There is no Schwab Accounts API involved; that is a
different, unregistered product from the Market Data access this tool uses.

```bash
node dist/cli.js holdings import --csv roth=webull_roth.csv --csv margin=webull_margin.csv [--dry-run]
node dist/cli.js holdings add-lot --symbol AAPL --count 100 --basis 150 [--date 2026-01-15]
node dist/cli.js holdings list [--symbol AAPL]
node dist/cli.js holdings stop add --symbol AAPL --price 140 [--count 50]
node dist/cli.js holdings stop list
node dist/cli.js holdings stop remove <id>
node dist/cli.js holdings cover [--dry-run]
node dist/cli.js holdings check
```

Multiple purchase lots per symbol blend into one weighted-average basis for
alerting (individual lots are still kept for history and for "days since last
purchase"). Lots carry an optional `account` label, and `computeBasis` deliberately
still blends across accounts — "am I up 10% on BIL" is a question about the
position, not about where it is custodied.

A stop's `--count` defaults to `null`, meaning "whatever I currently hold" —
resolved dynamically each time rather than frozen at creation, so it still reads as
"all of it" after a later purchase. **Stops are record-keeping and context only**;
there is no live "price crossed the stop" alert yet, though it would reuse the
existing static-alert engine if added.

## New lots move the price alert

Every new lot sets the symbol's price alert to **10% above what the lot cost**
(2026-11-04), whichever way it arrives: **Add a lot** on the dashboard (the
`lot.add` op), `holdings add-lot`, or a buy the Webull sync books.

- **A live price-level (static) alert on the symbol is moved in place**, keeping
  its id and history: level to lot price × 1.1, watching upward, and **any volume
  condition removed**. With several, the one watching up (or either way) nearest
  the new level is moved; a down-watching alert is moved only when it is the only
  one. The others stay.
- **No price-level alert** (none at all, or only trailing, volume-only or
  moving-average alerts): a new one is added at that level, and the others are left
  as they are.
- **The newest lot wins.** Several buys before the next check move the alert once,
  to 10% above the latest. A backdated lot entered after a newer one changes nothing.
- It uses the one-alert-per-symbol+side rule like any automatic change
  ("keep-closest", docs/ALERTS.md), so a trailing alert nearer the price on the same
  side refuses the new level; the check output says so.
- Symbols in `ignoreSymbols` (BIL) are skipped. A lot already sold off by the time
  it runs is skipped too.
- **Adopting** a Webull position counts the fills from the last 7 days as
  purchases (2026-11-05): a symbol bought in the Webull app that the record didn't
  hold arrives only through Adopt, so this is how its buy moves the alert. Older
  fills, and the one lot at Webull's average cost that Adopt falls back to, are
  history and move nothing. **Linking** moves nothing, nor does `holdings import`.
- **The move closes the symbol's open revisit entries** (2026-11-05), like the same
  edit or add from the page, so `holdings cover` takes a `--revisits-file`. The buy
  has usually closed them already; see
  [ALERTS.md](ALERTS.md#editing-and-removing) for what the story says.

Nothing changes in `alerts.json` when the lot arrives. The lot records a pending
purchase in `holdings.json` (`pendingPurchases`), and `holdings cover` applies it
first, before covering anything still without an alert. The scheduled check runs
`ops pull`, then `holdings sync`, then `holdings cover`, so the alert moves in the
same check that adds the lot. Waiting is deliberate. Moving a level needs a live
quote, and a quote that failed after the lot was written would stop the drain before
its result was logged; the retry would add the lot twice. And `holdings sync` runs
even with the Schwab login expired, so a buy it books waits out the login instead of
being lost. A failed or missing quote leaves the purchase for the next run; an
engine refusal (the level equals the live price, a nearer alert holds that side)
settles it.

The level goes into the public alert book, so it shows what the lot cost
(docs/ARCHITECTURE.md).

## Covering positions that have no alert

`holdings cover` creates a starting alert for every held position that doesn't
already have a live one, at **10% above the current price or the blended basis,
whichever is higher**:

```
  DEEPL  basis   4.45 · price   1.38 (-69.0% vs basis) → alert   4.90
  FLATA  basis 379.14 · price 365.25 ( -3.7% vs basis) → alert 417.05
  BIGWIN basis  12.97 · price  17.30 (+33.4% vs basis) → alert  19.03
```

Taking the higher of the two matters in both directions. **Above basis**, price is
the higher reference, so this behaves exactly as a price-only rule would and
nothing fires instantly. **Under water**, it anchors to basis, which is the thing
worth hearing about — clearing cost, not a 10% bounce off a low.

The cost is real on a deep loser: at 69% down, basis+10% is more than triple the
price, so the alert is effectively silent. That only applies to a position with *no
alert at all*, which in practice means a fresh buy where the two references are
close. Watch for it if an old, beaten-down position ever loses its alert.

Not volatility-scaled: a flat 10% is the whole rule. The level also always lands
clear of the live price, which matters because an alert *at* the live price has no
side to fire on and is rejected.

This runs in the scheduled script (after `ops pull`, before `alert check`), so a
position from a CSV import is covered within one cycle. A lot added from the
dashboard, the CLI or the Webull sync sets its own level first (the section above),
so the sweep only reaches a position that has no lot newer than its last alert. It exits before fetching a single quote when every held symbol already
has an alert, so a quiet run costs nothing. Run it **after** `alert seed`, or every
position will look uncovered. Symbols in `ignoreSymbols` are skipped.

A single position can also be covered from the browser dashboard — **Cover with an
alert** on a position that has none, which queues a `holdings.cover` op for that one
symbol. It runs the same selection rule, so it refuses a symbol that has since
gained a live alert (naming what it has) and one on the ignore list. Useful when you
don't want to wait for the next scheduled pass, or right after removing an alert.

Going the other way, an alert's details panel has **Add lot** (unlocked page only). It
opens Holdings in the same reused tab the `held` tag uses, at
`#/holdings/<symbol>/add-lot`, with the Add a lot form's symbol filled in, and its
account too when every existing lot of that symbol is in one account.

## Importing from Webull

`holdings import` reads Webull's holdings export, one `--csv account=path` per
account (`--replace` clears existing lots first instead of adding to them). Like
`alert seed`, it is hard-coded to that shape rather than being a general importer —
Webull does not officially support this export, and the 2026-09-11 files proved it:

- **`Quantity` is not trustworthy.** Two positions in the real export stated 3 and 9
  shares, while `Market Value / Last Price` *and* `Total Cost / Avg Cost`
  independently both said 5 and 6. The import derives the count from the cost columns
  (the pair that defines the basis every holdings alert is computed against), uses
  market value as a cross-check, and only overrides when both agree — one bad cell
  can't silently rewrite a position. Every override is reported.
- **Rounding is not an error.** A 341-share position computes to 340.80 from a
  cent-rounded Last Price; that is tolerated rather than flagged.
- **Options are skipped.** The export truncates the contract symbol (`DPRO $5...`),
  so it couldn't be reconstructed even if options were modelled.
- **The same symbol can appear in two accounts.** A cash-parking ETF held in both is
  the real case; each becomes its own lot tagged with its account, and the import
  warns that basis and alerts blend across them.
- **There is no purchase date.** `--purchase-date` backdates the lots; otherwise it
  defaults to today and the "stagnant" alert stays silent for 30 days. The import
  says so rather than leaving you to discover it.

## Syncing from Webull

`holdings sync` reads each mapped Webull account through Webull's API and keeps
the record in line with it, replacing `holdings import`
([WEBULL_SYNC_PLAN.md](WEBULL_SYNC_PLAN.md) has the design). The scheduled script
runs it every check, after `ops pull` and before `holdings cover`.

```bash
node dist/cli.js webull-login                  # once, then whenever the token dies
node dist/cli.js webull accounts               # the account ids, for WEBULL_ACCOUNTS
node dist/cli.js holdings sync --dry-run       # print what it would change; holdings.json untouched
node dist/cli.js holdings sync                 # apply it
node dist/cli.js holdings sync --full-history  # re-read every order, not just the last few days
```

**Setup**, in `.env`: `WEBULL_APP_KEY` (it starts with `us.`) and
`WEBULL_APP_SECRET` from an approved Webull API application, and `WEBULL_ACCOUNTS`, which maps the account labels lots
already carry to Webull account ids (`margin=<id>,roth=<id>`). Optionally
`WEBULL_LOW_CASH` (`margin=<dollars>,roth=<dollars>`), below. The ids and amounts
stay in `.env` because `analysis.config.json` is committed.
`WEBULL_ENVIRONMENT=sandbox` points everything at Webull's test environment, which
needs no token. Without the key, secret and accounts the sync says it isn't
configured and exits 0, so the scheduled run is unchanged.

**The token.** `webull-login` creates one, or gets the stored one back if
Webull still accepts it, in which case it finishes at once and asks for nothing.
Otherwise Webull sends a code. Entering it in the Webull app (Menu → Messages → OpenAPI
Notifications → Check Now) within 5 minutes activates it, and the command waits
for that. The token then lasts until 15 days pass with no call, and the scheduled
sync calls every 15 minutes. It lives beside the Schwab tokens in
`~/.equity_watch/` (`STATE_DIR/.equity_watch` in Docker). Run the login from the
container (`docker compose ... run --rm cli webull-login`), not the dev machine, so
there is one token: whether a new one ends the old one isn't documented. One
401 doesn't mean the token died. A read is tried four more times over about 40
seconds, and if all are refused Webull is asked whether the token is still good
(`/auth/tokens/check`). Only its own "no" marks the token dead. The sync then
records "Webull login needed", which the Holdings page shows along with when Webull
was last read. Each later run asks Webull about the token once more, so a wrong
mark clears itself. An order is never sent again after a 401.

### Who keeps a holding

A holding is one account's position in one symbol, because that is what Webull
reports. Each is either **manual** (the default, and every holding before the
sync) or **webull**:

- **A webull holding's lots and sales are written by the sync.** A buy becomes a
  lot at the order's average fill price, dated by its fill in New York time. A
  sale goes through the same code as the page's Sell, oldest lot first, and is
  marked stop-triggered when the order was a stop. The page shows its lots with a
  *Webull* tag and no Edit or Sell, and the worker refuses `lot.*` and
  `position.remove` ops that would touch them. A sale from the position names its
  account so it can't reach them. Stops are still entered by hand.
- **A manual holding is never rewritten.**

Each order is booked on its holding by id, with the shares booked, so an order
seen twice is booked once, an order that appears late in Webull's history is still
booked, and a partly filled order books its new shares on a later run. Fills are
applied only when they account exactly for the change in shares, and never sell
more than is held along the way. Anything else (a split, history that hasn't
caught up) is flagged on the page and nothing is applied to that holding.

A buy or sale the sync books closes the symbol's open revisit entries, the same as
adding or selling a lot from the page (2026-11-05): a trade made in the Webull app
is a decision about the symbol too. A stop filling is not, and closes nothing; it
queues its own stop-out entry instead. Neither does a stop the sync mirrors from the
app, since no stop change closes entries.

### Stops are Webull orders

For a webull holding, the stops are its open sell-stop orders at Webull. Each
sync rewrites them, so a stop placed, moved or cancelled in the Webull app shows
here at the next sync (record-keeping stops on the symbol go, unless the symbol is
also held by hand in another account). They show as *Webull* tags, and the
record-keeping stop ops refuse them: `stop.add` on a symbol the sync keeps
entirely, and `stop.edit`/`stop.remove` on a mirrored stop.

Two more pills join the stop ones on a holdings row:

- **`stop short`**: the Webull stops cover fewer whole shares than are held
  there. A fractional remainder never counts, since a stop can't be placed for it.
- **`stop expires`**: a GTC stop placed more than 53 days ago. Webull ends GTC
  orders after about 60 days.

A sell stop that was open at the last sync and is gone without filling
(cancelled, or expired) is flagged on the Webull panel. One that filled is a sale,
which the sync records with `stopHit`. The dry run lists each account's open
orders, noting any without a client order id: equity-watch can't change those.

### Orders

equity-watch can send orders to Webull from the unlocked page: GTC sell stops,
limit buys and sells, changing and cancelling open orders, **Sell BIL to
cover** a margin debit, and **Move to BIL** for spare cash. It is off until switched on, and every order passes the
same checks on the machine before anything reaches Webull.

**Setup** (once):

1. Deploy the stack (`scripts/deploy-stack.sh`). It adds the orders queue; put its
   `OrdersQueueUrl` output in `.env` as `ORDERS_QUEUE_URL`.
2. `equity-watch orders totp-setup` shows a new authenticator secret as a QR
   code (and as text) for an authenticator app to scan; put it in `.env` as
   `ORDERS_TOTP_SECRET`. Run it in your own terminal: the secret is half of what
   places an order.
3. In `.env`: `WEBULL_ORDERS=on`, and if wanted `ORDERS_MAX_VALUE` (the largest
   buy, default $5,000; Move to BIL is exempt), `ORDERS_MAX_PER_DAY` (default 10) and `ORDERS_ACCOUNTS`
   (labels that may trade; default all mapped).
4. Start the watcher: `COMPOSE_PROFILES=orders` in `docker/.env` (with `mcp` if
   that's on too: `mcp,orders`), then `docker compose ... up -d`. Without Docker,
   `equity-watch orders watch`.

**What every order passes**, in order, refused at the first that fails:

1. `WEBULL_ORDERS=on`;
2. a valid 6-digit authenticator code, used once (the page asks for it on every
   order; the secret is only on the machine, so the ops token alone can't trade).
   After an order, every code field counts down, in its placeholder, to when the
   authenticator shows the next code, and the page refuses the spent code itself
   rather than queue an order the watcher would refuse;
3. an allowed account;
4. under `ORDERS_MAX_PER_DAY` orders today (stops and cancels don't count, so
   re-levelling every stop at the close is never refused);
5. arriving within two minutes of being queued: a late order is refused, never
   sent at a price nobody saw;
6. then the order's own rules, against a fresh read of the account (not the last
   sync's copy):
   - **Stops**: GTC sell `STOP_LOSS`, regular session, whole shares only, no more
     than the whole shares held less any other working sell, a stop under the last
     price. Only on a holding the sync keeps. Placing, moving and cancelling one
     works at any hour, weekends included (confirmed with Webull 2026-10-28); the
     stop itself only triggers in the regular session.
   - **Update stops** (the Webull panel's button, with a count, shown when there is
     something to move) lists every Webull stop whose 2 ATR trail differs from where
     it sits: its account and shares, the stop now, the new stop, the move, and the
     trail's arithmetic unrounded (`47.00 − 2 × 5.00 = 37.00 high close`). The new
     stop is that result rounded down to $0.05, and every row starts ticked. A stop
     can move **down** as well as up: the trail is measured from the high close since
     purchase, which only rises, so a trail under the stop means the ATR has grown,
     and the stop gives back to keep its two ATRs of room. Type over any new stop to
     set your own (the row says "edited", and Reset puts the trail back); a price at
     or over the market is flagged on its row and holds Send until fixed or unticked.
     The ticked rows go as one `stops.update` under **one code**. Plain stops only: a
     stop-limit or trailing stop is left to its own Move. Each change is judged as
     its own `stop.replace` would be (still open, still as the page showed it, under
     the last price), so one stale stop is refused alone and the rest still move; the
     result names each.
   - **A moved stop is read back before it counts as moved.** Webull sometimes
     accepts a change to a stop and doesn't apply it (its own app says "invalid
     parameter" for the same thing). After a Move or Update stops, each stop is read
     back for a few seconds. One still at its old price is cancelled and, once Webull
     confirms the cancel, placed again at the new price, as you would by hand; the
     result says which stops went that way. Nothing new is placed until the cancel is
     confirmed, a stop that fills meanwhile is reported rather than replaced, and if
     the new stop is refused the result says plainly that the position has no stop.
   - **Sells and buys**: limit orders only, never market; a limit more than 20%
     the wrong side of the last price is refused as a likely typo.
   - **Buys**: Webull previews the cost, which must be under `ORDERS_MAX_VALUE`
     and inside cash + BIL. Orders never borrow. When cash alone is short, **Fund
     from BIL** sells the difference first: in a margin account alongside the buy
     (both settle T+1), in the Roth before it, waiting up to three minutes for the
     sale to fill or cancelling it and buying nothing.
   - **A buy's stop goes out after the fill**, as its own GTC order: a sell stop
     can't cover shares not yet held, and separate orders don't depend on Webull's
     combo orders. The watcher checks pending buys every 30 seconds; when shares
     fill it places the stop for them, growing it as a partial fill completes. With
     **Apply it to the whole position** (offered when the account has exactly one
     Webull stop on the symbol that equity-watch can change), it instead moves that
     stop to the new price and grows it to every whole share held there; a
     fractional share can't be under a stop. A buy that ends unfilled sets nothing,
     and a stop the price has already fallen through is refused rather than placed.
     The results are in `orders.log.jsonl` (`stop.followup`); the stop shows on the
     position at the next sync.
   - **Buy at Webull** on the Add a lot form opens this ticket with the form's
     symbol, shares, price (as the limit), account and stop.
   - **The ticket's price**: opening it asks the order watcher for a fresh
     Schwab quote (a `quote.read` op, answered within seconds through
     `orders.json`), and shows the last trade, its time, and the bid and ask. In
     the regular session it sets the limit 0.5% through the last trade (over
     for a buy, under for a sell): a marketable limit, which fills like a market
     order but never far from the price shown. A limit typed in the ticket, or
     carried from the Add a lot form, is left alone. Outside the regular session
     the last trade may be stale or off-exchange, so the ticket says so and
     leaves the limit to you. **Chart** opens the TradingView chart inside the
     ticket. The Add a lot form has the same Chart and Get price, for the symbol
     typed. Get price needs orders on, since the watcher is what answers. A quote
     sends nothing to Webull, needs no code, and counts toward no limit. It waits
     behind any order ahead of it on the queue, so a Roth buy that is waiting
     for its BIL sale to fill can delay it.
   - **BIL is bought at the ask and sold at the bid**, read from Schwab when the
     order is sent: covering, funding a buy, and moving cash in. With no bid or
     ask (Schwab's login expired, or one more than 20% off the last price), the
     order is refused rather than priced another way.
   - **BIL trades in extended hours too** (2026-10-28): covering, moving cash in,
     and the Fund from BIL sale all go out with Webull's `ALL` session between
     04:00 and 09:30 and 16:00 and 20:00 New York, and `CORE` in the regular
     session. Outside 04:00-20:00 covering and moving cash in are refused. In
     extended hours a bid-ask spread wider than 0.25% of the price is refused,
     since the book thins there. Half days aren't known, so after a 13:00 close
     an order sent after 17:00 is refused or expires at Webull.
   - **Sell BIL to cover**: margin account, cash below zero, regular or extended
     hours, no BIL sale already working; sells `ceil(-cash / bid)` whole shares.
   - **Move to BIL**: shown beside an account's cash when the cash not already in
     buy orders buys a share at BIL's last price. With no BIL in the account, that price
     is the other account's, else a Schwab quote taken by the sync, else the last one
     stored. Regular or extended hours, no BIL buy
     already working; buys as many whole shares as that cash covers at the ask.
     `ORDERS_MAX_VALUE` does not apply: the cash is the limit.
   - **Change or cancel**: the order must still look as the page showed it.
     A sell stop mirrored onto a kept position is moved and cancelled from that
     position's Stops band, and is left out of the panel's open orders.

Each order's client id comes from its op id, and the watcher looks it up before
sending, so a redelivered op never places a second order. Results come back to
the page within seconds, sealed in `orders.json`; the local `orders.log.jsonl`
keeps every order sent and every refusal, with details. Agents (the MCP server,
WebMCP) have no order tools, on purpose.

**First use**: try one small order of each kind and watch it in the Webull app.
Built and tested against Webull's documented API before any real order was
sent; see the plan's assumptions.

### The Webull panel

The unlocked Holdings page has a **Webull** panel with what the last sync read,
per account:

- **Cash**: cash (negative in a margin account means borrowing), settled and
  unsettled cash, the value of `cashEquivalents` (BIL, in `analysis.config.json`),
  and cash + BIL, with a warning tag:
  - **low on cash**: cash + BIL is under `WEBULL_LOW_CASH` for the account.
  - **using margin**: cash is negative and BIL covers it. It says about how many
    whole BIL shares to sell.
  - **on margin**: cash + BIL is negative: borrowing BIL can't cover.

  A change into a warning is also printed in the run log once. equity-watch has no
  push channel, so the page and the log are where you see it.
- **Unmatched**: positions Webull holds and the record doesn't. **Adopt** writes
  the lots the sync proposed: from the order history's fills when they explain the
  whole position (real dates and prices), else one lot at Webull's average cost
  dated today, with the reason. **Ignore** stops offering one; it moves under
  *ignored*, with **Offer again**.
- **Entered by hand, and also at Webull**: manual holdings Webull also holds.
  **Link** makes one a webull holding and keeps its lots, dates and story. It is
  offered only when the shares agree (a basis within 0.1% of Webull's average cost
  agrees too; a basis difference alone is shown but doesn't block it).
- **Not brought in line**: the sync's flags.

An expanded position kept by the sync has **Unlink *account* from Webull**, which
makes it manual again (its lots stay).

All of it is shares and money, so it travels only in the encrypted vault. The
ops' published results name the symbol and account, never a count or price.

### The order history

Each account's orders are kept in `.cache/webull/orders-<label>.json`. The first
run reads all of Webull's history, back to 2018-05-21 (`--history-from` starts
later), one request every 1.25 s (Webull allows two every two seconds, counted
when they arrive, and an even two drew 429s), so it takes a few minutes. Later
runs, dry runs included, read from three days before the last one, or from the
placement of the oldest order the cache still holds as working, if that is earlier.
Webull selects history by when an order was placed, so without that a GTC stop
placed last week that filled today never came back, and the sync flagged the
vanished position instead of recording the sale (nine of them on 2026-10-27).
`--full-history` reads it all again. A 429 is retried after a wait.

Lots with no account label can't be matched to an account, and `--dry-run` lists
them. Give them one (`margin` or `roth`) before syncing.

## Basis-relative alerts

`holdings check` evaluates three conditions per position, each firing once on the
crossing (same semantics as static/trailing alerts — quiet until the state changes)
rather than repeating every check:

- **10% above basis** — consider adding more.
- **Stagnant** — 30+ days since the last purchase with under 2% profit. A fresh lot
  resets this immediately, since the day-count is always recomputed from the lots
  rather than tracked separately.
- **Every 3% of appreciation** — a suggestion to raise your stop. This one ratchets:
  it only fires on newly-reached territory, so a pullback into a band you've already
  been notified about doesn't re-fire.

Like `alert check`, this writes `reports/holdings_alerts_<timestamp>.csv` only when
something fires — a third distinct prefix alongside `breakout_report_*` and
`alert_triggers_*`. None of these three conditions need 5–15-minute resolution the
way trailing and volume alerts do, so a coarser cadence (daily) is reasonable, which
is why **it is not part of the scheduled run**.

The browser dashboard shows the first two as *state* on each holdings row
(`+10% over basis`, `stagnant`) without running this command at all: they are pure
functions of the position, so the page works them out from the decrypted rows. The
third is an event — it depends on which bands have already been reported, which is
recorded in `holdings.json` and never leaves the machine — so only this command can
tell you about it.

Each row also shows two volatility figures and flags its stop:

- **Beta** is Schwab's 5-year figure, from the same `.cache/beta/` the analysis uses
  (`dashboard` fetches it once for a newly held symbol). It is information only. Beta
  measures how much of a stock's movement tracks the market, not how much it moves,
  so it says little about where a stop belongs. A negative beta moves against the
  market; it doesn't move less.
- **ATR** is the 14-day average true range: the stock's typical daily swing,
  including overnight gaps, shown as a percent of the price (hover for dollars).
  It uses Wilder's smoothing, like charting tools do, over completed daily bars
  only. The first `dashboard` run of each trading day fetches one daily-bar
  request per held symbol; later runs that day read `.cache/bars/`.
- **`no stop`**: the position has none. Not shown for an ignored (cash-parking)
  position. Its title suggests one by the same trail as below (2 ATR under the high
  close since purchase, or under today's price when that is higher), or says the
  trail would already have exited when that stop would sit at or above the market.
- **`stop tight`** / **`stop loose`**: the nearest stop is off the **2 ATR** target
  (`STOP_ATR_MULTIPLE`) by more than **0.1 ATR** (`STOP_ATR_BAND`). Under 1.9 ATR it
  sits inside the stock's ordinary noise; over 2.1 ATR a reversal gives back more
  than it needs to. Between the two, no pill. The distance is measured the way a
  trailing (chandelier) stop is set: from the **highest close since the earliest
  lot's purchase date**, or today's price when that is higher. Measuring from the
  price alone would call a well-set stop tight after an ordinary pullback and
  suggest lowering it, which a trailing stop never does. Not from basis either:
  that is the initial stop, and on a winner it would hand back the gains. The
  title says which reference it used, how many ATRs of room the stop has, and
  where 2 ATR would put it, rounded **down to the nickel** stops are set on
  (3.32 → 3.30; 3.35 stays). Every suggested stop on the page is rounded the same
  way. With no ATR or no quote, neither pill is judged; a
  price at or under the stop is always `stop tight`. On a Webull stop, the flagged
  stop's Move field starts at that 2 ATR price instead of the stop's own.
- **`past trail`**: the price is already 2 ATR or more under its high close since
  purchase, so a 2 ATR trailing stop would have exited and the stop it implies sits
  at or above the market, where no sell stop can go. Shown instead of `stop
  loose`, because the question is whether to stay in, not where to move the stop.

## In the browser

With editing unlocked, `#/holdings` shows the same positions, lots and stops, and
can change them: add and edit lots, sell shares, add, edit and remove stops, and
cover a position that has no alert. Everything here is queued and applied by the
next scheduled `ops pull`, exactly like an alert edit.

### Selling

**Sell from position** (beside *Add to position*) or a lot's own **Sell** opens a
*Sell* band under the lots. It asks for:

- **Shares to sell.** Prefilled with everything in scope, so a full exit is
  one click. Any amount works, including part of a lot.
- **Price.** Left empty, the sale is recorded at the price the page shows for
  the position. The note under the band says how old that price is, because a
  quiet run can leave it half an hour stale. With no price on the page you have
  to type one.
- **Sold on.** Today unless you change it. A backdated sale is placed on its
  date in the story.
- **A stop triggered this sale** (unticked by default). Tick it when the broker
  sold you out at a stop, so the stop strategy can be judged later (below).
- **Take from** (only when there is more than one lot). *Oldest lots first* is
  the brokers' default (FIFO). The other choices are oldest first within one
  account (offered when the lots span accounts) or one specific lot. A sale
  happens in one account, so pick the account when you are selling part of a
  position held in two.

While the band is open, the lots table shows the result before you queue anything.
The table lists the newest purchase first, so an oldest-first sale fills from the bottom up.
A *Selling* column says what each lot gives up ("all 10", "2 of 5"), a bar under
each lot's share count fills by the fraction taken, and lots the sale doesn't
reach are dimmed. Under the fields is the realized result against those lots'
basis, and what is left ("Leaves 3 shares", or "Closes the AA position and
removes its stop").

Whole lots are removed, and a partly sold lot keeps its id, date and basis with
the shares that remain. Selling the last share closes the position, the same as
removing its last lot did. The sale (shares, price, date, and which lots at what
basis) is kept in `holdings.json` under `sales`, for later analysis. Like
everything in that file, it never leaves the machine except inside the vault,
where the symbol's story tells it: shares, price, and the result against what
they cost. The page doesn't list past sales.

**Stop-triggered sales.** A ticked sale carries `stopHit` in `holdings.json`:

```json
"stopHit": { "atr": 3.1, "stops": [{ "stopPrice": 46, "count": null, "createdAt": "..." }] }
```

`stops` is every stop the symbol had when it sold, copied by the worker because
selling the last share deletes them. A sale the Webull sync records adds the stop
order that filled when the record no longer has it, which happens when the sale
arrives a run or more after the fill. A stop sale also puts the symbol in the
revisit queue ([ALERTS.md](ALERTS.md#what-is-in-the-queue-and-in-what-order)). `atr` is the ATR(14) the page showed when
the sale was queued (`null` if it had none). A sale the Webull sync records
starts with `null`, since the sync applies sales with no market data; the same
`holdings sync` run then fills it, and any other stop sale still `null`, with
ATR(14) from the daily bars before the sale date. Without a Schwab login it
stays `null` and the next run tries again. Together with the sale's price and
lots that is enough to compute the stop's distance in ATRs, the slippage past
the stop, and the result against basis. The story tells a marked sale as the
stop's, with those numbers: "a stop sold your VYX position: 50 shares at 7.79, up
1.3% on what they cost. The stop was 7.80, 1.4% over cost; it filled 0.1% under
it." Of several stops, the one nearest the sale price is taken as the one that
filled. A sale without `stopHit` is *not marked*,
not known to be a discretionary exit; sales before 2026-10-08 can't be told.

**Remove without a sale** in the same band deletes the chosen lot, or the whole
position, with nothing recorded. Use it for a lot entered by mistake.

An expanded position ends with its **Story** band: the alerts on that symbol
woven together with your buys and sales, once it has one. The buys, sales and stop
sales are set in bold in the signal colour, so the trades stand out from the fires.

None of it is in the published document. The site has no login by default, so
`dashboard.json` carries no share count, basis, market value or stop; the page reads
them from `vault.json`, which is AES-256-GCM sealed under the ops token and
decrypted in the browser after unlocking. The one holdings fact allowed to travel in
the clear is *that* a symbol is held, which is what the `held` tag rides on. The
full model is in [ARCHITECTURE.md](ARCHITECTURE.md#holdings-are-encrypted-in-the-browser-not-hidden-by-the-page).
