# 设计：到点字幕补漏自动拉起（#43 / C4）

## 改动点

1. `src/v2/daemonV2.ts`
   - 新增导出常量 `SUBTITLE_BACKFILL_MIN_INTERVAL_MS = 30 * 60 * 1000`。
   - `DaemonV2Deps` 增可选 `subtitleBackfillMinIntervalMs?: number`（仅测试注入冷却）。
   - 类字段 `lastSubtitleBackfillAt: number | null = null`。
   - 新增 `private async maybeRunDueSubtitleBackfill(): Promise<boolean>`：
     - 守卫：`stopping`、`workPermitted`、冷却（`now - lastSubtitleBackfillAt < interval` → 返回 false）。
     - 调 `reviewParkedOnce()`（与巡检阶段 2.6 同一方法，失败 try/catch 隔离）。
     - `listSubtitleQueue(db, writableRoots(), now, {})`（自然取件口径：自动滤退避、排除停牌）；
     - 非空 → 记录 `lastSubtitleBackfillAt = now`、打日志 `字幕补漏: N 个作品 / M 个到点文件 → 自动开始`、emit activity、`await runSubtitleQueue(queue)`（包 try/catch 隔离）。
   - `mainLoop` 在按需取件分支之后、`idleSleep` 之前调用：
     ```ts
     if (!this.stopping) {
       try { await this.maybeRunDueSubtitleBackfill() } catch (e) {
         this.deps.log(`warn: 字幕补漏检查失败（隔离，下拍重试）: ${String(e)}`)
       }
     }
     ```
   - 为什么不在 `runInspection` 里：本改动只处理「到点补漏」这一小撮，不需要全库扫描 + 识别；复用 `runSubtitleQueue` 保证与巡检字幕阶段、按需取件同一套记账/事件/沙盒保护。为什么放在按需取件之后：人工点名的按需请求优先；主循环单线程串行，天然不与 `runInspection` / 另一拍并发。

2. 测试 `src/v2/daemonV2.test.ts`
   - 到点（`recheck_after <= now`）自动取件：闸关死（`inspectEveryMs=MAX_SAFE_INTEGER`，`last_inspect_at=now`）、`maintenanceTickMs=1`，不调 `requestInspect`/手动接口，worker 被自动调用。
   - 未到点（`recheck_after > now`）不触发，worker 不被调用。
   - 停牌到点（`sub_status='unsolvable'` + `recheck_after <= now`）被放回 NULL 并在同一拍被 worker 取走。
   - 冷却限流：固定 `now`，注入较短冷却；直接调用 `maybeRunDueSubtitleBackfill()` 两次（把 `runSubtitleQueue` 替换为不写库的 spy 以保持行仍到点），第一次 true、第二次 false，spy 只调一次。
   - `workPermitted=false` 不触发。

## 评审记录（3 轮）

**第 1 轮**
- 问题：如果直接 `requestInspect()` 会跑整轮扫描 + 识别 + 字幕，成本高且把 `last_inspect_at` 推进、打乱 12h 自然巡检节奏。→ 改为直接复用 `runSubtitleQueue` 只跑到点字幕队列，不碰巡检闸。
- 问题：停牌 `unsolvable` 行不满足 `sub_status IS NULL`，只调 `listSubtitleQueue` 永远选不到到点停牌行。→ 补漏前调用既有 `reviewParkedOnce()`。
- 问题：某行若因 bug 没写回 `recheck_after`，每 5 分钟一拍会变热循环烧 LLM。→ 加 30 分钟冷却（`lastSubtitleBackfillAt`）+ 测试钉住。

**第 2 轮**
- 问题：`reviewParkedOnce()` 自身抛错会不会打断补漏/主循环？→ 单独 try/catch 隔离，日志 warn 后继续（与巡检阶段 2.6 同口径）。
- 问题：会不会和刚启动/正在进行的巡检或按需取件并发抢同一作品？→ 调用点在主循环内、按需取件分支之后，主循环严格串行；巡检进行中不会回到该点。`runSubtitleQueue` 内部有作品级检查与既有互斥。
- 问题：`workPermitted=false`（未配置密钥）时不应跑付费字幕工作流。→ 方法入口检查 `this.deps.workPermitted?.() ?? true`，false 直接返回。
- 问题：冷却值测试依赖时间；`now` 固定时是否可靠？→ 用 `deps.now` 固定 + `subtitleBackfillMinIntervalMs` 注入；两次调用同一 `now`：第二次差 0 < interval 返回 false，确定。

**第 3 轮**
- 问题：日志是否足够线上验证不用手工查库？→ 触发时打 `字幕补漏: ... → 自动开始`，失败 warn 带原因；activity 事件带 `subtitleBackfill: 'start'`。
- 问题：`lastSubtitleBackfillAt` 在 `runSubtitleQueue` 之前置位，若中途抛错也会等 30 分钟是否合理？→ 是，避免故障时每拍重试；且 `runSubtitleQueue` 内部逐作品已有 try/catch 与退避写回，行级结果仍正确。
- 问题：文档/矩阵更新。→ `docs/capability-matrix.md` C4 行改为 🟢 并写验收读数；`docs/PRODUCT.md` 无需改口径。

## 风险与边界

- 冷却 30 分钟意味着「到点 → 自动开始」最长约 35 分钟（巡检拍 5min + 冷却）；相比原来最长 12 小时已满足「到点自动跑」。
- 不改变退避计算，不改变巡检冻结快照语义。
