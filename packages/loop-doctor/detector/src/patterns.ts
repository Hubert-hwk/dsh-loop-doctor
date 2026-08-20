/**
 * Deterministic detour-detection engine over a dsh session log.
 *
 * Every rule here is a pure function of {@link SessionEvent}s — the same log
 * yields the same signals on every run, so a finding is always replayable and
 * auditable. No LLM is involved in deciding whether a detour happened; the
 * engine only aggregates events the loop already logged. This is the "rules
 * first" safety baseline: an LLM may later rewrite the *suggestion* text, but
 * it never decides whether a detour exists.
 *
 * The engine is a monotone fold: {@link foldAnalysis} advances an
 * {@link SessionAnalysis} one event at a time (live subscription path), and
 * {@link analyzeLog} folds a whole log in one shot (replay path). Both end in
 * {@link detectAll}, which derives signals from the accumulated state alone.
 *
 * @module @deepseek-ai/dsh-loop-doctor-detector/patterns
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
// Type-augmentation imports: they declare the `llm/retry`, `compaction/*` and
// `subagent/descriptor` members of SessionEventMap that this engine reads.
// They are erased at runtime — the log vocabulary is whatever the deployment
// logs, and every switch below falls through unknown (merge-extensible) types.
import type {} from '@deepseek-ai/dsh-llm-retry/types'
import type {} from '@deepseek-ai/dsh-compaction/types'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-hook-protocol'

// Named re-exports keep the augmenting modules in the emitted .d.ts (empty
// type-only imports are elided), so a consumer of this package's types loads
// the same SessionEventMap vocabulary the engine itself compiled against.
export type { LlmRetryEventData, LlmRetryStartedEventData } from '@deepseek-ai/dsh-llm-retry/types'
export type { CompactionResult } from '@deepseek-ai/dsh-compaction/types'
export type { SubagentDescriptorData } from '@deepseek-ai/dsh-subagent'
export type { HookDialect } from '@deepseek-ai/dsh-hook-protocol'

/** The five detour families this detector recognizes. */
export type DetourKind =
  | 'retry-storm'
  | 'tool-misuse'
  | 'context-thrash'
  | 'prompt-bloat'
  | 'effect-churn'

/** Unit of a signal's `metric`, kept distinct from the replay outcome's unit. */
export type DetourMetricUnit = 'retries' | 'calls' | 'errors' | 'events' | 'chars'

/**
 * One deterministic detour finding, carrying the exact events that support it
 * so a reviewer can replay them (`session.events` is the single source of
 * truth; every evidence event is a direct reference into that log).
 */
export interface DetourSignal {
  /** Which detour family this finding belongs to. */
  readonly kind: DetourKind
  /** The session the finding belongs to. */
  readonly sessionId: string
  /**
   * The turn the finding is attributed to; `0` means session-level (not
   * attributed to any single turn).
   */
  readonly turn: number
  /** The measured magnitude of the detour, in {@link DetourSignal.metricUnit}. */
  readonly metric: number
  /** The unit of `metric` — never mixed with the replay outcome's unit. */
  readonly metricUnit: DetourMetricUnit
  /** One-line human-readable account of the finding. */
  readonly detail: string
  /** The logged events that support this finding, in log order. */
  readonly evidence: readonly SessionEvent[]
  /**
   * Discriminator within a kind — the tool name for `tool-misuse`, or
   * `'compaction'` / `'inject'` / `'delegation'` for `context-thrash`. Part of
   * the dedup identity; absent for findings that occur at most once per turn.
   */
  readonly sub?: string
}

/**
 * Thresholds and bounds for the detection rules. Every threshold is
 * deployment-tunable (validated config in the plugin; explicit options for the
 * pure engine); nothing is hardcoded inside the rules.
 */
