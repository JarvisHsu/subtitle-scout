# 设计：自动补跑巡检不滤退避（#45 修补）

- `daemonV2.ts`：新私有字段 `autoInspectNoBackoff`。boot 绑定复核 `rv.unbound > 0` 时同时置 `inspectRequested = true` 与 `autoInspectNoBackoff = true`；主循环 `inspectRequested` 分支改为 `this.skipBackoffThisInspect = !this.autoInspectNoBackoff`，随后清 `autoInspectNoBackoff = false`；`requestInspect()` 显式 `autoInspectNoBackoff = false`（人工点火含退避语义不变）。
- 测试：`daemonV2.test.ts` 新增用例：绑定电影 gate 落后被 boot 解绑后自动巡检；另一退避字幕行 `recheck_after=now+16h`；断言识别 runIdentify 被调用而 subtitleWorker 未被调用。

## 评审记录（3 轮）

**第 1 轮**：为什么会出现这个问题？`requestInspect()` 语义是「含退避」，自动补跑复用同一状态位误继承了该语义。→ 加独立布尔标志区分来源。
**第 2 轮**：并发/覆盖风险？`requestInspect()` 在 boot 置位后、主循环消费前调用会把标志置 false（按人工语义含退避，合理）；主循环消费后清零，不会影响后续自然巡检。
**第 3 轮**：测试是否真能抓住？若不修，autoInspectNoBackoff 逻辑缺失时 skipBackoffThisInspect=true → 字幕阶段会选中退避行调用 subtitleWorker → 断言失败；修复后通过。
