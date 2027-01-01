# 设计：自动清理 subtitle_verify 孤儿行（#60）

## 改动点

1. `src/subtitleVerify/verifySweep.ts` 新增：

```ts
export function pruneOrphanVerifyRows(db: SweepDb): number {
  const hasFiles = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'files'").get()
  if (hasFiles === undefined) return 0
  const total = db.prepare('SELECT COUNT(*) AS c FROM files').get() as { c: number }
  if (!Number(total?.c || 0)) return 0
  const res = db.prepare(
    `DELETE FROM subtitle_verify
      WHERE NOT EXISTS (SELECT 1 FROM files f WHERE CAST(f.id AS TEXT) = subtitle_verify.item_id)`,
  ).run() as { changes?: number } | undefined
  return Number(res?.changes ?? 0)
}
```

2. `src/v2/daemonV2.ts` `maybeVerifySweep(now)` 开头（due 判定前）：
```ts
try {
  const pruned = pruneOrphanVerifyRows(this.deps.db)
  if (pruned > 0) this.deps.log(`verify sweep: 清理孤儿校验记录 ${pruned} 条（item 已不在 files）`)
} catch (e) {
  this.deps.log(`warn: verify sweep: 清理孤儿校验记录失败（隔离）: ${String(e)}`)
}
```
- 放在 due 判定前：不依赖巡检开没开/到没到点；每拍一条 `DELETE ... WHERE NOT EXISTS`（435×731 行量级 <10ms）。
- 只在 `files` 有数据时执行：空库/极端迁移中用 0 行 files 保护，不会把全部校验记录当孤儿删掉。

3. 测试（`verifySweep.test.ts` 新 describe）：三用例（保留/删孤儿；files 空不删；无 files 表返回 0）。

## 评审记录（3 轮，轻量变更）

**第 1 轮**
- 问题：直接 DELETE 会不会误删「files 正在重建/尚未扫描」场景的行？→ 加 `files` 行数 >0 守卫；且 `subtitle_verify.item_id` 只在 v2 `files` 体系写入，空 files 时不该有合法校验行。
- 问题：为什么不用 `deleteForItem` 逐条？→ 巡检没有「哪些 item 被删」的事件流；SQL 一次集合差集最直接、幂等。

**第 2 轮**
- 问题：性能？`CAST(f.id AS TEXT)` 用不上索引，435 × 731 ≈ 32 万次比较，SQLite 内存中 <10ms，维护拍 5 分钟一次可忽略；后续 item 数增长到 1 万也仍 <0.1s。
- 问题：孤儿行是旧的 `unverifiable`，删了会不会影响「≥7 天」统计口径？→ 正是要消除它们：没有对应媒体文件的结论不是结论，继续计入只会让审计永远告警。

**第 3 轮**
- 问题：是否该改成标终态而不是删？→ 删更符合仓库既有口径（`SubtitleVerifyRepo.deleteForItem`：「item 行被删或字幕被卸载时调用，不留孤儿结论」）；行留着既不可复核（没有对应媒体）也永远不更新。
- 问题：daemon 失败是否阻断巡检？→ try/catch 隔离，只记 warn。

## 风险

- 误删风险极低（守卫 + 只有 files 完全没有行才跳过）；被删的 12 条是孤儿，无任何下游引用（`listShifted` 只看 shifted，本批全 unverifiable）。
