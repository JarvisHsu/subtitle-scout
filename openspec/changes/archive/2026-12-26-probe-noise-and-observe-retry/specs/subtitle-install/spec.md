# subtitle-install Delta Spec

## ADDED Requirements

### Requirement: 装盘后未确认的复核按阶梯逐步拉长

装盘后复核连续未命中目标语言字幕时，MUST 按阶梯排下一次复核而不是第二次就跳到 7 天：
用 `files.sub_observe_misses` 记录连续未命中次数（NULL 视为 0）。处于装盘哨兵（`sub_recheck_at === 0`）的负观察
MUST 排 `now + 5 分钟` 并记 `sub_observe_misses = 1`；计数为 1 / 2 / 3 时负观察 MUST 分别排
`now + 30 分钟 / 2 小时 / 1 天` 并把计数加 1；计数 `>= 4` 时负观察 MUST 回到常规 `now + 7 天` 并把计数清零。
任意一次正观察 MUST 写 `sub_status='covered'`、`sub_recheck_at = now + 7 天`、`sub_observe_misses = 0`。
装盘回写（`markInstalled`）写哨兵 0 时 MUST 同时把 `sub_observe_misses` 清 0。
非哨兵且计数为空或 0 的普通行负观察 MUST 保持既有的 `now + 7 天` 行为。

#### Scenario: 首次未命中排 5 分钟并记一次

- GIVEN 某行 `sub_recheck_at = 0`（装盘哨兵），本次观察未命中目标语言字幕
- WHEN 观察写入排期
- THEN `sub_recheck_at = now + 5 分钟`，`sub_observe_misses = 1`，`sub_status` 保持 `NULL`

#### Scenario: 阶梯逐级拉长

- GIVEN 某行 `sub_observe_misses` 分别为 1 / 2 / 3 且 `sub_recheck_at != 0`，本次观察仍未命中
- WHEN 观察写入排期
- THEN `sub_recheck_at` 分别排到 `now + 30 分钟 / 2 小时 / 1 天`，`sub_observe_misses` 分别变为 2 / 3 / 4

#### Scenario: 阶梯走完回到 7 天

- GIVEN 某行 `sub_observe_misses >= 4`，本次观察仍未命中
- WHEN 观察写入排期
- THEN `sub_recheck_at = now + 7 天`，`sub_observe_misses = 0`

#### Scenario: 阶梯中任意一次看到字幕即结束

- GIVEN 某行处于阶梯中（如 `sub_observe_misses = 2`），本次观察命中目标语言字幕
- WHEN 观察写入
- THEN 写 `sub_status='covered'`、`sub_recheck_at = now + 7 天`、`sub_observe_misses = 0`

#### Scenario: 普通行不受影响

- GIVEN 某行 `sub_recheck_at` 非 0（常规到点复核）且 `sub_observe_misses` 为空或 0，本次观察未命中
- WHEN 观察写入排期
- THEN `sub_recheck_at = now + 7 天`，`sub_observe_misses` 为空或 0

#### Scenario: 新装盘清零计数

- GIVEN 某行此前留有非零的 `sub_observe_misses`
- WHEN 装盘回写（`markInstalled`）写入哨兵 0
- THEN `sub_recheck_at = 0` 且 `sub_observe_misses = 0`
