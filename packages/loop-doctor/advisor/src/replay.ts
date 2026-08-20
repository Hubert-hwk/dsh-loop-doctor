/**
 * Replay verification: simulate the "what if" of adopting a fix against the
 * exact same session log, and report the deterministically measurable saving.
 *
 * The session log is the single source of truth, so verification is a pure
 * function of `session.events` — no re-running the loop, no LLM. Each
 * simulation rewinds the log and recomputes a metric under a concrete rule
 * change (a reminder threshold, a retry budget, a compaction cap); a fix is
 * "verified" when the metric improves. This is the safety gate of the
 * loop-doctor family: suggestions whose benefit cannot be measured on the log
 * are flagged `verifiedBy: 'expert'` instead and never claimed as proven.
 *
 * @module @deepseek-ai/dsh-loop-doctor-advisor/replay
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { canonicalizeArgs, type DetourSignal } from '@deepseek-ai/dsh-loop-doctor-detector'

/** Result of replaying one signal's log under one fix. */
export interface ReplayOutcome {
  /** The fix pattern whose adoption is being simulated. */
  readonly fixId: string
  readonly signalKind: DetourSignal['kind']
  /** The metric before the fix (calls, ms, or count, per `unit`). */
  readonly before: number
  /** The metric after the fix. */
  readonly after: number
  /** `before - after`; the deterministically measured saving. */
  readonly avoided: number
  /** True when `avoided > 0` — the fix measurably helps on this exact log. */
  readonly verified: boolean
  /**
   * True for *policy* counterfactuals (declared caps, prompt freezes): the
   * saving is arithmetic under a deployment policy, not a modeled change in
   * agent behavior. Such outcomes must not be lumped with behavior-modeling
   * ones under the same "replay-verified" claim.
   */
  readonly simulated: boolean
  readonly unit: 'calls' | 'ms' | 'count' | 'chars'
  /** One-line account of what was simulated. */
  readonly detail: string
}

/** One counterfactual rule change, measured on a log. */
export interface ReplaySimulation {
  readonly id: string
  readonly label: string
  /** The metric this fix changes, on the given log. */
  readonly metric: (events: readonly SessionEvent[]) => number
  /** The same metric after the fix's rule is applied to the same log. */
  readonly afterFix: (events: readonly SessionEvent[]) => number
  /** True for policy counterfactuals (see {@link ReplayOutcome.simulated}). */
  readonly simulated?: boolean
}

/**
 * Deployment policy caps used by the `context-thrash` simulations. A cap is a
 * FIXED policy constant, never derived from the observed count — deriving it
 * from the signal's metric (N−1) would make the "saving" tautological. The
 * defaults sit below the default detection thresholds (3/15/20), meaning "the
 * deployment considers anything at or above detection already too much".
 */
export interface ReplayCaps {
  /** Max `compaction/start` per session (default 2). */
  compaction?: number
  /** Max injected (`user/message` non-user) messages per session (default 10). */
  inject?: number
  /** Max delegation markers per session (default 15). */
  delegation?: number
}

/** Default replay caps: compaction 2, injected messages 10, delegations 15. */
export const DEFAULT_REPLAY_CAPS: Required<ReplayCaps> = {
  compaction: 2,
  inject: 10,
  delegation: 15,
}

/**
 * Validate and complete replay caps, fail-loud.
 * @param caps - partial caps; missing fields take defaults.
 * @returns the completed caps.
 * @throws when a cap is not a positive integer.
 */
export function normalizeReplayCaps(caps: ReplayCaps = {}): Required<ReplayCaps> {
  const normalized = { ...DEFAULT_REPLAY_CAPS }
  for (const key of ['compaction', 'inject', 'delegation'] as const) {
    const value = caps[key]
    if (value === undefined) continue
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`loop-doctor/advisor: invalid replayCaps.${key} ${String(value)} — must be a positive integer`)
    }
    normalized[key] = value
  }
  return normalized
}

/** Default reminder threshold used by the repeat-call simulation. */
const DEFAULT_REMINDER_THRESHOLD = 2

/** Default retry budget used by the retry-wait simulation. */
const DEFAULT_RETRY_BUDGET = 2

/**
 * Walk the log and group consecutive identical (name, canonical args) calls.
 * Mirrors the detector's run semantics so baseline and after-fix agree.
 */
function identicalRuns(events: readonly SessionEvent[]): Array<{ length: number; name: string }> {
  const runs: Array<{ length: number; name: string }> = []
  let current: { length: number; name: string; key: string } | undefined
  for (const event of events) {
    if (event.type !== 'tool/call') continue
    const key = `${event.data.name}\u0000${canonicalizeArgs(event.data.arguments)}`
    if (current !== undefined && current.key === key) {
      current.length += 1
    } else {
      current = { length: 1, name: event.data.name, key }
      runs.push(current)
    }
  }
  return runs
}

