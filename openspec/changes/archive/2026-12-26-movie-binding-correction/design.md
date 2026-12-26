# 设计：电影认片错绑自动发现与纠正（#45 / C2）

## 改动点

1. `src/v2/identify.ts`
   - `IDENTIFY_GATE_VERSION` 2→3（v3：年份容差 1、已绑定复核、电影机械快速路）。
   - `verifyEvidence` 电影文件年份门容差 `<=2` → `<=1`。
   - 新纯函数 `movieTitleFromFilename(filename)`：按 `[.\s_]+` 切 token；跳过首位年份 token（保留 1917 这类片名年份），遇到后续 4 位年份或质量词（2160p/1080p/4k/uhd/bluray/web/...）截断；年份取 `yearsFromFilename` 最后一个。
2. `src/v2/identifyScheduler.ts`
   - `reverifyBoundMovieYears(db, now, log?)`：`SELECT files JOIN works ON movie WHERE gate IS NULL OR gate < current`；文件名年份集合非空且作品年份非空且无 ±1 匹配 → 解绑（work_id/work_id_source/identify_gate_version 置空，attempt=0/next_retry_at=NULL/last_error=NULL）；否则盖 `IDENTIFY_GATE_VERSION`。返回 `{unbound, stamped}`；日志含「绑定复核」。
   - `runIdentifyWorkDir` 在 `writeIdentified` 定义后、调用 `deps.runIdentify` 前插入机械快速路：
     - 查本 work_dir `work_id IS NULL` 文件；筛选 `season IS NULL && episode IS NULL` 且 `movieTitleFromFilename` 同时给出 title/year 的条目。
     - 对每个条目 `tmdb.search('movie', title, year)`，取前 5 个 hit → `getDetails('movie', id)` → 构造 `TmdbEvidence` → `verifyEvidence(evidence, {dirName, fileCount:1, seasons:[], hasSeasonDirs:false, fileTitles:[title], looseFileTitles:[title], fileYears:[year], dirHasSeasonToken:false}, title, details.chineseTitles)`；通过则 `writeIdentified({tmdbId, isTv:false, title, files:[{filename, season:null, episode:null}]})`。
     - 只要 `bound.length>0` 即 return `{tmdbId: 第一个绑定 id, title, reason: 'mechanical movie bind (n/m)'}`（不调用 LLM，防止整目录 facts 覆盖）；全部失败则落回 LLM。
3. `src/v2/daemonV2.ts`
   - 启动 boot 段（judge 前）调用 `reverifyBoundMovieYears`；若 `unbound>0` 日志「绑定复核解绑 N 条电影 → 排队一轮巡检自动重认」并置 `this.inspectRequested = true`。
   - `runInspectionInner` 阶段 2 识别队列前再调用一次（覆盖运行期 gate 版本变化/新解绑场景）。

## 评审记录（3 轮）

**第 1 轮**
- 问题：为什么不用 LLM 逐文件识别而是机械 TMDB 搜索？→ 合集每文件单独跑 LLM 成本高且提示词按目录设计，容易受合集目录名干扰；机械搜索+证据门确定性可测试，且正好把「年份+片名」两个独立证据都用上。匹配不到会落回原 LLM，不劣化既有路径。
- 问题：`parseFilename` 能否用于抽电影片名？→ 实测 `Spider-Man.2.2004…` 被 parseFilename 判成剧集绝对集号 2（isTv=true）、`Spider-Man.2002…` 标题混入 2002 UHD，所以新增电影专用 `movieTitleFromFilename`，不动 parseFilename 以免影响剧集。
- 问题：已绑定的旧行如何触发复核？→ `reverifyBoundMovieYears` 按 gate 版本筛选（电影行）；启动与每轮巡检前运行；解绑后 boot 自动排队一轮巡检（`inspectRequested=true`），非人工触发。

**第 2 轮**
- 问题：整目录 writeIdentified 的证据门会不会把正确候选拒掉或让错候选通过？→ 候选先用单文件 scoped facts 选取（只含自己那年/片名），确保选对；writeIdentified 再用整目录 facts 跑一次现有核验（movies 走 looseFileTitles + movie 结构腿，fileYears 全集包含正确年份），作为第二道防线。已验证 Spider-Man 2004 候选 558 通过、557 被单文件年份门拒。
- 问题：机械绑成一部分、其余失败怎么办？→ 只要 bound>0 就返回，避免 LLM 用整目录 facts 把已绑文件覆写；失败文件保持未绑定，下轮巡检再试（日志 partial 列出）。
- 问题：回退路径是否受影响？→ 机械 targets 为空（如剧集、无年份命名）或全部失败时不 return，继续原 `runIdentify`；既有测试 tmdb.search 返回 [] 自动落回，全部通过。

**第 3 轮**
- 问题：`reverifyBoundMovieYears` 解绑时把 attempt/next_retry/last_error 复位是否合理？→ 是，解绑后应被视为全新待识别行；gate=NULL 让队列选中。对原本 404 或其他状态行只影响电影且 gate 落后的绑定行。
- 问题：年份容差 2→1 会不会误伤合法老电影（电影节年份差 2）？→ 电影文件名年份是发行/发布命名，通常等于 TMDB 年份或差 1；差 2 的极端情形被解绑后机械/LLM 仍可重认回同作品？若 TMDB 年份确实差 2 会被门再次拒——这是已知取舍：#45 明确要拦住 Spider-Man 2004 vs 2002，同类同名续集差 2 年最常见；跨 1 年保留容差覆盖绝大多数。
- 问题：文档/矩阵/测试 → 新测试文件 identifyCollection.test.ts + identify.test 补充；能力矩阵 C2 更新；PRODUCT 无需改口径（C2 已描述合集/年份正确绑定与自动纠正）。

## 风险与边界

- 机械快速路只覆盖“文件名含 4 位年份”的电影；无年份命名落回 LLM。
- 解绑后若正确作品也匹配不到（TMDB 无该片/命名异常），会一直按识别退避重试，属既有未识别路径。
- TV 不在本次修复范围。
