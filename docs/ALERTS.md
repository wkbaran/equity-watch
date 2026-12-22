# Alerts and the revisit queue

The reference for `alerts.json` and `revisits.json`. For the loop these sit in, see
the [README](../README.md#how-it-works).

`alerts.json` (gitignored, one flat file) is the source of truth. This exists
partly because TradingView has no API to read your pending alerts back out, and a
flat local file does.

## The four kinds

**Static** — fire when price crosses a fixed level in the watched direction.
Upward crossings are the default:

```bash
node dist/cli.js alert add GMED 80.5                       # shorthand for --symbol GMED --level 80.5
node dist/cli.js alert add --symbol AAPL --level 150 --direction down
node dist/cli.js alert add --symbol AAPL --level 150 --direction either
```

**Trailing** — track the low (or high) since the alert was set, and fire when price
rises off that low (or falls off that high) by a percent or dollar amount. Like a
trailing stop, as a notification instead of a trade. You give only the direction
and the distance: the alert starts from the live price when it is added, and the
low moves down with each lower price a check sees.

```bash
node dist/cli.js alert add --symbol ADC --trail-percent 5 --direction up      # 5% off the low
node dist/cli.js alert add --symbol AAPL --trail-amount 2.50 --direction down # $2.50 off the high
```

Each check replays the minute bars since the last one, so the low is the real
low, and a rise that comes and goes between checks still fires (see
[Between checks](#between-checks-minute-bars)). After firing, it starts again from
the price it fired at.

There is no starting price to give (`--near` was removed 2026-10-01: it set the
starting low *and*, by which side of the price it sat on, the direction, which made
both easy to get wrong). Alerts created with it keep the starting price they were
given.

**Volume** — fire when volume reaches a threshold, as either an absolute share
count or a multiple of typical volume. Standalone, or added to a static or
trailing alert or a moving-average cross, where it counts only volume traded
after the price condition is met (see "Price first, then volume" below):

```bash
node dist/cli.js alert add --symbol AAPL --volume-at-least 2.5M           # standalone
node dist/cli.js alert add --symbol AAPL --level 150 --volume-ratio 1.5   # price, then volume
node dist/cli.js alert add --symbol AAPL --ma sma200@1D --direction up --volume-at-least 3M
node dist/cli.js alert add --symbol AAPL --volume-ratio 1.5 --volume-period 30m
```

By default this measures cumulative volume so far in the current session.
`--volume-period Nunit` (`s`/`m`/`h`/`d`) sums a trailing window instead,
recomputed fresh every check regardless of your poll cadence. Sub-minute periods
round up to a minute — Schwab's REST history goes no finer without the separate
streaming API. **A window in `s`/`m`/`h` longer than 10 days is refused**: those
are measured from 1-minute bars and only ten trailing days of those exist. Give it
in days (`14d`), which reads from daily bars over a date range and has no such
ceiling.

**Moving average** — see [its own section](#moving-average-alerts).

## Absolute thresholds vs. ratios

An absolute threshold is what TradingView exports and what you type directly, but
it rots silently. The imported `Volume Crossing 55 K on MTD, 1W` was 22x too low by
the time it arrived and fired on **82 of 82 sessions** — it had stopped meaning
anything and nothing said so.

`--volume-ratio 1.5` means "1.5x typical volume for this window", recomputed each
check against a trailing baseline, so it can't drift out of range as liquidity
changes. "Typical" is computed differently per window, because the naive version is
wrong in a different way each time:

| window | baseline |
|---|---|
| `today` | average **full-day** volume over the last 20 sessions |
| `7d` (any day count) | average of rolling **7-calendar-day sums**, *not* `avgDaily × 7` — a 7-day window holds ~5 trading days, so multiplying overstates by ~40% |
| `1h` / `30m` | average volume in **that same clock window** across recent sessions |

The intraday case matters more than it sounds. On MSFT the hour into the close
carries ~2.2M shares against ~0.9M in the early afternoon — a flat hourly average
would make every close look like a 1.7x spike and every lunch hour look dead.

One consequence of `today`: your own figure is partial, so the ratio climbs through
the session. `--volume-ratio 1.5` there reads as *"today is already a 1.5x-volume
day"* — a strong signal, but one that rarely trips before midday.

Baselines cache to `.cache/volume-baseline/<symbol>_<window>.json`, keyed to the
market date so they refresh once per trading day. A baseline that **can't** be
computed (no history, or a sub-day window evaluated outside market hours) leaves
the condition **unsatisfied** rather than treating any volume as qualifying.

Share counts accept `K`/`M`/`B` shorthand (`2.5M`) everywhere — CLI and browser
form alike. Ratios never do: "1.5M x normal volume" is meaningless, and the two
modes reject bad input with their own messages.

## Between checks: minute bars

Static and trailing alerts are judged over every completed 1-minute bar since the
alert was last checked, not just the quote at the moment of the check. A level
crossed and crossed back between two checks fires (and the crossing back is
folded onto it as usual). A dip that recovered before the next check still moves a
trailing alert's low. Moving-average alerts already worked this way. Volume alerts
do not need to.

Only each bar's **close** is read, never its high or low, to keep the queue quiet:

- **A wick is not a cross.** A spike through a level and back inside one minute
  doesn't fire, the same rule moving-average crosses use. A level counts as
  crossed when a minute closes on the other side of it.
- **A trailing low is the lowest close.** One stray print can't set a low the
  stock didn't hold for a minute, and the alert fires when a close is the distance
  above it. The mirror applies to a fall off the high.
- **The time recorded** is the minute it happened in, which can be several
  minutes before the check that found it. The price is that minute's close.

In effect it is the old once-per-check rule applied once a minute.

Details that matter:

- **Outside the regular session, only a minute that traded counts.** Pre- and
  post-market, the quote is never judged: Schwab's `lastPrice` there can sit far
  from anything on the tape. On 2026-10-22, 14 of 16 pre-market fires (ROCK at
  43.13 before opening at 38.34, EQIX at 1027.96 with nothing traded) had no
  extended-hours minute anywhere near the level. Now a quote past a level only
  fetches that symbol's extended-hours minute bars, and the alert fires only if
  one of them closed past it. A quote the bars don't back up prints a `?` line in
  the check's output ("quote … is above 42.25, but no minute closed there; not
  judged"), naming the last trade's size and venue and the bid and ask. A fire
  outside the regular session keeps the same quote details on its queue entry
  (`quote` in `revisits.json`). The cost: a thin move with no completed minute
  past the level waits until one prints, or for the open.
- **Volume is judged as of the check**, even for a crossing found in an earlier
  bar. The quote's volume is the only figure there is.
- **Cost.** Each check asks for bars only for symbols where the day's high and
  low (from the quote) reach a level, a trigger or a trailing low. Most levels
  on most days don't, so most symbols cost nothing extra. Schwab allows 120 calls
  a minute. Outside the regular session bars are fetched only for symbols whose
  quote is past an alert, plus once just after the close for the last few minutes.
- **No bars, no change.** In the regular session, if the bars can't be fetched
  or there are none yet, the alert is judged on the quote exactly as before, and
  the check prints a warning. Outside it, the alert is judged on nothing that
  check.
- An alert added or re-levelled starts from that moment. Bars from before the
  change are never replayed against the new settings.

## Sides, directions, and the one-per-symbol rule

For a static alert, whether it's an "above" or "below" alert is *inferred* by
comparing `--level` to the live price at the moment you add it. You don't choose
it, and **for a static alert the side is not the direction**:
a level below the price with the default `--direction up` fires only when price
drops under it and then comes back up through it. A trailing alert's side follows
its direction: `up` watches a low, so it is a "below" alert, and `down` is "above".

Only one live alert watches a given symbol+side, so adding another replaces it
(regardless of kind). How that conflict is settled depends on who is adding:

- **`alert add` and the dashboard's add always replace** — you typed the level you
  want, so `alert add EIPI 25` cancels the alert at 28 rather than making you remove
  it first. Both the CLI and the page name the condition being cancelled, since it
  may be the *nearer* of the two.
- **`alert seed` and `holdings cover` keep whichever is closer to the live price**,
  rejecting a farther candidate, so a bulk re-level of hundreds of rows can't talk
  an existing alert outwards.

Above and below coexist independently, so you can watch both sides of a symbol at
once. Standalone volume alerts sit outside this rule entirely — there is no natural
"side" to dedup on — and just coexist freely.

### Price first, then volume

An alert with both a price condition and a volume condition (a static level, a
trailing alert, or a moving-average cross) needs them **in that order**: the price
condition is met first, and only volume traded **after** it counts. Volume that
came before the crossing never does, so a 2pm crossing on a day that traded heavily
in the morning doesn't fire on the morning's volume. (Since 2026-10-02. Before
that, both only had to hold at the same check, in either order.) For volume first
and price second, use a volume-only alert and add a price alert once it fires.

- **The crossing primes the alert.** It waits, with no time limit, for as long as
  the price condition still holds, and fires at the first check where volume
  since the crossing qualifies. The page tags it *waiting on volume* and says when
  and where price got there.
- **Price reverting ends the wait** without a trace: back across the level, out of
  the trail's reach (or a new extreme), or back on the other side of the average,
  which can happen by the average catching up as well as by price moving. A later
  crossing primes it afresh.
- **How the window is cut.** A window that reaches back past the crossing counts
  only from the crossing: on the crossing's own day, *today* means since the
  crossing; on later days it is the whole day. A rolling window (*last hour*,
  *last 5 days*) is cut at the crossing until it has moved past it. Volume after
  the crossing is read from regular-session minute bars, so it excludes extended
  hours.
- **What a cut window is compared with.** A share count is required as written.
  A ratio is compared with normal volume for the same stretch: matched by time of
  day within a session (one hour after a 3pm crossing against a normal 3-4pm), and
  in proportion to the window's length across sessions.
- **The trigger records both moments.** If volume qualified at a later check, the
  trigger is dated when the volume arrived and keeps the crossing as *Price
  condition met*; the story says "with volume following 2 days later".
- **Moving-average touches can't have a volume condition yet.** A touch has no
  far side for price to stay on while it waits.

Conditions read "price crosses above 55, then volume >= 2M shares today" rather
than "AND". Entries recorded before the change still say AND, which was true of
them.

When an alert fires, its `triggerSnapshot` captures every attribute (level, trail
settings, `extremePrice`, and so on) exactly as they were at that moment,
independent of the live record — so a later edit can't retroactively change what
the alert looked like when it actually triggered. It holds the *most recent*
trigger; the full history lives in the revisit queue.

## Editing and removing

```bash
node dist/cli.js alert list [--all]          # live only by default
node dist/cli.js alert edit MELI 1960        # shorthand for --level 1960
node dist/cli.js alert edit <id> --direction either --volume-ratio 2
node dist/cli.js alert edit <id> --clear-volume
node dist/cli.js alert edit <id> --trail-percent 5 --direction up   # make it trailing
node dist/cli.js alert edit <id> --ma sma200@1D --direction up       # make it a moving-average cross
node dist/cli.js alert remove <id>
```

`alert edit` keeps the alert's id, watch start, and trigger history. Only a moved
`--level`, a new trailing alert, or a trailing alert's new direction needs a live
quote (to re-seed the side and the crossing baseline, or the starting low or
high). It converts kinds in place, carrying any volume condition along:

- a level on a volume alert makes it static, with the volume as its AND condition;
- `--clear-level` drops a static or trailing alert's price condition, leaving its
  volume condition as a volume-only alert (refused if it has none);
- a trail (`--trail-percent`/`--trail-amount`) with `--direction up|down` makes a
  static or volume alert trailing, starting from the live price;
- a level on a trailing alert makes it static again;
- a new `--direction` on a trailing alert flips it (low to high, or back) and
  restarts it from the live price.

- `--ma` with `--direction up|down` (a cross) or `--touch [margin]` and/or
  `--from` (a touch) makes a static, trailing or volume alert a moving average.
  It needs no quote. A cross keeps the volume condition (or takes one given in the
  same edit); a touch drops it, and refuses one given. A level or trail in the
  same edit is refused.

A moving average can switch between a cross and a touch: `--direction up|down`
makes a touch a cross, and `--touch <margin>` and/or `--from` make a cross a touch,
dropping any volume condition (a touch can't have one yet). Either way it restarts
its evaluation, as a new alert would.

A moving average can also become anything else, keeping its id and history:
`--level` makes it a static alert (re-seeded against the live price like any moved
level, and watching the way a cross crossed unless `--direction` says otherwise),
a trail with `--direction` makes it trailing from the live price, and
`--clear-level` leaves its volume condition as a volume alert. A cross's volume
condition goes along; nothing about the average does. A moving-average field
(`--ma`, `--touch`, `--from`) in the same edit is refused.

**Acting on a symbol closes all of its open revisit entries.** That means adding,
editing or removing an alert on it, applying a suggested level, or adding, changing
or removing a lot or a position, from the CLI or the page. A buy or a sale made in
the Webull app counts too, when `holdings sync` books it, and so does the alert move
a new lot causes (the 10% purchase level). Stops do not: adding, moving or removing
one is risk upkeep, not a decision about the symbol, and leaves its entries open
(since 2026-11-05; older entries closed by a stop change still say so in the story).
A stop filling queues its own stop-out entry. A symbol you have just made a decision about stops
asking for one. The entries are marked
`applied`, and each records the change that closed it (`closedBy`), which the
symbol's story tells once however many entries it closed:

| Change | Story line |
|---|---|
| An edit or Apply that moved a static level | "you raised the level 50 to 61" |
| Any other alert edit, of any kind | "you changed an alert to "trails 5% off the high"" |
| Adding an alert, of any kind | "you added an alert, "price crosses above 60"" |
| Removing an alert | "you removed the alert "sma200 (1D) is crossed"" |
| Editing a lot | "you edited a MSFT lot" |
| Adding, changing or removing a stop (entries closed before 2026-11-05 only) | "you set a MSFT stop" / "changed your…" / "removed your…" |
| Buying or selling (lot added or removed, position removed, or booked by `holdings sync`) | nothing extra: the story already tells those from the lots |
| The purchase move `holdings cover` makes for a new lot | told as the alert edit or add it is ("you raised the level 50 to 61") |

A change on a symbol with nothing open in the queue closes nothing, so it isn't
told. That is why the purchase move is usually silent: the buy that caused it has
normally closed the entries already, so it is told only when a fire lands between
the buy and the check that moves the alert. Entries closed before 2026-10-05 have
no `closedBy` and tell only a level move. The `holdings cover` *sweep* (a starting
alert for an uncovered position) and `holdings import` don't close entries: they
run on their own, or in bulk, and are not decisions about a symbol.

## Moving-average alerts

Fire when price **crosses** a simple or exponential moving average, or **touches**
it within a small margin, on 1/2/5/15-minute, daily, or weekly bars:

```bash
node dist/cli.js alert add --symbol AAPL --ma sma200@1W                   # any cross of the 200-week SMA
node dist/cli.js alert add --symbol AAPL --ma sma20@1D --direction up     # only upward crosses of the 20-day
node dist/cli.js alert add --symbol AAPL --ma ema9@5m --touch             # within 0.25% of the 9-bar EMA on 5-minute bars
node dist/cli.js alert add --symbol AAPL --ma sma9@1D --touch 0.5 --from above
```

`--ma` takes `sma|ema`, a period (1–200), `@`, and a timeframe
(`1m 2m 5m 15m 1D 1W`).

- **The level moves with the average.** Nothing to re-level: `revisit relevel`
  proposes no new level for these, and `apply` doesn't apply to them. The queue row
  says so in place of a level ("No new level — moving-average alert: its level moves
  with the average"), rather than leaving you wondering why there's no Apply.
- **Completed bars only.** The average in force at any moment is taken over bars
  that had already closed, so a daily or weekly average holds still all day and an
  intraday one steps once per bar. That's what a chart shows for any bar but the one
  still forming.
- **Independent of poll timing.** Each check replays the 1-minute bars since the
  last check, plus the live quote — not just the price at poll time. A cross that
  reversed between polls still fires, and a 9-bar average on 1-minute bars works
  under a 2-minute poll.
- **Cross vs. touch.** A cross is judged on closes, so a wick through and back is a
  touch, not a cross. A touch uses each bar's full high–low range.
- **Re-firing.** At most once per MA bar (TradingView's "once per bar"). A touch
  also has to move away by twice the margin before it can fire again.
- **First check seeds.** A new alert records which side price is on at its first
  check and can fire from the next one, so adding one never fires immediately.
- **Not enough history means no level.** A 200-week SMA on a three-year-old listing
  is skipped with a warning rather than averaged over what exists.
- **EMAs get 4× their period of history** to converge (up to ~15 years of daily bars
  for a 200-week EMA, in one request). Intraday EMAs are limited to Schwab's 10
  trading days of minute bars, so long ones may differ slightly from a chart with
  more history.
- **Regular-session minute bars.** In pre/post market only the live quote moves the
  path.

Cost: one 1-minute-bar request per symbol per check (shared by all that symbol's
averages), plus one daily-history request per symbol per day, cached in
`.cache/ma-daily/`. With many symbols on a short poll, the 120 requests/minute
throttle will stretch a check out rather than fail.

Each trigger lands in the revisit queue like any other, with the average's value as
`levelAtTrigger`. An intraday average on a choppy name can fire often; that's worth
watching before adding many.

## Market hours

`alert check` asks Schwab for the day's equity hours before spending a single quote
request, and exits without polling when the market is closed:

```
Skipped: market closed (no further session today). No quotes fetched.
```

Hours come from `/marketdata/v1/markets` rather than a hardcoded 09:30–16:00,
because the real calendar has holidays and half days — the day after Thanksgiving
2026 closes at 13:00 with a post-market ending 17:00, and a constant would poll a
closed market for three hours and miss the shortened post-market entirely. They
cache permanently to `.cache/hours/<date>.json` (a published day's hours never
change), so a 15-minute poller doesn't spend a request per check just to ask
whether the market is open.

Pre- and post-market are polled by default. A trigger records **which session it
fired in**, because a pre-market break on thin volume and a wide spread is not the
same event as the identical break at midday — the dashboard says `in pre-market` on
those rows rather than flattening them together.

- `--regular-only` — poll only 09:30–16:00.
- `--ignore-hours` — poll regardless, for testing.

A market-hours lookup failure logs and falls through to checking anyway, rather
than taking the poller down over a calendar request.

Note that **`ops pull` has no market-hours gate.** A queued edit lands at the next
scheduled run whether or not the market is open. What the schedule *does* mean is
that edits made after the daily window closes sit until the next morning.

## Alerts never disarm

Unlike TradingView, a triggered alert here does not stop watching. There is no
"armed" state to get back to and nothing to remember to re-arm — the only non-live
state is `cancelled`, which only ever happens because you removed the alert or a
closer one superseded it.

Every trigger appends an entry to the revisit queue (`revisits.json`): "this level
got taken out, decide what to do".

Re-firing is still self-limiting, so a live alert doesn't spam you:

- **Static** — after firing, every crossing of the same level over the next
  `holdDays` trading days (default 2, counting the fire's own day as day 0) is
  folded onto that fire as a follow-up instead of queuing a new entry. The first
  crossing back is the **reversal** ("crossed above 50, fell back below it the same
  day"), and the dashboard shows it on the original trigger. After the window, a
  crossing in the watched direction fires again, and a crossing the other way
  records nothing — "it is below the alert now" is explicitly not news. Weekends are
  skipped, but holidays aren't known, so a holiday stretches the window by a day.
  Only an **open** fire takes follow-ups. Once you dismiss it (or act on the symbol),
  a crossing in the watched direction fires again even inside the window, and one
  the other way records nothing. Dismissing answers that row, never the next fire.
- **Trailing** — `extremePrice` resets to the trigger price, so it starts trailing
  afresh from there.
- **Volume** — a volume threshold, once crossed, stays crossed, so these set a
  `mutedUntil` for the rest of the day (or the rest of the period window) rather
  than firing on every poll.
- **Moving average** — at most once per MA bar, as above.

An alert holds at most **one row** in the queue. A new fire takes the place of the
alert's open fire or drift, which closes as replaced ("Replaced by a later fire" in
its drawer; the story tells it as no decision). A stop-out row stays, since it is
about the sale.

Stores written before directions existed are upgraded once with
`node dist/cli.js alert migrate-directions`. It backs both files up to
`.cache/backups/` first, sets every static alert to `up`, and folds old
back-and-forth queue entries onto the fire they followed. Safe to re-run.

## The revisit queue

```bash
node dist/cli.js alert revisit list [--status open|applied|dismissed|all] [--limit N]
node dist/cli.js alert revisit relevel      # fetch bars, propose levels
node dist/cli.js alert revisit apply <id>   # move the alert to the proposed level
node dist/cli.js alert revisit dismiss <id> [--days N]  # close the entry for N trading days, leave the alert alone
node dist/cli.js alert revisit rules        # apply the queue rules now, on the last regular-session trade
```

### What is in the queue, and in what order

Since 2026-10-23 the queue holds three kinds of row (`src/alerts/queueRules.ts`), and
since 2026-10-27 a fourth. `alert check` applies the rules after each check, on
regular-session prices only:

- **Stop-outs.** A sale marked as a stop, whether recorded by `holdings sync` or by
  the page's Sell with the stop box ticked, queues the symbol (`src/alerts/stopOuts.ts`),
  because its alerts were set while it was held. The row hangs off one live alert
  of the symbol, a static one if there is one. A symbol with no live alert gets
  none. Update, replace or remove the alert to close it, or dismiss it if the alerts
  still stand. The rules leave it alone: a later fire doesn't close it, and a
  dismissal of it doesn't come back. The published row carries no price, since a
  sale price with its time would give the stop away. Unlocked, the row and its
  drawer show the shares, price, stop and result from the vault (`stopSales`).
  On the page they sit in their own "Stopped out" section above the rest of the
  Revisit queue, and the overview shows a "N stops to review" button while there
  are any.
  `alert revisit stop-outs --since <date>` queues stop sales recorded before this
  existed, or ones that never got queued.
- **Fires.** A fire is **new** for `accelerationDays` trading days (default 2), and new
  fires sit at the top. One that runs `accelerationPct` (default 2%) past its level
  inside that time is marked **accelerating** and goes above them. A fire older than
  that, still waiting on a decision, sinks to the bottom.
- **Reminders ("kept going").** A dismissal is a wait, never an end. It waits
  `dismissDays` trading days (default 7, or whatever the Dismiss chose: 3, 14 or 30).
  After the wait, if price is still past the level and further past it than where it
  was dismissed, the entry reopens. Dismiss it again to start a new wait, or relevel or
  remove the alert. Dismissals made before 2026-10-23 count too, measured from the
  fire's price, since where they were dismissed wasn't recorded. A dismissal stops
  waiting only when the symbol is acted on (any alert, lot or stop change), a newer
  fire of the same alert supersedes it, or the alert's level moves.
- **Drifts.** A static `up` or `down` alert on a symbol you don't hold, with no fire
  and no change to its symbol for `driftDays` calendar days (default 5), whose price
  is `driftAtr` ATRs (default 3) on the wrong side of its level: below it for an `up`
  alert, above it for a `down` one. The ATR is ATR(14), the same one the Alerts page's
  ATRs column shows, so a $1 ticker and a $300 stock are judged alike. A symbol whose
  ATR hasn't been looked up yet is judged on `driftPct` percent (default 6%) instead.
  Relevel it the other way, or replace it, say with a trailing alert. A drift is not a
  fire: it takes no follow-ups, isn't counted as a trigger, and isn't told in stories.
  A fire closes it. A dismissed drift comes back after its wait if it is still drifted,
  unless the symbol is now held.

  Until 2026-12-18 this was 6% after 21 quiet days, which raised a broad drop weeks
  after it happened and held positions with the rest. The defaults come from 144
  levels moved down by hand on 2026-12-18: three quarters of them sat 2.9 ATRs or more
  above price, half 4 or more.

  A drift raised with an ATR carries a proposed level, which the row's **Apply**
  offers: `proposeAtr` ATRs (default 1.5) from price on the alert's side, rounded away
  from price onto a dollar fraction (1¢, 5¢, 10¢, 25¢, 50¢, $1, $2.50, $5, $10, $25:
  the largest no more than a quarter of the ATR). An up alert on a $40 stock with a
  $1.20 ATR is proposed at 42 (41.80 rounded up to the quarter). **Re-suggest**
  proposes again from the latest close. A drift raised before its symbol had an ATR
  gets its proposal at the first regular-session check after the ATR is looked up,
  if that would bring the level nearer. The queue's **Apply all N drift levels**
  shows the proposals in a table to tick or type over, then queues one apply per ticked
  row (an edit where the level was typed over), each checked on its own as its own
  button's would be.
  The distance and the rounding are the user's own, read off the 144 levels above:
  their new level sat a median 1.5 ATRs above price at every price, and the
  structure in daily bars (earlier highs, clusters of closes) placed it no better
  than chance (src/alerts/proposeLevel.ts).
- **Levels that follow price.** Past `followAtr` ATRs (default 4) the wrong side, an
  alert that would drift is moved instead: to the level its drift row would propose,
  in the same check, with no row to act on. Same conditions as a drift (static, `up`
  or `down`, not held, quiet `driftDays`), plus two of its own: it only ever moves a
  level towards price, and it never cancels another alert, so a symbol with a second
  alert on that side is left as a drift. The move is re-seeded like any edit, so it
  neither fires the alert nor replays earlier bars against the new level, and it closes
  that alert's own open drift row. Every move is listed on the page's **Log** view,
  with the price and ATR it was judged on. Set `"followAtr": null` to turn it off.

Order, highest first: accelerating new fire (90), stop-out (70), new fire (60), reminder (50),
accelerating older fire (40), drift (30), older fire (10), with 10 more for a held
position. Ties go newest first. Each row's `why` names the reasons.

Acting on a symbol (any alert or lot change, not a stop) closes its open entries.
It also settles its dismissals: those stay dismissed.

`alert check` applies the rules only in the regular session. To apply them outside it
(a weekend review, say), `alert revisit rules` runs them once on each symbol's last
regular-session trade (Schwab's `regularMarketLastPrice`), which is a real price where
the after-hours quote is not.

Every threshold can be set in `analysis.config.json`:

```json
{ "revisitQueue": { "accelerationPct": 2, "accelerationDays": 2, "dismissDays": 7, "driftDays": 5, "driftAtr": 3, "followAtr": 4, "proposeAtr": 1.5, "driftPct": 6 } }
```

### Suggesting a level

`relevel` is **not** part of the scheduled run — until you ask for it, an entry has
no suggested level. Asking can be this command, over the whole queue, or the
**Suggest level** button on a single row of the browser dashboard, which queues a
`revisit.relevel` op for that one entry. Both run the same `relevelEntry`, so they
propose the same level for the same bars.

For each open entry it pulls daily bars and:

- **proposes a new level** if price has pushed past the old one — the highest high
  over `recentHighLookbackDays` if there's resistance overhead, or that high plus
  one `recentHighTolerance` width if the stock is in new-high territory with nothing
  above it. If price fell back *below* the level, no suggestion is made: the
  original level is still a perfectly good target and re-levelling would throw it
  away.
- **records a breakout score 0–100**, shown with the entry's details. It no longer
  orders the queue (the rules above do). It blends five signals, each saturating so
  no single one can run away with it:

  | signal | weight | |
  |---|---|---|
  | breakout verdict | 30% | `CONFIRMED_BREAKOUT` > `WATCH` > `WATCH_WEAK` > `NO`, straight from `analyze` |
  | rising volume | 25% | breakout-day ratio blended with the volume trend into it — applied whether or not the alert itself had a volume condition |
  | move past level | 20% | how far price ran past the level; 10% earns full marks |
  | held position | 15% | anything in `holdings.json`, since a trigger on something you own is a live decision |
  | staleness | 10% | days sitting unactioned; a tiebreaker, never a reason to act on its own |

  The per-signal breakdown is stored on the entry and shown in the listing.

Suggestions are only ever *proposed*. **Nothing re-levels itself** — `apply` is the
only thing that moves an alert, and it re-seeds the crossing baseline against the
new level so the alert doesn't immediately fire just because the level moved.
`--level` takes a number of your own instead of the suggestion, which is what the
dashboard's Apply sends when you edit the level before taking it.

Applying is refused on an entry that is already closed, on a later crossing folded
onto an earlier fire (apply that fire instead), and on anything but a static alert —
a trailing alert's level and a moving average's are recomputed on every check, so
there is nothing to re-point.

Entries carry the alert's **condition and observed volume as recorded at trigger
time**, so they stay true after the alert is edited or removed. Entries written
before 2026-09-13 lack them and the information is gone; the dashboard falls back
to the alert's *current* settings and says so rather than presenting them as what
the alert was when it fired.

## Seeding from a TradingView export

`alert seed` is a one-time migration of the two TradingView CSV exports into this
engine's store. It is deliberately not a general importer — see `CLAUDE.md` for the
three mutually incompatible TradingView CSV schemas.

```bash
node dist/cli.js alert seed \
  --list tradingview-alerts.csv \
  --log tradingview-alert-log.csv \
  --dry-run                          # print the plan without writing anything
```

Collapse rules, applied per ticker:

- Two alerts of the same type collapse to one — the highest level for an upside
  alert, the lowest for a downside one.
- A price alert and a volume alert combine into a single price-AND-volume alert,
  which the engine supports natively.
- A volume alert with no price alert on that ticker stays standalone.

Every surviving level is then checked against real bars. A level price has already
run past is replaced with the current resistance (the same logic `revisit relevel`
uses); a level still ahead of price is kept as-is. Levels wildly out of line with
the real price are dropped as ticker collisions — `PPL` is configured at both
`37.14` and `231.55` because a foreign listing shares the symbol, and the
implausible ones are discarded rather than the whole ticker.

`alert check` also writes `reports/alert_triggers_<timestamp>.csv` — the same
`reports/` directory `analyze` uses, distinguished by filename prefix. Since checks
run far more often than `analyze` and most find nothing, this file is written **only
when something actually triggered**, so routine checks don't pile up empty files.
