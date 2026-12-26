# subtitle-install Delta Spec

## ADDED Requirements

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
