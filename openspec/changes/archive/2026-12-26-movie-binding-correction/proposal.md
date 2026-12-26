# 提案：电影认片错绑自动发现与纠正（合集逐文件 / 年份相近）（C2 / #45）

## 背景

- 蜘蛛侠三部合集目录（3 个文件：2002/2004/2007）12-25 入库，整目录共用一次识别结果，3 个全绑到 `tmdb:557`《Spider-Man 2002》；同目录的 2004/2007 两部其实各有独立作品（558/559），且同目录单选子目录里的同名两部反而认对了。
- `Punisher.War.Zone.2008` 绑着 `tmdb:7220`《The Punisher 2004》，`identify_gate_version=1`——v2 加了文件名年份冲突门，但**只拦新绑定**；`listIdentifyQueue` 只选 `work_id IS NULL`，已绑定的错行永远不会被重新核验，gate 版本升级对它无效。
- 识别机制是「一个 work_dir 认一个作品、整目录文件共用 work_id」，多电影合集天然会把续集绑到第一部。

## 想怎么改

1. **认片门 v3**（`IDENTIFY_GATE_VERSION = 3`）：电影文件名年份冲突门容差 2→1（同名续集如 2004 vs 2002 不再以「差 2 年」放行；跨年上映差 1 年仍容）。
2. **已绑定电影按文件名年份复核**：新增 `reverifyBoundMovieYears`——对 gate 版本落后的已绑定电影行，按文件名年份与作品年份（±1）比对：不符 → 自动解绑（work_id/source/gate 清空、重试字段复位）回识别队列；相符 → 盖当前 gate 版本戳。启动 boot 与每轮巡检阶段 2 前各跑一次；boot 解绑后自动置位 `inspectRequested`，立刻跑一轮巡检重认（无需人工触发）。
3. **电影机械识别快速路**：识别工作台对「无季集号 + 文件名可机械抽出片名与年份」的未绑定文件，逐个查 TMDB movie 搜索 → 详情 → 证据门（**单文件 scoped facts**：只含该文件自己的年份与片名，避免整目录年份集合掩护错绑）→ 复用同一写库路径（writeIdentified）绑定。合集内每个文件各自认、各自绑；只要绑成至少一个就返回（不让下游 LLM 用整目录 facts 再覆盖）；一个都没绑成才落回既有 LLM 路径。
4. 新增纯函数 `movieTitleFromFilename`（按分隔符切 token，遇到年份/质量词截断；片名本身是年份如 `1917.2019` 取后一个年份）。
5. TV 不受影响（单集文件名年份是播出年）；已盖章到 v3 的行不再重复复核（幂等）。

## 不在本次范围

- 不改 TMDB 客户端/搜索排序；不改 LLM prompt；不做跨目录整理。
- 只处理电影（`works.media_type='movie'`）的年份错绑；剧集错绑/别名问题保留既有 gate 与人工路径。

## 验收

- 单测：`movieTitleFromFilename`（Spider-Man 2/3、Punisher、1917.2019）；`reverifyBoundMovieYears`（蜘蛛侠 2/3 续集与 Punisher 解绑、2002 正确行盖章、幂等）；机械绑定（合集 3 文件分别 557/558/559 且不调 LLM；Punisher 搜索结果中 2004 被拒、绑到 2008；无结果落回 LLM）。
- 线上回归：升级启动后不手工改库/不手工触发，Punisher 与蜘蛛侠两种错绑被自动纠正（Punisher → 正确的 Punisher: War Zone 2008；739/741 → 558/559），全库无新增错绑。
- `docs/capability-matrix.md` C2 行更新。
