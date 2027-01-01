#!/usr/bin/env node
// scripts/check-version.mjs —— 版本一致性门禁（#53 / #55）。
//
// 钉住两件事，防漂移：
//   1) package-lock.json 根包的 version / license 必须与 package.json 同步（曾停留在 0.1.0 / MIT）；
//   2) 在 tag 构建（GITHUB_REF_TYPE=tag，GITHUB_REF_NAME=vX.Y.Z）时，tag 去掉前缀 v 必须等于
//      package.json 的 version（曾连发 16 个 tag 而 package.json 还写 0.2.0）。
//
// 用法：node scripts/check-version.mjs（本地无 GITHUB_REF_TYPE 时只查 lock 同步，不查 tag）。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
const lockRoot = lock.packages?.[''] ?? {}
const errors = []

if (lock.version !== pkg.version) {
  errors.push(`package-lock.json 顶层 version=${lock.version} 与 package.json version=${pkg.version} 不一致`)
}
if (lockRoot.version !== pkg.version) {
  errors.push(`package-lock.json packages[""].version=${lockRoot.version} 与 package.json version=${pkg.version} 不一致`)
}
if (lockRoot.license !== pkg.license) {
  errors.push(`package-lock.json packages[""].license=${lockRoot.license} 与 package.json license=${pkg.license} 不一致`)
}

const refType = process.env.GITHUB_REF_TYPE
const refName = process.env.GITHUB_REF_NAME ?? ''
if (refType === 'tag') {
  const tagVersion = refName.replace(/^v/, '')
  if (!refName.startsWith('v') || tagVersion !== pkg.version) {
    errors.push(`tag ${refName} 对应版本 ${tagVersion} 与 package.json version=${pkg.version} 不一致：发版前把 package.json 与 package-lock.json 升到同一版本，或用与当前 version 一致的 tag`)
  }
}

if (errors.length > 0) {
  for (const e of errors) {
    console.error(`✗ ${e}`)
    if (process.env.GITHUB_ACTIONS === 'true') console.log(`::error::${e}`)
  }
  process.exit(1)
}
console.log(`✓ 版本一致：package.json=${pkg.version} (${pkg.license})${refType === 'tag' ? `，tag=${refName}` : ''}`)
