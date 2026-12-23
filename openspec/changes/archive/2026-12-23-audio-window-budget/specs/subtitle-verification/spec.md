# subtitle-verification Delta Spec

## Purpose

放宽并暴露音频兜底的窗口字节预算：默认 64MiB → 192MiB（依据 115 实测），并允许用环境变量按部署链路速度调整；单窗超时/总预算/止损/门槛保持不变。

## MODIFIED Requirements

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
