#!/usr/bin/env node
/**
 * **0.30.1 三项行为优化**的回归用例（新建文件，避免与 9k 行的 `team-ops.test.mjs` 冲突）。
 *
 * 三项（设计依据：`docs/architecture/architecture-review-0.30.0.md` 的 §1 e/f 与 §4）：
 *   ① **f 装载**：团队能力改用宿主支持的 `ctx.inject(deps, callback)`（不再 Proxy / `ctx.get` /
 *      250ms×20s 轮询）；服务 20 秒未到只 warn 一次；两个引擎的幂等闸从 `WeakSet` 改为
 *      **可随子 fiber 释放的 WeakMap + ctx.effect**（否则依赖变化重跑会被旧闸挡住）。
 *   ② **e 门禁**：成员 agent 的原生写工具（`team_task_create` / `team_task_update`）用
 *      `agent.ctx.tools.restrict` 收窄，保留原生的查询；协调者不动；未知工具名 / 拿不到 scoped ctx
 *      只 catch + warn 一次（退化到策略）。
 *   ③ **角色停用接线**：`.ops/roles.json` 的停用真的拦 —— `member_defaults` 不列、`member_spawn`
 *      可读拒绝、面板 `/members` 的 `defaults` 不列；但 `defaultRosterOf` 的通用语义不变
 *      （它还被「角色是否存在」与记忆 roleIds 用）。
 *
 * 隔离：与其余自检同一处（`tests/isolate.mjs` 设临时 `DSH_HOME` / `DSH_TEAM_OPS_ROLES`）。
 */
import { ISOLATION_PREFIX, resetIsolatedHome } from './isolate.mjs'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, mock, test } from 'node:test'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (file) => readFileSync(join(ROOT, file), 'utf8')

beforeEach(resetIsolatedHome)

// ── 假件 ─────────────────────────────────────────────────────────────────────

/** 真文件系统之上的最小 `ctx.fs`（只实现账本读路径用到的那几个方法）。 */
function makeFs() {
	const pathOf = (target) => (typeof target === 'string' ? target : target?.path)
	return {
		async resolve(path) {
			return { path, displayPath: path }
		},
		async stat(target) {
			try {
				const info = statSync(pathOf(target))
				return { type: info.isDirectory() ? 'directory' : 'file', size: info.size }
			} catch (error) {
				if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined
				throw error
			}
		},
		async readText(target) {
			return readFileSync(pathOf(target), 'utf8')
		},
		async listDir() {
			return []
		},
		async writeText(target, data) {
			writeFileSync(pathOf(target), data)
		},
		processPath(target) {
			return pathOf(target)
		},
	}
}

function freshWorkspace() {
	assert.ok(ISOLATION_PREFIX !== '', '隔离前缀必须已生效（见 tests/isolate.mjs）')
	const workspace = mkdtempSync(join(tmpdir(), 'team-ops-opt-'))
	mkdirSync(join(workspace, '.ops'), { recursive: true })
	return workspace
}

/** 一个会话/Agent 桩：`workspaceRootOf` 只读 `session.header.cwd`；`parentSession` 决定它在队里的身份。 */
function makeAgent(workspace, id, { parentSession } = {}) {
	return { id, session: { header: { id, cwd: workspace, ...(parentSession === undefined ? {} : { parentSession }) } } }
}

/**
 * 宿主行 `apply` 的假 ctx：`ctx.inject(deps, callback)` 照 cordis 的语义**依赖齐了立刻回调**
 * （回调拿到子 ctx —— 依赖服务在子 ctx 上是属性，`get` 也读得到）。
 * @param {{ services?: object, invokeInject?: boolean }} options - `services` 覆盖默认服务；
 *   `invokeInject: false` 模拟"服务 20 秒仍未齐"（回调永不触发）。
 */
