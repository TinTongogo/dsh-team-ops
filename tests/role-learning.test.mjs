#!/usr/bin/env node
/**
 * 学习闭环 4a / 4b（设计 `docs/design/role-memory-retrieval-and-learning-002.md` §四）。
 *
 * 两层用例：
 *   · **纯规则**：`distillLearningCandidatesOf`（复核打回/建议 → pitfall、重复约定/人的纠正 → convention、
 *     稳定步骤 → workflow、事实结论 → fact）与 `textSimilarityOf`；
 *   · **走真 handler**：`board_task complete` 成功后学习 pass 写角色记忆（source=auto、evidence 带 task id）、
 *     同 task id 重复收口不重复写、证据缺失 / 角色读不到跳过、学习 pass 失败不挡 complete、
 *     4b 只在同角色同 kind ≥2 条时生成候选且不调用 define。
 *
 * 全部用临时工作区 + 隔离 home，不碰仓库自己的记忆 / 文档。
 */
import { beforeEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resetIsolatedHome } from './isolate.mjs'
import { appendStructured } from '../lib/checkpoint.js'
import { appendMemoryEntry, normalizeMemoryText, parseMemoryText } from '../lib/memory-store.js'
import { teamCheckpoint } from '../team/gate/checkpoint-tool.js'
import {
	LEARNING_MAX_CANDIDATES,
	LEARNING_SIMILARITY_THRESHOLD,
	distillLearningCandidatesOf,
	learnFromCompletion,
	learningEvidenceOf,
	textSimilarityOf,
} from '../lib/role-learning.js'
import { nativeBoardTask } from '../team/gate/board-task.js'

beforeEach(resetIsolatedHome)

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 合法任务包（evidence 是命令 + 退出码 —— 学习 pass 的「强证据」来源）。 */
const VALID_PACKAGE = {
	priority: 'P1',
	acceptance: ['npm test 全绿'],
	artifact: { form: 'code', paths: ['lib/role-learning.js'] },
	evidence: 'npm test 退出码 0',
	review: 'none',
}

function blockOf(pkg = VALID_PACKAGE) {
	return `<!-- team-task:v1 ${JSON.stringify(pkg)} -->`
}

/** 真文件系统之上的最小 `ctx.fs`（与其余自检同一套方法名；`blockMemory` 用来模拟读失败）。 */
function makeFs(options = {}) {
	const pathOf = (target) => (typeof target === 'string' ? target : target?.path)
	const blocked = (path) => typeof options.blockMemory === 'string' && options.blockMemory !== '' && String(path).includes(options.blockMemory)
	const denied = (path) => {
		const error = new Error(`模拟：记忆路径读不到 ${path}`)
		error.code = 'EACCES'
		return error
	}
	return {
		async resolve(path) {
			return { path, displayPath: path }
		},
		async stat(target) {
			const path = pathOf(target)
			if (blocked(path)) throw denied(path)
			try {
				const info = statSync(path)
				return { type: info.isDirectory() ? 'directory' : 'file', size: info.size }
			} catch (error) {
				if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined
				throw error
			}
		},
		async readText(target) {
			const path = pathOf(target)
			if (blocked(path)) throw denied(path)
			return readFileSync(path, 'utf8')
		},
		async writeText(target, data) {
			const path = pathOf(target)
			if (blocked(path)) throw denied(path)
			mkdirSync(dirname(path), { recursive: true })
			writeFileSync(path, data)
		},
		processPath(target) {
			return pathOf(target)
		},
	}
}

/**
 * 原生任务板的**最小假件**：只实现 `board_task` 真会用到的四个方法。
 * 状态机照原生：claim 只从 pending、complete 只从 in_progress、CAS 对不上即拒。
 */
