import { describe, expect, it } from 'vitest'
import {
  analyzeLog,
  canonicalizeArgs,
  createAnalysis,
  detectAll,
  foldAnalysis,
  normalizeOptions,
  signalKey,
  type DetourSignal,
} from '@deepseek-ai/dsh-loop-doctor-detector'
import {
  compaction,
  injectMessage,
  llmRetry,
  newLog,
  requestHeader,
  stepStart,
  subagentDescriptor,
  toolCall,
  toolResult,
  turnEnd,
  turnStart,
} from './log-builder.ts'

const SESSION = 'test-session'

function kinds(signals: DetourSignal[]): string[] {
  return signals.map(signal => signal.kind)
}

describe('retry-storm (llm/retry)', () => {
  it('flags two llm/retry events in one turn', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    llmRetry(log, 1, 1, 1)
    llmRetry(log, 1, 1, 2)
    turnEnd(log, 1)

    const signals = analyzeLog(log.events, SESSION)
    const storm = signals.find(signal => signal.kind === 'retry-storm' && signal.sub === undefined)
    expect(storm).toBeDefined()
    expect(storm!.metric).toBe(2)
    expect(storm!.turn).toBe(1)
    expect(storm!.evidence).toHaveLength(2)
  })

  it('does not flag a single retry', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    llmRetry(log, 1, 1, 1)
    turnEnd(log, 1)

    expect(kinds(analyzeLog(log.events, SESSION))).not.toContain('retry-storm')
  })
})

describe('retry-storm (repeated identical tool calls)', () => {
  it('flags three consecutive identical calls', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    toolCall(log, 1, 1, 'grep', { q: 'symbol' })
    toolCall(log, 1, 1, 'grep', { q: 'symbol' })
    toolCall(log, 1, 1, 'grep', { q: 'symbol' })
    turnEnd(log, 1)

    const signals = analyzeLog(log.events, SESSION)
    const storm = signals.find(signal => signal.kind === 'retry-storm' && signal.sub === 'repeat:grep')
    expect(storm).toBeDefined()
    expect(storm!.metric).toBe(3)
    expect(storm!.evidence).toHaveLength(3)
  })

  it('does not flag two identical calls', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    toolCall(log, 1, 1, 'grep', { q: 'symbol' })
    toolCall(log, 1, 1, 'grep', { q: 'symbol' })
    turnEnd(log, 1)

    expect(kinds(analyzeLog(log.events, SESSION))).not.toContain('retry-storm')
  })

  it('breaks the run when arguments change', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    toolCall(log, 1, 1, 'grep', { q: 'a' })
    toolCall(log, 1, 1, 'grep', { q: 'b' })
    toolCall(log, 1, 1, 'grep', { q: 'a' })
    toolCall(log, 1, 1, 'grep', { q: 'a' })
    turnEnd(log, 1)

    // No run reaches 3: the (a,a) pair after the reset is only length 2.
    expect(kinds(analyzeLog(log.events, SESSION))).not.toContain('retry-storm')
  })

  it('canonicalizes argument key order', () => {
    expect(canonicalizeArgs('{"b":1,"a":2}')).toBe(canonicalizeArgs('{"a":2,"b":1}'))
    expect(canonicalizeArgs('{"nested":{"z":1,"y":[3,2]}}')).toBe('{"nested":{"y":[3,2],"z":1}}')
    expect(canonicalizeArgs('not json')).toBe('not json')
  })
})

