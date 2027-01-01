/**
 * 字幕校验的巡检扫描——把检测链接到 daemon 的周期 tick 上，让功能对用户真正可见。
 *
 * ## 为什么需要这一层
 *
 * 检测链（verifySubtitle.ts）与三个 API 端点（dashboard/subtitleVerifyApi.ts）做完之后，
 * 全库仍然一个芯片都不显示：`correct` / `revert` 两条**写**路径会调用 `verifyAndRecord`，
 * 但它们的前置是"库里已有一行检测结论"（那两个端点的 locate() 没有结论就 404）。
 * 换句话说，唯二的检测调用点都只能给**已检测过**的条目重检——**没有任何地方给"从未
 * 检测过"的条目做首次检测**。GET 端点于是对整个库如实回报 `checked:false`，
 * 用户永远看不到任何东西。本模块补的就是这条"首次检测"的接线。
 *
 * ## 为什么必须有预算上限（不是优化，是可行性前提）
 *
 * 参考源 ① 层要 spawn ffmpeg 抽内嵌轨：`extractEmbeddedSub.ts:42` 实测注明 4K 长片可超
 * 30s（Astronaut ~90s+），`referenceSource.ts` 因此已有 `EMBEDDED_TOTAL_BUDGET_MS`=60s 的
 * **单条目**软预算。单条目 60s 意味着"扫全库"在 394 项的真实库上是 6.5 小时量级——
 * 那不是一次巡检，那是一次事故。所以这里再加一层**批次**预算（条数 + 墙钟，两个都要，
 * 见 VERIFY_SWEEP_MAX_ITEMS / VERIFY_SWEEP_BUDGET_MS 各自的注释：两者封住的是不同的失控方向）。
 *
 * ## 为什么串行（绝不并行）
 *
 * 目标机器是软路由（Intel N100）。ffmpeg 抽轨是 IO 密集，并行会同时 spawn 多个进程抢盘，
 * 在弱 IO 环境下总墙钟不降反升——`referenceSource.ts:13` 对①层内部多轨抽取已经做过同一
 * 判断（"串行是刻意的"）。这里刻意**不用** probeConcurrency.ts 的 mapWithConcurrency：
 * 那个工具服务的是云盘 ffprobe（每请求 302 到 CDN、瓶颈是网络延迟而非本地 IO，实测真并行
 * 有收益），与本场景的物理约束相反。
 *
 * ## 云盘条目怎么处理（如实交代：无检测手段，用超时兜住）
 *
 * spec §3.3 明确云盘且无内嵌轨/同目录字幕时不做。查过了，**代码库里没有任何"判断路径是
 * 云盘还是本地"的现成手段**：`media_roots.type` 列是 `NOT NULL DEFAULT 'local'`、db.ts:174
 * 注明"存储协议战役预留"，`settingsRepo.addRoot` 写死 `'local'`，全仓库没有第二个写入点；
 * `core/mediaContext.ts` 只有 roots 归属判断，不含协议概念。于是本模块**不按挂载类型区分**，
 * 改用协议无关的一道门：`itemTimeoutMs` 单条目超时 + 批次墙钟预算。
 *
 * 这样做的正当性：referenceSource 的 ①② 两层本身都不碰音频（不做 VAD 正是因为云盘随机读
 * 每 seek 付 ~12s CDN 延迟），云盘上①层要么读头部秒回、要么返回 null；真正没有实测数据的
 * 未知是"ffmpeg 抽**整条**内嵌轨在云盘上有多慢"。超时对这个未知是正确的形状——它按"实际
 * 有多慢"止损，而不是按"我猜它是什么盘"预判；一条真的很慢的本地 4K 长片同样该被止损，
 * 一条其实很快的云盘条目也不该被无故跳过。代价是慢条目每 6h 白付一次超时；换来的是不引入
 * 一个我无法验证的挂载类型探测器。
 *
 * ## 只检测，绝不校正（spec 铁律③）
 *
 * 本模块唯一的写动作是 `verifyAndRecord` 落一行结论。发现偏移只落库（verdict='shifted'），
 * 红芯片亮起来等用户点——**是否校正是用户的选择**。这里没有、也绝不能有 shiftTiming 的
 * 调用点：巡检自动改写用户的字幕文件是本仓库风险最高的越权。
 */
import type { SubtitleVerifyRepo } from '../v2/subtitleVerifyRepo.js'
import type { VerifyOutcome } from './verifySubtitle.js'

/**
 * 一次巡检最多处理几条。
 *
 * 取 20 的理由（2026-07-31 按生产实测上调，原为 5）：
 *
 * 原来的 5 是在**不知道真实成本**时定的保守值，理由写的是"5 × 60s 软预算 ≈ 5 分钟"。
 * 部署后拿到真机数字，那个估算高了一个数量级：
 *   - 局域网 CIFS 抽整轨内嵌字幕（23.7 分钟的 4K mkv）= **8 秒**，不是 60 秒
 *   - 对齐检测（646 条 cue，±60s 滑窗）= **160ms**；解析 = 84ms
 *   - 端到端一条（含找参考源 + 检测）实测 **575~614ms**
 * 也就是说一轮 5 条真实耗时是**几秒**，而我给了 5 分钟预算。
 *
 * 更要紧的是它的实际后果：282 个 covered 条目按 6h/5 条推进要 **14 天**才铺满全库——
 * 用户得等两周才能看到这个功能的价值（红芯片）。这不是"保守"，是让功能实质上不可用。
 *
 * 20 条 × 实测单条 ~0.6s ≈ 12 秒/轮；即使全部走最坏的①层软预算(60s)也是 20 分钟，
 * 由下面的墙钟预算(现 8 分钟)拦住。两个上限仍然刻意咬合，任一先到都止损。
 *
 * 为什么条数与墙钟都要（不是重复）：墙钟只在**开新条目之前**检查（同 EMBEDDED_TOTAL_BUDGET_MS
 * 的软预算语义），所以在一个"每条都极快"的库上它压根不会触发——此时限制批量的只有条数上限，
 * 它封住的是"一拍里对几百条快条目连续做几百次文件读+ffprobe"。反过来在慢条目上条数上限
 * 形同虚设（5 条也能跑 25 分钟），此时止损的只有墙钟。两者封的是不同的失控方向。
 */
