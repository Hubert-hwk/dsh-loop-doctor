import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { CallId } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as DiagnoseTool from '@deepseek-ai/dsh-loop-doctor-tool'
import {
  llmRetry,
  stepStart,
  toolCall,
  toolResult,
  turnEnd,
  turnStart,
} from '../../detector/tests/log-builder.ts'

const abort = new AbortController().signal

/** Boot the tool runtime spine plus the diagnose tool. */
async function harness(): Promise<Context> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(DiagnoseTool, {})
  return ctx
}

describe('registration', () => {
  it('registers loop_doctor_diagnose in the tool schema', async () => {
    const ctx = await harness()
    const names = ctx.tools.schemas().map(schema => schema.name)
    expect(names).toContain('loop_doctor_diagnose')
  })
})

describe('execution', () => {
  it('diagnoses a detour session and returns replay-verified suggestions', async () => {
    const ctx = await harness()
    const session = ctx.sessions.create(SessionId('d1'))
    turnStart(session, 1)
    stepStart(session, 1, 1)
    const call = toolCall(session, 1, 1, 'bash', { cmd: 'rm x' })
    toolResult(session, 1, 1, call, true, 'PERMISSION')
    const again = toolCall(session, 1, 1, 'bash', { cmd: 'rm x' })
    toolResult(session, 1, 1, again, true, 'PERMISSION')
    turnEnd(session, 1, 'error')
    turnStart(session, 2)
    stepStart(session, 2, 1)
    const third = toolCall(session, 2, 1, 'bash', { cmd: 'rm x' })
    toolResult(session, 2, 1, third, true, 'PERMISSION')
    turnEnd(session, 2)

    const outcome = await ctx.tools.execute({
      callId: CallId('diag-1'),
      name: 'loop_doctor_diagnose',
      arguments: { sessionId: 'd1' },
      signal: abort,
    })

    expect(outcome.isError).toBe(false)
    const value = outcome.value as {
      sessionId: string
      signals: Array<{ kind: string; sub?: string; metricUnit: string }>
      suggestions: Array<{ target: string; replay?: { verified: boolean; simulated: boolean } }>
    }
    expect(value.sessionId).toBe('d1')
    expect(value.signals.some(signal => signal.kind === 'tool-misuse' && signal.sub === 'bash')).toBe(true)
    const misuse = value.suggestions.find(suggestion => suggestion.target === 'tool')
    expect(misuse).toBeDefined()
    expect(misuse!.replay!.verified).toBe(true)
    expect(misuse!.replay!.simulated).toBe(false)
  })

  it('reports a clean session with no suggestions', async () => {
    const ctx = await harness()
    const session = ctx.sessions.create(SessionId('d2'))
    turnStart(session, 1)
    stepStart(session, 1, 1)
    const call = toolCall(session, 1, 1, 'grep', { q: 'x' })
    toolResult(session, 1, 1, call, false)
    turnEnd(session, 1)

    const outcome = await ctx.tools.execute({
      callId: CallId('diag-2'),
      name: 'loop_doctor_diagnose',
      arguments: { sessionId: 'd2' },
      signal: abort,
    })
    expect(outcome.isError).toBe(false)
    const value = outcome.value as { signals: unknown[]; suggestions: unknown[] }
    expect(value.signals).toHaveLength(0)
    expect(value.suggestions).toHaveLength(0)
  })

  it('fails loudly for an unknown session id', async () => {
    const ctx = await harness()
    const outcome = await ctx.tools.execute({
      callId: CallId('diag-3'),
      name: 'loop_doctor_diagnose',
      arguments: { sessionId: 'missing' },
      signal: abort,
    })
    expect(outcome.isError).toBe(true)
  })

  it('defaults to the calling agent\'s session', async () => {
    const ctx = await harness()
    const session = ctx.sessions.create(SessionId('d4'))
    turnStart(session, 1)
    stepStart(session, 1, 1)
    llmRetry(session, 1, 1, 1)
    llmRetry(session, 1, 1, 2)
    turnEnd(session, 1)

    // A direct execute without an agent and without sessionId must fail loud.
    const outcome = await ctx.tools.execute({
      callId: CallId('diag-4'),
      name: 'loop_doctor_diagnose',
      arguments: {},
      signal: abort,
    })
    expect(outcome.isError).toBe(true)
  })
})

