# subtitle-verification Delta Spec

## ADDED Requirements

### Requirement: unverifiable 结论必须带机器可读原因码

每条 `unverifiable` 校验结论 MUST 在 `subtitle_verify.reason` 写入机器可读原因码，取值限定为 `no_cues`、`low_score`、`different_cut`、`audio_budget`、`audio_no_window`、`audio_weak`、`audio_decode`、`audio_total_budget`、`audio_error`、`no_reference`、`low_confidence_shifted`、`recheck_failed`。`aligned` 与 `shifted` 结论 MUST NOT 携带原因码。音频兜底尝试过但给不出结论时，`detail` MUST 带 `audio:` 前缀的具体原因且 `reference_tier='audio'`；未尝试音频档时 `detail` 保持 `no reference source`、`reference_tier` 为空。`verdict` 仍为三值封闭、UI 绿/红两色口径 MUST 不变。

#### Scenario: 音频窗口超预算 → 原因 audio_budget 且 detail 写明预算

- GIVEN 音频档开启、默认单窗预算 192MiB，某文件估算窗口约 230MiB
- WHEN 校验该条字幕
- THEN 结论为 `unverifiable`，`reference_tier='audio'`，`reason='audio_budget'`，`detail` 含 `audio: skipped: window ~230MB > budget 192MB`

#### Scenario: 有参考源但分数不够 → low_score

- GIVEN 参考源存在，对齐检测分数低于可信阈值
- WHEN 校验完成
- THEN 结论 `unverifiable`，`reason='low_score'`，`detail` 保留实际分数

#### Scenario: 偏移显著但分数不足判 shifted → different_cut

- GIVEN 参考源存在，分数达到可信阈值、偏移显著但低于 shifted 阈值
- WHEN 校验完成
- THEN 结论 `unverifiable`，`reason='different_cut'`，`detail` 说明分数不足以判 shifted

#### Scenario: 字幕没有 cue → no_cues

- GIVEN 待检字幕可读但解析出 0 条 cue
- WHEN 校验完成
- THEN 结论 `unverifiable`，`reason='no_cues'`

#### Scenario: 未启用音频档且无参考源 → no_reference

- GIVEN 参考源为 null 且部署未启用音频兜底档
- WHEN 校验完成
- THEN 结论 `unverifiable`，`reason='no_reference'`，`detail='no reference source'`，`reference_tier` 为空

#### Scenario: 音频兜底抛错或未给原因 → audio_error

- GIVEN 音频档开启，但音频兜底抛错（或被注入的兜底只返回 null 未给原因）
- WHEN 校验完成
- THEN 结论 `unverifiable`，`reason='audio_error'`，不把该条当检测失败

### Requirement: unverifiable 复检排期有界并收口为终态

每条 `unverifiable` 记录 MUST 计算下一次自动复检时刻 `recheck_at`；为空表示终态，周期巡检 MUST 不再复检该行。原因码为 `no_cues`、`low_score`、`different_cut`、`audio_budget`、`audio_no_window`、`audio_weak`、`audio_decode`、`low_confidence_shifted` 时，写入 MUST 即为终态。其余原因（含缺失原因）MUST 排到 `checkedAt + 7 天`；同一字幕文件连续 `unverifiable` 写入超过 2 次后 MUST 收口为终态。巡检候选查询 MUST 只选 `recheck_at` 非空且 `<= now` 的 `unverifiable` 行。路径或内容哈希变化时 `needsRecheck` MUST 仍判需重检，不受终态屏蔽。

#### Scenario: 预算跳过 → 写入即终态，不再 7 天复检

- GIVEN 某条字幕因 `audio_budget` 判 `unverifiable`
- WHEN 新结论写入校验记录
- THEN `recheck_at` 为空（终态），后续巡检候选查询永远不选它

#### Scenario: 无参考源（环境型）首次写入排到 7 天后复检

- GIVEN 某条同一字幕文件第 1 次写入 `reason='no_reference'` 的 `unverifiable` 结论
- WHEN 写入完成
- THEN `recheck_at = checkedAt + 7 天`（未到期的行不被巡检选中）

#### Scenario: 环境型原因连续复检超过上限后收口为终态

- GIVEN 同一字幕文件已连续第 3 次写入 `reason='no_reference'` 的 `unverifiable` 结论（streak 3）
- WHEN 写入完成
- THEN `recheck_at` 为空，收口为终态，不再自动复检

#### Scenario: 到期候选被选中，终态与未到期不被选中

- GIVEN 校验表里三条 unverifiable 行：A 的 `recheck_at = now - 1`，B 的 `recheck_at = now + 1 天`，C 的 `recheck_at` 为空
- WHEN 巡检选择候选（now）
- THEN 只选中 A

#### Scenario: 换过字幕的终态行仍可重检

- GIVEN 某行 `verdict='unverifiable'` 且 `recheck_at` 为空（终态）
- WHEN 同一 item 的字幕文件被替换（路径或内容哈希变化）并调用重检
- THEN `needsRecheck` 返回 true，重检照常执行并写入新结论

### Requirement: 存量 unverifiable 迁移回填与预算变化重开

升级到本策略时 MUST 通过一次性数据迁移给存量 `unverifiable` 行回填 `recheck_at = checked_at + 7 天` 与连续计数 2，使其升级后各做一次收口复检（按实际原因落到终态，环境型原因最多再复检一次），不需要人工改库或触发接口。部署生效的音频窗口预算与上次记录（meta `verify_audio_budget_bytes`）不同时，系统 MUST 在维护拍把 `reason='audio_budget'` 的终态行重开一次（`recheck_at = now`）并更新记录；预算未变化时 MUST NOT 重开任何行。

#### Scenario: 存量 unverifiable 行升级后自动收口

- GIVEN v51 形状的库，`subtitle_verify` 里有存量 `unverifiable` 行（无 reason 列）与 `aligned` 行
- WHEN 打开数据库触发 v52 迁移
- THEN 存量 `unverifiable` 行获得 `recheck_at = checked_at + 7 天`、`unverifiable_streak = 2`、`reason` 为空；`aligned` 行保持 `recheck_at` 为空、计数 0；升级后的巡检各处理它们一次（按新检测出的原因落终态，或环境型原因最多再复检一次后终态）

#### Scenario: 音频窗口预算调大自动重开预算终态

- GIVEN meta `verify_audio_budget_bytes` 记录为 192MiB，存在 `reason='audio_budget'` 且终态的行
- WHEN 部署改为 320MiB（`VERIFY_AUDIO_MAX_WINDOW_MB=320`）后维护拍运行
- THEN 这些预算终态行被重开一次（`recheck_at = now`）并按新预算重新校验，meta 更新为 320MiB

#### Scenario: 预算未变化时不重开任何行

- GIVEN meta `verify_audio_budget_bytes` 与当前生效预算一致
- WHEN 维护拍运行
- THEN 不重开任何 `audio_budget` 终态行
