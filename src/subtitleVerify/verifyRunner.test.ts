import { describe, it, expect, beforeEach, vi } from 'vitest'
import { openDb, type ScoutDb } from '../v2/db.js'
import { SubtitleVerifyRepo } from '../v2/subtitleVerifyRepo.js'
import {
  createVerifyRunner,
  envFlag,
  verifyPolicyFromEnv,
  DURATION_PROBE_TIMEOUT_MS,
  VERIFY_AUTO_CORRECT_ENV,
  VERIFY_AUDIO_TIER_ENV,
  VERIFY_SKIP_EMBEDDED_TIER_ENV,
  VERIFY_AUDIO_MAX_WINDOW_MB_ENV,
  audioMaxWindowBytesFromEnv,
} from './verifyRunner.js'
import type { VerifyOutcome, VerifySubtitleOpts } from './verifySubtitle.js'
import type { SpeechSpan } from './alignDetect.js'

const OUTCOME: VerifyOutcome = {
  verdict: 'aligned',
  offsetMs: null,
  score: 1,
  referenceTier: 'audio',
  detail: 'stub',
  subtitleHash: 'h',
}

/** 一串够选窗覆盖率的对话 span（400s 内每 4s 一句 2s，覆盖 50%、100 条 cue）。 */
function spans(): SpeechSpan[] {
  const out: SpeechSpan[] = []
  for (let t = 10_000; t + 2_000 <= 400_000; t += 4_000) out.push({ startMs: t, endMs: t + 2_000 })
  return out
}

