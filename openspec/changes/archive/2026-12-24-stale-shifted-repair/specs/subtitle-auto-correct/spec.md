# subtitle-auto-correct Delta Spec

## Purpose

定义高置信时间轴偏移字幕的自动校正行为：默认关闭、只处理满足严格门槛的音频档 shifted 结论，执行平移并保留备份，随后重检落库；启用时还要把此前留下的「已判偏但没评估过自动校正」的旧记录补课一次。过程必须幂等、可观测、可撤销。

## ADDED Requirements

### Requirement: 历史 shifted 旧结论的自动校正补课（每条只评估一次）

启用自动校正时，巡检 MUST 把「verdict = shifted、参考档为 audio、尚未评估过自动校正」的历史校验记录选为补课候选。对每条候选 MUST 跳过「字幕内容与路径未变则无需重检」的跳过判据，重新执行完整校验并在得到结论后按既有自动校正门槛处理。每条记录 MUST 最多被补课评估一次：无论结果是已平移、门槛不足未平移、已有备份跳过还是平移失败，都 MUST 记录「已评估」标记；带标记的 shifted 记录 MUST 不再被补课候选选中。任何一次新的校验结论写入（含平移后的重检）MUST 清除该标记。自动校正关闭时 MUST 不启用补课，候选选择与既有行为完全一致；参考档不是 audio 的 shifted 记录 MUST 不进入补课候选。

#### Scenario: 旧的 shifted 记录把握够 → 自动修好

- GIVEN 自动校正已启用，某条历史记录为 audio 档 shifted（offset = −2900ms），字幕文件自那次检测后未变，且从未评估过自动校正
- WHEN 巡检运行到该条
- THEN 该条被重新校验（不因内容哈希未变而跳过），得到满足自动校正门槛的新结论后执行平移、保留 `.scout-backup` 并重检落库；该条被标记为已评估

#### Scenario: 旧的 shifted 记录把握不够 → 只试一次，原记录保留

- GIVEN 自动校正已启用，某条历史记录为 audio 档 shifted，重新校验得到的结论不满足自动校正门槛（如单窗 r 不足或偏移小于 500ms）
- WHEN 巡检运行到该条
- THEN 字幕文件不被修改，校验记录保持 shifted，并补上已评估标记；之后的巡检不再把它当补课候选反复重检

#### Scenario: 非 audio 档或已评估过的 shifted 不补课

- GIVEN 某条 shifted 记录的参考档是 sibling 或 embedded，或已带已评估标记
- WHEN 巡检挑选补课候选
- THEN 该条不被选中

#### Scenario: 自动校正关闭时不补课

- GIVEN 部署未启用自动校正开关
- WHEN 巡检挑选候选
- THEN 已有 shifted 记录不被选中，也不再被重新校验；候选与之前完全一致

#### Scenario: 换过字幕的旧记录重新获得一次机会

- GIVEN 某条 shifted 记录已带已评估标记
- WHEN 之后写入了一条新的校验结论（如字幕文件被替换后重检）
- THEN 已评估标记被清除；若新结论仍是 audio 档 shifted，还可被补课一次

## MODIFIED Requirements

### Requirement: 自动校正可观测且可撤销

每次自动校正尝试（包括按门槛判定为**不适合自动校正**而跳过的情况）MUST 输出一行日志，包含条目标识、原因或应用偏移量以及重检后的结论（成功/失败/跳过原因）。自动校正产生的备份 MUST 能被既有撤销能力还原并重检。

#### Scenario: 日志可追踪

- GIVEN 自动校正对某条目执行
- WHEN 结束
- THEN 日志包含 auto-correct 前缀、条目 id、应用偏移量（ms）与重检结论

#### Scenario: 门槛不足也有日志

- GIVEN 自动校正已启用，某条 audio 档 shifted 不满足自动校正门槛
- WHEN 自动校正判定
- THEN 输出一行 `auto-correct:` 前缀日志，包含条目 id 与跳过原因（如 offset 太小、单窗 r 不足）

#### Scenario: 撤销还原原始字幕

- GIVEN 某字幕已被自动校正且备份存在
- WHEN 通过撤销接口还原
- THEN 字幕恢复为原始内容，重检与记录更新可用
