# 设计：unverifiable 记原因 + 7 天冷却复检有界收口（#52 / C5）

## 改动点

### 1. 音频兜底失败原因结构化（`src/subtitleVerify/audioAlign.ts`）

- 新增 `export type AudioAlignFailureReason = 'audio_no_window' | 'audio_budget' | 'audio_decode' | 'audio_total_budget' | 'audio_weak'`。
- `FindAudioOffsetOpts` 加可选回调 `onFailure?: (reason: AudioAlignFailureReason) => void`（不改返回值，既有调用/测试零改动）。
- `findAudioOffset` 每条 `return null` 之前调 `fail(reason)`：
  - `pickDialogueWindows` 为空 → `audio_no_window`；
  - 单窗字节预算超限（`estWindowBytes > maxWindowBytes`）→ `audio_budget`（现有 note `skipped: window ~NMB > budget MMB` 保留）；
  - 循环里 `Date.now() - startedAt > totalBudgetMs` 提前停且没有可靠窗 → `audio_total_budget`；decode 返回 null 提前停且没有可靠窗 → `audio_decode`；
  - 循环结束 `reliable.length === 0` 且无上述标记 → `audio_weak`；单可靠窗不过强门 → `audio_weak`；多可靠窗偏移不一致 → `audio_weak`（维持"不猜"）。

### 2. `VerifyOutcome.reason` 与 detail（`src/subtitleVerify/verifySubtitle.ts`）

- 新增 `export type UnverifiableReason = 'no_cues' | 'low_score' | 'different_cut' | 'audio_budget' | 'audio_no_window' | 'audio_weak' | 'audio_decode' | 'audio_total_budget' | 'audio_error' | 'no_reference' | 'low_confidence_shifted' | 'recheck_failed'`。
- `VerifyOutcome` 加 `reason?: UnverifiableReason | null`（仅 unverifiable 带；aligned/shifted 不出现）。
- `unverifiable(detail, hash, tier = null, reason: UnverifiableReason | null = null)` 统一构造口写 reason。
- `VerifySubtitleOpts.findAudioOffset` 签名扩为 `(videoPath, ours, onFailure?: (reason: AudioAlignFailureReason, detail?: string) => void) => Promise<AudioAlignFinding | null>`（既有 2 参注入实现仍兼容）。
- `verifySubtitleAlignment` 各判不了分支的原因：
  - 字幕 0 cue → `no_cues`；
  - `reference === null` 且未注入 `findAudioOffset` → `no_reference`，detail 保持 `no reference source`；
  - `reference === null` 且音频档返回 null：若回调给了 `(reason, detail)` → `reason` 为 audio_*，detail = `no reference source; audio: ${detail ?? reason}`、`referenceTier = 'audio'`；未给原因（含抛错被 catch）→ `audio_error`，detail 保持 `no reference source`；
  - 有参考源但 `score < CONFIDENT_THRESHOLD` → `low_score`；`score ≥ CONFIDENT` 但偏移显著且 `< SHIFT_CONFIDENT_THRESHOLD` → `different_cut`。
- `verifyAndRecord` 落库带上 `reason: outcome.reason ?? null`。

### 3. 复检策略与持久层（`src/subtitleVerify/verifySweep.ts` + `src/v2/subtitleVerifyRepo.ts`）

