#!/usr/bin/env node
/**
 * 协作面（阶段 3–5）：任务包缺失读数、交接单读取、效率度量的纯函数与空账路径。
 */
import { beforeEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resetIsolatedHome } from './isolate.mjs'
import { collabMetricsOf, listHandoffNotes, recordHandoffNote } from '../lib/collab.js'
import { contextCostOf, handoffGapMetricsOf, markdownSummaryOf, roleOfOwner, taskDerivationsOf, timeMsOf } from '../lib/metrics.js'

beforeEach(resetIsolatedHome)

/** 空 fs：任何读都按结构化「未找到」处理（不把"读不到"降级成空文件的那条纪律不变）。 */
const emptyFs = {
	resolve() {
		const error = new Error('ENOENT')
		error.code = 'ENOENT'
		throw error
	},
	stat() {
		throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
	},
	readText() {
		throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
	},
	resolvePath: (path) => path,
}

/** 真文件系统之上的最小 `ctx.fs`（与其余自检同一套：方法名与宿主一一对应）。 */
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
		async writeText(target, data) {
			mkdirSync(dirname(pathOf(target)), { recursive: true })
			writeFileSync(pathOf(target), data)
		},
		processPath(target) {
			return pathOf(target)
		},
	}
}

const exec = { workspace: '/tmp/team-ops-collab-test', agent: { id: 'lead' } }

