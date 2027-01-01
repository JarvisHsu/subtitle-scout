import { describe, it, expect } from 'vitest'
import {
  AUDIO_SAMPLE_RATE,
  AUDIO_WINDOW_MS,
  AUDIO_PAD_MS,
  AUDIO_MAX_WINDOW_BYTES,
  AUDIO_DECODE_TIMEOUT_MS,
  AUDIO_TOTAL_BUDGET_MS,
  buildEnvelopeDbfs,
  buildCueMask,
  pearsonShiftCurve,
  summarizeAudioCurve,
  pickDialogueWindows,
  findAudioOffset,
  decodeAudioWindow,
} from './audioAlign.js'
import { BIN_MS, type SpeechSpan } from './alignDetect.js'

/**
 * 音频能量窗口对齐档（#5）的纯函数 + 编排测试。
 *
 * 全部用合成 PCM（800Hz 方波当"说话"、静音当"空档"）和注入 decode——不 spawn 真 ffmpeg、
 * 不读真实媒体。皮尔逊相关是确定性的：合成的"真轴"音频和人为平移的字幕掩码之间，
 * 峰值必然落在注入的平移量上。
 */

const SPB = (AUDIO_SAMPLE_RATE * BIN_MS) / 1000 // 每 100ms 格的采样数 = 800

/** 合成 s16le 单声道 PCM：active(absMs) 为真那些 100ms 格填 8000/-8000 方波，其余填 0。 */
function synthPcm(absStartMs: number, durMs: number, active: (absMs: number) => boolean): Buffer {
  const bins = Math.round(durMs / BIN_MS)
  const buf = Buffer.alloc(bins * SPB * 2)
  for (let b = 0; b < bins; b++) {
    if (!active(absStartMs + b * BIN_MS)) continue
    const base = b * SPB * 2
    for (let i = 0; i < SPB; i++) {
      buf.writeInt16LE(i % 20 < 10 ? 8000 : -8000, base + i * 2)
    }
  }
  return buf
}

/** 一段**非周期**对话模式：20s 起，每句长短/间隔各不相同（避免周期信号在互相关里产生
 *  ±4s 之类的混叠峰——周期 4s 的信号平移 +3s 等价于 −1s，峰值不唯一，测不出真东西）。 */
function dialoguePattern(): SpeechSpan[] {
  const lens = [2300, 1100, 2700, 900, 1900, 3200, 1300, 2100, 700, 2500, 1700, 2900, 1000, 2200, 1500, 2600, 800, 2000, 3100, 1200, 1800, 2400, 900, 2800, 1600, 1000, 2000, 1400]
  const gaps = [900, 2300, 700, 1700, 1100, 2600, 800, 2100, 1300, 1900, 600, 2400, 1500, 900, 2000, 700, 1800, 1000, 2200, 900, 1600, 1200, 2400, 800, 1900, 1400, 1100, 1000]
  let t = 20_000
  const out: SpeechSpan[] = []
  for (let i = 0; i < lens.length; i++) {
    if (t + lens[i]! > 140_000) break
    out.push({ startMs: t, endMs: t + lens[i]! })
    t += lens[i]! + gaps[i]!
  }
  return out
}

function shiftSpans(spans: SpeechSpan[], deltaMs: number): SpeechSpan[] {
  return spans.map((s) => ({ startMs: s.startMs + deltaMs, endMs: s.endMs + deltaMs }))
}

function activeOf(spans: SpeechSpan[]): (absMs: number) => boolean {
  return (absMs) => spans.some((s) => absMs >= s.startMs && absMs < s.endMs)
}

describe('buildEnvelopeDbfs（PCM → 100ms dB 包络）', () => {
  it('响度分档：方波段明显高于静音段', () => {
    const pcm = synthPcm(0, 2000, (t) => t < 1000)
    const env = buildEnvelopeDbfs(pcm)
    expect(env.length).toBe(20) // 2s / 100ms
    expect(env[3]!).toBeGreaterThan(env[17]! + 30)
  })

  it('全静音 → 处处相等（0 dB 底噪），没有 NaN/-Inf', () => {
    const env = buildEnvelopeDbfs(Buffer.alloc(SPB * 2 * 10))
    for (const v of env) expect(Number.isFinite(v)).toBe(true)
    expect(new Set(Array.from(env)).size).toBe(1)
  })

  it('采样数不足一格 → 空包络', () => {
    expect(buildEnvelopeDbfs(Buffer.alloc(10)).length).toBe(0)
  })
})

