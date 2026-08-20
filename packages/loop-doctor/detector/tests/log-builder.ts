/**
 * Realistic-log builder for loop-doctor tests. Every fixture event goes
 * through `Session.append`, so the logs here pass the same lossless-JSON and
 * surface validation the real loop enforces — a fixture that type-checks is a
 * fixture the loop could actually have produced.
 *
 * @module dsh-loop-doctor-detector/tests/log-builder
 */

import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { CallId, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { RetryId } from '@deepseek-ai/dsh-llm-retry'
import { CompactionId } from '@deepseek-ai/dsh-compaction'

let counter = 0

/** A fresh detached session whose log the test appends into. */
export function newLog(): Session {
  counter += 1
  return Session.create(SessionId(`fixture-${counter}`))
}

export function turnStart(session: Session, turn: number): void {
  session.append('turn/start', { turn })
}

export function stepStart(session: Session, turn: number, step: number): void {
  session.append('step/start', { turn, step })
}

export function turnEnd(session: Session, turn: number, reason: 'completed' | 'error' = 'completed'): void {
  session.append('turn/end', {
    turn,
    reason: reason === 'completed'
      ? { kind: 'completed' }
      : { kind: 'error', error: { message: 'test failure', code: 'UNKNOWN' } },
  })
}

export function requestHeader(session: Session, system: string | undefined): void {
  session.append('request/header', {
    header: {
      config: { provider: 'mock', model: 'mock' },
      ...(system !== undefined ? { system } : {}),
    },
    reason: 'change',
  })
}

export function llmRetry(session: Session, turn: number, step: number, retry: number): void {
  session.append('llm/retry', {
    retryId: RetryId(`r-${turn}-${step}-${retry}`),
    turn,
    step,
    provider: 'mock',
    mode: 'normal',
    policyKey: 'default',
    retry,
    maxRetries: 5,
    delayMs: 250,
    failure: { message: 'provider busy', code: 'RATE_LIMIT', status: 429 },
  })
}

export function toolCall(session: Session, turn: number, step: number, name: string, args: unknown): string {
  const callId = `c-${turn}-${step}-${name}-${counter++}`
  session.append('tool/call', {
    turn,
    step,
    callId: CallId(callId),
    name,
    arguments: JSON.stringify(args),
  })
  return callId
}

export function toolResult(
  session: Session,
  turn: number,
  step: number,
  callId: string,
  isError: boolean,
  errorCode?: string,
): void {
  session.append(
    'tool/result',
    {
      turn,
      step,
      message: createToolResultMessage({
        callId: CallId(callId),
        content: [{ type: 'text', text: isError ? 'boom' : 'ok' }],
        isError,
      }),
      ...(isError && errorCode !== undefined ? { error: { name: 'ToolCallError', code: errorCode } } : {}),
    },
    { surfaceOp: 'append' },
  )
}

export function injectMessage(session: Session, plugin: string): void {
  session.append(
    'user/message',
    createUserMessage({
      content: [{ type: 'text', text: 'injected context' }],
      source: { kind: 'plugin', plugin },
    }),
    { surfaceOp: 'append' },
  )
}

export function compaction(session: Session, turn: number | null): void {
  session.append('compaction/start', { compactionId: CompactionId(`comp-${counter++}`), turn })
}

export function subagentDescriptor(session: Session): void {
  session.append('subagent/descriptor', {
    version: 2,
    mode: 'one-shot',
    provider: 'test',
  })
}