describe('协作面：任务包、交接单、度量', () => {
	test('交接单：空账时返回 0 条，不假装有数据', async () => {
		const listed = await listHandoffNotes({ fs: emptyFs, logger: { warn() {} } }, exec)
		assert.equal(listed.ok, true)
		assert.equal(listed.total, 0)
		assert.deepEqual(listed.notes, [])
	})

	test('度量：空任务板 + 空交接单 + 无冲突', async () => {
		const metrics = await collabMetricsOf(
			{ fs: emptyFs, agentTeams: { listTasks: () => [] }, logger: { warn() {} } },
			exec,
		)
		assert.equal(metrics.ok, true)
		assert.deepEqual(metrics.tasks, { total: 0, todo: 0, doing: 0, done: 0 })
		assert.equal(metrics.handoffs.total, 0)
		assert.equal(metrics.conflicts, 0)
		assert.equal(metrics.packMissing, 0)
	})

	test('交接单：写入真的落盘（只增、带 seq 与 writer），读回来是同一份', async () => {
		// 这条补的是**写入路径**：从前只有读与纯函数有用例，`recordHandoffNote` 一次都没被跑过。
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-handoff-'))
		const ctx = { fs: makeFs(), logger: { warn() {} } }
		const writer = { workspace, agent: { id: 'qa-1' } }
		const written = await recordHandoffNote(ctx, writer, { to: 'reviewer', artifact: '测试报告', path: 'docs/qa/report.md', need: '上线前看一遍' })
		assert.equal(written.ok, true)
		assert.equal(written.total, 1)
		assert.equal(written.note.from, 'qa-1', 'from 取的是调用方的 agent id（成员名）')
		assert.equal(written.note.to, 'reviewer', 'to 是接收**角色 id**，不是成员名')
		assert.equal(written.file, join(workspace, '.ops/handoffs.json'))
		const onDisk = JSON.parse(readFileSync(join(workspace, '.ops/handoffs.json'), 'utf8'))
		assert.equal(onDisk.version, 1)
		assert.equal(onDisk.seq, 1, '第一次写入 seq=1')
		assert.equal(onDisk.notes.length, 1)
		assert.deepEqual(Object.keys(onDisk.notes[0]).sort(), ['artifact', 'at', 'from', 'need', 'path', 'to'].sort())
		assert.ok(onDisk.writer !== undefined && onDisk.writer.pid !== undefined, '写者戳要在（并发判断靠它）')
		const listed = await listHandoffNotes(ctx, writer)
		assert.equal(listed.total, 1)
		assert.equal(listed.notes[0].need, '上线前看一遍')
	})

	test('交接单的发出方：按 agent id 反查原生名册，查不到才退回会话 id（不编名字）', async () => {
		// 工具拿到的 `exec.agent.id` 是**会话 id**（`session-…`）：直接写进 `from`，面板上就是一串 UUID，
		// 成员卡按成员名匹配的那一侧也永远对不上。这里核两条路：查得到用名字，查不到如实退回 id。
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-handoff-from-'))
		const roster = { listMembers: () => [{ id: 'session-47773a61', name: 'qa-1' }] }
		const ctx = { fs: makeFs(), get: (name) => (name === 'agentTeams' ? roster : undefined), logger: { warn() {} } }
		const writer = { workspace, agent: { id: 'session-47773a61' } }
		const known = await recordHandoffNote(ctx, writer, { to: 'reviewer', artifact: '测试报告', path: 'docs/qa/report.md', need: '上线前看一遍' })
		assert.equal(known.note.from, 'qa-1', '名册里有这一位 ⇒ from 写成员名，不写会话 id')

		const ctxUnknown = { fs: makeFs(), get: () => ({ listMembers: () => [] }), logger: { warn() {} } }
		const unknown = await recordHandoffNote(ctxUnknown, { workspace, agent: { id: 'session-deadbeef' } }, { to: 'qa', artifact: '规格', path: 'docs/x.md', need: '看一眼' })
		assert.equal(unknown.note.from, 'session-deadbeef', '名册里没有 ⇒ 如实退回 agent id（不编名字）')
	})

	test('度量：交接单已经读过 ⇒ 不再读一次盘（/collab 的"只读一次"）', async () => {
		// 传进来的那一份就是唯一一次读：`emptyFs.readText` 直接抛，任何多余的读都会让这条炸。
		const metrics = await collabMetricsOf(
			{ fs: emptyFs, agentTeams: { listTasks: () => [] }, logger: { warn() {} } },
			exec,
			{ handoffs: { ok: true, notes: [], file: '/tmp/team-ops-collab-test/.ops/handoffs.json', total: 7 } },
		)
		assert.equal(metrics.handoffs.total, 7, '总数照传进来的那一份（不重读）')
		assert.equal(metrics.handoffs.gaps, 0)
	})

	test('度量：任务包缺失按 `<!-- team-task:v1 -->` 块解析精确计数（不再用正则猜两格）', async () => {
		// 旧实现用「产物形态 / 验收判据」正则猜：写这两个词但没有结构化块的任务会被算作"齐"。
		// 现在判据只有一处（`readTaskPackage`）：**有合法块才算齐**，没块 / 坏 JSON / 形状不合都算缺失。
		const rows = [
			{ id: 'task-1', status: '已完成', description: '产物形态：判断；验收判据：跑测试' },
			{ id: 'task-2', status: '进行中', description: '<!-- team-task:v1 {"priority":"P1","acceptance":["跑测试"],"artifact":{"form":"none","paths":[]},"evidence":"npm test 退出码 0"} -->' },
			{ id: 'task-3', status: '待办', description: '<!-- team-task:v1 {"priority":"P9"} -->' },
		]
		const metrics = await collabMetricsOf(
			{ fs: emptyFs, agentTeams: { listTasks: () => rows }, logger: { warn() {} } },
			exec,
		)
		assert.equal(metrics.tasks.total, 3)
		assert.equal(metrics.tasks.done, 1)
		assert.equal(metrics.tasks.doing, 1)
		assert.equal(metrics.packMissing, 2, '只有 task-2 有合法任务包块：正则时代 task-1 会被误算成齐')
	})
})

// ── handoff 写入门（U-01）：描述声明「只有协调器能写」，成员调用要被拒 ──────────────

