# Tasks: prune-orphan-verify (#60)

- [x] 1.1 `verifySweep.ts`：`pruneOrphanVerifyRows`（files 空/表缺失守卫）
- [x] 1.2 `daemonV2.ts`：`maybeVerifySweep` 入口调用 + 日志（异常隔离）
- [x] 2.1 `verifySweep.test.ts`：保留/删孤儿、files 空不删、无 files 表返回 0
- [x] 2.2 `tsc` + 相关 vitest
- [ ] 3.1 归档随 PR；PR 合流；发布 v0.2.17；115 部署（直拉镜像）
- [ ] 3.2 线上回归：下一拍维护自动清理 12 条孤儿；审计 unverifiable 367→355、到期未复检 0；评论关闭 #60、回写 #52 结果
