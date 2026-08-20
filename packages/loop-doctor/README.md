# loop-doctor

[中文](README.zh.md) | English

A self-diagnosing plugin family for DeepSeek Harness (dsh): deterministic detour detection over the harness's own `SessionEvent` log, human-reviewable optimization suggestions with replay verification, and accepted-fix sediment that grows over time — the harness reading its own log to tell the operator where it wasted work. Per paper §5: observation before advice, advice before writes, writes behind human review.

## The four packages

| Package | Plane | What it does |
|---|---|---|
| [`@deepseek-ai/dsh-loop-doctor-detector`](detector/README.md) | Observation | Folds the `session/event` firehose into `DetourSignal`s (retry storms, tool misuse, context thrash, prompt bloat, effect churn) — pure deterministic rules, no LLM. |
| [`@deepseek-ai/dsh-loop-doctor-advisor`](advisor/README.md) | Advice | Maps a signal to a `Suggestion` via a fix-pattern table and replay-verifies it against the exact log (`replay-verified` vs `simulated`, never conflated). |
| [`@deepseek-ai/dsh-loop-doctor-apply`](apply/README.md) | Write | The only durable decisions: a human-review ledger, a narrow auto-apply gate (off by default), and accepted-fix sediment growth with live reload. |
| [`@deepseek-ai/dsh-loop-doctor-tool`](tool-diagnose/README.md) | Model surface | The `loop_doctor_diagnose` tool: an agent diagnosing its own session on demand. |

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

The end-to-end keyless proof lives at `examples/headless-agent/loop-doctor.cordis.snapshot.yml` (three real detours, self-diagnosis twice, auto-apply + reload observed in-snapshot).
