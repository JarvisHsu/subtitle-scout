# subtitle-backfill Specification

## Purpose

定义到点字幕补漏的自动触发、停牌行恢复与冷却限流：到点的退避/停牌复查条目由守护进程主循环自动拉起既有字幕工作流处理，不依赖人工接口或 12 小时巡检节奏。

## Requirements

### Requirement: 到点字幕补漏的自动触发与限流

守护进程 MUST 在主循环的每一拍自动检查到点的字幕补漏工作：到点的停牌复查行 MUST 先被放回队列，随后 MUST 用既有取件口径选出到点的字幕队列并交给既有字幕工作流执行，不得要求任何 HTTP 接口或人工触发。自动补漏 MUST 仅在 `workPermitted=true` 且未停止时运行；两次自动补漏之间 MUST 至少相隔 30 分钟（可注入配置仅用于测试）以防热循环。未到点的退避行 MUST NOT 被选中。

#### Scenario: 到点的退避条目自动开始处理

- GIVEN 一条 `needs_subtitle=1`、`sub_status IS NULL`、`recheck_after <= now` 的文件，且自然巡检闸未到期
- WHEN 守护进程主循环进入空闲拍
- THEN 不调用任何手动接口，字幕工作流在下一拍内自动开始处理该作品并落库结果

#### Scenario: 退避未到点不触发

- GIVEN 文件 `needs_subtitle=1`、`sub_status IS NULL`、`recheck_after > now`
- WHEN 主循环进入空闲拍
- THEN 不触发自动补漏，字幕工作流不被调用

#### Scenario: 到点的停牌行先放回再自动处理

- GIVEN 一条 `sub_status='unsolvable'` 且 `recheck_after <= now` 的文件
- WHEN 自动补漏检查运行
- THEN 该行先被放回 `sub_status=NULL` 并被同一拍的字幕队列选中处理

#### Scenario: 冷却期内不重复触发（限流）

- GIVEN 上一次自动补漏发生在 30 分钟内且仍有到点条目
- WHEN 主循环再次进入空闲拍
- THEN 不再开始新的自动补漏，直到冷却期结束

#### Scenario: workPermitted=false 时不触发

- GIVEN `workPermitted=false` 且存在到点条目
- WHEN 主循环进入空闲拍
- THEN 不触发自动补漏，不调用字幕工作流
