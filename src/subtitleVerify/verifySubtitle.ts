/**
 * 字幕时间轴校验的编排层——把三个纯模块接成一条可用的检测链，并把结论落库供 UI 读取。
 *
 *   待检字幕 spans（subtitleSpans.loadSpans）
 *     → findReferenceSource（referenceSource.ts，① 内嵌轨 → ② 同目录字幕）
 *     → detectOffset（alignDetect.ts，离散化 + 滑窗 Jaccard）
 *     → 按阈值判读成三值 verdict
 *     → SubtitleVerifyRepo.upsertVerifyResult
 *
 * **本层不做校正**（shiftTiming.ts 由后续的校正动作调用，不在这里自动触发）：检测与写盘
 * 必须分开，用户点了"校正"才动他的文件。
 *
 * **本层不做任何面向用户的文案格式化**（spec 铁律②/③）。score / offsetMs / referenceTier
 * 只进 DB 与 detail 字符串供排障；它们怎么变成界面上的一个红点或绿点，是 API/UI 层的事。
 * detail 里的英文技术事实是给排障的人看的，不是给终端用户看的。
 */
import {
  detectOffset as defaultDetectOffset,
  CONFIDENT_THRESHOLD,
  SHIFT_CONFIDENT_THRESHOLD,
  BIN_MS,
  type SpeechSpan,
  type AlignDetectResult,
} from './alignDetect.js'
import {
  findReferenceSource as defaultFindReferenceSource,
  type ReferenceSource,
} from './referenceSource.js'
import {
  loadSpansDetailed as defaultLoadSpansDetailed,
  type LoadSpansResult,
  hashSubtitleContent as defaultHashSubtitleContent,
} from './subtitleSpans.js'
import type { SubtitleVerdict, SubtitleVerifyRepo } from '../v2/subtitleVerifyRepo.js'
import type { AudioAlignFailureReason, AudioAlignFinding, AudioWindowEvidence } from './audioAlign.js'

/**
 * #52（C5 收口）：`unverifiable` 的机器可读原因码。
 *
 * 写进 `subtitle_verify.reason`，供复检策略决定「终态」还是「排期再试」，也供审计按原因
 * 分组（区分「无参考源」与「预算不够 / 证据不足 / 解码超时」）。`aligned`/`shifted` 不带。
 */
export type UnverifiableReason =
  | 'no_cues' // 字幕可读但解析不出 cue（内容确定性）
  | 'low_score' // 有参考源但分数低于可信门（确定性）
  | 'different_cut' // 偏移显著但分数不足判 shifted（多为不同版本/剪辑，确定性）
  | 'audio_budget' // 音频兜底单窗估算字节超预算（默认 192MiB；确定性）
  | 'audio_no_window' // 没有对话密集窗口（确定性）
  | 'audio_weak' // 音频窗口证据不足或窗口间不一致（确定性）
  | 'audio_decode' // 音频窗口解码失败/超时（确定性）
  | 'audio_total_budget' // 音频档总墙钟预算耗尽（环境型）
  | 'audio_error' // 音频兜底抛错或未给原因（环境型）
  | 'no_reference' // 无参考源且未尝试音频档（环境型：同目录可能多出字幕）
  | 'low_confidence_shifted' // 低置信 audio shifted 自动降级（终态，见 autoCorrect）
  | 'recheck_failed' // 自动校正平移后重检失败兜底（环境型，7 天后自动再验）

