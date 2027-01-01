/**
 * 共享的字幕时间轴校验执行器（#16 + #17，2026-12-21）。
 *
 * 为什么要有这一层：校验选项（跳过内嵌轨 / 音频能量窗口 / 窗口字节预算）原先散在
 * `v2/daemonV2.ts` 的 `maybeVerifySweep` 里手写，而 `dashboard/server.ts` 的
 * `reverify`（correct / revert 之后的"重新检测"）裸调 `verifyAndRecord` 没有传任何选项——
 * 两处漂移的后果是生产上点一次校正就会去抽整片内嵌轨（4K 6~9GB，云盘上约 30 分钟）。
 * 现在 daemon 巡检与 dashboard 重检共用 `createVerifyRunner`，选项只有一份。
 *
 * 同时承载两件与代价有关的事（#17）：
 *  · 缺 `duration_sec` 且 `size` 可用时，先用 ffprobe 现探时长（15s 硬截止）并写回
 *    `files.duration_sec`，再按 `AUDIO_MAX_WINDOW_BYTES` 估算窗口字节——4K 重码流因此
 *    不会白白解码 60s 才落一个 unverifiable；
 *  · 环境变量常量与 `envFlag` 收在本模块（原先在 `cli/watchWiring.ts`，dashboard 引它会
 *    拖入整个 CLI 接线模块）；`watchWiring.ts` 重导出保持既有调用与测试不变。
 */
import type { ScoutDb } from '../v2/db.js'
import type { SubtitleVerifyRepo } from '../v2/subtitleVerifyRepo.js'
import {
  verifyAndRecord,
  type VerifyOutcome,
  type VerifySubtitleOpts,
} from './verifySubtitle.js'
import { findAudioOffset } from './audioAlign.js'
import { probeDurationSec } from '../files/streamProbe.js'

/** 校验时跳过参考源①层（抽内嵌轨）的 env 名。云盘部署建议打开。 */
export const VERIFY_SKIP_EMBEDDED_TIER_ENV = 'VERIFY_SKIP_EMBEDDED_TIER'

/** 无参考源时启用音频能量窗口兜底的 env 名（默认关，需显式 1/true/on/yes）。 */
export const VERIFY_AUDIO_TIER_ENV = 'VERIFY_AUDIO_TIER'

/** 自动校正闭环的 env 名（默认关；见 autoCorrect.ts）。 */
export const VERIFY_AUTO_CORRECT_ENV = 'VERIFY_AUTO_CORRECT'

/** 音频兜底单窗口字节预算的可选 env 名（单位 MB，支持小数；#24 / audio-window-budget）。
 *  缺省/空/非数字/≤0 一律回落默认（`AUDIO_MAX_WINDOW_BYTES` = 192MiB），绝不让拼错的 env
 *  把预算变成 0（全部跳过）或 NaN（比较恒 false → 全部放行）。 */
export const VERIFY_AUDIO_MAX_WINDOW_MB_ENV = 'VERIFY_AUDIO_MAX_WINDOW_MB'

/** 解析 `VERIFY_AUDIO_MAX_WINDOW_MB`（MB）→ 字节；非法/缺省返回 null（调用方用默认值）。 */
export function audioMaxWindowBytesFromEnv(env: NodeJS.ProcessEnv): number | null {
  const raw = env[VERIFY_AUDIO_MAX_WINDOW_MB_ENV]
  if (raw === undefined || raw.trim() === '') return null
  const mb = Number(raw)
  if (!Number.isFinite(mb) || mb <= 0) return null
  return Math.round(mb * 1024 * 1024)
}

/**
 * 环境变量布尔开关的**唯一**解析口。
 *
 * 只认 `1/true/on/yes`（大小写与首尾空白不敏感），**其余一律 false**——包括 `0`、`off`、
 * 空串、以及拼错的任何值。失败即关闭：这些开关通向昂贵 I/O 或写用户文件，拼错的 env 值
 * 绝不能把它们打开。
 */
