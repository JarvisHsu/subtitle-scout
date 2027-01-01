# 提案：unverifiable 记原因 + 7 天冷却复检有界收口（C5 / #52）

## 背景

- 2026-12-28 10:00 审计（`ops/.../audits/2026-12-28-1000.md`）：校验 435 条 = aligned 68 / shifted 0 / **unverifiable 367**；判断不了年龄 ≥7 天 12 条（item 157/158/161–169/441，`detail` 全是 `no reference source`）。
- 367 条里有 **295 条 `detail` 只有一句 `no reference source`**：音频档其实尝试过了，但失败原因（单窗字节超预算 / 无对话密集窗 / 相关不足 / 解码超时）只进了日志，没进 DB/detail → 审计分不清「没有参考源」和「预算/解码挡住」，也分不清「终态」与「白复检」。
- 7 天冷却对**所有** unverifiable 一视同仁：同一预算、同一解码路径下再跑一次必然得到同一结论 → 每 7 天白烧一次（≥7 天计数滚动出现）。其中 425 个 covered 文件里约 **141 个**单窗估算 >192MiB（115 上 260MiB 窗实测 ~25s，贴近 30s 单窗超时），音频兜底对这批片子是当前预算下的一次性无解。

## 想怎么改

1. **判不了必须写清原因**（`subtitle_verify.reason` 机器码 + detail 人话）：
   - 参考源/字幕侧：`no_cues`、`low_score`、`different_cut`、`no_reference`；
   - 音频兜底侧（`findAudioOffset` 结构化回调，不再靠解析日志）：`audio_budget`、`audio_no_window`、`audio_weak`、`audio_decode`、`audio_total_budget`、`audio_error`；
   - 自动校正侧：`low_confidence_shifted`、`recheck_failed`。
   - 音频档尝试失败时 detail 写成 `no reference source; audio: <原因说明>`（如 `skipped: window ~230MB > budget 192MB`），与纯「没试音频档」的 `no reference source` 明确区分；`referenceTier` 记 `audio`。UI 仍只有绿/红两色、`verdict` 仍是三值不变。
2. **复检有界并收口**（每行新列 `recheck_at`，NULL = 终态）：
   - 确定性原因（同一字幕、同一环境再跑必得同结论）：`no_cues`、`low_score`、`different_cut`、`audio_budget`、`audio_no_window`、`audio_weak`、`audio_decode`、`low_confidence_shifted` → 写入即终态，不再自动复检。
   - 环境可能变化的原因：`no_reference`、`audio_total_budget`、`audio_error`、`recheck_failed`、未知 → 7 天后复检，**最多 2 次**；仍判不了 → 终态。
   - 巡检候选只选 `verdict='unverifiable' AND recheck_at IS NOT NULL AND recheck_at <= now`；终态不再被周期巡检选中（字幕文件路径/哈希变了仍由 `needsRecheck` 既有判据重新开案）。
3. **部署预算调大时自动重开预算终态**：daemon 维护拍发现当前生效的音频窗口预算与上次记录（meta `verify_audio_budget_bytes`）不同，就把 `reason='audio_budget'` 的终态行重新排期一次（`recheck_at = now`），让新预算自动生效，不需要人工改库。预算没变时不做任何事。
4. **迁移 v52（schema 48→49）**：`subtitle_verify` 加 `reason TEXT`、`unverifiable_streak INTEGER NOT NULL DEFAULT 0`、`recheck_at INTEGER`；存量 unverifiable 行回填 `recheck_at = checked_at + 7 天`、`unverifiable_streak = 2`，升级后逐条做一次收口复检（按原因落到终态，或环境型最多再复检 1 次）。
5. **审计可读**：`capability-audit.py` 增加 unverifiable 按原因 × 终态/待复检分布；旧的「≥7 天冷却待重检」告警只在**可复检且到期未复检**时出现；终态条数作为 INFO。
6. **文档**：`docs/PRODUCT.md` 补「判不了要写原因、终态要收口」口径与 141 条超预算片子的处置；`docs/capability-matrix.md` C5 行更新读数/状态；ops README 记录 v0.2.16。

## 不做（明确边界）

- 不做「冷却到期自动升到更宽预算」：115 实测 260MiB 窗 ~25s（距 30s 单窗超时/60s 总预算很近），>192MiB 的 141 个文件在单条 90s 上限内不可行；产品答案是「判不了，原因是预算不够，终态」。预算本身仍可用 `VERIFY_AUDIO_MAX_WINDOW_MB` 调整，调整后由第 3 条自动重开。
- 不改 `verdict` 三值、不改 UI 配色、不改 audioAlign 的检测门槛/超时/止损、不改单轮条数与墙钟预算、不改自动校正门槛。
- 不重新设计参考源①层（内嵌轨）预算。

## 验收（对齐 issue #52 DoD）

1. 策略写进 `openspec/specs/subtitle-verification`、`openspec/specs/subtitle-auto-correct` 与 `docs/PRODUCT.md`。
2. 单测覆盖：预算跳过 → 冷却到期 → 二轮不再犯同样错/收口终态的各分支（原因码、策略、候选查询、needsRecheck、迁移、审计口径）。
3. 线上回归（自动路径，不手工改库/删行/点接口）：v0.2.16 部署后下一轮 sweep 自动处理存量 unverifiable → 按原因转终态，审计里「≥7 天待重检」不再滚动出现、unverifiable 按原因可读。
4. `docs/capability-matrix.md` C5 行更新读数与状态，写明超预算片子的处置口径。
