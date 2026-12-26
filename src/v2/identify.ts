// src/v2/identify.ts：识别 agent 的核心纯函数（新架构阶段 2）。
// Identify scheduler and worker boundary.
//
// 识别 agent 的职责（用户裁决）：
//  - 确认"这个 work_dir 是什么影视"（TMDB 身份）
//  - 批量绑定文件季集号（60 一包，身份只确认一次）
//  - 404 终态（作品真不在 TMDB → 永不重试）
//
// 本文件是**纯函数层**（标题清洗、候选生成、核验逻辑），不含 LLM 调用——
// LLM 调用在识别 worker 里（阶段 2b），这里的函数可单测。

import type { FindSubtitleBatchReport } from '../agent/findSubtitleWorker.schemas.js'

/** 从目录名提取标题候选。目录名可能带年份、{tmdb-N} 标签、乱码等。
 *  "Pulp Fiction (1994)" → "Pulp Fiction"
 *  "后室 (2026) {tmdb-1083381}" → "后室"
 *  "绝命毒师 (2008)" → "绝命毒师" */
export function titleFromDir(dirName: string): string {
  let t = dirName.trim()
  // 去掉 {tmdb-N} 标签
  t = t.replace(/\s*\{tmdb-\d+\}\s*$/i, '')
  // 去掉末尾年份 (2024) / [2024] / 2024。
  // 括号字符类含全角形态（中文文件管理器常产出）：（）= U+FF08/U+FF09 是 () 的全角，
  // 【】= U+3010/U+3011 是 [] 在中文标点里的对应形态。开闭括号各自可选且互不配对约束——
  // 实测存在混用目录名（'Invasion（2021)'），要求配对会把它们漏掉，留下孤儿括号。
  t = t.replace(/\s*[\(\[（【]?\d{4}[\)\]）】]?\s*$/, '')
  // 去掉末尾年份（无括号，如 "Show 2024"）
  t = t.replace(/\s+\d{4}\s*$/, '')
  return t.trim()
}

/** 生成 TMDB 搜索候选：主标题 + 中文变体（从目录名形态）。
 *  用于 prompt 告诉 agent 搜什么，agent 自己决定最终搜索词。 */
export function searchCandidates(dirName: string): string[] {
  const primary = titleFromDir(dirName)
  const out = new Set<string>()
  if (primary) out.add(primary)
  // 目录名本身就是候选（可能已是完整形态）
  if (dirName.trim()) out.add(dirName.trim())
  return [...out]
}

/** 双证据核验（spec: two-evidence bar）：
 *  名字匹配 + 独立结构证据（年份/类型/集数）至少一条吻合。
 *  返回是否通过。纯函数，TMDB 查询结果由调用方传入。 */
