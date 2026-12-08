/**
 * loop-doctor-advisor — the advice plane of the loop-doctor family.
 *
 * It subscribes to the detector's `loop-doctor/signal` feed, derives one
 * human-reviewable {@link Suggestion} per signal from the fix-pattern
 * sediment, replays the session log to measure whether the suggested fix
 * would actually help, and emits the assembled `loop-doctor/suggestion`
 * events. The same pipeline is exposed as the pure {@link analyzeAndSuggest}
 * function so the `loop_doctor_diagnose` tool and any UI can run it on demand.
 *
 * Everything here is deterministic and read-only: suggestions come from
 * template patterns, verification is a pure function of the session log, and
 * no change is ever applied automatically. A human (or an agent acting on a
 * review) applies the suggestion — that boundary is the whole point of a
 * "human-reviewable optimization suggestion".
 *
 * @module @hubert-hwk/dsh-loop-doctor-advisor
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import z from '@deepseek-ai/schemastery'
import type { DetourSignal } from '@hubert-hwk/dsh-loop-doctor-detector'
import { analyzeLog, readSessionEvents, signalKey } from '@hubert-hwk/dsh-loop-doctor-detector'
import { BUILTIN_FIX_PATTERNS, loadFixPatternsFile, type FixPattern } from './fix-patterns.ts'
import { loadAcceptedFixes, mergePatterns } from './sediment.ts'
import { suggestFor, type Suggestion } from './suggestions.ts'
import {
  DEFAULT_REPLAY_CAPS,
  normalizeReplayCaps,
  verifySignal,
  type ReplayCaps,
  type ReplayOutcome,
} from './replay.ts'

export { loadFixPatternsFile, parseFixPatternLine, BUILTIN_FIX_PATTERNS } from './fix-patterns.ts'
export type { FixPattern, SuggestionTarget } from './fix-patterns.ts'
export {
  acceptedFixId,
  appendAcceptedFix,
  loadAcceptedFixes,
  mergePatterns,
  parseAcceptedFix,
} from './sediment.ts'
export type { AcceptedFix } from './sediment.ts'
export { suggestFor, patternFor, MAX_CONFIDENCE } from './suggestions.ts'
export type { Suggestion } from './suggestions.ts'
export {
  DEFAULT_REPLAY_CAPS,
  errorProneToolCallsSimulation,
  eventCountCapSimulation,
  normalizeReplayCaps,
  promptBloatSimulation,
  repeatReminderSimulation,
  retryBudgetSimulation,
  simulationFor,
  verifySignal,
  type ReplayCaps,
  type ReplayOutcome,
  type ReplaySimulation,
} from './replay.ts'

export const name = 'loop-doctor-advisor'

/** Plugin config. */
export interface Config {
  /**
   * Optional path to a JSONL fix-pattern file (one {@link FixPattern} per
   * line). Absent or empty uses the built-in patterns.
   */
  fixPatternsFile?: string
  /**
   * Optional path to an accepted-fix sediment JSONL (written by the apply
   * plugin). Accepted fixes merge into the pattern set at startup, so a
   * previously validated fix is injected directly on the next match.
   */
  sedimentFile?: string
  /**
   * Fixed policy caps for the `context-thrash` replay simulations. A cap is a
   * deployment constant (never derived from the observed count), so the
   * simulated saving scales with the actual excess.
   */
  replayCaps?: ReplayCaps
}

export const Config = z.object({
  fixPatternsFile: z.string().default(''),
  sedimentFile: z.string().default(''),
  replayCaps: z.object({
    compaction: z.number().default(DEFAULT_REPLAY_CAPS.compaction),
    inject: z.number().default(DEFAULT_REPLAY_CAPS.inject),
    delegation: z.number().default(DEFAULT_REPLAY_CAPS.delegation),
  }).default(DEFAULT_REPLAY_CAPS),
})

/** A suggestion with its replay verification attached. */
export interface AdvisableSuggestion extends Suggestion {
  /** Present when the fix is measurable on the log; `verified` says whether it helps. */
  readonly replay?: ReplayOutcome
}

/** The full diagnosis→advice→verification result for one log. */
export interface AdvisorReport {
  readonly signals: readonly DetourSignal[]
  readonly suggestions: readonly AdvisableSuggestion[]
  /** One-line summary for a compact render. */
  readonly summary: string
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * One assembled, replay-verified suggestion for a detected detour.
     * @param session - the session whose log produced the finding.
     * @param suggestion - the suggestion plus its measured replay outcome.
     * @mode emit
     */
    'loop-doctor/suggestion'(session: Session, suggestion: AdvisableSuggestion): void
  }

  interface Context {
    /**
     * The advisor's live pattern set, re-mergeable at runtime: the apply
     * plugin calls `reload()` after writing a new accepted fix, so the fix
     * takes effect in THIS process — no restart needed. Absent until this
     * plugin mounts.
     */
    loopDoctorPatterns: LoopDoctorPatternsService
  }
}

