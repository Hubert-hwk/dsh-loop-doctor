import { describe, expect, it } from 'vitest'
import type { DetourSignal } from '@deepseek-ai/dsh-loop-doctor-detector'
import {
  DEFAULT_REPLAY_CAPS,
  errorProneToolCallsSimulation,
  eventCountCapSimulation,
  normalizeReplayCaps,
  promptBloatSimulation,
  simulationFor,
  verifySignal,
} from '@deepseek-ai/dsh-loop-doctor-advisor'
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
} from '../../detector/tests/log-builder.ts'

const SESSION = 'replay-session'

function signal(partial: Partial<DetourSignal> & Pick<DetourSignal, 'kind' | 'turn' | 'metric'>): DetourSignal {
  return {
    sessionId: SESSION,
    metricUnit: 'events',
    evidence: [],
    detail: 'test',
    ...partial,
  }
}

describe('normalizeReplayCaps', () => {
  it('defaults missing caps and accepts explicit ones', () => {
    expect(normalizeReplayCaps()).toEqual(DEFAULT_REPLAY_CAPS)
    expect(normalizeReplayCaps({ compaction: 5 })).toEqual({ compaction: 5, inject: 10, delegation: 15 })
  })

  it('rejects non-positive or non-integer caps', () => {
    expect(() => normalizeReplayCaps({ compaction: 0 })).toThrow(/positive integer/)
    expect(() => normalizeReplayCaps({ inject: 1.5 })).toThrow(/positive integer/)
    expect(() => normalizeReplayCaps({ delegation: -1 })).toThrow(/positive integer/)
  })
})

describe('eventCountCapSimulation', () => {
  it('counts compaction starts', () => {
    const log = newLog()
    compaction(log, 1)
    compaction(log, 2)
    compaction(log, null)
    const simulation = eventCountCapSimulation(1, 'compaction-cap', 'Cap compactions')
    expect(simulation.simulated).toBe(true)
    expect(simulation.metric(log.events)).toBe(3)
    expect(simulation.afterFix(log.events)).toBe(1)
  })

  it('counts injected (non-user) messages', () => {
    const log = newLog()
    injectMessage(log, 'plugin-a')
    injectMessage(log, 'plugin-b')
    injectMessage(log, 'plugin-c')
    const simulation = eventCountCapSimulation(2, 'inject-cap', 'Cap injected')
    expect(simulation.metric(log.events)).toBe(3)
    expect(simulation.afterFix(log.events)).toBe(2)
  })

  it('counts delegation markers (subagent descriptors and hook invocations)', () => {
    const log = newLog()
    subagentDescriptor(log)
    subagentDescriptor(log)
    log.append('hook/invoked', { turn: 1, point: 'PreToolUse', dialect: 'codex', handlerId: 'h' })
    const simulation = eventCountCapSimulation(2, 'delegation-cap', 'Cap delegations')
    expect(simulation.metric(log.events)).toBe(3)
    expect(simulation.afterFix(log.events)).toBe(2)
  })

  it('returns 0 for an unknown counter id', () => {
    const log = newLog()
    compaction(log, 1)
    const simulation = eventCountCapSimulation(1, 'unknown-cap', 'Unknown')
    expect(simulation.metric(log.events)).toBe(0)
    expect(simulation.afterFix(log.events)).toBe(0)
  })
})

describe('errorProneToolCallsSimulation', () => {
  it('counts every call to a tool that errored at least maxErrors times, and keeps the first budget', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    const a1 = toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolResult(log, 1, 1, a1, true, 'ERR')
    const a2 = toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolResult(log, 1, 1, a2, true, 'ERR')
    const a3 = toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolResult(log, 1, 1, a3, false)
    // bash never errors — not error-prone
    const b1 = toolCall(log, 1, 1, 'bash', { cmd: 'ls' })
    toolResult(log, 1, 1, b1, false)
    turnEnd(log, 1)

    const simulation = errorProneToolCallsSimulation(2)
    expect(simulation.metric(log.events)).toBe(3) // all three grep calls
    expect(simulation.afterFix(log.events)).toBe(2) // keep first 2, drop the 3rd
  })

  it('treats a tool as error-prone only at maxErrors; a lone error stays full', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    const a1 = toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolResult(log, 1, 1, a1, true, 'ERR')
    const a2 = toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolResult(log, 1, 1, a2, false)
    turnEnd(log, 1)

    const simulation = errorProneToolCallsSimulation(2)
    expect(simulation.metric(log.events)).toBe(0) // below maxErrors
    expect(simulation.afterFix(log.events)).toBe(0)
  })

  it('ignores an orphan tool/result whose call id has no preceding call', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    const a1 = toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolResult(log, 1, 1, a1, true, 'ERR')
    toolResult(log, 1, 1, 'never-called', true, 'ERR')
    toolResult(log, 1, 1, a1, true, 'ERR')
    turnEnd(log, 1)

    const simulation = errorProneToolCallsSimulation(2)
    expect(simulation.metric(log.events)).toBe(1)
    expect(simulation.afterFix(log.events)).toBe(1)
  })
})