/**
 * Simulate mounting a repeat-call reminder at `threshold`: every call in an
 * identical run past the threshold is treated as avoided.
 * @param threshold - the consecutive-count at which the reminder would fire.
 * @returns the simulation; `before` counts redundant calls (all but the first
 *   of each run), `afterFix` counts calls past the threshold.
 */
export function repeatReminderSimulation(threshold: number = DEFAULT_REMINDER_THRESHOLD): ReplaySimulation {
  return {
    id: 'repeat-reminder',
    label: `Repeat-call reminder at ${threshold} consecutive calls`,
    metric: events => identicalRuns(events).reduce((sum, run) => sum + Math.max(0, run.length - 1), 0),
    afterFix: events => identicalRuns(events).reduce((sum, run) => sum + Math.max(0, run.length - threshold), 0),
  }
}

/**
 * Simulate lowering the model-request retry budget to `maxRetries`: retry
 * waits beyond that budget are treated as avoided (their `delayMs` saved).
 * @param maxRetries - the retry budget to simulate.
 * @returns the simulation; metrics are milliseconds of retry delay.
 */
export function retryBudgetSimulation(maxRetries: number = DEFAULT_RETRY_BUDGET): ReplaySimulation {
  return {
    id: 'retry-budget',
    label: `Retry budget of ${maxRetries} attempts`,
    metric: events => events.reduce((sum, event) => {
      return event.type === 'llm/retry' ? sum + event.data.delayMs : sum
    }, 0),
    afterFix: events => events.reduce((sum, event) => {
      return event.type === 'llm/retry' && event.data.retry <= maxRetries ? sum + event.data.delayMs : sum
    }, 0),
  }
}

/**
 * Simulate a policy that stops calling a tool after it errored `maxErrors`
 * times: calls to that tool past its error budget are treated as avoided.
 * @param maxErrors - the allowed error count before the tool is dropped.
 * @returns the simulation; `before` counts every call to error-prone tools.
 */
export function errorProneToolCallsSimulation(maxErrors: number = 2): ReplaySimulation {
  const errorProneTools = (events: readonly SessionEvent[]): Set<string> => {
    const callNames = new Map<string, string>()
    const errorCounts = new Map<string, number>()
    for (const event of events) {
      if (event.type === 'tool/call') {
        callNames.set(event.data.callId, event.data.name)
      } else if (event.type === 'tool/result' && event.data.error !== undefined) {
        const name = callNames.get(event.data.message.content[0].toolCallId)
        if (name !== undefined) errorCounts.set(name, (errorCounts.get(name) ?? 0) + 1)
      }
    }
    return new Set([...errorCounts].filter(([, count]) => count >= maxErrors).map(([name]) => name))
  }

  return {
    id: 'error-prone-tool-budget',
    label: `Stop calling tools after ${maxErrors} errors`,
    metric: (events) => {
      const tools = errorProneTools(events)
      return events.filter(event => event.type === 'tool/call' && tools.has(event.data.name)).length
    },
    afterFix: (events) => {
      const tools = errorProneTools(events)
      const callNames = new Map<string, string>()
      const errorCounts = new Map<string, number>()
      let kept = 0
      for (const event of events) {
        if (event.type === 'tool/call') {
          callNames.set(event.data.callId, event.data.name)
          const name = event.data.name
          if (!tools.has(name)) continue
          if ((errorCounts.get(name) ?? 0) < maxErrors) kept += 1
        } else if (event.type === 'tool/result' && event.data.error !== undefined) {
          const name = callNames.get(event.data.message.content[0].toolCallId)
          if (name !== undefined) errorCounts.set(name, (errorCounts.get(name) ?? 0) + 1)
        }
      }
      return kept
    },
  }
}

/**
 * Simulate a deployment cap on a session-level counter (compaction starts,
 * injected messages, delegations). Policy counterfactual: the saving is
 * count arithmetic under a fixed declared cap, so the outcome carries
 * `simulated: true` and never claims a modeled behavior change.
 * @param cap - the fixed policy cap to simulate.
 * @param id - the simulation id (`compaction-cap` | `inject-cap` | `delegation-cap`).
 * @param label - the human-readable account shown in the outcome detail.
 * @returns the simulation; metrics are event counts.
 */