function nativeBoard() {
	const tasks = new Map()
	let seq = 0
	const viewOf = (task) => ({
		id: task.id,
		revision: task.revision,
		subject: task.subject,
		description: task.description,
		status: task.status,
		blockedBy: [],
		writeScopes: [],
		...(task.ownerName === undefined ? {} : { ownerName: task.ownerName }),
		ready: task.status === 'pending',
	})
	return {
		tasks,
		seed(task) {
			tasks.set(task.id, { revision: 1, blockedBy: [], writeScopes: [], ...task })
			return viewOf(tasks.get(task.id))
		},
		service: {
			async createTask(_caller, request) {
				const created = { id: 'task-' + String(++seq), revision: 1, subject: request.subject, description: request.description, status: 'pending' }
				tasks.set(created.id, created)
				return viewOf(created)
			},
			getTask: (_caller, id) => {
				const found = tasks.get(id)
				if (found === undefined) throw new Error(`team task "${id}" not found`)
				return viewOf(found)
			},
			listTasks: () => [...tasks.values()].map(viewOf),
			async updateTask(_caller, request) {
				const current = tasks.get(request.taskId)
				if (current === undefined) throw new Error(`team task "${request.taskId}" not found`)
				if (request.expectedRevision !== current.revision) throw new Error(`team task "${request.taskId}" revision mismatch`)
				let next
				switch (request.action) {
					case 'claim':
						if (current.status !== 'pending') throw new Error('only a pending task can be claimed')
						next = { ...current, status: 'in_progress', ownerName: current.ownerName ?? 'qa-1' }
						break
					case 'complete':
						if (current.status !== 'in_progress') throw new Error('only an in-progress task can complete')
						next = { ...current, status: 'completed' }
						break
					case 'reopen':
						next = { ...current, status: 'pending', ownerName: undefined }
						break
					default:
						throw new Error(`unknown action "${String(request.action)}"`)
				}
				next.revision = current.revision + 1
				next.id = current.id
				tasks.set(next.id, next)
				return viewOf(next)
			},
		},
	}
}

/** 一套能真跑 `board_task` 的环境：假原生任务板 + 真临时工作区。 */
function makeEnv(fsOptions = {}) {
	const workspace = mkdtempSync(join(tmpdir(), 'team-ops-role-learning-'))
	mkdirSync(join(workspace, '.ops'), { recursive: true })
	const native = nativeBoard()
	const ctx = {
		fs: makeFs(fsOptions),
		logger: { warn() {} },
		get: (name) => (name === 'agentTeams' ? native.service : undefined),
	}
	const agent = { id: 'session-lead', session: { header: { id: 'session-lead', cwd: workspace } } }
	const exec = { workspace, agent }
	return { workspace, native, ctx, exec, board: (args) => nativeBoardTask(ctx, exec, args) }
}

function roleMemoryPathOf(workspace, role = 'qa') {
	return join(workspace, '.dsh', 'team-ops', 'memory', 'roles', `${role}.md`)
}

/** 读某个角色的记忆条目（文件不存在 ⇒ 空数组），用与存储层同一份解析器。 */
function roleEntriesOf(workspace, role = 'qa') {
	const path = roleMemoryPathOf(workspace, role)
	try {
		return parseMemoryText(readFileSync(path, 'utf8')).entries
	} catch (error) {
		if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return []
		throw error
	}
}

/** 直接往 qa 角色记忆写一条 active 条目（模拟检查点自动提取等既有写入；绕过学习 pass）。 */
async function appendRoleEntryOf(env, { kind, text, evidence, tags = [] }) {
	const fetched = await appendMemoryEntry(
		env.ctx,
		env.workspace,
		{ kind, text, evidence, confidence: 'medium', tags: [...new Set([kind, 'auto-learning', ...tags])], source: 'auto', at: new Date().toISOString() },
		{ scope: 'role', role: 'qa', exec: env.exec },
	)
	return fetched.entry
}

/** 收口一条「in_progress、owner 是 qa-1」的任务（原生状态机要求 complete 前是进行中）。 */
async function completedTaskOf(env, { id = 'task-1', subject = '学习闭环落地', description = blockOf(), ownerName = 'qa-1' } = {}) {
	env.native.seed({ id, subject, description, status: 'in_progress', ownerName })
	return await env.board({ action: 'complete', id, expected_revision: 1 })
}

