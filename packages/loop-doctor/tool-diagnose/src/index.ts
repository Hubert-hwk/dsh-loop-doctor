/**
 * loop-doctor-diagnose — the self-referential tool of the loop-doctor family.
 *
 * A model-facing tool that runs the whole diagnosis pipeline on demand: it
 * reads the caller session's SessionEvent log (the single source of truth),
 * detects detours with the deterministic engine, derives human-reviewable
 * optimization suggestions, and verifies each one by replaying the log under
 * the proposed fix. Nothing is applied automatically — the tool returns a
 * report for review, which is the point: an agent (or a human) reading it
 * decides whether to actually change the prompt, add a tool, or tune a skill.
 *
 * The tool is deliberately self-referential: mounted on dsh, it can diagnose
 * the very session that called it — "the harness diagnosing its own harness".
 *
 * @module @hubert-hwk/dsh-loop-doctor-tool
 */

import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  analyzeAndSuggest,
  loadAcceptedFixes,
  mergePatterns,
  type AdvisorReport,
} from '@hubert-hwk/dsh-loop-doctor-advisor'
import type { DetourKind } from '@hubert-hwk/dsh-loop-doctor-detector'
import type { SuggestionTarget, ReplayCaps } from '@hubert-hwk/dsh-loop-doctor-advisor'
import { DEFAULT_OPTIONS, readSessionEvents, type DetectorOptions } from '@hubert-hwk/dsh-loop-doctor-detector'
import { BUILTIN_FIX_PATTERNS, DEFAULT_REPLAY_CAPS } from '@hubert-hwk/dsh-loop-doctor-advisor'
import type { FixPattern } from '@hubert-hwk/dsh-loop-doctor-advisor'
import z from '@deepseek-ai/schemastery'

export const name = 'loop-doctor-diagnose'

/** Required services: the tool registry registers the tool; the session store serves live logs. */
export const inject = ['tools', 'sessions']

/** Plugin config: forwards detector thresholds, replay caps, and accepted-fix sediment to the on-demand analysis. */
export interface Config extends DetectorOptions {
  /** Fixed policy caps for `context-thrash` replay simulations. */
  replayCaps?: ReplayCaps
  /** Optional accepted-fix sediment JSONL; its patterns merge in for direct injection. */
  sedimentFile?: string
}

export const Config = z.object({
  retryStormMin: z.number().default(DEFAULT_OPTIONS.retryStormMin),
  repeatToolMin: z.number().default(DEFAULT_OPTIONS.repeatToolMin),
  toolErrorMin: z.number().default(DEFAULT_OPTIONS.toolErrorMin),
  compactionThreshold: z.number().default(DEFAULT_OPTIONS.compactionThreshold),
  injectThreshold: z.number().default(DEFAULT_OPTIONS.injectThreshold),
  delegationThreshold: z.number().default(DEFAULT_OPTIONS.delegationThreshold),
  promptBloatSteps: z.number().default(DEFAULT_OPTIONS.promptBloatSteps),
  maxEventsPerTurn: z.number().default(DEFAULT_OPTIONS.maxEventsPerTurn),
  maxCallsPerTurn: z.number().default(DEFAULT_OPTIONS.maxCallsPerTurn),
  replayCaps: z.object({
    compaction: z.number().default(DEFAULT_REPLAY_CAPS.compaction),
    inject: z.number().default(DEFAULT_REPLAY_CAPS.inject),
    delegation: z.number().default(DEFAULT_REPLAY_CAPS.delegation),
  }).default(DEFAULT_REPLAY_CAPS),
  sedimentFile: z.string().default(''),
})

/** Evidence projection: seqs only, so a reviewer can locate the events in the log. */
export interface DiagnoseSignalView {
  readonly kind: DetourKind
  readonly turn: number
  readonly metric: number
  /** Unit of `metric` — distinct from the replay outcome's unit. */
  readonly metricUnit: string
  readonly detail: string
  readonly sub?: string
  /** Number of supporting events. */
  readonly evidenceCount: number
  /** Seqs of the supporting events, for replay lookup. */
  readonly evidenceSeqs: number[]
}

/** Suggestion projection, replay outcome attached when measurable. */
export interface DiagnoseSuggestionView {
  readonly id: string
  readonly signalKind: DetourKind
  readonly turn: number
  readonly title: string
  readonly action: string
  readonly target: SuggestionTarget
  readonly confidence: number
  readonly fixPatternId: string
  readonly replay?: {
    readonly before: number
    readonly after: number
    readonly avoided: number
    readonly verified: boolean
    /** True for policy-cap counterfactuals — do not badge these as replay-verified. */
    readonly simulated: boolean
    readonly unit: string
    readonly detail: string
  }
}

/** The tool's canonical return value. */
export interface DiagnoseResult {
  readonly sessionId: string
  readonly summary: string
  readonly signals: DiagnoseSignalView[]
  readonly suggestions: DiagnoseSuggestionView[]
}

/**
 * Project an {@link AdvisorReport} into the compact, JSON-safe tool result.
 * @param report - the advisor's on-demand analysis report.
 * @param sessionId - the diagnosed session's id.
 * @returns the projected result for the tool surface.
 */
