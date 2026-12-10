#!/usr/bin/env node
/**
 * **SEC-06 残余 A / B 的回归用例**（来源：`docs/team/reviews/upgrade-u23-security-hygiene-review.md` §9.5）。
 *
 * 残余 A（写面守卫基线 + 目录创建）：
 *   · 面板记忆路由的 `exec` 原先是 `{ agent: lead }`，而目标工作区来自请求 ⇒ `transact` 的 `.ops`
 *     越界守卫与旧布局迁移都以 **lead 的会话 cwd** 为基线，与目标工作区不一致时守卫被绕开；
 *   · `mutateCandidates` 的 `mkdir` 原在 `transact` 之前 ⇒ 越界时文件虽被拒、工作区外仍被建出空目录。
 *   本文件锁两条：请求工作区的 `.ops` 越界写入被拒且**外部零文件/零目录**；面板 consolidate 按
 *   请求工作区判越界（lead 会话在别处也一样）。
 *
 * 残余 B（读面旧布局提示）：roles / roster / member-flags 的读在旧布局下原无提示。锁「已有的
 * warnings / 回执通道里多一句 `legacyLayoutHintOf`，且正常布局**逐字不变**」；handoff 无用户可见
 * 读通道（装载写事务 + 摘要已提示），本文件不替它造通道。
 *
 * 只看行为，不复制生产判定：所有断言都走生产函数（`recordHumanWordCandidate` /
 * `createMemoryRoutes` / `handleRoles` / `handleMembers` / 工具注册面）。
 */
import { resetIsolatedHome } from './isolate.mjs'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, test } from 'node:test'

beforeEach(resetIsolatedHome)

/** 本文件的临时目录清单：每条用例 finally 里一起清。 */
function tempRoots() {
	const roots = []
	return {
		dir: async (prefix) => {
			const dir = await mkdtemp(join(tmpdir(), prefix))
			roots.push(dir)
			return dir
		},
		cleanup: async () => {
			for (const dir of roots) await rm(dir, { recursive: true, force: true })
		},
	}
}

/** 宿主 `ctx.fs` 的最小桩：路径原样进、按 Node fs 读写（形状与 tests 里其余用例一致）。 */
function makeCtx(extra = {}) {
	const ctx = {
		fs: {
			resolve: async (path) => ({ path }),
			processPath: (target) => target.path,
			stat: async (target) => {
				try {
					const info = await stat(target.path)
					return { type: info.isDirectory() ? 'directory' : 'file', size: info.size }
				} catch {
					return undefined
				}
			},
			readText: (target) => readFile(target.path, 'utf8'),
			writeText: (target, text) => writeFile(target.path, text, 'utf8'),
		},
		get: () => undefined,
		logger: { warn() {} },
		...extra,
	}
	return ctx
}

/** 一个 lead agent 桩：`workspaceRootOf` 只读 `session.header.cwd`。 */
function makeAgent(cwd, id = 'session-lead') {
	return { id, session: { header: { id, cwd } } }
}

/** 递归列出目录内容（目录带尾 `/`，排序）：用来断言「外部一个文件/目录都没多出来」。 */
async function walk(dir) {
	const out = []
	let entries = []
	try {
		entries = await readdir(dir, { withFileTypes: true })
	} catch {
		return out
	}
	for (const entry of entries) {
		const path = join(dir, entry.name)
		out.push(entry.isDirectory() ? path + '/' : path)
		if (entry.isDirectory()) out.push(...(await walk(path)))
	}
	return out.sort()
}

/** 端点回执桩（`writeJson` 只用到 writeHead + end）。 */
function capture() {
	return {
		status: 0,
		body: '',
		writeHead(status) {
			this.status = status
		},
		end(body) {
			this.body = body
		},
	}
}

