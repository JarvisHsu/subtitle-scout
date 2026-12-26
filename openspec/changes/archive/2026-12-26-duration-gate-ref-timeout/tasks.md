# Tasks: duration-gate-ref-timeout

- [x] 1.1 `embeddedReference.ts`：单轨超时默认 90s、maxTracks 默认 3；更新注释
- [x] 1.2 `embeddedReference.test.ts`：默认超时 90000 透传、自定义超时透传、4 条对白轨只探前 3 条
- [x] 1.3 `npx tsc --noEmit`、相关/全量 vitest 对比基线
- [x] 1.4 `openspec validate duration-gate-ref-timeout --strict` 并归档
- [ ] 1.5 PR（Closes #35）、CI 绿、squash、tag v0.2.12、115 拉镜像 + apply
- [ ] 1.6 线上回归：逐集按需取 E02–E07（每集等完成再下一集），确认 ACCEPT 日志与 covered；E08 保持 covered
