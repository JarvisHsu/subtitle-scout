/**
 * 音频能量窗口对齐档（#5，2026-12-20）——给"云盘媒体 + 没有参考字幕"的条目一条**读得动**的
 * 时间轴校验路径。
 *
 * ## 为什么需要这个新档（2026-12-20 生产实测，issue #5）
 *
 * 已有的两条参考源在 115（夸克网盘 → AList → rclone FUSE）上都不成立：
 *   · ① 内嵌字幕轨：抽一条轨要顺序读完整个视频（平均 7.4 GB、115 上冷读 ~4 MB/s ⇒ 约 30 分钟），
 *     比整轮巡检预算还长一个量级；`VERIFY_SKIP_EMBEDDED_TIER=1` 之后这条层压根不试。
 *   · ② 同目录字幕：库里 416 个 covered 条目里 384 个只有一份 zh-Hans 字幕，没有第二份可当参考。
 * ⇒ 巡检开了也只能写出清一色 `unverifiable: no reference source`，等于没验。
 *
 * 而用户报的问题是真实存在的（"不少外挂字幕快了一点，两边不同步"）：字幕站下载的字幕经常
 * 是对着另一个发布版本（片头 logo 长度、帧率、加长版）定的轴，整体平移一两秒是常态。
 *
 * 本档的做法：**只解一小段音频**（默认 45 秒对话段 + 两侧各 10 秒取整窗，共 65 秒），
 * 把音量包络（100ms 一格 dB 值）和"字幕 cue 覆盖掩码"做**皮尔逊互相关**，在 ±10 秒内找峰值。
 * 代价只有 ~65 秒的码流（1080p WEB-DL ≈ 40MB ⇒ 冷读 10~20 秒；4K 重码流按字节预算直接跳过，
 * 见 `AUDIO_MAX_WINDOW_BYTES`）——比读整片便宜两个数量级。
 *
 * ## 为什么是皮尔逊互相关而不是 Jaccard（与 alignDetect 的差别）
 *
 * alignDetect 是给"两条同构时间轴骨架"（字幕 vs 字幕）用的精确比对（Jaccard + 0.75/0.85 阈值）。
 * 这里的一侧是**音频能量**：没有离散的"有人说话"真值——音乐/音效都会响，阈值化的 Jaccard
 * 对阈值极端敏感（2026-12-20 实测：阈值取 p10+25% 与 p10+40% 让同一窗口的分数从 0.83 掉到
 * 0.76，而错误位移的分数掉得没那么快）。皮尔逊相关没有阈值参数，只看**形状**：字幕有台词
 * 的段落音量应当偏高、空档偏低；空档/持续音乐只是把方差压小（r 变低 ⇒ 判"不可靠"，诚实沉默），
 * 不会凭空造出一个高分的假峰值。
 *
 * ## 为什么只认"可靠窗口"，以及阈值的实测依据（2026-12-20，115 上 11 个真实条目）
 *
 * 同一窗口对"真轴"和"人为平移 +3s"各测一次。可靠的窗口（真轴偏移 0/±100ms）：
 *
 *   Why.Women.Kill S01E02 w0   r=0.666  次峰 0.348  prom=0.318
 *   Why.Women.Kill S01E05 w0   r=0.502  次峰 0.320  prom=0.182
 *   Why.Women.Kill S01E08 w0   r=0.510  次峰 0.349  prom=0.161
 *   AHS S03E11 w2              r=0.536  次峰 0.390  prom=0.146
 * 不可靠的窗口（峰值落在 -38s / +25s / +33s 之类的噪声位移上）：
 *
 *   第4集 w0 (开场)   r=0.369 prom=0.080（平移 +3s 后冒出一个 r=0.511 的假峰）
 *   第7集 w2          r=0.305 prom=0.029
 *   The.Great.Escape w2 r=0.181 prom=0.023
 *   Why.Women.Kill S01E05 w2 r=0.430 prom=0.030
 *
 * 观察：**失败窗口集中在片头/片尾**（开场音乐、片尾曲/字幕卡，cue 密度高但和语音对不上）。
 * 所以 `pickDialogueWindows` 把字幕时间轴的首尾各 12% 切掉；剩下窗口用
 * `AUDIO_MIN_R=0.45` + `AUDIO_MIN_PROMINENCE=0.10` 作可靠门（实测可靠/不可靠之间有一条
 * 0.43→0.50、prom 0.03→0.15 的空隙）。
 *
 * 单窗口可靠但没第二个窗口佐证时，要求更强的证据（`AUDIO_STRONG_R=0.55` +
 * `AUDIO_STRONG_PROMINENCE=0.15`）：一次误判就会去改用户的字幕文件，宁可漏。
 * 两个窗口都可靠但不一致（相差 > 600ms）→ 判**不一致**（多半是帧率漂移或窗口噪声），
 * 不产出任何 finding（不猜）。
 *
 * ## 铁律不变：本模块只检测，不写盘
 *
 * 输出只是 `{ offsetMs, score, detail }`，写不写、怎么交给 verifySubtitle 判三值由调用方定。
 * 校正（shiftTiming）仍然只有用户/上层显式动作才能触发。
 *
 * ## 纯函数 / 注入点
 *
 * 解码（spawn ffmpeg）是唯一的 IO，做成注入点 `decode`；其余（包络、掩码、相关、选窗、
 * 共识）都是纯函数，单测不需要 ffmpeg。
 */
