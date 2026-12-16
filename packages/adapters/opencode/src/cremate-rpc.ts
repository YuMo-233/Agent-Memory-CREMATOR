
export const CREMATE_RPC_ID = 'cremator-opencode';

export const CREMATE_RPC_METHOD = 'cremate';

export const MANUAL_T1_LABEL = 'T1 cremate now';

export const MANUAL_T2_LABEL = 'T2 cremate at next compaction';

export const CREMATE_RPC_METHOD_T2 = 'cremateT2';

export const CREMATE_RPC_METHOD_POLICY_GET = 'policy.get';

export const CREMATE_RPC_METHOD_POLICY_SET = 'policy.set';

export const CREMATE_RPC_METHOD_POLICY_SET_DEFAULTS = 'policy.setDefaults';

export const CREMATE_RPC_EVENT_STARTED = 'started';

export const CREMATE_RPC_EVENT_ENDED = 'ended';

export const CREMATE_RPC_EVENT_FAILED = 'failed';

export const CREMATE_RPC_EVENT_APPLIED = 'applied';

export const CREMATE_RPC_FIELD_SESSION_ID = 'sessionID';
export const CREMATE_RPC_FIELD_TRIGGER = 'trigger';
export const CREMATE_RPC_FIELD_FIRED = 'fired';
export const CREMATE_RPC_FIELD_REASON = 'reason';
export const CREMATE_RPC_FIELD_ROWS = 'rows';
export const CREMATE_RPC_FIELD_REMOVALS = 'removals';
export const CREMATE_RPC_FIELD_BYTES = 'bytes';
export const CREMATE_RPC_FIELD_KEPT_LINES = 'keptLines';
export const CREMATE_RPC_FIELD_DROPPED_LINES = 'droppedLines';

export const CREMATE_RPC_FIELD_TIERED = 'tiered';
export const CREMATE_RPC_FIELD_AUTO_PRUNE = 'autoPrune';
export const CREMATE_RPC_FIELD_CLEAR = 'clear';
export const CREMATE_RPC_FIELD_T1_PERCENT = 't1Percent';
export const CREMATE_RPC_FIELD_T2_PERCENT = 't2Percent';
export const CREMATE_RPC_FIELD_T3_PERCENT = 't3Percent';
export const CREMATE_RPC_FIELD_WINDOW_TOKENS = 'windowTokens';
export const CREMATE_RPC_FIELD_HOST_POINT_TOKENS = 'hostPointTokens';
export const CREMATE_RPC_FIELD_T1_BAR_TOKENS = 't1BarTokens';
export const CREMATE_RPC_FIELD_EFFECTIVE = 'effective';
export const CREMATE_RPC_FIELD_EFFECTIVE_PERCENT = 'effectivePercent';
export const CREMATE_RPC_FIELD_STORED = 'stored';
export const CREMATE_RPC_FIELD_STORED_PERCENT = 'storedPercent';
export const CREMATE_RPC_FIELD_STORED_AUTO_PRUNE = 'storedAutoPrune';
export const CREMATE_RPC_FIELD_DEFAULT_PERCENT = 'defaultPercent';
export const CREMATE_RPC_FIELD_DEFAULT_TOKENS = 'defaultTokens';
export const CREMATE_RPC_FIELD_DEFAULT_AUTO_PRUNE = 'defaultAutoPrune';
export const CREMATE_RPC_FIELD_FROM_SESSION = 'fromSession';
export const CREMATE_RPC_FIELD_MAX_PERCENT = 'maxPercent';
export const CREMATE_RPC_FIELD_NEXT_FIRE_TOKENS = 'nextFireTokens';
export const CREMATE_RPC_FIELD_STOP_AUTO_TRIGGER_NEAR_COMPACTION =
  'stopAutoTriggerNearCompaction';
export const CREMATE_RPC_FIELD_STORED_STOP_AUTO_TRIGGER_NEAR_COMPACTION =
  'storedStopAutoTriggerNearCompaction';
export const CREMATE_RPC_FIELD_DEFAULT_STOP_AUTO_TRIGGER_NEAR_COMPACTION =
  'defaultStopAutoTriggerNearCompaction';
export const CREMATE_RPC_FIELD_FOLD_ARMED = 'foldArmed';
export const CREMATE_RPC_FIELD_FOLD_AT_TOKENS = 'foldAtTokens';
export const CREMATE_RPC_FIELD_FOLD_AT_COMPACTION_POINT = 'foldAtCompactionPoint';

export const CREMATE_RPC_TRIGGER_MANUAL = 'manual';

export const CREMATE_RPC_TRIGGER_MANUAL_T2 = 'manual-t2';