// ── 纯规则：蒸馏 ─────────────────────────────────────────────────────────────

describe('规则蒸馏：四类经验各归其位', () => {
	test('打回/建议 → pitfall；重复约定/人的纠正 → convention；稳定步骤 → workflow；事实结论 → fact', () => {
		const checkpointText = [
			'### 事实',
			'- 记忆文件一行一条，v2 格式共九段',
			'',
			'### 决定',
			'- 统一用 BM25 词面检索，不上向量层',
			'',
			'### 下一步',
			'- 先跑 npm test',
			'- 再跑 npm run docs',
		].join('\n')
		const distilled = distillLearningCandidatesOf({
			taskId: 'task-9',
			subject: '记忆检索落地',
			description: '',
			reviewNotes: ['复核意见：打回 —— 只写裸任务号，没给可核证据。'],
			qaNotes: ['约定：以后所有回执都带 task id 与命令退出码。'],
			checkpoint: { text: checkpointText },
		})
		const kinds = distilled.candidates.map((item) => item.kind)
		for (const kind of ['pitfall', 'convention', 'workflow', 'fact']) {
			assert.ok(kinds.includes(kind), `${kind} 应在候选里：${JSON.stringify(distilled.candidates)}`)
		}
		const workflow = distilled.candidates.find((item) => item.kind === 'workflow')
		assert.match(workflow.text, /先跑 npm test/)
		assert.match(workflow.text, /再跑 npm run docs/)
		const fact = distilled.candidates.find((item) => item.kind === 'fact')
		assert.match(fact.text, /九段/)
		assert.ok(distilled.candidates.length <= LEARNING_MAX_CANDIDATES)
	})

	test('关联复核卡（点名本任务、带结论）会读出 pitfall；没点名 / 没结论的卡不猜', () => {
		const distilled = distillLearningCandidatesOf({
			taskId: 'task-7',
			subject: '实现',
			description: '',
			relatedTasks: [
				{ id: 'task-8', subject: '复核 task-7：打回 —— 证据必须是命令与退出码', description: '' },
				{ id: 'task-9', subject: '复核 task-6', description: '范围：任务包 v1' },
				{ id: 'task-10', subject: '随便一张卡', description: '和本任务无关' },
			],
		})
		const pitfalls = distilled.candidates.filter((item) => item.kind === 'pitfall')
		assert.equal(pitfalls.length, 1, JSON.stringify(distilled.candidates))
		assert.match(pitfalls[0].text, /打回/)
		assert.match(pitfalls[0].text, /证据/)
	})

	test('文本相似度：同文 = 1；只差标点接近 1；措辞不同低于阈值', () => {
		assert.equal(textSimilarityOf('统一用 BM25 检索', '统一用 BM25 检索'), 1)
		const near = textSimilarityOf('统一用 BM25 做检索', '统一用 BM25 做检索。')
		assert.ok(near >= LEARNING_SIMILARITY_THRESHOLD, `只差标点应判接近 1：${near}`)
		const far = textSimilarityOf('先跑全量测试再更新文档', '回执里必须带命令与退出码')
		assert.ok(far < LEARNING_SIMILARITY_THRESHOLD, `措辞不同不该判重：${far}`)
	})

	test('证据归一：命令 / 路径#行 / HD 都带 task id；纯描述与裸 task 号给 null', () => {
		assert.equal(learningEvidenceOf('npm test 退出码 0', 'task-3'), 'npm test 退出码 0（task-3）')
		assert.equal(learningEvidenceOf('lib/role-learning.js#L42', 'task-3'), 'lib/role-learning.js#L42（task-3）')
		assert.equal(learningEvidenceOf('HD-051', 'task-3'), 'HD-051#task-3')
		assert.equal(learningEvidenceOf('这里写得不对要重写', 'task-3'), null)
		assert.equal(learningEvidenceOf('docs/design/x.md', 'task-3'), null, '无 # 的 docs 路径过不了 auto 的强证据门槛')
	})
})

