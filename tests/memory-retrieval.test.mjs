/**
 * 记忆可解释检索（v2 / task-5 能力，S2 后仍保留）：召回反馈 + 冲突提示 + HD-037。
 *
 * v2（HD-051）只剩 active：本文件不再测 tidy/compact/retire（动作已下线），
 * 只钉仍保留的读面：usage 三流（events / retrievals / feedback）、命中率/采用率、
 * 冲突提示与「记忆正文不进系统提示」。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { appendMemoryEntry, memoryRootsOf } from '../lib/memory-store.js'
import { memoryConflictsOf, readUsageLedger, retrievalMetricsOf, usagePathFor } from '../lib/memory-usage.js'
import { teamMemory } from '../lib/memory-tool.js'
import { createMemoryRoutes } from '../lib/memory-routes.js'
import { roleOfName } from '../team/native-layer.js'

const NOW = Date.parse('2026-12-10T00:00:00Z')
const IDS = {
	conflictA: 'M-a1a1a1a1',
	conflictB: 'M-b2b2b2b2',
	samePolarity: 'M-c3c3c3c3',
	otherKind: 'M-d4d4d4d4',
	noSharedTag: 'M-07070707',
	supersedeNew: 'M-e5e5e5e5',
	supersedeOld: 'M-f6f6f6f6',
	hit: 'M-11111111',
}

/** 最小真文件系统 ctx（与其余记忆自检同一套方法名）。 */
async function harness() {
	const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-retrieval-'))
	const ctx = {
		fs: {
			resolve: async (path) => ({ path }),
			processPath: (target) => target.path,
			stat: (target) => stat(target.path),
			readText: (target) => readFile(target.path, 'utf8'),
			writeText: (target, text) => writeFile(target.path, text, 'utf8'),
		},
		get: () => undefined,
	}
	const deps = {
		roleIds: ['qa', 'reviewer'],
		roleOfName,
		coordinatorCheckOf: () => ({ ok: false, reason: '成员不是协调者' }),
		dshHome: join(dir, 'dsh-home'),
		now: () => NOW,
	}
	const exec = (name) => ({ agent: { name, session: { header: { cwd: dir } } } })
	const leadDeps = { ...deps, coordinatorCheckOf: () => ({ ok: true }) }
	return { ctx, dir, deps, leadDeps, exec }
}

async function addEntry(ctx, dir, body, options = {}) {
	return appendMemoryEntry(
		ctx,
		dir,
		{
			kind: 'fact',
			at: '2026-12-01T00:00:00.000Z',
			confidence: 'medium',
			tags: [],
			evidence: 'package.json#L24',
			source: 'lead',
			supersedes: [],
			...body,
		},
		{ scope: options.scope ?? 'project', role: options.role, dshHome: options.dshHome },
	)
}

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

const rootsOf = (dir, deps) => memoryRootsOf(dir, { dshHome: deps.dshHome })
const ledgerOf = async (ctx, dir, deps, scope = 'project') => readUsageLedger(ctx, usagePathFor(dir, rootsOf(dir, deps), scope), {})

/** 冲突用例的固定条目（正文都 ≥12 字、证据可核，避免入口校验先拦）。 */
function conflictEntries() {
	const base = { kind: 'fact', at: '2026-12-01T00:00:00.000Z', confidence: 'medium', evidence: 'npm test', source: 'lead', status: 'active', supersedes: [] }
	return [
		{ ...base, id: IDS.conflictA, tags: ['deploy'], text: '部署前必须跑完整测试再上线（用例甲）。' },
		{ ...base, id: IDS.conflictB, tags: ['deploy'], text: '部署前不要跑完整测试再上线（用例乙）。' },
		{ ...base, id: IDS.samePolarity, tags: ['release'], text: '发布后必须写回滚说明再收工（用例丙）。' },
		{ ...base, id: IDS.otherKind, kind: 'decision', tags: ['deploy'], text: '部署前不要跑完整测试再上线（另一类）。' },
		{ ...base, id: IDS.noSharedTag, kind: 'convention', tags: ['other'], text: '部署前不要跑完整测试再上线（无共享 tag）。' },
		{ ...base, id: IDS.supersedeNew, tags: ['rollback'], text: '回滚脚本必须双人复核（新结论）。', supersedes: [IDS.supersedeOld] },
		{ ...base, id: IDS.supersedeOld, tags: ['rollback'], text: '回滚脚本只需一人看（旧结论）。' },
	]
}

// ── 一、召回反馈（写 usage 派生账） ──────────────────────────────────────────