describe('buildCueMask（span → 布尔掩码）', () => {
  it('span 覆盖的格置 1，起点按 floor、终点按 ceil（与 alignDetect 同口径）', () => {
    const mask = buildCueMask([{ startMs: 10_000, endMs: 10_200 }], 9_000, 2_000)
    expect(mask.length).toBe(20)
    expect(mask[10]).toBe(1)
    expect(mask[11]).toBe(1)
    expect(mask[9]).toBe(0)
    expect(mask[12]).toBe(0)
  })

  it('窗口外的 span 不画进来；非法 span 跳过', () => {
    const mask = buildCueMask(
      [{ startMs: 0, endMs: 1_000 }, { startMs: 50_000, endMs: 51_000 }, { startMs: 100, endMs: 100 }],
      10_000, 2_000,
    )
    expect(Array.from(mask).every((v) => v === 0)).toBe(true)
  })
})

describe('pearsonShiftCurve + summarizeAudioCurve', () => {
  it('掩码整体晚 3s 于音频 → 峰值精确落在 +3000ms，r≈1', () => {
    const truePattern = dialoguePattern()
    const shifted = shiftSpans(truePattern, 3000)
    const startMs = 25_000
    const lengthMs = 20_000
    const env = buildEnvelopeDbfs(synthPcm(startMs, lengthMs, activeOf(truePattern)))
    const mask = buildCueMask(shifted, startMs, lengthMs)
    const curve = pearsonShiftCurve(mask, env, 100) // ±10s
    const s = summarizeAudioCurve(curve, 100)
    expect(s.offsetMs).toBe(3000)
    expect(s.r).toBeGreaterThan(0.9)
    expect(s.prominence).toBeGreaterThan(0.3)
  })

  it('平移为负（字幕偏早）→ 负位移；offset 方向与 alignDetect 一致', () => {
    const truePattern = dialoguePattern()
    const early = shiftSpans(truePattern, -1500)
    const startMs = 25_000
    const lengthMs = 20_000
    const env = buildEnvelopeDbfs(synthPcm(startMs, lengthMs, activeOf(truePattern)))
    const mask = buildCueMask(early, startMs, lengthMs)
    const s = summarizeAudioCurve(pearsonShiftCurve(mask, env, 100), 100)
    expect(s.offsetMs).toBe(-1500)
  })

  it('两条无关信号 → 没有尖峰（prominence 接近 0）', () => {
    const a: SpeechSpan[] = []
    for (let t = 0; t < 20_000; t += 4000) a.push({ startMs: t, endMs: t + 2500 })
    const b: SpeechSpan[] = []
    for (let t = 700; t < 20_700; t += 4000) b.push({ startMs: t, endMs: t + 2500 }) // 错开 700ms 的同样周期 → 这里改随机些
    const env = buildEnvelopeDbfs(synthPcm(0, 20_000, activeOf(a)))
    const mask = buildCueMask(b, 0, 20_000)
    const s = summarizeAudioCurve(pearsonShiftCurve(mask, env, 100), 100)
    expect(s.prominence).toBeLessThan(0.5)
  })

  it('全常量输入（无方差）→ 曲线全 0（不产出 NaN）', () => {
    const env = new Float32Array(200).fill(42)
    const mask = new Float32Array(200).fill(1)
    const curve = pearsonShiftCurve(mask, env, 20)
    expect(Array.from(curve).every((v) => v === 0)).toBe(true)
  })

  it('summarize：主峰 ±2s 之外才找次峰（肩峰不算第二个峰）', () => {
    const curve = new Float32Array(201) // maxShift = 100
    curve[130] = 1.0 // shift=+30
    curve[128] = 0.99 // 肩峰（差 2 格）→ 不算次峰
    curve[80] = 0.5 // 真次峰
    const s = summarizeAudioCurve(curve, 100)
    expect(s.offsetMs).toBe(3000)
    expect(s.r).toBe(1)
    expect(s.secondBestR).toBeCloseTo(0.5, 5)
    expect(s.prominence).toBeCloseTo(0.5, 5)
  })
})

