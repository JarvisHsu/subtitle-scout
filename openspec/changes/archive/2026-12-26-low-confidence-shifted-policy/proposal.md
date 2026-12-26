# 提案：低置信 shifted / 长期无法验证的自动收口（C5 / #44）

## 背景

高置信 audio shifted 已能自动平移+重验；但 v0.2.8 补课之后，把握不够的 audio shifted 只留一个「已评估」标记，永远挂在 shifted 红标等人看：
- item 694（The Expanse S05E01）：offset +400ms，两窗 500/200ms（差 300ms）、最高 r=0.794 —— 被旧门槛「|offset|≥500ms」挡下；
- item 658（The Expanse S01E01）：offset +4400ms，两窗 4600/4200ms（差 400ms）、最高 r=0.499 —— 被更严的自动校正门槛（差 ≤300ms、r ≥0.50）挡下。

根因是**检测侧与自动校正侧门槛不一致**，留出一条永久灰区：verify 已判 shifted（红）可校正，自动校正却永远不修，产品也没有把这类低置信结论转成诚实终态的路径。

## 想怎么改

1. **自动校正门槛与检测门槛对齐**（不再留灰区）：
   - 最小偏移 500ms → **300ms**（= verify 的 `SIGNIFICANT_OFFSET_MS`：低于 300ms 检测本就会判 aligned）；
   - 两窗一致容差 300ms → **500ms**（共识平均后残差 ≤250ms < 300ms，重检应落 aligned）；
   - 两窗最低 r 0.50 → **0.45**（= audioAlign 可靠门；658 的 0.499 不再差 0.001）；
   - 单窗门槛 0.65/0.30 → **0.55/0.15**（= audioAlign 单窗强证据门；检测敢判 shifted，自动校正就能修）。
2. **仍判不了的低置信 audio shifted → 自动降级为 `unverifiable`**：写入新结论（`detail` 标 `low-confidence shifted (auto-correct skipped: 原因); 原 detail`，哈希/路径沿用），不再挂红等人；交给既有 unverifiable 7 天冷却自动重检。字幕文件不动。
3. **升级自动重评估**：迁移 v51 把所有 `verdict='shifted'` 行（含已带 `auto_correct_attempted_at`）的评估标记清空一次，升级后巡检会自动补课重测这两条旧账，无需人工改库/触发接口。
4. 非 audio 档（sibling/embedded）shifted、已有备份跳过、平移失败等行为不变。

## 不在本次范围

- 不改 audioAlign 的检测门槛（可靠门/共识 600ms/显著 300ms 不变）；不改 verify sweep 冷却；不新增 UI 状态（「判断不了」沿用现有绿色 `unverifiable` 口径）。

## 验收

- 单测覆盖新门槛（含 694 +400ms、658 4.6/4.2s 实案）、低置信降级各分支、非 audio 不动、备份跳过不动；db 迁移 v51（schema 47→48）与旧标记重置。
- 线上回归：升级后不手工触发，下一轮 verify sweep 自动补课 694/658 → 自动平移+备份+重检 aligned（若仍判不了则自动降 unverifiable 并留日志）；全库 shifted 不再长期挂红。
- `docs/PRODUCT.md` C5 口径与 `docs/capability-matrix.md` C5 行更新。