export interface DetectorOptions {
  /** Minimum `llm/retry` events in one turn to call it a retry storm (default 2). */
  retryStormMin?: number
  /** Minimum consecutive identical `tool/call`s in one turn to call it a repeat loop (default 3). */
  repeatToolMin?: number
  /** Minimum `tool/result` errors for one tool to be eligible for a misuse finding (default 2). */
  toolErrorMin?: number
  /** Minimum `compaction/start` events per session to call it context thrash (default 3). */
  compactionThreshold?: number
  /** Minimum injected (`user/message` with a non-user source) messages per session (default 15). */
  injectThreshold?: number
  /** Minimum `subagent/descriptor` + `hook/invoked` events per session (default 20). */
  delegationThreshold?: number
  /** Consecutive strictly-growing `request/header` snapshots that flag prompt bloat (default 3). */
  promptBloatSteps?: number
  /** Per-turn event buffer bound for evidence retention (default 2000). */
  maxEventsPerTurn?: number
  /** Per-turn `tool/call` record bound for run detection (default 1000). */
  maxCallsPerTurn?: number
}

/** Default detection thresholds; every value is validated by {@link normalizeOptions}. */
/** Default detection thresholds; every value is validated by {@link normalizeOptions}. */
export const DEFAULT_OPTIONS: Required<DetectorOptions> = {
  retryStormMin: 2,
  repeatToolMin: 3,
  toolErrorMin: 2,
  compactionThreshold: 3,
  injectThreshold: 15,
  delegationThreshold: 20,
  promptBloatSteps: 3,
  maxEventsPerTurn: 2000,
  maxCallsPerTurn: 1000,
}

/** Cap on evidence events retained per finding dimension (bounds memory, never the counters). */
const MAX_ERROR_EVIDENCE = 50
const MAX_INJECT_EVIDENCE = 50
const MAX_COMPACTION_EVIDENCE = 50
const MAX_DELEGATION_EVIDENCE = 50
const MAX_HEADER_HISTORY = 32
/** Bound on the callId → tool name attribution map (oldest evicted first). */
const MAX_CALL_NAMES = 4096

/**
 * Validate and complete raw options, fail-loud (a bad threshold is a
 * configuration bug, not a silent fall-back).
 * @param options - partial options; missing fields take defaults.
 * @returns the completed options.
 * @throws when a threshold is not an integer above its minimum.
 */
export function normalizeOptions(options: DetectorOptions = {}): Required<DetectorOptions> {
  const bounds: Array<[keyof DetectorOptions, number]> = [
    ['retryStormMin', 1],
    ['repeatToolMin', 2],
    ['toolErrorMin', 1],
    ['compactionThreshold', 1],
    ['injectThreshold', 1],
    ['delegationThreshold', 1],
    ['promptBloatSteps', 2],
    ['maxEventsPerTurn', 10],
    ['maxCallsPerTurn', 2],
  ]
  const normalized: Record<string, number> = { ...DEFAULT_OPTIONS }
  for (const [key, min] of bounds) {
    const value = options[key]
    if (value === undefined) continue
    if (!Number.isInteger(value) || value < min) {
      throw new Error(`loop-doctor/detector: invalid ${key} ${String(value)} — must be an integer >= ${min}`)
    }
    normalized[key] = value
  }
  return normalized as Required<DetectorOptions>
}

/** One recorded tool call inside a turn, with its canonical identity key. */
export interface ToolCallRecord {
  readonly name: string
  /** Canonical string form of the arguments: deep key-sort, then stringify. */
  readonly canonical: string
  readonly event: SessionEvent<'tool/call'>
}

/** Events and counts accumulated for one turn. Mutable: it is the fold's internal accumulator, never shared. */
export interface TurnAnalysis {
  /** Bounded event buffer for this turn (evidence only, capped at `maxEventsPerTurn`). */
  events: SessionEvent[]
  retries: SessionEvent<'llm/retry'>[]
  calls: ToolCallRecord[]
  errorResults: SessionEvent<'tool/result'>[]
}

/** Cross-turn error history for one tool name (drives `tool-misuse`). Mutable accumulator. */
export interface ToolErrorRecord {
  name: string
  errors: SessionEvent<'tool/result'>[]
  /**
   * The calls whose results errored, limited to calls made AFTER the tool's
   * first error — i.e. the failed reuse attempts. A successful reuse is not
   * misuse evidence and never appears here.
   */
  failedCallsAfterFirstError: SessionEvent<'tool/call'>[]
}

/** One logged `request/header` snapshot, projected for the prompt-bloat trend. */
export interface HeaderRecord {
  readonly turn: number | null
  readonly length: number
  readonly event: SessionEvent<'request/header'>
}

