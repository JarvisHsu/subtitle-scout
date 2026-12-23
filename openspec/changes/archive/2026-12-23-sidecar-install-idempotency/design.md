# Design: 装盘幂等与覆盖确认（sidecar-install-idempotency）

## Context

线上事实（115，v0.2.4，2026-12-22–23，item 720 `Project Hail Mary` / `tmdb:687163`）：

| 时间（CST） | 事件 | 来源 |
|---|---|---|
| 12-22 18:53 | scan 新文件 1 行 → 抢跑巡检；`runs` 16 `installed` / 17 `identity` → `tmdb:687163` | pod 日志 / runs |
| 12-22 18:55:14 | 写入 `...PandaQT.zh-Hans.ass`（202,821 B），同时日志 `staging sandbox not removed: .../subtitle-tmdb-687163` | 文件 mtime / pod 日志 |
| 12-22 18:55 | `[subtitle-scheduler] installed 1/1 sidecars for Project Hail Mary（已排下轮复核，等扫描确认 / R24）` | pod 日志 |
| 12-22 19:09:31 | 巡检收尾带外扫描：`入库/更新 0 行`；**此后无 `字幕存在性观察` 日志** | pod 日志 |
| 12-23 18:58 | 常规 12h 巡检再次处理同一影片（`runs` 21 `installed` / 22 `identity`） | runs |
| 12-23 19:00:05 | 再次 `installed 1/1 sidecars`，写 `...PandaQT.zh-Hans.srt`（123,686 B）；`covered_at = 1798023605205`（19:00:05） | 文件 mtime / DB |
| 12-23 19:06 | `subtitle_verify`：`unverifiable`（sibling，`offset 10300ms`，`score 0.775 < 0.85`） | subtitle_verify |

两份字幕：ASS 1726 cues 61.16s→9373.45s（视频 `duration_sec=9397`，合得上）；SRT 1826 cues 71.51s→9073.08s（末 cue 短 324s、开头差 10.3s）。两轮候选均来自 ASSRT `800278`（`result-sets/subtitle:tmdb:687163/`）。

代码事实（本地副本，与线上 v0.2.4 同树）：

- `src/v2/subtitleScheduler.ts:814-831`：`markInstalled` 写 `sub_recheck_streak=0, recheck_after=now+1d, sub_recheck_at=0`（`IMMEDIATE_RECHECK` 哨兵，让 B 档立刻复核）；R24 规定 `covered` 只能由观察写（不写 `sub_status`）。
- `src/v2/subtitleScheduler.ts:65-67`：队列谓词 `needs_subtitle = 1 AND sub_status IS NULL AND (recheck_after IS NULL OR recheck_after <= now)` → `recheck_after` +1d 到点后同一影片会被重新派给字幕 worker。
- `src/v2/daemonV2.ts:1712-1737`：装盘成功后 `report.installed.length > 0` → 逐文件 `observeSubtitle(f.path, observeExists, observeReaddir, observeNow)` 当场观察。
- `src/v2/daemonV2.ts:3071-3177` `observeSubtitle`：
  - readdir 成功时 `found = sidecarLangs.some(l => targetValues.has(l))`（`sidecar.ts` 的 `listSidecarLanguages`；`.ass` 在 `SUBTITLE_EXTS` 内，`zh-Hans` 是已知 tag）——**readdir 一旦返回（即便只是目录缓存）就不再走 stat 降级**；
  - 负结论分支无条件 `UPDATE files SET sub_recheck_at = now + 7d`（`SUB_RECHECK_INTERVAL_MS`，`daemonV2.ts:124`）；`sub_status` 只在原 `covered` 时回退 NULL；
  - `sub_recheck_at === 0` 目前只在装盘（`markInstalled`）与 retarget（`retarget.ts:138`）出现，线上 DB `WHERE sub_recheck_at=0` 为 0 行（查副本实测）。
