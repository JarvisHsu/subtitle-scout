# Tasks: audio-window-budget

## 1. 预算常量与 env 解析（D1/D2）

- [x] 1.1 `src/subtitleVerify/audioAlign.ts`：`AUDIO_MAX_WINDOW_BYTES` 64MiB → 192MiB；更新头注释（保留 12-20 旧观测并标注，追加 12-23 115 实测 168MiB→13.3s / 260MiB→25.3s 与选 192 的理由）。验证：`npx tsc --noEmit`。
- [x] 1.2 `src/subtitleVerify/verifyRunner.ts`：新增 `VERIFY_AUDIO_MAX_WINDOW_MB_ENV`、`audioMaxWindowBytesFromEnv(env)`（正数 MB→字节，非法/空/≤0 → null）；`verifyPolicyFromEnv` 返回值增加 `audioMaxWindowBytes: () => audioMaxWindowBytesFromEnv(env)`。

## 2. 透传与接线（D3）

- [x] 2.1 `verifyRunner.ts`：`VerifyRunnerDeps.audioMaxWindowBytes?: () => number | null`；`createVerifyRunner` 每次调用 `const mw = deps.audioMaxWindowBytes?.() ?? null`，构造 `findAudioOffset` 时仅当 `mw != null` 传 `maxWindowBytes: mw`。
- [x] 2.2 `src/v2/daemonV2.ts`：`DaemonV2Deps.verifyAudioMaxWindowBytes?: () => number | null`；`maybeVerifySweep` 的 `createVerifyRunner` 增 `audioMaxWindowBytes: () => this.deps.verifyAudioMaxWindowBytes?.() ?? null`。
- [x] 2.3 `src/cli/watchWiring.ts`：import/重导出 `VERIFY_AUDIO_MAX_WINDOW_MB_ENV`、`audioMaxWindowBytesFromEnv`；deps 增 `verifyAudioMaxWindowBytes: () => audioMaxWindowBytesFromEnv(process.env)`。验证：`npx tsc --noEmit`。

## 3. 测试

- [x] 3.1 `src/subtitleVerify/audioAlign.test.ts`：常量断言改 192MiB；跳过用例改 16GB/5000s（≈208MB）；新增「估算 168MiB（9.88GB/3824s）不跳过、decode 被调」用例；新增「显式 maxWindowBytes=64MiB 时 136MB 被跳过」用例。验证：`npx vitest run src/subtitleVerify/audioAlign.test.ts` 全过。
- [x] 3.2 `src/subtitleVerify/verifyRunner.test.ts`：既有 budget-skip 用例 fixture 改 8GB/2000s（≈260MB）、断言 `budget 192MB`；新增 ① `VERIFY_AUDIO_MAX_WINDOW_MB=64` → 4GB/2000s(136MB) 被跳过（`budget 64MB`）② 非法值 `abc`/`0`/`-5` → `audioMaxWindowBytesFromEnv` 返回 null、走默认 ③ `verifyPolicyFromEnv` 的 `audioMaxWindowBytes()` 现读 env ④ 默认 192MiB 下 4GB/2000s 不再 `skipped: window`（改为 decode 失败/超时 or 正常路径，断言日志无 skipped）。验证：`npx vitest run src/subtitleVerify/verifyRunner.test.ts` 全过。
- [x] 3.3 本地全量：`npx tsc --noEmit`、`npx vitest run`（对比改前 143 failed Windows 基线；新增/相关测试全绿）。

## 4. 文档

- [x] 4.1 `.env.example` 增 `VERIFY_AUDIO_MAX_WINDOW_MB` 注释与空值行；`docker-compose.yml` environment 增对应 `${VERIFY_AUDIO_MAX_WINDOW_MB:-}`；`README.md` 音频档描述补「默认 192MiB，`VERIFY_AUDIO_MAX_WINDOW_MB` 可调」。

## 5. 校验与归档

- [x] 5.1 `openspec validate audio-window-budget --strict` 通过；`openspec archive audio-window-budget --yes`（delta 合入 `openspec/specs/subtitle-verification/spec.md`）。

## Workflow follow-up

- 提交分支 `feat/audio-window-budget` → PR（`Closes #24`）→ CI 绿 → squash 合 main。
- tag `v0.2.6` + Release → release workflow 构建镜像 → 115 直拉 → `02-deployment.yaml` 只改镜像 tag 0.2.6（不加 env）→ apply → Pod Ready → health OK。
- 线上回归：从 `/cache/scout.db` 删除 1–2 条 4K `unverifiable` 的 `subtitle_verify` 行（如 item 709 The.Expanse.S06E06，估算 168MiB ✅；可加 item 690-702 中任一 128–192MiB 档）→ 等下一轮 verify sweep → 日志应出现 `window@…`（不再 `skipped: window ... > budget`）并按结果写回 aligned/shifted/unverifiable；确认未意外拖慢（超时/止损正常）。记录于 issue #24 评论 + ops README + memory。