describe('sediment re-read per call', () => {
  it('a second diagnose reflects a fix accepted since the first call', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const nodePath = await import('node:path')
    const { acceptedFixId, appendAcceptedFix } = await import('@deepseek-ai/dsh-loop-doctor-advisor')
    const dir = await mkdtemp(nodePath.join(tmpdir(), 'loop-doctor-tool-sediment-'))
    const sedimentFile = nodePath.join(dir, 'accepted-fixes.jsonl')
    try {
      const ctx = new Context()
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(DiagnoseTool, { sedimentFile })
      const session = ctx.sessions.create(SessionId('t-sed'))
      turnStart(session, 1)
      stepStart(session, 1, 1)
      toolCall(session, 1, 1, 'grep', { q: 'x' })
      toolCall(session, 1, 1, 'grep', { q: 'x' })
      toolCall(session, 1, 1, 'grep', { q: 'x' })
      toolCall(session, 1, 1, 'grep', { q: 'x' })
      turnEnd(session, 1)

      const diagnose = async (): Promise<Array<{ fixPatternId: string }>> => {
        const outcome = await ctx.tools.execute({
          callId: CallId(`sed-${Math.floor(Math.random() * 1e9)}`),
          name: 'loop_doctor_diagnose',
          arguments: { sessionId: 't-sed' },
          signal: abort,
        })
        expect(outcome.isError).toBe(false)
        return (outcome.value as { suggestions: Array<{ fixPatternId: string }> }).suggestions
      }

      // First diagnose: the base pattern applies.
      const first = await diagnose()
      expect(first[0]!.fixPatternId).toBe('retry-storm-repeat')

      // A fix is accepted (sediment grows) between the two calls.
      await appendAcceptedFix(sedimentFile, {
        id: acceptedFixId('retry-storm-repeat', 'repeat:grep'),
        pattern: {
          id: acceptedFixId('retry-storm-repeat', 'repeat:grep'),
          kind: 'retry-storm', sub: 'repeat:grep', target: 'prompt',
          title: 'Stop repeating identical calls', action: 'accepted variant', rationale: 'r',
          confidence: 0.8, verifiedBy: 'replay',
        },
        sourceSessionId: 't-sed', autoApplied: false, acceptedAt: new Date().toISOString(),
      })

      // Second diagnose: the accepted per-context pattern now wins.
      const second = await diagnose()
      expect(second[0]!.fixPatternId).toBe('retry-storm-repeat:repeat:grep')
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })
})

describe('projectReport and renderResult', () => {
  const report = {
    summary: '1 detour(s), 1 suggestion(s) (1 replay-verified)',
    signals: [{
      kind: 'retry-storm' as const,
      turn: 1,
      metric: 4,
      metricUnit: 'events' as const,
      detail: '4 identical calls',
      sub: 'repeat:grep',
      evidence: [{ seq: 1 }, { seq: 2 }, { seq: 3 }, { seq: 4 }] as never,
    }],
    suggestions: [{
      id: 'retry-storm:1:repeat:grep',
      signalKind: 'retry-storm' as const,
      turn: 1,
      title: 'Stop repeating identical calls',
      action: 'Add a rule',
      target: 'prompt' as const,
      confidence: 0.8,
      fixPatternId: 'retry-storm-repeat',
      sub: 'repeat:grep',
      replay: { before: 4, after: 1, avoided: 3, verified: true, simulated: false, unit: 'calls' as const, detail: 'x' },
    }],
  }

  it('projects a signal with a sub and a suggestion with a replay', () => {
    const result = DiagnoseTool.projectReport(report as never, 's')
    expect(result.signals[0]!.sub).toBe('repeat:grep')
    expect(result.suggestions[0]!.replay).toBeDefined()
  })

  it('projects a signal without a sub and a suggestion without a replay', () => {
    const bare = {
      ...report,
      signals: [{ ...report.signals[0], sub: undefined }],
      suggestions: [{ ...report.suggestions[0], replay: undefined }],
    }
    const result = DiagnoseTool.projectReport(bare as never, 's')
    expect(result.signals[0]!.sub).toBeUndefined()
    expect(result.suggestions[0]!.replay).toBeUndefined()
  })

  it('renders every replay badge', () => {
    const verified = DiagnoseTool.renderResult(DiagnoseTool.projectReport(report as never, 's'))
    expect(verified).toContain('repeat:grep')
    expect(verified).toContain('[replay-verified]')

    const baseReplay = report.suggestions[0]!.replay
    const simulated = DiagnoseTool.renderResult(DiagnoseTool.projectReport({
      ...report,
      suggestions: [{ ...report.suggestions[0], replay: { ...baseReplay, simulated: true } }],
    } as never, 's'))
    expect(simulated).toContain('[simulated policy counterfactual]')

    const unverified = DiagnoseTool.renderResult(DiagnoseTool.projectReport({
      ...report,
      suggestions: [{ ...report.suggestions[0], replay: { ...baseReplay, verified: false } }],
    } as never, 's'))
    expect(unverified).toContain('[replay: no measurable saving]')

    const noReplay = DiagnoseTool.renderResult(DiagnoseTool.projectReport({
      ...report,
      suggestions: [{ ...report.suggestions[0], replay: undefined }],
    } as never, 's'))
    expect(noReplay).not.toContain('[replay')
  })

  it('renders a signal without a sub without the slash suffix', () => {
    const bare = DiagnoseTool.renderResult(DiagnoseTool.projectReport({
      ...report,
      signals: [{ ...report.signals[0], sub: undefined }],
    } as never, 's'))
    expect(bare).toContain('[retry-storm] turn 1:')
    expect(bare).not.toContain('[retry-storm/')
  })
})