describe('tool-misuse', () => {
  it('flags a tool whose failure recurs across turns', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    const first = toolCall(log, 1, 1, 'bash', { cmd: 'rm x' })
    toolResult(log, 1, 1, first, true, 'PERMISSION')
    const second = toolCall(log, 1, 1, 'bash', { cmd: 'rm x' })
    toolResult(log, 1, 1, second, true, 'PERMISSION')
    turnEnd(log, 1, 'error')
    turnStart(log, 2)
    stepStart(log, 2, 1)
    const third = toolCall(log, 2, 1, 'bash', { cmd: 'rm x' })
    toolResult(log, 2, 1, third, true, 'PERMISSION')
    turnEnd(log, 2)

    const signals = analyzeLog(log.events, SESSION)
    const misuse = signals.find(signal => signal.kind === 'tool-misuse' && signal.sub === 'bash')
    expect(misuse).toBeDefined()
    expect(misuse!.turn).toBe(2)
    expect(misuse!.metric).toBe(3)
    expect(misuse!.metricUnit).toBe('errors')
    expect(misuse!.evidence.some(event => event.type === 'tool/call')).toBe(true)
  })

  it('does not flag a tool that is reused successfully after errors', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    const first = toolCall(log, 1, 1, 'bash', { cmd: 'rm x' })
    toolResult(log, 1, 1, first, true, 'PERMISSION')
    const second = toolCall(log, 1, 1, 'bash', { cmd: 'rm x' })
    toolResult(log, 1, 1, second, true, 'PERMISSION')
    turnEnd(log, 1)
    turnStart(log, 2)
    stepStart(log, 2, 1)
    // A later SUCCESSFUL use is not misuse — the failure did not recur.
    const later = toolCall(log, 2, 1, 'bash', { cmd: 'ls' })
    toolResult(log, 2, 1, later, false)
    turnEnd(log, 2)

    const misuse = analyzeLog(log.events, SESSION).find(signal => signal.kind === 'tool-misuse')
    expect(misuse).toBeUndefined()
  })

  it('keeps successful reuse out of the misuse evidence', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    const first = toolCall(log, 1, 1, 'bash', { cmd: 'rm x' })
    toolResult(log, 1, 1, first, true, 'PERMISSION')
    const second = toolCall(log, 1, 1, 'bash', { cmd: 'rm x' })
    toolResult(log, 1, 1, second, true, 'PERMISSION')
    turnEnd(log, 1)
    turnStart(log, 2)
    stepStart(log, 2, 1)
    // A successful call sits BETWEEN the recurring failures — it must not
    // appear in the evidence: only failed reuse attempts are misuse evidence.
    const fine = toolCall(log, 2, 1, 'bash', { cmd: 'ls' })
    toolResult(log, 2, 1, fine, false)
    turnEnd(log, 2)
    turnStart(log, 3)
    stepStart(log, 3, 1)
    const third = toolCall(log, 3, 1, 'bash', { cmd: 'rm x' })
    toolResult(log, 3, 1, third, true, 'PERMISSION')
    turnEnd(log, 3)

    const misuse = analyzeLog(log.events, SESSION).find(signal => signal.kind === 'tool-misuse' && signal.sub === 'bash')
    expect(misuse).toBeDefined()
    const evidenceCalls = misuse!.evidence.filter(event => event.type === 'tool/call') as Array<{ data: { turn: number } }>
    expect(evidenceCalls.some(call => call.data.turn === 2)).toBe(false)
    expect(evidenceCalls.some(call => call.data.turn === 3)).toBe(true)
  })

  it('does not flag a tool whose errors never recur in a later turn', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    const first = toolCall(log, 1, 1, 'bash', { cmd: 'rm x' })
    toolResult(log, 1, 1, first, true, 'PERMISSION')
    const second = toolCall(log, 1, 1, 'bash', { cmd: 'rm x' })
    toolResult(log, 1, 1, second, true, 'PERMISSION')
    turnEnd(log, 1)

    const misuse = analyzeLog(log.events, SESSION).find(signal => signal.kind === 'tool-misuse')
    expect(misuse).toBeUndefined()
  })
})

describe('context-thrash', () => {
  it('flags three compactions in one session', () => {
    const log = newLog()
    for (let turn = 1; turn <= 3; turn += 1) {
      turnStart(log, turn)
      stepStart(log, turn, 1)
      const call = toolCall(log, turn, 1, 'grep', { q: 'x' })
      toolResult(log, turn, 1, call, false)
      turnEnd(log, turn)
      compaction(log, null)
    }

    const signals = analyzeLog(log.events, SESSION)
    const thrash = signals.find(signal => signal.kind === 'context-thrash' && signal.sub === 'compaction')
    expect(thrash).toBeDefined()
    expect(thrash!.metric).toBe(3)
    expect(thrash!.turn).toBe(0)
  })

  it('flags fifteen plugin-injected messages', () => {
    const log = newLog()
    turnStart(log, 1)
    for (let i = 0; i < 15; i += 1) {
      injectMessage(log, 'some-plugin')
    }
    turnEnd(log, 1)

    const signals = analyzeLog(log.events, SESSION)
    const thrash = signals.find(signal => signal.kind === 'context-thrash' && signal.sub === 'inject')
    expect(thrash).toBeDefined()
    expect(thrash!.metric).toBe(15)
  })

  it('flags twenty delegations', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    for (let i = 0; i < 20; i += 1) {
      subagentDescriptor(log)
    }
    turnEnd(log, 1)

    const signals = analyzeLog(log.events, SESSION)
    const thrash = signals.find(signal => signal.kind === 'context-thrash' && signal.sub === 'delegation')
    expect(thrash).toBeDefined()
  })

  it('does not flag a single compaction', () => {
    const log = newLog()
    compaction(log, null)
    expect(kinds(analyzeLog(log.events, SESSION))).not.toContain('context-thrash')
  })
})