/** One `tool/call` identity retained for result attribution and misuse evidence. */
interface CallIdentity {
  readonly name: string
  readonly event: SessionEvent<'tool/call'>
}

/**
 * Monotone accumulator of one session's log. Mutable by design: the live
 * detector folds each firehose event in place; the replay path folds a fresh
 * instance from an empty one. Never shared between sessions.
 */
export interface SessionAnalysis {
  readonly turns: Map<number, TurnAnalysis>
  /** The turn number of the last seen `turn/start`, for events without a turn field. */
  openTurn: number | null
  /** `tool/call` callId → identity, so `tool/result` errors can be attributed. */
  readonly callRecords: Map<string, CallIdentity>
  readonly compaction: readonly SessionEvent<'compaction/start'>[]
  /** Injected (`user/message` with a non-user source) messages, bounded evidence. */
  readonly injects: readonly SessionEvent<'user/message'>[]
  /** Delegation markers (`subagent/descriptor` + `hook/invoked`), bounded evidence. */
  readonly delegations: readonly SessionEvent[]
  readonly toolErrors: Map<string, ToolErrorRecord>
  readonly headerLengths: readonly HeaderRecord[]
  /** turn number → `turn/end` reason kind (for failure-aware findings). */
  readonly turnEndReasons: Map<number, string>
}

/**
 * Create an empty analysis to fold events into.
 * @returns a fresh state with no turns, evidence, or attribution records.
 */
export function createAnalysis(): SessionAnalysis {
  return {
    turns: new Map(),
    openTurn: null,
    callRecords: new Map(),
    compaction: [],
    injects: [],
    delegations: [],
    toolErrors: new Map(),
    headerLengths: [],
    turnEndReasons: new Map(),
  }
}

/**
 * Event types whose payload carries its own `turn` field. Every other event
 * (including plugin-merged ones this engine has never heard of) is attributed
 * to the session's current open turn when one is open.
 */
const TURN_BEARING_TYPES = new Set<string>([
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
  'assistant/chunk',
  'assistant/message',
  'tool/call',
  'tool/result',
  'llm/retry',
  'llm/retry-started',
  'compaction/start',
  'compaction/end',
])

/** The turn an event belongs to: its own payload field when it has one, else the open turn. */
function turnOf(event: SessionEvent, openTurn: number | null): number | null {
  if (TURN_BEARING_TYPES.has(event.type)) {
    const turn = (event.data as { turn?: number | null }).turn
    return typeof turn === 'number' ? turn : null
  }
  return openTurn
}

/** Get (creating when missing) the turn's analysis. */
function turnOfState(state: SessionAnalysis, turn: number): TurnAnalysis {
  let analysis = state.turns.get(turn)
  if (!analysis) {
    analysis = { events: [], retries: [], calls: [], errorResults: [] }
    state.turns.set(turn, analysis)
  }
  return analysis
}

/** Retain an event as turn evidence (bounded). */
function pushEvent(state: SessionAnalysis, turn: number | null, event: SessionEvent, max: number): void {
  if (turn === null) return
  const analysis = turnOfState(state, turn)
  if (analysis.events.length < max) {
    analysis.events.push(event)
  }
}

/**
 * Advance the analysis by one event. Mutates and returns `state`.
 * @param state - the accumulator to advance.
 * @param event - the next event from the log or firehose.
 * @param options - completed detection options (see {@link normalizeOptions}).
 * @returns the same `state`, mutated with the event's contribution.
 */