import { execFile as nodeExecFile } from 'node:child_process'
import { BIN_MS, type SpeechSpan } from './alignDetect.js'

/** 解码音频的采样率（单声道 s16le）。8 kHz 足够表达音节级能量包络（语音基频+共振峰 < 4kHz）。 */
export const AUDIO_SAMPLE_RATE = 8000

/** 参与相关的"核心窗口"长度。45 秒 × 45% 覆盖率 ⇒ 20~30 条 cue，足够压出 4~8 个"台词/空档"周期。 */
export const AUDIO_WINDOW_MS = 45_000

/** 两侧补边 = 最大搜索位移。±10 秒覆盖"片头 logo / 版本差异"造成的常见恒定偏移。 */
export const AUDIO_PAD_MS = 10_000

/** 至少有 2 个窗口才做一致性共识；最多就测这么多（每个窗口一次 ffmpeg 解码）。 */
export const AUDIO_MAX_WINDOWS = 2

/** 窗口内字幕覆盖率的**下限**：太低（<25% 没有几条台词）的窗口在能量上没信息量，不选。 */
export const AUDIO_MIN_WINDOW_COVERAGE = 0.25

/** 窗口内至少要有几条 cue 才值得解一段音频。 */
export const AUDIO_MIN_WINDOW_CUES = 6

/** 选窗时切掉的片头/片尾比例：片头曲、片尾字幕卡是"高 cue 密度但音量形状对不上"的噪声源
 *  （实测全部失败窗口都落在首尾，见文件头）。 */
export const AUDIO_SKIP_HEAD_FRACTION = 0.12
export const AUDIO_SKIP_TAIL_FRACTION = 0.12

/** 可靠窗口门槛：峰值相关系数与"比次峰高出多少"（prominence）。取值依据见文件头实测表。 */
export const AUDIO_MIN_R = 0.45
export const AUDIO_MIN_PROMINENCE = 0.10

/** 只有**一个**可靠窗口时的更严门槛（没有第二个窗口交叉印证，误判代价 = 一次错误的平移）。 */
export const AUDIO_STRONG_R = 0.55
export const AUDIO_STRONG_PROMINENCE = 0.15

/** 两个可靠窗口的偏移相差超过它 → 判"不一致"（不是恒定平移，不猜）。 */
export const AUDIO_AGREEMENT_MS = 600

/**
 * 单窗口的字节预算（默认 **192 MiB**；#24 / audio-window-budget，2026-12-23）。
 *
 * 历史（2026-12-20 观测，已按 2026-12-23 实测更正阈值）：当天记录 1080p WEB-DL（5.5 Mbps）
 * 65 秒窗 ≈ 45 MB ⇒ 10~20s；4K WEB-DL（15 Mbps）≈ 120 MB ⇒ 50~70s（逼近 90s 单条超时）；
 * 4K UHD REMUX（60~80 Mbps）≈ 500~700 MB ⇒ 3 分钟以上（实测 120s 解不完）。当时据此定 64 MiB。
 *
 * 2026-12-23 在 115 容器内用与 decodeAudioWindow 相同的 ffmpeg 参数冷读复测（两次输出均
 * 1,040,000 B = 65s×8kHz×16bit 齐全）：
 *   · The.Expanse.S06E06 2160p WEB-DL（9.88GB/3823.7s → 均 20.7 Mbps，估算 168 MiB）⇒ **13.3s**
 *   · Marvel's The Punisher S01E13 2160p WEBRip（13.62GB/3250s → 均 33.5 Mbps，估算 260 MiB）⇒ **25.3s**
 * → 64 MiB 阈值把 64–192 MiB 档（线上 130 条 4K WEB-DL）全部挡在音频兜底之外，而它们实际只需
 *   十几秒。默认改为 192 MiB（最慢实测 ~≤18s，留足 30s 单窗超时余量）；260 MiB 档 25.3s 贴近
 *   上限，不纳入默认，部署可用 env `VERIFY_AUDIO_MAX_WINDOW_MB` 按链路速度覆盖。
 * 超预算仍直接跳过、返回 null（不产出假结论）。预算按 `sizeBytes / durationSec * 解码时长`
 * 估算（两条元数据都可得时才估算；缺任一 → 放行，由 itemTimeoutMs 兜底）。
 */