describe('prompt-bloat', () => {
  it('flags three consecutive growing system prompts', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    requestHeader(log, 'a')
    requestHeader(log, 'ab')
    requestHeader(log, 'abc')
    turnEnd(log, 1)

    const signals = analyzeLog(log.events, SESSION)
    const bloat = signals.find(signal => signal.kind === 'prompt-bloat')
    expect(bloat).toBeDefined()
    expect(bloat!.metric).toBe(2)
    expect(bloat!.turn).toBe(1)
  })

  it('does not flag a flat or shrinking system prompt', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    requestHeader(log, 'same')
    requestHeader(log, 'same')
    requestHeader(log, 's')
    turnEnd(log, 1)

    expect(kinds(analyzeLog(log.events, SESSION))).not.toContain('prompt-bloat')
  })

  it('is configurable via promptBloatSteps', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    requestHeader(log, 'a')
    requestHeader(log, 'ab')
    turnEnd(log, 1)

    expect(kinds(analyzeLog(log.events, SESSION, { promptBloatSteps: 2 }))).toContain('prompt-bloat')
  })

  it('falls back to turn 0 when headers precede any turn start', () => {
    const log = newLog()
    requestHeader(log, 'a')
    requestHeader(log, 'ab')
    requestHeader(log, 'abc')

    const signals = analyzeLog(log.events, SESSION)
    const bloat = signals.find(signal => signal.kind === 'prompt-bloat')
    expect(bloat).toBeDefined()
    expect(bloat!.turn).toBe(0)
  })
})

describe('effect-churn', () => {
  it('flags a retry coupled with a tool error in the same turn', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    llmRetry(log, 1, 1, 1)
    const call = toolCall(log, 1, 1, 'bash', { cmd: 'x' })
    toolResult(log, 1, 1, call, true, 'BROKEN')
    turnEnd(log, 1)

    const signals = analyzeLog(log.events, SESSION)
    const churn = signals.find(signal => signal.kind === 'effect-churn')
    expect(churn).toBeDefined()
    expect(churn!.metric).toBe(2)
    expect(churn!.evidence).toHaveLength(2)
  })

  it('counts a plain-throw failure (isError without a structured error field) as an error', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    llmRetry(log, 1, 1, 1)
    llmRetry(log, 1, 1, 2)
    const call = toolCall(log, 1, 1, 'bash', { cmd: 'x' })
    // A tool that `throw new Error(...)` produces isError: true but NO `error`
    // field on the session event — the modeled isError flag must carry it.
    toolResult(log, 1, 1, call, true)
    turnEnd(log, 1)

    const signals = analyzeLog(log.events, SESSION)
    expect(signals.find(signal => signal.kind === 'effect-churn')).toBeDefined()
  })

  it('does not flag a retry without a tool error', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    llmRetry(log, 1, 1, 1)
    turnEnd(log, 1)

    expect(kinds(analyzeLog(log.events, SESSION))).not.toContain('effect-churn')
  })
})

