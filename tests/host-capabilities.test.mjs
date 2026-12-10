#!/usr/bin/env node
/**
 * U-19 宿主能力矩阵的一致性 / 探测 / 诊断输出测试。
 *
 * 三组判据：
 *   ① **双向一致性**：`lib/` + `team/` 源码里用到的服务（`ctx.get('X')` / `serviceOf('X')` /
 *      成员后端的 `get('X')` / `ctx.inject` 声明 / host 的 `NEEDED` 与 agent-name 的候选键）
 *      == `lib/host-capabilities.js` 的矩阵 —— 漏登（源码有、矩阵没有）与虚登（矩阵有、源码没用）都红；
 *   ② **探测行为**：齐全 / 缺一个 / 探测抛错 / 没有 `ctx.get` 四种输入下 `capabilityFindings` 都不抛，
 *      行文含服务名与一句后果；
 *   ③ **启动自检**：缺服务时 `reportCapabilityFindings` 打**一行**（warn），齐全时零输出；
 *      宿主行确实在团队能力挂载成功后调用它（源码钉住，防"写了没接"）。
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { CAPABILITY_BY_SERVICE, HOST_CAPABILITIES, capabilityFindings, capabilitySummaryLine, reportCapabilityFindings } from '../lib/host-capabilities.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (file) => readFileSync(join(ROOT, file), 'utf8')

/** 扫 `lib/` 与 `team/`（排除前端单文件 `board-view.client.js`）里用到的宿主服务。 */
function discoveredServices() {
	const files = []
	const walk = (dir) => {
		for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
			if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
			const rel = `${dir}/${entry.name}`
			if (entry.isDirectory()) walk(rel)
			else if (entry.name.endsWith('.js') && rel !== 'lib/board-view.client.js') files.push(rel)
		}
	}
	walk('lib')
	walk('team')
	const found = new Map()
	const add = (service, file) => {
		if (typeof service !== 'string' || service === '') return
		if (!found.has(service)) found.set(service, new Set())
		found.get(service).add(file)
	}
	const quotedList = (list) => [...(list ?? '').matchAll(/['"]([A-Za-z][A-Za-z0-9_]*)['"]/g)].map((match) => match[1])
	for (const file of files) {
		const source = read(file)
		for (const match of source.matchAll(/ctx\??\.get\(\s*['"]([A-Za-z][A-Za-z0-9_]*)['"]/g)) add(match[1], file)
		// 同义写法：`ctx.get?.('x')`、`ctx['get']('x')`、`ctx?.['get']('x')`。
		for (const match of source.matchAll(/ctx\??\.get\?\.\(\s*['"]([A-Za-z][A-Za-z0-9_]*)['"]/g)) add(match[1], file)
		for (const match of source.matchAll(/ctx\??\[\s*['"]get['"]\s*\]\s*\(\s*['"]([A-Za-z][A-Za-z0-9_]*)['"]/g)) add(match[1], file)
		// 单参 `serviceOf('x')`（host / polish）与两参 `serviceOf(ctx, 'x')`（member-context-routes）都要扫。
		for (const match of source.matchAll(/serviceOf\(\s*['"]([A-Za-z][A-Za-z0-9_]*)['"]/g)) add(match[1], file)
		for (const match of source.matchAll(/serviceOf\(\s*[A-Za-z_$][\w$]*\s*,\s*['"]([A-Za-z][A-Za-z0-9_]*)['"]/g)) add(match[1], file)
		for (const match of source.matchAll(/Reflect\.get\(\s*ctx\s*,\s*['"]([A-Za-z][A-Za-z0-9_]*)['"]/g)) add(match[1], file)
		for (const match of source.matchAll(/export const inject = \[([^\]]*)\]/g)) for (const service of quotedList(match[1])) add(service, file)
		if (file === 'team/member-backend.js') {
			for (const match of source.matchAll(/\bget\(\s*['"]([A-Za-z][A-Za-z0-9_]*)['"]/g)) add(match[1], file)
		}
		if (file === 'lib/board-view.host.js') {
			const needed = /const NEEDED = \[([^\]]*)\]/.exec(source)
			for (const service of quotedList(needed?.[1])) add(service, file)
		}
		if (file === 'lib/agent-name.js') {
			const keys = /for \(const key of \[([^\]]*)\]\)/.exec(source)
			for (const service of quotedList(keys?.[1])) add(service, file)
		}
	}
	return found
}

/** 去掉行注释与块注释（属性反查用：注释里的 `ctx.x` 不是用法）。 */
function stripComments(source) {
	return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

/** 源码里以**属性**形式用到的 `ctx.<name>`（含 `ctx?.<name>`）；注释里的不算。 */
function propertyUsedServices() {
	const files = []
	const walk = (dir) => {
		for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
			if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
			const rel = `${dir}/${entry.name}`
			if (entry.isDirectory()) walk(rel)
			else if (entry.name.endsWith('.js') && rel !== 'lib/board-view.client.js') files.push(rel)
		}
	}
	walk('lib')
	walk('team')
	const found = new Map()
	for (const file of files) {
		const source = stripComments(read(file))
		for (const match of source.matchAll(/\bctx\??\.([A-Za-z_$][\w$]*)/g)) {
			if (!found.has(match[1])) found.set(match[1], new Set())
			found.get(match[1]).add(file)
		}
	}
	return found
}

/** cordis ctx 自身的成员（不是宿主服务），属性反查时排除。 */
const CORE_CTX_MEMBERS = new Set(['get', 'effect', 'on', 'off', 'logger', 'root', 'scope', 'reflect', 'inject', 'set', 'provide', 'dispose', 'extend'])

test('观察 2 反查：`ctx.<service>` 直接属性用法也落在矩阵里（核心成员之外无漏登）', () => {
	const propertyUsed = propertyUsedServices()
	const registered = new Set(HOST_CAPABILITIES.map((entry) => entry.service))
	const unexpected = [...propertyUsed.keys()].filter((name) => !CORE_CTX_MEMBERS.has(name) && !registered.has(name))
	assert.deepEqual(unexpected, [], '这些 `ctx.<name>` 属性用法不是矩阵里的服务（漏登或误写）：' + unexpected.join('、'))
	// 反向：矩阵里每项至少有一种用法（get 形式由上面用例覆盖；这里只补“属性形式也算用法”的那几项）。
	const getUsed = discoveredServices()
	for (const entry of HOST_CAPABILITIES) {
		assert.ok(getUsed.has(entry.service) || propertyUsed.has(entry.service), entry.service + ' 在源码里没有任何用法（get 或属性）')
	}
})

test('矩阵每项字段齐全、users 文件真实存在、服务名唯一', () => {
	assert.ok(HOST_CAPABILITIES.length >= 10, '矩阵条目太少，检查可能失效：' + HOST_CAPABILITIES.length)
	assert.equal(CAPABILITY_BY_SERVICE.size, HOST_CAPABILITIES.length, '服务名不许重复')
	for (const entry of HOST_CAPABILITIES) {
		assert.equal(typeof entry.service, 'string')
		assert.equal(typeof entry.required, 'boolean', entry.service + ' 必须显式标 required')
		assert.ok(Array.isArray(entry.users) && entry.users.length > 0, entry.service + ' 要列出 users')
		for (const user of entry.users) {
			assert.ok(statSync(join(ROOT, user)).isFile(), `矩阵 users 指向不存在的文件：${entry.service} → ${user}`)
		}
		assert.ok(typeof entry.fallback === 'string' && entry.fallback !== '', entry.service + ' 要有 fallback')
		assert.ok(typeof entry.consequence === 'string' && entry.consequence.endsWith('。'), entry.service + ' 的 consequence 应是一句话（以句号收尾）')
	}
})

test('双向一致性（含两参 serviceOf 与 ctx.get 同义写法）：源码用到的服务 == 矩阵（漏登 / 虚登都红）', () => {
	const found = discoveredServices()
	const used = [...found.keys()].sort()
	const registered = HOST_CAPABILITIES.map((entry) => entry.service).sort()
	assert.deepEqual(used, registered, '源码用法与矩阵不一致：漏登 = ' + used.filter((name) => !registered.includes(name)).join('、') + '；虚登 = ' + registered.filter((name) => !used.includes(name)).join('、'))
	// users 与真实用点对得上（至少一个登记文件确实提到该服务；注入类服务由 host/inject 命中）。
	for (const entry of HOST_CAPABILITIES) {
		const files = found.get(entry.service)
		assert.ok(files !== undefined, entry.service + ' 在源码里没有任何用点')
		assert.ok([...files].some((file) => entry.users.includes(file)), `${entry.service} 的 users 与真实用点对不上：矩阵 ${entry.users.join(',')} vs 源码 ${[...files].join(',')}`)
	}
})

test('探测行为：齐全 / 缺一个 / 探测抛错 / 没有 ctx.get，都不抛且行文可读', () => {
	// ① 齐全：零 findings。
	const all = Object.fromEntries(HOST_CAPABILITIES.map((entry) => [entry.service, {}]))
	const full = { get: (name) => all[name], logger: { warn() {} } }
	assert.deepEqual(capabilityFindings(full), [])
	assert.equal(capabilitySummaryLine([]), null)

	// ② 缺一个可选服务：一行可读，含服务名与后果。
	const missing = { ...all }
	delete missing.llm
	const partial = { get: (name) => missing[name], logger: { warn() {} } }
	const partialFindings = capabilityFindings(partial)
	assert.equal(partialFindings.length, 1)
	assert.equal(partialFindings[0].service, 'llm')
	assert.equal(partialFindings[0].status, 'missing')
	assert.match(partialFindings[0].line, /llm/)
	assert.match(partialFindings[0].line, /润色/, '要带上一句用户后果：' + partialFindings[0].line)
	const summary = capabilitySummaryLine(partialFindings)
	assert.match(summary, /宿主能力缺 1 项/)
	assert.match(summary, /llm/)

	// ③ 探测抛错：当成缺失如实报，不把异常冒出去。
	const throwing = { get: (name) => { if (name === 'goals') throw new Error('boom'); return all[name] }, logger: { warn() {} } }
	const thrown = capabilityFindings(throwing)
	assert.equal(thrown.length, 1)
	assert.equal(thrown[0].service, 'goals')
	assert.equal(thrown[0].status, 'threw')
	assert.match(thrown[0].line, /探测抛错：boom/)

	// ④ 没有 ctx.get：全部视为缺失，但不抛。
	assert.equal(capabilityFindings({}).length, HOST_CAPABILITIES.length)
	assert.equal(capabilityFindings(undefined).length, HOST_CAPABILITIES.length)
})

test('启动自检：缺失时打一行摘要（含服务名 + 后果），齐全时零输出', () => {
	const all = Object.fromEntries(HOST_CAPABILITIES.map((entry) => [entry.service, {}]))
	const lines = []
	const missing = { ...all }
	delete missing.skills
	const partial = { get: (name) => missing[name], logger: { warn: (line) => lines.push(line) } }
	const findings = reportCapabilityFindings(partial)
	assert.equal(findings.length, 1)
	assert.equal(lines.length, 1, '只许打一行摘要：' + JSON.stringify(lines))
	assert.match(lines[0], /\[dsh-team-ops\]/)
	assert.match(lines[0], /skills/)
	assert.match(lines[0], /没有技能注册表/, '摘要要带一句后果：' + lines[0])

	const quiet = []
	const full = { get: (name) => all[name], logger: { warn: (line) => quiet.push(line) } }
	assert.deepEqual(reportCapabilityFindings(full), [])
	assert.deepEqual(quiet, [], '齐全时不许刷屏：' + JSON.stringify(quiet))
})

test('宿主行确实在团队能力挂载成功后调用能力自检（防"写了没接"）', () => {
	const host = read('lib/board-view.host.js')
	assert.match(host, /import \{ reportCapabilityFindings \} from '\.\/host-capabilities\.js'/, '宿主行要 import 自检入口')
	assert.match(host, /reportCapabilityFindings\(child\)/, '自检要拿引擎看到的同一个子 ctx（ctx.inject 回调给的那个）探测')
	// 调用点在 applyGateEngine / applyRuntimeEngine 之后（同一段 ctx.inject 回调里）。
	const gateAt = host.indexOf('applyGateEngine(child)')
	const runtimeAt = host.indexOf('applyRuntimeEngine(child', gateAt)
	const reportAt = host.indexOf('reportCapabilityFindings(child)', runtimeAt)
	assert.ok(reportAt > runtimeAt, '调用点要在两个引擎 apply 之后')
})