describe('pickDialogueWindows（选窗）', () => {
  it('空输入 → []', () => {
    expect(pickDialogueWindows([])).toEqual([])
  })

  it('窗口远离片头/片尾：首尾的高密度段被切掉，不选', () => {
    // 0~60s 疯狂密集（会被切掉的片头），120~1000s 之间正常对话
    const spans: SpeechSpan[] = []
    for (let t = 0; t + 500 <= 60_000; t += 600) spans.push({ startMs: t, endMs: t + 500 })
    for (let t = 120_000; t + 2500 <= 1_000_000; t += 4000) spans.push({ startMs: t, endMs: t + 2500 })
    const wins = pickDialogueWindows(spans, { maxWindows: 2 })
    expect(wins.length).toBe(2)
    for (const w of wins) expect(w.startMs).toBeGreaterThan(60_000)
    // 第二个窗口比第一个晚（时间轴上分散，不是同一个）
    expect(wins[1]!.startMs).toBeGreaterThan(wins[0]!.startMs)
  })

  it('覆盖不足（台词太稀）→ 不产出窗口', () => {
    const spans: SpeechSpan[] = [{ startMs: 100_000, endMs: 101_000 }, { startMs: 200_000, endMs: 201_000 }]
    expect(pickDialogueWindows(spans)).toEqual([])
  })

  it('总时长比窗口还短 → []（无从选）', () => {
    const spans: SpeechSpan[] = [{ startMs: 0, endMs: 10_000 }, { startMs: 12_000, endMs: 20_000 }]
    expect(pickDialogueWindows(spans)).toEqual([])
  })

  it('默认窗长 / maxWindows 常量符合设计（45s × 2）', () => {
    expect(AUDIO_WINDOW_MS).toBe(45_000)
    expect(AUDIO_PAD_MS).toBe(10_000)
  })
})

