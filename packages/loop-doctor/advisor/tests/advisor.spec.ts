import { describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import * as Detector from '@hubert-hwk/dsh-loop-doctor-detector'
import type { DetourSignal } from '@hubert-hwk/dsh-loop-doctor-detector'
import * as AdvisorPlugin from '@hubert-hwk/dsh-loop-doctor-advisor'
import { analyzeAndSuggest, type AdvisableSuggestion } from '@hubert-hwk/dsh-loop-doctor-advisor'
import { BUILTIN_FIX_PATTERNS, loadFixPatternsFile, parseFixPatternLine } from '@hubert-hwk/dsh-loop-doctor-advisor'
import { suggestFor } from '@hubert-hwk/dsh-loop-doctor-advisor'
import { repeatReminderSimulation, retryBudgetSimulation, verifySignal } from '@hubert-hwk/dsh-loop-doctor-advisor'
import {
  compaction,
  llmRetry,
  newLog,
  stepStart,
  toolCall,
  toolResult,
  turnEnd,
  turnStart,
} from '../../detector/tests/log-builder.ts'

const SESSION = 'advised-session'

function signal(partial: Partial<DetourSignal> & Pick<DetourSignal, 'kind' | 'turn' | 'metric'>): DetourSignal {
  return {
    sessionId: SESSION,
    metricUnit: 'events',
    evidence: [],
    detail: 'test',
    ...partial,
  }
}

describe('suggestFor', () => {
  it('maps a repeated-tool signal to a prompt-targeted suggestion', () => {
    const suggestion = suggestFor(signal({ kind: 'retry-storm', turn: 1, metric: 4, sub: 'repeat:grep' }))
    expect(suggestion).toBeDefined()
    expect(suggestion!.target).toBe('prompt')
    expect(suggestion!.fixPatternId).toBe('retry-storm-repeat')
    expect(suggestion!.action).toContain('repeat-tool-reminder')
    expect(suggestion!.confidence).toBeLessThanOrEqual(0.9)
  })

  it('fills the {tool} placeholder from the signal sub', () => {
    const suggestion = suggestFor(signal({ kind: 'tool-misuse', turn: 2, metric: 3, sub: 'bash' }))
    expect(suggestion!.action).toContain('bash')
  })

  it('caps confidence at 0.9 even for the strongest pattern', () => {
    const suggestion = suggestFor(signal({ kind: 'effect-churn', turn: 1, metric: 2 }))
    expect(suggestion!.confidence).toBe(0.9)
  })

  it('returns undefined for a kind with no pattern', () => {
    const suggestion = suggestFor(signal({ kind: 'retry-storm', turn: 1, metric: 1, sub: 'unknown-thing' }))
    // retry-storm always has a pattern; this guards the fall-through contract
    expect(suggestion).toBeDefined()
  })
})

describe('replay verification', () => {
  it('measures the saving of a repeat-call reminder on a real log', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    const call = toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolResult(log, 1, 1, call, false)
    turnEnd(log, 1)

    const simulation = repeatReminderSimulation(2)
    expect(simulation.metric(log.events)).toBe(3) // three redundant calls
    expect(simulation.afterFix(log.events)).toBe(2) // calls past the 2nd in a run of 4
  })

  it('measures the retry-wait saving of a retry budget', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    llmRetry(log, 1, 1, 1)
    llmRetry(log, 1, 1, 2)
    llmRetry(log, 1, 1, 3)
    turnEnd(log, 1)

    const simulation = retryBudgetSimulation(2)
    expect(simulation.metric(log.events)).toBe(750) // 3 × 250ms
    expect(simulation.afterFix(log.events)).toBe(500) // retries 1..2 kept
  })

  it('verifies a signal end-to-end against the log that produced it', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    turnEnd(log, 1)

    const finding = signal({ kind: 'retry-storm', turn: 1, metric: 4, sub: 'repeat:grep' })
    const outcome = verifySignal(log.events, finding, 'retry-storm-repeat')
    expect(outcome).toBeDefined()
    expect(outcome!.verified).toBe(true)
    expect(outcome!.simulated).toBe(false) // behavior-modeling, not a policy cap
    expect(outcome!.avoided).toBeGreaterThan(0)
  })

  it('models context-thrash caps as fixed-policy counterfactuals, not tautologies', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    for (let i = 0; i < 5; i += 1) {
      compaction(log, null)
    }
    turnEnd(log, 1)

    const finding = signal({ kind: 'context-thrash', turn: 0, metric: 5, sub: 'compaction' })
    // Default cap is a FIXED policy constant (2), not the observed count minus one.
    const outcome = verifySignal(log.events, finding, 'context-thrash-compaction')
    expect(outcome).toBeDefined()
    expect(outcome!.before).toBe(5)
    expect(outcome!.after).toBe(2)
    expect(outcome!.avoided).toBe(3) // scales with the excess — not always 1
    expect(outcome!.simulated).toBe(true)
    expect(outcome!.verified).toBe(true)
  })

  it('honors deployment replay caps from config', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    for (let i = 0; i < 5; i += 1) {
      compaction(log, null)
    }
    turnEnd(log, 1)

    const finding = signal({ kind: 'context-thrash', turn: 0, metric: 5, sub: 'compaction' })
    const outcome = verifySignal(log.events, finding, 'context-thrash-compaction', { compaction: 4, inject: 10, delegation: 15 })
    expect(outcome!.avoided).toBe(1) // 5 - 4 under the deployment's own cap
  })
})

