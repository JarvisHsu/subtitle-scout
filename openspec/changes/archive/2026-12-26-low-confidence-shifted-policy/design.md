# 设计：低置信 shifted 收口（#44 / C5）

## 改动点

1. `src/subtitleVerify/autoCorrect.ts`
   - 门槛对齐：`AUTO_CORRECT_MIN_ABS_OFFSET_MS` 500→**300**（= verify `SIGNIFICANT_OFFSET_MS`）；`AUTO_CORRECT_AGREEMENT_MS` 300→**500**（共识平均后残差 ≤250ms < 300ms）；`AUTO_CORRECT_MIN_R_TWO_WINDOWS` 0.50→**0.45**（= audioAlign `AUDIO_MIN_R`）；`AUTO_CORRECT_MIN_R_SINGLE_WINDOW` 0.65→**0.55**、`AUTO_CORRECT_MIN_PROM_SINGLE_WINDOW` 0.30→**0.15**（= audioAlign 单窗强证据门）。
   - `autoCorrectShifted`：`decision.eligible === false` 且 `outcome.verdict === 'shifted' && outcome.referenceTier === 'audio'` 时，不碰文件，调用 `repo.upsertVerifyResult` 写 `unverifiable`：
     `detail: "low-confidence shifted (auto-correct skipped: <reason>); <原 detail>"`，`subtitleHash` 用 `outcome.subtitleHash`（null 时 `hashSubtitle` 补齐），`referenceTier: 'audio'`，`offsetMs/score: null`，`checkedAt: now`；日志 `auto-correct: item=… downgraded to unverifiable: <reason>`。该写入会把 `auto_correct_attempted_at` 清回 NULL（repo upsert 约定），但 verdict 已非 shifted，补课谓词不会重选；之后走 unverifiable 7 天冷却。
   - 非 audio（sibling/embedded）与 backup 已存在/平移失败路径不变。

2. `src/v2/db.ts` 迁移 v51（schema 47→48）
   - `UPDATE subtitle_verify SET auto_correct_attempted_at = NULL WHERE verdict='shifted' AND auto_correct_attempted_at IS NOT NULL`。
   - 目的：旧策略下 694/658 已被评估且打标记，不改门槛后重选不到；升级自动清一次标记，让巡检补课重测并自动修正/降级，**无需人工改库/触发**。

3. 测试
   - `src/subtitleVerify/autoCorrect.test.ts`：更新门槛常量与边界（300ms 边界、700? 等）、新增 694（+400ms）eligible、658（4.6/4.2s，r .50/.49）eligible、两窗差 600ms ineligible、单窗 0.50/0.20 ineligible、单窗 prom 0.10 ineligible、非 audio 不动；新增 autoCorrectShifted 低置信降级用例（断言 upsert unverifiable、detail、日志、不调 shift/verify）。
   - `src/v2/db.test.ts`：schema '47'→'48'、MIGRATIONS.length 48。

4. 文档
   - `docs/PRODUCT.md` C5 行补明策略；`docs/capability-matrix.md` C5 行上线后更新读数与 🟢。

## 评审记录（3 轮）

**第 1 轮**
- 问题：只降 auto-correct 门槛是否太激进（0.45/0.55 与检测门槛相同）？→ 检测侧 audioAlign 已经用可靠门（0.45+0.10）和单窗强门（0.55+0.15）过滤，能产出 finding 并判 shifted 的就是通过这些门的；自动校正再设更高门槛只会产生「红标可校正但机器永不修」的灰区（694/658 就是实例）。两窗差 500ms 上限保证平均残差 ≤250ms < 300ms 显著门，重检会落 aligned 而非再红。
- 问题：两窗差 501~600ms 时 audioAlign 仍会给 finding，自动校正拒绝后怎么办？→ 新增降级：自动改写记录为 unverifiable（如实「判断不了」），进入 7 天冷却自动重检——不再永久挂红。
- 问题：旧记录已打 auto_correct_attempted_at 不会被补课 → 加迁移 v51 清一次标记（自动、幂等、无人工）。

**第 2 轮**
- 问题：降级 upsert 写 unverifiable 后，daemon onVerified 的 `markAutoCorrectAttempted` 会不会把它标回 shifted？→ 该 SQL 带 `WHERE verdict='shifted'` 守卫，降级后 0 行；且新写入会把标记清 NULL，不影响 7 天冷却逻辑。
- 问题：降级记录 detail 会不会丢原始信息？→ detail 前缀 `low-confidence shifted (auto-correct skipped: <reason>);` + 原 outcome.detail（含两窗数字），可复核。
- 问题：subtitleHash 为 null 的旧 outcome 怎么办？→ 降级前若 null 调 `hashSubtitle` 补齐；失败保留 null（repo needsRecheck 会视为需重检，符合诚实口径）。
- 问题：非 audio 档 low-confidence 要不要一起降级？→ 不降。自动校正只针对 audio；sibling/embedded 判据不同、可能人工核，保持既有「不动」行为，避免误伤。

**第 3 轮**
- 问题：迁移在旧库/新库是否安全？→ 只 `UPDATE subtitle_verify` 且先查 sqlite_master 里表存在；fresh DB 表存在 0 行无害；条件式数据重置，幂等（第二次已 NULL 不动）。
- 问题：会不会降级后每 7 天重检又变 shifted 又降级造成循环？→ 是周期复检（7 天一次），不是热循环；每次只一条 verify + 一次 upsert，成本已知；若后续证据变好会重新走自动校正/对齐，符合「定期自动复检升级证据」。
- 问题：文档口径 → PRODUCT C5 改写；matrix C5 上线后更新并挂 #44 关闭；spec 用 MODIFIED 更新旧门槛要求 + 新增降级要求。

## 风险与边界

- 放宽门槛后 694（+400ms）会被自动平移；0.4s 在 verify 阈值之上（≥300ms），与其判 shifted 一致。
- 658 两窗差 400ms 用 4400ms 平均校正，残差 ≤200ms，重检期望 aligned；若重检仍 shifted（残差/噪声），已有 backup 保护不二次平移。
- 降级为 unverifiable 后 UI 显示「判断不了」（绿），不是「需处理」红标——按既有「只有绿/红，不设黄」铁律与「判断不了是合法终点」口径，7 天后自动重检。