- `src/agent/findSubtitleWorker.tools.ts:395-530` `makeInstallSubtitleTool`：`finalPath = <videoBase>.<langTag><ext>`；只拦同一路径覆盖（H1 `conflict`），**不检查同语言其它扩展名已存在**；不读视频时长/字幕 cue 时长。
- `src/files/sidecar.ts`：`listSidecarLanguages(videoPath, readdir)`（语言折叠口径 `languageForTag`，`SUBTITLE_EXTS=['.srt','.ass','.ssa','.vtt']`）；`src/files/subtitleInspect.ts` `inspectSubtitle` 给 `cueCount/firstCueMs/lastCueMs`（`.ass/.ssa` 走 `parseAssCues`，其余走 `parseSrtCues`）。
- rclone 挂载参数（`ops/servers/118.24.164.115/subtitle-scout/rclone-quark.service`）：`--vfs-cache-mode full --vfs-write-back 5s --dir-cache-time 30s`。

根因假设（未取得装盘瞬间的覆盖层证据，按「对假设都成立」设计）：

- **假设 A（主）**：12-22 18:55 当场观察的 readdir 拿到的是写前/缓存中的目录清单（rclone `--dir-cache-time 30s`），看不到刚写入的 `.ass` → 负结论 → `sub_recheck_at` 被推到 7 天后 → 19:09 带外扫描 B 档不再含它 → `sub_status` 保持 NULL → 12-23 队列因 `recheck_after` 到点重派，这次（目录里已有 `.ass`，且装了 `.srt`）当场观察命中，19:00:05 写 covered。
- **假设 B（备）**：当场观察未在 12-22 实际看到文件（同 A 的表现）；或 `.ass` 的写入在 FUSE 上瞬间不可见。两种情况里「当场观察给负结论后把 7 天复核写死」都是共同缺陷。

## Goals / Non-Goals

**Goals**

- 装盘后的覆盖确认对目录列表延迟/缓存有确定性兜底：readdir 负结论时用精确路径存在性（`findExternalSidecar` 同判据）复核，命中即写 covered。
- 当场观察的负结论不再让刚装盘的行「失联 7 天」：哨兵（`sub_recheck_at === 0`）负观察只排 5 分钟短周期复核，第二次仍负才按现状推 7 天。
- 同语言 sidecar 已存在时 `install_subtitle` 拒绝装盘（任意合法扩展名、按语言折叠判同语言），不产生第二份同语言字幕。
- 装盘前把「候选末 cue vs 视频 `duration_sec`」作为事实记录并随结果返回/写日志；显著短于片长时 warnings（非阻断）。
- 全部新行为离线可测（注入 fileExists/readdir/now；不依赖 FUSE、ffmpeg）。

**Non-Goals**

- 不改 `subtitle_verify` / 自动校正 / verify sweep 阈值和候选查询。
- 不加 DB 列、不改迁移、不改 API 路径与 DTO。
- 不改队列谓词 `SUBTITLE_QUEUE_WHERE`（`sub_status IS NULL` 的门是 R24 的既有裁决）。
- 不在代码层自动删除线上已存在的重复/错版字幕（720 的手工清理另行确认；本提案只让管道不再制造它们）。
- 不把时长覆盖度做成硬拒门（遵守仓库 north star #2：确定性检查做事实记账，不做「字幕对不对」的守门员）——是否升级为硬门留给后续用线上数据决定。
- 不做 `observeSubtitle` 常规 A/B 档的 stat 兜底（不引入每文件额外 stat）。

## Decisions

### D1 — 当场观察加一次性 `statFallback`（装盘后立即复核）

- `observeSubtitle` 增加尾置可选参数 `opts?: { statFallback?: boolean }`（默认 false，所有既有调用不变）。
- 逻辑：当 `sidecarLangs !== null`（readdir 成功）且 `found === false` 且 `opts.statFallback === true` 时：
  1. `try { hit = findExternalSidecar(videoPath, tagsForLanguage(this.deps.targetLanguage), fileExists) } catch { hit = null }`（同一份判据，非新实现）；
  2. `hit !== null` → `found = true`，并把命中语言并入 `sidecarLangs`（`languageForTag` 是 `findExternalSidecar` 的返回值之一——其 `.language` 字段可直接用）；写 covered 前把 `sidecar_langs` 的 UPDATE 顺延/重写为合并后的集合（避免出现 `covered` 而 `sidecar_langs=[]` 的矛盾列）。