/**
 * 判"红"所需的最小偏移量。低于此值即便分数很高也判 aligned（绿、沉默）。
 *
 * 取 300ms（3 个 bin）的理由，三条约束叠出来的：
 * - **分辨率下限 100ms**：alignDetect 的 BIN_MS=100，偏移量恒是 100 的整数倍，比它细的门槛
 *   没有意义。
 * - **离散化噪声约 ±100ms**：两侧 cue 都按 floor(start)/ceil(end) 烧 bin，一条真实零偏移的
 *   字幕完全可能测出 ±100ms 的最佳位移（边界取整不对称即可）。1 个 bin 的噪声不该点亮红芯片。
 * - **人眼感知阈约 100~200ms**：低于这个量级的不同步观众根本察觉不到。测出 200ms 时，扣掉
 *   噪声后的真实偏移可能只有 ~150ms，仍在"没人看得出来"的区间——为它报红是在制造一个用户
 *   验证不了的问题。300ms 则确保**扣掉一个 bin 的噪声后仍在感知阈之上**。
 *
 * 为什么宁可保守：红色是系统在主张"这条字幕是坏的"并邀请用户改写自己的文件。误报红的代价
 * （用户不信任判断 + 可能被平移到真的错位）远高于漏报一个 200ms 偏移的代价（他压根看不出来）。
 * 真正碍事的偏移是秒级的（片头广告、不同版本发行），离这条线很远，不会被它挡住。
 */
export const SIGNIFICANT_OFFSET_MS = 300

// 门槛必须是 bin 的整数倍且严格大于 1 个 bin，否则上面第二条论证（"1 个 bin 的噪声不该
// 点亮红芯片"）就是空话。这行在模块加载时执行，改动常量而破坏该性质会立刻炸出来，
// 不会静默退化成一个凭感觉写下的数字。
if (SIGNIFICANT_OFFSET_MS % BIN_MS !== 0 || SIGNIFICANT_OFFSET_MS <= BIN_MS) {
  throw new Error(
    `SIGNIFICANT_OFFSET_MS(${SIGNIFICANT_OFFSET_MS}) 必须是 BIN_MS(${BIN_MS}) 的整数倍且大于一个 bin`,
  )
}

/** 一次检测的完整产物。字段与 subtitle_verify 表一一对应（内部字段一律如实带出，
 *  是否落库/是否上 UI 由消费方决定，本层不预先阉割诊断信息）。 */
export interface VerifyOutcome {
  verdict: SubtitleVerdict
  /** 仅 verdict='shifted' 时非 null——其余档位的偏移量是噪声，带出去会被误用。 */
  offsetMs: number | null
  /** 内部诊断。无参考源时为 null（压根没算过分，不是"算出了 0 分"）。 */
  score: number | null
  referenceTier: string | null
  /** 内部诊断字符串（单行，便于原样塞进结构化痕迹字段）。 */
  detail: string
  /** #52：unverifiable 的机器可读原因码；aligned/shifted 不出现。 */
  reason?: UnverifiableReason | null
  /** 内容哈希，落库供日后判"字幕变了需重检"。算不出为 null。 */
  subtitleHash: string | null
  /** #18：音频档的可靠窗口证据（仅音频档产出结论时带，不落库——同轮内存里供自动校正
   *  判定"几窗一致、r 多少"用）。非音频档或 unverifiable 时不出现。 */
  audio?: { windows: AudioWindowEvidence[] }
}