- `verifySweep.ts`（策略正本，repo 已从它 import 冷却常量）：
  - `UNVERIFIABLE_TERMINAL_REASONS = new Set(['no_cues','low_score','different_cut','audio_budget','audio_no_window','audio_weak','audio_decode','low_confidence_shifted'])`；
  - `VERIFY_UNVERIFIABLE_MAX_RECHECKS = 2`（环境型原因允许的自动复检次数上限）；
  - `nextUnverifiableRecheckAt({ reason, streak, checkedAt })`：确定性原因 → `null`；`streak > VERIFY_UNVERIFIABLE_MAX_RECHECKS` → `null`；否则 `checkedAt + VERIFY_RECHECK_UNVERIFIABLE_MS`。
  - `selectVerifyCandidatesFromFiles`：unverifiable 子句由 `v.checked_at < ?`（now-7d）改为 `v.recheck_at IS NOT NULL AND v.recheck_at <= ?`（传 `now`）。终态（recheck_at NULL）永不入选。
  - 新增 `reopenBudgetTerminalIfChanged(db, currentBudgetBytes, now, metaKey?)`（纯 SQL + meta）：读取 meta `verify_audio_budget_bytes`；缺失则写入当前值返回 0（新部署不额外制造重排队）；与当前值不同则 `UPDATE subtitle_verify SET recheck_at = ?, unverifiable_streak = 1 WHERE verdict='unverifiable' AND reason='audio_budget' AND recheck_at IS NULL` 并更新 meta，返回重开条数（调用方记一行日志）。
- `subtitleVerifyRepo.ts`：
  - 行类型加 `reason? / unverifiable_streak? / recheck_at?`；`UpsertVerifyParams` 加 `reason?: UnverifiableReason | null`。
  - `upsertVerifyResult`：写前读旧行算 `streak`：仅当旧行同为 unverifiable 且 `subtitle_path`、非空 `subtitle_hash` 都相同才累加（`prev.unverifiable_streak + 1`），否则从 1 重新计；`recheck_at = nextUnverifiableRecheckAt(...)`；verdict 非 unverifiable 时 `reason=NULL, unverifiable_streak=0, recheck_at=NULL`。INSERT/ON CONFLICT 全列覆盖。
  - `needsRecheck`：unverifiable 行按 `recheck_at` 判定（`now >= recheck_at` 才到期；`recheck_at === null` 终态 → false；旧行字段缺失时回落 `now - checked_at >= 7d` 兼容）。路径变化/哈希变化/哈希缺失的既有判据仍优先，**不因终态而屏蔽字幕换过的重检**。
  - `deleteForItem` 不变。

### 4. 迁移 v52（`src/v2/db.ts`，schema 48→49）

```
ALTER TABLE subtitle_verify ADD COLUMN reason TEXT;
ALTER TABLE subtitle_verify ADD COLUMN unverifiable_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subtitle_verify ADD COLUMN recheck_at INTEGER;
UPDATE subtitle_verify
   SET unverifiable_streak = 2, recheck_at = checked_at + 604800000
 WHERE verdict = 'unverifiable' AND reason IS NULL AND recheck_at IS NULL AND unverifiable_streak = 0;
```
- 条件式判表存在 + 逐列判存在（同 v49/v50 口径；fresh install 走完整链，v28 建表后 v52 补列；终态注释块与 v28 CREATE TABLE 同步写全列）。
- 存量 unverifiable 行（含 `low_confidence_shifted` 的旧降级行——它们 reason 为空，统一按环境型处理：再复检一次后按真实原因收口，最多再 1 次）。

### 5. 接线（`src/subtitleVerify/verifyRunner.ts` / `src/v2/daemonV2.ts` / `src/subtitleVerify/autoCorrect.ts`）

- `verifyRunner`：`findAudioOffset` 闭包捕获最近一条 `onNote`，`onFailure(reason)` → `onFailure(reason, lastNote ?? undefined)`；日志仍照旧打 `verify audio: <note>`。
- `daemonV2.maybeVerifySweep`：在 `runVerifySweep` 之前，当音频档开启时调 `reopenBudgetTerminalIfChanged(db, effectiveBudget, now)`（`effectiveBudget = deps.verifyAudioMaxWindowBytes?.() ?? AUDIO_MAX_WINDOW_BYTES`），返回 >0 时记日志 `verify sweep: 音频窗口预算变化（X MB → Y MB），重开 N 条预算终态`。
- `autoCorrectShifted`（`autoCorrect.ts`）：低置信降级 upsert 带 `reason: 'low_confidence_shifted'`（详情不变）；平移成功但重检失败兜底 upsert 带 `reason: 'recheck_failed'`（环境型，7 天后由巡检自动重试）。

