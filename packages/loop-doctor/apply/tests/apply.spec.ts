import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
import * as Detector from '@deepseek-ai/dsh-loop-doctor-detector'
import * as Advisor from '@deepseek-ai/dsh-loop-doctor-advisor'
import type { AdvisableSuggestion } from '@deepseek-ai/dsh-loop-doctor-advisor'
import * as Apply from '@deepseek-ai/dsh-loop-doctor-apply'
import {
  llmRetry,
  stepStart,
  toolCall,
  toolResult,
  turnEnd,
  turnStart,
} from '../../detector/tests/log-builder.ts'

async function scratch(): Promise<{ dir: string; ledger: string; sediment: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'loop-doctor-apply-'))
  return {
    dir,
    ledger: join(dir, 'review.jsonl'),
    sediment: join(dir, 'accepted-fixes.jsonl'),
    // Fire-and-forget plugin writes may still be landing; retry the removal.
    cleanup: async () => {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        try {
          await rm(dir, { recursive: true, force: true })
          return
        } catch {
          await new Promise(resolve => setTimeout(resolve, 25))
        }
      }
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/** Poll until a condition holds — the plugin's ledger writes are fire-and-forget. */
async function waitFor(condition: () => Promise<boolean> | boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  for (;;) {
    if (await condition()) return
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** A suggestion fixture shaped like the advisor's output. */
function suggestion(
  partial: Partial<Omit<AdvisableSuggestion, 'replay'>> & { replay?: AdvisableSuggestion['replay'] | undefined } = {},
): AdvisableSuggestion {
  const { replay, ...rest } = partial
  return {
    id: 'retry-storm:1:repeat:grep',
    signalKind: 'retry-storm',
    turn: 1,
    sub: 'repeat:grep',
    title: 'Stop repeating identical calls',
    action: 'Add a system-prompt rule',
    target: 'prompt',
    rationale: 'loop',
    confidence: 0.8,
    fixPatternId: 'retry-storm-repeat',
    verifiedBy: 'replay',
    // Default replay unless the caller explicitly passes `replay` (even undefined).
    ...('replay' in partial ? {} : { replay: { fixId: 'retry-storm-repeat', signalKind: 'retry-storm', before: 3, after: 2, avoided: 1, verified: true, simulated: false, unit: 'calls', detail: 'x' } }),
    ...rest,
    ...(replay !== undefined ? { replay } : {}),
  }
}

/** A turn that repeats one identical tool call four times (repeat-tool detour). */
function driveRepeat(session: Session): void {
  turnStart(session, 1)
  stepStart(session, 1, 1)
  toolCall(session, 1, 1, 'grep', { q: 'x' })
  toolCall(session, 1, 1, 'grep', { q: 'x' })
  toolCall(session, 1, 1, 'grep', { q: 'x' })
  toolCall(session, 1, 1, 'grep', { q: 'x' })
  turnEnd(session, 1)
}
describe('auto-apply policy', () => {
  it('defaults to human-review when the switch is off', () => {
    const policy = Apply.normalizeApplyPolicy(false, undefined)
    expect(policy.autoApply).toBe(false)
    expect(Apply.decideAutoApply(suggestion(), policy)).toBe('human-review')
  })

  it('never auto-applies expert-judged, low-confidence, or simulated fixes', () => {
    const on = Apply.normalizeApplyPolicy(true, 0.9)
    expect(Apply.decideAutoApply(suggestion({ verifiedBy: 'expert' }), on)).toBe('human-review')
    expect(Apply.decideAutoApply(suggestion({ confidence: 0.8 }), on)).toBe('human-review')
    expect(Apply.decideAutoApply(suggestion({ confidence: 0.7 }), on)).toBe('human-review')
    // At the ceiling, a broken replay outcome still blocks auto-apply: the
    // confidence gate passes (0.9 >= 0.9) so the replay gate is what rejects.
    expect(Apply.decideAutoApply(suggestion({
      confidence: 0.9,
      replay: { ...suggestion().replay!, simulated: true },
    }), on)).toBe('human-review')
    expect(Apply.decideAutoApply(suggestion({
      confidence: 0.9,
      replay: { ...suggestion().replay!, verified: false },
    }), on)).toBe('human-review')
    expect(Apply.decideAutoApply(suggestion({ confidence: 0.9, replay: undefined }), on)).toBe('human-review')
  })

  it('auto-applies a replay-verified, ceiling-confidence fix when the switch is on', () => {
    const on = Apply.normalizeApplyPolicy(true, 0.9)
    expect(Apply.decideAutoApply(suggestion({ confidence: 0.9 }), on)).toBe('auto-apply')
  })

  it('fails loud on an out-of-range confidence gate', () => {
    expect(() => Apply.normalizeApplyPolicy(true, 0.95)).toThrow(/0\.0\.\.0\.9|0\.\.0\.9/)
  })
})

describe('review ledger', () => {
  it('round-trips entries and transitions across reloads', async () => {
    const { ledger: file, cleanup } = await scratch()
    try {
      const ledger = await Apply.ReviewLedger.load(file)
      const entry = {
        id: 's1:retry-storm:1:repeat:grep',
        sessionId: 's1',
        suggestion: suggestion(),
        status: 'pending' as const,
        createdAt: '2026-01-01T00:00:00.000Z',
      }
      ledger.add(entry)
      await ledger.persist()

      const reloaded = await Apply.ReviewLedger.load(file)
      expect(reloaded.get(entry.id)).toMatchObject({ status: 'pending' })

      reloaded.reject(entry.id)
      await reloaded.persist()
      const final = await Apply.ReviewLedger.load(file)
      expect(final.get(entry.id)!.status).toBe('rejected')
      expect(final.get(entry.id)!.decidedAt).toBeDefined()
    } finally {
      await cleanup()
    }
  })

  it('rejects a second decision on the same entry', async () => {
    const { ledger: file, cleanup } = await scratch()
    try {
      const ledger = await Apply.ReviewLedger.load(file)
      ledger.add({
        id: 's1:x', sessionId: 's1', suggestion: suggestion(), status: 'pending', createdAt: '2026-01-01T00:00:00.000Z',
      })
      ledger.markApplied('s1:x')
      expect(() => ledger.reject('s1:x')).toThrow(/already applied/)
      expect(() => ledger.markApplied('missing')).toThrow(/no review entry/)
    } finally {
      await cleanup()
    }
  })

  it('human approval writes the sediment, marks applied, and notifies', async () => {
    const { ledger: file, sediment, cleanup } = await scratch()
    try {
      const ledger = await Apply.ReviewLedger.load(file)
      ledger.add({
        id: 's1:y', sessionId: 's1', suggestion: suggestion({ confidence: 0.9 }), status: 'pending', createdAt: '2026-01-01T00:00:00.000Z',
      })
      const notified: string[] = []
      const fix = await Apply.approveFix(ledger, 's1:y', sediment, (sessionId, accepted) => {
        notified.push(`${sessionId}:${accepted.id}`)
      })
      expect(fix.autoApplied).toBe(false)
      expect(fix.sourceSessionId).toBe('s1')
      expect(ledger.get('s1:y')!.status).toBe('applied')
      expect(notified).toEqual(['s1:retry-storm-repeat:repeat:grep'])

      const raw = await readFile(sediment, 'utf8')
      expect(JSON.parse(raw.trim())).toMatchObject({ id: 'retry-storm-repeat:repeat:grep' })
    } finally {
      await cleanup()
    }
  })

  it('Apply.createReviewer wires approve/reject with the same notification hook', async () => {
    const { ledger: file, sediment, cleanup } = await scratch()
    try {
      const ledger = await Apply.ReviewLedger.load(file)
      ledger.add({
        id: 's1:q', sessionId: 's1', suggestion: suggestion(), status: 'pending', createdAt: '2026-01-01T00:00:00.000Z',
      })
      const seen: string[] = []
      const reviewer = Apply.createReviewer({ ledger, sedimentFile: sediment, onApplied: (_sessionId, _fix) => seen.push(_sessionId) })
      await reviewer.approve('s1:q')
      await reviewer.reject('missing').catch(() => {})
      expect(seen).toEqual(['s1'])
      expect(ledger.get('s1:q')!.status).toBe('applied')
    } finally {
      await cleanup()
    }
  })

  it('human rejection marks rejected without touching the sediment', async () => {
    const { ledger: file, sediment, cleanup } = await scratch()
    try {
      const ledger = await Apply.ReviewLedger.load(file)
      ledger.add({
        id: 's1:z', sessionId: 's1', suggestion: suggestion(), status: 'pending', createdAt: '2026-01-01T00:00:00.000Z',
      })
      await Apply.rejectFix(ledger, 's1:z')
      expect(ledger.get('s1:z')!.status).toBe('rejected')
      await expect(readFile(sediment, 'utf8')).rejects.toThrow(/ENOENT/)
    } finally {
      await cleanup()
    }
  })
})

describe('plugin wiring', () => {
  it('human-confirm mode: every suggestion lands pending and nothing auto-applies', async () => {
    const files = await scratch()
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(Detector, {})
    await ctx.plugin(Advisor, {})
    await ctx.plugin(Apply, {
      ledgerFile: files.ledger,
      sedimentFile: files.sediment,
      autoApply: false,
    })
    const session = ctx.sessions.create(SessionId('a1'))
    turnStart(session, 1)
    stepStart(session, 1, 1)
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    turnEnd(session, 1)

    await waitFor(async () => (await Apply.ReviewLedger.load(files.ledger)).pending().length === 1)
    const ledger = await Apply.ReviewLedger.load(files.ledger)
    const pending = ledger.pending()
    expect(pending).toHaveLength(1)
    expect(pending[0]!.suggestion.fixPatternId).toBe('retry-storm-repeat')
    await expect(readFile(files.sediment, 'utf8')).rejects.toThrow(/ENOENT/)
    await files.cleanup()
  })

  it('auto-apply mode: only ceiling-confidence, replay-verified fixes enter the sediment', async () => {
    const files = await scratch()
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(Detector, {})
    await ctx.plugin(Advisor, {})
    const applied: Array<{ id: string; autoApplied: boolean }> = []
    ctx.on('loop-doctor/fix-applied', (_session, fix) => {
      applied.push({ id: fix.id, autoApplied: fix.autoApplied })
    })
    await ctx.plugin(Apply, {
      ledgerFile: files.ledger,
      sedimentFile: files.sediment,
      autoApply: true,
      autoApplyMinConfidence: 0.9,
    })
    const session = ctx.sessions.create(SessionId('a2'))

    // Effect-churn (confidence 0.9, replay-verified) → auto-applies.
    turnStart(session, 1)
    stepStart(session, 1, 1)
    llmRetry(session, 1, 1, 1)
    llmRetry(session, 1, 1, 2)
    llmRetry(session, 1, 1, 3)
    const call = toolCall(session, 1, 1, 'bash', { cmd: 'x' })
    toolResult(session, 1, 1, call, true, 'E')
    turnEnd(session, 1)

    // Repeat-tool (confidence 0.8 < 0.9 gate) → stays pending.
    turnStart(session, 2)
    stepStart(session, 2, 1)
    toolCall(session, 2, 1, 'grep', { q: 'x' })
    toolCall(session, 2, 1, 'grep', { q: 'x' })
    toolCall(session, 2, 1, 'grep', { q: 'x' })
    toolCall(session, 2, 1, 'grep', { q: 'x' })
    turnEnd(session, 2)

    await waitFor(async () => {
      const ledger = await Apply.ReviewLedger.load(files.ledger)
      return ledger.list().some(entry => entry.status === 'applied' && entry.suggestion.fixPatternId === 'effect-churn')
    })
    const ledger = await Apply.ReviewLedger.load(files.ledger)
    const appliedEntries = ledger.list().filter(entry => entry.status === 'applied')
    const pendingEntries = ledger.list().filter(entry => entry.status === 'pending')
    expect(appliedEntries.some(entry => entry.suggestion.fixPatternId === 'effect-churn')).toBe(true)
    expect(pendingEntries.some(entry => entry.suggestion.fixPatternId === 'retry-storm-repeat')).toBe(true)
    expect(applied).toHaveLength(1)
    expect(applied[0]!.autoApplied).toBe(true)
    await files.cleanup()
  })

  it('does not re-ledger a suggestion already decided for the same session', async () => {
    const files = await scratch()
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(Detector, {})
    await ctx.plugin(Advisor, {})
    await ctx.plugin(Apply, { ledgerFile: files.ledger, sedimentFile: files.sediment, autoApply: false })
    const session = ctx.sessions.create(SessionId('a3'))
    turnStart(session, 1)
    stepStart(session, 1, 1)
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    turnEnd(session, 1)

    // Simulate a hot reload: a fresh apply instance loads the same ledger.
    const second = new Context()
    await second.plugin(SessionStore)
    await second.plugin(Detector, {})
    await second.plugin(Advisor, {})
    await second.plugin(Apply, { ledgerFile: files.ledger, sedimentFile: files.sediment, autoApply: false })
    const reloadedSession = second.sessions.create(SessionId('a3'))
    // Adoption replays the same log; the same suggestion must not double-enter.
    turnStart(reloadedSession, 1)
    stepStart(reloadedSession, 1, 1)
    toolCall(reloadedSession, 1, 1, 'grep', { q: 'x' })
    toolCall(reloadedSession, 1, 1, 'grep', { q: 'x' })
    toolCall(reloadedSession, 1, 1, 'grep', { q: 'x' })
    toolCall(reloadedSession, 1, 1, 'grep', { q: 'x' })
    turnEnd(reloadedSession, 1)

    await waitFor(async () => (await Apply.ReviewLedger.load(files.ledger)).pending().length === 1)
    const ledger = await Apply.ReviewLedger.load(files.ledger)
    expect(ledger.pending().filter(entry => entry.suggestion.fixPatternId === 'retry-storm-repeat')).toHaveLength(1)
    await files.cleanup()
  })

  it('closes the loop at runtime: an auto-applied fix changes the next suggestion without restart', async () => {
    const files = await scratch()
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(Detector, {})
    await ctx.plugin(Advisor, { sedimentFile: files.sediment })
    await ctx.plugin(Apply, { ledgerFile: files.ledger, sedimentFile: files.sediment, autoApply: true })

    const suggestionPatterns: string[] = []
    ctx.on('loop-doctor/suggestion', (_session, s) => suggestionPatterns.push(s.fixPatternId))

    const driveChurn = (session: Session): void => {
      turnStart(session, 1)
      stepStart(session, 1, 1)
      llmRetry(session, 1, 1, 1)
      llmRetry(session, 1, 1, 2)
      llmRetry(session, 1, 1, 3)
      const call = toolCall(session, 1, 1, 'write', {})
      toolResult(session, 1, 1, call, true, 'E')
      turnEnd(session, 1)
    }

    // Session A: effect-churn auto-applies using the BASE pattern.
    const a = ctx.sessions.create(SessionId('x-a'))
    driveChurn(a)
    await waitFor(async () => (await Apply.ReviewLedger.load(files.ledger)).list().some(e => e.status === 'applied'))

    // Session B: the same detour now matches the ACCEPTED pattern snapshot —
    // the advisor reloaded at runtime, no restart involved.
    const b = ctx.sessions.create(SessionId('x-b'))
    driveChurn(b)
    await waitFor(() => suggestionPatterns.includes('effect-churn:base'))

    expect(suggestionPatterns).toContain('effect-churn') // first hit: base pattern
    expect(suggestionPatterns).toContain('effect-churn:base') // second hit: accepted, live-reloaded

    // Session B's effect-churn matched the ACCEPTED pattern — its composite id
    // must not double-compose into a duplicate sediment line.
    const lines = (await readFile(files.sediment, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { id: string })
    expect(lines.filter(line => line.id === 'effect-churn:base')).toHaveLength(1)
    await files.cleanup()
  })

  it('closes the loop for human approvals too, when the reviewer wires reload', async () => {
    const files = await scratch()
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(Detector, {})
    await ctx.plugin(Advisor, { sedimentFile: files.sediment })
    await ctx.plugin(Apply, { ledgerFile: files.ledger, sedimentFile: files.sediment, autoApply: false })

    const suggestionPatterns: string[] = []
    ctx.on('loop-doctor/suggestion', (_session, s) => suggestionPatterns.push(s.fixPatternId))


    // Session A: repeat-tool suggestion lands pending (autoApply off).
    const a = ctx.sessions.create(SessionId('h-a'))
    driveRepeat(a)
    await waitFor(async () => (await Apply.ReviewLedger.load(files.ledger)).pending().length === 1)

    // A human approves it through the reviewer, which reloads the live patterns.
    const ledger = await Apply.ReviewLedger.load(files.ledger)
    const reviewer = Apply.createReviewer({
      ledger,
      sedimentFile: files.sediment,
      reload: () => ctx.loopDoctorPatterns.reload(),
    })
    await reviewer.approve(ledger.pending()[0]!.id)

    // Session B: the same detour now matches the ACCEPTED per-context pattern
    // in the same process — no restart, exactly like the auto-apply path.
    const b = ctx.sessions.create(SessionId('h-b'))
    driveRepeat(b)
    await waitFor(() => suggestionPatterns.includes('retry-storm-repeat:repeat:grep'))

    expect(suggestionPatterns).toContain('retry-storm-repeat') // first hit: base pattern
    expect(suggestionPatterns).toContain('retry-storm-repeat:repeat:grep') // second hit: human-accepted, live
    await files.cleanup()
  })

  it('measures effectiveness: after a human-approved fix, clean sessions complete an improved sample', async () => {
    const files = await scratch()
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(Detector, {})
    await ctx.plugin(Advisor, { sedimentFile: files.sediment })
    await ctx.plugin(Apply, {
      ledgerFile: files.ledger,
      sedimentFile: files.sediment,
      autoApply: false,
      measureWindowSessions: 4,
    })

    const samples: Array<{ fixId: string; trend: string; baselineOccurrences: number; postOccurrences: readonly number[] }> = []
    ctx.on('loop-doctor/fix-effectiveness', (sample) => {
      samples.push(sample)
    })

    const driveClean = (session: Session): void => {
      turnStart(session, 1)
      stepStart(session, 1, 1)
      const call = toolCall(session, 1, 1, 'grep', { q: 'y' })
      toolResult(session, 1, 1, call, false)
      turnEnd(session, 1)
    }

    // Session A: the detour that gets reviewed and approved.
    const a = ctx.sessions.create(SessionId('m-a'))
    driveRepeat(a)
    await waitFor(async () => (await Apply.ReviewLedger.load(files.ledger)).pending().length === 1)
    const ledger = await Apply.ReviewLedger.load(files.ledger)
    const reviewer = Apply.createReviewer({
      ledger,
      sedimentFile: files.sediment,
      reload: () => ctx.loopDoctorPatterns.reload(),
    })
    await reviewer.approve(ledger.pending()[0]!.id)

    // Session B: the detour recurs once (becomes the baseline — the fix is
    // now in the accepted set via the per-suggestion refresh).
    const b = ctx.sessions.create(SessionId('m-b'))
    driveRepeat(b)
    // Wait until B's suggestion is fully processed (the tracker observes it
    // right after the ledger persist), so the baseline exists before the
    // sequential clean sessions start finalizing each other.
    await waitFor(async () => (await Apply.ReviewLedger.load(files.ledger)).has('m-b:retry-storm:1:repeat:grep'))

    // Five clean post sessions, created sequentially: each new creation
    // finalizes the previous session's zero count, so the window completes
    // while the plugin is alive (no teardown needed).
    for (const id of ['m-c', 'm-d', 'm-e', 'm-f', 'm-g']) {
      driveClean(ctx.sessions.create(SessionId(id)))
    }

    await waitFor(() => samples.length >= 1)
    expect(samples).toHaveLength(1)
    expect(samples[0]!.fixId).toBe('retry-storm-repeat:repeat:grep')
    expect(samples[0]!.baselineOccurrences).toBe(1)
    expect(samples[0]!.postOccurrences).toEqual([0, 0, 0, 0])
    expect(samples[0]!.trend).toBe('improved')
    await files.cleanup()
  })

  it('auto-applies the same fix once even when two sessions hit it concurrently', async () => {
    const files = await scratch()
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(Detector, {})
    await ctx.plugin(Advisor, {})
    await ctx.plugin(Apply, { ledgerFile: files.ledger, sedimentFile: files.sediment, autoApply: true })

    const drive = (id: string) => {
      const s = ctx.sessions.create(SessionId(id))
      turnStart(s, 1)
      stepStart(s, 1, 1)
      llmRetry(s, 1, 1, 1)
      llmRetry(s, 1, 1, 2)
      llmRetry(s, 1, 1, 3)
      const call = toolCall(s, 1, 1, 'write', {})
      toolResult(s, 1, 1, call, true, 'E')
      turnEnd(s, 1)
    }
    drive('p1')
    drive('p2')

    await waitFor(async () => {
      const ledger = await Apply.ReviewLedger.load(files.ledger)
      return ledger.list().filter(e => e.status === 'applied' && e.suggestion.fixPatternId === 'effect-churn').length >= 2
    })
    const lines = (await readFile(files.sediment, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { id: string })
    expect(lines.filter(line => line.id === 'effect-churn:base')).toHaveLength(1)
    await files.cleanup()
  })
})

describe('ledger and review edge paths', () => {
  it('parseReviewEntry fails loud on every malformed shape', () => {
    const valid = {
      id: 'x',
      sessionId: 's',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'pending',
      suggestion: { id: 'y', signalKind: 'retry-storm', turn: 1, title: 't', action: 'a', target: 'prompt', rationale: 'r', confidence: 0.8, fixPatternId: 'f', verifiedBy: 'replay' },
    }
    expect(() => Apply.parseReviewEntry(null, 1)).toThrow(/must be an object/)
    expect(() => Apply.parseReviewEntry({ ...valid, sessionId: 42 }, 1)).toThrow(/sessionId/)
    expect(() => Apply.parseReviewEntry({ ...valid, status: 'bogus' }, 1)).toThrow(/status/)
    expect(() => Apply.parseReviewEntry({ ...valid, decidedAt: 42 }, 1)).toThrow(/decidedAt/)
    expect(() => Apply.parseReviewEntry({ ...valid, suggestion: null }, 1)).toThrow(/suggestion/)
  })

  it('load rethrows a non-ENOENT error', async () => {
    const files = await scratch()
    try {
      await expect(Apply.ReviewLedger.load(files.dir)).rejects.toThrow()
    } finally {
      await files.cleanup()
    }
  })

  it('add() is a no-op for a duplicate id, and an empty ledger persists to an empty file', async () => {
    const files = await scratch()
    try {
      const ledger = await Apply.ReviewLedger.load(files.ledger)
      ledger.add({ id: 'x', sessionId: 's', status: 'pending', createdAt: 't', suggestion: suggestion() })
      ledger.add({ id: 'x', sessionId: 's', status: 'pending', createdAt: 't', suggestion: suggestion() })
      expect(ledger.list()).toHaveLength(1)
      await ledger.persist()

      const empty = await Apply.ReviewLedger.load(files.ledger)
      expect(empty.list()).toHaveLength(1)
    } finally {
      await files.cleanup()
    }
  })

  it('approveFix rejects a missing entry and a second decision', async () => {
    const files = await scratch()
    try {
      const ledger = await Apply.ReviewLedger.load(files.ledger)
      await expect(Apply.approveFix(ledger, 'missing', files.sediment)).rejects.toThrow(/no review entry/)
      ledger.add({ id: 'x', sessionId: 's', status: 'applied', createdAt: 't', decidedAt: 't2', suggestion: suggestion() })
      await expect(Apply.approveFix(ledger, 'x', files.sediment)).rejects.toThrow(/already applied/)
    } finally {
      await files.cleanup()
    }
  })

  it('exposes the default ledger and sediment file paths', () => {
    expect(Apply.defaultLedgerFile()).toContain('loop-doctor-review.jsonl')
    expect(Apply.defaultSedimentFile()).toContain('loop-doctor-accepted-fixes.jsonl')
  })

  it('persists an empty ledger to an empty file', async () => {
    const files = await scratch()
    try {
      const ledger = await Apply.ReviewLedger.load(files.ledger)
      await ledger.persist()
      const reloaded = await Apply.ReviewLedger.load(files.ledger)
      expect(reloaded.list()).toHaveLength(0)
    } finally {
      await files.cleanup()
    }
  })
})

describe('measurement wiring edge paths', () => {
  it('emits a sample from observe when a single-session window fills', async () => {
    const files = await scratch()
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(Detector, {})
    await ctx.plugin(Advisor, {})
    await ctx.plugin(Apply, {
      ledgerFile: files.ledger,
      sedimentFile: files.sediment,
      autoApply: true,
      measureWindowSessions: 1,
    })

    const samples: Array<{ fixId: string }> = []
    ctx.on('loop-doctor/fix-effectiveness', (sample) => { samples.push(sample) })

    // Turn 1: three retries + a failing call → effect-churn auto-applies.
    const a = ctx.sessions.create(SessionId('w-a'))
    turnStart(a, 1)
    stepStart(a, 1, 1)
    llmRetry(a, 1, 1, 1)
    llmRetry(a, 1, 1, 2)
    llmRetry(a, 1, 1, 3)
    const call = toolCall(a, 1, 1, 'write', {})
    toolResult(a, 1, 1, call, true, 'E')
    turnEnd(a, 1)

    await waitFor(async () => {
      const ledger = await Apply.ReviewLedger.load(files.ledger)
      return ledger.list().some(e => e.status === 'applied' && e.suggestion.fixPatternId === 'effect-churn')
    })

    // Turn 2: the same detour recurs → observe() completes the window and emits.
    const b = ctx.sessions.create(SessionId('w-b'))
    turnStart(b, 1)
    stepStart(b, 1, 1)
    llmRetry(b, 1, 1, 1)
    llmRetry(b, 1, 1, 2)
    llmRetry(b, 1, 1, 3)
    const callB = toolCall(b, 1, 1, 'write', {})
    toolResult(b, 1, 1, callB, true, 'E')
    turnEnd(b, 1)

    await waitFor(() => samples.length >= 1)
    expect(samples[0]!.fixId).toBe('effect-churn:base')
    await files.cleanup()
  })

  it('emits samples at disposal when the window fills there', async () => {
    const files = await scratch()
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(Detector, {})
    await ctx.plugin(Advisor, {})
    await ctx.plugin(Apply, {
      ledgerFile: files.ledger,
      sedimentFile: files.sediment,
      autoApply: true,
      measureWindowSessions: 1,
    })

    const samples: Array<{ fixId: string }> = []
    ctx.on('loop-doctor/fix-effectiveness', (sample) => { samples.push(sample) })

    const a = ctx.sessions.create(SessionId('d-a'))
    turnStart(a, 1)
    stepStart(a, 1, 1)
    llmRetry(a, 1, 1, 1)
    llmRetry(a, 1, 1, 2)
    llmRetry(a, 1, 1, 3)
    const call = toolCall(a, 1, 1, 'write', {})
    toolResult(a, 1, 1, call, true, 'E')
    turnEnd(a, 1)

    await waitFor(async () => {
      const ledger = await Apply.ReviewLedger.load(files.ledger)
      return ledger.list().some(e => e.status === 'applied' && e.suggestion.fixPatternId === 'effect-churn')
    })

    // A clean post session, finalized at disposal, completes the 1-session window.
    const b = ctx.sessions.create(SessionId('d-b'))
    turnStart(b, 1)
    stepStart(b, 1, 1)
    turnEnd(b, 1)

    await ctx.fiber.dispose()
    await waitFor(() => samples.length >= 1)
    expect(samples[0]!.fixId).toBe('effect-churn:base')
    await files.cleanup()
  })
})
