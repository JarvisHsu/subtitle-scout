# 设计：目录探测删除基线 + 装盘后复核阶梯

## 背景与根因

### A. 目录变更探测每拍误报（issue #32）

- 入口：`src/v2/daemonV2.ts` 主循环每拍调用 `probeRootsChangedAsync(0)`（浅档），每 30 分钟调用一次
  `probeRootsChangedAsync(2)`（深档）；有变化就 `requestScan()` 踢一脚扫描。
- `probeRootsChangedAsync` 末尾把本趟 `sig`（`d<depth>:<dir>` → 名字列表拼串）合并进 `this.rootProbeSig`：
  `next = new Map(prev); for ([k,v] of sig) next.set(k,v)`。**只有 set、没有 delete**。
- 变化判据里有一条 `for (const k of prev.keys()) if (k.startsWith(prefix) && !sig.has(k)) changed.push(...)`。
  被删除的目录不在 `sig` 里，但永远留在 `prev` 里 ⇒ 每一趟都被判为「消失 → 变化」。
- 当前线上：12-25 00:58 删了 3 个顶层目录，之后每 5 分钟固定报「3 处变化」，约 270+ 次空扫。

### B. 装盘后复核只给一次 5 分钟机会（issue #33）

- 装盘回写 `subtitleScheduler.markInstalled` 把 `sub_recheck_at = 0`（立即复核哨兵）。
- `daemonV2.observeSubtitle` 负观察时：`sub_recheck_at === 0` → 排 `now + 5 分钟`；其余 → 排 `now + 7 天`。
- 网盘挂载（rclone `--dir-cache-time 30s` + AList/夸克列表延迟）实测可能 >5 分钟甚至 >10 分钟才列得到新文件。
  5 分钟后的 B 档观察仍然看不到时，哨兵已被改写为 `now+5min`，于是直接落 7 天（12-31），
  `sub_status` 一直 NULL、界面显示缺字幕；`recheck_after` 次日到点还会重新搜一遍。

## 方案

### A. 基线清理（`daemonV2.probeRootsChangedAsync`）

1. BFS 里在 `listNames(item.dir)` 成功时顺手把排序后的名字数组记进 `listedDirs: Map<string, string[]>`。
2. 合并 `next` 后、计算 `changed` 时：
   - 对 `prev` 中「本深度前缀、`sig` 里没有」的每个键：
     - 取 `dir`、`parent = dirname(dir)`、`name = basename(dir)`，用 `listedDirs.get(parent)` 判断：
       - 父目录本趟**成功读到**、且名字列表里**已没有** `name` → 判定已删除：
         从 `next` 删除该键 **以及 `dir + sep` 前缀的所有子孙键**；`changed.push(dir)`（只报顶层这一条）。
       - 父目录没读到（`undefined`）、或名字仍在列表里（只是该目录自身 readdir 失败/被跳过）→ 保留旧键、不报。
     - 根目录自身的键：`dirname` 不在 `listedDirs` 里 → 天然走「保留」，不会被误删。
   - 仅处理 `prefix` 相同的键（其他深度的键归其他探测管）。
3. 新增 import：`basename`、`sep`（`node:path`）；`dirname` 已有。
4. `hadBaseline === false` 的基线段：`this.rootProbeSig = next` 后直接 return（原逻辑不变；此时 prev 无本深度键）。

### B. 复核阶梯（`observeSubtitle` + `files.sub_observe_misses` + 迁移 v50）

- 迁移 v50（`src/v2/db.ts`，条件式 ADD COLUMN，同 v49 口径）：
  `ALTER TABLE files ADD COLUMN sub_observe_misses INTEGER`（可空，NULL 等价于 0）。
  schema_version 46 → 47；`MIGRATIONS.length` 46 → 47。
- 常量（`daemonV2.ts`）：把单值 `IMMEDIATE_RECHECK_RETRY_MS = 5min` 替换为阶梯数组
  `OBSERVE_RETRY_LADDER_MS = [5min, 30min, 2h, 1d]`（下标 0..3），7 天沿用 `SUB_RECHECK_INTERVAL_MS`。
- `observeSubtitle` 负分支：
  1. 读 `SELECT sub_recheck_at, sub_observe_misses FROM files WHERE path = ?`（try/catch，查不到按普通行）。
  2. `sentinel = sub_recheck_at === 0`；`misses = sub_observe_misses ?? 0`。
  3. 计算：
     - `sentinel` → `nextAt = now + ladder[0]`，`nextMisses = 1`；
     - `1 <= misses <= 3` → `nextAt = now + ladder[misses]`，`nextMisses = misses + 1`；
     - 其余（普通行，或 `misses >= 4`）→ `nextAt = now + 7d`，`nextMisses = 0`。
  4. 单条 UPDATE（原子写，保留 covered→NULL 守卫与 updated_at 守卫）：
     ```sql
     UPDATE files
        SET sub_status = CASE WHEN sub_status = 'covered' THEN NULL ELSE sub_status END,
            sub_recheck_at = ?, sub_observe_misses = ?,
            updated_at = CASE WHEN sub_status = 'covered' THEN ? ELSE updated_at END
      WHERE path = ?
     ```
  5. 在阶梯内（sentinel 或 misses 1..3）输出一行日志：`scan: 装盘后复核未命中目标语言字幕，${delayMin} 分钟后重试: ${path}`；
     回落到 7 天那步不打日志（与变更前普通负观察一致）。