export const AUDIO_MAX_WINDOW_BYTES = 192 * 1024 * 1024

/** ffmpeg 单窗解码的墙钟超时。到点不再等它（见 decodeAudioWindow 的实现注释）。
 *
 *  取 30s 而不是 75s（2026-12-20 首轮生产实测）：sweep 的**单条超时是 90s**
 *  （VERIFY_SWEEP_ITEM_TIMEOUT_MS），两个窗口各 75s 最坏 150s ⇒ 大量条目被外层掐成
 *  `verify N 超时（90s）`（不落库、白烧窗口）。30s × 2 = 60s 稳在 90s 内；
 *  正常 1080p 冷读 10~20s 通过，4K 重码流窗口在 30s 被止损后落入 no measurement → unverifiable。 */
export const AUDIO_DECODE_TIMEOUT_MS = 30_000

/** 整个音频档（所有窗口）的总墙钟预算：开新窗口之前查。与 90s 单条超时对齐留 30s 余量。 */
export const AUDIO_TOTAL_BUDGET_MS = 60_000

/** 次峰排除带（±2 秒）：避免把主峰旁边因平滑/取整造成的肩峰当成"第二个峰"。 */
const SECOND_PEAK_EXCLUDE_BINS = 20

export interface AudioWindowCandidate {
  /** 窗口起点（毫秒，绝对时间轴，对应该条字幕自己的时间基准）。 */
  startMs: number
  /** 窗口内开始的 cue 条数。 */
  cueCount: number
  /** 窗口内字幕覆盖时长 / 窗口时长，[0,1]。 */
  coverage: number
}

function isValidSpan(s: SpeechSpan): boolean {
  return Number.isFinite(s.startMs) && Number.isFinite(s.endMs) && s.endMs > s.startMs && s.startMs >= 0
}

function overlapMs(a0: number, a1: number, b0: number, b1: number): number {
  const lo = Math.max(a0, b0)
  const hi = Math.min(a1, b1)
  return hi > lo ? hi - lo : 0
}

/**
 * 从字幕 cue 分布里挑出最多 `maxWindows` 个**对话密集、且远离片头片尾**的窗口。
 *
 * 纯函数：不读文件、不碰 IO。窗口位置以**字幕时间轴**为坐标（不依赖视频时长——库里 259/416
 * 个 covered 条目 `duration_sec` 为 NULL，拿它算比例会让一大半条目直接没窗口可挑）。
 */