test('inject / recall / feedback 三流各自落账；events（U 分量）不被 recall 污染', async () => {
	const h = await harness()
	try {
		const entry = await addEntry(h.ctx, h.dir, { id: IDS.hit, text: '记忆检索反馈：命中条目用于测试。', evidence: 'docs/design/memory-retrieval-001.md#召回', kind: 'decision', confidence: 'high' })
		// inject：写 events（U 分量）+ retrievals（检索）；不写 feedback。
		const injected = await teamMemory(h.ctx, h.exec('lead'), { action: 'inject', query: '反馈', budget: 800 }, h.leadDeps)
		assert.equal(injected.ok, true, JSON.stringify(injected))
		assert.ok(injected.items.some((item) => item.id === entry.entry.id))
		let ledger = await ledgerOf(h.ctx, h.dir, h.deps)
		assert.equal(ledger.events.length, 1, 'inject 选中账只写 events 一条')
		assert.deepEqual([...ledger.events[0].ids].sort(), injected.items.map((item) => item.id).sort())
		assert.equal(ledger.retrievals.length, 1)
		assert.equal(ledger.retrievals[0].action, 'inject')
		assert.equal(ledger.feedback.length, 0)

		// recall：只写 retrievals（「看过 ≠ 用过」，不进 U 分量）。
		const recalled = await teamMemory(h.ctx, h.exec('lead'), { action: 'recall', query: '反馈' }, h.leadDeps)
		assert.equal(recalled.ok, true, JSON.stringify(recalled))
		assert.deepEqual(recalled.retrieval, { action: 'recall', returned: recalled.count, empty: recalled.count === 0 })
		ledger = await ledgerOf(h.ctx, h.dir, h.deps)
		assert.equal(ledger.events.length, 1, 'recall 不许改 U 分量账')
		assert.equal(ledger.retrievals.length, 2)

		// feedback：显式采用（只记 id / 来源标签，不写记忆正文）。
		const feedback = await teamMemory(h.ctx, h.exec('lead'), { action: 'feedback', ids: [entry.entry.id], query: '反馈' }, h.leadDeps)
		assert.equal(feedback.ok, true, JSON.stringify(feedback))
		assert.deepEqual(feedback.recorded.ids, [entry.entry.id])
		ledger = await ledgerOf(h.ctx, h.dir, h.deps)
		assert.equal(ledger.feedback.length, 1)
		assert.equal(ledger.feedback[0].caller, 'lead')
		assert.equal(ledger.events.length, 1, 'feedback 也不许改 U 分量账')
		assert.equal(feedback.retrieval.retrievals.total, 2)
		assert.ok(feedback.retrieval.adoptionRate > 0, JSON.stringify(feedback.retrieval))

		// status 回执带同一份读数。
		const status = await teamMemory(h.ctx, h.exec('lead'), { action: 'status' }, h.leadDeps)
		assert.equal(status.ok, true)
		assert.equal(status.retrieval.retrievals.total, 2)
		assert.equal(status.retrieval.feedback.total, 1)
		assert.equal(typeof status.retrieval.retrievals.hitRate, 'number')
	} finally {
		await rm(h.dir, { recursive: true, force: true })
	}
})

test('没有检索记录 / 没有反馈时给 null（不写 0/0）；坏账本只 warning 且不被覆盖', async () => {
	const empty = retrievalMetricsOf({})
	assert.equal(empty.retrievals.total, 0)
	assert.equal(empty.retrievals.hitRate, null)
	assert.equal(empty.retrievals.emptyRate, null)
	assert.equal(empty.adoptionRate, null)
	const mixed = retrievalMetricsOf({
		retrievals: [{ at: '2026-12-01T00:00:00.000Z', action: 'recall', scope: 'project', queryHash: 'h1', ids: [IDS.conflictA, IDS.conflictB], returned: 2, empty: false }],
		feedback: [{ at: '2026-12-01T00:00:01.000Z', scope: 'project', ids: [IDS.conflictB, IDS.samePolarity] }],
	})
	assert.equal(mixed.returned, 2)
	assert.equal(mixed.adopted, 2)
	assert.equal(mixed.adoptionRate, 50, '只有 B 既被检索回又被反馈 ⇒ 50%')

	const h = await harness()
	try {
		await mkdir(join(h.dir, '.ops', 'memory'), { recursive: true })
		const usagePath = usagePathFor(h.dir, rootsOf(h.dir, h.deps), 'project')
		const broken = '{ 这不是 JSON'
		await writeFile(usagePath, broken, 'utf8')
		const read = await ledgerOf(h.ctx, h.dir, h.deps)
		assert.equal(read.kind, 'error')
		assert.ok(read.warnings.length > 0)
		await addEntry(h.ctx, h.dir, { id: IDS.hit, text: '坏账本下的注入条目，正文够长用于测试。', evidence: 'npm test' })
		const injected = await teamMemory(h.ctx, h.exec('lead'), { action: 'inject', query: '坏账本' }, h.leadDeps)
		assert.equal(injected.ok, true, '账本坏了不该让注入失败')
		assert.ok(Array.isArray(injected.warnings) && injected.warnings.some((row) => /使用账本/.test(row.reason)), JSON.stringify(injected.warnings))
		assert.equal(await readFile(usagePath, 'utf8'), broken, '坏账本一个字节都不许被覆盖')
	} finally {
		await rm(h.dir, { recursive: true, force: true })
	}
})

// ── 二、冲突提示（纯派生，只提示） ──────────────────────────────────────────

