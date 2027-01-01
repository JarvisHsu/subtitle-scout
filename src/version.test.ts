/**
 * 版本元数据一致性守卫（#53 / #54 / #55）。
 *
 * 这些断言不测业务逻辑，钉住的是三件「发版时最容易漏、且漏了没人发现」的事实：
 *  1. package.json 的 version 就是运行时 `APP_VERSION`/`APP_USER_AGENT` 的来源（单一来源）；
 *  2. package-lock.json 根包的 version 与 license 跟 package.json 同步（防「lock 还写 MIT/0.1.0」）；
 *  3. 生产源码里不再出现写死的 `subtitlescout vX.Y.Z` UA 字面量（防某处新增调用点又手抄旧版本）。
 * 发版时 tag 与 package.json 的校验在 .github/workflows/release.yml（tag 只在 CI 里有）。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_USER_AGENT, APP_VERSION } from './version.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  version: string
  license: string
}
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')) as {
  version: string
  packages: Record<string, { version?: string; license?: string }>
}

describe('版本元数据一致性（#53/#54/#55）', () => {
  it('APP_VERSION 来自 package.json', () => {
    expect(APP_VERSION).toBe(pkg.version)
  })

  it('APP_USER_AGENT 统一为 subtitlescout v<version>', () => {
    expect(APP_USER_AGENT).toBe(`subtitlescout v${pkg.version}`)
  })

  it('package-lock.json 根包 version 与 package.json 同步（#53/#55）', () => {
    expect(lock.version).toBe(pkg.version)
    expect(lock.packages['']?.version).toBe(pkg.version)
  })

  it('package-lock.json 根包 license 与 package.json 一致（#53）', () => {
    expect(pkg.license).toBe('AGPL-3.0-only')
    expect(lock.packages['']?.license).toBe(pkg.license)
  })

  it('生产源码不写死 subtitlescout vX.Y.Z 字面量（#54）', () => {
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name)
        if (statSync(p).isDirectory()) {
          walk(p)
        } else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) {
          const text = readFileSync(p, 'utf8')
          // 只扫 UA 字面量（单引号/双引号/反引号三种写法），不误伤注释里的历史说明。
          if (/['"`]subtitlescout v\d+\.\d+\.\d+/.test(text) && !p.endsWith('version.test.ts')) {
            offenders.push(p.slice(root.length + 1))
          }
        }
      }
    }
    walk(join(root, 'src'))
    expect(offenders).toEqual([])
  })
})