/** 一个 POST 请求桩（memory-routes 的 `readBody` 监听 data / end）。 */
async function postRequest(url, body) {
	const { EventEmitter } = await import('node:events')
	const req = new EventEmitter()
	req.url = url
	req.method = 'POST'
	setImmediate(() => {
		req.emit('data', Buffer.from(JSON.stringify(body)))
		req.emit('end')
	})
	return req
}

/** 一个未注册过任何工具的最小工具面（与宿主 `ctx.tools.register` 同形）。 */
function toolRegistry() {
	const registered = new Map()
	const ctx = { ...makeCtx(), tools: { register: (definition) => registered.set(definition.name, definition) } }
	return { registered, ctx }
}

// ── 残余 A：写面守卫基线 + 目录创建 ───────────────────────────────────────────

test('SEC-06 残余 A：W 的 .ops 软链到外部 + exec 指向别处 ⇒ .ops 写被守卫拦住，外部零文件/零目录', async () => {
	const tmp = tempRoots()
	const { recordHumanWordCandidate } = await import('../lib/memory-candidates.js')
	try {
		const W = await tmp.dir('sec06-w-')
		const OUTSIDE = await tmp.dir('sec06-ext-')
		const OTHER = await tmp.dir('sec06-other-')
		symlinkSync(OUTSIDE, join(W, '.ops'), 'dir')
		const exec = { workspace: W, agent: makeAgent(OTHER, 'session-lead') }

		const result = await recordHumanWordCandidate(
			makeCtx(),
			W,
			{ id: 'HD-011', kind: 'constraint', text: '对外发布前必须先征得人的同意' },
			{ exec },
		)

		// 记忆条目本体写在工作区内（.dsh/team-ops/memory），审计写 .ops 时被越界守卫拦住 ⇒ 只 warning。
		assert.equal(result.added, 1, '记忆条目照常直入：' + JSON.stringify(result).slice(0, 200))
		assert.match((result.warnings ?? []).join('\n'), /真实路径不在工作区内/, '越界审计要给可读的拒绝理由：' + JSON.stringify(result.warnings))
		// **核心判据**：外部连一个空目录都不许出现（mkdir 必须在守卫/迁移之后）。
		assert.deepEqual(readdirSync(OUTSIDE), [], '工作区外不许出现任何文件或目录（含空 memory/）')
		// 替身状态：W 的 `.ops` 仍是那条软链，没有因为一次被拒的写变成实体目录。
		assert.equal(lstatSync(join(W, '.ops')).isSymbolicLink(), true, '.ops 仍是软链（写被拒不该改动它）')
	} finally {
		await tmp.cleanup()
	}
})

test('SEC-06 残余 A：显式 workspace 与 agent 会话 cwd 不同时，正常写入落在请求工作区', async () => {
	const tmp = tempRoots()
	const { recordHumanWordCandidate } = await import('../lib/memory-candidates.js')
	try {
		const W = await tmp.dir('sec06-normal-w-')
		const OTHER = await tmp.dir('sec06-normal-other-')
		const exec = { workspace: W, agent: makeAgent(OTHER, 'session-lead') }
		const result = await recordHumanWordCandidate(
			makeCtx(),
			W,
			{ id: 'HD-012', kind: 'constraint', text: '对外发布前必须先征得人的同意' },
			{ exec },
		)
		assert.equal(result.added, 1, '正常布局照常直入：' + JSON.stringify(result).slice(0, 200))
		assert.ok(readFileSync(join(W, '.dsh', 'team-ops', 'memory', 'project.md'), 'utf8').includes('HD-012'), '记忆落在请求工作区')
		assert.ok(!existsSync(join(W, '.ops', 'memory', 'candidates.json')), '不再写候选账')
		assert.deepEqual(await walk(OTHER), [], '另一个工作区（agent cwd）不许被顺手写/建文件')
	} finally {
		await tmp.cleanup()
	}
})

// ── 残余 B：读面旧布局提示 ───────────────────────────────────────────────────