function makeHostCtx({ services = {}, invokeInject = true } = {}) {
	const registered = []
	const sections = []
	const warnings = []
	const injectCalls = []
	const handlers = new Map()
	const servicesAll = {
		tools: {
			register(tool) {
				registered.push(tool?.name)
				return () => {}
			},
			textTool: (spec) => spec,
		},
		systemPrompt: {
			section(spec) {
				sections.push(spec?.name)
				return () => {}
			},
			getSectionOrder: () => 10,
		},
		subagents: { startContinuable: async () => ({ childId: 'sess-child' }) },
		agents: { get: () => undefined, list: () => [] },
		...services,
	}
	const base = {
		webServer: { register: () => () => {} },
		fs: makeFs(),
		// 能力自检会对每个服务做一次 `get`：齐全时零输出 ⇒ 未提供的回空对象（不是 undefined）。
		get: (name) => servicesAll[name] ?? {},
		effect(fn) {
			const disposer = typeof fn === 'function' ? fn() : undefined
			return () => {
				if (typeof disposer === 'function') disposer()
			}
		},
		on(name, handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler])
			return () => {}
		},
		logger: {
			info() {},
			warn(message) {
				warnings.push(message)
			},
		},
	}
	base.inject = (deps, callback) => {
		injectCalls.push(deps)
		if (invokeInject) {
			const child = new Proxy(base, {
				get: (target, key) => (typeof key === 'string' && Reflect.has(target, key) ? Reflect.get(target, key) : servicesAll[key]),
			})
			callback(child)
		}
		return () => {}
	}
	return { ctx: base, registered, sections, warnings, injectCalls, handlers }
}

/** 引擎直挂用的假 ctx（`ctx.effect` 记下每个 disposer，好模拟"子 fiber 释放"）。 */
function makeEngineCtx() {
	const registered = []
	const sections = []
	const disposers = []
	const ctx = {
		root: {},
		logger: { info() {}, warn() {} },
		effect(fn) {
			const disposer = typeof fn === 'function' ? fn() : undefined
			if (typeof disposer === 'function') disposers.push(disposer)
			return () => {
				if (typeof disposer === 'function') disposer()
			}
		},
		on: () => () => {},
		get: (name) => (name === 'agents' ? { list: () => [] } : undefined),
		tools: {
			register(tool) {
				registered.push(tool?.name)
				return () => {}
			},
			textTool: (spec) => spec,
		},
		systemPrompt: {
			section(spec) {
				sections.push(spec?.name)
				return () => {}
			},
			getSectionOrder: () => 10,
		},
		subagents: { startContinuable: async () => ({ childId: 'sess-child' }) },
	}
	return { ctx, registered, sections, disposers }
}

/** `runtime.apply` 用的假 ctx：能发 `agent/created`，`agentTeams` 按父会话判身份。 */
function makeRuntimeApplier({ agents = [], teams } = {}) {
	const registered = []
	const sections = []
	const warnings = []
	const handlers = new Map()
	const ctx = {
		root: {},
		logger: {
			info() {},
			warn(message) {
				warnings.push(message)
			},
		},
		effect(fn) {
			const disposer = typeof fn === 'function' ? fn() : undefined
			return () => {
				if (typeof disposer === 'function') disposer()
			}
		},
		on(name, handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler])
			return () => {}
		},
		get(name) {
			if (name === 'agentTeams') return teams
			if (name === 'agents') return { list: () => agents, get: () => undefined }
			return undefined
		},
		tools: {
			register(tool) {
				registered.push(tool?.name)
				return () => {}
			},
			textTool: (spec) => spec,
		},
		systemPrompt: {
			section(spec) {
				sections.push(spec?.name)
				return () => {}
			},
			getSectionOrder: () => 10,
		},
		subagents: {},
	}
	return {
		ctx,
		registered,
		sections,
		warnings,
		emit(name, ...payload) {
			for (const handler of handlers.get(name) ?? []) handler(...payload)
		},
	}
}

/**
 * **0.2.2 宿主形态**（target host 0.2.2-rc.5）：`TeamService` 没有 `tryMembership`，只有
 * `isEnabled(agent)` —— 迁移说明写的是 "Replace membership/tryMembership with rootOf"。
 * `enabled` 模拟 team mode 对整棵树开没开。
 */
function teams022Stub({ enabled = true } = {}) {
	return {
		isEnabled(agent) {
			return enabled === true && agent !== null && agent !== undefined
		},
	}
}

/** **有 `tryMembership` 的宿主形态**（老宿主 / 别的部署）：按父会话判 role。 */
const teamsMembershipStub = {
	tryMembership(agent) {
		const parentId = agent?.session?.header?.parentSession
		return { id: agent?.id ?? '', role: typeof parentId === 'string' && parentId !== '' ? 'teammate' : 'lead' }
	},
}

/** **两套宿主判据都没有**（更老的宿主 / 假件）：只能回落到父会话。 */
const teamsBareStub = { listTasks: () => [] }

