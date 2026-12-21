# Design: 字幕校验-校正闭环（verify-correct-loop）

## Context

见 `proposal.md` 的 Why。当前代码事实（v0.2.2，`src/` 下）：

- `subtitleVerify/audioAlign.ts` 的 `findAudioOffset` 逐窗口解码（每窗 30s 超时、两窗 60s 总预算、窗口字节预算 64MiB 需要 `sizeBytes` + `durationSec`）；首窗失败后会继续 `continue` 尝试第二窗，白烧第二个 30s。返回值只有 `{offsetMs, score, detail}`——detail 是给人看的字符串，调用方无法结构化判断「几个窗口、各自 r 是多少」。
- `subtitleVerify/verifySubtitle.ts` 的 `verifyAndRecord` 把结论落 `subtitle_verify`（`item_id` 主键、`subtitle_hash` 内容哈希）；`needsRecheck` 只在哈希/路径变化、或 `unverifiable` 冷却 7 天后为 true。`VerifyOutcome` 不含音频窗口证据。
- `subtitleVerify/verifySweep.ts` 候选查询只选 `v.item_id IS NULL`（未检过）或 `verdict='unverifiable'` 且超过 7 天冷却的行；已落 `shifted` 的行**不会**被再次选中。单条 verify 包在 90s `withTimeout` 里。
- `v2/daemonV2.ts` 的 `maybeVerifySweep` 手写 verify opts：`skipEmbeddedTier` ← `VERIFY_SKIP_EMBEDDED_TIER`，`findAudioOffset` ← `VERIFY_AUDIO_TIER` + `files.size/duration_sec` 查询；`src/dashboard/server.ts:601-609` 的 `reverify` 却裸调 `verifyAndRecord`，没有任何 opts（#16）。
- env 常量与 `envFlag` 在 `src/cli/watchWiring.ts`；dashboard 若直接 import 该模块会拖入 CLI 依赖。
- `subtitleVerify/shiftTiming.ts`：`shiftSubtitleTiming(path, offsetMs)` 按 `oldMs - offsetMs` 平移（正 offset = 字幕偏晚 = 往前挪）；首次成功写入 `.scout-backup` + `.scout-backup.json`（meta 记录累计平移量），备份已存在时基于原始备份重算，不删除备份。`revertSubtitleTiming(path)` 从备份还原并清零 meta。
- `dashboard/subtitleVerifyApi.ts` 的 `correctSubtitle`/`revertSubtitle` 已有：`locate`（结论+片源）、`isRecordStale`（哈希防换过）、`correct` 的「已有备份 → 409 先撤销」、`reverify` 注入点。

## Goals / Non-Goals

**Goals**

- 一份校验策略实现：daemon 巡检与 dashboard 校正/撤销后重检共用（`skipEmbeddedTier`、音频档、`size/duration` 预算守卫、缺失时长探测写回）。
- 音频档对重码流不再空烧：首窗失败即止损；缺 `duration_sec` 先 ffprobe 现探（15s 硬上限）+ 写回；超 64MiB 预算秒级跳过。
- 高置信 shifted 能自动校正（默认关）：平移 + 备份 + 同策略重检 + 失败兜底 + 幂等。
- 新增/调整测试全部可离线（注入点 mock），不依赖 ffmpeg 与云盘。

**Non-Goals**

- 不处理历史已存在的 8 条 shifted 自动迁移（sweep 候选不选 shifted 行，保持现语义；部署后用手动 `correct` 接口逐条处理并验证写盘）。
- 不改 `subtitle_verify` schema / DTO / API 路径。
- 不做「已绑定识别复核」「人工强制绑定」等 #6 事项。
- 不重做现有 `correctSubtitle` 的 stale/已校正 409 门与 UI。
- 不改回填 pass（`probeNewOrChanged` / 启动回填预算）。

## Decisions

### D1 — 共享校验执行器（`src/subtitleVerify/verifyRunner.ts`）

新增模块，承载：

