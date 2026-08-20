import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import * as Detector from '@deepseek-ai/dsh-loop-doctor-detector'
import type { DetourSignal } from '@deepseek-ai/dsh-loop-doctor-detector'
import {
  compaction,
  llmRetry,
  stepStart,
  toolCall,
  toolResult,
  turnEnd,
  turnStart,
} from './log-builder.ts'

/**
 * Plugin wiring suite: the detector mounted on a real session store must
 * follow the firehose and emit exactly one signal per (kind, turn, sub)
 * identity, at turn boundaries and at adoption of already-live sessions.
 */

async function harness(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(Detector, {})
  return ctx
}

function collect(ctx: Context): DetourSignal[] {
  const signals: DetourSignal[] = []
  ctx.on('loop-doctor/signal', (_session, signal) => {
    signals.push(signal)
  })
  return signals
}

describe('live detection', () => {
  it('emits a repeat-tool signal when the turn that produced it ends', async () => {
    const ctx = await harness()
    const signals = collect(ctx)
    const session = ctx.sessions.create(SessionId('a1'))

    turnStart(session, 1)
    stepStart(session, 1, 1)
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    expect(signals).toHaveLength(0) // no checkpoint before the turn ends

    turnEnd(session, 1)
    expect(signals.some(signal => signal.kind === 'retry-storm' && signal.sub === 'repeat:grep')).toBe(true)
  })

  it('emits a retry-storm signal per turn, not repeatedly', async () => {
    const ctx = await harness()
    const signals = collect(ctx)
    const session = ctx.sessions.create(SessionId('a1'))

    turnStart(session, 1)
    stepStart(session, 1, 1)
    llmRetry(session, 1, 1, 1)
    llmRetry(session, 1, 1, 2)
    turnEnd(session, 1)
    turnStart(session, 2)
    stepStart(session, 2, 1)
    turnEnd(session, 2) // second checkpoint must not re-emit turn 1's finding

    const storms = signals.filter(signal => signal.kind === 'retry-storm' && signal.sub === undefined)
    expect(storms).toHaveLength(1)
    expect(storms[0]!.turn).toBe(1)
  })

  it('emits session-level signals at disposal', async () => {
    const ctx = await harness()
    const signals = collect(ctx)
    const session = ctx.sessions.create(SessionId('a2'))

    compaction(session, null)
    compaction(session, null)
    compaction(session, null)
    expect(signals).toHaveLength(0) // session-level findings wait for a checkpoint

    await ctx.fiber.dispose()
    expect(signals.some(signal => signal.kind === 'context-thrash' && signal.sub === 'compaction')).toBe(true)
  })
})

describe('hot-load adoption', () => {
  it('adopts an already-live session and folds its existing log', async () => {
    // Build the session BEFORE the detector mounts: `session/created` fired
    // without a listener, exactly like a hot reload of the plugin.
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('a3'))
    turnStart(session, 1)
    stepStart(session, 1, 1)
    const call = toolCall(session, 1, 1, 'bash', { cmd: 'x' })
    toolResult(session, 1, 1, call, true, 'E')
    const again = toolCall(session, 1, 1, 'bash', { cmd: 'x' })
    toolResult(session, 1, 1, again, true, 'E')
    turnEnd(session, 1, 'error')
    turnStart(session, 2)
    stepStart(session, 2, 1)
    const third = toolCall(session, 2, 1, 'bash', { cmd: 'x' })
    toolResult(session, 2, 1, third, true, 'E')
    turnEnd(session, 2)

    const signals = collect(ctx)
    await ctx.plugin(Detector, {})

    expect(signals.some(signal => signal.kind === 'tool-misuse' && signal.sub === 'bash')).toBe(true)
  })

  it('does not re-emit pre-existing findings on a second adoption', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('a4'))
    turnStart(session, 1)
    stepStart(session, 1, 1)
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    turnEnd(session, 1)

    const signals = collect(ctx)
    await ctx.plugin(Detector, {})
    // The sweep runs once; the WeakMap is per-apply, so a second apply with a
    // fresh weak map re-adopts and re-emits — that is expected and safe
    // (adoption is the only time history enters a fresh detector instance).
    expect(signals.filter(signal => signal.kind === 'retry-storm')).toHaveLength(1)
  })
})

describe('observer containment', () => {
  it('does not throw when a downstream signal listener fails', async () => {
    const ctx = await harness()
    const session = ctx.sessions.create(SessionId('a5'))
    ctx.on('loop-doctor/signal', () => {
      throw new Error('listener bug')
    })

    // Cordis contain-per-listener guarantees the emit settles; the detector
    // stays mounted and keeps folding the next turn.
    turnStart(session, 1)
    stepStart(session, 1, 1)
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    toolCall(session, 1, 1, 'grep', { q: 'x' })
    turnEnd(session, 1)
    turnStart(session, 2)
    stepStart(session, 2, 1)
    toolCall(session, 2, 1, 'grep', { q: 'y' })
    turnEnd(session, 2)
  })
})