/** 一个响应桩：`writeJson` 只调 `writeHead` + `end`。 */
function makeRes() {
	const out = { status: 0, body: '' }
	return {
		writeHead(status) {
			out.status = status
		},
		end(body) {
			out.body = String(body ?? '')
		},
		payload() {
			return JSON.parse(out.body)
		},
		status() {
			return out.status
		},
	}
}

// ── ① f：ctx.inject 装载 + 引擎幂等闸可释放 ────────────────────────────────

test('f：宿主行用 ctx.inject 装载团队能力（deps 正确、回调后工具注册、无 Proxy / 无轮询）', async () => {
	const { apply } = await import('../lib/board-view.host.js')
	const env = makeHostCtx()
	assert.doesNotThrow(() => apply(env.ctx, {}), '装载不许抛（面板与文件端点要照常可用）')
	assert.equal(env.injectCalls.length, 1, '团队能力要经 ctx.inject 装载一次')
	assert.deepEqual(env.injectCalls[0], ['tools', 'systemPrompt', 'subagents', 'agents'], 'ctx.inject 的依赖表就是那四个团队服务')
	assert.ok(env.registered.includes('board_task'), '回调跑完后制度层的工具要注册上：' + env.registered.join('、'))
	assert.ok(env.registered.includes('member_spawn'), '运行时层的工具也要注册上：' + env.registered.join('、'))
	assert.ok(env.sections.includes('company:policy'), '团队策略段要进提示词面')

	// 结构面：不再是"私有取法 + 轮询"，而是宿主支持的动态注入。
	const host = read('lib/board-view.host.js')
	assert.ok(!host.includes('new Proxy(ctx'), '不许再用开放 ctx 绕 Guard（私有取法）')
	assert.ok(!host.includes('setInterval'), '不许再用 250ms 轮询等服务')
	assert.ok(!host.includes('teamEnginesMountedAt'), '宿主行不再自己记"已挂过"（交给引擎随子 fiber 释放的闸）')
	assert.ok(host.includes('ctx.inject(NEEDED, (child) =>'), '要显式用 ctx.inject(deps, callback)')
})

test('f：服务 20 秒仍未齐 ⇒ 只 warn 一次（不抛、不注册工具）', async () => {
	mock.timers.enable({ apis: ['setTimeout'] })
	// 宿主行这条告警走 `console.warn`（与"面板照常可用"那条同一路输出），测试截住它来数次数。
	const savedWarn = console.warn
	const warned = []
	console.warn = (...args) => warned.push(args.map((part) => String(part)).join(' '))
	try {
		const { apply } = await import('../lib/board-view.host.js')
		const env = makeHostCtx({ invokeInject: false })
		assert.doesNotThrow(() => apply(env.ctx, {}))
		assert.deepEqual(env.registered, [], '服务没齐时不许注册任何团队工具')
		const hits = () => warned.filter((line) => line.includes('团队能力那两半还没挂上')).length
		assert.equal(hits(), 0, '20 秒之内不许告警')
		mock.timers.tick(20_000)
		assert.equal(hits(), 1, '到点只 warn 一次：' + JSON.stringify(warned))
		mock.timers.tick(20_000)
		assert.equal(hits(), 1, '往后再也不重复告警：' + JSON.stringify(warned))
	} finally {
		console.warn = savedWarn
		mock.timers.reset()
	}
})

test('f：服务在 20 秒内到齐 ⇒ 等待定时器被清、20 秒后没有假告警（fake timers）', async () => {
	mock.timers.enable({ apis: ['setTimeout'] })
	const savedWarn = console.warn
	const warned = []
	console.warn = (...args) => warned.push(args.map((part) => String(part)).join(' '))
	try {
		const { apply } = await import('../lib/board-view.host.js')
		const env = makeHostCtx() // invokeInject 缺省 true：依赖就绪 ⇒ 回调同步跑
		apply(env.ctx, {})
		assert.ok(env.registered.includes('board_task'), '依赖齐了要挂上：' + env.registered.join('、'))
		mock.timers.tick(20_000)
		assert.equal(warned.filter((line) => line.includes('团队能力那两半还没挂上')).length, 0, '20 秒内已到齐 ⇒ 定时器要被清掉、不许告警：' + JSON.stringify(warned))
	} finally {
		console.warn = savedWarn
		mock.timers.reset()
	}
})

