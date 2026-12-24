# Design: 旧 shifted 记录的自动校正补课（stale-shifted-repair）

## Context

- 线上 115 的 `subtitle_verify` 有 417 行：`aligned` 38、`shifted` 6、`unverifiable` 373。6 条 `shifted` 全是《苍穹浩瀚》4K（12-20 首轮巡检留下的旧结果，`reference_tier = audio`）。
- 自动校正的调用链：巡检 `runVerifySweep` 对每条候选调 `deps.verify(c)` → 得到 outcome → 调 `deps.onVerified(c, outcome)` → daemon 里 `autoCorrectShifted`（门槛 `decideAutoCorrect` → 平移 → 重检落库）。
- 现在的两个卡点：
  1. `selectVerifyCandidatesFromFiles` 只选 `v.item_id IS NULL` 或 `(v.verdict='unverifiable' AND v.checked_at < now-7d)`，`shifted` 行永不入选（注释明确写「shifted 是有信息的结论」）。
  2. 即使入选，`verifyAndRecord` 先问 `repo.needsRecheck(...)`：同路径 + 同哈希的 `shifted` 行返回 false → 直接 `return null` → `runVerifySweep` 计入 `skipped`，不会调 `onVerified`。
- 6 条里按现有门槛（`decideAutoCorrect`）预计 701/702/698（两窗一致、r 0.65~0.67、offset −2700~−2900ms）能自动修；703（r 0.62 < 0.65）、694（offset 400ms < 500ms）、658（r 0.50）不够。

## 目标 / 不做的事

**要做到**

- 自动校正开着时，巡检能把「已判 shifted、audio 档、没评估过自动校正」的旧记录挑出来，强制重新校验一次，拿到最新证据后走既有的自动校正流程。
- 每条旧记录只试一次：把握够的修好；把握不够的记下「已评估」，以后不再反复重检。
- 自动校正关着时，候选与行为完全不变（原有 S-9 测试「shifted 不复活」继续成立）。
- 每次自动校正判定（含门槛不足跳过）都有日志可查。

**不做**

- 不改门槛常量、不改 `unverifiable` 冷却、不加新 env、不引入新的界面/接口。
- 不做「先干跑再决定写不写」的只读校验通道（见 D6 的取舍）。
- 不清理、不重置现有的 6 条记录（系统自己复核并处理）。

## 设计决定

### D1：候选新增「旧 shifted 补课」分支，且只在自动校正开启时生效

- `selectVerifyCandidatesFromFiles(db, limit, resolveSidecar, now, opts?: { repairStaleShifted?: boolean })`：`opts.repairStaleShifted` 缺省 false。
- 为 true 时 WHERE 追加：
  `OR (v.verdict = 'shifted' AND v.reference_tier = 'audio' AND v.auto_correct_attempted_at IS NULL)`；
  SELECT 多取 `v.verdict AS verdict`。
- 选出的行若 `verdict === 'shifted'` → 候选带 `force: true`（`VerifyCandidate.force?: boolean`）。
- `VerifySweepDeps` 加 `repairStaleShifted?: boolean`（缺省 false），`runVerifySweep` 透传给查询。
- `daemonV2.maybeVerifySweep` 传 `repairStaleShifted: autoCorrectOn`。
- 排序沿用 `ORDER BY f.covered_at DESC, f.id`（补课条目都是老数据，排在新装字幕之后；当前队列为空，6 条一轮内轮到）。

**为什么只在自动校正开启时补课**：关着的时候把 shifted 行拿来重检，既白烧音频解码（每条 2 窗几十秒），又可能用一次新测量覆盖掉原来有信息的 shifted 结论而毫无收益。开关关 = 零变化，这是默认安全的底线。

**为什么要求 `reference_tier = 'audio'`**：`decideAutoCorrect` 只接受 audio 档（sibling/embedded 的 shifted 即使重检也永远不满足自动校正），选进来纯属空转。

