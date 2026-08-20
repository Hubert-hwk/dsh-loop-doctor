/**
 * The human-review ledger: a durable (JSONL) queue of suggestions awaiting a
 * decision, plus the decision transitions. This is the headless review
 * surface of the loop-doctor family — a file a human (or a review tool) reads
 * and decides on; a web UI can mount the same API on top of the same file.
 *
 * Statuses are terminal except `pending`: `pending → applied | rejected`.
 * `applied` means the fix entered the sediment (auto- or human-approved);
 * `rejected` means a human declined it. Writes are whole-file rewrites via a
 * temp file + rename, so a crash mid-write cannot truncate the ledger.
 *
 * @module @deepseek-ai/dsh-loop-doctor-apply/ledger
 */

import type { AdvisableSuggestion } from '@deepseek-ai/dsh-loop-doctor-advisor'

/** Lifecycle of a ledger entry: terminal except `pending`. */
/** Lifecycle of a ledger entry: terminal except `pending`. */
export type ReviewStatus = 'pending' | 'applied' | 'rejected'

/** One suggestion awaiting (or having received) a human or policy decision. */
export interface ReviewEntry {
  /** Unique key: `${sessionId}:${suggestion.id}`. */
  readonly id: string
  readonly sessionId: string
  readonly suggestion: AdvisableSuggestion
  readonly status: ReviewStatus
  /** ISO timestamp of ledger entry creation. */
  readonly createdAt: string
  /** ISO timestamp of the decision, when one was made. */
  readonly decidedAt?: string
}

/**
 * Validate one parsed JSONL line into a {@link ReviewEntry}, fail-loud.
 * @param raw - the parsed line.
 * @param line - the 1-based line number, for the error message.
 * @returns the validated review entry.
 * @throws when the record is malformed.
 */
export function parseReviewEntry(raw: unknown, line: number): ReviewEntry {
  const fail = (reason: string): never => {
    throw new Error(`loop-doctor/apply: review ledger line ${line}: ${reason}`)
  }
  if (typeof raw !== 'object' || raw === null) fail('must be an object')
  const value = raw as Partial<ReviewEntry>
  for (const key of ['id', 'sessionId', 'createdAt'] as const) {
    if (typeof value[key] !== 'string') fail(`field "${key}" must be a string`)
  }
  if (value.status !== 'pending' && value.status !== 'applied' && value.status !== 'rejected') {
    fail('field "status" must be "pending", "applied" or "rejected"')
  }
  if (value.decidedAt !== undefined && typeof value.decidedAt !== 'string') fail('field "decidedAt" must be a string when present')
  const suggestion = (raw as { suggestion?: unknown }).suggestion
  if (typeof suggestion !== 'object' || suggestion === null) fail('field "suggestion" must be an object')
  return value as ReviewEntry
}

/**
 * An append-only review queue backed by a JSONL file. In-memory for the
 * session lifetime; every decision is persisted. Not safe for concurrent
 * writers — one review process per ledger file.
 */
export class ReviewLedger {
  private readonly entries = new Map<string, ReviewEntry>()
  /** Serializes whole-file rewrites: two concurrent persists must not race the tmp file. */
  private writeChain: Promise<void> = Promise.resolve()

  private constructor(private readonly file: string) {}

  /**
   * Load a ledger from disk (a missing file is an empty ledger).
   * @param file - the JSONL ledger path.
   * @returns the loaded ledger (empty when the file is missing).
   * @throws when an existing file has a malformed line.
   */
  static async load(file: string): Promise<ReviewLedger> {
    const ledger = new ReviewLedger(file)
    const { readFile } = await import('node:fs/promises')
    let text: string
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ledger
      throw error
    }
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const line = (lines[i] as string).trim()
      if (line === '') continue
      const entry = parseReviewEntry(JSON.parse(line) as unknown, i + 1)
      ledger.entries.set(entry.id, entry)
    }
    return ledger
  }

  /**
   * All entries, newest first.
   * @returns every entry in reverse insertion order.
   */
  list(): ReviewEntry[] {
    return [...this.entries.values()].reverse()
  }

  /**
   * Entries still awaiting a decision.
   * @returns the entries whose status is `pending`, newest first.
   */
  pending(): ReviewEntry[] {
    return this.list().filter(entry => entry.status === 'pending')
  }

  /**
   * Fetch one entry by id.
   * @param id - the entry id (`${sessionId}:${suggestion.id}`).
   * @returns the entry, or `undefined` when absent.
   */
  get(id: string): ReviewEntry | undefined {
    return this.entries.get(id)
  }

  /**
   * Whether an entry with this id exists.
   * @param id - the entry id.
   * @returns `true` when the ledger already holds the entry.
   */
  has(id: string): boolean {
    return this.entries.has(id)
  }

  /**
   * Add a pending entry; a duplicate id is a no-op.
   * @param entry - the pending entry to insert.
   */
  add(entry: ReviewEntry): void {
    if (this.entries.has(entry.id)) return
    this.entries.set(entry.id, entry)
  }

  /**
   * Transition `pending → applied` (the fix entered the sediment).
   * @param id - the entry id.
   * @returns the decided entry.
   */
  markApplied(id: string): ReviewEntry {
    return this.decide(id, 'applied')
  }

  /**
   * Transition `pending → rejected` (a human declined).
   * @param id - the entry id.
   * @returns the decided entry.
   */
  reject(id: string): ReviewEntry {
    return this.decide(id, 'rejected')
  }

  /**
   * Rewrite the ledger file atomically (temp file + rename). Writes are
   * serialized through a promise chain: the apply plugin may fire several
   * suggestions concurrently, and two racing rewrites of the same tmp file
   * would lose one rename. A failed write does not poison the chain — the
   * next persist retries from the in-memory state.
   */
  async persist(): Promise<void> {
    const run = this.writeChain.then(async () => {
      const { mkdir, rename, writeFile } = await import('node:fs/promises')
      const path = await import('node:path')
      await mkdir(path.dirname(this.file), { recursive: true })
      const body = [...this.entries.values()]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(entry => JSON.stringify(entry))
        .join('\n') + (this.entries.size > 0 ? '\n' : '')
      const tmp = `${this.file}.tmp`
      await writeFile(tmp, body, 'utf8')
      await rename(tmp, this.file)
    })
    this.writeChain = run.catch(() => {})
    return run
  }

  private decide(id: string, status: Exclude<ReviewStatus, 'pending'>): ReviewEntry {
    const entry = this.entries.get(id)
    if (entry === undefined) throw new Error(`loop-doctor/apply: no review entry ${id}`)
    if (entry.status !== 'pending') throw new Error(`loop-doctor/apply: review entry ${id} is already ${entry.status}`)
    const decided: ReviewEntry = { ...entry, status, decidedAt: new Date().toISOString() }
    this.entries.set(id, decided)
    return decided
  }
}
