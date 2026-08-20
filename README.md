# dsh-loop-doctor

[中文](README.zh.md) | English

A **self-diagnosing plugin family** for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`): deterministic detour detection over the harness's own `SessionEvent` log, human-reviewable optimization suggestions with replay verification, and accepted-fix sediment that grows over time — the harness reading its own log to tell the operator where it wasted work.

> **Observation before advice, advice before writes, writes behind human review.**

## The four packages

| Package | Plane | What it does |
|---|---|---|
| [`@deepseek-ai/dsh-loop-doctor-detector`](packages/loop-doctor/detector/README.md) | Observation | Folds the `session/event` firehose into `DetourSignal`s (retry storms, tool misuse, context thrash, prompt bloat, effect churn) — pure deterministic rules, **no LLM**. |
| [`@deepseek-ai/dsh-loop-doctor-advisor`](packages/loop-doctor/advisor/README.md) | Advice | Maps a signal to a `Suggestion` via a fix-pattern table and replay-verifies it against the exact log (`replay-verified` vs `simulated`, never conflated). |
| [`@deepseek-ai/dsh-loop-doctor-apply`](packages/loop-doctor/apply/README.md) | Write | The only durable decisions: a human-review ledger, a narrow auto-apply gate (off by default), and accepted-fix sediment growth with live reload. |
| [`@deepseek-ai/dsh-loop-doctor-tool`](packages/loop-doctor/tool-diagnose/README.md) | Model surface | The `loop_doctor_diagnose` tool: an agent diagnosing its own session on demand. |

## The self-optimization loop

```
session log ──▶ detector ──▶ signal ──▶ advisor ──▶ suggestion + replay
                                    │                        │
                                    │                        ▼
                                    │                 apply: ledger (human)
                                    │                        │
                                    ▼                        ▼
                       tool: loop_doctor_diagnose      accepted-fix sediment
                                                             │
                                    advisor reload ◀──────────┘
                                    (next match injects the validated fix)
```

## Safety baseline

- **Rules before LLM.** Detection is deterministic; no model call is on the detection path.
- **Confidence ceiling 0.9.** A rule engine never claims certainty; expert-labeled patterns are marked unproven.
- **Replay-verified ≠ simulated.** Only behavior-modeling simulations measured on the exact log earn `replay-verified`; policy-cap arithmetic carries `simulated` and never drives auto-apply.
- **Writes behind review.** The family's only writes are its own ledger and sediment files; auto-apply is off by default and gated to replay-verified, ceiling-confidence fixes.
- **Two-layer honesty.** The keyless snapshot proves the *pipeline* in a real loop; the *emergent* proof (a real model naturally detouring) needs a keyed run and is documented as a recipe, never claimed as verified.

## Get started

### From this repository

```sh
pnpm install
pnpm run typecheck   # tsc over the whole family
pnpm test            # vitest — 140 tests across the four packages
```

The end-to-end keyless proof lives at `examples/headless-agent/loop-doctor.cordis.snapshot.yml` (three real detours, self-diagnosis twice, auto-apply + reload observed in-snapshot). It runs inside a full [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) checkout with the branch applied; see the [Agent Note](.agents/notes/implemented/feature/2026-08-19-loop-doctor-self-diagnosis.md) for the replay-fixture constraints.

### Inside DeepSeek Harness

The four packages are designed to be mounted as plugins of a `dsh` host. To run them from a source checkout of the harness, copy `packages/loop-doctor/` into the harness workspace (they were authored as `@deepseek-ai/dsh-loop-doctor-*` workspace packages), or install them from this git repository and wire them into your `dsh` plugin configuration.

## Relationship to upstream

This family was authored as an upstream contribution to `deepseek-ai/deepseek-harness` (branch `feat/loop-doctor`, based on the official master). The upstream project currently does **not** accept external pull requests (see their [CONTRIBUTING.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/CONTRIBUTING.md)), so this repository exists as the public, community-visible home of the work:

- Designed to upstream: package names, layout and gates mirror the harness monorepo so the branch can be re-based onto a future upstream master when contributions reopen.
- Agent Note included: [`.agents/notes/implemented/feature/2026-08-19-loop-doctor-self-diagnosis.md`](.agents/notes/implemented/feature/2026-08-19-loop-doctor-self-diagnosis.md).

## Community

- Discuss / upvote on the DeepSeek Harness [GitHub Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions) (category: **Show Your Plugins!**).
- This repository carries the [`dsh-plugin`](https://github.com/topics/dsh-plugin) topic so the harness community can discover it.

## License

[MIT](LICENSE)