/** 识别写库门（two-evidence bar）的**判据版本**。D-4（2026-09-18），照 v45 `PARSER_VERSION`
 *  的既有机制。
 *
 *  🔴 **何时递增**：改本文件的**任何判据**（标题门、结构证据、媒体类型推断）都必须 +1。
 *
 *  **为什么需要它**：队列谓词里有 `last_error != 'tmdb-404'`，而 `tmdb-404` 是**终态**——
 *  写入它的行从此再也不进识别队列。于是"改好了判据"对**已经落在库里的假 404 行零作用**：
 *  它们被谓词永久排除，改了门也不重跑，生产库原封不动，而且连日志都不会响。
 *  这与 v45 用 parser_version 消灭的静默失效是**同一个形状**。
 *
 *  🔴 **谁写（两条路径，缺一不可）**：
 *   · `identifyScheduler.writeIdentified` 的绑定 UPDATE——识别成功、写完 `work_id` 时盖戳
 *     （记的是"我用哪套门判的"，不是"算出了什么"）。
 *   · **同文件的失败回写路径**——落 `last_error='tmdb-404'` 时**同样必须盖戳**。
 *   ⚠️ 这一条曾只写了前一条（2026-09-18 复核时改正）：只提"那条绑定 UPDATE"会让人以为
 *   写入侧只有一处，于是新增第三条失败路径时不盖戳——而**漏盖戳的后果是热循环**：
 *   该行永远满足"gate 版本落后"，于是每轮巡检都被重新入队、重跑一次识别 agent（付费 LLM），
 *   且看起来完全正常。db.ts 的 v46 entry 也记着「没有第二个写入者」，指的是**别处不许写**，
 *   不是说本文件只有一处要写——这两句话容易读混，故在此并列写清。
 *
 *  **谁读**：`listIdentifyQueue` 把 NULL 归一成 0，允许 `identify_gate_version < 本值` 的行
 *  **重新入队**一次。
 *
 *  **谁触发重跑**：就是这个队列谓词本身——不存在第二个触发器（没有 cron、没有显式重扫）。
 *  重跑仍判 404 时盖上当前版本戳 → 此后收敛，不会每轮重试。
 *
 *  ## 修订记录
 *  - v1（2026-09-18，D-4）：初版。
 *  - v2（2026-12-20，#6）：两处证据门修订——① 全语言别名进标题候选（`altTitles`，
 *    修 `Shanghai Beach` → `The Bund` 这类被 `title mismatch` 拒掉的合法识别）；
 *    ② 电影的文件名年份冲突门（`fileYears`，修 `Punisher.War.Zone.2008` 被错绑到
 *    The Punisher 2004）。旧行里被旧门误判成 `tmdb-404` 的，靠这次版本递增重新入队。
 *  - v3（2026-12-26，#45）：① 电影文件名年份容差 2→1（同年/跨 1 年容差；Spider-Man 2 (2004)
 *    不能再被 2002 版以「差 2 年」放行）；② 已绑定的电影行按文件名年份重新核验（旧绑定不再
 *    免检）：不符则解绑回队列重认；③ 只按文件名年份明确的多电影目录/单片走机械 TMDB 搜索
 *    + 证据门逐文件绑定（合集按文件各自认，不整目录共用一个 work_id）。
 */
export const IDENTIFY_GATE_VERSION = 3

export interface TmdbEvidence {
  id: string
  title: string
  originalTitle: string | null
  year: number | null
  mediaType: 'tv' | 'movie'
  episodeCount?: number
  /** #6（2026-12-20）：TMDB **全语言**别名（translations + alternative_titles 全部条目）。
   *  与 `chineseTitles` 分开：后者只收 CJK 的 zh 变体（还兼做 works.chinese_titles 的展示/
   *  搜索素材），而识别门的标题证据需要英文/地区别名才能认 `Shanghai Beach` 这类目录名。
   *  缺席 = 视为没有（旧调用点行为不变）。 */
  altTitles?: string[]
}

export interface DirFacts {
  dirName: string
  fileCount: number
  seasons: number[]   // work_dir 下出现的季号
  hasSeasonDirs: boolean
  /** D-3（2026-09-18）：该 work_dir 下**高置信**文件名解析出的标题，升为一级标题证据。
   *
   *  为什么需要它：目录名会被发布组/网盘污染（`G 爱G公寓5 (2020)`、
   *  `【高清影视之家发布 www.BEBBB.com】特洛伊[…]`），而**文件名往往是干净的**
   *  （`Ipartment.S05E01.mkv`、`Troy.2004.2160p…mkv`）。原实现只吃
   *  `titleFromDir(work_dir)`，把这条最精确的一级证据整条浪费了——生产实案：
   *  `苍穹浩瀚 全6季 4K.HDR&…` 目录名认不出，但同目录的文件名里 `The.Expanse.S01E01` 是干净的。
   *
   *  🔴 只收**高置信**（`parse_confidence === 'high'`，即有明确季集结构、title 取自
   *  `parseFilename` 的 seriesname）的条目：无结构时 `parseFilename` 会把**整个文件名清洗后**
   *  当标题，里面还混着分辨率/编码/发布组（`2160p`/`x265`/`DreamHD`），拿它当标题证据等于给
   *  幻觉开门。收紧到这里，"文件名证据"才是**比目录名更精确**而不是更松的东西。 */
  fileTitles?: string[]
  /** #21a（2026-09-23）：**低置信**文件名标题——只有**目录名腿没过**时才会被拿来救场。
   *  与 `fileTitles` 分开成两个字段是为了让"什么时候允许放宽"这件事**落在调用方**
   *  （它知道哪些标题是高置信的），而不是在判据里重算一遍 confidence。
   *  沿用 D-3 的立意：目录名被污染时，干净文件名是**唯一**能自证身份的材料。
   *  缺席 = 与以前逐字一致。 */
  looseFileTitles?: string[]
  /** D-4（2026-09-18）：目录名里带季/集标记（`全1-5季`、`Season 3`、`S01`…）——这是
   *  「该作品是剧集」的**独立结构证据**，见 `hasSeasonToken` 的完整论证。
   *  缺席 = 视为无该证据（旧调用点行为不变）。 */
  dirHasSeasonToken?: boolean
  /** #6（2026-12-20）：该 work_dir 下**文件名**里出现的年份（`yearsFromFilename` 抽出的
   *  4 位年份集合）。只用于**电影**的年份冲突门——目录名可能只写「惩罚者2」不带年份，
   *  文件名 `Punisher.War.Zone.2008...` 才带。TV 不用它：单集文件名上是**播出年**，
   *  与剧集首播年（candidate.year）可以差好几年，拿它比会误杀一切老剧的新季。
   *  缺席 = 不启用该门（旧调用点行为不变）。 */
  fileYears?: number[]
}

