# Tasks: duration-gate-embedded-ref

## 1. 内嵌字幕参照探测

- [x] 1.1 新建 `src/files/embeddedReference.ts`：`probeEmbeddedLastCueSec`（ffprobe 列轨 + ffmpeg `-ss -copyts` 抽末句，多轨取最大，图片轨跳过，失败 available:false）
- [x] 1.2 新建 `src/files/embeddedReference.test.ts`：多轨取最大/跳图片轨/全图片/ffprobe 失败/ffmpeg 失败/空输出/时间解析

## 2. install_subtitle 门槛改动

- [x] 2.1 `InstallSubtitleDeps` 增可选 `probeEmbeddedEnd`；`shortfall` 超阈值时探测并放行/拒装
- [x] 2.2 `facts` 增可选 `embeddedLastCueSec`；日志 `ACCEPT` / `REJECT`（一行）
- [x] 2.3 `findSubtitleWorker.tools.test.ts`：mkTool 默认注桩；新增放行/继续/无 cue 用例；正常路径断言不探测

## 3. 文档与验证

- [x] 3.1 `README.md` / `docs/manual.md` 补一句「片尾无对白用内嵌字幕核对」
- [x] 3.2 `npx tsc --noEmit`、相关 vitest、全量 vitest（对比 Windows 基线）
- [x] 3.3 `openspec validate duration-gate-embedded-ref --strict` 并归档，delta 合入 `openspec/specs/subtitle-install/spec.md`
- [ ] 3.4 PR（Closes #35）、CI 绿、squash 合入、tag v0.2.10、115 拉镜像 + apply
- [ ] 3.5 线上回归：`POST /api/v2/subtitle/fetch` 单集 E01 验证不再误杀（安装成功），再逐集取 2–7 补齐；确认 E08 仍 covered