export interface VerifySubtitleOpts {
  findReference?: (
    videoPath: string,
    subtitlePath: string,
  ) => Promise<ReferenceSource | null>
  loadOurSpans?: (path: string) => Promise<SpeechSpan[] | null>
  /** G-16：三态加载器（区分 unreadable / no-cues）。生产走它；只注入 loadOurSpans 时降级映射。 */
  loadOurSpansDetailed?: (path: string) => Promise<LoadSpansResult>
  detect?: (ref: readonly SpeechSpan[], ours: readonly SpeechSpan[]) => AlignDetectResult
  hashSubtitle?: (path: string) => Promise<string | null>
  /**
   * S-10：跳过参考源 ① 内嵌轨层（见 referenceSource.ts 的 `skipEmbeddedTier`）。
   * 只有**默认实现**会读它——若调用方注入了自己的 `findReference`，那个实现自己负责策略。
   */
  skipEmbeddedTier?: boolean
  /**
   * #5（2026-12-20）：**无参考源时的音频能量窗口兜底**。注入即启用（实现见 audioAlign.ts 的
   * `findAudioOffset`，测试注入假实现）。
   *
   * 为什么是"无参考源时"才走：① 内嵌轨 / ② 同目录字幕是**同一份时间轴的直接证据**（Jaccard
   * 0.75/0.85 的高精度门）；音频能量是间接证据（规格更粗、而且有音乐/音效噪声），只在两条
   * 直接参考都拿不到时（云盘部署的常态）才用，能用强的就不用弱的。
   *
   * 返回 null = 没有可靠结论（如窗口无对话密度、字节超预算、相关系数不够）→ 调用方仍判
   * `unverifiable`，不假装验过。
   *
   * #52：第三个参数 `onFailure(reason, detail?)` 用于把「为什么给不出结论」带回来（进
   * detail 与 reason 列）；旧的 2 参实现仍兼容（不回调即按 `audio_error` 处理）。
   */
  findAudioOffset?: (
    videoPath: string,
    ours: readonly SpeechSpan[],
    onFailure?: (reason: AudioAlignFailureReason, detail?: string) => void,
  ) => Promise<AudioAlignFinding | null>
  /**
   * v49（旧 shifted 自动校正补课）：**只有 `verifyAndRecord` 读它**——为 true 时跳过
   * `repo.needsRecheck` 的「路径/哈希未变则无需重检」跳过判据，强制重新测量并落新结论。
   * `verifySubtitleAlignment` 忽略本字段。只有巡检的补课候选（verdict='shifted' 且未评估过
   * 自动校正）传它；其它所有路径一律不传，行为与之前完全一致。
   */
  force?: boolean
}

/** 无法验证的统一构造口。**三个内部字段一律清空**（除已知的 tier/hash）：
 *  "没能验证"的行上挂着一个偏移量或分数会自相矛盾，也会诱使 UI 层把它读出来渲染。
 *  #52：`reason` 是机器可读原因码（复检策略与审计按它分类）；缺省 null 仅兼容旧调用。 */
function unverifiable(
  detail: string,
  subtitleHash: string | null,
  referenceTier: string | null = null,
  reason: UnverifiableReason | null = null,
): VerifyOutcome {
  return { verdict: 'unverifiable', offsetMs: null, score: null, referenceTier, detail, reason, subtitleHash }
}

/**
 * 检测一条字幕的时间轴，返回三值判读。不写盘、不写库、不 console。
 *
 * @param videoPath 片源路径（参考源 ① 层探测/抽取的对象）
 * @param subtitlePath 待检字幕路径
 */
