# Tasks: verify-correct-loop

## 1. 共享校验执行器与 reverify 接线（#16）

- [x] 1.1 新增 `src/subtitleVerify/verifyRunner.ts`：搬迁 `VERIFY_SKIP_EMBEDDED_TIER_ENV` / `VERIFY_AUDIO_TIER_ENV` / `VERIFY_AUTO_CORRECT_ENV` / `envFlag`；实现 `createVerifyRunner`（读 `files.size/duration_sec`、缺时长的 probe+写回、音频预算守卫、`skipEmbeddedTier`）；`watchWiring.ts` 改为 re-export（既有测试 import 不变）。验证：`npx tsc --noEmit` 通过，`npx vitest run src/cli/watchWiring.test.ts` 通过。
- [x] 1.2 `src/dashboard/server.ts` 的 `subDeps.reverify` 默认实现改用 `createVerifyRunner`（env 来自 `DashboardOpts.env`）；保留 `subtitleWriteDeps.reverify` 覆盖口。验证：新增测试断言默认 reverify 在 `VERIFY_SKIP_EMBEDDED_TIER=1`/`VERIFY_AUDIO_TIER=1` 时向 `verifyAndRecord`/`findAudioOffset` 传了选项（注入点 mock），`tsc` 通过。
- [x] 1.3 `src/v2/daemonV2.ts` 的 `maybeVerifySweep` 改用 `createVerifyRunner`，删除内联 `audioOn`/`fileMeta` 重复实现。验证：`tsc` 通过，既有 sweep/daemon 相关测试通过。
- [x] 1.4 新增 `src/subtitleVerify/verifyRunner.test.ts`：覆盖 ① `skipEmbeddedTier`/音频档开关透传（开与关）；② 预算超限跳过解码（不调用 findAudioOffset decode）；③ 缺 `duration_sec` 时 probe 被调一次、写回 `files.duration_sec`、后续复用不重复 probe；④ probe 失败/超时按无预算降级不阻塞 verify；⑤ 写回只填空值（`AND duration_sec IS NULL`）。验证：`npx vitest run src/subtitleVerify/verifyRunner.test.ts` 全过。

## 2. 音频档止损与结构化证据（#17）

- [x] 2.1 `src/subtitleVerify/audioAlign.ts`：`decode` 返回 null 时 `break`（首窗失败不再试第二窗，第二窗失败保留首窗结论按既有门槛）；`AudioAlignFinding` 增加 `windows: AudioWindowEvidence[]`（可靠窗口 `{startMs, offsetMs, r, prominence}`），单窗/多窗分支填充。验证：`audioAlign.test.ts` 新增「首窗失败只调 1 次 decode」「第二窗失败保留首窗强结论」「windows 证据内容」用例并全过。
- [x] 2.2 `src/subtitleVerify/verifySubtitle.ts`：`VerifyOutcome` 增加可选 `audio?: { windows: AudioWindowEvidence[] }`；音频档返回 aligned/shifted 时带上。验证：`verifySubtitle.test.ts` 断言音频档 outcome 带 `windows`（注入音频 finder 构造成证据），既有用例全过。
- [x] 2.3 `src/subtitleVerify/verifyRunner.ts`：缺时长时用注入的 `probeDuration`（默认 `probeDurationSec` + 15s 硬截止）探测并写回，探测失败降级；`docker-compose.yml` / `.env.example` / `README.md` 增加 `VERIFY_AUTO_CORRECT` 与止损/探测行为说明。验证：`verifyRunner.test.ts` probe 用例覆盖（含硬超时）通过；文档 grep 到 `VERIFY_AUTO_CORRECT`。

## 3. 自动校正闭环（#18）

- [x] 3.1 新增 `src/subtitleVerify/autoCorrect.ts`：`decideAutoCorrect` 门槛函数 + `autoCorrectShifted`（备份存在跳过、shift、120s 硬截止重检、重检失败写 `unverifiable` 兜底、日志）；常量按 design D4。验证：新增 `autoCorrect.test.ts` 覆盖 ① 门槛边界（双窗一致/不一致、r 阈值、单窗 r/prom、offset 400/500、非 audio、非 shifted）② shift 成功→重检 aligned ③ shift 失败保持 shifted ④ 已有备份跳过 ⑤ 重检仍 shifted 不二次平移 ⑥ 重检超时/抛错写 unverifiable 且 hash 为平移后文件；全过。
- [x] 3.2 `src/subtitleVerify/verifySweep.ts`：`VerifySweepDeps` 增加 `onVerified?: (c, outcome) => Promise<void>` 与 `afterVerifyTimeoutMs?: number`；在单条 `withTimeout` 成功且 `outcome !== null` 之后调用（独立超时 + try/catch 隔离，不计 failed）。验证：`verifySweep.test.ts` 新增「onVerified 被调用」「onVerified 抛错/超时不影响 checked/failed 与后续条目」用例并全过。
- [x] 3.3 接线自动校正开关：`DaemonV2Deps` 增加 `verifyAutoCorrect?: () => boolean`；`watchWiring` 传入 `() => envFlag(process.env[VERIFY_AUTO_CORRECT_ENV])`；`maybeVerifySweep` 当开关开启时用 `onVerified` 调 `autoCorrectShifted`（deps：shift=`shiftSubtitleTiming`、exists=`existsSync`、hashSubtitle=`hashSubtitleContent`、verify=shared runner、repo、log）。验证：`watchWiring.test.ts` 增「VERIFY_AUTO_CORRECT 默认关/坏值关/置 1 开」用例通过；`tsc` 通过。
- [x] 3.4 全量本地回归：`npx tsc --noEmit`（后端）、`cd web && npx tsc --noEmit`、`npx vitest run` 后端（比对本机基线 ~146 条 POSIX 路径平台差异，新增/相关测试文件必须全绿）。验证：命令退出码与失败清单记录在 PR 描述里。

## 4. OpenSpec 校验与前端/文档检查

- [x] 4.1 `openspec validate verify-correct-loop --strict` 通过（提案/规格/设计/任务齐全、场景格式合法）。验证：命令退出码 0。
- [x] 4.2 改动文件清单检查：仅 proposal 声明的文件 + openspec 目录；无凭据/密钥入 diff。验证：对照 `gh_commit.py` 文件列表与 `git diff` 等价快照。

## Workflow follow-up

- 归档：`openspec archive verify-correct-loop --yes`（delta specs 合入 `openspec/specs/`）。
- 提交 → PR（Closes #16 #17 #18）→ 等 CI 绿 → 合并 main。
- tag `v0.2.3` + GitHub Release → release workflow 构建镜像。
- 部署 115：离线下载/导入镜像 → `02-deployment.yaml` 改 `0.2.3` + `VERIFY_AUTO_CORRECT: "1"` → rollout → 健康检查。
- 线上回归：手测 `POST /api/v2/subtitle/correct`（The.Expanse.S04E04 −3800ms）验证写盘/`.scout-backup`/重检 aligned；批量处理其余 7 条 shifted；重置 2~3 条 4K `unverifiable` 冷却验证 `probed duration`/`skipped > budget` 与单条耗时；观察新 sweep 与自动校正日志；核对 `subtitle_verify` 分布并留档。
