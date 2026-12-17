(function () {
  'use strict';

  try {
    if (typeof console !== 'undefined' && console && typeof console.info === 'function') {
      console.info('[cremator-dsh] module loaded');
    }
  } catch (error) {  }

  var warned = false;
  function warnOnce(error, feature) {
    if (warned) return;
    warned = true;
    try {
      var text = error && error.message ? error.message : String(error);
      if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
        console.warn('[cremator-dsh] ' + (feature || 'composer counter') + ' unavailable: ' + text);
      }
    } catch (ignored) {  }
  }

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

  var SLIDER_MIN = 10;
  var SLIDER_MAX = 99;

  var TIER_COPY = {
    en: {
      t1: { prefix: 'T1 auto cremate every new >', suffix: '' },
      t2: { prefix: 'T2 queue a fold at the compaction point if post T1 total >', suffix: '' },
      t3: { prefix: 'T3 compact if post T2 total >', suffix: '' },
      option: 'stop auto trigger if nearing compaction',
      foldArmed: 'Fold due; runs at the compaction point',
      foldArmedNextT1: 'Fold due; runs at the next T1 point',
      t1StoodDown: 'Tier 1 is stood down; the fold runs at the compaction point',
      t1StoodDownNoFold: 'Tier 1 is stood down; no fire and no fold until the reading drops below the bar',
      t1AutoOff: 'Automatic cremate is off',
      barAboveWindow: 'T1 bar is above the context window, so automatic tier 1 cannot fire',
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

  function exactTokensOf(windowTokens, percent, key) {
    if (typeof windowTokens !== 'number' || !isFinite(windowTokens) || windowTokens <= 0) return null;
    var exact = windowTokens * (percent / 100);
    return key === 't2' ? Math.floor(exact) + 1
      : key === 't3' ? Math.ceil(exact) : Math.round(exact);
  }

  function groupedTokens(value) {
    return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function readPolicyPayload(payload) {
    try {
      if (!payload || typeof payload !== 'object') return null;
      var effective = payload.effective;
      if (!effective || typeof effective !== 'object') return null;
      var stored = payload.policy && typeof payload.policy === 'object' ? payload.policy : {};
      var settingsSource = payload.settingsSource === 'parent' ? 'parent' : 'session';
      var trigger = payload.trigger && typeof payload.trigger === 'object' ? payload.trigger : {};
      var windowTokens = typeof payload.windowTokens === 'number'
        && isFinite(payload.windowTokens) && payload.windowTokens > 0 ? payload.windowTokens : null;
      var tiered = payload.tiered !== false;
      var t3 = percentOfRatio(effective.tierLineRatio, 40, SLIDER_MAX);
      var serverPercent = {
        t1: typeof effective.t1TriggerRatio === 'number'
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
      var storedT1Percent = settingsSource === 'parent' ? null
        : percentOfStored(stored.t1TriggerRatio);
      var storedT2Percent = settingsSource === 'parent' ? null
        : percentOfStored(stored.t2PostPassRatio);
      var storedT3Percent = settingsSource === 'parent' ? null
        : percentOfStored(stored.tierLineRatio);
      var t1BarTokens = countOf(payload.t1BarTokens);
      var t1BarPercent = t1BarTokens !== null && windowTokens !== null
        ? Math.max(SLIDER_MIN, Math.round((t1BarTokens / windowTokens) * 100)) : null;
      var defaultWindowTokens = countOf(trigger.defaultWindowTokens);
      var windowKnown = trigger.windowKnown !== false
        || (windowTokens !== null && windowTokens !== defaultWindowTokens);
      var shownWindowTokens = windowTokens !== null ? windowTokens
        : (windowKnown ? null : defaultWindowTokens);
      return {
        windowTokens: shownWindowTokens,
        t1BarTokens: t1BarTokens,
        windowKnown: windowKnown,
        tiered: tiered,
        enabled: effective.enabled !== false,
        t1: storedT1Percent !== null ? clampPercent(storedT1Percent, SLIDER_MAX)
          : t1BarPercent !== null ? t1BarPercent
            : percentOfRatio(effective.t1TriggerRatio, 25, SLIDER_MAX),
        t2: storedT2Percent !== null ? clampPercent(storedT2Percent, SLIDER_MAX)
          : percentOfRatio(effective.t2PostPassRatio, 40, SLIDER_MAX),
        t3: storedT3Percent !== null ? clampPercent(storedT3Percent, SLIDER_MAX) : t3,
        t1FromStored: storedT1Percent !== null,
        serverPercent: serverPercent,
        tokens: {
          t1: t1BarTokens !== null ? t1BarTokens : countOf(effective.t1Tokens),
          t2: countOf(effective.t2Tokens),
          t3: countOf(effective.t3Tokens)
        },
        stored: settingsSource === 'parent' ? {
          auto: false, t1: false, t2: false, t3: false, stopNear: false
        } : {
          auto: stored.enabled !== undefined,
          t1: stored.t1TriggerRatio !== undefined || stored.pruneThresholdTokens !== undefined,
          t2: stored.t2PostPassRatio !== undefined,
          t3: stored.tierLineRatio !== undefined,
          stopNear: stored.stopAutoTriggerNearCompaction !== undefined
        },
        storedPercent: settingsSource === 'parent' ? {
          t1: null, t2: null, t3: null
        } : {
          t1: percentOfStored(stored.t1TriggerRatio),
          t2: percentOfStored(stored.t2PostPassRatio),
          t3: percentOfStored(stored.tierLineRatio)
        },
        hostPointTokens: countOf(trigger.hostPointTokens),
        hostPointSource: trigger.hostPointSource,
        reservedCompletionTokens: countOf(trigger.reservedCompletionTokens),
        baselineTokens: countOf(trigger.baselineTokens),
        rebuildBaseline: trigger.rebuildBaseline === true,
        rearmCapped: trigger.rearmCapped === true,
        rearmAt: rearmAt,
        stopNear: effective.stopAutoTriggerNearCompaction !== false,
        foldArmed: trigger.foldArmed === true,
        foldAt: countOf(trigger.foldAtTokens),
        foldAtCompaction: trigger.foldAtSource === 'compaction-point',
        stoodDown: trigger.stoodDown === true,
        foldAtTokens: countOf(trigger.foldAtTokens),
        modelSettings: payload.modelSettings && typeof payload.modelSettings === 'object'
          ? payload.modelSettings : null,
        modelKeys: Array.isArray(payload.modelKeys)
          ? payload.modelKeys.filter(function (key) { return typeof key === 'string'; }) : [],
        modelKey: typeof payload.modelKey === 'string' ? payload.modelKey : null,
        settingsLayer: typeof payload.settingsLayer === 'string' ? payload.settingsLayer : 'defaults',
        settingsSource: settingsSource,
        settingsStatus: typeof payload.settingsStatus === 'string' ? payload.settingsStatus : null,
        resets: Array.isArray(payload.resets)
          ? payload.resets.filter(function (line) { return typeof line === 'string'; }) : [],
        automaticTriggerOff: trigger.automaticTriggerOff === true
      };
    } catch (error) {
      return null;
    }
  }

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
      var record = payload.allSessions;
      var count = function (value) {
        return typeof value === 'number' && isFinite(value) && value > 0 ? value : null;
      };
      var windowTokens = count(payload.windowTokens);
      return {
        enabled: effective.enabled,
        t1: percent(effective.t1TriggerRatio),
        t2: percent(effective.t2PostPassRatio),
        t3: percent(effective.tierLineRatio),
        stopNear: effective.stopAutoTriggerNearCompaction !== false,
        windowTokens: windowTokens,
        tokens: {
          t1: count(effective.t1Tokens),
          t2: count(effective.t2Tokens),
          t3: count(effective.t3Tokens)
        },
        saved: record && typeof record === 'object' && !Array.isArray(record) ? record : null,
        modelSettings: payload.modelSettings && typeof payload.modelSettings === 'object'
          && !Array.isArray(payload.modelSettings) ? payload.modelSettings : null,
        modelKeys: Array.isArray(payload.modelKeys)
          ? payload.modelKeys.filter(function (key) { return typeof key === 'string'; }) : [],
        resets: Array.isArray(payload.resets)
          ? payload.resets.filter(function (line) { return typeof line === 'string'; }) : []
      };
    } catch (error) {
      return null;
    }
  }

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
    var DEFAULTS_ROUTE = '/cremator/policy?defaults=1';
    var DEFAULTS_WRITE_ROUTE = '/cremator/policy';
    var CREMATE_ROUTE = '/cremator/cremate';
  var SAVE_DEBOUNCE_MS = 150;
  var DEFAULTS_SETTLE_MS = 8000;
  var DEFAULTS_RESET_WAIT = 'Reset to default: waiting 150 ms, so a slider drag made'
    + ' just before this click lands first.';
  var POPOVER_WIDTH = 396;
    var UNREADABLE_ANSWER = 'Not saved: the host answered with a policy this panel could not read.';
    var defaultsWriteOpen = false;
    var defaultsWriteHolds = [];
    var defaultsWriteEnding = null;

    function beginDefaultsWrite() {
      if (defaultsWriteOpen) return false;
      defaultsWriteOpen = true;
      return true;
    }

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
        } catch (error) {  }
      }
    }

    function whenDefaultsWriteEnds(listener) {
      if (!defaultsWriteOpen) return;
      defaultsWriteHolds.push(listener);
    }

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

    var defaultsResetHolds = [];

    function cancelQueuedDefaultsReset() {
      if (!defaultsResetQueued) return false;
      defaultsResetQueued = false;
      if (defaultsResetTimer) {
        try {
          window.clearTimeout(defaultsResetTimer);
        } catch (error) {
        }
        defaultsResetTimer = 0;
      }
      var waiting = defaultsResetHolds;
      defaultsResetHolds = [];
      for (var at = 0; at < waiting.length; at += 1) {
        try {
          waiting[at]();
        } catch (error) {
        }
      }
      return true;
    }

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

    var pluginCtx = null;

    function modelSettingsRows(view) {
      var record = view && view.record ? view.record : null;
      var keys = view && Array.isArray(view.keys) ? view.keys : [];
      var selected = view && typeof view.selected === 'string' ? view.selected : '';
      var onSelect = view && typeof view.onSelect === 'function' ? view.onSelect : function () {};
      var onSave = view && typeof view.onSave === 'function' ? view.onSave : function () {};
      var note = view && typeof view.note === 'string' ? view.note : '';
      var windowTokens = view && typeof view.windowTokens === 'number' ? view.windowTokens : null;
      var shape = function (value) {
        return value && typeof value === 'object' && !Array.isArray(value) ? value
          : { differentiateModels: false, subagentsInheritParent: false, models: {} };
      };
      var base = shape(record);
      var models = base.models && typeof base.models === 'object' && !Array.isArray(base.models)
        ? base.models : {};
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
      var openRead = React.useRef(false);
      var policyState = React.useState(null);
      var policy = policyState[0];
      var setPolicy = policyState[1];
      var draftState = React.useState(null);
      var draft = draftState[0];
      var setDraft = draftState[1];
      var saveTimer = React.useRef(0);
      var windowKeys = React.useRef([]);
      var windowSession = React.useRef(null);
      var saveQueue = React.useRef(null);
      var editSeq = React.useRef(null);
      var intentSeq = React.useRef(null);
      var fieldSeq = React.useRef(null);
      var confirmed = React.useRef(null);
      var writes = React.useRef([]);
      var sessionRef = React.useRef(sessionId);
      sessionRef.current = sessionId;
      var draftRef = React.useRef(null);
      draftRef.current = draft;
      var heldAdoption = React.useRef(null);
      var refused = React.useRef(null);
      if (!Array.isArray(writes.current)) writes.current = [];
      var errorState = React.useState('');
      var saveError = errorState[0];
      var setSaveError = errorState[1];
      var defaultsState = React.useState(null);
      var defaultsWork = defaultsState[0];
      var setDefaultsWork = defaultsState[1];
      var defaultsAttempt = React.useRef(0);
      var reloadState = React.useState(0);
      var reloadCount = reloadState[0];
      var setReloadCount = reloadState[1];
      var shownResets = React.useRef([]);

      var manualState = React.useState(null);
      var manualWork = manualState[0];
      var setManualWork = manualState[1];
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

      function fieldIntent(session, key) {
        var map = fieldSeq.current;
        var mine = map && typeof map === 'object' ? map[session] : null;
        var value = mine && typeof mine === 'object' ? mine[key] : 0;
        return typeof value === 'number' ? value : 0;
      }

      function markFields(keys, intent) {
        var map = fieldSeq.current;
        if (!map || typeof map !== 'object') map = {};
        var mine = map[sessionId];
        if (!mine || typeof mine !== 'object') mine = {};
        for (var at = 0; at < keys.length; at += 1) mine[keys[at]] = intent;
        map[sessionId] = mine;
        fieldSeq.current = map;
      }

      function bodyFields(body) {
        if (!body) return [];
        if (body.reset === true) return ['enabled', 't1', 't2', 't3', 'stopNear'];
        var keys = [];
        if (typeof body.enabled === 'boolean') keys.push('enabled');
        if (typeof body.stopAutoTriggerNearCompaction === 'boolean') keys.push('stopNear');
        if (typeof body.t1TriggerRatio === 'number') keys.push('t1');
        if (typeof body.t2PostPassRatio === 'number') keys.push('t2');
        if (typeof body.tierLineRatio === 'number') keys.push('t3');
        return keys;
      }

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

      React.useEffect(function () {
        var stopped = false;
        var controller = null;
        var openedNow = openRead.current === true;
        openRead.current = false;
        var needOpen = openedNow;
        function dropStale() {
          if (!confirmed.current || confirmed.current.session !== sessionId) {
            confirmed.current = null;
          }
        }
        try {
          if (!open || typeof sessionId !== 'string' || sessionId.length === 0) {
            setPolicy(null);
            setDraft(null);
            shownResets.current = [];
            draftRef.current = null;
            setSaveError('');
            refused.current = null;
            dropStale();
            return undefined;
          }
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
                var previous = confirmed.current && confirmed.current.session === sessionId
                  ? confirmed.current.view : null;
                var freshResets = view.resets.length > 0;
                if (freshResets) shownResets.current = view.resets;
                else if (shownResets.current.length > 0) view.resets = shownResets.current;
                confirmed.current = { session: sessionId, view: view, saves: saves };
                setPolicy(view);
                setSaveError('');
                refused.current = null;
                if (seqOf(intentSeq, sessionId) === intent) {
                  if (dragWaiting(sessionId)) {
                    heldAdoption.current = {
                      session: sessionId, view: view, intent: intent, saves: saves
                    };
                  } else {
                    if (previous === null || previous.windowTokens !== view.windowTokens
                      || freshResets || !draftRef.current) {
                      setDraft(adoptedDraft(view, sessionId, true));
                    }
                  }
                }
              })
              .catch(function () {
              });
          } catch (error) {  }
        }
        load();
        var poll = 0;
        try {
          if (typeof window !== 'undefined' && typeof window.setInterval === 'function') {
            poll = window.setInterval(function () {
              try {
                if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
              } catch (ignored) {  }
              load();
            }, INTERVAL_MS);
          }
        } catch (ignored) { poll = 0; }
        return function () {
          stopped = true;
          try { if (controller) controller.abort(); } catch (ignored) {}
          try { if (poll) window.clearInterval(poll); } catch (ignored) {  }
        };
      }, [open, sessionId, reloadCount]);

      React.useEffect(function () {
        setManualWork({ busy: false, note: '' });
        return function () {
          cancelScheduledSave();
        };
      }, [sessionId]);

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
        } catch (error) {  }
        return Promise.resolve('Not saved.');
      }

      function dragWaiting(session, key) {
        if (saveTimer.current === 0 || windowSession.current !== session) return false;
        if (key === undefined) return true;
        var moved = windowKeys.current;
        return Array.isArray(moved) && moved.indexOf(key) >= 0;
      }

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

      function adoptedDraft(view, owner, barred) {
        var next = {
          enabled: view.enabled, t1: view.t1, t2: view.t2, t3: view.t3,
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

      function applyAnswer(entry, viewOrError) {
        try {
          var refusal = typeof viewOrError === 'string';
          var view = refusal ? null : viewOrError;
          if (!refusal && !view) return;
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
          settleWrite(entry, landed ? 'saved' : 'refused', refusal ? viewOrError : '');
          var shown = view || (confirmed.current ? confirmed.current.view : null);
          if (entry.edit === seqOf(editSeq, entry.session) && shown) setPolicy(shown);
          var newest = seqOf(intentSeq, entry.session) === entry.intent;
          var rebuild = view && !draftRef.current && !dragWaiting(entry.session);
          if (refusal) {
            var named = refusedList().concat([{ body: entry.body, message: viewOrError }]);
            refused.current = named;
            setSaveError(refusedText(named));
          } else {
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
          if (shown && (newest || rebuild)) {
            if (dragWaiting(entry.session)) {
              heldAdoption.current = {
                session: entry.session, view: shown, intent: entry.intent,
                saves: confirmed.current ? confirmed.current.saves : 0
              };
            } else {
              setDraft(adoptedDraft(shown, entry));
            }
          } else if (!refusal && shown && draftRef.current) {
            setDraft(function (current) {
              return settledDraft(shown, entry, current);
            });
          }
          if (refusal && shown && !entry.corrective
            && seqOf(intentSeq, entry.session) !== entry.intent) {
            resendRefusedFields(entry);
          }
        } catch (error) {  }
      }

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
        if (!draftRef.current && confirmed.current
          && confirmed.current.session === sessionRef.current) {
          setDraft(adoptedDraft(confirmed.current.view, sessionRef.current));
        }
      }

      function dropWrite(entry) {
        try {
          var at = writes.current.indexOf(entry);
          if (at >= 0) writes.current.splice(at, 1);
        } catch (error) {  }
        settleWrite(entry, 'dropped', '');
      }

      function settleWrite(entry, outcome, message) {
        try {
          if (!entry || typeof entry.settle !== 'function') return;
          var settle = entry.settle;
          entry.settle = null;
          settle(outcome, typeof message === 'string' ? message : '');
        } catch (ignored) {  }
      }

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
          saveQueue.current = queue.then(run, run);
        } catch (error) {  }
      }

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
          if (key === 'enabled') {
            var storedEnabled = projected('enabled');
            if (storedEnabled === null || storedEnabled !== nextDraft.enabled) {
              if (body === null) body = {};
              body.enabled = nextDraft.enabled;
            }
          }
          else if (key === 'stopNear') {
            var storedStopNear = projected('stopNear');
            if (storedStopNear === null || storedStopNear !== nextDraft.stopNear) {
              if (body === null) body = {};
              body.stopAutoTriggerNearCompaction = nextDraft.stopNear === true;
            }
          }
          else if (key === 't1') include('t1', 't1TriggerRatio', nextDraft.t1 / 100);
          else if (key === 't2' && policy && policy.tiered) {
            include('t2', 't2PostPassRatio', nextDraft.t2 / 100);
          } else if (key === 't3' && policy && policy.tiered) {
            include('t3', 'tierLineRatio', nextDraft.t3 / 100);
          }
        }
        return body;
      }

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
          if (resend) persist(resend, entry.intent, true);
        } catch (error) {  }
      }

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
              heldAdoption.current = null;
              persist(body);
            } else {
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
        } catch (error) {  }
      }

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
        } catch (error) {  }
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
          markFields(keys, intent);
          setDraft(next);
          scheduleSave(next, keys);
        } catch (error) {  }
      }

      function onReset() {
        try {
          if (!draft || (policy && policy.settingsSource === 'parent')) return;
          markFields(['enabled', 't1', 't2', 't3', 'stopNear'], nextSeq(intentSeq, sessionId));
          cancelScheduledSave();
          persist({ reset: true });
        } catch (error) {  }
      }

      function defaultsSavedText(values, status) {
        try {
          if (typeof status === 'string' && status.length > 0) {
            return status;
          }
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

      function sendDefaults(attempt) {
        if (typeof fetch !== 'function' || typeof sessionId !== 'string'
          || sessionId.length === 0) {
          noteAttempt(attempt, { busy: false, note: 'Not saved as default.' }, false);
          return;
        }
        var landed = false;
        fetch(POLICY_ROUTE + encodeURIComponent(sessionId), {
          method: 'PUT',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({ saveAsDefault: true })
        }).then(function (response) {
          if (response && response.ok) {
            landed = true;
            setReloadCount(function (count) { return count + 1; });
            return response.json().then(function (payload) {
              return defaultsSavedText(payload && payload.savedAsDefault,
                payload && payload.savedAsDefaultStatus);
            }, function () {
              return defaultsSavedText(null);
            });
          }
          return refusalMessage(response).then(function (text) {
            return String(text || 'Not saved.').replace('Not saved', 'Not saved as default');
          });
        }, function () {
          return 'Could not confirm the all-sessions default: the CREMATOR endpoint did not answer.';
        }).then(function (note) {
          noteAttempt(attempt, { busy: false, note: String(note || '') }, landed);
        }, function () {
          noteAttempt(attempt, { busy: false, note: 'Not saved as default.' }, false);
        });
      }

      function noteAttempt(attempt, patch, landed) {
        try {
          var ended = patch && patch.busy !== true;
          if (ended) {
            endDefaultsWrite({ landed: landed === true, note: patch.note });
          }
          if (defaultsAttempt.current !== attempt) return;
          setDefaultsWork(patch);
          if (ended) defaultsAttempt.current = attempt + 1;
        } catch (error) {  }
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
        } catch (error) {  }
      }

      var DEFAULTS_BUSY_NOTE = 'Not written: another defaults write is still in flight.'
        + ' This item works again when that write lands.';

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


      var MANUAL_LOST_LINK = 'this page lost its link to dsh.'
        + ' Reload the page and press again.';

      var MANUAL_BUSY_NOTE = 'a cremation is already running in this chat;'
        + ' it reports when it finishes.';

      var MANUAL_UNREACHED = 'this page could not reach dsh. Reload the page and press again.';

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
        } catch (error) {  }
        try {
          var remote = pluginCtx && pluginCtx.remote ? pluginCtx.remote : null;
          var commands = remote ? remote.commands : null;
          if (commands && typeof commands.execute === 'function') {
            roads.push(function () { return commands.execute(id, line, []); });
          }
        } catch (error) {  }
        try {
          if (typeof fetch === 'function') {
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
        } catch (error) {  }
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
        } catch (error) {  }
        try {
          var remote = pluginCtx && pluginCtx.remote ? pluginCtx.remote : null;
          var commands = remote ? remote.commands : null;
          if (!commands || typeof commands.execute !== 'function') return null;
          return function () { return commands.execute(id, line, []); };
        } catch (error) {
          return null;
        }
      }

      function runManualItem(line, label) {
        try {
          if (manualWork && manualWork.busy) {
            setManualWork({ busy: true, note: label + ': ' + MANUAL_BUSY_NOTE });
            return;
          }
          var id = typeof sessionId === 'string' ? sessionId : '';
          function noteManual(patch) {
            if (sessionRef.current === id) setManualWork(patch);
          }
          function lostLink() {
            return pageLinkAlive() ? null : label + ': ' + MANUAL_LOST_LINK;
          }
          var dead = id.length === 0 ? null : lostLink();
          if (dead !== null) {
            setManualWork({ busy: false, note: dead });
            return;
          }
          var roads = id.length === 0 ? [] : manualRoads(id, line);
          if (roads.length === 0) {
            setManualWork({ busy: false,
              note: label + ': this page cannot run a command here.' });
            return;
          }
          setManualWork({ busy: true, note: '' });
          function admitted(result) {
            if (!result || result.ok !== true) return false;
            if (result.value === undefined) {
              return !Object.prototype.hasOwnProperty.call(result, 'value');
            }
            return result.value.matched !== false;
          }
          function roadBusy(result) {
            var error = result && typeof result === 'object' ? result.error : null;
            return !!(error && typeof error === 'object'
              && error.code === 'session/agent-busy');
          }
          var busyRoad = false;
          function refusalCard(result) {
            var value = result && result.value ? result.value : null;
            var card = value && value.result ? value.result : null;
            return card && card.kind === 'error' && typeof card.text === 'string'
              && card.text.length > 0 ? card.text : null;
          }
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
            noteManual({ busy: false,
              note: label + (lostLink() || ': the command did not run in this chat.') });
          }
          function refused() { next(); }
          function next() {
            var road = roads.shift();
            if (road === undefined) {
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
          defaultsAttempt.current = defaultsAttempt.current + 1;
          endDefaultsWrite({ landed: false, note: 'Not saved as default.' });
          setDefaultsWork({ busy: false, note: 'Not saved as default.' });
        }
      }

      function onResetDefaults() {
        try {
          if (typeof fetch !== 'function') {
            setDefaultsWork({ busy: false, note: 'Not reset: this page cannot call the endpoint.' });
            return;
          }
          if (defaultsResetQueued) {
            setDefaultsWork({ busy: true, note: DEFAULTS_RESET_WAIT });
            return;
          }
          if (defaultsWork && defaultsWork.busy) {
            setDefaultsWork({ busy: true, note: DEFAULTS_BUSY_NOTE });
            return;
          }
          if (defaultsWriteOpen) {
            holdDefaultsItem('Not reset');
            return;
          }
          if (!queueDefaultsReset(sendDefaultsReset)) {
            setDefaultsWork({ busy: true, note: DEFAULTS_RESET_WAIT });
            return;
          }
          setDefaultsWork({ busy: true, note: DEFAULTS_RESET_WAIT });
          whenDefaultsResetIsCancelled(function () {
            setDefaultsWork({ busy: false, note: '' });
          });
        } catch (error) {
          setDefaultsWork({ busy: false, note: 'Not reset.' });
        }
      }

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
            noteAttempt(attempt, {
              busy: false,
              note: 'Could not confirm the reset: the CREMATOR endpoint did not answer.'
            }, false);
          }).then(undefined, function () {
            noteAttempt(attempt, { busy: false, note: 'Not reset.' }, false);
          });
        } catch (error) {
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
          var inheritedSettings = policy.settingsSource === 'parent';
          var sliderRow = function (key, value) {
            var copy = copies[key];
            var inert = inheritedSettings;
            var serverPercent = policy.serverPercent && typeof policy.serverPercent[key] === 'number'
              ? policy.serverPercent[key] : policy[key];
            var reported = value === serverPercent && policy.tokens ? policy.tokens[key] : null;
            var tokens = tokensLabel(policy.windowTokens, value, key, reported);
            var max = SLIDER_MAX;
            var exact = typeof reported === 'number' ? reported
              : tokens ? exactTokensOf(policy.windowTokens, value, key) : null;
            var currentText = exact !== null ? groupedTokens(exact) + ' tokens' : '';
            var shownTokens = tokens || null;
            var onDefaultWindow = policy.windowKnown === false && shownTokens !== null;
            var valueText = value + '%' + (shownTokens
              ? ' (' + shownTokens + (onDefaultWindow ? ' ' + copies.windowDefault : '') + ')' : '');
            var tierTitle = copy.prefix + ' ' + value + '%'
              + (currentText ? ' (' + currentText + ')' : '') + copy.suffix;
            var hostTitle = key === 't3' && typeof policy.hostPointTokens === 'number'
              ? ' · Harness\' native compaction point: ' + groupedTokens(policy.hostPointTokens) + ' tokens'
              : '';
            var title = tierTitle + hostTitle;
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
          var stoodDownReason = policy.stoodDown === true;
          var nextFire = null;
          if (stoodDownReason) {
            var autoOff = policy.automaticTriggerOff === true;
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
          if (!stoodDownReason && policy.windowKnown !== false
            && !(typeof policy.t1BarTokens === 'number' && isFinite(policy.t1BarTokens)
              && typeof policy.windowTokens === 'number'
              && policy.t1BarTokens > policy.windowTokens)
            && typeof policy.rearmAt === 'number' && isFinite(policy.rearmAt)) {
            var stopCapped = policy.rearmCapped === true;
            var reason = stopCapped ? ' — stop line' : '';
            var earlier = policy.tiered && policy.enabled && typeof policy.hostPointTokens === 'number'
              && policy.hostPointTokens < policy.rearmAt;
            var triggerNote = null;
            if (earlier) {
              var note = 'dsh can trigger T1 at ' + groupedTokens(policy.hostPointTokens) + ' tokens'
                + (policy.hostPointSource === 'host' ? '.' : ' (estimated).');
              if (typeof policy.reservedCompletionTokens === 'number') {
                note += ' dsh reserves ' + groupedTokens(policy.reservedCompletionTokens) + ' tokens for replies.';
              }
              triggerNote = h('div', { role: 'note', style: { marginTop: '4px' } }, note);
            }
            var fireTitle = 'Tier 1 target: ' + groupedTokens(policy.rearmAt) + ' tokens';
            if (typeof policy.baselineTokens === 'number') {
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
            }, (earlier ? 'T1 growth target · ' : 'Next T1 fire: ')
              + groupedTokens(policy.rearmAt) + ' tokens' + reason, triggerNote);
          }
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
              style: {
                margin: '8px 0 0',
                color: /^Not (?:saved|reset)/.test(String(defaultsWork.note))
                  ? 'var(--dsw-alias-label-error, #b3261e)'
                  : 'var(--dsw-alias-label-secondary, GrayText)'
              }
            }, defaultsWork.note) : null,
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

    function SessionDefaultsPage(props) {
      var workState = React.useState(null);
      var work = workState[0];
      var setWork = workState[1];
      var defaultsState = React.useState(null);
      var defaultsRead = defaultsState[0];
      var setDefaultsRead = defaultsState[1];
      var readSeq = React.useRef(0);
      var resetAttempt = React.useRef(0);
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
          try { clearTimeout(modelTimer.current); } catch (ignored) {  }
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
        } catch (error) {  }
      }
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
          if (section !== undefined && section !== null
            && (typeof section !== 'object' || Array.isArray(section))) {
            nodeRefused = true;
          } else if (section && typeof section === 'object') {
            stored = section;
          }
        } catch (ignored) { stored = {}; }

        var served = defaultsRead && defaultsRead.values ? defaultsRead.values : null;
        var servedFailed = !!(defaultsRead && defaultsRead.failed);
        var resetNow = !!(served && Array.isArray(served.resets) && served.resets.length > 0);
        var resetNote = resetNow ? served.resets.join(' ') : '';
        if (resetNow) nodeRefused = false;
        if (served && served.saved && defaultsRead && defaultsRead.authoritative === true) {
          stored = served.saved;
          nodeRefused = false;
        }
        var enabledHeld = stored.enabled;
        var enabledHas = enabledHeld !== undefined && enabledHeld !== null;
        var enabledValid = typeof enabledHeld === 'boolean';
        var enabledReset = resetNow && enabledHas && !enabledValid;
        var enabledChecked = enabledValid ? enabledHeld
          : enabledReset ? served.enabled
            : enabledHas ? false : served ? served.enabled : false;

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
            cancelQueuedDefaultsReset();
            setWork({ note: '' });
            var revision = state && typeof state.revision === 'number' ? state.revision : undefined;
            form.mutate(ops, revision).then(function (accepted) {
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
            value: !enabledChecked
          }]);
        }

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

        function saveModelRecord(next) {
          modelNewest.current = next;
          setModelRecord(next);
          setModelNote('');
          if (modelTimer.current) {
            try { clearTimeout(modelTimer.current); } catch (ignored) {  }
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

        function onResetDefaults() {
          try {
            if (typeof fetch !== 'function') {
              setWork({ note: 'Not reset: this page cannot call the CREMATOR endpoint.' });
              return;
            }
            if (defaultsResetQueued) {
              setWork({ note: DEFAULTS_RESET_WAIT });
              return;
            }
            if (defaultsWriteOpen) {
              refuseResetWhileTheWriteIsOpen();
              return;
            }
            if (!queueDefaultsReset(sendReset)) {
              setWork({ note: DEFAULTS_RESET_WAIT });
              return;
            }
            setWork({ note: DEFAULTS_RESET_WAIT });
            whenDefaultsResetIsCancelled(function () {
              setWork({ note: '' });
            });
          } catch (error) {
            setWork({ note: 'Not reset.' });
          }
        }

        function refuseResetWhileTheWriteIsOpen() {
          setWork({
            note: 'Not reset: another defaults write is still in flight.'
              + ' This page shows its result when it lands.'
          });
          whenDefaultsWriteEnds(function (ending) {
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
              var refusal = 'Not reset: the host refused this write.';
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
        function wholePercentInBand(value) {
          return typeof value === 'number' && isFinite(value)
            && Math.floor(value) === value && value >= SLIDER_MIN && value <= SLIDER_MAX;
        }
        function percentRow(key, short, copy, fallback) {
          var held = stored[key];
          var has = held !== undefined && held !== null;
          var valid = wholePercentInBand(held);
          var resolved = served && typeof served[short] === 'number' ? served[short] : null;
          var shown = valid ? held : resolved !== null ? resolved : fallback;
          var cleared = resetNow && has && !valid;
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
        var nodeHint = nodeRefused ? h('div', {
          key: 'node-refused',
          style: { margin: '10px 0 0', color: 'var(--dsw-alias-label-error, #b3261e)' }
        }, 'The stored all-sessions default is not a set of fields, so every field below'
          + ' reads "not set". "Reset to default" below replaces it.') : null;
        var enabledHint = enabledHas && !enabledValid && !enabledReset
          ? h('span', {
            key: 'enabled-refused',
            style: { fontSize: '10px', color: 'var(--dsw-alias-label-error, #b3261e)' }
          }, 'not a default: true or false - tick or clear it')
          : null;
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
          modelRecordView,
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

    function isCrematorCopy(event) {
      var data = event && event.data;
      if (!data || typeof data !== 'object') return false;
      if (data.crematorCopy === true) return true;
      var source = data.source;
      return !!(source && typeof source === 'object' && source.crematorCopy === true);
    }

    function crematorCopyDefinition(kind, target) {
      return {
        kind: kind,
        target: target,
        match: function (event) {
          if (!isCrematorCopy(event)) return null;
          return { id: 'cremator-copy', role: 'start', exclusive: true };
        },
        start: function () { return null; },
        update: function (context) { return context.state; },
        buildViewNode: function () { return null; }
      };
    }

    function onlyCopyMessages(entries) {
      var found = false;
      for (var i = 0; i < entries.length; i++) {
        var event = entries[i].event;
        if (event.surfaceOp !== 'append'
          || (event.type !== 'user/message' && event.type !== 'assistant/message')) continue;
        if (!isCrematorCopy(event)) return false;
        found = true;
      }
      return found;
    }

    function watchCopyPage(ctx, binding) {
      var id = binding.sessionId;
      var session = binding.session;
      var source = binding.eventSource;
      var retention = ctx.sessions.retainInfo(id);
      var view = ctx.uiConversation.binding(binding).snapshot;
      var phase = 'waiting';
      var before = null;

      function schedule() {
        if (phase !== 'waiting') return;
        phase = 'queued';
        Promise.resolve().then(check).catch(function (error) {
          if (phase === 'stopped') return;
          phase = 'done';
          warnOnce(error, 'chat history');
        });
      }

      function check() {
        if (phase === 'stopped' || ctx.sessions.binding(id) !== binding) return;
        phase = 'waiting';
        var facets = retention.getSnapshot().retainedFacets;
        if (!facets || !facets.conversation) return;
        var state = session.getSnapshot();
        if (state.openState !== 'open' || state.loadingOlder || state.historyLoadStatus !== 'idle') return;
        var chat = view.getSnapshot();
        if (chat.inheritedHistoryFolded || chat.views.get('chat') === undefined) return;
        phase = 'done';
        if (!state.hasMore || state.removed) return;
        var entries = source.getSnapshot().entries;
        if (!entries.length) return;
        var first = entries[0].event.seq;
        if ((before !== null && first >= before) || !onlyCopyMessages(entries)) return;
        before = first;
        phase = 'loading';
        return session.loadOlder().then(function () {
          if (phase === 'stopped') return;
          phase = 'waiting';
          schedule();
        });
      }

      var stopSession = session.subscribe(schedule);
      var stopRetention = retention.subscribe(schedule);
      var stopView = view.subscribe(schedule);
      var stopSource = source.subscribe(function () {
        // A fresh window needs a new check. Streaming appends never restart paging.
        if (phase !== 'done' || source.getSnapshot().change.kind !== 'replace') return;
        before = null;
        phase = 'waiting';
        schedule();
      });
      schedule();
      return function () {
        phase = 'stopped';
        stopSource();
        stopView();
        stopRetention();
        stopSession();
      };
    }

    function followOpenChats(ctx) {
      var sessions = ctx.sessions;
      var watching = Object.create(null);
      function sync() {
        if (!watching) return;
        var rows = sessions.list.getSnapshot().byId;
        var active = Object.create(null);
        Object.keys(rows).forEach(function (id) {
          var held = rows[id].retainedBy;
          if (held.mainView || held.sidebarView || held.sidebarChat) active[id] = sessions.binding(id);
        });
        Object.keys(watching).forEach(function (id) {
          if (watching[id].binding === active[id]) return;
          watching[id].stop();
          delete watching[id];
        });
        Object.keys(active).forEach(function (id) {
          var binding = active[id];
          if (!binding || watching[id]) return;
          try {
            watching[id] = { binding: binding, stop: watchCopyPage(ctx, binding) };
          } catch (error) {
            warnOnce(error, 'chat history');
          }
        });
      }
      sync();
      var unsubscribe = sessions.list.subscribe(sync);
      return function () {
        unsubscribe();
        Object.keys(watching).forEach(function (id) { watching[id].stop(); });
        watching = null;
      };
    }

    function installCopyHide(ctx) {
      var conversation = ctx && ctx.uiConversation;
      if (!conversation || !conversation.events
        || typeof conversation.events.register !== 'function') return;
      try {
        conversation.events.register(crematorCopyDefinition('cremator-copy', 'chat'));
        conversation.events.register(crematorCopyDefinition('cremator-copy-trajectory', 'trajectory'));
        if (ctx.sessions && ctx.sessions.list && typeof ctx.effect === 'function') {
          ctx.effect(function () { return followOpenChats(ctx); }, 'cremator: show original messages');
        }
      } catch (error) {
        warnOnce(error, 'chat history');
      }
    }

    function apply(ctx) {
      try {
        pluginCtx = ctx;
        installCopyHide(ctx);
        var hasSlots = !!(ctx && ctx.slots);
        try {
          if (typeof console !== 'undefined' && console && typeof console.info === 'function') {
            console.info('[cremator-dsh] apply hasSlots=' + hasSlots);
          }
        } catch (error) {  }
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
        } catch (error) {  }
      } catch (error) {
        warnOnce(error);
      }
    }

    return { inject: ['slots', 'remote.commands', 'uiConversation', 'sessions'], apply: apply };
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