### 6. 审计脚本（`ops/servers/118.24.164.115/subtitle-scout/capability-audit.py`）

- 节点脚本补读：`select verdict, coalesce(reason,'(none)') reason, count(*) c, sum(case when recheck_at is null then 1 else 0 end) terminal from subtitle_verify group by 1,2`；`unvPending`（recheck_at 非空）、`unvDue`（recheck_at <= now）、`unvTerminal`（recheck_at 为空）、`unvByReason`。
- 报告：核心读数里「判断不了去向」= 终态 N（按原因）/ 待复检 M（已到期 D）；新增「四、时间轴」下 unverifiable 原因分布表（原因、终态、待复检）。
- 告警：删掉 `INFO C5 判断不了已过 7 天冷却待重检`（旧口径）；改为 `YELLOW C5 判断不了到期未复检 N 条`（仅 `unvDue > 0`）与 `INFO C5 判断不了已收口（终态）N 条：预算不够 a、音频证据不足 b、…`（终态 > 0 时）。旧 schema（无 reason 列）读不到列时回退旧键，避免升级窗口脚本炸掉。

### 7. 文档

- `docs/PRODUCT.md`：C5 边界补「判不了要写原因、终态要收口」；超预算 141 条口径。
- `docs/capability-matrix.md`：最新读数、C5 行（#52 → v0.2.16）、说明 141 条处置。
- ops `README.md`：v0.2.16 小节 + 已知坑。
- `docs/manual.md` / `.env.example` 如有冷却/超时描述需同步（检查后一并改）。

## 测试

- `audioAlign.test.ts`：预算跳过 → `onFailure('audio_budget')`；无对话窗 → `audio_no_window`；decode 超时且无可靠窗 → `audio_decode`；相关不足 → `audio_weak`；总预算耗尽 → `audio_total_budget`；有 finding 不回调。
- `verifySubtitle.test.ts`：无音频档 null 已存在；补 reason 断言（no_reference / no_cues / low_score / different_cut）；音频失败带 reason+note → detail 含 `audio: ...`、tier audio；回调缺失/抛错 → `audio_error`。
- `verifyRunner.test.ts`：onFailure + onNote 透传（预算跳过 → reason=audio_budget 且 detail 含 `budget 192MB`）。
- `subtitleVerifyRepo.test.ts`：更新行形状；策略用例：`audio_budget` 终态（recheck_at null）；`no_reference` → checkedAt+7d；同文件连续 unverifiable streak 累加到 3 后终态；换字幕/哈希变化重置 streak 并重新排期；aligned/shifted 清空 reason/recheck_at；`needsRecheck` 按 recheck_at（到期 true / 未到期 false / 终态 false / 哈希变化仍 true）。
- `verifySweep.test.ts`：候选查询按 recheck_at（到期入选、未到期不选、终态不选、旧 seed 兼容）；`reopenBudgetTerminalIfChanged`（缺 key 只写入、未变不动、变化重开 audio_budget 终态）。
- `autoCorrect.test.ts`：降级 upsert 带 reason、兜底 upsert 带 `recheck_failed`。
- `db.test.ts`：schema '49'、列形状含三新列、v52 迁移（v51 形状老库 → 升级后存量 unverifiable 回填 streak=2/recheck_at=checked_at+7d，aligned 不动）。
- `daemonV2.test.ts`：预算变化触发的重开（或复用纯函数测试，避免重型 daemon 测试）。

## 评审记录（3 轮）

**第 1 轮**