describe('findAudioOffset（编排 + 共识）', () => {
  const truePattern = dialoguePattern()

  it('字幕整体晚 2.5s → 两窗一致，finding.offsetMs = +2500ms', async () => {
    const ours = shiftSpans(truePattern, 2500)
    const calls: number[] = []
    const r = await findAudioOffset('/v.mkv', ours, {
      decode: async (_p, startSec, durSec) => {
        calls.push(startSec)
        const absStartMs = startSec * 1000
        return synthPcm(absStartMs, durSec * 1000, activeOf(truePattern))
      },
    })
    expect(r).not.toBeNull()
    expect(r!.offsetMs).toBe(2500)
    expect(r!.score).toBeGreaterThan(0.9)
    expect(calls.length).toBe(2) // 两个窗口各解一次
    expect(r!.detail).toContain('2/2 window')
    // #18：结构化窗口证据（可靠窗口数组，供自动校正门槛用）
    expect(r!.windows).toHaveLength(2)
    for (const w of r!.windows) {
      expect(typeof w.startMs).toBe('number')
      expect(Math.abs(w.offsetMs - 2500)).toBeLessThanOrEqual(200)
      expect(w.r).toBeGreaterThan(0.5)
      expect(w.prominence).toBeGreaterThan(0.1)
    }
  })

  it('字幕对齐（偏移 0）→ finding.offsetMs = 0', async () => {
    const r = await findAudioOffset('/v.mkv', truePattern, {
      decode: async (_p, startSec, durSec) =>
        synthPcm(startSec * 1000, durSec * 1000, activeOf(truePattern)),
    })
    expect(r).not.toBeNull()
    expect(r!.offsetMs).toBe(0)
  })

  it('两个可靠窗口给出不同偏移 → 判不一致，返回 null（不猜）', async () => {
    const ours = shiftSpans(truePattern, 2500)
    let call = 0
    const r = await findAudioOffset('/v.mkv', ours, {
      decode: async (_p, startSec, durSec) => {
        call++
        // 窗 1 与真实一致（检出 +2500）；窗 2 的音频整体提前 4s（检出 +6500）→ 差 4000ms
        const shift = call === 1 ? 0 : -4000
        const pat = shiftSpans(truePattern, shift)
        return synthPcm(startSec * 1000, durSec * 1000, activeOf(pat))
      },
    })
    expect(r).toBeNull()
  })

  it('单窗口可靠但不强（r 未到 strong 门槛）→ 返回 null', async () => {
    const ours = shiftSpans(truePattern, 2500)
    const r = await findAudioOffset('/v.mkv', ours, {
      maxWindows: 1,
      strongR: 1.01, // 人工把强壮门槛顶到不可能达到 → 走"单窗不够强"分支
      decode: async (_p, startSec, durSec) =>
        synthPcm(startSec * 1000, durSec * 1000, activeOf(truePattern)),
    })
    expect(r).toBeNull()
  })

  it('单窗口强且唯一 → 接受', async () => {
    const ours = shiftSpans(truePattern, 2500)
    const r = await findAudioOffset('/v.mkv', ours, {
      maxWindows: 1,
      decode: async (_p, startSec, durSec) =>
        synthPcm(startSec * 1000, durSec * 1000, activeOf(truePattern)),
    })
    expect(r).not.toBeNull()
    expect(r!.offsetMs).toBe(2500)
  })

  it('音频无信号（全静音）→ null（不产出假结论）', async () => {
    const r = await findAudioOffset('/v.mkv', truePattern, {
      decode: async (_p, _s, durSec) => Buffer.alloc(Math.round(durSec * 1000 / BIN_MS) * SPB * 2),
    })
    expect(r).toBeNull()
  })

  it('字节预算守卫：窗口估算 > 预算 → 直接跳过，一次 decode 都不调', async () => {
    let called = 0
    const r = await findAudioOffset('/v.mkv', truePattern, {
      // #24：默认预算 192MiB。16GB / 5000s = 3.2MB/s × 65s ≈ 208MB > 192MiB 预算 → 跳过
      sizeBytes: 16 * 1024 ** 3,
      durationSec: 5000,
      decode: async (_p, startSec, durSec) => {
        called++
        return synthPcm(startSec * 1000, durSec * 1000, activeOf(truePattern))
      },
    })
    expect(r).toBeNull()
    expect(called).toBe(0)
    expect(AUDIO_MAX_WINDOW_BYTES).toBe(192 * 1024 * 1024)
  })

  it('#24：4K WEB-DL 估算 168MiB（9.88GB / 3824s × 65s）在 192MiB 默认预算内 → 正常进入解码', async () => {
    let called = 0
    const r = await findAudioOffset('/v.mkv', truePattern, {
      sizeBytes: Math.round(9.88 * 1000 ** 3),
      durationSec: 3824,
      decode: async (_p, startSec, durSec) => {
        called++
        return synthPcm(startSec * 1000, durSec * 1000, activeOf(truePattern))
      },
    })
    expect(called).toBeGreaterThan(0)
    expect(r).not.toBeNull()
    expect(r!.offsetMs).toBe(0)
  })

  it('显式 maxWindowBytes（如 env 改成 64MiB）时按覆盖值跳过', async () => {
    let called = 0
    const r = await findAudioOffset('/v.mkv', truePattern, {
      // 8GB / 5000s = 1.6MB/s × 65s ≈ 104MB：默认 192 放行，64MiB 覆盖下跳过
      sizeBytes: 8 * 1024 ** 3,
      durationSec: 5000,
      maxWindowBytes: 64 * 1024 * 1024,
      decode: async (_p, startSec, durSec) => {
        called++
        return synthPcm(startSec * 1000, durSec * 1000, activeOf(truePattern))
      },
    })
    expect(r).toBeNull()
    expect(called).toBe(0)
  })

  it('字节预算内（1080p 5.5Mbps × 65s ≈ 45MB）→ 正常测', async () => {
    const r = await findAudioOffset('/v.mkv', truePattern, {
      sizeBytes: 4 * 1024 ** 3,
      durationSec: 6000,
      decode: async (_p, startSec, durSec) =>
        synthPcm(startSec * 1000, durSec * 1000, activeOf(truePattern)),
    })
    expect(r).not.toBeNull()
    expect(r!.offsetMs).toBe(0)
  })

  it('总墙钟预算耗尽 → 不再开第二窗（第一窗的结论照用，且不会把外层 90s 单条超时拖穿）', async () => {
    const ours = shiftSpans(truePattern, 2500)
    let calls = 0
    const r = await findAudioOffset('/v.mkv', ours, {
      totalBudgetMs: 1,
      decode: async (_p, startSec, durSec) => {
        calls++
        await new Promise((res) => setTimeout(res, 15))
        return synthPcm(startSec * 1000, durSec * 1000, activeOf(truePattern))
      },
    })
    expect(calls).toBe(1)
    expect(r).not.toBeNull()
    expect(r!.offsetMs).toBe(2500)
  })

  it('超时常量：单窗 30s × 2 窗口 ≤ 总预算 60s < sweep 单条超时 90s', () => {
    expect(AUDIO_DECODE_TIMEOUT_MS).toBe(30_000)
    expect(AUDIO_TOTAL_BUDGET_MS).toBe(60_000)
    expect(AUDIO_DECODE_TIMEOUT_MS * 2).toBeLessThanOrEqual(AUDIO_TOTAL_BUDGET_MS)
    expect(AUDIO_TOTAL_BUDGET_MS).toBeLessThan(90_000)
  })

  it('decode 返回 null（超时/失败）→ null', async () => {
    const r = await findAudioOffset('/v.mkv', truePattern, { decode: async () => null })
    expect(r).toBeNull()
  })

  // #17（2026-12-21）：首窗失败即止损——不再开第二窗（生产上 4K 重码流两窗各 30s 超时白烧 60s）
  it('首窗解码失败/超时 → 只调 1 次 decode，不再尝试第二窗，返回 null', async () => {
    let calls = 0
    const r = await findAudioOffset('/v.mkv', truePattern, {
      decode: async () => { calls++; return null },
    })
    expect(calls).toBe(1)
    expect(r).toBeNull()
  })

  it('第二窗解码失败 → 保留首窗可靠结论（按单窗强门槛），且只多调那一次', async () => {
    let calls = 0
    const r = await findAudioOffset('/v.mkv', truePattern, {
      decode: async (_p, startSec, durSec) => {
        calls++
        if (calls >= 2) return null
        return synthPcm(startSec * 1000, durSec * 1000, activeOf(truePattern))
      },
    })
    expect(calls).toBe(2)
    expect(r).not.toBeNull()
    expect(r!.offsetMs).toBe(0)
    expect(r!.windows).toHaveLength(1)
  })
})

