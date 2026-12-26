# subtitle-install Delta Spec

## MODIFIED Requirements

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
