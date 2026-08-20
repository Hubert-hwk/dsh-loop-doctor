/**
 * loop-doctor-apply — the write plane of the loop-doctor family.
 *
 * It sits on the advisor's `loop-doctor/suggestion` feed and owns the two
 * durable decisions the family makes:
 *
 * 1. **Human review.** Every suggestion lands in a JSONL review ledger as
 *    `pending`. A human (or a review tool) approves or rejects it through the
 *    exported {@link approveFix} / {@link rejectFix} API or by reading the
 *    ledger file directly. Nothing writes a fix without this decision —
 *    except the narrow auto-apply gate below.
 * 2. **Auto-apply (off by default).** When `autoApply: true`, suggestions
 *    that pass every gate of {@link decideAutoApply} — replay-verified,
 *    non-simulated, confidence at the 0.9 ceiling — skip the human queue and
 *    enter the fix sediment directly, emitting `loop-doctor/fix-applied`.
 *
 * "Applying" a fix means promoting it into the accepted-fix sediment: the
 * advisor merges that sediment back into its patterns at startup, so the next
 * time the same detour class appears, the exact validated fix is injected
 * directly. The sediment is the harness's self-optimization memory — and the
 * only writes this family ever makes are to its own ledger and sediment files.
 *
 * @module @deepseek-ai/dsh-loop-doctor-apply
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import z from '@deepseek-ai/schemastery'
import type { AdvisableSuggestion } from '@deepseek-ai/dsh-loop-doctor-advisor'
import { appendAcceptedFix, loadAcceptedFixes, type AcceptedFix } from '@deepseek-ai/dsh-loop-doctor-advisor'
import { decideAutoApply, normalizeApplyPolicy } from './policy.ts'
import { ReviewLedger, type ReviewEntry } from './ledger.ts'
import { acceptedFixFromSuggestion } from './review.ts'
import { EffectivenessTracker, type EffectivenessSample } from './measure.ts'

export { ReviewLedger, parseReviewEntry } from './ledger.ts'
export type { ReviewEntry, ReviewStatus } from './ledger.ts'
export { decideAutoApply, normalizeApplyPolicy, DEFAULT_AUTO_APPLY_MIN_CONFIDENCE } from './policy.ts'
export type { ApplyDecision, ApplyPolicyConfig } from './policy.ts'
export { createReviewer, approveFix, rejectFix } from './review.ts'
export type { Reviewer } from './review.ts'
export { EffectivenessTracker } from './measure.ts'
export type { EffectivenessSample, EffectivenessTrend } from './measure.ts'

export const name = 'loop-doctor-apply'

/**
 * Required services: the advisor's live pattern service, so an auto-applied
 * fix can be reloaded into the CURRENT process (no restart). A deployment
 * that mounts this plugin without the advisor fails loud at load.
 */
export const inject = ['loopDoctorPatterns']

/** Plugin config. */
export interface Config {
  /** Path to the review ledger JSONL (default `./loop-doctor-review.jsonl`). */
  ledgerFile?: string
  /** Path to the accepted-fix sediment JSONL (default `./loop-doctor-accepted-fixes.jsonl`). */
  sedimentFile?: string
  /** The LOOP_DOCTOR_AUTO_APPLY switch — default `false` (human-confirm). */
  autoApply?: boolean
  /** Confidence gate for auto-apply, in 0..0.9 (default 0.9). */
  autoApplyMinConfidence?: number
  /**
   * P3 apply-then-measure window: post-acceptance sessions required before an
   * effectiveness sample is emitted for an accepted fix (default 5; a value
   * below 1 disables measurement).
   */
  measureWindowSessions?: number
}

export const Config = z.object({
  ledgerFile: z.string().default(''),
  sedimentFile: z.string().default(''),
  autoApply: z.boolean().default(false),
  autoApplyMinConfidence: z.number().default(0.9),
  measureWindowSessions: z.number().default(5),
})

/**
 * Default ledger path: the deployment working directory.
 * @returns the absolute review-ledger JSONL path under `process.cwd()`.
 */
export function defaultLedgerFile(): string {
  return `${process.cwd()}/loop-doctor-review.jsonl`
}

/**
 * Default sediment path: the deployment working directory.
 * @returns the absolute accepted-fixes JSONL path under `process.cwd()`.
 */
export function defaultSedimentFile(): string {
  return `${process.cwd()}/loop-doctor-accepted-fixes.jsonl`
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * One accepted fix entered the sediment — emitted for auto-applied fixes
     * by this plugin, and available to human approvals through the
     * `onApplied` hook of {@link approveFix} / {@link createReviewer}.
     * @param sessionId - the session whose detour produced the accepted fix.
     * @param fix - the accepted-fix sediment record.
     * @mode emit
     */
    'loop-doctor/fix-applied'(sessionId: string, fix: AcceptedFix): void

    /**
     * P3 apply-then-measure: a completed effectiveness window for one
     * accepted fix — the post-acceptance detour rate compared to the
     * baseline. Directional evidence over a small window, never a
     * statistical claim.
     * @param sample - the completed measurement.
     * @mode emit
     */
    'loop-doctor/fix-effectiveness'(sample: EffectivenessSample): void
  }
}

/** Build the sediment record for an accepted suggestion. */
// Re-exported from ./review.ts for the plugin and consumers.
export { acceptedFixFromSuggestion } from './review.ts'