export async function verifySubtitleAlignment(
  videoPath: string,
  subtitlePath: string,
  opts?: VerifySubtitleOpts,
): Promise<VerifyOutcome> {
  const findReference = opts?.findReference
    ?? ((v: string, s: string) =>
      defaultFindReferenceSource(v, s, { skipEmbeddedTier: opts?.skipEmbeddedTier === true }))
  // G-16：优先用三态加载器；只有老注入点（loadOurSpans）时按它的语义降级映射——
  // 老契约的 null 无法区分数值，**保守映射成 unreadable**（不落库、可重试），
  // 而不是继续把"读不到"写成结论。
  const loadOurSpansDetailed = opts?.loadOurSpansDetailed ?? (async (p: string): Promise<LoadSpansResult> => {
    if (opts?.loadOurSpans) {
      const spans = await opts.loadOurSpans(p)
      // 老契约无法给出错误码：标 'UNKNOWN'（而不是伪装成某个具体 errno）。
      if (spans === null) return { kind: 'unreadable', code: 'UNKNOWN' }
      if (spans.length === 0) return { kind: 'no-cues' }
      return { kind: 'ok', spans }
    }
    return defaultLoadSpansDetailed(p)
  })
  const detect = opts?.detect ?? defaultDetectOffset
  const hashSubtitle = opts?.hashSubtitle ?? defaultHashSubtitleContent

  // 哈希与 spans 都源自同一次读取失败的同一个文件，两者一起先算：哈希要落库（哪怕本次判
  // unverifiable，下次也得靠它判断文件有没有变），spans 拿不到就没得比。
  const subtitleHash = await hashSubtitle(subtitlePath)

  // G-30（2026-12-10）：哈希为 null 时**不做那次重试**（但判读照做——既有契约不变）。
  // 生产实测（22:54~23:00）sweep 每条恰好 90s 超时，相邻两条相隔正好 90 秒。算式：
  //   hashSubtitle(20s) + loadOurSpans(20s) + 重试(20s) + findReference(20s) ≈ 80s
  // 一个读不动的文件要花 80 秒才被判失败，480s 预算只够处理 6~12 条。
  // 既然紧接着的哈希读刚刚失败，立刻重试大概率还是失败——省下这 20 秒。
  const hashReadFailed = subtitleHash === null

  // **待检侧先于参考源**，刻意的顺序：自己都解析不出 cue 时，参考源那一层可能要串行 spawn
  // 数条 ffmpeg（最坏数分钟，见 referenceSource.ts 头注释）去换一个注定用不上的答案。
  //
  // G-16/G-18：这里必须**区分"读不到"与"没有 cue"**。
  //  · 读不到 = 环境问题（FUSE 抖动/瞬时失败）⇒ **抛异常**，让 runVerifySweep 按"检测失败"
  //    处理——它刻意不落库（见 verifySweep.ts 的 `result.failed++` 分支注释）。
  //  · 没有 cue = 读到了但解析不出时段 ⇒ 可以落库的结论。
  //
  // G-18 加的两件事，针对"生产上一轮 90% 读失败"：
  //  ① 抛出的错误里带上 **errno code**（此前被 readSubtitleText 吞掉，只能猜）；
  //  ② 非 ENOENT 的读失败**重试一次**（+300ms 退避）。字幕都是 100KB 级的小文件，
  //     一次重试的成本远低于把整条漏检到下一轮（15 分钟后）。
  //     ENOENT 不重试：文件不在就是不在，重试只是白等。
  let ourLoaded = await loadOurSpansDetailed(subtitlePath)
  if (ourLoaded.kind === 'unreadable' && ourLoaded.code !== 'ENOENT' && !hashReadFailed) {
    await new Promise((r) => setTimeout(r, 300))
    ourLoaded = await loadOurSpansDetailed(subtitlePath)
  }
  if (ourLoaded.kind === 'unreadable') {
    // 抛而不是落库：这不是结论，是"我们没读到"。code 进消息，供排障区分瞬时/永久。
    throw new Error(`our subtitle unreadable [${ourLoaded.code}] (retryable): ${subtitlePath}`)
  }
  if (ourLoaded.kind === 'no-cues') {
    return unverifiable('our subtitle has no cues (text parsed, 0 speech spans)', subtitleHash, null, 'no_cues')
  }
  const ourSpans = ourLoaded.spans

  const reference = await findReference(videoPath, subtitlePath)
  // 无参考源 → 先看有没有注入音频能量窗口兜底（#5：云盘部署的常态——没有第二份字幕、
  // 内嵌轨又读不起）。它自己内部会把"没把握"折成 null，返回 null 时仍落下面的诚实 unverifiable。
  if (reference === null) {
    // #52：音频兜底给不出结论时的结构化原因（回调里写入；holder 对象避免闭包赋值被 TS 窄化）。
    const audioOutcome: { reason: AudioAlignFailureReason | null; detail: string | null } = {
      reason: null,
      detail: null,
    }
    let audioAttempted = false
    if (opts?.findAudioOffset) {
      audioAttempted = true
      let audio: AudioAlignFinding | null = null
      try {
        audio = await opts.findAudioOffset(videoPath, ourSpans, (reason, detail) => {
          audioOutcome.reason = reason
          audioOutcome.detail = detail ?? null
        })
      } catch {
        // 增益路径：音频兜底炸了不该把整条检测变成 "failed"（那会让 sweep 当媒体链路故障处理）。
        audio = null
      }
      if (audio !== null) {
        const base = `ref=audio: ${audio.detail}`
        // 音频档用自己的可靠门（r / prominence，见 audioAlign.ts 文件头的实测阈值），
        // **不再**套 Jaccard 的 CONFIDENT/SHIFT_CONFIDENT 阈值：两者量纲不同（皮尔逊 r 的
        // 可靠峰值在 0.50~0.67，用 0.75 会是"永远达不到"；0.85 更不可能）。
        if (Math.abs(audio.offsetMs) < SIGNIFICANT_OFFSET_MS) {
          return {
            verdict: 'aligned',
            offsetMs: null,
            score: audio.score,
            referenceTier: 'audio',
            detail: `${base}; aligned within ${SIGNIFICANT_OFFSET_MS}ms`,
            subtitleHash,
            audio: { windows: audio.windows },
          }
        }
        return {
          verdict: 'shifted',
          offsetMs: audio.offsetMs,
          score: audio.score,
          referenceTier: 'audio',
          detail: base,
          subtitleHash,
          audio: { windows: audio.windows },
        }
      }
    }
    // 无参考源 → 诚实判"无法验证"（UI 显示绿色，不是黄色：我们没发现问题，
    // 不等于我们发现了问题）。铁律②：这是最常见的一档，绝不能演化成警告色。
    // #52：音频档试过且给出结构化原因 → detail 写明原因（`audio: ...`）、tier 记 audio；
    // 这样「预算跳过 / 证据不足 / 解码超时」与「根本没试音频档」在 DB 与审计里可区分。
    if (audioAttempted && audioOutcome.reason !== null) {
      const why = audioOutcome.detail ?? audioOutcome.reason
      return unverifiable(
        `no reference source; audio: ${why}`,
        subtitleHash,
        'audio',
        audioOutcome.reason,
      )
    }
    if (audioAttempted) {
      // 试过音频档但没有结构化原因（抛错被 catch / 注入的兜底只返回 null）：按环境型记，
      // 7 天后由巡检自动再验（不假装是"没参考源"）。
      return unverifiable('no reference source', subtitleHash, null, 'audio_error')
    }
    return unverifiable('no reference source', subtitleHash, null, 'no_reference')
  }

  const { offsetMs, score } = detect(reference.spans, ourSpans)
  const base = `ref=${reference.tier}: ${reference.detail}`

  // 分数不够 → 无法验证。**刻意不为"灰区"（UNCONFIDENT_THRESHOLD ~ CONFIDENT_THRESHOLD）
  // 单开一档**：0.75 分意味着我们对偏移量本身就没把握，报出来只会得到一个不敢让用户点的
  // 校正按钮。它和"分数极低"对用户是同一件事——我们没能验证——所以合并成同一档，
  // 用 detail 区分供排障。帧率不匹配也自然落在这里（时间轴线性拉伸，任何单一位移都对不齐、
  // 分数必低），不为它单开一档。
  // G-39（2026-12-13）：detail 里带上**实际分数**。
  //
  // `unverifiable()` 会把 score 置 null（"灰区里那个数是噪声，不外带"），
  // 于是排障时只能看到 "score below confident threshold"，**看不出是 0.74 还是 0.2**。
  // 生产实测 97 条灰区记录全都无法复核；而目标要求"判定阈值与证据要能复核"。
  // 分数写进 detail 字符串（不是恢复 score 字段）：既保留"不外带 score 字段"的原设计，
  // 又让证据可查。
  if (score < CONFIDENT_THRESHOLD) {
    return unverifiable(
      `${base}; score below confident threshold (score=${score.toFixed(3)}, need >=${CONFIDENT_THRESHOLD})`,
      subtitleHash,
      reference.tier,
      'low_score',
    )
  }

  // 分数够但偏移不显著 → aligned（绿、沉默）。见 SIGNIFICANT_OFFSET_MS：
  // Math.abs 是必须的，偏早（负）与偏晚（正）同样刺眼。
  if (Math.abs(offsetMs) < SIGNIFICANT_OFFSET_MS) {
    return {
      verdict: 'aligned',
      // 对齐档的 offsetMs 落 null 而非那个 ±100/±200 的残值：它是离散化噪声而非事实，
      // 存进去会让"这行有偏移量"与"这行判 aligned"打架，也给不了排障任何东西。
      offsetMs: null,
      score,
      referenceTier: reference.tier,
      detail: `${base}; aligned within ${SIGNIFICANT_OFFSET_MS}ms`,
      subtitleHash,
    }
  }

  // 分数够且偏移显著 → 还要过一道**更高的**门槛才能判 shifted（见 SHIFT_CONFIDENT_THRESHOLD）。
  if (score < SHIFT_CONFIDENT_THRESHOLD) {
    return unverifiable(
      `${base}; shifted-ish (offset ${offsetMs}ms) but score ${score.toFixed(3)} < shift threshold` +
      ` ${SHIFT_CONFIDENT_THRESHOLD} — 多半是参考源来自不同发布版本/剪辑（时间轴会漂移），不是本片的恒定偏移`,
      subtitleHash,
      reference.tier,
      'different_cut',
    )
  }

  // 分数够且偏移显著 → shifted（红，可校正）。这是唯一带出 offsetMs 的一档，
  // 因为它是唯一会被拿去真的改写用户文件的一档。
  return {
    verdict: 'shifted',
    offsetMs,
    score,
    referenceTier: reference.tier,
    detail: base,
    subtitleHash,
  }
}