export function verifyEvidence(
  candidate: TmdbEvidence,
  dirFacts: DirFacts,
  targetTitle: string,
  chineseTitles: string[] = [],
): { ok: true } | { ok: false; reason: string } {
  // 🔴 2026-08-08 实测修正（PLUR1BUS/High School D×D）：纯 normalize 相等太严格，
  // 真实世界的命名变体（leetspeak 1→i、×→x、缩写、粉丝写法）会让合法匹配被拒。
  // 标题匹配降级为"模糊相关性"（显著子串重叠 ≥ 5 字符 或 首词相等）——
  // 机械层只拦"完全无关的标题"（防幻觉），不拦"合法变体"（那是 agent 双证据的职责）。
  const titleCandidates = [normalize(candidate.title)]
  if (candidate.originalTitle != null) titleCandidates.push(normalize(candidate.originalTitle))
  for (const c of chineseTitles) titleCandidates.push(normalize(c))
  // #6（2026-12-20）：全语言别名也进标题候选。生产实案：`Shanghai.Beach.1980.EP01-EP25...`
  // 的 TMDB tv 15855 主标题是 `The Bund`、zh 译名 `上海灘`，`Shanghai Beach` 只是它的 US 别名
  // → 旧门只认 title/originalTitle/zh 变体，落 `title mismatch`（人工 bind 也走同一道门、同样被拒）。
  for (const c of candidate.altTitles ?? []) titleCandidates.push(normalize(c))
  const normTarget = normalize(targetTitle)

  /** 一组标题候选与一个"被测串"的匹配判据——**唯一一份**，目录名腿与文件名腿共用。
   *  分叉成两份是本仓反复栽过的坑（C30）。 */
  const matches = (cands: string[], target: string): boolean =>
    cands.some((nc) => {
      if (nc === '' || target === '') return false
      if (nc === target) return true
      // ── CJK 侧（D-2 修复，2026-09-18 复盘 openspec `improve-media-recognition`）───────────
      // 🔴 曾经的单一判据是"显著子串重叠 ≥ 5 字符"，它对**含 CJK 的标题**是错的门：
      // 归一后的中文标题通常是 2~4 字（毒枭=2、西部世界=4、爱情公寓=4），**永远够不到 5 字下限**，
      // 于是整条包含匹配从未在中文字幕上执行过——所有中文目录一律判 `title mismatch`。
      // 生产实案（2026-09-16）：库里 17 个"认不出来"的目录里绝大多数是这个原因。
      //
      // 为什么可以取消下限：原阈值的意图是**防幻觉**，而那个意图只在拉丁侧成立——汉字的信息
      // 密度远高于字母，2 个字已是**完整词**且几乎不共享："毒枭"与"毒液"共享首字但谁也不包含
      // 谁，包含关系本身仍是强证据。
      if (hasCjk(nc) || hasCjk(target)) {
        return nc.includes(target) || target.includes(nc)
      }
      // 显著子串重叠（≥5 字符）——覆盖 PLUR1BUS vs Pluribus 这种部分匹配（纯拉丁侧，行为不变）
      if (nc.length >= 5 && target.length >= 5) {
        if (nc.includes(target) || target.includes(nc)) return true
        const short = nc.length <= target.length ? nc : target
        const long = nc.length <= target.length ? target : nc
        for (let i = 0; i <= short.length - 5; i++) {
          if (long.includes(short.slice(i, i + 5))) return true
        }
      }
      return false
    })

  // 标题证据的两条**并列**腿（D-3）：
  //   ① 目录名腿——候选与 `targetTitle`（已由 titleFromDir 清洗的目录名）互为包含
  //   ② 文件名腿——候选与某个文件名标题互为包含
  // 为什么不合并成一组候选去比 targetTitle：那是最弱的形态，**救不了它要救的场景**。
  // 生产实案 `G 爱G公寓5 (2020)`：目录名被注入了 `G`，`Ipartment`（文件名干净解析出的标题）
  // **不可能**是 `g爱g公寓5` 的子串，而 TMDB 的 zh 译名是 `爱情公寓`（不是目录名里的片段）——
  // 于是"并入候选再比目录名"照样 FAIL。文件名证据的价值恰恰在于它**能独立支撑**，不依赖目录名。
  // 判据仍是同一份 `matches()`（防漂移），只是把"被测串"换成文件名标题。
  const fileTitles = (dirFacts.fileTitles ?? []).map(normalize).filter((t) => t !== '')
  const dirLegOk = matches(titleCandidates, normTarget)

  // 🔴 #21a（第 54 轮，2026-09-23）：文件名腿分**两档**，由"目录名腿过没过"决定用哪一档。
  //
  // ── 修的是什么（生产读数）────────────────────────────────────────────────
  // `AUDIO LIST ENG LATINO SPANISH FRENCH (CA)` 目录，唯一文件是干净的
  // `Moana.2026.2160p.DSNP.WEB-DL.DV.HDR.MULTi…mp4`。agent 已经核对了 TMDB 1108427
  // （标题+年份都对上），却在写库门被拒两次：
  //   `evidence-fail: title mismatch: candidate="Moana" vs dir="AUDIO LIST …"`
  // 根因是上面那个 `highConfidenceFileTitles` 的**高置信**门槛：它要求 `parse_confidence ===
  // 'high'`（有季集结构），而**电影文件名永远没有季集结构** ⇒ 电影这一档的文件名证据
  // **结构性地**用不上。生产实测该文件解析出来是 `Moana 2026 2160p DSNP`——里面明明有标题，
  // 却因为"不是 high"被整条丢掉。D-3 的立意（"目录名被污染时用干净文件名判"）在电影上从未生效。
  //
  // ── 为什么必须按"目录名腿过没过"分档（而不是一律放宽）──────────────────────
  // 宽档不能替代目录名腿：`G 爱G公寓5 (2020)` 目录下放一个别作品的 `Completely Different
  // Show`，宽档会拿文件名去放行——那是**误放**（既有用例 `误放防线` 正锁着这条）。
  // 而"目录名压根不匹配、靠文件名救"是另一回事：此时文件名是**唯一**的自证材料，
  // 放行它不会让"本来靠目录名匹配"的路径变松。故：
  //   · 目录名腿已过 ⇒ 只认**高置信**文件名（原行为，一字不改）
  //   · 目录名腿没过 ⇒ 才把宽档（任意解析出的标题）拿出来救
  // 这一条同时解释了本文件既有的两种拒绝文案：宽档命中不了 ⇒ `title mismatch`；
  // 标题过了但结构证据不足 ⇒ `no independent`。
  const fileTitlesWide = dirLegOk
    ? fileTitles
    : [...new Set([...fileTitles, ...(dirFacts.looseFileTitles ?? []).map(normalize).filter((t) => t !== '')])]
  const titleOk = dirLegOk || fileTitlesWide.some((ft) => matches(titleCandidates, ft))
  if (!titleOk) {
    return { ok: false, reason: `title mismatch: candidate="${candidate.title}" vs dir="${targetTitle}"` }
  }
  // 证据 1.5（#6，2026-12-20）：**电影的文件名年份冲突门**。
  //
  // 生产实案：`漫威 惩罚者2 4K REMUX原盘…（子目录）` 里 `Punisher.War.Zone.2008.2160p…mkv`，
  // 被绑到 tmdb:7220 `The Punisher`（2004）——目录名里的「惩罚者」是 2004 版中文译名的
  // 字面片段（CJK 子串门放行），目录名无年份、又没有季目录、电影单文件目录照样命中
  // `movie && fileCount<=10` 那条兜底腿 ⇒ 一部 2008 年的续集被判成 2004 年的第一部。
  // 而**文件名里的 2008** 是白纸黑字的独立结构证据，原门只从目录名取年份（`yearFromDir`），
  // 从不看文件名里的年份，于是这条冲突完全没被拦住。
  //
  // 判据：文件名年份集合非空，且没有任何一个与候选年份相距 ≤1 年 → 拒。
  // #45：容差从 2 收到 1——文件名年份是白纸黑字的发行年（跨年上映/电影节差 1 年仍容），
  // 2 年容差会让《Spider-Man 2》(2004) 被同名的 2002 版以「差 2 年」放行（合集错绑实案）。
  // 为什么只用于 movie：见 DirFacts.fileYears 的论证（TV 单集文件名上是播出年，不是剧集首播年）。
  // 缺席（旧调用点/无年份文件名）→ 不启用该门，行为与之前逐字一致。
  const fileYears = dirFacts.fileYears ?? []
  if (candidate.mediaType === 'movie' && candidate.year !== null && fileYears.length > 0) {
    if (!fileYears.some((y) => Math.abs(y - candidate.year!) <= 1)) {
      return {
        ok: false,
        reason: `year mismatch: candidate=${candidate.year} vs filename year(s)=${fileYears.join('/')}`,
      }
    }
  }
  // 证据 2：独立结构证据（年份 / 类型 / 集数）
  //  - 年份：candidate.year 与目录名里的年份一致（如果目录名有年份）
  const dirYear = yearFromDir(dirFacts.dirName)
  if (dirYear !== null && candidate.year !== null && dirYear === candidate.year) {
    return { ok: true }
  }
  //  - 类型：candidate.mediaType 与 work_dir 的位置（TV/ 下 → tv）
  //  - 集数：candidate.episodeCount 与文件数（同数量级）
  if (dirFacts.hasSeasonDirs && candidate.mediaType === 'tv') return { ok: true }
  // D-4 第四条腿：**目录名里的季/集标记**也是"这是剧集"的独立结构证据。
  // 它修的是扁平文件目录（`01.mp4`、无季子目录）那一类——`hasSeasonDirs` 为假，
  // 原来一律落进下面那条 movie 分支或最终拒绝。
  if (dirFacts.dirHasSeasonToken === true && candidate.mediaType === 'tv') return { ok: true }
  //  - 集数（D-3.4，2026-09-18）：**单季最大集数**与文件数同数量级。
  //
  //  它补的是哪一个洞（生产实案）：`G 爱G公寓5 (2020)`（36 文件）标题证据充分，却四条腿
  //  一条都不命中——目录名里是**裸数字**季号，而 D-4 刻意不把裸数字当季号
  //  （防 `2004`/`265`/`521G` 误判），于是它既无季子目录、又无合法季标记、年份也对不上。
  //
  //  🔴 **用"单季最大集数"，不用全剧总量**（`number_of_episodes`）。理由是生产实况：
  //  `12.Monkeys` 的 S01–S04 是四个独立 work_dir、爱情公寓的 2/3/4/5 季也各自一个——
  //  **一个 work_dir 几乎总是一部剧的一季**。拿全剧总量去比会把"同数量级"撑到
  //  `36 vs 100+` 也算成立，而那种判据对错误 id 毫无约束力。
  //
  //  容差 `[0.5×, 2×]` 是"同数量级"的具体化，两端都有理由：
  //   · **下界必须存在**：只有上界的话，1 个文件的垃圾目录会匹配上任何"集数 ≥1"的剧
  //     （生产里那 3 个垃圾目录正是 1–3 文件）。
  //   · **下界取 0.5 而不是更高**：生产里存在"一个目录装两三季"的形状
  //     （`[毒枭][全1-3季]` 30 文件），按"一季"卡死会把它排除。
  //   · **movie 永不适用**：④已覆盖纯电影，这条腿加进去只会放大 movie 的放行面。
  //  ⚠️ 已知残余：fileCount=2–3 的目录若该剧单季恰为 4–6 集仍可能命中。接受它——
  //     它们还必须**同时**过标题腿。反例表见 ops 的 task-3.4-decision.md。
  if (
    candidate.mediaType === 'tv'
    && candidate.episodeCount !== undefined
    // 🔴 **`>= 2` 而不是 `> 0`**（我自己的测试当场逮住）：`episodeCount === 1` 时
    // 下界 `ceil(0.5×1) = 1`、上界 `2` —— 于是**一个 1 文件的垃圾目录会匹配上"单季 1 集"的作品**。
    // 而"1 个文件 ≈ 1 集"这条判据携带的信息约等于零，恰恰是生产里垃圾目录的形状
    // （`龙餐馆` / `路=之-刹` / `B 侠G猎车手6…实机赏析` 都是 1–3 文件）。
    // 单季 1 集的作品极少，放弃它换"垃圾不误放"是划算的。
    && candidate.episodeCount >= 2
    && dirFacts.fileCount >= Math.ceil(0.5 * candidate.episodeCount)
    && dirFacts.fileCount <= 2 * candidate.episodeCount
  ) return { ok: true }
  if (!dirFacts.hasSeasonDirs && candidate.mediaType === 'movie' && dirFacts.fileCount <= 10) {
    return { ok: true }
  }
  return { ok: false, reason: 'no independent structural evidence (year/type/episodes)' }
}