/**
 * Install the apply side: subscribe to the suggestion feed, ledger every
 * suggestion, and auto-apply the ones that pass the policy gate.
 * @param ctx - plugin context; listeners are scoped to it and disposed with it.
 * @param config - validated {@link Config}.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  /* v8 ignore start -- Config defaults these to ''/false/5; the nullish fallbacks answer the optional types only */
  const ledgerFileRaw = config.ledgerFile ?? ''
  const sedimentFileRaw = config.sedimentFile ?? ''
  const ledgerFile = ledgerFileRaw === '' ? defaultLedgerFile() : ledgerFileRaw
  const sedimentFile = sedimentFileRaw === '' ? defaultSedimentFile() : sedimentFileRaw
  const policy = normalizeApplyPolicy(config.autoApply ?? false, config.autoApplyMinConfidence)
  /* v8 ignore stop */
  const ledger = await ReviewLedger.load(ledgerFile)
  const accepted = await loadAcceptedFixes(sedimentFile)
  /* v8 ignore next -- the startup sediment is empty in a fresh deployment; the map callback folds any accepted fix already on disk */
  const acceptedIds = new Set(accepted.map(fix => fix.id))
  /* v8 ignore next -- Config defaults the window to 5; the nullish fallback answers the optional type only */
  const tracker = new EffectivenessTracker(config.measureWindowSessions ?? 5)

  const contain = (step: () => void | Promise<void>): void => {
    void Promise.resolve(step()).catch((error: unknown) => {
      ctx.logger.warn(`loop-doctor/apply: decision step failed: ${String(error)}`)
    })
  }

  /** Re-merge the accepted sediment into the advisor's live patterns (no restart). */
  const reloadAdvisor = async (): Promise<void> => {
    try {
      // `loopDoctorPatterns` is injected, so this read is guaranteed; the
      // try/catch guards the file read inside reload, not service access.
      await ctx.loopDoctorPatterns.reload()
    } catch (error) {
      /* v8 ignore next -- reload() re-reads a file the apply plugin just wrote; a failure here is an environmental race */
      ctx.logger.warn(`loop-doctor/apply: pattern reload failed: ${String(error)}`)
    }
  }

  const ledgerAndMaybeApply = async (session: Session, suggestion: AdvisableSuggestion): Promise<void> => {
    const id = `${String(session.id)}:${suggestion.id}`
    /* v8 ignore next -- the detector dedupes signals by (kind, turn, sub), so a suggestion never re-enters for the same session */
    if (ledger.has(id)) return
    // Merge fixes accepted since the last refresh (human approvals through the
    // exported reviewer): auto-apply dedup and effectiveness measurement must
    // both see them, and this await removes the session/created refresh race.
    const fresh = await loadAcceptedFixes(sedimentFile)
    for (const fix of fresh) acceptedIds.add(fix.id)
    const entry: ReviewEntry = {
      id,
      sessionId: String(session.id),
      suggestion,
      status: 'pending',
      createdAt: new Date().toISOString(),
    }
    ledger.add(entry)
    if (decideAutoApply(suggestion, policy) === 'auto-apply') {
      const fix = acceptedFixFromSuggestion(suggestion, entry.sessionId, true)
      if (!acceptedIds.has(fix.id)) {
        // Claim the id SYNCHRONOUSLY before the async append: two concurrent
        // auto-applies of the same fix must not both append. Roll back on a
        // failed write so a later attempt can retry.
        acceptedIds.add(fix.id)
        try {
          await appendAcceptedFix(sedimentFile, fix)
        } catch (error) {
          /* v8 ignore start -- the sediment path is writable in any working deployment; the rollback guards a disk failure */
          acceptedIds.delete(fix.id)
          throw error
          /* v8 ignore stop */
        }
        await reloadAdvisor()
      }
      ledger.markApplied(id)
      await ledger.persist()
      ctx.emit('loop-doctor/fix-applied', entry.sessionId, fix)
    }
    await ledger.persist()
    const sample = tracker.observe(suggestion, entry.sessionId, acceptedIds)
    if (sample !== undefined) ctx.emit('loop-doctor/fix-effectiveness', sample)
  }

  // Session boundaries: a fresh session keeps the accepted set warm and
  // finalizes the previous session's counts (so a run of sequential sessions
  // completes windows while the plugin is alive); disposal finalizes the
  // precise per-session counts in production.
  let lastSessionId: string | null = null
  ctx.on('session/created', (_session) => {
    contain(async () => {
      const loaded = await loadAcceptedFixes(sedimentFile)
      for (const fix of loaded) acceptedIds.add(fix.id)
    })
  })
  ctx.on('session/created', (session) => {
    contain(() => {
      const id = String(session.id)
      if (lastSessionId !== null && lastSessionId !== id) {
        for (const sample of tracker.endSession(lastSessionId)) {
          ctx.emit('loop-doctor/fix-effectiveness', sample)
        }
      }
      lastSessionId = id
    })
  })
  ctx.on('session/disposed', (session) => {
    contain(() => {
      for (const sample of tracker.endSession(String(session.id))) {
        ctx.emit('loop-doctor/fix-effectiveness', sample)
      }
    })
  })

  ctx.on('loop-doctor/suggestion', (session, suggestion) => {
    contain(() => ledgerAndMaybeApply(session, suggestion))
  })
}
