import { describe, it, expect, beforeEach, vi } from 'vitest'
import { openDb, type ScoutDb } from '../v2/db.js'
import { LibraryRepo } from '../v2/libraryRepo.js'
import { SubtitleVerifyRepo } from '../v2/subtitleVerifyRepo.js'
import {
  selectVerifyCandidates,
  selectVerifyCandidatesFromFiles,
  shouldRunVerifySweep,
  VERIFY_RECHECK_UNVERIFIABLE_MS,
  VERIFY_AUDIO_BUDGET_META_KEY,
  reopenBudgetTerminalIfChanged,
  pruneOrphanVerifyRows,
  runVerifySweep,
  VERIFY_SWEEP_MAX_ITEMS,
  VERIFY_SWEEP_BUDGET_MS,
  VERIFY_SWEEP_ITEM_TIMEOUT_MS,
  VERIFY_SWEEP_EVERY_MS,
  type VerifyCandidate,
  type VerifySweepDeps,
} from './verifySweep.js'
import { EMBEDDED_TOTAL_BUDGET_MS } from './referenceSource.js'
import type { VerifyOutcome } from './verifySubtitle.js'
import type { SubStatus } from '../v2/libraryRepo.js'

function outcome(over: Partial<VerifyOutcome> = {}): VerifyOutcome {
  return {
    verdict: 'aligned',
    offsetMs: null,
    score: 0.9,
    referenceTier: 'embedded',
    detail: 'test',
    subtitleHash: 'h',
    ...over,
  }
}