- 正观察：UPDATE 增加 `sub_observe_misses = 0`。
- `subtitleScheduler.markInstalled`：UPDATE 增加 `sub_observe_misses = 0`（新装盘 = 阶梯从头开始）。

## 风险与边界

- **探测**：`listedDirs` 仅保留「本趟成功读到」的目录的名字数组，内存量小（127 目录 × 名字）；
  只对同深度键操作，不跨深度；删除目录时把子孙键一并清掉，避免孤儿键残留。
- **阶梯**：仅对「哨兵 0」或「misses ∈ [1,3]」生效；普通行（misses NULL/0 且非哨兵）行为完全不变。
  `misses >= 4` 回落 7 天并清零，避免长期占 B 档名额。每次负观察仍只写一行，无循环依赖。
- **写冲突**：SELECT 与 UPDATE 之间没有 await（Node 单线程 + better-sqlite3 同步写），与既有实现同口径。
- **回滚**：纯加法列 + 逻辑开关都在代码里；回退镜像后旧代码不读 `sub_observe_misses`，无副作用。

## 测试计划

- `daemonV2.test.ts`：
  - probe：删除顶层目录 → 报一次 → 下一趟为空；深档删除目录同时清子孙键；读目录失败不误报删除。
  - observeSubtitle：哨兵 → 5min / misses=1；misses=1→30min/2；2→2h/3；3→1d/4；4→7d/0；阶梯中正观察 → covered+7d+0；普通行仍 7d。
- `db.test.ts`：schema_version '47'、MIGRATIONS.length 47、`sub_observe_misses` 列存在且默认 NULL。
- 既有「用例7e」「#22 装盘后覆盖确认」保持通过。

## 评审记录

### 第 1 轮（审稿人视角）

1. **[P1] 简单按「不在 sig」删键会把 readdir 失败误判成删除** — 采纳：用 `listedDirs`（本趟成功读到的目录→名字数组）判断；
   只有父目录读到了且列表里没有这个名字才删。名字还在（只是该目录自身 readdir 失败）→ 保留旧值。
2. **[P1] 删掉父目录后，深档里它的子孙键会成为孤儿永远留在基线** — 采纳：删除时按 `dir + sep` 前缀一并清掉本深度的子孙键；
   `changed` 只报父目录一条，不重复报子孙。
3. **[P1] 路径分隔符不能手写 `/`** — 采纳：用 `dirname` / `basename` / `sep`（`node:path`），与建键用的 `join` 同源；
   测试断言时把 `\` 归一化成 `/`（既有 probe 测试同口径）。
4. **[P2] 根目录自身不能判成被删** — 采纳：根的父目录不在 `listedDirs` 里，自然跳过；设计里写明。
5. **[P2] 其它深度的键不能被这次清理波及** — 采纳：只遍历 `prefix` 开头的键，删除时也只删同 `prefix` 前缀的子孙键。

### 第 2 轮

1. **[P1] 阶梯需要记录「已连续没看到几次」，现有列推不出来** — 采纳：新增 `files.sub_observe_misses`（迁移 v50，可空整数，NULL=0）；
   不设 NOT NULL DEFAULT（避免老库 12 步重建），读时 `?? 0`。
2. **[P1] `markInstalled` 写哨兵时必须清零计数** — 采纳：否则重装/翻译后残留旧计数会从阶梯中段开始；`markInstalled` 与正观察都写 0。
3. **[P2] 阶梯走完后必须回落 7 天并清零，不能卡在 2 小时/1 天循环里** — 采纳：`misses >= 4` → `now + 7d`、`nextMisses = 0`。
4. **[P2] 日志别在 7 天回落那步也每轮打** — 采纳：只有阶梯内（5min/30min/2h/1d）打，回落 7 天不打（同变更前普通行）。
5. **[P2] 老的普通行（misses NULL）行为不变** — 采纳：非哨兵且 misses 0/NULL 走 `else` 分支 → 7 天；单测覆盖。

### 第 3 轮

1. **[P2] schema 版本断言散落多处** — 采纳：`db.test.ts` 全部 `'46'` → `'47'`，`MIGRATIONS.length` 46 → 47，并新增 v50 列存在/默认 NULL 用例。
2. **[P2] 老库重放迁移必须幂等** — 采纳：v50 用 `PRAGMA table_info` 判列存在再 `ALTER TABLE`（同 v49）；`db.subRecheckAt.test.ts` 的尾部重放不会炸。
3. **[P2] `submit` 的 UPDATE 里 `sub_observe_misses` 列在旧库不存在？** — 核实：`openDb` 必经迁移链；所有生产/测试路径走 `openDb`，不存在未迁移连接。
4. **[P2] 文档同步** — `README.md`（一页版）不涉及内部排期细节；`docs/manual.md` 未写此重试机制，无需改；运维 README 记 v0.2.9 行为与回归。
