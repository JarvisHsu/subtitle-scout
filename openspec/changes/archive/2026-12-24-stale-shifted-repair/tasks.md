# Tasks: stale-shifted-repair

## 1. 表结构与校验仓库（`src/v2/db.ts`、`src/v2/subtitleVerifyRepo.ts`）

- [x] 1.1 `db.ts` 顶部终态 schema 的 `CREATE TABLE subtitle_verify` 增加列 `auto_correct_attempted_at INTEGER`（注释：自动校正补课已评估时刻；NULL=尚未评估）。
- [x] 1.2 `db.ts` 的 `MIGRATIONS` 末尾追加条件式迁移（v49）：有 `subtitle_verify` 表且缺该列时 `ALTER TABLE ... ADD COLUMN auto_correct_attempted_at INTEGER`。
- [x] 1.3 `subtitleVerifyRepo.ts`：`SubtitleVerifyRow` 加 `auto_correct_attempted_at?: number | null`；`upsertVerifyResult` 的 INSERT 写 NULL、ON CONFLICT 置回 NULL；新增 `markAutoCorrectAttempted(itemId, at)`（带 `AND verdict='shifted'` 守卫）。

## 2. 校验执行器与巡检（`verifySubtitle.ts`、`verifyRunner.ts`、`verifySweep.ts`、`autoCorrect.ts`、`daemonV2.ts`）

- [x] 2.1 `verifySubtitle.ts`：`VerifySubtitleOpts` 加 `force?: boolean`；`verifyAndRecord` 仅在 `force !== true` 时走 `repo.needsRecheck` 跳过判据。
- [x] 2.2 `verifyRunner.ts`：`VerifyRunner` 加可选第 4 参数 `opts?: { force?: boolean }`；仅 force 为真时把 `force: true` 放进 `VerifySubtitleOpts`。
- [x] 2.3 `verifySweep.ts`：`VerifyCandidate.force?: boolean`；`selectVerifyCandidatesFromFiles` 加第 5 个可选参数 `opts?: { repairStaleShifted?: boolean }`，为 true 时 WHERE 追加 `OR (v.verdict='shifted' AND v.reference_tier='audio' AND v.auto_correct_attempted_at IS NULL)`，SELECT 带 `v.verdict`，命中的候选标 `force: true`；`VerifySweepDeps.repairStaleShifted?: boolean` 透传；`runVerifySweep` 对 `c.force` 打一行复核日志。
- [x] 2.4 `autoCorrect.ts`：`decideAutoCorrect` 返回 `eligible:false` 时输出 `auto-correct: item=<id> skipped: <reason>` 日志。
- [x] 2.5 `daemonV2.ts` `maybeVerifySweep`：`verify` 包装传 `{ force: c.force === true }`；`runVerifySweep` 传 `repairStaleShifted: autoCorrectOn`；`onVerified` 包装在 `autoCorrectShifted` 之后若 `outcome.verdict === 'shifted'` 则 `repo.markAutoCorrectAttempted(c.itemId, clock())`。

## 3. 测试

- [x] 3.1 `db.test.ts`：19 处 `'45'` → `'46'` 并更新注释；新增迁移断言：新库 `subtitle_verify` 含 `auto_correct_attempted_at` 列。
- [x] 3.2 `subtitleVerifyRepo.test.ts`：既有 `toEqual` 期望值补 `auto_correct_attempted_at: null`；新增：`markAutoCorrectAttempted` 只更新 shifted 行；`upsertVerifyResult` 重置标记为 NULL。
- [x] 3.3 `verifySubtitle.test.ts`：`verifyAndRecord` 在 `force: true` 时即使同路径同哈希也重检并落库；不传 force 时保持跳过（既有用例）。
- [x] 3.4 `verifyRunner.test.ts`：`force: true` 时 `verifyRecord` 收到的 opts 含 `force: true`；不传时 opts 无 `force` 键。
- [x] 3.5 `verifySweep.test.ts`：默认不选旧 shifted（既有用例）；`repairStaleShifted: true` 时选 audio 档未评估的 shifted 且 `force: true`，不选 sibling 档/已评估/aligned；`runVerifySweep` 输出复核日志。
- [x] 3.6 `autoCorrect.test.ts`：门槛不足时输出 `auto-correct: item=... skipped: ...` 日志。
- [x] 3.7 `npx tsc --noEmit` 通过；目标测试文件全绿；本地全量 `npx vitest run` 失败数与改前 Windows 基线一致。

## 4. 文档与归档

- [x] 4.1 `README.md` 自动校正说明补一句大白话（旧记录补课、把握不够只试一次）。
- [x] 4.2 `openspec validate stale-shifted-repair --strict` → `openspec archive stale-shifted-repair --yes`（delta 合入 `openspec/specs/subtitle-auto-correct/spec.md`，归档与实现改动同一个 PR 提交）。
- [ ] 4.3 `ops/servers/118.24.164.115/subtitle-scout/README.md` 与 memory 日志更新（部署后）。

## Workflow follow-up

- 分支 `feat/stale-shifted-repair` → PR（`Closes #28`，正文大白话）→ CI 绿 → squash 合 main。
- tag `v0.2.8` + Release（大白话）→ 镜像构建 → 115 直拉 → `02-deployment.yaml` 改镜像 tag → apply → Pod Running、health OK、启动无报错。
- 线上回归：≤15 分钟内首轮巡检出现 6 条复核日志与 `auto-correct` 日志；查库确认 701/702/698 离开 shifted 且目录有 `.scout-backup`，703/694/658 仍 shifted 且 `auto_correct_attempted_at` 非空；下一轮不再复核这 6 条。issue #28 评论并关闭。