test('f：两个引擎的幂等闸是 WeakMap + ctx.effect —— 子 fiber 释放后能重挂', async () => {
	const gate = await import('../team/company-gate.js')
	const runtime = await import('../team/team-runtime.js')
	for (const [label, engine] of [
		['制度层（company-gate）', gate],
		['运行时层（team-runtime）', runtime],
	]) {
		const env = makeEngineCtx()
		engine.apply(env.ctx, {})
		const first = env.registered.length
		assert.ok(first > 0, label + ' 第一次挂载要注册工具')
		engine.apply(env.ctx, {})
		assert.equal(env.registered.length, first, label + ' 同一运行时的二次挂载要被幂等闸挡住')
		assert.ok(env.disposers.length > 0, label + ' 的幂等闸要注册释放回调（ctx.effect）')
		for (const dispose of env.disposers) dispose()
		engine.apply(env.ctx, {})
		assert.ok(env.registered.length > first, label + ' 的闸必须随子 fiber 释放（否则 ctx.inject 依赖变化重跑会被旧闸挡住）')
	}
	const gateSrc = read('team/company-gate.js')
	const runtimeSrc = read('team/team-runtime.js')
	for (const [file, source] of [
		['team/company-gate.js', gateSrc],
		['team/team-runtime.js', runtimeSrc],
	]) {
		assert.ok(source.includes('new WeakMap()'), file + ' 的幂等闸要改成 WeakMap')
		assert.ok(source.includes('ctx.effect('), file + ' 要经 ctx.effect 随子 fiber 释放闸')
		assert.ok(!source.includes('new WeakSet()'), file + ' 不许再用 WeakSet（进程级、永不释放）')
	}
})

// ── ② e：成员 restrict 原生写工具 ─────────────────────────────────────────

test('e：0.2.2 宿主（无 tryMembership、有 isEnabled）⇒ 成员被 restrict、协调者不动', async () => {
	const runtime = await import('../team/team-runtime.js')
	const teams = teams022Stub()
	assert.equal(teams.tryMembership, undefined, '夹具就是 0.2.2 形态：没有 tryMembership（B1 的现场）')
	const calls = []
	const restrictOf = (agentId) => (filter) => {
		calls.push({ agent: agentId, filter })
		return () => {}
	}
	const teammate = makeAgent('/tmp/workspace', 'child-1', { parentSession: 'session-lead' })
	teammate.ctx = { tools: { restrict: restrictOf(teammate.id) } }
	const lead = makeAgent('/tmp/workspace', 'session-lead')
	lead.ctx = { tools: { restrict: restrictOf(lead.id) } }
	const env = makeRuntimeApplier({ teams })
	runtime.apply(env.ctx, {})
	env.emit('agent/created', { agent: teammate })
	env.emit('agent/created', { agent: lead })
	assert.deepEqual(
		calls,
		[{ agent: 'child-1', filter: { deny: ['team_task_create', 'team_task_update'] } }],
		'0.2.2 上只收成员的原生写工具（查询保留），协调者一个都不动：' + JSON.stringify(calls),
	)
})

test('e：有 tryMembership 的宿主上，装载时已在册的成员也被收窄', async () => {
	const runtime = await import('../team/team-runtime.js')
	const calls = []
	const teammate = makeAgent('/tmp/workspace', 'child-1', { parentSession: 'session-lead' })
	teammate.ctx = { tools: { restrict: (filter) => calls.push(filter) } }
	const env = makeRuntimeApplier({ agents: [teammate], teams: teamsMembershipStub })
	runtime.apply(env.ctx, {})
	assert.deepEqual(calls, [{ deny: ['team_task_create', 'team_task_update'] }], '装载时要扫一遍已存在的 agent：' + JSON.stringify(calls))
})

test('e：两套宿主判据都拿不到时回落父会话（有父会话才收窄，协调者不动）', async () => {
	const runtime = await import('../team/team-runtime.js')
	const calls = []
	const restrictOf = (agentId) => (filter) => {
		calls.push({ agent: agentId, filter })
		return () => {}
	}
	const teammate = makeAgent('/tmp/workspace', 'child-1', { parentSession: 'session-lead' })
	teammate.ctx = { tools: { restrict: restrictOf(teammate.id) } }
	const lead = makeAgent('/tmp/workspace', 'session-lead')
	lead.ctx = { tools: { restrict: restrictOf(lead.id) } }
	const env = makeRuntimeApplier({ teams: teamsBareStub })
	runtime.apply(env.ctx, {})
	env.emit('agent/created', { agent: teammate })
	env.emit('agent/created', { agent: lead })
	assert.deepEqual(calls.map((call) => call.agent), ['child-1'], '没有宿主判据时只按父会话认成员：' + JSON.stringify(calls))
})