- env 常量与解析：`VERIFY_SKIP_EMBEDDED_TIER_ENV`、`VERIFY_AUDIO_TIER_ENV`、`VERIFY_AUTO_CORRECT_ENV`、`envFlag`（从 `watchWiring.ts` 移入；watchWiring `export { … } from` 重导出，既有 import 不破）。
- `createVerifyRunner(deps)`：
  - `deps = { db, repo, now?, skipEmbeddedTier: () => boolean, audioTier: () => boolean, log?, probeDuration? }`
  - 返回 `(itemId, videoPath, subtitlePath) => Promise<VerifyOutcome | null>`：
    1. 读 `SELECT size, duration_sec FROM files WHERE path = ?`（异常→null）；
    2. 若 `audioTier()` 为真且 `duration_sec` 缺失/非法、`size` 有效：调 `probeDuration(videoPath)`（默认 `probeDurationSec(p, { timeoutMs: 15_000 })` 外加 **Promise 硬截止 15s**，防 D 态子进程拖穿）；成功则 `UPDATE files SET duration_sec = ?, updated_at = ? WHERE path = ? AND duration_sec IS NULL` 并记日志 `verify audio: probed duration=…s`；
    3. 组装 `VerifySubtitleOpts`：`skipEmbeddedTier: deps.skipEmbeddedTier()`；`audioTier()` 为真时 `findAudioOffset: (vp, spans) => findAudioOffset(vp, spans, { sizeBytes, durationSec, onNote: log })`；
    4. `verifyAndRecord(repo, itemId, videoPath, subtitlePath, now(), opts)`。
  - 任何一层失败（probe、写回）都不阻塞 verify：失败记 log 后按无预算继续（与现状一致）。
- 接线：
  - `daemonV2.maybeVerifySweep`：删掉内联的 `audioOn`/`fileMeta`，改 `const runVerify = createVerifyRunner({ db, repo, skipEmbeddedTier: () => this.deps.verifySkipEmbeddedTier?.() === true, audioTier: () => this.deps.verifyAudioTier?.() === true, log: (m) => this.deps.log(m) })`，`verify: (c) => runVerify(c.itemId, c.videoPath, c.subtitlePath)`。
  - `dashboard/server.ts` 的 `subDeps.reverify` 默认实现：`createVerifyRunner({ db, repo: verifyRepo, skipEmbeddedTier: () => envFlag(env[VERIFY_SKIP_EMBEDDED_TIER_ENV]), audioTier: () => envFlag(env[VERIFY_AUDIO_TIER_ENV]), log: (m) => console.error(m) })`（用 `DashboardOpts.env`，测试可注入）。`subtitleWriteDeps.reverify` 仍可覆盖。
- 备选：把 opts 组装留在两处各自写——否，正是漂移来源（#16 的成因）。

### D2 — 音频窗口结构化证据（不落库）

- `AudioAlignFinding` 增加 `windows: AudioWindowEvidence[]`（`{ startMs, offsetMs, r, prominence }`，只含 `reliable` 窗口；单窗与多窗分支都填，单窗时长度为 1）。
- `VerifyOutcome` 增加可选 `audio?: { windows: AudioWindowEvidence[] }`；`verifySubtitleAlignment` 在音频档返回时带上（aligned/shifted 都带；unverifiable 不带）。`verifyAndRecord` 落库列不变，此字段只在同轮内存中供自动校正判定。
- 备选：解析 `detail` 字符串（`audio 2/2 window(s) agree ...`）——脆弱，detail 是给人看的诊断文案，容易改字面量就静默失效；否。

### D3 — 自动校正执行位置（sweep 的 `onVerified` 后处理，超时之外）

