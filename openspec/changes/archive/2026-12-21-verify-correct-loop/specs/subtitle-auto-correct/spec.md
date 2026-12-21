# subtitle-auto-correct Delta Spec

## Purpose

定义高置信时间轴偏移字幕的自动校正行为：默认关闭、只处理满足严格门槛的音频档 shifted 结论，执行平移并保留备份，随后重检落库，且过程幂等、可观测、可撤销。

## ADDED Requirements

### Requirement: 自动校正默认关闭且仅处理高置信音频档 shifted

自动校正 MUST 默认关闭，只有显式启用配置开关时才执行。启用时，只有同时满足以下条件的结论才可自动校正：判定为 `shifted`；参考档为音频能量窗口（audio）；偏移绝对值不小于 500ms；且满足以下之一——至少两个可靠窗口的偏移相差不超过 300ms 且最高相关系数不低于 0.50，或单个可靠窗口的相关系数不低于 0.65 且峰值突出度不低于 0.30。不满足条件的 `shifted` MUST 保持原校验记录与字幕文件不变。

#### Scenario: 开关未启用时不改文件

- GIVEN 部署未启用自动校正开关，某条字幕校验结论为满足门槛的 shifted
- WHEN 巡检完成该条检测
- THEN 字幕文件不被修改，校验记录仍为 shifted 与原偏移量

#### Scenario: 两窗一致的中等强度命中可自动校正

- GIVEN 自动校正已启用，结论为 audio 档 shifted，offset = −3800ms，两个可靠窗口偏移 −3800/−3900ms（相差 ≤300ms），最高 r = 0.54
- WHEN 检测完成
- THEN 该条被判定为可自动校正并进入校正流程

#### Scenario: 单窗弱证据不自动校正

- GIVEN 自动校正已启用，结论为 audio 档 shifted，仅单窗可靠且 r = 0.62（< 0.65），offset = −3000ms
- WHEN 检测完成
- THEN 不执行平移，记录保持 shifted

#### Scenario: 低于最小偏移门槛不自动校正

- GIVEN 自动校正已启用，audio 档 shifted，offset = +400ms（绝对值 < 500ms）
- WHEN 检测完成
- THEN 不执行平移，记录保持 shifted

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

每次自动校正尝试 MUST 输出一行日志，包含条目标识、应用偏移量与重检后的结论（成功/失败/跳过原因）。自动校正产生的备份 MUST 能被既有撤销能力还原并重检。

#### Scenario: 日志可追踪

- GIVEN 自动校正对某条目执行
- WHEN 结束
- THEN 日志包含 auto-correct 前缀、条目 id、应用偏移量（ms）与重检结论

#### Scenario: 撤销还原原始字幕

- GIVEN 某字幕已被自动校正且备份存在
- WHEN 通过撤销接口还原
- THEN 字幕恢复为原始内容，重检与记录更新可用
