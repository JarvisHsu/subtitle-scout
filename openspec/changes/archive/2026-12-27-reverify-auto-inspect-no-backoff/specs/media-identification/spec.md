# media-identification Delta Spec

## ADDED Requirements

### Requirement: 绑定复核触发的自动巡检按自然口径滤退避

由绑定复核解绑后自动补跑的巡检 MUST 按自然巡检口径取件（滤掉退避窗未到的字幕/翻译条目），MUST NOT 顺带重跑用户退避中的字幕或翻译；人工显式请求的巡检（`requestInspect` / 手动点火）MUST 保持原有含退避语义不变。

#### Scenario: 解绑触发的巡检不重跑退避字幕

- GIVEN 绑定复核解绑了一条电影，库中另有一条 `needs_subtitle=1` 且 `recheck_after` 在未来的字幕行
- WHEN 自动补跑巡检进入字幕阶段
- THEN 退避中的字幕行不被选中，字幕 worker 不被调用

#### Scenario: 人工 requestInspect 仍含退避

- GIVEN 用户调用 `requestInspect()` 手动点火
- WHEN 巡检进入字幕阶段
- THEN 仍按既有语义包含退避窗内的条目