describe('handoff 写入门：按声明只有协调器能写（U-01）', () => {
	/**
	 * 挂上 `team/team-runtime.js` 的 `apply`，截出 `handoff` 工具。
	 * 调用者身份由 `tryMembership` 决定（与宿主同一判据的第①条：`role === 'lead'` 才是协调者）。
	 */
	async function mountHandoff(tryMembership) {
		const { apply } = await import('../team/team-runtime.js')
		const tools = new Map()
		const services = {
			agentTeams: { tryMembership, listMembers: () => [] },
			agents: { get: () => undefined, list: () => [] },
		}
		const ctx = {
			get: (name) => services[name],
			// 交接单写入走工作区的真文件系统（与其余自检同一套最小 ctx.fs）。
			fs: makeFs(),
			tools: {
				register(spec) {
					tools.set(spec.name, spec)
					return () => {}
				},
			},
			effect: (fn) => {
				const disposer = typeof fn === 'function' ? fn() : undefined
				return () => {
					if (typeof disposer === 'function') disposer()
				}
			},
			inject: () => () => {},
			on: () => () => {},
			logger: { warn() {}, info() {} },
			systemPrompt: { section: () => () => {}, getSectionOrder: () => 10 },
		}
		apply(ctx, {})
		const spec = tools.get('handoff')
		assert.ok(spec !== undefined, 'handoff 工具要挂上（实际：' + [...tools.keys()].join('、') + '）')
		return spec
	}

	const note = { to: 'reviewer', artifact: '测试报告', path: 'docs/qa/report.md', need: '上线前看一遍' }
	const memberAgent = { id: 'session-member', session: { header: { parentSession: 'session-lead' } } }
	const leadAgent = { id: 'session-lead' }

	test('成员身份 ⇒ ok:false，且 .ops/handoffs.json 不新增', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-handoff-gate-'))
		const spec = await mountHandoff(() => ({ role: 'teammate', name: 'qa-1' }))
		const execMember = { workspace, agent: memberAgent }
		// 工具真实出口（`textTool.execute` 把 handler 的回执序列化成 JSON）：可读拒绝一步到位。
		const out = JSON.parse(await spec.execute(note, execMember))
		assert.equal(out.ok, false, '成员不许写交接单：' + JSON.stringify(out).slice(0, 300))
		assert.match(String(out.error), /团队成员/, '拒绝理由要认出成员身份：' + out.error)
		assert.match(String(out.error), /不是协调者/)
		assert.equal(existsSync(join(workspace, '.ops/handoffs.json')), false, '被拒时一个文件都不该落')
		// ② 再调一次（同一个拒绝路径）⇒ 依旧不落盘，确认不是"第一次被拒、第二次漏过"
		const again = JSON.parse(await spec.execute(note, execMember))
		assert.equal(again.ok, false)
		assert.equal(existsSync(join(workspace, '.ops/handoffs.json')), false, '重复调用也不许落盘')
	})
	// 描述早已声明协调者专属，本单只补门、不改描述。
	test('声明的边界仍在（协调者专属 + handoffs.json），没有被改成"成员可写"', async () => {
		const spec = await mountHandoff(() => ({ role: 'lead' }))
		assert.match(spec.description, /handoffs\.json/)
		assert.match(spec.description, /只有协调器/)
		assert.match(spec.description, /成员身份调用会被拒/)
	})

	test('协调者 ⇒ ok:true，正常追加（两条都在、只增）', async () => {
		const workspace = mkdtempSync(join(tmpdir(), 'team-ops-handoff-gate-lead-'))
		const spec = await mountHandoff(() => ({ role: 'lead' }))
		const execLead = { workspace, agent: leadAgent }
		const first = JSON.parse(await spec.execute(note, execLead))
		assert.equal(first.ok, true, JSON.stringify(first).slice(0, 300))
		assert.equal(first.total, 1)
		const second = JSON.parse(await spec.execute({ ...note, need: '再看一眼' }, execLead))
		assert.equal(second.ok, true)
		assert.equal(second.total, 2, '只增：第二条之后总数 2')
		const onDisk = JSON.parse(readFileSync(join(workspace, '.ops/handoffs.json'), 'utf8'))
		assert.equal(onDisk.notes.length, 2)
		assert.deepEqual(onDisk.notes.map((entry) => entry.need), ['上线前看一遍', '再看一眼'])
	})
})

// ── 协作度量扩展（task-4 / 报告 P1-4） ────────────────────────────────────────