// ── 4a：完成 → 角色记忆 ─────────────────────────────────────────────────────

describe('4a：任务收口后角色记忆新增（source=auto、evidence 带 task id）', () => {
	test('完成一条任务 → 复核打回落成 pitfall 并写进 qa 角色记忆', async () => {
		const env = makeEnv()
		const description = `${blockOf()}\n\n复核意见：打回 —— evidence 只写了任务号，必须写命令与退出码。`
		const done = await completedTaskOf(env, { description })
		assert.equal(done.ok, true, JSON.stringify(done).slice(0, 800))
		assert.equal(done.learning.ok, true, JSON.stringify(done.learning).slice(0, 800))
		assert.equal(done.learning.role, 'qa')
		assert.ok(done.learning.written.length >= 1, '角色记忆应新增条目：' + JSON.stringify(done.learning))
		const entries = roleEntriesOf(env.workspace)
		const pitfall = entries.find((entry) => entry.kind === 'pitfall')
		assert.ok(pitfall !== undefined, '角色记忆里应有 pitfall：' + JSON.stringify(entries))
		assert.equal(pitfall.source, 'auto')
		assert.ok(pitfall.evidence.includes('task-1'), 'evidence 必须带 task id：' + pitfall.evidence)
		assert.match(pitfall.text, /打回/)
		assert.equal(done.task.status, 'completed', '学习 pass 不改变任务状态')
	})

	test('检查点里的结论在收口后进入角色记忆（evidence 指向检查点分节）', async () => {
		const env = makeEnv()
		// 收口前先写一份结构化检查点（与 board_task complete 同一落点函数）。
		env.native.seed({ id: 'task-1', subject: '检查点学习', description: blockOf(), status: 'in_progress', ownerName: 'qa-1' })
		await appendStructured(env.workspace, 'session-lead', 'task-1', { summary: '本次实现完成', facts: ['记忆条目按 v2 九段落盘，一行一条'], decisions: [], next: [] })
		const done = await env.board({ action: 'complete', id: 'task-1', expected_revision: 1 })
		assert.equal(done.ok, true, JSON.stringify(done).slice(0, 800))
		const entries = roleEntriesOf(env.workspace)
		const fact = entries.find((entry) => entry.kind === 'fact')
		assert.ok(fact !== undefined, '检查点事实应落成 fact：' + JSON.stringify(entries))
		assert.match(fact.evidence, /docs\/team\/checkpoints\/task-1/, 'evidence 应指向检查点文件：' + fact.evidence)
	})

	test('同一 task id 重复收口（reopen → claim → complete）不重复写', async () => {
		const env = makeEnv()
		const description = `${blockOf()}\n\n复核意见：打回 —— evidence 只写了任务号，必须写命令与退出码。`
		const done = await completedTaskOf(env, { description })
		assert.equal(done.ok, true, JSON.stringify(done).slice(0, 800))
		const before = roleEntriesOf(env.workspace)
		assert.ok(before.length >= 1)
		const reopened = await env.board({ action: 'reopen', id: 'task-1', expected_revision: done.task.revision })
		assert.equal(reopened.ok, true, JSON.stringify(reopened).slice(0, 400))
		const claimed = await env.board({ action: 'claim', id: 'task-1', expected_revision: reopened.task.revision })
		assert.equal(claimed.ok, true, JSON.stringify(claimed).slice(0, 400))
		const again = await env.board({ action: 'complete', id: 'task-1', expected_revision: claimed.task.revision })
		assert.equal(again.ok, true, JSON.stringify(again).slice(0, 800))
		assert.equal(again.learning.written.length, 0, '第二次收口不该重复写：' + JSON.stringify(again.learning))
		assert.ok(again.learning.skipped.some((item) => String(item.reason).includes('duplicate')), JSON.stringify(again.learning.skipped))
		assert.equal(roleEntriesOf(env.workspace).length, before.length, '角色记忆行数不该变')
	})
})

// ── 4a：失败 / 跳过路径 ─────────────────────────────────────────────────────

