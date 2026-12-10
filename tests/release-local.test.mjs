#!/usr/bin/env node
/**
 * `scripts/release-local.mjs` 的自检：`--dry-run`、错误分支与漂移分支，**不真的发布**。
 *
 * 真实发布要写 profile / 掉 pnpm install，不能在测试里跑；这里用 fake npm / fake node 沙盒把脚本跑完整
 * （首装 stale 内容触发漂移分支），钉住"计划里四步齐全、dry-run 不写文件、缺依赖明确失败、旧副本移进
 * tmpdir() 且不在 tarballDir 留安装副本"。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

const ROOT = resolve(import.meta.dirname, '..')
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version

/** 造一个临时 profile（依赖可选）。 */
function profileWith(dependency) {
	const base = mkdtempSync(join(tmpdir(), 'team-ops-release-'))
	const profile = join(base, 'profile')
	mkdirSync(profile)
	writeFileSync(
		join(profile, 'package.json'),
		JSON.stringify({ name: 'probe-profile', private: true, dependencies: dependency === undefined ? {} : { 'dsh-team-ops': dependency } }, null, 2) + '\n',
		'utf8',
	)
	return { base, profile }
}

function runRelease(args) {
	return spawnSync(process.execPath, [join(ROOT, 'scripts', 'release-local.mjs'), ...args], { encoding: 'utf8' })
}

