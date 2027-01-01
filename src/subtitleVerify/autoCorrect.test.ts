import { describe, it, expect, vi } from 'vitest'
import {
  decideAutoCorrect,
  autoCorrectShifted,
  AUTO_CORRECT_MIN_ABS_OFFSET_MS,
  AUTO_CORRECT_AGREEMENT_MS,
  AUTO_CORRECT_MIN_R_TWO_WINDOWS,
  AUTO_CORRECT_MIN_R_SINGLE_WINDOW,
  AUTO_CORRECT_MIN_PROM_SINGLE_WINDOW,
  type AutoCorrectDeps,
} from './autoCorrect.js'
import type { VerifyOutcome } from './verifySubtitle.js'
import type { AudioWindowEvidence } from './audioAlign.js'
import type { ShiftResult } from './shiftTiming.js'

const win = (over: Partial<AudioWindowEvidence> = {}): AudioWindowEvidence => ({
  startMs: 421_000, offsetMs: -3800, r: 0.54, prominence: 0.24, ...over,
})

/** 115 首轮实测 item 713 的形态：两窗一致（-3800/-3900），r 0.46/0.54。 */
const twoWindow = (over: Partial<VerifyOutcome> = {}): VerifyOutcome => ({
  verdict: 'shifted',
  offsetMs: -3800,
  score: 0.54,
  referenceTier: 'audio',
  detail: 'audio 2/2 window(s) agree offset=-3800ms r=0.543',
  subtitleHash: 'h1',
  audio: {
    windows: [
      win({ startMs: 421_000, offsetMs: -3800, r: 0.46, prominence: 0.24 }),
      win({ startMs: 1_527_000, offsetMs: -3900, r: 0.54, prominence: 0.30 }),
    ],
  },
  ...over,
})

const singleWindow = (over: Partial<VerifyOutcome> = {}): VerifyOutcome => ({
  verdict: 'shifted',
  offsetMs: -3000,
  score: 0.658,
  referenceTier: 'audio',
  detail: 'audio single-window offset=-3000ms r=0.658 prom=0.305',
  subtitleHash: 'h1',
  audio: { windows: [win({ offsetMs: -3000, r: 0.658, prominence: 0.305 })] },
  ...over,
})