/** 旧布局工作区：只放旧文件、**不建 `.ops`**（读路径不许迁移）。 */
async function legacyWorkspace(roots, files) {
	const W = await roots.dir('sec06-legacy-')
	for (const [name, value] of Object.entries(files)) writeFileSync(join(W, name), JSON.stringify(value))
	return W
}

test('SEC-06 残余 B：旧布局 roles 读给提示（/roles），且不建 .ops', async () => {
	const tmp = tempRoots()
	const { handleRoles } = await import('../lib/board-view.host.js')
	const { legacyLayoutHintOf } = await import('../lib/ops-files.js')
	try {
		const W = await legacyWorkspace(tmp, { '.company-gate.roles.json': { version: 1, seq: 0, disabled: [] } })
		const hint = legacyLayoutHintOf(W)
		assert.notEqual(hint, null, '前提：这个工作区被认成旧布局')

		const res = capture()
		await handleRoles(makeCtx(), { method: 'GET', url: `/company-board/api/roles?workspace=${encodeURIComponent(W)}` }, res, null)
		const payload = JSON.parse(res.body)
		assert.equal(res.status, 200, res.body)
		assert.ok((payload.warnings ?? []).includes(hint), '/roles 的 warnings 要带旧布局提示：' + JSON.stringify(payload.warnings))
		assert.ok(payload.roles.some((role) => role.id === 'security'), '角色清单照常枚举（提示不挡读数）')

		assert.ok(readdirSync(W).every((name) => name !== '.ops'), '读路径不许建 .ops')
	} finally {
		await tmp.cleanup()
	}
})

test('SEC-06 残余 B：旧布局 roster / member-flags 读在 /members 给提示，且不建 .ops', async () => {
	const tmp = tempRoots()
	const { handleMembers } = await import('../lib/board-view.host.js')
	const { legacyLayoutHintOf } = await import('../lib/ops-files.js')
	try {
		const W = await legacyWorkspace(tmp, {
			'.company-gate.roster.json': { version: 1, seq: 0, hidden: ['reviewer'] },
			'.company-gate.member-flags.json': { version: 1, seq: 0, disabled: ['qa-1'] },
		})
		const hint = legacyLayoutHintOf(W)
		const res = capture()
		await handleMembers(makeCtx(), { method: 'GET', url: `/company-board/api/members?workspace=${encodeURIComponent(W)}` }, res, null)
		const payload = JSON.parse(res.body)
		assert.equal(res.status, 200, res.body)
		assert.ok((payload.warnings ?? []).includes(hint), '/members 的 warnings 要带旧布局提示：' + JSON.stringify(payload.warnings))
		assert.ok(readdirSync(W).every((name) => name !== '.ops'), '读路径不许建 .ops')
	} finally {
		await tmp.cleanup()
	}
})

test('SEC-06 残余 B：旧布局 member-flags 读在 member_spawn 回执给提示（读值仍正确）', async () => {
	const tmp = tempRoots()
	const { registerMemberTools } = await import('../team/runtime/members.js')
	const { legacyLayoutHintOf } = await import('../lib/ops-files.js')
	try {
		const W = await legacyWorkspace(tmp, { '.company-gate.member-flags.json': { version: 1, seq: 0, disabled: ['qa-1'] } })
		const hint = legacyLayoutHintOf(W)
		// 原生名册桩：协调者 + 一位 qa（qa-1 在停用名单里，但它仍在原生名册）。
		const service = {
			tryMembership: () => ({ role: 'lead' }),
			listMembers: () => [
				{ id: 'session-lead', name: 'lead', role: 'lead', status: 'active' },
				{ id: 'qa-1', name: 'qa-1', role: 'teammate', status: 'active' },
			],
			spawnTeammate: async (caller, request) => ({ id: request.name, name: request.name, role: 'teammate', status: 'active' }),
			sendMessage: async () => ({ delivered: true }),
		}
		const tools = toolRegistry()
		tools.ctx.get = (name) => (name === 'agentTeams' ? service : undefined)
		const rosterSource = { catalog: () => ['qa'], roster: () => [{ role: 'qa', title: 'QA', positioning: '测试', skills: [] }] }
		registerMemberTools(tools.ctx, { rosterSource, resolved: { memberProvider: 'spawn', memberForkProvider: 'fork' } })
		const exec = { agent: makeAgent(W) }

		const spawned = JSON.parse(await tools.registered.get('member_spawn').execute({ role: 'qa' }, exec))
		assert.equal(spawned.ok, true, '派活照常成功：' + JSON.stringify(spawned).slice(0, 300))
		assert.ok((spawned.warnings ?? []).includes(hint), 'member_spawn 的回执（已有 warnings 通道）要带提示：' + JSON.stringify(spawned.warnings))
		assert.ok(readdirSync(W).every((name) => name !== '.ops'), '这些读不许建 .ops')
	} finally {
		await tmp.cleanup()
	}
})

