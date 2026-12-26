# 提案：绑定复核自动补跑的巡检按自然口径滤退避（#45 线上回归修补）

## 背景

v0.2.14 上线后 boot 绑定复核解绑了 3 条电影，自动置 `inspectRequested=true` 排一轮巡检；但主循环的 `inspectRequested` 分支原本只给人工 `requestInspect()` 用，固定 `skipBackoffThisInspect = true`（含退避窗），导致这轮自动巡检把退避中的 Kakegurui Twin 2 集（recheck_after 已排到次日）也重跑了一遍字幕 worker。

## 想怎么改

- `daemonV2` 增 `autoInspectNoBackoff` 标志：boot 绑定复核解绑后置 `inspectRequested=true` 同时置该标志；主循环 `inspectRequested` 分支用 `skipBackoffThisInspect = !autoInspectNoBackoff` 并消费清零；人工 `requestInspect()` 明确把该标志置 false（仍含退避，既有语义不变）。
- 测试：绑定复核解绑触发自动巡检时，退避中的字幕行不被 worker 重跑（识别的机械/LLM 路径照常运行）。

## 验收

- 单测回归；上线后 boot 解绑不再顺带重跑退避字幕（日志不再出现退避行 worker 调用）。