/**
 * 检测并落库。已检过且字幕文件没变（哈希一致）时**跳过**，返回 null。
 *
 * @returns 本次检测的产物；null = 跳过（既有结论仍然有效，库里那一行不动）
 *
 * 跳过是硬需求而非优化：参考源 ① 层最坏要串行 spawn 数条 ffmpeg（数分钟量级），
 * 每轮巡检对全库每一集重跑一遍会把这个"顺手校验"变成拖垮巡检的主要成本。
 * 判据完全在 repo.needsRecheck 里（路径 + 内容哈希），本函数不自己发明第二套。
 * 唯一例外：`opts.force === true`（旧 shifted 自动校正补课）跳过该判据强制重检，见字段注释。
 */
export async function verifyAndRecord(
  repo: SubtitleVerifyRepo,
  itemId: string,
  videoPath: string,
  subtitlePath: string,
  now: number,
  opts?: VerifySubtitleOpts,
): Promise<VerifyOutcome | null> {
  const hashSubtitle = opts?.hashSubtitle ?? defaultHashSubtitleContent
  // 先只算哈希（纯读一个文本文件，恒快）问一句要不要重检——不能先跑完整检测再判断，
  // 那样"跳过"就一点成本也没省下。
  const subtitleHash = await hashSubtitle(subtitlePath)
  if (opts?.force !== true && !repo.needsRecheck(itemId, subtitlePath, subtitleHash)) return null

  // 哈希已算出，复用它避免第二次读盘：注入一个直接返回该值的实现，其余 opts 原样透传。
  const outcome = await verifySubtitleAlignment(videoPath, subtitlePath, {
    ...opts,
    hashSubtitle: async () => subtitleHash,
  })

  repo.upsertVerifyResult({
    itemId,
    verdict: outcome.verdict,
    offsetMs: outcome.offsetMs,
    score: outcome.score,
    referenceTier: outcome.referenceTier,
    subtitlePath,
    subtitleHash: outcome.subtitleHash,
    checkedAt: now,
    detail: outcome.detail,
    reason: outcome.reason ?? null,
  })

  return outcome
}
