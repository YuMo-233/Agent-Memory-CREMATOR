
import {
  formatTokens, t2LineOf, tierLineOf, tokensOfPercent, TIER_PERCENT_MAX, TIER_PERCENT_MIN,
} from './tier-policy.js';
import type { OpencodePolicyPercents, OpencodePolicyView } from './tier-policy.js';

export const MENU_TIERS = Object.freeze(['t1', 't2', 't3'] as const);
export type MenuTier = typeof MENU_TIERS[number];

export interface PolicyMenuSlider {
  readonly percent: number | null;
  readonly maxPercent: number;
  readonly tokens: number | null;
  readonly text: string;
}

function percentOf(view: OpencodePolicyView, tier: MenuTier, draft: boolean): number | null {
  const stored: OpencodePolicyPercents | undefined = view.storedPercent;
  const storedValue = stored === undefined ? undefined : stored[tier];
  if (typeof storedValue === 'number' && Number.isFinite(storedValue)) {
    return storedValue;
  }
  const effective = view.effectivePercent;
  const value = effective === undefined ? undefined : effective[tier];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function windowOf(view: OpencodePolicyView): number | null {
  return typeof view.windowTokens === 'number' && Number.isFinite(view.windowTokens)
    && view.windowTokens > 0 ? view.windowTokens : null;
}

export function sliderMaxOf(view: OpencodePolicyView, tier: MenuTier): number {
  void view;
  void tier;
  return TIER_PERCENT_MAX;
}

function sliderTokensOf(
  view: OpencodePolicyView,
  tier: MenuTier,
  percent: number,
  draft: boolean,
): number | null {
  const windowTokens = windowOf(view);
  if (windowTokens === null) return null;
  void draft;
  const stored = view.storedPercent?.[tier];
  if (typeof stored !== 'number' || !Number.isFinite(stored)) {
    if (tier === 't1') {
      const bar = view.t1BarTokens;
      if (typeof bar === 'number' && Number.isFinite(bar)) return bar;
    }
    const effective = view.effective?.[tier];
    if (typeof effective === 'number' && Number.isFinite(effective)) return effective;
  }
  if (tier === 't1') return tokensOfPercent(percent, windowTokens);
  if (tier === 't2') return t2LineOf(windowTokens, percent / 100);
  return tierLineOf(windowTokens, percent / 100);
}

export function sliderOf(
  view: OpencodePolicyView,
  tier: MenuTier,
  draft = false,
): PolicyMenuSlider {
  const maxPercent = sliderMaxOf(view, tier);
  const raw = percentOf(view, tier, draft);
  const percent = raw === null ? null : Math.max(TIER_PERCENT_MIN, Math.min(maxPercent, Math.round(raw)));
  const tokens = percent === null ? null : sliderTokensOf(view, tier, percent, draft);
  return {
    percent,
    maxPercent,
    tokens,
    text: tokens === null ? '—' : `${formatTokens(tokens)} tokens`,
  };
}

export function nextFireTextOf(
  view: OpencodePolicyView,
  language: MenuLanguage = 'en',
): string | null {
  if (view.stoodDown === true) {
    return language === 'zh'
      ? '下一个 T1 触发：无；T1 已停火，折叠等压缩点执行'
      : 'Next T1 fire: none; tier 1 is stood down and the fold waits for the compaction point';
  }
  const tokens = view.nextFireTokens;
  if (typeof tokens !== 'number' || !Number.isFinite(tokens)) return null;
  return `Next T1 fire: ${formatTokens(Math.floor(tokens))} tokens`;
}

export function autoPruneOf(view: OpencodePolicyView): boolean {
  if (typeof view.storedAutoPrune === 'boolean') return view.storedAutoPrune;
  return view.autoPrune === true;
}

export function stopAutoTriggerNearCompactionOf(view: OpencodePolicyView): boolean {
  if (typeof view.storedStopAutoTriggerNearCompaction === 'boolean') {
    return view.storedStopAutoTriggerNearCompaction;
  }
  return view.stopAutoTriggerNearCompaction !== false;
}

export function defaultsStopAutoTriggerNearCompactionOf(
  view: OpencodePolicyView,
): boolean | null {
  return typeof view.defaultStopAutoTriggerNearCompaction === 'boolean'
    ? view.defaultStopAutoTriggerNearCompaction
    : null;
}

export const STOP_AUTO_TRIGGER_LABEL: Readonly<Record<MenuLanguage, string>> = {
  en: 'stop auto trigger if nearing compaction',
  zh: '接近压缩点时停止自动触发',
};

export const PER_MODEL_SETTINGS_HINT: Readonly<Record<MenuLanguage, string>> = {
  en: 'Per-model settings are edited in opencode.json (project root, or ~/.config/opencode/opencode.json).',
  zh: '每个模型的设置写在 opencode.json 里（项目根目录，或 ~/.config/opencode/opencode.json）。',
};

export function foldDueTextOf(
  view: OpencodePolicyView,
  language: MenuLanguage = 'en',
): string | null {
  if (view.foldArmed !== true) return null;
  const tokens = typeof view.foldAtTokens === 'number' && Number.isFinite(view.foldAtTokens)
    ? ` (${formatTokens(Math.floor(view.foldAtTokens))})` : '';
  const atCompactionPoint = view.foldAtCompactionPoint === true;
  if (language === 'zh') {
    return atCompactionPoint
      ? `折叠已排队；将在压缩点执行${tokens}`
      : `折叠已排队；将在下一个 T1 点执行${tokens}`;
  }
  return atCompactionPoint
    ? `Fold due; runs at the compaction point${tokens}`
    : `Fold due; runs at the next T1 point${tokens}`;
}

export function menuNoticeOf(view: OpencodePolicyView): string | null {
  if (typeof view.reason === 'string' && view.reason !== '') return view.reason;
  if (view.tiered !== true) {
    return 'Tiered compaction is off (crematorTieredCompaction); the ladder is not mounted.';
  }
  return null;
}

export interface Debounced<A extends readonly unknown[]> {
  call(...args: A): void;
  cancel(): void;
  readonly pending: boolean;
}

export function debounce<A extends readonly unknown[]>(
  run: (...args: A) => void,
  ms: number,
): Debounced<A> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const state = {
    call(...args: A): void {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        run(...args);
      }, ms);
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
        (timer as { unref: () => void }).unref();
      }
    },
    cancel(): void {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
    },
    get pending(): boolean {
      return timer !== null;
    },
  };
  return state;
}