export function envFlag(raw: string | undefined): boolean {
  if (raw === undefined) return false
  return ['1', 'true', 'on', 'yes'].includes(raw.trim().toLowerCase())
}

/** ffprobe 现探时长的硬上限（毫秒）。ffprobe 正常 ~4s（4K 冷读，115 实测）；超时按探不到处理。 */
export const DURATION_PROBE_TIMEOUT_MS = 15_000

/** 从 env 读部署级校验策略（跳过内嵌轨 / 音频档 / 音频窗口字节预算）。dashboard 与 watchWiring
 *  共用同一映射。字段名与 `VerifyRunnerDeps` 对齐（dashboard 直接 `...verifyPolicyFromEnv(env)` 展开）。 */
export function verifyPolicyFromEnv(env: NodeJS.ProcessEnv): {
  skipEmbeddedTier: () => boolean
  audioTier: () => boolean
  audioMaxWindowBytes: () => number | null
} {
  return {
    skipEmbeddedTier: () => envFlag(env[VERIFY_SKIP_EMBEDDED_TIER_ENV]),
    audioTier: () => envFlag(env[VERIFY_AUDIO_TIER_ENV]),
    audioMaxWindowBytes: () => audioMaxWindowBytesFromEnv(env),
  }
}

export interface VerifyRunnerDeps {
  db: ScoutDb
  repo: SubtitleVerifyRepo
  /** 每次调用现读（同 daemon 的 getter 口径，测试可替换）。true → 跳过内嵌轨层。 */
  skipEmbeddedTier: () => boolean
  /** 每次调用现读。true → 无参考源时走音频能量窗口兜底 + 窗口字节预算守卫。 */
  audioTier: () => boolean
  /** 每次调用现读。音频窗口字节预算（字节）；null/缺席 → 用 `AUDIO_MAX_WINDOW_BYTES`（192MiB）。
   *  来源：env `VERIFY_AUDIO_MAX_WINDOW_MB`（见 `audioMaxWindowBytesFromEnv`）。测试可注入。 */
  audioMaxWindowBytes?: () => number | null
  now?: () => number
  /** 内部诊断日志（verify audio: …）。 */
  log?: (msg: string) => void
  /** 注入点：探视频时长（秒）。默认 probeDurationSec（15s 超时 + 外层硬截止）。 */
  probeDuration?: (videoPath: string) => Promise<number | null>
  /** 注入点：探测硬截止（毫秒），默认 DURATION_PROBE_TIMEOUT_MS。测试用。 */
  probeTimeoutMs?: number
  /** 注入点：检测并落库（默认 verifyAndRecord）。测试用 spy 捕获传入的 opts。 */
  verifyRecord?: typeof verifyAndRecord
}

export type VerifyRunner = (
  itemId: string,
  videoPath: string,
  subtitlePath: string,
  /** v49：`force: true` → 跳过 needsRecheck 的「哈希未变就跳过」，强制重新测量并落库
   *  （只由巡检对旧 shifted 补课候选传入；不传时行为与原来完全一致）。 */
  runOpts?: { force?: boolean },
) => Promise<VerifyOutcome | null>

/** 硬截止：到点按失败（resolve null）处理，**不等**底层 promise 收尾。
 *  ffprobe 的 execFile timeout 在 D 态子进程上可能不返回（同 audioAlign.decodeAudioWindow 的
 *  实测记录），这里在超时点直接放手，保证验收入口不被拖穿。 */
function withHardTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(null)
    }, ms)
    p.then(
      (v) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(v)
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(null)
      },
    )
  })
}

interface FileMeta {
  sizeBytes: number | null
  durationSec: number | null
}

/**
 * 建一个校验执行器。返回的函数签名为 `(itemId, videoPath, subtitlePath)`，
 * 与 `subtitleWriteDeps.reverify` 完全相同，可直接当默认实现用。
 */
