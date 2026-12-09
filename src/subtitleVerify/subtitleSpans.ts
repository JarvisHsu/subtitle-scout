/**
 * 字幕文本 → 说话时段序列的共用底座。
 *
 * 这三件事（读+解码、按内容试探解析、剥成 SpeechSpan）参考源侧（referenceSource.ts）与
 * 待检侧（verifySubtitle.ts）都要做，且**必须做得一模一样**——两侧口径分裂会直接污染
 * 对齐分数：比如参考源走 chardet 解码而待检侧朴素按 utf-8 读，GBK 字幕在待检侧解析出
 * 0 条 cue，于是一条完全正常的字幕被判"无法验证"。所以抽在这里共用，不各写一份。
 *
 * 纯读取，无写盘、无 console。
 */
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { decodeToUtf8 } from '../files/subtitleEncoding.js'
import { parseSrtCues, parseAssCues, type Cue } from '../files/subtitleInspect.js'
import type { SpeechSpan } from './alignDetect.js'

/**
 * 把已解码文本解析成 cue：先按 SRT，得 0 条再按 ASS。
 *
 * 与 subtitleDialogueFingerprint（subtitleInspect.ts:163）同一套判定顺序，而不是按扩展名分派——
 * 内嵌轨的输入来自 ffmpeg `-f srt` 管道，没有文件名可看；外挂文件的扩展名也不总可信
 * （.srt 里装 ASS 内容是字幕站常见的错贴）。按内容试探对两者都正确。
 */
export function parseCues(text: string): Cue[] {
  const srtCues = parseSrtCues(text)
  if (srtCues.length > 0) return srtCues
  return parseAssCues(text).cues
}

/**
 * cue → SpeechSpan：丢掉 text，只留时段。
 *
 * 对齐一律不看文本内容（跨语言天然对不上），显式剥掉可以让"对齐不看内容"这条语义在
 * 类型层面成立，而不是靠调用方自觉不去读 text。
 */
export function toSpans(cues: readonly Cue[]): SpeechSpan[] {
  return cues.map(({ startMs, endMs }) => ({ startMs, endMs }))
}

/**
 * G-18（2026-12-10）：带**错误码**的读取。
 *
 * 为什么必须带出来：上一版 `readSubtitleText` 把异常整个吞掉（`catch { return null }`），
 * 于是上层只能写"读不到"，**无法区分 ETIMEDOUT / EIO / ENOENT**。生产实测
 * （2026-12-10 04:18Z）一轮 sweep 90% 读失败，而把同样 6 个文件逐个读一遍全部成功——
 * 因为看不到错误码，只能猜"可能是读争用"，无法定论。诊断断层必须先补上。
 *
 * code 取 Node 的 `errno.code`（ETIMEDOUT/EIO/ENOENT/EACCES…），拿不到时为 'UNKNOWN'。
 */
/**
 * G-20（2026-12-10）：改成**异步 + 超时**的读取。
 *
 * 为什么这不是优化而是修 bug：原来用 `readFileSync` 同步读 FUSE 上的字幕，**没有任何超时**。
 * 一旦某个读卡在挂载上，整个 Node 事件循环被冻住 —— 生产实测（06:27）同一时刻：
 * ```
 *   HTTP /api/v2/ready  -> 000     （应用不响应）
 *   docker exec echo ok -> ok      （容器进程正常）
 *   容器内 DB 查询       -> ok      （Node 运行时正常、SQLite 正常）
 *   宿主 D 态进程        -> 1 个 ffprobe
 * ```
 * 容器活、DB 活、只有事件循环死。而且那个 D 态进程让 `docker restart` / `rm -f` 都杀不掉容器，
 * 只能「停 rclone 释放 FUSE → 重建容器」才能恢复。今晚反复停机的根因就是这个。
 *
 * 现在：`fs/promises.readFile` + `AbortSignal.timeout`。卡住的读最多占住一个 await，
 * 事件循环继续跑，HTTP 探针照常应答 —— 这才是"一个坏文件不该让整个服务躺下"。
 *
 * 超时取 20s：字幕都是 100~200KB 的小文件，健康读是毫秒级；20s 已是极端余量。
 */
export const SUBTITLE_READ_TIMEOUT_MS = 20_000

export type ReadResult = { ok: true; text: string } | { ok: false; code: string }