export type MenuLanguage = 'zh' | 'en';

export interface TierCopy {
  prefix: string;
  suffix: string;
}

export const TIER_COPY: Readonly<Record<MenuLanguage, Readonly<Record<MenuTier, TierCopy>>>> = {
  en: {
    t1: { prefix: 'T1 auto cremate every new >', suffix: '' },
    t2: { prefix: 'T2 queue a fold at the compaction point if post T1 total >', suffix: '' },
    t3: { prefix: 'T3 compact if post T2 total >', suffix: '' },
  },
  zh: {
    t1: { prefix: '增量每 >', suffix: '时触发 T1 自动焚化' },
    t2: { prefix: '当T1结果 >', suffix: '时排队，到压缩点再折叠古早内容' },
    t3: { prefix: '当T2结果 >', suffix: '时触发 T3 压缩古早内容' },
  },
};

export function menuLanguageOf(tag: string | null | undefined): MenuLanguage {
  return typeof tag === 'string' && /^zh(?:[-_]|$)/i.test(tag.trim()) ? 'zh' : 'en';
}

export interface DefaultsCopy {
  readonly title: string;
  readonly hint: string;
  readonly saveItem: string;
  readonly saved: string;
  readonly resetItem: string;
  readonly resetDone: string;
  readonly notSet: string;
}

export const DEFAULTS_COPY: Readonly<Record<MenuLanguage, DefaultsCopy>> = {
  en: {
    title: 'All-sessions defaults',
    hint: 'Sessions with no saved settings start here.',
    saveItem: 'Save current settings as all sessions default',
    saved: 'Saved as all-sessions defaults.',
    resetItem: 'Reset to default',
    resetDone: 'Reset: a session with no saved settings starts from the mount settings again.',
    notSet: 'not set',
  },
  zh: {
    title: '所有会话默认值',
    hint: '没有保存过自身设置的会话从这里开始。',
    saveItem: '把当前设置保存为所有会话默认值',
    saved: '已保存为所有会话默认值。',
    resetItem: '重置为默认值',
    resetDone: '已重置：没有保存过自身设置的会话将重新从挂载配置开始。',
    notSet: '未设置',
  },
};

export function defaultsSliderOf(view: OpencodePolicyView, tier: MenuTier): PolicyMenuSlider {
  const raw: number | undefined = view.defaultPercent?.[tier];
  const percent = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
  const tokenValue: number | undefined = view.defaultTokens?.[tier];
  const tokens = typeof tokenValue === 'number' && Number.isFinite(tokenValue) ? tokenValue : null;
  return {
    percent,
    maxPercent: TIER_PERCENT_MAX,
    tokens,
    text: tokens === null ? '—' : `${formatTokens(tokens)} tokens`,
  };
}

export function defaultsAutoPruneOf(view: OpencodePolicyView): boolean | null {
  return typeof view.defaultAutoPrune === 'boolean'
    ? view.defaultAutoPrune
    : null;
}

export function tierTextOf(
  tier: MenuTier,
  language: MenuLanguage,
  percent: number,
  tokens: string | null,
): string {
  const copy = TIER_COPY[language][tier];
  const value = tokens === null ? `${percent}%` : `${percent}% (${tokens})`;
  return `${copy.prefix} ${value}${copy.suffix}`;
}
