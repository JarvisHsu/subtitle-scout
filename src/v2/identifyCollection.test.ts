import { describe, it, expect, vi } from 'vitest'
import { openDb } from './db.js'
import { reverifyBoundMovieYears, runIdentifyWorkDir, type IdentifySchedulerDeps } from './identifyScheduler.js'
import { movieTitleFromFilename, IDENTIFY_GATE_VERSION } from './identify.js'

function seedWork(db: ReturnType<typeof openDb>, id: string, title: string, year: number) {
  db.prepare(`INSERT INTO works (id, title, original_title, year, media_type, created_at, updated_at)
              VALUES (?,?,?,?,?,?,?)`).run(id, title, title, year, 'movie', 1000, 1000)
}
function seedFile(db: ReturnType<typeof openDb>, workDir: string, filename: string, opts: {
  workId?: string | null; gate?: number | null; source?: string | null
} = {}) {
  db.prepare(`INSERT INTO files (path, dir, filename, size, mtime, work_dir, work_id, work_id_source, identify_gate_version, updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(`${workDir}/${filename}`, workDir, filename, 100, 1000, workDir,
      opts.workId ?? null, opts.source ?? null, opts.gate ?? null, 1000)
}

describe('#45 · movieTitleFromFilename（电影文件名机械抽片名+年份）', () => {
  it('Spider-Man 续集：不被误判成剧集绝对集号，年份单独抽出', () => {
    expect(movieTitleFromFilename('Spider-Man.2.2004.UHD.BluRay.2160p.TrueHD.Atmos.7.1.x265.10bit.mkv'))
      .toEqual({ title: 'Spider-Man 2', year: 2004 })
    expect(movieTitleFromFilename('Spider-Man.3.2007.UHD.BluRay.2160p.TrueHD.Atmos.7.1.x265.10bit.mkv'))
      .toEqual({ title: 'Spider-Man 3', year: 2007 })
    expect(movieTitleFromFilename('Spider-Man.2002.UHD.BluRay.2160p.TrueHD.Atmos.7.1.x265.10bit.mkv'))
      .toEqual({ title: 'Spider-Man', year: 2002 })
  })

  it('Punisher.War.Zone.2008 → 片名+2008；片名本身含年份 1917.2019 → 年份取最后一个', () => {
    expect(movieTitleFromFilename('Punisher.War.Zone.2008.2160p.BluRay.REMUX.DV.HDR.HEVC.mkv'))
      .toEqual({ title: 'Punisher War Zone', year: 2008 })
    expect(movieTitleFromFilename('1917.2019.1080p.BluRay.mkv'))
      .toEqual({ title: '1917', year: 2019 })
  })

  it('没有可识别年份/片名 → title 或 year 为 null（交回 LLM）', () => {
    expect(movieTitleFromFilename('random-clip.mkv')).toEqual({ title: 'random-clip', year: null })
  })
})

describe('#45 · reverifyBoundMovieYears（已绑定电影按文件名年份复核）', () => {
  it('蜘蛛侠合集两条续集 + Punisher 2008 被解绑；年份相符的 740 盖章保留', () => {
    const db = openDb(':memory:')
    seedWork(db, 'tmdb:557', 'Spider-Man', 2002)
    seedWork(db, 'tmdb:7220', 'The Punisher', 2004)
    const dir = '/media/Spider-Man 合集'
    seedFile(db, dir, 'Spider-Man.2002.UHD.BluRay.2160p.mkv', { workId: 'tmdb:557', gate: 2, source: 'auto' })
    seedFile(db, dir, 'Spider-Man.2.2004.UHD.BluRay.2160p.mkv', { workId: 'tmdb:557', gate: 2, source: 'auto' })
    seedFile(db, dir, 'Spider-Man.3.2007.UHD.BluRay.2160p.mkv', { workId: 'tmdb:557', gate: 2, source: 'auto' })
    const pdir = '/media/惩罚者2'
    seedFile(db, pdir, 'Punisher.War.Zone.2008.2160p.BluRay.REMUX.DV.HDR.HEVC.mkv', { workId: 'tmdb:7220', gate: 1, source: 'auto' })
    const logs: string[] = []
    const r = reverifyBoundMovieYears(db, 5000, (m) => logs.push(m))
    expect(r.unbound).toBe(3)
    expect(r.stamped).toBe(1)
    const rows = db.prepare('SELECT filename, work_id, identify_gate_version, work_id_source FROM files').all() as Array<{
      filename: string; work_id: string | null; identify_gate_version: number | null; work_id_source: string | null
    }>
    const by = Object.fromEntries(rows.map((x) => [
      x.filename.startsWith('Spider-Man.2.') ? 'sm2'
        : x.filename.startsWith('Spider-Man.3.') ? 'sm3'
          : x.filename.startsWith('Spider-Man.2002') ? 'sm1' : 'pun', x,
    ]))
    expect(by.sm1!.work_id).toBe('tmdb:557')
    expect(by.sm1!.identify_gate_version).toBe(IDENTIFY_GATE_VERSION)
    expect(by.sm2!.work_id).toBeNull()
    expect(by.sm2!.identify_gate_version).toBeNull()
    expect(by.sm3!.work_id).toBeNull()
    expect(by.pun!.work_id).toBeNull()
    expect(logs.some((l) => l.includes('解绑'))).toBe(true)
    db.close()
  })

  it('幂等：已盖章到当前版本的电影不再处理', () => {
    const db = openDb(':memory:')
    seedWork(db, 'tmdb:557', 'Spider-Man', 2002)
    seedFile(db, '/media', 'Spider-Man.2002.mkv', { workId: 'tmdb:557', gate: IDENTIFY_GATE_VERSION })
    const r = reverifyBoundMovieYears(db, 5000)
    expect(r).toEqual({ unbound: 0, stamped: 0 })
    db.close()
  })
})

describe('#45 · 电影机械识别快速路（合集逐文件 / 单片）', () => {
  const movieDetails = (id: number, title: string, year: number) => ({
    id, title, originalTitle: title, year, overview: null, posterPath: null,
    genreIds: null, originLanguage: 'en', chineseTitles: [], altTitles: [] as string[],
  })

  function mkDeps(db: ReturnType<typeof openDb>, tmdb: unknown, runIdentify: unknown): IdentifySchedulerDeps {
    return {
      db,
      worker: { model: {} as any, tmdb } as any,
      runIdentify: runIdentify as any,
    }
  }

  it('蜘蛛侠三部合集：3 个未绑定文件按各自年份机械绑到 557/558/559，不调 LLM', async () => {
    const db = openDb(':memory:')
    const dir = '/media/Spider-Man 三部合集'
    seedFile(db, dir, 'Spider-Man.2002.UHD.BluRay.2160p.mkv')
    seedFile(db, dir, 'Spider-Man.2.2004.UHD.BluRay.2160p.mkv')
    seedFile(db, dir, 'Spider-Man.3.2007.UHD.BluRay.2160p.mkv')
    const details: Record<string, unknown> = {
      '557': movieDetails(557, 'Spider-Man', 2002),
      '558': movieDetails(558, 'Spider-Man 2', 2004),
      '559': movieDetails(559, 'Spider-Man 3', 2007),
    }
    const tmdb = {
      search: vi.fn(async (_t: string, q: string, y?: number) => {
        if (q === 'Spider-Man' && y === 2002) return [{ id: 557, title: 'Spider-Man', year: 2002 }]
        if (q === 'Spider-Man 2' && y === 2004) return [{ id: 558, title: 'Spider-Man 2', year: 2004 }]
        if (q === 'Spider-Man 3' && y === 2007) return [{ id: 559, title: 'Spider-Man 3', year: 2007 }]
        return []
      }),
      getDetails: vi.fn(async (_t: string, id: string) => details[id] ?? null),
    }
    const runIdentify = vi.fn(async () => ({ tmdbId: null, title: null, reason: 'should not call LLM' }))
    const report = await runIdentifyWorkDir(
      mkDeps(db, tmdb, runIdentify),
      { workDir: dir, dirName: 'Spider-Man 三部合集', fileCount: 3, seasons: [], hasSeasonDirs: false },
    )
    expect(report.reason).toContain('mechanical movie bind')
    expect(runIdentify).not.toHaveBeenCalled()
    const rows = db.prepare('SELECT filename, work_id, identify_gate_version FROM files ORDER BY filename').all() as Array<{
      filename: string; work_id: string; identify_gate_version: number
    }>
    const map = Object.fromEntries(rows.map((r) => [r.filename, r.work_id]))
    expect(map['Spider-Man.2002.UHD.BluRay.2160p.mkv']).toBe('tmdb:557')
    expect(map['Spider-Man.2.2004.UHD.BluRay.2160p.mkv']).toBe('tmdb:558')
    expect(map['Spider-Man.3.2007.UHD.BluRay.2160p.mkv']).toBe('tmdb:559')
    expect(rows.every((r) => r.identify_gate_version === IDENTIFY_GATE_VERSION)).toBe(true)
    db.close()
  })

  it('Punisher 2008：搜索结果里 2004 版被年份门拒掉，机械绑到 2008 版', async () => {
    const db = openDb(':memory:')
    const dir = '/media/惩罚者2'
    seedFile(db, dir, 'Punisher.War.Zone.2008.2160p.BluRay.REMUX.DV.HDR.HEVC.mkv')
    const details: Record<string, unknown> = {
      '7220': movieDetails(7220, 'The Punisher', 2004),
      '13159': movieDetails(13159, 'Punisher: War Zone', 2008),
    }
    const tmdb = {
      search: vi.fn(async () => [
        { id: 7220, title: 'The Punisher', year: 2004 },
        { id: 13159, title: 'Punisher: War Zone', year: 2008 },
      ]),
      getDetails: vi.fn(async (_t: string, id: string) => details[id] ?? null),
    }
    const runIdentify = vi.fn(async () => ({ tmdbId: null, title: null, reason: 'llm' }))
    const report = await runIdentifyWorkDir(
      mkDeps(db, tmdb, runIdentify),
      { workDir: dir, dirName: '惩罚者2', fileCount: 1, seasons: [], hasSeasonDirs: false },
    )
    expect(report.tmdbId).toBe('13159')
    expect(runIdentify).not.toHaveBeenCalled()
    const row = db.prepare('SELECT work_id FROM files').get() as { work_id: string }
    expect(row.work_id).toBe('tmdb:13159')
    db.close()
  })

  it('机械匹配不到（搜索无结果）→ 落回既有 LLM 识别路径（行为不变）', async () => {
    const db = openDb(':memory:')
    const dir = '/media/某电影'
    seedFile(db, dir, 'Some.Movie.2020.1080p.mkv')
    const tmdb = { search: vi.fn(async () => []), getDetails: vi.fn(async () => null) }
    const runIdentify = vi.fn(async () => ({ tmdbId: null, title: null, reason: 'llm-fallback' }))
    const report = await runIdentifyWorkDir(
      mkDeps(db, tmdb, runIdentify),
      { workDir: dir, dirName: '某电影', fileCount: 1, seasons: [], hasSeasonDirs: false },
    )
    expect(runIdentify).toHaveBeenCalledTimes(1)
    expect(report.reason).toBe('llm-fallback')
    db.close()
  })
})