- 问题：把 `audio_decode`/`audio_weak` 也判终态，会不会把"偶发慢盘/瞬时抖动"钉死？→ 音频档只有把整窗解出来才可能变结论；解码超时由 30s 单窗上限触发，对同一文件在 115 上稳定复现（4K 重码流 >30s）；一次解不出来时再给它 7 天也不会变好。且终态不是永久封死：字幕文件路径/哈希变了 `needsRecheck` 会重新开案。接受。
- 问题：纯 `no_reference`（没开音频档）复检没有上限会继续 7 天滚动？→ 已设 `VERIFY_UNVERIFIABLE_MAX_RECHECKS = 2`，streak 连续（同一字幕文件）累加，3 次后终态；换字幕重置。
- 问题：终态行以后字幕被换掉（同名覆盖）能不能重检？→ 能：`needsRecheck` 的路径/哈希判据先于 `recheck_at`；候选查询无法在 SQL 里比哈希，所以换字幕的终态行需由显式重检通道（dashboard 校正/重检）或 needsRecheck 调用方触发——巡检本身不会为终态行读盘算哈希（避免每轮 295 次字幕文件读）。边界写进 spec。

**第 2 轮**

- 问题：`findAudioOffset` 签名加第三参会不会破坏既有注入实现与测试？→ 函数参数兼容（少参与多参可赋值）；返回值不变，仅新增可选回调；所有既有测试无需改动即可跑。新增 runner 需把 `onFailure` 闭包转成 `(reason, detail)`；`detail` 取最近一条 `onNote`（预算/解码失败路径都是先 note 后 fail）。
- 问题：`verifySubtitleAlignment` 里音频档抛错 catch 后只标 `audio_error`，和"未尝试"的 `no_reference` 区分是否够？→ 够：`audio_error` 属环境型（会复检，streak 上限），`no_reference` 亦然但含义不同；审计按原因分组可分辨。
- 问题：迁移把旧 `low_confidence_shifted` 行也按环境型排一次复检，会不会又产生一轮降级循环？→ 旧行 reason 为空、streak=2、recheck_at=checked_at+7d，到期复检一次：若音频仍判低置信 shifted → 降级写 `reason='low_confidence_shifted'`（streak 此时 3）→ 终态；不再循环。可接受且只发生一次。
- 问题：审计脚本读新列在部署过渡期（旧镜像）会不会报错？→ 节点脚本用 `PRAGMA table_info` 探测列存在性，旧库无 reason 列时走旧口径；脚本与部署顺序无关。

**第 3 轮**

- 问题：`verify_audio_budget_bytes` meta 在首次部署 v0.2.16 写入当前值，之后用户改预算 env 重启才会触发重开——如果用户改的预算比原来小（收紧），也会重开一次 audio_budget 终态行并再判一遍（仍超 → 终态），多花一轮音频解码但结果正确；如果预算改大，超预算行会被真正解码验证。可接受。
- 问题：`upsertVerifyResult` 先读后写不是事务，会不会并发写坏 streak？→ 本进程单写（better-sqlite3 同步），子查询在同一 connection 顺序执行；其他写者（dashboard）共享同一连接/单实例。既有 upsert 同样无显式事务。
- 问题：alert 文案变更会让 automation 把旧 alert 当消失、新 alert 当 `[NEW]` 报一次？→ 一次性过渡可接受；新告警只在真有到期未复检时出现，正常铺开后应为 none/终态 INFO。
- 问题：`docs/PRODUCT.md` 的「判断不了是合法终点」与新终态 policy 是否冲突？→ 不冲突：终态是"合法终点"的落实（写清原因、停止无效复检），不是把判不了当问题。

## 风险与边界

- 115 存量 367 条 unverifiable 升级后会被逐条复检一次（20 条/轮、8 分钟/轮、15 分钟间隔，最坏每条约 30~60s → 约 6~10 小时铺完）；只读片源做音频解码，与当前每 7 天一轮的行为同量级，只是这一轮之后不再重复。
- 若音频档关闭（verdict 全为 no_reference），最多再等 2×7 天收口为终态；期间巡检成本只有字幕文件哈希+读 cue。
- 终态不是"删行"：行保留 verdict=unverifiable、reason、detail，可复核、可被预算变化/字幕变化重新打开。