describe('decodeAudioWindow（ffmpeg 子进程）', () => {
  it('把 startSec/durSec/视频路径正确拼进 argv，并把 stdout 转成 Buffer', async () => {
    let seenArgs: readonly string[] = []
    const fakeExec = ((_bin: string, args: readonly string[], _opts: unknown, cb: (e: Error | null, out: Buffer) => void) => {
      seenArgs = args
      setTimeout(() => cb(null, Buffer.from([1, 2, 3, 4])), 0)
      return { kill: () => {} }
    }) as unknown as Parameters<typeof decodeAudioWindow>[3] extends { execFileImpl?: infer F } ? F : never
    const buf = await decodeAudioWindow('/m/x.mkv', 12.5, 65, { execFileImpl: fakeExec as never })
    expect(buf).not.toBeNull()
    expect(buf!.length).toBe(4)
    expect(seenArgs).toContain('-ss')
    expect(seenArgs[seenArgs.indexOf('-ss') + 1]).toBe('12.5')
    expect(seenArgs).toContain('-t')
    expect(seenArgs[seenArgs.indexOf('-t') + 1]).toBe('65')
    expect(seenArgs).toContain('/m/x.mkv')
    expect(seenArgs).toContain('pipe:1')
  })

  it('ffmpeg 报错 → null（不抛）', async () => {
    const fakeExec = ((_b: string, _a: readonly string[], _o: unknown, cb: (e: Error | null) => void) => {
      setTimeout(() => cb(new Error('boom')), 0)
      return { kill: () => {} }
    }) as never
    expect(await decodeAudioWindow('/m/x.mkv', 0, 10, { execFileImpl: fakeExec as never })).toBeNull()
  })

  it('超时 → 立刻 resolve(null)（不依赖子进程真的退出/回调）', async () => {
    // 回调永不调用（模拟 ffmpeg 掉进 D 状态：kill 送不到、execFile 的 close 永远不来）
    const stuckExec = (() => ({ kill: () => {} })) as never
    const t0 = Date.now()
    const buf = await decodeAudioWindow('/m/x.mkv', 0, 10, { execFileImpl: stuckExec, timeoutMs: 60 })
    expect(buf).toBeNull()
    expect(Date.now() - t0).toBeLessThan(2000)
  })
})