- 仅装盘后当场观察调用点（`daemonV2.ts:1725`）传 `{ statFallback: true }`；扫描 A/B 档不传。
- 成本：只在「刚装盘 + readdir 负结论」时最多 15 tag × 4 ext 次 `fileExists` stat（`existsSync` 精确路径）；装盘成功但 readdir 正命中的路径 0 次额外 stat。
- `fileExists` 抛错按未命中处理（后续走 D2 短周期），不得掀翻当场观察循环（外层的逐文件 try/catch 仍在）。

### D2 — 负观察排期：哨兵（`sub_recheck_at === 0`）排 5 分钟而不是 7 天

- `daemonV2.ts` 负结论分支改为单条原子 UPDATE（避免先读后写竞态，与本仓「一条语句=一个原子写」口径一致）：

  ```sql
  UPDATE files
     SET sub_status = CASE WHEN sub_status = 'covered' THEN NULL ELSE sub_status END,
         sub_recheck_at = CASE WHEN sub_recheck_at = 0 THEN ? ELSE ? END
   WHERE path = ?
  ```
  参数：`now + IMMEDIATE_RECHECK_RETRY_MS`（`5 * 60 * 1000`）、`now + SUB_RECHECK_INTERVAL_MS`（7d）、path。（原两条 UPDATE 合并；语义：只回退 covered，其它停牌态不动，与现状一致；`sub_recheck_at` 不论状态都推进。）
- 为什么 `=== 0` 作为判据：线上 DB 实测 `sub_recheck_at=0` 只有 0 行（瞬时态），写入者只有 `markInstalled`（`IMMEDIATE_RECHECK`）与 `retarget.ts` 的立即复核；两者语义都是「刚变更过、请立刻复核」。普通行都是 `now + 7d` 或过去时刻，不会误命中；新行 upsert 写 `now`（`daemonV2.ts:2368`，`C42` 兜底地板）也不是 0。
- 流程：装盘 → `sub_recheck_at=0` → 当场观察负（且 statFallback 也负）→ 写 `now+5min` → 5 分钟后 B 档（下一次维护拍/带外扫描）再观察：命中写 covered；仍负则（非哨兵）推 7 天 → `recheck_after`（+1d）到期后队列重派（「真没落地」的正常重试）。
- 注意：该 CASE 同时作用于 `retarget` 之后的立即复核行（同样受益：多观察一次再进 7 天）。

### D3 — `install_subtitle` 同语言门

- 在 `makeInstallSubtitleTool` 的 execute 里、计算 `finalPath` 之后、`install()` 之前：
  - 用 `listSidecarLanguages(join(target.outDir, target.videoFilename), readdirSync)` 得目录现有语言集合（复用 `sidecar.ts` 的 `SUBTITLE_EXTS` 与 `languageForTag` 折叠，不新写语言表）；
  - 目标语言 `want = languageForTag(langTag)`；若集合含 `want` → 返回 `{ error: 'refusing to install: target already has a <want> subtitle at <path> — finalize without reinstalling or pick a different language' }`，**不写盘**（错误里带出已存在 sidecar 的实际文件名：由 `readdirSync` 清单 + 同判据挑出，或复用 `listTargetSidecarNames(videoPath, listing, Set([want]))`——它是导出函数，直接给出名字）；
  - readdir 抛错（FUSE 抖动）→ **fail-open**：跳过该门继续安装（不因读不到目录而误拒；H1/路径防护仍在），记一行日志。
- 同路径已存在（`.zh-Hans.srt` 已有再装 `.zh-Hans.srt`）：同语言门会先命中（返回同语言 error 而非 H1 conflict）；拒绝语义一致。实施时更新既有测试断言（`refusing to overwrite existing file`）——需先盘点 `findSubtitleWorker.test.ts` / `findSubtitleWorker.tools.test.ts` 里依赖旧文案的用例，改为断言 error 为拒绝且未写盘（文案任选其一，建议保持 H1 检查在前：先判 exact finalPath `existsSync` → 返回旧 H1 文案，再判同语言门，最大限度不破既有断言）。
- 不同语言（`en.srt` 存在）不阻塞；`und`（无 tag 裸字幕）不阻塞。

### D4 — 装盘时长覆盖度事实（非阻断）