test('冲突提示：同 scope+同 kind+同主题+极性相反才报；supersedes 未收敛另报一档', () => {
	const entries = conflictEntries()
	const before = JSON.parse(JSON.stringify(entries))
	const conflicts = memoryConflictsOf([
		{ scope: 'project', role: '', entries },
		{ scope: 'role', role: 'qa', entries: [entries[0]] },
	])
	assert.equal(conflicts.count, 2, JSON.stringify(conflicts.items))
	const polarity = conflicts.items.find((item) => item.type === 'polarity')
	assert.deepEqual([polarity.a, polarity.b], [IDS.conflictA, IDS.conflictB])
	assert.deepEqual(polarity.topic, ['deploy'])
	assert.equal(polarity.polarity.a, 'pos')
	assert.equal(polarity.polarity.b, 'neg')
	assert.match(polarity.reason, /可能.*矛盾/)
	assert.match(polarity.suggestion, /action=review|action=delete|supersedes/)
	const supersede = conflicts.items.find((item) => item.type === 'supersede')
	assert.deepEqual([supersede.a, supersede.b], [IDS.supersedeNew, IDS.supersedeOld])
	assert.deepEqual(entries, before, '只提示：入参对象逐值不变（纯函数）')
	assert.ok(!conflicts.items.some((item) => item.a === IDS.otherKind || item.b === IDS.otherKind))
	assert.ok(!conflicts.items.some((item) => item.a === IDS.samePolarity || item.b === IDS.samePolarity))
	assert.ok(!conflicts.items.some((item) => item.a === IDS.noSharedTag || item.b === IDS.noSharedTag), '没有共享显式 tag ⇒ 不报冲突')
})

test('冲突提示出现在 status / recall 回执与只读路由载荷里，且不回条目正文', async () => {
	const h = await harness()
	try {
		for (const entry of conflictEntries()) await addEntry(h.ctx, h.dir, entry)
		const status = await teamMemory(h.ctx, h.exec('lead'), { action: 'status' }, h.leadDeps)
		assert.equal(status.ok, true)
		assert.equal(status.conflicts.count, 2)
		assert.ok(status.conflicts.items.length <= 20)
		for (const item of status.conflicts.items) {
			assert.equal(item.text, undefined, '冲突提示不许带条目正文')
			assert.equal(typeof item.suggestion, 'string')
		}
		const recalled = await teamMemory(h.ctx, h.exec('lead'), { action: 'recall', query: '部署前' }, h.leadDeps)
		assert.equal(recalled.ok, true)
		assert.ok(Array.isArray(recalled.conflictHints) && recalled.conflictHints.length >= 1, JSON.stringify(recalled.conflictHints))

		const routes = createMemoryRoutes({ openWorkspaceOf: async () => ({ root: h.dir }) })
		const statusRes = capture()
		await routes.handleStatus(h.ctx, { url: `/x?workspace=${encodeURIComponent(h.dir)}`, method: 'GET' }, statusRes)
		assert.equal(statusRes.status, 200)
		const statusPayload = JSON.parse(statusRes.body)
		assert.equal(statusPayload.conflicts.count, 2)
		assert.equal(typeof statusPayload.retrieval, 'object')
		const entriesRes = capture()
		await routes.handleEntries(h.ctx, { url: `/x?workspace=${encodeURIComponent(h.dir)}&scope=project&status=active`, method: 'GET' }, entriesRes)
		assert.equal(entriesRes.status, 200)
		assert.equal(JSON.parse(entriesRes.body).conflicts.count, 2)
	} finally {
		await rm(h.dir, { recursive: true, force: true })
	}
})

// ── 三、HD-037：记忆正文不进系统提示 ───────────────────────────────────────

test('HD-037：新代码不碰 systemPrompt，回执里的正文只走工具/HTTP 载荷', async () => {
	for (const file of ['lib/memory-tool.js', 'lib/memory-usage.js', 'lib/memory-routes.js', 'lib/memory-candidates.js']) {
		const source = readFileSync(file, 'utf8')
		assert.ok(!/systemPrompt/.test(source), `${file} 不许引用 systemPrompt（记忆正文不进系统提示）`)
	}
	const h = await harness()
	try {
		const added = await addEntry(h.ctx, h.dir, { id: IDS.hit, text: '只读回执里的记忆正文，不该被系统提示读到。', evidence: 'npm test' })
		const guarded = new Proxy(h.ctx, {
			get(target, key) {
				if (key === 'systemPrompt') throw new Error('不许读 systemPrompt')
				return Reflect.get(target, key)
			},
		})
		const recalled = await teamMemory(guarded, h.exec('lead'), { action: 'recall', query: '系统提示' }, h.leadDeps)
		assert.equal(recalled.ok, true, JSON.stringify(recalled))
		assert.ok(recalled.entries.some((entry) => entry.id === added.entry.id), '正文只在回执里')
		const status = await teamMemory(guarded, h.exec('lead'), { action: 'status' }, h.leadDeps)
		assert.equal(status.ok, true)
	} finally {
		await rm(h.dir, { recursive: true, force: true })
	}
})