### D2：强制重检（跳过 needsRecheck 的「哈希没变」跳过）

- `VerifySubtitleOpts` 加可选字段 `force?: boolean`（仅 `verifyAndRecord` 读取；`verifySubtitleAlignment` 忽略它）。
- `verifyAndRecord`：`if (opts?.force !== true && !repo.needsRecheck(...)) return null`。
- `VerifyRunner` 类型加第 4 个可选参数 `opts?: { force?: boolean }`；`createVerifyRunner` 返回的函数在构造 `VerifySubtitleOpts` 时，仅在 `opts?.force` 为真时加入 `force: true`（不 force 时对象形状与现在完全一致，现有 `verifyRunner.test` 的 opts 断言不受影响）。
- `runVerifySweep` 里 `deps.verify(c)` 原样把候选交给调用方；daemon 的 `verify` 包装改成 `runVerify(c.itemId, c.videoPath, c.subtitlePath, { force: c.force === true })`。
- `runVerifySweep` 对 `c.force === true` 的条目先打一行日志：`verify sweep: 复核旧 shifted 结论 item=<id>（自动校正补课）`。

### D3：「已评估」标记用新列 `subtitle_verify.auto_correct_attempted_at`

- 表结构：`subtitle_verify` 新增列 `auto_correct_attempted_at INTEGER`（毫秒时间戳；NULL = 尚未评估过自动校正）。改两处：
  1. `src/v2/db.ts` 顶部终态 schema 的 `CREATE TABLE subtitle_verify` 定义里加该列（新库直接带上）；
  2. `MIGRATIONS` 末尾追加一条条件式迁移（v49）：`sqlite_master` 有 `subtitle_verify` 表 + `PRAGMA table_info` 没有该列 → `ALTER TABLE subtitle_verify ADD COLUMN auto_correct_attempted_at INTEGER`。线上老库（schema_version 45）靠它升级到 46。
- 仓库（`src/v2/subtitleVerifyRepo.ts`）：
  - 新增 `markAutoCorrectAttempted(itemId, at)`：`UPDATE subtitle_verify SET auto_correct_attempted_at = ? WHERE item_id = ? AND verdict = 'shifted'`。
  - `upsertVerifyResult`：INSERT 该列写 `NULL`；`ON CONFLICT ... DO UPDATE` 里把它**清回 NULL**——新写入的结论是一次全新的测量，应该重新有资格被自动校正评估（例如字幕被换掉后重检）。
  - `SubtitleVerifyRow` 加 `auto_correct_attempted_at?: number | null`（`SELECT *` 会带出；现有 `subtitleVerifyRepo.test` 里 `toEqual` 的期望值补上该字段）。
- 标记写入点：`daemonV2.maybeVerifySweep` 的 `onVerified` 包装里，`await autoCorrectShifted(...)` 之后，若 `outcome.verdict === 'shifted'` → `repo.markAutoCorrectAttempted(c.itemId, clock())`。`markAutoCorrectAttempted` 的 SQL 带 `verdict='shifted'` 守卫：校正成功且重检变成 `aligned`/`unverifiable` 时这条 UPDATE 自然 0 行，不留脏标记。

**为什么用表列而不是 meta 键**：这是校验结论行的生命周期属性，候选 SQL 直接 `v.auto_correct_attempted_at IS NULL` 即可判断；meta 是 daemon 全局键值，按 item 塞键会把「一次 SQL 判据」变成拼字符串的 `NOT EXISTS`。

### D4：自动校正跳过时也要有日志

- `autoCorrectShifted` 在 `decideAutoCorrect` 返回 `eligible: false` 时现在静默 `return`；补一行 `deps.log('auto-correct: item=<id> skipped: <reason>')`。这与 spec「每次自动校正尝试 MUST 输出一行日志（含跳过原因）」对齐；否则补课对 3 条把握不够的记录试完在日志里完全看不见。

### D5：所有「已评估」的出口都记账

