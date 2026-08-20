# @deepseek-ai/dsh-loop-doctor-detector

[English](README.md) | 中文

loop-doctor 家族的观察平面：一个只读监听插件，把 `session/event` firehose 变成确定性的 [`DetourSignal`](src/patterns.ts)。

- 订阅 `session/created` / `session/event` / `session/disposed`，把每个事件折叠进按会话的 `SessionAnalysis`（WeakMap 键控、随会话消亡、无需 teardown effect）。
- 在每个 `turn/end`（以及 adoption / disposal 时）发出 `loop-doctor/signal`，每个 `(kind, turn, sub)` 身份恰好一次。
- 热重载安全：adopt 一个已存活的会话会重放其日志。
- `analyzeLog(events, sessionId, options)` 是同一引擎的一次性形态——纯函数、确定性、可重放。规则以纯函数形式存在于 `patterns.ts`，不依赖 `ctx`。

## Config

所有检测阈值都是经校验的插件配置（schemastery `.default()`，并在 `apply` 中二次 fail-loud 校验）：

```yaml
- id: loop-doctor-detector
  name: '@deepseek-ai/dsh-loop-doctor-detector'
  config:
    retryStormMin: 2        # llm/retry events in one turn
    repeatToolMin: 3        # consecutive identical tool/call run length
    toolErrorMin: 2         # tool/result errors before misuse is eligible
    compactionThreshold: 3  # compaction/start per session
    injectThreshold: 15     # injected (non-user) user/message per session
    delegationThreshold: 20 # subagent/descriptor + hook/invoked per session
    promptBloatSteps: 3     # consecutive growing request/header snapshots
```

## 事件 → 信号映射

- `llm/retry`（按 turn）→ `retry-storm`（指标：重试次数）。
- 相同规范化参数的 `tool/call` 游程 → `retry-storm`、`sub: 'repeat:<tool>'`（指标：游程长度）。参数经深度键排序规范化，属性顺序不会拆散游程。
- 失败**在后续 turn 复发**的 `tool/result.error` → `tool-misuse`（`sub: <tool>`），归属最后一个失败 turn。工具后来的*成功*使用不算误用——只有复发性失败才算。证据只含失败的复用尝试（该工具首次出错之后结果出错的那些调用）；成功复用绝不出现。（归属通过日志里的 `callId` 把结果与其调用配对，上限 `MAX_CALL_NAMES` 条以保持长会话平坦。）
- `compaction/start` / 注入的 `user/message` / 委派标记 → `context-thrash`（`sub: compaction | inject | delegation`，会话级）。
- 严格递增的 `request/header` system 长度 → `prompt-bloat`。
- 标记为失败的 `tool/result` —— `isError: true` **或** 结构化 `error` 字段（裸 `throw` 只置标志不置 `error` 字段，因此建模的 `isError` 才是可靠信号）——与同 turn 的 `llm/retry` 耦合 → `effect-churn`。

每个 `DetourSignal` 的 `evidence` 都是对会话日志的直接引用——重放 `session.events` 即可审计一个发现。

家族总览与安全基线见[家族 README](../README.md)。

## Model Experience

### 探测器的存在

#### What the model sees

无。探测器不添加任何工具、提示词小节或消息；挂载它的会话在模型面上与未挂载逐字节一致。

##### 模型面不变

```markdown
(no diff: the detector emits harness events only)
```

#### Token effect

零。探测器从不触碰提示词或任何消息内容。

#### KV Cache effect

无。模型可见字节不变，因此没有任何 KV-cache 条目失效。

## Known Limitations and Deferred Work

- **仅精确匹配的 detour 规则。** 参数规范化是深度键排序，近同变体（改了路径、值内多余空白）不会成链；在出现需求证据前拒绝模糊匹配。
- **turn 归属的发现仅限会话内。** 折叠状态随会话消亡（WeakMap），跨会话的 detour 模式只能经会话级计数器（compaction/inject/delegation）看到。
- **提示词膨胀检测是严格单调的。** 增长与收缩交替永不触发；平滑趋势需要先定义基线。
- **无跨子代理关联。** 父 agent 与其子代理重复同一个失败调用会产生相互独立的信号；合并它们需要尚不存在的家族级视图。
