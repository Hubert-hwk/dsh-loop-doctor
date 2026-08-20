# loop-doctor

[English](README.md) | 中文

DeepSeek Harness（dsh）的自诊断插件家族：对 harness 自己的 `SessionEvent` 日志做确定性 detour 检测、产出可人工审查并经回放验证的优化建议、以及随时间增长的已接受修复沉淀——harness 读自己的日志，告诉操作者它在哪里浪费了工作。对应论文 §5：先观察、后建议、写操作置于人审之后。

## 四个包

| 包 | 平面 | 职责 |
|---|---|---|
| [`@deepseek-ai/dsh-loop-doctor-detector`](detector/README.md) | 观察 | 把 `session/event` firehose 折叠成 `DetourSignal`（重试风暴、工具误用、上下文颠簸、提示词膨胀、效应空转）——纯确定性规则，不含 LLM。 |
| [`@deepseek-ai/dsh-loop-doctor-advisor`](advisor/README.md) | 建议 | 通过修复模式表把信号映射成 `Suggestion`，并对确切日志回放验证（`replay-verified` 与 `simulated` 从不混同）。 |
| [`@deepseek-ai/dsh-loop-doctor-apply`](apply/README.md) | 写入 | 仅有的持久决策：人工审查账本、窄口径 auto-apply 门禁（默认关）、带活重载的已接受修复沉淀增长。 |
| [`@deepseek-ai/dsh-loop-doctor-tool`](tool-diagnose/README.md) | 模型面 | `loop_doctor_diagnose` 工具：agent 按需诊断自己的会话。 |

## 自优化回路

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

## 安全基线

- **规则先于 LLM。** 检测是确定性的；检测路径上没有模型调用。
- **置信度上限 0.9。** 规则引擎从不声称确定；专家标注的模式被显式标为未证实。
- **Replay-verified ≠ simulated。** 只有在确切日志上测得可衡量的行为建模模拟才获得 `replay-verified`；策略上限的算术标记 `simulated`，绝不驱动 auto-apply。
- **写操作置于审查之后。** 家族仅有的写操作是自己的账本与沉淀文件；auto-apply 默认关闭，且只对回放验证、压线置信度的修复开放。
- **两层诚实。** keyless 快照证明的是*管线*在真实循环里成立；*涌现*证明（真实模型自然地绕行）需要 keyed 运行，仅作为配方记录，从不宣称已验证。

端到端 keyless 证明位于 `examples/headless-agent/loop-doctor.cordis.snapshot.yml`（三种真实 detour、两次自诊断、快照内观察 auto-apply + reload）。