- `verifySweep.ts` 的 `VerifySweepDeps` 增加可选 `onVerified?: (c: VerifyCandidate, outcome: VerifyOutcome) => Promise<void>`。
- 调用点：单条 `verify` 的 `withTimeout(…, itemTimeoutMs)` 成功返回**之后**（`outcome !== null` 时）调用；用独立 `withTimeout(onVerified(...), afterVerifyTimeoutMs ?? 120_000)` 包裹并由 `try/catch` 隔离——后处理超时/抛错只记一行 `verify sweep: item X 后处理失败（隔离）`，不计入 `failed`（初次检测已落库），不阻塞后续条目；下一轮开新条目前的预算检查自然把后处理耗时计入（预算耗尽即停）。
- 备选 A：放在 daemon 的 `verify` 回调里（在 90s 单条超时内）——初次音频档最长 60s，加平移与重检（≤60s + probe 15s）最坏 >90s，会被外层掐断且白烧；否。
- 备选 B：把 `onVerified` 放进 `runVerifySweep` 但不加超时——后处理若挂住会卡整轮，否。
- 注意：**不设「每轮最多自动校正 N 条」的硬上限**。理由：sweep 候选查询不选已落 `shifted` 的行，一轮内超上限而没被自动处理的条目会永远失去机会；预算本身就是天然限速（一条自动校正最多 ~80–120s）。

### D4 — 自动校正门槛（`src/subtitleVerify/autoCorrect.ts`）

`decideAutoCorrect(outcome, opts?)` 纯函数返回 `{ eligible: boolean; reason: string }`：

- `verdict === 'shifted'`；`referenceTier === 'audio'`；
- `offsetMs != null && Math.abs(offsetMs) >= 500`；
- `windows = outcome.audio?.windows ?? []`：
  - `windows.length >= 2`：全部可靠窗口 `max - min <= 300ms` 且 `Math.max(r) >= 0.50` → eligible；
  - `windows.length === 1`：`r >= 0.65 && prominence >= 0.30` → eligible；
  - 其余不 eligible。
- 阈值依据（115 首轮 8 条 shifted 实测）：713 S04E04 −3800（2 窗 −3800/−3900，r 0.46/0.54）→ 0.50 门槛下可自动；702/698/469（2 窗 r 0.65~0.68）可自动；701（单窗 0.658/0.305）可自动；703（单窗 0.621）与 658（2 窗 r 0.499）与 694（offset 400）留给人工。首版 0.60 双窗门槛会把 713 排除——门槛过严，失去最大的样本。常量：`AUTO_CORRECT_MIN_ABS_OFFSET_MS=500`、`AUTO_CORRECT_AGREEMENT_MS=300`、`AUTO_CORRECT_MIN_R_TWO_WINDOWS=0.50`、`AUTO_CORRECT_MIN_R_SINGLE_WINDOW=0.65`、`AUTO_CORRECT_MIN_PROM_SINGLE_WINDOW=0.30`。

### D5 — 自动校正执行器 `autoCorrectShifted(deps, input)`

`deps = { shift, exists, hashSubtitle, verify, now, log, backupSuffix }`（默认真实现，测试注入）：

1. `decideAutoCorrect(outcome)` 不通过 → 返回 `{ applied: false, reason }`（调用方不写日志或 DEBUG 级省略）。
2. `exists(subtitlePath + backupSuffix)` → 已有备份 → 跳过并返回（幂等）。
3. `shift(subtitlePath, offsetMs)`：
   - 失败 → 记录 log `auto-correct: <itemId> shift failed: <detail>`，原文件由 shiftTiming 保证未动，DB 保持 shifted，返回。
   - 成功 → 继续。
4. 重检：`withTimeout(verify(itemId, videoPath, subtitlePath), AUTO_CORRECT_RECHECK_TIMEOUT_MS=120_000)`：
   - 正常返回 outcome2（落库由 verify runner 内的 `verifyAndRecord` 完成）；若 outcome2 仍 `shifted` → 仅记录日志（不二次平移）；返回。
   - 超时/抛错/返回 null：计算平移后文件哈希 `h = await hashSubtitle(subtitlePath)`，`repo.upsertVerifyResult({ itemId, verdict:'unverifiable', offsetMs:null, score:null, referenceTier:null, subtitlePath, subtitleHash:h, checkedAt:now(), detail:'auto-correct applied offset=<offsetMs>ms; recheck failed: <reason>' })`，并记日志。保证行不会停留在旧 hash 的 shifted 上（否则 sweep 不再选、手动 correct 又被 `isRecordStale` 409 卡死）。
   - 为此 deps 需要 `repo`（或注入 `writeFallback: (params) => void`），设计取 `repo`。