test('release:local --dry-run：打印四步计划，且不写任何文件', () => {
	const { base, profile } = profileWith('file:/tmp/old-dsh-team-ops.tgz')
	const tarballDir = join(base, 'team-ops')
	try {
		const run = runRelease(['--dry-run', '--profile', profile, '--tarball-dir', tarballDir])
		assert.equal(run.status, 0, run.stderr)
		const out = run.stdout
		assert.ok(out.includes('dsh-team-ops-' + VERSION + '.tgz'), '计划里要有当前版本的 tarball 名：' + out)
		assert.ok(out.includes('npm pack'), '第一步：打包')
		assert.ok(out.includes('pnpm.mjs install'), '第三步：DSH 自带 pnpm 11 安装')
		assert.ok(out.includes('version == ' + VERSION), '第四步：核对安装副本版本')
		assert.ok(out.includes('未写任何文件'), 'dry-run 要明确说不写')
		assert.equal(existsSync(tarballDir), false, 'dry-run 不许创建 tarball 目录')
		assert.equal(JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8')).dependencies['dsh-team-ops'], 'file:/tmp/old-dsh-team-ops.tgz', 'dry-run 不许改 profile 依赖')
	} finally {
		rmSync(base, { recursive: true, force: true })
	}
})

test('release:local：profile 没有 dsh-team-ops 依赖 ⇒ 明确失败并指出先按 README 装', () => {
	const { base, profile } = profileWith(undefined)
	try {
		const run = runRelease(['--dry-run', '--profile', profile, '--tarball-dir', join(base, 'team-ops')])
		assert.equal(run.status, 1, '缺依赖要非零退出')
		assert.match(run.stderr, /dependencies 里没有 dsh-team-ops/, run.stderr)
		assert.match(run.stderr, /README「装」/, '要指路先装一次')
	} finally {
		rmSync(base, { recursive: true, force: true })
	}
})

/**
 * 造 fake npm / fake node：`npm pack` 只落一个空 tarball；node 假装 `pnpm install` ——
 * 首装写一份与仓库不同的 stale lib（同版本号，模拟 pnpm 缓存复用），二装把仓库 lib / 图标 / patch 复制进去。
 */
function fakeTools(base) {
	const bin = join(base, 'bin')
	mkdirSync(bin, { recursive: true })
	const npmPath = join(bin, 'npm')
	writeFileSync(npmPath, ['#!/bin/sh', 'set -e', 'dest="$3"', 'mkdir -p "$dest"', ': > "$dest/dsh-team-ops-' + VERSION + '.tgz"', ''].join('\n'), 'utf8')
	chmodSync(npmPath, 0o755)
	const pnpmPath = join(bin, 'pnpm.mjs')
	writeFileSync(pnpmPath, '// fake pnpm entry\n', 'utf8')
	const nodePath = join(bin, 'node')
	const source = `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const profile = process.cwd()
const repo = process.env.FAKE_REPO_ROOT
const installed = path.join(profile, 'node_modules', 'dsh-team-ops')
const marker = path.join(profile, '.fake-install-count')
const count = (fs.existsSync(marker) ? Number(fs.readFileSync(marker, 'utf8')) : 0) + 1
fs.writeFileSync(marker, String(count))
const version = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version
fs.rmSync(installed, { recursive: true, force: true })
fs.mkdirSync(path.join(installed, 'lib'), { recursive: true })
fs.writeFileSync(path.join(installed, 'package.json'), JSON.stringify({ name: 'dsh-team-ops', version }))
if (count === 1) {
	fs.writeFileSync(path.join(installed, 'lib', 'stale.js'), '// 首装缓存里的旧构建\\n')
} else {
	fs.cpSync(path.join(repo, 'lib'), path.join(installed, 'lib'), { recursive: true })
	for (const name of ['icon.svg', 'cordis.patch.yml']) {
		const from = path.join(repo, name)
		if (fs.existsSync(from)) fs.copyFileSync(from, path.join(installed, name))
	}
}
process.exit(0)
`
	writeFileSync(nodePath, source, 'utf8')
	chmodSync(nodePath, 0o755)
	return { bin, nodePath, pnpmPath }
}

test('release:local：首装 stale ⇒ 漂移分支把旧副本移进 tmpdir()，不在 tarballDir 留 installed-old', () => {
	const base = mkdtempSync(join(tmpdir(), 'team-ops-release-drift-'))
	const sandboxTmp = join(base, 'tmp')
	const sandboxHome = join(base, 'home')
	const profile = join(base, 'profile')
	const tarballDir = join(base, 'team-ops')
	mkdirSync(sandboxTmp, { recursive: true })
	mkdirSync(sandboxHome, { recursive: true })
	mkdirSync(profile, { recursive: true })
	writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'probe-profile', private: true, dependencies: { 'dsh-team-ops': 'file:/tmp/old-dsh-team-ops.tgz' } }, null, 2) + '\n', 'utf8')
	const { bin, nodePath, pnpmPath } = fakeTools(base)
	try {
		const run = spawnSync(
			process.execPath,
			[join(ROOT, 'scripts', 'release-local.mjs'), '--profile', profile, '--tarball-dir', tarballDir, '--node', nodePath, '--pnpm', pnpmPath],
			{
				encoding: 'utf8',
				env: { ...process.env, TMPDIR: sandboxTmp, HOME: sandboxHome, PATH: bin + ':' + (process.env.PATH ?? ''), FAKE_REPO_ROOT: ROOT },
			},
		)
		assert.equal(run.status, 0, '漂移分支应能走完并退出 0：' + run.stdout + '\n' + run.stderr)
		// ① 旧副本落在 tmpdir()/dsh-team-ops-npm-cache/installed-old/ 下（HD-016：不落 tarballDir）。
		const asideRoot = join(sandboxTmp, 'dsh-team-ops-npm-cache', 'installed-old')
		assert.equal(existsSync(asideRoot), true, 'aside 根目录要在 tmpdir() 下：' + run.stdout)
		const asides = readdirSync(asideRoot).filter((name) => /^dsh-team-ops-\d+$/.test(name))
		assert.equal(asides.length, 1, '应恰好移开一份旧副本：' + JSON.stringify(readdirSync(asideRoot)))
		const aside = join(asideRoot, asides[0])
		assert.ok(run.stdout.includes('已强制重装；旧副本移到了 ' + aside), '输出要点名 tmp 下的旧副本路径：' + run.stdout)
		assert.equal(existsSync(join(aside, 'lib', 'stale.js')), true, '移开的应是首装的旧 lib（stale 标记）')
		// ② tarballDir 下不得出现 installed-old（改回 tarballDir 的变异就死在这两条上）。
		assert.equal(existsSync(join(tarballDir, 'installed-old')), false, 'tarballDir 下不许留 installed-old：' + run.stdout)
		// ③ 强制重装后安装副本与仓库 lib / 图标 / patch 一致（diff -r 退出 0）。
		const installedDir = join(profile, 'node_modules', 'dsh-team-ops')
		assert.equal(JSON.parse(readFileSync(join(installedDir, 'package.json'), 'utf8')).version, VERSION)
		const diff = spawnSync('diff', ['-r', join(ROOT, 'lib'), join(installedDir, 'lib')], { encoding: 'utf8' })
		assert.equal(diff.status, 0, '强制重装后 lib 应与仓库副本逐文件一致：' + diff.stdout + diff.stderr)
		assert.equal(existsSync(join(installedDir, 'icon.svg')), true, '强制重装后图标也要在')
		// ④ 首装 + 强制重装各一次；漂移分支只走一次。
		assert.equal(readFileSync(join(profile, '.fake-install-count'), 'utf8'), '2', '应恰好安装两次')
	} finally {
		rmSync(base, { recursive: true, force: true })
	}
})
