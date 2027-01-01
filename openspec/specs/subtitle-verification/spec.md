# subtitle-verification Specification

## Purpose

定义字幕时间轴校验的可观察行为：后台巡检与用户校正/撤销后的重检必须遵循同一套部署级校验策略，音频兜底在昂贵解码上必须止损，缺失的时长元数据要能现探并复用。

## Requirements

### Requirement: 校正与撤销后的重检遵循部署校验策略

校正（correct）或撤销（revert）成功后的重新检测 MUST 与后台巡检使用同一套校验策略：部署配置了跳过内嵌字幕轨时 MUST 跳过；部署配置了音频能量窗口兜底时 MUST 使用该兜底并遵守窗口字节预算。重检 MUST 在有限时间内返回并把新结论写入校验记录，不得因抽取整片内嵌字幕轨而长期挂起。

#### Scenario: 云盘部署上校正后重检不抽整片内嵌轨

- GIVEN 部署设置跳过内嵌轨并启用音频兜底，某条目当前结论为 shifted
- WHEN 用户调用校正接口平移该字幕
- THEN 平移成功后只按音频窗口路径重检，在单条预算内返回；校验记录被更新为新的结论（aligned / unverifiable / shifted）

#### Scenario: 重检无可靠结论时如实落 unverifiable

- GIVEN 校正平移成功，但音频窗口没有可靠结论
- WHEN 重检完成
- THEN 接口返回成功，校验记录写入 unverifiable（带新字幕内容哈希），不保留旧的 shifted 与旧偏移量

#### Scenario: 撤销后同样按共享策略重检

- GIVEN 已校正的字幕存在 `.scout-backup` 备份
- WHEN 用户调用撤销接口
- THEN 文件还原，重检使用与校正后重检相同的校验策略与预算，结论覆盖落库

### Requirement: 音频窗口解码失败即止损

音频兜底逐窗口解码时，某个窗口解码失败或超时（无音频数据）MUST 立即停止继续解码后续窗口；该窗口之后不再发起新的解码。若此前已有可靠且足够强的窗口结论，MUST 按既有单窗门槛保留该结论；否则返回无结论（调用方判 unverifiable）。

#### Scenario: 首窗解码超时不再开第二窗

- GIVEN 选窗得到 2 个候选窗口，首个窗口解码返回失败或超时
- WHEN 执行音频兜底检测
- THEN 只发起 1 次解码调用，不尝试第二个窗口，返回无结论

#### Scenario: 第二窗失败时保留首窗有效结论

- GIVEN 首窗解码成功且满足单窗强门槛，第二窗解码失败或超时
- WHEN 执行音频兜底检测
- THEN 不再尝试更多窗口，按首窗给出的偏移产出结论

### Requirement: 缺失时长先探测并写回

音频兜底做窗口字节预算时，若 `files.duration_sec` 缺失但文件大小可用，系统 MUST 先探测视频时长（ffprobe，硬上限 15 秒）；探测成功 MUST 把时长写回该文件记录（仅当原值为空）；若估算的窗口字节数（`size / duration × (windowMs + 2×padMs)`）超过预算 MUST 跳过音频解码且返回无结论。预算默认值为 **192MiB**；部署可通过环境变量 `VERIFY_AUDIO_MAX_WINDOW_MB` 配置正数 MB 值（支持小数）覆盖默认，缺省、空串、非数字、非正数 MUST 回落默认值（不得令预算变成 0/负/NaN 而把全部条目放行或全部跳过）。单窗解码超时 30 秒、总预算 60 秒、首窗失败即止损、最多两窗的既有约束 MUST 保持不变。探测失败时 MAY 按无预算的既有路径尝试解码（受单窗超时与止损约束）。

#### Scenario: 4K 重码流缺时长时探测后跳过解码

- GIVEN 某文件 `duration_sec` 为空、大小为 20GB，探测得到时长 3000 秒（估算窗口约 444MiB > 默认 192MiB）
- WHEN 音频兜底开始
- THEN 时长写回文件记录，直接跳过音频解码并返回无结论（解码调用 0 次）

#### Scenario: 4K WEB-DL 在默认预算内进入音频解码

- GIVEN 某文件 `duration_sec=3824`、大小 9.88GB（估算窗口约 168MiB ≤ 默认 192MiB）
- WHEN 音频兜底开始
- THEN 不因预算跳过；发起音频窗口解码（受单窗 30s 超时、60s 总预算与首窗失败止损约束）

#### Scenario: env 覆盖预算为更小值时按覆盖值跳过

- GIVEN 部署配置 `VERIFY_AUDIO_MAX_WINDOW_MB=64`，某文件估算窗口约 168MiB
- WHEN 音频兜底开始
- THEN 以 64MiB 为预算判定超限，跳过音频解码并返回无结论

#### Scenario: env 覆盖为非法值时回落默认预算

- GIVEN 部署配置 `VERIFY_AUDIO_MAX_WINDOW_MB` 为 `abc`、`0` 或负数
- WHEN 音频兜底计算预算
- THEN 使用默认 192MiB，不跳过与不拒绝任何条目

#### Scenario: 探测失败降级不阻塞

- GIVEN `duration_sec` 为空且探测返回空或超时
- WHEN 音频兜底开始
- THEN 不写回无意义值，按原策略尝试解码，并受单窗超时与「首窗失败即止损」约束

#### Scenario: 已有足够时长元数据时不探测

- GIVEN `files.duration_sec` 已有有效值
- WHEN 音频兜底开始
- THEN 不调用时长探测，直接按现有值计算窗口字节预算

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

### Requirement: 维护拍自动清理孤儿校验记录

守护进程维护拍 MUST 清理 `subtitle_verify` 中 `item_id` 已不在 `files` 表里的孤儿行（一次集合差集删除），并在删除条数大于 0 时输出一行可读日志（`verify sweep: 清理孤儿校验记录 N 条（item 已不在 files）`）。清理失败 MUST 被隔离（只记 warn，不阻塞维护拍与巡检）。当 `files` 表不存在或 `files` 为 0 行时 MUST NOT 删除任何校验记录。

#### Scenario: 孤儿行被自动清理，有 files 行的记录保留

- GIVEN `subtitle_verify` 有两条 unverifiable 行：A 的 item_id 在 `files` 里有对应行，B 的 item_id 不在 `files` 里
- WHEN 维护拍执行清理
- THEN 只有 B 被删除，A 保留；返回删除条数 1 并输出清理日志

#### Scenario: files 为空或无 files 表时不误删

- GIVEN `files` 表存在但为 0 行（或数据库没有 `files` 表），`subtitle_verify` 有行
- WHEN 维护拍执行清理
- THEN 不删除任何校验记录（返回 0）