describe('engine guarantees', () => {
  it('is deterministic across runs of the same log', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    const call = toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    llmRetry(log, 1, 1, 1)
    toolResult(log, 1, 1, call, true, 'E')
    turnEnd(log, 1)
    compaction(log, null)

    expect(analyzeLog(log.events, SESSION)).toEqual(analyzeLog(log.events, SESSION))
  })

  it('labels every metric with its own unit, distinct from replay units', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    llmRetry(log, 1, 1, 1)
    llmRetry(log, 1, 1, 2)
    const call = toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolResult(log, 1, 1, call, true, 'E')
    turnEnd(log, 1)
    compaction(log, null)
    compaction(log, null)
    compaction(log, null)

    const signals = analyzeLog(log.events, SESSION)
    expect(signals.find(s => s.kind === 'retry-storm' && s.sub === undefined)!.metricUnit).toBe('retries')
    expect(signals.find(s => s.kind === 'effect-churn')!.metricUnit).toBe('events')
    expect(signals.find(s => s.kind === 'context-thrash' && s.sub === 'compaction')!.metricUnit).toBe('events')
  })

  it('bounds the callId attribution map by evicting the oldest entries', () => {
    const state = createAnalysis()
    const options = normalizeOptions({})
    // 4097 distinct calls: the first callId must be evicted by the bound.
    for (let i = 0; i < 4097; i += 1) {
      foldAnalysis(state, {
        type: 'tool/call',
        seq: i,
        time: i,
        data: { turn: 1, step: 1, callId: `c-${i}`, name: `tool-${i}`, arguments: '{}' },
      } as never, options)
    }
    // An error on the EVICTED first call cannot be attributed to any tool.
    foldAnalysis(state, {
      type: 'tool/result',
      seq: 4097,
      time: 4097,
      data: {
        turn: 1,
        step: 1,
        message: { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c-0', content: [], isError: true }], source: { kind: 'tool', callId: 'c-0' } },
        error: { name: 'ToolCallError', code: 'E' },
      },
    } as never, options)
    expect(state.toolErrors.size).toBe(0)
    expect(detectAll(state, SESSION, options).some(s => s.kind === 'tool-misuse')).toBe(false)
  })

  it('produces stable dedup keys', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    turnEnd(log, 1)

    const signals = analyzeLog(log.events, SESSION)
    const keys = signals.map(signalKey)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('normalizeOptions fails loud on invalid thresholds', () => {
    expect(() => normalizeOptions({ retryStormMin: 0 })).toThrow()
    expect(() => normalizeOptions({ repeatToolMin: 1 })).toThrow()
    expect(() => normalizeOptions({ promptBloatSteps: 1.5 })).toThrow()
    expect(() => normalizeOptions({ retryStormMin: 2 })).not.toThrow()
  })

  it('ignores unknown (plugin-merged) event types instead of throwing', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    turnEnd(log, 1)
    // A future plugin's log-only event: merge-extensible logs may carry types
    // this engine has never heard of; the fold must fall through, not throw.
    const foreign = {
      type: 'future-plugin/thing',
      seq: log.seq,
      time: Date.now(),
      data: { anything: true },
    } as unknown as Parameters<typeof analyzeLog>[0][number]

    const signals = analyzeLog([...log.events, foreign], SESSION)
    expect(signals.some(signal => signal.kind === 'retry-storm' && signal.sub === 'repeat:grep')).toBe(true)
  })
})

