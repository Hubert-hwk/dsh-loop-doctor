/**
 * loop-doctor-detector — the observation plane of the loop-doctor family.
 *
 * A read-only listener plugin: it subscribes to the `session/event` firehose
 * (and the `session/created` / `session/disposed` lifecycle), folds every
 * event into a per-session {@link SessionAnalysis}, and at each `turn/end`
 * (plus disposal and hot-load adoption) emits the newly-detected
 * `loop-doctor/signal` events. It never writes to the session log, never
 * touches the agent loop, and every listener is fail-contained so a detector
 * bug can never starve other subscribers of a Cordis `emit`.
 *
 * This is exactly the seam the session subsystem documents: the append-only
 * SessionEvent log is the single source of truth, so "did the agent take a
 * detour" is answerable from the log alone — no interception, no heuristics
 * over hidden state.
 *
 * @module @hubert-hwk/dsh-loop-doctor-detector
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import z from '@deepseek-ai/schemastery'
import {
  createAnalysis,
  DEFAULT_OPTIONS,
  detectAll,
  foldAnalysis,
  normalizeOptions,
  signalKey,
  type DetectorOptions,
  type DetourSignal,
  type SessionAnalysis,
} from './patterns.ts'

export { analyzeLog, canonicalizeArgs, createAnalysis, DEFAULT_OPTIONS, detectAll, foldAnalysis, normalizeOptions, signalKey } from './patterns.ts'
export type {
  DetectorOptions,
  DetourKind,
  DetourMetricUnit,
  DetourSignal,
  HeaderRecord,
  SessionAnalysis,
  ToolCallRecord,
  ToolErrorRecord,
  TurnAnalysis,
  LlmRetryEventData,
  LlmRetryStartedEventData,
  CompactionResult,
  SubagentDescriptorData,
  HookDialect,
} from './patterns.ts'

/**
 * Structural reader for a dsh session's event log.
 * dsh 0.2 replaced the synchronous `session.events` property with
 * `session.snapshotEvents()`; reading through this interface keeps the
 * plugin family compatible with both 0.1.x and 0.2.x runtimes.
 */
export interface SessionLogReader {
  readonly events?: readonly SessionEvent[]
  readonly snapshotEvents?: () => readonly SessionEvent[]
}

/**
 * Read a session's event log across dsh 0.1.x (`events`) and 0.2.x (`snapshotEvents()`).
 * Prefers `snapshotEvents()` when present and falls back to `events ?? []`.
 */
export function readSessionEvents(session: SessionLogReader): readonly SessionEvent[] {
  if (typeof session.snapshotEvents === 'function') return session.snapshotEvents()
  return session.events ?? []
}

export const name = 'loop-doctor-detector'

/** Required services: the session store owns the firehose and the live-session sweep. */
export const inject = ['sessions']

/** Plugin config: the same tunables as {@link DetectorOptions}, all optional. */
export type Config = DetectorOptions

export const Config = z.object({
  retryStormMin: z.number().default(DEFAULT_OPTIONS.retryStormMin),
  repeatToolMin: z.number().default(DEFAULT_OPTIONS.repeatToolMin),
  toolErrorMin: z.number().default(DEFAULT_OPTIONS.toolErrorMin),
  compactionThreshold: z.number().default(DEFAULT_OPTIONS.compactionThreshold),
  injectThreshold: z.number().default(DEFAULT_OPTIONS.injectThreshold),
  delegationThreshold: z.number().default(DEFAULT_OPTIONS.delegationThreshold),
  promptBloatSteps: z.number().default(DEFAULT_OPTIONS.promptBloatSteps),
  maxEventsPerTurn: z.number().default(DEFAULT_OPTIONS.maxEventsPerTurn),
  maxCallsPerTurn: z.number().default(DEFAULT_OPTIONS.maxCallsPerTurn),
})

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * One newly-detected detour finding, emitted at most once per
     * (kind, turn, sub) identity. Payload carries the session whose log
     * produced it and the finding itself, whose `evidence` events are direct
     * references into that session's log — replay `session.events` to verify.
     * @param session - the session the finding belongs to.
     * @param signal - the deterministic detour finding.
     * @mode emit
     */
    'loop-doctor/signal'(session: Session, signal: DetourSignal): void
  }
}

/** One session's live fold state plus the set of already-emitted signal keys. */
interface SessionRecord {
  readonly analysis: SessionAnalysis
  readonly emitted: Set<string>
}

/**
 * Install the detector's listeners.
 * @param ctx - plugin context; every listener is scoped to it and disposed with it.
 * @param config - validated {@link Config}; thresholds are re-checked fail-loud here.
 */
export function apply(ctx: Context, config: Config): void {
  const options = normalizeOptions(config)
  const records = new WeakMap<Session, SessionRecord>()

  /** Cordis `emit` is stop-on-throw — nothing from this plugin may escape. */
  const contain = (step: () => void): void => {
    try {
      step()
    } catch (error) {
      ctx.logger.warn(`loop-doctor/detector: observation step failed: ${String(error)}`)
    }
  }

  /** Emit every signal the current state supports that has not been emitted yet. */
  const checkpoint = (session: Session, record: SessionRecord): void => {
    const signals = detectAll(record.analysis, String(session.id), options)
    for (const signal of signals) {
      const key = signalKey(signal)
      if (record.emitted.has(key)) continue
      record.emitted.add(key)
      ctx.emit('loop-doctor/signal', session, signal)
    }
  }

  /** Adopt a session: fold its existing log (constructor seeds never firehose), then checkpoint. */
  const adopt = (session: Session): void => {
    /* v8 ignore next -- adoption happens once per (detector-instance, session); a second adopt is a no-op guard */
    if (records.has(session)) return
    const record: SessionRecord = { analysis: createAnalysis(), emitted: new Set() }
    records.set(session, record)
    for (const event of readSessionEvents(session)) {
      foldAnalysis(record.analysis, event, options)
    }
    checkpoint(session, record)
  }

  const ingest = (session: Session, event: SessionEvent): void => {
    let record = records.get(session)
    /* v8 ignore start -- every session passes session/created before any event;
    the create-on-ingest path guards a firehose listener race that never occurs */
    if (record === undefined) {
      record = { analysis: createAnalysis(), emitted: new Set() }
      records.set(session, record)
    }
    /* v8 ignore stop */
    foldAnalysis(record.analysis, event, options)
    // Signals are per-turn findings; turn boundaries are the natural checkpoint.
    if (event.type === 'turn/end') checkpoint(session, record)
  }

  ctx.on('session/created', (session) => {
    contain(() => { adopt(session) })
  })
  ctx.on('session/event', (session, event) => {
    contain(() => { ingest(session, event) })
  })
  ctx.on('session/disposed', (session) => {
    contain(() => {
      const record = records.get(session)
      /* v8 ignore next -- every adopted session has a record at disposal;
      the guard answers the WeakMap's optional lookup */
      if (record !== undefined) {
        checkpoint(session, record)
        records.delete(session)
      }
    })
  })

  // No teardown effect is needed beyond the fiber-scoped listeners above: the
  // per-session records live in a WeakMap, so their entries die with their
  // sessions and a disposed fiber simply stops observing.

  // A hot reload does not replay `session/created`; sweep already-live sessions.
  for (const session of ctx.sessions.list()) {
    contain(() => { adopt(session) })
  }
}
