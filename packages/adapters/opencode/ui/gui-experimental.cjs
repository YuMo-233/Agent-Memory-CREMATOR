"use strict";
Object.defineProperties(exports, { __esModule: { value: true }, [Symbol.toStringTag]: { value: "Module" } });
const TIER_PERCENT_MIN = 10;
const TIER_PERCENT_MAX = 99;
function usableWindow(windowTokens) {
  return windowTokens !== null && Number.isFinite(windowTokens) && windowTokens >= 1 ? Math.floor(windowTokens) : null;
}
function tokensOfPercent(percent, windowTokens) {
  return Math.max(1, Math.round(windowTokens * percent / 100));
}
function tierLineFromShare(windowTokens, ratio, crossing) {
  const share = decimalFractionOf(ratio);
  const scaled = BigInt(windowTokens) * share.numerator;
  if (crossing === "over") return Number(scaled / share.denominator) + 1;
  return Number((scaled + share.denominator - 1n) / share.denominator);
}
function decimalFractionOf(value) {
  const text = String(value);
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/u.exec(text);
  if (match === null) return { numerator: BigInt(Math.round(value * 100)), denominator: 100n };
  const whole2 = match[1] ?? "0";
  const digits = match[2] ?? "";
  const exponent = Number(match[3] ?? "0");
  let numerator = BigInt(whole2 + digits);
  let denominator = 10n ** BigInt(digits.length);
  if (exponent > 0) numerator *= 10n ** BigInt(exponent);
  if (exponent < 0) denominator *= 10n ** BigInt(-exponent);
  return { numerator, denominator };
}
function tierLineOf(windowTokens, ratio) {
  const window = usableWindow(windowTokens);
  if (window === null) return null;
  return tierLineFromShare(window, ratio, "at-or-above");
}
function t2LineOf(windowTokens, ratio) {
  const window = usableWindow(windowTokens);
  return window === null ? null : tierLineFromShare(window, ratio, "over");
}
function formatTokens(value) {
  const text = String(Math.max(0, Math.floor(value)));
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    if (index > 0 && (text.length - index) % 3 === 0) out += ",";
    out += text[index];
  }
  return out;
}
function percentOf(view, tier, draft) {
  const stored = view.storedPercent;
  const storedValue = stored === void 0 ? void 0 : stored[tier];
  if (typeof storedValue === "number" && Number.isFinite(storedValue)) {
    return storedValue;
  }
  const effective = view.effectivePercent;
  const value = effective === void 0 ? void 0 : effective[tier];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function windowOf(view) {
  return typeof view.windowTokens === "number" && Number.isFinite(view.windowTokens) && view.windowTokens > 0 ? view.windowTokens : null;
}
function sliderMaxOf(view, tier) {
  return TIER_PERCENT_MAX;
}
function sliderTokensOf(view, tier, percent, draft) {
  const windowTokens = windowOf(view);
  if (windowTokens === null) return null;
  const stored = view.storedPercent?.[tier];
  if (typeof stored !== "number" || !Number.isFinite(stored)) {
    if (tier === "t1") {
      const bar = view.t1BarTokens;
      if (typeof bar === "number" && Number.isFinite(bar)) return bar;
    }
    const effective = view.effective?.[tier];
    if (typeof effective === "number" && Number.isFinite(effective)) return effective;
  }
  if (tier === "t1") return tokensOfPercent(percent, windowTokens);
  if (tier === "t2") return t2LineOf(windowTokens, percent / 100);
  return tierLineOf(windowTokens, percent / 100);
}
function sliderOf(view, tier, draft = false) {
  const maxPercent = sliderMaxOf();
  const raw = percentOf(view, tier);
  const percent = raw === null ? null : Math.max(TIER_PERCENT_MIN, Math.min(maxPercent, Math.round(raw)));
  const tokens = percent === null ? null : sliderTokensOf(view, tier, percent);
  return {
    percent,
    maxPercent,
    tokens,
    text: tokens === null ? "—" : `${formatTokens(tokens)} tokens`
  };
}
function nextFireTextOf(view, language = "en") {
  if (view.stoodDown === true) {
    return language === "zh" ? "下一个 T1 触发：无；T1 已停火，折叠等压缩点执行" : "Next T1 fire: none; tier 1 is stood down and the fold waits for the compaction point";
  }
  const tokens = view.nextFireTokens;
  if (typeof tokens !== "number" || !Number.isFinite(tokens)) return null;
  return `Next T1 fire: ${formatTokens(Math.floor(tokens))} tokens`;
}
function autoPruneOf(view) {
  if (typeof view.storedAutoPrune === "boolean") return view.storedAutoPrune;
  return view.autoPrune === true;
}
function stopAutoTriggerNearCompactionOf(view) {
  if (typeof view.storedStopAutoTriggerNearCompaction === "boolean") {
    return view.storedStopAutoTriggerNearCompaction;
  }
  return view.stopAutoTriggerNearCompaction !== false;
}
function defaultsStopAutoTriggerNearCompactionOf(view) {
  return typeof view.defaultStopAutoTriggerNearCompaction === "boolean" ? view.defaultStopAutoTriggerNearCompaction : null;
}
const STOP_AUTO_TRIGGER_LABEL = {
  en: "stop auto trigger if nearing compaction",
  zh: "接近压缩点时停止自动触发"
};
const PER_MODEL_SETTINGS_HINT = {
  en: "Per-model settings are edited in opencode.json (project root, or ~/.config/opencode/opencode.json).",
  zh: "每个模型的设置写在 opencode.json 里（项目根目录，或 ~/.config/opencode/opencode.json）。"
};
function foldDueTextOf(view, language = "en") {
  if (view.foldArmed !== true) return null;
  const tokens = typeof view.foldAtTokens === "number" && Number.isFinite(view.foldAtTokens) ? ` (${formatTokens(Math.floor(view.foldAtTokens))})` : "";
  const atCompactionPoint = view.foldAtCompactionPoint === true;
  if (language === "zh") {
    return atCompactionPoint ? `折叠已排队；将在压缩点执行${tokens}` : `折叠已排队；将在下一个 T1 点执行${tokens}`;
  }
  return atCompactionPoint ? `Fold due; runs at the compaction point${tokens}` : `Fold due; runs at the next T1 point${tokens}`;
}
function menuNoticeOf(view) {
  if (typeof view.reason === "string" && view.reason !== "") return view.reason;
  if (view.tiered !== true) {
    return "Tiered compaction is off (crematorTieredCompaction); the ladder is not mounted.";
  }
  return null;
}
function debounce(run, ms) {
  let timer = null;
  const state = {
    call(...args) {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        run(...args);
      }, ms);
      if (typeof timer === "object" && timer !== null && "unref" in timer) {
        timer.unref();
      }
    },
    cancel() {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
    },
    get pending() {
      return timer !== null;
    }
  };
  return state;
}
const TIER_COPY = {
  en: {
    t1: { prefix: "T1 auto cremate every new >", suffix: "" },
    t2: { prefix: "T2 queue a fold at the compaction point if post T1 total >", suffix: "" },
    t3: { prefix: "T3 compact if post T2 total >", suffix: "" }
  },
  zh: {
    t1: { prefix: "增量每 >", suffix: "时触发 T1 自动焚化" },
    t2: { prefix: "当T1结果 >", suffix: "时排队，到压缩点再折叠古早内容" },
    t3: { prefix: "当T2结果 >", suffix: "时触发 T3 压缩古早内容" }
  }
};
function menuLanguageOf(tag) {
  return typeof tag === "string" && /^zh(?:[-_]|$)/i.test(tag.trim()) ? "zh" : "en";
}
const DEFAULTS_COPY = {
  en: {
    title: "All-sessions defaults",
    hint: "Sessions with no saved settings start here.",
    saveItem: "Save current settings as all sessions default",
    saved: "Saved as all-sessions defaults.",
    resetItem: "Reset to default",
    resetDone: "Reset: a session with no saved settings starts from the mount settings again.",
    notSet: "not set"
  },
  zh: {
    title: "所有会话默认值",
    hint: "没有保存过自身设置的会话从这里开始。",
    saveItem: "把当前设置保存为所有会话默认值",
    saved: "已保存为所有会话默认值。",
    resetItem: "重置为默认值",
    resetDone: "已重置：没有保存过自身设置的会话将重新从挂载配置开始。",
    notSet: "未设置"
  }
};
function defaultsSliderOf(view, tier) {
  const raw = view.defaultPercent?.[tier];
  const percent = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
  const tokenValue = view.defaultTokens?.[tier];
  const tokens = typeof tokenValue === "number" && Number.isFinite(tokenValue) ? tokenValue : null;
  return {
    percent,
    maxPercent: TIER_PERCENT_MAX,
    tokens,
    text: tokens === null ? "—" : `${formatTokens(tokens)} tokens`
  };
}
function defaultsAutoPruneOf(view) {
  return typeof view.defaultAutoPrune === "boolean" ? view.defaultAutoPrune : null;
}
function tierTextOf(tier, language, percent, tokens) {
  const copy = TIER_COPY[language][tier];
  const value = tokens === null ? `${percent}%` : `${percent}% (${tokens})`;
  return `${copy.prefix} ${value}${copy.suffix}`;
}
const Command = Object.freeze({
  kind: "registry",
  id: "command"
});
const ComposerPill = Object.freeze({
  kind: "registry",
  id: "composer-pill"
});
const RPC_ID = "cremator-opencode";
const SLIDER_MIN = 10;
const SLIDER_MAX = 99;
const DEFAULT_T2_PERCENT = 40;
const DEFAULT_T3_PERCENT = 40;
const WARNING_ABOVE = 40;
const T2_WARNING = "Setting T2 bar too high means T1 will do more work near the harness' native compaction point, good for maximizing context window but bad for cost savings.";
const T3_WARNING = "T3 will still try to hijack compaction, which happens earlier than the set point. Manual compaction will not be hijacked.";
const RETRY_MS = 1e3;
const POLICY_RETRY_MS = 250;
const POLICY_RETRY_LIMIT = 10;
const EVENTS = Object.freeze(["rpc.cremator-opencode.started", "rpc.cremator-opencode.ended", "rpc.cremator-opencode.failed", "rpc.cremator-opencode.applied"]);
const STARTED = EVENTS[0];
const ENDED = EVENTS[1];
const FAILED = EVENTS[2];
const APPLIED = EVENTS[3];
const MENU_BUTTON_RULE = "[data-cremator-menu='session-settings']";
const MENU_BUTTON_CSS = MENU_BUTTON_RULE + " button{box-sizing:border-box;padding:2px 8px;border:1px solid var(--v2-border-border-strong,currentColor);border-radius:var(--radius-sm,4px);background-color:var(--v2-background-bg-button-neutral,transparent);cursor:pointer;}" + MENU_BUTTON_RULE + " button:hover:not(:disabled){background-image:linear-gradient(var(--v2-overlay-simple-overlay-hover,transparent),var(--v2-overlay-simple-overlay-hover,transparent));}" + MENU_BUTTON_RULE + " button:active:not(:disabled){background-image:linear-gradient(var(--v2-overlay-simple-overlay-pressed,transparent),var(--v2-overlay-simple-overlay-pressed,transparent));}" + MENU_BUTTON_RULE + " button:focus-visible{outline:2px solid var(--v2-border-border-focus,currentColor);outline-offset:1px;}" + MENU_BUTTON_RULE + " button:disabled{cursor:not-allowed;opacity:0.5;}";
const TOKEN_FIELDS = Object.freeze(["input", "output", "reasoning"]);
const CACHE_FIELDS = Object.freeze(["read", "write"]);
const KB = 1024;
const MB = 1024 * 1024;
function isObject(value) {
  return value !== null && typeof value === "object";
}
function count(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}
function usedTokens(message) {
  if (!isObject(message)) return null;
  const tokens = message.tokens;
  if (!isObject(tokens)) return null;
  let total = 0;
  for (const field of TOKEN_FIELDS) total += count(tokens[field]);
  const cache = tokens.cache;
  for (const field of CACHE_FIELDS) total += count(isObject(cache) ? cache[field] : 0);
  return total;
}
function lastAssistantWithUsage(messages, boundaryMessageID) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  let end = messages.length;
  if (typeof boundaryMessageID === "string" && boundaryMessageID !== "") {
    const boundary = messages.findIndex((message) => isObject(message) && message.id === boundaryMessageID);
    if (boundary >= 0) end = boundary;
  }
  let start = 0;
  for (let index = end - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (isObject(message) && message.type === "compaction" && message.status === "completed") {
      start = index + 1;
      break;
    }
  }
  for (let index = end - 1; index >= start; index -= 1) {
    const message = messages[index];
    if (!isObject(message)) continue;
    if (message.type !== "assistant") continue;
    if (!isObject(message.tokens)) continue;
    return message;
  }
  return null;
}
function contextStatus(input) {
  const source = isObject(input) ? input : {};
  const used = usedTokens(lastAssistantWithUsage(source.messages, source.boundary));
  const limit = source.limit;
  if (used === null || typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
    return {
      used: null,
      limit: null,
      percent: null
    };
  }
  const percent = Math.round(used / limit * 100);
  return {
    used,
    limit,
    percent: percent < 0 ? 0 : percent > 100 ? 100 : percent
  };
}
function oneDecimal(value) {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}
function formatBytes(bytes) {
  const value = typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (value >= MB) return `${oneDecimal(value / MB)} MB`;
  if (value >= KB) return `${oneDecimal(value / KB)} KB`;
  return `${Math.round(value)} B`;
}
function passLabel(pass) {
  const source = isObject(pass) ? pass : {};
  const removals = typeof source.removals === "number" && Number.isFinite(source.removals) && source.removals > 0 ? Math.floor(source.removals) : 0;
  const bytes = typeof source.bytes === "number" && Number.isFinite(source.bytes) && source.bytes > 0 ? source.bytes : 0;
  const keptLines = whole(source.keptLines);
  const droppedLines = whole(source.droppedLines);
  const head = `${removals} ${removals === 1 ? "unit" : "units"}`;
  if (droppedLines > 0) {
    const bytesPart = bytes > 0 ? ` · ~${formatBytes(bytes)}` : "";
    return `${head}${bytesPart} · kept ${keptLines} of ${keptLines + droppedLines} lines (${droppedLines} dropped)`;
  }
  return `${head} · ~${formatBytes(bytes)}`;
}
const REFUSAL_TEXT = Object.freeze({
  "no-rows": "Nothing to cremate.",
  "no-session": "No chat request to cremate yet.",
  "no-array": "No chat request to cremate yet.",
  "ask-off": "Cremation is off for this install.",
  "ask-in-flight": "A cremation is already running.",
  "ask-standdown": "Cremation skipped: the ledger is not healthy.",
  "claimed-unit": "Nothing new to cremate.",
  "claimed-revision": "This request was already cremated.",
  "request-unreadable": "The saved request could not be read.",
  "closing": "Cremation is shutting down.",
  "no-fire": "Nothing was removed.",
  "ask-failed": "The cremation ask failed; nothing was removed.",
  "busy": "A cremation is already running."
});
function refusalText(reason) {
  const named = typeof reason === "string" && reason !== "" ? reason : "no reason given";
  return REFUSAL_TEXT[named] ?? `Cremation: ${named}.`;
}
function payload(event) {
  if (event === null || typeof event !== "object") return {};
  return event.data !== null && typeof event.data === "object" ? event.data : {};
}
function words(value, fallback) {
  return typeof value === "string" && value !== "" ? value : fallback;
}
function whole(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
function reasonOf(error) {
  return error instanceof Error ? error.message : String(error);
}
function policyUnavailable(error) {
  const message = reasonOf(error).toLowerCase();
  return message.includes("rpc is unavailable") || message.includes("rpc call failed");
}
async function readPolicy(client, sessionID) {
  let last = null;
  for (let attempt = 1; attempt <= POLICY_RETRY_LIMIT; attempt += 1) {
    try {
      return await client.rpc.call({
        rpcID: RPC_ID,
        method: "policy.get",
        input: {
          sessionID
        }
      });
    } catch (error) {
      last = error;
      if (!policyUnavailable(error) || attempt === POLICY_RETRY_LIMIT) break;
      await new Promise((resolve) => setTimeout(resolve, POLICY_RETRY_MS));
    }
  }
  throw last;
}
function outputOf(result) {
  if (result === null || typeof result !== "object") return {};
  return result.output !== null && typeof result.output === "object" ? result.output : {};
}
function entryOf(store, key) {
  const entry = store.byKey[key];
  return entry === null || typeof entry !== "object" ? void 0 : entry;
}
function update(setStore, key, mutate) {
  setStore((draft) => {
    if (draft.byKey === null || typeof draft.byKey !== "object") draft.byKey = {};
    const current = draft.byKey[key];
    if (current === null || typeof current !== "object") {
      draft.byKey[key] = {
        running: false,
        failed: null,
        last: null,
        started: false
      };
    }
    mutate(draft.byKey[key]);
  });
}
function infoOf(data, sessionID) {
  const info = data.session.get(sessionID);
  return info === null || typeof info !== "object" ? void 0 : info;
}
function limitOf(data, session, info) {
  const ref = info === void 0 ? void 0 : info.model;
  if (ref === null || typeof ref !== "object") return void 0;
  const location = info.location !== null && typeof info.location === "object" ? info.location : session.location;
  const catalog = data.location.model.list(location);
  if (catalog === void 0) return void 0;
  const match = catalog.find((entry) => entry !== null && typeof entry === "object" && entry.providerID === ref.providerID && (entry.modelID === ref.id || entry.id === ref.id));
  if (match === void 0) return void 0;
  const limit = match.limit;
  const value = limit === null || typeof limit !== "object" ? void 0 : limit.context;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : void 0;
}
function fillOf(data, session, info) {
  const boundary = info === void 0 || info.revert === void 0 || info.revert === null ? void 0 : info.revert.messageID;
  return contextStatus({
    messages: data.session.message.list(session.id),
    limit: limitOf(data, session, info),
    boundary
  });
}
let lastToastKey = "";
let lastToastAt = 0;
function toastOnce(ctx, key, description, variant) {
  const now = Date.now();
  if (lastToastKey === key && now - lastToastAt < 2e3) return;
  lastToastKey = key;
  lastToastAt = now;
  ctx.toast.show({
    title: "CREMATOR",
    description,
    variant
  });
}
function applyEvent(ctx, setStore, server, event) {
  if (event === null || typeof event !== "object") return;
  const data = payload(event);
  if (typeof data.sessionID !== "string" || data.sessionID === "") return;
  const key = `${server.id}
${data.sessionID}`;
  if (event.type === STARTED) {
    update(setStore, key, (entry) => {
      entry.running = true;
      entry.failed = null;
      entry.started = true;
    });
    return;
  }
  if (event.type === ENDED) {
    const fired = data.fired === true;
    const reason = words(data.reason, fired ? "table" : "no-fire");
    update(setStore, key, (entry) => {
      entry.running = false;
      entry.fired = fired;
      entry.reason = reason;
      entry.rows = whole(data.rows);
    });
    toastOnce(ctx, `${key}
${fired ? "fired" : reason}`, fired ? `Cremation asked ${whole(data.rows)} row(s); removals apply at the next step.` : refusalText(reason), fired ? "success" : "default");
    return;
  }
  if (event.type === FAILED) {
    const reason = words(data.reason, "no reason given");
    update(setStore, key, (entry) => {
      entry.running = false;
      entry.failed = reason;
    });
    const failure = reason === "error" || reason === "ask-failed";
    toastOnce(ctx, `${key}
${reason}`, failure ? "Cremation failed." : refusalText(reason), failure ? "error" : "default");
    return;
  }
  if (event.type === APPLIED) {
    update(setStore, key, (entry) => {
      entry.running = false;
      entry.failed = null;
      entry.last = {
        removals: whole(data.removals),
        bytes: whole(data.bytes),
        keptLines: whole(data.keptLines),
        droppedLines: whole(data.droppedLines)
      };
      entry.fired = null;
      entry.reason = null;
    });
  }
}
function sleep(ms, signal) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, {
      once: true
    });
  });
}
function ensureLoop(ctx, setStore, loops, server) {
  if (loops.has(server.id)) return;
  const controller = new AbortController();
  loops.set(server.id, controller);
  const run = async () => {
    let wait = 0;
    while (!controller.signal.aborted) {
      if (wait > 0) await sleep(wait, controller.signal);
      if (controller.signal.aborted) break;
      try {
        const events = server.client.event.subscribe({
          types: EVENTS,
          signal: controller.signal
        });
        for await (const event of events) {
          if (controller.signal.aborted) break;
          applyEvent(ctx, setStore, server, event);
        }
      } catch {
      }
      wait = RETRY_MS;
    }
    if (loops.get(server.id) === controller) loops.delete(server.id);
  };
  void run();
}
function cremate(ctx, store, setStore, session) {
  update(setStore, session.key, (entry) => {
    entry.running = true;
    entry.failed = null;
    entry.started = false;
  });
  const call = async () => {
    let last = null;
    for (let attempt = 1; attempt <= POLICY_RETRY_LIMIT; attempt += 1) {
      try {
        return await session.server.client.rpc.call({
          rpcID: RPC_ID,
          method: "cremate",
          input: {
            sessionID: session.id
          }
        });
      } catch (error) {
        last = error;
        const entry = entryOf(store, session.key);
        if (entry !== void 0 && entry.started === true) break;
        if (!policyUnavailable(error) || attempt === POLICY_RETRY_LIMIT) break;
        await new Promise((resolve) => setTimeout(resolve, POLICY_RETRY_MS));
      }
    }
    throw last;
  };
  return call().then((result) => {
    const output = outputOf(result);
    const fired = output.fired === true;
    const reason = words(output.reason, fired ? "table" : "no-fire");
    const rows = whole(output.rows);
    update(setStore, session.key, (entry) => {
      entry.running = false;
      entry.fired = fired;
      entry.reason = reason;
      entry.rows = rows;
    });
    toastOnce(ctx, `${session.server.id}
${session.id}
${fired ? "fired" : reason}`, fired ? `Cremation asked ${rows} row(s); removals apply at the next step.` : refusalText(reason), fired ? "success" : "default");
    return output;
  }).catch((error) => {
    const entry = entryOf(store, session.key);
    if (entry !== void 0 && entry.started === true) return null;
    const reason = reasonOf(error);
    update(setStore, session.key, (entry2) => {
      entry2.running = false;
      entry2.failed = reason;
    });
    ctx.toast.show({
      title: "CREMATOR",
      description: `Cremation failed: ${reason}.`,
      variant: "error"
    });
    return {
      ok: false,
      fired: false,
      reason,
      rows: 0,
      failed: true
    };
  });
}
function pillView(ctx, store, setStore, loops, input) {
  const session = input === null || typeof input !== "object" ? void 0 : input.session;
  if (session === null || typeof session !== "object") return void 0;
  const data = session.server.data;
  ensureLoop(ctx, setStore, loops, session.server);
  const entry = entryOf(store, session.key);
  const running = entry !== void 0 && entry.running === true;
  const failed = entry !== void 0 && typeof entry.failed === "string" ? entry.failed : null;
  const last = entry !== void 0 && entry.last !== null && typeof entry.last === "object" ? entry.last : null;
  const fill = fillOf(data, session, infoOf(data, session.id));
  let label;
  if (running) label = "Cremating…";
  else if (last !== null) label = passLabel(last);
  else if (fill.percent !== null) label = `${fill.percent}% ctx`;
  else label = "CREMATOR";
  const row = {
    id: "cremate",
    label: "Cremate now",
    run: () => cremate(ctx, store, setStore, session)
  };
  if (entry !== void 0 && entry.fired === false && typeof entry.reason === "string") {
    row.detail = entry.reason;
  }
  const view = {
    label,
    rows: [row]
  };
  if (label !== "CREMATOR") view.title = "CREMATOR";
  if (running) view.tone = "warning";
  else if (failed !== null) view.tone = "danger";
  else if (last !== null) view.tone = "success";
  return view;
}
function localeTagOf(ctx) {
  try {
    if (ctx && ctx.locale && typeof ctx.locale.locale === "function") {
      const tag = ctx.locale.locale();
      if (typeof tag === "string" && tag.trim() !== "") return tag;
    }
  } catch {
  }
  try {
    if (typeof navigator !== "undefined" && navigator && typeof navigator.language === "string") {
      return navigator.language;
    }
  } catch {
  }
  return "";
}
function menuOf(ctx, store, setStore, session) {
  const doc = document;
  const language = menuLanguageOf(localeTagOf(ctx));
  const root = doc.createElement("div");
  root.setAttribute("data-cremator-menu", "session-settings");
  root.style.cssText = "display:flex;flex-direction:column;gap:10px;width:100%;min-width:0;max-width:none;box-sizing:border-box;padding:2px;font:inherit;color:inherit;";
  const shape = doc.createElement("style");
  shape.textContent = MENU_BUTTON_CSS;
  root.appendChild(shape);
  const title = doc.createElement("div");
  title.textContent = "Session settings";
  title.style.cssText = "font-weight:600;";
  root.appendChild(title);
  const notice = doc.createElement("div");
  notice.hidden = true;
  notice.style.cssText = "font-size:11px;line-height:1.4;opacity:0.8;";
  root.appendChild(notice);
  const rows = {};
  const sliders = doc.createElement("div");
  sliders.style.cssText = "display:flex;flex-direction:column;gap:8px;";
  root.appendChild(sliders);
  function fallbackPercentOf(tier) {
    if (tier === "t2") return DEFAULT_T2_PERCENT;
    if (tier === "t3") return DEFAULT_T3_PERCENT;
    return SLIDER_MIN;
  }
  function hostCapTextOf(next) {
    const tokens = next?.hostPointTokens;
    if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return "";
    return ` · Harness' native compaction point: ${formatTokens(tokens)} tokens`;
  }
  function addSlider(tier) {
    const copy = TIER_COPY[language][tier];
    const box = doc.createElement("div");
    box.style.cssText = "display:flex;flex-direction:column;gap:2px;";
    const head = doc.createElement("div");
    head.style.cssText = "display:flex;flex-wrap:wrap;gap:4px;font-size:12px;";
    const name = doc.createElement("span");
    name.textContent = copy.prefix;
    const value = doc.createElement("span");
    value.style.cssText = "font-variant-numeric:tabular-nums;opacity:0.8;";
    const suffix = doc.createElement("span");
    suffix.textContent = copy.suffix;
    head.append(name, value, suffix);
    const input = doc.createElement("input");
    input.type = "range";
    input.min = String(SLIDER_MIN);
    input.max = String(SLIDER_MAX);
    input.step = "1";
    input.value = String(fallbackPercentOf(tier));
    input.disabled = true;
    input.setAttribute("aria-label", copy.prefix);
    input.style.cssText = "width:100%;accent-color:currentColor;";
    const tokens = doc.createElement("div");
    tokens.style.cssText = "font-size:11px;font-variant-numeric:tabular-nums;opacity:0.7;";
    const warning = doc.createElement("div");
    warning.hidden = true;
    warning.setAttribute("role", "note");
    warning.style.cssText = "font-size:11px;line-height:1.4;color:var(--dsh-danger,#d9534f);";
    box.append(head, input, tokens, warning);
    sliders.appendChild(box);
    rows[tier] = {
      input,
      value,
      suffix,
      tokens,
      name,
      warning
    };
    input.addEventListener("input", () => {
      const percent = Math.max(SLIDER_MIN, Math.min(SLIDER_MAX, Math.round(Number(input.value) || SLIDER_MIN)));
      paint(tier, percent);
      queue(`${tier}Percent`, percent);
    });
  }
  addSlider("t1");
  addSlider("t2");
  addSlider("t3");
  const autoRow = doc.createElement("label");
  autoRow.style.cssText = "display:flex;align-items:center;gap:6px;font-size:12px;";
  const auto = doc.createElement("input");
  auto.type = "checkbox";
  auto.disabled = true;
  const autoText = doc.createElement("span");
  autoText.textContent = "Auto cremate";
  auto.setAttribute("aria-label", "Auto cremate");
  autoRow.append(auto, autoText);
  autoRow.setAttribute("title", PER_MODEL_SETTINGS_HINT[language]);
  const stopNearRow = doc.createElement("label");
  stopNearRow.style.cssText = "display:flex;align-items:center;gap:6px;font-size:12px;";
  const stopNear = doc.createElement("input");
  stopNear.type = "checkbox";
  stopNear.disabled = true;
  const stopNearText = doc.createElement("span");
  stopNearText.textContent = STOP_AUTO_TRIGGER_LABEL[language];
  stopNear.setAttribute("aria-label", STOP_AUTO_TRIGGER_LABEL[language]);
  stopNearRow.append(stopNear, stopNearText);
  root.appendChild(autoRow);
  root.appendChild(stopNearRow);
  auto.addEventListener("change", () => {
    queue("autoPrune", auto.checked);
  });
  stopNear.addEventListener("change", () => {
    queue("stopAutoTriggerNearCompaction", stopNear.checked);
  });
  const defaultsCopy = DEFAULTS_COPY[language];
  const defaultsBusyCopy = language === "zh" ? "未写入：另一个默认设置写入仍在进行中。该写入完成后此项恢复可用。" : "Not written: another defaults write is still in flight. This item works again when that write lands.";
  const defaultsResetWaitCopy = language === "zh" ? "重置为默认值：等待 150 毫秒，让此前的拖动先落地。" : "Reset to default: waiting 150 ms, so a drag made just before this click lands first.";
  function defaultsWriteFailed(item, reason) {
    return language === "zh" ? `${item === "save" ? "保存失败" : "重置失败"}：${reasonOf(reason)}。` : `${item === "save" ? "Save failed" : "Reset failed"}: ${reasonOf(reason)}.`;
  }
  let defaultsWriteOpen = false;
  function beginDefaultsWrite() {
    if (defaultsWriteOpen) return false;
    defaultsWriteOpen = true;
    return true;
  }
  function endDefaultsWrite() {
    defaultsWriteOpen = false;
  }
  const defaultsToggle = doc.createElement("button");
  defaultsToggle.type = "button";
  defaultsToggle.textContent = defaultsCopy.title;
  defaultsToggle.setAttribute("aria-expanded", "false");
  defaultsToggle.style.cssText = "font-size:12px;text-align:left;";
  root.appendChild(defaultsToggle);
  const defaultsBox = doc.createElement("div");
  defaultsBox.hidden = true;
  defaultsBox.setAttribute("data-cremator-defaults", "all-sessions");
  defaultsBox.style.cssText = "display:flex;flex-direction:column;gap:8px;padding-top:6px;border-top:1px solid currentColor;";
  root.appendChild(defaultsBox);
  const defaultsHint = doc.createElement("div");
  defaultsHint.textContent = defaultsCopy.hint;
  defaultsHint.style.cssText = "font-size:11px;line-height:1.4;opacity:0.7;";
  defaultsBox.appendChild(defaultsHint);
  const defaultRows = {};
  let defaultsAuto = null;
  let defaultsAutoValue = null;
  let defaultsStopNear = null;
  let defaultsStopNearValue = null;
  let defaultsBuilt = false;
  let defaultsView = null;
  const nextFire = doc.createElement("div");
  nextFire.hidden = true;
  nextFire.style.cssText = "font-size:11px;font-variant-numeric:tabular-nums;opacity:0.8;";
  root.appendChild(nextFire);
  const foldDue = doc.createElement("div");
  foldDue.hidden = true;
  foldDue.style.cssText = "font-size:11px;font-variant-numeric:tabular-nums;opacity:0.8;";
  root.appendChild(foldDue);
  const lastPass = doc.createElement("div");
  lastPass.style.cssText = "font-size:11px;opacity:0.8;";
  root.appendChild(lastPass);
  const actions = doc.createElement("div");
  actions.style.cssText = "display:flex;gap:6px;flex-wrap:wrap;";
  root.appendChild(actions);
  const cremateButton = doc.createElement("button");
  cremateButton.type = "button";
  cremateButton.textContent = "T1 cremate now";
  cremateButton.style.cssText = "flex:1;";
  const cremateT2Button = doc.createElement("button");
  cremateT2Button.type = "button";
  cremateT2Button.textContent = "T2 cremate at next compaction";
  cremateT2Button.style.cssText = "flex:1;";
  const resetButton = doc.createElement("button");
  resetButton.type = "button";
  resetButton.textContent = "Reset";
  resetButton.disabled = true;
  resetButton.style.cssText = "flex:1;";
  const saveDefaultsButton = doc.createElement("button");
  saveDefaultsButton.type = "button";
  saveDefaultsButton.textContent = defaultsCopy.saveItem;
  saveDefaultsButton.disabled = true;
  saveDefaultsButton.style.cssText = "flex-basis:100%;";
  const resetDefaultsButton = doc.createElement("button");
  resetDefaultsButton.type = "button";
  resetDefaultsButton.textContent = defaultsCopy.resetItem;
  resetDefaultsButton.disabled = true;
  resetDefaultsButton.style.cssText = "flex-basis:100%;";
  actions.append(cremateButton, cremateT2Button, resetButton, saveDefaultsButton, resetDefaultsButton);
  const defaultsSaved = doc.createElement("div");
  defaultsSaved.hidden = true;
  defaultsSaved.setAttribute("role", "status");
  defaultsSaved.style.cssText = "font-size:11px;line-height:1.4;opacity:0.8;";
  root.appendChild(defaultsSaved);
  const error = doc.createElement("div");
  error.hidden = true;
  error.style.cssText = "font-size:11px;line-height:1.4;color:var(--dsh-danger,#d9534f);";
  root.appendChild(error);
  let view = null;
  let pending = {};
  let writeSeq = 0;
  const flush = debounce(() => {
    const body = pending;
    pending = {};
    write(body, false);
  }, 150);
  function setError(text) {
    error.hidden = text === "";
    error.textContent = text;
    if (text !== "") showSaved("");
  }
  function lastPassText() {
    const entry = entryOf(store, session.key);
    const last = entry !== void 0 && entry.last !== null && typeof entry.last === "object" ? entry.last : null;
    if (entry !== void 0 && entry.fired === true) {
      return `Last pass: asked ${whole(entry.rows)} row(s).`;
    }
    if (last !== null) return `Last pass: ${passLabel(last)}`;
    if (entry !== void 0 && typeof entry.failed === "string") {
      return `Last pass failed: ${entry.failed}.`;
    }
    if (entry !== void 0 && entry.fired === false && typeof entry.reason === "string") {
      return `Last pass: ${refusalText(entry.reason)}`;
    }
    return "Last pass: none yet.";
  }
  function paintRow(tier, slider) {
    const row = rows[tier];
    const stored = slider.percent;
    const shown = stored === null ? fallbackPercentOf(tier) : stored;
    const percent = Math.max(SLIDER_MIN, Math.min(slider.maxPercent, Math.round(shown)));
    row.input.min = String(SLIDER_MIN);
    row.input.max = String(slider.maxPercent);
    row.input.value = String(percent);
    const shownTokens = slider.tokens === null ? null : slider.text;
    row.value.textContent = stored === null && tier === "t1" ? "not set" : `${percent}%${shownTokens === null ? "" : ` (${shownTokens})`}`;
    row.tokens.textContent = slider.tokens === null ? slider.text : `currently ${slider.text}`;
    const tip = tierTextOf(tier, language, percent, shownTokens) + (tier === "t3" ? hostCapTextOf(view) : "");
    row.name.setAttribute("title", tip);
    row.input.setAttribute("title", tip);
    row.input.setAttribute("aria-valuetext", `${percent}%${shownTokens === null ? "" : ` (${shownTokens})`}`);
    const warning = tier === "t2" ? T2_WARNING : tier === "t3" ? T3_WARNING : null;
    const show = warning !== null && percent > WARNING_ABOVE;
    const warningText = show ? warning : "";
    if (row.warning.hidden !== !show) row.warning.hidden = !show;
    if (row.warning.textContent !== warningText) row.warning.textContent = warningText;
  }
  function paint(tier, percent) {
    const probe = {
      ...view === null ? {
        ok: true,
        tiered: false,
        autoPrune: false,
        maxPercent: {}
      } : view,
      storedPercent: {
        ...view !== null && view.storedPercent ? view.storedPercent : {},
        [tier]: percent
      }
    };
    paintRow(tier, sliderOf(probe, tier, true));
  }
  function applyView(next) {
    view = next;
    const on = next.tiered === true;
    for (const tier of ["t1", "t2", "t3"]) {
      const row = rows[tier];
      paintRow(tier, sliderOf(next, tier));
      row.input.disabled = !on;
    }
    auto.checked = autoPruneOf(next);
    auto.disabled = !on;
    stopNear.checked = stopAutoTriggerNearCompactionOf(next);
    stopNear.disabled = !on;
    resetButton.disabled = !on;
    saveDefaultsButton.disabled = !on;
    resetDefaultsButton.disabled = !on;
    const fire = nextFireTextOf(next, language);
    nextFire.hidden = fire === null;
    nextFire.textContent = fire === null ? "" : fire;
    const fold = foldDueTextOf(next, language);
    foldDue.hidden = fold === null;
    foldDue.textContent = fold === null ? "" : fold;
    const line = on ? null : menuNoticeOf(next);
    notice.hidden = line === null;
    notice.textContent = line === null ? "" : line;
    lastPass.textContent = lastPassText();
  }
  function write(body, reset) {
    const seq = ++writeSeq;
    session.server.client.rpc.call({
      rpcID: RPC_ID,
      method: "policy.set",
      input: {
        sessionID: session.id,
        ...body
      }
    }).then((result) => {
      if (seq !== writeSeq) return;
      const output = outputOf(result);
      if (output.ok === true) {
        setError("");
        if (Object.keys(pending).length === 0) applyView(output);
        return;
      }
      setError(typeof output.reason === "string" && output.reason !== "" ? output.reason : "The write was refused.");
    }).catch((reason) => {
      if (seq !== writeSeq) return;
      setError(`Save failed: ${reasonOf(reason)}.`);
    });
    if (reset === true) flush.cancel();
  }
  function queue(field, value) {
    pending = {
      ...pending,
      [field]: value
    };
    flush.call();
  }
  function paintDefaultRow(tier, slider) {
    const row = defaultRows[tier];
    if (row === void 0) return;
    row.input.min = String(SLIDER_MIN);
    row.input.max = String(slider.maxPercent);
    const stored = slider.percent;
    if (stored === null) {
      row.input.value = String(fallbackPercentOf(tier));
      row.value.textContent = defaultsCopy.notSet;
      row.tokens.textContent = defaultsCopy.notSet;
      row.input.setAttribute("aria-valuetext", defaultsCopy.notSet);
      return;
    }
    const percent = Math.max(SLIDER_MIN, Math.min(slider.maxPercent, Math.round(stored)));
    row.input.value = String(percent);
    row.value.textContent = `${percent}%${slider.tokens === null ? "" : ` (${slider.text})`}`;
    row.tokens.textContent = slider.tokens === null ? slider.text : `default: ${slider.text}`;
    row.input.setAttribute("aria-valuetext", row.value.textContent);
  }
  function paintDefaults() {
    if (!defaultsBuilt || defaultsView === null) return;
    const on = defaultsView.tiered === true;
    for (const tier of ["t1", "t2", "t3"]) {
      paintDefaultRow(tier, defaultsSliderOf(defaultsView, tier));
      defaultRows[tier].input.disabled = !on;
    }
    if (defaultsAuto !== null) {
      const storedAuto = defaultsAutoPruneOf(defaultsView);
      defaultsAuto.checked = storedAuto === true;
      defaultsAuto.disabled = !on;
      if (defaultsAutoValue !== null) {
        const text = storedAuto === null ? defaultsCopy.notSet : "";
        if (defaultsAutoValue.textContent !== text) defaultsAutoValue.textContent = text;
      }
    }
    if (defaultsStopNear !== null) {
      const storedStopNear = defaultsStopAutoTriggerNearCompactionOf(defaultsView);
      defaultsStopNear.checked = storedStopNear === true;
      defaultsStopNear.disabled = !on;
      if (defaultsStopNearValue !== null) {
        const text = storedStopNear === null ? defaultsCopy.notSet : "";
        if (defaultsStopNearValue.textContent !== text) defaultsStopNearValue.textContent = text;
      }
    }
    saveDefaultsButton.disabled = !on;
    resetDefaultsButton.disabled = !on;
  }
  function buildDefaults() {
    if (defaultsBuilt) return;
    defaultsBuilt = true;
    for (const tier of ["t1", "t2", "t3"]) {
      const copy = TIER_COPY[language][tier];
      const box = doc.createElement("div");
      box.style.cssText = "display:flex;flex-direction:column;gap:2px;";
      const head = doc.createElement("div");
      head.style.cssText = "display:flex;flex-wrap:wrap;gap:4px;font-size:12px;";
      const name = doc.createElement("span");
      name.textContent = copy.prefix;
      const value = doc.createElement("span");
      value.style.cssText = "font-variant-numeric:tabular-nums;opacity:0.8;";
      const suffix = doc.createElement("span");
      suffix.textContent = copy.suffix;
      head.append(name, value, suffix);
      const input = doc.createElement("input");
      input.type = "range";
      input.min = String(SLIDER_MIN);
      input.max = String(SLIDER_MAX);
      input.step = "1";
      input.value = String(fallbackPercentOf(tier));
      input.disabled = true;
      input.setAttribute("aria-label", `${defaultsCopy.title}: ${copy.prefix}`);
      input.setAttribute("data-cremator-default", tier);
      input.style.cssText = "width:100%;accent-color:currentColor;";
      const tokens = doc.createElement("div");
      tokens.style.cssText = "font-size:11px;font-variant-numeric:tabular-nums;opacity:0.7;";
      box.append(head, input, tokens);
      defaultsBox.appendChild(box);
      defaultRows[tier] = {
        input,
        value,
        tokens
      };
      input.addEventListener("input", () => {
        const percent = Math.max(SLIDER_MIN, Math.min(SLIDER_MAX, Math.round(Number(input.value) || SLIDER_MIN)));
        value.textContent = `${percent}%`;
        queueDefault(`${tier}Percent`, percent);
      });
    }
    const autoLabel = doc.createElement("label");
    autoLabel.style.cssText = "display:flex;align-items:center;gap:6px;font-size:12px;";
    const autoInput = doc.createElement("input");
    autoInput.type = "checkbox";
    autoInput.disabled = true;
    autoInput.setAttribute("aria-label", `${defaultsCopy.title}: Auto cremate`);
    autoInput.setAttribute("data-cremator-default", "auto");
    const autoText2 = doc.createElement("span");
    autoText2.textContent = "Auto cremate";
    const autoValue = doc.createElement("span");
    autoValue.style.cssText = "font-size:11px;opacity:0.7;";
    autoValue.setAttribute("data-cremator-default-value", "auto");
    autoLabel.append(autoInput, autoText2, autoValue);
    defaultsBox.appendChild(autoLabel);
    defaultsAuto = autoInput;
    defaultsAutoValue = autoValue;
    autoInput.addEventListener("change", () => {
      queueDefault("autoPrune", autoInput.checked);
    });
    const stopNearLabel = doc.createElement("label");
    stopNearLabel.style.cssText = "display:flex;align-items:center;gap:6px;font-size:12px;";
    const stopNearInput = doc.createElement("input");
    stopNearInput.type = "checkbox";
    stopNearInput.disabled = true;
    stopNearInput.setAttribute("aria-label", `${defaultsCopy.title}: ${STOP_AUTO_TRIGGER_LABEL[language]}`);
    stopNearInput.setAttribute("data-cremator-default", "stop-near");
    const stopNearTextIn = doc.createElement("span");
    stopNearTextIn.textContent = STOP_AUTO_TRIGGER_LABEL[language];
    const stopNearValue = doc.createElement("span");
    stopNearValue.style.cssText = "font-size:11px;opacity:0.7;";
    stopNearValue.setAttribute("data-cremator-default-value", "stop-near");
    stopNearLabel.append(stopNearInput, stopNearTextIn, stopNearValue);
    defaultsBox.appendChild(stopNearLabel);
    defaultsStopNear = stopNearInput;
    defaultsStopNearValue = stopNearValue;
    stopNearInput.addEventListener("change", () => {
      queueDefault("stopAutoTriggerNearCompaction", stopNearInput.checked);
    });
    paintDefaults();
  }
  let defaultsPending = {};
  let defaultsSeq = 0;
  const flushDefaults = debounce(() => {
    if (defaultsWriteOpen) {
      defaultsPending = {};
      showSaved("");
      setError(defaultsBusyCopy);
      paintDefaults();
      return;
    }
    const body = defaultsPending;
    defaultsPending = {};
    writeDefaults(body);
  }, 150);
  let resetDefaultsQueued = false;
  const queueResetDefaults = debounce(() => {
    resetDefaultsQueued = false;
    resetDefaultsButton.textContent = defaultsCopy.resetItem;
    runResetDefaults();
  }, 150);
  function queueDefault(field, value) {
    if (defaultsWriteOpen) {
      showSaved("");
      setError(defaultsBusyCopy);
      paintDefaults();
      return;
    }
    defaultsPending = {
      ...defaultsPending,
      [field]: value
    };
    flushDefaults.call();
  }
  function showSaved(text) {
    defaultsSaved.hidden = text === "";
    defaultsSaved.textContent = text;
  }
  function writeDefaults(body) {
    const seq = ++defaultsSeq;
    return session.server.client.rpc.call({
      rpcID: RPC_ID,
      method: "policy.setDefaults",
      input: {
        sessionID: session.id,
        ...body
      }
    }).then((result) => {
      if (seq !== defaultsSeq) return;
      const output = outputOf(result);
      if (output.ok === true) {
        setError("");
        showSaved(defaultsCopy.saved);
        defaultsView = output;
        paintDefaults();
        if (Object.keys(pending).length === 0) applyView(output);
        return;
      }
      showSaved("");
      setError(typeof output.reason === "string" && output.reason !== "" ? output.reason : "The write was refused.");
    }).catch((reason) => {
      if (seq !== defaultsSeq) return;
      showSaved("");
      setError(`Save failed: ${reasonOf(reason)}.`);
    });
  }
  defaultsToggle.addEventListener("click", () => {
    buildDefaults();
    const open = defaultsBox.hidden;
    defaultsBox.hidden = !open;
    defaultsToggle.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) paintDefaults();
  });
  saveDefaultsButton.addEventListener("click", () => {
    if (!beginDefaultsWrite()) {
      showSaved("");
      setError(defaultsBusyCopy);
      return;
    }
    defaultsPending = {};
    flushDefaults.cancel();
    saveDefaultsButton.disabled = true;
    let done;
    try {
      done = writeDefaults({
        fromSession: true
      });
    } catch (reason) {
      endDefaultsWrite();
      saveDefaultsButton.disabled = view === null || view.tiered !== true;
      showSaved("");
      setError(defaultsWriteFailed("save", reason));
      return;
    }
    done.finally(() => {
      endDefaultsWrite();
      saveDefaultsButton.disabled = view === null || view.tiered !== true;
    });
  });
  function clearDefaults() {
    const seq = ++defaultsSeq;
    return session.server.client.rpc.call({
      rpcID: RPC_ID,
      method: "policy.setDefaults",
      input: {
        sessionID: session.id,
        clear: true
      }
    }).then((result) => {
      if (seq !== defaultsSeq) return;
      const output = outputOf(result);
      if (output.ok === true) {
        setError("");
        showSaved(defaultsCopy.resetDone);
        defaultsView = output;
        paintDefaults();
        if (Object.keys(pending).length === 0) applyView(output);
        return;
      }
      showSaved("");
      setError(typeof output.reason === "string" && output.reason !== "" ? output.reason : "The reset was refused.");
    }).catch((reason) => {
      if (seq !== defaultsSeq) return;
      showSaved("");
      setError(`Reset failed: ${reasonOf(reason)}.`);
    });
  }
  resetDefaultsButton.addEventListener("click", () => {
    if (resetDefaultsQueued) {
      showSaved("");
      setError(defaultsResetWaitCopy);
      return;
    }
    if (defaultsWriteOpen) {
      showSaved("");
      setError(defaultsBusyCopy);
      return;
    }
    resetDefaultsQueued = true;
    resetDefaultsButton.textContent = defaultsResetWaitCopy;
    showSaved("");
    setError("");
    queueResetDefaults.call();
  });
  function runResetDefaults() {
    if (!beginDefaultsWrite()) {
      showSaved("");
      setError(defaultsBusyCopy);
      return;
    }
    defaultsPending = {};
    flushDefaults.cancel();
    resetDefaultsButton.disabled = true;
    let done;
    try {
      done = clearDefaults();
    } catch (reason) {
      endDefaultsWrite();
      resetDefaultsButton.disabled = view === null || view.tiered !== true;
      showSaved("");
      setError(defaultsWriteFailed("reset", reason));
      return;
    }
    done.finally(() => {
      endDefaultsWrite();
      resetDefaultsButton.disabled = view === null || view.tiered !== true;
    });
  }
  cremateButton.addEventListener("click", () => {
    cremateButton.disabled = true;
    cremate(ctx, store, setStore, session).then((output) => {
      if (output === null) return;
      lastPass.textContent = output !== null && typeof output === "object" && output.fired === true ? `Last pass: asked ${whole(output.rows)} row(s).` : `Last pass: ${refusalText(output !== null && typeof output === "object" ? output.reason : void 0)}`;
    }).finally(() => {
      cremateButton.disabled = false;
    });
  });
  cremateT2Button.addEventListener("click", () => {
    cremateT2Button.disabled = true;
    session.server.client.rpc.call({
      rpcID: RPC_ID,
      method: "cremateT2",
      input: {
        sessionID: session.id
      }
    }).then((result) => {
      const output = outputOf(result);
      lastPass.textContent = output.reason === "ordered" ? "T2 cremate at next compaction: ordered; the fold lands at this chat's next compaction." : "T2 cremate at next compaction: " + refusalText(output.reason) + ".";
    }).catch((error2) => {
      lastPass.textContent = "T2 cremate at next compaction failed: " + reasonOf(error2) + ".";
    }).finally(() => {
      cremateT2Button.disabled = false;
    });
  });
  resetButton.addEventListener("click", () => {
    pending = {};
    flush.cancel();
    write({
      clear: true
    }, true);
  });
  lastPass.textContent = lastPassText();
  notice.hidden = false;
  notice.textContent = "Loading settings…";
  readPolicy(session.server.client, session.id).then((result) => {
    const output = outputOf(result);
    if (output.ok !== true) {
      const reason = typeof output.reason === "string" && output.reason !== "" ? output.reason : "the server refused the read";
      notice.hidden = true;
      notice.textContent = "";
      setError(`Settings unavailable: ${reason}.`);
      return;
    }
    setError("");
    defaultsView = output;
    paintDefaults();
    applyView(output);
  }).catch((reason) => {
    notice.hidden = true;
    notice.textContent = "";
    setError(`Settings unavailable: ${reasonOf(reason)}.`);
  });
  return root;
}
const plugin = {
  setup(ctx) {
    const [store, setStore] = ctx.storage.memory("cremator-status", {
      initial: {
        byKey: {}
      }
    });
    const loops = /* @__PURE__ */ new Map();
    const discover = () => {
      if (ctx.servers === void 0 || typeof ctx.servers.list !== "function") return;
      for (const id of ctx.servers.list()) {
        const server = ctx.servers.get(id);
        if (server !== void 0 && server !== null) ensureLoop(ctx, setStore, loops, server);
      }
    };
    discover();
    const discovery = setInterval(discover, 1e3);
    if (typeof discovery.unref === "function") discovery.unref();
    const removeCommand = ctx.add(Command, () => ({
      id: "cremate",
      title: "Cremate memory trash",
      description: "Remove provably useless parts of this chat now.",
      keywords: "memory context remove prune",
      group: "CREMATOR",
      section: "session",
      slash: {
        name: "cremate"
      },
      run() {
        const session = ctx.sessions.current();
        if (session === void 0) return false;
        cremate(ctx, store, setStore, session);
        return void 0;
      }
    }));
    const removePill = ctx.add(ComposerPill, () => ({
      id: "cremator-status",
      order: 10,
      show(input) {
        return pillView(ctx, store, setStore, loops, input);
      },
      menu(input) {
        return menuOf(ctx, store, setStore, input.session);
      }
    }));
    return () => {
      clearInterval(discovery);
      removeCommand();
      removePill();
      for (const controller of loops.values()) controller.abort();
      loops.clear();
    };
  }
};
exports.default = plugin;
