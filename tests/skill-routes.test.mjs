/**
 * 技能端点：**清单里有、点正文却 404**（任务看板 task-8 的现场）。
 *
 * 现场症状：面板「技能」块里 `dsh-doc` 明明在清单上，点「查看正文」回执
 * `技能目录里没有 dsh-doc：它没被发现……`（`lib/skill-routes.js` 的 404 分支）。
 *
 * 根因（宿主 0.2.2-rc.5）：
 *   · 清单与正文各发一次请求，作用域都靠 `skillScopeOf` 现算；
 *   · 它退层时写的是 `agents.roots?.()` —— 而宿主的 `agents` 服务**只有 `get` / `list`**
 *     （已安装 `dsh-tool-cordis` api-catalog 的 `agents` 方法表到 `list()` 为止；
 *     `dsh-agent/src/index.ts:580` / `:588`）。于是 `roots` 永远取不到 ⇒ **静默落到全局层**；
 *   · 本部署的本地技能由**预设那一层**提供（web-app 把宿主那行 `skill-filesystem` 关了），
 *     全局层没有预设层的提供者 ⇒ 全局层读不到 `dsh-doc` ⇒ 正文 404；
 *   · 清单则可能仍是"那个会话还活着"时读到的会话层读数（面板把清单留在 React state 里）——
 *     于是出现"清单有、正文没有"。
 *
 * 这一组用例用一个**照宿主语义**的假注册表把这段复现成红→绿，并把退层的三种情形钉住：
 * 假 `agents` 只有 `get` / `list`（**故意不给 `roots`**，与真宿主一致）；假注册表按 `options.scope`
 * 分层 —— 有活着的 Agent 才看得到 `dsh-doc`（预设层），全局层看得到的是另一个随宿主发布的技能。
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { handleSkillDefinition, handleSkills, SKILLS_PATH, SKILL_DEFINITION_PATH } from '../lib/board-view.host.js'
import { skillScopeOf } from '../lib/skill-scope.js'

/** 假工作区：不真读盘（`countSkillFilesOf` 读不到就如实留 null）。 */
const WORKSPACE = '/tmp/team-ops-skill-routes-fixture'

/** 一份能接 `writeJson` 的响应桩（与其它用例同一形状）。 */
function makeRes() {
	const captured = { status: 0, body: '' }
	return {
		captured,
		res: {
			writeHead(status) {
				captured.status = status
			},
			end(body) {
				captured.body = body === undefined ? '' : body
			},
		},
	}
}

/** 真宿主里 Agent 带 `session.header` 与 `status`（见 `dsh-agent-loop/src/agent.ts:141,157`）。 */
function agentOf(id, { parent = undefined, status = 'idle' } = {}) {
	return { id, status, session: { header: parent === undefined ? { id } : { id, parentSession: parent } } }
}

/** 会话行：真宿主 `sessions.list()` / `get()` 返回的 Session（只要有 `header`）。 */
function sessionOf(id, { parent = undefined } = {}) {
	return { header: parent === undefined ? { id, cwd: WORKSPACE } : { id, cwd: WORKSPACE, parentSession: parent } }
}

/**
 * 照宿主语义的假技能注册表。
 *
 * 分层：`options.scope` 是活着的 Agent ⇒ 预设层（有 `dsh-doc`）；`scope` 缺省 ⇒ 全局层
 * （本部署只有随宿主发布的 `office`，**没有**预设层的 `dsh-doc`）。`get` 的语义与宿主一致：
 * 先按 options 现收集一份，找不到同名条目就返回 `undefined`。
 */
function registryOf(state) {
	const layerRows = (options) =>
		options !== null && options !== undefined && options.scope !== undefined
			? [{ name: 'dsh-doc', description: 'DSH 文档', source: 'custom', provider: 'filesystem', path: '/preset/skills/dsh-doc/SKILL.md', invocation: { modelInvocable: true, userInvocable: true } }]
			: [{ name: 'office', description: 'Office', source: 'bundled', provider: 'skill-office', path: '/bundled/office/SKILL.md', invocation: { modelInvocable: true, userInvocable: true } }]
	return {
		calls: { snapshot: [], get: [] },
		async snapshot(options) {
			state.calls.snapshot.push(options)
			return { skills: layerRows(options), complete: true }
		},
		async get(name, options) {
			state.calls.get.push({ name, options })
			if (!layerRows(options).some((row) => row.name === name)) return undefined
			return { name, description: 'DSH 文档', content: '# dsh-doc\n', path: '/preset/skills/dsh-doc/SKILL.md', provider: 'filesystem', source: 'custom', invocation: { modelInvocable: true, userInvocable: true } }
		},
	}
}

