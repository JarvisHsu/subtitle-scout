# Proposal: 装盘幂等与覆盖确认（sidecar-install-idempotency）

## Why

115 线上（v0.2.4，2026-12-22–23）新片 `Project Hail Mary`（item 720 / `tmdb:687163`）实测暴露装盘链路三处缺口（issue #22）：首轮 12-22 18:55 装上 `.zh-Hans.ass` 后 `sub_status` 仍是 `NULL`、`covered_at` 一直空着；12-23 18:58 的常规巡检把同一影片当缺字幕重跑，19:00 又装了一份 `.zh-Hans.srt` —— 同目录同语言两份字幕并存，且 SRT 与视频时长差约 324 秒（1826 cues，末 cue 9073.1s；ASS 1726 cues，末 cue 9373.4s，视频 `duration_sec=9397`）。`subtitle_verify` 虽判了 `unverifiable`（sibling 偏移 10300ms、score 0.775 < 0.85），但没有拦住错版落盘，也没有阻止重复下载（多耗一轮 provider 配额）。直接违反「#5 时间轴准确同步」与「#4 新片尽快找到字幕」的稳定性预期。

## What Changes

- **装盘后的覆盖确认（observe 负结论不再「失联 7 天」）**：
  - 装盘后当场观察（`daemonV2.observeSubtitle` 的调用点）增加一次性 `statFallback`：readdir 给出「没有目标语言字幕」的负结论时，再用既有 `findExternalSidecar`（精确路径 stat 复核，非新判据）确认一次；命中即写 `covered`。
  - `observeSubtitle` 的负结论分支不再无条件把 `sub_recheck_at` 推到 `now + 7d`：当该行处于装盘后立即复核哨兵（`sub_recheck_at === 0`）时，改为短周期复核（`now + 5 分钟`），让下一轮扫描/带外扫描再确认；第二次仍为负才按现状推 7 天。避免「一次目录列表看不到新文件」就把刚装盘的行退回缺字幕队列。
- **装盘幂等门（`install_subtitle`）**：安装前检查目标视频同目录是否已存在**同语言**（按 `sidecarLanguageOf` 折叠后的语言值，而非只比字面 tag）的任意合法扩展名 sidecar（`.srt/.ass/.ssa/.vtt`）；存在则拒绝落盘并返回明确 error。现有 H1 只拦「同一路径同名文件覆盖」，不同扩展名 / 不同 tag 可以绕过（`.zh-Hans.ass` 存在时 `.zh-Hans.srt` 照装）。
- **装盘时长覆盖度事实（非阻断）**：`install_subtitle` 在装盘前解析候选字幕的末 cue 时间，与目标视频 `duration_sec` 比对，把 `{ lastCueSec, durationSec, shortfallSec }` 作为事实随安装结果返回（并写日志 `[subtitle-install] duration fact ...`）；`shortfallSec > max(60s, durationSec × 2%)` 时附 warning 文本。**不阻断安装**（不违反 north star #2：确定性检查只做事实记账，不做「字幕对不对」的守门员），供 agent 选候选与排障使用。

**非 BREAKING**：不加 DB 列、不改表结构、不改 API 路径/DTO、不改 verify 阈值与 sweep 候选查询。`install_subtitle` 的返回结构仅追加可选 `facts`/`warnings` 字段；既有测试里「目标目录已有同语言 sidecar 仍安装」的夹具需按新门更新预期（实施任务列明）。

## Capabilities

**New Capabilities**

- `subtitle-install` — 字幕装盘后的覆盖确认、同语言已存在时的幂等拒绝、装盘时长覆盖度事实记录

**Modified Capabilities**

（无。现有的 `subtitle-verification` / `subtitle-auto-correct` 是校验与校正，本提案不改其要求。）

## Impact

- **代码**
  - `src/v2/daemonV2.ts`：`observeSubtitle(videoPath, fileExists, readdir, now, opts?)` 增加 `statFallback?: boolean`；负结论分支按 `sub_recheck_at === 0` 哨兵区分短周期（`IMMEDIATE_RECHECK_RETRY_MS = 5 * 60 * 1000`）与 7 天；装盘后当场观察调用点传 `statFallback: true`。
  - `src/agent/findSubtitleWorker.tools.ts`：`makeInstallSubtitleTool` 的 execute 增加 ① 同语言已有 sidecar 门（复用 `files/sidecar.ts` 的 `listSidecarLanguages`，不新写一份语言折叠）② 时长覆盖度事实（复用现有 cue 解析：`parseSrtCues`/`parseAssCues`）；`InstallSubtitleDeps.targets` 增加可选 `durationSec?: number | null`，写入结果的可选 `facts` / `warnings`。
  - `src/agent/findSubtitleWorker.ts`：构造 `makeInstallSubtitleTool` 时从 `task.targets` 透传 `durationSec`。
  - 文档：`README.md` 装盘/校验相关小节补一句装盘幂等与时长覆盖度事实说明。
- **数据**：无 schema 变更；`sub_recheck_at === 0` 是现有 `markInstalled` 的哨兵值，无迁移。
- **部署**：随下一次 patch 发布（v0.2.5）；无新 env。
- **回归**：115 上替换 720 目录错版 `.srt` 为只留 `.ass` 后重跑 `POST /api/v2/subtitle/verify/reverify`（或扫描观察）；观察新片装盘日志出现 `statFallback` 命中 / 短周期复核不再出现「次日重装」；对同语言已存在 sidecar 的夹具跑 `install_subtitle` 应收到 error。
- **关联 issue**：Refs #22
