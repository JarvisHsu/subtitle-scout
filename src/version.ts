/**
 * 应用版本号与对外 User-Agent 的**唯一来源**（#54）。
 *
 * 读的是仓库根 `package.json` 的 `version`：tsc 产物 `dist/version.js` 与源码
 * `src/version.ts` 都在仓库/镜像根的下一层，`../package.json` 两种运行形态都成立
 * （镜像 Dockerfile 运行时阶段已 `COPY package.json`，见 Dockerfile 阶段 3）。
 *
 * 发版时只改 `package.json` 一处：
 *  · `.github/workflows/release.yml` 校验 tag（去掉 `v`）与 `package.json` 的 version 一致，
 *    不一致直接失败（防「tag 到 v0.2.15、package.json 还写 0.2.0」再次发生，见 #55）；
 *  · `src/version.test.ts` 校验 `package-lock.json` 根包 version/license 与 `package.json`
 *    一致，并扫一遍生产源码不许再写死 `subtitlescout vX.Y.Z` 字面量（#53/#54）。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

function readPackageVersion(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as { version?: unknown }
  if (typeof pkg.version !== 'string' || pkg.version.trim() === '') {
    throw new Error('package.json 缺少有效的 version 字段')
  }
  return pkg.version.trim()
}

/** 当前构建的版本号（来自 package.json）。 */
export const APP_VERSION = readPackageVersion()

/** 需要声明客户端身份的服务（如 OpenSubtitles）统一使用的 User-Agent：`subtitlescout v<version>`。 */
export const APP_USER_AGENT = `subtitlescout v${APP_VERSION}`