describe('4a：证据缺失 / 角色读不到 / 学习失败', () => {
	test('证据缺失不写（复核意见里没有命令 / 路径#行 / HD）', async () => {
		const env = makeEnv()
		const result = await learnFromCompletion(
			env.ctx,
			env.exec,
			{ taskId: 'task-1', subject: '只有复核意见', description: '', reviewNotes: ['复核意见：打回 —— 这里写得不对，要重写。'] },
			{ role: 'qa' },
		)
		assert.equal(result.ok, true)
		assert.equal(result.written.length, 0, JSON.stringify(result.written))
		assert.ok(result.skipped.some((item) => String(item.reason).includes('缺证据')), JSON.stringify(result.skipped))
		assert.equal(roleEntriesOf(env.workspace).length, 0)
	})

	test('角色读不到 ⇒ skipped 并给原因，不写任何文件', async () => {
		const env = makeEnv()
		const result = await learnFromCompletion(
			env.ctx,
			env.exec,
			{ taskId: 'task-1', description: blockOf(), reviewNotes: ['复核意见：打回 —— 证据只写任务号。'], evidence: 'npm test 退出码 0' },
			{ role: '' },
		)
		assert.equal(result.ok, true)
		assert.equal(result.role, '')
		assert.equal(result.written.length, 0)
		assert.equal(result.candidates.length, 0)
		assert.ok(result.skipped.some((item) => String(item.reason).includes('角色读不到')), JSON.stringify(result.skipped))
	})

	test('owner 读不出角色（lead 自己收口）⇒ 回执 learning 里 skipped 给原因，complete 照常成功', async () => {
		const env = makeEnv()
		env.native.seed({ id: 'task-1', subject: '协调者自己收口', description: blockOf(), status: 'in_progress', ownerName: 'lead' })
		const done = await env.board({ action: 'complete', id: 'task-1', expected_revision: 1 })
		assert.equal(done.ok, true, JSON.stringify(done).slice(0, 800))
		assert.equal(done.learning.role, '')
		assert.ok(done.learning.skipped.some((item) => String(item.reason).includes('角色读不到')), JSON.stringify(done.learning.skipped))
	})

	test('学习 pass 失败（角色记忆读失败）时 complete 仍成功、状态仍是 completed', async () => {
		const env = makeEnv({ blockMemory: join('.dsh', 'team-ops', 'memory') })
		const description = `${blockOf()}\n\n复核意见：打回 —— evidence 只写了任务号，必须写命令与退出码。`
		const done = await completedTaskOf(env, { description })
		assert.equal(done.ok, true, '学习失败不许把收口变成失败：' + JSON.stringify(done).slice(0, 800))
		assert.equal(done.task.status, 'completed')
		assert.equal(done.learning.ok, false)
		assert.ok((done.learning.warnings ?? []).some((line) => line.includes('学习 pass') || line.includes('角色记忆读不到')), JSON.stringify(done.learning.warnings))
		assert.equal(roleEntriesOf(env.workspace).length, 0)
	})
})

// ── task-17 阻断修复：与检查点自动提取对齐 / 超时 / 4b 计数 ───────────────────

