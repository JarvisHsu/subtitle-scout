# 提案：自动清理 subtitle_verify 孤儿行（#60，#52 线上补漏）

## 背景

v0.2.16 上线后核对：367 条 unverifiable 中到期（`recheck_at <= now`）的 12 条（item 157/158/161–169/441）在 `files` 表里没有对应行——是历史删除/改号留下的**孤儿校验记录**（`left join files` 为空共 12 条，全部 unverifiable）。巡检候选 SQL 从 `files` 出发 LEFT JOIN `subtitle_verify`，没有 files 行就永远进不了候选：到期也选不中，审计「≥7 天」恒为 12 条（v0.2.16 新口径下表现为 `YELLOW 判断不了到期未复检 12 条` 永不消失）。

## 想怎么改

- `verifySweep.ts` 新增纯函数 `pruneOrphanVerifyRows(db)`：删掉 `subtitle_verify` 里 `item_id` 不在 `files` 的行，返回删除条数。守卫：`files` 表不存在或为 0 行时直接返回 0（避免空库/迁移中被误当全部孤儿）。
- `daemonV2` 维护拍（`maybeVerifySweep` 入口，`shouldRunVerifySweep` 判定之前）调用它，删了 >0 条就记 `verify sweep: 清理孤儿校验记录 N 条（item 已不在 files）`；异常隔离只记 warn。
- 单测：保留有 files 行的记录、删掉孤儿、files 空/表缺失不动；daemon 接线不在重型测试里硬测（纯函数 + tsc 覆盖）。

## 验收

- 部署 v0.2.17 后下一拍维护自动清掉线上 12 条孤儿；审计 unverifiable 367→355、`YELLOW 到期未复检` 消失；「≥7 天」不再出现。
- 单测与 CI 全绿；OpenSpec 归档随 PR。
