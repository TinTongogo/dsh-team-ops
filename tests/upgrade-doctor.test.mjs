#!/usr/bin/env node
/**
 * 升级兼容那一档的自检：**三档 conformance smoke + doctor 输出可复现 + repair 默认不写盘**。
 *
 * 判据与验收一一对应（见 `docs/design/upgrade-doctor-001.md` §六）：
 *   ① `scripts/conformance.mjs` 三档全过，且同一输入两次结果相同（可复现）；
 *   ② `scripts/doctor.mjs` 给版本 / 装载半边 / 能力矩阵缺失 / 状态文件可读性 / 修法五节，
 *      同一输入两次输出**逐字节相同**；读不到的东西写成「未取得 / 读不到」，不写成齐全；
 *   ③ `scripts/doctor.mjs --repair` **默认 dry-run**：目录、文件内容、mtime 全不变；
 *      `--write` 才动盘，且先改名备份（原字节保留）；
 *   ④ 三档数据与矩阵同源（每档缺失 ⊆ 矩阵，必需项一档都不缺）。
 *
 * 所有写盘都落在临时工作区；用户级记忆根由 `./isolate.mjs` 指到临时目录，不碰真实 `~/.dsh`。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import './isolate.mjs'

import { CAPABILITY_BY_SERVICE, HOST_CAPABILITIES, HOST_TIERS, tierOf } from '../lib/host-capabilities.js'
import { formatConformance, runConformance } from '../scripts/conformance.mjs'
import { formatDoctor, parseVersion, readHostVersion, runDoctor, runRepair, satisfiesRange } from '../scripts/doctor.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DESIGN = 'docs/design/upgrade-doctor-001.md'
/** 固定的宿主版本（测试不依赖本机装的是哪一版 DSH；探测另有专门用例）。 */
const HOST_VERSION = '0.2.2-rc.5'

/** 造一个空工作区（用例结束时删掉）。 */
async function workspace() {
	return mkdtemp(join(tmpdir(), 'dsh-doctor-test-'))
}

/** 目录快照：文件名 + 内容 + mtime（判"没写盘"要看这三样）。 */
async function snapshotOf(dir) {
	const names = (await readdir(dir)).sort()
	const files = []
	for (const name of names) {
		const path = join(dir, name)
		const info = await stat(path)
		files.push({ name, mtimeMs: info.mtimeMs, text: info.isFile() ? await readFile(path, 'utf8') : '' })
	}
	return files
}

/* ── ① 三档 smoke ───────────────────────────────────────────────────────── */

test('conformance：三档宿主形状 smoke 全过，且检查覆盖矩阵契约与降级分支', async () => {
	const result = await runConformance()
	assert.equal(result.ok, true, '三档里有一档失败：' + formatConformance(result))
	assert.deepEqual(
		result.tiers.map((tier) => tier.id),
		HOST_TIERS.map((tier) => tier.id),
		'档位顺序取自 HOST_TIERS（doctor / conformance / 测试同源）',
	)
	for (const tier of result.tiers) {
		assert.equal(tier.ok, true, `${tier.id} 有失败检查`)
		assert.ok(tier.checks.length >= 8, `${tier.id} 检查太少（${tier.checks.length} 条），覆盖不足`)
		for (const item of tier.checks) assert.equal(item.ok, true, `${tier.id} / ${item.name}：${item.detail}`)
	}
	// 三档必须覆盖任务里点名的那三个形状。
	assert.ok(result.tiers.some((tier) => tier.id === 'legacy-no-agent-teams'), '缺「旧宿主无 agentTeams」那一档')
	assert.ok(result.tiers.some((tier) => tier.id === 'host-0.2.2'), '缺「新宿主 0.2.2」那一档')
	assert.ok(HOST_TIERS.some((tier) => ['skills', 'goals', 'llm'].every((service) => tier.missing.includes(service))), '缺「缺 skills/goals/llm」那一档')
	assert.equal(result.counts.matrix, HOST_CAPABILITIES.length)
})

test('conformance：同一输入两次结果与文本逐字节相同（可复现）', async () => {
	const first = await runConformance()
	const second = await runConformance()
	assert.deepEqual(second, first, '两次 smoke 的结论必须一致（否则就是有未固定输入）')
	assert.equal(formatConformance(second), formatConformance(first))
})

