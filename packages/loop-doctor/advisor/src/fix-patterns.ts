/**
 * Fix-pattern sediment: the "this kind of detour → this kind of fix" mapping
 * that makes loop-doctor's advice reusable. Patterns are human-authored data
 * (validated, never inferred): a pattern is the memory a human reviewer would
 * apply again, so the same detour class maps to the same candidate fix.
 *
 * The built-in patterns are the default; a deployment can override or extend
 * them with a JSONL file (`fix-patterns.jsonl`, one `FixPattern` per line)
 * pointed at by the plugin's `fixPatternsFile` config.
 *
 * @module @deepseek-ai/dsh-loop-doctor-advisor/fix-patterns
 */

import type { DetourKind } from '@deepseek-ai/dsh-loop-doctor-detector'

/** What kind of harness change the suggestion proposes. */
export type SuggestionTarget = 'prompt' | 'tool' | 'skill' | 'config' | 'process'

/**
 * One durable detour→fix mapping. `action` may carry `{tool}` and `{count}`
 * placeholders filled from the signal at suggestion time.
 */
export interface FixPattern {
  /** Stable identity (the fix's id, e.g. for A/B tracking across sessions). */
  readonly id: string
  /** The detour family this pattern addresses. */
  readonly kind: DetourKind
  /** Optional discriminator within the kind (`repeat:<tool>`, `compaction`, …). */
  readonly sub?: string
  readonly target: SuggestionTarget
  /** Short human-facing title of the proposed change. */
  readonly title: string
  /** Imperative, concrete action; `{tool}` / `{count}` placeholders allowed. */
  readonly action: string
  /** Why this change addresses the detour, in one sentence. */
  readonly rationale: string
  /** Confidence in the mapping, capped at 0.9 (never a certainty claim). */
  readonly confidence: number
  /** Whether the claimed benefit is replay-verifiable with this family's tools. */
  readonly verifiedBy: 'replay' | 'expert'
}

/** The shipped default patterns. */
export const BUILTIN_FIX_PATTERNS: readonly FixPattern[] = [
  {
    id: 'retry-storm-provider',
    kind: 'retry-storm',
    target: 'config',
    title: 'Raise or inspect the retry budget',
    action: 'Inspect the llm/retry failure codes; raise maxRetries or switch provider when RATE_LIMIT/CONNECTION errors persist',
    rationale: 'Each llm/retry event is a reverted effect — retry storms are wasted computation the budget can absorb only up to a point',
    confidence: 0.7,
    verifiedBy: 'replay',
  },
  {
    id: 'retry-storm-repeat',
    kind: 'retry-storm',
    sub: 'repeat',
    target: 'prompt',
    title: 'Stop repeating identical calls',
    action: 'Add a system-prompt rule (and mount repeat-tool-reminder): after an identical call, change the arguments or approach instead of re-issuing it',
    rationale: 'Consecutive identical calls with identical arguments are a loop the model can break itself if the prompt says so',
    confidence: 0.8,
    verifiedBy: 'replay',
  },
  {
    id: 'tool-misuse-error-path',
    kind: 'tool-misuse',
    target: 'tool',
    title: 'Absorb the tool error path',
    action: 'Fix {tool} error handling or pre-validate its arguments so the observed failure cannot recur on the same input',
    rationale: 'A tool that errors twice and is still called again is either being misused or misreporting its failure mode',
    confidence: 0.85,
    verifiedBy: 'replay',
  },
  {
    id: 'context-thrash-compaction',
    kind: 'context-thrash',
    sub: 'compaction',
    target: 'config',
    title: 'Trim context pressure',
    action: 'Raise the compaction pressure threshold or tighten the per-step context budget; add a skill that keeps working context tight',
    rationale: 'Frequent compaction means context demand keeps overflowing the window — the fix is upstream, not more compaction',
    confidence: 0.6,
    verifiedBy: 'expert',
  },
  {
    id: 'context-thrash-inject',
    kind: 'context-thrash',
    sub: 'inject',
    target: 'process',
    title: 'Reduce plugin injections',
    action: 'Review which plugins or steering layers inject context into this session; batch or suppress noisy injections',
    rationale: 'Injected messages keep entering the model surface and dilute the conversation',
    confidence: 0.5,
    verifiedBy: 'expert',
  },
  {
    id: 'context-thrash-delegation',
    kind: 'context-thrash',
    sub: 'delegation',
    target: 'process',
    title: 'Reduce delegation and hook churn',
    action: 'Review subagent and hook frequency; prefer in-loop work for small subtasks that fragment the session',
    rationale: 'Excessive delegation/hook activity fragments the session and multiplies context overhead',
    confidence: 0.5,
    verifiedBy: 'expert',
  },
  {
    id: 'prompt-bloat',
    kind: 'prompt-bloat',
    target: 'prompt',
    title: 'Trim the system prompt',
    action: 'Move rarely-needed context out of the system prompt into skills or agent notes loaded on demand',
    rationale: 'The system prompt keeps growing without an earlier completion — the marginal tokens are not earning their keep',
    confidence: 0.55,
    verifiedBy: 'expert',
  },
  {
    id: 'effect-churn',
    kind: 'effect-churn',
    target: 'process',
    title: 'Pre-flight validate before acting',
    action: 'Add argument pre-validation or a dry-run step before the tool calls that fail and retry in the same step',
    rationale: 'Retries coupled with tool errors in one turn are the paper\'s §3.1 recover() churn: effects computed, then reverted, then failed',
    confidence: 0.9,
    verifiedBy: 'replay',
  },
]

