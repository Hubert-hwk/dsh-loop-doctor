/**
 * P3 apply-then-measure: does an accepted fix actually lower the detour rate?
 *
 * For every accepted fix (`patternId:sub` present in the apply plugin's
 * accepted set), this tracker counts occurrences of the matching detour per
 * session. The FIRST session that observes the fix after it was accepted is
 * the baseline; the next `windowSessions` sessions (each finalized at its
 * disposal, or by an occurrence) form the post series. When the window
 * fills, a sample is emitted comparing the post average to the baseline.
 *
 * Honest scope: this is DIRECTIONAL evidence over a small window, never a
 * statistical claim. For auto-applied fixes the baseline is the acceptance
 * session itself; for human-approved fixes it is the first session observed
 * after the fix entered the accepted set. The sample's `detail` says which.
 *
 * @module @deepseek-ai/dsh-loop-doctor-apply/measure
 */

import type { AdvisableSuggestion } from '@deepseek-ai/dsh-loop-doctor-advisor'
import { acceptedFixId } from '@deepseek-ai/dsh-loop-doctor-advisor'
import type { DetourKind } from '@deepseek-ai/dsh-loop-doctor-detector'

/** Directional comparison of the post-acceptance average to the baseline. */
export type EffectivenessTrend = 'improved' | 'unchanged' | 'worsened'

/** One completed measurement window for an accepted fix. */
export interface EffectivenessSample {
  /** The accepted-fix sediment id (`patternId:sub`). */
  readonly fixId: string
  readonly signalKind: DetourKind
  readonly sub?: string
  /** The session the baseline count was observed in. */
  readonly baselineSessionId: string
  /** Detour occurrences of this (kind, sub) in the baseline session. */
  readonly baselineOccurrences: number
  /** Occurrences per post-acceptance session, in order, one entry per session. */
  readonly postOccurrences: readonly number[]
  readonly trend: EffectivenessTrend
  /** One-line honest account of what was measured. */
  readonly detail: string
}

interface FixTrack {
  readonly fixId: string
  readonly kind: DetourKind
  readonly sub?: string
  baselineSessionId: string
  baselineOccurrences: number
  /** Post sessions (excluding baseline) → occurrence count; finalized at session end. */
  readonly sessions: Map<string, number>
}

/**
 * Counts detour occurrences per session for accepted fixes. Pure and
 * deterministic: the same observation sequence yields the same samples.
 */
export class EffectivenessTracker {
  private readonly tracks = new Map<string, FixTrack>()

  /**
   * @param windowSessions - post-acceptance sessions required to complete a
   *   sample; a value below 1 disables measurement.
   */
  constructor(private readonly windowSessions: number) {}

  /**
   * Observe one detour suggestion. When its fix is accepted, it starts or
   * advances a track; returns a completed sample when a window fills.
   * @param suggestion - the assembled suggestion (one detour occurrence).
   * @param sessionId - the session the occurrence belongs to.
   * @param acceptedIds - the accepted-fix id set (`patternId:sub`).
   * @returns a completed {@link EffectivenessSample}, or `undefined`.
   */
  observe(suggestion: AdvisableSuggestion, sessionId: string, acceptedIds: ReadonlySet<string>): EffectivenessSample | undefined {
    if (this.windowSessions < 1) return undefined
    const fixId = acceptedFixId(suggestion.fixPatternId, suggestion.sub)
    if (!acceptedIds.has(fixId)) return undefined
    let track = this.tracks.get(fixId)
    if (track === undefined) {
      track = {
        fixId,
        kind: suggestion.signalKind,
        ...(suggestion.sub !== undefined ? { sub: suggestion.sub } : {}),
        baselineSessionId: sessionId,
        baselineOccurrences: 0,
        sessions: new Map(),
      }
      this.tracks.set(fixId, track)
    }
    if (sessionId === track.baselineSessionId) {
      track.baselineOccurrences += 1
      return undefined
    }
    track.sessions.set(sessionId, (track.sessions.get(sessionId) ?? 0) + 1)
    return this.maybeComplete(track)
  }

  /**
   * Finalize one session's counts (call at session disposal): every tracked
   * fix with no occurrence in this session records a clean zero, which can
   * complete a window even when the fix never recurs.
   * @param sessionId - the session that ended.
   * @returns any completed samples.
   */
  endSession(sessionId: string): EffectivenessSample[] {
    const completed: EffectivenessSample[] = []
    for (const track of this.tracks.values()) {
      if (sessionId === track.baselineSessionId) continue
      if (!track.sessions.has(sessionId)) track.sessions.set(sessionId, 0)
      const sample = this.maybeComplete(track)
      if (sample !== undefined) completed.push(sample)
    }
    return completed
  }

  private maybeComplete(track: FixTrack): EffectivenessSample | undefined {
    if (track.sessions.size < this.windowSessions) return undefined
    const post = [...track.sessions.values()]
    const average = post.reduce((sum, value) => sum + value, 0) / post.length
    const trend: EffectivenessTrend = average < track.baselineOccurrences
      ? 'improved'
      : average > track.baselineOccurrences
        ? 'worsened'
        : 'unchanged'
    const sample: EffectivenessSample = {
      fixId: track.fixId,
      signalKind: track.kind,
      ...(track.sub !== undefined ? { sub: track.sub } : {}),
      baselineSessionId: track.baselineSessionId,
      baselineOccurrences: track.baselineOccurrences,
      postOccurrences: post,
      trend,
      detail: `accepted fix ${track.fixId}: baseline ${track.baselineOccurrences} occurrence(s) in the first`
        + ' session observed after acceptance (for auto-apply, that is the acceptance session),'
        + ` then ${post.join(',')} across ${post.length} session(s) — ${trend}`
        + ' (directional evidence over a small window, not a statistical claim)',
    }
    this.tracks.delete(track.fixId)
    return sample
  }
}
