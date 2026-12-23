# subtitle-install Delta Spec

## Purpose

定义字幕装盘环节的可观察行为：装盘后的覆盖确认必须对目录列表延迟/缓存具有确定性兜底，不得让刚装盘的文件因一次负观察被推迟 7 天并回退到缺字幕队列；同语言 sidecar 已存在时必须拒绝重复装盘；末 cue 显著短于片长的错版字幕必须在落盘前拒装，阈值内的装盘记录时长覆盖度事实。

## REMOVED Requirements

### Requirement: 装盘时长覆盖度事实记录

（被 #26 的硬门取代：原「照装 + warnings 提醒」改为「超阈值直接拒装」，由下面的「错版字幕不得装盘（时长覆盖度硬门）」承接 facts 记录。）

## ADDED Requirements

### Requirement: 错版字幕不得装盘（时长覆盖度硬门）

`install_subtitle` 在候选字幕可解析出 cue（cueCount>0）且目标视频 `duration_sec` 有效时，MUST 在落盘前计算候选末 cue 时间与视频时长的差：`shortfallSec = durationSec - lastCueSec`。当 `shortfallSec > max(60 秒, durationSec × 2%)` 时 MUST 拒绝安装——不得写入或覆盖任何文件，返回包含 `lastCueSec`、`durationSec`、`shortfallSec` 的 error（并可提示更换候选）。阈值内时 MUST 照常安装，并把 `{ lastCueSec, durationSec, shortfallSec }` 作为 `facts` 随安装结果返回并写一行日志（不再产生 `warnings` 字段）。缺少 `duration_sec` 或解析不出任何 cue 时 MUST 放行（不阻断安装、不产生 `facts`）。该时长门 MUST 位于 H1 冲突检查与同语言幂等门之后、实际落盘之前。

#### Scenario: 末 cue 比片长短 324 秒的候选被拒装

- GIVEN 候选字幕末 cue 9073.1 秒、视频 `duration_sec=9397`（shortfall 323.9 > max(60, 187.94)）
- WHEN agent 调 `install_subtitle`
- THEN 返回 error（含 `lastCueSec=9073.1`、`durationSec=9397`、`shortfallSec=323.9`）；目标目录不写出该字幕文件，返回体不含 `path`

#### Scenario: 正常覆盖的字幕照常安装并带 facts

- GIVEN 候选字幕末 cue 9392 秒、视频 `duration_sec=9397`（shortfall 5 ≤ 阈值）
- WHEN 装盘执行
- THEN 安装成功，返回 `path` 与 `facts={lastCueSec:9392,durationSec:9397,shortfallSec:5}`，无 `warnings` 字段，日志留一行时长事实

#### Scenario: 阈值边界 60 秒放行、61 秒拒装

- GIVEN 视频 `duration_sec=1000`，候选末 cue 940 秒（shortfall 60）
- WHEN 装盘执行
- THEN 安装成功（阈值 max(60, 20)=60，严格大于才拒）
- GIVEN 候选末 cue 939 秒（shortfall 61）
- WHEN 装盘执行
- THEN 拒绝安装，返回含 shortfall 的 error，不写盘

#### Scenario: 无时长或无法解析 cue 时放行

- GIVEN 目标视频 `duration_sec` 为空，或候选字幕解析不出任何 cue（cueCount=0）
- WHEN 装盘执行
- THEN 安装照常进行并返回 `path`；结果不含 `facts` 与 `warnings`