/** One line of the JSONL fix-pattern file, structurally validated. */
export interface FixPatternLine extends FixPattern {
  readonly verifiedBy: 'replay' | 'expert'
}

/**
 * Validate a raw JSONL line into a {@link FixPattern}, fail-loud on shape
 * violations so a malformed pattern file cannot silently change advice.
 * @param raw - one JSONL line's parsed value.
 * @param line - the 1-based line number, for the error message.
 * @returns the validated pattern.
 * @throws when the line is not a valid pattern object.
 */
export function parseFixPatternLine(raw: unknown, line: number): FixPatternLine {
  const fail = (reason: string): never => {
    throw new Error(`loop-doctor/advisor: fix-patterns.jsonl line ${line}: ${reason}`)
  }
  if (typeof raw !== 'object' || raw === null) fail('must be an object')
  const value = raw as Partial<FixPatternLine>
  for (const key of ['id', 'kind', 'target', 'title', 'action', 'rationale', 'verifiedBy'] as const) {
    if (typeof value[key] !== 'string') fail(`field "${key}" must be a string`)
  }
  if (value.sub !== undefined && typeof value.sub !== 'string') fail('field "sub" must be a string when present')
  if (typeof value.confidence !== 'number' || !Number.isFinite(value.confidence) || value.confidence < 0 || value.confidence > 0.9) {
    fail('field "confidence" must be a finite number in 0..0.9')
  }
  if (value.verifiedBy !== 'replay' && value.verifiedBy !== 'expert') fail('field "verifiedBy" must be "replay" or "expert"')
  return value as FixPatternLine
}

/**
 * Load fix patterns from a JSONL file (one {@link FixPattern} per line).
 * @param filePath - path to the JSONL file.
 * @returns the parsed patterns.
 * @throws when the file cannot be read or any line is malformed.
 */
export async function loadFixPatternsFile(filePath: string): Promise<FixPattern[]> {
  const { readFile } = await import('node:fs/promises')
  const text = await readFile(filePath, 'utf8')
  const patterns: FixPattern[] = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] as string).trim()
    if (line === '') continue
    patterns.push(parseFixPatternLine(JSON.parse(line) as unknown, i + 1))
  }
  return patterns
}