/** 字符串里是否含 CJK 汉字。用于标题门的**分侧判据**（见 verifyEvidence 里的完整论证）：
 *  中文字的信息密度远高于拉丁字母，2 个汉字已是完整词，故 CJK 侧不适用"≥5 字符显著性"这个
 *  为拉丁长标题设计的门槛。
 *
 *  只认**汉字**（Unified Ideograph，U+4E00–U+9FFF 主区 + 扩展 A U+3400–U+4DBF）：
 *  · 不含日文假名（U+3040–U+30FF）——`normalize` 会把假名当字母保留，但假名标题（如
 *    `進撃の巨人`）走原有的拉丁式长度判据更安全（假名是音节文字，信息密度接近字母）。
 *  · 不含全角标点/数字——那些在 normalize 里已被剥掉，且它们单独出现不构成标题。
 *  范围取窄是有意的：宁可让少数混排标题走旧判据（行为不变），也不要放宽到把符号当汉字。 */
function hasCjk(s: string): boolean {
  return /[\u4E00-\u9FFF\u3400-\u4DBF]/.test(s)
}

/** 目录名里是否带"这是剧集"的季/集标记。D-4（2026-09-18）新增：既是**独立结构证据**的
 *  第四条腿，也参与媒体类型推断。
 *
 *  修的是什么：扁平文件目录（文件名 `01.mp4`、季集全 NULL）**且没有**季子目录时，
 *  `hasSeasonDirs || seasons.length > 0` 恒假 → 判 movie → 拿 TV id 去查 movie 端点 → null
 *  → 落 `tmdb-404` **终态**，被队列谓词永久排除。生产实案
 *  `[爱情公寓][全1-5季+电影+番外篇][国语中字][4K高码][203G]`：目录名里的 `全1-5季` 已经
 *  明说了这是剧集，而原实现完全不看目录名里的季信息。
 *
 *  认这几类形态（都是发布命名里**稳定出现**的写法，不是模糊猜）：
 *    · `全1-5季` / `全3季` / `第2季` / `第一季`  —— 中文季标记
 *    · `Season 3` / `season03`                  —— 英文季标记
 *    · `S01` / `s1` / `S01E01`                  —— 缩写季集标记
 *    · `全23集` / `共12集`                       —— 中文集数标记（同为"这是剧集"的证据）
 *
 *  ⚠️ 刻意**不**把裸数字当季号——`2004`（年份）、`265`（编码）、`521G`（体积）都会误判。
 *  宁可漏认（退回旧行为）也不要误认：误认会让 movie 被拿去查 tv 端点，正是要修的形状。 */