export const VERIFY_SWEEP_MAX_ITEMS = 20

/**
 * 一次巡检的总墙钟预算。超预算后不再**开新**条目（不中断已在跑的那条——中断需要把
 * AbortSignal 传进 extractEmbeddedSubtitle，它当前不收；单条目自身由 itemTimeoutMs 兜底）。
 * 与 EMBEDDED_TOTAL_BUDGET_MS 同一套"软预算"语义，理由见那边注释。
 *
 * 取 8 分钟（2026-07-31，原 5 分钟）：扫描是 **fire-and-forget** 的（历史调用方
 * ScoutDaemon.tickInner 步骤 2e 不 await 它；tickInner 已随 src/v2/daemon.ts 于第 7 步 B 组
 * 删除），所以它不阻塞 reap/dispatch——原注释里"最多让 20 拍其它分支延后"
 * 的担心不成立，那是把它当同步任务算的。真正的成本是 ffmpeg 抢 IO，而实测一轮 20 条
 * 只有十几秒，离 8 分钟很远。
 *
 * 上调到 8 分钟只为给"20 条里有几条是慢条目"留余量（20 × 实测 0.6s ≈ 12s 是常态，
 * 但云盘/4K 长片的单条可达 30~60s）。它兜的仍然是失控而非常态。
 *
 * 原注释末句"真需要更快铺满全库时靠累积、不靠单拍加量"已被实测推翻：靠累积要 14 天，
 * 而单拍加量的真实成本是十几秒。那句判断是在没有数字时做的。
 */
export const VERIFY_SWEEP_BUDGET_MS = 8 * 60_000

/**
 * 巡检间隔（时间门）。
 *
 * 取 1h（2026-07-31，原 6h）。原注释说"间隔取短没有收益"，这个判断只在**稳态**下成立
 * ——而它忽略了铺量期：6h × 5 条要 14 天才走完 282 个 covered 条目。
 *
 * 现在 1h × 20 条 ≈ **14 小时**铺满全库，之后自动回到稳态（候选集合单调收缩：检过一次
 * 且哈希不变就不再是候选，见 needsRecheck）。稳态下这个查询是一条走索引的 LEFT JOIN，
 * 每小时空跑一次的成本可以忽略——原注释担心的"空转查询变频繁"是真的，但量级错了。
 *
 * 为什么不干脆 15 分钟：新装字幕的检测延迟不是瓶颈（find-subtitle 装完，下一轮自然捡到），
 * 而 1h 已经让铺量期从 14 天压到半天。再缩短只增加稳态空转，不改善用户可见的任何东西。
 *
 * ── 🔴 G-6（2026-12-10）：上面那段"再缩短没有收益"的论证，被生产实测推翻了 ────────
 * 实测数据（2026-12-10 01:00）：积压 **225 个 covered 条目未校验**，按 1h × 20 条要
 * **11 小时**才能铺完；而单轮 20 条的**真实耗时是十几秒**（日志：`检查 20 / 跳过 0` 在
 * 一个维护拍内完成）——所谓"稳态空转成本"在这个量级上根本不构成理由。
 * 更明显的是：每次重启进程 `lastAt` 归零都会立刻跑一轮，说明这道闸想防的东西并不存在。
 *
 * 因此默认值改为 15 分钟（225 条 ≈ 2.8 小时铺完，而不是 11 小时），并允许用
 * env `VERIFY_SWEEP_EVERY_MIN` 覆盖——运维要临时停掉节流做一次全量铺，不必改代码重编。
 */
export const VERIFY_SWEEP_EVERY_MS = 15 * 60_000
/** G-17：连续失败多少条就判定"媒体链路不可用"并中止本轮。
 *
 *  取 3：单条坏字幕很常见（编码怪异、空文件、真没 cue），不足以指向链路故障；
 *  而"连续 3 条全部抛异常、且本轮一条都没成功"在生产上只有一种成因——那一刻整个挂载读不了。
 *  实测依据（2026-12-10 20:01:39.079~.085Z）：13 条失败全部落在 6 毫秒内，
 *  这不是 13 个字幕各自坏了，是同一次挂载抖动。 */
export const CONSECUTIVE_FAILURE_ABORT = 3

/**
 * G-24：`ENOTCONN` 是「挂载已断开」的**直接证据**，命中即中止本轮，不看本轮有没有成功过。
 *
 * 为什么 G-17 的"零成功"前提不够：生产实测（2026-12-10 06:18）出现过 `检查 2 / 失败 18`（90%），
 * 中途偶然成功一条就让"连续 3 条且零成功"失效，于是一整轮窗口仍被烧在已经断开的挂载上。
 * ENOTCONN 本身就是链路没了的证据，不需要再靠"连续零成功"去推断。
 */