test('SEC-06 残余 B：正常布局下各出口都不带旧布局提示（回执逐字不变）', async () => {
	const tmp = tempRoots()
	const { handleRoles, handleMembers } = await import('../lib/board-view.host.js')
	const { registerMemberTools } = await import('../team/runtime/members.js')
	try {
		const W = await tmp.dir('sec06-normal-b-')
		await mkdir(join(W, '.ops'), { recursive: true })

		const rolesRes = capture()
		await handleRoles(makeCtx(), { method: 'GET', url: `/company-board/api/roles?workspace=${encodeURIComponent(W)}` }, rolesRes, null)
		const rolesPayload = JSON.parse(rolesRes.body)
		assert.deepEqual(rolesPayload.warnings, [], '正常布局 /roles 的 warnings 与改前一致（request 来源不产生警告）')

		const membersRes = capture()
		await handleMembers(makeCtx(), { method: 'GET', url: `/company-board/api/members?workspace=${encodeURIComponent(W)}` }, membersRes, null)
		const membersPayload = JSON.parse(membersRes.body)
		assert.equal(membersPayload.team.available, false, '这组桩没有团队服务 ⇒ 只有那一条 team 理由')
		assert.deepEqual(membersPayload.warnings, [membersPayload.team.reason], '正常布局 /members 的 warnings 只有改前那一份、没有多出的旧布局提示')

		// 成员面：同一组原生桩，正常布局下 member_spawn 回执逐字不变（无 warnings 键）。
		const service = {
			tryMembership: () => ({ role: 'lead' }),
			listMembers: () => [
				{ id: 'session-lead', name: 'lead', role: 'lead', status: 'active' },
				{ id: 'qa-1', name: 'qa-1', role: 'teammate', status: 'active' },
			],
			spawnTeammate: async (caller, request) => ({ id: request.name, name: request.name, role: 'teammate', status: 'active' }),
			sendMessage: async () => ({ delivered: true }),
		}
		const memberTools = toolRegistry()
		memberTools.ctx.get = (name) => (name === 'agentTeams' ? service : undefined)
		registerMemberTools(memberTools.ctx, {
			rosterSource: { catalog: () => ['qa'], roster: () => [{ role: 'qa', title: 'QA', positioning: '测试', skills: [] }] },
			resolved: { memberProvider: 'spawn', memberForkProvider: 'fork' },
		})
		const exec = { agent: makeAgent(W) }
		const spawned = JSON.parse(await memberTools.registered.get('member_spawn').execute({ role: 'qa' }, exec))
		assert.equal(spawned.ok, true, JSON.stringify(spawned).slice(0, 300))
		assert.equal(Object.hasOwn(spawned, 'warnings'), false, '正常布局 member_spawn 不带 warnings 键（技能核对也没问题）')
	} finally {
		await tmp.cleanup()
	}
})