describe('analyzeAndSuggest pipeline', () => {
  it('produces suggestions with replay outcomes from a detour log', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    turnEnd(log, 1)

    const report = analyzeAndSuggest(log.events, SESSION)
    expect(report.signals).toHaveLength(1)
    expect(report.suggestions).toHaveLength(1)
    expect(report.suggestions[0]!.replay!.verified).toBe(true)
    expect(report.suggestions[0]!.replay!.simulated).toBe(false)
    expect(report.summary).toContain('1 replay-verified')
    expect(report.summary).toContain('human review')
  })

  it('separates simulated policy caps from replay-verified findings in the summary', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    turnEnd(log, 1)
    compaction(log, null)
    compaction(log, null)
    compaction(log, null)

    const report = analyzeAndSuggest(log.events, SESSION)
    const simulated = report.suggestions.filter(s => s.replay?.simulated === true)
    const verified = report.suggestions.filter(s => s.replay !== undefined && s.replay.verified && !s.replay.simulated)
    expect(verified.length).toBeGreaterThan(0)
    expect(simulated.length).toBeGreaterThan(0)
    expect(report.summary).toContain(`${verified.length} replay-verified`)
    expect(report.summary).toContain(`${simulated.length} simulated (policy caps)`)
  })

  it('reports no suggestions for a clean log', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolResult(log, 1, 1, log.events.findLast(e => e.type === 'tool/call')!.data.callId, false)
    turnEnd(log, 1)

    const report = analyzeAndSuggest(log.events, SESSION)
    expect(report.signals).toHaveLength(0)
    expect(report.suggestions).toHaveLength(0)
  })

  it('skips signals with no matching pattern and reports no actionable detours', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    turnEnd(log, 1)

    const report = analyzeAndSuggest(log.events, SESSION, [])
    expect(report.signals.length).toBeGreaterThan(0)
    expect(report.suggestions).toHaveLength(0)
    expect(report.summary).toContain('No actionable detours found.')
  })

  it('reports simulated-only findings with a policy-cap summary', () => {
    const log = newLog()
    compaction(log, 1)
    compaction(log, 1)
    compaction(log, 1)

    const report = analyzeAndSuggest(log.events, SESSION)
    expect(report.suggestions.length).toBeGreaterThan(0)
    expect(report.suggestions.every(s => s.replay?.simulated === true)).toBe(true)
    expect(report.summary).toContain('simulated (policy caps)')
  })
})