- `InstallSubtitleDeps.targets` 元素增加可选 `durationSec?: number | null`；`findSubtitleWorker.ts` 构造 `makeInstallSubtitleTool` 时从 `task.targets` 透传 `durationSec`（`FindSubtitleTargetFact.durationSec` 已存在，`findSubtitleWorker.ts:278-292` 已用它喂 prompt）。
- execute 里，在成功 `install()` 后（`result.path` 已知）：
  - 用 `inspectSubtitle(stagedPath)`（`src/files/subtitleInspect.ts`，已导出，`.ass/.ssa` 走 `parseAssCues`、其余 `parseSrtCues`；超 16MiB 保护）拿 `cueCount`、`lastCueMs`；
  - `durationSec` 为有效正数且 `lastCueMs != null`：`lastCueSec = lastCueMs/1000`，`shortfallSec = round1(durationSec - lastCueSec)`；
  - `facts = { lastCueSec, durationSec, shortfallSec }`；
  - 阈值：`shortfallSec > Math.max(60, durationSec * 0.02)` → `warnings: ['duration-coverage: subtitle ends at <lastCueSec>s, <shortfallSec>s short of video duration <durationSec>s']`；
  - 写一行 `console.error('[subtitle-install] duration fact ...')`；
  - 返回 `{ path: result.path, facts, ...(warnings ? { warnings } : {}) }`。缺时长或 `cueCount === 0` → 不返回 facts/warnings（或 facts 为 null），不阻断。
- 实测边界：720 的 srt 差 324s（阈 187.9s → warn）；ass 差 23.6s（<60 → 不 warn）；正常字幕不 warn。
- 仍不做硬拒（Non-Goals）。若后续线上再次出现错版落盘，可在此事实基础上把阈值升级为拒装（由那时再提案）。

### D5 — 不改清单

- 不动 `sub_status` 的唯一写方裁决（R24）：written covered 仍只由 `observeSubtitle` 写。
- 不动 `SUBTITLE_QUEUE_WHERE`、`verifySweep`、`verifyRunner`、`autoCorrect`、`decision` 门槛。
- 不动 `markInstalled` 的 `recheck_after = now + 1d`、`sub_recheck_at = 0` 哨兵值（D2 依赖它）。
- 不加 schema/迁移/API/env。

## Risks

| 风险 | 缓解 |
|---|---|
| `statFallback` 在 115 FUSE 上每次 stat 慢（rclone） | 只在「装盘后当场观察 + readdir 负」时触发，装盘条数很少；正常装盘（readdir 命中）0 次额外 stat |
| 5 分钟短周期让「装盘未落地」的行多一轮 B 档 readdir | 只对哨兵值 0 生效一次；第二轮即回 7 天；无热循环 |
| 同语言门误拒合法安装（目录已有同语言旧字幕） | 这正是设计意图（不制造两份同语言字幕）；readdir 失败 fail-open；其它语言不受影响 |
| 既有测试断言旧 H1 文案 | 保留 exact-path H1 检查在前，同语言门在后；实施步骤含测试盘点 |
| 时长阈值对「片尾演职员表不翻译」误报 | 只 warn 不阻断；阈值 max(60s, 2%) 覆盖常见片尾差异 |
| 假设 A 不成立（根因另有其它） | 双保险覆盖「目录延迟/写可见性延迟/观察时机」三类；上线后观察新片装盘日志 `statFallback` / 5min 短周期是否出现即可证实 |

## 评审记录

### 第 1 轮评审（设计初稿 → 修订）

