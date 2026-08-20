/**
 * Deterministic suggestion generation: one {@link DetourSignal} → one
 * human-reviewable {@link Suggestion}, chosen from the fix-pattern sediment.
 *
 * No LLM decides whether a detour exists or what to do about it — the mapping
 * is template-based and the confidence is capped at 0.9. An LLM may later
 * *rewrite the prose* of a suggestion (P1.5 seam), but it never invents a
 * finding or an action that the rules did not support.
 *
 * @module @deepseek-ai/dsh-loop-doctor-advisor/suggestions
 */

import type { DetourSignal } from '@deepseek-ai/dsh-loop-doctor-detector'
import { BUILTIN_FIX_PATTERNS, type FixPattern, type SuggestionTarget } from './fix-patterns.ts'

/** Hard ceiling on suggestion confidence — a diagnostic never claims certainty. */
export const MAX_CONFIDENCE = 0.9

/**
 * One human-reviewable optimization suggestion, derived from one signal.
 * `action` is already concretized (placeholders filled); nothing here is
 * auto-applied — the reviewer (human or agent) decides.
 */
export interface Suggestion {
  /** Stable identity: the source signal's dedup key. */
  readonly id: string
  readonly signalKind: DetourSignal['kind']
  readonly turn: number
  /** The signal's sub-discriminator (tool name, `repeat:<tool>`, …), when any. */
  readonly sub?: string
  readonly title: string
  /** Imperative, concrete change to make. */
  readonly action: string
  /** What kind of harness change this is (prompt / tool / skill / config / process). */
  readonly target: SuggestionTarget
  readonly rationale: string
  /** Deterministic confidence in 0..0.9, capped by {@link MAX_CONFIDENCE}. */
  readonly confidence: number
  /** The fix pattern this suggestion instantiates. */
  readonly fixPatternId: string
  /** Whether the pattern's benefit is replay-measurable (`'replay'`) or expert-judged. */
  readonly verifiedBy: FixPattern['verifiedBy']
}

/** Fill `{tool}` and `{count}` placeholders from the signal. */
function renderAction(template: string, signal: DetourSignal): string {
  return template
    .replaceAll('{tool}', signal.sub?.replace(/^repeat:/, '') ?? 'the tool')
    .replaceAll('{count}', String(signal.metric))
}

/**
 * Match a signal to a fix pattern, by precedence: exact `sub` match first
 * (e.g. an accepted fix recorded for `repeat:grep`), then sub-prefix match
 * (`repeat` matching `repeat:grep`), then the kind's base pattern. Accepted
 * fixes merged into the pattern set therefore win over the base patterns.
 * @param signal - the detour finding to match.
 * @param patterns - the merged pattern set (accepted first, then base).
 * @returns the winning pattern, or `undefined` when no pattern covers the signal.
 */
export function patternFor(signal: DetourSignal, patterns: readonly FixPattern[]): FixPattern | undefined {
  const sub = signal.sub
  if (sub !== undefined) {
    const exact = patterns.find(pattern =>
      pattern.kind === signal.kind && pattern.sub === sub)
    if (exact !== undefined) return exact
    const prefixed = patterns.find(pattern =>
      pattern.kind === signal.kind && pattern.sub !== undefined && sub.startsWith(`${pattern.sub}:`))
    if (prefixed !== undefined) return prefixed
  }
  return patterns.find(pattern => pattern.kind === signal.kind && pattern.sub === undefined)
}

/**
 * Derive the suggestion for one signal.
 * @param signal - the deterministic detour finding.
 * @param patterns - fix patterns to draw from (defaults to the built-ins).
 * @returns the suggestion, or `undefined` when no pattern matches the kind.
 */
export function suggestFor(signal: DetourSignal, patterns: readonly FixPattern[] = BUILTIN_FIX_PATTERNS): Suggestion | undefined {
  const pattern = patternFor(signal, patterns)
  if (pattern === undefined) return undefined
  return {
    id: `${signal.kind}:${signal.turn}:${signal.sub ?? ''}`,
    signalKind: signal.kind,
    turn: signal.turn,
    ...(signal.sub !== undefined ? { sub: signal.sub } : {}),
    title: pattern.title,
    action: renderAction(pattern.action, signal),
    target: pattern.target,
    rationale: pattern.rationale,
    confidence: Math.min(pattern.confidence, MAX_CONFIDENCE),
    fixPatternId: pattern.id,
    verifiedBy: pattern.verifiedBy,
  }
}
