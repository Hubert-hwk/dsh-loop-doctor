import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DetourSignal } from '@deepseek-ai/dsh-loop-doctor-detector'
import { BUILTIN_FIX_PATTERNS } from '@deepseek-ai/dsh-loop-doctor-advisor'
import {
  acceptedFixId,
  appendAcceptedFix,
  loadAcceptedFixes,
  mergePatterns,
  parseAcceptedFix,
  type AcceptedFix,
} from '@deepseek-ai/dsh-loop-doctor-advisor'
import { suggestFor } from '@deepseek-ai/dsh-loop-doctor-advisor'

/** A scratch sediment file per test. */
async function scratchFile(): Promise<{ dir: string; file: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'loop-doctor-sediment-'))
  return {
    dir,
    file: join(dir, 'accepted-fixes.jsonl'),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

function acceptedFix(overrides: Partial<AcceptedFix> = {}): AcceptedFix {
  return {
    id: acceptedFixId('tool-misuse-error-path', 'bash'),
    pattern: {
      id: acceptedFixId('tool-misuse-error-path', 'bash'),
      kind: 'tool-misuse',
      sub: 'bash',
      target: 'tool',
      title: 'Absorb the tool error path',
      action: 'Fix bash error handling',
      rationale: 'recurring failure',
      confidence: 0.85,
      verifiedBy: 'replay',
    },
    sourceSessionId: 'session-1',
    autoApplied: false,
    acceptedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

describe('sediment persistence', () => {
  it('loads a missing sediment as empty', async () => {
    const { file, cleanup } = await scratchFile()
    try {
      expect(await loadAcceptedFixes(file)).toEqual([])
    } finally {
      await cleanup()
    }
  })

  it('round-trips appended accepted fixes', async () => {
    const { file, cleanup } = await scratchFile()
    try {
      const fix = acceptedFix()
      await appendAcceptedFix(file, fix)
      const loaded = await loadAcceptedFixes(file)
      expect(loaded).toEqual([fix])
      const raw = await readFile(file, 'utf8')
      expect(raw.trim().split('\n')).toHaveLength(1)
    } finally {
      await cleanup()
    }
  })

  it('serializes concurrent appends without losing or interleaving lines', async () => {
    const { file, cleanup } = await scratchFile()
    try {
      const fixes = Array.from({ length: 20 }, (_, i) => acceptedFix({
        id: `fix-${i}`,
        pattern: { ...acceptedFix().pattern, id: `fix-${i}` },
      }))
      await Promise.all(fixes.map(fix => appendAcceptedFix(file, fix)))
      const loaded = await loadAcceptedFixes(file)
      expect(loaded).toHaveLength(20)
      expect(new Set(loaded.map(fix => fix.id)).size).toBe(20)
    } finally {
      await cleanup()
    }
  })

  it('rejects a malformed line fail-loud', () => {
    expect(() => parseAcceptedFix({ id: 'x' }, 1)).toThrow(/sourceSessionId/)
    expect(() => parseAcceptedFix({ ...acceptedFix(), autoApplied: 'yes' }, 2)).toThrow(/autoApplied/)
  })

  it('rejects a non-object record', () => {
    expect(() => parseAcceptedFix(null, 1)).toThrow(/must be an object/)
    expect(() => parseAcceptedFix('not-an-object', 2)).toThrow(/must be an object/)
  })

  it('rethrows a non-ENOENT read error', async () => {
    const { dir, cleanup } = await scratchFile()
    try {
      await expect(loadAcceptedFixes(dir)).rejects.toThrow()
    } finally {
      await cleanup()
    }
  })

  it('rejects an unwritable sediment path', async () => {
    const { dir, cleanup } = await scratchFile()
    try {
      await expect(appendAcceptedFix(dir, acceptedFix())).rejects.toThrow()
    } finally {
      await cleanup()
    }
  })
})

describe('sediment injection', () => {
  function misuseSignal(sub: string): DetourSignal {
    return {
      kind: 'tool-misuse',
      sessionId: 's',
      turn: 2,
      metric: 3,
      metricUnit: 'errors',
      detail: 'x',
      evidence: [],
      sub,
    }
  }

  it('an accepted per-tool pattern wins over the base pattern for that tool', () => {
    const fix = acceptedFix({ pattern: { ...acceptedFix().pattern, action: 'FIX BASH SPECIFICALLY' } })
    const merged = mergePatterns(BUILTIN_FIX_PATTERNS, [fix])

    const bashSuggestion = suggestFor(misuseSignal('bash'), merged)
    expect(bashSuggestion!.action).toContain('FIX BASH SPECIFICALLY')

    // A different tool with no accepted fix falls back to the base pattern.
    const grepSuggestion = suggestFor(misuseSignal('grep'), merged)
    expect(grepSuggestion!.action).not.toContain('FIX BASH SPECIFICALLY')
    expect(grepSuggestion!.fixPatternId).toBe('tool-misuse-error-path')
  })

  it('dedupes sediment entries by pattern id, accepted first', () => {
    const fix = acceptedFix()
    const merged = mergePatterns(BUILTIN_FIX_PATTERNS, [fix, fix])
    const ids = merged.map(pattern => pattern.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.filter(id => id === fix.id)).toHaveLength(1)
  })

  it('skips base patterns whose id an accepted fix already covers', () => {
    const fix = acceptedFix()
    // A base pattern with the SAME id as the accepted fix is shadowed.
    const shadowed = mergePatterns([fix.pattern], [fix])
    expect(shadowed).toHaveLength(1)
    expect(shadowed[0]!.id).toBe(fix.id)
  })

  it('acceptedFixId is idempotent once the accepted pattern id is live', () => {
    // Base pattern id + sub → composite.
    expect(acceptedFixId('retry-storm-repeat', 'repeat:grep')).toBe('retry-storm-repeat:repeat:grep')
    // A suggestion matching the ACCEPTED pattern carries the composite as its
    // fixPatternId — re-composing must not double the suffix.
    expect(acceptedFixId('retry-storm-repeat:repeat:grep', 'repeat:grep')).toBe('retry-storm-repeat:repeat:grep')
    expect(acceptedFixId('effect-churn', undefined)).toBe('effect-churn:base')
    expect(acceptedFixId('effect-churn:base', undefined)).toBe('effect-churn:base')
  })
})
