/**
 * The human-review surface: approve/reject over a ledger, plus the
 * sediment-record builder. Everything here is the "write with a decision"
 * path — auto-apply (policy) is the sibling path in the plugin entry.
 *
 * @module @deepseek-ai/dsh-loop-doctor-apply/review
 */

import type { AdvisableSuggestion } from '@deepseek-ai/dsh-loop-doctor-advisor'
import { acceptedFixId, appendAcceptedFix, type AcceptedFix } from '@deepseek-ai/dsh-loop-doctor-advisor'
import { ReviewLedger } from './ledger.ts'

/**
 * Build the sediment record for an accepted suggestion.
 * @param suggestion - the assembled suggestion being accepted.
 * @param sessionId - the session whose detour produced it.
 * @param autoApplied - whether the acceptance came from the policy gate.
 * @returns the accepted-fix record ready for the sediment.
 */
export function acceptedFixFromSuggestion(
  suggestion: AdvisableSuggestion,
  sessionId: string,
  autoApplied: boolean,
): AcceptedFix {
  const id = acceptedFixId(suggestion.fixPatternId, suggestion.sub)
  return {
    id,
    pattern: {
      id,
      kind: suggestion.signalKind,
      ...(suggestion.sub !== undefined ? { sub: suggestion.sub } : {}),
      target: suggestion.target,
      title: suggestion.title,
      action: suggestion.action,
      rationale: suggestion.rationale,
      confidence: suggestion.confidence,
      verifiedBy: suggestion.verifiedBy,
    },
    sourceSessionId: sessionId,
    autoApplied,
    acceptedAt: new Date().toISOString(),
  }
}

/**
 * Human approval: write the pending entry's fix into the sediment and mark it
 * applied. This is the only human-review "apply" — everything else is read-only.
 * @param ledger - the review ledger holding the pending entry.
 * @param entryId - the entry to approve.
 * @param sedimentFile - the sediment file to append to.
 * @param onApplied - optional hook fired with the accepted fix, so a caller
 *   (e.g. the plugin's reviewer) can notify consumers exactly like auto-apply.
 * @returns the accepted-fix record.
 * @throws when the entry is missing or not pending, or the sediment write fails.
 */
export async function approveFix(
  ledger: ReviewLedger,
  entryId: string,
  sedimentFile: string,
  onApplied?: (sessionId: string, fix: AcceptedFix) => void,
): Promise<AcceptedFix> {
  const entry = ledger.get(entryId)
  if (entry === undefined) throw new Error(`loop-doctor/apply: no review entry ${entryId}`)
  if (entry.status !== 'pending') throw new Error(`loop-doctor/apply: review entry ${entryId} is already ${entry.status}`)
  const fix = acceptedFixFromSuggestion(entry.suggestion, entry.sessionId, false)
  await appendAcceptedFix(sedimentFile, fix)
  ledger.markApplied(entryId)
  await ledger.persist()
  onApplied?.(entry.sessionId, fix)
  return fix
}

/**
 * Human rejection: mark the entry rejected. No sediment write.
 * @param ledger - the review ledger holding the pending entry.
 * @param entryId - the entry to reject.
 * @throws when the entry is missing or not pending.
 */
export async function rejectFix(ledger: ReviewLedger, entryId: string): Promise<void> {
  ledger.reject(entryId)
  await ledger.persist()
}

/** A review session over one ledger, wired for notification and live reload. */
export interface Reviewer {
  readonly ledger: ReviewLedger
  approve(entryId: string): Promise<AcceptedFix>
  reject(entryId: string): Promise<void>
}

/**
 * Create the canonical human-review surface: approve/reject over a ledger,
 * with every approval observable through `onApplied` (the same hook the
 * plugin uses to emit `loop-doctor/fix-applied`) and — when `reload` is given
 * (e.g. `() => ctx.loopDoctorPatterns.reload()`) — the advisor's live pattern
 * set refreshed right after the approval, so a human-accepted fix takes
 * effect in the current process, exactly like auto-apply.
 * @param options - the ledger, the sediment file, and the hooks.
 * @returns the reviewer.
 */
export function createReviewer(options: {
  ledger: ReviewLedger
  sedimentFile: string
  onApplied?: (sessionId: string, fix: AcceptedFix) => void
  /** Called after a successful approval to refresh the live pattern set. */
  reload?: () => Promise<void>
}): Reviewer {
  return {
    ledger: options.ledger,
    approve: async (entryId) => {
      const fix = await approveFix(options.ledger, entryId, options.sedimentFile, options.onApplied)
      await options.reload?.()
      return fix
    },
    reject: entryId => rejectFix(options.ledger, entryId),
  }
}