test('e：0.2.2 团队未启用（isEnabled=false）⇒ 子代理不被收窄（没有原生任务工具的面）', async () => {
	const runtime = await import('../team/team-runtime.js')
	const calls = []
	const subagent = makeAgent('/tmp/workspace', 'child-9', { parentSession: 'session-lead' })
	subagent.ctx = { tools: { restrict: (filter) => calls.push(filter) } }
	const env = makeRuntimeApplier({ teams: teams022Stub({ enabled: false }) })
	runtime.apply(env.ctx, {})
	env.emit('agent/created', { agent: subagent })
	assert.deepEqual(calls, [], '团队没启用 ⇒ 不是队员，不去碰它的工具面')
})

test('e：restrict 被宿主拒（未知工具名 / 拿不到 scoped ctx）⇒ 不炸、只 warn 一次（退化到策略）', async () => {
	const runtime = await import('../team/team-runtime.js')
	const unknownName = makeAgent('/tmp/workspace', 'child-1', { parentSession: 'session-lead' })
	unknownName.ctx = {
		tools: {
			restrict() {
				throw new Error('tools.restrict() names unknown global tool "team_task_create"')
			},
		},
	}
	const noScope = makeAgent('/tmp/workspace', 'child-2', { parentSession: 'session-lead' })
	const env = makeRuntimeApplier({ teams: teams022Stub() })
	runtime.apply(env.ctx, {})
	assert.doesNotThrow(() => {
		env.emit('agent/created', { agent: unknownName })
		env.emit('agent/created', { agent: noScope })
	})
	const degraded = env.warnings.filter((line) => typeof line === 'string' && line.includes('原生写工具没收窄'))
	assert.equal(degraded.length, 1, '两条退化路合起来只 warn 一次：' + JSON.stringify(env.warnings))
	assert.match(degraded[0], /策略约束/, '要说清退化到哪：' + degraded[0])
	// 再来一位 Member 也不重复 warn（退化是进程内一次性状态）。
	env.emit('agent/created', { agent: unknownName })
	assert.equal(env.warnings.filter((line) => typeof line === 'string' && line.includes('原生写工具没收窄')).length, 1, '只 warn 一次')
})

test('e：restrict 因未知工具名失败 ⇒ 只记一次日志、但后续成员仍重试（不永久放弃全部成员）', async () => {
	const runtime = await import('../team/team-runtime.js')
	const attempts = []
	const failing = makeAgent('/tmp/workspace', 'child-1', { parentSession: 'session-lead' })
	failing.ctx = {
		tools: {
			restrict(filter) {
				attempts.push(filter)
				throw new Error('tools.restrict() names unknown global tool "team_task_create"')
			},
		},
	}
	const healthy = makeAgent('/tmp/workspace', 'child-2', { parentSession: 'session-lead' })
	healthy.ctx = { tools: { restrict: (filter) => attempts.push(filter) } }
	const env = makeRuntimeApplier({ teams: teams022Stub() })
	runtime.apply(env.ctx, {})
	env.emit('agent/created', { agent: failing })
	env.emit('agent/created', { agent: healthy })
	assert.equal(attempts.length, 2, '第二位成员仍要尝试 restrict（一次失败不许永久放弃）：' + JSON.stringify(attempts))
	assert.equal(env.warnings.filter((line) => typeof line === 'string' && line.includes('原生写工具没收窄')).length, 1, '日志只记一次')
})

test('e：能力矩阵的 agentTeams.users 收录 team/team-runtime.js（它经 isTeammateOf 用 agentTeams）', async () => {
	const { CAPABILITY_BY_SERVICE } = await import('../lib/host-capabilities.js')
	assert.ok(CAPABILITY_BY_SERVICE.get('agentTeams').users.includes('team/team-runtime.js'), '矩阵 users 要登记这个新用点')
})

// ── ③ 角色停用接线 ────────────────────────────────────────────────────────

/** 角色停用用例的假 ctx：`member-engine` 的两条读路只需要 `fs` 与可选的 `agentTeams`。 */
function makeRoleHost(workspace) {
	const warnings = []
	const ctx = {
		fs: makeFs(),
		get: () => undefined,
		logger: { info() {}, warn: (message) => warnings.push(message) },
		effect(fn) {
			const disposer = typeof fn === 'function' ? fn() : undefined
			return () => {
				if (typeof disposer === 'function') disposer()
			}
		},
		on: () => () => {},
	}
	return { ctx, warnings, exec: { agent: makeAgent(workspace, 'session-lead') } }
}