export function eventCountCapSimulation(cap: number, id: string, label: string): ReplaySimulation {
  const count = (events: readonly SessionEvent[]): number => {
    switch (id) {
      case 'compaction-cap':
        return events.filter(event => event.type === 'compaction/start').length
      case 'inject-cap':
        return events.filter(event => event.type === 'user/message' && event.data.source.kind !== 'user').length
      case 'delegation-cap':
        return events.filter(event => event.type === 'subagent/descriptor' || event.type === 'hook/invoked').length
      default:
        return 0
    }
  }
  return {
    id,
    label,
    simulated: true,
    metric: count,
    afterFix: events => Math.min(count(events), cap),
  }
}

/**
 * The prompt-bloat fix: freeze the system prompt at its first observed length.
 * @returns the simulation; metrics are system-prompt character counts.
 */
export function promptBloatSimulation(): ReplaySimulation {
  return {
    id: 'prompt-freeze',
    label: 'Freeze the system prompt at its first observed length',
    simulated: true,
    metric: (events) => {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i]
        if (event?.type === 'request/header') return event.data.header.system?.length ?? 0
      }
      return 0
    },
    afterFix: (events) => {
      let first: number | undefined
      for (const event of events) {
        if (event.type === 'request/header') {
          first = event.data.header.system?.length ?? 0
          break
        }
      }
      return first ?? 0
    },
  }
}

/**
 * Pick the replay simulation that matches one signal's kind (+ sub), with the
 * fix parameters the pattern implies. The `context-thrash` simulations use
 * the deployment's fixed {@link ReplayCaps} — a cap is policy, never derived
 * from the observed metric. Returns `undefined` for signals whose fix is not
 * measurable on the log (`verifiedBy: 'expert'` patterns).
 * @param signal - the detour finding.
 * @param caps - completed replay caps (see {@link normalizeReplayCaps}).
 * @returns the matching simulation, or `undefined` when the fix is not log-measurable.
 */
export function simulationFor(signal: DetourSignal, caps: Required<ReplayCaps> = DEFAULT_REPLAY_CAPS): ReplaySimulation | undefined {
  switch (signal.kind) {
    case 'retry-storm':
      return signal.sub?.startsWith('repeat:')
        ? repeatReminderSimulation(DEFAULT_REMINDER_THRESHOLD)
        : retryBudgetSimulation(DEFAULT_RETRY_BUDGET)
    case 'tool-misuse':
      return errorProneToolCallsSimulation(2)
    case 'effect-churn':
      return retryBudgetSimulation(DEFAULT_RETRY_BUDGET)
    case 'context-thrash':
      if (signal.sub === 'compaction') return eventCountCapSimulation(caps.compaction, 'compaction-cap', `Cap compactions at ${caps.compaction} per session`)
      if (signal.sub === 'inject') return eventCountCapSimulation(caps.inject, 'inject-cap', `Cap injected messages at ${caps.inject} per session`)
      if (signal.sub === 'delegation') return eventCountCapSimulation(caps.delegation, 'delegation-cap', `Cap delegations at ${caps.delegation} per session`)
      return undefined
    case 'prompt-bloat':
      return promptBloatSimulation()
    /* v8 ignore start -- DetourSignal['kind'] is exhaustive; the default guards future kinds until a simulation exists */
    default:
      return undefined
    /* v8 ignore stop */
  }
}

/**
 * Verify one signal against the exact log that produced it.
 * @param events - the session's events (the single source of truth).
 * @param signal - the detour finding.
 * @param fixId - the fix pattern id to attach (for traceability).
 * @param caps - completed replay caps used by `context-thrash` simulations.
 * @returns the measured outcome, or `undefined` when no simulation applies.
 */
export function verifySignal(
  events: readonly SessionEvent[],
  signal: DetourSignal,
  fixId: string,
  caps: Required<ReplayCaps> = DEFAULT_REPLAY_CAPS,
): ReplayOutcome | undefined {
  const simulation = simulationFor(signal, caps)
  if (simulation === undefined) return undefined
  const before = simulation.metric(events)
  const after = simulation.afterFix(events)
  const unit: ReplayOutcome['unit'] = signal.kind === 'effect-churn' || (signal.kind === 'retry-storm' && signal.sub === undefined)
    ? 'ms'
    : signal.kind === 'prompt-bloat'
      ? 'chars'
      : signal.kind === 'context-thrash'
        ? 'count'
        : 'calls'
  const avoided = before - after
  return {
    fixId,
    signalKind: signal.kind,
    before,
    after,
    avoided,
    verified: avoided > 0,
    simulated: simulation.simulated ?? false,
    unit,
    detail: `${simulation.label}: ${before}${unit} → ${after}${unit} (${avoided}${unit} avoided)`,
  }
}