const ENOTCONN_RE = /ENOTCONN/

/**
 * 单条目超时。超时按"这条检测失败"处理（记 log、继续下一条），不写库——
 * 超时意味着我们不知道结论，落一行假结论比不落更坏。
 *
 * 取 90s：必须**严格大于** referenceSource 的 EMBEDDED_TOTAL_BUDGET_MS(60s)，否则这道门会
 * 常态性地砍掉①层正常跑完最后一条轨的合法路径（那 60s 是软预算，最坏会超出一个单轨时长），
 * 把"能验证"的条目系统性地变成"没验证"。留 30s 余量对应 extractEmbeddedSub.ts:42 实测的
 * 单轨 30s 量级。它兜的是真正的失控（云盘抽整轨、ffmpeg 卡死不返回），不是正常的慢。
 */
export const VERIFY_SWEEP_ITEM_TIMEOUT_MS = 90_000

/**
 * #18（2026-12-21）：`onVerified` 后处理钩子的墙钟超时。取 150s：自动校正的"平移 + 重检"
 * 最坏 ~120s（autoCorrect 内部的硬截止）+ 30s 余量。后处理在单条 verify 的 90s 超时**之外**
 * 调用（初次 verify 最长已 60s 音频档预算，再加平移/重检必然超 90s）。 */
export const VERIFY_SWEEP_AFTER_VERIFY_TIMEOUT_MS = 150_000

/** meta 表的时间门键名。同 daemon 既有的 last_ingest_at / last_trace_prune_at 惯例。 */
export const VERIFY_SWEEP_META_KEY = 'last_verify_sweep_at'

/**
 * `unverifiable` 结论的**重检冷却窗**（S-9，2026-10-26）。
 *
 * ## 为什么必须有这一个（否则功能会变成"假象制造机"）
 *
 * 候选查询原来是 `LEFT JOIN subtitle_verify … IS NULL` —— **只要有条目行就永久排除**。
 * 而 `verifyAndRecord` 对 `unverifiable`（找不到参考源）**也会落一行**。
 * ⇒ 在"参考源①层必然超时"的环境里（本部署：夸克 FUSE 4.2 MB/s，平均文件 7.4 GB，
 *   抽一次约 30 分钟，而预算 60s/90s），第一轮巡检就会把一大批文件写成 `unverifiable`，
 *   然后**它们永远不会再被检查**，界面上看起来是"检查过、没发现时间轴问题"。
 *   这比"没检查"更坏：它生产的是一个假象。
 *
 * ## 为什么是"冷却"而不是"永不排除"或"立刻重试"
 *
 * - 永不排除 ⇒ 每小时对同一批"没有参考源"的文件重跑一遍昂贵检测（本部署每条可烧 90s）。
 * - 立刻重试 ⇒ 同上，且在同一环境里结论不会变。
 * - 冷却 7 天 ⇒ 环境可能变了（同目录多出一份字幕 / 参考源策略调整 / 用户装了新文件），
 *   而成本摊到每周一次。与停牌复查闸 `PARK_RECHECK_MS`（7 天）同一量级，不是新发明的节奏。
 *
 * ⚠️ 只对 `unverifiable` 开口子。`aligned` / `shifted` **不在候选里复活**——
 * `shifted` 是用户要看的结论（红芯片 + 校正），`aligned` 记录"已确认同步"；
 * 两者在字幕文件本身变化时会由 `needsRecheck`（路径/哈希）那条通道覆盖。
 */
export const VERIFY_RECHECK_UNVERIFIABLE_MS = 7 * 24 * 3_600_000

/**
 * #52（C5 收口，2027-01-01）：`unverifiable` 的**确定性终态原因码**。
 *
 * 这些原因下，同一字幕、同一环境再跑一次必然得到同一结论（预算不够 / 没有对话窗 / 证据不足 /
 * 解码超时 / 字幕无 cue / 分数不够 / 不同剪辑 / 低置信降级）——7 天冷却复检纯属白烧，
 * 写入即收口为终态（`recheck_at` 为空），不再被巡检选中。终态不是删行：原因、detail 都留着
 * 可复核；字幕文件换了（路径/哈希变化）`needsRecheck` 仍会重新开案，部署预算调大时
 * 预算类终态由 `reopenBudgetTerminalIfChanged` 自动重开。
 */
export const UNVERIFIABLE_TERMINAL_REASONS: ReadonlySet<string> = new Set([
  'no_cues',
  'low_score',
  'different_cut',
  'audio_budget',
  'audio_no_window',
  'audio_weak',
  'audio_decode',
  'low_confidence_shifted',
])

/** #52：环境型原因（无参考源 / 音频档总预算耗尽 / 抛错 / 重检失败）允许的自动复检次数上限。
 *  连续判不了超过它 → 收口为终态（`recheck_at = NULL`），不再随 7 天冷却滚动空转。 */
export const VERIFY_UNVERIFIABLE_MAX_RECHECKS = 2

/**
 * #52：算出写入一条 unverifiable 结论后的下次自动复检时刻；返回 null = 终态。
 *
 * `streak` = 同一字幕文件连续写入 unverifiable 的次数（本次算在内，从 1 起）。确定性原因
 * 直接终态；环境型原因排 `checkedAt + 7 天`，但 `streak > VERIFY_UNVERIFIABLE_MAX_RECHECKS`
 * （即第 3 次仍判不了）就收口。
 */
