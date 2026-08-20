/**
 * The auto-apply policy: which suggestions may enter the sediment WITHOUT a
 * human decision. The gate is deliberately narrow — this is the
 * `LOOP_DOCTOR_AUTO_APPLY` switch, and it defaults OFF:
 *
 * - the switch must be on (`autoApply: true`);
 * - the suggestion's pattern must be `verifiedBy: 'replay'` (expert-judged
 *   fixes never auto-apply);
 * - confidence must clear `autoApplyMinConfidence` (default 0.9 — the cap);
 * - the replay outcome must be present, `verified`, and NOT `simulated`
 *   (policy-cap counterfactuals never auto-apply — only behavior-modeling
 *   findings measured on the exact log may).
 *
 * Everything else stays `pending` in the review ledger for a human decision.
 *
 * @module @deepseek-ai/dsh-loop-doctor-apply/policy
 */

import type { AdvisableSuggestion } from '@deepseek-ai/dsh-loop-doctor-advisor'

/** The auto-apply switch and its confidence gate. */
export interface ApplyPolicyConfig {
  /** Whether verified suggestions may skip human review (default false). */
  autoApply: boolean
  /** Minimum confidence for auto-apply; the suggestion ceiling is 0.9. */
  autoApplyMinConfidence: number
}

/** Default auto-apply confidence gate — the family's confidence ceiling. */
export const DEFAULT_AUTO_APPLY_MIN_CONFIDENCE = 0.9

/** The policy verdict: enter the sediment directly, or queue for a human. */
export type ApplyDecision = 'auto-apply' | 'human-review'

/**
 * Decide whether a suggestion may auto-apply under the policy. Pure and
 * deterministic — the same suggestion + config always yields the same call.
 * @param suggestion - the assembled suggestion (with replay outcome, if any).
 * @param config - the policy switch and confidence gate.
 * @returns `'auto-apply'` only when every gate passes, else `'human-review'`.
 */
export function decideAutoApply(
  suggestion: AdvisableSuggestion,
  config: ApplyPolicyConfig,
): ApplyDecision {
  if (!config.autoApply) return 'human-review'
  if (suggestion.verifiedBy !== 'replay') return 'human-review'
  if (suggestion.confidence < config.autoApplyMinConfidence) return 'human-review'
  const replay = suggestion.replay
  if (replay === undefined || !replay.verified || replay.simulated) return 'human-review'
  return 'auto-apply'
}

/**
 * Validate the policy config, fail-loud.
 * @param autoApply - the switch value.
 * @param minConfidence - the confidence gate (must be in 0..0.9).
 * @returns the completed policy config.
 * @throws when `minConfidence` is not a finite number in 0..0.9.
 */
export function normalizeApplyPolicy(autoApply: boolean, minConfidence: number | undefined): ApplyPolicyConfig {
  const confidence = minConfidence ?? DEFAULT_AUTO_APPLY_MIN_CONFIDENCE
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 0.9) {
    throw new Error(`loop-doctor/apply: invalid autoApplyMinConfidence ${String(confidence)} — must be a finite number in 0..0.9`)
  }
  return { autoApply, autoApplyMinConfidence: confidence }
}