export function pickDialogueWindows(
  spans: readonly SpeechSpan[],
  opts: {
    windowMs?: number
    maxWindows?: number
    skipHeadFraction?: number
    skipTailFraction?: number
    minCoverage?: number
    minCues?: number
  } = {},
): AudioWindowCandidate[] {
  const windowMs = opts.windowMs ?? AUDIO_WINDOW_MS
  const maxWindows = opts.maxWindows ?? AUDIO_MAX_WINDOWS
  const skipHead = opts.skipHeadFraction ?? AUDIO_SKIP_HEAD_FRACTION
  const skipTail = opts.skipTailFraction ?? AUDIO_SKIP_TAIL_FRACTION
  const minCoverage = opts.minCoverage ?? AUDIO_MIN_WINDOW_COVERAGE
  const minCues = opts.minCues ?? AUDIO_MIN_WINDOW_CUES
  if (maxWindows <= 0 || windowMs <= 0) return []

  const usable = spans.filter(isValidSpan).sort((a, b) => a.startMs - b.startMs)
  if (usable.length === 0) return []

  const firstStart = usable[0]!.startMs
  const lastEnd = Math.max(...usable.map((s) => s.endMs))
  const total = lastEnd - firstStart
  const rangeStart = firstStart + total * Math.max(0, Math.min(0.45, skipHead))
  const rangeEnd = lastEnd - total * Math.max(0, Math.min(0.45, skipTail))
  // 窗口**起点**的合法区间：窗口必须整个落在 [rangeStart, rangeEnd] 里（不越出切掉的首尾）。
  const startHi = rangeEnd - windowMs
  if (startHi < rangeStart) return []

  // 候选起点：合法区间内的 span 起点（密度最高的窗口起点一定在某条 cue 的起点上）。
  // 对齐到 BIN_MS 整数格：窗口起点决定掩码/包络的格网格，起点不是 100ms 整倍时真实 cue 的
  // 边界会被 floor/ceil 多算一格（实测合成信号下能掉 0.1+ 的 r）。
  const snap = (ms: number): number => Math.round(ms / BIN_MS) * BIN_MS
  const starts: number[] = []
  for (const s of usable) {
    const st = snap(s.startMs)
    if (st >= rangeStart && st <= startHi && !starts.includes(st)) starts.push(st)
  }

  const evaluate = (startMs: number): AudioWindowCandidate => {
    const endMs = startMs + windowMs
    let covered = 0
    let cueCount = 0
    for (const s of usable) {
      if (s.startMs >= endMs) break
      if (s.endMs <= startMs) continue
      covered += overlapMs(startMs, endMs, s.startMs, s.endMs)
      if (s.startMs >= startMs) cueCount++
    }
    return { startMs, cueCount, coverage: covered / windowMs }
  }

  // 把合法起点区间切成 maxWindows 段，每段各挑覆盖最高的起点（= 时间轴上分散的多个窗口）。
  const segCount = Math.max(1, maxWindows)
  const segLen = (startHi - rangeStart) / segCount
  const out: AudioWindowCandidate[] = []
  for (let seg = 0; seg < segCount; seg++) {
    const segLo = rangeStart + seg * segLen
    const segHi = seg === segCount - 1 ? startHi : segLo + segLen
    const segLoSnap = snap(segLo)
    const cands = [segLoSnap, ...starts.filter((s) => s >= segLoSnap && (seg === segCount - 1 ? s <= segHi : s < segHi))]
    let best: AudioWindowCandidate | null = null
    for (const s of cands) {
      const c = evaluate(s)
      if (best === null || c.coverage > best.coverage) best = c
    }
    if (best !== null && best.coverage >= minCoverage && best.cueCount >= minCues) {
      out.push(best)
    }
  }
  return out
}

/**
 * s16le 单声道 PCM → 每 100ms 一格的 dB 包络（3 格平滑）。
 *
 * dB 定义沿用实验脚本：`20*log10(rms+1)`。常数偏移对皮尔逊相关无影响，故不乘 1/32768。
 * 平滑（3 格）压掉单格毛刺，实测对峰形更稳。
 */
export function buildEnvelopeDbfs(
  pcm: Buffer,
  opts: { sampleRate?: number; binMs?: number } = {},
): Float32Array {
  const sampleRate = opts.sampleRate ?? AUDIO_SAMPLE_RATE
  const binMs = opts.binMs ?? BIN_MS
  const samplesPerBin = Math.max(1, Math.round((sampleRate * binMs) / 1000))
  const n = Math.floor(pcm.length / 2 / samplesPerBin)
  const db = new Float32Array(n)
  for (let b = 0; b < n; b++) {
    let sum = 0
    const off = b * samplesPerBin
    for (let i = 0; i < samplesPerBin; i++) {
      const v = pcm.readInt16LE((off + i) * 2)
      sum += v * v
    }
    db[b] = 20 * Math.log10(Math.sqrt(sum / samplesPerBin) + 1)
  }
  const sm = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    let acc = 0
    let cnt = 0
    for (let k = -1; k <= 1; k++) {
      const j = i + k
      if (j >= 0 && j < n) { acc += db[j]!; cnt++ }
    }
    sm[i] = acc / cnt
  }
  return sm
}