export function nextUnverifiableRecheckAt(opts: {
  reason: string | null | undefined
  streak: number
  checkedAt: number
}): number | null {
  if (opts.reason != null && UNVERIFIABLE_TERMINAL_REASONS.has(opts.reason)) return null
  if (opts.streak > VERIFY_UNVERIFIABLE_MAX_RECHECKS) return null
  return opts.checkedAt + VERIFY_RECHECK_UNVERIFIABLE_MS
}

/** meta 键：上次生效的音频窗口字节预算（#52 预算变化自动重开用）。 */
export const VERIFY_AUDIO_BUDGET_META_KEY = 'verify_audio_budget_bytes'

/**
 * #52：部署生效的音频窗口字节预算变了 → 把 `reason='audio_budget'` 的终态行重开一次。
 *
 * 语义：预算没变 → 什么都不做；meta 里还没记录（新部署/刚升级）→ 只写基线不重开（存量行由
 * 迁移 v52 回填的复检排期处理）；记录过且与当前不同（调大或调小）→ `recheck_at = now`、
 * `unverifiable_streak = 1`，下一轮巡检按新预算重新校验一次（仍超预算 → 再落终态）。
 * 返回重开的行数（调用方据此记一行日志）。
 */
export function reopenBudgetTerminalIfChanged(
  db: SweepDb,
  currentBudgetBytes: number,
  now: number,
  metaKey: string = VERIFY_AUDIO_BUDGET_META_KEY,
): number {
  if (!Number.isFinite(currentBudgetBytes) || currentBudgetBytes <= 0) return 0
  const hasTable = db
    .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'subtitle_verify'")
    .get()
  if (hasTable === undefined) return 0
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(metaKey) as { value?: string } | undefined
  const prev = row?.value !== undefined ? Number(row.value) : null
  const writeMeta = (): void => {
    db.prepare(
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(metaKey, String(Math.round(currentBudgetBytes)))
  }
  if (prev === null || !Number.isFinite(prev)) {
    writeMeta()
    return 0
  }
  if (prev === Math.round(currentBudgetBytes)) return 0
  const res = db
    .prepare(
      `UPDATE subtitle_verify
          SET recheck_at = ?, unverifiable_streak = 1
        WHERE verdict = 'unverifiable' AND reason = 'audio_budget' AND recheck_at IS NULL`,
    )
    .run(now) as { changes?: number } | undefined
  writeMeta()
  return Number(res?.changes ?? 0)
}

/**
 * #60（#52 线上补漏）：清理 `subtitle_verify` 的**孤儿行**——`item_id` 在 `files` 里已不存在。
 *
 * 生产实测（v0.2.16 上线后）：367 条 unverifiable 里到期的 12 条（item 157/158/161–169/441）
 * 在 `files` 里没有对应行（历史删除/改号的残留）；巡检候选从 `files` 出发 LEFT JOIN，孤儿行
 * 永远进不了候选 → 每 7 天到期统计恒显示 12 条、永远「到期未复检」。`deleteForItem` 早就存在
 * 但生产没有周期调用点，这里补上自动集合清理（同口径：不留孤儿结论）。
 *
 * 守门：`files` 表不存在或为 0 行时不动（空库/迁移中不能把全部校验记录当孤儿）；返回删除条数。
 */
export function pruneOrphanVerifyRows(db: SweepDb): number {
  const hasFiles = db
    .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'files'")
    .get()
  if (hasFiles === undefined) return 0
  const total = db.prepare('SELECT COUNT(*) AS c FROM files').get() as { c?: number } | undefined
  if (!Number(total?.c ?? 0)) return 0
  const res = db
    .prepare(
      `DELETE FROM subtitle_verify
        WHERE NOT EXISTS (SELECT 1 FROM files f WHERE CAST(f.id AS TEXT) = subtitle_verify.item_id)`,
    )
    .run() as { changes?: number } | undefined
  return Number(res?.changes ?? 0)
}

/** 一个候选：条目 id + 片源路径 + 待检字幕路径。 */
export interface VerifyCandidate {
  itemId: string
  videoPath: string
  subtitlePath: string
  /**
   * v49（旧 shifted 自动校正补课）：true = 这条是「已判 shifted、没评估过自动校正」的旧记录，
   * 调用方校验时 MUST 传 `{ force: true }`（跳过 needsRecheck 的「哈希没变就跳过」）——
   * 否则 verifyAndRecord 直接 return null，onVerified 不会被调用，补课静默失效。
   */
  force?: boolean
}

/** 最小 DB 接口（只要能 prepare，同 daemon 既有的 lib.db 用法）。 */
export interface SweepDb {  prepare(sql: string): {
    all(...params: unknown[]): unknown[]
    get(...params: unknown[]): unknown
    run(...params: unknown[]): unknown
  }
}

/**
 * 选候选：`sub_status='covered'` 且挂着外挂字幕文件、且 subtitle_verify 里没有结论的条目。
 *
 * ## 为什么只要 covered
 *
 * - `covered` = 外挂中字已就位，**有一个外挂文件可以被校验、也可以被校正**。只有这一档
 *   同时满足"有东西可检"和"检出问题后用户点校正时有文件可改"。
 * - `embedded` 刻意排除：内嵌中字压根不需要处理，也**没有外挂文件可改**——即便检出偏移，
 *   校正按钮也无从下手（我们绝不改写用户的视频容器）。给它落一行红结论只会产生一个
 *   点不动的红芯片。
 * - `missing` / `unavailable` / `ignored` 排除：没有字幕文件，无从检测。
 * - `hardsub-assumed` 排除：同 embedded，没有外挂文件。
 *
 * ## 为什么 file_path IS NULL
 *
 * `subtitles.file_path` 非 NULL 的行是**副本**文件的字幕（重复源 P4b 的 addReplicaSubtitle，
 * 见 libraryRepo.listSubtitlesForFile 头注释）；NULL 才是主文件的外挂字幕。而
 * `subtitle_verify` 是 `PRIMARY KEY(item_id)` **一行一集**——把副本字幕也选进来，多个副本会
 * 抢同一行、互相覆盖结论，还会让"这行记的是哪个文件"变得不可预期。主文件路径也正是
 * episodes/movies.path（写扳手 locate() 取片源的同一个来源），两侧口径必须一致。
 *
 * ## 为什么用 LEFT JOIN 而不是在应用层调 needsRecheck
 *
 * `verifyAndRecord` 自带 needsRecheck 判据（哈希未变则跳过、返回 null），所以正确性不依赖
 * 这里。但"已检过的条目"在稳态下是全库的绝大多数，若把它们也选成候选，每次巡检都要为每条
 * 白读一遍字幕文件算哈希才发现不用检——这一条 SQL 就把稳态成本压到近零。
 * 代价是"字幕换过、哈希已变"的条目在这里不算候选（它有行），需要重检时由 recheck 通道
 * 覆盖；这是刻意的取舍：本模块的职责是**首次**检测的接线（见文件头），把"重检铺量"也
 * 塞进来会让这条 SQL 反过来失去它唯一的价值。
 */
export function selectVerifyCandidates(db: SweepDb, limit: number): VerifyCandidate[] {
  if (limit <= 0) return []
  // episodes 与 movies 是同一个 item_id 空间的两半（db.ts subtitle_verify.item_id 注释），
  // UNION ALL 两侧同形。ORDER BY 只为可预期（稳定的推进顺序），不含优先级语义。
  const rows = db
    .prepare(
      `SELECT item_id, video_path, subtitle_path FROM (
         SELECT e.id AS item_id, e.path AS video_path, s.path AS subtitle_path
           FROM episodes e
           JOIN subtitles s ON s.item_id = e.id AND s.file_path IS NULL
           LEFT JOIN subtitle_verify v ON v.item_id = e.id
          WHERE e.sub_status = 'covered' AND v.item_id IS NULL
         UNION ALL
         SELECT m.id AS item_id, m.path AS video_path, s.path AS subtitle_path
           FROM movies m
           JOIN subtitles s ON s.item_id = m.id AND s.file_path IS NULL
           LEFT JOIN subtitle_verify v ON v.item_id = m.id
          WHERE m.sub_status = 'covered' AND v.item_id IS NULL
       )
       ORDER BY item_id,
         -- 同一条目挂多份字幕时（生产实测 282 个 covered 里有 10 个），优先选**和视频
         -- 同目录**的那份。理由：参考源的 ② 层就是扫字幕所在目录，字幕跟视频不在一起时
         -- 那一层必然空手而归；而且跨目录的那份常常在云盘上（生产上 The Conjuring 的
         -- 4 份字幕里 2 份在 /media/aliyun），云盘既抽不了内嵌轨也没有同目录同伴，
         -- 结果是白判一次 unverifiable —— 明明另一份就在视频旁边、能验。
         -- rtrim(video_path, replace(video_path,'/','')) 取出视频路径的目录前缀（含尾斜杠），
         -- 这是 SQLite 里没有 dirname() 时取目录的惯用法。
         CASE WHEN subtitle_path LIKE rtrim(video_path, replace(video_path, '/', '')) || '%'
              THEN 0 ELSE 1 END,
         subtitle_path`,
    )
    .all() as Array<{ item_id: string; video_path: string; subtitle_path: string }>

  // 一个条目挂多份字幕（简繁两份等）时只取先到的那一份：subtitle_verify 一行一集，
  // 两份都检会互相覆盖同一行。去重必须在 SQL 之后做而不是靠 GROUP BY——哪一份被选中
  // 由上面确定性的 ORDER BY 决定，可预期且跨 pass 稳定（同一条目每次都检同一个文件，
  // 否则 needsRecheck 的 subtitle_path 判据会让它每轮都判"换了文件、要重检"，永不收敛）。
  const seen = new Set<string>()
  const out: VerifyCandidate[] = []
  for (const r of rows) {
    if (seen.has(r.item_id)) continue
    seen.add(r.item_id)
    out.push({ itemId: r.item_id, videoPath: r.video_path, subtitlePath: r.subtitle_path })
    // limit 在这里截断而不是写进 SQL 的 LIMIT：SQL 层的行数与去重后的条目数不是同一个量
    // （一条目多份字幕时 SQL LIMIT 5 可能只对应 3 个条目），会让批次上限低于设定值。
    if (out.length >= limit) break
  }
  return out
}

/**
 * 选候选（**v2 schema：读 `files`**，不再读已停写的 episodes/movies/subtitles）。
 *
 * ## 为什么必须要有这一个（2026-10-26 生产实测，见 rounds.md S-6）
 *
 * `selectVerifyCandidates` 的 SQL JOIN 的 `episodes` / `movies` / `subtitles` 三张表在生产里
 * **各 0 行**（已随 files/works 迁移停写）。我把那句 SQL 原样在生产库上跑过：选出 **0 条**，
 * 而同期 `files` 里 `sub_status='covered'` 有 **288 行**。
 * ⇒ 整套时间轴校验因此**从未在生产跑过一次**（`subtitle_verify` 0 行）。
 * ⇒ 光把 `runVerifySweep` 接进 daemon 是不够的，必须先有能选出候选的查询。
 *
 * ## 为什么侧边字幕路径要注入
 *
 * 库里只有 `files.sidecar_langs`（标签数组），**没有字幕文件的完整路径**，必须由调用方按
 * `<basename>.<tag>.<ext>` 构造并确认存在。做成注入点而不是在此直接 `fs.stat`，理由：
 *  · 本模块至今是「纯 SQL + 注入依赖」，33 条测试全都不需要真实文件；
 *  · 云盘上一次 stat 就是一次网络往返，策略（只试两种扩展名 / 走缓存 / 加超时）应由调用方定。
 *
 * `resolveSidecar` 返回 null = 这个条目没有可验的外挂字幕 → **跳过、不占批次额度**
 * （它不该像"已检过"那样被永久排除，下次有新字幕时仍应可选）。
 */
export function selectVerifyCandidatesFromFiles(
  db: SweepDb,
  limit: number,
  resolveSidecar: (videoPath: string, sidecarLangs: string | null) => string | null,
  now: number = Date.now(),
  opts?: {
    /**
     * v49（旧 shifted 自动校正补课）：true 时把「verdict='shifted'、audio 档、还没评估过
     * 自动校正（auto_correct_attempted_at IS NULL）」的旧记录也选为候选并标 `force: true`。
     * 只在自动校正开启时由调用方传 true；关着时行为与改动前完全一致（shifted 不复活）。
     * 限定 audio 档：decideAutoCorrect 只接受 audio（sibling/embedded 选进来永远不满足门槛）。
     */
    repairStaleShifted?: boolean
  },
): VerifyCandidate[] {
  if (limit <= 0) return []
  const repair = opts?.repairStaleShifted === true
  const staleShiftedClause = repair
    ? `\n               OR (v.verdict = 'shifted' AND v.reference_tier = 'audio' AND v.auto_correct_attempted_at IS NULL)`
    : ''
  const rows = db
    .prepare(
      // `unverifiable` 不永久排除：到点要能重检（#52：由写入时算好的 `recheck_at` 决定排期；
      // 终态行 `recheck_at IS NULL` 永不入选，见 nextUnverifiableRecheckAt）。
      // `aligned` / `shifted` 默认排除——它们是有信息的结论。唯一例外是 v49 的补课：
      // 自动校正开启时，未评估过自动校正的 audio 档 shifted 旧记录重回候选（见 opts 注释）。
      `SELECT CAST(f.id AS TEXT) AS item_id, f.path AS video_path, f.sidecar_langs AS sidecar_langs,
              v.verdict AS verdict
         FROM files f
         LEFT JOIN subtitle_verify v ON v.item_id = CAST(f.id AS TEXT)
        WHERE f.sub_status = 'covered'
          AND (v.item_id IS NULL
               OR (v.verdict = 'unverifiable' AND v.recheck_at IS NOT NULL AND v.recheck_at <= ?)${staleShiftedClause})
        -- #4（2026-12-20）：**新装字幕优先**。原来 ORDER BY f.id：新片装上的字幕排在
        -- 400+ 条存量后面，而开启音频兜底档后每条要 20~40s、一轮只处理十几条（8 分钟预算）
        -- ⇒ 新字幕要等几小时才被校验——与「新加的片尽快拿到正确的字幕」相悖。
        -- 按 covered_at DESC（= 字幕最近变成 covered 的时刻，触发器的外部事实）排；NULL 在
        -- DESC 里自动排最后（老数据/没触发过 trigger 的），同刻用 id 兜底保持确定顺序。
        ORDER BY f.covered_at DESC, f.id`,
    )
    // #52：到点判断改由 `recheck_at <= now` 直接在 SQL 做（不再用 checked_at - 7 天近似）；
    // 终态行 recheck_at 为 NULL，`NULL <= ?` 为假，自然被排除。
    .all(now) as Array<{
      item_id: string
      video_path: string
      sidecar_langs: string | null
      verdict: string | null
    }>

  const out: VerifyCandidate[] = []
  for (const r of rows) {
    if (out.length >= limit) break
    let subtitlePath: string | null = null
    try {
      subtitlePath = resolveSidecar(r.video_path, r.sidecar_langs)
    } catch {
      subtitlePath = null
    }
    if (!subtitlePath) continue
    out.push({
      itemId: r.item_id,
      videoPath: r.video_path,
      subtitlePath,
      // 只有补课分支选出的 shifted 才 force；普通候选（无行/冷却到期）的对象形状不变。
      ...(repair && r.verdict === 'shifted' ? { force: true } : {}),
    })
  }
  return out
}

/**
 * 纯判据：这一拍要不要踢一次时间轴校验巡检。
 *
 * 抽成纯函数而不是留在 daemon 的私有方法里，是因为 `runMaintenance` 是 private、
 * 现有测试从不直接驱动它 —— 判据留在里面就**不可测**，而它恰好是三条红线所在：
 *  · 开关关闭时**必须**一次都不跑（默认关，见 DaemonV2Deps.verifySweepEnabled 的论证）；
 *  · 已在跑时**必须**不叠加（runVerifySweep 会串行 spawn ffmpeg，叠加等于抢 IO）；
 *  · 冷启动（lastAt=0）**必须**立即跑一次，否则要等满 1h 才见到第一次结果。
 */
export function shouldRunVerifySweep(opts: {
  enabled: boolean
  inFlight: boolean
  lastAt: number
  now: number
  everyMs?: number
}): boolean {
  if (!opts.enabled || opts.inFlight) return false
  const every = opts.everyMs ?? VERIFY_SWEEP_EVERY_MS
  return opts.lastAt === 0 || opts.now - opts.lastAt >= every
}

export interface VerifySweepDeps {
  db: SweepDb
  repo: SubtitleVerifyRepo
  /** 注入点：检测并落库。默认接线在 cli 侧绑 verifyAndRecord（它自带 needsRecheck 跳过判据）。
   *  必须可注入：ESM 无法 spy 模块导出，而真实实现会 spawn ffmpeg，不注入就没法测本模块。 */
  verify: (c: VerifyCandidate) => Promise<VerifyOutcome | null>
  /**
   * #18：单条检测完成（outcome 非 null）后的可选后处理（自动校正等）。
   * 在单条 `itemTimeoutMs` 之外调用，带独立超时 + 异常隔离：后处理失败/超时只记日志，
   * **不**计入 failed、不阻塞后续条目；其耗时计入批次预算（下一轮开新条目前的预算检查）。
   */
  onVerified?: (c: VerifyCandidate, outcome: VerifyOutcome) => Promise<void>
  /** 后处理超时，默认 VERIFY_SWEEP_AFTER_VERIFY_TIMEOUT_MS。 */
  afterVerifyTimeoutMs?: number
  log: (msg: string) => void
  now: () => number
  /** 批次条数上限，默认 VERIFY_SWEEP_MAX_ITEMS。 */
  maxItems?: number
  /** 批次墙钟预算，默认 VERIFY_SWEEP_BUDGET_MS。 */
  budgetMs?: number
  /** 单条目超时，默认 VERIFY_SWEEP_ITEM_TIMEOUT_MS。 */
  itemTimeoutMs?: number
  /**
   * 注入即启用 **v2 候选查询**（`selectVerifyCandidatesFromFiles`，读 `files`）。
   * 不注入 = 保持旧行为（读 episodes/movies/subtitles，在生产上恒为 0 条）。
   * 灰度靠这一个开关，而不是改旧函数的契约——旧函数仍有 15 条测试钉着它的历史语义。
   */
  resolveSidecar?: (videoPath: string, sidecarLangs: string | null) => string | null
  /**
   * v49（旧 shifted 自动校正补课）：仅当自动校正开启时传 true——让候选查询把「已判 shifted、
   * audio 档、未评估过自动校正」的旧记录选出来（带 force: true）。缺省 false = 与旧行为一致。
   */
  repairStaleShifted?: boolean
}

export interface VerifySweepResult {
  /** 实际跑完检测（含判 unverifiable）的条数。 */
  checked: number
  /** verifyAndRecord 返回 null（哈希未变、不必重检）的条数。 */
  skipped: number
  /** 失败/超时的条数。 */
  failed: number
  /** 因墙钟预算耗尽而没被开工的条数。 */
  budgetSkipped: number
  /** G-17：本轮是否因"连续失败且零成功"被判定为媒体链路不可用而提前中止。 */
  abortedByMediaChain?: boolean
}

/** 给一个 promise 套超时。超时**不取消**底层工作（extractEmbeddedSubtitle 不收 AbortSignal），
 *  只是不再等它——它自己有 5 分钟超时兜底。同 cli/doctor.ts withTimeout 的既有形状。 */
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} 超时（${ms / 1000}s）`)), ms)
  })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

/**
 * 跑一次巡检扫描：选候选 → 串行逐条检测落库，受条数与墙钟双预算约束。
 *
 * **单条失败绝不阻塞后续**（daemon 的既有纪律）：每条包 try/catch，ffmpeg 挂了、文件消失、
 * 编码怪异都只记一行 log 继续下一条。整个函数自己就该是不抛的，否则"一条坏字幕炸掉整个
 * 后台循环"。（历史口径：曾经的调用方 ScoutDaemon.tickInner 那一侧还会再包一层兜底；
 * tickInner 已随 src/v2/daemon.ts 于第 7 步 B 组删除，且本函数当前**无任何生产调用者**
 * ——巡检注入于 2026-08-07 雪藏，见 cmdWatch 里 `verifyRepo` 构造处的说明。故"自己不抛"
 * 现在是唯一一道防线。）
 */
export async function runVerifySweep(deps: VerifySweepDeps): Promise<VerifySweepResult> {
  const maxItems = deps.maxItems ?? VERIFY_SWEEP_MAX_ITEMS
  const budgetMs = deps.budgetMs ?? VERIFY_SWEEP_BUDGET_MS
  const itemTimeoutMs = deps.itemTimeoutMs ?? VERIFY_SWEEP_ITEM_TIMEOUT_MS
  const afterVerifyTimeoutMs = deps.afterVerifyTimeoutMs ?? VERIFY_SWEEP_AFTER_VERIFY_TIMEOUT_MS
  const result: VerifySweepResult = { checked: 0, skipped: 0, failed: 0, budgetSkipped: 0 }
  // G-17：连续失败计数（成功一条即清零）。见下面 catch 分支的论证。
  let consecutiveFailures = 0

  // v2 候选查询（注入 resolveSidecar 即启用）。不注入时保持旧行为，见 VerifySweepDeps 的说明。
  const nowAt = deps.now()
  const candidates = deps.resolveSidecar
    ? selectVerifyCandidatesFromFiles(deps.db, maxItems, deps.resolveSidecar, nowAt, {
        repairStaleShifted: deps.repairStaleShifted === true,
      })
    : selectVerifyCandidates(deps.db, maxItems)
  if (candidates.length === 0) return result

  const startedAt = deps.now()
  for (const [index, c] of candidates.entries()) {
    // 只在**开新条目之前**查预算（软预算语义，同 EMBEDDED_TOTAL_BUDGET_MS）。第一条天然
    // 无条件被开工：startedAt 取自循环前一行，index 0 时 elapsed 恒 0 必然小于预算——
    // 这是刻意依赖的性质，预算防的是"多条累加成小时级"，不是"单条慢"（那是 itemTimeoutMs
    // 的职责）；一条都不开就返回会让本分支在慢盘上彻底失效、永不铺量。
    if (deps.now() - startedAt >= budgetMs) {
      result.budgetSkipped = candidates.length - index
      deps.log(
        `verify sweep: 墙钟预算 ${budgetMs}ms 耗尽，本轮剩余 ${result.budgetSkipped} 条留给下一轮`,
      )
      break
    }
    // 串行 await：绝不并行（软路由 IO 抢占，见文件头）。
    try {
      // v49：补课候选在日志里先亮一行，回归时能一眼看出哪几条旧 shifted 被复核。
      if (c.force === true) {
        deps.log(`verify sweep: 复核旧 shifted 结论 item=${c.itemId}（自动校正补课）`)
      }
      const outcome = await withTimeout(
        deps.verify(c),
        itemTimeoutMs,
        `verify ${c.itemId}`,
      )
      if (outcome === null) {
        result.skipped++
      } else {
        result.checked++
        // #18：后处理（自动校正）——在单条超时之外；失败只记一行，不影响本轮计数。
        if (deps.onVerified) {
          try {
            await withTimeout(
              deps.onVerified(c, outcome),
              afterVerifyTimeoutMs,
              `verify post ${c.itemId}`,
            )
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error)
            deps.log(`verify sweep: item ${c.itemId} 后处理失败（隔离，继续下一条）：${msg}`)
          }
        }
      }
    } catch (error) {
      // 失败不阻塞：记一行继续下一条。刻意**不落库**——超时/异常意味着我们不知道结论，
      // 写一行假的 unverifiable 会让 needsRecheck 认为"检过了"，从此再也不重试。
      result.failed++
      consecutiveFailures++
      const msg = error instanceof Error ? error.message : String(error)
      deps.log(`verify sweep: item ${c.itemId} 检测失败（隔离，继续下一条）：${msg}`)
      // G-17（2026-12-10）：**连续失败 = 媒体链路整体不可用，不是逐条的问题**。
      // 生产实测（20:01:39.079~.085Z）：13 条失败全部落在 6 毫秒内，说明那一刻整个挂载读不了
      // （rclone 抖动/FUSE 短暂不可用），而不是 13 个字幕各自坏了。
      // 没有这道闸时，sweep 会在挂载故障期间把整批条目挨个烧成 failed（虽然不落库，
      // 但白白耗掉本轮窗口，且日志被 13 行同样的噪音刷满）。连续 3 条失败就中止，
      // 给一条能看懂的原因，把窗口留给下次挂载恢复后。
      if (ENOTCONN_RE.test(msg)) {
        // G-24（2026-12-10）：**ENOTCONN 立即中止，不看本轮有没有成功过**。
        // G-18 实测确认：`ENOTCONN` = "Transport endpoint is not connected" = 挂载已断，
        // 一个 6 毫秒窗口里能连出 13 条同型失败。G-17 的"零成功"前提在这种情况下太严——
        // 生产实测（06:18）出现过 `检查 2 / 失败 18`（90%），因为中途偶然成功一条就不中止，
        // 于是一整轮窗口被烧在断开的挂载上。ENOTCONN 本身就是"链路没了"的直接证据，
        // 不需要再靠"连续零成功"去推断。
        deps.log(
          `verify sweep: 遇到 ENOTCONN（挂载已断开）→ 立即中止本轮`
          + `（已在 ${result.checked} 条成功 / ${result.failed} 条失败之后，`
          + `剩余 ${candidates.length - index - 1} 条留给下一轮）`,
        )
        result.abortedByMediaChain = true
        break
      }
      if (result.checked === 0 && consecutiveFailures >= CONSECUTIVE_FAILURE_ABORT) {
        deps.log(
          `verify sweep: 连续 ${consecutiveFailures} 条失败且本轮尚未成功任何一条`
          + ` → 判定媒体链路当前不可用，中止本轮（剩余 ${candidates.length - index - 1} 条留给下一轮）`,
        )
        result.abortedByMediaChain = true
        break
      }
      continue
    }
    consecutiveFailures = 0
  }

  return result
}
