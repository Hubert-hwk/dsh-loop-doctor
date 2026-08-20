/**
 * Fix sediment: the durable record of fixes a deployment ACCEPTED.
 *
 * The sediment is the loop-doctor memory: every accepted fix (auto-applied or
 * human-approved) appends one `AcceptedFix` line to a JSONL file, and on the
 * next startup the advisor merges those records back into its pattern set —
 * so the same detour class is met next time with the exact fix this
 * deployment already validated ("下次匹配直接注入"). The base patterns stay
 * the template source; sediment entries are snapshots that override per-context
 * (per-tool, per-`repeat:<tool>`) variants.
 *
 * @module @deepseek-ai/dsh-loop-doctor-advisor/sediment
 */

import type { FixPattern } from './fix-patterns.ts'
import { parseFixPatternLine } from './fix-patterns.ts'

/**
 * One accepted fix: the full pattern snapshot plus acceptance provenance.
 * `id` is the sediment dedup key — `${patternId}:${sub ?? 'base'}` — so the
 * same pattern accepted for a different tool context keeps its own record.
 */
export interface AcceptedFix {
  readonly id: string
  /** The concrete pattern that was accepted (sub carries the tool/context). */
  readonly pattern: FixPattern
  /** The session whose detour produced the accepted suggestion. */
  readonly sourceSessionId: string
  /** Whether it entered the sediment automatically (policy) or by human approval. */
  readonly autoApplied: boolean
  /** ISO timestamp of acceptance. */
  readonly acceptedAt: string
}

/**
 * Stable sediment id for a fix pattern accepted in a given sub-context.
 * Idempotent: once the accepted pattern is live, a suggestion matching it
 * carries the composite id as its `fixPatternId`, so composing again must not
 * double the suffix (`retry-storm-repeat:repeat:grep:repeat:grep`).
 * @param patternId - the fix pattern's id (base or already composite).
 * @param sub - the signal sub-context, or `undefined` for a base acceptance.
 * @returns the stable sediment id `${patternId}:${sub ?? 'base'}`.
 */
export function acceptedFixId(patternId: string, sub: string | undefined): string {
  const suffix = sub ?? 'base'
  return patternId.endsWith(`:${suffix}`) ? patternId : `${patternId}:${suffix}`
}

/**
 * Validate one parsed JSONL line into an {@link AcceptedFix}, fail-loud.
 * @param raw - the parsed line.
 * @param line - the 1-based line number, for the error message.
 * @returns the validated accepted-fix record.
 * @throws when the record is malformed.
 */
export function parseAcceptedFix(raw: unknown, line: number): AcceptedFix {
  const fail = (reason: string): never => {
    throw new Error(`loop-doctor/advisor: accepted-fixes line ${line}: ${reason}`)
  }
  if (typeof raw !== 'object' || raw === null) fail('must be an object')
  const value = raw as Partial<AcceptedFix>
  for (const key of ['id', 'sourceSessionId', 'acceptedAt'] as const) {
    if (typeof value[key] !== 'string') fail(`field "${key}" must be a string`)
  }
  if (typeof value.autoApplied !== 'boolean') fail('field "autoApplied" must be a boolean')
  const pattern = parseFixPatternLine(value.pattern, line)
  return {
    id: value.id as string,
    pattern,
    sourceSessionId: value.sourceSessionId as string,
    autoApplied: value.autoApplied as boolean,
    acceptedAt: value.acceptedAt as string,
  }
}

/**
 * Load the accepted-fix sediment from a JSONL file.
 * @param filePath - the sediment file; a missing file is an empty sediment, not an error.
 * @returns the accepted fixes in file order.
 * @throws when the file exists but a line is malformed.
 */
export async function loadAcceptedFixes(filePath: string): Promise<AcceptedFix[]> {
  const { readFile } = await import('node:fs/promises')
  let text: string
  try {
    text = await readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const fixes: AcceptedFix[] = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] as string).trim()
    if (line === '') continue
    fixes.push(parseAcceptedFix(JSON.parse(line) as unknown, i + 1))
  }
  return fixes
}

/** Serializes sediment appends: concurrent writers must not interleave the shared file. */
let appendChain: Promise<void> = Promise.resolve()

/**
 * Append one accepted fix to the sediment file (creating it when absent).
 * Appends are serialized through a module-level chain so concurrent writers
 * (the apply plugin's auto-apply path, a human approval, multiple sessions)
 * never interleave; a failed write does not poison the chain.
 * @param filePath - the sediment file to append to.
 * @param fix - the accepted fix record.
 * @throws on write failure — an unwritable sediment fails the acceptance loudly.
 */
export function appendAcceptedFix(filePath: string, fix: AcceptedFix): Promise<void> {
  const run = appendChain.then(async () => {
    const { appendFile } = await import('node:fs/promises')
    await appendFile(filePath, `${JSON.stringify(fix)}\n`, 'utf8')
  })
  appendChain = run.catch(() => {})
  return run
}

/**
 * Merge base patterns with the accepted-fix sediment. Accepted entries come
 * first, so {@link patternFor}'s exact-sub precedence gives them priority
 * over the base patterns; entries are deduped by their pattern id.
 * @param base - the base patterns (built-ins or a config file).
 * @param accepted - the accepted fixes to merge in.
 * @returns the merged pattern set.
 */
export function mergePatterns(base: readonly FixPattern[], accepted: readonly AcceptedFix[]): FixPattern[] {
  const seen = new Set<string>()
  const merged: FixPattern[] = []
  // Accepted first: they win on equal precedence (exact-sub beats prefix).
  for (const fix of accepted) {
    if (seen.has(fix.pattern.id)) continue
    seen.add(fix.pattern.id)
    merged.push(fix.pattern)
  }
  for (const pattern of base) {
    if (seen.has(pattern.id)) continue
    seen.add(pattern.id)
    merged.push(pattern)
  }
  return merged
}
