# subtitle-install Specification

## Purpose

定义字幕装盘环节的可观察行为：装盘后的覆盖确认必须对目录列表延迟/缓存具有确定性兜底，不得让刚装盘的文件因一次负观察被推迟 7 天并回退到缺字幕队列；同语言 sidecar 已存在时必须拒绝重复装盘；末 cue 显著短于片长的错版字幕必须在落盘前拒装（时长覆盖度硬门），阈值内的装盘记录时长覆盖度事实。

## Requirements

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

### Requirement: 错版字幕不得装盘（时长覆盖度硬门）

`install_subtitle` 在候选字幕可解析出 cue（cueCount>0）且目标视频 `duration_sec` 有效时，MUST 在落盘前计算 `shortfallSec = durationSec - lastCueSec`。`shortfallSec > max(60 秒, durationSec × 2%)` 时 MUST 用内嵌对白文本字幕轨核对：排除图片轨、forced 轨与听障（SDH）轨（仅无其它文本轨时才用 SDH），取候选末句前 60 秒之后各对白轨末句结束时间的较小值；候选之后仍有对白（晚超过 60 秒）或参照不可用（无可用文本轨、探测失败）时 MUST 拒绝安装（不写文件，error 含上述三个数）；内嵌对白在候选末句附近结束（晚 ≤ 60 秒或其后无 cue）时 MUST 放行并在 `facts` 附 `embeddedLastCueSec`。阈值内 MUST 照常安装且 MUST NOT 触发探测。缺时长或解析不出 cue 时 MUST 放行。该门 MUST 位于同语言幂等门之后、落盘之前。

#### Scenario: 末 cue 比片长短 324 秒的候选被拒装

- GIVEN 候选字幕末 cue 9073.1 秒、视频 `duration_sec=9397`（shortfall 323.9 > max(60, 187.94)），内嵌对白字幕轨末句 9373 秒（比候选晚 299.9 秒）
- WHEN agent 调 `install_subtitle`
- THEN 返回 error（含 `lastCueSec=9073.1`、`durationSec=9397`、`shortfallSec=323.9`）；目标目录不写出该字幕文件，返回体不含 `path`

#### Scenario: 片尾无对白——内嵌字幕也在同处结束 → 放行安装

- GIVEN 候选字幕末 cue 2907.9 秒、视频 `duration_sec=3201`（shortfall 293.1 超阈值），内嵌对白字幕轨最晚末句 2907.9 秒（与候选相差 ≤ 60 秒）
- WHEN agent 调 `install_subtitle`
- THEN 安装成功并返回 `path`；`facts` 含 `lastCueSec=2907.9`、`durationSec=3201`、`shortfallSec=293.1` 与 `embeddedLastCueSec≈2907.9`；日志记一行 `ACCEPT`

#### Scenario: 听障轨与 forced 轨不参与对白参照

- GIVEN E01 场景：对白轨末句 2907.9 秒、听障（SDH）轨末句 2991.8 秒（带 `[buzzing]` 等音效说明）、forced 轨末句 1000 秒；候选末句 2907.9 秒
- WHEN 核对内嵌参照
- THEN 只用对白轨（2907.9 秒）判定 → 放行；SDH 轨多出的音效说明与 forced 轨的早结束都不影响结果
- GIVEN 只有 SDH 轨可用
- WHEN 核对内嵌参照
- THEN 退回使用 SDH 轨

#### Scenario: 内嵌参照不可用 → 退回旧门槛拒装

- GIVEN 候选 shortfall 超阈值，且内嵌字幕探测返回不可用（无文本轨/仅图片轨/仅 forced 轨/ffprobe 或 ffmpeg 失败/超时）
- WHEN agent 调 `install_subtitle`
- THEN 按旧门槛拒绝安装，返回包含 `lastCueSec`、`durationSec`、`shortfallSec` 的 error，不写出文件

#### Scenario: 正常覆盖的字幕照常安装并带 facts

- GIVEN 候选字幕末 cue 9392 秒、视频 `duration_sec=9397`（shortfall 5 ≤ 阈值）
- WHEN 装盘执行
- THEN 安装成功，返回 `path` 与 `facts={lastCueSec:9392,durationSec:9397,shortfallSec:5}`，无 `warnings` 字段，日志留一行时长事实；MUST NOT 调用内嵌字幕探测

#### Scenario: 阈值边界 60 秒放行、61 秒拒装

- GIVEN 视频 `duration_sec=1000`，候选末 cue 940 秒（shortfall 60）
- WHEN 装盘执行
- THEN 安装成功（阈值 max(60, 20)=60，严格大于才拒），不触发内嵌探测
- GIVEN 候选末 cue 939 秒（shortfall 61），内嵌参照不可用
- WHEN 装盘执行
- THEN 拒绝安装，返回含 shortfall 的 error，不写盘

#### Scenario: 无时长或无法解析 cue 时放行

- GIVEN 目标视频 `duration_sec` 为空，或候选字幕解析不出任何 cue（cueCount=0）
- WHEN 装盘执行
- THEN 安装照常进行并返回 `path`；结果不含 `facts` 与 `warnings`

### Requirement: 装盘后未确认的复核按阶梯逐步拉长

