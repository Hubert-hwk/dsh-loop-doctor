# Agent Note: loop-doctor — 基于 SessionEvent 日志的自诊断插件家族

Status: implemented

[English](2026-08-19-loop-doctor-self-diagnosis.md) | 中文

## 问题

DeepSeek Harness（dsh）把每个运行时事实都记进只追加的 `SessionEvent` 日志——重试、工具调用、压缩、子代理委派——但没有任何东西读回这份日志、告诉 harness *它在哪儿浪费了工作*。一个 agent 可能重试风暴、反复发出相同的失败工具调用、颠簸上下文、或撑大提示词，而唯一的信号是下游症状（成本、延迟）。没有自诊断：没有观察者把日志对 detour 的自身记录转成可审查的发现。

## 决策

`@deepseek-ai/dsh-loop-doctor-*` 家族（`packages/loop-doctor/` 下四个包）读取 harness 自己的 `SessionEvent` 日志，产出**可人工审查的优化建议**，并用**回放验证**把回路闭合回同一份日志：

- **`dsh-loop-doctor-detector`** —— 一个纯确定性的引擎（`patterns.ts`），把日志折叠成 detour 信号（`retry-storm`、`tool-misuse`、`context-thrash`、`prompt-bloat`、`effect-churn`）。不含 LLM：规则先行，这是构造保证。
- **`dsh-loop-doctor-advisor`** —— 通过修复模式表（`fix-patterns.jsonl`）把信号映射成 `Suggestion`，并用回放模拟（`replay.ts`）重新推导 detour 的成本，把建议标记为 `verified`（已回放）或 `simulated`（仅策略上限）。
- **`dsh-loop-doctor-apply`** —— 写入平面：持久化人工审查账本、auto-apply 门禁、以及随时间的"沉淀"（`accepted-fixes.jsonl`），沉淀会重载进 advisor 的活模式集。
- **`dsh-loop-doctor-tool`** —— 一个面向模型的 `loop_doctor_diagnose` 工具，让 agent 诊断自己的会话。

家族由一个 **keyless 快照**（`examples/headless-agent/loop-doctor.cordis.snapshot.yml`）验证：在真实 harness 循环里用确定性后端制造真实 detour，然后断言持久链路——信号 → 建议 → 账本 → 人工审批 → 沉淀 → 第二次 diagnose 看到已接受的修复。

## 备选方案

- **LLM 直接读日志产出建议。** 否决：对日志做生成式处理成本无界且无 ground truth；detour 规则是机械的，绝不能幻觉。规则先于任何模型运行；面向模型的界面只是按需的 `diagnose` 工具。
- **自动应用每一条建议。** 否决：一次错误的配置变更会让 agent 宕机。写操作被人工审查门禁拦住；auto-apply 仅限于回放验证且置信度达到可配置上限（`0.9`）及以上的建议，且每条自动应用的修复仍落入账本供人工审计。
- **宣称一套完全验证的自愈系统。** 否决。两层诚实是契约：keyless 快照证明的是*管线*（detour → 建议 → 持久接受 → 重载）在真实循环里成立，而*涌现*证明——真实模型自然地重试/压缩——需要 keyed 运行（`DEEPSEEK_API_KEY`），并只作为配方记录，从不宣称已验证。

## 边界与不变式

- **置信度上限 `0.9`**（`MAX_CONFIDENCE`）；规则引擎从不声称确定，专家标注的模式被显式标为未证实。
- **`replay-verified` 与 `simulated` 是两回事。** 重新推导出可测节省的回放是 `verified`；仅重跑策略上限的是 `simulated`，绝不驱动 auto-apply。
- **detector 对 firehose 只读**；它不拥有任何会话事件，所以其 `invariant.ts` 伴生用 no-op 安装器保留包名（harness 的 test-invariant 惯例）。
- **已接受修复 id 幂等**：`acceptedFixId(patternId, sub)` 不得二次合成后缀，使重复接受同一修复保持稳定身份。

回放夹具的约束（每个模型请求一次工具调用；块组装器丢弃同 index 的块）见[家族 README](../../../../packages/loop-doctor/README.md)。