`onVerified` 的包装在 `autoCorrectShifted` 返回后才打标记，覆盖它的全部返回路径：

| autoCorrect 结果 | 行状态 | 标记 | 下次还会补课吗 |
|---|---|---|---|
| applied（重检 aligned） | aligned | SQL 守卫不写 | 不会（不是 shifted） |
| applied（重检仍 shifted，已有备份跳过平移） | shifted | 写入 | 不会 |
| applied + 重检超时写兜底 unverifiable | unverifiable | 不写 | 不会（走 7 天冷却） |
| 门槛不足 / 已有备份 / 平移失败 | shifted | 写入 | 不会 |

### D6：复核用「强制重检并落库」，不做只读干跑

- 考虑过：先只读算一遍证据，够门槛才落库/平移，不够就不动旧 `shifted` 行。放弃理由：要给 `verifyRunner` 再加一条「算但不写」的路径和一组测试，而现有校验的设计口径是「校验结论是可重算的派生数据，以最新测量为准」。
- 取舍：强制重检会用新结论覆盖旧行。若某条老 shifted 这次量出来变成 `unverifiable`，红标会消失——按现有口径这是「最新测量说判断不了」，并且它会在 7 天冷却后再次重检；不是本机制制造的新语义（`correct`/`revert` 后的重检本来也会这样覆盖）。接受，并写进发布/回归观察项。

### D7：失败不标 → 下轮重试，与既有失败路径一致

- 若强制校验本身超时/抛错（`runVerifySweep` catch 分支），或 `onVerified` 整个超时（150s 上限），标记未写入 → 该条下轮仍是候选、会再试。这与现有「未检条目失败后不落库、下轮重来」是同一种行为；G-17/G-24 的链路级止损仍在兜底。
- 正常情况下 `autoCorrectShifted` 自身的重检有 120s 硬截止（超时写 `unverifiable` 兜底），`onVerified` 150s 的预算足够，不会常态超时。

### D8：文档

- `README.md`「时间轴校验」条目里的自动校正说明补一句大白话：已经判过偏移的旧记录也会在巡检里补一次，「把握够的直接修好，把握不够的试一次就记下来」。
- 仓库内不新增 env / compose 项；`.env.example` 不动。
- ops README、issue 评论与发布说明都用大白话写。

## 风险与取舍

| 风险 | 说明 / 处理 |
|---|---|
| 补课把旧的 shifted 结论覆盖成 unverifiable | D6 的已知取舍；先看线上 6 条的实测结果，若真发生再单独讨论「旧结论保留」策略 |
| 把握不够的 3 条每轮重复烧音频解码 | D3 的标记：每轮只在 `auto_correct_attempted_at IS NULL` 时选一次；`aligned`/`unverifiable`/已标记的 shifted 都不选 |
| 补课挤占新片校验的批次额度 | 补课候选按 `covered_at DESC` 排在后面；当前积压为 0；真有大积压时 20 条/轮 × 15 分钟也会很快消化 |
| 线上 db 从 schema 45 升 46 出问题 | 纯条件式 `ADD COLUMN`，不建新表、不动数据；本地 `db.test` 全链迁移 + 全量 vitest 验证；部署前有 PVC 备份/可回滚旧镜像 |
| 强制重检与 `needsRecheck` 的跳过语义打架 | `force` 只由补课候选（`repairStaleShifted` 开启 + verdict=shifted）带入；其它所有路径不传，对象形状不变 |
| 测试期望硬编码 schema 版本号 45 | 追加迁移后 `db.test.ts` 里 19 处 `'45'` → `'46'`，并补一条新列存在性断言 |

## 评审记录

### 第 1 轮评审（结构 / 根因）

