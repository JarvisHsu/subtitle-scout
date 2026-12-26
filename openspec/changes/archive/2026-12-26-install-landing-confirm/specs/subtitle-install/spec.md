# subtitle-install Delta Spec

## ADDED Requirements

### Requirement: 装盘后的落盘确认与失败重试

`install_subtitle` 在 `install()` 返回成功后 MUST 通过精确路径检查确认目标字幕文件真实存在且字节数大于 0（默认等待后 `stat`，测试可注入确认器），MUST NOT 仅凭 rename 返回值报告成功。首次确认不可见时 MUST 用保留的候选字节重新放置并重试装盘，最多 2 次尝试；重试成功 MUST 返回 `path` 并清理临时文件。所有尝试仍不可见时 MUST 返回明确 error（含目标路径与尝试次数）、MUST NOT 写入对话指纹表，CLI/worker 不得据此标记 covered。装盘前的同语言幂等门、错版时长门、H1 冲突与路径防护语义 MUST 保持不变。

#### Scenario: 首次装盘后文件不可见，重试后落盘成功

- GIVEN `install()` 第一次返回成功但目标路径 `stat` 不可见
- WHEN 重试以保留字节再次装盘后目标路径可见且字节数 > 0
- THEN `install_subtitle` 返回 `path`（无 error），临时重试文件被清理

#### Scenario: 重试耗尽仍不可见 → 返回错误且不记账

- GIVEN 两次装盘尝试后目标路径都不可见
- WHEN `install_subtitle` 返回
- THEN 返回 error（含 `not visible` 与尝试次数），不返回 `path`，对话指纹表不写入该条目

#### Scenario: 正常可见不重试

- GIVEN 首次装盘后确认可见
- WHEN `install_subtitle` 返回
- THEN 只尝试一次，返回 `path`

#### Scenario: 冲突语义不变

- GIVEN 目标路径已存在同名文件
- WHEN `install_subtitle` 执行
- THEN 仍按 H1 返回既有冲突 error，不覆盖、不重试、不写指纹表
