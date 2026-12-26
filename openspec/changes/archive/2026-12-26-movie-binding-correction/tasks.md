# Tasks: movie-binding-correction (#45 / C2)

- [x] 1.1 `identify.ts`：gate 版本升 3、电影文件名年份容差 2→1、新增 `movieTitleFromFilename`
- [x] 1.2 `identifyScheduler.ts`：`reverifyBoundMovieYears`（解绑/盖章/幂等/日志）
- [x] 1.3 `identifyScheduler.ts`：`runIdentifyWorkDir` 机械电影快速路（合集逐文件 + 单片，失败落回 LLM）
- [x] 1.4 `daemonV2.ts`：boot 与巡检阶段 2 前调用复核；boot 解绑后自动排队一轮巡检
- [x] 2.1 测试：`movieTitleFromFilename`、年份容差、`reverifyBoundMovieYears`、合集/单片机械绑定、回退 LLM
- [x] 2.2 `tsc` + 相关 vitest + 全量基线
- [x] 3.1 `docs/capability-matrix.md` C2 行更新
- [ ] 4.1 归档随 PR；PR 合流；发布部署
- [ ] 4.2 线上回归：不手工改库/不手工触发，启动后自动解绑并重认 Punisher/蜘蛛侠两处错绑