describe('verifySweep', () => {
  let db: ScoutDb
  let lib: LibraryRepo
  let repo: SubtitleVerifyRepo
  const logs: string[] = []

  beforeEach(() => {
    db = openDb(':memory:')
    lib = new LibraryRepo(db)
    repo = new SubtitleVerifyRepo(db)
    logs.length = 0
    // episodes.series_id 有 FK 约束，先立父行
    lib.upsertSeries({ id: 's1', name: 'Show' })
  })

  /** 种一集：episodes 行 + （可选）一条主文件外挂字幕行。 */
  const seedEpisode = (
    id: string,
    subStatus: SubStatus,
    opts: { subtitlePath?: string | null; replicaSubtitlePath?: string } = {},
  ): void => {
    lib.upsertEpisode({
      id, seriesId: 's1', season: 1, episode: Number(id.replace(/\D/g, '')) || 1,
      name: id, path: `/media/${id}.mkv`, subStatus,
    })
    const subPath = opts.subtitlePath === undefined ? `/media/${id}.zh-Hans.srt` : opts.subtitlePath
    if (subPath !== null) lib.recordAdoptedSidecar(id, subPath, 'zh-Hans', 1000)
    // file_path 非 NULL = 副本文件的字幕（addReplicaSubtitle 语义），不该被选成候选
    if (opts.replicaSubtitlePath) {
      lib.addReplicaSubtitle(id, `/media/${id}.replica.mkv`, opts.replicaSubtitlePath, 'zh-Hans', 'preexisting', 1000)
    }
  }

  const seedMovie = (id: string, subStatus: SubStatus, withSub = true): void => {
    lib.upsertMovie({ id, name: id, path: `/media/${id}.mkv`, subStatus })
    if (withSub) lib.recordAdoptedSidecar(id, `/media/${id}.zh-Hans.srt`, 'zh-Hans', 1000)
  }

  const makeDeps = (over: Partial<VerifySweepDeps> = {}): VerifySweepDeps => ({
    db,
    repo,
    verify: vi.fn(async () => outcome()),
    log: (m) => logs.push(m),
    now: () => 1_000_000,
    ...over,
  })

  // ---- 候选选取 ----

  // 生产实测（2026-07-30）：The Conjuring 挂 4 份字幕，2 份在云盘、1 份与视频同目录。
  // 原排序按路径字典序，'/media/aliyun' < '/media/movies'，于是每轮都挑中云盘那份——
  // 而云盘既抽不了内嵌轨（>120s 超时）也没有同目录同伴，白判一次 unverifiable，
  // 明明另一份就在视频旁边、能验。282 个 covered 里有 10 个挂多份字幕。
  describe('selectVerifyCandidates：优先选与视频同目录的字幕', () => {
    const insSub = (itemId: string, path: string) => db.prepare(
      `INSERT INTO subtitles (item_id, path, language, source, created_at) VALUES (?,?,?,?,?)`,
    ).run(itemId, path, 'zh-Hans', 'scout-download', 1)

    it('云盘那份排序更靠前，但仍选与视频同目录的那份', () => {
      db.prepare(`INSERT INTO movies (id, name, path, sub_status, updated_at) VALUES (?,?,?,?,?)`)
        .run('mvC', 'Conjuring', '/media/movies/The Conjuring/x.mkv', 'covered', 1)
      insSub('mvC', '/media/aliyun/Movie/zhaohun/a.chi.ass')       // 字典序在前
      insSub('mvC', '/media/aliyun/Movie/zhaohun/a.zh-Hans.ass')
      insSub('mvC', '/media/movies/The Conjuring/x.zh-Hant.srt')   // 与视频同目录
      const picked = selectVerifyCandidates(db, 20).filter((c) => c.itemId === 'mvC')
      expect(picked).toHaveLength(1)
      expect(picked[0]!.subtitlePath).toBe('/media/movies/The Conjuring/x.zh-Hant.srt')
    })

    it('全都不在视频目录时仍选一份（不凭空丢候选）', () => {
      db.prepare(`INSERT INTO movies (id, name, path, sub_status, updated_at) VALUES (?,?,?,?,?)`)
        .run('mvD', 'D', '/media/movies/D/d.mkv', 'covered', 1)
      insSub('mvD', '/media/aliyun/x/d.zh-Hans.ass')
      const picked = selectVerifyCandidates(db, 20).filter((c) => c.itemId === 'mvD')
      expect(picked).toHaveLength(1)
      expect(picked[0]!.subtitlePath).toBe('/media/aliyun/x/d.zh-Hans.ass')
    })

    it('同目录内有多份（简繁）时按字典序稳定选同一份（跨 pass 不漂移）', () => {
      db.prepare(`INSERT INTO movies (id, name, path, sub_status, updated_at) VALUES (?,?,?,?,?)`)
        .run('mvE', 'E', '/media/movies/E/e.mkv', 'covered', 1)
      insSub('mvE', '/media/movies/E/e.zh-Hant.srt')
      insSub('mvE', '/media/movies/E/e.zh-Hans.srt')
      const a = selectVerifyCandidates(db, 20).filter((c) => c.itemId === 'mvE')[0]!.subtitlePath
      const b = selectVerifyCandidates(db, 20).filter((c) => c.itemId === 'mvE')[0]!.subtitlePath
      expect(a).toBe(b)
      expect(a).toBe('/media/movies/E/e.zh-Hans.srt')
    })
  })

  describe('selectVerifyCandidates：状态白名单', () => {
    it('选中 covered 条目，带上片源路径与字幕路径', () => {
      seedEpisode('ep1', 'covered')
      expect(selectVerifyCandidates(db, 10)).toEqual([
        { itemId: 'ep1', videoPath: '/media/ep1.mkv', subtitlePath: '/media/ep1.zh-Hans.srt' },
      ])
    })

    it('movies 与 episodes 同一个 item_id 空间，两半都选', () => {
      seedEpisode('ep1', 'covered')
      seedMovie('mv1', 'covered')
      expect(selectVerifyCandidates(db, 10).map((c) => c.itemId).sort()).toEqual(['ep1', 'mv1'])
    })

    // 铁律级回归锁：embedded 是内嵌中字，没有外挂文件可检也可改——选进来只会产生一个
    // 点不动的红芯片。这个断言在"候选选取误包含 embedded"的变异下必红。
    it('排除 embedded（内嵌中字无外挂文件可校验/校正）', () => {
      seedEpisode('ep1', 'embedded')
      expect(selectVerifyCandidates(db, 10)).toEqual([])
    })

    it('排除 missing / unavailable / ignored / hardsub-assumed（无字幕文件可检）', () => {
      seedEpisode('ep-missing', 'missing')
      seedEpisode('ep-unavail', 'unavailable')
      seedEpisode('ep-ignored', 'ignored')
      seedEpisode('ep-hardsub', 'hardsub-assumed')
      expect(selectVerifyCandidates(db, 10)).toEqual([])
    })

    it('covered 但没有任何字幕行 → 不是候选（拿不到待检文件路径）', () => {
      seedEpisode('ep1', 'covered', { subtitlePath: null })
      expect(selectVerifyCandidates(db, 10)).toEqual([])
    })

    it('只有副本字幕（file_path 非 NULL）→ 不是候选（subtitle_verify 一行一集，副本会抢同一行）', () => {
      seedEpisode('ep1', 'covered', { subtitlePath: null, replicaSubtitlePath: '/media/ep1.replica.zh-Hans.srt' })
      expect(selectVerifyCandidates(db, 10)).toEqual([])
    })
  })

  describe('selectVerifyCandidates：已检过的不重复选', () => {
    it('subtitle_verify 已有行 → 不是候选', () => {
      seedEpisode('ep1', 'covered')
      repo.upsertVerifyResult({
        itemId: 'ep1', verdict: 'aligned',
        subtitlePath: '/media/ep1.zh-Hans.srt', subtitleHash: 'h', checkedAt: 1,
      })
      expect(selectVerifyCandidates(db, 10)).toEqual([])
    })

    it('别的条目有行不影响本条目（LEFT JOIN 按 item_id 对齐，不是全表存在性）', () => {
      seedEpisode('ep1', 'covered')
      seedEpisode('ep2', 'covered')
      repo.upsertVerifyResult({
        itemId: 'ep1', verdict: 'shifted', offsetMs: 2000,
        subtitlePath: '/media/ep1.zh-Hans.srt', subtitleHash: 'h', checkedAt: 1,
      })
      expect(selectVerifyCandidates(db, 10).map((c) => c.itemId)).toEqual(['ep2'])
    })
  })

  // ── v2 候选查询（2026-10-26，rounds.md S-6/S-7）─────────────────────────────
  // 生产实测：旧查询 JOIN 的 episodes/movies/subtitles 三张表各 0 行，选候选恒为 0 条，
  // 整套时间轴校验从未跑过一次。这一个读 `files`，288 个 covered 才是真候选池。
  describe('selectVerifyCandidatesFromFiles（v2：读 files）', () => {
    const seedFile = (p: string, subStatus: string | null, sidecarLangs: string | null): number => {
      const r = db
        .prepare(`INSERT INTO files (path, dir, filename, size, mtime, updated_at, sub_status, sidecar_langs) VALUES (?,?,?,?,?,?,?,?)`)
        .run(p, p.replace(/\/[^/]+$/, ''), p.split('/').pop()!, 1000, 1000, 1000, subStatus, sidecarLangs)
      return Number(r.lastInsertRowid)
    }
    const resolveSidecar = (videoPath: string, langs: string | null): string | null =>
      langs && langs !== '[]' && langs !== '' ? videoPath.replace(/\.[^.]+$/, '') + '.zh-Hans.srt' : null

    it('旧表全空也能从 files 选出候选（这正是生产里恒为 0 的那条路）', () => {
      seedFile('/m/a.mkv', 'covered', '["zh-Hans"]')
      seedFile('/m/b.mkv', 'covered', '["zh-Hans"]')
      // 旧查询在这份库上返回 0 条 —— 与本轮生产实测一致
      expect(selectVerifyCandidates(db, 10)).toEqual([])
      const got = selectVerifyCandidatesFromFiles(db, 10, resolveSidecar)
      expect(got.map((c) => c.videoPath).sort()).toEqual(['/m/a.mkv', '/m/b.mkv'])
      expect(got[0]!.subtitlePath).toMatch(/\.zh-Hans\.srt$/)
    })

    it('#4：新装字幕优先——按 covered_at 倒序（NULL 排最后，同刻按 id）', () => {
      const oldId = seedFile('/m/old.mkv', 'covered', '["zh-Hans"]')
      db.prepare('UPDATE files SET covered_at = ? WHERE id = ?').run(1000, oldId)
      const midId = seedFile('/m/mid.mkv', 'covered', '["zh-Hans"]')
      db.prepare('UPDATE files SET covered_at = ? WHERE id = ?').run(5000, midId)
      const newId = seedFile('/m/new.mkv', 'covered', '["zh-Hans"]')
      db.prepare('UPDATE files SET covered_at = ? WHERE id = ?').run(9000, newId)
      const nullA = seedFile('/m/n1.mkv', 'covered', '["zh-Hans"]')
      const nullB = seedFile('/m/n2.mkv', 'covered', '["zh-Hans"]')
      expect(nullA).toBeLessThan(nullB)
      const got = selectVerifyCandidatesFromFiles(db, 10, resolveSidecar)
      expect(got.map((c) => c.videoPath)).toEqual(['/m/new.mkv', '/m/mid.mkv', '/m/old.mkv', '/m/n1.mkv', '/m/n2.mkv'])
    })

    it('只选 covered：unsolvable / NULL 不选', () => {
      seedFile('/m/ok.mkv', 'covered', '["zh-Hans"]')
      seedFile('/m/no.mkv', 'unsolvable', '["zh-Hans"]')
      seedFile('/m/nul.mkv', null, '["zh-Hans"]')
      const got = selectVerifyCandidatesFromFiles(db, 10, resolveSidecar)
      expect(got.map((c) => c.videoPath)).toEqual(['/m/ok.mkv'])
    })

    it('没有可解析的外挂字幕 → 跳过，且不占批次额度（不该像"已检过"那样被永久排除）', () => {
      seedFile('/m/skip.mkv', 'covered', '[]')
      seedFile('/m/real.mkv', 'covered', '["zh-Hans"]')
      const got = selectVerifyCandidatesFromFiles(db, 1, resolveSidecar)
      expect(got).toHaveLength(1)
      expect(got[0]!.videoPath).toBe('/m/real.mkv')
    })

    it('subtitle_verify 已有结论的条目不再选（稳态成本压到近零）', () => {
      const id = seedFile('/m/done.mkv', 'covered', '["zh-Hans"]')
      db.prepare(`INSERT INTO subtitle_verify (item_id, verdict, score, reference_tier, subtitle_path, subtitle_hash, checked_at, detail) VALUES (?,?,?,?,?,?,?,?)`)
        .run(String(id), 'aligned', 0.9, 'embedded', '/m/done.zh-Hans.srt', 'h', 1000, 'seeded')
      expect(selectVerifyCandidatesFromFiles(db, 10, resolveSidecar)).toEqual([])
    })

    // ── S-9：`unverifiable` 不许被永久排除 ────────────────────────────────────
    // 它只表示"当时找不到参考源"，不含任何同步信息；而候选查询原来 `LEFT JOIN … IS NULL`
    // 会把有行的条目一律排除 ⇒ 第一轮把一批文件写成 unverifiable 后就永不再检，
    // 界面显示"检查过、没问题"——比没检查更坏。
    const seedVerify = (id: number, verdict: string, checkedAt: number, opts: { reason?: string | null; recheckAt?: number | null } = {}): void => {
      // #52：unverifiable 候选由 recheck_at 决定（NULL=终态）；缺省给种子行按 7 天冷却排期。
      const recheckAt = verdict === 'unverifiable'
        ? (opts.recheckAt === undefined ? checkedAt + VERIFY_RECHECK_UNVERIFIABLE_MS : opts.recheckAt)
        : null
      db.prepare(`INSERT INTO subtitle_verify (item_id, verdict, score, reference_tier, subtitle_path, subtitle_hash, checked_at, detail, reason, recheck_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(String(id), verdict, 0.5, 'sibling', '/m/x.zh-Hans.srt', 'h', checkedAt, 'seeded', opts.reason ?? null, recheckAt)
    }
    const NOW = 1_000_000_000_000

    it('S-9：unverifiable 过冷却窗 → 重新成为候选', () => {
      const id = seedFile('/m/u1.mkv', 'covered', '["zh-Hans"]')
      seedVerify(id, 'unverifiable', NOW - VERIFY_RECHECK_UNVERIFIABLE_MS - 1)
      const got = selectVerifyCandidatesFromFiles(db, 10, resolveSidecar, NOW)
      expect(got.map((c) => c.videoPath)).toEqual(['/m/u1.mkv'])
    })

    it('S-9：unverifiable 在冷却窗内 → 不选（避免每周多次烧 90s）', () => {
      const id = seedFile('/m/u2.mkv', 'covered', '["zh-Hans"]')
      seedVerify(id, 'unverifiable', NOW - 1000)
      expect(selectVerifyCandidatesFromFiles(db, 10, resolveSidecar, NOW)).toEqual([])
    })

    it('S-9：aligned / shifted 即使很旧也**不**复活（它们是有信息的结论）', () => {
      const a = seedFile('/m/a.mkv', 'covered', '["zh-Hans"]')
      const s = seedFile('/m/s.mkv', 'covered', '["zh-Hans"]')
      const old = NOW - VERIFY_RECHECK_UNVERIFIABLE_MS * 10
      seedVerify(a, 'aligned', old)
      seedVerify(s, 'shifted', old)
      expect(selectVerifyCandidatesFromFiles(db, 10, resolveSidecar, NOW)).toEqual([])
    })

    // ── #52：终态（recheck_at 为空）不再被巡检选中 ────────────────────────────
    it('#52：终态 unverifiable（recheck_at 为空，如 audio_budget）即使很旧也不选', () => {
      const id = seedFile('/m/t1.mkv', 'covered', '["zh-Hans"]')
      seedVerify(id, 'unverifiable', NOW - VERIFY_RECHECK_UNVERIFIABLE_MS * 10, { reason: 'audio_budget', recheckAt: null })
      expect(selectVerifyCandidatesFromFiles(db, 10, resolveSidecar, NOW)).toEqual([])
    })

    it('#52：未到期（recheck_at > now）不选，到期（<= now）选中', () => {
      const notDue = seedFile('/m/t2.mkv', 'covered', '["zh-Hans"]')
      const due = seedFile('/m/t3.mkv', 'covered', '["zh-Hans"]')
      seedVerify(notDue, 'unverifiable', NOW - 1000, { reason: 'no_reference', recheckAt: NOW + 1000 })
      seedVerify(due, 'unverifiable', NOW - VERIFY_RECHECK_UNVERIFIABLE_MS - 1, { reason: 'no_reference', recheckAt: NOW - 1 })
      const got = selectVerifyCandidatesFromFiles(db, 10, resolveSidecar, NOW)
      expect(got.map((c) => c.videoPath)).toEqual(['/m/t3.mkv'])
    })

    // ── v49：旧 shifted 自动校正补课候选（只在 repairStaleShifted=true 时生效）────────
    const seedShifted = (id: number, tier: string | null, opts: { attemptedAt?: number | null } = {}): void => {
      db.prepare(`INSERT INTO subtitle_verify (item_id, verdict, offset_ms, score, reference_tier, subtitle_path, subtitle_hash, checked_at, detail, auto_correct_attempted_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(String(id), 'shifted', -2900, 0.66, tier, '/m/x.zh-Hans.srt', 'h', 1000, 'seeded', opts.attemptedAt ?? null)
    }

    it('v49：默认（不传 repairStaleShifted）旧 shifted 不选——自动校正关着时行为不变', () => {
      const id = seedFile('/m/st0.mkv', 'covered', '["zh-Hans"]')
      seedShifted(id, 'audio')
      expect(selectVerifyCandidatesFromFiles(db, 10, resolveSidecar, NOW)).toEqual([])
    })

    it('v49：repairStaleShifted=true → 未评估过的 audio 档 shifted 入选并带 force: true', () => {
      const id = seedFile('/m/st1.mkv', 'covered', '["zh-Hans"]')
      seedShifted(id, 'audio')
      const got = selectVerifyCandidatesFromFiles(db, 10, resolveSidecar, NOW, { repairStaleShifted: true })
      expect(got).toHaveLength(1)
      expect(got[0]).toMatchObject({ itemId: String(id), videoPath: '/m/st1.mkv', force: true })
    })

    it('v49：sibling/embedded 档 shifted、已评估过的 shifted、aligned 都不进补课候选', () => {
      const sib = seedFile('/m/st2.mkv', 'covered', '["zh-Hans"]')
      const emb = seedFile('/m/st3.mkv', 'covered', '["zh-Hans"]')
      const done = seedFile('/m/st4.mkv', 'covered', '["zh-Hans"]')
      const al = seedFile('/m/st5.mkv', 'covered', '["zh-Hans"]')
      seedShifted(sib, 'sibling')
      seedShifted(emb, 'embedded')
      seedShifted(done, 'audio', { attemptedAt: 123 })
      db.prepare(`INSERT INTO subtitle_verify (item_id, verdict, score, reference_tier, subtitle_path, subtitle_hash, checked_at, detail) VALUES (?,?,?,?,?,?,?,?)`)
        .run(String(al), 'aligned', 0.9, 'audio', '/m/x.zh-Hans.srt', 'h', 1000, 'seeded')
      expect(selectVerifyCandidatesFromFiles(db, 10, resolveSidecar, NOW, { repairStaleShifted: true })).toEqual([])
    })

    it('v49：普通候选（无结论）不带 force；补课候选与普通候选可同时选出', () => {
      const old = seedFile('/m/st6.mkv', 'covered', '["zh-Hans"]')
      seedShifted(old, 'audio')
      seedFile('/m/new1.mkv', 'covered', '["zh-Hans"]')
      const got = selectVerifyCandidatesFromFiles(db, 10, resolveSidecar, NOW, { repairStaleShifted: true })
      const byPath = Object.fromEntries(got.map((c) => [c.videoPath, c]))
      expect(byPath['/m/st6.mkv']?.force).toBe(true)
      expect(byPath['/m/new1.mkv']).toBeDefined()
      expect('force' in byPath['/m/new1.mkv']!).toBe(false)
    })

    it('批次上限与 limit<=0 同旧口径', () => {
      for (let i = 0; i < 5; i++) seedFile(`/m/f${i}.mkv`, 'covered', '["zh-Hans"]')
      expect(selectVerifyCandidatesFromFiles(db, 3, resolveSidecar)).toHaveLength(3)
      expect(selectVerifyCandidatesFromFiles(db, 0, resolveSidecar)).toEqual([])
      expect(selectVerifyCandidatesFromFiles(db, -1, resolveSidecar)).toEqual([])
    })

    it('resolveSidecar 抛错 → 该条跳过，不炸整批', () => {
      seedFile('/m/boom.mkv', 'covered', '["zh-Hans"]')
      seedFile('/m/fine.mkv', 'covered', '["zh-Hans"]')
      const got = selectVerifyCandidatesFromFiles(db, 10, (v, l) => {
        if (v.includes('boom')) throw new Error('fuse hang')
        return resolveSidecar(v, l)
      })
      expect(got.map((c) => c.videoPath)).toEqual(['/m/fine.mkv'])
    })

    it('runVerifySweep：注入 resolveSidecar 才走 v2 查询（不注入保持旧行为）', async () => {
      seedFile('/m/x.mkv', 'covered', '["zh-Hans"]')
      const verify = vi.fn(async () => outcome())
      // 不注入 → 旧查询 → 0 候选 → verify 零调用
      const r1 = await runVerifySweep(makeDeps({ verify }))
      expect(verify).not.toHaveBeenCalled()
      expect(r1.checked).toBe(0)
      // 注入 → v2 查询 → 真跑一条
      const r2 = await runVerifySweep(makeDeps({ verify, resolveSidecar }))
      expect(verify).toHaveBeenCalledTimes(1)
      expect(r2.checked).toBe(1)
    })
  })

  // ── S-8：维护拍的调度判据（纯函数，daemon 与测试共用）────────────────────────
  describe('shouldRunVerifySweep（S-8 调度判据）', () => {
    const base = { enabled: true, inFlight: false, lastAt: 0, now: 1_000_000 }

    it('默认关闭：enabled=false 一次都不跑', () => {
      expect(shouldRunVerifySweep({ ...base, enabled: false })).toBe(false)
    })

    it('已在跑：不叠加（runVerifySweep 串行 spawn ffmpeg，叠加 = 抢 IO）', () => {
      expect(shouldRunVerifySweep({ ...base, inFlight: true })).toBe(false)
    })

    it('冷启动（lastAt=0）立即跑一次，不用等满 1h', () => {
      expect(shouldRunVerifySweep(base)).toBe(true)
    })

    it('未到时间门不跑；到点才跑', () => {
      const lastAt = base.now - (VERIFY_SWEEP_EVERY_MS - 1000)
      expect(shouldRunVerifySweep({ ...base, lastAt })).toBe(false)
      expect(shouldRunVerifySweep({ ...base, lastAt: base.now - VERIFY_SWEEP_EVERY_MS })).toBe(true)
    })

    it('everyMs 可注入（不为测试等真实 1h）', () => {
      expect(shouldRunVerifySweep({ ...base, lastAt: base.now - 500, everyMs: 1000 })).toBe(false)
      expect(shouldRunVerifySweep({ ...base, lastAt: base.now - 500, everyMs: 100 })).toBe(true)
    })
  })

  describe('selectVerifyCandidates：批次上限', () => {
    it('尊重 limit，不返回超额条目', () => {
      for (let i = 1; i <= 12; i++) seedEpisode(`ep${i}`, 'covered')
      expect(selectVerifyCandidates(db, 5)).toHaveLength(5)
    })

    it('limit<=0 → 空数组，且不查库', () => {
      seedEpisode('ep1', 'covered')
      expect(selectVerifyCandidates(db, 0)).toEqual([])
      expect(selectVerifyCandidates(db, -1)).toEqual([])
    })

    // 一条目多份字幕（简繁两份）时上限按**条目数**算，不按 SQL 行数——否则 SQL LIMIT 5
    // 在多份字幕的库上只对应 3 个条目，批次上限低于设定值。
    it('一条目挂多份字幕时只取一份，且上限按条目数计', () => {
      for (let i = 1; i <= 3; i++) {
        seedEpisode(`ep${i}`, 'covered')
        lib.recordAdoptedSidecar(`ep${i}`, `/media/ep${i}.zh-Hant.srt`, 'zh-Hant', 1000)
      }
      const got = selectVerifyCandidates(db, 3)
      expect(got).toHaveLength(3)
      expect(got.map((c) => c.itemId)).toEqual(['ep1', 'ep2', 'ep3'])
    })

    it('同一条目跨轮次恒选中同一个字幕文件（否则 needsRecheck 每轮都判"换了文件"，永不收敛）', () => {
      seedEpisode('ep1', 'covered')
      lib.recordAdoptedSidecar('ep1', '/media/ep1.zh-Hant.srt', 'zh-Hant', 1000)
      lib.recordAdoptedSidecar('ep1', '/media/ep1.en.srt', 'en', 1000)
      const first = selectVerifyCandidates(db, 10)
      const second = selectVerifyCandidates(db, 10)
      expect(first).toEqual(second)
      expect(first).toHaveLength(1)
    })
  })

  // ---- 扫描执行 ----

  describe('runVerifySweep：预算上限', () => {
    it('默认条数上限 = VERIFY_SWEEP_MAX_ITEMS，绝不扫全库', async () => {
      for (let i = 1; i <= 30; i++) seedEpisode(`ep${i}`, 'covered')
      const verify = vi.fn(async () => outcome())
      const res = await runVerifySweep(makeDeps({ verify }))
      expect(verify).toHaveBeenCalledTimes(VERIFY_SWEEP_MAX_ITEMS)
      expect(res.checked).toBe(VERIFY_SWEEP_MAX_ITEMS)
    })

    it('maxItems 可注入并被尊重', async () => {
      for (let i = 1; i <= 10; i++) seedEpisode(`ep${i}`, 'covered')
      const verify = vi.fn(async () => outcome())
      await runVerifySweep(makeDeps({ verify, maxItems: 2 }))
      expect(verify).toHaveBeenCalledTimes(2)
    })

    it('墙钟预算耗尽后不再开新条目，剩余留给下一轮', async () => {
      for (let i = 1; i <= 5; i++) seedEpisode(`ep${i}`, 'covered')
      // 假时钟：每次 now() 前进 40s —— 第一条无条件开工，之后累计越过 60s 预算
      let t = 0
      const verify = vi.fn(async () => outcome())
      const res = await runVerifySweep(makeDeps({
        verify, budgetMs: 60_000, now: () => { t += 40_000; return t },
      }))
      expect(verify).toHaveBeenCalledTimes(1)
      expect(res.budgetSkipped).toBe(4)
      expect(logs.some((l) => l.includes('墙钟预算'))).toBe(true)
    })

    it('第一条无条件开工（预算防多条累加，不防单条慢——否则慢盘上本分支永不铺量）', async () => {
      seedEpisode('ep1', 'covered')
      const verify = vi.fn(async () => outcome())
      // now() 恒返回一个已远超预算的值：elapsed 在 index 0 时仍为 0
      const res = await runVerifySweep(makeDeps({ verify, budgetMs: 1, now: () => 9_999_999 }))
      expect(verify).toHaveBeenCalledTimes(1)
      expect(res.checked).toBe(1)
    })

    it('无候选时零调用、零日志', async () => {
      const verify = vi.fn(async () => outcome())
      const res = await runVerifySweep(makeDeps({ verify }))
      expect(verify).not.toHaveBeenCalled()
      expect(res).toEqual({ checked: 0, skipped: 0, failed: 0, budgetSkipped: 0 })
      expect(logs).toEqual([])
    })
  })

  describe('runVerifySweep：串行（绝不并行 spawn ffmpeg 抢 IO）', () => {
    it('同一时刻最多一条在跑', async () => {
      for (let i = 1; i <= 4; i++) seedEpisode(`ep${i}`, 'covered')
      let inflight = 0
      let maxInflight = 0
      const verify = vi.fn(async () => {
        inflight++
        maxInflight = Math.max(maxInflight, inflight)
        await new Promise((r) => setTimeout(r, 1))
        inflight--
        return outcome()
      })
      await runVerifySweep(makeDeps({ verify }))
      expect(verify).toHaveBeenCalledTimes(4)
      expect(maxInflight).toBe(1)
    })
  })

  describe('runVerifySweep：失败不阻塞', () => {
    it('单条抛错被隔离，后续条目照常处理，函数本身不抛', async () => {
      for (let i = 1; i <= 3; i++) seedEpisode(`ep${i}`, 'covered')
      const verify = vi.fn(async (c: VerifyCandidate) => {
        if (c.itemId === 'ep2') throw new Error('ffmpeg 挂了')
        return outcome()
      })
      const res = await runVerifySweep(makeDeps({ verify }))
      expect(verify).toHaveBeenCalledTimes(3)
      expect(res).toEqual({ checked: 2, skipped: 0, failed: 1, budgetSkipped: 0 })
      expect(logs.some((l) => l.includes('ep2') && l.includes('ffmpeg 挂了'))).toBe(true)
    })

    it('全部失败也不抛（daemon 的既有纪律：一条坏字幕不能炸后台循环）', async () => {
      for (let i = 1; i <= 3; i++) seedEpisode(`ep${i}`, 'covered')
      const verify = vi.fn(async () => { throw new Error('boom') })
      // G-17 后：连续 3 条失败且零成功 ⇒ 判定媒体链路不可用、中止本轮（仍不抛）。
      // 实测依据（2026-12-10 20:01:39.079~.085Z）：13 条失败全在 6 毫秒内 —— 同一次挂载抖动。
      await expect(runVerifySweep(makeDeps({ verify }))).resolves.toEqual({
        checked: 0, skipped: 0, failed: 3, budgetSkipped: 0, abortedByMediaChain: true,
      })
    })

    it('🔴 G-24：遇到 ENOTCONN 立即中止 —— **即便本轮已经成功过几条**', async () => {
      // 生产实测（06:18）`检查 2 / 失败 18`（90%）：中途偶然成功一条就让 G-17 的
      // "连续 3 条且零成功"失效，整轮窗口仍被烧在已断开的挂载上。
      for (let i = 1; i <= 6; i++) seedEpisode(`ep${i}`, 'covered')
      let n = 0
      const verify = vi.fn(async () => {
        n++
        if (n === 1) return { verdict: 'aligned' as const, offsetMs: null, score: 1, referenceTier: 'sibling', detail: 'x', subtitleHash: 'h' }
        throw new Error('our subtitle unreadable [ENOTCONN] (retryable): /x')
      })
      const r = await runVerifySweep(makeDeps({ verify }))
      expect(r.abortedByMediaChain).toBe(true)
      expect(r.checked).toBe(1)
      expect(verify).toHaveBeenCalledTimes(2)   // 第 1 条成功、第 2 条 ENOTCONN 后立刻停
    })

    it('🔴 G-17：连续失败但中途成功过一条 ⇒ **不中止**（那是坏字幕，不是链路问题）', async () => {
      for (let i = 1; i <= 5; i++) seedEpisode(`ep${i}`, 'covered')
      let n = 0
      // 前两条失败，第三条成功，之后继续：不应触发中止
      const verify = vi.fn(async () => {
        n++
        if (n <= 2) throw new Error('boom')
        return { verdict: 'aligned' as const, offsetMs: null, score: 1, referenceTier: 'sibling', detail: 'x', subtitleHash: 'h' }
      })
      const r = await runVerifySweep(makeDeps({ verify }))
      expect(r.abortedByMediaChain).toBeUndefined()
      expect(r.checked).toBeGreaterThan(0)
    })

    it('单条超时被计为失败并继续（且不落库——不知道结论时写假结论会让它永不重试）', async () => {
      seedEpisode('ep1', 'covered')
      seedEpisode('ep2', 'covered')
      const verify = vi.fn(async (c: VerifyCandidate) =>
        c.itemId === 'ep1' ? new Promise<VerifyOutcome>(() => {}) : outcome())
      const res = await runVerifySweep(makeDeps({ verify, itemTimeoutMs: 5 }))
      expect(res.failed).toBe(1)
      expect(res.checked).toBe(1)
      expect(repo.getVerifyResult('ep1')).toBeNull()
    })
  })

  describe('runVerifySweep：跳过判据来自 verifyAndRecord', () => {
    it('verify 返回 null（哈希未变）计入 skipped 而非 checked', async () => {
      seedEpisode('ep1', 'covered')
      seedEpisode('ep2', 'covered')
      const verify = vi.fn(async (c: VerifyCandidate) => (c.itemId === 'ep1' ? null : outcome()))
      const res = await runVerifySweep(makeDeps({ verify }))
      expect(res).toEqual({ checked: 1, skipped: 1, failed: 0, budgetSkipped: 0 })
    })
  })

  describe('spec 铁律③：巡检只检测，绝不校正', () => {
    // 回归锁：本模块的依赖面里**不存在**任何平移/撤销能力。若有人给 VerifySweepDeps 加了
    // shift/correct 之类的注入口并在 runVerifySweep 里调它，这个断言会当场变红。
    it('VerifySweepDeps 不含任何写字幕文件的能力（依赖面锁）', () => {
      const deps = makeDeps()
      expect(Object.keys(deps).sort()).toEqual(['db', 'log', 'now', 'repo', 'verify'])
    })

    it('shifted 结论只落库、不触发任何后续动作（红芯片亮起等用户点）', async () => {
      seedEpisode('ep1', 'covered')
      const verify = vi.fn(async () => outcome({ verdict: 'shifted', offsetMs: 2000 }))
      const res = await runVerifySweep(makeDeps({ verify }))
      // verify 恰好被调用一次——发现偏移后没有第二次调用（没有"顺手校正再重检"）
      expect(verify).toHaveBeenCalledTimes(1)
      expect(res.checked).toBe(1)
    })

    it('本模块源码不引用 shiftTiming（静态锁：巡检绝不改写用户文件）', async () => {
      const { readFileSync } = await import('node:fs')
      const src = readFileSync(new URL('./verifySweep.ts', import.meta.url), 'utf8')
      // 注释里可以谈论它（文件头就解释了为什么不能有）；import 语句里绝不能出现。
      const imports = src.split('\n').filter((l) => /^\s*import\b/.test(l)).join('\n')
      expect(imports).not.toMatch(/shiftTiming/)
    })
  })

  describe('常量的相互约束', () => {
    // 单条目超时必须严格大于 referenceSource 的 ①层总预算，否则这道门会常态性砍掉
    // ①层跑完最后一条轨的合法路径，把"能验证"系统性变成"没验证"。
    it('单条目超时 > EMBEDDED_TOTAL_BUDGET_MS', () => {
      expect(VERIFY_SWEEP_ITEM_TIMEOUT_MS).toBeGreaterThan(EMBEDDED_TOTAL_BUDGET_MS)
    })

    // 2026-07-31：这条不变式原本写成 BUDGET >= MAX_ITEMS × EMBEDDED_TOTAL_BUDGET_MS，
    // 即"墙钟必须容得下每条都跑满①层软预算"。上调 MAX_ITEMS 到 20 时它挂了，我重新审了
    // 它的语义——**那条不变式本身是错的**：它要求墙钟 ≥ 最坏情况总和，等于让墙钟永不触发，
    // 而墙钟存在的全部意义就是在最坏情况下止损。两个上限本就该封不同方向（见 MAX_ITEMS
    // 的注释：条数封"几百条快条目"，墙钟封"少数慢条目拖很久"），不是同一根尺子的两个刻度。
    //
    // 换成真正该守的：墙钟至少容得下**若干条**慢条目跑完，否则一轮里只要头几条慢，
    // 后面全被墙钟挡住、永远轮不到——那会让候选集合尾部的条目饿死。
    it('墙钟预算至少容得下 4 条走满①层软预算的慢条目（不让尾部条目饿死）', () => {
      expect(VERIFY_SWEEP_BUDGET_MS).toBeGreaterThanOrEqual(4 * EMBEDDED_TOTAL_BUDGET_MS)
    })

    // 墙钟不该大到失去意义：它必须显著小于"每条都跑满"的总和，否则等于没有墙钟。
    it('墙钟预算显著小于最坏总和（否则墙钟形同虚设）', () => {
      expect(VERIFY_SWEEP_BUDGET_MS).toBeLessThan(
        VERIFY_SWEEP_MAX_ITEMS * EMBEDDED_TOTAL_BUDGET_MS,
      )
    })

    it('巡检间隔不小于单次扫描预算（跑满一轮前不会重开，叠加由 inFlight 兜底）', () => {
      // G-6（2026-12-10）：原来是 `> BUDGET_MS * 5`（8min×5=40min），那条是按
      // "间隔拉长没有成本"定的。生产实测推翻了这个前提：225 个 covered 条目待校验，
      // 1h 闸要 11 小时，而单轮 20 条只花十几秒。真正的重叠保护是 maybeVerifySweep 的
      // inFlight 守卫（跑着就不再踢），间隔只需不小于预算，不必留 5 倍。
      // 保留"不小于预算"这一条：否则会出现一轮还没跑完、下一轮又被排上的排队假象。
      expect(VERIFY_SWEEP_EVERY_MS).toBeGreaterThanOrEqual(VERIFY_SWEEP_BUDGET_MS)
    })

    // 这条锁住 2026-07-31 那次上调的**目的**：铺量速度。原配置（6h × 5 条）要 14 天才走完
    // 生产库的 282 个 covered 条目，用户得等两周才能看到红芯片——功能实质上不可用。
    // 谁把常量调回保守值，这条会立刻红，并且逼他重新算一遍这个账。
    it('铺满生产规模的库不超过 24 小时（铺量速度是这组常量存在的理由）', () => {
      const PROD_COVERED = 282   // 2026-07-31 实测：episodes 276 + movies 6
      const roundsNeeded = PROD_COVERED / VERIFY_SWEEP_MAX_ITEMS
      const hoursToFill = (roundsNeeded * VERIFY_SWEEP_EVERY_MS) / 3_600_000
      expect(hoursToFill).toBeLessThanOrEqual(24)
    })
  })
})

// #18（2026-12-21）：onVerified 后处理钩子（自动校正挂载点）——在单条 90s 超时之外，
// 独立超时 + 异常隔离，不影响 checked/failed 计数与后续条目。
describe('runVerifySweep：onVerified 后处理钩子（#18）', () => {
  let db: ScoutDb
  let repo: SubtitleVerifyRepo
  const logs: string[] = []

  beforeEach(() => {
    db = openDb(':memory:')
    repo = new SubtitleVerifyRepo(db)
    logs.length = 0
  })

  const seed = (p: string): void => {
    db.prepare(
      `INSERT INTO files (path, dir, filename, size, mtime, updated_at, sub_status, sidecar_langs) VALUES (?,?,?,?,?,?,?,?)`,
    ).run(p, p.replace(/\/[^/]+$/, ''), p.split('/').pop()!, 1000, 1000, 1000, 'covered', '["zh-Hans"]')
  }
  const resolveSidecar = (videoPath: string, langs: string | null): string | null =>
    langs ? videoPath.replace(/\.[^.]+$/, '') + '.zh-Hans.srt' : null
  const make = (over: Partial<VerifySweepDeps> = {}): VerifySweepDeps => ({
    db,
    repo,
    verify: vi.fn(async () => outcome()),
    log: (m) => logs.push(m),
    now: () => 1_000_000,
    resolveSidecar,
    ...over,
  })

  it('每条非 null 结果调用 onVerified(candidate, outcome)；verify 返回 null 不调用', async () => {
    seed('/m/1.mkv')
    seed('/m/2.mkv')
    const seen: string[] = []
    const onVerified = vi.fn(async (c: VerifyCandidate, o: VerifyOutcome) => {
      seen.push(`${c.itemId}:${o.verdict}`)
    })
    const verify = vi.fn(async (c: VerifyCandidate) => (c.videoPath === '/m/2.mkv' ? null : outcome()))
    const res = await runVerifySweep(make({ verify, onVerified }))
    expect(res).toEqual({ checked: 1, skipped: 1, failed: 0, budgetSkipped: 0 })
    expect(onVerified).toHaveBeenCalledTimes(1)
    expect(seen).toEqual(['1:aligned'])
  })

  it('onVerified 抛错：只记一行隔离日志，不计 failed，后续条目照常处理', async () => {
    seed('/m/1.mkv')
    seed('/m/2.mkv')
    const onVerified = vi.fn(async (c: VerifyCandidate) => {
      if (c.videoPath === '/m/1.mkv') throw new Error('auto-correct exploded')
    })
    const res = await runVerifySweep(make({ onVerified }))
    expect(res).toEqual({ checked: 2, skipped: 0, failed: 0, budgetSkipped: 0 })
    expect(onVerified).toHaveBeenCalledTimes(2)
    expect(logs.some((l) => l.includes('后处理失败') && l.includes('auto-correct exploded'))).toBe(true)
  })

  it('onVerified 超时：afterVerifyTimeoutMs 独立截止，不计 failed，后续条目继续', async () => {
    seed('/m/1.mkv')
    seed('/m/2.mkv')
    const onVerified = vi.fn(async (c: VerifyCandidate) => {
      if (c.videoPath === '/m/1.mkv') await new Promise(() => {})
    })
    const res = await runVerifySweep(make({ onVerified, afterVerifyTimeoutMs: 20 }))
    expect(res).toEqual({ checked: 2, skipped: 0, failed: 0, budgetSkipped: 0 })
    expect(onVerified).toHaveBeenCalledTimes(2)
    expect(logs.some((l) => l.includes('后处理失败') && l.includes('超时'))).toBe(true)
  })

  it('后处理不受单条 itemTimeoutMs 约束（在 90s 单条超时之外跑）', async () => {
    seed('/m/1.mkv')
    let finished = false
    const onVerified = vi.fn(async () => {
      await new Promise((res) => setTimeout(res, 30))
      finished = true
    })
    const res = await runVerifySweep(make({ onVerified, itemTimeoutMs: 5, afterVerifyTimeoutMs: 1000 }))
    expect(finished).toBe(true)
    expect(res.failed).toBe(0)
    expect(res.checked).toBe(1)
    expect(logs.some((l) => l.includes('后处理失败'))).toBe(false)
  })

  it('v49：repairStaleShifted=true 时旧 shifted 入选、带 force 并打复核日志；默认不选', async () => {
    seed('/m/10.mkv')
    db.prepare(`INSERT INTO subtitle_verify (item_id, verdict, offset_ms, score, reference_tier, subtitle_path, subtitle_hash, checked_at, detail) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run('1', 'shifted', -2900, 0.66, 'audio', '/m/10.zh-Hans.srt', 'hash', 1000, 'seeded')
    // 默认（补课关闭）：旧 shifted 不是候选
    const off = vi.fn(async (_c: VerifyCandidate) => outcome())
    const r0 = await runVerifySweep(make({ verify: off }))
    expect(off).not.toHaveBeenCalled()
    expect(r0.checked).toBe(0)
    // 开启补课：选出来且 force=true，日志有复核行
    const seen: VerifyCandidate[] = []
    const on = vi.fn(async (c: VerifyCandidate) => { seen.push(c); return outcome() })
    const r1 = await runVerifySweep(make({ verify: on, repairStaleShifted: true }))
    expect(r1.checked).toBe(1)
    expect(seen[0]!.force).toBe(true)
    expect(logs.some((l) => l.includes('复核旧 shifted 结论') && l.includes('item=1'))).toBe(true)
  })
})

// #52：部署音频窗口预算变化时自动重开 audio_budget 终态行（预算没变不动；首次只写基线）。
describe('#52 reopenBudgetTerminalIfChanged', () => {
  const MB = 1024 * 1024
  const NOW = 1_000_000_000_000
  let db: ScoutDb

  beforeEach(() => {
    db = openDb(':memory:')
  })

  const seedRow = (id: string, reason: string | null, recheckAt: number | null, verdict = 'unverifiable'): void => {
    db.prepare(
      `INSERT INTO subtitle_verify (item_id, verdict, subtitle_path, checked_at, reason, recheck_at)
       VALUES (?,?,?,?,?,?)`,
    ).run(id, verdict, '/m/x.srt', NOW - 1000, reason, recheckAt)
  }

  it('首次（meta 无记录）只写基线、不重开任何行', () => {
    seedRow('1', 'audio_budget', null)
    expect(reopenBudgetTerminalIfChanged(db, 192 * MB, NOW)).toBe(0)
    const meta = db.prepare('SELECT value FROM meta WHERE key = ?').get(VERIFY_AUDIO_BUDGET_META_KEY) as { value: string }
    expect(Number(meta.value)).toBe(192 * MB)
    expect(db.prepare("SELECT recheck_at FROM subtitle_verify WHERE item_id='1'").get()).toEqual({ recheck_at: null })
  })

  it('预算未变 → 不重开；预算变大 → 只重开 audio_budget 终态行，其它原因/已排期/非终态不动', () => {
    reopenBudgetTerminalIfChanged(db, 192 * MB, NOW) // 基线
    seedRow('1', 'audio_budget', null)
    seedRow('2', 'audio_budget', NOW - 5) // 已排期（非终态）
    seedRow('3', 'audio_weak', null) // 别的确定性终态
    seedRow('4', 'no_reference', null, 'aligned') // 不是 unverifiable
    expect(reopenBudgetTerminalIfChanged(db, 192 * MB, NOW)).toBe(0)
    expect(reopenBudgetTerminalIfChanged(db, 320 * MB, NOW + 10)).toBe(1)
    const rows = db.prepare('SELECT item_id, recheck_at, unverifiable_streak FROM subtitle_verify ORDER BY item_id').all() as Array<{ item_id: string; recheck_at: number | null; unverifiable_streak: number }>
    expect(rows).toEqual([
      { item_id: '1', recheck_at: NOW + 10, unverifiable_streak: 1 },
      { item_id: '2', recheck_at: NOW - 5, unverifiable_streak: 0 },
      { item_id: '3', recheck_at: null, unverifiable_streak: 0 },
      { item_id: '4', recheck_at: null, unverifiable_streak: 0 },
    ])
    const meta = db.prepare('SELECT value FROM meta WHERE key = ?').get(VERIFY_AUDIO_BUDGET_META_KEY) as { value: string }
    expect(Number(meta.value)).toBe(320 * MB)
    // 再跑一次（预算没再变）→ 不重复重开
    expect(reopenBudgetTerminalIfChanged(db, 320 * MB, NOW + 20)).toBe(0)
  })

  it('非法预算（非正/NaN）不写 meta 不重开', () => {
    seedRow('1', 'audio_budget', null)
    expect(reopenBudgetTerminalIfChanged(db, 0, NOW)).toBe(0)
    expect(reopenBudgetTerminalIfChanged(db, Number.NaN, NOW)).toBe(0)
    expect(db.prepare('SELECT COUNT(*) c FROM meta WHERE key = ?').get(VERIFY_AUDIO_BUDGET_META_KEY)).toEqual({ c: 0 })
  })
})

// #60（#52 线上补漏）：清理 subtitle_verify 孤儿行（item_id 已不在 files）。
describe('#60 pruneOrphanVerifyRows', () => {
  let db: ScoutDb
  beforeEach(() => { db = openDb(':memory:') })

  const seedFile = (id: number, p: string): void => {
    db.prepare(
      `INSERT INTO files (id, path, dir, filename, size, mtime, updated_at, sub_status) VALUES (?,?,?,?,?,?,?,?)`,
    ).run(id, p, p.replace(/\/[^/]+$/, ''), p.split('/').pop()!, 1000, 1000, 1000, 'covered')
  }
  const seedVerify = (id: string, verdict = 'unverifiable'): void => {
    db.prepare(`INSERT INTO subtitle_verify (item_id, verdict, subtitle_path, checked_at) VALUES (?,?,?,?)`)
      .run(id, verdict, '/m/x.srt', 1000)
  }

  it('有 files 行的记录保留，孤儿行被删除并返回删除条数', () => {
    seedFile(1, '/m/a.mkv')
    seedVerify('1')
    seedVerify('999') // 孤儿
    expect(pruneOrphanVerifyRows(db)).toBe(1)
    const left = (db.prepare('SELECT item_id FROM subtitle_verify ORDER BY item_id').all() as Array<{ item_id: string }>).map((r) => r.item_id)
    expect(left).toEqual(['1'])
    // 幂等：再跑一次无事发生
    expect(pruneOrphanVerifyRows(db)).toBe(0)
  })

  it('files 为 0 行时不动任何校验记录（空库/迁移中保护）', () => {
    seedVerify('1')
    expect(pruneOrphanVerifyRows(db)).toBe(0)
    expect(db.prepare('SELECT COUNT(*) c FROM subtitle_verify').get()).toEqual({ c: 1 })
  })

  it('没有 files 表时返回 0、不抛错', () => {
    db.exec('DROP TABLE files')
    seedVerify('1')
    expect(pruneOrphanVerifyRows(db)).toBe(0)
    expect(db.prepare('SELECT COUNT(*) c FROM subtitle_verify').get()).toEqual({ c: 1 })
  })
})
