# Agent Note: loop-doctor — a self-diagnosing plugin family over the SessionEvent log

Status: implemented

[中文](2026-08-19-loop-doctor-self-diagnosis.zh.md) | English

## Problem

DeepSeek Harness (dsh) records every runtime fact into an append-only `SessionEvent` log — retries, tool calls, compactions, subagent delegations — but nothing reads that log back to tell the harness *where it wasted work*. An agent can storm retries, re-issue the same failing tool call, thrash context, or bloat the prompt, and the only signals are downstream symptoms (cost, latency). There is no self-diagnosis: no observer turns the log's own record of a detour into a reviewable finding.

## Decision

The `@deepseek-ai/dsh-loop-doctor-*` family (four packages under `packages/loop-doctor/`) reads the harness's own `SessionEvent` log and produces **human-reviewable optimization suggestions** with **replay verification**, closing the loop back into the same log:

- **`dsh-loop-doctor-detector`** — a pure, deterministic engine (`patterns.ts`) that folds the log into detour signals (`retry-storm`, `tool-misuse`, `context-thrash`, `prompt-bloat`, `effect-churn`). No LLM: rules first, by construction.
- **`dsh-loop-doctor-advisor`** — maps a signal to a `Suggestion` via a fix-pattern table (`fix-patterns.jsonl`) and a replay simulation (`replay.ts`) that re-derives the detour's cost to mark the suggestion `verified` (replayed) or `simulated` (policy-cap only).
- **`dsh-loop-doctor-apply`** — the write plane: a durable human-review ledger, an auto-apply gate, and an accepted-fix "sediment" (`accepted-fixes.jsonl`) that grows over time and reloads into the advisor's live pattern set.
- **`dsh-loop-doctor-tool`** — a model-facing `loop_doctor_diagnose` tool so an agent can diagnose its own session.

The family is exercised by a **keyless snapshot** (`examples/headless-agent/loop-doctor.cordis.snapshot.yml`) that forces real detours in a real harness loop with a deterministic backend, then asserts the durable chain — signal → suggestion → ledger → human approval → sediment → a second diagnose that sees the accepted fix.

## Alternatives considered

- **An LLM reads the log and produces suggestions directly.** Rejected: a generative pass over the log has unbounded cost and no ground truth; the detour rules are mechanical and must not hallucinate. Rules run before any model is involved, and the model-facing surface is only the on-demand `diagnose` tool.
- **Auto-applying every suggestion.** Rejected: a bad config change can take the agent down. Write operations are gated behind human review; auto-apply is limited to replay-verified suggestions at or above a configurable confidence ceiling (`0.9`), and every auto-applied fix still lands in the ledger for a human to audit.
- **Claiming a fully-verified self-healing system.** Rejected. Two-layer honesty is a contract: the keyless snapshot proves the *pipeline* (detour → suggestion → durable accept → reload) in a real loop, but the *emergent* proof — a real model naturally retrying/compacting — requires a keyed run (`DEEPSEEK_API_KEY`) and is documented as a recipe, never claimed as verified.

## Boundary and invariants

- **Confidence is capped at `0.9`** (`MAX_CONFIDENCE`); a rule-based engine never claims certainty, and expert-labeled patterns are explicitly marked unproven.
- **`replay-verified` and `simulated` are distinct.** A replay that re-derives a measurable saving is `verified`; one that only re-runs a policy cap is `simulated` and never drives auto-apply.
- **The detector is read-only** over the firehose; it owns no session events, so its `invariant.ts` companion reserves the package name with a no-op installer (the harness's test-invariant convention).
- **The accepted-fix id is idempotent**: `acceptedFixId(patternId, sub)` must not double-compose the suffix, so re-accepting the same fix is a stable identity.

See the [family README](../../../../packages/loop-doctor/README.md) for the replay-fixture constraints (one tool call per model request; the block assembler drops same-index blocks).