export function hasSeasonToken(dirName: string): boolean {
  return (
    /全\s*\d+\s*[-–~至]\s*\d+\s*季/.test(dirName)              // 全1-5季
    || /全\s*\d+\s*季/.test(dirName)                            // 全3季
    || /第\s*[0-9一二三四五六七八九十]+\s*季/.test(dirName)      // 第2季 / 第一季
    || /season\s*\d+/i.test(dirName)                            // Season 3 / season03
    || /(^|[^A-Za-z])S\d{1,2}(E\d{1,3})?([^0-9]|$)/.test(dirName)  // S01 / S01E01
    || /全\s*\d+\s*集/.test(dirName)                            // 全23集
    || /共\s*\d+\s*集/.test(dirName)                            // 共12集
  )
}

function normalize(s: string): string {
  // 命名变体归一（2026-08-08 实测踩中三类）：
  //  ×（U+00D7）→ x："D×D" 是 "DxD" 的粉丝写法
  //  leetspeak 数字 → 字母：PLUR1BUS → Pluribus（1→i）、M4TRIX → Matrix（4→a）
  //  变音符号折叠：Amélie→Amelie、Shōgun→Shogun（目录名常无 diacritic）
  //  之后再删非字母数字（空格/标点/年份分隔符）
  return s.toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/×/g, 'x')
    .replace(/1/g, 'i').replace(/4/g, 'a').replace(/3/g, 'e')
    .replace(/0/g, 'o').replace(/5/g, 's').replace(/7/g, 't')
    .replace(/[^\p{L}\p{N}]+/gu, '').trim()
}

