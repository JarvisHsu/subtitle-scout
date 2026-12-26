# Tasks: install-landing-confirm (#42 / C6)

- [x] 1.1 `findSubtitleWorker.tools.ts`：import `statSync/writeFileSync/existsSync/unlinkSync`；加默认确认器与常量
- [x] 1.2 `InstallSubtitleDeps` 增 `confirmInstall?` / `installFile?` / `installAttempts?`
- [x] 1.3 改造装盘段：确认 → 不可见用保留字节重试 → 耗尽返回 error；成功后指纹/facts 用确认路径
- [x] 2.1 测试夹具 `mkTool` 默认即时确认；新增「首次不可见→重试成功」「耗尽→error 不记指纹且无文件」「首次可见只装一次」
- [x] 2.2 `tsc` + 相关 vitest + 全量基线
- [x] 3.1 `docs/capability-matrix.md` C6/C7 行更新
- [ ] 4.1 归档随 PR；PR 合流；发布部署
- [ ] 4.2 线上回归：正常装盘确认通过；条件允许时验证失败重试路径不静默报成功