/** 字幕 cue → 布尔掩码（1 = 该格有字幕）。`startMs` 是掩码第 0 格对应的绝对时间。 */
export function buildCueMask(
  spans: readonly SpeechSpan[],
  startMs: number,
  lengthMs: number,
  binMs: number = BIN_MS,
): Float32Array {
  const n = Math.max(0, Math.ceil(lengthMs / binMs))
  const mask = new Float32Array(n)
  for (const s of spans) {
    if (!isValidSpan(s)) continue
    const from = Math.max(0, Math.floor((s.startMs - startMs) / binMs))
    const to = Math.min(n, Math.ceil((s.endMs - startMs) / binMs))
    for (let i = from; i < to; i++) mask[i] = 1
  }
  return mask
}

/**
 * 掩码 × 包络的皮尔逊互相关曲线。
 *
 * 符号与 alignDetect.detectOffset 一致：**正位移 = 我们的字幕比参考（这里是音频）晚**。
 * 实现：`mask[i]` 对 `env[i - shift]`（shift > 0 时把 env 往左看，等于说字幕往右偏了）。
 * 只在重叠区算（重叠 < 50 格 → 记 0，证据不足）。
 */
export function pearsonShiftCurve(
  mask: ArrayLike<number>,
  env: ArrayLike<number>,
  maxShiftBins: number,
): Float32Array {
  const n = Math.min(mask.length, env.length)
  const out = new Float32Array(2 * maxShiftBins + 1)
  if (n <= 0) return out
  for (let sh = -maxShiftBins; sh <= maxShiftBins; sh++) {
    const i0 = Math.max(0, sh)
    const i1 = Math.min(n, n + sh)
    const cnt = i1 - i0
    if (cnt < 50) continue
    let sx = 0
    let sy = 0
    let sxx = 0
    let syy = 0
    let sxy = 0
    for (let i = i0; i < i1; i++) {
      const x = mask[i]!
      const y = env[i - sh]!
      sx += x
      sy += y
      sxx += x * x
      syy += y * y
      sxy += x * y
    }
    const vx = sxx - (sx * sx) / cnt
    const vy = syy - (sy * sy) / cnt
    if (vx <= 1e-9 || vy <= 1e-9) continue
    out[sh + maxShiftBins] = (sxy - (sx * sy) / cnt) / Math.sqrt(vx * vy)
  }
  return out
}

export interface AudioCurveSummary {
  /** 最佳位移（毫秒，正 = 字幕偏晚）。 */
  offsetMs: number
  /** 最佳位移处的相关系数。 */
  r: number
  /** 主峰 ±2s 之外的最高相关值。 */
  secondBestR: number
  /** r - secondBestR：峰值有多"尖"。 */
  prominence: number
}

export function summarizeAudioCurve(curve: Float32Array, maxShiftBins: number): AudioCurveSummary {
  let bi = 0
  for (let i = 1; i < curve.length; i++) {
    const v = curve[i]!
    const bv = curve[bi]!
    if (v > bv || (v === bv && Math.abs(i - maxShiftBins) < Math.abs(bi - maxShiftBins))) bi = i
  }
  const r = curve[bi] ?? 0
  let second = -1
  for (let i = 0; i < curve.length; i++) {
    if (Math.abs(i - bi) > SECOND_PEAK_EXCLUDE_BINS && curve[i]! > second) second = curve[i]!
  }
  if (second < 0) second = 0
  return {
    offsetMs: (bi - maxShiftBins) * BIN_MS,
    r,
    secondBestR: second,
    prominence: r - second,
  }
}

export interface DecodeAudioWindowOpts {
  sampleRate?: number
  timeoutMs?: number
  ffmpegPath?: string
  /** 注入点：测试用（不 spawn 真 ffmpeg）。签名同 node:child_process.execFile 的最小子集。 */
  execFileImpl?: typeof nodeExecFile
}

/**
 * 解出 `[startSec, startSec+durSec)` 的 8kHz 单声道 s16le PCM。失败/超时 → null（不抛）。
 *
 * ⚠️ **超时必须自己用 race 实现，不能只靠 execFile 的 `timeout` 选项**：2026-12-20 实测 4K
 * REMUX 窗口解码时 ffmpeg 进程会掉进 D 状态（不可中断的 FUSE 读），这时 SIGTERM/SIGKILL
 * 都送不进去，`execFile` 的 timeout 触发了也要等子进程真的退出才回调——外层 promise 会跟着
 * 无限期挂着（实测 6 分钟没回）。这里在超时点直接 resolve(null) 并把子进程丢给系统收尸，
 * 保证调用方的 90s 单条超时/预算永不被一个卡死的子进程拖穿。
 */
