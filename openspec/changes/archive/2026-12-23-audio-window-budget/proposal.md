# Proposal: 音频校验窗口预算放宽与可调（audio-window-budget）

## Why

`subtitle_verify` 417 条里 373 条 `unverifiable`（aligned 38 / shifted 6），其中 301 条 `no reference source`（issue #24）。按现有 `size/duration × 65s` 估算，这 301 条里有 **209 条（38+92+79）被 64MiB 的 `AUDIO_MAX_WINDOW_BYTES` 预算直接挡在音频兜底之外**，集中在 4K WEB-DL（The Expanse 46、Westworld 28、AHS 26、Narcos 25、Silo 25…）。标准 #5「字幕时间轴准确同步」对这 301 条等于没覆盖。

2026-12-23 在 115 容器内用与 `decodeAudioWindow` 相同的 ffmpeg 参数冷读写实测：4K WEB-DL（9.88GB/3824s，估算 168MiB 窗）65s 解码只需 **13.3s**；13.6GB/3250s（估算 260MiB）要 **25.3s**。现有 64MiB 阈值来自 2026-12-20「4K WEB-DL 120MB ⇒ 50~70s」的最坏观测，今天明显过严。

## What Changes

- **默认窗口字节预算 64MiB → 192MiB**（`AUDIO_MAX_WINDOW_BYTES`，`src/subtitleVerify/audioAlign.ts`）：实测 168MiB 档 13.3s，留足 30s 单窗超时余量；260MiB 档 25.3s 贴近上限，不纳入默认。
- **新增可选 env `VERIFY_AUDIO_MAX_WINDOW_MB`**：正数 MB（支持小数）→ 换算字节覆盖默认值；缺省/空/非数字/≤0 一律回落默认 192MiB（失败即默认，不因拼错把预算变成 0 或 NaN）。
- **接线**：`verifyRunner` 增加 `audioMaxWindowBytes?: () => number | null` 依赖并透传为 `findAudioOffset` 的 `maxWindowBytes`；`verifyPolicyFromEnv` 增加同名 getter（dashboard 的 correct/revert 重检自动获得）；daemon `DaemonV2Deps.verifyAudioMaxWindowBytes` + `watchWiring` 从 `process.env` 读取。
- **不改**：`AUDIO_DECODE_TIMEOUT_MS=30s`、`AUDIO_TOTAL_BUDGET_MS=60s`、首窗失败即止损、`maxWindows=2`、单窗/两窗可靠性门槛、`verifySweep` 超时与预算。
- 文档：`.env.example`、`docker-compose.yml`、`README.md` 增补 `VERIFY_AUDIO_MAX_WINDOW_MB` 与默认 192MiB 说明。

**非 BREAKING**：无 schema / API / DTO 变更。极端风险仅是「更多 4K 条目进入音频档」带来的解码耗时：受 30s/窗超时、60s 总预算、首窗失败止损约束，最坏浪费一次 30s 后仍落 `unverifiable`（同现状）。

## Capabilities

**New Capabilities**

（无）

**Modified Capabilities**

- `subtitle-verification` — 「缺失时长先探测并写回」requirement 的预算阈值与可配置口径（64MiB → 默认 192MiB + env 覆盖）

## Impact

- 代码：
  - `src/subtitleVerify/audioAlign.ts`（`AUDIO_MAX_WINDOW_BYTES` 64→192MiB + 更新实测注释）
  - `src/subtitleVerify/verifyRunner.ts`（`VERIFY_AUDIO_MAX_WINDOW_MB_ENV`、`audioMaxWindowBytesFromEnv`、`VerifyRunnerDeps.audioMaxWindowBytes`、`verifyPolicyFromEnv` 增 getter、透传 `maxWindowBytes`）
  - `src/v2/daemonV2.ts`（`DaemonV2Deps.verifyAudioMaxWindowBytes` + runner 接线）
  - `src/cli/watchWiring.ts`（env 接线 + 重导出常量）
  - 测试：`src/subtitleVerify/audioAlign.test.ts`、`src/subtitleVerify/verifyRunner.test.ts`
- 数据：无 schema 变更。
- 部署：随 v0.2.6 发布；115 无需改 env（默认 192MiB 生效）；后续需要时可在 `02-deployment.yaml` 加 `VERIFY_AUDIO_MAX_WINDOW_MB`（例如 `256` 解锁 192–256MiB 档）后 rollout。
- 回归：部署后在 115 对 1–2 条 4K `unverifiable` 条目（估算 128–192MiB 档，如 The.Expanse.S06E06）重触发校验，确认日志不再 `skipped: window ... > budget`、出现 `window@… RELIABLE/noise` 并按结果落库；自然重检（7 天冷却到期）在 12-27 后覆盖全量 301 条。
- 关联 issue：Refs #24
