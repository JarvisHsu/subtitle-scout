# subtitle-install Delta Spec

## Purpose

定义字幕装盘环节的可观察行为：装盘后的覆盖确认必须对目录列表延迟/缓存具有确定性兜底，不得让刚装盘的文件因一次负观察被推迟 7 天并回退到缺字幕队列；同语言 sidecar 已存在时必须拒绝重复装盘；装盘时记录时长覆盖度事实供诊断与选候选，但不做「字幕对不对」的硬判定。

## ADDED Requirements

### Requirement: 装盘后立即复核不得因一次负观察失效

装盘后的立即观察（当场观察）在 readdir 给出「没有目标语言字幕」的负结论时，MUST 再用精确路径存在性探测（`<stem>.<tag><ext>`，同一份 `findExternalSidecar` 判据与注入的 `fileExists`）复核一次；命中 MUST 写 `sub_status='covered'` 并把 `sub_recheck_at` 排到 `now + 7d`（既有语义不变）。两次都未命中时，若该行仍处于装盘后立即复核哨兵（`sub_recheck_at === 0`），MUST 把 `sub_recheck_at` 设为短周期 `now + 5 分钟` 而不是 7 天，`sub_status` 保持 `NULL`；该行不是哨兵（常规到点复核）时保持现状（`now + 7d`）。常规扫描的 A 档 / B 档观察 MUST NOT 启用精确路径兜底（不增加每文件 stat，性能约束不变）。

#### Scenario: readdir 看不到刚装盘的 ass，精确路径复核命中并写 covered

- GIVEN 装盘刚把 `<videoBase>.zh-Hans.ass` 写入磁盘；随后立即观察的目录列表（readdir）里没有这个文件
- WHEN 装盘后的立即观察执行（启用精确路径复核）
- THEN 用 `<videoBase>.<tag>.<ext>` 的精确存在性探测命中该 .ass，写 `sub_status='covered'` 与 `sub_recheck_at = now + 7d`

#### Scenario: 两次确认都未命中时只排短周期复核

- GIVEN 装盘后的立即观察 readdir 未见目标语言字幕，精确路径探测也未命中；该行 `sub_recheck_at` 仍为装盘哨兵 0
- WHEN 观察写入排期
- THEN `sub_recheck_at` 被设为 `now + 5 分钟`（不是 7 天），`sub_status` 保持 `NULL`

#### Scenario: 常规到点复核的负结论维持 7 天排期

- GIVEN 某行 `sub_recheck_at` 为到点的常规复核时刻（非 0），本次观察未命中目标语言字幕
- WHEN 观察写入排期
- THEN `sub_recheck_at = now + 7d`，行为与变更前一致

#### Scenario: 常规扫描不启用精确路径兜底

- GIVEN 扫描的 A 档或 B 档观察（不是装盘后的立即观察）
- WHEN 观察执行
- THEN 只使用 readdir 得出的语言集合（readdir 失败才走既有 `findExternalSidecar` 降级路径），不新增逐文件 stat

### Requirement: 同语言 sidecar 已存在时拒绝再次装盘

`install_subtitle` 在落盘前 MUST 检查目标视频同目录是否已存在**同语言**（按 `sidecarLanguageOf` 的语言折叠口径，例如 `zh-Hans` 与 `zh`/`chs`/`zh-CN` 同语言）且扩展名属于 `.srt/.ass/.ssa/.vtt` 的 sidecar。存在时 MUST 拒绝安装并返回包含该 sidecar 路径的 error；不得写入任何文件。其它语言的 sidecar MUST NOT 阻塞安装。同一规范路径的既有 H1 覆盖冲突语义保持不变。

#### Scenario: 已有 zh-Hans.ass 时拒绝再装 zh-Hans.srt

- GIVEN 目标目录已有 `<videoBase>.zh-Hans.ass`，候选 staged 文件为 `.srt`
- WHEN agent 调 `install_subtitle(langTag="zh-Hans")`
- THEN 返回 error 并指出已存在的 `.zh-Hans.ass` 路径；目录里不写出 `.zh-Hans.srt`

#### Scenario: 同语言不同写法也被同一道门拦下

- GIVEN 目标目录已有 `<videoBase>.zh.ass`
- WHEN agent 调 `install_subtitle(langTag="zh-Hans")`
- THEN 语言折叠后两者同语言，安装被拒绝

#### Scenario: 其它语言的字幕不挡安装

- GIVEN 目标目录已有 `<videoBase>.en.srt`
- WHEN agent 调 `install_subtitle(langTag="zh-Hans")`
- THEN 同语言检查通过，字幕正常安装并返回路径

### Requirement: 装盘时长覆盖度事实记录

`install_subtitle` 在候选字幕可解析出 cue 且目标视频 `duration_sec` 有效时，MUST 计算候选末 cue 时间与视频时长的差，把 `{ lastCueSec, durationSec, shortfallSec }` 作为 `facts` 随安装结果返回并写一行日志。当 `shortfallSec > max(60 秒, durationSec × 2%)` 时，结果 MUST 附带警告文本（`warnings`），但安装 MUST 照常进行。cue 解析不出或缺少 `duration_sec` 时 MUST NOT 告警、MUST NOT 阻断安装。

#### Scenario: 末 cue 比片长短 324 秒的候选：照装但带 warning

- GIVEN 候选字幕末 cue 9073.1 秒、视频 `duration_sec=9397`
- WHEN 装盘执行
- THEN 安装成功；返回 `facts={lastCueSec:9073.1,durationSec:9397,shortfallSec:323.9}` 且 `warnings` 非空，日志留一行时长事实

#### Scenario: 正常覆盖的字幕不告警

- GIVEN 候选字幕末 cue 9392 秒、视频 `duration_sec=9397`
- WHEN 装盘执行
- THEN 安装成功，`facts` 有值且 `shortfallSec=5`（阈值内），`warnings` 不含时长告警

#### Scenario: 无时长或无法解析 cue 时不阻断不告警

- GIVEN 目标视频 `duration_sec` 为空，或候选字幕解析不出任何 cue
- WHEN 装盘执行
- THEN 安装照常进行，结果不带时长 warning（`facts` 可缺省或为 null）
