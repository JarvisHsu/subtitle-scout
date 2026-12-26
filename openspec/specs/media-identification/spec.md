# media-identification Specification

## Purpose

定义电影认片的错绑防线与自动纠正：文件名年份冲突门容差 1 年、已绑定电影按年份自动复核解绑重认、单片/多电影合集按文件机械 TMDB 搜索并用单文件证据门逐文件绑定（失败落回 LLM）。

## Requirements

### Requirement: 电影文件名年份冲突门容差收窄为 1 年

电影（`mediaType='movie'`）候选年份与文件名年份集合做冲突门时，MUST 仅在存在至少一个文件名年份与候选年份相距不超过 1 年时放行；没有任何文件名年份落在 ±1 年内 MUST 拒绝（`year mismatch`）。TV 不受该门约束。

#### Scenario: 同名续集相差 2 年被拒

- GIVEN 候选 Spider-Man (2002)，文件名 `Spider-Man.2.2004...`（fileYears=[2004]）
- WHEN 证据门核验
- THEN 返回失败并包含 year mismatch

#### Scenario: 跨年上映相差 1 年放行

- GIVEN 候选年份 2004，文件名年份 2005
- WHEN 证据门核验
- THEN 不因年份门拒绝，继续后续结构证据

### Requirement: 已绑定电影的年份复核与自动解绑

守护进程启动与每轮巡检阶段 2 之前 MUST 对「已绑定且 `works.media_type='movie'`、`identify_gate_version` 落后于当前门」的文件按文件名年份与作品年份（±1 年）复核：不符 MUST 自动解绑（work_id、work_id_source、identify_gate_version 置空，attempt/next_retry_at/last_error 复位）使其回到识别队列；相符 MUST 盖当前 gate 版本戳且不重复处理。启动复核若产生解绑 MUST 自动排队一轮巡检重认，不依赖人工接口。

#### Scenario: Spider-Man 合集中续集被解绑、正确的 2002 保留

- GIVEN 3 个文件均绑 tmdb:557 (2002)、gate=2，文件名年份 2002/2004/2007
- WHEN 复核运行
- THEN 2004/2007 两个解绑且 gate 置空；2002 文件保留绑定并盖章到当前 gate 版本

#### Scenario: Punisher 2008 被解绑

- GIVEN `Punisher.War.Zone.2008...` 绑 tmdb:7220 (2004)、gate=1
- WHEN 复核运行
- THEN 该行解绑回识别队列，日志含「绑定复核: 解绑」

#### Scenario: 已盖章行幂等跳过

- GIVEN 电影行 gate 已是当前版本
- WHEN 复核运行
- THEN 不修改该行

### Requirement: 电影机械识别快速路（单片/合集逐文件绑定）

识别工作台对未绑定、无季集号、且文件名能机械抽出片名与年份的文件，MUST 逐文件用 TMDB movie 搜索 → 详情 → 证据门（单文件 scoped facts：fileCount=1、仅该文件年份与片名）核验，命中即以同一写库路径绑定该文件；合集内不同文件 MUST 各自绑定到各自作品，不得整目录共用一个 work_id。只要至少绑定一个文件 MUST 返回成功且不再调用 LLM（避免整目录 facts 覆写）；全部机械匹配失败 MUST 落回既有 LLM 识别路径。`1917.2019` 这类片名含年份的文件名 MUST 取最后一个 4 位年份为发行年。

#### Scenario: 蜘蛛侠三部合集逐文件绑定

- GIVEN 合集目录 3 个未绑定文件 Spider-Man 2002/2004/2007，TMDB 搜索/详情可匹配
- WHEN 识别工作台处理该目录
- THEN 三个文件分别绑定 tmdb:557/558/559、gate 盖当前版本，LLM 未被调用

#### Scenario: Punisher 搜索结果混入 2004 版仍绑到 2008 版

- GIVEN 未绑定文件 `Punisher.War.Zone.2008...`，搜索返回 2004 与 2008 两个候选
- WHEN 机械核验
- THEN 2004 候选被单文件年份门拒绝，绑定 Punisher: War Zone (2008)，不调用 LLM

#### Scenario: 机械匹配不到时落回 LLM

- GIVEN 未绑定电影文件，TMDB 搜索无结果
- WHEN 识别工作台处理
- THEN 继续调用既有 LLM 识别路径，行为不变

### Requirement: 绑定复核触发的自动巡检按自然口径滤退避

由绑定复核解绑后自动补跑的巡检 MUST 按自然巡检口径取件（滤掉退避窗未到的字幕/翻译条目），MUST NOT 顺带重跑用户退避中的字幕或翻译；人工显式请求的巡检（`requestInspect` / 手动点火）MUST 保持原有含退避语义不变。

#### Scenario: 解绑触发的巡检不重跑退避字幕

- GIVEN 绑定复核解绑了一条电影，库中另有一条 `needs_subtitle=1` 且 `recheck_after` 在未来的字幕行
- WHEN 自动补跑巡检进入字幕阶段
- THEN 退避中的字幕行不被选中，字幕 worker 不被调用

#### Scenario: 人工 requestInspect 仍含退避

- GIVEN 用户调用 `requestInspect()` 手动点火
- WHEN 巡检进入字幕阶段
- THEN 仍按既有语义包含退避窗内的条目