1. **根因是两处，不是一处**：只改候选 SQL 不够——`verifyAndRecord` 的 `needsRecheck` 对同哈希 shifted 返回 false，会 `return null`，`onVerified` 不会被调用。设计里必须有 D2 的「强制重检」，否则改完线上还是 0 条被处理。✅ 已写 D2。
2. **必须防死循环**：703/694/658 不满足自动校正门槛，如果不记账，每轮巡检（15 分钟）都会把它们重新选出来重检，每条烧几十秒解码。必须有一条「每条只评估一次」的持久标记。✅ D3。
3. **标记的清理时机**：字幕被换掉/重新校验会写新结论，这时应该恢复「可被自动校正」资格。把清理放在 `upsertVerifyResult` 的 conflict update 里，比在每个调用点手工清靠谱。✅ D3。
4. **只在自动校正开启时补课**：关着时重检 shifted 行既浪费又可能拿低质量新结论覆盖旧 shifted。补课分支必须由 `autoCorrectOn` 控制，且缺省 false。✅ D1。
5. **限定 audio 档**：`decideAutoCorrect` 只认 audio 档；sibling/embedded 的 shifted 选进来永远不满足门槛，只是白烧。✅ D1。

### 第 2 轮评审（边界 / 幂等 / 失败路径）

1. **补偿标记的写点选在 `onVerified` 包装层**：放在 `autoCorrectShifted` 内部要改它的依赖类型（`Pick<SubtitleVerifyRepo, 'upsertVerifyResult'>`），牵动 20 条既有用例的桩；放 daemon 包装层一处即可覆盖所有返回路径。✅ D3/D5。
2. **校正成功后的标记写入会不会覆盖到新行**：`markAutoCorrectAttempted` 带 `AND verdict = 'shifted'`，重检变成 aligned/unverifiable 时 UPDATE 0 行。✅ D3/D5。
3. **强制校验超时/抛错时标记不写 → 会反复重试？** 是；与既有「失败不落库、下轮重来」同一形状，且已由 G-17/G-24 链路级止损兜底。正常路径下 autoCorrect 自带 120s 重检截止，far 小于 150s 后处理预算，不会常态超时。✅ D7。
4. **现有测试冲突**：
   - `verifySweep.test.ts` 「aligned / shifted 即使很旧也不复活」用默认参数调用，补课分支默认关，保持绿；新增补课用例单独测 `{ repairStaleShifted: true }`。
   - `subtitleVerifyRepo.test.ts` 的 `toEqual` 期望值要补 `auto_correct_attempted_at: null`。
   - `db.test.ts` 19 处 `'45'` → `'46'`。
   - `verifyRunner.test.ts` 现有 opts 断言不受影响（不 force 时不加键）。
5. **`force` 字段别漏进对齐算法**：`VerifySubtitleOpts.force` 只有 `verifyAndRecord` 读；`verifySubtitleAlignment` 的 opts 解构不读它，无副作用。测试里确认不 force 时 opts 对象没有 `force` 键。✅ D2。

### 第 3 轮评审（验证 / 文档 / 上线 / 回滚）

1. **强制重检会覆盖旧结论**（D6）：已确认接受并列入线上回归观察项；若 6 条里有变 unverifiable 的，如实记录、不掩盖。
2. **线上回归怎么验收**：部署 v0.2.8 后，≤15 分钟第一轮巡检应出现 6 条 `复核旧 shifted 结论` 日志与对应 `auto-correct` 日志；随后查库：701/702/698 行应变为 aligned（或至少离开 shifted），目录里出现 `.scout-backup`；703/694/658 仍为 shifted 且 `auto_correct_attempted_at` 非空；下一轮巡检不再出现这 6 条的复核日志。
3. **日志可诊断**：补课一行、门槛不足跳过一行（D4）、应用/失败一行（既有），三类都能 grep 到条目 id。✅
4. **文档同步**：README（大白话）、ops README（版本/现状/回归结果）、issue #28 评论、memory 日志。✅ D8。
5. **回滚**：数据库只多一列（旧镜像读 `SELECT *` 不受影响、`upsertVerifyResult` 不写该列也可运行）；回滚镜像即可，不需要回滚 schema。
