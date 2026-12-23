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