装盘后复核连续未命中目标语言字幕时，MUST 按阶梯排下一次复核而不是第二次就跳到 7 天：
用 `files.sub_observe_misses` 记录连续未命中次数（NULL 视为 0）。处于装盘哨兵（`sub_recheck_at === 0`）的负观察
MUST 排 `now + 5 分钟` 并记 `sub_observe_misses = 1`；计数为 1 / 2 / 3 时负观察 MUST 分别排
`now + 30 分钟 / 2 小时 / 1 天` 并把计数加 1；计数 `>= 4` 时负观察 MUST 回到常规 `now + 7 天` 并把计数清零。
任意一次正观察 MUST 写 `sub_status='covered'`、`sub_recheck_at = now + 7 天`、`sub_observe_misses = 0`。
装盘回写（`markInstalled`）写哨兵 0 时 MUST 同时把 `sub_observe_misses` 清 0。
非哨兵且计数为空或 0 的普通行负观察 MUST 保持既有的 `now + 7 天` 行为。

#### Scenario: 首次未命中排 5 分钟并记一次

- GIVEN 某行 `sub_recheck_at = 0`（装盘哨兵），本次观察未命中目标语言字幕
- WHEN 观察写入排期
- THEN `sub_recheck_at = now + 5 分钟`，`sub_observe_misses = 1`，`sub_status` 保持 `NULL`

#### Scenario: 阶梯逐级拉长

- GIVEN 某行 `sub_observe_misses` 分别为 1 / 2 / 3 且 `sub_recheck_at != 0`，本次观察仍未命中
- WHEN 观察写入排期
- THEN `sub_recheck_at` 分别排到 `now + 30 分钟 / 2 小时 / 1 天`，`sub_observe_misses` 分别变为 2 / 3 / 4

#### Scenario: 阶梯走完回到 7 天

- GIVEN 某行 `sub_observe_misses >= 4`，本次观察仍未命中
- WHEN 观察写入排期
- THEN `sub_recheck_at = now + 7 天`，`sub_observe_misses = 0`

#### Scenario: 阶梯中任意一次看到字幕即结束

- GIVEN 某行处于阶梯中（如 `sub_observe_misses = 2`），本次观察命中目标语言字幕
- WHEN 观察写入
- THEN 写 `sub_status='covered'`、`sub_recheck_at = now + 7 天`、`sub_observe_misses = 0`

#### Scenario: 普通行不受影响

- GIVEN 某行 `sub_recheck_at` 非 0（常规到点复核）且 `sub_observe_misses` 为空或 0，本次观察未命中
- WHEN 观察写入排期
- THEN `sub_recheck_at = now + 7 天`，`sub_observe_misses` 为空或 0

#### Scenario: 新装盘清零计数

- GIVEN 某行此前留有非零的 `sub_observe_misses`
- WHEN 装盘回写（`markInstalled`）写入哨兵 0
- THEN `sub_recheck_at = 0` 且 `sub_observe_misses = 0`

### Requirement: 内嵌对白参照探测的等待预算

错版门槛的内嵌对白字幕参照探测 MUST 为网盘挂载上的冷读留足单轨等待时间（默认单轨超时 ≥ 90 秒），
并 MUST 限制参与探测的对白轨数量（默认 ≤ 3 条）。探测超时、失败或无可用对白轨时 MUST 按既有
「参照不可用」口径处理（退回旧门槛拒装，不产出假结论）。

#### Scenario: 冷读大文件超时内完成 → 参照可用

- GIVEN 网盘挂载冷读同一条 ffmpeg 抽取命令需要约 44 秒
- WHEN 内嵌对白参照探测以默认预算运行
- THEN 单轨等待不少于 90 秒，探测正常完成并返回对白轨末句时间

#### Scenario: 多对白轨片源只探前 3 条

- GIVEN 视频容器里有多条对白文本字幕轨（如 4 条）
- WHEN 内嵌参照探测运行（默认配置）
- THEN 只探测前 3 条对白轨，不因轨数无限放大等待时间

#### Scenario: 超时仍按参照不可用处理

- GIVEN 单轨抽取超过等待预算（或 ffprobe/ffmpeg 失败）
- WHEN 内嵌参照探测返回
- THEN 返回 `available=false`，调用方按旧门槛拒装

### Requirement: 装盘后的落盘确认与失败重试

`install_subtitle` 在 `install()` 返回成功后 MUST 通过精确路径检查确认目标字幕文件真实存在且字节数大于 0（默认等待后 `stat`，测试可注入确认器），MUST NOT 仅凭 rename 返回值报告成功。首次确认不可见时 MUST 用保留的候选字节重新放置并重试装盘，最多 2 次尝试；重试成功 MUST 返回 `path` 并清理临时文件。所有尝试仍不可见时 MUST 返回明确 error（含目标路径与尝试次数）、MUST NOT 写入对话指纹表，CLI/worker 不得据此标记 covered。装盘前的同语言幂等门、错版时长门、H1 冲突与路径防护语义 MUST 保持不变。

#### Scenario: 首次装盘后文件不可见，重试后落盘成功

- GIVEN `install()` 第一次返回成功但目标路径 `stat` 不可见
- WHEN 重试以保留字节再次装盘后目标路径可见且字节数 > 0
- THEN `install_subtitle` 返回 `path`（无 error），临时重试文件被清理

#### Scenario: 重试耗尽仍不可见 → 返回错误且不记账

- GIVEN 两次装盘尝试后目标路径都不可见
- WHEN `install_subtitle` 返回
- THEN 返回 error（含 `not visible` 与尝试次数），不返回 `path`，对话指纹表不写入该条目

#### Scenario: 正常可见不重试

- GIVEN 首次装盘后确认可见
- WHEN `install_subtitle` 返回
- THEN 只尝试一次，返回 `path`

#### Scenario: 冲突语义不变

- GIVEN 目标路径已存在同名文件
- WHEN `install_subtitle` 执行
- THEN 仍按 H1 返回既有冲突 error，不覆盖、不重试、不写指纹表