export function foldAnalysis(
  state: SessionAnalysis,
  event: SessionEvent,
  options: Required<DetectorOptions>,
): SessionAnalysis {
  const turn = turnOf(event, state.openTurn)
  switch (event.type) {
    case 'turn/start': {
      state.openTurn = event.data.turn
      pushEvent(state, event.data.turn, event, options.maxEventsPerTurn)
      break
    }
    case 'turn/end': {
      state.turnEndReasons.set(event.data.turn, event.data.reason.kind)
      pushEvent(state, event.data.turn, event, options.maxEventsPerTurn)
      break
    }
    case 'llm/retry': {
      pushEvent(state, turn, event, options.maxEventsPerTurn)
      turnOfState(state, event.data.turn).retries.push(event)
      break
    }
    case 'tool/call': {
      const name = event.data.name
      // callId → call identity is bounded: sessions can run thousands of
      // calls, and a tool/result whose call was evicted is simply unattributeable
      // (treated like a call that predates the fold window).
      if (state.callRecords.size >= MAX_CALL_NAMES) {
        const oldest = state.callRecords.keys().next().value
        /* v8 ignore next -- a map at the eviction bound is never empty, so oldest is always defined */
        if (oldest !== undefined) state.callRecords.delete(oldest)
      }
      state.callRecords.set(event.data.callId, { name, event })
      pushEvent(state, turn, event, options.maxEventsPerTurn)
      const analysis = turnOfState(state, event.data.turn)
      if (analysis.calls.length < options.maxCallsPerTurn) {
        analysis.calls.push({ name, canonical: canonicalizeArgs(event.data.arguments), event })
      }
      break
    }
    case 'tool/result': {
      pushEvent(state, turn, event, options.maxEventsPerTurn)
      // A result is a failure when the modeled isError flag says so — the
      // structured `error` field is optional (only structured failures carry
      // it), while a plain throw still marks the result `isError: true`.
      const isError = event.data.error !== undefined || event.data.message.content[0].isError === true
      if (!isError) break
      const analysis = turnOfState(state, event.data.turn)
      analysis.errorResults.push(event)
      const identity = state.callRecords.get(event.data.message.content[0].toolCallId)
      if (identity === undefined) break // call predates the fold window; cannot attribute
      let record = state.toolErrors.get(identity.name)
      if (record === undefined) {
        record = { name: identity.name, errors: [], failedCallsAfterFirstError: [] }
        state.toolErrors.set(identity.name, record)
      }
      // This error is a recurrence (the tool already errored before): its own
      // call is the failed-reuse evidence. Successful reuses never land here —
      // only calls whose result errored, after the tool's first error.
      if (record.errors.length > 0 && record.failedCallsAfterFirstError.length < MAX_ERROR_EVIDENCE) {
        record.failedCallsAfterFirstError.push(identity.event)
      }
      if (record.errors.length < MAX_ERROR_EVIDENCE) {
        record.errors.push(event)
      }
      break
    }
    case 'compaction/start': {
      if (state.compaction.length < MAX_COMPACTION_EVIDENCE) {
        (state.compaction as SessionEvent<'compaction/start'>[]).push(event)
      }
      pushEvent(state, turn, event, options.maxEventsPerTurn)
      break
    }
    case 'compaction/end':
    case 'compaction/summary':
    case 'step/start':
    case 'step/end':
    case 'assistant/chunk':
    case 'assistant/message':
    case 'llm/retry-started':
    case 'request/context':
    case 'todo/write': {
      pushEvent(state, turn, event, options.maxEventsPerTurn)
      break
    }
    case 'user/message': {
      // Direct human prompts are the driver, not injected context.
      if (event.data.source.kind === 'user') break
      pushEvent(state, turn, event, options.maxEventsPerTurn)
      if (state.injects.length < MAX_INJECT_EVIDENCE) {
        (state.injects as SessionEvent<'user/message'>[]).push(event)
      }
      break
    }
    case 'subagent/descriptor':
    case 'hook/invoked': {
      pushEvent(state, turn, event, options.maxEventsPerTurn)
      if (state.delegations.length < MAX_DELEGATION_EVIDENCE) {
        (state.delegations as SessionEvent[]).push(event)
      }
      break
    }
    case 'request/header': {
      pushEvent(state, turn, event, options.maxEventsPerTurn)
      const history = state.headerLengths as HeaderRecord[]
      history.push({
        turn,
        length: event.data.header.system?.length ?? 0,
        event,
      })
      if (history.length > MAX_HEADER_HISTORY) history.shift()
      break
    }
    default:
      // Merge-extensible log: event types this engine does not recognize
      // (approval/*, session/title, plugin-merged ones, …) are not part of
      // any detour rule; ignoring them is deliberate, never a fallthrough.
      break
  }
  return state
}

/**
 * Fold an entire log in one shot (replay path).
 * @param events - the session's events, in log order.
 * @param sessionId - the session identity for the produced signals.
 * @param options - partial options; defaults apply.
 * @returns every signal the log supports.
 */