describe('promptBloatSimulation', () => {
  it('measures the last system prompt length and freezes it at the first', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    requestHeader(log, 'short')
    turnStart(log, 2)
    requestHeader(log, 'a much longer system prompt')
    turnEnd(log, 2)
    const simulation = promptBloatSimulation()
    expect(simulation.simulated).toBe(true)
    expect(simulation.metric(log.events)).toBe('a much longer system prompt'.length)
    expect(simulation.afterFix(log.events)).toBe('short'.length)
  })

  it('handles a missing system prompt as length 0', () => {
    const log = newLog()
    requestHeader(log, undefined)
    const simulation = promptBloatSimulation()
    expect(simulation.metric(log.events)).toBe(0)
    expect(simulation.afterFix(log.events)).toBe(0)
  })

  it('handles an empty log as 0', () => {
    const log = newLog()
    const simulation = promptBloatSimulation()
    expect(simulation.metric(log.events)).toBe(0)
    expect(simulation.afterFix(log.events)).toBe(0)
  })
})

describe('simulationFor', () => {
  it('picks the repeat reminder for retry-storm with a repeat: sub', () => {
    expect(simulationFor(signal({ kind: 'retry-storm', turn: 1, metric: 4, sub: 'repeat:grep' }))?.id).toBe('repeat-reminder')
  })

  it('picks the retry budget for retry-storm without a sub', () => {
    expect(simulationFor(signal({ kind: 'retry-storm', turn: 1, metric: 3 }))?.id).toBe('retry-budget')
  })

  it('picks the error-prone-tool budget for tool-misuse', () => {
    expect(simulationFor(signal({ kind: 'tool-misuse', turn: 1, metric: 3, sub: 'bash' }))?.id).toBe('error-prone-tool-budget')
  })

  it('picks the retry budget for effect-churn', () => {
    expect(simulationFor(signal({ kind: 'effect-churn', turn: 1, metric: 4 }))?.id).toBe('retry-budget')
  })

  it('picks the three context-thrash cap simulations by sub', () => {
    expect(simulationFor(signal({ kind: 'context-thrash', turn: 1, metric: 3, sub: 'compaction' }))?.id).toBe('compaction-cap')
    expect(simulationFor(signal({ kind: 'context-thrash', turn: 1, metric: 3, sub: 'inject' }))?.id).toBe('inject-cap')
    expect(simulationFor(signal({ kind: 'context-thrash', turn: 1, metric: 3, sub: 'delegation' }))?.id).toBe('delegation-cap')
    expect(simulationFor(signal({ kind: 'context-thrash', turn: 1, metric: 3, sub: 'unknown' }))).toBeUndefined()
  })

  it('picks the prompt freeze for prompt-bloat', () => {
    expect(simulationFor(signal({ kind: 'prompt-bloat', turn: 1, metric: 3 }))?.id).toBe('prompt-freeze')
  })
})

describe('verifySignal', () => {
  it('returns undefined when no simulation applies', () => {
    const log = newLog()
    expect(verifySignal(log.events, signal({ kind: 'context-thrash', turn: 1, metric: 1, sub: 'nope' }), 'fix')).toBeUndefined()
  })

  it('labels retry-storm and effect-churn savings in ms', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    llmRetry(log, 1, 1, 1)
    llmRetry(log, 1, 1, 2)
    llmRetry(log, 1, 1, 3)
    turnEnd(log, 1)

    const retryOutcome = verifySignal(log.events, signal({ kind: 'retry-storm', turn: 1, metric: 3 }), 'retry-storm-provider')
    expect(retryOutcome?.unit).toBe('ms')
    expect(retryOutcome?.verified).toBe(true) // 3 retries > budget 2

    const churnOutcome = verifySignal(log.events, signal({ kind: 'effect-churn', turn: 1, metric: 3 }), 'effect-churn')
    expect(churnOutcome?.unit).toBe('ms')
  })

  it('labels prompt-bloat savings in chars and context-thrash in count', () => {
    const promptLog = newLog()
    requestHeader(promptLog, 'short')
    requestHeader(promptLog, 'longer prompt')
    const promptOutcome = verifySignal(promptLog.events, signal({ kind: 'prompt-bloat', turn: 1, metric: 2 }), 'prompt-bloat')
    expect(promptOutcome?.unit).toBe('chars')

    const thrashLog = newLog()
    compaction(thrashLog, 1)
    compaction(thrashLog, 2)
    compaction(thrashLog, 3)
    const thrashOutcome = verifySignal(thrashLog.events, signal({ kind: 'context-thrash', turn: 1, metric: 3, sub: 'compaction' }), 'context-thrash-compaction')
    expect(thrashOutcome?.unit).toBe('count')
    expect(thrashOutcome?.simulated).toBe(true)
  })

  it('labels repeated-call savings in calls', () => {
    const log = newLog()
    turnStart(log, 1)
    stepStart(log, 1, 1)
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    toolCall(log, 1, 1, 'grep', { q: 'x' })
    turnEnd(log, 1)
    const outcome = verifySignal(log.events, signal({ kind: 'retry-storm', turn: 1, metric: 3, sub: 'repeat:grep' }), 'retry-storm-repeat')
    expect(outcome?.unit).toBe('calls')
  })
})