export function createVerifyRunner(deps: VerifyRunnerDeps): VerifyRunner {
  const now = deps.now ?? (() => Date.now())
  const probeTimeoutMs = deps.probeTimeoutMs ?? DURATION_PROBE_TIMEOUT_MS
  const probeDuration =
    deps.probeDuration ??
    ((videoPath: string) => probeDurationSec(videoPath, { timeoutMs: probeTimeoutMs }))
  const verifyRecord = deps.verifyRecord ?? verifyAndRecord

  const readMeta = (videoPath: string): FileMeta => {
    try {
      const row = deps.db
        .prepare('SELECT size, duration_sec FROM files WHERE path = ?')
        .get(videoPath) as { size: number | null; duration_sec: number | null } | undefined
      return {
        sizeBytes: typeof row?.size === 'number' && row.size > 0 ? row.size : null,
        durationSec:
          typeof row?.duration_sec === 'number' && row.duration_sec > 0 ? row.duration_sec : null,
      }
    } catch {
      return { sizeBytes: null, durationSec: null }
    }
  }

  return async (itemId, videoPath, subtitlePath, runOpts) => {
    const audioOn = deps.audioTier()
    const meta = readMeta(videoPath)
    let durationSec = meta.durationSec

    // #17：缺时长 + 有大小 → 现探一次并写回（只填 NULL 行，不覆盖已有值）。
    // 探测只影响预算估算：探不到就按无预算走旧路径（受 30s 解码超时/首窗止损约束）。
    if (audioOn && durationSec === null && meta.sizeBytes !== null) {
      let probed: number | null = null
      try {
        probed = await withHardTimeout(
          Promise.resolve().then(() => probeDuration(videoPath)),
          probeTimeoutMs,
        )
      } catch {
        probed = null
      }
      if (typeof probed === 'number' && Number.isFinite(probed) && probed > 0) {
        durationSec = probed
        try {
          deps.db
            .prepare('UPDATE files SET duration_sec = ?, updated_at = ? WHERE path = ? AND duration_sec IS NULL')
            .run(probed, now(), videoPath)
          deps.log?.(`verify audio: probed duration=${probed}s for ${videoPath}`)
        } catch (e) {
          deps.log?.(`warn: verify audio: duration write-back failed (${String(e)})`)
        }
      } else {
        deps.log?.(`verify audio: duration probe unavailable for ${videoPath}`)
      }
    }

    // #24 / audio-window-budget：窗口字节预算可由部署 env 覆盖（每次调用现读，口径同 audioTier）。
    // 仅在显式给出正值时把 maxWindowBytes 传给 findAudioOffset；null → 不传键，用其默认 192MiB。
    const maxWindowBytes = deps.audioMaxWindowBytes?.() ?? null
    const opts: VerifySubtitleOpts = {
      skipEmbeddedTier: deps.skipEmbeddedTier() === true,
      findAudioOffset: audioOn
        ? (vp, spans, onFailure) => {
            // #52：把「最近一条内部诊断」与结构化失败原因一起带回 verifySubtitle——
            // onFailure 在 note 之后触发，所以 detail 就是失败瞬间那句原因（如预算跳过）。
            let lastNote: string | null = null
            return findAudioOffset(vp, spans, {
              sizeBytes: meta.sizeBytes,
              durationSec,
              onNote: (msg) => {
                lastNote = msg
                deps.log?.(`verify audio: ${msg}`)
              },
              onFailure: (reason) => onFailure?.(reason, lastNote ?? undefined),
              ...(maxWindowBytes != null ? { maxWindowBytes } : {}),
            })
          }
        : undefined,
      // v49：只在显式 force 时加键——不传时 opts 对象形状与改动前完全一致。
      ...(runOpts?.force === true ? { force: true } : {}),
    }
    return verifyRecord(deps.repo, itemId, videoPath, subtitlePath, now(), opts)
  }
}
