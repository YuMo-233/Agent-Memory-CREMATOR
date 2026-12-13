// CREMATOR's composer dock counter — the shipped browser artifact.
//
// One classic script, one lazily registered Cordis plugin. It draws a small
// flame immediately right of the composer's context ring and opens a popover:
// the "Freed" byte row (the route's net context freed, ADR-0107), then
// "Session settings" — an Auto cremate switch and the T1/T2/T3 trigger
// percentages (ISSUE-886).
//
// The byte value comes from one same-origin GET the host plugin registers:
//   /cremator/cremated?session=<session id>
// It polls every 2 s, only while the page is visible. The settings are read
// when the popover opens and written with a debounced PUT to:
//   /cremator/policy?session=<session id>
// A failed settings save is named in the popover; every other failure is
// silent: the icon stays, the value renders "-", and nothing throws into the
// composer.
(function () {
  'use strict';

  try {
    if (typeof console !== 'undefined' && console && typeof console.info === 'function') {
      console.info('[cremator-dsh] module loaded');
    }
  } catch (error) { /* diagnostics only */ }

  var warned = false;
  function warnOnce(error) {
    if (warned) return;
    warned = true;
    try {
      var text = error && error.message ? error.message : String(error);
      if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
        console.warn('[cremator-dsh] composer counter unavailable: ' + text);
      }
    } catch (ignored) { /* a log must never break the dock */ }
  }

  // The route answers the net context freed for this session (ADR-0107): one
  // `netBytes` with its `display`, and a `partial` marker when a component of
  // the sum was missing. The dock reads that number as given; it never adds or
  // subtracts a byte itself, and it never falls back to a gross figure. A
  // missing, non-finite or any partial answer is unknown and renders as "-".
  // A finite negative `netBytes` is a known deficit, not unknown: it keeps the
  // route's signed display (ADR-0107 decisions 2 and 4).
  function isPartial(payload) {
    var partial = payload.partial;
    return partial !== undefined && partial !== null && partial !== false;
  }

  function readPayload(payload) {
    try {
      if (!payload || typeof payload !== 'object') return null;
      if (isPartial(payload)) return null;
      var bytes = payload.netBytes;
      if (typeof bytes !== 'number' || !isFinite(bytes)) return null;
      var display = typeof payload.display === 'string' && payload.display.length > 0
        ? payload.display : String(bytes) + ' B';
      return { bytes: bytes, display: display };
    } catch (error) {
      return null;
    }
  }

  // ISSUE-1198: every slider is independent and spans whole percents 10..99.
  // No tier line, T3 host point, or sibling share caps a drag, a stored value,
  // or the shown number. Values above 40 may still show an advisory warning;
  // the warning never refuses, rewrites, or clamps the setting.
  var SLIDER_MIN = 10;
  var SLIDER_MAX = 99;

  // ISSUE-1198: the rows carry the owner's exact tier sentences. The live
  // percent and token count sit between the prefix and suffix; only the
  // wording is fixed. Chinese starts the UI when the platform locale starts
  // with zh, English otherwise.
  var TIER_COPY = {
    en: {
      t1: { prefix: 'T1 auto cremate every new >', suffix: '' },
      // ADR-0129: the fold is queued and runs at the compaction point, so the
      // row no longer says the fold happens as soon as the total is over it.
      t2: { prefix: 'T2 queue a fold at the compaction point if post T1 total >', suffix: '' },
      t3: { prefix: 'T3 compact if post T2 total >', suffix: '' },
      // The owner's label for the option, verbatim (ADR-0129).
      option: 'stop auto trigger if nearing compaction',
      // The row that says the fold is due and where it runs (ADR-0129).
      foldArmed: 'Fold due; runs at the compaction point',
      foldArmedNextT1: 'Fold due; runs at the next T1 point',
      // ISSUE-1382: tier 1 is stood down, so no next fire is drawn.
      t1StoodDown: 'Tier 1 is stood down; the fold runs at the compaction point',
      // ISSUE-1394: no fold is queued at the compaction point, so the row may
      // not promise one; the hold lifts only on a reading under the bar.
      t1StoodDownNoFold: 'Tier 1 is stood down; no fire and no fold until the reading drops below the bar',
      // ISSUE-1375 / ADR-0140: the model's automatic chain is off, so no
      // automatic pass and no fold run; the line says just that.
      // ISSUE-1393: the view cannot say which of the three switches left the
      // chain off (the session's own, the model entry's, or no window with an
      // explicit bar), so the row names the state and never the cause.
      t1AutoOff: 'Automatic cremate is off',
      // ISSUE-1377: a saved bar above the context window is shown, not clamped.
      barAboveWindow: 'T1 bar is above the context window, so automatic tier 1 cannot fire',
      // ADR-0139 decision 5: the one word that marks a count drawn on the
      // default window while the model's own window is not known yet.
      windowDefault: 'default'
    },
    zh: {
      t1: { prefix: '增量每 >', suffix: '时触发 T1 自动焚化' },
      t2: { prefix: '当T1结果 >', suffix: '时排队，到压缩点再折叠古早内容' },
      t3: { prefix: '当T2结果 >', suffix: '时触发 T3 压缩古早内容' },
      option: '接近压缩点时停止自动触发',
      foldArmed: '折叠已排队；将在压缩点执行',
      foldArmedNextT1: '折叠已排队；将在下一个 T1 点执行',
      t1StoodDown: 'T1 已停用；折叠将在压缩点执行',
      t1StoodDownNoFold: 'T1 已停用；读数降到阈值以下之前不触发，也不折叠',
      t1AutoOff: '自动焚化已关闭',
      barAboveWindow: 'T1 增量高于上下文窗口，自动 T1 不会触发',
      windowDefault: '默认'
    }
  };
  function menuLanguage() {
    var tag = '';
    try {
      if (typeof window !== 'undefined' && window) {
        if (window.navigator) tag = window.navigator.language || '';
      } else if (typeof navigator !== 'undefined' && navigator) {
        tag = navigator.language || '';
      }
    } catch (error) {
      tag = '';
    }
    return /^zh(?:[-_]|$)/i.test(String(tag).trim()) ? 'zh' : 'en';
  }
  var WARNING_ABOVE = 40;
  var T2_WARNING = 'Setting T2 bar too high means T1 will do more work near the harness\' native compaction point, good for maximizing context window but bad for cost savings.';
  var T3_WARNING = 'T3 will still try to hijack compaction, which happens earlier than the set point. Manual compaction will not be hijacked.';

  function clampPercent(value, max) {
    var number = typeof value === 'number' && isFinite(value) ? Math.round(value) : SLIDER_MIN;
    return Math.max(SLIDER_MIN, Math.min(max, number));
  }

  function percentOfRatio(value, fallbackPercent, max) {
    var raw = typeof value === 'number' && isFinite(value) ? Math.round(value * 100) : fallbackPercent;
    return clampPercent(raw, max);
  }

  // "25% (100k)" when the window is known, "25%" when it is not. Each line
  // uses its own rule: T1 rounds like the latch's bar, T2 is the first reading
  // over its own line (floor + 1), and T3 is the ceiling of the tier line
  // (ADR-0099; ISSUE-998). ISSUE-1034: `exactTokens` is the count the server
  // reports for this line; when the slider still shows the server's own
  // percentage, that count is the label, so a rounded percent cannot name a
  // different bar than the trigger fires at.
  // ADR-0139 decision 5: while the mount says the window is not known, the row
  // draws its count on the default window and marks it with the one word.
  function tokensLabel(windowTokens, percent, key, exactTokens) {
    if (typeof exactTokens === 'number' && isFinite(exactTokens) && exactTokens > 0) {
      var exactK = Math.round(exactTokens / 1000);
      return exactK >= 1000
        ? String(Math.round(exactK / 100) / 10) + 'M' : String(exactK) + 'k';
    }
    if (typeof windowTokens !== 'number' || !isFinite(windowTokens) || windowTokens <= 0) return '';
    var exact = windowTokens * (percent / 100);
    var k = key === 't2' ? Math.round((Math.floor(exact) + 1) / 1000)
      : key === 't3' ? Math.round(Math.ceil(exact) / 1000)
        : Math.round(exact / 1000);
    return (k >= 1000 ? String(Math.round(k / 100) / 10) + 'M' : String(k) + 'k');
  }

  // The exact count the tooltip names when the server did not report one for
  // this line. T1 rounds like the latch's bar, T2 is the first reading over its
  // line, and T3 is the ceiling of the tier line.
  function exactTokensOf(windowTokens, percent, key) {
    if (typeof windowTokens !== 'number' || !isFinite(windowTokens) || windowTokens <= 0) return null;
    var exact = windowTokens * (percent / 100);
    return key === 't2' ? Math.floor(exact) + 1
      : key === 't3' ? Math.ceil(exact) : Math.round(exact);
  }

  // The exact count a tooltip names, with thousands separators; the row keeps
  // the short k/M label.
  function groupedTokens(value) {
    return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function readPolicyPayload(payload) {
    try {
      if (!payload || typeof payload !== 'object') return null;
      var effective = payload.effective;
      if (!effective || typeof effective !== 'object') return null;
      var stored = payload.policy && typeof payload.policy === 'object' ? payload.policy : {};
      // ISSUE-1375: which layer runs. A subagent with the override on runs the
      // parent's settings, so its own stored T1 is not the number on screen.
      var settingsSource = payload.settingsSource === 'parent' ? 'parent' : 'session';
      var trigger = payload.trigger && typeof payload.trigger === 'object' ? payload.trigger : {};
      var windowTokens = typeof payload.windowTokens === 'number'
        && isFinite(payload.windowTokens) && payload.windowTokens > 0 ? payload.windowTokens : null;
      var tiered = payload.tiered !== false;
      // ISSUE-1198: the T3 read value is the effective line at the same 10..99
      // track as every other tier; no host-point ceiling rewrites it.
      var t3 = percentOfRatio(effective.tierLineRatio, 40, SLIDER_MAX);
      // The server's own rounded percentage for each tier, before the UI shows
      // a stored share. A server token count is used only when the displayed
      // percent equals this server percent (ISSUE-1198 P2-A; ADR-0112).
      var serverPercent = {
        t1: typeof effective.t1TriggerRatio === 'number'
          // ISSUE-1393: the same unclamped share the row's text names, so a bar
          // above the window still borrows the route's exact count.
          ? Math.max(10, Math.round(effective.t1TriggerRatio * 100)) : null,
        t2: typeof effective.t2PostPassRatio === 'number'
          ? Math.max(10, Math.min(99, Math.round(effective.t2PostPassRatio * 100))) : null,
        t3: typeof effective.tierLineRatio === 'number'
          ? Math.max(10, Math.min(99, Math.round(effective.tierLineRatio * 100))) : null
      };
      var countOf = function (value) {
        return typeof value === 'number' && isFinite(value) && value > 0 ? value : null;
      };
      var percentOfStored = function (value) {
        return typeof value === 'number' && isFinite(value) && value > 0 && value < 1
          ? Math.round(value * 100) : null;
      };
      var rearmAt = countOf(payload.rearmAt);
      if (rearmAt === null) rearmAt = countOf(trigger.rearmAt);
      // The stored tier-1 ratio is shown verbatim when the session has one.
      // ADR-0112 removed the tier-line clamp, so the route's effective block is
      // that same value, not a lowered one. With no stored ratio the route
      // reports the bar it used (`t1BarTokens`).
      var storedT1Percent = settingsSource === 'parent' ? null
        : percentOfStored(stored.t1TriggerRatio);
      // ISSUE-1375: a subagent with the override on runs the parent's file, so
      // no tier row may read the child's own stored shares.
      var storedT2Percent = settingsSource === 'parent' ? null
        : percentOfStored(stored.t2PostPassRatio);
      var storedT3Percent = settingsSource === 'parent' ? null
        : percentOfStored(stored.tierLineRatio);
      var t1BarTokens = countOf(payload.t1BarTokens);
      // ISSUE-1393: the row names the share the saved bar really is. A bar
      // above the window is a share above 100% (140% for 420,000 on 300,000);
      // clamping it to the track's 99 made the row read "99% (420k)" beside the
      // note that the bar is above the window, and a drag from that 99 lowered
      // the bar while the percent stayed put. The track still spans 10..99
      // (ISSUE-1198); only the text is the truth.
      var t1BarPercent = t1BarTokens !== null && windowTokens !== null
        ? Math.max(SLIDER_MIN, Math.round((t1BarTokens / windowTokens) * 100)) : null;
      // ADR-0139 decision 5: the mount writes `windowKnown: false` with the
      // default window (`defaultWindowTokens`) while the model's own window is
      // not known yet, which is the step after a mount or a model switch. The
      // rows then draw their counts on the default window and mark each one,
      // and no next fire is drawn. A number the endpoint answers that is not
      // the default is the model's own window, so it is shown as before. An
      // older mount's answer carries neither field and reads as before.
      var defaultWindowTokens = countOf(trigger.defaultWindowTokens);
      var windowKnown = trigger.windowKnown !== false
        || (windowTokens !== null && windowTokens !== defaultWindowTokens);
      var shownWindowTokens = windowTokens !== null ? windowTokens
        : (windowKnown ? null : defaultWindowTokens);
      return {
        // The window the rows draw their counts on: the model's own, else the
        // default while it is not known.
        windowTokens: shownWindowTokens,
        // ISSUE-1387: the saved tier-1 bar, as the route reports it. The note
        // for a bar above the window reads it beside `windowTokens`; the view
        // never carried it, so that note (ISSUE-1377) never drew.
        t1BarTokens: t1BarTokens,
        // ADR-0139 decision 5: false while the model's own window is not known.
        windowKnown: windowKnown,
        tiered: tiered,
        enabled: effective.enabled !== false,
        // A session-stored T1 keeps its own value even above a lower tier
        // line; the line never rewrites it (ISSUE-1168). Otherwise the route's
        // unclamped bar is the value, and only a payload without one falls back
        // to the effective ratio. No tier line rewrites a slider (ISSUE-1198).
        t1: storedT1Percent !== null ? clampPercent(storedT1Percent, SLIDER_MAX)
          : t1BarPercent !== null ? t1BarPercent
            : percentOfRatio(effective.t1TriggerRatio, 25, SLIDER_MAX),
        // Stored shares win over the effective shares for the same reason as
        // T1: no tier line or host point rewrites what the slider shows.
        t2: storedT2Percent !== null ? clampPercent(storedT2Percent, SLIDER_MAX)
          : percentOfRatio(effective.t2PostPassRatio, 40, SLIDER_MAX),
        t3: storedT3Percent !== null ? clampPercent(storedT3Percent, SLIDER_MAX) : t3,
        // True when the displayed T1 is the session's stored ratio. ADR-0112
        // removed the stored-T1 clamp, so the stored ratio is the active one.
        t1FromStored: storedT1Percent !== null,
        // The server's rounded percentage per tier. The row compares the shown
        // value with this before borrowing the server's token count.
        serverPercent: serverPercent,
        // The token count each line fires at, as the route computed it
        // (ISSUE-1034). T1 carries the route's display bar exactly when it has
        // one (`t1BarTokens`), so a rounded percent cannot rename a 100,000 bar
        // as 50% of a smaller window; the effective count is the fallback.
        tokens: {
          t1: t1BarTokens !== null ? t1BarTokens : countOf(effective.t1Tokens),
          t2: countOf(effective.t2Tokens),
          t3: countOf(effective.t3Tokens)
        },
        // Which controls the session's own policy file overrides, so the menu
        // can name a stored value instead of showing config as if it were
        // stored (ISSUE-939). An absolute tier-1 bar is a stored T1 rule too.
        // ISSUE-1375: with the override on, the child's own file is not in
        // force, so no row marks a value as stored for it.
        stored: settingsSource === 'parent' ? {
          auto: false, t1: false, t2: false, t3: false, stopNear: false
        } : {
          auto: stored.enabled !== undefined,
          t1: stored.t1TriggerRatio !== undefined || stored.pruneThresholdTokens !== undefined,
          t2: stored.t2PostPassRatio !== undefined,
          t3: stored.tierLineRatio !== undefined,
          stopNear: stored.stopAutoTriggerNearCompaction !== undefined
        },
        // The stored ratio, shown as a marker on the row. ADR-0112 removed the
        // caps, so this is the same share the row now shows as active. A stored
        // absolute T1 bar has no percentage to name.
        storedPercent: settingsSource === 'parent' ? {
          t1: null, t2: null, t3: null
        } : {
          t1: percentOfStored(stored.t1TriggerRatio),
          t2: percentOfStored(stored.t2PostPassRatio),
          t3: percentOfStored(stored.tierLineRatio)
        },
        // ADR-0104/ADR-0106: the live host point, the tier-1 target the route
        // resolved for this window, and the baseline behind it. The next-fire
        // line shows them; the client never recomputes the target or the cap.
        hostPointTokens: countOf(trigger.hostPointTokens),
        baselineTokens: countOf(trigger.baselineTokens),
        rebuildBaseline: trigger.rebuildBaseline === true,
        rearmCapped: trigger.rearmCapped === true,
        rearmAt: rearmAt,
        // ADR-0129: the option in force, and the fold the route reports. The
        // client renders the armed state and the point as the route named them;
        // it never derives either from the sliders.
        stopNear: effective.stopAutoTriggerNearCompaction !== false,
        foldArmed: trigger.foldArmed === true,
        foldAt: countOf(trigger.foldAtTokens),
        foldAtCompaction: trigger.foldAtSource === 'compaction-point',
        // ISSUE-1386: the stand-down row reads these two and the view carried
        // neither, so the row never rendered (ADR-0135). `foldAtTokens` is the
        // point the row names in brackets: the same number `foldAt` shows.
        stoodDown: trigger.stoodDown === true,
        foldAtTokens: countOf(trigger.foldAtTokens),
        // ISSUE-1375 / ADR-0140: the row's per-model record, the models the
        // host's own config lists, the model this session runs, and which layer
        // is in force. The route still carries them; since ISSUE-1414 no
        // popover row draws or edits them.
        modelSettings: payload.modelSettings && typeof payload.modelSettings === 'object'
          ? payload.modelSettings : null,
        modelKeys: Array.isArray(payload.modelKeys)
          ? payload.modelKeys.filter(function (key) { return typeof key === 'string'; }) : [],
        modelKey: typeof payload.modelKey === 'string' ? payload.modelKey : null,
        settingsLayer: typeof payload.settingsLayer === 'string' ? payload.settingsLayer : 'defaults',
        // The words the one status line shows: the route names the layer that
        // actually runs, the parent's when the override is on, and a refused
        // size (ADR-0140 decisions 5 and 6).
        settingsSource: settingsSource,
        settingsStatus: typeof payload.settingsStatus === 'string' ? payload.settingsStatus : null,
        // ISSUE-1379 / S-4: the values a load reset, in the route's plain words.
        // The first open after a reset is the read that carries them.
        resets: Array.isArray(payload.resets)
          ? payload.resets.filter(function (line) { return typeof line === 'string'; }) : [],
        // ISSUE-1421 (fault 4): the name the mount writes and the payload type
        // declares. The old `autoTriggerOff` was carried by no payload.
        automaticTriggerOff: trigger.automaticTriggerOff === true
      };
    } catch (error) {
      return null;
    }
  }

  // ISSUE-1259: the numbers a session with no saved settings starts from, as
  // the route resolved them. Only a percent the route could name is a number: a
  // share that needs a window the page cannot see comes back null, and the row
  // then keeps its own display instead of showing an invented position.
  function readDefaultsPayload(payload) {
    try {
      if (!payload || typeof payload !== 'object') return null;
      var effective = payload.effective;
      if (!effective || typeof effective !== 'object') return null;
      if (typeof effective.enabled !== 'boolean') return null;
      var percent = function (ratio) {
        return typeof ratio === 'number' && isFinite(ratio)
          ? percentOfRatio(ratio, SLIDER_MIN, SLIDER_MAX) : null;
      };
      // ISSUE-1264: the same view carries the record itself, so an answer taken
      // after a defaults write can say both what is in force and which fields
      // are saved. `saved` is the record the route read, or null when the host
      // sent none: the page then keeps the row it was handed instead of guessing
      // that nothing is saved.
      var record = payload.allSessions;
      // ISSUE-1274: the row's sentence names the count the bar sits at
      // (ISSUE-1198), so this view carries the window the route resolved and the
      // count it reports for each line — the pair the popover's rows read.
      var count = function (value) {
        return typeof value === 'number' && isFinite(value) && value > 0 ? value : null;
      };
      var windowTokens = count(payload.windowTokens);
      return {
        enabled: effective.enabled,
        t1: percent(effective.t1TriggerRatio),
        t2: percent(effective.t2PostPassRatio),
        t3: percent(effective.tierLineRatio),
        // ADR-0129: the option in force for a session with no saved settings,
        // so the page's switch can show it instead of guessing "off".
        stopNear: effective.stopAutoTriggerNearCompaction !== false,
        windowTokens: windowTokens,
        tokens: {
          t1: count(effective.t1Tokens),
          t2: count(effective.t2Tokens),
          t3: count(effective.t3Tokens)
        },
        saved: record && typeof record === 'object' && !Array.isArray(record) ? record : null,
        // ISSUE-1414: the per-model record and the host's model list ride the
        // same sessionless read, so the page's controls draw from and repaint
        // into the one answer.
        modelSettings: payload.modelSettings && typeof payload.modelSettings === 'object'
          && !Array.isArray(payload.modelSettings) ? payload.modelSettings : null,
        modelKeys: Array.isArray(payload.modelKeys)
          ? payload.modelKeys.filter(function (key) { return typeof key === 'string'; }) : [],
        // ISSUE-1381: what the read reset before it answered.
        resets: Array.isArray(payload.resets)
          ? payload.resets.filter(function (line) { return typeof line === 'string'; }) : []
      };
    } catch (error) {
      return null;
    }
  }

  // A drag moves and saves only its own control (ISSUE-998, ISSUE-1168): the
  // old T1 <= T2 <= T3 rule belonged to the retired next-crossing schedule.
  // The only bound left is each control's own 10..99 range; no drag passes a
  // tier line, and a T3 drag never writes or moves T1.
  function factory(require) {
    var React = null;
    try {
      React = require('react');
    } catch (error) {
      warnOnce(error);
      return { inject: [], apply: function () {} };
    }
    if (!React || typeof React.createElement !== 'function') {
      warnOnce('react module has no createElement');
      return { inject: [], apply: function () {} };
    }
    var h = React.createElement;
    var ReactDOM = null;
    try { ReactDOM = require('react-dom'); } catch (ignored) { ReactDOM = null; }

    var INTERVAL_MS = 2000;
    var ROUTE = '/cremator/cremated?session=';
    var POLICY_ROUTE = '/cremator/policy?session=';
    // ISSUE-1259: the numbers a session with no saved settings starts from,
    // resolved by the route with the same chain the popover reads. The row's
    // config page fetches them, so the page cannot show a stored row as if it
    // were the value a session runs under.
    var DEFAULTS_ROUTE = '/cremator/policy?defaults=1';
    // ISSUE-1260: the one write that names no session. The saved all-sessions
    // defaults are one record per row, so clearing them needs no session, and
    // the page that carries the control has none to name.
    var DEFAULTS_WRITE_ROUTE = '/cremator/policy';
    // ADR-0132: the third road a press holds. The route queues the same marker
    // turn the command opens, so a chat whose command seams refuse because a
    // turn is open can still start a cremation.
    var CREMATE_ROUTE = '/cremator/cremate';
  var SAVE_DEBOUNCE_MS = 150;
  // ISSUE-1201: how long a defaults action waits for its own write (or the copy)
  // to answer before it says the write is still open. It is a recovery for a hung
  // request, not a deadline on the work: the request is never aborted, the item
  // is never freed while it is open (ISSUE-1264), and an answer that lands later
  // is still reported and frees it.
  var DEFAULTS_SETTLE_MS = 8000;
  // ISSUE-1269 (owner ruling 2026-12-07: "just also queue reset to take effect
  // after 150 ms"): a reset no longer runs at the click. It waits the same 150 ms
  // a defaults drag waits, so a drag made just before the click is sent inside
  // that window and lands before the reset starts. Both surfaces say this while
  // it waits, and a second click inside the window is told the same thing: it
  // starts no second reset.
  var DEFAULTS_RESET_WAIT = 'Reset to default: waiting 150 ms, so a slider drag made'
    + ' just before this click lands first.';
  // ISSUE-1412: 264 wrapped too many sentences; 396 is 1.5x and leaves more of
  // each sentence on one line.
  var POPOVER_WIDTH = 396;
    // The row a 2xx answer whose body the panel cannot read leaves: the host
    // did answer, so the failure is named instead of dropped (ISSUE-1140).
    var UNREADABLE_ANSWER = 'Not saved: the host answered with a policy this panel could not read.';
    // ISSUE-1264 / ADR-0114 decision 6: the saved defaults are one record, and
    // three controls write it — the popover's save item, the popover's reset and
    // the page's reset. Two of them at once is two writes to one object, and the
    // note that lands last is then the newer attempt, not the newer write. So one
    // defaults write is open at a time across both surfaces, the second action is
    // refused in plain words, and the surface that was refused reads its own view
    // again when the write it waited for lands.
    var defaultsWriteOpen = false;
    var defaultsWriteHolds = [];
    // ISSUE-1264: the outcome of the write that ended the gate, in the words
    // the surface that ran it used. `landed` says the record changed; `note` is
    // that surface's own sentence about it. A surface that was refused shows
    // the outcome instead of a blank note.
    var defaultsWriteEnding = null;

    function beginDefaultsWrite() {
      if (defaultsWriteOpen) return false;
      defaultsWriteOpen = true;
      return true;
    }

    // Every path that ends an attempt ends here, so the gate is released by the
    // request and never by a clock.
    function endDefaultsWrite(outcome) {
      if (!defaultsWriteOpen) return;
      defaultsWriteOpen = false;
      defaultsWriteEnding = outcome && typeof outcome === 'object'
        ? { landed: outcome.landed === true, note: String(outcome.note || '') }
        : { landed: false, note: '' };
      var holds = defaultsWriteHolds;
      defaultsWriteHolds = [];
      for (var at = 0; at < holds.length; at += 1) {
        try {
          holds[at](defaultsWriteEnding);
        } catch (error) { /* a holder that throws cannot hold the gate */ }
      }
    }

    // Read again once the write someone else started lands. Registered at the
    // moment of the refusal, never during a render.
    function whenDefaultsWriteEnds(listener) {
      if (!defaultsWriteOpen) return;
      defaultsWriteHolds.push(listener);
    }

    // ISSUE-1269: the reset's 150 ms window, shared by both surfaces so one
    // window is open at a time. The gate is still free while it runs, which is
    // the point: a drag queued just before the click lands inside the window,
    // and the reset takes the gate when the window ends.
    var defaultsResetQueued = false;
    var defaultsResetTimer = 0;

    function queueDefaultsReset(run) {
      if (defaultsResetQueued) return false;
      defaultsResetQueued = true;
      try {
        defaultsResetTimer = window.setTimeout(function () {
          defaultsResetQueued = false;
          defaultsResetTimer = 0;
          defaultsResetHolds = [];
          run();
        }, SAVE_DEBOUNCE_MS);
      } catch (error) {
        defaultsResetQueued = false;
        defaultsResetTimer = 0;
        return false;
      }
      return true;
    }

    // ISSUE-1274: the newest action wins the window. A save made while a reset
    // still waits drops it: the reset never runs, and the surface that clicked
    // it stops saying it is waiting and is told nothing about the reset.
    var defaultsResetHolds = [];

    function cancelQueuedDefaultsReset() {
      if (!defaultsResetQueued) return false;
      defaultsResetQueued = false;
      if (defaultsResetTimer) {
        try {
          window.clearTimeout(defaultsResetTimer);
        } catch (error) {
          // A clock that cannot cancel is already dropped by the flag above.
        }
        defaultsResetTimer = 0;
      }
      var waiting = defaultsResetHolds;
      defaultsResetHolds = [];
      for (var at = 0; at < waiting.length; at += 1) {
        try {
          waiting[at]();
        } catch (error) {
          // One surface that throws does not hold the other one's words.
        }
      }
      return true;
    }

    // Registered at the moment of the click, never during a render.
    function whenDefaultsResetIsCancelled(listener) {
      if (!defaultsResetQueued) return;
      defaultsResetHolds.push(listener);
    }

    function useCremated(sessionId) {
      var state = React.useState(null);
      var data = state[0];
      var setData = state[1];
      React.useEffect(function () {
        try {
          if (typeof sessionId !== 'string' || sessionId.length === 0) {
            setData(null);
            return undefined;
          }
        } catch (error) {
          return undefined;
        }
        setData(null);
        var stopped = false;
        var timer = 0;
        var controller = null;
        var requestId = 0;
        function load() {
          try {
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
            if (typeof fetch !== 'function') return;
            if (controller) { try { controller.abort(); } catch (ignored) {} }
            controller = typeof AbortController === 'function' ? new AbortController() : null;
            var mine = ++requestId;
            var init = { headers: { accept: 'application/json' }, cache: 'no-store' };
            if (controller) init.signal = controller.signal;
            fetch(ROUTE + encodeURIComponent(sessionId), init)
              .then(function (response) {
                return response && response.ok ? response.json() : null;
              })
              .then(function (payload) {
                if (!stopped && mine === requestId) setData(readPayload(payload));
              })
              .catch(function () {
                // A poll that a newer poll replaced was aborted on purpose; its
                // rejection must not blank the value the last answered poll set
                // (ISSUE-937).
                if (!stopped && mine === requestId) setData(null);
              });
          } catch (error) {
            if (!stopped) setData(null);
          }
        }
        load();
        try { timer = window.setInterval(load, INTERVAL_MS); } catch (ignored) {}
        try {
          if (typeof document !== 'undefined') document.addEventListener('visibilitychange', load);
        } catch (ignored) {}
        return function () {
          stopped = true;
          try { clearInterval(timer); } catch (ignored) {}
          try {
            if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', load);
          } catch (ignored) {}
          try { if (controller) controller.abort(); } catch (ignored) {}
        };
      }, [sessionId]);
      return data;
    }

    function placeAbove(button, setPosition) {
      try {
        if (!button || typeof window === 'undefined') return;
        var rect = button.getBoundingClientRect();
        var width = typeof window.innerWidth === 'number' ? window.innerWidth : 1024;
        var height = typeof window.innerHeight === 'number' ? window.innerHeight : 768;
        var maxLeft = Math.max(8, width - POPOVER_WIDTH - 8);
        var left = Math.max(8, Math.min(rect.right - POPOVER_WIDTH, maxLeft));
        var bottom = Math.max(8, height - rect.top + 6);
        setPosition({ left: left, bottom: bottom });
      } catch (error) {
        setPosition(null);
      }
    }

    /**
     * ADR-0122, ISSUE-1302: the plugin's own context, captured at apply. A
     * click reaches the host one way only — it runs the same slash command a
     * person can type, through the client's command seam, so one pass has one
     * caller shape and the browser never opens a turn of its own. It is declared
     * HERE, beside the dock that reads it, and not inside `apply`: a copy local
     * to `apply` was invisible to the items, so the read threw and every press
     * answered "the command did not run in this chat." without sending anything.
     */
    var pluginCtx = null;

    // ISSUE-1375 / ADR-0140, drawn on the row config page since ISSUE-1414:
    // the per-model record's controls, as one hook-free draw. The surface that
    // calls it owns the record, the host's model list, the chosen model, the
    // write and its notes; `onSave` takes the whole next record, and the
    // caller's own debounce and route decide how it lands. The model list is
    // the host's own answer carried by the route; the draw keeps no second
    // list.
    function modelSettingsRows(view) {
      var record = view && view.record ? view.record : null;
      var keys = view && Array.isArray(view.keys) ? view.keys : [];
      var selected = view && typeof view.selected === 'string' ? view.selected : '';
      var onSelect = view && typeof view.onSelect === 'function' ? view.onSelect : function () {};
      var onSave = view && typeof view.onSave === 'function' ? view.onSave : function () {};
      var note = view && typeof view.note === 'string' ? view.note : '';
      var windowTokens = view && typeof view.windowTokens === 'number' ? view.windowTokens : null;
      // A record the route did not carry reads as the shipped answer: the
      // switch off and the override off, so no model has an entry.
      var shape = function (value) {
        return value && typeof value === 'object' && !Array.isArray(value) ? value
          : { differentiateModels: false, subagentsInheritParent: false, models: {} };
      };
      var base = shape(record);
      var models = base.models && typeof base.models === 'object' && !Array.isArray(base.models)
        ? base.models : {};
      // A selection the list no longer holds falls back to the first model, so
      // a list that shrank cannot point the controls at a model they cannot
      // name.
      var chosen = selected && keys.indexOf(selected) !== -1 ? selected
        : keys.length > 0 ? keys[0] : '';
      var entry = chosen && models[chosen] && typeof models[chosen] === 'object'
        ? models[chosen] : {};
      var withEntry = function (key, next) {
        var copy = {};
        for (var name in models) {
          if (Object.prototype.hasOwnProperty.call(models, name)) copy[name] = models[name];
        }
        if (next === null) delete copy[key]; else copy[key] = next;
        var whole = {};
        for (var field in base) {
          if (Object.prototype.hasOwnProperty.call(base, field)) whole[field] = base[field];
        }
        whole.models = copy;
        return whole;
      };
      var rowStyle = { display: 'flex', alignItems: 'center', gap: '6px', margin: '6px 0 0' };
      var check = function (key, label, checked, onChange) {
        return h('label', { key: key, style: rowStyle, title: label },
          h('input', {
            type: 'checkbox',
            checked: checked,
            onChange: function (event) { onChange(event.target.checked); }
          }), h('span', null, label));
      };
      var children = [
        h('div', { key: 'title', style: { fontWeight: 600 } }, 'Model settings'),
        check('differentiate', 'differentiate settings for different models',
          base.differentiateModels === true, function (on) {
            var whole = {};
            for (var field in base) {
              if (Object.prototype.hasOwnProperty.call(base, field)) whole[field] = base[field];
            }
            whole.differentiateModels = on;
            onSave(whole);
          })
      ];
      if (base.differentiateModels === true) {
        if (keys.length === 0) {
          // DESIGN section 5 item 2: one disabled row and the sentence, so the
          // empty dropdown still says where the record is edited.
          children.push(h('label', { key: 'model', style: rowStyle }, h('span', null, 'Model'),
            h('select', { disabled: true, value: '', style: { font: 'inherit', fontSize: '11px' } },
              h('option', { value: '' }, 'the host names no models'))));
          children.push(h('div', { key: 'nomodels', style: { margin: '4px 0 0', opacity: 0.8 } },
            'The host names no models; the record is edited in the file.'));
        } else {
          var options = [];
          for (var at = 0; at < keys.length; at += 1) {
            options.push(h('option', { key: keys[at], value: keys[at] }, keys[at]));
          }
          children.push(h('label', { key: 'model', style: rowStyle }, h('span', null, 'Model'),
            h('select', {
              value: chosen,
              onChange: function (event) { onSelect(event.target.value); },
              style: { font: 'inherit', fontSize: '11px', maxWidth: '160px' }
            }, options)));
          children.push(check('auto', 'Auto cremate for this model', entry.enabled !== false,
            function (on) {
              var whole = {};
              for (var field in entry) {
                if (Object.prototype.hasOwnProperty.call(entry, field)) whole[field] = entry[field];
              }
              whole.enabled = on;
              onSave(withEntry(chosen, whole));
            }));
          children.push(h('div', { key: 'size-title', style: { margin: '6px 0 0' } },
            'T1 trigger size for this model'));
          var shownPercent = typeof entry.t1Percent === 'number' ? entry.t1Percent : 25;
          children.push(h('label', { key: 'percent', style: rowStyle },
            h('input', {
              type: 'range',
              min: String(SLIDER_MIN),
              max: String(SLIDER_MAX),
              step: '1',
              value: String(shownPercent),
              style: { width: '120px' },
              onChange: function (event) {
                var whole = {};
                for (var field in entry) {
                  if (Object.prototype.hasOwnProperty.call(entry, field)) whole[field] = entry[field];
                }
                whole.t1Percent = Number(event.target.value);
                delete whole.t1Tokens;
                onSave(withEntry(chosen, whole));
              }
            }), h('span', null, tokensLabel(windowTokens, shownPercent, 'modelT1', null))));
          children.push(h('label', { key: 'tokens', style: rowStyle },
            h('span', null, 'or tokens'),
            h('input', {
              type: 'number',
              min: '1',
              step: '1',
              value: typeof entry.t1Tokens === 'number' ? String(entry.t1Tokens) : '',
              style: { width: '90px', font: 'inherit', fontSize: '11px' },
              onChange: function (event) {
                var raw = event.target.value;
                var whole = {};
                for (var field in entry) {
                  if (Object.prototype.hasOwnProperty.call(entry, field)) whole[field] = entry[field];
                }
                if (raw === '') delete whole.t1Tokens;
                else {
                  var count = Number(raw);
                  if (!isFinite(count) || Math.floor(count) !== count || count < 1) return;
                  whole.t1Tokens = count;
                  delete whole.t1Percent;
                }
                onSave(withEntry(chosen, whole));
              }
            })));
          if (typeof entry.t1Percent === 'number' && typeof entry.t1Tokens === 'number') {
            children.push(h('div', { key: 'share-wins', style: { margin: '4px 0 0', opacity: 0.7 } },
              'Both forms are present; the share is the one in force.'));
          }
        }
      }
      children.push(check('inherit', "subagents always inherit parent session's settings",
        base.subagentsInheritParent === true, function (on) {
          var whole = {};
          for (var field in base) {
            if (Object.prototype.hasOwnProperty.call(base, field)) whole[field] = base[field];
          }
          whole.subagentsInheritParent = on;
          onSave(whole);
        }));
      if (note) {
        children.push(h('div', {
          key: 'note',
          role: 'status',
          style: {
            margin: '6px 0 0',
            color: /^Not saved/.test(note) ? 'var(--dsw-alias-label-error, #b3261e)'
              : 'var(--dsw-alias-label-secondary, GrayText)'
          }
        }, note));
      }
      return children;
    }

    function CrematedCounter(props) {
      var sessionId = '';
      try {
        sessionId = props && typeof props.sessionId === 'string' ? props.sessionId : '';
      } catch (ignored) {
        sessionId = '';
      }
      var data = useCremated(sessionId);
      var openState = React.useState(false);
      var open = openState[0];
      var setOpen = openState[1];
      var positionState = React.useState(null);
      var position = positionState[0];
      var setPosition = positionState[1];
      var hoverState = React.useState(false);
      var hovered = hoverState[0];
      var setHovered = hoverState[1];
      var focusState = React.useState(false);
      var focused = focusState[0];
      var setFocused = focusState[1];
      var buttonRef = React.useRef(null);
      var popoverRef = React.useRef(null);
      // The next read of the session is the popover's open, the one moment
      // that may ask the host's model list (ADR-0140 decision 8).
      var openRead = React.useRef(false);
      var policyState = React.useState(null);
      var policy = policyState[0];
      var setPolicy = policyState[1];
      var draftState = React.useState(null);
      var draft = draftState[0];
      var setDraft = draftState[1];
      var saveTimer = React.useRef(0);
      // The keys moved inside the running debounce window. The panel has one
      // timer, so a later drag adds its key here instead of the replaced timer
      // dropping the earlier drag's field (ISSUE-1096).
      var windowKeys = React.useRef([]);
      // The session whose slider drag the pending timer belongs to. Only that
      // session's answer is held back by the waiting window (ISSUE-1111,
      // ISSUE-1110).
      var windowSession = React.useRef(null);
      // One write in flight at a time (the promise chain is the queue), the
      // newest edit and user intent numbers for each session, the view the
      // server last confirmed with its session and save count, every persisted-
      // but-unanswered write in order, and the session the panel is showing
      // (ISSUE-937, ISSUE-938, ISSUE-967, ISSUE-1033, ISSUE-1091, ISSUE-1092,
      // ISSUE-1110). The counters are per session because a switch keeps a
      // write for the session it belongs to: an interaction in another session
      // must not make that kept write's answer look older than its own
      // session's newest edit or intent.
      var saveQueue = React.useRef(null);
      var editSeq = React.useRef(null);
      var intentSeq = React.useRef(null);
      // The intent number of the newest interaction on each field. A drag on
      // one control makes the session's intent newest without touching the
      // other fields, so an answer older than that drag still owns the fields
      // the drag did not move (ISSUE-1134).
      var fieldSeq = React.useRef(null);
      var confirmed = React.useRef(null);
      var writes = React.useRef([]);
      var sessionRef = React.useRef(sessionId);
      sessionRef.current = sessionId;
      // An answer handler belongs to the render that sent its write, so it
      // reads the draft still on screen through this ref (ISSUE-1102).
      var draftRef = React.useRef(null);
      draftRef.current = draft;
      // The draft adoption a waiting-drag gate held back, with the save
      // generation it was captured at. The timer can end without a write (a
      // drag back to the projection value is skipped), so the held view is
      // applied then; a record older than a landed save is discarded
      // (ISSUE-1116, ISSUE-1129).
      var heldAdoption = React.useRef(null);
      // The writes whose refusal the error row names, oldest first. A later
      // success clears only the entries its own body settles, and a later
      // refusal adds its fields instead of dropping a still-unsaved field's
      // row (ISSUE-1135, ISSUE-1144).
      var refused = React.useRef(null);
      // A hook store that does not carry the initial ref value starts this
      // one empty; the pending set must stay an array.
      if (!Array.isArray(writes.current)) writes.current = [];
      var errorState = React.useState('');
      var saveError = errorState[0];
      var setSaveError = errorState[1];
      // ISSUE-1201: the save-as-default item names its own outcome beside the
      // settings save's, so a copy that worked is not confused with a field
      // that was refused. `busy` keeps a second click from writing twice.
      var defaultsState = React.useState(null);
      var defaultsWork = defaultsState[0];
      var setDefaultsWork = defaultsState[1];
      // The newest save-as-default attempt: a late answer or the watchdog may
      // touch only the note of the attempt that is still current.
      var defaultsAttempt = React.useRef(0);
      // ISSUE-1260: a counter that reloads the settings. A reset to default
      // changes the values a session with no saved settings runs under, so the
      // panel must read the route again instead of keeping the numbers it drew
      // before the click. It is the effect's own key, so the reload is the same
      // read, with the same guards, that opening the popover performs.
      var reloadState = React.useState(0);
      var reloadCount = reloadState[0];
      var setReloadCount = reloadState[1];
      // ISSUE-1379: the route spends the reset words on the first open, and the
      // open panel polls. Keep the words it answered so a later poll cannot
      // erase the lane; closing or changing session clears them.
      var shownResets = React.useRef([]);

      // ADR-0122: the two manual items, one state object. `busy` keeps a
      // second click from starting a second command; `note` is the one plain
      // sentence the click leaves behind.
      var manualState = React.useState(null);
      var manualWork = manualState[0];
      var setManualWork = manualState[1];
      // The counters are keyed by session id, so an answer is compared with
      // the newest edit or intent of the session it belongs to. A session not
      // seen yet, and the empty ref a hook store starts with, both read 0.
      function seqOf(counter, session) {
        var map = counter.current;
        if (!map || typeof map !== 'object') return 0;
        var value = map[session];
        return typeof value === 'number' ? value : 0;
      }

      function nextSeq(counter, session) {
        var map = counter.current;
        if (!map || typeof map !== 'object') map = {};
        var value = seqOf(counter, session) + 1;
        map[session] = value;
        counter.current = map;
        return value;
      }

      // The newest intent that touched one field for the session.
      function fieldIntent(session, key) {
        var map = fieldSeq.current;
        var mine = map && typeof map === 'object' ? map[session] : null;
        var value = mine && typeof mine === 'object' ? mine[key] : 0;
        return typeof value === 'number' ? value : 0;
      }

      // An interaction records the intent it bumped on each field it moved, so
      // an answer can tell which fields a newer interaction left alone
      // (ISSUE-1134).
      function markFields(keys, intent) {
        var map = fieldSeq.current;
        if (!map || typeof map !== 'object') map = {};
        var mine = map[sessionId];
        if (!mine || typeof mine !== 'object') mine = {};
        for (var at = 0; at < keys.length; at += 1) mine[keys[at]] = intent;
        map[sessionId] = mine;
        fieldSeq.current = map;
      }

      // The fields one write body carries. A reset rewrites every field
      // (ISSUE-1135).
      function bodyFields(body) {
        if (!body) return [];
        if (body.reset === true) return ['enabled', 't1', 't2', 't3', 'stopNear'];
        var keys = [];
        if (typeof body.enabled === 'boolean') keys.push('enabled');
        // ADR-0129: the option is one field of the same record, so a refusal
        // names it and a later write can settle it.
        if (typeof body.stopAutoTriggerNearCompaction === 'boolean') keys.push('stopNear');
        if (typeof body.t1TriggerRatio === 'number') keys.push('t1');
        if (typeof body.t2PostPassRatio === 'number') keys.push('t2');
        if (typeof body.tierLineRatio === 'number') keys.push('t3');
        return keys;
      }

      // Whether this write settles every field one refused write named that
      // still needs storing: its own body must carry each unsettled field. A
      // field a refusal rolled back to the served value, or a later write
      // already settled, needs no write of its own, so it does not keep the
      // row alive (ISSUE-1135, ISSUE-1146).
      function settlesRefusal(body, namedBody, served, draft) {
        var named = bodyFields(namedBody);
        var carried = bodyFields(body);
        for (var at = 0; at < named.length; at += 1) {
          var key = named[at];
          if (carried.indexOf(key) >= 0) continue;
          if (!draft || !served || draft[key] === served[key]) continue;
          return false;
        }
        return true;
      }

      // The refusals the row names, oldest first (ISSUE-1144).
      function refusedList() {
        return Array.isArray(refused.current) ? refused.current : [];
      }

      function refusedText(list) {
        var texts = [];
        for (var at = 0; at < list.length; at += 1) {
          if (typeof list[at].message === 'string') texts.push(list[at].message);
        }
        return texts.join(' ');
      }

      // The settings are read when the popover opens, or when the session
      // changes while it is open. A failed load changes nothing: it may not
      // replace a view a save already confirmed (ISSUE-1078).
      React.useEffect(function () {
        var stopped = false;
        var controller = null;
        // ISSUE-1375 / ADR-0140 decision 8: only the popover's open may ask the
        // host's model list. The flag is captured and cleared here, so a reload
        // after a save, a session switch or a close never names itself an open.
        var openedNow = openRead.current === true;
        openRead.current = false;
        // Only the first read of this open names itself the open: a poll of the
        // same panel asks for no model list and spends no reset words.
        var needOpen = openedNow;
        function dropStale() {
          // Only a session identity change drops the confirmed view: a
          // same-session close keeps it, so a save that lands while the
          // popover is shut survives the reopen (ISSUE-1078, ISSUE-1086).
          // The writes still waiting are kept across the switch: the one-write
          // queue can still send them when the user returns to their session,
          // so the projection and the draft gate must keep seeing them
          // (ISSUE-1108). `projected` and `resetQueuedAfter` ignore entries of
          // another session, and `run` drops an entry whose turn comes while
          // another session is shown.
          if (!confirmed.current || confirmed.current.session !== sessionId) {
            confirmed.current = null;
          }
        }
        try {
          if (!open || typeof sessionId !== 'string' || sessionId.length === 0) {
            setPolicy(null);
            setDraft(null);
            shownResets.current = [];
            // The draft is gone; a refusal answered while the popover is shut
            // must not re-send a toggle the panel no longer shows (ISSUE-1135).
            draftRef.current = null;
            setSaveError('');
            refused.current = null;
            dropStale();
            return undefined;
          }
          // Wait for this session's own view: the previous session's settings
          // must not be shown, or written, under the new session (ISSUE-938).
          setPolicy(null);
          setDraft(null);
          shownResets.current = [];
          draftRef.current = null;
          setSaveError('');
          refused.current = null;
          dropStale();
        } catch (error) {
          return undefined;
        }
        function load() {
          try {
            if (typeof fetch !== 'function') return;
            if (controller) { try { controller.abort(); } catch (ignored) {} }
            controller = typeof AbortController === 'function' ? new AbortController() : null;
            // The load is a snapshot: it applies only while no save has been
            // confirmed since it was issued, and only when its payload parses
            // (ISSUE-1078).
            var saves = confirmed.current ? confirmed.current.saves : 0;
            var intent = seqOf(intentSeq, sessionId);
            var init = { headers: { accept: 'application/json' }, cache: 'no-store' };
            if (controller) init.signal = controller.signal;
            var askOpen = needOpen;
            fetch(POLICY_ROUTE + encodeURIComponent(sessionId) + (askOpen ? '&open=1' : ''), init)
              .then(function (response) {
                return response && response.ok ? response.json() : null;
              })
              .then(function (payload) {
                if (stopped) return;
                if ((confirmed.current ? confirmed.current.saves : 0) !== saves) return;
                var view = readPolicyPayload(payload);
                if (!view) return;
                if (askOpen) needOpen = false;
                // The window this read answers; only a poll whose window moved
                // rebuilds the draft, so a drag that is not yet queued is kept.
                var previous = confirmed.current && confirmed.current.session === sessionId
                  ? confirmed.current.view : null;
                var freshResets = view.resets.length > 0;
                if (freshResets) shownResets.current = view.resets;
                else if (shownResets.current.length > 0) view.resets = shownResets.current;
                confirmed.current = { session: sessionId, view: view, saves: saves };
                setPolicy(view);
                setSaveError('');
                refused.current = null;
                // A drag begun after this load was issued is newer than the
                // snapshot, and a drag still inside the debounce owns its
                // fields until its timer ends: a write answers them, and a
                // skip applies this held view (ISSUE-1043, ISSUE-1092,
                // ISSUE-1114, ISSUE-1116).
                if (seqOf(intentSeq, sessionId) === intent) {
                  if (dragWaiting(sessionId)) {
                    heldAdoption.current = {
                      session: sessionId, view: view, intent: intent, saves: saves
                    };
                  } else {
                    // A field a queued write carries keeps the value that
                    // write will store. Only a write its own answer cannot
                    // settle needs this: the load's adoption is otherwise the
                    // last word on the field (ISSUE-1123, ISSUE-1131).
                    if (previous === null || previous.windowTokens !== view.windowTokens
                      || freshResets || !draftRef.current) {
                      setDraft(adoptedDraft(view, sessionId, true));
                    }
                  }
                }
              })
              .catch(function () {
                // A failed load changes nothing.
              });
          } catch (error) { /* silent */ }
        }
        load();
        // ISSUE-1379: a window or model can change while the panel stays open.
        // Poll the same read so the rows follow the window it runs under; the
        // route resets an invalid stored value and answers the new one. The
        // first read alone names itself an open, so only it spends the words.
        var poll = 0;
        try {
          if (typeof window !== 'undefined' && typeof window.setInterval === 'function') {
            poll = window.setInterval(function () {
              try {
                if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
              } catch (ignored) { /* a missing document is a poll */ }
              load();
            }, INTERVAL_MS);
          }
        } catch (ignored) { poll = 0; }
        return function () {
          stopped = true;
          try { if (controller) controller.abort(); } catch (ignored) {}
          try { if (poll) window.clearInterval(poll); } catch (ignored) { /* shut */ }
        };
      }, [open, sessionId, reloadCount]);

      React.useEffect(function () {
        // ADR-0132: a note belongs to the session whose press left it. A switch
        // clears it, so an old session's sentence never stands under a new one.
        setManualWork({ busy: false, note: '' });
        return function () {
          cancelScheduledSave();
        };
      }, [sessionId]);

      // The route answers a refusal with `{ error }`; read it without throwing
      // so the message names the refusal instead of guessing.
      function refusalMessage(response) {
        try {
          if (response && typeof response.json === 'function') {
            return response.json().then(function (payload) {
              var text = payload && typeof payload.error === 'string' ? payload.error : '';
              return text.length > 0 ? 'Not saved: ' + text : 'Not saved.';
            }, function () {
              return 'Not saved.';
            });
          }
        } catch (error) { /* fall through */ }
        return Promise.resolve('Not saved.');
      }

      // A slider drag still inside the 150 ms debounce owns its fields until
      // its timer ends. The timer either writes them or skips a drag back to
      // the projection value, and a skip applies the adoption the gate held
      // back (ISSUE-1116). The intent counter cannot express this: a toggle
      // persisted after the drag carries the newer intent, yet the drag's
      // write does not exist (ISSUE-1043, ISSUE-1090, ISSUE-1111). The window
      // belongs to the session that dragged, so another session's answer is
      // not held back (ISSUE-1110).
      // `key` narrows the question to one field: a drag that moved T2 owns only
      // T2, so an answer about T1 is not held back by it (ISSUE-1134). The load
      // and the rebuild paths ask without a key because they need the whole
      // draft before any part of it can be adopted (ISSUE-1114).
      function dragWaiting(session, key) {
        if (saveTimer.current === 0 || windowSession.current !== session) return false;
        if (key === undefined) return true;
        var moved = windowKeys.current;
        return Array.isArray(moved) && moved.indexOf(key) >= 0;
      }

      // A field a queued write already carries is owned by that write until it
      // answers, exactly as a drag still inside the debounce owns its fields
      // (ISSUE-1111, ISSUE-1122, ISSUE-1123). The write being answered is not
      // counted; the load and held-adoption paths have no answered write to
      // exclude, so they pass the session instead. `barred` restricts the
      // match to a write whose own answer the intent gate will bar, so only
      // the load path uses it (ISSUE-1131).
      function queuedField(entry, key, barred) {
        var list = writes.current;
        if (!Array.isArray(list)) return false;
        var session = typeof entry === 'string' ? entry : entry.session;
        for (var at = 0; at < list.length; at += 1) {
          var other = list[at];
          if (other === entry || other.session !== session) continue;
          if (barred && other.intent === seqOf(intentSeq, other.session)) continue;
          var body = other.body;
          if (!body) continue;
          if (key === 'enabled') {
            if (typeof body.enabled === 'boolean') return true;
            continue;
          }
          var ratio = key === 't1' ? body.t1TriggerRatio
            : key === 't2' ? body.t2PostPassRatio
              : key === 't3' ? body.tierLineRatio : undefined;
          if (typeof ratio === 'number') return true;
        }
        return false;
      }

      // The draft an answered view becomes: a field another pending write for
      // the session carries takes the value that write will store, so the
      // panel and the file agree once it lands (ISSUE-1122, ISSUE-1123). The
      // load passes `barred`: only a write whose own answer the intent gate
      // will bar can strand the field at the loaded view, and an unknown
      // projection (a queued reset) leaves the loaded value (ISSUE-1131).
      function adoptedDraft(view, owner, barred) {
        var next = {
          enabled: view.enabled, t1: view.t1, t2: view.t2, t3: view.t3,
          // ADR-0129: the option is a field of the same record, so a draft
          // carries it and an answer adopts it like the switch (ISSUE-1122).
          stopNear: view.stopNear !== false
        };
        var keys = ['enabled', 't1', 't2', 't3', 'stopNear'];
        for (var at = 0; at < keys.length; at += 1) {
          var key = keys[at];
          if (!queuedField(owner, key, barred)) continue;
          var value = projected(key);
          if (value === null && barred) continue;
          next[key] = value;
        }
        return next;
      }

      // The draft a barred success may still settle: a field no newer
      // interaction touched, and no pending write carries, takes the answered
      // view. A field a waiting drag owns or a newer interaction changed keeps
      // the value on screen; a field a pending write carries takes the value
      // that write will store (ISSUE-1122, ISSUE-1123, ISSUE-1134). `current`
      // is the live draft, so a drag the last render did not see survives.
      function settledDraft(view, entry, current) {
        if (!current) return current;
        var next = {
          enabled: current.enabled, t1: current.t1, t2: current.t2, t3: current.t3,
          stopNear: current.stopNear
        };
        var keys = ['enabled', 't1', 't2', 't3', 'stopNear'];
        for (var at = 0; at < keys.length; at += 1) {
          var key = keys[at];
          if (dragWaiting(entry.session, key)) continue;
          if (fieldIntent(entry.session, key) > entry.intent) continue;
          if (queuedField(entry, key)) {
            var pending = projected(key);
            if (pending !== null) next[key] = pending;
            continue;
          }
          next[key] = key === 'stopNear' ? view.stopNear !== false : view[key];
        }
        return next;
      }

      // One answer handler for both outcomes of a write: a success always
      // advances the confirmed view, even when a newer write is already
      // queued; a refusal falls back to it. Only the newest write's answer
      // reaches the panel, and a draft value is adopted only when no newer
      // user intent exists and no slider drag still waits in the debounce
      // (ISSUE-1043, ISSUE-1075, ISSUE-1090, ISSUE-1091, ISSUE-1092,
      // ISSUE-1111), or when a reopen left no draft and no drag waits
      // (ISSUE-1124).
      function applyAnswer(entry, viewOrError) {
        try {
          var refusal = typeof viewOrError === 'string';
          var view = refusal ? null : viewOrError;
          if (!refusal && !view) return;
          // A 2xx the route applied is a save even when its body cannot be
          // read: the count advances, so a load snapshotted before that write
          // is discarded like the readable case (ISSUE-1143). A switch drops
          // the confirmed record, so the advance keeps a session record with
          // no view: the load gate reads its count (ISSUE-1147). A refusal
          // that did not land changes nothing.
          var kept = confirmed.current;
          var same = !!(kept && kept.session === sessionRef.current);
          var landed = view || (viewOrError === UNREADABLE_ANSWER && (same || !kept));
          if (landed) {
            var saves = same ? kept.saves : 0;
            confirmed.current = {
              session: sessionRef.current,
              view: view || (same ? kept.view : null),
              saves: saves + 1
            };
          }
          // A caller waiting on this write learns whether it landed before the
          // panel settles its own state (ISSUE-1201).
          settleWrite(entry, landed ? 'saved' : 'refused', refusal ? viewOrError : '');
          var shown = view || (confirmed.current ? confirmed.current.view : null);
          // Both gates read the answered write's own session: a newer edit or
          // intent in another session is not newer for this panel (ISSUE-1110).
          if (entry.edit === seqOf(editSeq, entry.session) && shown) setPolicy(shown);
          // The answer's own adoption decides the draft on screen: the newest
          // intent takes the answered view (a landed save also rebuilds a
          // draft a reopen cleared), a newer interaction keeps its fields
          // (ISSUE-1124).
          var newest = seqOf(intentSeq, entry.session) === entry.intent;
          var rebuild = view && !draftRef.current && !dragWaiting(entry.session);
          // A success clears the refusal only for the fields its own body
          // settles; a corrective landing elsewhere leaves the refused
          // control's message on screen until that write lands (ISSUE-1135).
          if (refusal) {
            // A later refusal adds its own field to the row; it never drops a
            // refusal an earlier write left unsettled (ISSUE-1144).
            var named = refusedList().concat([{ body: entry.body, message: viewOrError }]);
            refused.current = named;
            setSaveError(refusedText(named));
          } else {
            // A success clears only the refusals its own body settles; another
            // field's message stays while that field is still unsaved
            // (ISSUE-1135, ISSUE-1146). The check is judged on the draft this
            // answer leaves on screen, not the one it found: a field its own
            // adoption settles must not keep the entry alive (ISSUE-1149).
            var leaves = draftRef.current;
            if (shown && (newest || rebuild)) {
              if (!dragWaiting(entry.session)) leaves = adoptedDraft(shown, entry);
            } else if (shown && draftRef.current) {
              leaves = settledDraft(shown, entry, draftRef.current);
            }
            var before = refusedList();
            var after = [];
            for (var at = 0; at < before.length; at += 1) {
              if (!settlesRefusal(entry.body, before[at].body, shown, leaves)) {
                after.push(before[at]);
              }
            }
            if (before.length === 0 || after.length !== before.length) {
              refused.current = after.length ? after : null;
              setSaveError(after.length ? refusedText(after) : '');
            }
          }
          // A landed save rebuilds the draft a reopen cleared: the newest
          // intent belongs to a write that already answered and no drag waits
          // (ISSUE-1124). A queued write still owns the fields it carries.
          if (shown && (newest || rebuild)) {
            if (dragWaiting(entry.session)) {
              heldAdoption.current = {
                session: entry.session, view: shown, intent: entry.intent,
                saves: confirmed.current ? confirmed.current.saves : 0
              };
            } else {
              // A field a queued write already carries takes the value that
              // write will store; its own answer sets the field (ISSUE-1122,
              // ISSUE-1123).
              setDraft(adoptedDraft(shown, entry));
            }
          } else if (!refusal && shown && draftRef.current) {
            // A success older than a newer interaction still settles the
            // fields that interaction did not touch: a skipped drag writes
            // nothing, so no answer would carry them (ISSUE-1134). A refusal
            // settles nothing; its fields wait for the corrective write.
            setDraft(function (current) {
              return settledDraft(shown, entry, current);
            });
          }
          // The draft gate kept a newer value, and the refused write no longer
          // holds the field that justified skipping it (ISSUE-1102). The one
          // corrective write a refusal earns is terminal: its own refusal is
          // not answered by another (ISSUE-1121).
          if (refusal && shown && !entry.corrective
            && seqOf(intentSeq, entry.session) !== entry.intent) {
            resendRefusedFields(entry);
          }
        } catch (error) { /* silent */ }
      }

      // Apply the adoption a waiting-drag gate held back. The gates are
      // re-checked: another session, an interaction newer than the held
      // intent, or a save that landed after the record was captured still
      // wins (ISSUE-1129). Only the timer that ended without a write calls
      // this, so no drag still waits (ISSUE-1116).
      function applyHeldAdoption() {
        var held = heldAdoption.current;
        heldAdoption.current = null;
        var fresh = held && held.view
          && sessionRef.current === held.session
          && seqOf(intentSeq, held.session) === held.intent
          && confirmed.current && confirmed.current.session === held.session
          && confirmed.current.saves === held.saves;
        if (fresh) {
          setDraft(adoptedDraft(held.view, held.session));
          return;
        }
        // The newest answer may be the save the gates held back while a reopen
        // left no draft; rebuild from it instead of stranding the settings
        // block (ISSUE-1124, ISSUE-1129). A draft on screen stays.
        if (!draftRef.current && confirmed.current
          && confirmed.current.session === sessionRef.current) {
          setDraft(adoptedDraft(confirmed.current.view, sessionRef.current));
        }
      }

      function dropWrite(entry) {
        try {
          var at = writes.current.indexOf(entry);
          if (at >= 0) writes.current.splice(at, 1);
        } catch (error) { /* silent */ }
        settleWrite(entry, 'dropped', '');
      }

      // Tell the one caller that waits for a write's outcome what became of it:
      // a landed save, a refusal, or a write dropped before it was sent. It
      // fires at most once per write, and a listener that throws cannot break
      // the queue (ISSUE-1201).
      function settleWrite(entry, outcome, message) {
        try {
          if (!entry || typeof entry.settle !== 'function') return;
          var settle = entry.settle;
          entry.settle = null;
          settle(outcome, typeof message === 'string' ? message : '');
        } catch (ignored) { /* a listener must never break the queue */ }
      }

      // A write leaves the pending set on every answer path: its answer has
      // fixed what the server holds, so it may no longer decide a skip or
      // carry a value forward (ISSUE-1091).
      function sendPolicy(body, target, entry) {
        try {
          if (typeof fetch !== 'function') return Promise.resolve();
          return fetch(POLICY_ROUTE + encodeURIComponent(target), {
            method: 'PUT',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            cache: 'no-store',
            body: JSON.stringify(body)
          })
            .then(function (response) {
              if (!sessionRef.current || sessionRef.current !== target) return;
              if (response && response.ok) {
                // A 2xx whose body the panel cannot read is a refusal-shaped
                // answer: the write was accepted, its view is unknown, and the
                // refusal rules keep the fields on screen (ISSUE-1140).
                return response.json().then(function (payload) {
                  if (!sessionRef.current || sessionRef.current !== target) return;
                  applyAnswer(entry, readPolicyPayload(payload) || UNREADABLE_ANSWER);
                }, function () {
                  if (!sessionRef.current || sessionRef.current !== target) return;
                  applyAnswer(entry, UNREADABLE_ANSWER);
                });
              }
              return refusalMessage(response).then(function (message) {
                if (!sessionRef.current || sessionRef.current !== target) return;
                applyAnswer(entry, message);
              });
            })
            .catch(function () {
              if (!sessionRef.current || sessionRef.current !== target) return;
              applyAnswer(entry, 'Not saved: the host did not answer.');
            })
            .finally(function () {
              dropWrite(entry);
            });
        } catch (error) {
          dropWrite(entry);
          if (sessionRef.current && sessionRef.current === target) {
            applyAnswer(entry, 'Not saved: the change could not be sent.');
          }
          return Promise.resolve();
        }
      }

      // `intent` stamps the user intent the write carries. A re-send carries the
      // refused write's own intent, not the newest one, so a newer interaction in
      // another field blocks its answer from adopting the draft (ISSUE-1107).
      // `corrective` marks the one write a refusal may answer with: a refused
      // corrective write is terminal and spawns no further write (ISSUE-1121).
      function persist(body, intent, corrective, settled) {
        try {
          if (typeof fetch !== 'function' || typeof sessionId !== 'string'
            || sessionId.length === 0) return;
          var target = sessionId;
          var entry = {
            body: body,
            edit: nextSeq(editSeq, target),
            intent: typeof intent === 'number' ? intent : seqOf(intentSeq, target),
            session: target,
            corrective: corrective === true,
            // The one listener a caller may attach to learn the outcome; a
            // plain write leaves it null (ISSUE-1201).
            settle: typeof settled === 'function' ? settled : null
          };
          writes.current.push(entry);
          var run = function () {
            if (!sessionRef.current || sessionRef.current !== target) {
              dropWrite(entry);
              return undefined;
            }
            return sendPolicy(body, target, entry);
          };
          var queue = saveQueue.current;
          if (!queue || typeof queue.then !== 'function') queue = Promise.resolve();
          // One write in flight at a time: the next edit is sent only after the
          // previous answer lands, so one session's writes reach the server in
          // the order they were made (ISSUE-938).
          saveQueue.current = queue.then(run, run);
        } catch (error) { /* silent */ }
      }

      // What the server will hold for one field once every pending write has
      // answered: the confirmed view, then each persisted-but-unanswered
      // write for this session in order. A reset has an unknown result, so it
      // makes every field unknown until it answers (ISSUE-1089, ISSUE-1091).
      // Entries of another session are skipped: they can only be sent for
      // their own session (ISSUE-1108).
      function projected(field) {
        var base = confirmed.current && confirmed.current.session === sessionId
          ? confirmed.current.view : null;
        var value = base ? base[field] : null;
        var list = writes.current;
        for (var at = 0; at < list.length; at += 1) {
          if (list[at].session !== sessionId) continue;
          var body = list[at].body;
          if (!body) continue;
          if (body.reset === true) { value = null; continue; }
          if (field === 'enabled') {
            if (typeof body.enabled === 'boolean') value = body.enabled;
            continue;
          }
          // ADR-0129: the option travels as its own field, so the projection
          // can say what the server will hold for it.
          if (field === 'stopNear') {
            if (typeof body.stopAutoTriggerNearCompaction === 'boolean') {
              value = body.stopAutoTriggerNearCompaction;
            }
            continue;
          }
          var ratio = field === 't1' ? body.t1TriggerRatio
            : field === 't2' ? body.t2PostPassRatio
              : field === 't3' ? body.tierLineRatio : undefined;
          if (typeof ratio === 'number') value = Math.round(ratio * 100);
        }
        return value;
      }

      // Build the partial PUT body from the fields the user moved in this
      // debounce window. Sending untouched fields would store config and
      // default values as per-session overrides that outrank every later
      // config change (ISSUE-939). A drag back to the value the projection
      // holds is skipped; a drag back to the confirmed value while an
      // in-flight write carries another is a real change, and a queued reset
      // leaves the field unknown (ISSUE-1033, ISSUE-1089).
      function policyBody(keys, nextDraft) {
        if (!nextDraft) return null;
        var body = null;
        function include(key, field, ratio) {
          if (typeof nextDraft[key] !== 'number') return;
          var stored = projected(key);
          if (stored !== null && stored === nextDraft[key]) return;
          if (body === null) body = {};
          body[field] = ratio;
        }
        var list = Array.isArray(keys) ? keys : keys ? [keys] : [];
        for (var at = 0; at < list.length; at += 1) {
          var key = list[at];
          // A refused toggle is re-sent like a slider: only when the value the
          // server will hold differs from the draft (ISSUE-1135).
          if (key === 'enabled') {
            var storedEnabled = projected('enabled');
            if (storedEnabled === null || storedEnabled !== nextDraft.enabled) {
              if (body === null) body = {};
              body.enabled = nextDraft.enabled;
            }
          }
          // ADR-0129: the option is sent only when it moved, like the switch,
          // so an untouched box never becomes a stored override (ISSUE-939).
          else if (key === 'stopNear') {
            var storedStopNear = projected('stopNear');
            if (storedStopNear === null || storedStopNear !== nextDraft.stopNear) {
              if (body === null) body = {};
              body.stopAutoTriggerNearCompaction = nextDraft.stopNear === true;
            }
          }
          else if (key === 't1') include('t1', 't1TriggerRatio', nextDraft.t1 / 100);
          // A single-tier session has one ladder; do not persist T2/T3
          // overrides it cannot use.
          else if (key === 't2' && policy && policy.tiered) {
            include('t2', 't2PostPassRatio', nextDraft.t2 / 100);
          } else if (key === 't3' && policy && policy.tiered) {
            include('t3', 'tierLineRatio', nextDraft.t3 / 100);
          }
        }
        return body;
      }

      // ISSUE-1102: a refusal makes every skip that compared against its write
      // false. Take that write out of the projection, then re-check the fields
      // it carried against the draft still on screen; a field the restored view
      // no longer holds is persisted again. A field whose drag is still inside
      // the debounce window is left to that timer, which will compare it
      // against the same projection. A reset queued after the refused write is
      // the newer intent for every field it clears, so the refused field is
      // discarded instead (ISSUE-1104). A refused toggle has no debounce, so
      // it is re-sent whenever the projection still lacks its value
      // (ISSUE-1135).
      function resendRefusedFields(entry) {
        try {
          var failed = entry && entry.body;
          if (!failed || failed.reset === true) return;
          if (resetQueuedAfter(entry)) return;
          var moved = windowKeys.current;
          if (!Array.isArray(moved)) moved = [];
          var keys = [];
          if (typeof failed.enabled === 'boolean') keys.push('enabled');
          if (typeof failed.stopAutoTriggerNearCompaction === 'boolean'
            && moved.indexOf('stopNear') < 0) keys.push('stopNear');
          if (typeof failed.t1TriggerRatio === 'number' && moved.indexOf('t1') < 0) keys.push('t1');
          if (typeof failed.t2PostPassRatio === 'number' && moved.indexOf('t2') < 0) keys.push('t2');
          if (typeof failed.tierLineRatio === 'number' && moved.indexOf('t3') < 0) keys.push('t3');
          dropWrite(entry);
          var resend = policyBody(keys, draftRef.current);
          // The re-send re-issues the refused write's intent, not the newest
          // one: a newer drag in another field still blocks its answer from
          // adopting the draft (ISSUE-1107). It is marked corrective, so its
          // own refusal ends the chain (ISSUE-1121).
          if (resend) persist(resend, entry.intent, true);
        } catch (error) { /* silent */ }
      }

      // Whether a reset still waits in the queue behind this write. The reset
      // is the newer intent for every field it clears (ISSUE-1090), so nothing
      // the refused write carried may be sent past it. A reset for another
      // session has no bearing on this session's fields (ISSUE-1108).
      function resetQueuedAfter(entry) {
        var list = writes.current;
        if (!Array.isArray(list)) return false;
        var at = list.indexOf(entry);
        for (var next = at + 1; at >= 0 && next < list.length; next += 1) {
          if (list[next].session !== entry.session) continue;
          var body = list[next].body;
          if (body && body.reset === true) return true;
        }
        return false;
      }

      // A drag updates the label immediately and writes after 150 ms of rest.
      // Every key moved while the one timer is pending joins this window's
      // write; the newest draft carries each field's final value (ISSUE-1096).
      function scheduleSave(nextDraft, keys) {
        try {
          if (saveTimer.current) clearTimeout(saveTimer.current);
        } catch (ignored) {
          saveTimer.current = 0;
        }
        var moved = windowKeys.current;
        if (!Array.isArray(moved)) moved = [];
        var added = Array.isArray(keys) ? keys : keys ? [keys] : [];
        for (var at = 0; at < added.length; at += 1) {
          if (moved.indexOf(added[at]) < 0) moved.push(added[at]);
        }
        windowKeys.current = moved;
        windowSession.current = sessionId;
        try {
          saveTimer.current = window.setTimeout(function () {
            saveTimer.current = 0;
            var keys = windowKeys.current;
            windowKeys.current = [];
            windowSession.current = null;
            var body = policyBody(Array.isArray(keys) ? keys : [], nextDraft);
            if (body) {
              // The write's own answer adopts the draft as today (ISSUE-1111).
              heldAdoption.current = null;
              persist(body);
            } else {
              // The skip path sends no answer; the held adoption is the last
              // thing that can restore the draft (ISSUE-1116).
              applyHeldAdoption();
            }
          }, SAVE_DEBOUNCE_MS);
        } catch (ignored) {
          saveTimer.current = 0;
          windowKeys.current = [];
          windowSession.current = null;
          applyHeldAdoption();
        }
      }

      // Drop a debounced slider save that has not been written yet. A reset
      // must not be overwritten by the drag that was still waiting on it.
      function cancelScheduledSave() {
        try {
          if (saveTimer.current) clearTimeout(saveTimer.current);
          saveTimer.current = 0;
        } catch (ignored) {
          saveTimer.current = 0;
        }
        windowKeys.current = [];
        windowSession.current = null;
      }

      // Skip a write only when the value the server will hold for the switch
      // already equals the new one: the projection folds every newer write in
      // flight or pending, and the confirmed view is the fallback. A pending
      // reset has an unknown result, so a toggle after it is written
      // (ISSUE-967, ISSUE-1091).
      function onToggleAuto() {
        try {
          if (!draft || (policy && policy.settingsSource === 'parent')) return;
          markFields(['enabled'], nextSeq(intentSeq, sessionId));
          var next = {
            enabled: !draft.enabled, t1: draft.t1, t2: draft.t2, t3: draft.t3,
            stopNear: draft.stopNear
          };
          setDraft(next);
          var stored = projected('enabled');
          if (stored === null || next.enabled !== stored) {
            persist({ enabled: next.enabled });
          }
        } catch (error) { /* silent */ }
      }

      // ADR-0129: the option's box. Same shape as the Auto cremate switch: the
      // label moves at the click and one write carries the new value, sent only
      // when the projection says the server will hold something else.
      function onToggleStopNear() {
        try {
          if (!draft || (policy && policy.settingsSource === 'parent')) return;
          markFields(['stopNear'], nextSeq(intentSeq, sessionId));
          var next = {
            enabled: draft.enabled, t1: draft.t1, t2: draft.t2, t3: draft.t3,
            stopNear: !draft.stopNear
          };
          setDraft(next);
          var stored = projected('stopNear');
          if (stored === null || next.stopNear !== stored) {
            persist({ stopAutoTriggerNearCompaction: next.stopNear });
          }
        } catch (error) { /* silent */ }
      }

      function onSlider(key, event) {
        try {
          if (!draft || (policy && policy.settingsSource === 'parent')) return;
          var value = Number(event && event.target ? event.target.value : NaN);
          if (!isFinite(value)) return;
          var intent = nextSeq(intentSeq, sessionId);
          var next = {
            enabled: draft.enabled, t1: draft.t1, t2: draft.t2, t3: draft.t3,
            stopNear: draft.stopNear
          };
          next[key] = clampPercent(value, SLIDER_MAX);
          var keys = [key];
          // ISSUE-1198: a drag moves and saves only its own control, on its own
          // 10..99 track. No tier line or host point clamps it.
          markFields(keys, intent);
          setDraft(next);
          scheduleSave(next, keys);
        } catch (error) { /* silent */ }
      }

      function onReset() {
        try {
          if (!draft || (policy && policy.settingsSource === 'parent')) return;
          markFields(['enabled', 't1', 't2', 't3', 'stopNear'], nextSeq(intentSeq, sessionId));
          cancelScheduledSave();
          persist({ reset: true });
        } catch (error) { /* silent */ }
      }

      // ISSUE-1201: the confirmation the route's own numbers allow. The labels
      // and the whole-percent unit are the sliders' own, so the sentence reads
      // as the same four settings the panel shows.
      function defaultsSavedText(values) {
        try {
          if (!values || typeof values !== 'object') return 'Saved as all sessions default.';
          var parts = [];
          if (typeof values.enabled === 'boolean') {
            parts.push(values.enabled ? 'auto cremate on' : 'auto cremate off');
          }
          var percents = [['t1Percent', 'T1'], ['t2Percent', 'T2'], ['t3Percent', 'T3']];
          for (var at = 0; at < percents.length; at += 1) {
            var percent = values[percents[at][0]];
            if (typeof percent === 'number' && isFinite(percent)) {
              parts.push(percents[at][1] + ' ' + Math.round(percent) + '%');
            }
          }
          if (parts.length === 0) return 'Saved as all sessions default.';
          return 'Saved as all sessions default: ' + parts.join(', ') + '.';
        } catch (error) {
          return 'Saved as all sessions default.';
        }
      }

      // ISSUE-1201 / ADR-0114: copy this session's settings into the defaults a
      // session without saved settings starts from, and name what happened.
      // Store the numbers the route reports as saved, in its own words. Only
      // the attempt that is still current may touch the note, so a late answer
      // from an abandoned attempt cannot overwrite a newer one.
      function sendDefaults(attempt) {
        if (typeof fetch !== 'function' || typeof sessionId !== 'string'
          || sessionId.length === 0) {
          noteAttempt(attempt, { busy: false, note: 'Not saved as default.' }, false);
          return;
        }
        // The answer's own route is the only thing that can say the record
        // changed; every other path is a refusal or an unknown, and a surface
        // that was held shows that outcome instead of re-reading.
        var landed = false;
        fetch(POLICY_ROUTE + encodeURIComponent(sessionId), {
          method: 'PUT',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({ saveAsDefault: true })
        }).then(function (response) {
          if (response && response.ok) {
            landed = true;
            // ISSUE-1264: the record changed, so the panel reads its own view
            // again after the answer instead of trusting the pre-click numbers.
            setReloadCount(function (count) { return count + 1; });
            return response.json().then(function (payload) {
              return defaultsSavedText(payload && payload.savedAsDefault);
            }, function () {
              return defaultsSavedText(null);
            });
          }
          return refusalMessage(response).then(function (text) {
            return String(text || 'Not saved.').replace('Not saved', 'Not saved as default');
          });
        }, function () {
          // A request that never answered may or may not have been written:
          // say so instead of claiming a failure that did not happen.
          return 'Could not confirm the all-sessions default: the CREMATOR endpoint did not answer.';
        }).then(function (note) {
          noteAttempt(attempt, { busy: false, note: String(note || '') }, landed);
        }, function () {
          noteAttempt(attempt, { busy: false, note: 'Not saved as default.' }, false);
        });
      }

      // The item saves what the panel shows, so a slider still inside the
      // debounce is written first, and the copy waits for that write's own
      // answer. A refused write means the session holds other numbers, so
      // nothing is copied and the refusal is named (ISSUE-1201).
      //
      // A request or a queued write can hang: nothing settles. The watchdog
      // below names that instead of hiding it. It may not free the item while the
      // request is open (ISSUE-1264): a freed item is a second write to the same
      // record, and that is how a reset came to start beside a save. The item
      // stays busy, the note says the write is still open, and the late answer
      // still reports itself and frees it.
      function noteAttempt(attempt, patch, landed) {
        try {
          var ended = patch && patch.busy !== true;
          // An ended attempt frees the one defaults write, whether or not it is
          // still the newest attempt: a late answer that must not touch the note
          // still ends the write it belonged to.
          if (ended) {
            endDefaultsWrite({ landed: landed === true, note: patch.note });
          }
          if (defaultsAttempt.current !== attempt) return;
          setDefaultsWork(patch);
          // ISSUE-1264: the attempt is over, so its own watchdog has nothing
          // left to say: the timer compares this ref and finds a newer attempt.
          if (ended) defaultsAttempt.current = attempt + 1;
        } catch (error) { /* silent */ }
      }

      function armDefaultsWatchdog(attempt) {
        try {
          window.setTimeout(function () {
            if (defaultsAttempt.current !== attempt) return;
            setDefaultsWork({
              busy: true,
              note: 'Still waiting on the all-sessions default: the CREMATOR host has not'
                + ' answered, so this write is still in flight and nothing else can be'
                + ' written. A late answer still reports itself.'
            });
          }, DEFAULTS_SETTLE_MS);
        } catch (error) { /* a timer that cannot arm leaves the item busy */ }
      }

      // One defaults write at a time (ISSUE-1264): refused in plain words, and
      // the refused item names the wait instead of starting a second write.
      var DEFAULTS_BUSY_NOTE = 'Not written: another defaults write is still in flight.'
        + ' This item works again when that write lands.';

      // ISSUE-1264: this item was refused because another surface's write is
      // open. When that write ends, this item shows its outcome instead of a
      // blank note: a write that landed changed the record, so the panel reads
      // its own view again and draws the numbers that write left; a write that
      // did not land is named here in this item's own words, with the ending
      // write's sentence, and the item stays ready for a new click.
      function holdDefaultsItem(refusal) {
        setDefaultsWork({ busy: true, note: DEFAULTS_BUSY_NOTE });
        whenDefaultsWriteEnds(function (ending) {
          if (ending && ending.landed === true) {
            setDefaultsWork({ busy: false, note: '' });
            setReloadCount(function (count) { return count + 1; });
            return;
          }
          setDefaultsWork({
            busy: false,
            note: refusal + ': the defaults write this item waited for did not land.'
              + (ending && ending.note ? ' ' + ending.note : '')
          });
        });
      }


      // ISSUE-1302: a page can outlive the host process it was loaded against,
      // and then a press cannot reach anything however its road is held. So a
      // page that knows its link is gone says that, instead of blaming the chat
      // the way this item used to for every answer it did not like.
      var MANUAL_LOST_LINK = 'this page lost its link to dsh.'
        + ' Reload the page and press again.';

      // ADR-0132: a press while a cremation is already running reports that at
      // once. The running pass reports when it finishes, so the item is never
      // silent and never reads as "the command did not run".
      var MANUAL_BUSY_NOTE = 'a cremation is already running in this chat;'
        + ' it reports when it finishes.';

      // ISSUE-1383: no road answered and the host wrote no command row, so the
      // failure is this page's, not the chat's.
      var MANUAL_UNREACHED = 'this page could not reach dsh. Reload the page and press again.';

      // Whether this page still holds a live link to a host. The client's
      // connection service carries the generation of the link it is on, and an
      // absent generation is what dsh's own session controller reads as "not
      // connected". A page without that service says nothing either way, so the
      // press proceeds.
      function pageLinkAlive() {
        try {
          var connection = pluginCtx && typeof pluginCtx.get === 'function'
            ? pluginCtx.get('connection') : null;
          var generation = connection && connection.generation ? connection.generation : null;
          if (!generation || typeof generation.getSnapshot !== 'function') return true;
          return generation.getSnapshot() !== undefined;
        } catch (error) {
          return true;
        }
      }

      // ADR-0122, ISSUE-1302: the command road is read now, not at page load.
      // The session's own command seam belongs to the session generation this
      // page holds at this moment, so a page that reconnected after a host
      // restart still has one, and it is the seam the chat itself submits
      // through. The command namespace stays as the fallback for a host without
      // that service.
      function manualRoads(id, line) {
        var roads = [];
        try {
          var sessions = pluginCtx && typeof pluginCtx.get === 'function'
            ? pluginCtx.get('sessions') : null;
          var binding = sessions && typeof sessions.binding === 'function'
            ? sessions.binding(id) : null;
          var session = binding && binding.session ? binding.session : null;
          if (session && typeof session.command === 'function') {
            roads.push(function () { return session.command(line); });
          }
        } catch (error) { /* the namespace road below still stands */ }
        try {
          var remote = pluginCtx && pluginCtx.remote ? pluginCtx.remote : null;
          var commands = remote ? remote.commands : null;
          if (commands && typeof commands.execute === 'function') {
            roads.push(function () { return commands.execute(id, line, []); });
          }
        } catch (error) { /* no namespace road */ }
        try {
          if (typeof fetch === 'function') {
            // ADR-0132: the route road answers a busied command seam. It takes
            // the session and the rung, and answers its own result as JSON.
            roads.push(function () {
              return fetch(CREMATE_ROUTE, {
                method: 'POST',
                headers: { 'content-type': 'application/json', accept: 'application/json' },
                cache: 'no-store',
                body: JSON.stringify({ sessionId: id,
                  tier: line === '/cremate-t2' ? 't2' : 't1' })
              }).then(function (response) {
                return response && typeof response.json === 'function'
                  ? response.json() : null;
              });
            });
          }
        } catch (error) { /* no route road */ }
        return roads;
      }

      function manualCommandRoad(id, line) {
        try {
          var sessions = pluginCtx && typeof pluginCtx.get === 'function'
            ? pluginCtx.get('sessions') : null;
          var binding = sessions && typeof sessions.binding === 'function'
            ? sessions.binding(id) : null;
          var session = binding && binding.session ? binding.session : null;
          if (session && typeof session.command === 'function') {
            return function () { return session.command(line); };
          }
        } catch (error) { /* the namespace road below is the fallback */ }
        try {
          var remote = pluginCtx && pluginCtx.remote ? pluginCtx.remote : null;
          var commands = remote ? remote.commands : null;
          if (!commands || typeof commands.execute !== 'function') return null;
          return function () { return commands.execute(id, line, []); };
        } catch (error) {
          return null;
        }
      }

      // ADR-0122: one click, one command. The command opens its own turn and
      // runs the pass there, so this item only starts it and says so: the
      // answer arrives as a turn of its own, and the pixel counter above
      // follows it.
      function runManualItem(line, label) {
        try {
          // ADR-0132: a press is never silent. A click while this page's own
          // command is still in flight says so instead of returning with no
          // note at all.
          if (manualWork && manualWork.busy) {
            setManualWork({ busy: true, note: label + ': ' + MANUAL_BUSY_NOTE });
            return;
          }
          var id = typeof sessionId === 'string' ? sessionId : '';
          // ADR-0132: a note belongs to the session whose press left it. An
          // answer that lands after a switch must not write into the new one.
          function noteManual(patch) {
            if (sessionRef.current === id) setManualWork(patch);
          }
          // The sentence a page with no live link leaves, or null when the link
          // is there (or unknown).
          function lostLink() {
            return pageLinkAlive() ? null : label + ': ' + MANUAL_LOST_LINK;
          }
          var dead = id.length === 0 ? null : lostLink();
          if (dead !== null) {
            setManualWork({ busy: false, note: dead });
            return;
          }
          // ISSUE-1383: a page that outlived its host keeps the session seam of
          // the generation before the restart handoff, and that seam rejects or
          // throws without ever writing a command row. One press therefore
          // holds every road it has: a road that fails without an answer is
          // retried once through the next, and only when none answers does the
          // item say the page could not reach dsh instead of blaming the chat.
          var roads = id.length === 0 ? [] : manualRoads(id, line);
          if (roads.length === 0) {
            setManualWork({ busy: false,
              note: label + ': this page cannot run a command here.' });
            return;
          }
          setManualWork({ busy: true, note: '' });
          // ADR-0122: admission only; the pass's own answer is a turn of its
          // own. The session seam answers {ok, value: {matched}} and the
          // namespace answers {ok, value: {commandId, result}}, or value
          // undefined for a line the host cannot resolve.
          function admitted(result) {
            if (!result || result.ok !== true) return false;
            // The command seams wrap their answer in `value`; the route answers
            // its own result at the top. A wrapped `value: undefined` is the
            // namespace's resolve miss, so it still admits nothing.
            if (result.value === undefined) {
              return !Object.prototype.hasOwnProperty.call(result, 'value');
            }
            return result.value.matched !== false;
          }
          // ADR-0132: `session/agent-busy` is a seam refusing the press because
          // a turn is open, not the chat answering. Another road may still
          // stand, and the route queues the marker behind that turn.
          function roadBusy(result) {
            var error = result && typeof result === 'object' ? result.error : null;
            return !!(error && typeof error === 'object'
              && error.code === 'session/agent-busy');
          }
          var busyRoad = false;
          // ADR-0132: the command's own answer, when the road carries it. A
          // refusal — a cremation already running, a standdown — is a plain
          // sentence about this chat, never "started" and never "the command
          // did not run". The session seam answers only `{matched}`, so that
          // road keeps the started sentence.
          function refusalCard(result) {
            var value = result && result.value ? result.value : null;
            var card = value && value.result ? value.result : null;
            return card && card.kind === 'error' && typeof card.text === 'string'
              && card.text.length > 0 ? card.text : null;
          }
          // The sentence a page leaves when no road answered at all. It names
          // the page, because the chat is not what failed: the host wrote no
          // command row (ISSUE-1383).
          var unreached = lostLink()
            || label + ': ' + MANUAL_UNREACHED;
          function settled(result) {
            if (roadBusy(result)) {
              busyRoad = true;
              next();
              return;
            }
            var refusal = refusalCard(result);
            if (refusal !== null) {
              noteManual({ busy: false, note: label + ': ' + refusal });
              return;
            }
            // A seam that answers a plain error sentence is this chat's own
            // answer, never the "did not run" fallthrough.
            if (result && result.ok === false && typeof result.error === 'string'
              && result.error.length > 0) {
              noteManual({ busy: false, note: label + ': ' + result.error });
              return;
            }
            if (admitted(result)) {
              noteManual({ busy: false,
                note: label + ': started. Its answer is a turn of its own.' });
              return;
            }
            // The host answered and admitted nothing: that is a real answer
            // about this chat, and no other road changes it.
            noteManual({ busy: false,
              note: label + (lostLink() || ': the command did not run in this chat.') });
          }
          function refused() { next(); }
          function next() {
            var road = roads.shift();
            if (road === undefined) {
              // A seam that answered busy is a fact about this chat, not a
              // page that could not reach dsh: say the cremation is running.
              noteManual({ busy: false,
                note: busyRoad ? label + ': ' + MANUAL_BUSY_NOTE : unreached });
              return;
            }
            var pending;
            try {
              pending = road();
            } catch (error) {
              next();
              return;
            }
            if (pending && typeof pending.then === 'function') {
              pending.then(settled, refused);
            } else {
              settled(pending);
            }
          }
          next();
        } catch (error) {
          setManualWork({ busy: false, note: label + ': the command did not run in this chat.' });
        }
      }

      function onCremateT1() { runManualItem('/cremate', 'T1 cremate now'); }

      function onCremateT2() { runManualItem('/cremate-t2', 'T2 cremate now'); }

      function onSaveAsDefault() {
        try {
          if (!draft || typeof fetch !== 'function' || typeof sessionId !== 'string'
            || sessionId.length === 0) return;
          // ISSUE-1274: the newest action wins. A save drops a reset still
          // waiting in its 150 ms window and the drag this save carries itself,
          // so neither fires beside it and nothing is said about the reset.
          var waitingReset = cancelQueuedDefaultsReset();
          cancelScheduledSave();
          if (!waitingReset && defaultsWork && defaultsWork.busy) {
            setDefaultsWork({ busy: true, note: DEFAULTS_BUSY_NOTE });
            return;
          }
          if (!beginDefaultsWrite()) {
            holdDefaultsItem('Not saved');
            return;
          }
          var attempt = defaultsAttempt.current + 1;
          defaultsAttempt.current = attempt;
          setDefaultsWork({ busy: true, note: '' });
          armDefaultsWatchdog(attempt);
          var pending = policyBody(['enabled', 't1', 't2', 't3', 'stopNear'],
            draftRef.current || draft);
          if (!pending) {
            sendDefaults(attempt);
            return;
          }
          persist(pending, undefined, undefined, function (outcome) {
            if (outcome === 'saved') {
              sendDefaults(attempt);
              return;
            }
            if (outcome === 'refused') {
              noteAttempt(attempt, {
                busy: false,
                note: "Not saved as default: this session's own settings were not saved,"
                  + ' so nothing was copied.'
              }, false);
              return;
            }
            noteAttempt(attempt, {
              busy: false,
              note: 'Not saved as default: the session changed before its settings were saved.'
            }, false);
          });
        } catch (error) {
          // ISSUE-1264: an attempt that ends here ends without an answer, so
          // its watchdog must stay mute; a fired timer would turn the item busy
          // with no answer left to free it. Bumping the ref is what silences it.
          defaultsAttempt.current = defaultsAttempt.current + 1;
          endDefaultsWrite({ landed: false, note: 'Not saved as default.' });
          setDefaultsWork({ busy: false, note: 'Not saved as default.' });
        }
      }

      // ISSUE-1260 / ADR-0114 decision 6: the inverse of the save item. One
      // click, no dialog: the route drops the saved defaults record, so every
      // session with no saved settings of its own starts from the row config
      // again. A session's own settings are not touched, so the panel is read
      // again from the route rather than assumed — its numbers may have changed
      // if this session had saved nothing.
      function onResetDefaults() {
        try {
          if (typeof fetch !== 'function') {
            setDefaultsWork({ busy: false, note: 'Not reset: this page cannot call the endpoint.' });
            return;
          }
          // ISSUE-1269 (owner ruling 2026-12-07): a reset already inside its
          // 150 ms window. A second click starts no second reset and keeps the
          // words the first click left.
          if (defaultsResetQueued) {
            setDefaultsWork({ busy: true, note: DEFAULTS_RESET_WAIT });
            return;
          }
          if (defaultsWork && defaultsWork.busy) {
            setDefaultsWork({ busy: true, note: DEFAULTS_BUSY_NOTE });
            return;
          }
          // ISSUE-1264: the gate is read here and taken when the window ends, so
          // a drag made just before this click is sent inside the window.
          if (defaultsWriteOpen) {
            holdDefaultsItem('Not reset');
            return;
          }
          if (!queueDefaultsReset(sendDefaultsReset)) {
            setDefaultsWork({ busy: true, note: DEFAULTS_RESET_WAIT });
            return;
          }
          setDefaultsWork({ busy: true, note: DEFAULTS_RESET_WAIT });
          // ISSUE-1274: a save made inside the window drops this reset, so the
          // item stops saying it is waiting and holds no gate afterwards.
          whenDefaultsResetIsCancelled(function () {
            setDefaultsWork({ busy: false, note: '' });
          });
        } catch (error) {
          setDefaultsWork({ busy: false, note: 'Not reset.' });
        }
      }

      // ISSUE-1269: the reset's own write, 150 ms after the click. ISSUE-1274: a
      // save made inside the window cancels this reset before it runs, so the
      // gate is free here by construction and nothing newer is writing.
      function sendDefaultsReset() {
        try {
          if (!beginDefaultsWrite()) return;
          var attempt = defaultsAttempt.current + 1;
          defaultsAttempt.current = attempt;
          setDefaultsWork({ busy: true, note: '' });
          armDefaultsWatchdog(attempt);
          fetch(DEFAULTS_WRITE_ROUTE, {
            method: 'PUT',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            cache: 'no-store',
            body: JSON.stringify({ resetDefaults: true })
          }).then(function (response) {
            if (response && response.ok) {
              noteAttempt(attempt, {
                busy: false,
                note: "Reset to default: a session with no saved settings starts from this"
                  + " profile's own settings again."
              }, true);
              setReloadCount(function (count) { return count + 1; });
              return;
            }
            return refusalMessage(response).then(function (text) {
              return String(text || 'Not reset.').replace('Not saved', 'Not reset');
            }).then(function (note) {
              noteAttempt(attempt, { busy: false, note: note }, false);
            });
          }, function () {
            // A request that never answered may or may not have been written.
            noteAttempt(attempt, {
              busy: false,
              note: 'Could not confirm the reset: the CREMATOR endpoint did not answer.'
            }, false);
          }).then(undefined, function () {
            noteAttempt(attempt, { busy: false, note: 'Not reset.' }, false);
          });
        } catch (error) {
          // ISSUE-1264: same silence as the save item's catch. This attempt ends
          // without an answer, so the watchdog it armed must never speak.
          defaultsAttempt.current = defaultsAttempt.current + 1;
          endDefaultsWrite({ landed: false, note: 'Not reset.' });
          setDefaultsWork({ busy: false, note: 'Not reset.' });
        }
      }

      React.useEffect(function () {
        try {
          if (!open) return undefined;
          function refresh() { placeAbove(buttonRef.current, setPosition); }
          refresh();
          function onPointerDown(event) {
            try {
              var target = event && event.target;
              if (buttonRef.current && buttonRef.current.contains(target)) return;
              if (popoverRef.current && popoverRef.current.contains(target)) return;
              setOpen(false);
            } catch (error) {
              setOpen(false);
            }
          }
          function onKeyDown(event) {
            if (event && event.key === 'Escape') setOpen(false);
          }
          window.addEventListener('resize', refresh);
          window.addEventListener('scroll', refresh, true);
          document.addEventListener('pointerdown', onPointerDown, true);
          document.addEventListener('keydown', onKeyDown, true);
          return function () {
            try { window.removeEventListener('resize', refresh); } catch (ignored) {}
            try { window.removeEventListener('scroll', refresh, true); } catch (ignored) {}
            try { document.removeEventListener('pointerdown', onPointerDown, true); } catch (ignored) {}
            try { document.removeEventListener('keydown', onKeyDown, true); } catch (ignored) {}
          };
        } catch (error) {
          return undefined;
        }
      }, [open]);

      function onClick(event) {
        try {
          if (event) {
            event.preventDefault();
            event.stopPropagation();
          }
          if (!open) openRead.current = true;
          setOpen(!open);
        } catch (error) {
          try { setOpen(false); } catch (ignored) {}
        }
      }

      try {
        var label = data ? data.display : '-';
        var exact = data
          ? String(data.bytes) + " bytes freed from this session's context"
          : 'No CREMATOR count available for this session';
        var buttonStyle = {
          width: '20px',
          height: '20px',
          padding: '0',
          margin: '0',
          border: '0',
          borderRadius: '5px',
          background: hovered ? 'var(--dsw-alias-interactive-bg-hover, transparent)' : 'transparent',
          color: 'var(--dsw-alias-label-tertiary, currentColor)',
          cursor: 'pointer',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          flex: '0 0 auto',
          order: 2,
          lineHeight: '1',
          outline: focused ? '2px solid var(--dsw-alias-border-l4, currentColor)' : 'none',
          outlineOffset: '1px'
        };
        var row = h('div', {
          style: {
            display: 'flex',
            alignItems: 'baseline',
            justifyContent: 'space-between',
            gap: '16px',
            whiteSpace: 'nowrap'
          }
        }, h('span', {
          style: { color: 'var(--dsw-alias-label-tertiary, GrayText)' }
        }, 'Freed'), h('span', {
          title: exact,
          style: { fontVariantNumeric: 'tabular-nums', fontWeight: 600 }
        }, label));
        var settings = null;
        if (policy && draft) {
          // `percent` is the ratio the policy file still holds. ADR-0112
          // removed the cap, so the stored number is the active T3 value; the
          // marker names the same number and is not a fallback.
          var storedMarker = function (isStored, percent) {
            if (!isStored) return null;
            return h('span', {
              key: 'stored',
              title: typeof percent === 'number'
                ? 'Stored for this session: ' + percent + '%'
                : 'Stored for this session',
              style: { marginLeft: '6px', fontSize: '10px', opacity: '0.7' }
            }, typeof percent === 'number' ? 'stored ' + percent + '%' : 'stored');
          };
          var language = menuLanguage();
          var copies = TIER_COPY[language];
          // ISSUE-1434 / ADR-0140 decision 5: while the parent's settings are
          // in force every control below writes a value no boundary reads. One
          // flag disables them all and the note above the group says why.
          var inheritedSettings = policy.settingsSource === 'parent';
          var sliderRow = function (key, value) {
            var copy = copies[key];
            // ISSUE-1375: a subagent with the override on runs the parent's
            // tier-1 bar, so this control cannot change what fires and is inert.
            var inert = inheritedSettings;
            // The server's own count applies while the slider shows the
            // server's own percentage; only a drag re-derives from the drag
            // (ISSUE-1034). ADR-0112 removed the host cap and the stored-T1
            // clamp, so the server's T3/T1 counts are authoritative.
            var serverPercent = policy.serverPercent && typeof policy.serverPercent[key] === 'number'
              ? policy.serverPercent[key] : policy[key];
            var reported = value === serverPercent && policy.tokens ? policy.tokens[key] : null;
            var tokens = tokensLabel(policy.windowTokens, value, key, reported);
            // ISSUE-1198: every tier keeps its own stable 10..99 track.
            var max = SLIDER_MAX;
            var exact = typeof reported === 'number' ? reported
              : tokens ? exactTokensOf(policy.windowTokens, value, key) : null;
            var currentText = exact !== null ? groupedTokens(exact) + ' tokens' : '';
            // ISSUE-1198: the row reads the owner's exact sentence with the
            // live percent and token count inside it.
            var shownTokens = tokens || null;
            // ADR-0139 decision 5: while the model's own window is not known the
            // count is drawn on the default window and says so in one word.
            var onDefaultWindow = policy.windowKnown === false && shownTokens !== null;
            var valueText = value + '%' + (shownTokens
              ? ' (' + shownTokens + (onDefaultWindow ? ' ' + copies.windowDefault : '') + ')' : '');
            var tierTitle = copy.prefix + ' ' + value + '%'
              + (currentText ? ' (' + currentText + ')' : '') + copy.suffix;
            // The T3 row also names the host compaction point as an advisory,
            // never as a ceiling (ISSUE-1198).
            var hostTitle = key === 't3' && typeof policy.hostPointTokens === 'number'
              ? ' · Harness\' native compaction point: ' + groupedTokens(policy.hostPointTokens) + ' tokens'
              : '';
            var title = tierTitle + hostTitle;
            // ISSUE-1195: presentation only. The warning tracks the value on
            // screen and never changes what the slider writes or fires.
            var warning = value > WARNING_ABOVE
              ? (key === 't2' ? T2_WARNING : key === 't3' ? T3_WARNING : null)
              : null;
            return h('div', {
              key: key,
              style: { margin: '8px 0 0' }
            }, h('label', {
              style: { display: 'block', cursor: 'pointer' }
            }, h('div', {
              style: {
                display: 'flex',
                alignItems: 'baseline',
                flexWrap: 'wrap',
                gap: '8px'
              }
            }, h('span', {
              title: title,
              style: { color: 'var(--dsw-alias-label-secondary, GrayText)' }
            }, copy.prefix, storedMarker(policy.stored && policy.stored[key],
              policy.storedPercent && policy.storedPercent[key])), h('span', {
              title: title,
              style: { fontVariantNumeric: 'tabular-nums', fontWeight: 600 }
            }, valueText), h('span', {
              title: title,
              style: { color: 'var(--dsw-alias-label-secondary, GrayText)' }
            }, copy.suffix)), h('input', {
              type: 'range',
              min: String(SLIDER_MIN),
              // ISSUE-1198: every tier drags its own 10..99 track; no slider
              // cap follows another tier's line or the host point.
              max: String(SLIDER_MAX),
              step: '1',
              value: String(value),
              'aria-label': copy.prefix,
              disabled: inert,
              'aria-disabled': inert ? 'true' : undefined,
              onChange: function (event) { onSlider(key, event); },
              style: {
                width: '100%',
                margin: '4px 0 0',
                cursor: inert ? 'not-allowed' : 'pointer',
                opacity: inert ? '0.6' : '1',
                accentColor: 'var(--dsw-alias-label-primary, currentColor)'
              }
            })), h('div', {
              key: 'warning',
              role: 'note',
              // Stable across drag steps: only visibility and text change at
              // the warning line, never on every step above it.
              hidden: !warning,
              style: {
                margin: '4px 0 0',
                color: 'var(--dsw-alias-label-error, #b3261e)',
                fontSize: '11px',
                lineHeight: '1.4'
              }
            }, warning || ''));
          };
          var sliderRows = [sliderRow('t1', draft.t1)];
          if (policy.tiered) {
            sliderRows.push(sliderRow('t2', draft.t2));
            sliderRows.push(sliderRow('t3', draft.t3));
          }
          // ADR-0104 decision 5 (amended 2026-12-04): one visible next-fire
          // line, shown whenever the route supplies a numeric target — also
          // after a host compaction whose rebuild mark is already false. The
          // target is `rearmAt` verbatim; the client never adds the baseline
          // and the bar itself, and no target means no line.
          // ISSUE-1382: a stood-down tier 1 fires nothing, so the next-fire
          // line is not drawn. One row says the tier is stood down and names the
          // point the fold runs at instead; it is the same point the fold row
          // names, so the two rows cannot disagree.
          var stoodDownReason = policy.stoodDown === true;
          var nextFire = null;
          if (stoodDownReason) {
            var autoOff = policy.automaticTriggerOff === true;
            // ISSUE-1394: the row may name the compaction point only when a
            // fold is queued there; with the option off and the verdict down
            // there is no point to name, and the row says so instead.
            var foldOn = policy.foldArmed === true && policy.foldAtCompaction === true;
            var stoodText = autoOff ? copies.t1AutoOff
              : foldOn && typeof policy.foldAtTokens === 'number' && isFinite(policy.foldAtTokens)
                ? copies.t1StoodDown + ' (' + groupedTokens(policy.foldAtTokens) + ')'
                : foldOn ? copies.t1StoodDown : copies.t1StoodDownNoFold;
            nextFire = h('div', {
              key: 't1-stood-down',
              title: autoOff
                ? 'Automatic cremate is off, so no automatic pass and no fold run; the harness compacts on its own'
                : foldOn
                  ? 'The last T1 pass left the total above the post-pass line, so no automatic tier 1 runs. The fold runs at the harness\' native compaction point'
                  : 'The last T1 pass left the total above the post-pass line, so no automatic tier 1 runs and the queued fold has no point to run at; a reading below the bar lifts the hold',
              style: {
                margin: '10px 0 0',
                color: 'var(--dsw-alias-label-secondary, GrayText)',
                fontVariantNumeric: 'tabular-nums'
              }
            }, stoodText);
          }
          // ADR-0139 decision 5: while the model's own window is not known the
          // product stands aside for that step, so no next fire is drawn even
          // when a number for it arrives.
          if (!stoodDownReason && policy.windowKnown !== false
            && typeof policy.rearmAt === 'number' && isFinite(policy.rearmAt)) {
            // ISSUE-1393: ADR-0126 removed the host compaction point from the
            // target, so the only thing that caps it is the 70% stop line. The
            // old "— host point" label named a cap the target no longer has.
            var stopCapped = policy.rearmCapped === true;
            var reason = stopCapped ? ' — stop line' : '';
            var fireTitle = 'Tier 1 target: ' + groupedTokens(policy.rearmAt) + ' tokens';
            if (typeof policy.baselineTokens === 'number') {
              // ISSUE-1393: the number is the stored baseline, which a pending
              // pass is about to replace; the tooltip must not call it current.
              fireTitle += (policy.rebuildBaseline ? '; rebuilt baseline ' : '; stored baseline ')
                + groupedTokens(policy.baselineTokens) + ' tokens';
            }
            if (stopCapped) fireTitle += '; capped at the 70% stop line';
            nextFire = h('div', {
              key: 'next-fire',
              title: fireTitle,
              style: {
                margin: '10px 0 0',
                color: 'var(--dsw-alias-label-secondary, GrayText)',
                fontVariantNumeric: 'tabular-nums'
              }
            }, 'Next T1 fire: ' + groupedTokens(policy.rearmAt) + ' tokens' + reason);
          }
          // ADR-0129: one row that says the fold is due and the point it runs
          // at. The route names both: with the option on the fold runs at the
          // compaction point, with it off at the next T1 point. No fold due, no
          // row — the panel never predicts one.
          var foldRow = null;
          if (policy.foldArmed) {
            var foldCopy = copies.foldArmed;
            if (!policy.foldAtCompaction) foldCopy = copies.foldArmedNextT1;
            var foldText = typeof policy.foldAt === 'number' && isFinite(policy.foldAt)
              ? foldCopy + ' (' + groupedTokens(policy.foldAt) + ')' : foldCopy;
            var foldTitle = policy.foldAtCompaction
              ? 'The queued T2 fold runs at the harness\' native compaction point'
              : 'The queued T2 fold runs at the next T1 point, because the option is off';
            if (typeof policy.foldAt === 'number' && isFinite(policy.foldAt)) {
              foldTitle += ': ' + groupedTokens(policy.foldAt) + ' tokens';
            }
            foldRow = h('div', {
              key: 'fold-due',
              title: foldTitle,
              style: {
                margin: '6px 0 0',
                color: 'var(--dsw-alias-label-secondary, GrayText)',
                fontVariantNumeric: 'tabular-nums'
              }
            }, foldText);
          }
          settings = h('div', null,
            h('div', {
              key: 'divider',
              style: {
                height: '1px',
                margin: '8px 0 6px',
                background: 'var(--dsw-alias-border-l2, GrayText)',
                opacity: 0.6
              }
            }),
            h('div', {
              key: 'header',
              style: { fontWeight: 600, margin: '0 0 2px' }
            }, 'Session settings'),
            // ISSUE-1434: one short sentence beside the parent's numbers, so a
            // disabled control is never the only word about why it cannot move.
            inheritedSettings ? h('div', {
              key: 'inherited-note',
              role: 'note',
              style: {
                margin: '4px 0 6px',
                color: 'var(--dsw-alias-label-secondary, GrayText)'
              }
            }, 'Inherited from the parent session; these settings are read-only here.') : null,
            h('label', {
              key: 'auto',
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '12px',
                margin: '4px 0',
                cursor: inheritedSettings ? 'not-allowed' : 'pointer'
              }
            }, h('span', null, 'Auto cremate', storedMarker(policy.stored && policy.stored.auto)), h('input', {
              type: 'checkbox',
              checked: draft.enabled,
              'aria-label': 'Auto cremate',
              disabled: inheritedSettings,
              onChange: onToggleAuto,
              style: { margin: '0', cursor: inheritedSettings ? 'not-allowed' : 'pointer' }
            })),
            // ADR-0129: the option, with the owner's label verbatim. It is a
            // setting of the same record, so it sits with the switch, above the
            // bars it changes the behaviour of.
            h('label', {
              key: 'stop-near',
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '12px',
                margin: '4px 0',
                cursor: inheritedSettings ? 'not-allowed' : 'pointer'
              }
            }, h('span', null, copies.option,
              storedMarker(policy.stored && policy.stored.stopNear)), h('input', {
              type: 'checkbox',
              checked: draft.stopNear === true,
              'aria-label': copies.option,
              disabled: inheritedSettings,
              onChange: onToggleStopNear,
              style: { margin: '0', cursor: inheritedSettings ? 'not-allowed' : 'pointer' }
            })),
            // ISSUE-1377: a stored bar above the context window is shown as it is
            // and named as what it means. It is never clamped into the window, so
            // the number a person saved is the number they read back.
            h('div', { key: 'sliders' }, sliderRows),
            (typeof policy.t1BarTokens === 'number' && isFinite(policy.t1BarTokens)
              && typeof policy.windowTokens === 'number' && isFinite(policy.windowTokens)
              && policy.t1BarTokens > policy.windowTokens) ? h('div', {
              key: 'bar-above-window',
              role: 'note',
              style: {
                margin: '8px 0 0',
                color: 'var(--dsw-alias-label-error, #b3261e)',
                fontVariantNumeric: 'tabular-nums'
              }
            }, copies.barAboveWindow + ' (' + groupedTokens(policy.t1BarTokens) + ' > window '
              + groupedTokens(policy.windowTokens) + ')') : null,
            // ISSUE-1379 / S-4: a setting that no longer fit the window was reset
            // to its default, alone. The route keeps the words until the first
            // open after the reset, so this is the lane they land in.
            Array.isArray(policy.resets) && policy.resets.length > 0 ? h('div', {
              key: 'settings-reset',
              role: 'status',
              style: {
                margin: '8px 0 0',
                color: 'var(--dsw-alias-label-secondary, GrayText)'
              }
            }, policy.resets.join(' ')) : null,
            nextFire,
            foldRow,
            saveError ? h('div', {
              key: 'save-error',
              role: 'alert',
              style: { margin: '8px 0 0', color: 'var(--dsw-alias-label-error, #b3261e)' }
            }, saveError) : null,
            defaultsWork && defaultsWork.note ? h('div', {
              key: 'defaults-note',
              role: 'status',
              // A copy or a reset that worked is a plain sentence; a refused
              // one already reads "Not saved..." or "Not reset..." (ISSUE-1201,
              // ISSUE-1260).
              style: {
                margin: '8px 0 0',
                color: /^Not (?:saved|reset)/.test(String(defaultsWork.note))
                  ? 'var(--dsw-alias-label-error, #b3261e)'
                  : 'var(--dsw-alias-label-secondary, GrayText)'
              }
            }, defaultsWork.note) : null,
            // ADR-0122: the two manual items, above the settings items, so the
            // tier bars a person tunes and the items that run a tier sit in one
            // popover. Each is disabled while its own command runs.
            h('div', {
              key: 'manual',
              style: {
                display: 'flex',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '8px',
                marginTop: '10px'
              }
            }, h('button', {
              type: 'button',
              onClick: onCremateT1,
              disabled: !!(manualWork && manualWork.busy),
              title: 'Run one table pass now, the same pass /cremate runs',
              style: {
                padding: '2px 8px',
                borderRadius: '6px',
                border: '1px solid var(--dsw-alias-border-l2, GrayText)',
                background: 'transparent',
                color: 'var(--dsw-alias-label-secondary, GrayText)',
                cursor: manualWork && manualWork.busy ? 'default' : 'pointer',
                font: 'inherit',
                fontSize: '11px'
              }
            }, 'T1 cremate now'), h('button', {
              type: 'button',
              onClick: onCremateT2,
              disabled: !!(manualWork && manualWork.busy),
              title: 'Fold the early history now, the same fold the host compaction point runs',
              style: {
                padding: '2px 8px',
                borderRadius: '6px',
                border: '1px solid var(--dsw-alias-border-l2, GrayText)',
                background: 'transparent',
                color: 'var(--dsw-alias-label-secondary, GrayText)',
                cursor: manualWork && manualWork.busy ? 'default' : 'pointer',
                font: 'inherit',
                fontSize: '11px'
              }
            }, 'T2 cremate now')),
            manualWork && manualWork.note ? h('div', {
              key: 'manual-note',
              role: 'status',
              style: {
                margin: '8px 0 0',
                color: /did not run|cannot run|lost its link/.test(String(manualWork.note))
                  ? 'var(--dsw-alias-label-error, #b3261e)'
                  : 'var(--dsw-alias-label-secondary, GrayText)'
              }
            }, manualWork.note) : null,
            h('div', {
              key: 'actions',
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '8px',
                marginTop: '10px'
              }
            }, h('button', {
              type: 'button',
              onClick: onSaveAsDefault,
              // ISSUE-1274: a reset only waiting in its window holds no write, so
              // the save item stays clickable: a save made now is the newer
              // action and drops that reset.
              disabled: !!(defaultsWork && defaultsWork.busy && !defaultsResetQueued),
              title: 'Store the values shown here as the values a session with no saved settings starts from',
              style: {
                padding: '2px 8px',
                borderRadius: '6px',
                border: '1px solid var(--dsw-alias-border-l2, GrayText)',
                background: 'transparent',
                color: 'var(--dsw-alias-label-secondary, GrayText)',
                cursor: defaultsWork && defaultsWork.busy && !defaultsResetQueued
                  ? 'default' : 'pointer',
                font: 'inherit',
                fontSize: '11px',
                textAlign: 'left'
              }
            }, 'Save current settings as all sessions default'), h('button', {
              type: 'button',
              onClick: onReset,
              // ISSUE-1434: Reset writes this session's own file, which no
              // boundary reads while the parent's settings are in force.
              disabled: inheritedSettings,
              style: {
                padding: '2px 8px',
                borderRadius: '6px',
                border: '1px solid var(--dsw-alias-border-l2, GrayText)',
                background: 'transparent',
                color: 'var(--dsw-alias-label-tertiary, GrayText)',
                cursor: inheritedSettings ? 'not-allowed' : 'pointer',
                opacity: inheritedSettings ? '0.6' : '1',
                font: 'inherit',
                fontSize: '11px'
              }
            }, 'Reset')));
        }
        var popover = h('div', {
          ref: popoverRef,
          role: 'dialog',
          'aria-label': 'CREMATOR session',
          style: {
            position: 'fixed',
            left: (position ? position.left : 0) + 'px',
            bottom: (position ? position.bottom : 0) + 'px',
            zIndex: '2147483000',
            width: POPOVER_WIDTH + 'px',
            maxWidth: 'calc(100vw - 16px)',
            boxSizing: 'border-box',
            padding: '8px 10px',
            borderRadius: 'var(--dsw-radius-xl, 10px)',
            border: '1px solid var(--dsw-alias-border-l2, GrayText)',
            background: 'var(--dsw-alias-bg-layer-2, Canvas)',
            color: 'var(--dsw-alias-label-primary, CanvasText)',
            boxShadow: '0 6px 24px rgba(0, 0, 0, 0.25)',
            font: 'inherit',
            fontSize: '12px',
            lineHeight: '1.4'
          }
        }, row, settings);
        var shown = popover;
        try {
          if (ReactDOM && typeof ReactDOM.createPortal === 'function' && typeof document !== 'undefined') {
            shown = ReactDOM.createPortal(popover, document.body);
          }
        } catch (ignored) {
          shown = popover;
        }
        return h('span', {
          style: {
            order: 2,
            position: 'relative',
            display: 'inline-flex',
            alignItems: 'center',
            height: '20px',
            marginLeft: '2px'
          }
        }, h('button', {
          type: 'button',
          ref: buttonRef,
          'aria-haspopup': 'dialog',
          'aria-expanded': open ? 'true' : 'false',
          'aria-label': 'Bytes freed by CREMATOR this session',
          title: 'Context freed by CREMATOR this session',
          onClick: onClick,
          onMouseEnter: function () { setHovered(true); },
          onMouseLeave: function () { setHovered(false); },
          onFocus: function () { setFocused(true); },
          onBlur: function () { setFocused(false); },
          style: buttonStyle
        }, h('svg', {
          width: '16',
          height: '16',
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '1.4',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          focusable: 'false'
        }, h('path', {
          d: 'M8 14c2.6 0 4.4-1.8 4.4-4.1 0-2-1.2-3.4-2.2-4.6-.5-.7-.9-1.4-1-2.2-1.7.9-2.8 2.3-2.8 3.8 0 .7.2 1.3.6 1.8-1.3-.2-2-1.3-2-2.5C3.7 7.8 3.1 9 3.1 10.3 3.1 12.6 5.2 14 8 14Z'
        }))), open && position ? shown : null);
      } catch (error) {
        return null;
      }
    }

    // ISSUE-1201 / ADR-0114: the row's configuration page. One field per
    // setting the popover exposes, with the popover's own sentences, whole
    // percents 10..99 in steps of one, and the percent unit. Every field writes
    // the row's volatile `sessionDefaults`, so a save shows here and in every
    // session that has no saved settings of its own, without a restart. A
    // field that is cleared stops being a default at all.
    function SessionDefaultsPage(props) {
      // Hooks stay unconditional: the page can render before the Host hands
      // over a form.
      var workState = React.useState(null);
      var work = workState[0];
      var setWork = workState[1];
      // ISSUE-1259: the effective values, read once per open from the route
      // that resolves them with the popover's own chain. `null` is "not
      // answered yet"; `{ failed: true }` is a read that did not answer, and the
      // page then names that instead of presenting the stored row as the value.
      var defaultsState = React.useState(null);
      var defaultsRead = defaultsState[0];
      var setDefaultsRead = defaultsState[1];
      // ISSUE-1264: one read of the values a session with no saved settings
      // starts from, which the page can repeat. `authoritative` marks a read the
      // page took because a defaults write landed: that answer is the record's
      // own state, so the fields it names are what the rows show. The read on
      // open is not marked: there the row the host handed over is the write
      // target and the answer fills the gaps and the "not set" markers
      // (ISSUE-1259).
      var readSeq = React.useRef(0);
      // ISSUE-1264: the page's own reset can hang with nothing to settle it. This
      // counts the attempts, so a late timer from one attempt cannot speak over a
      // newer attempt or over the answer that already ended it.
      var resetAttempt = React.useRef(0);
      // ISSUE-1414: the per-model record's controls moved here from the
      // popover. The record, the host's model list, the chosen model and the
      // save note are the page's own state; the read below repaints them from
      // the same answer that draws the defaults.
      var modelRecordState = React.useState(null);
      var modelRecord = modelRecordState[0];
      var setModelRecord = modelRecordState[1];
      var modelKeysState = React.useState([]);
      var modelKeys = modelKeysState[0];
      var setModelKeys = modelKeysState[1];
      var modelSelectedState = React.useState('');
      var modelSelected = modelSelectedState[0];
      var setModelSelected = modelSelectedState[1];
      var modelNoteState = React.useState('');
      var modelNote = modelNoteState[0];
      var setModelNote = modelNoteState[1];
      var modelTimer = React.useRef(0);
      var modelNewest = React.useRef(null);
      React.useEffect(function () {
        return function () {
          if (!modelTimer.current) return;
          try { clearTimeout(modelTimer.current); } catch (ignored) { /* shut */ }
          modelTimer.current = 0;
        };
      }, []);
      function readDefaults(authoritative) {
        var seq = readSeq.current + 1;
        readSeq.current = seq;
        var stop = function () {
          if (readSeq.current === seq) readSeq.current += 1;
        };
        if (typeof fetch !== 'function') return stop;
        try {
          fetch(DEFAULTS_ROUTE, { headers: { accept: 'application/json' }, cache: 'no-store' })
            .then(function (response) {
              return response && response.ok ? response.json() : null;
            })
            .then(function (payload) {
              if (readSeq.current !== seq) return;
              var served = readDefaultsPayload(payload);
              setDefaultsRead(served
                ? { values: served, authoritative: authoritative === true }
                : { failed: true });
              if (served) {
                setModelRecord(served.modelSettings);
                setModelKeys(served.modelKeys);
              }
            }, function () {
              if (readSeq.current === seq) setDefaultsRead({ failed: true });
            });
        } catch (error) {
          setDefaultsRead({ failed: true });
        }
        return stop;
      }
      React.useEffect(function () {
        var wanted = true;
        try { wanted = !props || props.view !== 'summary'; } catch (ignored) { wanted = true; }
        if (!wanted) return undefined;
        return readDefaults(false);
      }, []);
      // After the same wait the popover uses, the page names its own open request
      // in the popover's own words instead of leaving "Resetting the saved
      // defaults…" as the last thing it said.
      function armResetWatchdog(attempt) {
        try {
          window.setTimeout(function () {
            if (resetAttempt.current !== attempt) return;
            setWork({
              note: 'Still waiting on the all-sessions default: the CREMATOR host has not'
                + ' answered, so this write is still in flight and nothing else can be'
                + ' written. A late answer still reports itself.'
            });
          }, DEFAULTS_SETTLE_MS);
        } catch (error) { /* a timer that cannot arm leaves the note as it was */ }
      }
      // One answer ends the attempt, so the watchdog and every note it set go with
      // it, and this answer's own note is the only one left standing. A late
      // answer from an abandoned attempt cannot speak over a newer one
      // (ISSUE-1264): the same attempt comparison the watchdog uses gates it.
      function settleReset(attempt, note) {
        if (attempt !== undefined && resetAttempt.current !== attempt) return;
        if (attempt !== undefined) resetAttempt.current = attempt + 1;
        setWork({ note: note });
      }
      try {
        var copies = TIER_COPY[menuLanguage()];
        var view = props ? props.view : 'page';
        var form = props ? props.form : null;
        var state = form ? form.state : null;
        var status = state ? state.status : 'unavailable';
        var stored = {};
        var nodeRefused = false;
        try {
          var value = state ? state.value : null;
          var section = value ? value.sessionDefaults : null;
          // A hand edit can leave a number or a string where the set of fields
          // belongs. The reader drops it, so the page says why every field
          // reads "not set" and offers the one write that clears it.
          if (section !== undefined && section !== null
            && (typeof section !== 'object' || Array.isArray(section))) {
            nodeRefused = true;
          } else if (section && typeof section === 'object') {
            stored = section;
          }
        } catch (ignored) { stored = {}; }

        // The route's answer, or null until it arrives.
        var served = defaultsRead && defaultsRead.values ? defaultsRead.values : null;
        var servedFailed = !!(defaultsRead && defaultsRead.failed);
        // ISSUE-1381: the read reset every stored field it could not use before
        // it answered, so the page draws the reset answer, not the stale row the
        // host handed over. Only an invalid field was touched.
        var resetNow = !!(served && Array.isArray(served.resets) && served.resets.length > 0);
        var resetNote = resetNow ? served.resets.join(' ') : '';
        if (resetNow) nodeRefused = false;
        // ISSUE-1264 / ADR-0114 decision 6: an answer taken because a defaults
        // write landed is the record's own state, so it is the one shown. The
        // row the page was handed is then a copy that the host may repaint
        // whenever it likes — an open page must not wait for that, or a reset
        // leaves every row and the switch drawing the values it just removed.
        if (served && served.saved && defaultsRead && defaultsRead.authoritative === true) {
          stored = served.saved;
          nodeRefused = false;
        }
        // The switch gets the same treatment as a percent row: a hand edit that
        // is not a boolean is named, and one click replaces it with a boolean.
        var enabledHeld = stored.enabled;
        var enabledHas = enabledHeld !== undefined && enabledHeld !== null;
        var enabledValid = typeof enabledHeld === 'boolean';
        // ISSUE-1259: the switch shows the value a session with no saved
        // settings starts from. A stored boolean is that value — the row is the
        // defaults layer — and with nothing stored the route's own resolution
        // names the shipped one, rather than this page reading "off" for a
        // session that starts on.
        var enabledReset = resetNow && enabledHas && !enabledValid;
        var enabledChecked = enabledValid ? enabledHeld
          : enabledReset ? served.enabled
            : enabledHas ? false : served ? served.enabled : false;

        // ADR-0129: the option as a default, treated exactly like the Auto
        // cremate switch above: a stored boolean is the default, a stored
        // non-boolean is named, and with nothing stored the route's own
        // resolution names the shipped answer (on).
        var stopNearHeld = stored.stopAutoTriggerNearCompaction;
        var stopNearHas = stopNearHeld !== undefined && stopNearHeld !== null;
        var stopNearValid = typeof stopNearHeld === 'boolean';
        var stopNearReset = resetNow && stopNearHas && !stopNearValid;
        var stopNearChecked = stopNearValid ? stopNearHeld
          : stopNearReset ? served.stopNear
            : stopNearHas ? false : served ? served.stopNear : false;

        function write(ops) {
          try {
            if (!form || typeof form.mutate !== 'function') {
              setWork({ note: 'Not saved: the host offers no write here.' });
              return;
            }
            // ISSUE-1274: the newest action wins. A value saved here drops a
            // reset still waiting in its 150 ms window, so the reset never runs
            // and this save is not cleared by it.
            cancelQueuedDefaultsReset();
            setWork({ note: '' });
            var revision = state && typeof state.revision === 'number' ? state.revision : undefined;
            form.mutate(ops, revision).then(function (accepted) {
              // ISSUE-1264: a field this page writes itself is the newer state,
              // so the row the host repaints governs again.
              if (accepted) {
                setDefaultsRead(function (current) {
                  return current && current.authoritative === true
                    ? { values: current.values } : current;
                });
              }
              setWork({ note: accepted ? 'Saved.' : 'Not saved: the host refused this value.' });
            }, function (error) {
              setWork({
                note: 'Not saved: '
                  + (error && error.message ? error.message : 'the host did not answer')
              });
            });
          } catch (error) {
            setWork({ note: 'Not saved.' });
          }
        }

        function onToggle() {
          write([{
            op: 'set',
            path: ['sessionDefaults', 'enabled'],
            // ISSUE-1259: a click writes the opposite of what is on screen,
            // including the value a session with no saved settings starts from,
            // which the stored row alone cannot express.
            value: !enabledChecked
          }]);
        }

        // ADR-0129: the option's default, written the same way.
        function onToggleStopNear() {
          write([{
            op: 'set',
            path: ['sessionDefaults', 'stopAutoTriggerNearCompaction'],
            value: !stopNearChecked
          }]);
        }

        function onPercent(key, event) {
          var next = Number(event && event.target ? event.target.value : NaN);
          if (!isFinite(next)) return;
          write([{
            op: 'set',
            path: ['sessionDefaults', key],
            value: Math.min(SLIDER_MAX, Math.max(SLIDER_MIN, Math.round(next)))
          }]);
        }

        function onClear(key) {
          write([{ op: 'unset', path: ['sessionDefaults', key] }]);
        }

        // ISSUE-1414: the page's own per-model write, the same request the
        // popover's block used to send: one debounced PUT of the whole record
        // to the policy route, now with no session in it, because the record
        // is one per config row and this page names no session. The storage,
        // the validation and the 150 ms window are the popover's own; the
        // answer is the sessionless view, so the fields repaint what the
        // write left.
        function saveModelRecord(next) {
          modelNewest.current = next;
          setModelRecord(next);
          setModelNote('');
          if (modelTimer.current) {
            try { clearTimeout(modelTimer.current); } catch (ignored) { /* replaced */ }
          }
          modelTimer.current = window.setTimeout(function () {
            modelTimer.current = 0;
            if (typeof fetch !== 'function') return;
            fetch(DEFAULTS_WRITE_ROUTE, {
              method: 'PUT',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              cache: 'no-store',
              body: JSON.stringify({ modelSettings: modelNewest.current })
            }).then(function (response) {
              return response.json().then(function (answer) {
                return { ok: response.ok, answer: answer };
              }, function () { return { ok: response.ok, answer: null }; });
            }).then(function (result) {
              if (!result.ok) {
                var text = result.answer && typeof result.answer.error === 'string'
                  ? result.answer.error : 'the host refused the record';
                setModelNote('Not saved: ' + text);
                return;
              }
              var nextServed = result.answer ? readDefaultsPayload(result.answer) : null;
              if (nextServed) {
                setDefaultsRead({ values: nextServed, authoritative: true });
                setModelRecord(nextServed.modelSettings);
                setModelKeys(nextServed.modelKeys);
              }
              setModelNote('Saved');
            }).catch(function (error) {
              setModelNote('Not saved: '
                + String(error && error.message ? error.message : error));
            });
          }, SAVE_DEBOUNCE_MS);
        }

        // ISSUE-1260 / ADR-0114 decision 6: the one action that clears the saved
        // defaults whole, and the repair for a stored value no field can show. It
        // is the route's own write — the same request the popover's item sends —
        // so both surfaces clear the same record the same way, and the answer is
        // the sessionless view this page draws its values from, so the fields
        // repaint the row config's numbers instead of keeping the old ones.
        // ISSUE-1264: the answer alone repaints them. The row still updates
        // through the host's settings mirror, but that repaint has no timing
        // promise, and a page that waited for it kept the old percents, no "not
        // set" marker and the old switch position under a note that said the
        // record was reset.
        function onResetDefaults() {
          try {
            if (typeof fetch !== 'function') {
              setWork({ note: 'Not reset: this page cannot call the CREMATOR endpoint.' });
              return;
            }
            // ISSUE-1269 (owner ruling 2026-12-07: "just also queue reset to take
            // effect after 150 ms"): the reset no longer runs at the click. It
            // waits the same 150 ms a defaults drag waits, so a drag made just
            // before the click is sent inside that window and lands before the
            // reset starts. The item says it is waiting, and a second click inside
            // the window starts no second reset.
            if (defaultsResetQueued) {
              setWork({ note: DEFAULTS_RESET_WAIT });
              return;
            }
            // ISSUE-1264: the gate is read here and taken when the window ends, so
            // a drag made just before this click is sent inside the window.
            if (defaultsWriteOpen) {
              refuseResetWhileTheWriteIsOpen();
              return;
            }
            if (!queueDefaultsReset(sendReset)) {
              setWork({ note: DEFAULTS_RESET_WAIT });
              return;
            }
            setWork({ note: DEFAULTS_RESET_WAIT });
            // ISSUE-1274: a save made inside the window drops this reset, so the
            // page stops saying it is waiting and holds no gate afterwards.
            whenDefaultsResetIsCancelled(function () {
              setWork({ note: '' });
            });
          } catch (error) {
            setWork({ note: 'Not reset.' });
          }
        }

        // ISSUE-1264: one defaults write at a time across both surfaces. The
        // popover's save item writes this same record, so a click here while that
        // request is open is refused in plain words, and this page reads the
        // record again when the write it waited for lands.
        function refuseResetWhileTheWriteIsOpen() {
          setWork({
            note: 'Not reset: another defaults write is still in flight.'
              + ' This page shows its result when it lands.'
          });
          whenDefaultsWriteEnds(function (ending) {
            // ISSUE-1264: the write this page waited for is over, so the page
            // shows that write's own outcome. One that landed changed the record:
            // the page reads it again and draws what it left, with no note left
            // over. One that failed or was refused is named here in plain words,
            // and this item stays ready for a new reset.
            if (ending && ending.landed === true) {
              setWork({ note: '' });
              readDefaults(true);
              return;
            }
            setWork({
              note: 'Not reset: the defaults write this page waited for did not'
                + ' land.' + (ending && ending.note ? ' ' + ending.note : '')
            });
          });
        }

        // ISSUE-1269: the page's own reset write, 150 ms after the click.
        // ISSUE-1274: a save made inside the window cancels this reset before it
        // runs, so the gate is free here by construction.
        function sendReset() {
          var attempt = resetAttempt.current + 1;
          try {
            if (!beginDefaultsWrite()) return;
            resetAttempt.current = attempt;
            setWork({ note: 'Resetting the saved defaults…' });
            armResetWatchdog(attempt);
            fetch(DEFAULTS_WRITE_ROUTE, {
              method: 'PUT',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              cache: 'no-store',
              body: JSON.stringify({ resetDefaults: true })
            }).then(function (response) {
              if (response && response.ok) {
                return response.json().then(function (payload) {
                  endDefaultsWrite({ landed: true });
                  var next = readDefaultsPayload(payload);
                  // The answer is the record's own state: it becomes what the
                  // rows and the switch draw (see the draw above), so the page
                  // does not wait for the host to repaint the row it was handed.
                  if (next) setDefaultsRead({ values: next, authoritative: true });
                  settleReset(attempt,
                    'Reset to default: a session with no saved settings starts from'
                      + " this profile's own settings again.");
                }, function () {
                  endDefaultsWrite({ landed: true });
                  settleReset(attempt,
                    'Reset sent, but the answer from the CREMATOR endpoint could not be read.');
                });
              }
              // ISSUE-1269: the gate ends here, inside the handlers, carrying the
              // sentence the route supplies. Ending it before the body is read
              // freed it with no words, so a popover that waited on this reset
              // said "did not land" and nothing after it.
              var refusal = 'Not reset: the host refused this write.';
              // The route answers a refusal with `{ error }`; name it, never guess.
              if (response && typeof response.json === 'function') {
                return response.json().then(function (payload) {
                  var reason = payload && typeof payload.error === 'string' ? payload.error : '';
                  var note = reason === '' ? refusal : 'Not reset: ' + reason;
                  endDefaultsWrite({ landed: false, note: note });
                  settleReset(attempt, note);
                }, function () {
                  endDefaultsWrite({ landed: false, note: refusal });
                  settleReset(attempt, refusal);
                });
              }
              endDefaultsWrite({ landed: false, note: refusal });
              settleReset(attempt, refusal);
              return undefined;
            }, function () {
              endDefaultsWrite({
                landed: false,
                note: 'Could not confirm the reset: the CREMATOR endpoint did not answer.'
              });
              // A request that never answered may or may not have been written.
              settleReset(attempt,
                'Could not confirm the reset: the CREMATOR endpoint did not answer.');
            });
          } catch (error) {
            endDefaultsWrite({ landed: false, note: 'Not reset.' });
            settleReset(attempt, 'Not reset.');
          }
        }

        if (view === 'summary') {
          return 'The values a session with no saved settings starts from.';
        }

        var rows = [];
        // A stored percent is a default only when it is a whole percent inside
        // the sliders' band. A hand edit can leave anything here, so the page
        // shows the refused value and a control that can replace it, instead of
        // hiding it (ISSUE-1201).
        function wholePercentInBand(value) {
          return typeof value === 'number' && isFinite(value)
            && Math.floor(value) === value && value >= SLIDER_MIN && value <= SLIDER_MAX;
        }
        // One factory per row: the handlers close over this row's own key, so a
        // drag writes the field it moved and never the last row's field.
        function percentRow(key, short, copy, fallback) {
          var held = stored[key];
          var has = held !== undefined && held !== null;
          var valid = wholePercentInBand(held);
          // ISSUE-1259: with nothing stored, the route's resolved percent is
          // the value a session starts from. `null` means the route could not
          // name it (T1 without a window), so the row keeps its own display and
          // says so instead of showing a number no session would run at.
          var resolved = served && typeof served[short] === 'number' ? served[short] : null;
          var shown = valid ? held : resolved !== null ? resolved : fallback;
          // A refused field this read reset is no longer a stored value: the
          // route removed it, so the row draws the resolved default like an
          // unset field (ISSUE-1381).
          var cleared = resetNow && has && !valid;
          // ISSUE-1274: the sentence names the count at the bar it shows, the way
          // the popover's row does (ISSUE-1198). A value the record refuses is
          // no bar, so it keeps the percent alone.
          var reported = served && served.tokens && shown === resolved
            ? served.tokens[short] : null;
          var shownTokens = !has || valid || cleared
            ? tokensLabel(served ? served.windowTokens : null, shown, short, reported) : '';
          var unsetText = served && resolved === null
            ? 'not set: effective value unknown here' : 'not set';
          return h('div', { key: key, style: { margin: '10px 0 0' } },
            h('div', {
              style: { display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: '8px' }
            },
            h('span', {
              style: { color: 'var(--dsw-alias-label-secondary, GrayText)' }
            }, copy.prefix),
            h('span', {
              style: { fontVariantNumeric: 'tabular-nums', fontWeight: 600 }
            }, (has && !valid && !cleared ? String(held) + '%' : String(shown) + '%'
              + (shownTokens ? ' (' + shownTokens + ')' : ''))),
            h('span', {
              style: { color: 'var(--dsw-alias-label-secondary, GrayText)' }
            }, copy.suffix),
            !has || cleared ? h('span', {
              key: 'unset',
              style: { fontSize: '10px', opacity: '0.7' }
            }, !has ? unsetText : 'not set') : valid ? null : h('span', {
              key: 'refused',
              style: { fontSize: '10px', color: 'var(--dsw-alias-label-error, #b3261e)' }
            }, 'not a default: whole percents ' + SLIDER_MIN + ' to ' + SLIDER_MAX
              + ', step 1 - move the slider or clear it'),
            has && !cleared ? h('button', {
              key: 'clear',
              type: 'button',
              onClick: function () { onClear(key); },
              title: 'Clear this default',
              style: {
                padding: '0',
                border: 'none',
                background: 'transparent',
                color: 'var(--dsw-alias-label-tertiary, GrayText)',
                cursor: 'pointer',
                font: 'inherit',
                fontSize: '10px',
                textDecoration: 'underline'
              }
            }, 'clear') : null),
            h('input', {
              type: 'range',
              min: String(SLIDER_MIN),
              max: String(SLIDER_MAX),
              step: '1',
              value: shown,
              'aria-label': copy.prefix,
              onChange: function (event) { onPercent(key, event); },
              style: { width: '100%', margin: '4px 0 0', cursor: 'pointer' }
            }));
        }
        var tiers = [
          ['t1Percent', 't1', 25],
          ['t2Percent', 't2', 40],
          ['t3Percent', 't3', 40]
        ];
        for (var at = 0; at < tiers.length; at += 1) {
          rows.push(percentRow(tiers[at][0], tiers[at][1],
            copies[tiers[at][1]], tiers[at][2]));
        }

        // ISSUE-1375 / ADR-0140, moved here from the popover (ISSUE-1414): the
        // per-model controls, drawing the record the sessionless read carried
        // and writing it back through the same debounced PUT the popover used.
        var modelChildren = modelSettingsRows({
          record: modelRecord,
          keys: modelKeys,
          selected: modelSelected,
          onSelect: setModelSelected,
          onSave: saveModelRecord,
          note: modelNote,
          windowTokens: served ? served.windowTokens : null
        });
        var modelRecordView = h('div', { key: 'model-settings', style: { margin: '14px 0 0' } },
          modelChildren);
        var statusText = work && work.note ? work.note : resetNote;
        var statusLine = statusText
          ? h('div', {
            role: 'status',
            style: {
              margin: '10px 0 0',
              color: /^Not (?:saved|reset)/.test(String(statusText))
                ? 'var(--dsw-alias-label-error, #b3261e)'
                : 'var(--dsw-alias-label-secondary, GrayText)'
            }
          }, statusText)
          : null;

        if (status === 'loading') {
          return h('div', null, 'Loading the saved defaults...');
        }
        if (status === 'unavailable') {
          return h('div', null,
            'This profile does not expose the CREMATOR row settings to this page.');
        }
        // ISSUE-1260: the sentence stays — it says why every field reads "not
        // set" — but the repair is the one reset control below, which clears a
        // well-formed record and this one alike. Its own link is gone: one way to
        // clear the record, not two.
        var nodeHint = nodeRefused ? h('div', {
          key: 'node-refused',
          style: { margin: '10px 0 0', color: 'var(--dsw-alias-label-error, #b3261e)' }
        }, 'The stored all-sessions default is not a set of fields, so every field below'
          + ' reads "not set". "Reset to default" below replaces it.') : null;
        // The switch gets the same treatment as a percent row: a hand edit that
        // is not a boolean is named, and one click replaces it with a boolean.
        var enabledHint = enabledHas && !enabledValid && !enabledReset
          ? h('span', {
            key: 'enabled-refused',
            style: { fontSize: '10px', color: 'var(--dsw-alias-label-error, #b3261e)' }
          }, 'not a default: true or false - tick or clear it')
          : null;
        // ISSUE-1259: "not set" says the row holds no value of its own, so the
        // operator is looking at what a new session starts from, not at a
        // choice they made. Until the route answers, the row says which it is.
        var enabledUnset = !enabledHas || enabledReset
          ? h('span', {
            key: 'enabled-unset',
            style: { marginLeft: '6px', fontSize: '10px', opacity: '0.7' }
          }, served ? 'not set'
            : servedFailed ? 'not set: effective value unreadable here'
              : 'not set: reading the effective value')
          : null;
        var enabledClear = enabledHas && !enabledReset
          ? h('button', {
            key: 'enabled-clear',
            type: 'button',
            onClick: function () { write([{ op: 'unset', path: ['sessionDefaults', 'enabled'] }]); },
            title: 'Clear the Auto cremate default',
            style: {
              padding: '0',
              border: 'none',
              background: 'transparent',
              color: 'var(--dsw-alias-label-tertiary, GrayText)',
              cursor: 'pointer',
              font: 'inherit',
              fontSize: '10px',
              textDecoration: 'underline'
            }
          }, 'clear')
          : null;
        // ADR-0129: the option's default gets the same three marks the switch
        // has — refused, not set, clear — so a hand edit cannot hide.
        var stopNearHint = stopNearHas && !stopNearValid && !stopNearReset
          ? h('span', {
            key: 'stop-near-refused',
            style: { fontSize: '10px', color: 'var(--dsw-alias-label-error, #b3261e)' }
          }, 'not a default: true or false - tick or clear it')
          : null;
        var stopNearUnset = !stopNearHas || stopNearReset
          ? h('span', {
            key: 'stop-near-unset',
            style: { marginLeft: '6px', fontSize: '10px', opacity: '0.7' }
          }, served ? 'not set'
            : servedFailed ? 'not set: effective value unreadable here'
              : 'not set: reading the effective value')
          : null;
        var stopNearClear = stopNearHas && !stopNearReset
          ? h('button', {
            key: 'stop-near-clear',
            type: 'button',
            onClick: function () {
              write([{ op: 'unset', path: ['sessionDefaults', 'stopAutoTriggerNearCompaction'] }]);
            },
            title: 'Clear the stop auto trigger if nearing compaction default',
            style: {
              padding: '0',
              border: 'none',
              background: 'transparent',
              color: 'var(--dsw-alias-label-tertiary, GrayText)',
              cursor: 'pointer',
              font: 'inherit',
              fontSize: '10px',
              textDecoration: 'underline'
            }
          }, 'clear')
          : null;
        return h('div', { style: { fontSize: '12px', lineHeight: '1.5' } },
          h('div', {
            key: 'hint',
            style: { color: 'var(--dsw-alias-label-secondary, GrayText)' }
          }, 'A session with no saved settings of its own starts from these values. '
            + 'A setting the session saved keeps its own value.'),
          nodeHint,
          h('label', {
            key: 'auto',
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
              margin: '14px 0 0',
              cursor: 'pointer'
            }
          }, h('span', null, 'Auto cremate', enabledUnset, enabledHint, enabledClear), h('input', {
            type: 'checkbox',
            checked: enabledChecked,
            'aria-label': 'Auto cremate',
            onChange: onToggle,
            style: { margin: '0', cursor: 'pointer' }
          })),
          h('label', {
            key: 'stop-near',
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
              margin: '8px 0 0',
              cursor: 'pointer'
            }
          }, h('span', null, copies.option, stopNearUnset, stopNearHint, stopNearClear),
          h('input', {
            type: 'checkbox',
            checked: stopNearChecked,
            'aria-label': copies.option,
            onChange: onToggleStopNear,
            style: { margin: '0', cursor: 'pointer' }
          })),
          h('div', { key: 'sliders' }, rows),
          // ISSUE-1375 / ADR-0140, edited here since ISSUE-1414: this page is
          // the only surface that draws the per-model record; the popover no
          // longer carries it.
          modelRecordView,
          // ISSUE-1260 / ADR-0114 decision 6: the page's own clear of the whole
          // record. One click, no dialog, and it is the same route write the
          // popover's item sends.
          h('div', { key: 'reset-default', style: { margin: '14px 0 0' } }, h('button', {
            type: 'button',
            onClick: onResetDefaults,
            title: 'Clear the saved all-sessions default, so a session with no saved'
              + " settings starts from the profile's own settings again",
            style: {
              padding: '2px 8px',
              borderRadius: '6px',
              border: '1px solid var(--dsw-alias-border-l2, GrayText)',
              background: 'transparent',
              color: 'var(--dsw-alias-label-secondary, GrayText)',
              cursor: 'pointer',
              font: 'inherit',
              fontSize: '11px'
            }
          }, 'Reset to default')),
          servedFailed ? h('div', {
            key: 'defaults-unreadable',
            style: { margin: '10px 0 0', color: 'var(--dsw-alias-label-error, #b3261e)' }
          }, 'The effective values could not be read here, so each field shows the'
            + ' stored default.') : null,
          statusLine);
      } catch (error) {
        warnOnce(error);
        return null;
      }
    }

    // ISSUE-1449: a tier-1 rebuild appends a copy of every survivor after the
    // shadowed boundary, and the chat transcript draws every append-origin
    // event as a new message. The writer marks each copy; this Definition
    // claims a marked event exclusively on the chat target and publishes no
    // node, so the originals stay on screen and the copies do not. It matches
    // nothing when the marker is absent, and a host without the conversation
    // service registers nothing.
    function isCrematorCopy(event) {
      var data = event && event.data;
      if (!data || typeof data !== 'object') return false;
      if (data.crematorCopy === true) return true;
      var source = data.source;
      return !!(source && typeof source === 'object' && source.crematorCopy === true);
    }

    function crematorCopyDefinition() {
      return {
        kind: 'cremator-copy',
        target: 'chat',
        match: function (event) {
          if (!isCrematorCopy(event)) return null;
          return { id: 'cremator-copy', role: 'start', exclusive: true };
        },
        start: function () { return null; },
        update: function (context) { return context.state; },
        buildViewNode: function () { return null; }
      };
    }

    function installCopyHide(ctx) {
      var conversation = ctx && ctx.uiConversation;
      if (!conversation || !conversation.events
        || typeof conversation.events.register !== 'function') return;
      try {
        conversation.events.register(crematorCopyDefinition());
      } catch (error) {
        warnOnce(error);
      }
    }

    function apply(ctx) {
      try {
        // ISSUE-1302: one context variable, shared with the dock that reads it.
        pluginCtx = ctx;
        installCopyHide(ctx);
        var hasSlots = !!(ctx && ctx.slots);
        try {
          if (typeof console !== 'undefined' && console && typeof console.info === 'function') {
            console.info('[cremator-dsh] apply hasSlots=' + hasSlots);
          }
        } catch (error) { /* diagnostics only */ }
        if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function'
          || typeof ctx.slots.register !== 'function') return;
        ctx.slots.inject('conversation.composer.dock', function () {
          try {
            return ctx.slots.register({
              name: 'conversation.composer.dock',
              id: 'cremator-bytes',
              order: 2
            }, CrematedCounter);
          } catch (error) {
            warnOnce(error);
            return undefined;
          }
        });
        // ISSUE-1201: the row's own config page. `plugins.row.config` is a
        // keyed slot, so the registration carries `key` (not `id`, which is the
        // list slot's field): the host throws on a keyed registration without
        // one, and the page then offers the configure control only for a row
        // whose key its ledger holds, `rowConfigKey(package, rowId)`.
        ctx.slots.inject('plugins.row.config', function () {
          try {
            return ctx.slots.register({
              name: 'plugins.row.config',
              key: 'cremator-dsh#cremator'
            }, SessionDefaultsPage);
          } catch (error) {
            warnOnce(error);
            return undefined;
          }
        });
        try {
          if (typeof console !== 'undefined' && console && typeof console.info === 'function') {
            console.info('[cremator-dsh] registered');
          }
        } catch (error) { /* diagnostics only */ }
      } catch (error) {
        warnOnce(error);
      }
    }

    return { inject: ['slots', 'remote.commands', 'uiConversation'], apply: apply };
  }

  try {
    if (typeof window !== 'undefined' && window && window.__ModuleLoader__
      && typeof window.__ModuleLoader__.load === 'function') {
      window.__ModuleLoader__.load({ id: 'cremator-dsh', factory: factory });
    }
  } catch (error) {
    warnOnce(error);
  }
})();