export function analyzeLog(
  events: readonly SessionEvent[],
  sessionId: string,
  options: DetectorOptions = {},
): DetourSignal[] {
  const normalized = normalizeOptions(options)
  const state = createAnalysis()
  for (const event of events) {
    foldAnalysis(state, event, normalized)
  }
  return detectAll(state, sessionId, normalized)
}

/**
 * Derive every signal the accumulated analysis supports, in deterministic
 * (turn, kind) order. A signal may appear at most once per (kind, turn, sub);
 * the live detector uses {@link signalKey} to avoid re-emitting.
 * @param state - the folded analysis state.
 * @param sessionId - the session the state belongs to.
 * @param options - validated detection thresholds.
 * @returns the detour signals the current state supports.
 */
export function detectAll(
  state: SessionAnalysis,
  sessionId: string,
  options: Required<DetectorOptions>,
): DetourSignal[] {
  const signals: DetourSignal[] = []
  const push = (signal: Omit<DetourSignal, 'sessionId'>): void => {
    signals.push({ ...signal, sessionId })
  }

  for (const [turn, analysis] of state.turns) {
    if (analysis.retries.length >= options.retryStormMin) {
      push({
        kind: 'retry-storm',
        turn,
        metric: analysis.retries.length,
        metricUnit: 'retries',
        detail: `${analysis.retries.length} llm/retry events in turn ${turn} — effects were computed and reverted that many times`,
        evidence: analysis.retries,
      })
    }
    if (analysis.retries.length > 0 && analysis.errorResults.length > 0) {
      push({
        kind: 'effect-churn',
        turn,
        metric: analysis.retries.length + analysis.errorResults.length,
        metricUnit: 'events',
        detail: `turn ${turn} couples ${analysis.retries.length} retry(ies) with ${analysis.errorResults.length} tool error(s) — effects were reverted and tools failed in the same step`,
        evidence: [...analysis.retries, ...analysis.errorResults],
      })
    }
    const run = longestIdenticalRun(analysis.calls)
    if (run !== undefined && run.length >= options.repeatToolMin) {
      push({
        kind: 'retry-storm',
        turn,
        sub: `repeat:${run.name}`,
        metric: run.length,
        metricUnit: 'calls',
        detail: `${run.length} consecutive identical ${run.name} calls in turn ${turn} — the last result was not absorbed before calling again`,
        evidence: run.events,
      })
    }
  }

  for (const record of state.toolErrors.values()) {
    const firstErrorTurn = record.errors[0]?.data.turn
    // Misuse means the tool KEEPS FAILING when reused, not merely that it was
    // called again: a later successful call is not misuse. Require an error in
    // a turn after the first error — a later call is implied by that error.
    const recursedFailure =
      firstErrorTurn !== undefined && record.errors.some(error => error.data.turn > firstErrorTurn)
    if (record.errors.length >= options.toolErrorMin && recursedFailure) {
      const lastError = record.errors[record.errors.length - 1] as SessionEvent<'tool/result'>
      const lastErrorTurn = lastError.data.turn
      const lastTurnEndedInError = state.turnEndReasons.get(lastErrorTurn) === 'error'
      push({
        kind: 'tool-misuse',
        turn: lastErrorTurn,
        sub: record.name,
        metric: record.errors.length,
        metricUnit: 'errors',
        detail: `${record.name} failed ${record.errors.length} time(s) across turns`
          + `${lastTurnEndedInError ? ' and the turn it last failed in ended in error' : ''} — the failure recurs when the tool is reused`,
        evidence: [...record.errors, ...record.failedCallsAfterFirstError],
      })
    }
  }

  if (state.compaction.length >= options.compactionThreshold) {
    push({
      kind: 'context-thrash',
      turn: 0,
      sub: 'compaction',
      metric: state.compaction.length,
      metricUnit: 'events',
      detail: `${state.compaction.length} compactions in one session — context demand keeps overflowing the window`,
      evidence: state.compaction,
    })
  }
  if (state.injects.length >= options.injectThreshold) {
    push({
      kind: 'context-thrash',
      turn: 0,
      sub: 'inject',
      metric: state.injects.length,
      metricUnit: 'events',
      detail: `${state.injects.length} injected (non-user) messages in one session — plugin/steering context keeps entering the model surface`,
      evidence: state.injects,
    })
  }
  if (state.delegations.length >= options.delegationThreshold) {
    push({
      kind: 'context-thrash',
      turn: 0,
      sub: 'delegation',
      metric: state.delegations.length,
      metricUnit: 'events',
      detail: `${state.delegations.length} subagent/hook delegations in one session — delegation or hook activity is unusually high`,
      evidence: state.delegations,
    })
  }

  const bloat = firstMonotoneBloat(state.headerLengths, options.promptBloatSteps)
  if (bloat !== undefined) {
    push({
      kind: 'prompt-bloat',
      turn: bloat.lastTurn ?? 0,
      metric: bloat.delta,
      metricUnit: 'chars',
      detail: `system prompt grew ${bloat.delta} chars across ${bloat.events.length} consecutive request/header snapshots`,
      evidence: bloat.events,
    })
  }

  return signals.sort((a, b) => a.turn - b.turn || a.kind.localeCompare(b.kind))
}

