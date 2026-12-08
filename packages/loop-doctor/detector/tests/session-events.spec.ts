import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { readSessionEvents } from '@hubert-hwk/dsh-loop-doctor-detector'

/**
 * Harness-version compatibility: dsh 0.2 replaced the synchronous
 * `session.events` property with `session.snapshotEvents()`. Every read of a
 * session log in the family goes through this one accessor, so a regression
 * here silently disables detection rather than failing loudly.
 */

const events = [{ type: 'turn/start', seq: 0 }] as unknown as SessionEvent[]

describe('readSessionEvents', () => {
  it('prefers the 0.2.x snapshotEvents accessor', () => {
    const session = { snapshotEvents: () => events }
    expect(readSessionEvents(session)).toBe(events)
  })

  it('prefers snapshotEvents when a session exposes both surfaces', () => {
    const stale = [] as SessionEvent[]
    const session = { snapshotEvents: () => events, events: stale }
    expect(readSessionEvents(session)).toBe(events)
  })

  it('falls back to the 0.1.x events property', () => {
    const session = { events }
    expect(readSessionEvents(session)).toBe(events)
  })

  it('reads a session with neither surface as an empty log', () => {
    expect(readSessionEvents({})).toEqual([])
  })
})
