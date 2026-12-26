// #35：错版字幕门槛的「内嵌字幕参照」。
//
// 背景：v0.2.7 的错版拒装门按「候选末句比片尾早 > max(60s, 2%)」判，但剧集/电影的片尾常常几分钟
// 没有台词（音乐、演职员表）——正常字幕本来就该在片尾前几分钟结束。VisionQuest E01 被拒候选末句
// 2907.9s、影片内嵌英文字幕末句 2907.9s（片长 3201s）——分秒不差，候选是对的。
//
// 本模块给 install_subtitle 一个便宜的办法核对：只从 `fromSec`（候选末句前 60 秒）开始，用 ffmpeg
// `-ss <fromSec> -copyts` 抽取文本内嵌字幕轨的尾巴，取最晚一句结束时间。多条文本轨取最大值（避免
// 被只有外语对白的 forced 轨骗过；图片字幕 PGS/DVD 无法抽文本，跳过）。
//
// 返回值契约（load-bearing）：
// - available=false：探针不可用——ffprobe 失败/超时、没有字幕轨、全是图片轨、某条文本轨抽取失败。
//   调用方 MUST 退回旧门槛（不能把「不知道」当作「片尾没有对白」）。
// - available=true：至少有文本轨且抽完了。`lastCueSec` 是 `fromSec` 之后仍存在的最晚 cue 结束秒
//   （保留 1 位小数）；`null` 表示这些文本轨在 `fromSec` 之后没有任何 cue（内嵌字幕结束得更早）。
import { execFile as nodeExecFile } from 'node:child_process'
import { probeEmbeddedSubtitles } from './streamProbe.js'

export interface EmbeddedLastCueResult {
  available: boolean
  lastCueSec: number | null
}

export interface EmbeddedRefOpts {
  ffmpegPath?: string
  ffprobePath?: string
  /** 每条轨的 ffmpeg 超时（毫秒），默认 12000。 */
  timeoutMs?: number
  execFileImpl?: typeof nodeExecFile
  importFfprobeStatic?: () => Promise<unknown>
  /** 最多探测前几条文本轨（按 ffprobe 顺序），默认 6。 */
  maxTracks?: number
}

function execFileAsync(
  impl: typeof nodeExecFile,
  bin: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number },
): Promise<string> {
  return new Promise((resolve, reject) => {
    impl(bin, args as string[], options, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout.toString())
    })
  })
}

const SRT_TIME_RE = /(\d+):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d+):(\d{2}):(\d{2})[,.](\d{1,3})/g

/** SRT 文本里最晚的 cue 结束时间（秒，保留 1 位小数）；没有可解析的 cue → null。 */
export function lastSrtCueEndSec(srt: string): number | null {
  let max: number | null = null
  SRT_TIME_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = SRT_TIME_RE.exec(srt)) !== null) {
    const h = Number(m[5])
    const min = Number(m[6])
    const s = Number(m[7])
    const ms = Number(m[8].padEnd(3, '0'))
    const end = h * 3600 + min * 60 + s + ms / 1000
    if (max === null || end > max) max = end
  }
  if (max === null) return null
  return Math.round(max * 10) / 10
}

/**
 * 探测视频内嵌文本字幕轨在 `fromSec` 之后的最晚结束时间。见文件头契约。
 *
 * `fromSec` 一般传「候选末句 - 60」：既保证参考如果在候选末句附近结束还能被看到，又避免从头解码
 * 整条字幕流（4K 长片全量抽可到分钟级）。
 */
export async function probeEmbeddedLastCueSec(
  videoPath: string,
  fromSec: number,
  opts?: EmbeddedRefOpts,
): Promise<EmbeddedLastCueResult> {
  const unavailable: EmbeddedLastCueResult = { available: false, lastCueSec: null }

  const tracks = await probeEmbeddedSubtitles(videoPath, {
    ffprobePath: opts?.ffprobePath,
    timeoutMs: opts?.timeoutMs,
    execFileImpl: opts?.execFileImpl,
    importFfprobeStatic: opts?.importFfprobeStatic,
  })
  if (tracks === null) return unavailable // ffprobe 失败/不可用：不知道
  const textTrackIdx = tracks
    .map((t, i) => ({ t, i }))
    .filter((x) => !x.t.isImageBased && x.t.codec !== null)
    .map((x) => x.i)
  if (textTrackIdx.length === 0) return unavailable // 无字幕轨 / 全是图片字幕

  // 同 extractEmbeddedSub.ts 的二进制解析：空白视为未给，回落 PATH 上的 ffmpeg。
  const bin = opts?.ffmpegPath?.trim() || process.env.FFMPEG_PATH?.trim() || 'ffmpeg'
  const impl = opts?.execFileImpl ?? nodeExecFile
  const timeout = opts?.timeoutMs ?? 12_000
  const maxTracks = opts?.maxTracks ?? 6

  let maxRef: number | null = null
  let probed = 0
  for (const idx of textTrackIdx.slice(0, maxTracks)) {
    let srt: string
    try {
      srt = await execFileAsync(
        impl,
        bin,
        // -copyts 必须带：否则 -ss 之后时间戳从 0 重算，最后一句会被读成「很短」而误判。
        ['-nostdin', '-v', 'error', '-ss', String(Math.max(0, fromSec)), '-copyts',
          '-i', videoPath, '-map', `0:s:${idx}`, '-f', 'srt', 'pipe:1'],
        { timeout, maxBuffer: 8 * 1024 * 1024 },
      )
    } catch {
      return unavailable // 任一文本轨抽失败 = 不知道这条轨有没有更晚的 cue → 保守退回旧门槛
    }
    const trimmed = srt.trim()
    if (trimmed.length === 0) { probed++; continue } // exit 0 且无输出：该轨 fromSec 之后没有 cue
    const end = lastSrtCueEndSec(trimmed)
    if (end === null) return unavailable // 有输出但解析不出时间：未知
    probed++
    if (maxRef === null || end > maxRef) maxRef = end
  }
  if (probed === 0) return unavailable
  return { available: true, lastCueSec: maxRef }
}