export interface YearHit {
  title: string
  originalTitle: string | null
  year: number | null
}

function exactName(hit: YearHit, claimedTitle: string): boolean {
  const claimed = normalize(claimedTitle)
  if (!claimed) return false
  if (normalize(hit.title) === claimed) return true
  if (hit.originalTitle != null && normalize(hit.originalTitle) === claimed) return true
  return false
}

/** Directory year vs TMDB year off by 1–2, and no other exact-name title in a different year. */
export function yearFolderTypoOk(
  dirYear: number | null,
  tmdbYear: number | null,
  claimedTitle: string,
  hits: YearHit[],
): boolean {
  if (dirYear == null || tmdbYear == null) return false
  const delta = Math.abs(dirYear - tmdbYear)
  if (delta !== 1 && delta !== 2) return false
  const sameName = hits.filter((h) => exactName(h, claimedTitle))
  if (sameName.length === 0) return false
  return !sameName.some((h) => h.year != null && h.year !== tmdbYear)
}

const YEAR_IDENT_FAIL = /year|identification-failed/i
const YEAR_FOLDER_TYPO_REASON =
  'year-folder-typo: directory year vs TMDB year is not a different work; do not treat as source-empty'

export function applyYearFolderTypoGate(
  report: FindSubtitleBatchReport,
  args: {
    dirYear: number | null
    tmdbYear: number | null
    claimedTitle: string
    hits: YearHit[]
    boundItemIds: ReadonlySet<string>
  },
): FindSubtitleBatchReport {
  if (!yearFolderTypoOk(args.dirYear, args.tmdbYear, args.claimedTitle, args.hits)) {
    return report
  }

  const dropped: typeof report.no_safe_match = []
  const no_safe_match = report.no_safe_match.filter((entry) => {
    if (
      entry.itemId != null
      && args.boundItemIds.has(entry.itemId)
      && YEAR_IDENT_FAIL.test(entry.reason)
    ) {
      dropped.push(entry)
      return false
    }
    return true
  })

  const already = new Set<string>()
  for (const item of report.installed) {
    if (item.itemId != null) already.add(item.itemId)
  }
  for (const item of report.retry_later) {
    if (item.itemId != null) already.add(item.itemId)
  }

  const retry_later = [...report.retry_later]
  for (const entry of dropped) {
    if (entry.itemId == null || already.has(entry.itemId)) continue
    already.add(entry.itemId)
    retry_later.push({ itemId: entry.itemId, reason: YEAR_FOLDER_TYPO_REASON })
  }

  return { ...report, no_safe_match, retry_later }
}