/**
 * Live pattern management for the advisor. The pattern set is merged once at
 * startup; {@link LoopDoctorPatternsService.reload} re-reads the accepted-fix
 * sediment and swaps the reference, closing the "restart to apply" gap.
 */
export interface LoopDoctorPatternsService {
  /** Re-merge the accepted-fix sediment into the live pattern set. */
  reload(): Promise<void>
}

/**
 * Run the full pipeline on a log: analyze, suggest, verify.
 * @param events - the session's events in log order.
 * @param sessionId - the session identity for findings.
 * @param patterns - fix patterns (defaults to the built-ins).
 * @param options - detector options forwarded to {@link analyzeLog}.
 * @param replayCaps - policy caps for `context-thrash` simulations.
 * @returns the report.
 */
export function analyzeAndSuggest(
  events: readonly SessionEvent[],
  sessionId: string,
  patterns: readonly FixPattern[] = BUILTIN_FIX_PATTERNS,
  options: Parameters<typeof analyzeLog>[2] = {},
  replayCaps: ReplayCaps = DEFAULT_REPLAY_CAPS,
): AdvisorReport {
  const caps = normalizeReplayCaps(replayCaps)
  const signals = analyzeLog(events, sessionId, options)
  const suggestions: AdvisableSuggestion[] = []
  for (const signal of signals) {
    const suggestion = suggestFor(signal, patterns)
    if (suggestion === undefined) continue
    const replay = verifySignal(events, signal, suggestion.fixPatternId, caps)
    /* v8 ignore next -- every detector signal kind/sub has a simulation; replay-undefined is a defensive fall-through */
    suggestions.push(replay === undefined ? suggestion : { ...suggestion, replay })
  }
  const verifiedCount = suggestions.filter((suggestion) => {
    const replay = suggestion.replay
    return replay !== undefined && replay.verified && !replay.simulated
  }).length
  /* v8 ignore next -- a suggestion with replay-undefined never reaches here (the loop above guards it) */
  const simulatedCount = suggestions.filter(suggestion => suggestion.replay?.simulated ?? false).length
  const replaySummary = verifiedCount > 0 && simulatedCount > 0
    ? `${verifiedCount} replay-verified, ${simulatedCount} simulated (policy caps)`
    : verifiedCount > 0
      ? `${verifiedCount} replay-verified`
      : simulatedCount > 0
        ? `${simulatedCount} simulated (policy caps)`
        : 'no replay-verifiable saving'
  const summary = suggestions.length === 0
    ? 'No actionable detours found.'
    : `${signals.length} detour(s), ${suggestions.length} suggestion(s) (${replaySummary}; expert patterns are labeled and unproven);`
      + ' apply only after human review.'
  return { signals, suggestions, summary }
}

/**
 * Install the advisor's listeners.
 * @param ctx - plugin context; listeners are scoped to it and disposed with it.
 * @param config - validated {@link Config}.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  /* v8 ignore next -- Config defaults these to ''; the nullish fallback answers the optional type only */
  const file = config.fixPatternsFile ?? ''
  const basePatterns = file === ''
    ? BUILTIN_FIX_PATTERNS
    : await loadFixPatternsFile(file)
  /* v8 ignore next -- Config defaults these to ''; the nullish fallback answers the optional type only */
  const sedimentFile = config.sedimentFile ?? ''
  let patterns = mergePatterns(basePatterns, sedimentFile === '' ? [] : await loadAcceptedFixes(sedimentFile))
  const caps = normalizeReplayCaps(config.replayCaps)

  ctx.provide('loopDoctorPatterns', {
    async reload(): Promise<void> {
      const accepted = sedimentFile === '' ? [] : await loadAcceptedFixes(sedimentFile)
      patterns = mergePatterns(basePatterns, accepted)
    },
  } satisfies LoopDoctorPatternsService)

  const contain = (step: () => void): void => {
    try {
      step()
    } catch (error) {
      /* v8 ignore next -- suggestFor/verifySignal are pure and do not throw; the catch is fail-contained wiring */
      ctx.logger.warn(`loop-doctor/advisor: advice step failed: ${String(error)}`)
    }
  }

  ctx.on('loop-doctor/signal', (session, signal) => {
    contain(() => {
      const suggestion = suggestFor(signal, patterns)
      if (suggestion === undefined) return
      const replay = verifySignal(readSessionEvents(session), signal, suggestion.fixPatternId, caps)
      /* v8 ignore next -- every detector signal kind/sub has a simulation; replay-undefined is a defensive fall-through */
      const assembled: AdvisableSuggestion = replay === undefined ? suggestion : { ...suggestion, replay }
      ctx.emit('loop-doctor/suggestion', session, assembled)
    })
  })
}

// signalKey is re-exported for consumers that dedupe suggestions by identity.
export { signalKey }