export function decodeAudioWindow(
  videoPath: string,
  startSec: number,
  durSec: number,
  opts: DecodeAudioWindowOpts = {},
): Promise<Buffer | null> {
  const bin = opts.ffmpegPath?.trim() || process.env.FFMPEG_PATH?.trim() || 'ffmpeg'
  const sampleRate = opts.sampleRate ?? AUDIO_SAMPLE_RATE
  const timeoutMs = opts.timeoutMs ?? AUDIO_DECODE_TIMEOUT_MS
  const impl = opts.execFileImpl ?? nodeExecFile
  const args = [
    '-nostdin', '-v', 'error',
    '-ss', String(startSec),
    '-t', String(durSec),
    '-i', videoPath,
    '-vn', '-ac', '1', '-ar', String(sampleRate),
    '-f', 's16le', 'pipe:1',
  ]
  return new Promise<Buffer | null>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (b: Buffer | null) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      resolve(b)
    }
    let child: ReturnType<typeof nodeExecFile> | undefined
    try {
      child = impl(
        bin,
        args,
        { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
        (err, stdout) => {
          if (err) { finish(null); return }
          const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout as unknown as string)
          finish(buf.length > 0 ? buf : null)
        },
      )
    } catch {
      finish(null)
      return
    }
    timer = setTimeout(() => {
      try { (child as { kill?: (sig?: string) => void } | undefined)?.kill?.('SIGKILL') } catch { /* 尽力而为 */ }
      finish(null)
    }, timeoutMs)
  })
}

/** 单个**可靠**窗口的证据（只含过可靠门的窗口）。给上层做结构化判定用（#18 自动校正
 *  门槛要判断"几窗、窗间是否一致、各自 r/prom"，不能靠解析 detail 字符串）。 */
export interface AudioWindowEvidence {
  /** 窗口起点（毫秒，字幕时间轴绝对坐标）。 */
  startMs: number
  /** 该窗给出的偏移（毫秒；正 = 字幕比画面晚）。 */
  offsetMs: number
  /** 该窗峰值的皮尔逊相关系数。 */
  r: number
  /** 主峰相对次峰的突出度。 */
  prominence: number
}

export interface AudioAlignFinding {
  /** 可靠窗口的共识偏移（毫秒；正 = 我们的字幕比画面晚，语义同 alignDetect）。 */
  offsetMs: number
  /** 最好那个可靠窗口的相关系数（诊断用，不是概率）。 */
  score: number
  /** 单行内部诊断（进 subtitle_verify.detail）。 */
  detail: string
  /** 参与共识的可靠窗口证据（不落库，只在同轮内存中供自动校正判定）。 */
  windows: AudioWindowEvidence[]
}

/**
 * #52（C5 收口）：音频兜底「给不出结论」的结构化原因码。
 *
 * 以前失败原因只进日志（`onNote`），DB 的 detail 只剩一句 `no reference source`，分不清
 * 「没有参考源」还是「被预算/解码挡住」，也就无法给复检定终态策略。现在每条 `return null`
 * 的路径都调 `onFailure(reason)`，由上层写进 `subtitle_verify.reason`。
 */
export type AudioAlignFailureReason =
  | 'audio_no_window' // 没有对话密集窗口（覆盖度/cue 数不够）
  | 'audio_budget' // 单窗估算字节超过 maxWindowBytes（默认 192MiB）
  | 'audio_decode' // 窗口解码失败/超时（重码流常见）
  | 'audio_total_budget' // 音频档总墙钟预算耗尽（环境型，可下轮再试）
  | 'audio_weak' // 窗口证据不足（相关系数/突出度不够，或窗口间偏移不一致）

export interface FindAudioOffsetOpts {
  /** 文件字节数 + 时长（秒）：两者都给且有效时启用窗口字节预算（AUDIO_MAX_WINDOW_BYTES）。 */
  sizeBytes?: number | null
  durationSec?: number | null
  windowMs?: number
  padMs?: number
  maxWindows?: number
  maxWindowBytes?: number
  minR?: number
  minProminence?: number
  strongR?: number
  strongProminence?: number
  agreementMs?: number
  /** 所有窗口加起来的总墙钟预算（开新窗口前查），默认 AUDIO_TOTAL_BUDGET_MS。 */
  totalBudgetMs?: number
  /** 注入点：解一段音频。默认 decodeAudioWindow（spawn ffmpeg）。 */
  decode?: (videoPath: string, startSec: number, durSec: number) => Promise<Buffer | null>
  /** 内部诊断回调（日志）。 */
  onNote?: (msg: string) => void
  /** #52：给不出结论（返回 null）时回调结构化原因码；有 finding 时不回调。 */
  onFailure?: (reason: AudioAlignFailureReason) => void
}