5. 日志：成功 `auto-correct: item=<id> offset=<ms>ms -> <verdict>`；字段沿用内部排障口径（不上 UI）。

### D6 — 音频档解码止损

`findAudioOffset` 循环内 `pcm === null` 时：`note('window@…: decode failed/timeout — aborting further windows'); break`（不再 `continue`）。若此前已有可靠窗口（如第二窗失败、首窗有效）仍按既有逻辑（单窗需过 `AUDIO_STRONG_R/PROMINENCE`，多窗需一致）产结论。`decodeAudioWindow` 自身 30s race 不变。

### D7 — 缺失时长探测与写回

见 D1 第 2 步。要点：探测只在 `audioTier` 开启时发生；`probeDuration` 可注入（默认 `probeDurationSec`）；外层 `Promise.race` 硬截止 15s（`execFile` 的 timeout 在 D 态子进程上可能不返回，参照 daemon `withProbeDeadline` 先例）；写回条件 `duration_sec IS NULL`（不覆盖已有值）；写回失败只记日志继续。

### D8 — 配置与默认值

- `VERIFY_AUTO_CORRECT`（默认关：env 未设/坏值→false，失败即关闭昂贵写路径）。
- `VERIFY_SKIP_EMBEDDED_TIER` / `VERIFY_AUDIO_TIER` 语义与默认值不变（默认关）。
- `watchWiring.buildDaemonV2Deps` 增加 `verifyAutoCorrect: () => envFlag(process.env[VERIFY_AUTO_CORRECT_ENV])`；`DaemonV2Deps` 增加 `verifyAutoCorrect?: () => boolean`。
- `daemonV2.maybeVerifySweep`：`const autoOn = this.deps.verifyAutoCorrect?.() === true`；`onVerified: autoOn ? (c, outcome) => this.maybeAutoCorrect(...) : undefined`。

### D9 — 已有 shifted 与部署

- 自动闭环不追溯已落库的 8 条 shifted（候选查询不包含它们）。部署回归用手动 `POST /api/v2/subtitle/correct` 逐条处理：先 `The.Expanse.S04E04`（item 713）验证夸克 WebDAV 写盘/`.scout-backup`/重检，再批量其余 7 条（4 条满足自动门槛的走同一代码路径，3 条人工判断）。
- 验证 #17：挑 2~3 条 4K `unverifiable`（`duration_sec IS NULL` 的与已有 duration 的），把其 `subtitle_verify.checked_at` 调旧（超过 7 天冷却）或删除该行，观察下一轮 sweep：日志出现 `verify audio: probed duration=…`（缺时长的）/ `skipped: window ~…MB > budget 64MB`，单条秒级完成、不出现第二个 30s 解码。
- 开启 `VERIFY_AUTO_CORRECT=1` 观察后续新字幕（或手动重置的待检条目）自动校正日志。

## Risks / Trade-offs

- **[自动校正误判改写用户字幕]** → 门槛基于 115 实测数据（两窗一致 ≤300ms + r ≥ 0.50；单窗 0.65/0.30）；保留 `.scout-backup` 可撤销；默认关，先手动验证再开；`|offset| < 500ms` 不动。
- **[平移成功但重检超时 → 陈旧 shifted 死锁]** → D5 第 4 步兜底写 `unverifiable`（新哈希）+ detail 说明；进程在某一步崩溃的极小窗口保留（手动校正 409 提示可重新校验）。
- **[ffprobe D 态挂起]** → 探测外部 Promise 硬截止 15s；失败按无预算继续，受解码 30s 超时与首窗止损约束。
- **[后处理拖慢 sweep 预算]** → `onVerified` 在单条超时之外但计入下一轮预算检查；预算耗尽即停；单条后处理最多 ~150s 超时（内部重检 120s 硬截止）。一轮可能只处理少量条目，可接受（只有首次检测到 shifted 才触发后处理）。
- **[已有 8 条 shifted 未被自动处理]** → 非目标；部署回归阶段用 API 手动处理并验证；后续新条目由自动闭环覆盖。
- **[写云盘失败/慢]** → `shiftTiming` 原子写（失败原文件不动）；日志隔离；可先手动单条验证写盘可用性。