/**
 * 假宿主 ctx：`agents` 只有 `get` / `list`（**没有 `roots`** —— 与真宿主一致），`sessions` 有 `get` / `list`。
 * @param state - `{ live: Map, sessions: Map, registry }`（用例可在两段请求之间改 `live`，模拟 Agent 被回收）。
 */
function ctxOf(state) {
	return {
		logger: { warn() {} },
		get(name) {
			if (name === 'skills') return state.registry
			if (name === 'agents') {
				return {
					get: (id) => state.live.get(id),
					list: () => [...state.live.values()],
				}
			}
			if (name === 'sessions') {
				return {
					get: (id) => state.sessions.get(id),
					list: () => [...state.sessions.values()],
				}
			}
			return undefined
		},
	}
}

function harnessOf() {
	const state = {
		live: new Map(),
		sessions: new Map(),
		calls: { snapshot: [], get: [] },
	}
	state.registry = registryOf(state)
	return { state, ctx: ctxOf(state) }
}

const reqOf = (url) => ({ method: 'GET', url })
const queryOf = (sessionId) => `?workspace=${encodeURIComponent(WORKSPACE)}${sessionId === '' ? '' : `&session=${encodeURIComponent(sessionId)}`}`

async function getSkills(ctx, sessionId) {
	const { res, captured } = makeRes()
	await handleSkills(ctx, reqOf(SKILLS_PATH + queryOf(sessionId)), res, null)
	return { status: captured.status, payload: JSON.parse(captured.body) }
}

async function getDefinition(ctx, sessionId, name) {
	const { res, captured } = makeRes()
	await handleSkillDefinition(ctx, reqOf(`${SKILL_DEFINITION_PATH}?name=${encodeURIComponent(name)}${queryOf(sessionId).replace('?', '&')}`), res, null)
	return { status: captured.status, payload: JSON.parse(captured.body) }
}

describe('技能清单与正文同一层（清单有、正文 404 的现场）', () => {
	test('子会话的 Agent 被回收后，正文按「活着的上级会话」那一层读 ⇒ 200（不再是 404）', async () => {
		const { state, ctx } = harnessOf()
		const root = agentOf('session-root', { status: 'running' })
		const child = agentOf('session-child', { parent: 'session-root' })
		state.live.set(root.id, root)
		state.live.set(child.id, child)
		state.sessions.set('session-root', sessionOf('session-root'))
		state.sessions.set('session-child', sessionOf('session-child', { parent: 'session-root' }))

		// ① 子会话还活着时读清单：会话层，看得到 dsh-doc（现场就是这样看到它的）。
		const list = await getSkills(ctx, 'session-child')
		assert.equal(list.status, 200, list.payload.error ?? '')
		assert.equal(list.payload.layer, 'session', '子会话活着时读的是会话层')
		assert.ok(list.payload.skills.some((row) => row.name === 'dsh-doc'), '清单里要有 dsh-doc：' + JSON.stringify(list.payload.skills))
		assert.equal(state.calls.snapshot.at(-1).scope, child, '清单必须带那个活着的 Agent 当作用域')

		// ② 子会话干完活，Agent 被回收（请求里仍带子会话 id）；根会话还活着。
		state.live.delete('session-child')
		state.calls.get.length = 0
		const definition = await getDefinition(ctx, 'session-child', 'dsh-doc')

		assert.equal(definition.status, 200, '正文要按退层后的同一层读出来，不能 404：' + JSON.stringify(definition.payload).slice(0, 300))
		assert.equal(definition.payload.ok, true)
		assert.equal(definition.payload.layer, 'root-agent', '退层要如实标成 root-agent：' + definition.payload.layer)
		assert.equal(definition.payload.content, '# dsh-doc\n')
		assert.equal(state.calls.get.at(-1).options.scope, root, '正文必须问活着的根会话那一层，而不是全局层')
		assert.ok(definition.payload.warnings.some((line) => /不活着/.test(line)), '退层原因要随载荷说出来：' + JSON.stringify(definition.payload.warnings))
	})

	test('清单与正文各自退层时都落在同一个活着的根会话上（两边同一份目录）', async () => {
		const { state, ctx } = harnessOf()
		const root = agentOf('session-root', { status: 'running' })
		state.live.set(root.id, root)
		state.sessions.set('session-root', sessionOf('session-root'))
		state.sessions.set('session-gone', sessionOf('session-gone'))
		// 请求带的是一个已经不存在的会话 id：两边都该退到活着的根会话。
		const list = await getSkills(ctx, 'session-gone')
		const definition = await getDefinition(ctx, 'session-gone', 'dsh-doc')
		assert.equal(list.payload.layer, 'root-agent')
		assert.equal(definition.payload.layer, 'root-agent')
		assert.equal(state.calls.snapshot.at(-1).scope, root, '清单的作用域是根会话')
		assert.equal(state.calls.get.at(-1).options.scope, root, '正文的作用域是同一个根会话')
		assert.ok(list.payload.skills.some((row) => row.name === 'dsh-doc'), '退层后清单仍看得到 dsh-doc')
	})

	test('一个 Agent 都不活着 ⇒ 如实读全局层（不假装成"它不存在"）', async () => {
		const { state, ctx } = harnessOf()
		state.sessions.set('session-idle', sessionOf('session-idle'))
		const list = await getSkills(ctx, 'session-idle')
		assert.equal(list.status, 200)
		assert.equal(list.payload.layer, 'global')
		assert.ok(!list.payload.skills.some((row) => row.name === 'dsh-doc'), '全局层没有预设层的 dsh-doc')
		assert.ok(list.payload.warnings.length > 0, '退层要带告警')

		const definition = await getDefinition(ctx, 'session-idle', 'dsh-doc')
		assert.equal(definition.status, 404)
		assert.equal(definition.payload.layer, 'global', '404 也要如实说这次读的是哪一层')
		assert.match(definition.payload.error, /退层/, '404 文案要点明"这是退层读的"：' + definition.payload.error)
		assert.ok(Array.isArray(definition.payload.warnings), '404 也要把退层原因随载荷给出来')
	})
})