describe('verifyRunner（#16/#17：共享校验执行器 + 缺时长探测写回）', () => {
  let db: ScoutDb
  let repo: SubtitleVerifyRepo

  beforeEach(() => {
    db = openDb(':memory:')
    repo = new SubtitleVerifyRepo(db)
  })

  const seedFile = (p: string, o: { size?: number | null; duration?: number | null } = {}): void => {
    db.prepare(
      `INSERT INTO files (path, dir, filename, size, mtime, updated_at, sub_status, sidecar_langs, duration_sec)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run(
      p,
      p.replace(/\/[^/]+$/, ''),
      p.split('/').pop()!,
      o.size ?? null,
      1000,
      1000,
      'covered',
      '["zh-Hans"]',
      o.duration ?? null,
    )
  }

  const capturedOpts = (): { spy: ReturnType<typeof vi.fn>; opts: VerifySubtitleOpts[] } => {
    const opts: VerifySubtitleOpts[] = []
    const spy = vi.fn(async (_repo, _itemId, _v, _s, _now, o?: VerifySubtitleOpts) => {
      opts.push(o ?? {})
      return OUTCOME
    })
    return { spy, opts }
  }

  const logs: string[] = []
  beforeEach(() => { logs.length = 0 })
  const log = (m: string) => logs.push(m)

  it('envFlag 只认 1/true/on/yes；其余（含 0/off/abc/空）一律 false', () => {
    for (const yes of ['1', 'true', 'TRUE', ' on ', 'Yes']) expect(envFlag(yes)).toBe(true)
    for (const no of [undefined, '', '0', 'off', 'abc', '  ']) expect(envFlag(no)).toBe(false)
  })

  it('verifyPolicyFromEnv 从 env 读策略，且是现读（每次调 getter 重新看 env）', () => {
    const env: NodeJS.ProcessEnv = {}
    const p = verifyPolicyFromEnv(env)
    expect(p.skipEmbeddedTier()).toBe(false)
    expect(p.audioTier()).toBe(false)
    expect(p.audioMaxWindowBytes()).toBeNull()
    env[VERIFY_SKIP_EMBEDDED_TIER_ENV] = '1'
    env[VERIFY_AUDIO_TIER_ENV] = 'true'
    expect(p.skipEmbeddedTier()).toBe(true)
    expect(p.audioTier()).toBe(true)
    env[VERIFY_AUTO_CORRECT_ENV] = '1'
    expect(envFlag(env[VERIFY_AUTO_CORRECT_ENV])).toBe(true)
    env[VERIFY_AUDIO_MAX_WINDOW_MB_ENV] = '256'
    expect(p.audioMaxWindowBytes()).toBe(256 * 1024 * 1024)
  })

  it('audioMaxWindowBytesFromEnv：#24 正数 MB 换算字节；缺省/空/非法/≤0 一律 null（回落默认）', () => {
    expect(audioMaxWindowBytesFromEnv({})).toBeNull()
    expect(audioMaxWindowBytesFromEnv({ [VERIFY_AUDIO_MAX_WINDOW_MB_ENV]: '' })).toBeNull()
    expect(audioMaxWindowBytesFromEnv({ [VERIFY_AUDIO_MAX_WINDOW_MB_ENV]: '  ' })).toBeNull()
    for (const bad of ['abc', '0', '-5', 'NaN', 'Infinity']) {
      expect(audioMaxWindowBytesFromEnv({ [VERIFY_AUDIO_MAX_WINDOW_MB_ENV]: bad }), bad).toBeNull()
    }
    expect(audioMaxWindowBytesFromEnv({ [VERIFY_AUDIO_MAX_WINDOW_MB_ENV]: '64' })).toBe(64 * 1024 * 1024)
    expect(audioMaxWindowBytesFromEnv({ [VERIFY_AUDIO_MAX_WINDOW_MB_ENV]: ' 192.5 ' }))
      .toBe(Math.round(192.5 * 1024 * 1024))
  })

  it('开关关闭：skipEmbeddedTier=false 且不传 findAudioOffset（与旧行为一致）', async () => {
    seedFile('/m/a.mkv', { size: 1024 ** 3, duration: 3000 })
    const { spy, opts } = capturedOpts()
    const run = createVerifyRunner({
      db, repo, log,
      skipEmbeddedTier: () => false,
      audioTier: () => false,
      now: () => 5000,
      verifyRecord: spy as never,
    })
    const r = await run('ep1', '/m/a.mkv', '/m/a.zh-Hans.srt')
    expect(r).toBe(OUTCOME)
    expect(opts[0]!.skipEmbeddedTier).toBe(false)
    expect(opts[0]!.findAudioOffset).toBeUndefined()
    expect(spy).toHaveBeenCalledWith(repo, 'ep1', '/m/a.mkv', '/m/a.zh-Hans.srt', 5000, expect.any(Object))
  })

  it('开关打开：skipEmbeddedTier=true 且 findAudioOffset 带窗口字节预算（重码流被预算跳过，不 spawn ffmpeg）', async () => {
    // #24：默认预算 192MiB。8GB / 2000s ≈ 4.3MB/s × 65s ≈ 260MB > 192MB → 预算跳过
    seedFile('/m/big.mkv', { size: 8 * 1024 ** 3, duration: 2000 })
    const { spy, opts } = capturedOpts()
    const run = createVerifyRunner({
      db, repo, log,
      skipEmbeddedTier: () => true,
      audioTier: () => true,
      now: () => 5000,
      verifyRecord: spy as never,
    })
    await run('ep2', '/m/big.mkv', '/m/big.zh-Hans.srt')
    expect(opts[0]!.skipEmbeddedTier).toBe(true)
    expect(typeof opts[0]!.findAudioOffset).toBe('function')
    const audio = await opts[0]!.findAudioOffset!('/m/big.mkv', spans())
    expect(audio).toBeNull()
    expect(logs.some((l) => l.includes('skipped: window') && l.includes('budget 192MB'))).toBe(true)
  })

  it('#52：预算跳过时 onFailure 收到 audio_budget 与说明原话（detail 透传给 verifySubtitle）', async () => {
    seedFile('/m/big-x.mkv', { size: 8 * 1024 ** 3, duration: 2000 })
    const { spy, opts } = capturedOpts()
    const run = createVerifyRunner({
      db, repo, log,
      skipEmbeddedTier: () => true,
      audioTier: () => true,
      now: () => 5000,
      verifyRecord: spy as never,
    })
    await run('ep-big-x', '/m/big-x.mkv', '/m/big-x.zh-Hans.srt')
    const seen: Array<{ reason: string; detail?: string }> = []
    const audio = await opts[0]!.findAudioOffset!('/m/big-x.mkv', spans(), (reason, detail) => {
      seen.push({ reason, detail })
    })
    expect(audio).toBeNull()
    expect(seen).toHaveLength(1)
    expect(seen[0]!.reason).toBe('audio_budget')
    expect(seen[0]!.detail).toContain('budget 192MB')
  })

  it('#24：VERIFY_AUDIO_MAX_WINDOW_MB=64 覆盖预算 → 136MB 的 4K 条目被跳过（budget 64MB）', async () => {
    seedFile('/m/mid.mkv', { size: 4 * 1024 ** 3, duration: 2000 }) // ≈136MB
    const { spy, opts } = capturedOpts()
    const env: NodeJS.ProcessEnv = {
      [VERIFY_SKIP_EMBEDDED_TIER_ENV]: '1',
      [VERIFY_AUDIO_TIER_ENV]: '1',
      [VERIFY_AUDIO_MAX_WINDOW_MB_ENV]: '64',
    }
    const run = createVerifyRunner({
      db, repo, log,
      ...verifyPolicyFromEnv(env),
      now: () => 5000,
      verifyRecord: spy as never,
    })
    await run('ep3', '/m/mid.mkv', '/m/mid.zh-Hans.srt')
    const audio = await opts[0]!.findAudioOffset!('/m/mid.mkv', spans())
    expect(audio).toBeNull()
    expect(logs.some((l) => l.includes('skipped: window') && l.includes('budget 64MB'))).toBe(true)
  })

  it('#24：默认 192MiB 下 136MB 的 4K 条目不再被预算跳过（走真实音频窗口路径）', async () => {
    seedFile('/m/mid2.mkv', { size: 4 * 1024 ** 3, duration: 2000 }) // ≈136MB ≤ 192MiB
    const { spy, opts } = capturedOpts()
    const run = createVerifyRunner({
      db, repo, log,
      skipEmbeddedTier: () => true,
      audioTier: () => true,
      now: () => 5000,
      verifyRecord: spy as never,
    })
    await run('ep4', '/m/mid2.mkv', '/m/mid2.zh-Hans.srt')
    await opts[0]!.findAudioOffset!('/m/mid2.mkv', spans())
    expect(logs.some((l) => l.includes('skipped: window'))).toBe(false)
  })

  it('缺 duration_sec + 有 size：probe 一次 → 写回 files.duration_sec → 第二次调用不再 probe', async () => {
    seedFile('/m/c.mkv', { size: 2 * 1024 ** 3, duration: null })
    const { spy } = capturedOpts()
    const probe = vi.fn(async () => 3000)
    const run = createVerifyRunner({
      db, repo, log,
      skipEmbeddedTier: () => true,
      audioTier: () => true,
      probeDuration: probe,
      now: () => 7777,
      verifyRecord: spy as never,
    })
    await run('ep3', '/m/c.mkv', '/m/c.zh-Hans.srt')
    expect(probe).toHaveBeenCalledTimes(1)
    const row = db.prepare('SELECT duration_sec, updated_at FROM files WHERE path = ?').get('/m/c.mkv') as { duration_sec: number; updated_at: number }
    expect(row.duration_sec).toBe(3000)
    expect(row.updated_at).toBe(7777)
    expect(logs.some((l) => l.includes('probed duration=3000s'))).toBe(true)

    await run('ep3', '/m/c.mkv', '/m/c.zh-Hans.srt')
    expect(probe).toHaveBeenCalledTimes(1) // 第二次已有 duration → 不再探
  })

  it('已有 duration 不 probe；audioTier 关闭时也不 probe（即使 duration 为空）', async () => {
    seedFile('/m/d.mkv', { size: 2 * 1024 ** 3, duration: 1200 })
    const probe = vi.fn(async () => 999)
    const runOn = createVerifyRunner({
      db, repo, log,
      skipEmbeddedTier: () => true,
      audioTier: () => true,
      probeDuration: probe,
      verifyRecord: capturedOpts().spy as never,
    })
    await runOn('ep4', '/m/d.mkv', '/m/d.zh-Hans.srt')
    expect(probe).not.toHaveBeenCalled()

    seedFile('/m/e.mkv', { size: 2 * 1024 ** 3, duration: null })
    const { spy, opts } = capturedOpts()
    const runOff = createVerifyRunner({
      db, repo, log,
      skipEmbeddedTier: () => false,
      audioTier: () => false,
      probeDuration: probe,
      verifyRecord: spy as never,
    })
    await runOff('ep5', '/m/e.mkv', '/m/e.zh-Hans.srt')
    expect(probe).not.toHaveBeenCalled()
    expect(opts[0]!.findAudioOffset).toBeUndefined()
  })

  it('probe 失败（返回 null）：不写回、按无预算继续、检测照常执行', async () => {
    seedFile('/m/f.mkv', { size: 2 * 1024 ** 3, duration: null })
    const { spy, opts } = capturedOpts()
    const run = createVerifyRunner({
      db, repo, log,
      skipEmbeddedTier: () => true,
      audioTier: () => true,
      probeDuration: async () => null,
      verifyRecord: spy as never,
    })
    await run('ep6', '/m/f.mkv', '/m/f.zh-Hans.srt')
    expect(spy).toHaveBeenCalledTimes(1)
    const row = db.prepare('SELECT duration_sec FROM files WHERE path = ?').get('/m/f.mkv') as { duration_sec: number | null }
    expect(row.duration_sec).toBeNull()
    expect(typeof opts[0]!.findAudioOffset).toBe('function')
    expect(logs.some((l) => l.includes('duration probe unavailable'))).toBe(true)
  })

  it('probe 抛错 / 永久挂起：硬截止后按失败继续（不拖穿检测）', async () => {
    seedFile('/m/g.mkv', { size: 2 * 1024 ** 3, duration: null })
    const { spy } = capturedOpts()
    const run = createVerifyRunner({
      db, repo, log,
      skipEmbeddedTier: () => true,
      audioTier: () => true,
      probeTimeoutMs: 20,
      probeDuration: () => new Promise<number | null>(() => {}),
      verifyRecord: spy as never,
    })
    const started = Date.now()
    await run('ep7', '/m/g.mkv', '/m/g.zh-Hans.srt')
    expect(Date.now() - started).toBeLessThan(1000)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(logs.some((l) => l.includes('duration probe unavailable'))).toBe(true)
    expect(DURATION_PROBE_TIMEOUT_MS).toBe(15_000)

    seedFile('/m/h.mkv', { size: 2 * 1024 ** 3, duration: null })
    const { spy: spy2 } = capturedOpts()
    const run2 = createVerifyRunner({
      db, repo, log,
      skipEmbeddedTier: () => true,
      audioTier: () => true,
      probeDuration: async () => { throw new Error('ffprobe exploded') },
      verifyRecord: spy2 as never,
    })
    await run2('ep8', '/m/h.mkv', '/m/h.zh-Hans.srt')
    expect(spy2).toHaveBeenCalledTimes(1)
  })

  it('v49：runOpts.force 只在本轮显式 force 时进入 VerifySubtitleOpts（其它情况 opts 无 force 键）', async () => {
    const { spy, opts } = capturedOpts()
    const run = createVerifyRunner({
      db, repo, log,
      skipEmbeddedTier: () => true,
      audioTier: () => false,
      verifyRecord: spy as never,
    })
    await run('ep9', '/m/i.mkv', '/m/i.zh-Hans.srt')
    await run('ep9', '/m/i.mkv', '/m/i.zh-Hans.srt', { force: true })
    await run('ep9', '/m/i.mkv', '/m/i.zh-Hans.srt', { force: false })
    expect(spy).toHaveBeenCalledTimes(3)
    expect('force' in opts[0]!).toBe(false)
    expect(opts[1]!.force).toBe(true)
    expect('force' in opts[2]!).toBe(false)
  })
})
