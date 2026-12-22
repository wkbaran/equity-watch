// Browser dashboard.
//
// Views are hash routes, so the poller and notifications keep running
// whichever one is open:
//   #/              overview        (dashboard.json, polled every minute)
//   #/queue         the revisit queue (dashboard.json)
//   #/queue/<id>    the same, scrolled to and highlighting one entry (the strip's link)
//   #/alerts        every live alert (alerts.json, fetched while viewed)
//   #/holdings      positions, lots, and stops (vault.json, decrypted once editing is unlocked)
//   #/trigger/<id>  one trigger's details, in a drawer over the current view
//   #/alert/<id>    one alert's details and its recent triggers
//
// Every string from the documents is inserted with textContent, never
// innerHTML: symbols ultimately come from imported CSVs. Every sentence shown
// is either read off the documents or a fixed label here; nothing is inferred.

(() => {
  "use strict";

  const POLL_MS = 60_000;
  const SEEN_KEY = "equity-watch.seenTriggers";
  // Spread-stop fires (src/spreads/) are announced like triggers, tracked apart from them.
  const SEEN_SPREADS_KEY = "equity-watch.seenSpreadFires";
  const THEME_KEY = "equity-watch.theme";
  // Keys from before the project was renamed, read as a fallback so a browser
  // keeps its seen triggers and theme. index.html reads the old theme key too.
  const LEGACY_SEEN_KEY = "tva.seenTriggers";

  const $ = (id) => document.getElementById(id);

  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v);
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  /**
   * Runs a re-render without taking the cursor out of the field being typed in.
   *
   * Forms are kept between renders and moved into the fresh markup
   * (replaceChildren), and moving a focused element out of the document blurs
   * it. A poll, or a result landing with its toast, would otherwise drop focus
   * mid-word. Focus goes back only when it fell to the body: a render that
   * focuses something on purpose (a drawer opening) is left alone, and a field
   * that was rebuilt rather than moved is gone, along with what was typed in it.
   */
  function keepingFocus(update) {
    const el = document.activeElement;
    let start = null;
    let end = null;
    try {
      start = el?.selectionStart ?? null;
      end = el?.selectionEnd ?? null;
    } catch {
      /* number, checkbox and select inputs have no selection */
    }
    try {
      return update();
    } finally {
      const dropped = document.activeElement === null || document.activeElement === document.body;
      if (el && el !== document.body && el.isConnected && dropped) {
        el.focus({ preventScroll: true });
        if (start !== null) {
          try {
            el.setSelectionRange(start, end);
          } catch {
            /* as above */
          }
        }
      }
    }
  }

  // ---- storage (may be unavailable in private windows) ----------------------

  function loadSeen() {
    try {
      const raw = storageGet(SEEN_KEY) ?? storageGet(LEGACY_SEEN_KEY);
      return raw === null ? null : new Set(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  function saveSeen(set) {
    storageSet(SEEN_KEY, JSON.stringify([...set]));
  }

  // ---- formatting -----------------------------------------------------------

  const money = (n) =>
    n === null || n === undefined ? "–" : n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const pct = (n) => (n === null || n === undefined ? "–" : `${n > 0 ? "+" : ""}${n.toFixed(1)}%`);
  /** A gap in ATRs, signed like `pct`. */
  const atrGap = (n) => (n === null || n === undefined ? "–" : `${n > 0 ? "+" : ""}${n.toFixed(1)}`);
  // ---- volumes ---------------------------------------------------------------
  //
  // Share counts in and out: "2.5M" typed into the edit form, "2.5M" wherever a
  // volume is shown. A byte-for-byte copy of src/volume.ts, because the page is
  // served as plain files with no bundler and cannot import it. The page must
  // reject and render exactly what the worker does, so tests/volume.test.ts
  // evaluates this block and checks both agree. Change one, change the other.
  //
  // Not Intl compact notation, which this used to be: that is locale-dependent
  // (a lowercase "k" in some locales, a different suffix in others), and the
  // worker's own rendering has no locale to match it against.

  const VOLUME_UNITS = [
    { suffix: "K", factor: 1e3 },
    { suffix: "M", factor: 1e6 },
    { suffix: "B", factor: 1e9 },
  ];
  const VOLUME_RE = /^([\d,]*\.?\d+)\s*([KMB]?)$/i;
  const VOLUME_DECIMALS = 2;

  const trimNumber = (n, places) => Number(n.toFixed(places));

  function scaleVolume(n) {
    const magnitude = Math.abs(n);
    let index = -1;
    for (let i = VOLUME_UNITS.length - 1; i >= 0; i--) {
      if (magnitude >= VOLUME_UNITS[i].factor) {
        index = i;
        break;
      }
    }
    if (index === -1) return { value: trimNumber(n, 0), suffix: "", factor: 1 };
    let { suffix, factor } = VOLUME_UNITS[index];
    let value = trimNumber(n / factor, VOLUME_DECIMALS);
    // Rounding can overflow the unit: 999,999 is 999.999K, which prints as
    // "1000K" at two decimals. Step up rather than say that.
    if (Math.abs(value) >= 1000 && index + 1 < VOLUME_UNITS.length) {
      ({ suffix, factor } = VOLUME_UNITS[index + 1]);
      value = trimNumber(n / factor, VOLUME_DECIMALS);
    }
    return { value, suffix, factor };
  }

  /** Shares from "2.5M", "250k", "3 M", "1,500,000" or "1500000"; null if it isn't a positive count. */
  function parseVolume(raw) {
    if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null;
    const match = VOLUME_RE.exec(String(raw).trim());
    if (!match) return null;
    const value = Number(match[1].replace(/,/g, ""));
    if (!Number.isFinite(value) || value <= 0) return null;
    const unit = VOLUME_UNITS.find((u) => u.suffix === match[2].toUpperCase());
    return Math.round(value * (unit ? unit.factor : 1));
  }

  /** A volume for reading: "2.5M", "250K", "850". Lossy; never prefill an input with it. */
  function formatVolume(n) {
    if (!Number.isFinite(n)) return String(n);
    const { value, suffix } = scaleVolume(n);
    return `${value}${suffix}`;
  }

  /**
   * A volume for an input the user may save unchanged: exact, so a form that
   * prefills it and is submitted untouched sends back the number it started
   * with. 2,500,000 prefills as "2.5M"; 1,234,567 prefills as "1234567" rather
   * than silently becoming 1,230,000 on save.
   */
  function volumeInputValue(n) {
    if (!Number.isFinite(n)) return "";
    const { value, suffix, factor } = scaleVolume(n);
    return suffix !== "" && value * factor === n ? `${value}${suffix}` : String(trimNumber(n, 0));
  }

  // ---- end of the src/volume.ts mirror ----------------------------------
  // tests/volume.test.ts slices from VOLUME_UNITS to this line and evaluates
  // it. An explicit marker, because it used to key off the name of whatever
  // came next and a rename broke the test for reasons that read as unrelated.

  const sharesText = (n) => `${formatVolume(n)} shares`;

  function ago(iso) {
    const min = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
    if (min < 1) return "just now";
    if (min < 60) return `${min} min ago`;
    const hr = Math.round(min / 60);
    if (hr < 48) return `${hr} hr ago`;
    return `${Math.round(hr / 24)} days ago`;
  }

  function until(iso) {
    const min = Math.round((new Date(iso).getTime() - Date.now()) / 60_000);
    if (min <= 0) return "now";
    if (min < 60) return `in ${min} min`;
    const hr = Math.floor(min / 60);
    const rest = min % 60;
    if (hr < 24) return rest === 0 ? `in ${hr} hr` : `in ${hr} hr ${rest} min`;
    return `in ${Math.round(hr / 24)} days`;
  }

  function when(iso) {
    const d = new Date(iso);
    const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    return d.toDateString() === new Date().toDateString()
      ? time
      : `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${time}`;
  }

  /** "at 9:00 AM" today, "on Sep 17 at 9:00 AM" otherwise. */
  function atWhen(iso) {
    const d = new Date(iso);
    const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    return d.toDateString() === new Date().toDateString()
      ? `at ${time}`
      : `on ${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })} at ${time}`;
  }

  const full = (iso) =>
    new Date(iso).toLocaleString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });

  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Headlines lead with the symbol ("Holding MKS crossed below 110"). Where the
  // symbol is shown separately, drop it from the sentence; held becomes a tag.
  const bareHeadline = (t) => t.headline.replace(new RegExp(`^(Holding )?${escapeRe(t.symbol)} `), "");
  const muted = (text) => h("span", { class: "muted", text });

  // The held tag opens the Holdings view on that position, in one tab reused
  // across every click (a named target, like the chart fallback below): the
  // overview is a place you sit and watch, so checking a position shouldn't
  // navigate it away. No preventDefault - the browser's own window targeting is
  // what reuses the tab. stopPropagation only, so a tag inside a clickable row
  // or toast doesn't also open that row's details.
  const HOLDINGS_TARGET = "equity-watch-holdings";
  // The queue strip's cells open the Revisit queue view the same way: one tab,
  // reused by name, rather than the trigger drawer over whatever view you were on.
  const QUEUE_TARGET = "equity-watch-queue";
  const queueHash = (id) => `#/queue/${encodeURIComponent(id)}`;
  const holdingsHash = (symbol) => `#/holdings/${encodeURIComponent(symbol)}`;
  // The alert drawer's Add lot: the same tab, with the Add a lot form filled in.
  const addLotHash = (symbol) => `${holdingsHash(symbol)}/add-lot`;
  const heldTag = (t) =>
    t.heldPosition
      ? h("a", {
          class: "tag held",
          href: holdingsHash(t.symbol),
          target: HOLDINGS_TARGET,
          title: `Show ${t.symbol} in Holdings`,
          text: "held",
          onclick: (e) => e.stopPropagation(),
        })
      : null;

  // Every displayed ticker links to its TradingView chart. The click stops
  // there so a ticker inside a clickable row or toast doesn't also open details.
  // Rows carry a chartUrl built server-side; symbols without a row (holdings,
  // stories, quiet notes) use the document's exchange prefixes, since a bare
  // symbol like PPL opens a foreign listing (src/tradingview.ts).
  const tvUrl = (symbol) => {
    const prefix = current?.tradingViewPrefixes?.[symbol];
    return `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(prefix ? `${prefix}:${symbol}` : symbol)}`;
  };
  // Every chart opens in the same panel (openChart), which swaps its iframe's
  // src per symbol, so clicking through tickers never piles up tabs. The href
  // and target are kept as a fallback: a modified click (ctrl/cmd/shift) or a
  // middle click skips our handler entirely and falls through to opening (or
  // reusing, by name) a real tradingview.com tab instead. No rel="noopener" on
  // that fallback: a tab opened with noopener can't be found by name again.
  const CHART_TARGET = "tradingview";
  const symbolLink = (symbol, href = tvUrl(symbol)) =>
    h("a", {
      class: "sym",
      href,
      target: CHART_TARGET,
      text: symbol,
      onclick: (e) => {
        e.stopPropagation();
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        openChart(symbol, href);
      },
    });
  // For generated sentences that open with the ticker ("MKS: watching since…").
  function linkLeadingSymbol(text, symbol) {
    return symbol && text.startsWith(symbol) ? [symbolLink(symbol), text.slice(symbol.length)] : [text];
  }

  const SESSION_LABEL = { pre: "pre-market", regular: "regular hours", post: "after hours" };
  const KIND_LABEL = { static: "Static", trailing: "Trailing", volume: "Volume", ma: "Moving average" };
  // Plain names for analysis.ts verdicts. Kept literal: NO_CLOSE_CONFIRM in
  // particular must never read as a completed move. Worded for either
  // direction, since a downward crossing is judged by the same verdicts.
  const VERDICT_LABEL = {
    CONFIRMED_BREAKOUT: "Confirmed: closed past the level on rising volume, and hasn't gone back",
    WATCH: "Closed past the level on volume, but volume faded or it didn't hold",
    WATCH_WEAK: "Weak: thin volume, or the level is far from the recent high or low",
    NO: "Not confirmed",
    NO_CLOSE_CONFIRM: "Didn't close past the level",
    INSUFFICIENT_DATA: "Not enough data to judge",
    SKIPPED: "Skipped",
    PROVIDER_ERROR: "Price data unavailable",
  };

  // Static alerts' `direction`: which crossings fire them.
  const DIRECTION_LABEL = { up: "Crosses up", down: "Crosses down", either: "Either way" };
  const DIRECTION_DETAIL = {
    up: "Upward crosses (price rising through the level)",
    down: "Downward crosses (price falling through the level)",
    either: "Crosses in either direction",
  };
  const SIDE_OF = { up: "above", down: "below" };

  // Reversal: the first crossing back against a fire, precomputed in
  // dashboard.ts. Trading days, so a Friday fire reversed Monday is "next day".
  const dayText = (n) => (n === 0 ? "same day" : n === 1 ? "next day" : `${n} days later`);
  function reversalText(t) {
    if (!t.reversal || !t.direction) return null;
    const verb = t.direction === "up" ? "fell back below" : "climbed back above";
    // A trailing alert's stored level is where it started, not what it fired at.
    const level = t.levelAtTrigger !== null && t.kind !== "trailing" ? t.levelAtTrigger : "it";
    return `${verb} ${level} · ${dayText(t.reversal.tradingDaysAfter)}`;
  }
  const reversedTag = (t, withDay = false) =>
    t.reversal
      ? h("span", { class: "tag reversed", title: reversalText(t), text: withDay ? `reversed · ${dayText(t.reversal.tradingDaysAfter)}` : "reversed" })
      : null;

  // Why a queue row sits where it does (src/alerts/queueRules.ts), in a word.
  // An older fire still waiting gets none: that is the ordinary case.
  const REASON_TAG = { stopped: "stopped out", accelerating: "accelerating", new: "new", reminder: "kept going", drift: "drifted" };
  const reasonTag = (t) => (REASON_TAG[t.reason] ? h("span", { class: `tag reason ${t.reason}`, title: t.why ?? "", text: REASON_TAG[t.reason] }) : null);

  const triggerHash = (id) => `#/trigger/${encodeURIComponent(id)}`;
  const alertHash = (id) => `#/alert/${encodeURIComponent(id)}`;

  // ---- editing (ops) --------------------------------------------------------
  //
  // The page can't write alerts.json: it lives on the machine that runs the
  // checks. A change is POSTed to api/ops (a Lambda behind CloudFront), queued,
  // and applied by `ops pull` at the start of the next scheduled check. Results
  // come back in dashboard.json's opResults. The token only opens the queue;
  // the worker validates every change again against the real alert.

  const OPS_TOKEN_KEY = "equity-watch.opsToken";
  const PENDING_KEY = "equity-watch.pendingOps";

  function storageGet(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function storageSet(key, value) {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      /* lasts for this tab only */
    }
  }

  let opsToken = storageGet(OPS_TOKEN_KEY);
  // { id, type, symbol, alertId, revisitId?, summary, queuedAt }, kept so a reload doesn't lose what's waiting.
  //
  // localStorage is the one list; `pendingOps` is this tab's copy of it. Tabs
  // are routine (the queue strip and the held tag each open one), so a copy
  // that is only read at load goes stale, and saving it back erases whatever
  // another tab queued meanwhile. Hence: re-read before every change
  // (syncPending), and follow the `storage` event so an open tab shows what
  // another one queued, forgot or settled.
  const parsePending = (text) => {
    try {
      const v = JSON.parse(text ?? "[]");
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  };
  let pendingOps = parsePending(storageGet(PENDING_KEY));
  /** Takes the stored list as this tab's own; with storage unreadable, the tab's copy stands. */
  function syncPending() {
    const stored = storageGet(PENDING_KEY);
    if (stored !== null) pendingOps = parsePending(stored);
  }
  const savePending = () => storageSet(PENDING_KEY, JSON.stringify(pendingOps));
  const opsEnabled = () => current?.site?.ops === true;
  const canEdit = () => opsEnabled() && Boolean(opsToken);
  // Forms are built once and reused, so a poll re-rendering the view doesn't wipe what's typed.
  let addFormEl = null;
  /**
   * Edit forms in use, slot -> { alertId, condition, revisitId, el }.
   *
   * A slot holds one form, so "drawer" behaves exactly as the single variable
   * this replaced: one form at a time, rebuilt when a different alert opens.
   * An expanded holdings row takes a slot per alert instead, because several
   * positions can be expanded at once and a DOM element lives in one place -
   * one shared slot would let each newly rendered row steal the form out of
   * the last, wiping whatever was typed in it.
   */
  const editForms = new Map();

  /**
   * Stories are for whoever holds the token. They tell your buys and sales
   * alongside the alerts, so they are published only inside vault.json
   * (dashboard.json carries none), and a locked page shows no Story section.
   *
   * There is no Stories view (removed 2026-10-07, the user's call). It showed
   * the five busiest held names forever, and every drawer read its story out
   * of those five, so 113 of 118 symbols with a story showed none. Every story
   * is in the vault now, told where it is about: both drawers and an expanded
   * position. `#/stories` is an unknown view, so it lands on the overview.
   */
  const storiesVisible = () => canEdit() && current?.site?.vault === true;
  /** Null until the vault is open; a vault sealed before stories moved there has none. */
  const vaultStories = () => (vaultData ? (vaultData.stories ?? []) : null);
  const storyFor = (symbol) => (storiesVisible() ? ((vaultStories() ?? []).find((st) => st.symbol === symbol) ?? null) : null);

  function rerenderOps() {
    keepingFocus(renderOpsViews);
  }

  function renderOpsViews() {
    renderOpsControls();
    syncAgentTools();
    if (current) {
      renderTiles(current.summary, holdingRows() !== null);
      // The OptionStrat pills come from the vault, so they appear and go with the unlock.
      renderSpreadStops(current.spreadStops);
      // The queue rows carry an "edit pending" tag of their own.
      renderQueue(current.revisitQueue);
    }
    if (baseView === "alerts") renderAlerts();
    renderHoldingsView();
    renderDrawer(parseRoute().drawer);
  }

  function setToken(token) {
    opsToken = token;
    storageSet(OPS_TOKEN_KEY, token);
    if (token === null) {
      vaultData = null;
      vaultError = null;
    }
    rerenderOps();
    // Opening the vault is also the first check that the token is right.
    if (token !== null) refreshVault();
  }

  // Another tab changed the pending list: show it here too. `key` is null when
  // storage was cleared outright.
  window.addEventListener("storage", (e) => {
    if (e.key !== PENDING_KEY && e.key !== null) return;
    syncPending();
    rerenderOps();
  });

  function renderOpsControls() {
    const btn = $("ops-btn");
    btn.hidden = !opsEnabled();
    btn.textContent = opsToken ? "Lock editing" : "Unlock editing";
  }

  // ---- agent tools (WebMCP) ---------------------------------------------------
  //
  // web/webmcp.js registers this page's reads and queued edits as tools for a
  // browser-side agent. It is handed a narrow view of the state above rather
  // than the closure, and it can only change anything through submitOp, so an
  // agent has exactly the reach of an unlocked page and no more.
  //
  // Holdings are the exception to "same reach": the vault is decrypted here in
  // the browser precisely so no server sees it, and tool output goes to
  // whatever model the agent runs on. So those tools stay off until the person
  // switches them on, and the choice is remembered per browser.

  const AGENT_HOLDINGS_KEY = "equity-watch.agentHoldings";
  let agentHoldings = storageGet(AGENT_HOLDINGS_KEY) === "1";
  // "Queue agent changes without asking": skips the confirm dialog for every
  // write. Remembered per browser like the holdings switch, and like it only
  // offered while editing is unlocked.
  const AGENT_AUTO_APPROVE_KEY = "equity-watch.agentAutoApprove";
  let agentAutoApprove = storageGet(AGENT_AUTO_APPROVE_KEY) === "1";
  let agentTools = null;
  // Settles with the first dashboard.json, so an agent calling in straight after load waits for it.
  let resolveFirstLoad;
  const firstLoad = new Promise((resolve) => (resolveFirstLoad = resolve)); // { sync } once web/webmcp.js has registered against a browser that has WebMCP

  function startAgentTools() {
    const webmcp = window.equityWatchWebMcp;
    if (!webmcp?.supported()) return;
    agentTools = webmcp.start({
      dashboard: () => current,
      loaded: () => firstLoad,
      alerts: async () => {
        await ensureAlerts(true);
        return alertsDoc;
      },
      log: async () => {
        await ensureLog(true);
        return logDoc;
      },
      vault: () => vaultData,
      canEdit,
      canEditHoldings,
      holdingsShared: () => agentHoldings,
      autoApprove: () => agentAutoApprove,
      pending: () => pendingOps,
      scheduleText: nextCheckText,
      loginExpiredSince: authExpiredSince,
      parseVolume,
      formatVolume,
      submit: async (op, meta) => {
        const ok = await submitOp(op, meta);
        return ok ? { ok: true, id: lastSubmit.id } : { ok: false, error: lastSubmit.error ?? "unknown error" };
      },
    });
    $("agent-holdings").addEventListener("change", (e) => {
      agentHoldings = e.target.checked;
      storageSet(AGENT_HOLDINGS_KEY, agentHoldings ? "1" : "0");
      syncAgentTools();
    });
    // Turning asking off takes a person's click, as approving does in the dialog.
    // Checked on the click: a scripted element.click() still fires a trusted change.
    $("agent-auto-approve").addEventListener("click", (e) => {
      if (e.target.checked && !e.isTrusted) e.preventDefault();
    });
    $("agent-auto-approve").addEventListener("change", (e) => {
      agentAutoApprove = e.target.checked;
      storageSet(AGENT_AUTO_APPROVE_KEY, agentAutoApprove ? "1" : "0");
    });
  }

  function syncAgentTools() {
    if (agentTools === null) return;
    // Offered only where it can matter: a vault that is open.
    $("agent-holdings-label").hidden = !canEditHoldings();
    $("agent-holdings").checked = agentHoldings;
    $("agent-auto-approve-label").hidden = !canEdit();
    $("agent-auto-approve").checked = agentAutoApprove;
    agentTools.sync();
  }

  function notice(text, ok, alertId = null) {
    const el = h(
      "div",
      { class: `toast ${ok ? "ok" : "bad"}`, role: "status" },
      h("div", { class: alertId ? "t-body" : null, onclick: alertId ? () => (location.hash = alertHash(alertId)) : null, text }),
      h("button", { "aria-label": "Dismiss", text: "×", onclick: () => el.remove() })
    );
    $("toasts").append(el);
    setTimeout(() => el.remove(), ok ? 7_500 : 30_000);
  }

  // What the last submitOp did, for callers that need the reason and not just
  // the boolean (the WebMCP tools tell an agent why a change wasn't queued).
  // Every other caller only branches on the return value, so this stays out of it.
  let lastSubmit = { id: null, error: null };

  async function submitOp(op, { symbol, symbols = null, alertId = null, revisitId = null, summary }) {
    const body = { ...op, id: crypto.randomUUID(), createdAt: new Date().toISOString() };
    lastSubmit = { id: body.id, error: null };
    let resp;
    try {
      resp = await fetch("api/ops", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${opsToken}` },
        body: JSON.stringify(body),
      });
    } catch (err) {
      lastSubmit.error = `the request failed (${err.message})`;
      notice(`Couldn't queue ${summary} (${err.message}).`, false);
      return false;
    }
    if (resp.status === 401) {
      lastSubmit.error = "the ops token was rejected, so editing is locked again";
      setToken(null);
      notice("The ops token was rejected. Unlock editing with the right one.", false);
      return false;
    }
    if (resp.status !== 202) {
      let reason = `HTTP ${resp.status}`;
      try {
        reason = (await resp.json()).error ?? reason;
      } catch {
        /* not JSON */
      }
      lastSubmit.error = reason;
      notice(`Couldn't queue ${summary}: ${reason}.`, false);
      return false;
    }
    syncPending(); // another tab may have queued something while the request was out
    // `symbols`: an op that changes several (stops.update), so each position's row shows it pending.
    pendingOps.push({ id: body.id, type: body.type, symbol, ...(symbols ? { symbols } : {}), alertId, revisitId, summary, queuedAt: body.createdAt });
    savePending();
    notice(`Queued: ${summary}. It applies at the next scheduled check.`, true);
    rerenderOps();
    return true;
  }

  function resolvePending(results, processedThrough) {
    syncPending();
    if (pendingOps.length === 0) return;
    // A drain applies everything queued before it started, so anything older
    // than the watermark is done even when its result is no longer published
    // (the document keeps only the most recent ones). The rule lives in
    // web/webmcp.js, which the MCP server settles its own pending list with.
    // A sent order has its result already; only the vault's Webull read settles it (settleSentOrders).
    const { done, processed, waiting } = window.equityWatchWebMcp.settlePending(pendingOps.filter((p) => !orderSent(p)), results, processedThrough);
    if (done.length === 0 && processed.length === 0) return;
    const kept = new Set(waiting.map((p) => p.id));
    pendingOps = pendingOps.filter((p) => orderSent(p) || kept.has(p.id));
    savePending();
    if (processed.length === 1) {
      notice(`${processed[0].summary}: applied. Its result is no longer published.`, true);
    } else if (processed.length > 1) {
      notice(`${processed.length} earlier changes were applied. Their results are no longer published.`, true);
    }
    for (const { pending: p, result: r } of done) {
      // Holdings results are published, so they carry no sizes or prices; the
      // page's own summary of what it sent says what was applied.
      const okText = isHoldingsOp(p) ? `Applied: ${p.summary}.` : r.message;
      notice(r.ok ? okText : `${p.summary} rejected: ${r.message}`, r.ok, r.ok ? r.alertId : p.alertId);
    }
    ensureAlerts(true);
    refreshVault();
    rerenderOps();
  }

  // How far past the expected drain to wait before calling it late rather than
  // merely due: at a 15 min cadence a run that slips a few minutes is normal.
  const OPS_OVERDUE_FACTOR = 2;

  /**
   * When the machine's Schwab login expired, or null while it is healthy.
   *
   * This outranks every other schedule signal on the page. The task may still
   * be running perfectly on its 15-minute grid, but without a login it fetches
   * no quotes, so `alert check` evaluates nothing and queued adds and level
   * edits cannot apply (both need a live price to place a level against). The
   * page must not project a next check that will not do anything.
   */
  const authExpiredSince = () => current?.opsAuthExpiredSince ?? null;

  // Changes to the alert itself. A pending dismiss names the alert too, but
  // leaves it untouched, so it must not read as "edit pending" on the alert.
  // A pending revisit.apply DOES change it - re-levelling is an edit by
  // another name - so it belongs here and a dismiss still does not.
  const CHANGES_ALERT = (p) => p.type.startsWith("alert.") || p.type === "revisit.apply" || p.type === "holdings.cover";
  const pendingFor = (alertId) => pendingOps.filter((p) => p.alertId === alertId && CHANGES_ALERT(p));
  const pendingTag = (alertId) => {
    const queued = pendingFor(alertId);
    if (queued.length === 0) return null;
    const label = queued.some((p) => p.type === "alert.remove")
      ? "remove pending"
      : queued.some((p) => p.type === "revisit.apply")
        ? "apply pending"
        : "edit pending";
    return h("span", { class: "tag pending", text: label });
  };
  const dismissPending = (revisitId) => pendingOps.some((p) => p.type === "revisit.dismiss" && p.revisitId === revisitId);
  // Matched by revisitId, like a dismiss: a re-level names the alert but
  // changes only the entry's suggestion, so it is not an edit of the alert.
  const relevelPending = (revisitId) => pendingOps.some((p) => p.type === "revisit.relevel" && p.revisitId === revisitId);
  const applyPending = (revisitId) => pendingOps.some((p) => p.type === "revisit.apply" && p.revisitId === revisitId);
  /** Any queued change to this entry: while one is waiting, no second one should be offered. */
  const revisitBusy = (revisitId) => dismissPending(revisitId) || relevelPending(revisitId) || applyPending(revisitId);
  const coverPending = (symbol) => pendingOps.some((p) => p.type === "holdings.cover" && p.symbol === symbol);

  function renderPending() {
    renderPendingList($("ops-pending"), pendingOps.filter((p) => !isHoldingsOp(p)));
    renderPendingList($("holdings-pending"), pendingOps.filter(isHoldingsOp));
    renderRailPending();
  }

  /**
   * Where a pending change came from: the fire it acts on, the alert it
   * edits, or the position it touches. An add has no alert yet, so it goes to
   * the Alerts view, where its pending row is.
   */
  function pendingHash(p) {
    if (p.revisitId) return triggerHash(p.revisitId);
    if (p.alertId) return alertHash(p.alertId);
    if (isHoldingsOp(p)) return p.symbol ? holdingsHash(p.symbol) : "#/holdings";
    return "#/alerts";
  }

  /**
   * The rail's drawer of everything this browser has queued and not yet seen
   * applied, so a change can be found again after its toast is gone. It is
   * pendingOps, not the SQS queue: the page can't read the queue, and what it
   * knows is what it sent. Closed by default, and absent when nothing waits.
   */
  function renderRailPending() {
    const box = $("rail-pending");
    box.hidden = pendingOps.length === 0;
    if (box.hidden) {
      box.open = false;
      return;
    }
    $("rail-pending-summary").textContent = `${pendingOps.length} pending ${pendingOps.length === 1 ? "change" : "changes"}`;
    $("rail-pending-list").replaceChildren(
      ...pendingOps.map((p) =>
        h(
          "li",
          {},
          h("a", { href: pendingHash(p), title: `Queued ${new Date(p.queuedAt).toLocaleString()}`, text: p.summary }),
          muted(` · ${ago(p.queuedAt)}`)
        )
      )
    );
  }

  /**
   * Stops this page waiting on one change. It is local: the op stays on the
   * queue and still applies, but no toast will say so, since the page is no
   * longer watching for its result.
   */
  function forgetButton(p, className = null) {
    return h("button", {
      class: className,
      text: "Forget",
      title: "Stop waiting for this result here. The change stays queued.",
      onclick: () => {
        syncPending();
        pendingOps = pendingOps.filter((x) => x.id !== p.id);
        savePending();
        rerenderOps();
      },
    });
  }

  function renderPendingList(box, items) {
    box.hidden = items.length === 0;
    const schedule = items.some((p) => !orderSent(p)) ? opsScheduleNote() : null;
    const rows = [
      ...items.map((p) =>
        h(
          "div",
          { class: "pending-row" },
          h("span", { class: "tag pending", text: orderSent(p) ? "sent" : "pending" }),
          p.summary,
          muted(orderSent(p) ? `· sent ${ago(p.sentAt)}, shown here after the next Webull read` : `· queued ${ago(p.queuedAt)}`),
          forgetButton(p)
        )
      ),
    ];
    // One line under the list rather than one per row: every pending op is
    // waiting on the same next drain. Filtered, because replaceChildren renders
    // a null argument as the text "null".
    if (schedule) rows.push(schedule);
    box.replaceChildren(...rows);
  }

  /**
   * When the queued changes are expected to apply.
   *
   * projectedNextCheck says when: the scheduler's own next-run time
   * (`opsNextCheckAt`, passed in by scripts/check-and-publish.ps1, so at 18:10
   * it is tomorrow's 01:55, not 18:25), stepped forward by the measured
   * cadence once a quiet run has let it pass. Past the overdue allowance it
   * warns instead. Saying "applies at 11:40" forever would be a lie: the run
   * is late, or the task is outside its window or stopped.
   *
   * Market hours deliberately play no part. `ops pull` has no hours gate, so a
   * queued edit lands at the next check whether or not the market is open.
   */
  function opsScheduleNote() {
    const since = authExpiredSince();
    if (since !== null) {
      return h("div", {
        class: "note warn",
        text: `⚠ Waiting on the Schwab login, which expired ${ago(since)}. Queued changes keep their place and apply at the first check after it is renewed.`,
      });
    }
    const next = projectedNextCheck();
    if (next !== null) return h("div", { class: "note", text: `Applies at the next check, ${when(next)} (${until(next)}).` });
    const last = current?.opsProcessedThrough ?? null;
    if (last === null) return h("div", { class: "note", text: "Applied by the next scheduled check." });
    const interval = current?.opsIntervalMinutes ?? null;
    if (interval === null) {
      // Too few drains recorded to name a cadence; the watermark still says
      // whether anything is running at all.
      return h("div", { class: "note", text: `Applied by the next scheduled check. Last check ${ago(last)}.` });
    }
    if (!checkIsOverdue()) return h("div", { class: "note", text: "Applies at the next check, due now." });
    return h("div", {
      class: "note warn",
      text: `⚠ No check since ${when(last)} (${ago(last)}), and they run about every ${interval} min. The scheduled task may be outside its daily window or stopped — queued changes keep waiting until it runs.`,
    });
  }

  /**
   * A labelled form control.
   *
   * The label references the control by id rather than wrapping it. Wrapping
   * associates them too, but then the label's *text* is its whole text
   * content — which for a `<select>` includes every option. A "Kind" select
   * offering "Price level" therefore answered to the name "Level" as well,
   * colliding with the actual Level field (and with anything else matching by
   * accessible name, screen readers included). Keep the control a sibling.
   */
  let fieldSeq = 0;
  const field = (label, input) => {
    if (!input.id) input.id = `field-${++fieldSeq}`;
    return h("div", { class: "field" }, h("label", { for: input.id, text: label }), input);
  };
  const numberInput = (value, attrs = {}) => h("input", { type: "number", step: "any", min: "0", inputmode: "decimal", value: value ?? "", ...attrs });
  function directionSelect(value) {
    const select = h("select", {}, ...["up", "down", "either"].map((d) => h("option", { value: d, text: DIRECTION_LABEL[d] })));
    select.value = value ?? "up";
    return select;
  }
  // Page-side checks are only for quick feedback. The worker is the authority.
  const positive = (raw) => {
    const n = Number(raw);
    return raw.trim() !== "" && Number.isFinite(n) && n > 0 ? n : null;
  };

  /** An optional number field: "" means unset, anything else must be positive. */
  const optionalPositive = (input) => (input.value.trim() === "" ? undefined : positive(input.value));

  // Worded once, because three forms ask for it and should not drift apart.
  const COVERED_SHARES_ERROR = "Shares covered must be above 0, or empty for all.";

  /**
   * The three fields every lot needs, checked in one order by both the add form
   * and the per-lot edit form. Returns the parsed values, or the first thing
   * wrong with them.
   */
  function readLotCore(shares, basis, date) {
    const count = positive(shares.value);
    if (count === null) return { error: "Enter shares above 0." };
    const basisPerShare = positive(basis.value);
    if (basisPerShare === null) return { error: "Enter a basis per share above 0." };
    if (!date.value) return { error: "Enter the purchase date." };
    return { count, basisPerShare, purchaseDate: date.value };
  }

  function renderAddForm() {
    const slot = $("alert-add");
    slot.hidden = !canEdit();
    if (!canEdit()) return;
    if (addFormEl) {
      if (!slot.contains(addFormEl)) slot.replaceChildren(addFormEl);
      return;
    }
    const symbol = h("input", { type: "text", placeholder: "GMED", autocapitalize: "characters", autocomplete: "off", spellcheck: "false", maxlength: "16" });
    // Both groups of controls are shared with the Edit form, so the two offer
    // the same choices and reject the same input in the same words.
    const kindFields = buildKindFields("static");
    const volumeFields = buildVolumeFields(null);
    const error = h("span", { class: "form-error" });
    const button = h("button", { type: "submit", text: "Add alert" });
    const syncVolume = () => {
      for (const f of volumeFields.fields) f.hidden = kindFields.isTouch();
    };
    addFormEl = h(
      "form",
      {
        class: "ops-form card",
        onchange: syncVolume,
        onsubmit: async (e) => {
          e.preventDefault();
          error.textContent = "";
          const sym = symbol.value.trim().toUpperCase();
          if (!sym) return (error.textContent = "Enter a symbol.");
          const kindRead = kindFields.read();
          if (kindRead.error) return (error.textContent = kindRead.error);
          const read = kindFields.isTouch() ? { volume: null } : volumeFields.read();
          if (read.error) return (error.textContent = read.error);
          const volume = read.volume;
          if (kindRead.volumeOnly && volume === null) return (error.textContent = "Set a volume condition: it is all a volume-only alert watches.");
          const params = { symbol: sym, ...kindRead.params, ...(volume === null ? {} : volumeParams(volume)) };
          const summary = kindRead.volumeOnly
            ? `add ${sym} volume ${volumeConditionText(volume)}`
            : `add ${sym} ${kindRead.describe}` + (volume === null ? "" : ` with volume ${volumeConditionText(volume)}`);
          button.disabled = true;
          const queued = await submitOp({ type: "alert.add", params }, { symbol: sym, summary });
          button.disabled = false;
          if (queued) {
            symbol.value = "";
            kindFields.reset();
            volumeFields.reset();
            syncVolume();
          }
        },
      },
      h("strong", { class: "form-title", text: "New alert" }),
      field("Symbol", symbol),
      ...kindFields.fields,
      ...volumeFields.fields,
      button,
      error,
      h("div", { class: "note", text: "Applied at the next scheduled check, against a live quote. A level at the current price is rejected." })
    );
    slot.replaceChildren(addFormEl);
  }

  /**
   * The Edit form for one alert. `revisitId` is set when the form is shown in
   * a trigger's details panel, and only affects wording: the edit itself is
   * identical either way, because any edit closes every open entry on the
   * alert, so the op never names one. It is part of the reuse key, so the same
   * alert's form is rebuilt when it is opened from the other drawer.
   */
  /**
   * `remove` puts the alert's Remove in the form's foot, beside Queue edit
   * (the alert drawer, 2026-10-27): up among Chart, Add lot and Buy it read
   * as removing the holding.
   */
  function editSection(a, revisitId = null, slot = "drawer", { remove = false } = {}) {
    if (!canEdit()) return null;
    const removeButton = remove ? removeAlertButton(a) : null;
    // In a trigger's panel, a queued dismiss or re-level of that fire too: they
    // don't change the alert, but the rail's pending drawer links them here.
    const queued = pendingOps.filter(
      (p) => (p.alertId === a.id && CHANGES_ALERT(p)) || (revisitId !== null && p.revisitId === revisitId && !CHANGES_ALERT(p))
    );
    const pending = queued.map((p) =>
      h("p", { class: "note" }, h("span", { class: "tag pending", text: "pending" }), ` ${p.summary}, queued ${ago(p.queuedAt)} `, forgetButton(p, "inline-link"))
    );
    // The drawer is where a revisit-queue edit is made, so it is where "when
    // does this land?" gets asked first.
    if (queued.length > 0) pending.push(opsScheduleNote());
    // An MA alert is editable now that AlertRow carries its parameters to
    // prefill from; without them the form would rewrite the spec on save.
    if (a.kind === "ma" && !a.ma) {
      return [
        ...pending,
        h("p", { class: "note", text: "This alert was published before the page could edit moving averages. Use alert edit in the CLI, or wait for the next publish." }),
        ...(removeButton ? [h("div", { class: "actions" }, removeButton)] : []),
      ];
    }
    // Reuse the form while the alert is unchanged; rebuild it once an edit has landed.
    let form = editForms.get(slot);
    if (form?.alertId !== a.id || form.condition !== a.condition || form.revisitId !== revisitId) {
      form = { alertId: a.id, condition: a.condition, revisitId, el: buildEditForm(a, revisitId) };
      editForms.set(slot, form);
    }
    // The form is kept between renders, so the button is set each time: it goes once a remove is pending.
    form.el.querySelector(".remove-slot").replaceChildren(...(removeButton ? [removeButton] : []));
    // Any edit takes the symbol's open fires off the queue (closeRevisitsForSymbol
    // in the worker), wherever it is made. Say so before it happens.
    const open = (current?.revisitQueue ?? []).filter((r) => r.symbol === a.symbol).length;
    const closes =
      open === 0 ? null : h("p", { class: "note", text: `Saving an edit also takes ${open === 1 ? `${a.symbol}'s open fire` : `${a.symbol}'s ${open} open fires`} off the revisit queue.` });
    return [...pending, ...(closes ? [closes] : []), form.el];
  }

  const VOLUME_WINDOW_RE = /^\d+(\.\d+)?[smhd]$/;
  const sameVolume = (x, y) =>
    (x?.threshold ?? null) === (y?.threshold ?? null) &&
    (x?.ratio ?? null) === (y?.ratio ?? null) &&
    (x?.mode === "period" ? `${x.periodValue}${x.periodUnit}` : "") === (y?.mode === "period" ? `${y.periodValue}${y.periodUnit}` : "");
  const volumeConditionText = (v) =>
    `${v.ratio !== undefined ? `≥ ${v.ratio}x normal` : `≥ ${formatVolume(v.threshold)} shares`} ${v.mode === "period" ? `over ${v.periodValue}${v.periodUnit}` : "today"}`;

  /**
   * The Volume / Volume at least / Over controls, shared by the New alert form
   * and the Edit form so both offer the same choices and reject the same input.
   *
   * `existing` is the alert's current VolumeCondition, or null on a new alert.
   * `read()` returns { volume } - null meaning no condition - or { error }.
   */
  function buildVolumeFields(existing) {
    const kind = h(
      "select",
      {},
      h("option", { value: "none", text: "No volume condition" }),
      h("option", { value: "ratio", text: "× normal volume" }),
      h("option", { value: "shares", text: "Shares" })
    );
    kind.value = existing === null ? "none" : existing.ratio !== undefined ? "ratio" : "shares";
    // Text, not number: an <input type="number"> reports "" for "2.5M", so the
    // shorthand would be silently swallowed. Prefilled with volumeInputValue so
    // saving an untouched form sends back exactly the threshold it opened with.
    const amount = h("input", {
      type: "text",
      inputmode: "decimal",
      autocomplete: "off",
      spellcheck: "false",
      value: existing === null ? "" : existing.ratio !== undefined ? String(existing.ratio) : volumeInputValue(existing.threshold),
    });
    // A select, not a free-text spec: the accepted shape ("30m", "2h") was
    // only ever stated in a placeholder, and the useful windows are a short
    // list. Values are the `Nunit` spec the worker takes, so read() is
    // unchanged and "" still means today.
    //
    // Nothing above four days appears in *sub-day* units on purpose. A
    // sub-day window fetches `ceil(days) + 1` days of 1-minute bars, and
    // Schwab's periodType=day only accepts 1-5 or 10 - so "120h" asks for 6
    // and fails on every check (see CLAUDE.md). Day-unit windows don't go
    // near that: getDailyBars asks for a date range, not a period count,
    // which is why 10 days is offered as "10d" and not as "240h".
    const WINDOW_OPTIONS = [
      ["", "Day"],
      ["15m", "Last 15 minutes"],
      ["30m", "Last 30 minutes"],
      ["1h", "Last hour"],
      ["2h", "Last 2 hours"],
      ["4h", "Last 4 hours"],
      ["1d", "Last day"],
      ["2d", "Last 2 days"],
      ["5d", "Last 5 days"],
      ["10d", "Last 10 days"],
    ];
    const current = existing?.mode === "period" ? `${existing.periodValue}${existing.periodUnit}` : "";
    const windowSelect = h("select", { class: "volume-window" }, ...WINDOW_OPTIONS.map(([value, text]) => h("option", { value, text })));
    // An alert set from the CLI can hold a window this list doesn't offer
    // ("45s"). Keep it rather than snapping it to Day, which would be an
    // edit nobody asked for on a form opened only to read.
    if (current !== "" && !WINDOW_OPTIONS.some(([value]) => value === current)) {
      windowSelect.append(h("option", { value: current, text: `Last ${current}` }));
    }
    windowSelect.value = current;
    const PLACEHOLDER = { ratio: "e.g. 1.5", shares: "e.g. 2.5M", none: "" };
    // What "normal" means depends on the window, because the worker measures
    // it differently for each (src/alerts/volumeBaseline.ts). Keep in step.
    const normalNote = h("p", { class: "volume-note" });
    const clockBefore = (endMinutes, count, unit) => {
      const back = unit === "h" ? count * 60 : unit === "m" ? count : count / 60;
      const start = endMinutes - back;
      const hh = Math.floor(start / 60);
      const mm = Math.floor(start % 60);
      return `${hh}:${String(mm).padStart(2, "0")}`;
    };
    const normalText = () => {
      const win = windowSelect.value;
      if (win === "" || win === "today") {
        return "Normal is this stock's average full-day volume over the last 20 trading days. Today's volume builds up through the session, so a high multiple is rarely reached before midday.";
      }
      const count = Number(win.slice(0, -1));
      const unit = win.slice(-1);
      if (unit === "d") {
        const span = count === 1 ? "day" : `${count}-day stretch`;
        return `Normal is the volume this stock usually trades in a ${span}: the average over rolling ${count === 1 ? "one-day" : `${count}-day`} windows of recent trading history.`;
      }
      const names = { s: "second", m: "minute", h: "hour" };
      const span = count === 1 ? names[unit] : `${count} ${names[unit]}s`;
      return `Normal is the volume this stock usually trades in the ${span} up to the time of each check: the average of that same stretch of the clock over the last 10 trading days. At 10:45 it is compared with what traded from ${clockBefore(10 * 60 + 45, count, unit)} to 10:45 in past sessions.`;
    };
    const sync = () => {
      amount.placeholder = PLACEHOLDER[kind.value];
      amount.disabled = kind.value === "none";
      windowSelect.disabled = kind.value === "none";
      normalNote.textContent = normalText();
      normalNote.classList.toggle("off", kind.value !== "ratio");
    };
    kind.addEventListener("change", sync);
    windowSelect.addEventListener("change", sync);
    sync();

    const read = () => {
      if (kind.value === "none") return { volume: null };
      // Shares take the K/M/B shorthand; a ratio is a bare multiple, where a
      // suffix would mean nothing ("1.5M x normal volume").
      const isRatio = kind.value === "ratio";
      const value = isRatio ? positive(amount.value) : parseVolume(amount.value);
      if (value === null) {
        return { error: isRatio ? "Enter a multiple above 0, e.g. 1.5." : "Enter a share count above 0, e.g. 2.5M." };
      }
      // Still checked, because a window preserved off an alert reaches here
      // as an option value the page didn't author.
      const win = windowSelect.value.trim().toLowerCase();
      if (win !== "" && win !== "today" && !VOLUME_WINDOW_RE.test(win)) {
        return { error: 'Volume window: leave empty for today, or e.g. "30m", "2h", "1d".' };
      }
      const period = win === "" || win === "today" ? null : { periodValue: Number(win.slice(0, -1)), periodUnit: win.slice(-1) };
      return {
        volume: { ...(isRatio ? { ratio: value } : { threshold: value }), ...(period ? { mode: "period", ...period } : { mode: "today" }) },
      };
    };

    const reset = () => {
      kind.value = "none";
      amount.value = "";
      windowSelect.value = "";
      sync();
    };

    return { fields: [field("Volume", kind), field("Volume at least", amount), field("Over", windowSelect), normalNote], read, reset };
  }

  // Kept in step with MA_TIMEFRAMES in src/indicators/movingAverage.ts; the
  // worker's parseMaSpec is the authority and rejects anything else.
  const MA_TIMEFRAMES = [
    ["1D", "Daily"],
    ["1W", "Weekly"],
    ["15m", "15-minute"],
    ["5m", "5-minute"],
    ["2m", "2-minute"],
    ["1m", "1-minute"],
  ];

  /**
   * What kind of alert, and the fields that kind needs.
   *
   * The add form used to send only `{symbol, level, direction}`, so a trailing
   * or moving-average alert could not be created from the page at all - even
   * though `ADD_KEYS` (src/ops/validate.ts), the Lambda and the worker have
   * always accepted every field for them. That was a gap in this form and
   * nowhere else.
   *
   * Shared with the Edit form for the reason buildVolumeFields is shared: both
   * have to offer the same choices and reject the same input in the same
   * words, and it is this parse that decides what reaches the worker.
   *
   * `read()` returns { params, describe } or { error }. It never decides the
   * conflict policy or validates against a live price; the worker does both.
   */
  function buildKindFields(existing) {
    const kind = h(
      "select",
      {},
      h("option", { value: "static", text: "Price level" }),
      h("option", { value: "trailing", text: "Trailing from a high/low" }),
      h("option", { value: "ma", text: "Moving average" }),
      h("option", { value: "volume", text: "Volume only" })
    );
    kind.value = existing ?? "static";

    const level = numberInput(null, { placeholder: "80.50" });
    const direction = directionSelect("up");

    // A trailing alert starts from the live price when the worker adds it, so
    // the page asks only which way to watch and how far.
    const trailDirection = h(
      "select",
      {},
      h("option", { value: "up", text: "A rise off the low" }),
      h("option", { value: "down", text: "A fall off the high" })
    );
    const trailType = h("select", {}, h("option", { value: "percent", text: "Percent" }), h("option", { value: "amount", text: "Dollars" }));
    const trailValue = numberInput(null, { placeholder: "3" });

    const maType = h("select", {}, h("option", { value: "sma", text: "SMA" }), h("option", { value: "ema", text: "EMA" }));
    const maPeriod = numberInput(200, { placeholder: "200" });
    const maTimeframe = h("select", {}, ...MA_TIMEFRAMES.map(([value, text]) => h("option", { value, text })));
    const maTrigger = h("select", {}, h("option", { value: "cross", text: "Crosses it" }), h("option", { value: "touch", text: "Touches it" }));
    // A cross watches a direction; a touch watches which side price came from.
    // They are different questions, so the worker rejects the wrong one for
    // the trigger ("--direction applies to crosses", "--from applies to
    // touches") and the form shows only the one that applies.
    const maFrom = h("select", {}, ...["above", "below", "either"].map((v) => h("option", { value: v, text: v === "either" ? "Either side" : `From ${v}` })));
    maFrom.value = "either";
    const maDirection = h("select", {}, h("option", { value: "up", text: "Crosses up" }), h("option", { value: "down", text: "Crosses down" }));

    const groups = {
      static: [field("Level", level), field("Fires on", direction)],
      trailing: [field("Watch for", trailDirection), field("Trail by", trailType), field("Distance", trailValue)],
      ma: [
        field("Average", maType),
        field("Period", maPeriod),
        field("Bars", maTimeframe),
        field("Fires when price", maTrigger),
        field("Direction", maDirection),
        field("Approached", maFrom),
      ],
    };

    const sync = () => {
      for (const [name, fields] of Object.entries(groups)) {
        for (const f of fields) f.hidden = name !== kind.value;
      }
      // Within the MA group, one of Direction / Approached at a time.
      groups.ma[4].hidden = kind.value !== "ma" || maTrigger.value !== "cross";
      groups.ma[5].hidden = kind.value !== "ma" || maTrigger.value !== "touch";
    };
    kind.addEventListener("change", sync);
    maTrigger.addEventListener("change", sync);
    sync();

    // `volumeOnly` tells the caller the volume condition is the whole alert,
    // so it is required rather than optional.
    const read = () => {
      if (kind.value === "volume") return { params: {}, describe: "volume only", volumeOnly: true };
      if (kind.value === "static") {
        const lvl = positive(level.value);
        if (lvl === null) return { error: "Enter a level above 0." };
        return { params: { level: lvl, direction: direction.value }, describe: `${DIRECTION_LABEL[direction.value].toLowerCase()} ${lvl}` };
      }
      if (kind.value === "trailing") {
        const v = positive(trailValue.value);
        if (v === null) return { error: "Enter a trail distance above 0." };
        const isPct = trailType.value === "percent";
        const up = trailDirection.value === "up";
        return {
          params: { direction: trailDirection.value, ...(isPct ? { trailPercent: v } : { trailAmount: v }) },
          describe: `${isPct ? `${v}%` : `$${v}`} ${up ? "off the low" : "off the high"}`,
        };
      }
      const period = positive(maPeriod.value);
      if (period === null || !Number.isInteger(period)) return { error: "Enter a whole period above 0, e.g. 200." };
      const spec = `${maType.value}${period}@${maTimeframe.value}`;
      const isCross = maTrigger.value === "cross";
      return {
        params: { ma: spec, ...(isCross ? { direction: maDirection.value } : { touch: true, from: maFrom.value }) },
        describe: `${spec} ${isCross ? `cross ${maDirection.value}` : `touch from ${maFrom.value}`}`,
      };
    };

    const reset = () => {
      level.value = "";
      trailValue.value = "";
    };

    return {
      fields: [field("Kind", kind), ...Object.values(groups).flat()],
      read,
      reset,
      // A touch can't carry a volume condition (TOUCH_VOLUME in the worker).
      isTouch: () => kind.value === "ma" && maTrigger.value === "touch",
    };
  }

  const MA_FROM_LABEL = { above: "From above", below: "From below", either: "Either side" };
  // A cross's `from` is the side it crosses from, so "below" is a cross up.
  const MA_CROSS_DIRECTION = { below: "up", above: "down", either: "either" };
  // What a price, trailing or volume alert becomes when the Edit form's Kind
  // is switched to a moving average: the add form's defaults.
  const NEW_MA = { maType: "sma", period: 200, timeframe: "1D", trigger: "cross", from: "below", marginPct: 0.25 };
  const maSpecText = (maType, period, timeframe) =>
    `${maType.toUpperCase()} ${period} on ${MA_TIMEFRAMES.find(([v]) => v === timeframe)[1].toLowerCase()} bars`;

  /**
   * The Edit form's moving-average controls, prefilled from `AlertRow.ma` and
   * sending only what changed.
   *
   * Separate from `buildKindFields` because an edit is a different job from an
   * add: an add states everything, while an edit must send nothing for a field
   * left alone. The alternative — reusing the add controls and always sending
   * the whole spec — would rewrite `marginPct` and `from` on any edit that
   * only meant to change the period.
   *
   * With `ma` null the alert is not a moving average yet and the Kind select
   * is turning it into one. Then everything is sent, like an add: the worker
   * (editAlert) needs the spec, and a cross's direction or a touch's band.
   */
  function buildMaFields(ma) {
    const converting = ma === null;
    const was = ma ?? NEW_MA;
    const maType = h("select", {}, h("option", { value: "sma", text: "SMA" }), h("option", { value: "ema", text: "EMA" }));
    maType.value = was.maType;
    const period = numberInput(was.period, { placeholder: "200" });
    const timeframe = h("select", {}, ...MA_TIMEFRAMES.map(([value, text]) => h("option", { value, text })));
    timeframe.value = was.timeframe;
    const trigger = h("select", {}, h("option", { value: "cross", text: "Crosses it" }), h("option", { value: "touch", text: "Touches it" }));
    trigger.value = was.trigger;
    // A cross from "either" fires both ways. The worker takes only up or down
    // for a cross, so Either is offered only to keep an existing one as it is.
    const wasCrossDir = was.trigger === "cross" ? MA_CROSS_DIRECTION[was.from] : "up";
    const direction = h(
      "select",
      {},
      h("option", { value: "up", text: "Crosses up" }),
      h("option", { value: "down", text: "Crosses down" }),
      wasCrossDir === "either" ? h("option", { value: "either", text: "Either way" }) : null
    );
    direction.value = wasCrossDir;
    const from = h("select", {}, ...["above", "below", "either"].map((v) => h("option", { value: v, text: MA_FROM_LABEL[v] })));
    from.value = was.trigger === "touch" ? was.from : "either";
    const margin = numberInput(was.marginPct, { placeholder: "0.25" });

    const directionField = field("Direction", direction);
    const fromField = field("Approached", from);
    const marginField = field("Touch band %", margin);
    const sync = () => {
      const isTouch = trigger.value === "touch";
      directionField.hidden = isTouch;
      fromField.hidden = !isTouch;
      marginField.hidden = !isTouch;
    };
    trigger.addEventListener("change", sync);
    sync();

    const collect = () => {
      const params = {};
      const changes = [];
      const p = positive(period.value);
      if (p === null || !Number.isInteger(p)) return { error: "Enter a whole period above 0, e.g. 200." };
      const spec = `${maType.value}${p}@${timeframe.value}`;
      const isTouch = trigger.value === "touch";
      const m = isTouch ? positive(margin.value) : null;
      if (isTouch && m === null) return { error: "Enter a touch band above 0, e.g. 0.25." };

      if (converting) {
        params.ma = spec;
        if (isTouch) Object.assign(params, { touch: m, from: from.value });
        else params.direction = direction.value;
        const how = isTouch ? `fires on a touch within ${m}% ${MA_FROM_LABEL[from.value].toLowerCase()}` : `fires crossing ${direction.value}`;
        return { params, changes: [`becomes ${maSpecText(maType.value, p, timeframe.value)}, ${how}`] };
      }

      const wasSpec = `${ma.maType}${ma.period}@${ma.timeframe}`;
      if (spec !== wasSpec) {
        params.ma = spec;
        changes.push(`${wasSpec} → ${spec}`);
      }
      const wasTouch = ma.trigger === "touch";
      if (isTouch) {
        // `touch` carries the margin, so it is sent whenever either moved or
        // the alert is becoming a touch.
        if (!wasTouch || m !== ma.marginPct) {
          params.touch = m;
          changes.push(wasTouch ? `touch band ${ma.marginPct}% → ${m}%` : `cross → touch within ${m}%`);
        }
        if (!wasTouch || from.value !== ma.from) {
          params.from = from.value;
          changes.push(`approached ${MA_FROM_LABEL[from.value].toLowerCase()}`);
        }
      } else if (wasTouch) {
        // Going the other way has no flag: a direction on a moving average
        // means a cross, so stating one is what turns a touch into a cross.
        if (direction.value === "either") return { error: "Choose up or down for the cross." };
        params.direction = direction.value;
        changes.push(`touch → cross ${direction.value}`);
      } else if (direction.value !== wasCrossDir) {
        params.direction = direction.value;
        changes.push(`cross ${wasCrossDir === "either" ? "either way" : wasCrossDir} → ${direction.value}`);
      }
      return { params, changes };
    };

    return {
      fields: [field("Average", maType), field("Period", period), field("Bars", timeframe), field("Fires when price", trigger), directionField, fromField, marginField],
      collect,
      sync,
      trigger,
      isTouch: () => trigger.value === "touch",
    };
  }

  /** An op's volume params, from what buildVolumeFields read. */
  function volumeParams(volume) {
    const params = volume.ratio !== undefined ? { volumeRatio: volume.ratio } : { volumeAtLeast: volume.threshold };
    if (volume.mode === "period") params.volumePeriod = `${volume.periodValue}${volume.periodUnit}`;
    return params;
  }

  /**
   * One form for price and volume whatever the alert is now (the user's call,
   * 2026-09-18): a static or volume alert shows both a level and a volume
   * condition, so volume can be added to a price alert and a price level to a
   * volume alert. Leaving the level empty makes a volume-only alert; the
   * worker (editAlert) does the conversion, keeping the id and history.
   *
   * Since 2026-10-02 the same goes for trailing: the Kind select switches a
   * price or volume alert to trailing (from the live price, when the edit
   * lands) and a trailing alert back to a level. Its trail is prefilled from
   * AlertRow.trail, so saving it untouched is "Nothing changed."
   *
   * And a price, trailing or volume alert can become a moving average. A
   * cross keeps its volume condition; a touch can't have one, so it is
   * dropped. Since 2026-10-27 the way back is offered too (the user's call:
   * an edit is a change of mind about the symbol, like an add): a moving
   * average can become any of the other kinds, and a cross's volume goes along.
   *
   * *Volume only* is a Kind too (2026-10-02). Before, a volume-only alert was
   * made by leaving Level empty, which nothing on the form said, and a
   * trailing alert couldn't become one at all. An empty Level is now just an
   * error; dropping the price condition is choosing Volume only.
   *
   * The form reads as a sentence, "Watch <what> and volume <condition>", with
   * a line beside the button saying what Queue edit would send. That line is
   * collect()'s own change list, so it can't describe a different edit from
   * the one that is queued.
   */
  function buildEditForm(a, revisitId = null) {
    const error = h("span", { class: "form-error" });
    const button = h("button", { type: "submit", text: "Queue edit" });
    const fields = [];
    const wasTrailing = a.kind === "trailing";
    // A document published before AlertRow.trail existed: the trail is unknown,
    // so an empty distance means "unchanged" as it always did.
    const trail = a.trail ?? null;

    const kind = h(
      "select",
      {},
      h("option", { value: "static", text: "Price level" }),
      h("option", { value: "trailing", text: "Trailing from a high/low" }),
      h("option", { value: "ma", text: "Moving average" }),
      h("option", { value: "volume", text: "Volume only" })
    );
    kind.value = a.kind;
    const level = numberInput(a.kind === "static" ? a.level : null);
    // A moving-average cross becoming a level keeps the way it crossed.
    const crossDirection = a.kind === "ma" && a.ma?.trigger === "cross" ? MA_CROSS_DIRECTION[a.ma.from] : null;
    const direction = directionSelect(a.direction ?? crossDirection ?? "up");
    const trailDirection = h(
      "select",
      {},
      h("option", { value: "up", text: "A rise off the low" }),
      h("option", { value: "down", text: "A fall off the high" })
    );
    trailDirection.value = trail?.direction ?? "up";
    const trailType = h("select", {}, h("option", { value: "percent", text: "Percent" }), h("option", { value: "amount", text: "Dollars" }));
    trailType.value = trail?.type ?? "percent";
    const trailValue = numberInput(trail?.value ?? null, { placeholder: wasTrailing && trail === null ? "unchanged" : "3" });

    // Prefilled from AlertRow.ma, so opening the form to read it and saving is
    // "Nothing changed." rather than a silent rewrite of the spec. On any other
    // kind these are the controls the Kind select switches to.
    const isMa = a.kind === "ma";
    const maFields = buildMaFields(isMa ? a.ma : null);
    const priceFields = [field("Level", level), field("Fires on", direction)];
    const trailFields = [field("Watch for", trailDirection), field("Trail by", trailType), field("Distance", trailValue)];

    // A moving-average cross carries volume like any price alert: counted from
    // the cross. A touch can't yet (TOUCH_VOLUME in the worker), so the volume
    // row goes while one is chosen, and switching an alert to one says what it drops.
    const old = a.volume ?? null;
    const volumeFields = buildVolumeFields(old);
    const clause = (label, ...children) => h("div", { class: "clause" }, h("span", { class: "clause-label", text: label }), h("div", { class: "clause-fields" }, ...children));
    const volumeClause = clause("and volume", ...volumeFields.fields);
    const dropsVolume =
      old === null ? null : h("p", { class: "note clause-note", text: `A moving-average touch can't have a volume condition, so this drops ${volumeConditionText(old)}.` });
    const maChosen = () => kind.value === "ma";
    const touchChosen = () => maChosen() && maFields.isTouch();

    fields.push(clause("Watch", field("Kind", kind), ...priceFields, ...trailFields, ...maFields.fields), volumeClause);
    if (dropsVolume) fields.push(dropsVolume);
    const sync = () => {
      for (const f of priceFields) f.hidden = kind.value !== "static";
      for (const f of trailFields) f.hidden = kind.value !== "trailing";
      // buildMaFields shows one of Direction or Approached/Touch band by
      // trigger; outside the MA kind all of them go.
      for (const f of maFields.fields) f.hidden = kind.value !== "ma";
      if (kind.value === "ma") maFields.sync();
      volumeClause.hidden = touchChosen();
      if (dropsVolume) dropsVolume.hidden = !touchChosen();
    };
    kind.addEventListener("change", sync);
    maFields.trigger.addEventListener("change", sync);
    sync();

    // What the alert watches now, for a change line that switches its kind.
    const wasText = isMa && a.ma ? maSpecText(a.ma.maType, a.ma.period, a.ma.timeframe) : a.kind === "static" ? `level ${a.level}` : a.kind;
    const trailText = (type, v, dir) => `trailing ${type === "percent" ? `${v}%` : `$${v}`} off the ${dir === "up" ? "low" : "high"}`;

    const collect = () => {
      const params = {};
      const changes = [];

      const touch = touchChosen();
      const read = touch ? { volume: null } : volumeFields.read();
      if (read.error) return { error: read.error };
      const volume = read.volume;

      if (maChosen()) {
        const m = maFields.collect();
        if (m.error) return m;
        Object.assign(params, m.params);
        changes.push(...m.changes);
        // The worker drops it on a touch; a cross keeps it unless changed below.
        if (touch && old !== null) changes.push(`drop volume ${volumeConditionText(old)}`);
      } else if (kind.value === "volume") {
        if (volume === null) return { error: "Set a volume condition: it is all a volume-only alert watches." };
        if (a.kind !== "volume") {
          params.clearLevel = true;
          changes.push(a.kind === "static" ? `drop level ${a.level}, volume only` : `${wasText} → volume only`);
        }
      } else if (kind.value === "static") {
        const lvl = positive(level.value);
        if (lvl === null) return { error: wasTrailing ? "Enter the level to watch instead of the trail." : isMa ? "Enter the level to watch instead of the average." : "Enter a level above 0." };
        const was = a.kind === "static" ? a.level : null;
        if (lvl !== was) {
          params.level = lvl;
          changes.push(wasTrailing || isMa ? `${wasText} → level ${lvl}` : was === null ? `add level ${lvl}` : `level ${was} → ${lvl}`);
        }
        // An alert gaining a level states its direction outright: it has none
        // yet, so "unchanged" would mean the worker's default.
        if (a.kind !== "static" || direction.value !== a.direction) {
          params.direction = direction.value;
          changes.push(a.kind !== "static" ? DIRECTION_LABEL[direction.value].toLowerCase() : `${DIRECTION_LABEL[a.direction].toLowerCase()} → ${DIRECTION_LABEL[direction.value].toLowerCase()}`);
        }
      } else {
        const raw = trailValue.value.trim();
        const v = raw === "" ? null : positive(raw);
        if (raw !== "" && v === null) return { error: "Enter a trail distance above 0." };
        if (!wasTrailing) {
          // Becomes trailing: the worker starts it from the live price.
          if (v === null) return { error: "Enter a trail distance above 0." };
          Object.assign(params, trailType.value === "percent" ? { trailPercent: v } : { trailAmount: v });
          params.direction = trailDirection.value;
          changes.push(`${a.kind === "volume" ? "volume only" : wasText} → ${trailText(trailType.value, v, trailDirection.value)}`);
        } else {
          if (v !== null && (trail === null || v !== trail.value || trailType.value !== trail.type)) {
            Object.assign(params, trailType.value === "percent" ? { trailPercent: v } : { trailAmount: v });
            changes.push(`trail ${trailType.value === "percent" ? `${v}%` : `$${v}`}`);
          }
          if (trail !== null && trailDirection.value !== trail.direction) {
            params.direction = trailDirection.value;
            changes.push(`off the ${trailDirection.value === "up" ? "low" : "high"}, starting from now`);
          }
        }
      }

      if (touch) {
        // Nothing to send: a touch has no volume condition to change.
      } else if (volume === null && old !== null) {
        params.clearVolume = true;
        changes.push(`drop volume ${volumeConditionText(old)}`);
      } else if (volume !== null && !sameVolume(volume, old)) {
        Object.assign(params, volumeParams(volume));
        changes.push(`volume ${volumeConditionText(volume)}`);
      }
      return { params, changes };
    };
    // What Queue edit would send, said as the form changes. Input errors wait
    // for the click: half-typed numbers are invalid on the way to valid ones.
    const preview = h("span", { class: "edit-preview", "aria-live": "polite" });
    const showPreview = () => {
      const c = collect();
      const changed = !c.error && c.changes.length > 0;
      preview.textContent = c.error ? "" : changed ? c.changes.join(", ") : "No changes yet";
      preview.classList.toggle("changed", changed);
    };
    showPreview();

    return h(
      "form",
      {
        class: "ops-form card edit-form",
        oninput: showPreview,
        onchange: showPreview,
        onsubmit: async (e) => {
          e.preventDefault();
          error.textContent = "";
          const c = collect();
          if (c.error) return (error.textContent = c.error);
          if (c.changes.length === 0) return (error.textContent = "Nothing changed.");
          button.disabled = true;
          await submitOp(
            {
              type: "alert.edit",
              target: { alertId: a.id },
              expect: { condition: a.condition },
              params: c.params,
            },
            {
              symbol: a.symbol,
              alertId: a.id,
              summary: `edit ${a.symbol} ${c.changes.join(", ")}`,
            }
          );
          button.disabled = false;
        },
      },
      h("strong", { class: "form-title", text: revisitId === null ? "Edit" : "Edit this alert" }),
      ...fields,
      h("div", { class: "form-foot" }, button, preview, error, h("span", { class: "remove-slot" })),
      h("div", {
        class: "note",
        text:
          revisitId === null
            ? "Applied at the next scheduled check. Rejected if the alert changes before then."
            : "Applied at the next scheduled check, which also drops this entry from the revisit queue. Rejected if the alert changes before then.",
      })
    );
  }

  // ---- holdings (unlocked) ----------------------------------------------------
  //
  // Holdings are never readable on the public site. With editing unlocked they
  // come from vault.json, encrypted under the ops token (src/web/vault.ts). The
  // key derivation here must match vaultKey there. A token that can't open the
  // vault is the wrong token, which the page learns before sending anything.

  const VAULT_KEY_CONTEXT = "equity-watch/holdings-vault/v1 ";
  let vaultData = null; // { holdings, lots, stops }
  let vaultError = null;
  let vaultLoading = null;
  const expandedPositions = new Set();
  // Built once per symbol and reused while its lots and stops are unchanged, so a poll doesn't wipe what's typed.
  const detailCache = new Map(); // symbol -> { sig, el }
  let lotAddFormEl = null;
  let lotAddFields = null; // { symbol, account } inputs of lotAddFormEl

  const isHoldingsOp = (p) => !p.type.startsWith("alert.") && !p.type.startsWith("revisit.");
  /** A pending change touches `symbol`: its own, or one of several (stops.update). */
  const pendsOn = (p, symbol) => p.symbol === symbol || (Array.isArray(p.symbols) && p.symbols.includes(symbol));
  const canEditHoldings = () => canEdit() && vaultData !== null;
  const localToday = () => new Date().toLocaleDateString("en-CA");
  const fromBase64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

  function holdingRows() {
    if (vaultData) return vaultData.holdings;
    return current?.site?.holdings === true ? current.holdings : null;
  }

  const openVault = (token) => openSealed("vault.json", token);

  /** A document sealed the vault's way (vault.json, orders.json), opened with the ops token. */
  async function openSealed(url, token) {
    const resp = await fetch(url, { cache: "no-store" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const doc = await resp.json();
    const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VAULT_KEY_CONTEXT + token));
    const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(doc.iv) }, key, fromBase64(doc.data));
    return JSON.parse(new TextDecoder().decode(plain));
  }

  function refreshVault() {
    if (!canEdit() || current?.site?.vault !== true) {
      vaultData = null;
      return Promise.resolve();
    }
    if (vaultLoading) return vaultLoading;
    const token = opsToken;
    vaultLoading = openVault(token)
      .then((data) => {
        if (opsToken !== token) return;
        vaultData = data;
        vaultError = null;
        settleSentOrders();
      })
      .catch((err) => {
        if (opsToken !== token) return;
        if (err.name === "OperationError") {
          // AES-GCM authentication failed: the vault wasn't sealed with this token.
          notice("That token didn't open the holdings, so it isn't the current ops token. Unlock again with the right one.", false);
          vaultLoading = null;
          setToken(null);
        } else {
          vaultError = `Couldn't load holdings (${err.message}).`;
        }
      })
      .finally(() => {
        vaultLoading = null;
        rerenderOps();
      });
    return vaultLoading;
  }

  // ---- Orders at Webull (src/orders/, docs/WEBULL_SYNC_PLAN.md) --------------
  //
  // Every control here queues an order op carrying the authenticator code; the
  // order watcher on the machine checks it, the limits and a fresh read of the
  // account before anything reaches Webull. The page only offers what the vault
  // says is switched on. Results come back sealed in orders.json, which is polled
  // while an order is pending.

  /** Keep in step with ORDER_OP_TYPES in src/ops/orderTypes.ts. */
  const ORDER_OP_TYPES = ["stop.place", "stop.replace", "stop.cancel", "stops.update", "cash.cover", "cash.park", "order.buy", "order.sell", "order.replace", "order.cancel", "quote.read"];
  const isOrderOpType = (type) => ORDER_OP_TYPES.includes(type);
  /**
   * An order the watcher reported sent. It stays pending until the vault holds
   * a Webull read taken after it: the result lands within seconds, but the
   * position, stops and open orders on the page only change at the next sync
   * and publish, and until then the page would show the old order with nothing
   * saying a change is on its way.
   */
  const orderSent = (p) => isOrderOpType(p.type) && typeof p.sentAt === "string";

  /** Retires sent orders the vault's Webull read has caught up with. */
  function settleSentOrders() {
    const readAt = Date.parse(vaultData?.webull?.readAt ?? "");
    if (Number.isNaN(readAt)) return;
    syncPending();
    const seen = new Set(pendingOps.filter((p) => orderSent(p) && readAt > Date.parse(p.sentAt)).map((p) => p.id));
    if (seen.size === 0) return;
    pendingOps = pendingOps.filter((p) => !seen.has(p.id));
    savePending();
  }
  const ordersOn = () => canEditHoldings() && vaultData?.orders?.enabled === true;
  /** Accounts orders may go to: the Webull accounts the sync reads, narrowed by ORDERS_ACCOUNTS. */
  function orderAccounts() {
    const all = (vaultData?.webull?.accounts ?? []).map((a) => a.label);
    const allowed = vaultData?.orders?.accounts;
    return allowed ? all.filter((a) => allowed.includes(a)) : all;
  }
  const webullAccount = (label) => (vaultData?.webull?.accounts ?? []).find((a) => a.label === label) ?? null;

  // The worker takes each code once, so after an order the next one means waiting
  // for the authenticator to roll over. TOTP_STEP_SECONDS in src/orders/totp.ts.
  const TOTP_STEP_MS = 30_000;
  const CODE_TITLE = "The 6-digit code from your authenticator app. Each code works once.";
  /** The code the last order was queued with, and when. */
  let spentCode = null;
  let codeTimer = null;
  /**
   * Seconds until the authenticator shows a code after the spent one, by this
   * device's clock (the app's is usually the same phone). 0 once it has.
   */
  function codeWaitSeconds() {
    if (spentCode === null) return 0;
    const next = (Math.floor(spentCode.at / TOTP_STEP_MS) + 1) * TOTP_STEP_MS;
    return Math.max(0, Math.ceil((next - Date.now()) / 1000));
  }
  function setCodeHint(input, wait) {
    input.placeholder = wait > 0 ? `${wait}s` : "code";
    input.title = wait > 0 ? `That code is spent. A new one appears in ${wait}s.` : CODE_TITLE;
  }
  /** Counts the wait down on every code field on the page, then puts "code" back. */
  function showCodeWait() {
    clearTimeout(codeTimer);
    const wait = codeWaitSeconds();
    for (const input of document.querySelectorAll(".code-input")) setCodeHint(input, wait);
    codeTimer = wait > 0 ? setTimeout(showCodeWait, 250) : null;
  }

  function codeInput() {
    const input = h("input", {
      type: "text",
      class: "code-input",
      inputmode: "numeric",
      autocomplete: "one-time-code",
      maxlength: "6",
      "aria-label": "Authenticator code",
    });
    setCodeHint(input, codeWaitSeconds());
    return input;
  }

  /** Queues an order op with the code from `code`, then watches for its result. */
  async function submitOrder(op, code, meta) {
    const c = code.value.trim();
    if (!/^\d{6}$/.test(c)) {
      notice("Enter the 6-digit code from your authenticator app.", false);
      code.focus();
      return false;
    }
    // The same digits again inside the worker's window (a step either side) are
    // the spent code, and would only come back refused.
    if (spentCode !== null && c === spentCode.code && Date.now() - spentCode.at < 3 * TOTP_STEP_MS) {
      const wait = codeWaitSeconds();
      notice(wait > 0 ? `That code was just used. A new one appears in ${wait}s.` : "That code was just used. Enter the new one.", false);
      code.focus();
      return false;
    }
    const queued = await submitOp({ ...op, params: { ...(op.params ?? {}), code: c } }, meta);
    if (queued) {
      code.value = "";
      spentCode = { code: c, at: Date.now() };
      showCodeWait();
      watchOrderResults();
    }
    return queued;
  }

  let orderWatch = null;
  /**
   * Polls orders.json every few seconds while an order op is pending, for up to
   * five minutes: the watcher sends an order within seconds, and the next full
   * publish can be a quarter of an hour off.
   */
  function watchOrderResults() {
    if (orderWatch !== null) return;
    const started = Date.now();
    const tick = async () => {
      syncPending();
      const waiting = pendingOps.filter((p) => isOrderOpType(p.type) && !orderSent(p));
      // A long stops.update sends one change per 1.25 s, then reads back and may recreate each: 300 can take well over 5 min.
      const patience = waiting.some((p) => p.type === "stops.update") ? 20 * 60_000 : 5 * 60_000;
      if (waiting.length === 0 || Date.now() - started > patience || !opsToken) {
        orderWatch = null;
        return;
      }
      try {
        const { results } = await openSealed("orders.json", opsToken);
        const byId = new Map(results.map((r) => [r.id, r]));
        const done = waiting.filter((p) => byId.has(p.id));
        if (done.length > 0) {
          syncPending();
          // A refusal changed nothing, so it is done. A sent order waits for the page to show it.
          pendingOps = pendingOps.flatMap((p) => {
            const r = orderSent(p) ? undefined : byId.get(p.id);
            if (r === undefined) return [p];
            return r.ok ? [{ ...p, sentAt: r.at }] : [];
          });
          savePending();
          settleSentOrders();
          for (const p of done) {
            const r = byId.get(p.id);
            // A batch's message names each stop moved or refused; its detail is a line per order.
            notice(r.ok ? `Sent: ${p.summary}. ${p.type === "stops.update" ? r.message : r.detail}` : `${p.summary}: ${r.message}`, r.ok);
          }
          rerenderOps();
        }
      } catch {
        /* no orders.json yet, or mid-upload: try again */
      }
      orderWatch = setTimeout(tick, 3000);
    };
    orderWatch = setTimeout(tick, 2000);
  }

  // ---- Quotes for the ticket (quote.read) -----------------------------------
  //
  // The page has no market data of its own, so it asks the order watcher, which
  // reads Schwab and answers in orders.json within seconds. Not an order: no
  // code, no pending row, nothing sent to Webull.

  /** A buy's limit this far over the last trade, a sell's this far under: it fills like a market order, but never far from the price shown. */
  const MARKETABLE_BUFFER = 0.005;
  /** px in src/orders/execute.ts: cents at $1 and over, four places under. */
  const pricePx = (n) => (n >= 1 ? n.toFixed(2) : n.toFixed(4));
  const marketableLimit = (last, side) => pricePx(last * (side === "BUY" ? 1 + MARKETABLE_BUFFER : 1 - MARKETABLE_BUFFER));
  const QUOTE_WAIT_MS = 30_000;
  /** Requests in flight by symbol, so a double click or two forms asking at once send one. */
  const quoteRequests = new Map();

  function quoteFor(symbol) {
    if (!quoteRequests.has(symbol)) {
      quoteRequests.set(
        symbol,
        requestQuote(symbol).finally(() => quoteRequests.delete(symbol))
      );
    }
    return quoteRequests.get(symbol);
  }

  /** Resolves to the watcher's reply ({ last, bid, ask, tradeTime, session }) or { error }. */
  async function requestQuote(symbol) {
    const token = opsToken;
    const body = { id: crypto.randomUUID(), type: "quote.read", target: { symbol }, params: {}, createdAt: new Date().toISOString() };
    let resp;
    try {
      resp = await fetch("api/ops", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    } catch (err) {
      return { error: `the request failed (${err.message})` };
    }
    if (resp.status !== 202) return { error: resp.status === 401 ? "the ops token was rejected" : `HTTP ${resp.status}` };
    const started = Date.now();
    while (Date.now() - started < QUOTE_WAIT_MS && opsToken === token) {
      await new Promise((r) => setTimeout(r, 1500));
      try {
        const { quotes = [] } = await openSealed("orders.json", token);
        const q = quotes.find((x) => x.id === body.id);
        if (q) return q.ok ? q : { error: q.message.replace(/\.$/, "") };
      } catch {
        /* no orders.json yet, or mid-upload: try again */
      }
    }
    return { error: "the order watcher didn't answer (is it running?)" };
  }

  function quoteText(q) {
    const time = q.tradeTime ? ` at ${new Date(q.tradeTime).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" })}` : "";
    const book = q.bid !== undefined && q.ask !== undefined ? ` · bid ${pricePx(q.bid)} / ask ${pricePx(q.ask)}` : "";
    return `Last ${pricePx(q.last)}${time}${book}`;
  }

  /** Outside the regular session the last trade is a hint (CLAUDE.md, 2026-10-22): say so. Null in the session, or with the hours unknown. */
  function quoteWarning(q) {
    if (q.session === "regular" || q.session === null || q.session === undefined) return null;
    const state = q.session === "closed" ? "The market is closed" : `It's ${SESSION_LABEL[q.session]}`;
    return `${state}: the last trade may be old or off-exchange. Go by the bid and ask.`;
  }

  /**
   * A row of Chart and Get price for whatever symbol `getSymbol` returns.
   * `onQuote` gets each quote that arrives for the current symbol. Get price is
   * offered only with orders on, since the order watcher is what answers.
   */
  function quoteBar(getSymbol, { chart, onQuote = null }) {
    const text = h("span", { class: "quote-text", "aria-live": "polite" });
    const warn = h("span", { class: "quote-warn", hidden: true });
    let asked = null;
    const say = (message, warning = null) => {
      text.textContent = message;
      warn.textContent = warning ?? "";
      warn.hidden = !warning;
    };
    const ask = async () => {
      const symbol = getSymbol();
      if (!symbol) return say("Enter a symbol first.");
      asked = symbol;
      priceButton.disabled = true;
      say(`Asking for ${symbol}…`);
      const q = await quoteFor(symbol);
      if (asked !== symbol) return; // the symbol changed while it was out
      priceButton.disabled = false;
      if (q.error) return say(`No price: ${q.error}.`);
      say(quoteText(q), quoteWarning(q));
      onQuote?.(q);
    };
    const priceButton = h("button", { type: "button", class: "link-button", text: "Get price", title: "A fresh quote from Schwab, through the order watcher", onclick: ask });
    const chartButton = h("button", {
      type: "button",
      class: "link-button",
      text: "Chart",
      onclick: () => {
        const symbol = getSymbol();
        if (!symbol) return say("Enter a symbol first.");
        chart(symbol);
      },
    });
    const el = h("div", { class: "quote-bar" }, chartButton, ordersOn() ? priceButton : null, text, warn);
    return {
      el,
      ask: () => (ordersOn() ? ask() : undefined),
      clear: () => {
        asked = null;
        priceButton.disabled = false;
        say("");
      },
    };
  }

  /** Whole shares of `symbol` in `account` not already under a Webull stop or sell order. */
  function freeShares(symbol, account) {
    const held = (vaultData?.lots ?? []).filter((l) => l.symbol === symbol && l.account === account).reduce((n, l) => n + l.count, 0);
    const promised = (webullAccount(account)?.openOrders ?? [])
      .filter((o) => o.symbol === symbol && o.side === "SELL")
      .reduce((n, o) => n + o.quantity, 0);
    return Math.max(0, Math.floor(held + 1e-9) - Math.ceil(promised - 1e-9));
  }

  /** Place a GTC sell stop at Webull, prefilled with the 2 ATR trail and the free whole shares. */
  function placeStopForm(symbol) {
    const accounts = [...new Set((vaultData?.lots ?? []).filter((l) => l.symbol === symbol && keptByWebull(l)).map((l) => l.account))].filter((a) => orderAccounts().includes(a)).sort();
    if (accounts.length === 0) return null;
    const account = h("select", {}, ...accounts.map((a) => h("option", { value: a, text: a })));
    const shares = numberInput(freeShares(symbol, accounts[0]), { step: "1" });
    account.onchange = () => (shares.value = String(freeShares(symbol, account.value)));
    const row = holdingFor(symbol);
    const trail = row ? trailFor(row) : null;
    const price = numberInput(trail && trail.suggested < trail.price ? trail.suggested.toFixed(2) : null, { placeholder: "price" });
    const code = codeInput();
    const error = h("span", { class: "form-error" });
    return h(
      "form",
      {
        class: "ops-form stop-place",
        onsubmit: async (e) => {
          e.preventDefault();
          error.textContent = "";
          const n = Number(shares.value);
          const p = positive(price.value);
          if (!Number.isInteger(n) || n < 1) return (error.textContent = "Stops are for whole shares, 1 or more.");
          if (p === null) return (error.textContent = "Enter a stop price above 0.");
          await submitOrder(
            { type: "stop.place", target: { account: account.value, symbol }, params: { quantity: n, stopPrice: p } },
            code,
            { symbol, summary: `place a ${symbol} stop at ${p} for ${n} shares (${account.value})` }
          );
        },
      },
      accounts.length > 1 ? field("Account", account) : null,
      field("Shares", shares),
      field("Stop price", price),
      field("Code", code),
      h("button", { type: "submit", text: "Place stop at Webull" }),
      error,
      h("div", { class: "note", text: "A GTC sell stop, regular session. The suggested price is 2 ATR under the high close since purchase, rounded down to $0.05." })
    );
  }

  /**
   * The trail's price for a stop the position flags as tight or loose, which is
   * always its highest stop (`stopFlags` measures that one). Null otherwise, so
   * the form keeps the stop's own price.
   */
  function suggestedMove(s) {
    const row = holdingFor(s.symbol);
    if (!row || s.stopPrice !== Math.max(...row.stops)) return null;
    if (!stopFlags(row).some((f) => f.kind === "stop-tight" || f.kind === "stop-loose")) return null;
    const trail = trailFor(row);
    return trail && trail.suggested < row.price ? trail.suggested.toFixed(2) : null;
  }

  /** Move or cancel one Webull stop. Null for an order placed without a client id, which can't be changed from here. */
  function webullStopForm(s) {
    const w = s.webull;
    if (!ordersOn() || !w.clientOrderId || !orderAccounts().includes(w.account)) return null;
    const price = numberInput(suggestedMove(s) ?? s.stopPrice, { placeholder: "price" });
    const code = codeInput();
    const target = { account: w.account, symbol: s.symbol, clientOrderId: w.clientOrderId };
    return h(
      "form",
      {
        class: "ops-form stop-move",
        onsubmit: async (e) => {
          e.preventDefault();
          const p = positive(price.value);
          if (p === null) return notice("Enter a stop price above 0.", false);
          await submitOrder(
            { type: "stop.replace", target, expect: { stopPrice: s.stopPrice, quantity: s.count }, params: { stopPrice: p } },
            code,
            { symbol: s.symbol, summary: `move the ${s.symbol} stop from ${s.stopPrice} to ${p}` }
          );
        },
      },
      field(`${w.account} stop ${money(s.stopPrice)} on ${s.count}`, price),
      field("Code", code),
      h("button", { type: "submit", text: "Move" }),
      h("button", {
        type: "button",
        text: "Cancel order",
        onclick: () =>
          submitOrder({ type: "stop.cancel", target, expect: { stopPrice: s.stopPrice }, params: {} }, code, {
            symbol: s.symbol,
            summary: `cancel the ${s.symbol} stop at ${s.stopPrice}`,
          }),
      })
    );
  }

  // ---- Update stops: every 2 ATR move under one code -------------------------

  /**
   * The Webull stops whose 2 ATR trail (nickel-floored) differs from where they
   * sit, in either direction. The trail is measured from the high close since
   * purchase, which only rises, so a trail under the stop means the ATR has
   * grown: volatility is up, and the stop moves down to keep its two ATRs of
   * room (the user's rule, 2026-11-05). Plain stops only: a stop-limit's limit
   * would be left behind, and a trailing stop moves itself. A symbol with an
   * order change already pending is left out until it lands.
   */
  function stopUpdates() {
    if (!ordersOn()) return [];
    const accounts = orderAccounts();
    const out = [];
    for (const row of holdingRows() ?? []) {
      if (row.ignored || row.price === null) continue;
      const trail = trailFor(row);
      if (trail === null || !(trail.suggested > 0) || trail.suggested >= row.price) continue;
      if (pendingOps.some((p) => isOrderOpType(p.type) && pendsOn(p, row.symbol))) continue;
      const stops = (vaultData?.stops ?? []).filter(
        (s) => s.symbol === row.symbol && s.webull?.clientOrderId && s.webull.orderType === "STOP_LOSS" && accounts.includes(s.webull.account)
      );
      for (const s of stops) {
        if (Math.abs(trail.suggested - s.stopPrice) < 0.005) continue;
        out.push({ stop: s, row, trail });
      }
    }
    return out.sort((a, b) => a.row.symbol.localeCompare(b.row.symbol) || a.stop.webull.account.localeCompare(b.stop.webull.account));
  }

  /** "+5.60" / "−2.00": a stop's move, signed, with a real minus sign. */
  const signedMove = (d) => `${d >= 0 ? "+" : "−"}${money(Math.abs(d))}`;

  let stopsDialog = null;

  /**
   * The dialog: one row per stop, every one ticked, its new price prefilled
   * with the nickel-floored trail and free to overwrite. Sent as one
   * stops.update under one code.
   */
  function openStopUpdates() {
    const updates = stopUpdates();
    if (updates.length === 0) return notice("Every Webull stop already sits at its 2 ATR trail.", true);
    if (stopsDialog === null) {
      stopsDialog = h("dialog", { class: "modal ticket stop-updates", "aria-labelledby": "stop-updates-title" });
      document.body.append(stopsDialog);
    }
    const error = h("p", { class: "form-error", role: "alert" });
    const send = h("button", { type: "submit" });
    const summary = h("span", { class: "note stop-updates-summary", "aria-live": "polite" });
    const all = h("input", { type: "checkbox", "aria-label": "Tick every stop" });

    const lines = updates.map((u) => {
      const s = u.stop;
      const name = `${s.symbol} ${s.webull.account}`;
      const suggested = u.trail.suggested.toFixed(2);
      const check = h("input", { type: "checkbox", "aria-label": `Move the ${name} stop` });
      check.checked = true;
      const price = numberInput(suggested, { class: "price-input", "aria-label": `New ${name} stop` });
      const move = h("td", { class: "num move" });
      const edited = h("span", { class: "tag edited", text: "edited", hidden: true });
      const reset = h("button", {
        type: "button",
        class: "inline-link",
        text: "Reset",
        title: `Back to the trail, ${suggested}`,
        hidden: true,
        onclick: () => {
          price.value = suggested;
          refresh();
          price.focus();
        },
      });
      const problem = h("div", { class: "row-error", hidden: true });
      const under = u.trail.fromHigh ? "high close" : "price";
      const calc = h(
        "td",
        { class: "calc", title: `${STOP_ATR_MULTIPLE} ATR under the ${under === "price" ? "price, which is above the high close since purchase" : "high close since purchase"}, rounded down to $0.05` },
        h("span", { class: "calc-math", text: `${money(u.trail.reference)} − ${STOP_ATR_MULTIPLE} × ${money(u.trail.atr)} = ${money(u.trail.raw)}` }),
        h("span", { class: "muted", text: ` ${under}` })
      );
      // What you act on comes first (now, new, move), so it stays in view on a
      // phone; the arithmetic behind the suggestion goes last.
      const tr = h(
        "tr",
        {},
        h("td", { class: "pick" }, check),
        h(
          "td",
          { class: "sym-cell" },
          h("strong", { text: s.symbol }),
          h("div", { class: "muted sub-line", text: `${s.webull.account} · ${s.count === null ? "all" : s.count} ${s.count === 1 ? "share" : "shares"}` })
        ),
        h("td", { class: "num now", text: money(s.stopPrice) }),
        h("td", { class: "new-stop" }, price, h("div", { class: "sub-line edit-line" }, edited, reset), problem),
        move,
        calc
      );
      /** The row's state from what is typed now: the price to send, or why it can't be. */
      const read = () => {
        const p = positive(price.value);
        const bad = p === null ? "Enter a price above 0." : p >= u.row.price ? `Must be under the price, ${money(u.row.price)}.` : null;
        return { p, bad };
      };
      const show = () => {
        const { p, bad } = read();
        const isEdited = price.value.trim() !== suggested && p !== Number(suggested);
        edited.hidden = !isEdited;
        reset.hidden = !isEdited;
        problem.hidden = !(check.checked && bad);
        problem.textContent = bad ?? "";
        price.setAttribute("aria-invalid", check.checked && bad ? "true" : "false");
        move.textContent = p === null ? "" : signedMove(p - s.stopPrice);
        move.className = `num move ${p === null ? "" : p > s.stopPrice ? "up" : p < s.stopPrice ? "down" : ""}`;
        price.disabled = !check.checked;
        tr.classList.toggle("off", !check.checked);
      };
      return { u, check, price, read, show, tr };
    });

    function refresh() {
      for (const l of lines) l.show();
      const on = lines.filter((l) => l.check.checked);
      const bad = on.filter((l) => l.read().bad !== null).length;
      const up = on.filter((l) => !l.read().bad && l.read().p > l.u.stop.stopPrice).length;
      const down = on.filter((l) => !l.read().bad && l.read().p < l.u.stop.stopPrice).length;
      all.checked = on.length === lines.length;
      all.indeterminate = on.length > 0 && on.length < lines.length;
      send.textContent = on.length === 1 ? "Move 1 stop" : `Move ${on.length} stops`;
      send.disabled = on.length === 0 || bad > 0;
      summary.textContent =
        on.length === 0 ? "Nothing ticked." : bad > 0 ? `${bad} to fix before sending.` : [up ? `${up} up` : "", down ? `${down} down` : ""].filter(Boolean).join(", ");
    }
    for (const l of lines) {
      l.check.onchange = refresh;
      l.price.oninput = refresh;
    }
    all.onchange = () => {
      for (const l of lines) l.check.checked = all.checked;
      refresh();
    };

    const code = codeInput();
    const form = h(
      "form",
      {
        onsubmit: async (e) => {
          e.preventDefault();
          error.textContent = "";
          const chosen = lines.filter((l) => l.check.checked);
          const wrong = chosen.find((l) => l.read().bad !== null);
          if (chosen.length === 0) return (error.textContent = "Tick at least one stop.");
          // The worker's cap, checked here so an over-long update doesn't spend the code.
          if (chosen.length > MAX_STOP_UPDATES) {
            return (error.textContent = `At most ${MAX_STOP_UPDATES} stops go in one update. Untick ${chosen.length - MAX_STOP_UPDATES} and send the rest after.`);
          }
          if (wrong) {
            wrong.price.focus();
            return (error.textContent = `${wrong.u.stop.symbol}: ${wrong.read().bad}`);
          }
          const changes = chosen.map(({ u, read }) => {
            const s = u.stop;
            return { account: s.webull.account, symbol: s.symbol, clientOrderId: s.webull.clientOrderId, expect: { stopPrice: s.stopPrice, quantity: s.count }, stopPrice: read().p };
          });
          const symbols = [...new Set(changes.map((c) => c.symbol))];
          const list = changes.map((c) => `${c.symbol} ${money(c.expect.stopPrice)} → ${money(c.stopPrice)}`).join(", ");
          const queued = await submitOrder({ type: "stops.update", target: {}, params: { changes } }, code, {
            symbol: null,
            symbols,
            summary: `move ${changes.length === 1 ? "a stop" : `${changes.length} stops`} (${list})`,
          });
          if (queued) stopsDialog.close();
        },
      },
      h("h2", { id: "stop-updates-title", text: "Update stops at Webull" }),
      h("p", {
        class: "note",
        text:
          `Each new stop is ${STOP_ATR_MULTIPLE} ATR under the high close since purchase (or the price, when higher), rounded down to $0.05. ` +
          "A stop moves down when the ATR has grown, to keep its room. Type over any price to set your own. Shares stay as they are.",
      }),
      h(
        "div",
        { class: "table-wrap stop-updates-wrap" },
        h(
          "table",
          { class: "stop-updates-table" },
          h(
            "thead",
            {},
            h(
              "tr",
              {},
              h("th", { class: "pick" }, all),
              h("th", { class: "sym-cell", text: "Stop" }),
              h("th", { class: "num", text: "Now" }),
              h("th", { class: "new-stop", text: "New stop" }),
              h("th", { class: "num", text: "Move" }),
              h("th", { class: "calc", text: `${STOP_ATR_MULTIPLE} ATR trail` })
            )
          ),
          h("tbody", {}, ...lines.map((l) => l.tr))
        )
      ),
      h(
        "div",
        { class: "stop-updates-foot" },
        field("Authenticator code", code),
        summary,
        h("div", { class: "modal-buttons" }, h("button", { type: "button", class: "link-button", text: "Cancel", onclick: () => stopsDialog.close() }), send)
      ),
      error
    );
    refresh();
    stopsDialog.replaceChildren(form);
    stopsDialog.showModal();
    code.focus();
  }

  /** "Update stops" for the Webull panel, with a bare count; null when there is nothing to move. */
  function stopUpdatesButton() {
    const n = stopUpdates().length;
    if (n === 0) return null;
    return h(
      "button",
      {
        type: "button",
        class: "stop-updates-button",
        title: `Move ${n === 1 ? "the Webull stop that is" : `the ${n} Webull stops that are`} off the ${STOP_ATR_MULTIPLE} ATR trail, under one authenticator code`,
        onclick: openStopUpdates,
      },
      "Update stops ",
      h("span", { class: "button-count", text: String(n) })
    );
  }

  /**
   * The working orders in one account, each cancellable, a limit order's price changeable.
   * A stop the sync mirrored onto a holding is left out: its position's Stops band
   * shows it and moves or cancels it. A trailing stop with no price yet isn't mirrored, so it stays.
   */
  function openOrdersBlock(account) {
    const mirrored = new Set((vaultData?.stops ?? []).filter((s) => s.webull?.account === account.label).map((s) => s.webull.orderId));
    const orders = (account.openOrders ?? []).filter((o) => !mirrored.has(o.orderId));
    if (orders.length === 0) return null;
    const canTrade = ordersOn() && orderAccounts().includes(account.label);
    const code = canTrade ? codeInput() : null;
    const rows = orders.map((o) => {
      const price = o.stopPrice !== null ? `stop ${money(o.stopPrice)}${o.limitPrice !== null ? ` limit ${money(o.limitPrice)}` : ""}` : o.limitPrice !== null ? `limit ${money(o.limitPrice)}` : o.orderType.toLowerCase();
      const changeable = canTrade && o.clientOrderId !== null;
      const isStop = o.side === "SELL" && o.stopPrice !== null;
      const target = { account: account.label, symbol: o.symbol, clientOrderId: o.clientOrderId };
      const newPrice = changeable && !isStop && o.limitPrice !== null ? numberInput(o.limitPrice, { class: "price-input" }) : null;
      return h(
        "li",
        {},
        h("strong", { text: o.symbol }),
        h("span", { text: ` ${o.side.toLowerCase()} ${o.quantity} ${price} ${o.timeInForce ?? ""}` }),
        o.clientOrderId === null ? h("span", { class: "note", text: " placed in the app; change it there" }) : null,
        changeable
          ? h(
              "span",
              { class: "row-actions" },
              newPrice,
              newPrice
                ? h("button", {
                    type: "button",
                    text: "Change price",
                    onclick: () => {
                      const p = positive(newPrice.value);
                      if (p === null) return notice("Enter a price above 0.", false);
                      return submitOrder({ type: "order.replace", target, expect: { limitPrice: o.limitPrice, quantity: o.quantity }, params: { limitPrice: p } }, code, {
                        symbol: o.symbol,
                        summary: `change the ${o.symbol} ${o.side.toLowerCase()} limit to ${p}`,
                      });
                    },
                  })
                : null,
              h("button", {
                type: "button",
                text: "Cancel",
                onclick: () =>
                  submitOrder(
                    isStop ? { type: "stop.cancel", target, expect: { stopPrice: o.stopPrice }, params: {} } : { type: "order.cancel", target, params: {} },
                    code,
                    { symbol: o.symbol, summary: `cancel the ${o.symbol} ${o.side.toLowerCase()} order (${price})` }
                  ),
              })
            )
          : null
      );
    });
    return h(
      "div",
      { class: "open-orders" },
      h("p", { class: "note" }, "Open orders at Webull", code ? h("span", {}, " · ", code) : null),
      h("ul", { class: "webull-list" }, ...rows)
    );
  }

  /** "Sell BIL to cover", on a margin account using margin. */
  function cashCoverButton(account) {
    if (!ordersOn() || account.cashStatus !== "usingMargin" || !orderAccounts().includes(account.label)) return null;
    const code = codeInput();
    return h(
      "span",
      { class: "cover" },
      code,
      h("button", {
        type: "button",
        text: "Sell BIL to cover",
        title: "Sells just enough whole BIL shares, a limit at the bid, to bring cash back to zero. Regular or extended hours (04:00-20:00 New York).",
        onclick: () => submitOrder({ type: "cash.cover", target: { account: account.label }, params: {} }, code, { symbol: "BIL", summary: `sell BIL to cover margin in ${account.label}` }),
      })
    );
  }

  /**
   * "Move to BIL", when the cash not already in buy orders buys at least one
   * share. The page has only BIL's last price, so that stands in for the ask;
   * the watcher reads the real ask and buys as many whole shares as it allows.
   */
  function cashParkButton(account) {
    if (!ordersOn() || account.cash === null || !orderAccounts().includes(account.label)) return null;
    const price = account.cash.cashEquivalentPrice ?? holdingFor("BIL")?.price ?? null;
    const committed = (account.openOrders ?? []).filter((o) => o.side === "BUY").reduce((sum, o) => sum + o.quantity * (o.limitPrice ?? 0), 0);
    const spare = account.cash.cash - committed;
    if (price === null || !(price > 0) || spare < price) return null;
    const code = codeInput();
    return h(
      "span",
      { class: "cover" },
      code,
      h("button", {
        type: "button",
        text: "Move to BIL",
        title: "Buys as many whole BIL shares as the spare cash allows, a limit at the ask. Regular or extended hours (04:00-20:00 New York).",
        onclick: () => submitOrder({ type: "cash.park", target: { account: account.label }, params: {} }, code, { symbol: "BIL", summary: `move spare cash in ${account.label} to BIL` }),
      })
    );
  }

  // The order ticket: one dialog, reused.
  let ticket = null;

  /**
   * Buy or sell `symbol` at Webull: whole shares, a limit, DAY or GTC, the
   * regular session or all. A buy can be funded from BIL and carry a GTC stop.
   * What it shows (cost, cash + BIL after) is the page's estimate; the watcher
   * previews the real cost with Webull before sending.
   */
  function openTicket(symbol, side, { price = null, account = null, shares: presetShares = null, stop: presetStop = null, priceTyped = false } = {}) {
    const accounts = orderAccounts();
    if (accounts.length === 0) return notice("No Webull account takes orders from here.", false);
    if (ticket === null) {
      ticket = h("dialog", { class: "modal ticket", "aria-label": "Order ticket" });
      document.body.append(ticket);
    }
    const sellable = (a) => freeShares(symbol, a);
    const choices = side === "SELL" ? accounts.filter((a) => sellable(a) > 0) : accounts;
    if (choices.length === 0) return notice(`No ${symbol} shares the sync keeps are free to sell.`, false);
    const acct = h("select", {}, ...choices.map((a) => h("option", { value: a, text: a })));
    acct.value = account && choices.includes(account) ? account : choices[0];
    const row = holdingFor(symbol);
    const last = price ?? row?.price ?? null;
    const shares = numberInput(side === "SELL" ? sellable(acct.value) : presetShares, { step: "1", placeholder: "shares" });
    const limit = numberInput(last !== null ? last.toFixed(2) : null, { placeholder: "limit" });
    // A fresh quote in the regular session sets the limit just through the last
    // trade (a marketable limit), unless the limit has been typed here. Outside
    // the session the last is a hint, so the limit is left alone.
    // A price typed on the Add a lot form counts as typed here.
    let limitTyped = priceTyped && price !== null;
    limit.addEventListener("input", () => (limitTyped = true));
    const limitNote = h("div", { class: "note", hidden: true });
    const chartFrame = h("iframe", { class: "ticket-chart", title: `${symbol} chart`, hidden: true });
    const quote = quoteBar(() => symbol, {
      chart: () => {
        chartFrame.hidden = !chartFrame.hidden;
        if (!chartFrame.hidden && !chartFrame.src) chartFrame.src = chartEmbedUrl(tvUrl(symbol));
        ticket.classList.toggle("with-chart", !chartFrame.hidden);
      },
      onQuote: (q) => {
        if (!ticket.open || ticket.firstChild !== form) return;
        if (limitTyped || q.session !== "regular") return (limitNote.hidden = true);
        const was = limit.value;
        limit.value = marketableLimit(q.last, side);
        limitNote.textContent = `Limit ${limit.value}: ${MARKETABLE_BUFFER * 100}% ${side === "BUY" ? "over" : "under"} the last trade, so it fills like a market order but no ${side === "BUY" ? "higher" : "lower"}.${was && was !== limit.value ? ` (It was ${was}.)` : ""}`;
        limitNote.hidden = false;
        update();
      },
    });
    const tif = h("select", {}, h("option", { value: "DAY", text: "Day" }), h("option", { value: "GTC", text: "Good till canceled" }));
    const session = h("select", {}, h("option", { value: "CORE", text: "Regular hours" }), h("option", { value: "ALL", text: "Including extended" }));
    const fund = h("input", { type: "checkbox" });
    const attach = h("input", { type: "checkbox" });
    const trail = row ? trailFor(row) : null;
    const atrStop = row?.atr > 0 && last !== null ? stopFloor(last - STOP_ATR_MULTIPLE * row.atr) : trail?.suggested ?? null;
    const stop = numberInput(presetStop ?? (atrStop !== null && atrStop > 0 ? atrStop.toFixed(2) : null), { placeholder: "stop" });
    if (presetStop !== null) attach.checked = true;
    // "Apply it to the whole position": offered when the account has exactly one
    // Webull stop on the symbol that can be changed from here. Once the buy fills,
    // that stop moves to the new price and covers every whole share held.
    const whole = h("input", { type: "checkbox" });
    const wholeText = h("span");
    const wholeLabel = h("label", { class: "check", hidden: true }, whole, wholeText);
    const refreshWhole = () => {
      const stops = (vaultData?.stops ?? []).filter((s) => s.symbol === symbol && s.webull?.account === acct.value && s.webull.clientOrderId && s.webull.orderType !== "TRAILING_STOP_LOSS");
      wholeLabel.hidden = side !== "BUY" || stops.length !== 1;
      if (wholeLabel.hidden) whole.checked = false;
      else wholeText.textContent = ` Apply it to the whole position (moves the ${money(stops[0].stopPrice)} stop on ${stops[0].count} to cover every whole share)`;
    };
    const code = codeInput();
    const estimate = h("p", { class: "note", "aria-live": "polite" });
    const error = h("span", { class: "form-error" });
    const update = () => {
      const n = Number(shares.value);
      const p = Number(limit.value);
      const a = webullAccount(acct.value);
      if (!(n > 0) || !(p > 0)) return (estimate.textContent = "");
      const cost = n * p;
      if (side === "SELL") return (estimate.textContent = `About ${money(cost)} before fees.`);
      const cash = a?.cash ? Math.max(0, a.cash.cash) : null;
      const total = a?.cash?.total ?? null;
      const max = vaultData?.orders?.maxValue;
      const parts = [`About ${money(cost)}.`];
      if (cash !== null && cost > cash) parts.push(cost > (total ?? 0) ? `More than cash + BIL (${money(total)}): it will be refused.` : `More than the cash (${money(cash)}): tick Fund from BIL.`);
      if (total !== null && cost <= total) parts.push(`Cash + BIL after: ${money(total - cost)}.`);
      if (max && cost > max) parts.push(`Over the ${money(max)} order limit: it will be refused.`);
      estimate.textContent = parts.join(" ");
      if (cash !== null && cost > cash && cost <= (total ?? 0)) fund.checked = true;
    };
    for (const el of [shares, limit, acct]) el.addEventListener("input", update);
    acct.addEventListener("change", () => {
      if (side === "SELL") shares.value = String(sellable(acct.value));
      refreshWhole();
      update();
    });
    const form = h(
      "form",
      {
        onsubmit: async (e) => {
          e.preventDefault();
          error.textContent = "";
          const n = Number(shares.value);
          const p = positive(limit.value);
          if (!Number.isInteger(n) || n < 1) return (error.textContent = "Orders here are for whole shares, 1 or more.");
          if (p === null) return (error.textContent = "Enter a limit price above 0.");
          const params = { quantity: n, limitPrice: p, timeInForce: tif.value, session: session.value };
          if (side === "BUY") {
            if (fund.checked) params.fundFromBil = true;
            if (attach.checked) {
              const sp = positive(stop.value);
              if (sp === null || sp >= p) return (error.textContent = "The stop must be above 0 and under the limit.");
              params.stopPrice = sp;
              if (whole.checked) params.stopWhole = true;
            }
          }
          const verb = side === "BUY" ? "buy" : "sell";
          const stopNote = params.stopPrice ? `, then ${params.stopWhole ? "move the stop" : "a stop"} to ${params.stopPrice}${params.stopWhole ? " for the whole position" : ""}` : "";
          const queued = await submitOrder({ type: side === "BUY" ? "order.buy" : "order.sell", target: { account: acct.value, symbol }, params }, code, {
            symbol,
            summary: `${verb} ${n} ${symbol} @ ${p} (${acct.value}${stopNote}${params.fundFromBil ? ", funded from BIL" : ""})`,
          });
          if (queued) ticket.close();
        },
      },
      h("h2", { text: `${side === "BUY" ? "Buy" : "Sell"} ${symbol} at Webull` }),
      quote.el,
      chartFrame,
      field("Account", acct),
      field("Shares", shares),
      field("Limit price", limit),
      limitNote,
      field("Time in force", tif),
      field("Session", session),
      side === "BUY" ? h("label", { class: "check" }, fund, " Fund from BIL (sells the shortfall first; never borrows)") : null,
      side === "BUY" ? h("label", { class: "check" }, attach, " Once it fills, set a GTC stop at ") : null,
      side === "BUY" ? stop : null,
      wholeLabel,
      estimate,
      field("Authenticator code", code),
      h(
        "div",
        { class: "modal-buttons" },
        h("button", { type: "button", class: "link-button", text: "Cancel", onclick: () => ticket.close() }),
        h("button", { type: "submit", text: side === "BUY" ? "Send buy" : "Send sell" })
      ),
      error
    );
    ticket.replaceChildren(form);
    ticket.classList.remove("with-chart");
    refreshWhole();
    update();
    ticket.showModal();
    shares.focus();
    quote.ask();
  }

  /** "Buy" for any symbol, where the page has a reason to buy it (a fire, an alert, a position). */
  function buyButton(symbol, price = null) {
    if (!ordersOn()) return null;
    return h("button", { type: "button", text: "Buy", title: `Buy ${symbol} at Webull`, onclick: () => openTicket(symbol, "BUY", { price }) });
  }

  // ---- Webull (docs/WEBULL_SYNC_PLAN.md) ---------------------------------------
  //
  // What the last `holdings sync` read: each account's cash, the positions to
  // adopt or ignore, the manual holdings to link, and whatever it flagged. All of
  // it is shares and money, so it exists only in the vault, and only here.

  const CASH_STATUS = {
    low: { kind: "cash-low", label: "low on cash" },
    usingMargin: { kind: "using-margin", label: "using margin" },
    onMargin: { kind: "on-margin", label: "on margin" },
  };
  const webullState = () => (canEditHoldings() ? (vaultData?.webull ?? null) : null);
  const holdingSource = (account, symbol) =>
    (vaultData?.holdingSources ?? []).find((s) => s.account === account && s.symbol === symbol) ?? null;
  /** The Webull sync keeps this lot's shares, so it can't be edited or sold by hand. */
  const keptByWebull = (lot) => lot.account !== undefined && lot.account !== null && holdingSource(lot.account, lot.symbol)?.source === "webull";
  const webullPending = (type, symbol) => pendingOps.some((p) => p.type === type && p.symbol === symbol);
  const shareText = (n) => String(Math.round(n * 1e6) / 1e6);

  /** Whole shares of BIL (or whatever is parked) to sell to bring cash back to zero: a copy of sharesToCover in src/holdings/webullSync.ts. */
  function sharesToCover(cash) {
    if (cash.cash >= 0 || !(cash.cashEquivalentPrice > 0)) return null;
    return Math.ceil(-cash.cash / cash.cashEquivalentPrice);
  }

  function cashLine(account) {
    const c = account.cash;
    if (c === null) return h("p", { class: "note", text: "Webull returned no balance for this account." });
    const status = CASH_STATUS[account.cashStatus];
    const n = account.cashStatus === "usingMargin" ? sharesToCover(c) : null;
    const advice =
      account.cashStatus === "usingMargin"
        ? ` Sell${n === null ? "" : ` about ${n} shares of`} BIL to cover.`
        : account.cashStatus === "onMargin"
          ? " Borrowing that BIL can't cover."
          : account.cashStatus === "low" && account.lowCash !== null
            ? ` Under the ${money(account.lowCash)} mark.`
            : "";
    return h(
      "p",
      { class: "webull-cash" },
      h("span", { text: `Cash ${money(c.cash)}` }),
      c.unsettledCash ? h("span", { class: "note", text: ` (settled ${money(c.settledCash)}, unsettled ${money(c.unsettledCash)})` }) : null,
      h("span", { text: ` · BIL ${money(c.cashEquivalents)} · cash + BIL ` }),
      h("strong", { text: money(c.total) }),
      status ? h("span", { class: `tag ${status.kind}`, text: status.label }) : null,
      advice ? h("span", { class: "note", text: advice }) : null,
      cashCoverButton(account),
      cashParkButton(account)
    );
  }

  function unmatchedRow(account, u) {
    const target = { account: account.label, symbol: u.symbol };
    const lotsText = u.fallback === null ? `${u.adopt.length} lot${u.adopt.length === 1 ? "" : "s"} from its fills` : "one lot at the average cost";
    const actions = u.ignored
      ? [
          h("button", {
            type: "button",
            text: "Offer again",
            disabled: webullPending("holding.ignore", u.symbol),
            onclick: () =>
              submitOp({ type: "holding.ignore", target, params: { ignore: false } }, { symbol: u.symbol, summary: `offer ${u.symbol} (${account.label}) for adoption again` }),
          }),
        ]
      : [
          h("button", {
            type: "button",
            text: "Adopt",
            disabled: webullPending("holding.adopt", u.symbol),
            title: u.fallback ?? "Lots with the dates and prices of the orders that bought it.",
            onclick: () =>
              submitOp(
                { type: "holding.adopt", target, expect: { count: u.count }, params: {} },
                { symbol: u.symbol, summary: `adopt ${u.symbol} from Webull (${account.label}, ${shareText(u.count)} shares as ${lotsText})` }
              ),
          }),
          h("button", {
            type: "button",
            text: "Ignore",
            disabled: webullPending("holding.ignore", u.symbol),
            onclick: () =>
              submitOp({ type: "holding.ignore", target, params: { ignore: true } }, { symbol: u.symbol, summary: `ignore ${u.symbol} (${account.label}) from Webull` }),
          }),
        ];
    return h(
      "li",
      { class: u.ignored ? "ignored" : null },
      h("strong", { text: u.symbol }),
      h("span", { text: ` ${shareText(u.count)} @ ${money(u.basis)} avg → ${lotsText}` }),
      u.ignored ? h("span", { class: "tag stagnant", text: "ignored" }) : null,
      u.fallback !== null && !u.ignored ? h("span", { class: "note", text: ` ${u.fallback}.` }) : null,
      h("span", { class: "row-actions" }, ...actions)
    );
  }

  function linkRow(account, l) {
    const sharesAgree = !l.differences.some((d) => d.startsWith("shares"));
    return h(
      "li",
      {},
      h("strong", { text: l.symbol }),
      h("span", { text: l.differences.length === 0 ? " agrees with Webull" : ` ${l.differences.join("; ")}` }),
      h(
        "span",
        { class: "row-actions" },
        sharesAgree
          ? h("button", {
              type: "button",
              text: "Link",
              disabled: webullPending("holding.link", l.symbol),
              title: "The Webull sync keeps it from now on. Its lots, dates and story stay.",
              onclick: () =>
                submitOp(
                  { type: "holding.link", target: { account: account.label, symbol: l.symbol }, expect: { count: l.webullCount }, params: {} },
                  { symbol: l.symbol, summary: `link ${l.symbol} (${account.label}) to Webull` }
                ),
            })
          : h("span", { class: "note", text: "Fix the shares to link it." })
      )
    );
  }

  function renderWebullPanel() {
    const el = $("webull-panel");
    const state = webullState();
    el.hidden = state === null;
    if (state === null) return el.replaceChildren();
    const problem = state.problem
      ? h(
          "p",
          { class: "webull-problem" },
          h("strong", { text: state.problem.login ? "⚠ Webull login needed" : "⚠ Webull sync failed" }),
          document.createTextNode(` (since ${ago(state.problem.at)}): ${state.problem.message}`),
          state.readAt ? h("span", { class: "webull-stale", text: `Webull was last read ${ago(state.readAt)}. Orders, fills and stops since then aren't shown here.` }) : null,
          state.problem.login
            ? h("span", { class: "auth-detail" }, "Run ", h("code", { text: "webull-login" }), " on the machine that runs the checks. If Webull asks for approval, enter its code in the Webull app.")
            : null
        )
      : null;
    const accounts = state.accounts.map((a) => {
      const open = a.unmatched.filter((u) => !u.ignored);
      const ignored = a.unmatched.filter((u) => u.ignored);
      return h(
        "div",
        { class: "webull-account" },
        h("h3", { text: `${a.label} · Webull ${a.accountType === "CASH" ? "cash" : "margin"} account` }),
        cashLine(a),
        open.length > 0 ? h("p", { class: "note", text: "Webull holds these and the record doesn't:" }) : null,
        open.length > 0 ? h("ul", { class: "webull-list" }, ...open.map((u) => unmatchedRow(a, u))) : null,
        a.links.length > 0 ? h("p", { class: "note", text: "Entered by hand, and also at Webull:" }) : null,
        a.links.length > 0 ? h("ul", { class: "webull-list" }, ...a.links.map((l) => linkRow(a, l))) : null,
        openOrdersBlock(a),
        a.flags.length > 0 ? h("p", { class: "note", text: "Not brought in line, nothing applied:" }) : null,
        a.flags.length > 0 ? h("ul", { class: "webull-list flags" }, ...a.flags.map((f) => h("li", {}, h("strong", { text: f.symbol }), h("span", { text: ` ${f.message}` })))) : null,
        ignored.length > 0
          ? h("details", {}, h("summary", { text: `${ignored.length} ignored` }), h("ul", { class: "webull-list" }, ...ignored.map((u) => unmatchedRow(a, u))))
          : null
      );
    });
    el.replaceChildren(
      h("div", { class: "section-header" }, h("h3", { class: "section-title", text: "Webull" }), h("span", { class: "note", text: state.readAt ? `read ${ago(state.readAt)}` : "" }), stopUpdatesButton()),
      ...(problem ? [problem] : []),
      ...accounts
    );
  }

  function renderHoldingsView() {
    const rows = holdingRows();
    $("nav-holdings").hidden = rows === null;
    $("nav-holdings-count").textContent = rows === null ? "" : String(rows.length);
    const status = $("holdings-status");
    if (rows === null) {
      status.textContent =
        vaultError ??
        (vaultLoading ? "Loading holdings…" : opsEnabled() && current?.site?.vault ? "Holdings are private. Unlock editing to see and change them." : "Holdings aren't published.");
    } else {
      // A held tag can point at a symbol that is no longer a position (the tag
      // rides on a trigger recorded when it was), so say so rather than
      // highlighting nothing.
      const missing = focusedHolding !== null && !rows.some((r) => r.symbol === focusedHolding);
      status.textContent = current
        ? `Prices as of ${ago(current.generatedAt)}.${canEditHoldings() ? " Select a position for its lots and stops." : ""}${
            missing ? ` ${focusedHolding} isn't a position here.` : ""
          }`
        : "";
    }
    renderLotAddForm();
    applyLotPrefill();
    renderPending();
    renderWebullPanel();
    if (rows === null) {
      $("holdings").replaceChildren();
      $("holdings-count").textContent = "";
      $("holdings-toolbar").hidden = true;
      return;
    }
    renderHoldings(rows);
  }

  // A destructive action takes a second click within a few seconds, rather than a modal.
  function confirmButton(label, action) {
    let armed = false;
    let timer = null;
    const reset = () => {
      armed = false;
      btn.textContent = label;
      btn.classList.remove("danger");
    };
    const btn = h("button", {
      type: "button",
      text: label,
      onclick: (e) => {
        e.stopPropagation();
        if (!armed) {
          armed = true;
          btn.textContent = "Click again to confirm";
          btn.classList.add("danger");
          timer = setTimeout(reset, 4000);
          return;
        }
        clearTimeout(timer);
        reset();
        action();
      },
    });
    return btn;
  }

  function refreshAccountList() {
    const list = $("account-options");
    if (!list || !vaultData) return;
    const accounts = [...new Set(vaultData.lots.map((l) => l.account).filter(Boolean))].sort();
    list.replaceChildren(...accounts.map((a) => h("option", { value: a })));
  }

  /** Start an add-to-position: fill the Add a lot form's symbol and account, and scroll to it. */
  function prefillLotAdd(symbol, account) {
    renderLotAddForm();
    if (!lotAddFields) return;
    lotAddFields.symbol.value = symbol;
    lotAddFields.symbol.dispatchEvent(new Event("change")); // fetches its price
    lotAddFields.account.value = account;
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  /** One account across every lot of a symbol pre-fills it; a mixed position (or none) leaves it to the user. */
  function soleAccount(symbol) {
    const accounts = new Set((vaultData?.lots ?? []).filter((l) => l.symbol === symbol).map((l) => l.account ?? ""));
    return accounts.size === 1 ? [...accounts][0] : "";
  }

  // Set by #/holdings/<symbol>/add-lot and applied once the form exists, which
  // can be well after the route: the vault decrypts after the first load.
  let lotPrefillSymbol = null;
  function applyLotPrefill() {
    if (lotPrefillSymbol === null || !lotAddFields) return;
    prefillLotAdd(lotPrefillSymbol, soleAccount(lotPrefillSymbol));
    lotPrefillSymbol = null;
    lotAddFields.shares.focus({ preventScroll: true });
  }

  function renderLotAddForm() {
    const slot = $("lot-add");
    slot.hidden = !canEditHoldings();
    if (slot.hidden) return;
    if (lotAddFormEl) {
      if (!slot.contains(lotAddFormEl)) slot.replaceChildren(lotAddFormEl);
      refreshAccountList();
      return;
    }
    const symbol = h("input", { type: "text", placeholder: "AAPL", autocapitalize: "characters", autocomplete: "off", spellcheck: "false", maxlength: "16" });
    const shares = numberInput(null, { placeholder: "10" });
    const basis = numberInput(null, { placeholder: "per share" });
    const date = h("input", { type: "date", value: localToday() });
    const account = h("input", { type: "text", list: "account-options", placeholder: "optional", maxlength: "40" });
    const stopPrice = numberInput(null, { placeholder: "optional" });
    const stopCovered = numberInput(null, { placeholder: "all" });
    const error = h("span", { class: "form-error" });
    const button = h("button", { type: "submit", text: "Add lot" });
    const buyAtWebull = h("button", {
      type: "button",
      text: "Buy at Webull",
      title: "Send a real buy instead of recording one: opens the order ticket with these values.",
      onclick: () => {
        const sym = symbol.value.trim().toUpperCase();
        if (!sym) return (error.textContent = "Enter a symbol.");
        const acct = account.value.trim();
        openTicket(sym, "BUY", { price: positive(basis.value), priceTyped: true, account: acct || null, shares: positive(shares.value), stop: positive(stopPrice.value) });
      },
    });
    const typedSymbol = () => symbol.value.trim().toUpperCase();
    const quote = quoteBar(typedSymbol, { chart: (sym) => openChart(sym, tvUrl(sym)) });
    let quotedSymbol = "";
    // A new symbol clears the old price, and asks for its own once typing stops.
    symbol.addEventListener("input", () => {
      if (typedSymbol() !== quotedSymbol) quote.clear();
    });
    symbol.addEventListener("change", () => {
      const sym = typedSymbol();
      if (sym && sym !== quotedSymbol) {
        quotedSymbol = sym;
        quote.ask();
      }
    });
    lotAddFields = { symbol, account, shares };
    lotAddFormEl = h(
      "form",
      {
        class: "ops-form card",
        onsubmit: async (e) => {
          e.preventDefault();
          error.textContent = "";
          const sym = symbol.value.trim().toUpperCase();
          if (!sym) return (error.textContent = "Enter a symbol.");
          const entered = readLotCore(shares, basis, date);
          if (entered.error) return (error.textContent = entered.error);
          const n = entered.count;
          const b = entered.basisPerShare;
          // The stop is optional here and required in stopsBlock, so the two
          // wordings differ on purpose.
          const sp = optionalPositive(stopPrice);
          if (sp === null) return (error.textContent = "Stop price must be above 0, or empty for none.");
          const sc = optionalPositive(stopCovered);
          if (sc === null) return (error.textContent = COVERED_SHARES_ERROR);
          const acct = account.value.trim();
          const params = {
            symbol: sym,
            count: n,
            basisPerShare: b,
            purchaseDate: date.value,
            ...(acct ? { account: acct } : {}),
            ...(sp !== undefined ? { stopPrice: sp } : {}),
            ...(sc !== undefined ? { stopCount: sc } : {}),
          };
          const alreadyHeld = vaultData?.lots.some((l) => l.symbol === sym) ?? false;
          const stopNote = sp === undefined ? "" : alreadyHeld ? `, replacing its stop with ${sp}` : `, stop ${sp}`;
          button.disabled = true;
          const queued = await submitOp({ type: "lot.add", params }, { symbol: sym, summary: `add ${n} ${sym} @ ${b}${stopNote}` });
          button.disabled = false;
          if (queued) {
            symbol.value = "";
            quotedSymbol = "";
            quote.clear();
            shares.value = "";
            basis.value = "";
            stopPrice.value = "";
            stopCovered.value = "";
          }
        },
      },
      h("strong", { class: "form-title", text: "Add a lot" }),
      field("Symbol", symbol),
      quote.el,
      field("Shares", shares),
      field("Basis / share", basis),
      field("Purchased", date),
      field("Account", account),
      field("Stop price", stopPrice),
      field("Stop shares covered", stopCovered),
      button,
      ordersOn() ? buyAtWebull : null,
      error,
      h("datalist", { id: "account-options" }),
      h("div", {
        class: "note",
        text: "Applied at the next scheduled check. Basis stays blended across a symbol's lots. A stop set here replaces any existing stop on this symbol.",
      })
    );
    slot.replaceChildren(lotAddFormEl);
    refreshAccountList();
  }

  const lotExpect = (lot) => ({ count: lot.count, basisPerShare: lot.basisPerShare, purchaseDate: lot.purchaseDate, account: lot.account ?? null });

  function lotRows(lot, sell) {
    const count = numberInput(lot.count);
    const basis = numberInput(lot.basisPerShare);
    const date = h("input", { type: "date", value: lot.purchaseDate });
    const account = h("input", { type: "text", list: "account-options", value: lot.account ?? "", maxlength: "40" });
    const error = h("span", { class: "form-error" });
    const form = h(
      "form",
      {
        class: "ops-form",
        onsubmit: async (e) => {
          e.preventDefault();
          error.textContent = "";
          const entered = readLotCore(count, basis, date);
          if (entered.error) return (error.textContent = entered.error);
          const n = entered.count;
          const b = entered.basisPerShare;
          const params = {};
          const changes = [];
          if (n !== lot.count) {
            params.count = n;
            changes.push(`shares ${lot.count} → ${n}`);
          }
          if (b !== lot.basisPerShare) {
            params.basisPerShare = b;
            changes.push(`basis ${lot.basisPerShare} → ${b}`);
          }
          if (date.value !== lot.purchaseDate) {
            params.purchaseDate = date.value;
            changes.push(`purchased ${date.value}`);
          }
          const acct = account.value.trim();
          if (acct !== (lot.account ?? "")) {
            // An empty account clears the label.
            params.account = acct;
            changes.push(acct ? `account ${acct}` : "no account");
          }
          if (changes.length === 0) return (error.textContent = "Nothing changed.");
          await submitOp(
            { type: "lot.edit", target: { lotId: lot.id }, expect: lotExpect(lot), params },
            { symbol: lot.symbol, summary: `edit ${lot.symbol} lot: ${changes.join(", ")}` }
          );
        },
      },
      field("Shares", count),
      field("Basis / share", basis),
      field("Purchased", date),
      field("Account", account),
      h("button", { type: "submit", text: "Queue edit" }),
      error
    );
    const formRow = h("tr", { class: "lot-edit", hidden: true }, h("td", { colspan: "6" }, form));
    if (keptByWebull(lot)) {
      return [
        h(
          "tr",
          { "data-lot-id": lot.id },
          h("td", { class: "lot-shares" }, h("span", { text: lot.count })),
          h("td", { class: "lot-take" }),
          h("td", { text: money(lot.basisPerShare) }),
          h("td", { text: lot.purchaseDate }),
          h("td", { text: lot.account }),
          h("td", {}, h("span", { class: "tag webull", title: "Kept by the Webull sync: it follows Webull's trades. Unlink to edit it by hand.", text: "Webull" }))
        ),
      ];
    }
    const row = h(
      "tr",
      { "data-lot-id": lot.id },
      h("td", { class: "lot-shares" }, h("span", { text: lot.count })),
      h("td", { class: "lot-take" }),
      h("td", { text: money(lot.basisPerShare) }),
      h("td", { text: lot.purchaseDate }),
      h("td", { text: lot.account ?? "–" }),
      h(
        "td",
        {},
        h(
          "span",
          { class: "row-actions" },
          h("button", {
            type: "button",
            text: "Edit",
            onclick: (e) => {
              e.stopPropagation();
              formRow.hidden = !formRow.hidden;
            },
          }),
          h("button", {
            type: "button",
            text: "Sell",
            onclick: (e) => {
              e.stopPropagation();
              sell.open(`lot:${lot.id}`);
            },
          })
        )
      )
    );
    return [row, formRow];
  }

  /**
   * One stop, with Edit and Remove.
   *
   * Moving a stop used to mean Remove then Add — two ops, either of which
   * could land alone, leaving a position briefly with no stop recorded or two.
   * `stop.edit` is one guarded op on the same `expect.stopPrice` the removal
   * sends. The price field prefills with what is set, so opening the form to
   * look and closing it changes nothing.
   *
   * "Edit" rather than "Move" both because that is what a lot row calls the
   * same control, and because "Move" is a substring of the "Remove" beside it,
   * which makes the two ambiguous to anything matching by accessible name.
   */
  function stopTag(symbol, s) {
    const price = numberInput(s.stopPrice, { placeholder: "price" });
    const covered = numberInput(s.count, { placeholder: "all" });
    const error = h("span", { class: "form-error" });
    const form = h(
      "form",
      {
        class: "ops-form stop-edit",
        hidden: true,
        onsubmit: async (e) => {
          e.preventDefault();
          error.textContent = "";
          const p = positive(price.value);
          const c = optionalPositive(covered);
          if (p === null) return (error.textContent = "Enter a stop price above 0.");
          if (c === null) return (error.textContent = COVERED_SHARES_ERROR);
          await submitOp(
            {
              type: "stop.edit",
              target: { stopId: s.id },
              expect: { stopPrice: s.stopPrice },
              params: { stopPrice: p, ...(c !== undefined ? { count: c } : {}) },
            },
            { symbol, summary: `move ${symbol} stop from ${s.stopPrice} to ${p}${c !== undefined ? ` for ${c} shares` : ""}` }
          );
        },
      },
      field("Stop price", price),
      field("Shares covered", covered),
      h("button", { type: "submit", text: "Queue move" }),
      error
    );
    // The form is a sibling of the tag, not a child: `.stop-list` is an inline
    // flex row, and a block form inside a tag would break it out of the row.
    const tag = h(
      "span",
      { class: "tag stop-tag" },
      `${money(s.stopPrice)} · ${s.count ?? "all"} shares`,
      canEdit() ? h("button", { type: "button", text: "Edit", onclick: () => (form.hidden = !form.hidden) }) : null,
      confirmButton("Remove", () =>
        submitOp(
          { type: "stop.remove", target: { stopId: s.id }, expect: { stopPrice: s.stopPrice }, params: {} },
          { symbol, summary: `remove ${symbol} stop at ${s.stopPrice}` }
        )
      )
    );
    return { tag, form };
  }

  /** A stop that is a real Webull order: shown as such, changed only through the order controls. */
  function webullStopTag(s) {
    const w = s.webull;
    const kind = w.orderType === "STOP_LOSS_LIMIT" ? `stop-limit ${money(w.limitPrice)}` : w.orderType === "TRAILING_STOP_LOSS" ? "trailing" : "stop";
    return {
      tag: h("span", {
        class: "tag webull",
        title: `Webull ${kind} order in ${w.account}, ${w.timeInForce ?? "?"}${w.placedAt ? `, placed ${w.placedAt.slice(0, 10)}` : ""}`,
        text: `${money(s.stopPrice)} on ${s.count === null ? "all" : s.count} · Webull ${w.account}`,
      }),
      form: webullStopForm(s),
    };
  }

  function stopsBlock(symbol, stops) {
    const price = numberInput(null, { placeholder: "price" });
    const covered = numberInput(null, { placeholder: "all" });
    const error = h("span", { class: "form-error" });
    const tags = stops.map((s) => (s.webull ? webullStopTag(s) : stopTag(symbol, s)));
    // Every share kept by the sync: its stops are Webull orders, and a record-keeping one would be refused.
    const lots = (vaultData?.lots ?? []).filter((l) => l.symbol === symbol);
    const allKept = lots.length > 0 && lots.every((l) => keptByWebull(l));
    return h(
      "div",
      { class: "stops" },
      h(
        "div",
        { class: "stop-list" },
        h("span", { class: "muted", text: stops.length ? "Stops:" : "No stops." }),
        ...tags.map((t) => t.tag)
      ),
      ...tags.map((t) => t.form).filter(Boolean),
      allKept
        ? ordersOn()
          ? placeStopForm(symbol)
          : null
        : h(
        "form",
        {
          class: "ops-form stop-add",
          onsubmit: async (e) => {
            e.preventDefault();
            error.textContent = "";
            const p = positive(price.value);
            const c = optionalPositive(covered);
            if (p === null) return (error.textContent = "Enter a stop price above 0.");
            if (c === null) return (error.textContent = COVERED_SHARES_ERROR);
            const queued = await submitOp(
              { type: "stop.add", params: { symbol, stopPrice: p, ...(c !== undefined ? { count: c } : {}) } },
              { symbol, summary: `add ${symbol} stop at ${p}${c !== undefined ? ` for ${c} shares` : ""}` }
            );
            if (queued) {
              price.value = "";
              covered.value = "";
            }
          },
        },
        field("Stop price", price),
        field("Shares covered", covered),
        h("button", { type: "submit", text: "Add stop" }),
        error,
        h("div", { class: "note", text: "Stops are records only; nothing watches them yet." })
      )
    );
  }

  /**
   * Gives this position a starting alert, if it has none.
   *
   * The atomic unit of `holdings cover`, which the scheduled script runs over
   * everything uncovered. That pass is what normally covers a new lot within
   * one cycle, so this is for the case you don't want to wait for, or for a
   * position whose alert you just removed.
   *
   * The level is not computed here: the worker takes 10% above the higher of
   * the live price and the basis, and it needs a live quote to know the first.
   * The button says the rule and the result says the number.
   */
  function coverButton(symbol) {
    if (!canEdit() || coverPending(symbol)) return null;
    // The rule is "no live alert", and the worker re-checks it; this only
    // keeps the button off a row where it would obviously be refused.
    if (uncoveredSymbols() !== null && !uncoveredSymbols().has(symbol)) return null;
    const btn = h("button", {
      text: "Cover with an alert",
      title: "Create a starting alert 10% above whichever is higher, the live price or your basis. Rejected if this symbol already has a live alert.",
      onclick: () => submitOp({ type: "holdings.cover", target: { symbol }, params: {} }, { symbol, summary: `give ${symbol} a starting alert` }),
    });
    return btn;
  }

  /**
   * Held symbols with no live alert, or null while the alert book hasn't been
   * fetched — in which case the caller shows the button and lets the worker
   * decide, rather than hiding an action on incomplete information.
   */
  function uncoveredSymbols() {
    if (alertsDoc === null) return null;
    const covered = new Set(alertsDoc.alerts.map((a) => a.symbol));
    return new Set((holdingRows() ?? []).map((r) => r.symbol).filter((s) => !covered.has(s)));
  }

  /**
   * The live alerts on a symbol, or [] before the book has been fetched. A
   * list, not one alert: above and below coexist on a symbol, and a standalone
   * volume alert sits outside that rule entirely.
   */
  const alertsForSymbol = (symbol) => (alertsDoc?.alerts ?? []).filter((a) => a.symbol === symbol);

  const DIRECTION_MARK = { up: "↑", down: "↓", either: "↕" };

  /**
   * An alert in a few characters, for the pill on a holdings row: which way it
   * fires, the level, and the volume condition if it has one. `~` marks a level
   * that moves on its own (a trailing trigger, a moving average) - that is the
   * value as of the last check, not a number anybody typed. The pill carries
   * the full sentence as its title, so abbreviating hides nothing.
   */
  function alertPillText(a) {
    const level = a.level ?? a.movingLevel;
    const parts = [];
    if (level !== null) {
      const mark = DIRECTION_MARK[a.direction] ?? "";
      parts.push(`${mark ? `${mark} ` : ""}${a.level === null ? "~" : ""}${level}`);
    }
    if (a.volume) {
      parts.push(a.volume.ratio !== undefined ? `${a.volume.ratio}x` : formatVolume(a.volume.threshold));
    }
    // A kind with neither (nothing does today) still says something.
    return parts.join(" · ") || a.kind;
  }

  /**
   * The alert side of an expanded position: an edit form per live alert on the
   * symbol, or the Cover button when it has none. It sits beside the stop form
   * (`.detail-cols`) so the two things a position asks you to decide - where to
   * get out, and where to be told - are answered side by side instead of one
   * scrolled under the other.
   */
  function alertColumn(symbol) {
    const alerts = alertsForSymbol(symbol);
    const body =
      alerts.length > 0
        ? alerts.flatMap((a) => [
            a.primed ? h("p", { class: "note waiting-note" }, waitingTag(a), ` ${primedText(a)}`) : null,
            ...(editSection(a, null, `holdings:${a.id}`) ?? []),
          ].filter(Boolean))
        : [
            h("p", { class: "note", text: alertsDoc === null ? "Loading the alert book…" : "No live alert on this symbol." }),
            coverButton(symbol),
          ];
    return h("div", { class: "alert-col" }, h("strong", { class: "form-title", text: "Alert" }), ...body);
  }

  /** One story beat. Buys, sales and stop sales stand out (`StoryLine.trade`); a vault sealed before the flag has none. */
  const storyItem = (l) => h("li", { class: l.trade === true ? "trade" : null, text: l.text });

  /** The position's story as the panel's last band, or nothing when it has none yet (one fire and no trade). */
  function storyColumn(symbol) {
    const story = storyFor(symbol);
    if (!story) return null;
    return h("div", { class: "story-col story" }, h("ol", {}, ...story.lines.map(storyItem)));
  }

  function positionDetail(symbol) {
    const lots = vaultData.lots.filter((l) => l.symbol === symbol);
    const stops = vaultData.stops.filter((s) => s.symbol === symbol);
    const alerts = alertsForSymbol(symbol);
    const parked = holdingFor(symbol)?.ignored === true;
    // Coverage is in the signature because Cover appears and disappears with
    // it, and the alert book arrives after the first render of this panel. So
    // are the alerts themselves and anything queued against them: the edit form
    // and its pending notes are built from those, and a cached panel would
    // otherwise keep showing an alert that has since been edited.
    const sig = JSON.stringify([
      lots,
      stops,
      uncoveredSymbols()?.has(symbol) ?? null,
      coverPending(symbol),
      alerts.map((a) => [a.id, a.condition, a.primed?.at ?? null]),
      alerts.flatMap((a) => pendingFor(a.id).map((p) => p.id)),
      storyFor(symbol)?.lines ?? null,
      lots.map((l) => keptByWebull(l)),
      webullPending("holding.unlink", symbol),
      ordersOn(),
      stops.map((s) => s.webull?.clientOrderId ?? null),
    ]);
    const cached = detailCache.get(symbol);
    if (cached?.sig === sig) return cached.el;
    const sellToggle = h("button", { type: "button", text: "Sell from position", "aria-expanded": "false", onclick: () => sell.toggle() });
    // The sync records sales of what it keeps; selling here would only be refused.
    const handLots = lots.filter((l) => !keptByWebull(l));
    const sell = sellBand(symbol, handLots, sellToggle, lots);
    const keptAccounts = [...new Set(lots.filter(keptByWebull).map((l) => l.account))].sort();
    const unlinks = keptAccounts.map((account) =>
      confirmButton(`Unlink ${account} from Webull`, () =>
        submitOp({ type: "holding.unlink", target: { account, symbol }, params: {} }, { symbol, summary: `make ${symbol} (${account}) manual again` })
      )
    );
    const el = h(
      "div",
      { class: "position-detail" },
      h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { class: "lots" },
          h(
            "thead",
            {},
            h("tr", {}, ...["Shares", "Selling", "Basis / share", "Purchased", "Account", ""].map((t, i) => h("th", { class: i === 1 ? "lot-take" : null, text: t })))
          ),
          // Newest purchase first: the exact reverse of the order a sale takes
          // them in, so the sale preview fills from the bottom up.
          h("tbody", {}, ...saleOrder(lots).reverse().flatMap((lot) => lotRows(lot, sell)))
        )
      ),
      // Cash parking (ignoreSymbols) needs no stop and no alert, so it gets neither band.
      h("div", { class: "detail-cols" }, sell.el, parked ? null : stopsBlock(symbol, stops), parked ? null : alertColumn(symbol), storyColumn(symbol)),
      h(
        "div",
        { class: "actions" },
        h("button", {
          type: "button",
          text: "Add to position",
          onclick: () => {
            prefillLotAdd(symbol, soleAccount(symbol));
          },
        }),
        handLots.length > 0 ? sellToggle : null,
        ordersOn() ? h("button", { type: "button", text: "Buy at Webull", onclick: () => openTicket(symbol, "BUY") }) : null,
        ordersOn() && keptAccounts.length > 0 ? h("button", { type: "button", text: "Sell at Webull", onclick: () => openTicket(symbol, "SELL", { account: keptAccounts[0] }) }) : null,
        ...unlinks
      )
    );
    sell.attach(el);
    detailCache.set(symbol, { sig, el });
    return el;
  }

  /**
   * The order a sale takes lots in: oldest purchase first (FIFO, the brokers'
   * default), then entry time, then id. A copy of saleOrder in
   * src/holdings/engine.ts, which the worker applies; tests/holdings.test.ts
   * checks both agree, because the preview here has to name the lots the
   * worker will actually take.
   */
  function saleOrder(lots) {
    return [...lots].sort(
      (a, b) => a.purchaseDate.localeCompare(b.purchaseDate) || (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.id.localeCompare(b.id)
    );
  }

  /**
   * How many shares of each lot a sale of `count` takes, in sale order, and
   * what it realizes against their basis. Pure, so the preview and the
   * submit read the same numbers.
   */
  function planSale(lots, count, price) {
    const takes = [];
    let left = count;
    for (const lot of saleOrder(lots)) {
      if (left <= 1e-9) break;
      const take = Math.min(lot.count, left);
      takes.push({ lot, take });
      left -= take;
    }
    const cost = takes.reduce((sum, t) => sum + t.take * t.lot.basisPerShare, 0);
    const proceeds = price === null ? null : count * price;
    return { takes, short: left > 1e-9, cost, proceeds, gain: proceeds === null ? null : proceeds - cost };
  }

  /**
   * The Sell band of an expanded position: how many shares, at what price, on
   * what day, and from which lots. Opened by the position's Sell button (all of
   * it) or a lot row's Sell (that lot).
   *
   * While it is open the lots table above is the preview: a Selling column
   * names what each lot gives up, the shares cell fills by the fraction taken,
   * and lots the sale doesn't reach dim. So the answer to "which shares?" is on
   * the lots themselves rather than in a sentence about them.
   *
   * An empty price is the price on the page, which is the user's rule
   * (2026-10-07). It is read at submit time, not when the band opened, and the
   * note says how old it is, since a quiet run can leave it half an hour stale.
   * The op always carries a number: the worker has no quote to default from.
   */
  /**
   * `lots` are what this band may sell; `allLots` the whole position, which the
   * worker's guard compares against. They differ when the Webull sync keeps some
   * of the position's lots: then every sale names its account, so none can reach
   * a kept lot, and there is no whole-position removal.
   */
  function sellBand(symbol, lots, toggle, allLots = lots) {
    let detail = null;
    const partial = allLots.length !== lots.length;
    const accounts = [...new Set(lots.map((l) => l.account ?? ""))];
    const scopes = partial ? [] : [{ value: "all", text: lots.length > 1 ? "Oldest lots first" : "This lot", lots }];
    if (accounts.length > 1 || partial) {
      for (const a of accounts.sort()) {
        scopes.push({ value: `account:${a}`, text: `Oldest in ${a || "no account"} first`, lots: lots.filter((l) => (l.account ?? "") === a), account: a });
      }
    }
    if (lots.length > 1) {
      for (const lot of saleOrder(lots)) {
        scopes.push({ value: `lot:${lot.id}`, text: `The ${lot.count}-share lot bought ${lot.purchaseDate}`, lots: [lot], lot });
      }
    }
    const scopeOf = (value) => scopes.find((sc) => sc.value === value) ?? scopes[0];
    const available = (sc) => sc.lots.reduce((sum, l) => sum + l.count, 0);

    const from = h("select", {}, ...scopes.map((sc) => h("option", { value: sc.value, text: sc.text })));
    const count = numberInput(null, { placeholder: "shares" });
    const all = h("button", { type: "button", class: "link-button", onclick: () => ((count.value = String(available(scopeOf(from.value)))), update()) });
    const price = numberInput(null);
    const date = h("input", { type: "date", value: localToday(), max: localToday() });
    const stopHit = h("input", { type: "checkbox" });
    const stopHitField = h("label", { class: "check sale-stop" }, stopHit, " A stop triggered this sale");
    const result = h("p", { class: "sale-result", "aria-live": "polite" });
    const error = h("span", { class: "form-error" });
    const submit = h("button", { type: "submit", text: "Queue sale" });
    const cancel = h("button", { type: "button", class: "link-button", text: "Cancel", onclick: () => close() });
    // The old Remove: for a lot entered by mistake, which was never sold.
    // An account scope holding one lot is that lot: with the rest kept by the
    // sync there is no lot scope to pick then, and it must still be removable.
    const lotToRemove = (sc) => sc.lot ?? (partial && sc.lots.length === 1 ? sc.lots[0] : null);
    const removeOnly = confirmButton("Remove without a sale", () => {
      const lot = lotToRemove(scopeOf(from.value));
      return lot
        ? submitOp(
            { type: "lot.remove", target: { lotId: lot.id }, expect: lotExpect(lot), params: {} },
            { symbol, summary: `remove a ${symbol} lot (${lot.count} @ ${lot.basisPerShare})` }
          ).then((queued) => queued && close())
        : submitOp(
            { type: "position.remove", target: { symbol }, expect: { lotIds: lots.map((l) => l.id) }, params: {} },
            { symbol, summary: `remove the ${symbol} position` }
          ).then((queued) => queued && close());
    });
    removeOnly.classList.add("link-button");

    const quoted = () => holdingFor(symbol)?.price ?? null;
    const fromField = field("Take from", from);
    fromField.hidden = scopes.length === 1;

    function update() {
      const sc = scopeOf(from.value);
      const have = available(sc);
      all.textContent = `of ${have}`;
      all.setAttribute("aria-label", `Sell all ${have}`);
      const q = quoted();
      price.placeholder = q === null ? "per share" : money(q).replace(/,/g, "");
      const n = positive(count.value);
      const p = price.value.trim() === "" ? q : positive(price.value);
      const plan = n === null ? null : planSale(sc.lots, n, p);
      // Account removals have no "without a sale" here: a removal with no
      // price is all of a lot or all of the position.
      removeOnly.hidden = !(lotToRemove(sc) || sc.value === "all");

      const taking = new Map((plan?.takes ?? []).map((t) => [t.lot.id, t.take]));
      const inScope = new Set(sc.lots.map((l) => l.id));
      for (const row of detail?.querySelectorAll("tr[data-lot-id]") ?? []) {
        const id = row.getAttribute("data-lot-id");
        const lot = lots.find((l) => l.id === id);
        const take = taking.get(id) ?? 0;
        row.classList.toggle("sale-untouched", take === 0);
        row.classList.toggle("sale-outside", !inScope.has(id));
        row.querySelector(".lot-shares").style.setProperty("--take", String(lot ? Math.min(1, take / lot.count) : 0));
        row.querySelector(".lot-take").textContent = take === 0 ? "" : take >= lot.count - 1e-9 ? `all ${take}` : `${take} of ${lot.count}`;
      }

      if (plan === null) {
        result.replaceChildren();
        return;
      }
      if (plan.short) {
        result.textContent = `${sc.lot ? "That lot" : sc.account !== undefined ? "That account" : "The position"} holds ${have}.`;
        return;
      }
      const remaining = available({ lots }) - n;
      const after =
        remaining <= 1e-9
          ? `Closes the ${symbol} position${stopsOf(symbol) ? " and removes its stop" : ""}.`
          : `Leaves ${Math.round(remaining * 1e6) / 1e6} shares.`;
      if (plan.gain === null) {
        result.textContent = `${after} Enter a price to see the result.`;
        return;
      }
      const sign = plan.gain > 0 ? "+" : plan.gain < 0 ? "−" : "";
      const gainPct = plan.cost > 0 ? (plan.gain / plan.cost) * 100 : null;
      result.replaceChildren(
        h("strong", { class: plan.gain >= 0 ? "up" : "down", text: `${sign}$${money(Math.abs(plan.gain))}` }),
        gainPct === null ? "" : ` (${pct(gainPct)})`,
        ` on $${money(plan.cost)} of basis. ${after}`
      );
    }

    const stopsOf = (sym) => (vaultData?.stops ?? []).some((st) => st.symbol === sym);
    const priceNote = h("p", { class: "note" });
    function updatePriceNote() {
      const q = quoted();
      priceNote.textContent =
        q === null
          ? "There is no price for this symbol on the page, so enter the one you sold at."
          : `Left empty, the sale is recorded at ${money(q)}, the price as of ${current ? ago(current.generatedAt) : "the last update"}. Applied at the next scheduled check.`;
    }

    const form = h(
      "form",
      {
        class: "ops-form sell-band",
        hidden: true,
        onsubmit: async (e) => {
          e.preventDefault();
          error.textContent = "";
          const sc = scopeOf(from.value);
          const n = positive(count.value);
          if (n === null) return (error.textContent = "Enter the shares to sell, above 0.");
          if (n > available(sc) + 1e-9) return (error.textContent = `${sc.lot ? "That lot" : sc.account !== undefined ? "That account" : "The position"} holds ${available(sc)}.`);
          const typed = price.value.trim() !== "";
          const p = typed ? positive(price.value) : quoted();
          if (p === null) return (error.textContent = typed ? "Enter a price above 0." : "Enter the price you sold at.");
          if (!date.value) return (error.textContent = "Enter the sale date.");
          // The ATR is the page's, read now: the worker has no market data to ask.
          const atr = holdingFor(symbol)?.atr ?? null;
          const params = { count: n, price: p, soldOn: date.value, ...(stopHit.checked ? { stopHit: true, ...(atr === null ? {} : { atr }) } : {}) };
          const summary = `sell ${n} ${symbol} @ ${p}${date.value === localToday() ? "" : ` on ${date.value}`}${stopHit.checked ? " (stop triggered)" : ""}`;
          submit.disabled = true;
          const queued = sc.lot
            ? await submitOp({ type: "lot.remove", target: { lotId: sc.lot.id }, expect: lotExpect(sc.lot), params }, { symbol, summary })
            : await submitOp(
                {
                  type: "position.remove",
                  target: { symbol },
                  expect: { lotIds: allLots.map((l) => l.id), shares: available({ lots: allLots }) },
                  params: sc.account !== undefined ? { ...params, account: sc.account } : params,
                },
                { symbol, summary }
              );
          submit.disabled = false;
          if (queued) close();
        },
      },
      h("div", { class: "sale-fields" }, fromField, h("div", { class: "field sale-count" }, h("label", { for: (count.id = `field-${++fieldSeq}`), text: "Shares to sell" }), h("span", { class: "with-suffix" }, count, all)), field("Price", price), field("Sold on", date)),
      stopHitField,
      result,
      h("div", { class: "form-foot" }, submit, cancel, removeOnly, error),
      priceNote
    );
    for (const input of [count, price]) input.addEventListener("input", update);
    from.addEventListener("change", () => {
      count.value = String(available(scopeOf(from.value)));
      update();
    });

    function open(scope = "all") {
      from.value = scopeOf(scope).value;
      count.value = String(available(scopeOf(from.value)));
      price.value = "";
      stopHit.checked = false;
      error.textContent = "";
      form.hidden = false;
      detail?.classList.add("selling");
      toggle.setAttribute("aria-expanded", "true");
      updatePriceNote();
      update();
      count.focus({ preventScroll: true });
      count.select();
    }
    function close() {
      form.hidden = true;
      detail?.classList.remove("selling");
      toggle.setAttribute("aria-expanded", "false");
      for (const row of detail?.querySelectorAll("tr[data-lot-id]") ?? []) {
        row.classList.remove("sale-untouched", "sale-outside");
        row.querySelector(".lot-shares").style.removeProperty("--take");
      }
    }
    return {
      el: form,
      open,
      toggle: () => (form.hidden ? open() : close()),
      attach: (el) => (detail = el),
    };
  }

  // ---- state ----------------------------------------------------------------

  let current = null; // dashboard.json
  let alertsDoc = null; // alerts.json
  let alertsPromise = null;
  /** One alert out of the book, or null before it has been fetched (drawers only). */
  const alertById = (id) => alertsDoc?.alerts.find((a) => a.id === id) ?? null;
  let freshIds = new Set();
  let holdingsSort = { key: "pctFromBasis", dir: -1 };
  // The position #/holdings/<symbol> points at, and whether it still needs
  // scrolling into view (once per arrival, not on every poll's re-render).
  let focusedHolding = null;
  let scrollToFocused = false;
  // Likewise the queue entry #/queue/<id> points at.
  let focusedRevisit = null;
  let scrollToRevisit = false;
  // "all", an account label, or UNLABELED_ACCOUNT for positions whose lots name none.
  let holdingsAccount = "all";
  let holdingsQuery = "";
  let baseView = "overview";
  let openDrawerKey = null;
  const alertsFilter = { q: "", kind: "all", sort: "symbol" };

  // ---- overview -------------------------------------------------------------

  function renderTiles(s, showHoldings) {
    const tile = (value, label) => h("div", { class: "tile" }, h("div", { class: "value", text: value }), h("div", { class: "label", text: label }));
    const tiles = [
      tile(s.openRevisits, `open revisits · ${s.actionableRevisits} with a proposed level`),
      tile(s.triggersInWindow, `triggers in the last ${s.windowDays} days`),
      tile(s.liveAlerts, `live alerts on ${s.symbolsWatched} symbols`),
    ];
    // replaceChildren renders a null argument as the text "null", so omit rather than pass it.
    if (showHoldings) tiles.push(tile(s.positions, "positions held"));
    $("tiles").replaceChildren(...tiles);
  }

  /**
   * The position behind a held row, for the queue.
   *
   * Assembled here out of holdingRows() rather than read off RevisitRow, for
   * the reason the details drawer's Position row is: share counts, basis and
   * value may not travel in a published document. On the public page
   * holdingRows() is null and this is simply absent, leaving the `held` tag,
   * which is the one holdings fact a document may carry.
   */
  /**
   * The held row for a symbol, or null.
   *
   * The single place the privacy rule is applied: holdingRows() is null on a
   * public page, so every caller is absent there rather than each remembering
   * to check. Never read a position off a TriggerRow or AlertRow - those travel
   * in dashboard.json, and only `heldPosition` may.
   */
  function holdingFor(symbol) {
    if (!symbol) return null;
    const rows = holdingRows();
    return rows === null ? null : (rows.find((x) => x.symbol === symbol) ?? null);
  }

  /** How the position is doing, the part both renderings word identically. */
  const performanceParts = (r) =>
    [r.pctFromBasis !== null ? `${pct(r.pctFromBasis)} vs basis` : null, r.marketValue !== null ? `value ${money(r.marketValue)}` : null].filter(Boolean);

  function positionNote(symbol) {
    const r = holdingFor(symbol);
    if (!r) return null;
    const parts = [
      `Holding ${r.shares} @ ${money(r.basis)}`,
      ...performanceParts(r),
      r.stops.length ? `stop ${r.stops.map(money).join(", ")}` : null,
    ].filter(Boolean);
    return h("div", { class: "sub position-note", text: parts.join(" · ") });
  }

  /**
   * A stop-out row's sale, from the vault: the published row carries no price,
   * since with its time it would give the stop away. Absent on the public page.
   */
  function stopSaleText(saleId) {
    const s = saleId ? vaultData?.stopSales?.[saleId] : null;
    if (!s) return null;
    const result = s.resultPct === null ? null : `${s.resultPct >= 0 ? "up" : "down"} ${Math.abs(s.resultPct).toFixed(1)}% on cost`;
    return [`Sold ${s.count} @ ${money(s.price)} on ${s.soldOn}`, s.stopPrices.length ? `stop ${s.stopPrices.map(money).join(", ")}` : null, result]
      .filter(Boolean)
      .join(" · ");
  }

  function stopSaleNote(saleId) {
    const text = stopSaleText(saleId);
    return text ? h("div", { class: "sub position-note", text }) : null;
  }

  const STRIP_GLYPH = { up: "▲", down: "▼" };

  /**
   * The queue strip: every open revisit as one cell across the top of the
   * content, in the queue view's order, each linking to its decision. Sticky,
   * so a decision is one tap away from any view. It says "N to decide" off the
   * summary, the same number as the nav and the tile, and admits it at the end
   * when --limit left some out.
   */
  function renderStrip(d) {
    const rows = d.revisitQueue;
    const open = d.summary.openRevisits;
    $("tape-wrap").hidden = rows.length === 0;
    $("tape-label").textContent = `${open} to decide`;
    const cells = rows.map((r) =>
      h(
        "li",
        {},
        h(
          "a",
          {
            href: queueHash(r.id),
            target: QUEUE_TARGET,
            title: `Show ${r.symbol} in the Revisit queue`,
            "aria-label":
              r.reason === "stopped"
                ? `${r.symbol} stopped out`
                : `${r.symbol} fired ${r.direction === "down" ? "below" : "above"} ${r.levelAtTrigger ?? ""}${r.reversal ? ", reversed" : ""}`,
          },
          h("span", { class: "t-sym", text: r.symbol }),
          r.heldPosition ? h("span", { class: "t-held", title: "Held" }) : null,
          h("span", { class: "t-lvl", text: r.reason === "stopped" ? "stopped" : `${STRIP_GLYPH[r.direction] ?? "◆"} ${r.levelAtTrigger ?? "–"}` }),
          r.priority !== null ? h("span", { class: "t-mark", text: r.priority.toFixed(0) }) : null,
          // Reversed fires are most of a real queue, so a glyph, not a word.
          r.reversal ? h("span", { class: "t-mark", title: "Reversed", text: "↩" }) : null
        )
      )
    );
    if (rows.length < open) cells.push(h("li", {}, h("span", { class: "tape-more", text: `Top ${rows.length} of ${open}` })));
    $("tape").replaceChildren(...cells);
  }

  /**
   * Stop-outs get their own section above the queue (the user's call,
   * 2026-10-27): they ask for a different decision, about the alerts of a
   * position that is gone, and ranked among the fires they sank under a
   * busy day's accelerating ones. Same rows, same buttons, just grouped.
   */
  function renderQueue(allRows) {
    const stopped = allRows.filter((r) => r.reason === "stopped");
    const rows = allRows.filter((r) => r.reason !== "stopped");
    $("stopouts-section").hidden = stopped.length === 0;
    $("stopouts-count").textContent = stopped.length === 0 ? "" : String(stopped.length);
    $("stopouts").replaceChildren(...stopped.map(queueRow));
    // With --limit the document carries only the top rows, so say when more
    // are open than shown rather than undercount them.
    const open = (current?.summary.openRevisits ?? allRows.length) - stopped.length;
    $("queue-count").textContent = rows.length === 0 ? "" : rows.length < open ? `${rows.length} of ${open}` : String(rows.length);
    renderQueueBulk(rows);
    if (rows.length === 0) {
      $("queue").replaceChildren(h("div", { class: "empty", text: "Nothing waiting on a decision." }));
      return;
    }
    $("queue").replaceChildren(...rows.map(queueRow));
  }

  /** The overview's way in to the stop-outs section, shown only while there are some. */
  function renderStopOutsButton(rows) {
    const n = rows.filter((r) => r.reason === "stopped").length;
    const button = $("stopouts-button");
    button.hidden = n === 0;
    button.textContent = n === 1 ? "1 stop to review" : `${n} stops to review`;
  }

  function queueRow(r) {
    const focused = r.id === focusedRevisit;
    const row = h(
      "div",
      { class: focused ? "queue-row focused" : "queue-row", id: `queue-${r.id}` },
      h("div", { class: `priority${r.priority === null ? " none" : ""}`, text: r.priority === null ? "–" : r.priority.toFixed(0) }),
      h(
        "div",
        {},
        h(
          "div",
          { class: "headline" },
          symbolLink(r.symbol, r.chartUrl),
          " ",
          h("a", { class: "plain", href: triggerHash(r.id), text: bareHeadline(r) }),
          reasonTag(r),
          heldTag(r),
          reversedTag(r),
          // A queued edit from the details panel closes this entry, but not
          // until the next check runs; say so rather than leave the row
          // looking like nothing happened.
          pendingTag(r.alertId),
          dismissPending(r.id) ? h("span", { class: "tag pending", text: "dismiss pending" }) : null,
          relevelPending(r.id) ? h("span", { class: "tag pending", text: "suggestion pending" }) : null
        ),
        h(
          "div",
          { class: "sub" },
          r.reason === "stopped"
            ? `Recorded ${when(r.triggeredAt)}, alert at ${r.levelAtTrigger ?? "–"}`
            : r.reason === "drift"
            ? `Noticed at ${money(r.triggerPrice)}, against ${r.levelAtTrigger ?? "–"} · ${when(r.triggeredAt)}`
            : `Fired ${r.direction ? `${SIDE_OF[r.direction]} ` : ""}${r.levelAtTrigger ?? "–"} @ ${money(r.triggerPrice)} · ${when(r.triggeredAt)}`,
          r.session && r.session !== "regular" && SESSION_LABEL[r.session] ? ` · ${SESSION_LABEL[r.session]}` : "",
          r.action ? `. ${r.action}` : ""
        ),
        r.reversal ? h("div", { class: "sub reversal-note", text: `Reversed: ${reversalText(r)}` }) : null,
        // What has changed since this fire joined the queue. Read straight
        // off the document: the builder writes the sentence, the page only
        // decides it goes here (src/narrative.ts's rule).
        ...(r.updates ?? []).map((text) => h("div", { class: "sub update-note", text })),
        r.sinceTrigger ? h("div", { class: "sub", text: r.sinceTrigger }) : null,
        stopSaleNote(r.saleId),
        positionNote(r.symbol),
        r.sinceWatching ? h("div", { class: "sub", text: r.sinceWatching }) : null,
        suggestionNote(r),
        r.why ? h("div", { class: "why", text: r.why }) : null,
        h(
          "div",
          { class: "actions" },
          h("a", { href: triggerHash(r.id), text: "Details" }),
          h("a", { href: r.chartUrl, target: CHART_TARGET, text: "Chart" }),
          ...revisitActions(r, r.alertCondition)
        )
      )
    );
    if (focused && scrollToRevisit) {
      scrollToRevisit = false;
      // After this batch is in the document, not while it is still detached.
      requestAnimationFrame(() => row.scrollIntoView({ block: "center" }));
    }
    return row;
  }

  /**
   * What the suggestion was read off, and never the number again.
   *
   * The level is already on the row twice - in `action` ("Suggest moving 55 to
   * 61") and on the Apply button - so repeating it here would be a third. What
   * is missing is *why* 61: "61" is a number, "61, off the 60d high" is a
   * decision you can disagree with.
   *
   * With no level, `suggestionBasis` instead carries the reason there is none
   * (a moving average has no level to re-point; a downward fire would invert
   * the alert), which is the only place the page can explain a missing Apply.
   */
  function suggestionNote(r) {
    if (!r.suggestionBasis) return null;
    return h("div", {
      class: "sub",
      text: r.suggestedLevel !== null ? `Basis: ${r.suggestionBasis}.` : `No new level — ${r.suggestionBasis}.`,
    });
  }

  /**
   * Suggest → Apply → Dismiss, the whole decision the queue exists to collect.
   *
   * Until 2026-09-21 the middle one was a copy-a-CLI-command button: nothing
   * in the ops vocabulary could re-level an alert, so the page could only hand
   * you the command to run yourself. `revisit.relevel` and `revisit.apply`
   * close that, and both are queued exactly like every other change - applied
   * by the next scheduled `ops pull`, not now.
   *
   * Only one at a time: while a change to this entry is waiting, offering a
   * second one queues a decision made against a state that is about to change.
   */
  function revisitActions(r, condition, { dismiss = true } = {}) {
    if (!canEdit() || revisitBusy(r.id)) return [];
    return [relevelButton(r), applyButton(r, condition), dismiss ? dismissButton(r) : null].filter(Boolean);
  }

  /**
   * Asks for a fresh level and priority for this one entry.
   *
   * `alert revisit relevel` does this for the whole queue and is deliberately
   * not in the scheduled run - it spends a bars request per symbol - so most
   * entries carry no suggestion until someone asks. This is the asking, per
   * row, which is the unit a decision is actually made in.
   */
  function relevelButton(r) {
    const btn = h("button", {
      text: r.suggestedLevel === null && r.suggestionBasis === null ? "Suggest level" : "Re-suggest",
      title: "Fetch this symbol's recent bars, propose a new level, and re-score the entry. Nothing is changed: the alert keeps its level either way.",
      onclick: () =>
        submitOp(
          { type: "revisit.relevel", target: { revisitId: r.id }, params: {} },
          { symbol: r.symbol, alertId: r.alertId, revisitId: r.id, summary: `${r.symbol}: suggest a new level for the ${when(r.triggeredAt)} fire` }
        ),
    });
    return btn;
  }

  /** Queues `revisit.apply` for one row: its suggestion, guarded as the Apply button's is. */
  function submitApply(r, condition) {
    return submitOp(
      {
        type: "revisit.apply",
        target: { revisitId: r.id, alertId: r.alertId },
        expect: { suggestedLevel: r.suggestedLevel, condition },
        params: {},
      },
      {
        symbol: r.symbol,
        alertId: r.alertId,
        revisitId: r.id,
        summary: `${r.symbol}: move the alert${r.levelAtTrigger === null ? "" : ` from ${r.levelAtTrigger}`} to ${r.suggestedLevel}`,
      }
    );
  }

  /**
   * Every drift row's proposed level at once (the user's ask, 2026-12-18: after a
   * broad drop there are dozens, and each is the same decision). One
   * `revisit.apply` per row, so each is guarded on its own suggestion and
   * condition exactly as its own Apply button would be, and a refusal of one
   * leaves the rest. Rows already waiting on a change are left out.
   */
  function renderQueueBulk(rows) {
    const slot = $("queue-bulk");
    const drifts = canEdit() ? bulkDrifts(rows) : [];
    slot.hidden = drifts.length === 0;
    if (drifts.length === 0) return slot.replaceChildren();
    const label = drifts.length === 1 ? "Apply the drift level" : `Apply all ${drifts.length} drift levels`;
    const btn = h("button", {
      type: "button",
      text: label,
      title: "Review each drifted alert's proposed level in a table, then move the ones you tick. Each is checked on its own when it lands.",
      onclick: () => openDriftLevels(drifts),
    });
    slot.replaceChildren(btn, h("span", { class: "note", text: " Each drifted alert moves to the level its row proposes." }));
  }

  /** Drift rows with a proposal to apply, leaving out any whose alert or entry already waits on a change. */
  const bulkDrifts = (rows) =>
    rows.filter((r) => r.reason === "drift" && r.suggestedLevel !== null && r.alertCondition && !revisitBusy(r.id) && pendingFor(r.alertId).length === 0);

  let driftDialog = null;

  /**
   * The drift levels as a table before anything is queued (the user's ask,
   * 2026-12-21, modelled on Update stops): one row per drift, every one ticked,
   * its new level prefilled with the proposal and free to overwrite. A row left
   * at its proposal goes as `revisit.apply`, guarded on that proposal exactly as
   * its own Apply button is. An overwritten one goes as `alert.edit` with the
   * typed level, guarded on the condition, which closes the row as any change to
   * the symbol does: `revisit.apply` can only apply the number it proposed.
   */
  async function openDriftLevels(drifts) {
    // The queue row carries no live price or ATR; the alert book does, for the gap column.
    await ensureAlerts();
    if (driftDialog === null) {
      driftDialog = h("dialog", { class: "modal ticket stop-updates drift-levels", "aria-labelledby": "drift-levels-title" });
      document.body.append(driftDialog);
    }
    const error = h("p", { class: "form-error", role: "alert" });
    const send = h("button", { type: "submit" });
    const summary = h("span", { class: "note stop-updates-summary", "aria-live": "polite" });
    const all = h("input", { type: "checkbox", "aria-label": "Tick every alert" });

    const lines = drifts.map((r) => {
      const a = alertById(r.alertId);
      const was = a?.level ?? r.levelAtTrigger;
      const proposed = String(r.suggestedLevel);
      const price = a?.price ?? null;
      const atr = a?.atr > 0 ? a.atr : null;
      const check = h("input", { type: "checkbox", "aria-label": `Move the ${r.symbol} alert` });
      check.checked = true;
      const level = numberInput(proposed, { class: "price-input", "aria-label": `New ${r.symbol} level` });
      const move = h("td", { class: "num move" });
      const gap = h("span", {});
      const edited = h("span", { class: "tag edited", text: "edited", hidden: true });
      const reset = h("button", {
        type: "button",
        class: "inline-link",
        text: "Reset",
        title: `Back to the proposal, ${proposed}`,
        hidden: true,
        onclick: () => {
          level.value = proposed;
          refresh();
          level.focus();
        },
      });
      const problem = h("div", { class: "row-error", hidden: true });
      const tr = h(
        "tr",
        {},
        h("td", { class: "pick" }, check),
        h(
          "td",
          { class: "sym-cell" },
          h("strong", { text: r.symbol }),
          h("div", { class: "muted sub-line", text: `${a?.direction ? `${DIRECTION_LABEL[a.direction]} · ` : ""}noticed ${when(r.triggeredAt)}` })
        ),
        h("td", { class: "num now", text: money(was) }),
        h("td", { class: "new-stop" }, level, h("div", { class: "sub-line edit-line" }, edited, reset), problem),
        move,
        h(
          "td",
          { class: "calc", title: "How far the new level sits from the last price, in ATRs" },
          gap,
          h("div", { class: "muted sub-line", text: price === null ? "no price" : `price ${money(price)}` })
        ),
        h("td", { class: "calc basis" }, h("span", { class: "sub-line", text: r.suggestionBasis ?? "" }))
      );
      const read = () => {
        const p = positive(level.value);
        const bad = p === null ? "Enter a level above 0." : price !== null && Math.abs(p - price) < 0.005 ? "Must not be the price." : null;
        return { p, bad };
      };
      const isEdited = () => {
        const { p } = read();
        return level.value.trim() !== proposed && p !== r.suggestedLevel;
      };
      const show = () => {
        const { p, bad } = read();
        const changed = isEdited();
        edited.hidden = !changed;
        reset.hidden = !changed;
        problem.hidden = !(check.checked && bad);
        problem.textContent = bad ?? "";
        level.setAttribute("aria-invalid", check.checked && bad ? "true" : "false");
        move.textContent = p === null || was === null ? "" : signedMove(p - was);
        move.className = `num move ${p === null || was === null ? "" : p > was ? "up" : p < was ? "down" : ""}`;
        gap.textContent = p === null || price === null || atr === null ? "–" : `${atrGap((p - price) / atr)} ATR`;
        level.disabled = !check.checked;
        tr.classList.toggle("off", !check.checked);
      };
      return { r, was, check, level, read, isEdited, show, tr };
    });

    function refresh() {
      for (const l of lines) l.show();
      const on = lines.filter((l) => l.check.checked);
      const ok = on.filter((l) => l.read().bad === null);
      const bad = on.length - ok.length;
      const up = ok.filter((l) => l.was !== null && l.read().p > l.was).length;
      const down = ok.filter((l) => l.was !== null && l.read().p < l.was).length;
      const typed = ok.filter((l) => l.isEdited()).length;
      all.checked = on.length === lines.length;
      all.indeterminate = on.length > 0 && on.length < lines.length;
      send.textContent = on.length === 1 ? "Move 1 alert" : `Move ${on.length} alerts`;
      send.disabled = on.length === 0 || bad > 0;
      summary.textContent =
        on.length === 0
          ? "Nothing ticked."
          : bad > 0
            ? `${bad} to fix before sending.`
            : [up ? `${up} up` : "", down ? `${down} down` : "", typed ? `${typed} edited` : ""].filter(Boolean).join(", ");
    }
    for (const l of lines) {
      l.check.onchange = refresh;
      l.level.oninput = refresh;
    }
    all.onchange = () => {
      for (const l of lines) l.check.checked = all.checked;
      refresh();
    };

    const form = h(
      "form",
      {
        onsubmit: async (e) => {
          e.preventDefault();
          error.textContent = "";
          const chosen = lines.filter((l) => l.check.checked);
          if (chosen.length === 0) return (error.textContent = "Tick at least one alert.");
          const wrong = chosen.find((l) => l.read().bad !== null);
          if (wrong) {
            wrong.level.focus();
            return (error.textContent = `${wrong.r.symbol}: ${wrong.read().bad}`);
          }
          send.disabled = true;
          syncPending(); // another tab may have queued a change to one of these since the dialog opened
          for (const { r, was, read, isEdited } of chosen) {
            if (revisitBusy(r.id) || pendingFor(r.alertId).length > 0) continue;
            const p = read().p;
            const queued = !isEdited()
              ? await submitApply(r, r.alertCondition)
              : await submitOp(
                  { type: "alert.edit", target: { alertId: r.alertId }, expect: { condition: r.alertCondition }, params: { level: p } },
                  { symbol: r.symbol, alertId: r.alertId, summary: `edit ${r.symbol} level ${was ?? "–"} → ${p}` }
                );
            // A refusal has said why in a toast; whatever is left stays on the queue to try again.
            if (!queued) break;
          }
          driftDialog.close();
        },
      },
      h("h2", { id: "drift-levels-title", text: "Apply drift levels" }),
      h("p", {
        class: "note",
        text:
          "Each level is proposed from the last price, by the ATRs its basis says. " +
          "Type over any level to set your own. A row leaves the queue when its alert moves, at the next check.",
      }),
      h(
        "div",
        { class: "table-wrap stop-updates-wrap" },
        h(
          "table",
          { class: "stop-updates-table" },
          h(
            "thead",
            {},
            h(
              "tr",
              {},
              h("th", { class: "pick" }, all),
              h("th", { class: "sym-cell", text: "Alert" }),
              h("th", { class: "num", text: "Now" }),
              h("th", { class: "new-stop", text: "New level" }),
              h("th", { class: "num", text: "Move" }),
              h("th", { class: "calc", text: "From price" }),
              h("th", { class: "calc", text: "Basis" })
            )
          ),
          h("tbody", {}, ...lines.map((l) => l.tr))
        )
      ),
      h(
        "div",
        { class: "stop-updates-foot" },
        summary,
        h("div", { class: "modal-buttons" }, h("button", { type: "button", class: "link-button", text: "Cancel", onclick: () => driftDialog.close() }), send)
      ),
      error
    );
    refresh();
    driftDialog.replaceChildren(form);
    driftDialog.showModal();
    send.focus();
  }
  /**
   * Moves the alert onto the suggested level and closes the entry.
   *
   * `expect` carries the suggestion as well as the condition. The condition
   * alone is the guard every other alert-changing control sends, and it is not
   * enough here: it catches the alert moving but not the suggestion moving, so
   * a re-level landing between this render and the click would apply a number
   * that was never on screen.
   */
  function applyButton(r, condition) {
    // No suggestion is nothing to apply; no condition means the alert behind
    // this fire is gone, which `updates` already says on the row.
    if (r.suggestedLevel === null || !condition) return null;
    const btn = confirmButton(`Apply → ${r.suggestedLevel}`, () => submitApply(r, condition));
    btn.title = `Re-level alert ${r.alertId} to ${r.suggestedLevel} and close this entry. The alert keeps watching at the new level.`;
    return btn;
  }

  /**
   * Takes this one fire off the queue and nothing else. It lives on the queue
   * row rather than in the trigger panel so what it removes is plain: the row
   * it sits on. The alert keeps its level and keeps watching, and its next
   * fire comes back here as a new entry.
   *
   * The select beside it is how long the dismissal waits before the queue
   * rules may bring it back, if price keeps going (a drift: if it is still
   * drifted). The default is the config's, sent as no `days` at all so the
   * worker applies its own number. There is no "for good": dismissing is a
   * wait, and removing the alert is how to stop it.
   */
  function dismissButton(r) {
    const fallback = current?.summary.dismissDays ?? 7;
    const choices = [...new Set([fallback, 3, 7, 14, 30])].sort((a, b) => a - b);
    const wait = h(
      "select",
      { class: "dismiss-wait", "aria-label": `How long dismissing ${r.symbol} waits before it may come back`, onclick: (e) => e.stopPropagation() },
      ...choices.map((d) => h("option", { value: d === fallback ? "" : String(d), text: `for ${d} days`, ...(d === fallback ? { selected: true } : {}) }))
    );
    const btn = confirmButton("Dismiss", () => {
      const days = wait.value === "" ? null : Number(wait.value);
      const params = days === null ? {} : { days };
      const span = `${days ?? fallback} days`;
      submitOp(
        { type: "revisit.dismiss", target: { revisitId: r.id, alertId: r.alertId }, params },
        {
          symbol: r.symbol,
          alertId: r.alertId,
          revisitId: r.id,
          summary: `${r.symbol}: dismiss the ${when(r.triggeredAt)} ${r.reason === "drift" ? "drift" : r.reason === "stopped" ? "stop-out" : "fire"}${r.levelAtTrigger === null ? "" : ` at ${r.levelAtTrigger}`} from the queue for ${span}`,
        }
      );
    });
    btn.title =
      "Remove this row from the queue. The alert is not changed: it keeps its level and keeps watching. " +
      "After the wait, it comes back if price kept going past where it was dismissed.";
    return h("span", { class: "dismiss-control" }, btn, wait);
  }

  // A div rather than an <a>: the ticker inside is its own link, and links can't nest.
  function triggerRow(t, { stop = false } = {}) {
    const open = () => (location.hash = triggerHash(t.id));
    // The alert drawer's history only: where a buy at each fire would have put its stop.
    const fs = stop ? fireStop(t) : null;
    return h(
      "div",
      {
        class: `trigger-row clickable${freshIds.has(t.id) ? " new" : ""}`,
        role: "link",
        tabindex: "0",
        onclick: open,
        onkeydown: (e) => {
          if (e.key === "Enter") open();
        },
      },
      h("span", { class: "when", text: when(t.triggeredAt) }),
      h(
        "span",
        {},
        symbolLink(t.symbol, t.chartUrl),
        " ",
        bareHeadline(t),
        heldTag(t),
        reversedTag(t, true),
        fs
          ? h("div", {
              class: "note fire-stop",
              title: fireStopTitle(t, fs),
              text: `${STOP_ATR_MULTIPLE} ATR stop ${money(fs.stop)} · ATR ${money(fs.atr)}`,
            })
          : null
      ),
      h("span", { class: "status", text: t.status })
    );
  }

  /**
   * Where a stop placed at a fire would have sat: STOP_ATR_MULTIPLE ATRs under
   * the trigger price, rounded down to the nickel like every suggested stop.
   * The ATR is ATR(14) as of the close before the fire (TriggerRow.atr), what
   * was known then. Null for anything but a fire, or before it is recorded.
   */
  function fireStop(t) {
    if (!(t.atr > 0) || t.triggerPrice == null) return null;
    const raw = t.triggerPrice - STOP_ATR_MULTIPLE * t.atr;
    if (!(raw > 0)) return null;
    return { atr: t.atr, raw, stop: stopFloor(raw), price: t.triggerPrice };
  }

  const fireStopTitle = (t, fs) =>
    `A stop ${STOP_ATR_MULTIPLE} ATR under the trigger price: ${money(fs.price)} − ${STOP_ATR_MULTIPLE} × ${money(fs.atr)} = ${money(fs.raw)}, rounded down to $0.05. ` +
    "ATR(14) as of the close before the fire.";

  /** An instant's trading date, "YYYY-MM-DD" on the exchange clock (never UTC, never the machine's zone). */
  const EASTERN_DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
  const easternDate = (d) => EASTERN_DATE.format(d);

  /** The weekday before a "YYYY-MM-DD" date, as the same string. */
  function previousWeekday(date) {
    const d = new Date(`${date}T12:00:00Z`);
    do d.setUTCDate(d.getUTCDate() - 1);
    while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
    return d.toISOString().slice(0, 10);
  }

  /**
   * The first trading date the overview shows without asking: the last two
   * trading days, so Monday shows Friday too and a weekend shows Thursday and
   * Friday. Weekdays only, no holidays, the same approximation the reversion
   * window makes. Fires after the cutoff on a weekend still count as recent.
   */
  function recentTriggerCutoff(now = new Date()) {
    const today = easternDate(now);
    const day = new Date(`${today}T12:00:00Z`).getUTCDay();
    const latest = day === 0 || day === 6 ? previousWeekday(today) : today;
    return previousWeekday(latest);
  }

  // Whether the overview's older fires are showing. Kept across polls, so a
  // refresh doesn't fold the list back up under someone reading it.
  let triggersExpanded = false;

  function renderTriggers(rows, windowDays) {
    $("triggers-count").textContent = rows.length ? String(rows.length) : "";
    if (rows.length === 0) {
      $("triggers").replaceChildren(
        h("div", { class: "empty", text: `Nothing has fired in the last ${windowDays} days, and nothing is waiting on a decision.` })
      );
      return;
    }
    const cutoff = recentTriggerCutoff();
    const recent = rows.filter((t) => easternDate(new Date(t.triggeredAt)) >= cutoff);
    const older = rows.length - recent.length;
    const shown = triggersExpanded ? rows : recent;
    const toggle =
      older === 0
        ? null
        : h("button", {
            class: "show-more",
            "aria-expanded": String(triggersExpanded),
            text: triggersExpanded ? "Show fewer" : `Show ${older} more`,
            onclick: () => {
              triggersExpanded = !triggersExpanded;
              renderTriggers(rows, windowDays);
            },
          });
    const list = shown.length ? shown.map((t) => triggerRow(t)) : [h("div", { class: "empty", text: "Nothing has fired in the last two trading days." })];
    $("triggers").replaceChildren(...list, ...(toggle ? [toggle] : []));
  }

  const HOLDING_COLS = [
    { key: "symbol", label: "Symbol" },
    { key: "accounts", label: "Account" },
    { key: "shares", label: "Shares" },
    { key: "basis", label: "Basis" },
    { key: "price", label: "Price" },
    { key: "beta", label: "Beta" },
    { key: "atrPct", label: "ATR" },
    { key: "pctFromBasis", label: "vs basis" },
    { key: "bar", label: "", sortable: false },
    { key: "marketValue", label: "Value" },
  ];

  // Documents published before HoldingRow carried accounts have no such key.
  const accountsOf = (r) => r.accounts ?? [];
  const UNLABELED_ACCOUNT = "__none";

  /** A position is in an account if any of its lots is; unlabeled ones are their own bucket. */
  function inAccountFilter(r) {
    if (holdingsAccount === "all") return true;
    const accounts = accountsOf(r);
    if (holdingsAccount === UNLABELED_ACCOUNT) return accounts.length === 0;
    return accounts.includes(holdingsAccount);
  }

  /** Sorting by Account uses what the cell reads; no labels sort last, as nulls do. */
  /** ATR as a percent of the price, so a $5 stock and a $500 one compare. */
  const atrPct = (r) => (r.atr == null || !r.price ? null : (r.atr / r.price) * 100);
  // `?? null`: documents published before HoldingRow carried beta or atr have no such key.
  const holdingSortValue = (r, key) =>
    key === "accounts" ? accountsOf(r).join(", ") || null : key === "atrPct" ? atrPct(r) : r[key] ?? null;

  /**
   * The choices come from the rows themselves, so a renamed or emptied account
   * disappears on the next poll. Counts are of positions, not lots, and a
   * symbol held in two accounts is counted under both.
   */
  function renderAccountFilter(rows) {
    const counts = new Map();
    let unlabeled = 0;
    for (const r of rows) {
      const accounts = accountsOf(r);
      if (accounts.length === 0) unlabeled++;
      for (const a of accounts) counts.set(a, (counts.get(a) ?? 0) + 1);
    }
    const options = [...counts.keys()].sort().map((a) => ({ value: a, text: `${a} (${counts.get(a)})` }));
    if (unlabeled) options.push({ value: UNLABELED_ACCOUNT, text: `No account (${unlabeled})` });
    // One bucket is nothing to choose between, so the filter stays out of the way.
    // The toolbar itself stays: search and sort are useful with any number of accounts.
    $("holdings-toolbar").hidden = false;
    $("holdings-account").hidden = options.length < 2;
    // Drop a selection whose account is gone, or the table would render empty
    // with no way to see why.
    if (holdingsAccount !== "all" && !options.some((o) => o.value === holdingsAccount)) holdingsAccount = "all";
    const select = $("holdings-account");
    select.replaceChildren(h("option", { value: "all", text: `All accounts (${rows.length})` }), ...options.map((o) => h("option", o)));
    select.value = holdingsAccount;
  }

  /**
   * The sort menu's choices. A header click can leave a column and direction the
   * menu doesn't offer (Price, ascending), so renderSortMenu adds that one as an
   * extra choice rather than showing a sort that isn't the one in force.
   */
  const HOLDING_SORTS = [
    { key: "symbol", dir: 1, text: "symbol" },
    { key: "pctFromBasis", dir: -1, text: "best vs basis" },
    { key: "pctFromBasis", dir: 1, text: "worst vs basis" },
    { key: "marketValue", dir: -1, text: "largest value" },
    { key: "atrPct", dir: -1, text: "most volatile (ATR)" },
    { key: "beta", dir: -1, text: "highest beta" },
  ];
  const sortValue = (key, dir) => `${key}:${dir}`;

  function renderSortMenu() {
    const { key, dir } = holdingsSort;
    const options = HOLDING_SORTS.map((o) => ({ value: sortValue(o.key, o.dir), text: `Sort: ${o.text}` }));
    if (!options.some((o) => o.value === sortValue(key, dir))) {
      const label = HOLDING_COLS.find((c) => c.key === key)?.label || key;
      options.push({ value: sortValue(key, dir), text: `Sort: ${label.toLowerCase()} ${dir > 0 ? "ascending" : "descending"}` });
    }
    const select = $("holdings-sort");
    select.replaceChildren(...options.map((o) => h("option", o)));
    select.value = sortValue(key, dir);
  }

  function renderHoldings(rows) {
    renderAccountFilter(rows);
    renderSortMenu();
    const needle = holdingsQuery.trim().toLowerCase();
    const shown = rows.filter(inAccountFilter).filter((r) => !needle || r.symbol.toLowerCase().includes(needle));
    // Say "3 of 12" while a filter hides some, so a short list never reads as the whole book.
    $("holdings-count").textContent = shown.length === rows.length ? (rows.length ? String(rows.length) : "") : `${shown.length} of ${rows.length}`;
    const { key, dir } = holdingsSort;
    const sorted = [...shown].sort((a, b) => {
      const av = holdingSortValue(a, key);
      const bv = holdingSortValue(b, key);
      if (av === null) return 1;
      if (bv === null) return -1;
      return (typeof av === "string" ? av.localeCompare(bv) : av - bv) * dir;
    });
    // Scale bars to the largest move shown, capped so one outlier can't flatten
    // the rest. Measured over the filtered set: a hidden row must not set the scale.
    const span = Math.min(50, Math.max(5, ...shown.map((r) => Math.abs(r.pctFromBasis ?? 0))));
    const editable = canEditHoldings();
    const symbolPending = (symbol) => pendingOps.filter((p) => isHoldingsOp(p) && pendsOn(p, symbol));
    // Sent orders only, and the pill says why it is still there: Webull has it, the page doesn't yet.
    const pendingTitle = (symbol) => (symbolPending(symbol).every(orderSent) ? "Sent to Webull. Shown here after the next Webull read." : null);

    const head = h(
      "tr",
      {},
      ...HOLDING_COLS.map((c) =>
        h("th", {
          text: c.label,
          "aria-sort": c.key === key ? (dir > 0 ? "ascending" : "descending") : null,
          onclick:
            c.sortable === false
              ? null
              : () => {
                  holdingsSort = { key: c.key, dir: c.key === key ? -dir : c.key === "symbol" ? 1 : -1 };
                  renderHoldings(rows);
                },
        })
      )
    );

    const body = sorted.flatMap((r) => {
      const p = r.pctFromBasis;
      const width = p === null ? 0 : (Math.min(Math.abs(p), span) / span) * 50;
      const open = editable && expandedPositions.has(r.symbol);
      const toggle = () => {
        if (expandedPositions.has(r.symbol)) expandedPositions.delete(r.symbol);
        else expandedPositions.add(r.symbol);
        renderHoldings(rows);
      };
      const focused = r.symbol === focusedHolding;
      const row = h(
        "tr",
        {
          class: [r.ignored ? "ignored" : "", editable ? "clickable" : "", focused ? "focused" : ""].filter(Boolean).join(" ") || null,
          title: r.ignored ? "Not alerted (ignoreSymbols)" : null,
          tabindex: editable ? "0" : null,
          "aria-expanded": editable ? String(open) : null,
          onclick: editable ? toggle : null,
          onkeydown: editable
            ? (e) => {
                if (e.key === "Enter") toggle();
              }
            : null,
        },
        h(
          "td",
          {},
          symbolLink(r.symbol),
          ...alertsForSymbol(r.symbol).map((a) => h("span", { class: "tag alert", title: a.condition, text: `alert ${alertPillText(a)}` })),
          r.stops.length ? h("span", { class: "tag", text: `stop ${r.stops.join(", ")}` }) : null,
          // What `holdings check` would report, worked out in the browser so
          // nothing basis-derived has to be published to say it.
          ...holdingFlags(r).map((f) => h("span", { class: `tag ${f.kind}`, title: f.title, text: f.label })),
          symbolPending(r.symbol).length > 0 ? h("span", { class: "tag pending", title: pendingTitle(r.symbol), text: "change pending" }) : null
        ),
        h("td", { text: accountsOf(r).join(", ") || "—" }),
        h("td", { text: r.shares }),
        h("td", { text: money(r.basis) }),
        h("td", { text: money(r.price) }),
        // `+ 0` so a beta that rounds to zero from below reads 0.00, not -0.00.
        h("td", { text: r.beta == null ? "—" : (Math.round(r.beta * 100) / 100 + 0).toFixed(2) }),
        h("td", {
          text: atrPct(r) === null ? "—" : `${atrPct(r).toFixed(1)}%`,
          title: r.atr == null ? null : `Average true range (14 days): ${money(r.atr)} a day.`,
        }),
        h("td", { text: pct(p) }),
        h("td", { class: "bar-cell" }, h("div", { class: "bar" }, p ? h("span", { class: p > 0 ? "up" : "down", style: `width:${width}%` }) : null)),
        h("td", { text: money(r.marketValue) })
      );
      if (focused && scrollToFocused) {
        scrollToFocused = false;
        // After this batch is in the document, not while it is still detached.
        requestAnimationFrame(() => row.scrollIntoView({ block: "center" }));
      }
      return open ? [row, h("tr", { class: "detail-row" }, h("td", { colspan: String(HOLDING_COLS.length) }, positionDetail(r.symbol)))] : [row];
    });
    if (body.length === 0) {
      body.push(h("tr", {}, h("td", { class: "empty", colspan: String(HOLDING_COLS.length), text: rows.length ? "No positions match." : "No positions." })));
    }
    $("holdings").replaceChildren(h("thead", {}, head), h("tbody", {}, ...body));
    syncTableHead($("holdings"));
  }

  /**
   * Company name and sector for a symbol, or null when nothing is cached.
   *
   * The FMP profile cache has held these all along and only the exchange was
   * ever read, so every ticker on the page was a bare symbol with nothing to
   * say what it is. Absent means no cached profile, exactly as with
   * `tradingViewPrefixes` — a renderer shows the ticker alone.
   */
  const companyOf = (symbol) => current?.profiles?.[symbol] ?? null;
  function companyParts(symbol) {
    const info = companyOf(symbol);
    return info === null ? [] : [info.name, info.sector].filter(Boolean);
  }
  // ---- the src/holdings/engine.ts thresholds, mirrored ----------------------
  //
  // `holdings check` reports these three conditions to a CSV and nothing else,
  // and it isn't in the scheduled run, so the page never saw them.
  //
  // They are computed here rather than published because every one of them is
  // basis-derived: `pctAboveBasis` plus a price gives the basis away, so
  // putting them in dashboard.json would need them sealed in the vault. The
  // decrypted rows already carry `pctFromBasis` and `lastPurchaseDate`, so the
  // browser can just work them out - which makes the privacy rule structural
  // rather than something the next field has to remember (the same reason
  // `positionNote` and `positionValue` are client-side).
  //
  // Mirrored constants, so a test can diff them against the engine's.
  const ABOVE_BASIS_THRESHOLD_PCT = 10;
  const STAGNANT_MIN_DAYS = 30;
  const STAGNANT_MAX_PROFIT_PCT = 2;
  const STOP_ATR_MULTIPLE = 2;
  /** The most stops one stops.update takes. Keep in step with MAX_STOP_UPDATES in src/orders/execute.ts (a test diffs them). */
  const MAX_STOP_UPDATES = 300;
  const STOP_ATR_BAND = 0.1;
  /**
   * Stops are set on a nickel, rounded down (the user's rule, 2026-11-05):
   * 3.32 becomes 3.30, 3.349 too, 3.35 stays. The epsilon keeps a float like
   * 1.15 * 20 = 22.999… from flooring a nickel too far.
   */
  const STOP_INCREMENT = 0.05;
  const stopFloor = (n) => Math.round(Math.floor(n / STOP_INCREMENT + 1e-6) * STOP_INCREMENT * 100) / 100;

  /**
   * What `holdings check` would say about this position, as state rather than
   * as an event.
   *
   * The third condition it reports - a 3% appreciation band being crossed - is
   * deliberately absent. That one is an event: it depends on
   * `lastNotifiedAppreciationBand`, which lives in holdings.json's alertState
   * and never leaves the machine, so the browser cannot know whether a band
   * has already been reported. These two are pure functions of the row.
   */
  /** GTC orders at Webull last about 60 days (its docs: "typically 60 days"); say so a week ahead. */
  const GTC_DAYS = 60;
  const GTC_WARN_DAYS = 7;

  /**
   * For shares the Webull sync keeps, the stops are real orders: `stop short`
   * when they cover fewer whole shares than are held there (a stop can't be
   * placed for a fraction, so the fraction is never counted), and `stop expires`
   * when a GTC one is within a week of Webull's limit.
   */
  function webullStopFlags(row, now) {
    // typeof, not !vaultData: tests/holdings.test.ts evaluates this part of the
    // file on its own, where the vault doesn't exist at all.
    if (row.ignored || typeof vaultData === "undefined" || !vaultData) return [];
    const keptLots = vaultData.lots.filter((l) => l.symbol === row.symbol && keptByWebull(l));
    if (keptLots.length === 0) return [];
    const stops = vaultData.stops.filter((s) => s.symbol === row.symbol && s.webull);
    const flags = [];
    const held = Math.floor(keptLots.reduce((n, l) => n + l.count, 0) + 1e-9);
    const covered = stops.reduce((n, s) => n + (s.count ?? held), 0);
    if (stops.length > 0 && covered < held) {
      flags.push({ kind: "stop-short", label: "stop short", title: `Webull stops cover ${covered} of the ${held} whole shares held there.` });
    }
    const expiring = stops.filter((s) => s.webull.timeInForce === "GTC" && s.webull.placedAt && now - Date.parse(s.webull.placedAt) > (GTC_DAYS - GTC_WARN_DAYS) * 86_400_000);
    if (expiring.length > 0) {
      flags.push({ kind: "stop-expires", label: "stop expires", title: `A GTC stop placed ${expiring[0].webull.placedAt.slice(0, 10)} nears Webull's ~${GTC_DAYS}-day limit. Replace it to keep it.` });
    }
    return flags;
  }

  function holdingFlags(row, now = Date.now()) {
    const flags = [...stopFlags(row), ...webullStopFlags(row, now)];
    if (row.pctFromBasis === null) return flags;
    if (row.pctFromBasis >= ABOVE_BASIS_THRESHOLD_PCT) {
      flags.push({ kind: "above-basis", label: `+${ABOVE_BASIS_THRESHOLD_PCT}% over basis`, title: `Up ${row.pctFromBasis.toFixed(1)}% on cost.` });
    }
    const days = (now - new Date(row.lastPurchaseDate).getTime()) / 86_400_000;
    if (days >= STAGNANT_MIN_DAYS && row.pctFromBasis < STAGNANT_MAX_PROFIT_PCT) {
      flags.push({
        kind: "stagnant",
        label: "stagnant",
        title: `Held ${Math.floor(days)} days and still under +${STAGNANT_MAX_PROFIT_PCT}% on cost.`,
      });
    }
    return flags;
  }

  /**
   * A position with no stop, or whose nearest stop is off the STOP_ATR_MULTIPLE
   * target by more than STOP_ATR_BAND average true ranges: tight inside it,
   * loose beyond it. An ignored position is cash parking and needs no stop.
   * With no ATR or no quote there is nothing to measure the stop against, so
   * only "no stop" can be said.
   *
   * Measured from the highest close since purchase, or today's price when it
   * is higher: where a trailing stop is set from. Measuring from the price
   * alone would call a stop tight after an ordinary pullback, and suggest
   * lowering it, which a trailing stop never does. A price already more than
   * STOP_ATR_MULTIPLE ATRs under that high is "past trail": the trail would
   * have exited, and the stop it implies is above the market.
   */
  function stopFlags(row) {
    if (row.ignored) return [];
    const trail = trailFor(row);
    if (row.stops.length === 0) return [{ kind: "no-stop", label: "no stop", title: noStopTitle(trail) }];
    if (trail === null) return [];
    const { fromHigh, reference, suggested, drop } = trail;
    const stop = Math.max(...row.stops);
    if (stop >= row.price) return [{ kind: "stop-tight", label: "stop tight", title: `Price is at or under the stop at ${stop.toFixed(2)}.` }];
    // The price has fallen further from its high than the trail allows, so the
    // stop it suggests sits at or above the market, where no sell stop can go.
    // That is a decision about staying in, not a stop to move, so it is its
    // own pill rather than "stop loose" pointing at a price nobody can set.
    if (suggested >= row.price) {
      return [
        {
          kind: "past-trail",
          label: "past trail",
          title:
            `Price is ${drop.toFixed(1)} ATR under its high close of ${reference.toFixed(2)} since purchase; ` +
            `a ${STOP_ATR_MULTIPLE} ATR trailing stop would have exited near ${suggested.toFixed(2)}. Your stop is at ${stop.toFixed(2)}.`,
        },
      ];
    }
    const atrs = (reference - stop) / row.atr;
    const tight = atrs < STOP_ATR_MULTIPLE - STOP_ATR_BAND;
    if (!tight && atrs <= STOP_ATR_MULTIPLE + STOP_ATR_BAND) return [];
    // Rounded away from the target, so a flagged 1.86 never reads "1.9" and a
    // flagged 2.14 never reads "2.1", the band's own edges.
    const shown = (tight ? Math.floor(atrs * 10) : Math.ceil(atrs * 10)) / 10;
    const under = fromHigh ? `the high close of ${reference.toFixed(2)} since purchase` : "the price";
    return [
      {
        kind: tight ? "stop-tight" : "stop-loose",
        label: tight ? "stop tight" : "stop loose",
        title:
          `Stop ${stop.toFixed(2)} is ${shown.toFixed(1)} ATR under ${under} (ATR ${row.atr.toFixed(2)} a day); ` +
          `${STOP_ATR_MULTIPLE} ATR would put it near ${suggested.toFixed(2)}.`,
      },
    ];
  }

  /**
   * Where a STOP_ATR_MULTIPLE trailing stop sits for a row: under its high close
   * since purchase, or today's price when that is higher, rounded down to the
   * nickel a stop is set on (`stopFloor`). Null with no ATR or
   * no quote. `drop` is how far the price is under that reference, in ATRs,
   * rounded down, for the past-trail sentences.
   */
  function trailFor(row) {
    if (row.atr == null || !(row.atr > 0) || row.price === null) return null;
    // `> price`, not `>=`: at a tie, "under the price" is the plainer sentence.
    const fromHigh = row.highClose != null && row.highClose > row.price;
    const reference = fromHigh ? row.highClose : row.price;
    return {
      fromHigh,
      reference,
      suggested: stopFloor(reference - STOP_ATR_MULTIPLE * row.atr),
      raw: reference - STOP_ATR_MULTIPLE * row.atr,
      drop: Math.floor(((reference - row.price) / row.atr) * 10) / 10,
      atr: row.atr,
      price: row.price,
    };
  }

  /** The "no stop" title, with a suggestion when there is anything to base one on. */
  function noStopTitle(trail) {
    if (trail === null) return "No stop set on this position.";
    const { fromHigh, reference, suggested, drop, atr, price } = trail;
    if (suggested >= price) {
      return (
        `No stop set, and the price is already ${drop.toFixed(1)} ATR under its high close of ${reference.toFixed(2)} since purchase: ` +
        `a ${STOP_ATR_MULTIPLE} ATR trailing stop would have exited near ${suggested.toFixed(2)}.`
      );
    }
    const under = fromHigh ? `the high close of ${reference.toFixed(2)} since purchase` : "the price";
    return `No stop set. ${STOP_ATR_MULTIPLE} ATR under ${under} (ATR ${atr.toFixed(2)} a day) would put one near ${suggested.toFixed(2)}.`;
  }
  // ---- end of the src/holdings/engine.ts mirror -----------------------------

  /** Inline, after a row's numbers. */
  function companyNote(symbol) {
    const parts = companyParts(symbol);
    return parts.length === 0 ? null : muted(` · ${parts.join(" · ")}`);
  }
  /** Its own line, under a drawer's title. */
  function companyLine(symbol) {
    const info = companyOf(symbol);
    if (info === null) return null;
    const parts = [info.name, info.sector, info.industry].filter(Boolean);
    return parts.length === 0 ? null : h("p", { class: "muted drawer-company", text: parts.join(" · ") });
  }

  /**
   * Live alerts closest to firing.
   *
   * `buildDashboard` has always computed this and `renderDashboard` has always
   * printed it, but the page had no renderer at all, so the one place the
   * document was read by a person silently dropped it.
   *
   * Collapsed behind a <details> for the reason it is off by default in the
   * terminal: a hundred names within a few percent of firing is market noise,
   * not a to-do list. The arrow carries the side, because "90.48 → 90.40"
   * alone doesn't say price has to *fall*. A negative distance means the price
   * condition is already met and only a volume gate is holding it.
   */
  function renderApproaching(rows, total) {
    $("approaching-section").hidden = rows.length === 0;
    if (rows.length === 0) return;
    $("approaching-summary").textContent = `${total} within range of firing${total > rows.length ? ` (showing the nearest ${rows.length})` : ""}`;
    $("approaching").replaceChildren(
      ...rows.map((a) =>
        h(
          "div",
          { class: "approach-row" },
          h("span", { class: "approach-dist", text: a.distancePct === null ? "vol" : `${a.distancePct >= 0 ? "+" : ""}${a.distancePct.toFixed(2)}%` }),
          symbolLink(a.symbol, a.chartUrl),
          h("a", { class: "plain", href: alertHash(a.alertId), text: ` ${money(a.price)} ${ARROW[a.side] ?? "→"} ${a.trigger === null ? "volume" : money(a.trigger)}` }),
          a.hasVolumeCondition ? h("span", { class: "tag", text: "+vol" }) : null,
          companyNote(a.symbol)
        )
      )
    );
  }

  const ARROW = { below: "↓", above: "↑" };

  // ---- spread stops ---------------------------------------------------------
  //
  // Set by spread-book through the shared directory and read-only here: the
  // next sync would undo an edit. Fired stops first, then nearest their level.

  /** spread-book publishes twice a trading day; older than this and its pipeline has stopped. */
  const SPREAD_LEVELS_STALE_HOURS = 30;
  // One tab each, reused across clicks, like the chart link's.
  const SPREAD_BOOK_TARGET = "spread-book";
  const OPTIONSTRAT_TARGET = "optionstrat";

  /**
   * The links on a spread-stop row. spread-book's report opens on that spread
   * (?spread=). OptionStrat's saved trade shows the quantity, so its link comes
   * only from the unlocked vault and the pill is absent on a locked page.
   */
  function spreadLinks(r) {
    const book = current?.site?.spreadBookUrl;
    const os = vaultData?.spreadLinks?.[r.key];
    return [
      // A paper trade's spread is in spread-book's paper book, under paper/.
      book ? h("a", { class: "tag link", href: `${book}/${r.paper ? "paper/" : ""}?spread=${encodeURIComponent(r.reportKey)}`, target: SPREAD_BOOK_TARGET, text: "spread-book", title: r.paper ? "Open this paper trade in spread-book's paper book" : "Open this spread in spread-book" }) : null,
      os ? h("a", { class: "tag link", href: os, target: OPTIONSTRAT_TARGET, text: "OptionStrat", title: "Open the saved trade in OptionStrat" }) : null,
    ].filter(Boolean);
  }

  function renderSpreadStops(section) {
    const rows = section?.rows ?? [];
    $("spreads-section").hidden = rows.length === 0;
    if (rows.length === 0) return;
    $("spreads-count").textContent = String(rows.length);
    const asOf = section.syncedFrom === null ? null : new Date(section.syncedFrom);
    const stale = asOf !== null && Date.now() - asOf.getTime() > SPREAD_LEVELS_STALE_HOURS * 3_600_000;
    $("spreads-note").textContent =
      (asOf === null ? "" : `Levels from spread-book's snapshot of ${when(section.syncedFrom)}${stale ? " — stale: spread-book hasn't sent new levels since" : ""}. `) +
      "Each is the stock price at which that spread's loss would reach its stop. The stock price stands in for the spread's: check the spread's own price before acting.";
    $("spreads-note").classList.toggle("warn", stale);
    // Closed by default (the user's call, 2026-10-27), so the summary carries
    // what would make someone open it: a stop reached, or levels gone stale.
    const atStop = rows.filter((r) => r.fired !== null).length;
    $("spreads-summary").textContent =
      `${rows.length} ${rows.length === 1 ? "stop" : "stops"} watched` + (atStop > 0 ? `, ${atStop} at its stop` : "") + (stale ? " — levels stale" : "");
    $("spreads-summary").classList.toggle("warn", atStop > 0 || stale);
    const sorted = [...rows].sort(
      (a, b) => (a.fired !== null) !== (b.fired !== null) ? (a.fired !== null ? -1 : 1) : (a.distancePct ?? Infinity) - (b.distancePct ?? Infinity)
    );
    $("spreads").replaceChildren(
      ...sorted.map((r) => {
        const way = r.direction === "down" ? "below" : "above";
        const dist = r.distancePct === null ? "–" : r.distancePct <= 0 ? "past" : `${r.distancePct.toFixed(1)}%`;
        const delta = r.shortDeltaAtLevel === null ? "" : `, short Δ ${r.shortDeltaAtLevel.toFixed(2)}`;
        // "CRM 260/270 call, expires 2026-11-20: (spread $3.39, short Δ 0.44)" over "Stop above 252.91, Now 248.51".
        return h(
          "div",
          { class: `trigger-row spread-row${r.fired !== null && freshSpreadIds.has(r.fired.id) ? " new" : ""}` },
          h("span", { class: "when", text: dist, title: "How far the stock is from the stop level" }),
          h(
            "span",
            {},
            h(
              "span",
              { class: "spread-line" },
              symbolLink(r.symbol, r.chartUrl),
              ` ${r.label.slice(r.symbol.length + 1)}, expires ${r.expiration}: (spread $${r.stopDebit.toFixed(2)}${delta})`
            ),
            h(
              "span",
              { class: "spread-line" },
              `Stop ${way} ${r.level}${r.price === null ? "" : `, Now ${r.price}`}`,
              r.fired === null ? "" : `. Fired at ${r.fired.price}, ${when(r.fired.at)}.`
            )
          ),
          h(
            "span",
            { class: "status spread-tags" },
            ...(r.paper ? [h("span", { class: "tag paper", text: "paper", title: "A paper trade's stop: spread-book's paper book, not a real position" })] : []),
            ...(r.fired === null ? [] : [h("span", { class: "tag at-stop", text: "at stop" })]),
            ...spreadLinks(r)
          )
        );
      })
    );
  }

  function renderQuiet(notes, total) {
    $("quiet-section").hidden = notes.length === 0;
    $("quiet-summary").textContent = `${total} watched a while with nothing since${total > notes.length ? ` (showing ${notes.length})` : ""}`;
    // Notes are plain strings that open with "SYMBOL:" (quietWatchNote).
    $("quiet").replaceChildren(...notes.map((n) => h("li", {}, ...linkLeadingSymbol(n, n.match(/^([^\s:]+):/)?.[1]))));
  }

  /**
   * The one thing on this page that asks the reader to go and do something.
   * Nothing here is recoverable from the browser: the queue is on SQS and the
   * login lives on the machine that drains it, so the banner names the command
   * rather than offering a button that could not work (see the header of
   * src/ops/pull.ts on why nothing can push to the machine).
   */
  function renderAuthBanner() {
    const since = authExpiredSince();
    const el = $("auth-banner");
    el.hidden = since === null;
    if (since === null) return;
    el.replaceChildren(
      h("strong", { text: "⚠ Schwab login expired" }),
      document.createTextNode(` ${ago(since)}. Checks are paused and queued changes are waiting.`),
      h(
        "span",
        { class: "auth-detail" },
        "Schwab refresh tokens last 7 days and only a browser sign-in renews one. Run ",
        h("code", { text: "node dist/cli.js schwab-login" }),
        " on the machine that runs the checks; queued changes apply at the next check after that."
      )
    );
  }

  function renderUpdated() {
    if (!current) return;
    const el = $("updated");
    // The next check belongs here, not only on a pending change: "when does
    // this refresh?" is asked whether or not anything is queued, and the age
    // alone can't answer it - a quiet run publishes nothing, so a document an
    // hour old is normal rather than a sign the checker stopped.
    const next = nextCheckText();
    el.textContent = `Updated ${ago(current.generatedAt)}${next === null ? "" : ` · ${next}`}`;
    el.classList.toggle("stale", authExpiredSince() !== null || (next !== null && checkIsOverdue()));
    el.title = `Document built ${new Date(current.generatedAt).toLocaleString()}`;
  }

  /**
   * "next check 1:55 AM" for the header, or null when nothing published says.
   * Same source as the note on a pending change: projectedNextCheck, then the
   * age of the last drain when even that can't be projected.
   */
  function nextCheckText() {
    // A next check is coming, but it will not check anything, so do not name a
    // time. The banner carries the detail; this is the one-line version.
    if (authExpiredSince() !== null) return "checks paused, login expired";
    const next = projectedNextCheck();
    if (next !== null) return `next check ${when(next)}`;
    const last = current?.opsProcessedThrough ?? null;
    if (last === null || (current?.opsIntervalMinutes ?? null) === null) return null;
    return checkIsOverdue() ? `no check since ${when(last)}` : "next check due now";
  }

  /**
   * When the next check should run, as an ISO string, or null when that can't
   * be said honestly (nothing published a schedule, or the run is late).
   *
   * The scheduler's own `opsNextCheckAt` while it is still ahead; with none,
   * one cadence after the last drain. When the publisher skips quiet runs
   * (`opsMaxStaleMinutes`), a time that has passed usually means a run
   * happened and published nothing, so step it forward by the cadence - the
   * task repeats on a fixed grid, and the run ending its daily window always
   * publishes (shouldPublish), so stepping never crosses into the night. It
   * stops once checkIsOverdue says the quiet has outlasted the skip window.
   * When every run publishes, a passed time really is a late run, so nothing
   * is stepped.
   */
  function projectedNextCheck() {
    const now = Date.now();
    const next = current?.opsNextCheckAt ?? null;
    if (next !== null && new Date(next).getTime() > now) return next;
    const interval = current?.opsIntervalMinutes ?? null;
    const last = current?.opsProcessedThrough ?? null;
    if (interval === null || interval <= 0 || last === null) return null;
    const step = interval * 60_000;
    const base = next !== null ? new Date(next).getTime() : new Date(last).getTime() + step;
    if (base > now) return new Date(base).toISOString();
    if ((current?.opsMaxStaleMinutes ?? null) === null || checkIsOverdue()) return null;
    return new Date(base + Math.ceil((now - base) / step) * step).toISOString();
  }

  /**
   * Late rather than merely due. The allowance is the publisher's skip window
   * (`opsMaxStaleMinutes`) plus OPS_OVERDUE_FACTOR intervals: a quiet run
   * publishes nothing, so a document up to that old is what a healthy task
   * looks like. Without the skip window the page called a running task
   * stopped every time it went half an hour without news (2026-09-18).
   */
  function checkIsOverdue() {
    const next = current?.opsNextCheckAt ?? null;
    if (next !== null && new Date(next).getTime() > Date.now()) return false;
    const last = current?.opsProcessedThrough ?? null;
    const interval = current?.opsIntervalMinutes ?? null;
    if (last === null || interval === null) return false;
    const allowance = (current?.opsMaxStaleMinutes ?? 0) + interval * OPS_OVERDUE_FACTOR;
    return (Date.now() - new Date(last).getTime()) / 60_000 >= allowance;
  }

  function render(d) {
    keepingFocus(() => renderDocument(d));
  }

  function renderDocument(d) {
    current = d;
    resolveFirstLoad();
    renderUpdated();
    renderAuthBanner();
    $("nav-alerts-count").textContent = String(d.summary.liveAlerts);
    // Every open entry, the same number as the overview tile.
    $("nav-queue-count").textContent = String(d.summary.openRevisits);
    // Holdings come from the decrypted vault when unlocked, or from the document
    // when the publisher includes them in the clear (web.holdings). Otherwise
    // they're absent from dashboard.json entirely, not merely hidden here.
    renderTiles(d.summary, holdingRows() !== null);
    renderStrip(d);
    renderQueue(d.revisitQueue);
    renderStopOutsButton(d.revisitQueue);
    renderSpreadStops(d.spreadStops);
    renderTriggers(d.recentTriggers ?? [], d.summary.windowDays);
    renderApproaching(d.approaching ?? [], d.approachingTotal ?? 0);
    renderQuiet(d.quietWatches, d.quietTotal);
    renderOpsControls();
    syncAgentTools();
    renderHoldingsView();
    renderDrawer(parseRoute().drawer);
  }

  // ---- log view -------------------------------------------------------------

  // log.json: the changes made to alerts without anyone asking at the time
  // (src/alerts/autoLog.ts), newest first. Small, so every poll re-reads it,
  // which keeps the rail's count of today's changes current on every view.
  let logDoc = null;
  let logPromise = null;
  // Days whose accordion someone opened or closed, so a poll's re-render
  // keeps them that way. Unset days follow the rule: today open, the rest shut.
  const logToggled = new Map();

  const LOG_KINDS = { follow: "followed price", purchase: "purchase", cover: "new position" };
  const logDay = (iso) => new Date(iso).toLocaleDateString("en-CA");

  function ensureLog(force = false) {
    if (logPromise && !force) return logPromise;
    logPromise = fetch("log.json", { cache: "no-store" })
      .then((resp) => {
        // A site published before the Log existed has no log.json: an empty log, not an error.
        if (resp.status === 404) return { changes: [] };
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return resp.json();
      })
      .then((doc) => {
        logDoc = doc;
        renderLog();
      })
      .catch((err) => {
        logPromise = null;
        $("log").replaceChildren(h("p", { class: "empty", text: `Couldn't load log.json (${err.message}).` }));
      });
    return logPromise;
  }

  function renderLog() {
    const changes = logDoc?.changes ?? [];
    const today = localToday();
    const todays = changes.filter((c) => logDay(c.at) === today).length;
    $("nav-log-count").textContent = todays > 0 ? String(todays) : "";
    $("log-count").textContent = changes.length > 0 ? String(changes.length) : "";
    if (changes.length === 0) {
      $("log").replaceChildren(h("p", { class: "empty card", text: "No automatic changes in the last 30 days." }));
      return;
    }
    const days = new Map();
    for (const c of changes) {
      const day = logDay(c.at);
      if (!days.has(day)) days.set(day, []);
      days.get(day).push(c);
    }
    const sections = [...days.entries()].map(([day, rows]) => {
      const label = day === today ? "Today" : new Date(rows[0].at).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
      const open = logToggled.has(day) ? logToggled.get(day) : day === today;
      const details = h(
        "details",
        { class: "card log-day", "data-day": day, open },
        h("summary", {}, h("span", { class: "day", text: label }), h("span", { text: `${rows.length} change${rows.length === 1 ? "" : "s"}` })),
        rows.map(logRow)
      );
      details.addEventListener("toggle", () => logToggled.set(day, details.open));
      return details;
    });
    $("log").replaceChildren(...sections);
  }

  function logRow(c) {
    const time = new Date(c.at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    return h(
      "div",
      { class: "log-row" },
      h("span", { class: "time", text: time }),
      h("span", {}, symbolLink(c.symbol)),
      h("span", {}, h("span", { class: "tag", text: LOG_KINDS[c.kind] ?? c.kind })),
      h("span", { class: "text" }, c.text, c.alertId ? [" ", h("a", { href: `#/alert/${encodeURIComponent(c.alertId)}`, text: "Alert" })] : null)
    );
  }

  // ---- alerts view ----------------------------------------------------------

  function ensureAlerts(force = false) {
    if (alertsPromise && !force) return alertsPromise;
    alertsPromise = fetch("alerts.json", { cache: "no-store" })
      .then((resp) => {
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return resp.json();
      })
      .then((doc) => {
        alertsDoc = doc;
        keepingFocus(() => {
          populateKindFilter();
          if (baseView === "alerts") renderAlerts();
          const drawer = parseRoute().drawer;
          if (drawer) renderDrawer(drawer);
        });
      })
      .catch((err) => {
        alertsPromise = null;
        $("alerts-status").textContent = `Couldn't load alerts.json (${err.message}).`;
      });
    return alertsPromise;
  }

  function populateKindFilter() {
    const counts = {};
    for (const a of alertsDoc.alerts) counts[a.kind] = (counts[a.kind] ?? 0) + 1;
    if (alertsFilter.kind !== "all" && !counts[alertsFilter.kind]) alertsFilter.kind = "all";
    const select = $("alerts-kind");
    select.replaceChildren(
      h("option", { value: "all", text: `All kinds (${alertsDoc.alerts.length})` }),
      ...Object.keys(counts)
        .sort()
        .map((k) => h("option", { value: k, text: `${KIND_LABEL[k] ?? k} (${counts[k]})` }))
    );
    select.value = alertsFilter.kind;
  }

  function nullsLast(x, y, dir) {
    if (x === null && y === null) return 0;
    if (x === null) return 1;
    if (y === null) return -1;
    return (x < y ? -1 : x > y ? 1 : 0) * dir;
  }

  const ALERT_SORTS = {
    symbol: (a, b) => a.symbol.localeCompare(b.symbol),
    closest: (a, b) => nullsLast(a.vsLevelPct === null ? null : Math.abs(a.vsLevelPct), b.vsLevelPct === null ? null : Math.abs(b.vsLevelPct), 1),
    triggered: (a, b) => b.triggerCount - a.triggerCount || nullsLast(a.lastTriggeredAt, b.lastTriggeredAt, -1),
    recent: (a, b) => nullsLast(a.lastTriggeredAt, b.lastTriggeredAt, -1),
    leastRecent: (a, b) => nullsLast(a.lastTriggeredAt, b.lastTriggeredAt, 1),
    vsLevelDesc: (a, b) => nullsLast(a.vsLevelPct, b.vsLevelPct, -1),
    vsLevelAsc: (a, b) => nullsLast(a.vsLevelPct, b.vsLevelPct, 1),
    vsAtrDesc: (a, b) => nullsLast(a.vsLevelAtr, b.vsLevelAtr, -1),
    vsAtrAsc: (a, b) => nullsLast(a.vsLevelAtr, b.vsLevelAtr, 1),
    newest: (a, b) => b.createdAt.localeCompare(a.createdAt),
  };

  /**
   * The alerts table's sortable headers, each a pair of ALERT_SORTS keys: the
   * first is what a click on another column lands on (descending, as Holdings'
   * columns start), the second what a second click flips to. Unlike "closest",
   * "vs level" sorts by the signed percent, so above and below stay apart, and
   * "ATRs" by the same gap in ATRs, which reads the same for a $1 and a $300 stock.
   * Rows with no value (never fired, no price) sort last either way.
   */
  const ALERT_HEADER_SORTS = {
    "vs level": ["vsLevelDesc", "vsLevelAsc"],
    ATRs: ["vsAtrDesc", "vsAtrAsc"],
    "Last fired": ["recent", "leastRecent"],
  };

  // ---- the A-Z rail ---------------------------------------------------------
  //
  // A jump list down the left of the alerts table. Only meaningful while the
  // table is sorted by symbol - under "closest to level" or "most triggered"
  // the symbols are in no alphabetical order, and a tab marked M would land
  // somewhere arbitrary - so the rail is hidden under every other sort rather
  // than lying about where it goes.

  /** A symbol's bucket: its first letter, or "#" for the digits and $^ prefixes SYMBOL_RE allows. */
  const initialOf = (symbol) => {
    const c = symbol.trim().charAt(0).toUpperCase();
    return c >= "A" && c <= "Z" ? c : "#";
  };

  const ALPHABET = ["#", ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
  // Height of one tab including its gap, and the chrome above and below the
  // rail. Both are measured from the rendered rail when there is one, so a
  // change to .alpha-rail's padding or font size doesn't need a change here.
  const RAIL_FALLBACK_TAB_PX = 17;
  const RAIL_MIN_TABS = 4;

  /**
   * Splits the alphabet into at most `slots` consecutive groups.
   *
   * Groups are sized by how many letters they span, not by how many alerts
   * they hold: the rail is a map of the alphabet, and a reader looking for
   * "MSFT" wants the tab covering M wherever it falls. Sized evenly, with the
   * remainder spread across the leading groups so no group is more than one
   * letter longer than another.
   */
  function railGroups(slots) {
    if (slots >= ALPHABET.length) return ALPHABET.map((letter) => [letter]);
    const groups = [];
    const size = Math.floor(ALPHABET.length / slots);
    let extra = ALPHABET.length % slots;
    for (let i = 0; i < ALPHABET.length; ) {
      const take = size + (extra > 0 ? 1 : 0);
      if (extra > 0) extra--;
      groups.push(ALPHABET.slice(i, i + take));
      i += take;
    }
    return groups;
  }

  /** How many tabs fit beside the table, from the height actually available. */
  function railCapacity(rail) {
    const tab = rail.firstElementChild;
    const tabPx = tab ? tab.getBoundingClientRect().height + 1 : RAIL_FALLBACK_TAB_PX;
    // The rail is sticky under the header, so what it has to play with is the
    // viewport below its own top edge, less the same margin again at the foot.
    const top = rail.getBoundingClientRect().top;
    const available = window.innerHeight - Math.max(top, 0) - 12;
    return Math.max(RAIL_MIN_TABS, Math.floor(available / Math.max(tabPx, 1)));
  }

  let jumpedRow = null;

  /** Scrolls the first row in `letters` into view and marks where it landed. */
  function jumpToLetters(letters) {
    const table = $("alerts-table");
    const rows = [...table.querySelectorAll("tbody tr[data-initial]")];
    const target = rows.find((tr) => letters.includes(tr.dataset.initial));
    if (!target) return;
    if (jumpedRow) jumpedRow.classList.remove("jumped");
    jumpedRow = target;
    target.classList.add("jumped");
    target.scrollIntoView({ block: "start", behavior: "smooth" });
  }

  /**
   * Builds the rail for the rows currently in the table. `present` is the set
   * of initials those rows actually use; a group with none of them is rendered
   * disabled rather than dropped, so the rail keeps the same shape while a
   * search narrows the list.
   *
   * Whether there is a rail at all is decided by the *whole* alert list, not by
   * `present`. Otherwise typing into the search box makes the rail vanish the
   * moment the matches share an initial, shifting the table sideways under the
   * cursor - and the navigation disappears exactly when it is being used.
   */
  function renderAlphaRail(present) {
    const rail = $("alerts-index");
    const initials = new Set((alertsDoc ? alertsDoc.alerts : []).map((a) => initialOf(a.symbol)));
    if (alertsFilter.sort !== "symbol" || initials.size < 2) {
      rail.hidden = true;
      rail.replaceChildren();
      return;
    }
    rail.hidden = false;
    // Two passes: the first gives the rail a tab to measure, the second sizes
    // the groups to the height that tab turns out to need.
    const draw = (slots) => {
      rail.replaceChildren(
        ...railGroups(slots).map((letters) => {
          const label = letters.length === 1 ? letters[0] : `${letters[0]}–${letters[letters.length - 1]}`;
          const enabled = letters.some((l) => present.has(l));
          return h("button", {
            type: "button",
            text: label,
            title: enabled ? `Jump to ${label}` : `No alerts under ${label}`,
            ...(enabled ? { onclick: () => jumpToLetters(letters) } : { disabled: "disabled" }),
          });
        })
      );
    };
    draw(ALPHABET.length);
    const capacity = railCapacity(rail);
    if (capacity < ALPHABET.length) draw(capacity);
  }

  function renderAlerts() {
    renderAddForm();
    renderPending();
    const table = $("alerts-table");
    if (!alertsDoc) {
      table.replaceChildren();
      if (!$("alerts-status").textContent.startsWith("Couldn't")) $("alerts-status").textContent = "Loading…";
      return;
    }
    const needle = alertsFilter.q.trim().toLowerCase();
    const rows = alertsDoc.alerts
      .filter((a) => alertsFilter.kind === "all" || a.kind === alertsFilter.kind)
      .filter((a) => !needle || a.symbol.toLowerCase().includes(needle) || a.condition.toLowerCase().includes(needle))
      .sort(ALERT_SORTS[alertsFilter.sort] ?? ALERT_SORTS.symbol);
    $("alerts-status").textContent = `${rows.length} of ${alertsDoc.alerts.length} · prices ${ago(alertsDoc.generatedAt)}`;

    const head = h(
      "tr",
      {},
      ...["Symbol", "Condition", "Direction", "Level", "Price", "vs level", "ATRs", "Fired", "Last fired"].map((l) => {
        const pair = ALERT_HEADER_SORTS[l];
        if (!pair) return h("th", { text: l });
        const at = pair.indexOf(alertsFilter.sort);
        return h("th", {
          text: l,
          class: "sortable",
          "aria-sort": at === -1 ? null : at === 0 ? "descending" : "ascending",
          onclick: () => {
            alertsFilter.sort = at === 0 ? pair[1] : pair[0];
            $("alerts-sort").value = alertsFilter.sort;
            renderAlerts();
          },
        });
      })
    );
    const open = (id) => (location.hash = alertHash(id));
    const body = rows.map((a) =>
      h(
        "tr",
        {
          class: "clickable",
          tabindex: "0",
          // What the A-Z rail scrolls to; set on every row so the rail works
          // against whatever the current filter left in the table.
          "data-initial": initialOf(a.symbol),
          onclick: () => open(a.id),
          onkeydown: (e) => {
            if (e.key === "Enter") open(a.id);
          },
        },
        h("td", {}, symbolLink(a.symbol, a.chartUrl), heldTag(a)),
        h("td", { class: "cond" }, a.condition, waitingTag(a), pendingTag(a.id)),
        h("td", { class: "dir", text: a.direction ? DIRECTION_LABEL[a.direction] ?? a.direction : "–" }),
        h("td", {}, money(a.level ?? a.movingLevel), a.level === null && a.movingLevel !== null ? h("span", { class: "tag", text: "moving" }) : null),
        h("td", { text: money(a.price) }),
        h("td", { text: pct(a.vsLevelPct) }),
        h("td", { text: atrGap(a.vsLevelAtr), title: a.atr === null ? "No ATR yet" : `ATR ${money(a.atr)}` }),
        h("td", { text: a.triggerCount }),
        h("td", { text: a.lastTriggeredAt ? when(a.lastTriggeredAt) : "never" })
      )
    );
    if (body.length === 0) {
      table.replaceChildren(h("tbody", {}, h("tr", {}, h("td", { class: "empty", colspan: "9", text: "No alerts match." }))));
      renderAlphaRail(new Set());
      syncTableHead(table);
      return;
    }
    jumpedRow = null;
    table.replaceChildren(h("thead", {}, head), h("tbody", {}, ...body));
    renderAlphaRail(new Set(rows.map((a) => initialOf(a.symbol))));
    syncTableHead(table);
  }

  // ---- pinned table headers -------------------------------------------------
  //
  // The Holdings and Alerts header rows stay in view under the queue strip
  // while the page scrolls, and everything above the table (the toolbar, the
  // add forms) scrolls away as normal.
  //
  // The header row can't simply be `position: sticky`: a sticky cell sticks to
  // its nearest scrolling ancestor, and these tables sit in an `overflow-x:
  // auto` wrapper so they can scroll sideways on a phone (Alerts does even at
  // 1100px). That wrapper never scrolls vertically, so the header went off the
  // top with the page. Moving it from a scroll handler worked but lagged the
  // page by a frame and visibly bounced.
  //
  // So each table has a .table-head above its wrapper: a copy of the header
  // row, sticky, which the browser keeps in place itself. The wrapper is pulled
  // up under it by the header's height, so the copy covers the real row
  // exactly. The real row stays in the table for screen readers and for column
  // sizing; the copy is aria-hidden, and a click on it is passed to the real
  // cell. Only sideways scrolling is followed by script.

  const PINNED_TABLES = ["holdings", "alerts-table"];

  /** Rebuilds a table's pinned copy of its header row, to its current column widths. */
  function syncTableHead(table) {
    const wrap = table.parentElement;
    const strip = wrap.previousElementSibling;
    const head = table.tHead;
    // A hidden view measures zero; the ResizeObserver brings it back here when shown.
    if (table.offsetParent === null) return;
    if (!head) {
      strip.hidden = true;
      wrap.style.marginTop = "";
      return;
    }
    const copy = head.cloneNode(true);
    const cells = [...head.rows[0].cells];
    [...copy.rows[0].cells].forEach((cell, i) => (cell.style.width = `${cells[i].getBoundingClientRect().width}px`));
    const height = head.getBoundingClientRect().height;
    copy.rows[0].style.height = `${height}px`;
    const clone = strip.firstElementChild;
    clone.style.width = `${table.getBoundingClientRect().width}px`;
    clone.replaceChildren(copy);
    strip.hidden = false;
    wrap.style.marginTop = `-${height}px`;
    strip.scrollLeft = wrap.scrollLeft;
  }

  function syncTableHeads() {
    for (const id of PINNED_TABLES) syncTableHead($(id));
  }

  // Column widths move with the window, the fonts arriving, and a view being
  // shown; a render also calls syncTableHead itself, since a re-sort can move
  // widths without changing the table's size.
  const tableHeadObserver = new ResizeObserver((entries) => entries.forEach((e) => syncTableHead(e.target)));
  for (const id of PINNED_TABLES) {
    const table = $(id);
    const wrap = table.parentElement;
    const strip = wrap.previousElementSibling;
    tableHeadObserver.observe(table);
    wrap.addEventListener("scroll", () => (strip.scrollLeft = wrap.scrollLeft), { passive: true });
    strip.addEventListener("click", (e) => {
      const cell = e.target.closest("th");
      if (cell) table.tHead?.rows[0].cells[cell.cellIndex]?.click();
    });
  }

  // ---- details drawer -------------------------------------------------------

  const kv = (label, ...value) => [h("dt", { text: label }), h("dd", {}, ...value)];

  /**
   * The position behind a `held` tag, for the row of the details drawer.
   * Read from holdingRows(), never from the trigger or alert row: share
   * counts, basis and value are only in the document when web.holdings is on,
   * and otherwise only in the decrypted vault. On the public site this is
   * simply absent, which is the point.
   */
  function positionValue(symbol) {
    const r = holdingFor(symbol);
    if (!r) return null;
    const parts = [`${r.shares} shares`, `basis ${money(r.basis)}`, ...performanceParts(r)];
    return [
      h("div", { text: parts.join(" · ") }),
      r.stops.length ? h("div", { class: "note", text: `Stop ${r.stops.map(money).join(", ")}` }) : null,
      h(
        "div",
        { class: "note" },
        `Last bought ${r.lastPurchaseDate}${r.ignored ? " · not alerted (ignoreSymbols)" : ""} · `,
        h("a", { href: holdingsHash(symbol), target: HOLDINGS_TARGET, text: "Holdings" })
      ),
    ].filter(Boolean);
  }

  /**
   * The thread for this symbol, when there is one: two fires, or one with a
   * buy or sale around it (narrative.ts). Read from the vault, so only an
   * unlocked page has it.
   */
  function storyBlock(symbol) {
    const story = storyFor(symbol);
    if (!story) return null;
    return [
      h("h3", { class: "drawer-sub", text: "Story" }),
      h(
        "div",
        { class: "card" },
        h(
          "div",
          { class: "story" },
          h("div", { class: "headline" }, ...linkLeadingSymbol(story.summary, story.symbol)),
          h("ol", {}, ...story.lines.map(storyItem))
        )
      ),
    ];
  }

  /**
   * An alert whose price condition was met while its volume wasn't: the
   * worker's PricePrimed, published as AlertRow.primed. Only volume traded
   * after it counts, so the sentence says when that was.
   */
  function primedText(a) {
    const p = a.primed;
    const what =
      a.kind === "static" && a.level !== null
        ? `Crossed ${SIDE_OF[p.direction]} ${money(a.level)}`
        : a.kind === "ma"
          ? `Crossed ${SIDE_OF[p.direction]} the average`
          : "Reached its trail";
    return `${what} at ${money(p.price)}, ${when(p.at)}. Only volume traded since counts.`;
  }
  const waitingTag = (a) => (a.primed ? h("span", { class: "tag waiting", title: primedText(a), text: "waiting on volume" }) : null);

  function volumeText(v) {
    // A window cut at the price event (RevisitVolume.since) says so: the
    // morning before a 2pm crossing was deliberately not counted.
    if (v.since) {
      const multiple = v.required > 0 ? ` (${(v.observed / v.required).toFixed(2)}x)` : "";
      return `${sharesText(v.observed)} since the price condition was met, against ${sharesText(v.required)} required${multiple}`;
    }
    const window = v.window === "today" ? "today" : `in the last ${v.window}`;
    const multiple = v.required > 0 ? ` (${(v.observed / v.required).toFixed(2)}x)` : "";
    return `${sharesText(v.observed)} ${window}, against ${sharesText(v.required)} required${multiple}`;
  }

  function triggerDetail(id) {
    if (!current) return [h("p", { class: "empty", text: "Loading…" })];
    const t = (current.recentTriggers ?? []).find((x) => x.id === id);
    if (!t) {
      return [
        h("h2", { class: "drawer-title", text: "Trigger not found" }),
        h("p", { class: "sub", text: "It's older than the recent-triggers window and no longer open, or its symbol is now ignored." }),
      ];
    }

    const rows = [];
    rows.push(kv("When", full(t.triggeredAt), " ", muted(`(${ago(t.triggeredAt)})`), t.session && SESSION_LABEL[t.session] ? ` · ${SESSION_LABEL[t.session]}` : ""));
    rows.push(kv("Status", ...triggerStatus(t)));

    if (t.condition) {
      rows.push(
        kv(
          "Condition",
          t.condition,
          t.conditionSource === "current" ? h("div", { class: "note", text: "The alert's current settings. This trigger predates recording its condition, so they may have changed since." }) : null
        )
      );
    } else {
      rows.push(kv("Condition", muted(t.alertExists ? "Not recorded." : "Not recorded, and the alert has since been removed.")));
    }

    if (t.reason === "stopped") {
      const sale = stopSaleText(t.saleId);
      if (sale) rows.push(kv("Sale", sale));
    } else {
      rows.push(kv("Price at trigger", money(t.triggerPrice)));
    }
    if (t.reason !== "stopped" && t.reason !== "drift") {
      const fs = fireStop(t);
      rows.push(
        fs
          ? kv(
              `Stop at ${STOP_ATR_MULTIPLE} ATR`,
              money(fs.stop),
              muted(` (${money(fs.price)} − ${STOP_ATR_MULTIPLE} × ${money(fs.atr)} = ${money(fs.raw)}, rounded down to $0.05)`),
              h("div", { class: "note", text: "Where a stop would have sat on a buy at the trigger price. ATR(14) as of the close before the fire." })
            )
          : kv(`Stop at ${STOP_ATR_MULTIPLE} ATR`, muted("No ATR recorded for this fire. A check in market hours looks it up, if the stock has 15 days of history."))
      );
    }
    if (t.levelAtTrigger !== null) {
      const vs = t.levelAtTrigger && t.triggerPrice !== null ? muted(` (price ${pct(((t.triggerPrice - t.levelAtTrigger) / t.levelAtTrigger) * 100)})`) : "";
      rows.push(kv(t.ma ? "Average at trigger" : "Level at trigger", money(t.levelAtTrigger), vs));
    }
    if (t.direction) {
      rows.push(kv("Direction", `Crossed ${SIDE_OF[t.direction]} ${t.ma ? "the average" : "the level"}`));
    }
    // The fire is dated by the volume; this is when price got there.
    if (t.priceMet) {
      rows.push(kv("Price condition met", `${full(t.priceMet.at)} at ${money(t.priceMet.price)}`, h("div", { class: "note", text: `Volume qualified ${full(t.triggeredAt)}.` })));
    }

    // Later crossings of the same level, folded onto this fire by the engine.
    const followUps = t.followUps ?? [];
    if (followUps.length > 0) {
      const levelText = t.levelAtTrigger !== null && t.kind !== "trailing" ? ` ${money(t.levelAtTrigger)}` : " the level";
      rows.push(
        kv(
          "Since it fired",
          h(
            "ol",
            { class: "timeline" },
            ...followUps.map((f) => {
              const isReversal = t.reversal !== null && t.reversal !== undefined && f.at === t.reversal.at;
              return h(
                "li",
                { class: isReversal ? "reversal" : null },
                h("span", { class: "when", text: when(f.at) }),
                ` crossed ${SIDE_OF[f.direction] ?? f.direction}${levelText} at ${money(f.price)}`,
                f.session && f.session !== "regular" && SESSION_LABEL[f.session] ? ` · ${SESSION_LABEL[f.session]}` : "",
                isReversal ? h("span", { class: "tag reversed", text: `reversed · ${dayText(t.reversal.tradingDaysAfter)}` }) : null
              );
            })
          )
        )
      );
    }

    const hasVolumeCondition = t.kind === "volume" || /\bvolume\b/.test(t.condition ?? "");
    if (t.volume) {
      rows.push(kv("Volume", volumeText(t.volume)));
    } else if (hasVolumeCondition || t.condition === null) {
      rows.push(kv("Volume", muted("Not recorded for this trigger. Older triggers didn't capture the volume they saw.")));
    }

    if (t.kind !== "volume") {
      rows.push(kv("Breakout check", t.verdict ? VERDICT_LABEL[t.verdict] ?? t.verdict : muted("Not run yet (alert revisit relevel).")));
    }
    if (t.pctMovePastLevel !== null) rows.push(kv("Move past level", pct(t.pctMovePastLevel)));
    if (t.volumeRatio !== null) {
      rows.push(kv("Volume vs normal", `${t.volumeRatio.toFixed(2)}x`, t.volumeTrendRatio !== null ? muted(` · trend ${t.volumeTrendRatio.toFixed(2)}x`) : ""));
    }
    if (t.priority !== null) rows.push(kv("Priority", t.priority.toFixed(0), t.why ? h("div", { class: "note", text: t.why }) : null));
    if (t.suggestedLevel !== null) {
      rows.push(kv("Suggested level", money(t.suggestedLevel), t.suggestionBasis ? h("div", { class: "note", text: t.suggestionBasis }) : null));
    } else if (t.suggestionBasis) {
      rows.push(kv("Suggested level", muted(`None: ${t.suggestionBasis}`)));
    }
    if (t.sinceWatching) {
      rows.push(kv("Since watching", t.sinceWatching));
    } else if (t.watchingSince) {
      rows.push(kv("Watching since", full(t.watchingSince), t.watchingSinceApprox ? muted(" (approximate)") : ""));
    }
    const position = positionValue(t.symbol);
    if (position) rows.push(kv("Position", ...position));
    rows.push(
      kv(
        "Alert",
        t.alertExists ? h("a", { href: alertHash(t.alertId) }, h("code", { text: t.alertId }), ` · ${KIND_LABEL[t.kind] ?? t.kind}`) : muted(`${t.alertId} · removed`)
      )
    );

    return [
      h("h2", { class: "drawer-title" }, symbolLink(t.symbol, t.chartUrl), " ", bareHeadline(t), heldTag(t), reversedTag(t)),
      companyLine(t.symbol),
      h("dl", { class: "kv-list" }, ...rows),
      ...(storyBlock(t.symbol) ?? []),
      h(
        "div",
        { class: "actions", style: "margin-top:1.25rem" },
        h("a", { href: t.chartUrl, target: CHART_TARGET, text: "Chart" }),
        // In every drawer, not just the alert's: Overview and the queue open this one.
        addLotLink(t.symbol),
        buyButton(t.symbol, holdingFor(t.symbol)?.price ?? t.triggerPrice ?? null),
        // Suggest and Apply, but no Dismiss: dismissing lives on the queue row,
        // where what it removes is the row you are looking at (the user's rule,
        // 2026-09-18). The condition comes from the alert book, which this
        // drawer already fetches for its edit form.
        ...(t.status === "open" ? revisitActions(t, alertById(t.alertId)?.condition ?? null, { dismiss: false }) : [])
      ),
      // A wrapper, because replaceChildren renders a null argument as the text "null".
      h("div", {}, triggerEditSection(t)),
    ];
  }

  /**
   * What became of a trigger, in words: "Changed to 200.6 at 10:25 AM (was
   * 195.3)". A bare "applied" didn't say whether the level moved or where to,
   * and that is the first thing asked of a trigger that no longer offers an
   * edit form.
   */
  function triggerStatus(t) {
    if (t.status === "open") return ["Open"];
    const at = t.resolvedAt ? ` ${atWhen(t.resolvedAt)}` : "";
    if (t.supersededBy) return [`Replaced by a later fire${at}`];
    if (t.status === "dismissed") return [`Dismissed${at}`];
    if (t.appliedTo !== null && t.appliedTo !== undefined) {
      return [`Changed to ${t.appliedTo}${at}`, t.appliedFrom !== null && t.appliedFrom !== undefined ? muted(` (was ${t.appliedFrom})`) : ""];
    }
    return [`Acted on${at}, level unchanged`];
  }

  /**
   * Re-level the alert this trigger came from, without leaving the panel. The
   * edit carries the entry's id, so applying it also closes the entry: acting
   * on a trigger is what the queue is asking for, and a queue row left open
   * behind an applied edit would only ask again.
   *
   * The alert's current settings live in alerts.json, not in the trigger row,
   * so this waits on that fetch (applyRoute starts it for a trigger drawer).
   */
  function triggerEditSection(t) {
    if (!canEdit() || !t.alertExists) return null;
    // Closed by an earlier edit or a dismiss. An edit from here would try to
    // close it again and be rejected, so send the user to the alert itself.
    if (t.status !== "open") {
      return h("p", { class: "note" }, "This trigger is closed. To change the alert now, ", h("a", { href: alertHash(t.alertId), text: "edit it here" }), ".");
    }
    if (!alertsDoc) return h("p", { class: "note", text: "Loading the alert…" });
    const a = alertsDoc.alerts.find((x) => x.id === t.alertId);
    // Cancelled or on an ignored symbol: alerts.json only carries live ones.
    if (!a) return h("p", { class: "note", text: "The alert behind this trigger is no longer live, so there is nothing to edit." });
    return editSection(a, t.id);
  }

  function alertDetail(id) {
    if (!alertsDoc) return [h("p", { class: "empty", text: "Loading…" })];
    const a = alertsDoc.alerts.find((x) => x.id === id);
    if (!a) {
      return [
        h("h2", { class: "drawer-title", text: "Alert not found" }),
        h("p", { class: "sub", text: "It may have been removed or cancelled, or its symbol is now ignored." }),
      ];
    }

    const rows = [kv("Condition", a.condition), kv("Kind", KIND_LABEL[a.kind] ?? a.kind)];
    if (a.direction) rows.push(kv("Fires on", DIRECTION_DETAIL[a.direction] ?? a.direction));
    if (a.level !== null) {
      rows.push(kv("Level", money(a.level)));
    } else if (a.movingLevel !== null) {
      rows.push(
        kv(
          a.kind === "ma" ? "Average" : "Current trigger",
          money(a.movingLevel),
          h("div", { class: "note", text: a.kind === "ma" ? "As of the last check. It moves with the average." : "Moves as the trail follows price." })
        )
      );
    }
    if (a.price !== null) {
      rows.push(kv("Price", money(a.price), a.vsLevelPct !== null ? muted(` (${pct(a.vsLevelPct)} vs ${a.kind === "ma" ? "average" : "level"})`) : ""));
    }
    if (a.primed) rows.push(kv("Waiting on volume", primedText(a)));
    rows.push(
      kv(
        "Triggers",
        a.triggerCount === 0 ? "Never fired" : `${a.triggerCount}, last ${full(a.lastTriggeredAt)} at ${money(a.lastTriggerPrice)}`
      )
    );
    rows.push(kv("Watching since", full(a.watchingSince), a.watchingSinceApprox ? muted(" (approximate, from an import)") : ""));
    const position = positionValue(a.symbol);
    if (position) rows.push(kv("Position", ...position));
    rows.push(kv("Alert id", h("code", { text: a.id })));

    const triggers = (current?.recentTriggers ?? []).filter((t) => t.alertId === a.id);
    return [
      h("h2", { class: "drawer-title" }, symbolLink(a.symbol, a.chartUrl), " ", muted(KIND_LABEL[a.kind] ?? a.kind), heldTag(a)),
      companyLine(a.symbol),
      h("dl", { class: "kv-list" }, ...rows),
      ...(storyBlock(a.symbol) ?? []),
      h("h3", { class: "drawer-sub", text: "Recent triggers" }),
      triggers.length ? h("div", { class: "card" }, ...triggers.map((t) => triggerRow(t, { stop: true }))) : h("p", { class: "muted", text: "None in the recent window." }),
      h(
        "div",
        { class: "actions", style: "margin-top:1.25rem" },
        h("a", { href: a.chartUrl, target: CHART_TARGET, text: "Chart" }),
        addLotLink(a.symbol),
        buyButton(a.symbol, a.price ?? null)
      ),
      // A wrapper, because replaceChildren renders a null argument as the text "null".
      h("div", {}, editSection(a, null, "drawer", { remove: true })),
    ];
  }

  /**
   * Opens Holdings in its reused tab with the Add a lot form filled in for this
   * symbol. Only where that form exists: an unlocked page with the vault open.
   * Both drawers carry it (the user found it missing from the fire drawer,
   * which is what Overview and the queue open, 2026-10-07).
   */
  function addLotLink(symbol) {
    if (!canEditHoldings()) return null;
    // window.open with the held tag's target name, so every Add lot lands in that one reused tab.
    return h("button", { type: "button", text: "Add lot", onclick: () => window.open(addLotHash(symbol), HOLDINGS_TARGET) });
  }

  /**
   * Queues a delete of this alert. `expect.condition` is the same guard an
   * edit carries, so a panel left open while the alert was re-levelled can't
   * delete what it has become. Hidden once a remove is pending.
   */
  function removeAlertButton(a) {
    if (!canEdit() || pendingFor(a.id).some((p) => p.type === "alert.remove")) return null;
    return confirmButton("Remove alert", () =>
      submitOp(
        { type: "alert.remove", target: { alertId: a.id }, expect: { condition: a.condition }, params: {} },
        { symbol: a.symbol, alertId: a.id, summary: `${a.symbol}: remove alert "${a.condition}"` }
      )
    );
  }

  function renderDrawer(d) {
    const key = d ? `${d.type}:${d.id}` : null;
    const drawer = $("drawer");
    drawer.hidden = key === null;
    $("backdrop").hidden = key === null;
    document.body.classList.toggle("drawer-open", key !== null);
    if (key === null) {
      openDrawerKey = null;
      return;
    }
    // Opening a fire's details is reading it, so it stops being news.
    if (d.type === "trigger" && freshIds.delete(d.id) && current) {
      renderTriggers(current.recentTriggers ?? [], current.summary.windowDays);
    }
    // companyLine is null for a symbol with no cached profile, and replaceChildren
    // would print that as the text "null".
    const parts = d.type === "trigger" ? triggerDetail(d.id) : alertDetail(d.id);
    $("drawer-body").replaceChildren(...parts.filter((part) => part != null));
    if (key !== openDrawerKey) {
      openDrawerKey = key;
      drawer.scrollTop = 0;
      drawer.focus();
    }
  }

  // ---- chart panel ------------------------------------------------------------

  // https://s.tradingview.com/embed-widget/advanced-chart/#<json> is what
  // TradingView's own embed-widget-advanced-chart.js currently builds (read
  // out of that script directly: it JSON-stringifies its settings object,
  // including `studies`, into the URL hash - not query params, and not the
  // older `widgetembed/?symbol=...` endpoint, which doesn't take `studies`).
  // It's a cross-origin sandboxed frame with no postMessage API, so this
  // panel can only choose what src to load - it never hears about
  // symbol/timeframe/indicator changes made inside it.
  //
  // `studies_overrides` (the documented way to set a study's length) is
  // unreliable on this endpoint - verified with Playwright against the live
  // page, it repeatedly made the *whole* chart fall back to a blank default
  // (light theme, no indicators), including on at least one run of a config
  // that didn't even use it. Not a key-naming issue to chase, just flakiness
  // in an undocumented endpoint - so no overrides of any kind here.
  //
  // "Moving Average Ribbon" (Pine std id "STD;MA%Ribbon", found by searching
  // the chart's own Indicators picker and reading the id off the WebSocket
  // frame it sends) sidesteps that entirely: it plots four SMAs, and its own
  // out-of-the-box default lengths are exactly 20/50/100/200, so no override
  // is needed to get them - confirmed by screenshotting the live rendered
  // chart, not just the URL.
  //
  // The theme goes out under BOTH `theme` and `colorTheme`. `colorTheme` alone
  // worked when this landed, then stopped (2026-09-17: charts opened light
  // while symbol, interval, the ribbon and the hidden side toolbar all still
  // applied - so the hash was still being read, and only that one key was
  // being dropped). `colorTheme` is the key TradingView's *other* widgets take;
  // `theme` is the advanced chart's own. Both parse, so send both and let
  // whichever the endpoint currently honors win. Don't "tidy" this back to one.
  let chartSymbol = null;
  let chartHref = null;
  function chartEmbedUrl(href) {
    let symbol = "";
    try {
      symbol = new URL(href, location.href).searchParams.get("symbol") ?? "";
    } catch {
      /* malformed href: fall through with no symbol, same as TradingView's own default */
    }
    const colorTheme = root.getAttribute("data-theme") === "light" ? "light" : "dark";
    const settings = {
      symbol,
      interval: "D",
      timezone: "America/New_York",
      theme: colorTheme,
      colorTheme,
      style: "1",
      autosize: true,
      hide_side_toolbar: true,
      allow_symbol_change: true,
      studies: ["STD;MA%Ribbon"],
    };
    return `https://s.tradingview.com/embed-widget/advanced-chart/#${encodeURIComponent(JSON.stringify(settings))}`;
  }

  function openChart(symbol, href) {
    chartSymbol = symbol;
    chartHref = href;
    $("chart-title").textContent = symbol;
    $("chart-frame").src = chartEmbedUrl(href);
    $("chart-backdrop").hidden = false;
    $("chart-panel").hidden = false;
    document.body.classList.add("chart-open");
    $("chart-panel").focus();
  }

  function closeChart() {
    chartSymbol = null;
    chartHref = null;
    $("chart-panel").hidden = true;
    $("chart-backdrop").hidden = true;
    document.body.classList.remove("chart-open");
    $("chart-frame").src = "about:blank"; // stop the widget while it's hidden, not just visually hide it
  }

  // ---- routing --------------------------------------------------------------

  // Views with their own hash; anything unrecognized is the overview.
  const BASE_VIEWS = ["queue", "alerts", "holdings", "log"];

  function parseRoute() {
    const [view, id, action] = location.hash.replace(/^#\/?/, "").split("/");
    // #/holdings/<symbol> is the held tag's link: the same view, scrolled to
    // and highlighting one position. #/holdings/<symbol>/add-lot is the alert
    // drawer's Add lot: it fills the form instead, which sits at the top, so
    // it doesn't also scroll away to the position.
    if (view === "holdings" && id && action === "add-lot") return { base: view, focus: null, addLot: decodeURIComponent(id), drawer: null };
    if (BASE_VIEWS.includes(view)) return { base: view, focus: id ? decodeURIComponent(id) : null, drawer: null };
    if ((view === "trigger" || view === "alert") && id) return { base: null, focus: null, drawer: { type: view, id: decodeURIComponent(id) } };
    return { base: "overview", focus: null, drawer: null };
  }

  function applyRoute() {
    const route = parseRoute();
    // Only a base route changes the focus: a drawer opens over the current
    // view (route.base is null) and must not clear what it is sitting on.
    if (route.base) {
      baseView = route.base;
      const focus = route.base === "holdings" ? route.focus : null;
      if (focus !== focusedHolding) {
        focusedHolding = focus;
        scrollToFocused = focus !== null;
      }
      if (route.addLot) lotPrefillSymbol = route.addLot;
      const revisit = route.base === "queue" ? route.focus : null;
      if (revisit !== focusedRevisit) {
        focusedRevisit = revisit;
        scrollToRevisit = revisit !== null;
        if (current) renderQueue(current.revisitQueue);
      }
    }
    for (const view of ["overview", ...BASE_VIEWS]) $(`view-${view}`).hidden = baseView !== view;
    syncTableHeads();
    for (const link of document.querySelectorAll("[data-nav]")) {
      if (link.dataset.nav === baseView) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    // Both drawers read alerts.json now: the alert drawer to render itself,
    // the trigger drawer for the edit form on the alert behind the fire. The
    // holdings view needs it to know which positions have no alert to cover.
    if (baseView === "alerts" || baseView === "holdings" || route.drawer) ensureAlerts();
    if (baseView === "alerts") renderAlerts();
    if (baseView === "log") ensureLog();
    if (baseView === "holdings") renderHoldingsView();
    renderDrawer(route.drawer);
  }

  const closeDrawer = () => (location.hash = baseView === "overview" ? "#/" : `#/${baseView}`);

  // ---- notifications --------------------------------------------------------

  let swRegistration = null;
  let unseenWhileHidden = 0;
  const baseTitle = document.title;

  function notificationsSupported() {
    return "Notification" in window && window.isSecureContext;
  }

  function renderNotifyControls() {
    const btn = $("notify-btn");
    const state = $("notify-state");
    if (!notificationsSupported()) {
      btn.hidden = true;
      state.textContent = window.isSecureContext ? "notifications unsupported" : "notifications need https";
      return;
    }
    btn.hidden = Notification.permission !== "default";
    state.textContent = Notification.permission === "denied" ? "notifications blocked in browser settings" : "";
  }

  async function systemNotify(t) {
    if (!notificationsSupported() || Notification.permission !== "granted") return;
    const title = t.title ?? `${t.symbol} fired`;
    // The service worker opens this hash when the notification is clicked.
    const hash = t.hash ?? triggerHash(t.id);
    const options = { body: t.headline, tag: t.id, data: { hash } };
    try {
      // Android Chrome only allows notifications through a service worker.
      if (swRegistration) {
        await swRegistration.showNotification(title, options);
      } else {
        new Notification(title, options).onclick = () => {
          window.focus();
          location.hash = hash;
        };
      }
    } catch {
      /* the in-page toast still shows */
    }
  }

  function toast(t) {
    const el = h(
      "div",
      { class: "toast", role: "status" },
      h(
        "div",
        { class: t.id ? "t-body" : null, onclick: t.id ? () => (location.hash = t.hash ?? triggerHash(t.id)) : null },
        // The "+N more" toast reuses the symbol slot for a count, which isn't a ticker.
        t.id ? symbolLink(t.symbol, t.chartUrl) : h("span", { class: "t-sym", text: t.symbol }),
        " ",
        t.heldPosition === undefined ? t.headline : bareHeadline(t),
        heldTag(t)
      ),
      h("button", { "aria-label": "Dismiss", text: "×", onclick: () => el.remove() })
    );
    $("toasts").append(el);
    setTimeout(() => el.remove(), 7_500);
  }

  function announce(fresh) {
    if (fresh.length === 0) return;
    const shown = fresh.slice(0, 4);
    shown.forEach(toast);
    if (fresh.length > shown.length) {
      toast({ symbol: `+${fresh.length - shown.length}`, headline: "more fired — see Recent triggers" });
    }
    // System notifications are for when you're looking elsewhere; the toast covers the focused case.
    if (document.hidden || !document.hasFocus()) {
      shown.forEach(systemNotify);
      unseenWhileHidden += fresh.length;
      document.title = `(${unseenWhileHidden}) ${baseTitle}`;
    }
  }

  // ---- polling --------------------------------------------------------------

  let seen = loadSeen();
  let seenSpreads = (() => {
    try {
      const raw = storageGet(SEEN_SPREADS_KEY);
      return raw === null ? null : new Set(JSON.parse(raw));
    } catch {
      return null;
    }
  })();
  let freshSpreadIds = new Set();

  /** New spread-stop fires, announced as toasts and system notifications like triggers. */
  function announceSpreadFires(fires) {
    const ids = fires.map((f) => f.id);
    if (seenSpreads === null) {
      // First visit on this browser: what is already there is history, not news.
      seenSpreads = new Set(ids);
    } else {
      const fresh = fires.filter((f) => !seenSpreads.has(f.id)).reverse();
      freshSpreadIds = new Set([...freshSpreadIds, ...fresh.map((f) => f.id)].filter((id) => ids.includes(id)));
      announce(fresh.map((f) => ({ id: f.id, symbol: f.symbol, chartUrl: f.chartUrl, headline: f.headline, heldPosition: false, title: `${f.label} at its stop`, hash: "#/" })));
      seenSpreads = new Set(ids);
    }
    storageSet(SEEN_SPREADS_KEY, JSON.stringify([...seenSpreads]));
  }

  async function poll() {
    let d;
    try {
      const resp = await fetch("dashboard.json", { cache: "no-store" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      d = await resp.json();
      $("error").hidden = true;
    } catch (err) {
      $("error").hidden = false;
      $("error").textContent = `Couldn't load dashboard.json (${err.message}). Retrying every minute.`;
      return;
    }

    const triggers = d.recentTriggers ?? [];
    const ids = triggers.map((t) => t.id);
    // First visit on this browser: everything already on the page is history,
    // not news. Announcing a week of triggers at once would be noise.
    if (seen === null) {
      seen = new Set(ids);
      freshIds = new Set();
    } else {
      const fresh = triggers.filter((t) => !seen.has(t.id)).reverse();
      freshIds = new Set([...freshIds, ...fresh.map((t) => t.id)].filter((id) => ids.includes(id)));
      announce(fresh);
      seen = new Set(ids);
    }
    saveSeen(seen);
    announceSpreadFires(d.spreadStops?.fires ?? []);
    render(d);
    resolvePending(d.opResults, d.opsProcessedThrough);
    // Re-read on every poll: the vault is republished alongside the results, and prices move.
    refreshVault();
    if (baseView === "alerts" || baseView === "holdings" || parseRoute().drawer) ensureAlerts(true);
    // Every poll, not only on the Log view: the rail counts today's changes.
    ensureLog(true);
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      unseenWhileHidden = 0;
      document.title = baseTitle;
      poll();
    }
  });

  $("notify-btn").addEventListener("click", async () => {
    await Notification.requestPermission();
    renderNotifyControls();
  });

  if ("serviceWorker" in navigator && window.isSecureContext) {
    navigator.serviceWorker
      .register("sw.js")
      .then((reg) => (swRegistration = reg))
      .catch(() => {});
  }

  // ---- theme (same behavior as uniquetrades-congress: dark default, remembered choice)

  const root = document.documentElement;
  const updateThemeLabel = () => {
    $("theme-btn").textContent = root.getAttribute("data-theme") === "light" ? "🌙 Dark" : "☀️ Light";
  };
  $("theme-btn").addEventListener("click", () => {
    const next = root.getAttribute("data-theme") === "light" ? "dark" : "light";
    root.setAttribute("data-theme", next);
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      /* choice just won't persist */
    }
    updateThemeLabel();
    // The widget only reads theme at load, so an open chart needs a fresh src.
    if (chartSymbol !== null) $("chart-frame").src = chartEmbedUrl(chartHref);
  });
  updateThemeLabel();

  // ---- wiring ---------------------------------------------------------------

  $("alerts-search").addEventListener("input", (e) => {
    alertsFilter.q = e.target.value;
    renderAlerts();
  });
  $("alerts-kind").addEventListener("change", (e) => {
    alertsFilter.kind = e.target.value;
    renderAlerts();
  });
  $("holdings-account").addEventListener("change", (e) => {
    holdingsAccount = e.target.value;
    renderHoldingsView();
  });
  $("holdings-search").addEventListener("input", (e) => {
    holdingsQuery = e.target.value;
    renderHoldingsView();
  });
  $("holdings-sort").addEventListener("change", (e) => {
    const [key, dir] = e.target.value.split(":");
    holdingsSort = { key, dir: Number(dir) };
    renderHoldingsView();
  });
  $("alerts-sort").addEventListener("change", (e) => {
    alertsFilter.sort = e.target.value;
    renderAlerts();
  });
  // A short window fits fewer tabs, so the rail regroups on resize and on the
  // rotation of a phone. Debounced: this runs on every pixel of a drag.
  let railResizeTimer = null;
  window.addEventListener("resize", () => {
    if (baseView !== "alerts" || $("alerts-index").hidden) return;
    clearTimeout(railResizeTimer);
    railResizeTimer = setTimeout(() => {
      const initials = [...$("alerts-table").querySelectorAll("tbody tr[data-initial]")].map((tr) => tr.dataset.initial);
      renderAlphaRail(new Set(initials));
    }, 150);
  });
  $("ops-btn").addEventListener("click", () => {
    if (opsToken) {
      setToken(null);
      return;
    }
    openUnlockDialog();
  });
  // An in-page modal rather than window.prompt, which some WebMCP hosts don't
  // implement: ChatGPT desktop returns nothing from it, so the page could never
  // be unlocked there, and nothing said why.
  function openUnlockDialog() {
    $("unlock-token").value = "";
    $("unlock-error").textContent = "";
    $("unlock-dialog").showModal();
    $("unlock-token").focus();
  }
  $("unlock-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const token = $("unlock-token").value.trim();
    if (!token) {
      $("unlock-error").textContent = "Enter the ops token.";
      return;
    }
    $("unlock-dialog").close();
    setToken(token);
  });
  $("unlock-cancel").addEventListener("click", () => $("unlock-dialog").close());
  // Don't leave the token sitting in the DOM once the dialog is gone, however it closed.
  $("unlock-dialog").addEventListener("close", () => ($("unlock-token").value = ""));
  // Escape closes the dialog; without this the page's own Escape handler would close the drawer behind it too.
  $("unlock-dialog").addEventListener("keydown", (e) => e.stopPropagation());
  $("drawer-close").addEventListener("click", closeDrawer);
  $("backdrop").addEventListener("click", closeDrawer);
  $("chart-close").addEventListener("click", closeChart);
  $("chart-backdrop").addEventListener("click", closeChart);
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (chartSymbol !== null) closeChart();
    else if (openDrawerKey !== null) closeDrawer();
  });
  window.addEventListener("hashchange", applyRoute);

  renderNotifyControls();
  startAgentTools();
  applyRoute();
  poll();
  // Browsers throttle background-tab timers to about once a minute, which is
  // why the interval is a minute: anything faster buys nothing when hidden.
  setInterval(poll, POLL_MS);
  setInterval(() => {
    renderUpdated();
    // Its "expired 2 hr ago" ages with the clock like the rest of this tick.
    renderAuthBanner();
    // "applies in ~9 min" counts down between polls, and goes to the overdue
    // warning on its own when no drain arrives.
    renderPending();
    if (baseView === "alerts" && alertsDoc) $("alerts-status").textContent = $("alerts-status").textContent.replace(/prices .*$/, `prices ${ago(alertsDoc.generatedAt)}`);
  }, 30_000);
})();