describe('skillScopeOf 的作用域退法（宿主真 API：agents.get / agents.list）', () => {
	test('有活着的会话 ⇒ session；会话不活着 ⇒ 链上活着的祖先 ⇒ 根会话', () => {
		const { state } = harnessOf()
		const root = agentOf('session-root', { status: 'running' })
		const child = agentOf('session-child', { parent: 'session-root' })
		state.live.set(root.id, root)
		state.live.set(child.id, child)
		state.sessions.set('session-root', sessionOf('session-root'))
		state.sessions.set('session-child', sessionOf('session-child', { parent: 'session-root' }))
		const ctx = ctxOf(state)

		assert.equal(skillScopeOf(ctx, 'session-child').layer, 'session')
		state.live.delete('session-child')
		const ancestor = skillScopeOf(ctx, 'session-child')
		assert.equal(ancestor.layer, 'root-agent')
		assert.equal(ancestor.scope, root, '要按活着的链上祖先 / 根会话读')
		assert.match(ancestor.why, /session-child|上级会话/, '要说清为什么退层：' + ancestor.why)
	})

	test('宿主没有 agents.roots（只有 get / list）也不许静默落到全局层', () => {
		const { state } = harnessOf()
		const root = agentOf('session-root')
		state.live.set(root.id, root)
		state.sessions.set('session-root', sessionOf('session-root'))
		const ctx = ctxOf(state)
		const agents = ctx.get('agents')
		assert.equal(typeof agents.roots, 'undefined', '假宿主与真宿主一致：没有 roots')
		const view = skillScopeOf(ctx, 'session-other')
		assert.equal(view.layer, 'root-agent', '退层要落到活着的根会话，而不是 global：' + JSON.stringify(view))
		assert.equal(view.scope, root)
	})

	test('取不到 Agent 注册表 ⇒ 如实说只读了全局层', () => {
		const view = skillScopeOf({ get: () => undefined }, 'sess-1')
		assert.equal(view.layer, 'global')
		assert.match(view.why, /全局层/)
	})

	test('有 Agent 注册表但没有活着的 Agent ⇒ 全局层，理由说"没有任何活着的 Agent"', () => {
		const ctx = { get: (name) => (name === 'agents' ? { get: () => undefined, list: () => [] } : undefined) }
		const view = skillScopeOf(ctx, 'sess-1')
		assert.equal(view.layer, 'global')
		assert.match(view.why, /没有任何活着的 Agent/)
	})

	test('只剩子会话活着（没有根会话）⇒ 按最近一个活着的会话读，并说清没有根会话', () => {
		const { state } = harnessOf()
		const child = agentOf('session-child', { parent: 'session-root' })
		state.live.set(child.id, child)
		state.sessions.set('session-child', sessionOf('session-child', { parent: 'session-root' }))
		const view = skillScopeOf(ctxOf(state), 'session-other')
		assert.equal(view.layer, 'root-agent')
		assert.equal(view.scope, child)
		assert.match(view.why, /没有活着的根会话/)
	})
})