interface WindowMeasurement {
  startMs: number
  offsetMs: number
  r: number
  prominence: number
  reliable: boolean
}

/**
 * 用"音频能量窗口"找字幕相对画面的整体偏移。返回 null = 没有可靠结论（调用方判 unverifiable）。
 *
 * 不写盘、不落库。流程：选窗 → 字节预算守卫 → 逐窗解码+相关 → 可靠性过滤 → 共识。
 */
export async function findAudioOffset(
  videoPath: string,
  ours: readonly SpeechSpan[],
  opts: FindAudioOffsetOpts = {},
): Promise<AudioAlignFinding | null> {
  const windowMs = opts.windowMs ?? AUDIO_WINDOW_MS
  const padMs = opts.padMs ?? AUDIO_PAD_MS
  const maxWindows = opts.maxWindows ?? AUDIO_MAX_WINDOWS
  const maxWindowBytes = opts.maxWindowBytes ?? AUDIO_MAX_WINDOW_BYTES
  const minR = opts.minR ?? AUDIO_MIN_R
  const minProm = opts.minProminence ?? AUDIO_MIN_PROMINENCE
  const strongR = opts.strongR ?? AUDIO_STRONG_R
  const strongProm = opts.strongProminence ?? AUDIO_STRONG_PROMINENCE
  const agreementMs = opts.agreementMs ?? AUDIO_AGREEMENT_MS
  const decode = opts.decode ?? ((p: string, s: number, d: number) => decodeAudioWindow(p, s, d))
  const note = opts.onNote ?? (() => {})
  /** #52：每条「给不出结论」的返回都带原因码（onFailure 可选，不影响既有调用方）。 */
  const fail = (reason: AudioAlignFailureReason): null => {
    opts.onFailure?.(reason)
    return null
  }
  const maxShiftBins = Math.max(1, Math.round(padMs / BIN_MS))
  const totalBudgetMs = opts.totalBudgetMs ?? AUDIO_TOTAL_BUDGET_MS
  const startedAt = Date.now()

  const windows = pickDialogueWindows(ours, { windowMs, maxWindows })
  if (windows.length === 0) {
    note('no dialogue-dense window (coverage/cue thresholds not met)')
    return fail('audio_no_window')
  }

  // 字节预算守卫：见 AUDIO_MAX_WINDOW_BYTES 的实测。两条元数据缺任一 → 不算，放行（由超时兜底）。
  const sizeBytes = opts.sizeBytes ?? null
  const durationSec = opts.durationSec ?? null
  if (
    sizeBytes !== null && durationSec !== null
    && Number.isFinite(sizeBytes) && Number.isFinite(durationSec)
    && sizeBytes > 0 && durationSec > 0
  ) {
    const estWindowBytes = (sizeBytes / durationSec) * ((windowMs + 2 * padMs) / 1000)
    if (estWindowBytes > maxWindowBytes) {
      note(`skipped: window ~${Math.round(estWindowBytes / 1048576)}MB > budget ${Math.round(maxWindowBytes / 1048576)}MB`)
      return fail('audio_budget')
    }
  }

  const measurements: WindowMeasurement[] = []
  // #52：停止开新窗的原因（decode=解码失败/超时，budget=总墙钟预算耗尽），只用于给最终
  // 「没有可靠窗」配原因码；有可靠窗时走下面的既有门槛，不看这里。
  let stopReason: 'decode' | 'budget' | null = null
  for (const w of windows) {
    const absStartMs = w.startMs - padMs
    if (absStartMs < 0) continue // 片头太近、补不出左侧 pad → 这条窗不测（选窗已避开 12% 片头，罕见）
    // 开新窗之前查总预算：已花的时间太多就不开下一窗（否则外层 90s 单条超时会把整条掐死、
    // 连已测窗口的结论也落不了库）。第一条窗天然无条件被开工（elapsed≈0）。
    if (Date.now() - startedAt > totalBudgetMs) {
      note(`window budget ${totalBudgetMs}ms exhausted before ${Math.round(w.startMs / 1000)}s`)
      stopReason = 'budget'
      break
    }
    const totalMs = windowMs + 2 * padMs
    const pcm = await decode(videoPath, absStartMs / 1000, totalMs / 1000)
    if (pcm === null) {
      // #17（2026-12-21）：decode 失败/超时即止损——不再开后续窗口。
      // 生产实测（v0.2.2 首轮 sweep）：4K 重码流条目两窗各 30s 超时，白烧 60s 才落一个
      // unverifiable。失败几乎总是整文件的（重码流读不动），第二窗不会变好。
      // 若此前已有可靠窗口（如第二窗失败、首窗有效），下面仍按既有单窗门槛出结论。
      note(`window@${Math.round(w.startMs / 1000)}s: decode failed/timeout — aborting further windows`)
      stopReason = 'decode'
      break
    }
    const env = buildEnvelopeDbfs(pcm)
    const mask = buildCueMask(ours, absStartMs, totalMs)
    const n = Math.min(env.length, mask.length)
    if (n < 50) {
      note(`window@${Math.round(w.startMs / 1000)}s: audio too short (${n} bins)`)
      continue
    }
    const curve = pearsonShiftCurve(mask.subarray(0, n), env.subarray(0, n), maxShiftBins)
    const s = summarizeAudioCurve(curve, maxShiftBins)
    const reliable = s.r >= minR && s.prominence >= minProm
    measurements.push({ startMs: w.startMs, offsetMs: s.offsetMs, r: s.r, prominence: s.prominence, reliable })
    note(
      `window@${Math.round(w.startMs / 1000)}s: r=${s.r.toFixed(3)} prom=${s.prominence.toFixed(3)} ` +
      `offset=${s.offsetMs}ms ${reliable ? 'RELIABLE' : 'noise'}`,
    )
  }

  const reliable = measurements.filter((m) => m.reliable)
  const diag = measurements
    .map((m) => `${Math.round(m.startMs / 1000)}s:${m.offsetMs}ms(r=${m.r.toFixed(2)},p=${m.prominence.toFixed(2)})`)
    .join(' ')

  if (reliable.length === 0) {
    note(`no reliable window (${diag || 'no measurement'})`)
    return fail(
      stopReason === 'decode' ? 'audio_decode' : stopReason === 'budget' ? 'audio_total_budget' : 'audio_weak',
    )
  }

  const evidenceWindows: AudioWindowEvidence[] = reliable.map((m) => ({
    startMs: m.startMs,
    offsetMs: m.offsetMs,
    r: m.r,
    prominence: m.prominence,
  }))

  if (reliable.length === 1) {
    const m = reliable[0]!
    if (m.r < strongR || m.prominence < strongProm) {
      note(`single reliable window too weak for a finding (r=${m.r.toFixed(3)}, prom=${m.prominence.toFixed(3)}): ${diag}`)
      return fail('audio_weak')
    }
    return {
      offsetMs: m.offsetMs,
      score: m.r,
      detail: `audio single-window offset=${m.offsetMs}ms r=${m.r.toFixed(3)} prom=${m.prominence.toFixed(3)} (${diag})`,
      windows: evidenceWindows,
    }
  }

  // 多个可靠窗口：要求它们说同一个偏移（恒定平移）。不一致 → 不猜（可能是漂移/噪声）。
  const offsets = reliable.map((m) => m.offsetMs).sort((a, b) => a - b)
  if (offsets[offsets.length - 1]! - offsets[0]! > agreementMs) {
    note(`reliable windows disagree (${offsets.join('/')}ms) — not a constant shift: ${diag}`)
    return fail('audio_weak')
  }
  const mid = Math.floor(offsets.length / 2)
  const consensus = offsets.length % 2 === 1
    ? offsets[mid]!
    : Math.round((offsets[mid - 1]! + offsets[mid]!) / 2 / BIN_MS) * BIN_MS
  const best = reliable.reduce((a, b) => (b.r > a.r ? b : a))
  return {
    offsetMs: consensus,
    score: best.r,
    detail: `audio ${reliable.length}/${measurements.length} window(s) agree offset=${consensus}ms r=${best.r.toFixed(3)} (${diag})`,
    windows: evidenceWindows,
  }
}
