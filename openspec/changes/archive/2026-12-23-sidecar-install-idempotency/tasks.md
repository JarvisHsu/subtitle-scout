# Tasks: sidecar-install-idempotency

## 1. 装盘后覆盖确认（D1 + D2，`src/v2/daemonV2.ts`）

- [x] 1.1 `observeSubtitle` 增加尾置可选参数 `opts?: { statFallback?: boolean }`（默认 false）。readdir 成功且 `found===false` 且 `opts.statFallback === true` 时，用 `findExternalSidecar(videoPath, tagsForLanguage(targetLanguage), fileExists)` 精确路径复核（`fileExists` 抛错按未命中处理）；命中 → `found = true`，把命中语言并入 `sidecarLangs` 并写回 `sidecar_langs`（不再出现 covered 且 `sidecar_langs=[]`）。验证：`npx tsc --noEmit` 通过。
- [x] 1.2 装盘后当场观察调用点（`daemonV2.ts` 的 `for (const f of item.files) this.observeSubtitle(f.path, observeExists, observeReaddir, observeNow, { statFallback: true })`）传 `statFallback: true`；扫描 A/B 档调用不传。
- [x] 1.3 负结论分支改为单条 CASE UPDATE（`sub_status = CASE WHEN sub_status='covered' THEN NULL ELSE sub_status END`；`sub_recheck_at = CASE WHEN sub_recheck_at = 0 THEN now+5min ELSE now+7d END`）；新增常量 `IMMEDIATE_RECHECK_RETRY_MS = 5 * 60 * 1000`；负观察命中哨兵短周期时 `deps.log` 记一行（含 path）。验证：`npx tsc --noEmit` 通过。
- [x] 1.4 测试（`src/v2/daemonV2.test.ts` 或新增 `daemonV2.observe.test.ts`）：① readdir 不含 .ass + existsSync 对 `<base>.zh-Hans.ass` 为 true + statFallback → 写 covered、`sidecar_langs` 含 `zh-Hans`；② 双负 + `sub_recheck_at=0` → 写 `now+5min`、sub_status 保持 NULL；③ 双负 + 普通 `sub_recheck_at`（非 0）→ `now+7d`；④ 不传 statFallback 时负观察不调 fileExists（或调用次数为 0）→ 7d。验证：`npx vitest run src/v2/daemonV2.test.ts`（及新文件）全过。

## 2. 装盘幂等门（D3，`src/agent/findSubtitleWorker.tools.ts`）

- [x] 2.1 `makeInstallSubtitleTool` execute：保留 exact finalPath 的 H1 冲突检查在前（旧文案不变）；随后用 `listSidecarLanguages(videoPath, readdirSync)`（`videoPath = join(target.outDir, target.videoFilename)`）判同语言（`languageForTag(langTag)` ∈ 现有语言集合）；命中 → 返回 error（含已存在 sidecar 文件名，用 `listTargetSidecarNames` 取），不写盘；`readdirSync` 抛错 → fail-open 并 `console.error` 一行。验证：`npx tsc --noEmit`。
- [x] 2.2 测试（`src/agent/findSubtitleWorker.test.ts` / `findSubtitleWorker.tools.test.ts`）：① 目录已有 `<base>.zh-Hans.ass` 装 `zh-Hans` `.srt` → error 且文件未写；② 已有 `<base>.zh.ass` 装 `zh-Hans` → 拒；③ 已有 `<base>.en.srt` 装 `zh-Hans` → 成功；④ exact `<base>.zh-Hans.srt` 已存在 → 仍是旧 H1 文案；⑤ readdir 抛错 → 放行安装。盘点既有夹具，去掉/更新与旧行为冲突的预期。验证：`npx vitest run src/agent/findSubtitleWorker.test.ts src/agent/findSubtitleWorker.tools.test.ts` 全过。

## 3. 装盘时长覆盖度事实（D4）

- [x] 3.1 `InstallSubtitleDeps.targets` 增加可选 `durationSec?: number | null`；`findSubtitleWorker.ts` 构造 `makeInstallSubtitleTool` 时从 `task.targets` 透传 `durationSec`。
- [x] 3.2 execute 成功装盘后：`inspectSubtitle(stagedPath)` → `lastCueSec`/`cueCount`；`durationSec` 有效且 cue>0 → `facts = { lastCueSec, durationSec, shortfallSec }`；`shortfallSec > Math.max(60, durationSec * 0.02)` → `warnings: ['duration-coverage: ...']`；`console.error('[subtitle-install] duration fact ...')`；整体 try/catch（事实是增益，不许反噬装盘）。返回 `{ path, facts?, warnings? }`。验证：`npx tsc --noEmit`。
- [x] 3.3 测试：① 末 cue 9073.1 / duration 9397 → shortfall 323.9、warnings 非空、facts 正确；② 短 23.6s → 无 warning 且 facts 有值；③ 阈值边界 60/61 秒、2% 边界；④ 缺 durationSec 或 cueCount=0 → 无 facts/warnings 且安装成功。验证：`npx vitest run` 相关文件全过。

## 4. 校验与文档

- [x] 4.1 `node D:\Applications\openspec-cli\node_modules\@fission-ai\openspec\bin\openspec.js validate sidecar-install-idempotency --strict` 通过。
- [x] 4.2 本地全量：后端 `npx tsc --noEmit` + `npx vitest run`（对比本机 ~146 条 POSIX 路径平台差异基线，新增/相关测试必须全绿）；`openspec archive sidecar-install-idempotency --yes`。
- [x] 4.3 文档：`README.md` 装盘相关小节补「同语言 sidecar 已存在时拒装 / 装盘记录时长覆盖度事实」。
- [x] 4.4 改动文件复核：仅 proposal 列出的文件 + openspec 目录；无凭据入 diff。

## Workflow follow-up

- 提交（Git Data API，分支 `fix/sidecar-install-idempotency`）→ PR（`Refs #22`）→ 等 CI 绿 → squash 合并 main。
- 打 tag `v0.2.5` + Release（release workflow 构建 GHCR 镜像）。
- 部署 115：在 115 直拉 `ghcr.io/jarvishsu/subtitle-scout:0.2.5` → `02-deployment.yaml` 改镜像 → apply → 等 Pod ready。
- 线上回归：
  1. 720 目录：确认仅留 `.ass`（错版 `.srt` 手工清理需用户确认）→ 触发重校验（`reverify`）看结论变化。
  2. 观察下一次新片装盘：日志出现 `statFallback` 命中或短周期复核；连续两天内无重复装盘（复查 `subtitle_verify`/`runs`/目录文件清单）。
  3. 手工夹具验证同语言门（在 115 上用已覆盖的片临时调用？不改线上数据，改用单元测试 + CI 覆盖；线上以日志/DB 只读巡检为准）。
- 写回 issue #22 评论并关闭；更新 `ops/servers/118.24.164.115/subtitle-scout/README.md` 与 memory 日志。