describe('阻断 1 修复：跨 kind 判重 + 检查点自动提取对齐', () => {
	test('跨 kind 判重：检查点自动提取写过的同文条目（decision），学习 pass 不再另写（fact）', async () => {
		const env = makeEnv()
		const text = '学习 pass 超时只告警，不挡收口'
		await appendRoleEntryOf(env, { kind: 'decision', text, evidence: 'docs/team/checkpoints/task-1--abcd1234.md#decisions' })
		const pass = await learnFromCompletion(
			env.ctx,
			env.exec,
			{ taskId: 'task-1', description: '', evidence: 'npm test 退出码 0', checkpoint: { text: `### 决定\n- ${text}` } },
			{ role: 'qa' },
		)
		assert.equal(pass.written.length, 0, '同文条目已存在时不该再写：' + JSON.stringify(pass.written))
		const duplicate = pass.skipped.find((item) => String(item.reason).includes('duplicate'))
		assert.ok(duplicate !== undefined, JSON.stringify(pass.skipped))
		assert.match(duplicate.reason, /kind=decision/, '跳过原因要写清与哪条（含 kind）重复：' + duplicate.reason)
		assert.equal(roleEntriesOf(env.workspace).length, 1, '角色记忆里同文只留 1 条')
	})

	test('team_checkpoint write（触发自动提取）→ board_task complete：同一句只留 1 条、学习 pass 只补新条目', async () => {
		const env = makeEnv()
		env.native.seed({ id: 'task-1', subject: '检查点与学习对齐', description: blockOf(), status: 'in_progress', ownerName: 'qa-1' })
		// 成员名 `qa-1` + parentSession ⇒ teamRootOf 判 teammate，自动提取归角色 qa（走真实归属链，不手填 role）。
		const memberAgent = { id: 'session-member-qa', name: 'qa-1', session: { header: { id: 'session-member-qa', cwd: env.workspace, parentSession: 'session-lead' } } }
		const memberExec = { workspace: env.workspace, agent: memberAgent }
		const written = await teamCheckpoint(env.ctx, memberExec, {
			action: 'write',
			task: 'task-1',
			summary: '学习闭环与检查点自动提取对齐',
			facts: ['记忆条目按 v2 九段格式一行一条落盘'],
			decisions: ['学习 pass 超时只告警，不挡收口'],
			next: ['先跑 npm test', '再跑 npm run docs'],
		})
		assert.equal(written.ok, true, JSON.stringify(written).slice(0, 800))
		assert.ok((written.memory?.written ?? []).length >= 2, '检查点自动提取应先写角色记忆：' + JSON.stringify(written.memory).slice(0, 600))
		const before = roleEntriesOf(env.workspace)
		assert.ok(before.length >= 2)
		const done = await env.board({ action: 'complete', id: 'task-1', expected_revision: 1 })
		assert.equal(done.ok, true, JSON.stringify(done).slice(0, 800))
		assert.equal(done.learning.ok, true, JSON.stringify(done.learning).slice(0, 800))
		const after = roleEntriesOf(env.workspace)
		// ① 归一文本跨 kind 也不许重复（修复前：decision + fact 各写一条同一句）。
		const texts = after.map((entry) => normalizeMemoryText(entry.text))
		assert.equal(new Set(texts).size, texts.length, '角色记忆里同一句只许留 1 条（跨 kind）：' + JSON.stringify(after))
		// ② 自动提取写过的那句仍然是 decision，学习 pass 没有另起一条 fact。
		const decisions = after.filter((entry) => normalizeMemoryText(entry.text) === '学习 pass 超时只告警，不挡收口')
		assert.equal(decisions.length, 1)
		assert.equal(decisions[0].kind, 'decision')
		// ③ 学习 pass 只补检查点自动提取不产出的那部分（下一步 → workflow），且回执写明跨 kind 重复。
		assert.equal(done.learning.written.length, 1, JSON.stringify(done.learning.written))
		assert.equal(done.learning.written[0].kind, 'workflow')
		assert.equal(after.length, before.length + 1, `收口前后条目数应为 ${before.length} → ${before.length + 1}，实际 ${before.length} → ${after.length}`)
		assert.ok(
			done.learning.skipped.some((item) => String(item.reason).includes('duplicate') && /decision|fact/.test(String(item.reason))),
			'学习回执要写清被自动提取的既有条目挡下：' + JSON.stringify(done.learning.skipped),
		)
		// ④ 同一任务的自动提取多条（decision ×2）不算「模式重复」，4b 不该生成候选。
		assert.deepEqual(done.learning.roleCandidates?.generated ?? [], [], '同一任务的重复条目不该推高 4b 计数')
		assert.equal(existsSync(join(env.workspace, 'docs', 'team', 'role-candidates', 'qa.md')), false)
	})

	test('4b 计数收紧：同 kind 但同一任务的多条不算模式；跨任务才生成', async () => {
		const env = makeEnv()
		await appendRoleEntryOf(env, { kind: 'fact', text: '记忆条目按 v2 九段落盘，一行一条', evidence: 'docs/team/checkpoints/task-1--abcd1234.md#facts' })
		await appendRoleEntryOf(env, { kind: 'fact', text: '角色记忆只写 scope=role，不写项目记忆', evidence: 'docs/team/checkpoints/task-1--abcd1234.md#decisions' })
		const sameTask = await learnFromCompletion(env.ctx, env.exec, { taskId: 'task-9', subject: '无候选', description: '' }, { role: 'qa' })
		assert.equal(roleEntriesOf(env.workspace).length, 2)
		assert.deepEqual(sameTask.roleCandidates.generated, [], '同一任务的两条 fact 不算「模式出现 ≥2 次」')
		assert.equal(existsSync(join(env.workspace, 'docs', 'team', 'role-candidates', 'qa.md')), false)
		await appendRoleEntryOf(env, { kind: 'fact', text: '检索不上向量层，先用 BM25 词面检索', evidence: 'docs/team/checkpoints/task-2--abcd1234.md#facts' })
		const crossTask = await learnFromCompletion(env.ctx, env.exec, { taskId: 'task-10', subject: '无候选', description: '' }, { role: 'qa' })
		assert.deepEqual(crossTask.roleCandidates.generated, ['qa:fact'], JSON.stringify(crossTask.roleCandidates))
		const text = readFileSync(join(env.workspace, 'docs', 'team', 'role-candidates', 'qa.md'), 'utf8')
		assert.match(text, /来自 \*\*2\*\* 个不同任务/)
	})

	test('超时覆盖前置 board list：complete 到点返回，超时后不再写角色记忆', async () => {
		const env = makeEnv()
		env.native.seed({ id: 'task-1', subject: '慢板读', description: blockOf(), status: 'in_progress', ownerName: 'qa-1' })
		const originalList = env.native.service.listTasks
		let listCalls = 0
		// 第 1 次是收口里的交接快照（立即返回）；第 2 次是学习 pass 的前置读取（挂 2.2s）。
		env.native.service.listTasks = (caller) => {
			listCalls += 1
			if (listCalls <= 1) return originalList(caller)
			return new Promise((resolve) => setTimeout(() => resolve(originalList(caller)), 2200))
		}
		const started = Date.now()
		const done = await env.board({ action: 'complete', id: 'task-1', expected_revision: 1 })
		const elapsed = Date.now() - started
		assert.equal(done.ok, true, JSON.stringify(done).slice(0, 800))
		assert.equal(done.task.status, 'completed')
		assert.equal(done.learning.ok, false)
		assert.equal(done.learning.timedOut, true, JSON.stringify(done.learning))
		assert.ok((done.learning.warnings ?? []).some((line) => line.includes('超时')), JSON.stringify(done.learning.warnings))
		assert.ok(elapsed < 3500, `有界超时该在 2s 附近返回（含其余收口动作），实际 ${elapsed}ms`)
		// 等后台那次（board list 2.2s 后才返回）走完：过了 deadline 不许再写。
		await new Promise((resolve) => setTimeout(resolve, 900))
		assert.equal(roleEntriesOf(env.workspace).length, 0, '超时后不得再写角色记忆')
		assert.equal(existsSync(join(env.workspace, '.dsh', 'team-ops', 'memory', 'roles', 'qa.md')), false)
	})
})

