import { describe, expect, it } from 'vitest'
import type { AdvisableSuggestion } from '@deepseek-ai/dsh-loop-doctor-advisor'
import { EffectivenessTracker } from '@deepseek-ai/dsh-loop-doctor-apply'

function suggestion(partial: Partial<AdvisableSuggestion> = {}): AdvisableSuggestion {
  return {
    id: 'retry-storm:1:repeat:grep',
    signalKind: 'retry-storm',
    turn: 1,
    sub: 'repeat:grep',
    title: 'Stop repeating identical calls',
    action: 'x',
    target: 'prompt',
    rationale: 'r',
    confidence: 0.8,
    fixPatternId: 'retry-storm-repeat',
    verifiedBy: 'replay',
    ...partial,
  }
}

/** The accepted-fix id the tracker matches against. */
const FIX = 'retry-storm-repeat:repeat:grep'

describe('EffectivenessTracker', () => {
  it('measures a clean window as improved when the detour stops recurring', () => {
    const tracker = new EffectivenessTracker(3)
    const accepted = new Set([FIX])

    // Baseline: the acceptance session still hits the detour once.
    expect(tracker.observe(suggestion(), 'session-A', accepted)).toBeUndefined()
    // Three clean post sessions, finalized at disposal.
    expect(tracker.endSession('session-B')).toEqual([])
    expect(tracker.endSession('session-C')).toEqual([])
    const samples = tracker.endSession('session-D')
    expect(samples).toHaveLength(1)
    expect(samples[0]!.fixId).toBe(FIX)
    expect(samples[0]!.baselineSessionId).toBe('session-A')
    expect(samples[0]!.baselineOccurrences).toBe(1)
    expect(samples[0]!.postOccurrences).toEqual([0, 0, 0])
    expect(samples[0]!.trend).toBe('improved')
    expect(samples[0]!.detail).toContain('not a statistical claim')
  })

  it('reports worsened when the detour recurs MORE often after acceptance', () => {
    const tracker = new EffectivenessTracker(2)
    const accepted = new Set([FIX])
    tracker.observe(suggestion(), 'A', accepted) // baseline: 1
    tracker.observe(suggestion(), 'B', accepted) // post session…
    tracker.observe(suggestion(), 'B', accepted) // …with three occurrences
    tracker.observe(suggestion(), 'B', accepted)
    // The second post session (clean) completes the window.
    const samples = tracker.endSession('C')
    expect(samples).toHaveLength(1)
    expect(samples[0]!.postOccurrences).toEqual([3, 0])
    expect(samples[0]!.trend).toBe('worsened') // average 1.5 > baseline 1
    expect(samples[0]!.baselineOccurrences).toBe(1)
  })

  it('ignores detours whose fix is not accepted', () => {
    const tracker = new EffectivenessTracker(3)
    expect(tracker.observe(suggestion(), 'A', new Set())).toBeUndefined()
    expect(tracker.endSession('B')).toEqual([])
  })

  it('treats the first observed session as the baseline for human-approved fixes', () => {
    const tracker = new EffectivenessTracker(2)
    const accepted = new Set([FIX])
    // A session BEFORE the fix was accepted: not matched, no track.
    expect(tracker.observe(suggestion(), 'pre-acceptance', new Set())).toBeUndefined()
    // The first session AFTER acceptance becomes the baseline.
    tracker.observe(suggestion(), 'post-1', accepted)
    const samples = tracker.endSession('post-2')
    expect(samples).toHaveLength(0) // window needs one more post session
    const completed = tracker.endSession('post-3')
    expect(completed).toHaveLength(1)
    expect(completed[0]!.baselineSessionId).toBe('post-1')
  })

  it('a value below 1 disables measurement', () => {
    const tracker = new EffectivenessTracker(0)
    expect(tracker.observe(suggestion(), 'A', new Set([FIX]))).toBeUndefined()
    expect(tracker.endSession('B')).toEqual([])
  })

  it('counts multiple occurrences in the baseline session', () => {
    const tracker = new EffectivenessTracker(1)
    const accepted = new Set([FIX])
    tracker.observe(suggestion(), 'A', accepted)
    tracker.observe(suggestion(), 'A', accepted)
    const samples = tracker.endSession('B')
    expect(samples[0]!.baselineOccurrences).toBe(2)
  })

  it('skips the baseline session itself when finalizing', () => {
    const tracker = new EffectivenessTracker(3)
    tracker.observe(suggestion(), 'A', new Set([FIX]))
    // Finalizing the baseline session must not count it as a post session.
    expect(tracker.endSession('A')).toEqual([])
  })

  it('keeps an observed post session\'s count when it is finalized', () => {
    const tracker = new EffectivenessTracker(2)
    const accepted = new Set([FIX])
    tracker.observe(suggestion(), 'A', accepted) // baseline: 1
    tracker.observe(suggestion(), 'B', accepted) // post session B already has 1 occurrence
    // Finalizing B must NOT reset its already-recorded count to 0.
    const samples = tracker.endSession('B')
    expect(samples).toHaveLength(0) // window needs one more session
    // Re-finalizing B records the clean zero only because the track completed
    // and was deleted; while live, its recorded count stayed.
    const completed = tracker.endSession('C')
    expect(completed[0]!.postOccurrences[0]).toBe(1)
  })

  it('finalizes a non-baseline session with a zero count', () => {
    const tracker = new EffectivenessTracker(3)
    tracker.observe(suggestion(), 'A', new Set([FIX]))
    // A non-baseline session flows through the loop (condition true branch).
    expect(tracker.endSession('B')).toEqual([])
  })

  it('reports unchanged when the post average equals the baseline', () => {
    const tracker = new EffectivenessTracker(1)
    const accepted = new Set([FIX])
    tracker.observe(suggestion(), 'A', accepted) // baseline: 1
    const sample = tracker.observe(suggestion(), 'B', accepted) // post: 1 → window fills → unchanged
    expect(sample?.trend).toBe('unchanged')
  })

  it('emits a sample without a sub when the track has none', () => {
    const tracker = new EffectivenessTracker(1)
    const accepted = new Set(['retry-storm:base'])
    const bare = { ...suggestion(), fixPatternId: 'retry-storm' }
    delete (bare as { sub?: string }).sub
    tracker.observe(bare, 'A', accepted)
    const samples = tracker.endSession('B')
    expect(samples[0]!.sub).toBeUndefined()
  })
})
