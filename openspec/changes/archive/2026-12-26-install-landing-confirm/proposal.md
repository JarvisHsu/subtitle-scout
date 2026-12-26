# 提案：装盘后确认真的落盘，不可见自动重试（C6 / #42）

## 背景

装盘（`install(stagedPath, finalPath)`，rename 临时字幕到目标目录）在 rclone/AList 挂载上偶发远端 MOVE 失败（`Couldn't move: copy NewObject failed: object not found` / `Failed to copy: read metadata fail`）：VFS 层 rename 立刻返回成功 → 程序以为装好、日志报 installed，但目标目录实际没有字幕文件。

12-26 实测：VisionQuest E02（02:50 装盘日志成功，rclone 10:50:38 报失败 → 缓存文件被清，11:17 重新取件才真落盘）；E07（03:27 装盘成功，rclone 11:28:49 `Rename error ... object not found` → 库保持 NULL，11:34 重取成功）。能力矩阵 C6 因此是 🔴。

## 想怎么改

- 在 `install_subtitle` 装盘成功后加「落盘确认」：默认等待一小段时间后精确 `stat(finalPath)` 检查文件存在且字节数 > 0（不再只看 rename 返回值）；测试可注入 `confirmInstall`。
- 确认不可见 → 自动重试：保留候选原始字节，重写到临时文件后再次执行 `install`（最多 2 次尝试：首次 + 1 次重试），再次确认。
- 两次都不可见 → 返回明确 error（`installed subtitle is not visible ... refusing to report success`），**不写**对话指纹表、不算成功；由 agent 换候选或留待后续自动补漏，库不会被标 covered（worker 只在成功报告里有 installed 才记账）。
- 同语言幂等门、错版时长门、H1 冲突语义、路径/符号链接防护全部保留在装盘前不变；重试临时文件用完清理。

## 不在本次范围

- 不修改 `install()` 既有 rename/EXDEV/H1 冲突逻辑。
- 不保证发现「落盘后很久才被云端删掉」的情况；那由既有装盘后复核阶梯（5m→30m→2h→1d→7d，v0.2.9）如实回退状态 + #43 自动补漏收口。
- 不做针对 rclone 的特判或手工调挂载参数。

## 验收

- 单测：首次装盘后不可见 → 自动重试成功（第二次可见）→ 返回 path；两次都不可见 → 返回 error、目录无文件、指纹表不记；已有 conflict/正常安装用例不回归。
- 线上回归：正常装盘日志出现确认成功；如再遇到 MOVE 失败，无需按需接口/人工补即可自动重试落盘（否则如实报错不静默）。
- `docs/capability-matrix.md` C6 行更新。