function sessionEvent(
  properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  required: readonly string[],
): Readonly<Record<string, unknown>> {
  return Object.freeze({
    type: 'object',
    properties: Object.freeze({
      [CREMATE_RPC_FIELD_SESSION_ID]: Object.freeze({ type: 'string' }),
      ...properties,
    }),
    required: Object.freeze([CREMATE_RPC_FIELD_SESSION_ID, ...required]),
    additionalProperties: false,
  });
}

function wholeNumber(minimum: number, maximum?: number): Readonly<Record<string, unknown>> {
  return Object.freeze({
    type: 'integer',
    minimum,
    ...(maximum === undefined ? {} : { maximum }),
  });
}

function policyBlock(field: (name: string) => Readonly<Record<string, unknown>>)
  : Readonly<Record<string, unknown>> {
  return Object.freeze({
    type: 'object',
    properties: Object.freeze({
      t1: field('t1'),
      t2: field('t2'),
      t3: field('t3'),
    }),
    additionalProperties: false,
  });
}

const PERCENT_BLOCK = policyBlock(() => wholeNumber(10, 99));
const TOKEN_BLOCK = policyBlock(() => wholeNumber(0));

const POLICY_VIEW = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    ok: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_TIERED]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_AUTO_PRUNE]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_WINDOW_TOKENS]: wholeNumber(0),
    [CREMATE_RPC_FIELD_HOST_POINT_TOKENS]: wholeNumber(0),
    [CREMATE_RPC_FIELD_T1_BAR_TOKENS]: wholeNumber(0),
    [CREMATE_RPC_FIELD_EFFECTIVE]: TOKEN_BLOCK,
    [CREMATE_RPC_FIELD_EFFECTIVE_PERCENT]: PERCENT_BLOCK,
    [CREMATE_RPC_FIELD_STORED]: TOKEN_BLOCK,
    [CREMATE_RPC_FIELD_STORED_PERCENT]: PERCENT_BLOCK,
    [CREMATE_RPC_FIELD_STORED_AUTO_PRUNE]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_DEFAULT_PERCENT]: PERCENT_BLOCK,
    [CREMATE_RPC_FIELD_DEFAULT_TOKENS]: TOKEN_BLOCK,
    [CREMATE_RPC_FIELD_DEFAULT_AUTO_PRUNE]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_MAX_PERCENT]: PERCENT_BLOCK,
    [CREMATE_RPC_FIELD_NEXT_FIRE_TOKENS]: wholeNumber(0),
    [CREMATE_RPC_FIELD_STOP_AUTO_TRIGGER_NEAR_COMPACTION]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_STORED_STOP_AUTO_TRIGGER_NEAR_COMPACTION]:
      Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_DEFAULT_STOP_AUTO_TRIGGER_NEAR_COMPACTION]:
      Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_FOLD_ARMED]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_FOLD_AT_TOKENS]: wholeNumber(0),
    [CREMATE_RPC_FIELD_FOLD_AT_COMPACTION_POINT]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_REASON]: Object.freeze({ type: 'string' }),
  }),
  required: Object.freeze(['ok', CREMATE_RPC_FIELD_TIERED,
    CREMATE_RPC_FIELD_AUTO_PRUNE, CREMATE_RPC_FIELD_MAX_PERCENT]),
  additionalProperties: false,
});

const POLICY_SET_INPUT = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    [CREMATE_RPC_FIELD_SESSION_ID]: Object.freeze({ type: 'string' }),
    [CREMATE_RPC_FIELD_CLEAR]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_AUTO_PRUNE]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_STOP_AUTO_TRIGGER_NEAR_COMPACTION]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_T1_PERCENT]: wholeNumber(10, 99),
    [CREMATE_RPC_FIELD_T2_PERCENT]: wholeNumber(10, 99),
    [CREMATE_RPC_FIELD_T3_PERCENT]: wholeNumber(10, 99),
  }),
  required: Object.freeze([CREMATE_RPC_FIELD_SESSION_ID]),
  additionalProperties: false,
});

const POLICY_SET_DEFAULTS_INPUT = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    [CREMATE_RPC_FIELD_SESSION_ID]: Object.freeze({ type: 'string' }),
    [CREMATE_RPC_FIELD_FROM_SESSION]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_CLEAR]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_AUTO_PRUNE]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_STOP_AUTO_TRIGGER_NEAR_COMPACTION]: Object.freeze({ type: 'boolean' }),
    [CREMATE_RPC_FIELD_T1_PERCENT]: wholeNumber(10, 99),
    [CREMATE_RPC_FIELD_T2_PERCENT]: wholeNumber(10, 99),
    [CREMATE_RPC_FIELD_T3_PERCENT]: wholeNumber(10, 99),
  }),
  required: Object.freeze([CREMATE_RPC_FIELD_SESSION_ID]),
  additionalProperties: false,
});