describe('协作度量派生：cycle time / WIP / 复核打回 / 返工 / 成本', () => {
	/** 一条合法任务包块（origin 里放任务号引用，供返工派生用）。 */
	const packageBlockOf = (origin) =>
		'<!-- team-task:v1 ' +
		JSON.stringify({
			priority: 'P1',
			acceptance: ['跑测试'],
			artifact: { form: 'doc', paths: ['docs/design/metrics-001.md'] },
			evidence: 'node --test',
			origin,
		}) +
		' -->'

	/** 原生 `TeamTaskView` 的最小行；用时按需补 `createdAt` / `updatedAt`。 */
	const taskRow = (patch) => ({
		id: 'task-1',
		revision: 1,
		subject: '改 A',
		description: '',
		status: 'pending',
		blockedBy: [],
		writeScopes: [],
		ready: false,
		writeScopeWarnings: [],
		...patch,
	})

	/** 2026-12-06T00:<minute>:00.000Z（同一份输入 ⇒ 同一串时刻，不读 now）。 */
	const isoAt = (minute) => new Date(Date.UTC(2026, 11, 6, 0, minute, 0)).toISOString()

	test('cycle time：有 createdAt/updatedAt 才用；缺时间戳如实标「无时间读数」，不拿 now 顶替', () => {
		const withTime = [
			taskRow({ id: 'task-1', status: 'completed', ownerName: 'backend-engineer-1', createdAt: isoAt(0), updatedAt: isoAt(10) }),
			taskRow({ id: 'task-2', status: 'completed', ownerName: 'qa-1', createdAt: isoAt(0), updatedAt: isoAt(5) }),
			// 这张没有时间字段：计进 missing，不参与统计（也不当成 0 时长）。
			taskRow({ id: 'task-3', status: 'completed', ownerName: 'qa-1' }),
		]
		const derived = taskDerivationsOf(withTime)
		assert.equal(derived.cycleTime.available, true)
		assert.equal(derived.cycleTime.unit, 'ms')
		assert.equal(derived.cycleTime.samples, 2)
		assert.equal(derived.cycleTime.missing, 1)
		assert.equal(derived.cycleTime.averageMs, 450000, '10 分钟与 5 分钟的平均 = 7.5 分钟')
		assert.equal(derived.cycleTime.medianMs, 450000)
		assert.equal(derived.cycleTime.minMs, 300000)
		assert.equal(derived.cycleTime.maxMs, 600000)
		assert.match(derived.cycleTime.note, /缺时间戳/)

		// 时间字段两种形态都认（ISO / epoch 毫秒）；坏值一律 null。
		assert.equal(timeMsOf('2026-12-06T00:10:00.000Z'), Date.parse('2026-12-06T00:10:00.000Z'))
		assert.equal(timeMsOf(1000), 1000)
		assert.equal(timeMsOf('不是时刻'), null)
		assert.equal(timeMsOf(-1), null)
		assert.equal(timeMsOf(undefined), null)

		// 全部缺时间戳 ⇒ 明确「无时间读数」，samples 0（不是 0 ms）。
		const noTime = taskDerivationsOf([taskRow({ id: 'task-9', status: 'completed', ownerName: 'qa-1' })])
		assert.equal(noTime.cycleTime.available, false)
		assert.equal(noTime.cycleTime.samples, 0)
		assert.match(noTime.cycleTime.reason, /无时间读数/)
		assert.ok(!JSON.stringify(noTime.cycleTime).includes('"averageMs"'), '没有样本就不给平均值')
	})

	test('WIP 只认进行中（待办不算在制）；每角色吞吐按累计完成数；角色按 <角色>-<序号> 归一', () => {
		const derived = taskDerivationsOf([
			taskRow({ id: 'task-1', status: 'in_progress', ownerName: 'backend-engineer-3' }),
			taskRow({ id: 'task-2', status: 'pending', ownerName: '' }),
			taskRow({ id: 'task-3', status: 'completed', ownerName: 'qa' }),
			taskRow({ id: 'task-4', status: '已完成', ownerName: 'qa-1' }),
		])
		assert.equal(derived.wip.count, 1, 'WIP = in_progress；pending 是还没开工')
		assert.deepEqual(derived.wip.byRole, [{ role: 'backend-engineer', count: 1 }])
		assert.equal(derived.throughput.done, 2)
		assert.deepEqual(derived.throughput.byRole, [{ role: 'qa', count: 2 }], '成员名 qa-1 与角色 id qa 归一到同一档')
		assert.equal(roleOfOwner(''), '未认领')
		assert.equal(roleOfOwner('reviewer'), 'reviewer')
		assert.equal(roleOfOwner('reviewer-2'), 'reviewer')
	})

	test('复核打回与返工：复核卡按文本点名任务号识别；返工只认任务包 origin 的显式引用', () => {
		const derived = taskDerivationsOf([
			taskRow({ id: 'task-1', status: 'completed', ownerName: 'backend-engineer-1', subject: '实现 A' }),
			// 复核卡：文本含「复核」且在正文点名 task-1。
			taskRow({ id: 'task-2', status: 'completed', ownerName: 'reviewer-1', subject: '复核 task-1：打回' }),
			// 返工卡：任务包 origin 显式引用复核卡 task-2。
			taskRow({
				id: 'task-3',
				status: 'in_progress',
				ownerName: 'backend-engineer-2',
				subject: '按复核意见返工',
				description: packageBlockOf('task-2 复核 §九'),
			}),
			taskRow({ id: 'task-4', status: 'in_progress', ownerName: 'backend-engineer-2', subject: '新功能' }),
		])
		assert.equal(derived.review.cards, 1)
		assert.equal(derived.review.rejected, 1)
		assert.equal(derived.review.rejectionRate, 100)
		assert.equal(derived.rework.count, 1)
		assert.deepEqual(derived.rework.tasks, ['task-3'])
		assert.deepEqual(derived.rework.byRole, [{ role: 'backend-engineer', count: 1 }])
		// `mentioned` 只是文本线索（task-2 的「打回」也会命中），不改主口径。
		assert.ok(derived.rework.mentioned.includes('task-2'))
		assert.ok(derived.rework.mentioned.includes('task-3'))
		assert.match(derived.rework.basis, /origin/)

		// 没有复核卡 ⇒ 打回率没有分母：available:false + rate null（不写 0%）。
		const noReview = taskDerivationsOf([taskRow({ id: 'task-1', status: 'completed' })])
		assert.equal(noReview.review.available, false)
		assert.equal(noReview.review.rejectionRate, null)
		// 只有"复核"字样、没点名任何任务号的卡不算复核卡。
		const vague = taskDerivationsOf([taskRow({ id: 'task-1', status: 'completed', subject: '做一次复核' })])
		assert.equal(vague.review.cards, 0)
	})

	test('同一份输入复算一致：两次派生与两次读数逐值相等（不读 now / mtime）', () => {
		const rows = [
			taskRow({ id: 'task-1', status: 'completed', ownerName: 'qa-1', createdAt: isoAt(0), updatedAt: isoAt(7) }),
			taskRow({ id: 'task-2', status: 'in_progress', ownerName: 'qa-1' }),
		]
		const first = taskDerivationsOf(rows)
		const second = taskDerivationsOf(rows)
		assert.deepEqual(first, second)
		const marks = [first, second].map((entry) => markdownSummaryOf({ tasks: { total: 2, todo: 0, doing: 1, done: 1 }, ...entry, handoffGaps: handoffGapMetricsOf([], 0), cost: { available: false, reason: '读不到' } }))
		assert.equal(marks[0], marks[1], '同一份读数渲染出同一段 Markdown')
	})

	test('交接缺字段率：按本次读到的交接单算；一条都没有时不给 0%', () => {
		const gaps = handoffGapMetricsOf(
			[
				{ artifact: '报告', path: 'docs/x.md', need: '看一眼' },
				{ artifact: '', path: 'docs/y.md', need: '看一眼' },
			],
			2,
		)
		assert.equal(gaps.available, true)
		assert.equal(gaps.sampled, 2)
		assert.equal(gaps.gaps, 1)
		assert.equal(gaps.gapRate, 50)
		const empty = handoffGapMetricsOf([], 0)
		assert.equal(empty.available, false)
		assert.equal(empty.gapRate, null)
		assert.match(empty.reason, /没有分母/)
	})

	test('成本/上下文：复用成员那份占用读数；缺 token-meter 如实说读不到，不写 0', async () => {
		const snapshot = {
			asOfSeq: 7,
			values: {
				contextPressure: { pressureTokens: 1000, projectedTokens: 900, contextWindow: 10000 },
				contextBreakdown: { systemTokens: 100, toolsTokens: 200, messageTokens: 300 },
			},
		}
		const costCtx = {
			get(name) {
				if (name === 'agents') return { get: (id) => (id === 'sess-1' ? { id: 'sess-1', session: {} } : undefined) }
				if (name === 'sessionProjections') return { snapshot: () => snapshot }
				if (name === 'tokenMeter') return {}
				return undefined
			},
		}
		const rows = [
			taskRow({ id: 'task-1', status: 'completed', ownerName: 'backend-engineer-1' }),
			taskRow({ id: 'task-2', status: 'completed', ownerName: 'backend-engineer-2' }),
		]
		const cost = await contextCostOf(costCtx, { agent: { id: 'sess-lead' } }, {
			members: [
				{ id: 'sess-1', name: 'backend-engineer-1' },
				{ id: 'sess-2', name: 'qa-1' },
			],
			rows,
		})
		assert.equal(cost.available, true, JSON.stringify(cost))
		const live = cost.members.find((member) => member.name === 'backend-engineer-1')
		assert.equal(live.tokens, 1000)
		assert.equal(live.contextWindow, 10000)
		assert.equal(live.percent, 10)
		assert.equal(live.source, 'live')
		const ended = cost.members.find((member) => member.name === 'qa-1')
		assert.equal(ended.tokens, null, '没有活会话且缓存 miss ⇒ 不给 token（不是 0）')
		assert.equal(ended.percent, null)
		// 每任务粗估：同角色 token 之和 ÷ 该角色已完成数，并标 estimated。
		assert.equal(cost.perTask.estimated, true)
		assert.deepEqual(cost.perTask.byRole, [{ role: 'backend-engineer', tokens: 1000, done: 2, tokensPerTask: 500 }])

		// 缺 token-meter：成员行仍在，但占用一律读不到（state=no-service），结论是「读不到」。
		const noMeter = await contextCostOf(
			{ get: (name) => (name === 'agents' ? { get: () => ({ id: 'sess-1', session: {} }) } : undefined) },
			{},
			{ members: [{ id: 'sess-1', name: 'backend-engineer-1' }], rows: [] },
		)
		assert.equal(noMeter.available, false)
		assert.equal(noMeter.members[0].state, 'no-service')
		assert.equal(noMeter.members[0].tokens, null)
		assert.match(noMeter.reason, /token-meter|读不到上下文/)
		assert.equal(noMeter.perTask.available, false)

		// 名册读不到：成员与每任务两格都如实说读不到。
		const noRoster = await contextCostOf({}, {}, {})
		assert.equal(noRoster.available, false)
		assert.deepEqual(noRoster.members, [])
		assert.match(noRoster.reason, /成员后端|listMembers/)
	})
})

