# @deepseek-ai/dsh-loop-doctor-tool

[English](README.md) | 中文

loop-doctor 家族自指的模型面工具：`loop_doctor_diagnose`。

不带 `sessionId` 调用它即诊断**调用方 agent 自己的会话**——harness 诊断自己的 harness。它对会话的 `SessionEvent` 日志跑确定性引擎、推导建议、逐条回放验证，返回紧凑 JSON 报告：

```jsonc
{
  "sessionId": "session-7",
  "summary": "3 detour(s), 3 suggestion(s); apply only after human review.",
  "signals": [
    { "kind": "retry-storm", "sub": "repeat:grep", "turn": 1, "metric": 4,
      "metricUnit": "calls", "detail": "4 consecutive identical grep calls …",
      "evidenceCount": 4, "evidenceSeqs": [2, 3, 4, 5] }
  ],
  "suggestions": [
    { "id": "retry-storm:1:repeat:grep", "signalKind": "retry-storm",
      "title": "Stop repeating identical calls", "target": "prompt",
      "action": "Add a system-prompt rule …", "confidence": 0.8,
      "fixPatternId": "retry-storm-repeat",
      "replay": { "before": 3, "after": 2, "avoided": 1, "verified": true,
                  "simulated": false, "unit": "calls", "detail": "…" } }
  ]
}
```

- 证据只投影为 **seq** —— 在 `session.events` 里定位事件即可审计发现；完整证据绝不进入模型面。
- 尊重 `exec.signal`，未知会话 fail-loud，且绝不应用任何变更——工具返回的是供审查的报告。
- 配置把检测阈值转发给按需分析。

演示与安全基线见[家族 README](../README.md)。

## Model Experience

### loop_doctor_diagnose 报告

#### What the model sees

工具结果里的紧凑多行报告：每个 detour 信号一行（含证据数），每条建议一行（含目标、置信度、行动与诚实徽标）。证据只以 `seq` 携带——完整事件绝不进入模型面。

##### 模型收到的报告

```markdown
Loop-doctor diagnosis for session main-session-…:
2 detour(s), 2 suggestion(s) (1 replay-verified); apply only after human review.
- [retry-storm/repeat:grep] turn 1: 4 consecutive identical grep calls (4 evidence events)
- suggestion [retry-storm-repeat] (prompt, 80%): Stop repeating identical calls — … [replay-verified]
```

#### Token effect

报告随 detour 数量伸缩（每信号/建议数行）；干净会话返回单行摘要。

#### KV Cache effect

工具结果追加在可复用请求前缀之后；其前内容不变，既有 KV-cache 条目保持有效。

## Known Limitations and Deferred Work

- **只读。** 工具返回报告；应用修复是 apply 插件在人审之后的事。审查批准工具暂缓。
- **全会话分析。** 尚无 turn 区间或时间窗限定；长会话一次分析完成（受检测器的证据上限约束）。
- **工具不能自我应用。** 模型不能自行应用修复；这是刻意保留的安全边界。