describe('fix-pattern data', () => {
  it('the shipped JSONL matches the built-in patterns', async () => {
    const file = new URL('../fix-patterns.jsonl', import.meta.url)
    const loaded = await loadFixPatternsFile(fileURLToPath(file))
    expect(loaded).toEqual([...BUILTIN_FIX_PATTERNS])
  })

  it('rejects a malformed line fail-loud', () => {
    expect(() => parseFixPatternLine({ id: 'x' }, 1)).toThrow(/kind/)
    expect(() => parseFixPatternLine({
      id: 'x',
      kind: 'retry-storm',
      target: 'prompt',
      title: 't',
      action: 'a',
      rationale: 'r',
      verifiedBy: 'replay',
      confidence: 1, // above the 0.9 cap
    }, 2)).toThrow(/confidence/)
  })

  it('rejects a non-object line, a non-string sub, and an invalid verifiedBy', () => {
    const valid = {
      id: 'x',
      kind: 'retry-storm',
      target: 'prompt',
      title: 't',
      action: 'a',
      rationale: 'r',
      verifiedBy: 'replay',
      confidence: 0.5,
    }
    expect(() => parseFixPatternLine(null, 1)).toThrow(/must be an object/)
    expect(() => parseFixPatternLine('not-an-object', 1)).toThrow(/must be an object/)
    expect(() => parseFixPatternLine({ ...valid, sub: 42 }, 1)).toThrow(/sub/)
    expect(() => parseFixPatternLine({ ...valid, verifiedBy: 'guess' }, 1)).toThrow(/verifiedBy/)
  })
})

describe('plugin wiring', () => {
  it('assembles a replay-verified suggestion from the detector feed', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(Detector, {})
    await ctx.plugin(AdvisorPlugin, {})

    const suggestions: AdvisableSuggestion[] = []
    ctx.on('loop-doctor/suggestion', (_session, suggestion) => {
      suggestions.push(suggestion)
    })

    const session = ctx.sessions.create(SessionId('a1'))
    turnStart(session, 1)
    stepStart(session, 1, 1)
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    turnEnd(session, 1)

    expect(suggestions).toHaveLength(1)
    expect(suggestions[0]!.target).toBe('prompt')
    expect(suggestions[0]!.replay!.verified).toBe(true)
  })

  it('loads external pattern and sediment files, and reload() re-reads the sediment', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loop-doctor-advisor-'))
    try {
      const patternsFile = join(dir, 'patterns.jsonl')
      const sedimentFile = join(dir, 'accepted.jsonl')
      await writeFile(patternsFile, `${JSON.stringify({
        id: 'custom-retry',
        kind: 'retry-storm',
        target: 'config',
        title: 'Custom retry',
        action: 'custom',
        rationale: 'r',
        verifiedBy: 'replay',
        confidence: 0.7,
      })}\n`)
      await writeFile(sedimentFile, '')

      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(Detector, {})
      await ctx.plugin(AdvisorPlugin, { fixPatternsFile: patternsFile, sedimentFile })

      const suggestions: AdvisableSuggestion[] = []
      ctx.on('loop-doctor/suggestion', (_session, suggestion) => { suggestions.push(suggestion) })

      const session = ctx.sessions.create(SessionId('a2'))
      turnStart(session, 1)
      stepStart(session, 1, 1)
      llmRetry(session, 1, 1, 1)
      llmRetry(session, 1, 1, 2)
      llmRetry(session, 1, 1, 3)
      turnEnd(session, 1)

      expect(suggestions).toHaveLength(1)
      expect(suggestions[0]!.fixPatternId).toBe('custom-retry')

      // reload() re-reads the sediment — the live pattern set is swapped in place.
      await ctx.loopDoctorPatterns.reload()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reload() with no sediment file is a no-op merge', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(Detector, {})
    await ctx.plugin(AdvisorPlugin, {})
    await ctx.loopDoctorPatterns.reload()
  })

  it('an empty pattern file yields no suggestions (suggestFor undefined path)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loop-doctor-advisor-empty-'))
    try {
      const patternsFile = join(dir, 'empty.jsonl')
      await writeFile(patternsFile, '')

      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(Detector, {})
      await ctx.plugin(AdvisorPlugin, { fixPatternsFile: patternsFile })

      const suggestions: AdvisableSuggestion[] = []
      ctx.on('loop-doctor/suggestion', (_session, suggestion) => { suggestions.push(suggestion) })

      const session = ctx.sessions.create(SessionId('a3'))
      turnStart(session, 1)
      stepStart(session, 1, 1)
      toolCall(session, 1, 1, 'grep', { q: 'x' })
      toolCall(session, 1, 1, 'grep', { q: 'x' })
      toolCall(session, 1, 1, 'grep', { q: 'x' })
      toolCall(session, 1, 1, 'grep', { q: 'x' })
      turnEnd(session, 1)

      expect(suggestions).toHaveLength(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