describe('协作度量回执（collabMetricsOf）：旧字段不动 + 新字段齐 + Markdown 可贴', () => {
	const packageBlockOf = (origin) =>
		'<!-- team-task:v1 ' +
		JSON.stringify({ priority: 'P1', acceptance: ['跑测试'], artifact: { form: 'doc', paths: ['docs/x.md'] }, evidence: 'node --test', origin }) +
		' -->'
	const row = (patch) => ({
		id: 'task-1',
		revision: 1,
		subject: '改 A',
		description: '',
		status: 'pending',
		blockedBy: [],
		writeScopes: [],
		ready: false,
		writeScopeWarnings: [],
		...patch,
	})

	test('回执扩字段但旧四格逐字不变；同一份输入两次读数相等；Markdown 直接给结论', async () => {
		const rows = [
			row({ id: 'task-1', status: 'completed', ownerName: 'backend-engineer-1', createdAt: '2026-12-06T00:00:00.000Z', updatedAt: '2026-12-06T00:10:00.000Z' }),
			row({ id: 'task-2', status: 'completed', ownerName: 'reviewer-1', subject: '复核 task-1' }),
			row({ id: 'task-3', status: 'in_progress', ownerName: 'backend-engineer-2', description: packageBlockOf('task-2 复核 §九') }),
			row({ id: 'task-4', status: 'pending' }),
		]
		const handoffs = {
			ok: true,
			notes: [
				{ artifact: '报告', path: 'docs/x.md', need: '看一眼', at: '2026-12-06T00:00:00.000Z' },
				{ artifact: '', path: 'docs/y.md', need: '看一眼', at: '2026-12-06T00:01:00.000Z' },
			],
			file: '/tmp/team-ops-collab-test/.ops/handoffs.json',
			total: 2,
		}
		const ctx = { agentTeams: { listTasks: () => rows }, logger: { warn() {} } }
		const exec = { workspace: '/tmp/team-ops-collab-test', agent: { id: 'lead' } }
		const first = await collabMetricsOf(ctx, exec, { handoffs })
		const second = await collabMetricsOf(ctx, exec, { handoffs })
		assert.deepEqual(first, second, '同一快照复算一致（含 Markdown）')

		// 旧字段：判据与形状不动。
		assert.deepEqual(first.tasks, { total: 4, todo: 1, doing: 1, done: 2 })
		assert.deepEqual(first.handoffs, { total: 2, gaps: 1, file: handoffs.file })
		assert.equal(first.packMissing, 3, '只有 task-3 有合法块；其余三张计缺失')
		assert.equal(typeof first.conflicts, 'number')

		// 新字段：五项任务派生 + 交接率 + 成本 + 摘要都在。
		assert.equal(first.cycleTime.available, true)
		assert.equal(first.cycleTime.samples, 1)
		assert.equal(first.wip.count, 1)
		assert.equal(first.throughput.done, 2)
		assert.equal(first.review.cards, 1)
		assert.equal(first.rework.count, 1)
		assert.equal(first.handoffGaps.gapRate, 50)
		assert.equal(first.cost.available, false, '这个 ctx 没有成员后端 ⇒ 成本如实说读不到')
		assert.match(first.cost.reason, /成员后端|listMembers/)
		assert.equal(typeof first.markdown, 'string')
		assert.match(first.markdown, /^## 协作度量/)
		assert.match(first.markdown, /WIP：在制 1/)
		assert.match(first.markdown, /cycle time：平均 10\.0 分钟/, '摘要给人话（原始毫秒在 cycleTime 字段里）')
		assert.match(first.markdown, /复核：1 张，打回 1，打回率 100%/)
		assert.match(first.markdown, /返工：1 次（task-3）/)
		assert.match(first.markdown, /交接缺字段：1 \/ 2（50%）/)
		assert.match(first.markdown, /成本 \/ 上下文：读不到/)
	})

	test('任务板读不到 ⇒ 旧字段 null + 新任务派生一律 null（不拿空数组推 0）', async () => {
		const ctx = { fs: emptyFs, logger: { warn() {} } }
		const metrics = await collabMetricsOf(ctx, exec, { handoffs: { ok: true, notes: [], file: '/tmp/x/.ops/handoffs.json', total: 0 } })
		assert.equal(metrics.tasks, null)
		assert.equal(metrics.packMissing, null)
		for (const key of ['cycleTime', 'wip', 'throughput', 'review', 'rework']) assert.equal(metrics[key], null, key + ' 读不到任务板时必须是 null')
		assert.equal(metrics.handoffGaps.available, false)
		assert.match(metrics.markdown, /任务：读不到/)
		assert.match(metrics.markdown, /WIP：读不到/)
	})
})

// ── task-18：任务包 marker 单源（展示剥离不再抄第二份字面量） ───────────────

test('marker 单源：lib/metrics.js 引用 TASK_PACKAGE_MARKER，不再抄 team-task:v1 字面量', () => {
	const source = readFileSync('lib/metrics.js', 'utf8')
	assert.ok(source.includes('TASK_PACKAGE_MARKER'), '要引用 lib/task-package.js 的 marker')
	assert.ok(!source.includes('team-task:v1'), 'metrics.js 不许再有第二份 marker 字面量（展示剥离也走单源）')
})