test('conformance：作为脚本可跑（退出码 0 + --json 可解析）', () => {
	const run = spawnSync(process.execPath, [join(ROOT, 'scripts/conformance.mjs'), '--json'], { cwd: ROOT, encoding: 'utf8' })
	assert.equal(run.status, 0, 'conformance 脚本退出码应为 0：' + (run.stderr ?? ''))
	const parsed = JSON.parse(run.stdout)
	assert.equal(parsed.ok, true)
	assert.equal(parsed.tiers.length, HOST_TIERS.length)
})

test('三档数据与矩阵同源：缺失项都在矩阵里，且必需项一档都不缺', () => {
	const services = new Set(CAPABILITY_BY_SERVICE.keys())
	for (const tier of HOST_TIERS) {
		assert.ok(tier.id !== '', '档位必须有 id')
		assert.ok(tier.missing.length >= 0)
		for (const service of tier.missing) assert.ok(services.has(service), `${tier.id} 的缺失项 ${service} 不在矩阵里（漂移）`)
		const missingRequired = tier.missing.filter((service) => CAPABILITY_BY_SERVICE.get(service).required)
		assert.deepEqual(missingRequired, [], `${tier.id} 缺了必需项：${missingRequired.join('、')}`)
		assert.equal(tierOf(tier.id).id, tier.id, 'tierOf 要认每一档')
	}
	assert.equal(tierOf('no-such-tier'), null, '不认识的档位要回 null，不猜')
})

/* ── ② doctor ──────────────────────────────────────────────────────────── */

