# subtitle-auto-correct Delta Spec

## MODIFIED Requirements

### Requirement: 自动校正默认关闭且仅处理高置信音频档 shifted

自动校正 MUST 默认关闭，只有显式启用配置开关时才执行。启用时，只有同时满足以下条件的结论才可自动校正：判定为 `shifted`；参考档为音频能量窗口（audio）；偏移绝对值不小于 300ms（与检测侧显著偏移门对齐）；且满足以下之一——至少两个可靠窗口的偏移相差不超过 500ms 且最高相关系数不低于 0.45，或单个可靠窗口的相关系数不低于 0.55 且峰值突出度不低于 0.15。不满足条件的 `shifted` MUST 按「低置信 audio shifted 自动降级」要求处理（audio 档）或保持原记录与文件不变（非 audio 档）。

#### Scenario: 开关未启用时不改文件

- GIVEN 部署未启用自动校正开关，某条字幕校验结论为满足门槛的 shifted
- WHEN 巡检完成该条检测
- THEN 字幕文件不被修改，校验记录仍为 shifted 与原偏移量

#### Scenario: 两窗一致的中等强度命中可自动校正

- GIVEN 自动校正已启用，结论为 audio 档 shifted，offset = −3800ms，两个可靠窗口偏移 −3800/−3900ms（相差 ≤500ms），最高 r = 0.54
- WHEN 检测完成
- THEN 该条被判定为可自动校正并进入校正流程

#### Scenario: 两窗差 400ms 的实案（658）可自动校正

- GIVEN 自动校正已启用，audio 档 shifted，offset = +4400ms，两窗 4600/4200ms（差 400ms ≤ 500ms），r = 0.50/0.49（最高 ≥ 0.45）
- WHEN 检测完成
- THEN 该条被判定为可自动校正并进入校正流程

#### Scenario: 单窗弱证据不自动校正

- GIVEN 自动校正已启用，结论为 audio 档 shifted，仅单窗可靠且 r = 0.50（< 0.55），offset = −3000ms
- WHEN 检测完成
- THEN 不执行平移；该条按低置信 audio shifted 处理（自动降级为 unverifiable）

#### Scenario: 低于最小偏移门槛不自动校正

- GIVEN 自动校正已启用，audio 档 shifted，offset = +200ms（绝对值 < 300ms）
- WHEN 检测完成
- THEN 不执行平移；该条按低置信 audio shifted 处理

#### Scenario: 偏移 400ms 的实案（694）可自动校正

- GIVEN 自动校正已启用，audio 档 shifted，offset = +400ms，两窗 500/200ms 差 300ms，最高 r = 0.794
- WHEN 检测完成
- THEN 该条被判定为可自动校正并进入校正流程

#### Scenario: 非音频参考档不自动校正

- GIVEN 自动校正已启用，结论为 shifted 但参考档为 embedded 或 sibling
- WHEN 检测完成
- THEN 不执行自动平移，记录保持原样

### Requirement: 历史 shifted 旧结论的自动校正补课（每条只评估一次）

启用自动校正时，巡检 MUST 把「verdict = shifted、参考档为 audio、尚未评估过自动校正」的历史校验记录选为补课候选。对每条候选 MUST 跳过「字幕内容与路径未变则无需重检」的跳过判据，重新执行完整校验并在得到结论后按既有自动校正门槛处理。每条记录 MUST 最多被补课评估一次：无论结果是已平移、门槛不足（低置信 audio 会按自动降级要求转 unverifiable，非 audio/备份跳过/平移失败保持 shifted 并记标记），都 MUST 记录「已评估」标记；带标记的 shifted 记录 MUST 不再被补课候选选中。任何一次新的校验结论写入（含平移后的重检）MUST 清除该标记。自动校正关闭时 MUST 不启用补课，候选选择与既有行为完全一致；参考档不是 audio 的 shifted 记录 MUST 不进入补课候选。升级到本策略时 MUST 通过一次性数据迁移清空旧 shifted 记录的已评估标记，使其自动重新进入补课队列一次。

#### Scenario: 旧的 shifted 记录把握够 → 自动修好

- GIVEN 自动校正已启用，某条历史记录为 audio 档 shifted（offset = −2900ms），字幕文件自那次检测后未变，且从未评估过自动校正
- WHEN 巡检运行到该条
- THEN 该条被重新校验（不因内容哈希未变而跳过），得到满足自动校正门槛的新结论后执行平移、保留 `.scout-backup` 并重检落库；该条被标记为已评估

#### Scenario: 旧的 shifted 记录把握不够 → 只试一次，原记录保留

- GIVEN 自动校正已启用，某条历史记录为 audio 档 shifted，重新校验得到的结论不满足自动校正门槛（如两窗差 501~600ms 或单窗 r 不足）
- WHEN 巡检运行到该条
- THEN 字幕原文件不被修改；校验记录不再保留 shifted，而是按自动降级要求改写为 unverifiable（detail 含 low-confidence shifted 与跳过原因），之后按 unverifiable 7 天冷却自动重检；若参考档不是 audio 或已有备份/平移失败，则记录保持 shifted 并补上已评估标记，不再被补课候选反复重检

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

## ADDED Requirements

### Requirement: 低置信 audio shifted 自动降级为 unverifiable

自动校正启用时，任何 audio 档 `shifted` 结论若按自动校正门槛判为不适合自动校正（含两窗差 >500ms、单窗强度不足、偏移 <300ms、缺结构化窗口证据等），自动校正执行器 MUST 不动字幕文件，并把该条校验记录改写为 `verdict='unverifiable'`（offset/score 置空、referenceTier 保留 audio、subtitle_path 与 subtitle_hash 沿用或补齐、detail 以 `low-confidence shifted (auto-correct skipped: <原因>);` 开头并保留原 detail）；随后该条按既有 unverifiable 7 天冷却自动重检。该降级 MUST 输出可读日志。非 audio 档 shifted MUST NOT 被降级。

#### Scenario: 两窗差 600ms 的低置信 audio shifted 自动降级

- GIVEN 自动校正已启用，audio 档 shifted，offset = −4100ms，两窗 −3800/−4400ms（差 600ms > 500ms）
- WHEN 自动校正判定不适用
- THEN 不调用平移与重检；校验记录写入 unverifiable，detail 含 `low-confidence shifted` 与 `audio windows disagree`；日志含 `downgraded to unverifiable`

#### Scenario: 缺结构化窗口证据的旧 audio shifted 也降级

- GIVEN 自动校正已启用，audio 档 shifted 但 outcome 无 audio.windows 证据
- WHEN 自动校正判定不适用
- THEN 不修改字幕文件；记录改写为 unverifiable 并保留原因（no structured audio window evidence）

#### Scenario: 非 audio 档不降级

- GIVEN 自动校正已启用，sibling 或 embedded 档 shifted 不满足门槛
- WHEN 自动校正判定不适用
- THEN 不写新校验记录，记录保持原样