export function projectReport(report: AdvisorReport, sessionId: string): DiagnoseResult {
  return {
    sessionId,
    summary: report.summary,
    signals: report.signals.map(signal => ({
      kind: signal.kind,
      turn: signal.turn,
      metric: signal.metric,
      metricUnit: signal.metricUnit,
      detail: signal.detail,
      ...(signal.sub !== undefined ? { sub: signal.sub } : {}),
      evidenceCount: signal.evidence.length,
      evidenceSeqs: signal.evidence.map(event => event.seq),
    })),
    suggestions: report.suggestions.map(suggestion => ({
      id: suggestion.id,
      signalKind: suggestion.signalKind,
      turn: suggestion.turn,
      title: suggestion.title,
      action: suggestion.action,
      target: suggestion.target,
      confidence: suggestion.confidence,
      fixPatternId: suggestion.fixPatternId,
      ...(suggestion.replay !== undefined ? {
        replay: {
          before: suggestion.replay.before,
          after: suggestion.replay.after,
          avoided: suggestion.replay.avoided,
          verified: suggestion.replay.verified,
          simulated: suggestion.replay.simulated,
          unit: suggestion.replay.unit,
          detail: suggestion.replay.detail,
        },
      } : {}),
    })),
  }
}

/**
 * Human-readable render of the canonical result for the model surface.
 * @param value - the projected diagnose result.
 * @returns the multi-line report text the model sees.
 */
export function renderResult(value: DiagnoseResult): string {
  const lines = [
    `Loop-doctor diagnosis for session ${value.sessionId}:`,
    value.summary,
  ]
  for (const signal of value.signals) {
    lines.push(`- [${signal.kind}${signal.sub !== undefined ? `/${signal.sub}` : ''}] turn ${signal.turn}: ${signal.detail} (${signal.evidenceCount} evidence events)`)
  }
  for (const suggestion of value.suggestions) {
    const badge = suggestion.replay === undefined
      ? ''
      : suggestion.replay.simulated
        ? ' [simulated policy counterfactual]'
        : suggestion.replay.verified
          ? ' [replay-verified]'
          : ' [replay: no measurable saving]'
    lines.push(`- suggestion [${suggestion.fixPatternId}] (${suggestion.target}, ${Math.round(suggestion.confidence * 100)}%): ${suggestion.title} — ${suggestion.action}${badge}`)
  }
  return lines.join('\n')
}

/**
 * Install the diagnose tool.
 * @param ctx - plugin context; the registration is disposed with it.
 * @param config - validated {@link Config}, forwarded to the analysis engine.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.tools.register(defineTool({
    name: 'loop_doctor_diagnose',
    description: 'Analyze a session\'s SessionEvent log for detours (retry storms, tool misuse, context thrash, prompt bloat, effect churn) and return reviewable optimization suggestions, each verified by replaying the log under the proposed fix.',
    parameters: {
      sessionId: {
        type: 'string',
        description: 'Session id to diagnose; defaults to the calling agent\'s own session.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string' },
          summary: { type: 'string' },
          signals: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string' },
                turn: { type: 'number' },
                metric: { type: 'number' },
                metricUnit: { type: 'string' },
                detail: { type: 'string' },
                sub: { type: 'string' },
                evidenceCount: { type: 'number' },
                evidenceSeqs: { type: 'array', items: { type: 'number' } },
              },
            },
          },
          suggestions: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                signalKind: { type: 'string' },
                turn: { type: 'number' },
                title: { type: 'string' },
                action: { type: 'string' },
                target: { type: 'string' },
                confidence: { type: 'number' },
                fixPatternId: { type: 'string' },
                replay: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    before: { type: 'number' },
                    after: { type: 'number' },
                    avoided: { type: 'number' },
                    verified: { type: 'boolean' },
                    simulated: { type: 'boolean' },
                    unit: { type: 'string' },
                    detail: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderResult(value as DiagnoseResult) }],
    },
    async execute(args, exec) {
      const sessionId = args.sessionId !== undefined ? SessionId(args.sessionId) : exec.agent?.session.id
      if (sessionId === undefined) {
        throw new Error('loop_doctor_diagnose: no sessionId given and no calling agent')
      }
      const session = ctx.sessions.get(sessionId)
      if (session === undefined) {
        throw new Error(`loop_doctor_diagnose: no live session ${String(sessionId)}`)
      }
      // Re-read the accepted-fix sediment on every call: a fix accepted since
      // the last diagnose must be reflected in THIS report (the advisor's live
      // patterns reload, and the tool must too — otherwise a second diagnose in
      // the same process would miss the validated fix).
      /* v8 ignore next -- Config defaults sedimentFile to ''; the nullish fallback answers the optional type only */
      const sedimentFile = config.sedimentFile ?? ''
      const accepted = sedimentFile === ''
        ? []
        : await loadAcceptedFixes(sedimentFile)
      const patterns: readonly FixPattern[] = mergePatterns(BUILTIN_FIX_PATTERNS, accepted)
      const report = analyzeAndSuggest(readSessionEvents(session), String(sessionId), patterns, config, config.replayCaps)
      return projectReport(report, String(sessionId))
    },
  }))
}