test('doctor：五节齐全，且同一输入两次输出逐字节相同', async () => {
	const dir = await workspace()
	try {
		const options = { workspace: dir, packageRoot: ROOT, tier: 'host-0.2.2', hostVersion: HOST_VERSION }
		const first = runDoctor(options)
		const second = runDoctor(options)
		assert.deepEqual(second, first, '同输入两次结果必须相等')
		assert.equal(formatDoctor(second), formatDoctor(first), '同输入两次文本必须相同（无时间戳/随机顺序）')
		const ids = first.sections.map((section) => section.id)
		assert.deepEqual(ids, ['version', 'halves', 'capabilities', 'state', 'fix'], '五节顺序固定：版本 / 装载半边 / 能力矩阵 / 状态文件 / 修法')
		const text = formatDoctor(first)
		for (const word of ['版本', '装载半边', '宿主能力矩阵', '状态文件可读性', '修法']) assert.ok(text.includes(word), '缺少章节：' + word)
		assert.equal(first.ok, true, '健康工作区 + 0.2.2 档不应有 error：' + text)
		assert.equal(first.exitCode, 0)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('doctor：三档都给缺失项与修法（按档模拟，不冒充本机实测）', async () => {
	const dir = await workspace()
	try {
		for (const tier of HOST_TIERS) {
			const result = runDoctor({ workspace: dir, packageRoot: ROOT, tier: tier.id, hostVersion: HOST_VERSION })
			assert.equal(result.tier, tier.id)
			const capabilities = result.sections.find((section) => section.id === 'capabilities').lines
			const text = capabilities.map((entry) => entry.text).join('\n')
			assert.ok(text.includes('按档位模拟') && text.includes('不是本机实测'), `${tier.id} 必须写明"这是模拟"`)
			for (const service of tier.missing) assert.ok(text.includes(`缺 ${service}`), `${tier.id} 没报缺 ${service}`)
			const fix = result.sections.find((section) => section.id === 'fix').lines.map((entry) => entry.text).join('\n')
			assert.ok(fix.includes('node scripts/conformance.mjs'), `${tier.id} 的修法要指向三档 smoke`)
			// 档位声明里没有的必需项缺失 ⇒ 该档不该出现 error（三档都指向受支持的形状）。
			assert.equal(result.ok, true, `${tier.id} 不应有 error：` + formatDoctor(result))
		}
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('doctor：读不到就如实说（坏工作区 / 宿主版本未取得 / 不认识的档位）', async () => {
	const dir = await workspace()
	try {
		const missingWorkspace = join(dir, 'nope')
		const result = runDoctor({ workspace: missingWorkspace, packageRoot: ROOT, tier: 'host-0.2.2', hostVersion: HOST_VERSION })
		const state = result.sections.find((section) => section.id === 'state').lines.map((entry) => entry.text).join('\n')
		assert.ok(state.includes('读不到'), '工作区读不到要明写「读不到」：' + state)
		assert.equal(result.ok, false, '工作区读不到应计 error（不是"状态文件都为 0"）')
		assert.equal(result.exitCode, 1)

		// 宿主版本读不到：写「未取得」，不猜版本；其余章节照常出读数。
		const unreadable = runDoctor({ workspace: dir, packageRoot: ROOT, tier: 'host-0.2.2', hostVersion: null })
		const version = unreadable.sections.find((section) => section.id === 'version').lines.map((entry) => entry.text).join('\n')
		assert.ok(version.includes('未取得'), '宿主版本未取得要写明：' + version)
		assert.equal(unreadable.ok, true, '版本未取得只降级为注意，不算 error')

		// 不认识的档位：当场报错并列出可选档。
		const badTier = runDoctor({ workspace: dir, packageRoot: ROOT, tier: 'no-such-tier', hostVersion: HOST_VERSION })
		const capabilities = badTier.sections.find((section) => section.id === 'capabilities').lines.map((entry) => entry.text).join('\n')
		assert.ok(capabilities.includes('没有这一档'), capabilities)
		assert.equal(badTier.exitCode, 1)

		// 读 asar 也读不到时同样如实说（不编一个版本号）。
		const host = readHostVersion(join(dir, 'no-such-app.asar'))
		assert.equal(host.version, null)
		assert.ok(String(host.reason).includes('不在') || String(host.reason).includes('失败'), '读不到要写原因：' + host.reason)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('doctor：坏状态文件报「坏文件」并指向 repair', async () => {
	const dir = await workspace()
	try {
		await mkdir(join(dir, '.ops'), { recursive: true })
		await writeFile(join(dir, '.ops', 'human.json'), '{oops', 'utf8')
		await writeFile(join(dir, '.ops', 'roles.json'), '[1,2]', 'utf8')
		const result = runDoctor({ workspace: dir, packageRoot: ROOT, tier: 'host-0.2.2', hostVersion: HOST_VERSION })
		const state = result.sections.find((section) => section.id === 'state').lines
		const broken = state.filter((entry) => entry.level === 'error')
		assert.equal(broken.length, 2, '两份坏文件都应报 error：' + JSON.stringify(state))
		assert.ok(broken.every((entry) => entry.text.includes('坏文件') && entry.text.includes('--repair')), '坏文件行要给 repair 修法')
		assert.equal(result.exitCode, 1)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('doctor：--release 发布检查覆盖版本号 / engines / bundle / changelog，且不改 package.json', async () => {
	const dir = await workspace()
	try {
		const manifestBefore = await readFile(join(ROOT, 'package.json'), 'utf8')
		const result = runDoctor({ workspace: dir, packageRoot: ROOT, tier: 'host-0.2.2', hostVersion: HOST_VERSION, release: true })
		const release = result.sections.find((section) => section.id === 'release')
		assert.ok(release !== undefined, '--release 要有发布检查章节')
		const text = release.lines.map((entry) => entry.text).join('\n')
		for (const word of ['版本号', 'engines', 'bundle', 'changelog']) assert.ok(text.includes(word), '发布检查缺：' + word)
		assert.equal(result.ok, true, '本仓库的发布面应无 error：' + formatDoctor(result))
		const manifestAfter = await readFile(join(ROOT, 'package.json'), 'utf8')
		assert.equal(manifestAfter, manifestBefore, 'doctor 只读：不许改 package.json（含版本号）')
		assert.ok(!manifestAfter.includes('"version": "0.0.0"'))
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

/* ── ③ repair ──────────────────────────────────────────────────────────── */

test('repair：默认 dry-run 不写盘（目录 / 内容 / mtime 全不变）', async () => {
	const dir = await workspace()
	try {
		await mkdir(join(dir, '.ops'), { recursive: true })
		await writeFile(join(dir, '.ops', 'human.json'), '{bad json', 'utf8')
		await writeFile(join(dir, '.ops', 'roster.json'), '{"version":1,"hidden":[]}', 'utf8')
		const before = await snapshotOf(join(dir, '.ops'))
		const result = runRepair({ workspace: dir })
		assert.equal(result.dryRun, true, 'repair 默认必须是 dry-run')
		assert.equal(result.ok, true)
		assert.equal(result.actions.length, 1, '只报坏文件：' + JSON.stringify(result.actions))
		assert.equal(result.actions[0].action, 'quarantine')
		assert.ok(result.text.includes('dry-run') && result.text.includes('human.json'))
		const after = await snapshotOf(join(dir, '.ops'))
		assert.deepEqual(after, before, 'dry-run 不许动盘（文件名 / 内容 / mtime 都要一致）')
		assert.ok(!existsSync(join(dir, '.ops', 'human.json.broken-x')), 'dry-run 不许产生备份文件')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('repair：--write 先把坏文件改名备份（原字节保留），再让读路径按空状态读', async () => {
	const dir = await workspace()
	try {
		await mkdir(join(dir, '.ops'), { recursive: true })
		const original = '{bad json 原字节'
		await writeFile(join(dir, '.ops', 'human.json'), original, 'utf8')
		const result = runRepair({ workspace: dir, write: true })
		assert.equal(result.dryRun, false)
		assert.equal(result.ok, true)
		const action = result.actions.find((item) => item.action === 'quarantine')
		assert.ok(action !== undefined, '坏文件要有 quarantine 动作')
		assert.ok(action.backup.includes('.broken-'), '备份名要带 .broken- 时间戳：' + action.backup)
		assert.equal(existsSync(join(dir, '.ops', 'human.json')), false, '坏文件要移出读路径（文件不在 = 没记过 = 空状态）')
		assert.equal(await readFile(action.backup, 'utf8'), original, '备份必须是原字节一字不动')
		// 修完之后 doctor 不再报坏文件。
		const doctor = runDoctor({ workspace: dir, packageRoot: ROOT, tier: 'host-0.2.2', hostVersion: HOST_VERSION })
		assert.equal(doctor.ok, true, '修完之后不应再有 error：' + formatDoctor(doctor))
		// 再跑一次 repair：没有坏文件 ⇒ 不动盘。
		const again = runRepair({ workspace: dir, write: true })
		assert.equal(again.actions.length, 0, '没有坏文件时 repair 不该有动作')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('repair：读不到的文件不修（读不到就没法备份，如实写 skip）', async () => {
	const dir = await workspace()
	try {
		await mkdir(join(dir, '.ops'), { recursive: true })
		// 用"是目录"冒充读不成的文件（跨平台稳定，不依赖 chmod 语义）。
		await mkdir(join(dir, '.ops', 'human.json'), { recursive: true })
		const result = runRepair({ workspace: dir })
		const skip = result.actions.find((item) => item.action === 'skip')
		assert.ok(skip !== undefined, '不是普通文件要报 skip：' + JSON.stringify(result.actions))
		assert.ok(String(skip.note).includes('不修'))
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

/* ── 版本比较的最小语义 ─────────────────────────────────────────────────── */

test('版本比较：engines 那两种范围写得对（含预发布）', () => {
	assert.equal(satisfiesRange('0.2.2-rc.5', '^0.2.2-rc.2'), true, 'rc.5 满足 ^0.2.2-rc.2')
	assert.equal(satisfiesRange('0.2.2', '^0.2.2-rc.2'), true, '正式版满足包含 rc 下限的 ^')
	assert.equal(satisfiesRange('0.2.1', '^0.2.2-rc.2'), false, '0.2.1 低于下限')
	assert.equal(satisfiesRange('0.3.0', '^0.2.2-rc.2'), false, '^0.2 的上界是 0.3.0')
	assert.equal(satisfiesRange('v25.9.0', '^22.19.0 || >=24.0.0'), true, 'node 范围 || 分支')
	assert.equal(satisfiesRange('22.0.0', '^22.19.0 || >=24.0.0'), false)
	assert.equal(satisfiesRange('not-a-version', '^1.0.0'), null, '解析不了要回 null（无法核对），不冒充满足')
	assert.deepEqual(parseVersion('v1.2.3-rc.1+build'), { main: [1, 2, 3], pre: ['rc', '1'] })
})

/* ── 设计稿在不在（产物形态之一） ──────────────────────────────────────── */

test('设计稿：三档矩阵 / doctor / repair / 发布检查四块都在', async () => {
	const text = await readFile(join(ROOT, DESIGN), 'utf8')
	for (const word of ['三档兼容矩阵', 'doctor', 'repair', '发布检查清单']) assert.ok(text.includes(word), '设计稿缺：' + word)
	for (const id of HOST_TIERS.map((tier) => tier.id)) assert.ok(text.includes(id), '设计稿缺档位：' + id)
})