describe('evidence bounds and edge paths', () => {
  function toolCallEvent(i: number, turn: number, name: string, args: string): never {
    return {
      type: 'tool/call',
      seq: i,
      time: i,
      data: { turn, step: 1, callId: `c-${i}`, name, arguments: args },
    } as never
  }

  function toolErrorEvent(i: number, turn: number, callId: string): never {
    return {
      type: 'tool/result',
      seq: i,
      time: i,
      data: {
        turn,
        step: 1,
        message: { role: 'user', content: [{ type: 'tool-result', toolCallId: callId, content: [], isError: true }], source: { kind: 'tool', callId } },
        error: { name: 'ToolCallError', code: 'E' },
      },
    } as never
  }

  it('caps error evidence at MAX_ERROR_EVIDENCE (50) without losing the misuse signal', () => {
    const state = createAnalysis()
    const options = normalizeOptions({})
    foldAnalysis(state, { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } } as never, options)
    foldAnalysis(state, toolCallEvent(1, 1, 'bash', '{}'), options)
    foldAnalysis(state, toolErrorEvent(2, 1, 'c-1'), options)
    foldAnalysis(state, { type: 'turn/end', seq: 3, time: 3, data: { turn: 1, reason: { kind: 'completed' } } } as never, options)
    foldAnalysis(state, { type: 'turn/start', seq: 4, time: 4, data: { turn: 2 } } as never, options)
    for (let i = 0; i < 51; i += 1) {
      foldAnalysis(state, toolCallEvent(10 + i, 2, 'bash', '{}'), options)
      foldAnalysis(state, toolErrorEvent(100 + i, 2, `c-${10 + i}`), options)
    }
    foldAnalysis(state, { type: 'turn/end', seq: 200, time: 200, data: { turn: 2, reason: { kind: 'completed' } } } as never, options)
    const misuse = detectAll(state, SESSION, options).filter(s => s.kind === 'tool-misuse')
    expect(misuse).toHaveLength(1)
    expect(state.toolErrors.get('bash')?.errors.length).toBeLessThanOrEqual(50)
  })

  it('caps compaction, inject, and delegation evidence at their bounds', () => {
    const state = createAnalysis()
    const options = normalizeOptions({})
    for (let i = 0; i < 51; i += 1) {
      foldAnalysis(state, { type: 'compaction/start', seq: i, time: i, data: { compactionId: `c-${i}`, turn: null } } as never, options)
      foldAnalysis(state, { type: 'user/message', seq: i, time: i, data: { role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'plugin', plugin: 'p' } } } as never, options)
      foldAnalysis(state, { type: 'subagent/descriptor', seq: i, time: i, data: { version: 2, mode: 'one-shot', provider: 'p' } } as never, options)
    }
    const signals = detectAll(state, SESSION, options)
    expect(signals.some(s => s.kind === 'context-thrash' && s.sub === 'compaction')).toBe(true)
    expect(signals.some(s => s.kind === 'context-thrash' && s.sub === 'inject')).toBe(true)
    expect(signals.some(s => s.kind === 'context-thrash' && s.sub === 'delegation')).toBe(true)
  })

  it('folds compaction/end and compaction/summary through the push-only switch arm', () => {
    const state = createAnalysis()
    const options = normalizeOptions({})
    foldAnalysis(state, { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } } as never, options)
    foldAnalysis(state, { type: 'compaction/end', seq: 1, time: 1, data: { compactionId: 'c-1', turn: 1 } } as never, options)
    foldAnalysis(state, { type: 'compaction/summary', seq: 2, time: 2, data: { compactionId: 'c-1', turn: 1 } } as never, options)
    foldAnalysis(state, { type: 'step/start', seq: 3, time: 3, data: { turn: 1, step: 1 } } as never, options)
    foldAnalysis(state, { type: 'step/end', seq: 4, time: 4, data: { turn: 1, step: 1 } } as never, options)
    foldAnalysis(state, { type: 'llm/retry-started', seq: 5, time: 5, data: { turn: 1, step: 1, retryId: 'r', provider: 'p' } } as never, options)
    foldAnalysis(state, { type: 'request/context', seq: 6, time: 6, data: { turn: 1 } } as never, options)
    foldAnalysis(state, { type: 'todo/write', seq: 7, time: 7, data: { todos: [] } } as never, options)
    expect(state.turns.get(1)?.events.length).toBeGreaterThan(0)
  })

  it('ignores a direct user message (source kind user) as non-injected', () => {
    const state = createAnalysis()
    const options = normalizeOptions({})
    foldAnalysis(state, { type: 'user/message', seq: 1, time: 1, data: { role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'user' } } } as never, options)
    expect(state.injects).toHaveLength(0)
  })

  it('records a header with no system prompt as length 0', () => {
    const state = createAnalysis()
    const options = normalizeOptions({})
    foldAnalysis(state, { type: 'request/header', seq: 1, time: 1, data: { header: { config: { provider: 'p', model: 'm' } }, reason: 'change' } } as never, options)
    expect(state.headerLengths).toHaveLength(1)
    expect(state.headerLengths[0]?.length).toBe(0)
  })

  it('shifts the header history beyond MAX_HEADER_HISTORY (32)', () => {
    const state = createAnalysis()
    const options = normalizeOptions({})
    for (let i = 0; i < 33; i += 1) {
      foldAnalysis(state, { type: 'request/header', seq: i, time: i, data: { header: { config: { provider: 'p', model: 'm' }, system: `s${i}` }, reason: 'change' } } as never, options)
    }
    expect(state.headerLengths.length).toBeLessThanOrEqual(32)
  })

  it('emits tool-misuse even when the last failing turn ended completed', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    const c1 = toolCall(log, 1, 1, 'bash', { cmd: 'x' })
    toolResult(log, 1, 1, c1, true, 'E')
    turnEnd(log, 1) // completed, not error
    turnStart(log, 2)
    stepStart(log, 2, 1)
    const c2 = toolCall(log, 2, 1, 'bash', { cmd: 'x' })
    toolResult(log, 2, 1, c2, true, 'E')
    turnEnd(log, 2)

    const signals = analyzeLog(log.events, SESSION)
    const misuse = signals.find(s => s.kind === 'tool-misuse' && s.sub === 'bash')
    expect(misuse).toBeDefined()
    expect(misuse!.detail).not.toContain('ended in error')
  })

  it('notes when the last failing turn itself ended in error', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    const c1 = toolCall(log, 1, 1, 'bash', { cmd: 'x' })
    toolResult(log, 1, 1, c1, true, 'E')
    turnEnd(log, 1) // first failure in a completed turn
    turnStart(log, 2)
    stepStart(log, 2, 1)
    const c2 = toolCall(log, 2, 1, 'bash', { cmd: 'x' })
    toolResult(log, 2, 1, c2, true, 'E')
    turnEnd(log, 2, 'error') // the LAST failure lands in a turn that errored

    const signals = analyzeLog(log.events, SESSION)
    const misuse = signals.find(s => s.kind === 'tool-misuse' && s.sub === 'bash')
    expect(misuse).toBeDefined()
    expect(misuse!.detail).toContain('ended in error')
  })
})