// ── 4b：能力候选（≥2 条才生成，不自动 define） ─────────────────────────────

describe('4b：同一模式累计 ≥2 条 active 条目才生成候选，且不调用 define', () => {
	test('1 条不生成；2 条生成 docs/team/role-candidates/qa.md；marker 幂等；包内 ROLE.md 不被改', async () => {
		const env = makeEnv()
		const roleFile = join(REPO_ROOT, 'team', 'roles', 'qa', 'ROLE.md')
		const roleBefore = readFileSync(roleFile, 'utf8')
		const first = await learnFromCompletion(
			env.ctx,
			env.exec,
			{
				taskId: 'task-1',
				subject: '第一次收口',
				description: '',
				reviewNotes: ['复核意见：打回 —— 第一次忘了写命令与退出码。'],
				evidence: 'npm test 退出码 0',
			},
			{ role: 'qa' },
		)
		assert.equal(first.written.length, 1, JSON.stringify(first.skipped))
		assert.deepEqual(first.roleCandidates.generated, [], '只有 1 条时不该生成候选')
		const candidateFile = join(env.workspace, 'docs', 'team', 'role-candidates', 'qa.md')
		assert.equal(existsSync(candidateFile), false, '文件不存在时连目录都不该建')

		const second = await learnFromCompletion(
			env.ctx,
			env.exec,
			{
				taskId: 'task-2',
				subject: '第二次收口',
				description: '',
				reviewNotes: ['复核意见：打回 —— 第二次把证据写成了裸任务号。'],
				evidence: 'node --test tests/role-learning.test.mjs 退出码 0',
			},
			{ role: 'qa' },
		)
		assert.equal(second.written.length, 1, JSON.stringify(second.skipped))
		assert.deepEqual(second.roleCandidates.generated, ['qa:pitfall'], JSON.stringify(second.roleCandidates))
		const text = readFileSync(candidateFile, 'utf8')
		assert.match(text, /role-candidate:v1 key=qa:pitfall/)
		assert.match(text, /建议 define 参数/)
		assert.match(text, /本文件不调用 `define`/)
		assert.match(text, /"tool": "define"/)
		assert.match(text, /"kind": "role"/)
		// **不自动改角色定义**：包内 ROLE.md 逐字节没变，工作区也没有新 roles 目录。
		assert.equal(readFileSync(roleFile, 'utf8'), roleBefore, '4b 不许改 ROLE.md')
		assert.equal(existsSync(join(env.workspace, 'team', 'roles')), false)

		const third = await learnFromCompletion(
			env.ctx,
			env.exec,
			{
				taskId: 'task-3',
				subject: '第三次收口',
				description: '',
				reviewNotes: ['复核意见：打回 —— 第三次又漏了退出码。'],
				evidence: 'npm test 退出码 0',
			},
			{ role: 'qa' },
		)
		assert.equal(third.written.length, 1)
		assert.ok(third.roleCandidates.skipped.includes('qa:pitfall'), JSON.stringify(third.roleCandidates))
		const after = readFileSync(candidateFile, 'utf8')
		assert.equal(after.split('role-candidate:v1 key=qa:pitfall').length - 1, 1, 'marker 只许出现一次（幂等）')
	})

	test('候选文件不可用（落点被占成目录）时只告警，角色记忆照写、不抛', async () => {
		const env = makeEnv()
		// 把候选文件的位置占成目录 ⇒ 读 / 追加都会失败；4b 只许告警。
		mkdirSync(join(env.workspace, 'docs', 'team', 'role-candidates', 'qa.md'), { recursive: true })
		const first = await learnFromCompletion(
			env.ctx,
			env.exec,
			{ taskId: 'task-1', description: '', reviewNotes: ['复核意见：打回 —— 第一处证据缺失。'], evidence: 'npm test 退出码 0' },
			{ role: 'qa' },
		)
		const second = await learnFromCompletion(
			env.ctx,
			env.exec,
			{ taskId: 'task-2', description: '', reviewNotes: ['复核意见：打回 —— 第二处证据缺失。'], evidence: 'npm test 退出码 0' },
			{ role: 'qa' },
		)
		assert.equal(first.written.length, 1)
		assert.equal(second.written.length, 1)
		assert.deepEqual(second.roleCandidates.generated, [], '写失败时 generated 为空')
		assert.ok((second.roleCandidates.warnings ?? []).some((line) => line.includes('能力候选')), JSON.stringify(second.roleCandidates))
		assert.equal(roleEntriesOf(env.workspace).length, 2, '角色记忆照写，不受 4b 失败影响')
	})
})