export function yearFromDir(dirName: string): number | null {
  const m = dirName.match(/(?:\(|\[)?(\d{4})(?:\)|\])?/)
  return m ? Number(m[1]) : null
}

/**
 * #6（2026-12-20）：从**文件名**抽 4 位年份（1900–2099），去重升序。
 *
 * 为什么单独写而不复用 `yearFromDir`：`yearFromDir` 是"取第一个 4 位数字"的宽松匹配（服务
 * 目录名），对文件名会先撞上标题数字（`1917.2019` 的 1917、`2049` 的续集号）——那些**也**
 * 是合法年份语义（片名年份），所以这里把**所有** 4 位年份都收进集合，由调用方用
 * "任一与候选年份相距 ≤2 年即算相符"的规则判定；1917.2019 里 2019 在集合里，不会误杀。
 *
 * 两个必须的护栏：
 * - 前后不能紧贴数字（防 5 位以上的数字被截出假年份）；
 * - 后一个字符不能是 `x`/`X`/`×`（`1920x1080` 是分辨率不是年份）。
 */
/** #45：从电影文件名里机械抽「片名 + 发行年」——机械认片/合集逐文件绑定用。
 *  比 `parseFilename` 更适合电影：后者会把 `Spider-Man.2.2004…` 里的 `.2.` 当成剧集绝对集号
 *  （isTv=true）或把年份并进标题（Spider-Man 2002 UHD）。这里只按分隔符切 token，遇到第一个
 *  4 位年份或常见发行质量词就截断，标题取前面 tokens；年份取文件名里最后一个 4 位年份
 *  （片名本身含年份如 `1917.2019` → 2019）。明显不是这种命名时返回 title=null 交由 LLM。 */
