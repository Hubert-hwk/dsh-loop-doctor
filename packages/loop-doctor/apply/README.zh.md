# @deepseek-ai/dsh-loop-doctor-apply

[English](README.md) | 中文

loop-doctor 家族的**写入平面**——P2 件：持久人工审查账本、`LOOP_DOCTOR_AUTO_APPLY` 式策略门禁（默认关）、以及从已接受修复增长的修复沉淀。

它坐在 advisor 的 `loop-doctor/suggestion` 流上，掌管家族仅有的两类持久决策。"应用"一个修复意味着把它提升进已接受修复沉淀（`accepted-fixes.jsonl`）；advisor 在启动时把该沉淀合并回其模式集，因此下一次同一 detour 类出现时，确切的已验证修复被直接注入。本包唯一会执行的写操作就是它自己的账本与沉淀文件。

## 人工审查账本

每条建议以 `pending` 落入 JSONL 审查账本（工作目录下的 `loop-doctor-review.jsonl`，或 `ledgerFile`）：

```sh
node examples/review-demo.mjs   # the interactive review walkthrough
```

状态机：`pending → applied | rejected`。人通过导出 API（`approveFix` / `rejectFix` / `createReviewer`）、审查工具、或直接读账本文件来做决定。账本重写经串行化且原子（tmp + rename）。每次接受——自动或人工——都可观察：插件发出 `loop-doctor/fix-applied`，`createReviewer` 的 `onApplied` 钩子以相同载荷在人工接受时触发。`createReviewer` 还接受 `reload` 钩子（如 `() => ctx.loopDoctorPatterns.reload()`），使人工接受的修复与 auto-apply 一样在当前进程生效。

## auto-apply 门禁

```yaml
- id: loop-doctor-apply
  name: '@deepseek-ai/dsh-loop-doctor-apply'
  config:
    ledgerFile: ''          # default ./loop-doctor-review.jsonl
    sedimentFile: ''        # default ./loop-doctor-accepted-fixes.jsonl
    autoApply: false        # LOOP_DOCTOR_AUTO_APPLY — default OFF (human-confirm)
    autoApplyMinConfidence: 0.9
```

`autoApply: true` 时，一条建议只有在 `decideAutoApply` 的**每一道**门都通过时才跳过人工队列：

1. 模式 `verifiedBy: 'replay'`（专家判定的修复绝不自动应用）；
2. 置信度达到 `autoApplyMinConfidence`（默认 0.9——即上限）；
3. 回放结果存在、`verified`、且**非** `simulated`（策略上限反事实绝不自动应用——只有在确切日志上测得的行为建模发现才可以）。

其余一律保持 `pending` 等人。自动应用的修复带 `autoApplied: true` 进入沉淀并发出 `loop-doctor/fix-applied`。

## 沉淀

`accepted-fixes.jsonl` 是 harness 的自优化记忆。每行是一个 `AcceptedFix`：被接受的模式快照（按工具上下文保留在 `sub`）+ 溯源（`sourceSessionId`、`autoApplied`、`acceptedAt`）。advisor 在启动时**且活地**把它合并进模式集：本插件声明 `loopDoctorPatterns` 服务（因此不带 advisor 挂载它会 fail-loud），并在每次沉淀写入后调用 `reload()`，使已接受修复在**当前进程**生效——无需重启。追加经串行化，且插件同步认领每个修复 id，因此同一修复的并发自动应用绝不重复一行。

## P3：应用后测量

修复被接受后，本插件按会话统计同一 detour 的出现次数（建议流即观测流）。接受后观测到的第一个会话是基线；当 `measureWindowSessions`（默认 5）个后会话收尾后，发出比较后均值与基线的 `loop-doctor/fix-effectiveness`：

```yaml
config:
  measureWindowSessions: 5   # post-acceptance sessions per sample; <1 disables
```

```jsonc
{ "fixId": "retry-storm-repeat:repeat:grep",
  "signalKind": "retry-storm", "sub": "repeat:grep",
  "baselineOccurrences": 1, "postOccurrences": [0, 0, 0, 0],
  "trend": "improved",
  "detail": "… directional evidence over a small window, not a statistical claim" }
```

会话在 disposal 时收尾；顺序会话也会在下一个开始时收尾，因此一段干净会话在插件存活期间即可完成一个窗口。样本被显式标注为方向性——它是 harness 自身"自优化正在起效"的证据，不是统计显著性的声明。

安全基线见[家族 README](../README.md)。

## Model Experience

### 已接受修复改变下一份报告

#### What the model sees

插件本身不直接可见。修复被接受（自动或人工）且模式重载后，同进程的下一次 `loop_doctor_diagnose` 报告携带已接受变体的复合 `fixPatternId`——这是唯一的模型可见差异。

##### 接受前后的建议行

```markdown
- suggestion [retry-storm-repeat] (prompt, 80%): …   ← before
- suggestion [retry-storm-repeat:repeat:grep] (prompt, 80%): …   ← after reload
```

#### Token effect

零。账本、沉淀与效果样本都是面向操作者的文件。

#### KV Cache effect

无。模型可见字节不变。

## Known Limitations and Deferred Work

- **每个账本一个审查进程。** 账本不支持并发写者；每个文件由单一审查进程（或工具）持有。
- **auto-apply 刻意收窄。** 仅限回放验证、非模拟、压线置信度的修复；放宽是策略决策，不是待办。
- **效果测量是方向性的。** `measureWindowSessions` 样本是小窗口证据，显式标注"非统计性声明"。
- **无拒绝记忆。** 被拒绝的建议可在后续会话重新入账；负向沉淀（抑制）暂缓。