/**
 * Stable dedup identity of one signal: `kind:turn:sub`. Two findings with the
 * same key are the same finding; the live detector emits each key once.
 * @param signal - the finding to identify.
 * @returns the stable `kind:turn:sub` identity.
 */
export function signalKey(signal: DetourSignal): string {
  return `${signal.kind}:${signal.turn}:${signal.sub ?? ''}`
}

/**
 * Deep key-sort of a parsed-JSON value so two argument objects that differ
 * only in property order canonicalize identically. The identity domain is
 * JSON (the raw `tool/call` `arguments` string), so no bigint/cycle/undefined
 * handling exists — malformed JSON falls back to the raw string.
 */
function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      sorted[key] = sortJsonValue(record[key])
    }
    return sorted
  }
  return value
}

/**
 * Canonical string identity of a `tool/call`'s raw `arguments` JSON.
 * @param rawArguments - the arguments string exactly as the model produced it.
 * @returns the deep key-sorted JSON string, or the raw string when unparseable.
 */
export function canonicalizeArgs(rawArguments: string): string {
  try {
    return JSON.stringify(sortJsonValue(JSON.parse(rawArguments) as unknown))
  } catch {
    return rawArguments
  }
}

/** The longest consecutive run of identical (tool name, canonical arguments) calls. */
function longestIdenticalRun(calls: readonly ToolCallRecord[]): {
  length: number
  name: string
  canonical: string
  events: readonly SessionEvent<'tool/call'>[]
} | undefined {
  if (calls.length === 0) return undefined
  let best: { length: number; name: string; canonical: string; events: SessionEvent<'tool/call'>[] } | undefined
  let runKey: string | undefined
  let runStart = 0
  for (let i = 0; i < calls.length; i += 1) {
    const call = calls[i] as ToolCallRecord
    const key = `${call.name}\u0000${call.canonical}`
    if (runKey !== key) {
      runKey = key
      runStart = i
    }
    const length = i - runStart + 1
    if (best === undefined || length > best.length) {
      best = {
        length,
        name: call.name,
        canonical: call.canonical,
        events: calls.slice(runStart, i + 1).map(record => record.event),
      }
    }
  }
  return best
}

/** A strictly-growing run of `request/header` system lengths. */
interface BloatRun {
  readonly delta: number
  readonly lastTurn: number | null
  readonly events: readonly SessionEvent<'request/header'>[]
}

/**
 * Find the first run of `steps` consecutive header snapshots whose system
 * length strictly increases. Compares system prompt length only — the header
 * is the model-visible envelope, so its growth is directly observable.
 */
function firstMonotoneBloat(history: readonly HeaderRecord[], steps: number): BloatRun | undefined {
  let runStart = 0
  for (let i = 1; i < history.length; i += 1) {
    const current = history[i] as HeaderRecord
    const previous = history[i - 1] as HeaderRecord
    if (current.length <= previous.length) {
      runStart = i
      continue
    }
    if (i - runStart + 1 < steps) continue
    const run = history.slice(runStart, i + 1)
    return {
      delta: (run[run.length - 1] as HeaderRecord).length - (run[0] as HeaderRecord).length,
      lastTurn: (run[run.length - 1] as HeaderRecord).turn,
      events: run.map(record => record.event),
    }
  }
  return undefined
}