describe('decideAutoCorrect（#18 自动校正门槛）', () => {
  it('两窗一致（差 ≤500ms）且最高 r ≥0.45 → eligible（#44 对齐检测门槛；S04E04 -3800/-3900 r .46/.54）', () => {
    const d = decideAutoCorrect(twoWindow())
    expect(d.eligible).toBe(true)
    expect(d.reason).toContain('agree')
    expect(AUTO_CORRECT_MIN_R_TWO_WINDOWS).toBe(0.45)
    expect(AUTO_CORRECT_AGREEMENT_MS).toBe(500)
  })

  it('两窗差 400ms（生产实案 658：4.6s/4.2s，r .50/.49）→ eligible（#44 收口灰区）', () => {
    const o = twoWindow({ offsetMs: -4400, score: 0.499 })
    o.audio!.windows![0]!.offsetMs = -4600
    o.audio!.windows![0]!.r = 0.50
    o.audio!.windows![1]!.offsetMs = -4200
    o.audio!.windows![1]!.r = 0.49
    const d = decideAutoCorrect(o)
    expect(d.eligible).toBe(true)
    expect(d.reason).toContain('agree')
  })

  it('两窗不一致（差 600ms >500）→ 不 eligible', () => {
    const o = twoWindow()
    o.audio!.windows![1]!.offsetMs = -4400
    const d = decideAutoCorrect(o)
    expect(d.eligible).toBe(false)
    expect(d.reason).toContain('disagree')
  })

  it('两窗一致但最高 r 0.44 不足 → 不 eligible', () => {
    const o = twoWindow()
    o.audio!.windows![0]!.r = 0.44
    o.audio!.windows![1]!.r = 0.44
    const d = decideAutoCorrect(o)
    expect(d.eligible).toBe(false)
    expect(d.reason).toContain('two windows agree but r=')
  })

  it('单窗 r ≥0.55 且 prominence ≥0.15 → eligible（对齐 audioAlign 单窗强证据门；S05E08 0.658/0.305）', () => {
    const d = decideAutoCorrect(singleWindow())
    expect(d.eligible).toBe(true)
    expect(AUTO_CORRECT_MIN_R_SINGLE_WINDOW).toBe(0.55)
    expect(AUTO_CORRECT_MIN_PROM_SINGLE_WINDOW).toBe(0.15)
  })

  it('单窗 r 不足（0.50 < 0.55）→ 不 eligible', () => {
    const o = singleWindow({ score: 0.50 })
    o.audio!.windows![0]!.r = 0.50
    o.audio!.windows![0]!.prominence = 0.20
    const d = decideAutoCorrect(o)
    expect(d.eligible).toBe(false)
    expect(d.reason).toContain('single window too weak')
  })

  it('单窗 prominence 不足（0.10 < 0.15）→ 不 eligible', () => {
    const o = singleWindow()
    o.audio!.windows![0]!.prominence = 0.10
    expect(decideAutoCorrect(o).eligible).toBe(false)
  })

  it('|offset| 400ms（生产实案 694）→ eligible（#44 门槛 300ms）', () => {
    const o = twoWindow({ offsetMs: 400 })
    o.audio!.windows![0]!.offsetMs = 500
    o.audio!.windows![1]!.offsetMs = 200
    const d = decideAutoCorrect(o)
    expect(d.eligible).toBe(true)
    expect(AUTO_CORRECT_MIN_ABS_OFFSET_MS).toBe(300)
  })

  it('|offset| < 300ms → 不 eligible（检测侧本就会判 aligned 的噪声区）', () => {
    const o = twoWindow({ offsetMs: 200 })
    const d = decideAutoCorrect(o)
    expect(d.eligible).toBe(false)
    expect(d.reason).toContain('below 300ms')
  })

  it('|offset| = 300ms 边界 → eligible', () => {
    expect(decideAutoCorrect(twoWindow({ offsetMs: -300 })).eligible).toBe(true)
  })

  it('非 audio 参考档（sibling / embedded）→ 不 eligible', () => {
    expect(decideAutoCorrect(twoWindow({ referenceTier: 'sibling' })).eligible).toBe(false)
    expect(decideAutoCorrect(twoWindow({ referenceTier: 'embedded' })).eligible).toBe(false)
    expect(decideAutoCorrect(twoWindow({ referenceTier: null })).eligible).toBe(false)
  })

  it('非 shifted（aligned / unverifiable）→ 不 eligible', () => {
    expect(decideAutoCorrect(twoWindow({ verdict: 'aligned', offsetMs: null })).eligible).toBe(false)
    expect(decideAutoCorrect(twoWindow({ verdict: 'unverifiable', offsetMs: null })).eligible).toBe(false)
  })

  it('没有结构化 windows 证据 → 不 eligible（不靠解析 detail）', () => {
    const o = twoWindow()
    delete o.audio
    const d = decideAutoCorrect(o)
    expect(d.eligible).toBe(false)
    expect(d.reason).toContain('no structured audio window evidence')
  })
})

