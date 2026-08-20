# @deepseek-ai/dsh-loop-doctor-advisor

[English](README.md) | 中文

loop-doctor 家族的建议平面：一个 [`DetourSignal`](../detector/src/patterns.ts) → 一条可人工审查的 [`Suggestion`](src/suggestions.ts)，并在提议修复下回放会话日志加以验证。

- 订阅 `loop-doctor/signal` 并发出 `loop-doctor/suggestion`（建议 + 测得的 `ReplayOutcome`）。
- `analyzeAndSuggest(events, sessionId, patterns?, options?, replayCaps?)` 按需运行整条管线——即 diagnose 工具调用的函数。
- `replay.ts` 模拟是对同一日志的反事实：
  - `repeatReminderSimulation(threshold)` —— 重复提醒节省的调用数（**replay-verified** 徽标）。
  - `retryBudgetSimulation(maxRetries)` —— 重试预算节省的 `delayMs`（**replay-verified**）。
  - `errorProneToolCallsSimulation(maxErrors)` —— 弃用反复失败的工具节省的调用数（**replay-verified**）。
  - `eventCountCapSimulation(cap, …)` —— 以**固定策略上限**封顶压缩/注入/委派所节省的事件数（**simulated** 徽标：在声明的部署策略下做计数算术，绝不从观测计数推导，因此节省量随实际超额缩放）。
  - `promptBloatSimulation()` —— 把提示词冻结在首次观测长度所节省的字符数（**simulated**）。 只有当行为建模模拟在确切日志上显示出可衡量改进时，修复才是 `replay-verified`；策略上限结果带 `simulated: true`，绝不计入 replay-verified。
- `fix-patterns.jsonl` 是沉淀：持久的"detour → 修复"映射，经 `loadFixPatternsFile()`（插件配置 `fixPatternsFile`）加载，缺省时用内置 `BUILTIN_FIX_PATTERNS`。
- **已接受修复注入（P2）：** `sedimentFile` 指向 apply 插件的 `accepted-fixes.jsonl`；已接受修复在启动时合并进模式集，并且是活的——本插件提供 `ctx.loopDoctorPatterns.reload()`，apply 插件在每次沉淀写入后调用它，使已验证的修复在**同一进程**内成为下一次匹配时的建议。已接受的按上下文（`sub`）模式优先于基础模式。

## Config

```yaml
- id: loop-doctor-advisor
  name: '@deepseek-ai/dsh-loop-doctor-advisor'
  config:
    fixPatternsFile: ''   # optional JSONL override; empty ⇒ built-ins
    sedimentFile: ''      # optional accepted-fix JSONL (written by the apply plugin)
    replayCaps:           # FIXED policy caps for simulated context-thrash fixes
      compaction: 2       #   (default; below the detection threshold of 3)
      inject: 10          #   (default; below the detection threshold of 15)
      delegation: 15      #   (default; below the detection threshold of 20)
```

安全：置信度上限 0.9；模式标注 `verifiedBy: 'replay'` 或 `'expert'`（从不作为已证明呈现）；不做任何自动应用。

家族总览见[家族 README](../README.md)。

## Model Experience

### 建议仅经 diagnose 工具呈现

#### What the model sees

advisor 本身不向会话注入任何内容。当 agent 调用 `loop_doctor_diagnose` 时，工具渲染的报告——由本包的建议构成——是唯一表面，每条建议都标注 `[replay-verified]` 或 `[simulated policy counterfactual]`，策略上限不可能被误读为实测节省。

##### 工具渲染的建议行

```markdown
- suggestion [retry-storm-repeat] (prompt, 80%): Stop repeating identical calls — Add a system-prompt rule (and mount repeat-tool-reminder) [replay-verified]
```

#### Token effect

插件本身为零；diagnose 报告的 token 只在模型调用该工具时随工具结果产生。

#### KV Cache effect

插件无影响。工具结果追加在可复用请求前缀之后，不使任何条目失效。

## Known Limitations and Deferred Work

- **回放是代理再推导，不是重跑。** 模拟是在同一日志上、在规则变更下重算指标；从不重跑循环，因此收益依赖模型行为改变的修复不在范围内。
- **策略上限是声明的，不是学习的。** `replayCaps` 是部署常量；从观测计数推导会让节省变成同义反复（设计上拒绝）。
- **置信度是手工标定的。** 0.55-0.9 的取值编码对规则强度的判断，不是学到的概率。
- **跨会话无建议去重。** 同一 detour 类在新会话产生新建议；沉淀接受是唯一的按上下文记忆。