export async function readSubtitleTextWithReason(
  path: string,
  timeoutMs: number = SUBTITLE_READ_TIMEOUT_MS,
): Promise<ReadResult> {
  try {
    const buf = await readFile(path, { signal: AbortSignal.timeout(timeoutMs) })
    return { ok: true, text: decodeToUtf8(buf).data.toString('utf8') }
  } catch (e) {
    const err = e as NodeJS.ErrnoException
    // AbortSignal.timeout 触发时抛的是 AbortError（name='AbortError'，无 code），
    // 这里统一归成 ETIMEDOUT，让上层的"非 ENOENT 才重试"判据能正确落到超时上。
    if (err?.name === 'AbortError' || err?.name === 'TimeoutError') return { ok: false, code: 'ETIMEDOUT' }
    const code = err?.code
    return { ok: false, code: typeof code === 'string' && code.length > 0 ? code : 'UNKNOWN' }
  }
}

/** 读 + 解码合成一步：调用方只关心"拿到可解析的文本"，编码探测是实现内部的事。
 *
 *  走 readFileSync + decodeToUtf8（字幕编码五花八门：GBK/BIG5/UTF-16，朴素按 utf-8 读会把
 *  合法中文变成乱码，解析出 0 条 cue 而误判"无参考源"）。任何失败（不存在/无权限/解不出）
 *  返回 null，不抛——一个读不动的候选文件不该让整次检测失败。
 *
 *  需要知道**失败原因**时用 `readSubtitleTextWithReason`。 */
export async function readSubtitleText(path: string): Promise<string | null> {
  const r = await readSubtitleTextWithReason(path)
  return r.ok ? r.text : null
}

/**
 * 字幕内容哈希——用于判断"这个字幕文件变了，上次的检测结论作废需重检"。
 *
 * 刻意哈希**解码后的 UTF-8 文本**而非原始字节：同一份字幕以 GBK 与 UTF-8 两种编码存盘时
 * 字节完全不同但内容一致，按原始字节哈希会在一次无害的编码归一化（subtitleWriter 落盘就会做）
 * 之后判"变了"而白跑一次检测。反过来说，**时间戳变化必须被视为"变了"**——所以这里不能复用
 * subtitleDialogueFingerprint（它刻意剥掉时间戳、只哈希对白，正是为了识别"内容相同仅时轴偏移"
 * 的重复字幕）：那恰好把本模块唯一关心的维度抹掉了，平移过时间轴的字幕会哈希不变而永不重检。
 *
 * 读不到文件返回 null（调用方据此判"无从比较指纹" → 需重检，见 SubtitleVerifyRepo.needsRecheck）。
 */
export async function hashSubtitleContent(path: string): Promise<string | null> {
  const text = await readSubtitleText(path)
  if (text === null) return null
  return createHash('sha1').update(text).digest('hex')
}

/** 读 + 解码 + 解析 + 剥成 spans 的一条龙。读不到/解析不出 cue 时返回 null
 *  （0 条 cue 与读失败对调用方是同一件事：拿不到可用的时间轴）。
 *
 *  ⚠️ 需要区分这两种情况的调用方请用 `loadSpansDetailed`。 */
export async function loadSpans(path: string): Promise<SpeechSpan[] | null> {
  const r = await loadSpansDetailed(path)
  return r.kind === 'ok' ? r.spans : null
}

/**
 * G-16（2026-12-10）：**区分"读不到"与"没有 cue"**的三态版本。
 *
 * 为什么必须分开：`loadSpans` 把两者都归一成 null，于是 `verifySubtitle` 只能写一句
 * "our subtitle unreadable or has no cues"——这既掩盖了瞬时读失败，也让排障无法判断
 * 该重试还是该认命。生产实测（2026-12-10 03:41）58 行带着这句结论，抽查 5 个文件：
 * 全都存在、可读、cue 数 601~1049 —— **是 FUSE 瞬时读失败被记成了永久结论**。
 *
 * 语义与消费者：
 *  · `unreadable` = 我们不知道（环境问题）→ 调用方应当**不落库**，留给下次重试；
 *  · `no-cues`   = 读到了但解析不出任何时段（可能真是空字幕/纯图形轨）→ 可落库。
 */
export type LoadSpansResult =
  | { kind: 'ok'; spans: SpeechSpan[] }
  | { kind: 'unreadable'; code: string }
  | { kind: 'no-cues' }

export async function loadSpansDetailed(path: string): Promise<LoadSpansResult> {
  const r = await readSubtitleTextWithReason(path)
  if (!r.ok) return { kind: 'unreadable', code: r.code }
  const cues = parseCues(r.text)
  if (cues.length === 0) return { kind: 'no-cues' }
  return { kind: 'ok', spans: toSpans(cues) }
}
