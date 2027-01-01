# subtitle-auto-correct Specification

## Purpose

定义高置信时间轴偏移字幕的自动校正行为：默认关闭、只处理满足严格门槛的音频档 shifted 结论，执行平移并保留备份，随后重检落库；启用时还要把此前留下的「已判偏但没评估过自动校正」的旧记录补课一次（每条只评估一次），且过程幂等、可观测、可撤销。

## Requirements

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

### Requirement: 自动校正必须备份、平移并重检

自动校正 MUST 按结论的偏移量平移字幕，并保留 `.scout-backup` 备份与元数据；平移完成后 MUST 使用同一校验策略重新检测并把新结论写入校验记录。平移失败时 MUST 保持原文件与校验记录不变，并记录可诊断的日志。平移成功但重检超时或抛错时，MUST 写入一条以平移后字幕内容哈希为准的 `unverifiable` 结论作为兜底，不得继续保留平移前的旧 `shifted` 记录。

#### Scenario: 校正成功并重检为 aligned

- GIVEN 满足门槛的 audio 档 shifted 字幕（offset = −3800ms）
- WHEN 自动校正执行
- THEN 字幕按偏移平移、产生 `.scout-backup`、重检结论为 aligned 并落库；日志包含条目、偏移与重检结论

#### Scenario: 平移失败保持原状

- GIVEN 平移写入失败（磁盘/网盘错误）
- WHEN 自动校正执行
- THEN 原字幕文件不被破坏，校验记录仍为 shifted，日志记录失败原因，不影响同轮其他条目

#### Scenario: 平移成功但重检超时写兜底结论

- GIVEN 平移已成功写入文件，但重检超时或抛错
- WHEN 自动校正收尾
- THEN 校验记录写入 verdict = unverifiable、subtitle_hash 为平移后文件的内容哈希、detail 说明重检失败；不再保留旧偏移量的 shifted 记录

### Requirement: 自动校正幂等且同一字幕只自动平移一次

同一字幕最多被自动校正一次：若字幕已存在 `.scout-backup` 备份 MUST 跳过自动校正；自动校正后重检结论仍为 `shifted` 时 MUST 不再自动二次平移。重复巡检不得对同一记录反复执行自动校正。

#### Scenario: 已有备份跳过

- GIVEN 字幕旁已存在 `.scout-backup`，本次校验结论满足自动校正门槛
- WHEN 自动校正判定
- THEN 不执行平移与重检，记录保持现状

#### Scenario: 重检仍 shifted 不二次平移

- GIVEN 首次自动校正平移成功，但重检结论仍为 shifted（残差超阈值）
- WHEN 该轮与后续巡检运行
- THEN 不再对该字幕执行自动平移，记录保留该 shifted 结论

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
