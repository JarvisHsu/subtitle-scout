/**
 * shifted 字幕自动校正闭环（#18，2026-12-21）。
 *
 * 背景：sweep 检出 shifted 只落结论、等用户点校正；115 首轮就抓到 8 条（The Expanse 7 集 +
 * 狂赌之渊2，偏移 −3.8s ~ +4.4s）。用户标准是"字幕必须和影片同步"，不能靠人盯。
 *
 * 设计约束（见 openspec/changes/verify-correct-loop/design.md）：
 *  · **默认关闭**（env `VERIFY_AUTO_CORRECT`），部署显式打开才执行；
 *  · 只动**高置信音频档 shifted**：|offset| ≥ 500ms，且（≥2 个可靠窗口一致，差 ≤300ms，
 *    最高 r ≥ 0.50；或单窗 r ≥ 0.65 且 prominence ≥ 0.30）。阈值依据 115 实测 8 条分布；
 *  · 只平移一次：已有 `.scout-backup` 备份 → 跳过（幂等）；
 *  · 平移成功后用同一份校验执行器重检；重检超时/抛错 → 写一条 `unverifiable` 兜底
 *    （subtitle_hash = 平移后文件哈希），绝不能把旧 `shifted` + 旧 hash 留在库里——
 *    sweep 不重选 shifted 行、手动校正又会被 isRecordStale 409 拒绝，那是一个死锁；
 *  · 本模块只做判定与编排，IO 全部注入（shift/exists/hashSubtitle/verify/repo），离线可测。
 */
import type { SubtitleVerifyRepo } from '../v2/subtitleVerifyRepo.js'
import type { VerifyOutcome } from './verifySubtitle.js'
import { BACKUP_SUFFIX, type ShiftResult } from './shiftTiming.js'

/** 自动校正的最小绝对偏移（低于此值不动：人几乎感知不到，且 verify 的 shifted 门槛是 300ms）。 */
export const AUTO_CORRECT_MIN_ABS_OFFSET_MS = 500

/** 多窗口一致容差（比 audioAlign 的 600ms 更严：自动写盘要求两窗说的是同一个数）。 */
export const AUTO_CORRECT_AGREEMENT_MS = 300

/** 多窗口自动校正的最低相关系数（最高那个窗口）。 */
export const AUTO_CORRECT_MIN_R_TWO_WINDOWS = 0.50

/** 单窗口自动校正的最低相关系数 / 突出度（没有第二窗印证，更高门槛）。 */
export const AUTO_CORRECT_MIN_R_SINGLE_WINDOW = 0.65
export const AUTO_CORRECT_MIN_PROM_SINGLE_WINDOW = 0.30

/** 平移后重检的墙钟截止。重检走同一校验执行器（缺时长探测 15s + 音频两窗总预算 60s 等）。 */
export const AUTO_CORRECT_RECHECK_TIMEOUT_MS = 120_000

export interface AutoCorrectDecision {
  eligible: boolean
  /** 内部诊断（英文，同 verify detail 口径）。 */
  reason: string
}

/**
 * 只看结论本身能否自动校正（纯函数）。不通过时调用方保持原记录与文件不动。
 *
 * 注意：门槛基于 `outcome.audio.windows`（结构化可靠窗口证据）——不是解析 detail 字符串。
 */
export function decideAutoCorrect(outcome: VerifyOutcome): AutoCorrectDecision {
  if (outcome.verdict !== 'shifted') {
    return { eligible: false, reason: `not shifted (${outcome.verdict})` }
  }
  if (outcome.referenceTier !== 'audio') {
    return { eligible: false, reason: `reference tier is ${outcome.referenceTier ?? 'none'}, not audio` }
  }
  if (outcome.offsetMs === null || !Number.isFinite(outcome.offsetMs)) {
    return { eligible: false, reason: 'missing offset' }
  }
  if (Math.abs(outcome.offsetMs) < AUTO_CORRECT_MIN_ABS_OFFSET_MS) {
    return {
      eligible: false,
      reason: `offset ${outcome.offsetMs}ms below ${AUTO_CORRECT_MIN_ABS_OFFSET_MS}ms`,
    }
  }
  const windows = outcome.audio?.windows ?? []
  if (windows.length === 0) {
    return { eligible: false, reason: 'no structured audio window evidence' }
  }
  if (windows.length === 1) {
    const w = windows[0]!
    if (w.r < AUTO_CORRECT_MIN_R_SINGLE_WINDOW || w.prominence < AUTO_CORRECT_MIN_PROM_SINGLE_WINDOW) {
      return {
        eligible: false,
        reason: `single window too weak for auto-correct (r=${w.r.toFixed(3)}, prom=${w.prominence.toFixed(3)})`,
      }
    }
    return {
      eligible: true,
      reason: `single window r=${w.r.toFixed(3)} prom=${w.prominence.toFixed(3)} offset=${outcome.offsetMs}ms`,
    }
  }
  const offsets = windows.map((w) => w.offsetMs)
  const spread = Math.max(...offsets) - Math.min(...offsets)
  if (spread > AUTO_CORRECT_AGREEMENT_MS) {
    return {
      eligible: false,
      reason: `audio windows disagree (spread ${spread}ms > ${AUTO_CORRECT_AGREEMENT_MS}ms)`,
    }
  }
  const bestR = Math.max(...windows.map((w) => w.r))
  if (bestR < AUTO_CORRECT_MIN_R_TWO_WINDOWS) {
    return {
      eligible: false,
      reason: `two windows agree but r=${bestR.toFixed(3)} < ${AUTO_CORRECT_MIN_R_TWO_WINDOWS}`,
    }
  }
  return {
    eligible: true,
    reason: `${windows.length} windows agree (spread ${spread}ms) best r=${bestR.toFixed(3)} offset=${outcome.offsetMs}ms`,
  }
}