// #52（C5 收口）：给不出结论时必须有结构化原因码（进 subtitle_verify.reason，供复检策略与审计）。
describe('#52 onFailure：每条判不了的返回路径都给原因码', () => {
  const pattern = dialoguePattern()

  it('单窗字节超预算 → audio_budget', async () => {
    const seen: string[] = []
    let called = 0
    const r = await findAudioOffset('/v.mkv', pattern, {
      sizeBytes: 8 * 1024 ** 3,
      durationSec: 5000,
      maxWindowBytes: 64 * 1024 * 1024,
      decode: async () => { called++; return null },
      onFailure: (reason) => seen.push(reason),
    })
    expect(r).toBeNull()
    expect(called).toBe(0)
    expect(seen).toEqual(['audio_budget'])
  })

  it('没有对话密集窗口 → audio_no_window', async () => {
    const seen: string[] = []
    const sparse: SpeechSpan[] = [{ startMs: 20_000, endMs: 21_000 }]
    const r = await findAudioOffset('/v.mkv', sparse, {
      decode: async () => null,
      onFailure: (reason) => seen.push(reason),
    })
    expect(r).toBeNull()
    expect(seen).toEqual(['audio_no_window'])
  })

  it('解码失败/超时且没有可靠窗 → audio_decode', async () => {
    const seen: string[] = []
    const r = await findAudioOffset('/v.mkv', pattern, {
      decode: async () => null,
      onFailure: (reason) => seen.push(reason),
    })
    expect(r).toBeNull()
    expect(seen).toEqual(['audio_decode'])
  })

  it('有窗但证据弱（全静音）→ audio_weak', async () => {
    const seen: string[] = []
    const r = await findAudioOffset('/v.mkv', pattern, {
      decode: async (_p, startSec, durSec) => synthPcm(startSec * 1000, durSec * 1000, () => false),
      onFailure: (reason) => seen.push(reason),
    })
    expect(r).toBeNull()
    expect(seen).toEqual(['audio_weak'])
  })

  it('总墙钟预算耗尽且首窗不可靠 → audio_total_budget', async () => {
    const seen: string[] = []
    const r = await findAudioOffset('/v.mkv', pattern, {
      totalBudgetMs: 1,
      decode: async (_p, startSec, durSec) => {
        await new Promise((res) => setTimeout(res, 15))
        return synthPcm(startSec * 1000, durSec * 1000, () => false)
      },
      onFailure: (reason) => seen.push(reason),
    })
    expect(r).toBeNull()
    expect(seen).toEqual(['audio_total_budget'])
  })

  it('有 finding 时不回调 onFailure', async () => {
    const seen: string[] = []
    const r = await findAudioOffset('/v.mkv', pattern, {
      decode: async (_p, startSec, durSec) =>
        synthPcm(startSec * 1000, durSec * 1000, activeOf(pattern)),
      onFailure: (reason) => seen.push(reason),
    })
    expect(r).not.toBeNull()
    expect(seen).toEqual([])
  })
})
