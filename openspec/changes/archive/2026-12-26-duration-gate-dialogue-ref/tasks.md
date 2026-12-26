# Tasks: duration-gate-dialogue-ref

- [x] 1.1 `streamProbe.ts`：`EmbeddedSubtitleTrack` 带可选 `title` / `forced`；同步 `streamProbe.test.ts`
- [x] 1.2 `embeddedReference.ts`：排除 forced/SDH（仅 SDH 时退回）、多对白轨取 min；更新注释
- [x] 1.3 `embeddedReference.test.ts`：E01 场景（SDH 更晚不抬高）、forced 排除、仅 SDH 退回、多对白轨取 min
- [x] 1.4 `findSubtitleWorker.tools.ts` 注释口径更新
- [x] 2.1 `npx tsc --noEmit` + 相关 vitest + 全量 vitest 对比基线
- [x] 2.2 `openspec validate duration-gate-dialogue-ref --strict` 并归档
- [ ] 2.3 PR（Closes #35）、CI 绿、squash、tag v0.2.11、115 拉镜像 + apply
- [ ] 2.4 线上回归：按需取 E01 → ACCEPT；逐集取 E02–E07 → covered；E08 保持 covered