test('roles：停用角色不进 member_defaults（回执带 disabled），member_spawn 可读拒绝', async () => {
	const { nativeDefaults, nativeSpawnMember, defaultRosterOf } = await import('../lib/member-engine.js')
	const { roleCatalog } = await import('../lib/role-store.js')
	const workspace = freshWorkspace()
	writeFileSync(join(workspace, '.ops/roles.json'), JSON.stringify({ version: 1, seq: 1, disabled: ['qa'] }))
	const { ctx, exec } = makeRoleHost(workspace)
	const rosterSource = { catalog: () => roleCatalog(), roster: () => defaultRosterOf() }
	const defaults = await nativeDefaults(ctx, exec, rosterSource)
	assert.equal(defaults.ok, true, JSON.stringify(defaults).slice(0, 200))
	assert.ok(!defaults.rows.some((row) => row.role === 'qa'), '停用的角色不列出：' + JSON.stringify(defaults.rows.map((row) => row.role)))
	assert.deepEqual(defaults.disabled, ['qa'], '停用名单要单独给出来：' + JSON.stringify(defaults.disabled))
	assert.equal(defaults.count, defaults.rows.length, 'count 按列出的行数')
	await assert.rejects(
		() => nativeSpawnMember(ctx, exec, { role: 'qa', prompt: 'x', reuse: false }, rosterSource, {}),
		/已停用/,
		'停用角色派新成员要被拒，且说清为什么',
	)
	// `defaultRosterOf` 的**通用语义不变**：它还被「角色是否存在」与记忆 roleIds 用，不许在这里过滤停用。
	assert.ok(defaultRosterOf().some((record) => record.role === 'qa'), 'defaultRosterOf 仍要返回停用角色（语义未变）')
})

test('roles：停用名单读坏时按空处理（不因一本账读坏让成员工具整层不可用）', async () => {
	const { nativeDefaults, defaultRosterOf } = await import('../lib/member-engine.js')
	const { disabledRolesAt, roleCatalog } = await import('../lib/role-store.js')
	const workspace = freshWorkspace()
	writeFileSync(join(workspace, '.ops/roles.json'), '{ 这不是 JSON')
	const { ctx, exec } = makeRoleHost(workspace)
	assert.deepEqual(await disabledRolesAt(ctx, exec), [], '读坏按空，不抛')
	const defaults = await nativeDefaults(ctx, exec, { catalog: () => roleCatalog(), roster: () => defaultRosterOf() })
	assert.ok(defaults.rows.some((row) => row.role === 'qa'), '账坏时角色照常列出（读不到 ≠ 全部停用）')
	assert.deepEqual(defaults.disabled, [])
})

test('roles：面板 /members 的 defaults 不列停用角色、带 disabled 清单（defaultRosterOf 语义未变）', async () => {
	const { defaultRosterOf } = await import('../lib/member-engine.js')
	const { handleMembers } = await import('../lib/board-view.host.js')
	const workspace = freshWorkspace()
	writeFileSync(join(workspace, '.ops/roles.json'), JSON.stringify({ version: 1, seq: 1, disabled: ['qa'] }))
	const ctx = {
		fs: makeFs(),
		get: () => undefined,
		on: () => () => {},
		logger: { info() {}, warn() {} },
	}
	const req = { method: 'GET', url: '/company-board/api/members?workspace=' + encodeURIComponent(workspace) + '&session=sess-1' }
	const res = makeRes()
	await handleMembers(ctx, req, res, workspace)
	const payload = res.payload()
	assert.equal(res.status(), 200, JSON.stringify(payload).slice(0, 300))
	assert.equal(payload.ok, true)
	assert.ok(!payload.defaults.rows.some((row) => row.role === 'qa'), '停用角色不进面板的默认清单：' + JSON.stringify(payload.defaults.rows.map((row) => row.role)))
	assert.ok(payload.defaults.disabled.includes('qa'), '面板要拿到停用名单解释"为什么少了几条"：' + JSON.stringify(payload.defaults.disabled))
	assert.ok(defaultRosterOf().some((record) => record.role === 'qa'), 'defaultRosterOf 语义未变（这里不许跟着过滤）')
})
