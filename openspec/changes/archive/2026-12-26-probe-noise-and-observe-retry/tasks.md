# Tasks: probe-noise-and-observe-retry

## 1. 目录变更探测删除基线（issue #32）

- [x] 1.1 `probeRootsChangedAsync`：BFS 成功读到目录时记录 `listedDirs`
- [x] 1.2 合并基线后清理「父目录读到且名字不在列表」的被删目录（含子孙键），只报一次；读失败保留
- [x] 1.3 补 import `basename` / `sep`，确认 Windows/Linux 路径判据一致
- [x] 1.4 `daemonV2.test.ts` 增/改 probe 测试：删除只报一次、深档清子孙、读失败不误删

## 2. 装盘后复核阶梯（issue #33）

- [x] 2.1 `db.ts` 迁移 v50：`files.sub_observe_misses INTEGER` 条件式 ADD COLUMN
- [x] 2.2 `daemonV2.ts`：`OBSERVE_RETRY_LADDER_MS` 常量 + `observeSubtitle` 负分支阶梯 + 正观察清零
- [x] 2.3 `subtitleScheduler.markInstalled` 重置 `sub_observe_misses = 0`
- [x] 2.4 `daemonV2.test.ts` observeSubtitle 阶梯测试（5min→30min→2h→1d→7d、正观察清零、普通行不变）
- [x] 2.5 `db.test.ts` 版本号/迁移数/列断言更新 + v50 用例

## 3. 验证与归档

- [x] 3.1 `npx tsc --noEmit` 通过
- [x] 3.2 相关测试文件全绿；全量 vitest 失败数不超过 Windows 基线（~143）
- [x] 3.3 `openspec validate probe-noise-and-observe-retry --strict` 通过并归档，delta 合入 `openspec/specs/`
- [ ] 3.4 PR（Closes #32, #33）、CI 绿、squash 合入
- [ ] 3.5 tag v0.2.9、115 直拉镜像、apply、health/日志检查
- [ ] 3.6 线上回归：等 10+ 分钟确认无「库变更探测: 3 处变化」刷屏；重置 721/736 复核排期观察正观察写回 covered
