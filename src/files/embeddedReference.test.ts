import { describe, it, expect } from 'vitest'
import type { execFile as nodeExecFile } from 'node:child_process'
import { probeEmbeddedLastCueSec, lastSrtCueEndSec } from './embeddedReference.js'

type ExecCb = (err: Error | null, stdout: string, stderr?: string) => void

function mkExec(handler: (bin: string, args: string[]) => { out?: string; err?: Error }): typeof nodeExecFile {
  const fn = (bin: string, args: string[], _opts: unknown, cb: ExecCb): unknown => {
    const r = handler(bin, args)
    if (r.err) cb(r.err, '', '')
    else cb(null, r.out ?? '', '')
    return {}
  }
  return fn as unknown as typeof nodeExecFile
}

const PROBE_OK = (streams: unknown[]) => JSON.stringify({ streams })

describe('lastSrtCueEndSec', () => {
  it('取最晚的 cue 结束时间，兼容逗号/点毫秒', () => {
    const srt = [
      '1', '00:00:01,000 --> 00:00:02,500', 'hi', '',
      '2', '00:48:25,542 --> 00:48:27,917', 'end', '',
      '3', '00:01:00.200 --> 00:01:02.999', 'x', '',
    ].join('\n')
    expect(lastSrtCueEndSec(srt)).toBe(2907.9)
  })

  it('没有 cue → null', () => {
    expect(lastSrtCueEndSec('not a subtitle')).toBeNull()
    expect(lastSrtCueEndSec('')).toBeNull()
  })
})

describe('probeEmbeddedLastCueSec（#35 内嵌字幕参照）', () => {
  it('多条文本轨取最大值；图片轨跳过；带 -ss -copyts 从候选末句前 60 秒开始抽', async () => {
    const calls: string[][] = []
    const exec = mkExec((bin, args) => {
      calls.push(args)
      if (args.includes('-show_streams')) {
        return { out: PROBE_OK([
          { codec_name: 'subrip', tags: { language: 'eng' } },
          { codec_name: 'hdmv_pgs_subtitle', tags: { language: 'chi' } },
          { codec_name: 'subrip', tags: { language: 'eng', title: 'SDH' } },
        ]) }
      }
      const map = args[args.indexOf('-map') + 1]
      if (map === '0:s:0') return { out: '1\n00:48:20,750 --> 00:48:22,250\nA\n\n2\n00:48:25,542 --> 00:48:27,917\nB\n' }
      if (map === '0:s:2') return { out: '1\n00:48:25,000 --> 00:48:27,000\nC\n' }
      return { out: '' }
    })
    const r = await probeEmbeddedLastCueSec('/v.mkv', 2847.9, { execFileImpl: exec, ffprobePath: '/usr/bin/ffprobe', ffmpegPath: '/usr/bin/ffmpeg' })
    expect(r).toEqual({ available: true, lastCueSec: 2907.9 })
    const maps = calls.filter((a) => a.includes('-map')).map((a) => a[a.indexOf('-map') + 1])
    expect(maps).toEqual(['0:s:0', '0:s:2']) // 图片轨 0:s:1 没被调用
    for (const a of calls.filter((x) => x.includes('-map'))) {
      expect(a).toContain('-copyts')
      expect(a[a.indexOf('-ss') + 1]).toBe('2847.9')
      expect(a).toContain('pipe:1')
    }
  })

  it('全图片轨 / 无字幕轨 → available=false（不跑 ffmpeg）', async () => {
    let ffmpegCalls = 0
    const exec = mkExec((_bin, args) => {
      if (args.includes('-show_streams')) {
        return { out: PROBE_OK([{ codec_name: 'hdmv_pgs_subtitle' }, { codec_name: 'dvd_subtitle' }]) }
      }
      ffmpegCalls++
      return { out: '' }
    })
    expect(await probeEmbeddedLastCueSec('/v.mkv', 100, { execFileImpl: exec })).toEqual({ available: false, lastCueSec: null })
    expect(ffmpegCalls).toBe(0)

    const execEmpty = mkExec(() => ({ out: PROBE_OK([]) }))
    expect(await probeEmbeddedLastCueSec('/v.mkv', 100, { execFileImpl: execEmpty })).toEqual({ available: false, lastCueSec: null })
  })

  it('ffprobe 失败 / 超时 → available=false（不能当成「片尾无对白」）', async () => {
    const exec = mkExec(() => ({ err: new Error('ETIMEDOUT') }))
    expect(await probeEmbeddedLastCueSec('/v.mkv', 100, { execFileImpl: exec })).toEqual({ available: false, lastCueSec: null })
  })

  it('任一文本轨抽取失败 → available=false（保守退回旧门槛）', async () => {
    const exec = mkExec((_bin, args) => {
      if (args.includes('-show_streams')) {
        return { out: PROBE_OK([{ codec_name: 'subrip' }, { codec_name: 'subrip' }]) }
      }
      const map = args[args.indexOf('-map') + 1]
      if (map === '0:s:0') return { out: '1\n00:00:01,000 --> 00:00:02,000\nA\n' }
      return { err: new Error('boom') }
    })
    expect(await probeEmbeddedLastCueSec('/v.mkv', 0, { execFileImpl: exec })).toEqual({ available: false, lastCueSec: null })
  })

  it('文本轨 fromSec 之后没有任何 cue（空输出）→ available=true, lastCueSec=null', async () => {
    const exec = mkExec((_bin, args) => {
      if (args.includes('-show_streams')) return { out: PROBE_OK([{ codec_name: 'subrip' }]) }
      return { out: '' }
    })
    expect(await probeEmbeddedLastCueSec('/v.mkv', 100, { execFileImpl: exec })).toEqual({ available: true, lastCueSec: null })
  })

  it('有输出但解析不出时间 → available=false', async () => {
    const exec = mkExec((_bin, args) => {
      if (args.includes('-show_streams')) return { out: PROBE_OK([{ codec_name: 'subrip' }]) }
      return { out: 'garbage' }
    })
    expect(await probeEmbeddedLastCueSec('/v.mkv', 100, { execFileImpl: exec })).toEqual({ available: false, lastCueSec: null })
  })
})
