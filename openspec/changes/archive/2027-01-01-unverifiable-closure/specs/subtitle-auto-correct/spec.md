# subtitle-auto-correct Delta Spec

## MODIFIED Requirements

### Requirement: 历史 shifted 旧结论的自动校正补课（每条只评估一次）

启用自动校正时，巡检 MUST 把「verdict = shifted、参考档为 audio、尚未评估过自动校正」的历史校验记录选为补课候选。对每条候选 MUST 跳过「字幕内容与路径未变则无需重检」的跳过判据，重新执行完整校验并在得到结论后按既有自动校正门槛处理。每条记录 MUST 最多被补课评估一次：无论结果是已平移、门槛不足（低置信 audio 会按自动降级要求转 unverifiable，非 audio/备份跳过/平移失败保持 shifted 并记标记），都 MUST 记录「已评估」标记；带标记的 shifted 记录 MUST 不再被补课候选选中。任何一次新的校验结论写入（含平移后的重检）MUST 清除该标记。自动校正关闭时 MUST 不启用补课，候选选择与既有行为完全一致；参考档不是 audio 的 shifted 记录 MUST 不进入补课候选。升级到本策略时 MUST 通过一次性数据迁移清空旧 shifted 记录的已评估标记，使其自动重新进入补课队列一次。

#### Scenario: 旧的 shifted 记录把握够 → 自动修好

- GIVEN 自动校正已启用，某条历史记录为 audio 档 shifted（offset = −2900ms），字幕文件自那次检测后未变，且从未评估过自动校正
- WHEN 巡检运行到该条
- THEN 该条被重新校验（不因内容哈希未变而跳过），得到满足自动校正门槛的新结论后执行平移、保留 `.scout-backup` 并重检落库；该条被标记为已评估

#### Scenario: 旧的 shifted 记录把握不够 → 只试一次，原记录保留

- GIVEN 自动校正已启用，某条历史记录为 audio 档 shifted，重新校验得到的结论不满足自动校正门槛（如两窗差 501~600ms 或单窗 r 不足）
- WHEN 巡检运行到该条
- THEN 字幕原文件不被修改；校验记录不再保留 shifted，而是按自动降级要求改写为 unverifiable（detail 含 low-confidence shifted 与跳过原因，reason = low_confidence_shifted），之后按低置信降级要求收口为终态、不再周期复检；若参考档不是 audio 或已有备份/平移失败，则记录保持 shifted 并补上已评估标记，不再被补课候选反复重检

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

### Requirement: 低置信 audio shifted 自动降级为 unverifiable

自动校正启用时，任何 audio 档 `shifted` 结论若按自动校正门槛判为不适合自动校正（含两窗差 >500ms、单窗强度不足、偏移 <300ms、缺结构化窗口证据等），自动校正执行器 MUST 不动字幕文件，并把该条校验记录改写为 `verdict='unverifiable'`（offset/score 置空、referenceTier 保留 audio、subtitle_path 与 subtitle_hash 沿用或补齐、detail 以 `low-confidence shifted (auto-correct skipped: <原因>);` 开头并保留原 detail，reason 写 `low_confidence_shifted`）；该条 MUST 以终态收口（`recheck_at` 为空），不再进入 7 天周期复检。该降级 MUST 输出可读日志。非 audio 档 shifted MUST NOT 被降级。

#### Scenario: 两窗差 600ms 的低置信 audio shifted 自动降级

- GIVEN 自动校正已启用，audio 档 shifted，offset = −4100ms，两窗 −3800/−4400ms（差 600ms > 500ms）
- WHEN 自动校正判定不适用
- THEN 不调用平移与重检；校验记录写入 unverifiable（reason = low_confidence_shifted），detail 含 `low-confidence shifted` 与 `audio windows disagree`；日志含 `downgraded to unverifiable`

#### Scenario: 缺结构化窗口证据的旧 audio shifted 也降级

- GIVEN 自动校正已启用，audio 档 shifted 但 outcome 无 audio.windows 证据
- WHEN 自动校正判定不适用
- THEN 不修改字幕文件；记录改写为 unverifiable 并保留原因（no structured audio window evidence，reason = low_confidence_shifted）

#### Scenario: 非 audio 档不降级

- GIVEN 自动校正已启用，sibling 或 embedded 档 shifted 不满足门槛
- WHEN 自动校正判定不适用
- THEN 不写新校验记录，记录保持原样