export const CREMATE_RPC_DEFINITION = Object.freeze({
  id: CREMATE_RPC_ID,
  methods: {
    [CREMATE_RPC_METHOD]: {
      input: Object.freeze({
        type: 'object',
        properties: Object.freeze({
          [CREMATE_RPC_FIELD_SESSION_ID]: Object.freeze({ type: 'string' }),
        }),
        required: Object.freeze([CREMATE_RPC_FIELD_SESSION_ID]),
        additionalProperties: false,
      }),
      output: Object.freeze({
        type: 'object',
        properties: Object.freeze({
          ok: Object.freeze({ type: 'boolean' }),
          [CREMATE_RPC_FIELD_FIRED]: Object.freeze({ type: 'boolean' }),
          [CREMATE_RPC_FIELD_REASON]: Object.freeze({ type: 'string' }),
          [CREMATE_RPC_FIELD_ROWS]: Object.freeze({ type: 'integer' }),
        }),
        required: Object.freeze(['ok']),
        additionalProperties: false,
      }),
    },
    [CREMATE_RPC_METHOD_T2]: {
      input: Object.freeze({
        type: 'object',
        properties: Object.freeze({
          [CREMATE_RPC_FIELD_SESSION_ID]: Object.freeze({ type: 'string' }),
        }),
        required: Object.freeze([CREMATE_RPC_FIELD_SESSION_ID]),
        additionalProperties: false,
      }),
      output: Object.freeze({
        type: 'object',
        properties: Object.freeze({
          ok: Object.freeze({ type: 'boolean' }),
          [CREMATE_RPC_FIELD_FIRED]: Object.freeze({ type: 'boolean' }),
          [CREMATE_RPC_FIELD_REASON]: Object.freeze({ type: 'string' }),
          [CREMATE_RPC_FIELD_ROWS]: Object.freeze({ type: 'integer' }),
        }),
        required: Object.freeze(['ok']),
        additionalProperties: false,
      }),
    },
    [CREMATE_RPC_METHOD_POLICY_GET]: {
      input: Object.freeze({
        type: 'object',
        properties: Object.freeze({
          [CREMATE_RPC_FIELD_SESSION_ID]: Object.freeze({ type: 'string' }),
        }),
        required: Object.freeze([CREMATE_RPC_FIELD_SESSION_ID]),
        additionalProperties: false,
      }),
      output: POLICY_VIEW,
    },
    [CREMATE_RPC_METHOD_POLICY_SET]: {
      input: POLICY_SET_INPUT,
      output: POLICY_VIEW,
    },
    [CREMATE_RPC_METHOD_POLICY_SET_DEFAULTS]: {
      input: POLICY_SET_DEFAULTS_INPUT,
      output: POLICY_VIEW,
    },
  },
  events: Object.freeze({
    [CREMATE_RPC_EVENT_STARTED]: Object.freeze({
      schema: sessionEvent({
        [CREMATE_RPC_FIELD_TRIGGER]: Object.freeze({
          type: 'string',
          enum: Object.freeze([CREMATE_RPC_TRIGGER_MANUAL, CREMATE_RPC_TRIGGER_MANUAL_T2]),
        }),
      }, [CREMATE_RPC_FIELD_TRIGGER]),
    }),
    [CREMATE_RPC_EVENT_ENDED]: Object.freeze({
      schema: sessionEvent({
        [CREMATE_RPC_FIELD_FIRED]: Object.freeze({ type: 'boolean' }),
        [CREMATE_RPC_FIELD_REASON]: Object.freeze({ type: 'string' }),
        [CREMATE_RPC_FIELD_ROWS]: Object.freeze({ type: 'integer' }),
      }, [CREMATE_RPC_FIELD_FIRED, CREMATE_RPC_FIELD_REASON, CREMATE_RPC_FIELD_ROWS]),
    }),
    [CREMATE_RPC_EVENT_FAILED]: Object.freeze({
      schema: sessionEvent({
        [CREMATE_RPC_FIELD_REASON]: Object.freeze({ type: 'string' }),
      }, [CREMATE_RPC_FIELD_REASON]),
    }),
    [CREMATE_RPC_EVENT_APPLIED]: Object.freeze({
      schema: sessionEvent({
        [CREMATE_RPC_FIELD_REMOVALS]: Object.freeze({ type: 'integer' }),
        [CREMATE_RPC_FIELD_BYTES]: Object.freeze({ type: 'integer' }),
        [CREMATE_RPC_FIELD_KEPT_LINES]: wholeNumber(0),
        [CREMATE_RPC_FIELD_DROPPED_LINES]: wholeNumber(0),
      }, [CREMATE_RPC_FIELD_REMOVALS, CREMATE_RPC_FIELD_BYTES]),
    }),
  }),
});