export interface AutoCorrectDeps {
  repo: Pick<SubtitleVerifyRepo, 'upsertVerifyResult'>
  /** 注入点：按 offsetMs 平移（默认 shiftSubtitleTiming：基于 .scout-backup 重算，失败原文件不动）。 */
  shift: (subtitlePath: string, offsetMs: number) => Promise<ShiftResult>
  /** 注入点：判备份是否存在（默认 existsSync）。 */
  exists: (path: string) => boolean
  /** 注入点：算字幕内容哈希（兜底 unverifiable 用，默认 hashSubtitleContent）。 */
  hashSubtitle: (path: string) => Promise<string | null>
  /** 注入点：重检（默认共享 verifyRunner）。 */
  verify: (itemId: string, videoPath: string, subtitlePath: string) => Promise<VerifyOutcome | null>
  now: () => number
  log: (msg: string) => void
  /** 备份后缀，默认 shiftTiming.BACKUP_SUFFIX。 */
  backupSuffix?: string
  /** 重检超时，默认 AUTO_CORRECT_RECHECK_TIMEOUT_MS。 */
  recheckTimeoutMs?: number
}

export interface AutoCorrectInput {
  itemId: string
  videoPath: string
  subtitlePath: string
  outcome: VerifyOutcome
}

export type AutoCorrectResult =
  | { applied: true; offsetMs: number; verdict: string }
  | { applied: false; reason: string }

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`recheck timed out after ${ms}ms`))
    }, ms)
    p.then(
      (v) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(e instanceof Error ? e : new Error(String(e)))
      },
    )
    // 调用方可能不 await 这个 promise 的 rejection 分支以外的路径；这里已全部收敛到 reject/resolve。
  })
}

/**
 * 对一条高置信 shifted 结论执行自动校正：平移（带备份）→ 重检 → 落库（重检由 verify 完成）。
 * 返回 `applied` 表示"是否真的改写了文件"；未应用时文件与库均未动。
 */
export async function autoCorrectShifted(
  deps: AutoCorrectDeps,
  input: AutoCorrectInput,
): Promise<AutoCorrectResult> {
  const { itemId, videoPath, subtitlePath, outcome } = input
  const decision = decideAutoCorrect(outcome)
  if (!decision.eligible) {
    // v49：门槛不足也要留一行日志（spec「每次自动校正尝试 MUST 输出一行日志（含跳过原因）」）；
    // 否则补课对把握不够的旧记录试完在日志里完全看不见，回归时无从判断它是否评估过。
    deps.log(`auto-correct: item=${itemId} skipped: ${decision.reason}`)
    return { applied: false, reason: decision.reason }
  }
  const offsetMs = outcome.offsetMs as number
  const backupSuffix = deps.backupSuffix ?? BACKUP_SUFFIX
  if (deps.exists(`${subtitlePath}${backupSuffix}`)) {
    deps.log(`auto-correct: item=${itemId} skipped: backup already exists (already corrected once)`)
    return { applied: false, reason: 'backup already exists' }
  }

  let shifted: ShiftResult
  try {
    shifted = await deps.shift(subtitlePath, offsetMs)
  } catch (e) {
    shifted = { ok: false, detail: `shift threw: ${e instanceof Error ? e.message : String(e)}` }
  }
  if (!shifted.ok) {
    // shiftTiming 保证失败时原文件完好无损；DB 保持原 shifted 记录。
    deps.log(`auto-correct: item=${itemId} offset=${offsetMs}ms shift failed: ${shifted.detail}`)
    return { applied: false, reason: 'shift failed' }
  }

  let outcome2: VerifyOutcome | null = null
  let failure: string | null = null
  try {
    outcome2 = await withTimeout(
      deps.verify(itemId, videoPath, subtitlePath),
      deps.recheckTimeoutMs ?? AUTO_CORRECT_RECHECK_TIMEOUT_MS,
    )
  } catch (e) {
    failure = e instanceof Error ? e.message : String(e)
  }

  if (outcome2 !== null && failure === null) {
    deps.log(`auto-correct: item=${itemId} offset=${offsetMs}ms -> ${outcome2.verdict} (applied)`)
    return { applied: true, offsetMs, verdict: outcome2.verdict }
  }

  // 平移成功但重检没给出结论（超时/抛错，或 verifyAndRecord 返回 null）：
  // 写一条 unverifiable 兜底（新 hash），避免旧 shifted + 旧 hash 留在库里形成死锁。
  const reason = failure ?? 'recheck returned no outcome'
  let hash: string | null = null
  try {
    hash = await deps.hashSubtitle(subtitlePath)
  } catch {
    hash = null
  }
  try {
    deps.repo.upsertVerifyResult({
      itemId,
      verdict: 'unverifiable',
      offsetMs: null,
      score: null,
      referenceTier: null,
      subtitlePath,
      subtitleHash: hash,
      checkedAt: deps.now(),
      detail: `auto-correct applied offset=${offsetMs}ms; recheck failed: ${reason}`,
    })
  } catch (e) {
    deps.log(`auto-correct: item=${itemId} fallback record failed: ${String(e)}`)
  }
  deps.log(`auto-correct: item=${itemId} offset=${offsetMs}ms -> unverifiable (recheck failed: ${reason})`)
  return { applied: true, offsetMs, verdict: 'unverifiable' }
}
