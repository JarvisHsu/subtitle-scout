# subtitle-verification Delta Spec

## ADDED Requirements

### Requirement: 维护拍自动清理孤儿校验记录

守护进程维护拍 MUST 清理 `subtitle_verify` 中 `item_id` 已不在 `files` 表里的孤儿行（一次集合差集删除），并在删除条数大于 0 时输出一行可读日志（`verify sweep: 清理孤儿校验记录 N 条（item 已不在 files）`）。清理失败 MUST 被隔离（只记 warn，不阻塞维护拍与巡检）。当 `files` 表不存在或 `files` 为 0 行时 MUST NOT 删除任何校验记录。

#### Scenario: 孤儿行被自动清理，有 files 行的记录保留

- GIVEN `subtitle_verify` 有两条 unverifiable 行：A 的 item_id 在 `files` 里有对应行，B 的 item_id 不在 `files` 里
- WHEN 维护拍执行清理
- THEN 只有 B 被删除，A 保留；返回删除条数 1 并输出清理日志

#### Scenario: files 为空或无 files 表时不误删

- GIVEN `files` 表存在但为 0 行（或数据库没有 `files` 表），`subtitle_verify` 有行
- WHEN 维护拍执行清理
- THEN 不删除任何校验记录（返回 0）
