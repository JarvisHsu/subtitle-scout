import { describe, it, expect, beforeEach } from 'vitest'
import { openDb } from './db.js'
import type { ScoutDb } from './db.js'
import { SubtitleVerifyRepo } from './subtitleVerifyRepo.js'

/**
 * subtitle_verify 持久层。
 *
 * 重点覆盖 needsRecheck 的判据（路径 + 内容哈希）——它是"字幕文件被换掉后旧结论作废"的
 * 唯一入口，漏判会让用户看到一个针对已经不存在的文件的红/绿结论。
 */
describe('SubtitleVerifyRepo', () => {
  let db: ScoutDb
  let repo: SubtitleVerifyRepo

  beforeEach(() => {
    db = openDb(':memory:')
    repo = new SubtitleVerifyRepo(db)
  })

  const shifted = {
    itemId: 'tmdb:100/s1e1',
    verdict: 'shifted' as const,
    offsetMs: 2000,
    score: 0.95,
    referenceTier: 'embedded',
    subtitlePath: '/media/ep1.zh.srt',
    subtitleHash: 'hash-a',
    checkedAt: 1000,
    detail: 'ref=embedded: track 0 (500 cues)',
  }

  describe('upsert / get', () => {
    it('落库后可原样读回（内部字段一并如实保存）', () => {
      repo.upsertVerifyResult(shifted)
      expect(repo.getVerifyResult('tmdb:100/s1e1')).toEqual({
        item_id: 'tmdb:100/s1e1',
        verdict: 'shifted',
        offset_ms: 2000,
        score: 0.95,
        reference_tier: 'embedded',
        subtitle_path: '/media/ep1.zh.srt',
        subtitle_hash: 'hash-a',
        checked_at: 1000,
        detail: 'ref=embedded: track 0 (500 cues)',
        auto_correct_attempted_at: null,
        reason: null,
        unverifiable_streak: 0,
        recheck_at: null,
      })
    })

    it('未检测过的 item 返回 null（不是抛错，也不是空对象）', () => {
      expect(repo.getVerifyResult('tmdb:999/s1e1')).toBeNull()
    })

    it('可选字段省略时落 NULL（无参考源的 unverifiable 行形状）', () => {
      repo.upsertVerifyResult({
        itemId: 'tmdb:100/s1e2',
        verdict: 'unverifiable',
        subtitlePath: '/media/ep2.zh.srt',
        checkedAt: 2000,
      })
      const row = repo.getVerifyResult('tmdb:100/s1e2')
      expect(row).toMatchObject({
        verdict: 'unverifiable',
        offset_ms: null,
        score: null,
        reference_tier: null,
        subtitle_hash: null,
        detail: null,
      })
    })

    it('同 item 重复检测覆盖旧行，不堆历史（一行一集）', () => {
      repo.upsertVerifyResult(shifted)
      repo.upsertVerifyResult({ ...shifted, verdict: 'aligned', offsetMs: null, checkedAt: 3000 })
      expect(db.prepare(`SELECT count(*) c FROM subtitle_verify`).get()).toEqual({ c: 1 })
      expect(repo.getVerifyResult('tmdb:100/s1e1')).toMatchObject({ verdict: 'aligned', checked_at: 3000 })
    })

    it('覆盖是全列无条件的——新的 unverifiable 结论不许留着上一轮的 offset_ms/score', () => {
      // 若 upsert 用 COALESCE 保护旧值，会造出"没能验证，但偏移量是 2000ms"的自相矛盾行，
      // 且 UI 层一旦读到这个残值就会渲染出一个用户点不了的校正入口。
      repo.upsertVerifyResult(shifted)
      repo.upsertVerifyResult({
        itemId: 'tmdb:100/s1e1',
        verdict: 'unverifiable',
        subtitlePath: '/media/ep1.zh.srt',
        checkedAt: 4000,
      })
      expect(repo.getVerifyResult('tmdb:100/s1e1')).toMatchObject({
        verdict: 'unverifiable',
        offset_ms: null,
        score: null,
        reference_tier: null,
        detail: null,
      })
    })

    it('第四档 verdict 被 DB 的 CHECK 约束拒绝（铁律①：不可表达）', () => {
      expect(() =>
        repo.upsertVerifyResult({ ...shifted, verdict: 'suspect' as never }),
      ).toThrow(/CHECK constraint/)
    })
  })

  describe('listShifted', () => {
    it('只返回 shifted 一档——另两档在 UI 上都是绿色，不需要被列举', () => {
      repo.upsertVerifyResult(shifted)
      repo.upsertVerifyResult({ ...shifted, itemId: 'tmdb:100/s1e2', verdict: 'aligned', offsetMs: null })
      repo.upsertVerifyResult({ ...shifted, itemId: 'tmdb:100/s1e3', verdict: 'unverifiable', offsetMs: null })
      expect(repo.listShifted().map((r) => r.item_id)).toEqual(['tmdb:100/s1e1'])
    })

    it('多条 shifted 按 checked_at 倒序（最近检出的在前）', () => {
      repo.upsertVerifyResult({ ...shifted, itemId: 'a', checkedAt: 100 })
      repo.upsertVerifyResult({ ...shifted, itemId: 'b', checkedAt: 300 })
      repo.upsertVerifyResult({ ...shifted, itemId: 'c', checkedAt: 200 })
      expect(repo.listShifted().map((r) => r.item_id)).toEqual(['b', 'c', 'a'])
    })

    it('空库返回空数组', () => {
      expect(repo.listShifted()).toEqual([])
    })
  })

  describe('needsRecheck', () => {
    it('从未检测过 → 需要检测', () => {
      expect(repo.needsRecheck('tmdb:100/s1e1', '/media/ep1.zh.srt', 'hash-a')).toBe(true)
    })

    it('同路径同哈希 → 不需要重检（结论仍然有效）', () => {
      repo.upsertVerifyResult(shifted)
      expect(repo.needsRecheck('tmdb:100/s1e1', '/media/ep1.zh.srt', 'hash-a')).toBe(false)
    })

    it('同路径但内容哈希变了 → 需要重检（原地替换：下载新字幕覆盖旧文件，路径不变）', () => {
      // 哈希不参与判断的话这一档会返回 false，被替换过的字幕永久挂着作废结论。
      repo.upsertVerifyResult(shifted)
      expect(repo.needsRecheck('tmdb:100/s1e1', '/media/ep1.zh.srt', 'hash-B-different')).toBe(true)
    })

    it('检的是另一个字幕文件 → 需要重检', () => {
      repo.upsertVerifyResult(shifted)
      expect(repo.needsRecheck('tmdb:100/s1e1', '/media/ep1.other.srt', 'hash-a')).toBe(true)
    })

    it('本次算不出哈希（文件读不动）→ 保守判需重检，不当成"没变"', () => {
      repo.upsertVerifyResult(shifted)
      expect(repo.needsRecheck('tmdb:100/s1e1', '/media/ep1.zh.srt', null)).toBe(true)
    })

    it('上次没存下哈希 → 无从证明没变，同样判需重检', () => {
      repo.upsertVerifyResult({ ...shifted, subtitleHash: null })
      expect(repo.needsRecheck('tmdb:100/s1e1', '/media/ep1.zh.srt', 'hash-a')).toBe(true)
    })

    it('🔴 G-2：unverifiable 不是结论 → 冷却窗后即使路径哈希没变也必须重检', () => {
      // 生产事故（2026-12-09）：挂载失效期间跑出的 46 条 unverifiable，detail 是
      // "our subtitle unreadable or has no cues" —— 那是环境故障，与字幕内容无关。
      // 旧实现只看 path+hash，于是这 46 条**永远不会被重检**：我把 checked_at 归零也没用，
      // 下一轮 sweep 打出 `检查 0 / 跳过 20`（选出来了、被 needsRecheck 全拒）。
      const old = Date.now() - 8 * 24 * 3_600_000 // 超过 VERIFY_RECHECK_UNVERIFIABLE_MS（7 天）
      repo.upsertVerifyResult({ ...shifted, verdict: 'unverifiable', checkedAt: old })
      expect(repo.needsRecheck('tmdb:100/s1e1', '/media/ep1.zh.srt', 'hash-a')).toBe(true)
    })

    it('🔴 G-2 反向：unverifiable 但刚检过 → 冷却窗内不重复烧预算', () => {
      repo.upsertVerifyResult({ ...shifted, verdict: 'unverifiable', checkedAt: Date.now() })
      expect(repo.needsRecheck('tmdb:100/s1e1', '/media/ep1.zh.srt', 'hash-a')).toBe(false)
    })

    it('aligned/shifted 是有信息的结论 → 仍然只看哈希，不因时间流逝而重检', () => {
      const old = Date.now() - 30 * 24 * 3_600_000
      repo.upsertVerifyResult({ ...shifted, verdict: 'aligned', checkedAt: old })
      expect(repo.needsRecheck('tmdb:100/s1e1', '/media/ep1.zh.srt', 'hash-a')).toBe(false)
    })
  })

  describe('listShiftedWithMedia (Plan C：Triage/Library 偏移行的数据源)', () => {
    it('把 shifted 行 join 到 episodes/series，按 checked_at 倒序', () => {
      db.prepare(`INSERT INTO series (id, name, year) VALUES ('tmdb:100', 'The Rig', 2023)`).run()
      db.prepare(
        `INSERT INTO episodes (id, series_id, season, episode, name, path, sub_status, updated_at)
         VALUES ('tmdb:100/s2e3', 'tmdb:100', 2, 3, 'Ep3', '/media/rig.s02e03.mkv', 'covered', 1)`,
      ).run()
      db.prepare(
        `INSERT INTO episodes (id, series_id, season, episode, name, path, sub_status, updated_at)
         VALUES ('tmdb:100/s1e1', 'tmdb:100', 1, 1, 'Ep1', '/media/rig.s01e01.mkv', 'covered', 1)`,
      ).run()
      repo.upsertVerifyResult({
        itemId: 'tmdb:100/s1e1', verdict: 'shifted', subtitlePath: '/media/rig.s01e01.zh.srt',
        checkedAt: 1000, offsetMs: 2000, score: 0.9, referenceTier: 'embedded', subtitleHash: 'h1',
      })
      repo.upsertVerifyResult({
        itemId: 'tmdb:100/s2e3', verdict: 'shifted', subtitlePath: '/media/rig.s02e03.zh.srt',
        checkedAt: 3000, offsetMs: -1500, score: 0.8, referenceTier: 'embedded', subtitleHash: 'h2',
      })

      const rows = repo.listShiftedWithMedia()

      expect(rows).toHaveLength(2)
      expect(rows[0]).toEqual({
        item_id: 'tmdb:100/s2e3',
        checked_at: 3000,
        subtitle_path: '/media/rig.s02e03.zh.srt',
        series_id: 'tmdb:100',
        series_name: 'The Rig',
        season: 2,
        episode: 3,
      })
      expect(rows[1].item_id).toBe('tmdb:100/s1e1')
    })

    it('只出 shifted——aligned/unverifiable 一律不出', () => {
      for (const [itemId, verdict] of [
        ['tmdb:1/s1e1', 'aligned'],
        ['tmdb:1/s1e2', 'unverifiable'],
        ['tmdb:1/s1e3', 'shifted'],
      ] as const) {
        repo.upsertVerifyResult({
          itemId, verdict, subtitlePath: `/media/${itemId}.srt`, checkedAt: 100, subtitleHash: 'h',
        })
      }
      expect(repo.listShiftedWithMedia().map((r) => r.item_id)).toEqual(['tmdb:1/s1e3'])
    })

    it('join 不中（电影行 / 库里已无此集）时四个媒体字段为 null，行本身仍然出', () => {
      repo.upsertVerifyResult({
        itemId: 'tmdb:777', verdict: 'shifted', subtitlePath: '/media/movie.zh.srt',
        checkedAt: 500, subtitleHash: 'h',
      })
      const rows = repo.listShiftedWithMedia()
      expect(rows).toHaveLength(1)
      expect(rows[0]).toEqual({
        item_id: 'tmdb:777',
        checked_at: 500,
        subtitle_path: '/media/movie.zh.srt',
        series_id: null,
        series_name: null,
        season: null,
        episode: null,
      })
    })

    it('空表返回空数组', () => {
      expect(repo.listShiftedWithMedia()).toEqual([])
    })
  })

  describe('deleteForItem', () => {
    it('删除该 item 的结论行，返回删除行数', () => {
      repo.upsertVerifyResult(shifted)
      expect(repo.deleteForItem('tmdb:100/s1e1')).toBe(1)
      expect(repo.getVerifyResult('tmdb:100/s1e1')).toBeNull()
    })

    it('本就没有行时返回 0（不是错误：清理是幂等动作）', () => {
      expect(repo.deleteForItem('tmdb:999/s1e1')).toBe(0)
    })

    it('只删指定 item，不波及别人', () => {
      repo.upsertVerifyResult(shifted)
      repo.upsertVerifyResult({ ...shifted, itemId: 'tmdb:100/s1e2' })
      repo.deleteForItem('tmdb:100/s1e1')
      expect(repo.getVerifyResult('tmdb:100/s1e2')).not.toBeNull()
    })
  })

  // v49（旧 shifted 自动校正补课）：每行一条「已评估」标记，新结论写入时清回 NULL。
  describe('markAutoCorrectAttempted（v49）', () => {
    it('把 shifted 行标上已评估时刻', () => {
      repo.upsertVerifyResult(shifted)
      repo.markAutoCorrectAttempted('tmdb:100/s1e1', 7777)
      expect(repo.getVerifyResult('tmdb:100/s1e1')?.auto_correct_attempted_at).toBe(7777)
    })

    it('非 shifted 行（aligned / unverifiable）不被标记', () => {
      repo.upsertVerifyResult({ ...shifted, itemId: 'tmdb:100/s1e2', verdict: 'aligned', offsetMs: null })
      repo.upsertVerifyResult({ ...shifted, itemId: 'tmdb:100/s1e3', verdict: 'unverifiable', offsetMs: null })
      repo.markAutoCorrectAttempted('tmdb:100/s1e2', 7777)
      repo.markAutoCorrectAttempted('tmdb:100/s1e3', 7777)
      expect(repo.getVerifyResult('tmdb:100/s1e2')?.auto_correct_attempted_at).toBeNull()
      expect(repo.getVerifyResult('tmdb:100/s1e3')?.auto_correct_attempted_at).toBeNull()
    })

    it('没有该行时静默无事发生（不抛错）', () => {
      expect(() => repo.markAutoCorrectAttempted('tmdb:999/s9e9', 7777)).not.toThrow()
    })

    it('写入新结论（覆盖同 item）把已评估标记清回 NULL —— 新测量=新机会', () => {
      repo.upsertVerifyResult(shifted)
      repo.markAutoCorrectAttempted('tmdb:100/s1e1', 7777)
      repo.upsertVerifyResult({ ...shifted, subtitleHash: 'hash-b', checkedAt: 9000 })
      expect(repo.getVerifyResult('tmdb:100/s1e1')).toMatchObject({
        verdict: 'shifted',
        subtitle_hash: 'hash-b',
        checked_at: 9000,
        auto_correct_attempted_at: null,
      })
    })
  })

  // #52（C5 收口）：unverifiable 写入时算好复检排期（recheck_at）与连续计数（streak）。
  describe('#52 unverifiable 复检排期与终态', () => {
    const DAY = 24 * 3_600_000
    const T0 = 1_000_000_000_000
    const unv = (over: Record<string, unknown> = {}) => ({
      itemId: 'tmdb:200/s1e1',
      verdict: 'unverifiable' as const,
      subtitlePath: '/m/e1.zh-Hans.srt',
      subtitleHash: 'hash-u',
      checkedAt: T0,
      reason: 'no_reference' as const,
      ...over,
    })

    it('确定性原因（audio_budget）写入即终态：recheck_at 为 null、streak=1', () => {
      repo.upsertVerifyResult(unv({ reason: 'audio_budget', detail: 'no reference source; audio: skipped: window ~230MB > budget 192MB' }))
      expect(repo.getVerifyResult('tmdb:200/s1e1')).toMatchObject({
        verdict: 'unverifiable',
        reason: 'audio_budget',
        recheck_at: null,
        unverifiable_streak: 1,
      })
    })

    it('环境型原因（no_reference）第 1 次写入排到 checkedAt + 7 天', () => {
      repo.upsertVerifyResult(unv())
      expect(repo.getVerifyResult('tmdb:200/s1e1')?.recheck_at).toBe(T0 + 7 * DAY)
    })

    it('环境型原因连续写入：第 3 次超过上限 → 收口为终态', () => {
      repo.upsertVerifyResult(unv({ checkedAt: T0 }))
      repo.upsertVerifyResult(unv({ checkedAt: T0 + 7 * DAY }))
      expect(repo.getVerifyResult('tmdb:200/s1e1')).toMatchObject({
        unverifiable_streak: 2, recheck_at: T0 + 14 * DAY,
      })
      repo.upsertVerifyResult(unv({ checkedAt: T0 + 14 * DAY }))
      expect(repo.getVerifyResult('tmdb:200/s1e1')).toMatchObject({
        unverifiable_streak: 3, recheck_at: null,
      })
    })

    it('换过字幕（哈希变了）→ streak 重置为 1 并重新排期（终态也重新开案）', () => {
      repo.upsertVerifyResult(unv({ reason: 'audio_budget' }))
      expect(repo.getVerifyResult('tmdb:200/s1e1')?.recheck_at).toBeNull()
      repo.upsertVerifyResult(unv({ checkedAt: T0 + DAY, subtitleHash: 'hash-u2' }))
      expect(repo.getVerifyResult('tmdb:200/s1e1')).toMatchObject({
        unverifiable_streak: 1,
        recheck_at: T0 + DAY + 7 * DAY,
      })
    })

    it('aligned/shifted 写入清空 reason / streak / recheck_at', () => {
      repo.upsertVerifyResult(unv())
      repo.upsertVerifyResult({ ...shifted, itemId: 'tmdb:200/s1e1' })
      expect(repo.getVerifyResult('tmdb:200/s1e1')).toMatchObject({
        verdict: 'shifted', reason: null, unverifiable_streak: 0, recheck_at: null,
      })
    })

    it('needsRecheck：到期 true / 未到期 false / 终态 false / 终态但哈希变了仍 true', () => {
      repo.upsertVerifyResult(unv({ checkedAt: T0 }))
      expect(repo.needsRecheck('tmdb:200/s1e1', '/m/e1.zh-Hans.srt', 'hash-u', T0 + 7 * DAY - 1)).toBe(false)
      expect(repo.needsRecheck('tmdb:200/s1e1', '/m/e1.zh-Hans.srt', 'hash-u', T0 + 7 * DAY)).toBe(true)
      // 终态（audio_weak）
      repo.upsertVerifyResult(unv({ itemId: 'tmdb:200/s1e2', reason: 'audio_weak' }))
      expect(repo.needsRecheck('tmdb:200/s1e2', '/m/e1.zh-Hans.srt', 'hash-u', T0 + 99 * DAY)).toBe(false)
      expect(repo.needsRecheck('tmdb:200/s1e2', '/m/e1.zh-Hans.srt', 'hash-new', T0 + 1)).toBe(true)
    })
  })
})
