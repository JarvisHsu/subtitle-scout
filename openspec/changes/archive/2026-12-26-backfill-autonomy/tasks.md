# Tasks: backfill-autonomy (#43 / C4)

- [x] 1.1 `daemonV2.ts`：加 `SUBTITLE_BACKFILL_MIN_INTERVAL_MS`、deps `subtitleBackfillMinIntervalMs?`、字段 `lastSubtitleBackfillAt`
- [x] 1.2 `daemonV2.ts`：实现 `maybeRunDueSubtitleBackfill()`（守卫 → reviewParkedOnce → due 队列 → 日志/activity → runSubtitleQueue）
- [x] 1.3 `daemonV2.ts`：`mainLoop` 在按需取件之后、sleep 之前调用（try/catch 隔离）
- [x] 2.1 测试：到点条目自动取件（不手工触发）
- [x] 2.2 测试：未到点不取件
- [x] 2.3 测试：到点停牌行放回并自动取件
- [x] 2.4 测试：冷却限流（同一 now 两次调用只跑一次）
- [x] 2.5 测试：`workPermitted=false` 不触发
- [x] 3.1 `tsc` + 相关 vitest + 全量基线核对
- [x] 3.2 `docs/capability-matrix.md` C4 行更新
- [ ] 4.1 归档随 PR；PR 合流；发布部署
- [ ] 4.2 线上回归：造到点退避记录，不调接口，等维护拍自动开始并落库