1. **[P1] `sidecar_langs` 与 `covered` 会互相矛盾**：原 D1 只在 found 后写 covered，而 readdir 阶段已经把 `sidecar_langs=[]` 写过 → 出现 `covered` 且 `sidecar_langs=[]` 的脏列。**修订**：statFallback 命中时把命中语言并入 `sidecar_langs` 再写（单条 UPDATE 里一并更新），并注明这是「readdir 陈旧、stat 复核到了新事实」。
2. **[P1] 负观察分支先读后写有竞态**：原设计打算 SELECT 旧 `sub_recheck_at` 再决定写 5min/7d。**修订**：改为单条 SQL `CASE WHEN sub_recheck_at = 0 THEN ... ELSE ... END` 原子写（D2），并合并原来的两条 UPDATE。
3. **[P2] `sub_recheck_at === 0` 是否装盘专属**：查线上 DB 副本 `WHERE sub_recheck_at=0` 为 0 行；grep 写入点只有 `markInstalled`（`IMMEDIATE_RECHECK`）与 `retarget.ts` 的立即复核；新行 upsert 写 `now` 不是 0。**结论**：判据成立；同时作用于 retarget 立即复核（可接受，同语义）。
4. **[P2] 同语言门与既有 H1 冲突的先后**：若 `${base}.${langTag}.${ext}` 已存在，同语言门会先命中、文案换成新 error，可能破既有测试。**修订**：D3 改为保留 exact finalPath 的 H1 检查在前（旧文案不变），同语言门只拦「同语言、不同名（不同扩展名/不同 tag 写法）」的重复安装。
5. **[P2] 何时读目录**：D3 用 `listSidecarLanguages` 读 `outDir` 一次 readdir；`readdirSync` 抛错 fail-open 并写日志（FUSE 抖动误拒比漏拦更糟）。

### 第 2 轮评审（边界与回归）

1. **[P1] 当场观察的负结论在 `statFallback` 后若仍负**：必须仍走 D2 的短周期（5min）而不是 7 天——确认设计时序：`observeSubtitle` 的负分支统一走 CASE；即 `found=false` 后写 5min（哨兵）或 7d（普通）。**已在 D1/D2 互锁，补一句「statFallback 不改变负分支的排期逻辑」**。
2. **[P2] D4 需要新 deps**：`InstallSubtitleDeps.targets` 原来没有 `durationSec`。**修订**：D4 明确加可选字段 + `findSubtitleWorker.ts` 透传（`task.targets[].durationSec` 已存在）；`makeInstallSubtitleTool` 的旧测试夹具（不传 durationSec）不受影响（无 facts/warnings）。
3. **[P2] 时长事实要防解析炸**：`inspectSubtitle` 已做 16MiB 上限与 HTML/乱码保护，但 execute 里仍要 try/catch（事实是增益，不许反噬装盘成功）。**补充**：facts 计算整体 try/catch，异常时不带 facts。
4. **[P2] 阈值边界**：`shortfallSec > max(60, durationSec*0.02)`——720 的 srt：324 > 187.9 → warn；ass：23.6 < 60 → 不 warn；60 秒整不 warn（严格大于）。测试须覆盖 `shortfall=60/61` 与 `2%` 边界。
5. **[P2] 不碰 verify 结论的既有 unverifiable**：720 的 `subtitle_verify` 记录不会因本改动自动更新；线上回归时手动删 `.srt` 后再 `reverify` 才刷新。**记入 tasks 回归项，不在代码里自动改**。

### 第 3 轮评审（收敛确认）

1. **[P2] 是否要加短周期常量与日志**：加 `IMMEDIATE_RECHECK_RETRY_MS = 5 * 60 * 1000`（`daemonV2.ts` 顶部，紧邻 `SUB_RECHECK_INTERVAL_MS`）；负观察走短周期时 `deps.log` 记一行（便于线上验证 `statFallback` 失效时的兜底是否生效）。**已入 tasks**。
2. **[P2] 测试盘点**：`daemonV2.test.ts` 的 `observeSubtitle` 既有用例必须保持通过（默认 opts 不启用 statFallback；负分支 7d 断言对普通行不变）；新增：哨兵 0 → 5min、statFallback 命中 → covered 且 `sidecar_langs` 含命中语言、statFallback 未命中 → 5min。`findSubtitleWorker*.test.ts` 新增同语言门/facts 用例。**已列 tasks**。
3. **[P3] 文档**：README 的装盘/校验小节补一句「同语言 sidecar 已存在时拒装；装盘记录时长覆盖度事实」。
4. **结论**：无阻塞项；范围克制（2 个源码文件 + 2 个测试文件 + 文档），不触碰 verify/队列/DB。可进入实施。

---

**评审状态**：3 轮完成，0 阻塞；待用户确认后按 `tasks.md` 实施。