export function movieTitleFromFilename(filename: string): { title: string | null; year: number | null } {
  const base = filename.replace(/\.[^.]+$/, '')
  const tokens = base.split(/[.\s_]+/).filter(Boolean)
  const QUALITY = /^(2160p|1080p|720p|480p|4k|uhd|bluray|blu-ray|web-dl|webrip|web|hdtv|remux|hdr|hdr10|dv|dolby|atmos|dts|dts-hd|truehd|x264|x265|h264|h265|hevc|avc|10bit|8bit)$/i
  let cut = tokens.length
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!
    if (i > 0 && (/^(19|20)\d{2}$/.test(t) || QUALITY.test(t))) { cut = i; break }
  }
  let title = tokens.slice(0, cut).join(' ').trim()
  title = title.replace(/^[\[(【].*?[\])】]\s*/, '').trim()
  const years = yearsFromFilename(filename)
  const year = years.length > 0 ? years[years.length - 1]! : null
  return { title: title.length > 0 ? title : null, year }
}

export function yearsFromFilename(filename: string): number[] {
  const out = new Set<number>()
  const re = /(?:^|[^0-9])((?:19|20)\d{2})(?=$|[^0-9xX×])/g
  let m: RegExpExecArray | null
  while ((m = re.exec(filename)) !== null) {
    const y = Number(m[1])
    if (y >= 1900 && y <= 2099) out.add(y)
  }
  return [...out].sort((a, b) => a - b)
}