## Migration Plan

1. 代码 + 测试经 PR 合入 `main`，CI 绿；tag `v0.2.3`，release workflow 构建镜像。
2. 离线导入镜像到 115（本机下载 OCI → tar → rssh put → `k3s ctr images import`），`02-deployment.yaml` 改镜像 tag 并加 `VERIFY_AUTO_CORRECT: "1"`，apply + rollout status。
3. 回归：健康检查 + 手动 correct（713）→ 批量处理其余 shifted → 重置若干 4K unverifiable 触发重检验证止损/探测写回 → 观察 sweep 日志与 `subtitle_verify` 分布。
4. 回滚：镜像回退 v0.2.2 或 `VERIFY_AUTO_CORRECT` 置 0 并重启；已平移的字幕可用既有 revert 还原（备份保留）。

## Review Log

### Round 1 — 规格与行为（2026-12-21）

发现与处理：

1. **自动校正门槛初稿过严**：按「双窗 r ≥ 0.60」初稿，8 条实测里只有 4 条合格，主线样本 `The.Expanse.S04E04`（2 窗 −3800/−3900ms，r 0.46/0.54）被排除。→ 改为「双窗一致（差 ≤300ms）且最高 r ≥ 0.50」；单窗保持 0.65 + prominence 0.30。实测合格 5/8（713、701、702、698、469），3 条留人工（703 单窗 0.621、658 r 0.499、694 offset 400ms）。
2. **「每轮自动校正上限 3 条」会永久丢单**：sweep 候选查询只选未校验/`unverifiable` 冷却到期行，落库 `shifted` 的行不会再被选中，超上限的条目将永远不被自动处理。→ 删除硬上限，靠 sweep 8 分钟预算自然限速（后处理耗时计入预算）。
3. **「两窗一致」不能靠解析 detail 字符串**：detail 是诊断文案，改字面量会静默失效。→ `AudioAlignFinding.windows` 结构化证据（可靠窗口数组）经 `VerifyOutcome.audio` 透传（不落库）。

### Round 2 — 失败模式与超时（2026-12-21）

4. **自动校正若在 90s 单条 verify 超时内会自杀**：初次 audio verify 最长 60s（总预算）+ 平移 + 重检（≤60s + probe 15s）> 90s。→ 放到 `verifySweep` 的 `onVerified`（单条 `withTimeout` 之外），autoCorrect 内部自带 120s 硬超时与异常隔离。
5. **平移成功但重检超时 → 行被卡死**：库中仍是旧 `shifted` + 旧 `subtitle_hash`；sweep 不重选 shifted 行，手动 correct 又被 `isRecordStale` 409 拒绝。→ 重检失败/超时写 `unverifiable` 兜底（`subtitle_hash` = 平移后文件哈希，detail 说明 recheck failed），使记录可被 7 天冷却重检、UI 不再亮红。
6. **ffprobe 的 execFile timeout 对 D 态子进程可能不返回**（audioAlign 已有同类实测记录）。→ 探测外层 `Promise.race` 硬截止 15s，超时按失败降级。
7. **首窗失败即止损是否误伤「首窗噪声、第二窗好」**：接受——生产超时集中在重码流文件（两窗都挂）；首窗成功第二窗失败时仍可按单窗强门槛出结论；且单窗弱证据本来就不自动校正。

### Round 3 — 可测性与部署（2026-12-21）

8. **dashboard 引用 `cli/watchWiring.ts` 会拖入 CLI 依赖**：env 常量与 `envFlag` 移到 `verifyRunner.ts`（或同层模块），`watchWiring.ts` 重导出保持既有 import/测试不变。
9. **已有 8 条 shifted 不在 sweep 候选**：自动闭环不会处理它们。→ 部署回归阶段用 `POST /api/v2/subtitle/correct` 先单条（713）再批量处理并验证写盘/备份/重检；自动闭环用新装字幕或重置冷却的条目验证；任务与 README 写明。
10. **Windows 本地 vitest 有 ~146 条 POSIX 路径相关失败（平台差异）**：回归以新增/相关测试文件 + Linux CI 为准，不把平台差异当回归失败。