describe('autoCorrectShifted（#18 自动校正执行器）', () => {
  const mkDeps = (over: Partial<AutoCorrectDeps> = {}) => {
    const logs: string[] = []
    const upsert = vi.fn()
    const deps: AutoCorrectDeps = {
      repo: { upsertVerifyResult: upsert } as never,
      shift: vi.fn(async (): Promise<ShiftResult> => ({ ok: true, detail: 'ok', appliedOffsetMs: -3800 })),
      exists: vi.fn(() => false),
      hashSubtitle: vi.fn(async () => 'newhash'),
      verify: vi.fn(async (): Promise<VerifyOutcome | null> => ({
        verdict: 'aligned', offsetMs: null, score: 0.7, referenceTier: 'audio', detail: 'aligned', subtitleHash: 'h2',
      })),
      now: () => 99_000,
      log: (m) => logs.push(m),
      ...over,
    }
    return { deps, logs, upsert }
  }
  const input = (outcome: VerifyOutcome = twoWindow()) => ({
    itemId: 'ep1', videoPath: '/m/v.mkv', subtitlePath: '/m/v.zh-Hans.srt', outcome,
  })

  it('平移成功 + 重检 aligned：applied=true，按 offsetMs 平移一次并重检落库（verify 负责）', async () => {
    const { deps, logs, upsert } = mkDeps()
    const r = await autoCorrectShifted(deps, input())
    expect(r).toEqual({ applied: true, offsetMs: -3800, verdict: 'aligned' })
    expect(deps.shift).toHaveBeenCalledWith('/m/v.zh-Hans.srt', -3800)
    expect(deps.verify).toHaveBeenCalledWith('ep1', '/m/v.mkv', '/m/v.zh-Hans.srt')
    expect(upsert).not.toHaveBeenCalled() // 正常路径由 verify 内的 verifyAndRecord 落库
    expect(logs.some((l) => l.includes('auto-correct: item=ep1 offset=-3800ms -> aligned (applied)'))).toBe(true)
  })

  it('已有 .scout-backup → 跳过（幂等）：不平移、不重检', async () => {
    const { deps, logs } = mkDeps({ exists: vi.fn(() => true) })
    const r = await autoCorrectShifted(deps, input())
    expect(r).toEqual({ applied: false, reason: 'backup already exists' })
    expect(deps.shift).not.toHaveBeenCalled()
    expect(deps.verify).not.toHaveBeenCalled()
    expect(logs.some((l) => l.includes('skipped: backup already exists'))).toBe(true)
  })

  it('shift 返回失败：applied=false、不重检、原记录保持 shifted，日志记原因', async () => {
    const { deps, logs, upsert } = mkDeps({
      shift: vi.fn(async (): Promise<ShiftResult> => ({ ok: false, detail: 'disk full' })),
    })
    const r = await autoCorrectShifted(deps, input())
    expect(r).toEqual({ applied: false, reason: 'shift failed' })
    expect(deps.verify).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
    expect(logs.some((l) => l.includes('shift failed: disk full'))).toBe(true)
  })

  it('shift 抛异常：隔离为失败，不当成成功', async () => {
    const { deps } = mkDeps({ shift: vi.fn(async () => { throw new Error('EIO') }) })
    const r = await autoCorrectShifted(deps, input())
    expect(r).toEqual({ applied: false, reason: 'shift failed' })
    expect(deps.verify).not.toHaveBeenCalled()
  })

  it('重检仍 shifted → 不二次平移，只汇报新结论', async () => {
    const { deps, logs } = mkDeps({
      verify: vi.fn(async (): Promise<VerifyOutcome | null> => ({
        verdict: 'shifted', offsetMs: -400, score: 0.6, referenceTier: 'audio', detail: 'still', subtitleHash: 'h2',
      })),
    })
    const r = await autoCorrectShifted(deps, input())
    expect(r).toEqual({ applied: true, offsetMs: -3800, verdict: 'shifted' })
    expect(deps.shift).toHaveBeenCalledTimes(1)
    expect(logs.some((l) => l.includes('-> shifted (applied)'))).toBe(true)
  })

  it('重检抛错：写 unverifiable 兜底（新 hash，不留旧 shifted 死锁）', async () => {
    const { deps, logs, upsert } = mkDeps({
      verify: vi.fn(async () => { throw new Error('boom') }),
    })
    const r = await autoCorrectShifted(deps, input())
    expect(r).toEqual({ applied: true, offsetMs: -3800, verdict: 'unverifiable' })
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      itemId: 'ep1',
      verdict: 'unverifiable',
      offsetMs: null,
      subtitlePath: '/m/v.zh-Hans.srt',
      subtitleHash: 'newhash',
      detail: expect.stringContaining('auto-correct applied offset=-3800ms; recheck failed: boom'),
      reason: 'recheck_failed',
    }))
    expect(logs.some((l) => l.includes('-> unverifiable (recheck failed: boom)'))).toBe(true)
  })

  it('重检超时：硬截止后同样写 unverifiable 兜底', async () => {
    const { deps, upsert } = mkDeps({
      verify: vi.fn(() => new Promise<VerifyOutcome | null>(() => {})),
      recheckTimeoutMs: 20,
    })
    const r = await autoCorrectShifted(deps, input())
    expect(r).toEqual({ applied: true, offsetMs: -3800, verdict: 'unverifiable' })
    expect(upsert).toHaveBeenCalledTimes(1)
    expect(upsert.mock.calls[0]![0].detail).toContain('timed out')
  })

  it('重检返回 null（verifyAndRecord 判不必重检）：也走兜底，不遗留旧记录语义', async () => {
    const { deps, upsert } = mkDeps({ verify: vi.fn(async () => null) })
    const r = await autoCorrectShifted(deps, input())
    expect(r).toEqual({ applied: true, offsetMs: -3800, verdict: 'unverifiable' })
    expect(upsert.mock.calls[0]![0].detail).toContain('recheck returned no outcome')
  })

  it('非 audio 档不满足门槛：applied=false，文件/库/校验都不动，并输出一行 skipped 日志（v49）', async () => {
    const { deps, logs, upsert } = mkDeps()
    const bad = twoWindow({ referenceTier: 'sibling' })
    const r = await autoCorrectShifted(deps, input(bad))
    expect(r.applied).toBe(false)
    expect(deps.shift).not.toHaveBeenCalled()
    expect(deps.verify).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
    expect(logs.some((l) => l.includes('auto-correct: item=ep1 skipped:'))).toBe(true)
  })

  it('#44：低置信 audio shifted（两窗差 600ms）→ 不动文件，记录自动降级为 unverifiable 并留原因', async () => {
    const { deps, logs, upsert } = mkDeps()
    const low = twoWindow({ offsetMs: -4100, subtitleHash: 'h1' })
    low.audio!.windows![0]!.offsetMs = -3800
    low.audio!.windows![1]!.offsetMs = -4400
    const r = await autoCorrectShifted(deps, input(low))
    expect(r.applied).toBe(false)
    expect(deps.shift).not.toHaveBeenCalled()
    expect(deps.verify).not.toHaveBeenCalled()
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      itemId: 'ep1',
      verdict: 'unverifiable',
      offsetMs: null,
      referenceTier: 'audio',
      subtitlePath: '/m/v.zh-Hans.srt',
      subtitleHash: 'h1',
      detail: expect.stringContaining('low-confidence shifted (auto-correct skipped: audio windows disagree'),
      reason: 'low_confidence_shifted',
    }))
    expect(logs.some((l) => l.includes('downgraded to unverifiable'))).toBe(true)
  })

  it('#44：audio 档缺结构化窗口证据 → 同样降级 unverifiable（不调平移）', async () => {
    const { deps, logs, upsert } = mkDeps()
    const noWin = twoWindow()
    delete noWin.audio
    const r = await autoCorrectShifted(deps, input(noWin))
    expect(r.applied).toBe(false)
    expect(deps.shift).not.toHaveBeenCalled()
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      verdict: 'unverifiable',
      detail: expect.stringContaining('no structured audio window evidence'),
    }))
    expect(logs.some((l) => l.includes('downgraded to unverifiable'))).toBe(true)
  })
})
