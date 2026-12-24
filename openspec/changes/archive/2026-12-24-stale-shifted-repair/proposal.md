# 提案：已经判过「时间轴偏了」的旧字幕，自动修也要回头管（stale-shifted-repair）

## 背景

- GitHub issue：#28（6 条《苍穹浩瀚》12 月 20 日就判了「时间轴偏了」（shifted），一直挂着没人修）。
- 自动校正（`src/subtitleVerify/autoCorrect.ts`）挂在巡检「刚查完一条」的 `onVerified` 钩子上；而现在巡检挑字幕只挑两种：没有结论的、和 `unverifiable` 过了 7 天冷却的（`selectVerifyCandidatesFromFiles`）。`shifted` 行是有结论的行，**永远不会再被挑出来**——所以开自动校正之前留下的旧账（生产上 6 条）永远轮不到自动修。
- 就算把它挑出来，`verifyAndRecord` 的 `needsRecheck` 对「同路径 + 同内容哈希」的 `shifted` 行返回 false，会直接 `return null` 跳过，`onVerified` 根本不会被调用。

## 想做到

开着自动校正（`VERIFY_AUTO_CORRECT`）时，巡检顺便把「已经判了偏了、参考档是音频、还没评估过自动校正」的旧记录重新量一次：

1. 跳过「哈希没变就不重检」的跳过判据，重新跑一遍完整校验（拿到当前的真实证据）；
2. 走既有的自动校正门槛与流程：够把握 → 平移 + 留备份 + 重检落库；
3. 把握不够（或已有备份、平移失败等）→ **试一次就记下来**，不反复重检；
4. 自动校正开关关着 → 完全不变（候选、行为都与现在一致）。

## 不做

- 不改自动校正的门槛（500ms / 两窗一致 300ms / r≥0.50 或单窗 r≥0.65&prom≥0.30）。
- 不改 `unverifiable` 的 7 天冷却、不改 `VERIFY_*` 开关含义、不加新环境变量。
- 不引入「人工队列」：把握不够的 3 条仍然靠既有 `shifted` 记录留给人看（界面/接口不变）。
- 不清任何已有数据；不动备份机制与撤销能力。
- 不清理那 6 条的备份：没有备份的说明从没修过，本次由系统自己修；已有备份的会被跳过。

## 影响面

- 候选选择（`src/subtitleVerify/verifySweep.ts`）、校验执行器（`verifyRunner.ts`）、
  `verifyAndRecord`（`verifySubtitle.ts`）、自动校正日志（`autoCorrect.ts`）、
  校验仓库与表结构（`src/v2/subtitleVerifyRepo.ts`、`src/v2/db.ts`）、daemon 接线（`src/v2/daemonV2.ts`）。
- 线上：v0.2.8 部署后第一轮巡检（≤15 分钟）预计自动修好 701/702/698 三条；另三条各试一次后留下 `shifted` 记录并记「已评估」。
- 文档：README 那条自动校正说明补一句大白话；ops README 记录回归结果。
