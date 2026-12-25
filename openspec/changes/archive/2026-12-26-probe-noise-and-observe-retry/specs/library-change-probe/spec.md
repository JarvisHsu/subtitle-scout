# library-change-probe Delta Spec

## Purpose

定义媒体库「名字级变更探测」的行为：每拍对比根目录（浅档）与定期深档的目录清单指纹，
有变化时踢一脚扫描；删除的目录必须只报一次变化并从基线中清除，不得因旧键残留每拍重复报变化。

## ADDED Requirements

### Requirement: 目录被删除只报一次变化并从基线清除

合并探测基线时，若某个旧键（目录）不在本趟结果里，只有当**它的父目录本趟成功读到、且父目录的名字列表里已经没有它**时，
MUST 认定该目录已被删除：把该目录（以及所有以它为前缀的子孙键）从基线中移除，并把该目录计为一次变化。
同一目录 MUST NOT 在后续探测中被再次计为变化。父目录本趟未成功读到、或该名字仍在父目录列表中（只是该目录自身 readdir 失败）时，
MUST 保留旧基线且不报「已删除」。根目录自身 MUST NOT 被判定为已删除。

#### Scenario: 删除顶层目录只报一次

- GIVEN 浅档基线里有 `/media/OldMovie`，本轮 `/media` 的列表里已没有 `OldMovie`
- WHEN 浅档探测运行
- THEN 结果包含 `/media/OldMovie` 一次，基线里不再保留该键
- WHEN 下一趟浅档探测运行（目录仍未出现）
- THEN 结果为空

#### Scenario: 删除目录连同其子孙键一起清除

- GIVEN 深档基线里有 `/media/Show` 与 `/media/Show/E01.mkv`，本轮 `/media` 的列表里已没有 `Show`
- WHEN 深档探测运行
- THEN 结果包含 `/media/Show`（不重复报子孙项），基线里不保留 `/media/Show` 与 `/media/Show/E01.mkv`
- WHEN 下一趟深档探测运行
- THEN 结果为空

#### Scenario: 读目录失败不算删除

- GIVEN 基线里有 `/media/Show`；本轮 `/media` 列表里仍有 `Show`，但读取 `/media/Show` 自身失败
- WHEN 浅档探测运行
- THEN 不报变化，基线保留 `/media/Show` 的原值
- WHEN 之后读取恢复且列表发生变化
- THEN 该目录按正常的变化规则报一次

### Requirement: 探测的其余判据保持不变

名字级指纹的对比口径（`d<depth>:` 前缀隔离、按深度分别建基线、新出现或名字列表变化的目录计为变化）
与检测到变化后的动作（踢一脚扫描）MUST 与本变更前完全一致；变更只影响「旧键如何清理」。

#### Scenario: 新出现目录仍报变化

- GIVEN 浅档基线已建立且不含 `/media/NewMovie`
- WHEN `/media` 列表里出现 `NewMovie`
- THEN 探测结果包含 `/media/NewMovie`，下一趟同一状态结果为空
