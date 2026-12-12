/**
 * P1 读模型（ADR-004）：树解析 / 森林派生 / 节点打分 / inject / tree / status / usage 账本。
 *
 * 验收口径逐条落在这里（与 ADR 决策 5.5 / P1 行对齐）：
 *   · 边解析：最后一行胜出、坏行逐条 warning、R 去重；
 *   · 森林：parent/children/depth、孤儿按根、retired 父按孤儿、环断开并告警；
 *   · tree：默认只给预览、node/depth/limit 收窄、scope 权限与 recall 同文案；
 *   · 打分：固定 now 的确定性与 parts 明细、now 必填、K1–K7；
 *   · inject：rel=0 排除、预算 / 条数有界、确定性、usage 事件 ids == items、写失败只 warning；
 *   · 三个读动作前后所有节点文件 sha256 不变；首装配系统提示 0 条 `- [M-`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { appendMemoryEntry, memoryFilePath, serializeMemory } from '../lib/memory-store.js'
import { fitConstraints, teamMemory } from '../lib/memory-tool.js'
import {
	effectiveEdgesOf,
	forestOf,
	parseTreeText,
	readTreeFile,
	resolveTreeScope,
	treePathFor,
} from '../lib/memory-tree.js'
import { hardKeepReasonsOf, nodeScoreOf, NODE_SCORE_WEIGHTS } from '../lib/memory-score.js'
import { usagePathFor } from '../lib/memory-usage.js'
import { memoryRootsOf } from '../lib/memory-store.js'
import { roleOfName } from '../team/native-layer.js'

const NOW = Date.parse('2026-12-10T00:00:00Z')
const RECENT = '2026-12-01T00:00:00.000Z'
const IDS = {
	a: 'M-aaaaaaaa',
	b: 'M-bbbbbbbb',
	c: 'M-cccccccc',
	d: 'M-dddddddd',
	e: 'M-eeeeeeee',
	f: 'M-ffffffff',
	hit1: 'M-11111111',
	hit2: 'M-22222222',
	hit3: 'M-33333333',
	irrelevant: 'M-99999999',
	long: 'M-88888888',
	p1: 'M-a1a1a1a1',
	p2: 'M-b2b2b2b2',
	p3: 'M-c3c3c3c3',
	stale: 'M-5a5a5a5a',
}

async function harness() {
	const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-tree-'))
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
	return { ctx, dir, deps, exec }
}

function leadDeps(deps) {
	return { ...deps, coordinatorCheckOf: () => ({ ok: true }) }
}

async function addEntry(ctx, dir, body, options = {}) {
	const entry = {
		kind: 'fact',
		at: RECENT,
		confidence: 'medium',
		tags: [],
		evidence: 'package.json#L1',
		source: 'lead',
		status: 'active',
		reviewed: 0,
		supersedes: [],
		...body,
	}
	return appendMemoryEntry(ctx, dir, entry, { scope: options.scope ?? 'project', role: options.role, dshHome: options.dshHome })
}

/**
 * 大夹具直写节点文件（测试专用）：`appendMemoryEntry` 有同桶 ≤5 的 v2 淘汰，13 条同 kind
 * 的深链夹具会被它删掉大半。这里按 v2 9 段序列化直接落盘，只测树/森林读侧。
 */
async function writeNodeFixture(dir, entries, options = {}) {
	const roots = { project: memoryRootOf(dir), user: join(dir, 'dsh-home', 'team-ops', 'memory') }
	const path = options.scope === 'role' ? join(roots.project, 'roles', options.role + '.md') : memoryFilePath(roots, 'project')
	await mkdir(dirname(path), { recursive: true })
	const normalized = entries.map((entry) => ({
		kind: 'fact',
		at: RECENT,
		confidence: 'medium',
		tags: [],
		evidence: 'package.json#L1',
		source: 'lead',
		supersedes: [],
		text: '检查点夹具条目，正文够长。',
		...entry,
	}))
	await writeFile(path, serializeMemory(normalized, options.scope === 'role' ? '角色记忆 · ' + options.role : '项目记忆'), 'utf8')
	return path
}

function memoryRootOf(dir) {
	return join(dir, '.dsh', 'team-ops', 'memory')
}

async function writeTree(dir, scope, role, lines, options = {}) {
	const roots = { project: memoryRootOf(dir), user: join(dir, 'dsh-home', 'team-ops', 'memory') }
	const path = treePathFor(roots, scope, role)
	await mkdir(dirname(path), { recursive: true })
	await writeFile(path, ['# 记忆树（' + scope + '）', '<!-- memory-tree:v1 -->', '', ...lines].join('\n') + '\n', 'utf8')
	return path
}

function edgeLine(child, parent, rel = 'part-of', at = RECENT, source = 'lead') {
	return `- E ${child} · ${parent} · ${rel} · ${at} · ${source}`
}

function relatedLine(left, right, at = RECENT, source = 'lead') {
	return `- R ${left} · ${right} · related · ${at} · ${source}`
}

/** 所有节点 / 树账本文件的 sha256（读动作前后必须逐字节不变）。 */
async function shaMapOf(dir) {
	const files = []
	const collect = async (root) => {
		let names = []
		try {
			names = await readdir(root, { withFileTypes: true })
		} catch {
			return
		}
		for (const entry of names) {
			const full = join(root, entry.name)
			if (entry.isDirectory()) await collect(full)
			else if (entry.isFile() && entry.name.endsWith('.md')) files.push(full)
		}
	}
	await collect(memoryRootOf(dir))
	await collect(join(dir, 'dsh-home', 'team-ops', 'memory'))
	const map = new Map()
	for (const file of files.sort()) {
		map.set(file, createHash('sha256').update(await readFile(file)).digest('hex'))
	}
	return map
}

test('边解析：同一 child 以最后一次 E 为准；R 去重；坏行逐条 warning 不静默', () => {
	const text = [
		'# 记忆树（project）',
		'<!-- memory-tree:v1 · 说明行跳过 -->',
		edgeLine(IDS.a, IDS.b),
		edgeLine(IDS.a, IDS.c),
		relatedLine(IDS.a, IDS.d),
		relatedLine(IDS.a, IDS.d),
		'这不是一条合法边',
		`- E M-zzz · ${IDS.b} · part-of · ${RECENT} · lead`,
		`- E ${IDS.a} · - · nope · ${RECENT} · lead`,
		`- E ${IDS.a} · ${IDS.a} · part-of · ${RECENT} · lead`,
		`- E ${IDS.a} · ${IDS.b} · part-of · 不是时间 · lead`,
		`- E ${IDS.a} · ${IDS.b} · part-of · ${RECENT} · 坏人`,
	].join('\n')
	const parsed = parseTreeText(text)
	assert.equal(parsed.edges.length, 2, '合法 E 行两条：' + JSON.stringify(parsed.edges))
	assert.equal(parsed.effectiveEdges.length, 1)
	assert.equal(parsed.effectiveEdges[0].child, IDS.a)
	assert.equal(parsed.effectiveEdges[0].parent, IDS.c, '最后一行胜出')
	assert.equal(parsed.relations.length, 1, '重复 R 行去重')
	assert.deepEqual(parsed.warnings.map((row) => row.line), [7, 8, 9, 10, 11, 12], '坏行逐条报，不静默：' + JSON.stringify(parsed.warnings))
	// 有效边函数与解析口径一致（改父 = 追加一行）。
	assert.equal(effectiveEdgesOf(parsed.edges)[0].parent, IDS.c)
})

test('读边账本：absent 与读失败分开；present 带坏行 warning（形状 {path,line,reason}）', async () => {
	const { ctx, dir } = await harness()
	try {
		const path = join(memoryRootOf(dir), 'trees', 'project.tree.md')
		const absent = await readTreeFile(ctx, path, undefined)
		assert.equal(absent.kind, 'absent')
		assert.deepEqual(absent.effectiveEdges, [])

		const failing = {
			...ctx,
			fs: {
				...ctx.fs,
				stat: async () => {
					const error = new Error('权限不足')
					error.code = 'EACCES'
					throw error
				},
			},
		}
		await assert.rejects(() => readTreeFile(failing, path, undefined), /读取失败/)

		await mkdir(dirname(path), { recursive: true })
		await writeFile(path, '# 记忆树\n\n- 坏行\n', 'utf8')
		const present = await readTreeFile(ctx, path, undefined)
		assert.equal(present.kind, 'present')
		assert.equal(present.warnings.length, 1)
		assert.deepEqual(Object.keys(present.warnings[0]).sort(), ['line', 'path', 'reason'])
		assert.equal(present.warnings[0].path, path)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('森林：parent/children/depth、孤儿按根（父不存在）、环断开并告警', async () => {
	const { ctx, dir } = await harness()
	try {
		const ids = { g: 'M-6a6a6a6a', h: 'M-7a7a7a7a' }
		// v2 只有 active：不存在「已退役的父」这一档；F 改挂一个不存在的父（同样是孤儿）。
		await writeNodeFixture(dir, [
			{ id: IDS.a, text: 'A 根' },
			{ id: IDS.b, text: 'B 子' },
			{ id: IDS.c, text: 'C 孙' },
			{ id: IDS.d, text: 'D 孤儿' },
			{ id: IDS.f, text: 'F 挂在缺失父下' },
			{ id: ids.g, text: 'G 环一' },
			{ id: ids.h, text: 'H 环二' },
		])
		await writeTree(dir, 'project', '', [
			edgeLine(IDS.b, IDS.a),
			edgeLine(IDS.c, IDS.b),
			edgeLine(IDS.d, 'M-00000000'),
			edgeLine(IDS.f, 'M-0000000e'),
			edgeLine(ids.g, ids.h),
			edgeLine(ids.h, ids.g),
		])
		const parsed = await readTreeFile(ctx, treePathFor(memoryRootsOf(dir), 'project'), undefined)
		const file = await (await import('../lib/memory-store.js')).readMemoryFile(ctx, join(memoryRootOf(dir), 'project.md'), undefined)
		const forest = forestOf(file.entries, parsed.effectiveEdges, { path: parsed.path, relations: parsed.relations })
		const byId = forest.byId
		assert.equal(byId.get(IDS.a).depth, 0)
		assert.equal(byId.get(IDS.b).parent, IDS.a)
		assert.equal(byId.get(IDS.b).depth, 1)
		assert.deepEqual(byId.get(IDS.a).children, [IDS.b])
		assert.equal(byId.get(IDS.c).depth, 2)
		assert.equal(byId.get(IDS.d).orphan, true)
		assert.match(byId.get(IDS.d).orphanReason, /不存在/)
		assert.equal(byId.get(IDS.d).depth, 0, '孤儿按根处理')
		assert.equal(byId.get(IDS.f).orphan, true)
		assert.match(byId.get(IDS.f).orphanReason, /不存在/)
		assert.equal(byId.get(ids.g).cycle, true)
		assert.equal(byId.get(ids.h).cycle, true)
		assert.match(byId.get(ids.g).orphanReason, /环/)
		assert.equal(byId.get(ids.g).parent, null)
		assert.equal(forest.stats.maxDepth, 2)
		assert.equal(forest.stats.orphans, 4, 'D / F / G / H')
		assert.ok(forest.warnings.some((row) => /环/.test(row.reason)), '环要逐条告警：' + JSON.stringify(forest.warnings))
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('森林读侧防御：手改坏树文件的环 + 超深链被截断并 warning（不丢节点、不改边）', async () => {
	const { ctx, dir } = await harness()
	try {
		// 13 个节点串成一条超深链：N0→N1→…→N12（边方向：child → parent）。
		// 直写节点文件：appendMemoryEntry 有同桶 ≤5 的 v2 淘汰，13 条同 kind 的夹具会被它删掉大半。
		const chain = Array.from({ length: 13 }, (_, index) => 'M-' + String(index + 1).padStart(8, '0'))
		await writeNodeFixture(dir, [
			...chain.map((id, index) => ({ id, text: `深链节点 ${index}。`, evidence: 'docs/deep.md#L' + (index + 1) })),
			// 另加一对环：X→Y、Y→X。
			{ id: IDS.e, text: '环节点一。', evidence: 'docs/cycle.md#L1' },
			{ id: IDS.f, text: '环节点二。', evidence: 'docs/cycle.md#L2' },
		])
		const lines = []
		for (let index = 1; index < chain.length; index += 1) lines.push(edgeLine(chain[index], chain[index - 1]))
		lines.push(edgeLine(IDS.e, IDS.f), edgeLine(IDS.f, IDS.e))
		const path = await writeTree(dir, 'project', '', lines)
		const before = await readFile(path, 'utf8')

		const parsed = await readTreeFile(ctx, treePathFor(memoryRootsOf(dir), 'project'), undefined)
		const { readMemoryFile } = await import('../lib/memory-store.js')
		const file = await readMemoryFile(ctx, join(memoryRootOf(dir), 'project.md'), undefined)
		const forest = forestOf(file.entries, parsed.effectiveEdges, { path: parsed.path, relations: parsed.relations })
		assert.equal(forest.stats.maxDepth <= 8, true, '读侧深度不得超过 8：' + forest.stats.maxDepth)
		assert.equal(forest.stats.maxDepth, 8, '截断点前的最大深度要如实报 8')
		assert.ok([...forest.byId.values()].some((node) => node.truncated === true), '超深子节点按根截断并标 truncated')
		assert.ok([...forest.byId.values()].some((node) => /TREE_MAX_DEPTH/.test(node.orphanReason)), '被截断节点要有 orphanReason')
		assert.equal(forest.byId.size, chain.length + 2, '节点一个都不许丢')
		assert.ok(forest.warnings.some((row) => /TREE_MAX_DEPTH/.test(row.reason)), '深度截断要 warning')
		assert.ok(forest.warnings.some((row) => /环/.test(row.reason)), '环要 warning')
		assert.equal(forest.byId.get(IDS.e).cycle, true)
		assert.equal(forest.byId.get(IDS.f).cycle, true)
		assert.equal(await readFile(path, 'utf8'), before, '读侧绝不改树文件')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('tree：默认只给预览、depth / node / limit 收窄（v2 只有 active）', async () => {
	const { ctx, dir, deps, exec } = await harness()
	try {
		const longText = 'A 是一棵树的根：' + '正文'.repeat(45)
		await addEntry(ctx, dir, { id: IDS.a, text: longText, evidence: 'docs/x.md#L1' })
		await addEntry(ctx, dir, { id: IDS.b, text: 'B 是 A 的子节点。', evidence: 'docs/y.md#L2' })
		await addEntry(ctx, dir, { id: IDS.c, text: 'C 是 B 的子节点。', evidence: 'docs/z.md#L3' })
		await writeTree(dir, 'project', '', [edgeLine(IDS.b, IDS.a), edgeLine(IDS.c, IDS.b)])
		const depsLead = leadDeps(deps)
		const shallow = await teamMemory(ctx, exec('lead'), { action: 'tree', scope: 'project', depth: 1 }, depsLead)
		assert.equal(shallow.ok, true, JSON.stringify(shallow))
		assert.deepEqual(shallow.nodes.map((row) => row.id), [IDS.a], 'depth=1 只看根')
		const root = shallow.nodes[0]
		assert.equal(root.children.includes(IDS.b), true)
		assert.equal(root.depth, 0)
		assert.equal(root.orphan, false)
		assert.equal(typeof root.score, 'number')
		assert.deepEqual(Object.keys(root.parts), ['E', 'C', 'R', 'F', 'U', 'X', 'P'])
		assert.ok(root.preview.length <= 81 && root.preview.endsWith('…'), '默认只给截断预览：' + root.preview)
		assert.equal(root.text, undefined, 'tree 默认不返回全量正文')
		assert.equal(root.textLength, longText.length)

		const deep = await teamMemory(ctx, exec('lead'), { action: 'tree', scope: 'project', depth: 3 }, depsLead)
		assert.deepEqual(deep.nodes.map((row) => [row.id, row.depth]), [[IDS.a, 0], [IDS.b, 1], [IDS.c, 2]])

		const focused = await teamMemory(ctx, exec('lead'), { action: 'tree', scope: 'project', node: IDS.b, depth: 2 }, depsLead)
		assert.deepEqual(focused.nodes.map((row) => [row.id, row.depth]), [[IDS.b, 0], [IDS.c, 1]])
		assert.equal(focused.nodes[0].text, 'B 是 A 的子节点。', 'node 指定时返回该节点全量正文（ADR 7.1）')

		const limited = await teamMemory(ctx, exec('lead'), { action: 'tree', scope: 'project', depth: 3, limit: 2 }, depsLead)
		assert.equal(limited.count, 2)
		assert.equal(limited.total, 3)
		assert.equal(limited.truncated, true)

		// v2 只有 active：`includeStale` 开关已移除，默认与显式传都只回 active。
		const all = await teamMemory(ctx, exec('lead'), { action: 'tree', scope: 'project', depth: 2 }, depsLead)
		assert.deepEqual(all.nodes.map((row) => row.id).sort(), [IDS.a, IDS.b].sort(), '只回 active 节点')
		const ignored = await teamMemory(ctx, exec('lead'), { action: 'tree', scope: 'project', depth: 2, includeStale: true }, depsLead)
		assert.deepEqual(ignored.nodes.map((row) => row.id).sort(), all.nodes.map((row) => row.id).sort(), 'includeStale 被忽略')

		const badDepth = await teamMemory(ctx, exec('lead'), { action: 'tree', scope: 'project', depth: 9 }, depsLead)
		assert.equal(badDepth.ok, false)
		assert.match(badDepth.error, /depth/)
		const missing = await teamMemory(ctx, exec('lead'), { action: 'tree', scope: 'project', node: 'M-00000000' }, depsLead)
		assert.equal(missing.ok, false)
		assert.match(missing.error, /不在可读范围/)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('tree / inject 的 scope 权限与 recall 完全同文案；用户级只有协调者', async () => {
	const { ctx, dir, deps, exec } = await harness()
	try {
		await addEntry(ctx, dir, { id: IDS.a, text: '项目条目。' })
		await addEntry(ctx, dir, { id: IDS.b, text: 'qa 角色条目。' }, { scope: 'role', role: 'qa' })
		const member = exec('qa-1')
		const recallUser = await teamMemory(ctx, member, { action: 'recall', scope: 'user' }, deps)
		const treeUser = await teamMemory(ctx, member, { action: 'tree', scope: 'user' }, deps)
		const injectUser = await teamMemory(ctx, member, { action: 'inject', scope: 'user', query: '项目' }, deps)
		assert.equal(recallUser.ok, false)
		assert.equal(treeUser.ok, false)
		assert.equal(injectUser.ok, false)
		assert.equal(treeUser.error, recallUser.error, 'tree 与 recall 同文案')
		assert.equal(injectUser.error, recallUser.error, 'inject 与 recall 同文案')

		const recallRole = await teamMemory(ctx, member, { action: 'recall', role: 'reviewer' }, deps)
		const treeRole = await teamMemory(ctx, member, { action: 'tree', scope: 'role', role: 'reviewer' }, deps)
		const injectRole = await teamMemory(ctx, member, { action: 'inject', scope: 'role', role: 'reviewer', query: 'x' }, deps)
		assert.equal(treeRole.error, recallRole.error)
		assert.equal(injectRole.error, recallRole.error)

		// 成员默认 auto：只读到项目 + 本角色。
		const auto = await teamMemory(ctx, member, { action: 'inject', query: '项目 角色' }, deps)
		assert.equal(auto.ok, true, JSON.stringify(auto))
		assert.ok(auto.items.some((item) => item.id === IDS.a))
		assert.ok(auto.items.some((item) => item.id === IDS.b))
		assert.ok(!auto.items.some((item) => item.scope === 'user'))

		// 协调者显式 scope=user：读用户级；事件写用户记忆根下的 usage.json。
		await addEntry(ctx, dir, { id: IDS.hit1, kind: 'convention', text: '树状记忆 用户级约定。', evidence: 'HD-007', confidence: 'high' }, { scope: 'user', dshHome: deps.dshHome })
		const leadUser = await teamMemory(ctx, exec('lead'), { action: 'inject', scope: 'user', query: '用户级' }, leadDeps(deps))
		assert.equal(leadUser.ok, true, JSON.stringify(leadUser))
		assert.deepEqual(leadUser.items.map((item) => item.scope), ['user'])
		const userUsage = await readFile(join(deps.dshHome, 'team-ops', 'memory', 'usage.json'), 'utf8')
		assert.match(userUsage, /"version": 1/)
		assert.match(userUsage, new RegExp(IDS.hit1))
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('nodeScoreOf：固定 now 的确定性、parts 明细、now 必填、F/U/X/P 分档', () => {
	const node = {
		id: IDS.a,
		kind: 'fact',
		at: '2026-12-01T00:00:00.000Z',
		confidence: 'high',
		tags: ['memory'],
		evidence: 'package.json#L24',
		source: 'lead',
		status: 'active',
		reviewed: 1,
		supersedes: [],
		text: '固定 now 的打分夹具。',
	}
	const ctx = {
		now: NOW,
		usage: [
			{ at: '2026-12-05T00:00:00.000Z', ids: [IDS.a] },
			{ at: '2026-12-06T00:00:00.000Z', ids: [IDS.a] },
		],
		tree: { children: [IDS.b, IDS.c], activeChildren: 2, parent: null, orphan: false },
		successors: [],
		conflicts: [],
	}
	const first = nodeScoreOf(node, ctx)
	const second = nodeScoreOf(node, ctx)
	assert.deepEqual(first, second, '同一输入两次必须逐字段相同')
	assert.deepEqual(first.parts, { E: 25, C: 15, R: 10, F: 10, U: 5.41, X: 15, P: 10 })
	assert.equal(first.score, 90)
	assert.equal(first.uses, 2)
	assert.equal(first.ageDays, 9)
	assert.equal(NODE_SCORE_WEIGHTS.E + NODE_SCORE_WEIGHTS.C + NODE_SCORE_WEIGHTS.R + NODE_SCORE_WEIGHTS.F + NODE_SCORE_WEIGHTS.U + NODE_SCORE_WEIGHTS.X + NODE_SCORE_WEIGHTS.P, 100)
	assert.throws(() => nodeScoreOf(node, { usage: [] }), /毫秒时间戳/)
	// 窗口外 / 未来事件不计入 U。
	assert.equal(nodeScoreOf(node, { ...ctx, usage: [{ at: '2026-01-01T00:00:00.000Z', ids: [IDS.a] }, { at: '2027-01-01T00:00:00.000Z', ids: [IDS.a] }] }).uses, 0)
	// F 分档（天数用整数）。
	const at = Date.parse('2026-12-10T00:00:00.000Z')
	assert.equal(nodeScoreOf({ ...node, at: '2026-11-10T00:00:00.000Z' }, { now: at }).parts.F, 10, '≤30 天')
	assert.equal(nodeScoreOf({ ...node, at: '2026-09-11T00:00:00.000Z' }, { now: at }).parts.F, 7, '31–90 天')
	assert.equal(nodeScoreOf({ ...node, at: '2026-07-10T00:00:00.000Z' }, { now: at }).parts.F, 3, '91–180 天')
	assert.equal(nodeScoreOf({ ...node, at: '2025-06-10T00:00:00.000Z' }, { now: at }).parts.F, 0, '>180 天')
	// P：1 个活跃子 7；有父叶 5；孤儿 0；X：有活跃后继 0、未决冲突 0 并标 manual。
	assert.equal(nodeScoreOf(node, { ...ctx, tree: { children: [IDS.b], activeChildren: 1, parent: IDS.c } }).parts.P, 7)
	assert.equal(nodeScoreOf(node, { ...ctx, tree: { children: [], activeChildren: 0, parent: IDS.c } }).parts.P, 4, '叶有父 = 4（修订 1）')
	assert.equal(nodeScoreOf(node, { ...ctx, tree: { children: [], activeChildren: 0, parent: null, orphan: false } }).parts.P, 5, '根叶 = 5（修订 1）')
	assert.equal(nodeScoreOf(node, { ...ctx, tree: { children: [], activeChildren: 0, parent: null, orphan: true } }).parts.P, 0)
	assert.equal(nodeScoreOf(node, { ...ctx, successors: [IDS.b] }).parts.X, 0)
	const conflicted = nodeScoreOf(node, { ...ctx, conflicts: [IDS.b] })
	assert.equal(conflicted.parts.X, 0)
	assert.equal(conflicted.manual, true)
})

test('K1–K7 硬保留：命中即报规则码，K4 可用 keepScore 覆盖', () => {
	const base = {
		id: IDS.a,
		kind: 'fact',
		at: RECENT,
		confidence: 'high',
		tags: [],
		evidence: 'package.json#L1',
		source: 'auto',
		status: 'active',
		reviewed: 0,
		supersedes: [],
		text: '硬保留夹具。',
	}
	const ctx = { now: NOW, tree: { children: [], activeChildren: 0, parent: IDS.b }, successors: [IDS.c], conflicts: [] }
	assert.ok(hardKeepReasonsOf({ ...base, source: 'human' }, ctx).includes('K1'), 'v2：K1 按来源（human/lead），不再看 reviewed')
	assert.ok(hardKeepReasonsOf({ ...base, source: 'lead' }, ctx).includes('K2'))
	assert.ok(hardKeepReasonsOf({ ...base, source: 'human' }, ctx).includes('K2'))
	assert.ok(hardKeepReasonsOf(base, { ...ctx, tree: { children: [IDS.b], activeChildren: 1, parent: null } }).includes('K3'))
	const highNode = { ...base, evidence: 'package.json#L1', confidence: 'high' }
	const highCtx = { ...ctx, successors: [], tree: { children: [IDS.b, IDS.c], activeChildren: 2, parent: null } }
	assert.ok(hardKeepReasonsOf(highNode, highCtx).includes('K4'), '75 分应过 keepScore=60')
	assert.ok(!hardKeepReasonsOf(highNode, { ...highCtx, keepScore: 100 }).includes('K4'), 'keepScore 可覆盖')
	assert.ok(hardKeepReasonsOf(base, { ...ctx, successors: [] }).includes('K5'), '无活跃后继 = 取代链头')
	assert.ok(!hardKeepReasonsOf(base, ctx).includes('K5'), '有活跃后继 = 被取代的旧结论，不命中 K5')
	assert.ok(hardKeepReasonsOf(base, { ...ctx, conflicts: [IDS.c] }).includes('K6'))
	assert.ok(hardKeepReasonsOf({ ...base, kind: 'decision', confidence: 'high' }, ctx).includes('K7'))
	assert.ok(!hardKeepReasonsOf({ ...base, kind: 'decision', confidence: 'medium' }, ctx).includes('K7'))
})

test('inject：rel=0 排除、预算 / 条数有界、确定性、usage 事件 ids == items、写失败只 warning', async () => {
	const fixture = async () => {
		const h = await harness()
		await addEntry(h.ctx, h.dir, { id: IDS.hit1, text: '树状记忆 注入 预算：命中一。', evidence: 'docs/a.md#L1', kind: 'decision', confidence: 'high', reviewed: 1 })
		await addEntry(h.ctx, h.dir, { id: IDS.hit2, text: '树状记忆 树边：命中二。', evidence: 'docs/b.md#L2' })
		await addEntry(h.ctx, h.dir, { id: IDS.irrelevant, text: '完全无关的条目。', evidence: 'docs/c.md#L3' })
		await addEntry(h.ctx, h.dir, { id: IDS.long, text: '树状记忆 ' + '很长的正文'.repeat(60), evidence: 'docs/d.md#L4' })
		return h
	}
	const first = await fixture()
	const second = await fixture()
	try {
		const depsLead = leadDeps(first.deps)
		const args = { action: 'inject', scope: 'project', query: '树状记忆', budget: 300, limit: 3 }
		const result = await teamMemory(first.ctx, first.exec('lead'), args, depsLead)
		assert.equal(result.ok, true, JSON.stringify(result))
		assert.ok(result.rendered.length <= 300, 'rendered 长度 = ' + result.rendered.length)
		assert.ok(result.items.length <= 3)
		assert.ok(result.items.length > 0)
		assert.ok(result.items.every((item) => result.rendered.includes(item.id)), 'rendered 与 items id 集合一致')
		assert.ok(result.items.every((item) => typeof item.source === 'string'), 'items 带 source（v2 不再有 reviewed）')
		assert.ok(!result.items.some((item) => item.id === IDS.irrelevant), 'rel=0 不注入')
		assert.ok(result.omitted.lowRelevance >= 1, '无关节点进 omitted.lowRelevance')
		assert.ok(result.omitted.budget >= 1, '超预算的长条目被跳过：' + JSON.stringify(result.omitted))
		assert.ok(!result.rendered.includes('很长的正文' + '很长的正文'), '单条放不下就跳过，不截半句')
		assert.equal(result.tree.roots, 4)
		// 幂等口径：同样夹具、同样 now（两个独立工作区）⇒ rendered 逐字节相同。
		const again = await teamMemory(second.ctx, second.exec('lead'), args, leadDeps(second.deps))
		assert.equal(again.rendered, result.rendered, '同输入两次 rendered 逐字节相同')
		// 同一 usage 快照（内部 recordUsage:false，schema 不暴露）⇒ 同一工作区两次也逐字节相同。
		const frozenDeps = { ...depsLead, recordUsage: false }
		const frozenA = await teamMemory(first.ctx, first.exec('lead'), { ...args, budget: 1200 }, frozenDeps)
		const frozenB = await teamMemory(first.ctx, first.exec('lead'), { ...args, budget: 1200 }, frozenDeps)
		assert.equal(frozenA.rendered, frozenB.rendered, '同一 usage 快照下重复注入必须同结果')

		// usage 账本：最新事件 ids 与 items ids 集合相等。
		const usagePath = usagePathFor(first.dir, memoryRootsOf(first.dir, { dshHome: first.deps.dshHome }), 'project')
		const ledger = JSON.parse(await readFile(usagePath, 'utf8'))
		assert.equal(ledger.version, 1)
		assert.equal(ledger.events.length, 1)
		const latest = ledger.events[ledger.events.length - 1]
		assert.deepEqual([...latest.ids].sort(), result.items.map((item) => item.id).sort())
		assert.equal(latest.scope, 'project')
		assert.equal(latest.budget, 300)
		assert.equal(latest.queryHash.length, 12)

		// 条数上限：limit=1。
		const limited = await teamMemory(first.ctx, first.exec('lead'), { ...args, limit: 1, budget: 1200 }, depsLead)
		assert.equal(limited.items.length, 1)
		assert.ok(limited.omitted.limit >= 1, '超过条数上限要计入 omitted.limit')

		// 写失败只 warning，不挡注入。
		const failing = {
			...first.ctx,
			fs: {
				...first.ctx.fs,
				writeText: async (target, text) => {
					const path = typeof target === 'string' ? target : target.path
					if (path.includes('usage.json')) {
						const error = new Error('磁盘只读')
						error.code = 'EROFS'
						throw error
					}
					return writeFile(path, text, 'utf8')
				},
			},
		}
		const degraded = await teamMemory(failing, first.exec('lead'), { ...args, budget: 1200 }, depsLead)
		assert.equal(degraded.ok, true, '使用账本写失败不该让注入失败')
		assert.ok(degraded.items.length > 0)
		assert.ok(degraded.warnings.some((row) => /使用账本写入失败/.test(row.reason)), JSON.stringify(degraded.warnings))
	} finally {
		await rm(first.dir, { recursive: true, force: true })
		await rm(second.dir, { recursive: true, force: true })
	}
})

test('inject：父节点只作为邻域挂在命中节点之后，每轮邻域新增 ≤2 条', async () => {
	const { ctx, dir, deps, exec } = await harness()
	try {
		const parents = [IDS.p1, IDS.p2, IDS.p3]
		const hits = [IDS.hit1, IDS.hit2, IDS.hit3]
		for (let index = 0; index < 3; index += 1) {
			await addEntry(ctx, dir, { id: parents[index], text: '主题汇总 ' + index + '。', evidence: 'docs/summary.md#L1' })
			await addEntry(ctx, dir, { id: hits[index], text: '树状记忆 命中 ' + index + '。', evidence: 'docs/hit.md#L' + (index + 1) })
		}
		await writeTree(dir, 'project', '', [edgeLine(hits[0], parents[0]), edgeLine(hits[1], parents[1]), edgeLine(hits[2], parents[2])])
		const result = await teamMemory(ctx, exec('lead'), { action: 'inject', scope: 'project', query: '树状记忆', budget: 1200, limit: 8 }, leadDeps(deps))
		assert.equal(result.ok, true, JSON.stringify(result))
		const parentItems = result.items.filter((item) => item.reason === 'parent')
		assert.equal(parentItems.length, 2, '邻域新增上限 2：' + JSON.stringify(result.items.map((item) => [item.id, item.reason])))
		assert.ok(parentItems.every((item) => parents.includes(item.id)))
		const lines = result.rendered.split('\n')
		const indexOf = (id) => lines.findIndex((line) => line.includes('[' + id + '|'))
		for (const parent of parentItems) {
			assert.ok(result.rendered.includes(' [父] '), '父节点行带 [父] 标记')
			const childId = hits[parents.indexOf(parent.id)]
			assert.ok(indexOf(childId) >= 0 && indexOf(childId) < indexOf(parent.id), '父必须挂在命中节点之后')
		}
		// 父节点本身 rel=0，但又必须作为邻域进入（不是普通命中）。
		assert.ok(parentItems.every((item) => item.relevance === 0))
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('inject：人的约束按修订 1 装预算（veto 钉住 / 整行取舍 / budgetExceeded）', async () => {
	const { ctx, dir, deps, exec } = await harness()
	try {
		await addEntry(ctx, dir, { id: IDS.hit1, text: '树状记忆 注入约束夹具。', evidence: 'docs/a.md#L1' })
		await mkdir(join(dir, '.ops'), { recursive: true })
		await writeFile(join(dir, '.ops', 'human.json'), JSON.stringify({ version: 1, words: [
			{ id: 'HD-004', kind: 'veto', text: '不做面板改造。', reason: '面板够用' },
			{ id: 'HD-037', kind: 'constraint', text: '常驻段不要写进系统提示词。' },
		] }), 'utf8')
		const depsLead = leadDeps(deps)
		const withConstraints = await teamMemory(ctx, exec('lead'), { action: 'inject', scope: 'project', query: '树状记忆' }, depsLead)
		assert.equal(withConstraints.ok, true, JSON.stringify(withConstraints))
		assert.ok(withConstraints.constraints, '有可见约束时要给 constraints')
		assert.equal(withConstraints.constraints.included, true)
		assert.equal(withConstraints.constraints.budget, 300)
		assert.equal(withConstraints.constraints.budgetExceeded, false)
		assert.equal(typeof withConstraints.constraints.omitted, 'number')
		assert.ok(withConstraints.constraints.chars <= 300, 'chars = ' + withConstraints.constraints.chars)
		assert.ok(withConstraints.constraints.lines.some((line) => line.includes('[HD-004]')))

		// 8 条 veto：升级为「钉住」——任何情况下全部保留（极端超长走 budgetExceeded）。
		const many = { version: 1, words: Array.from({ length: 8 }, (_, index) => ({
			id: 'HD-' + String(10 + index).padStart(3, '0'),
			kind: 'veto',
			text: '第' + index + '条很长的否决理由，用来把约束段推过三百字符：不要做面板改造、不要调整注入、不要动角色文件与基线。',
			reason: '这一条足够长，用于验证 veto 钉住。',
		})) }
		await writeFile(join(dir, '.ops', 'human.json'), JSON.stringify(many), 'utf8')
		const capped = await teamMemory(ctx, exec('lead'), { action: 'inject', scope: 'project', query: '树状记忆' }, depsLead)
		assert.equal(capped.ok, true, JSON.stringify(capped))
		assert.ok(capped.constraints, '超长约束仍要给 constraints')
		for (let index = 0; index < 8; index += 1) {
			const id = 'HD-' + String(10 + index).padStart(3, '0')
			assert.ok(capped.constraints.lines.some((line) => line.includes('[' + id + ']')), '8 条 veto 必须全在：缺 ' + id)
		}
		assert.equal(capped.constraints.budgetExceeded, true, 'header + 8 条 veto 本身超 300 ⇒ 显式 budgetExceeded')
		assert.ok(capped.constraints.chars > 300, '极端分支允许超 300，但必须是显式的')
		assert.equal(capped.constraints.chars, capped.constraints.lines.join('\n').length)
		assert.equal(capped.constraints.omitted, 0)
		assert.match(capped.constraints.hint, /human_words.*action=list/)

		const without = await teamMemory(ctx, exec('lead'), { action: 'inject', scope: 'project', query: '树状记忆', includeConstraints: false }, depsLead)
		assert.equal(without.constraints, undefined, 'includeConstraints=false 时整段省略')
		// 没有可见约束时也整段省略（换一个没有 human.json 的工作区）。
		const clean = await harness()
		try {
			await addEntry(clean.ctx, clean.dir, { id: IDS.hit1, text: '树状记忆 空约束夹具。', evidence: 'docs/a.md#L1' })
			const none = await teamMemory(clean.ctx, clean.exec('lead'), { action: 'inject', scope: 'project', query: '树状记忆' }, leadDeps(clean.deps))
			assert.equal(none.constraints, undefined)
		} finally {
			await rm(clean.dir, { recursive: true, force: true })
		}
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('fitConstraints：丢弃顺序（未列出行 → 角色摘要 → 非 veto 从后往前）、整行、极端超长显式', () => {
	const header = '人的硬约束（生效：全局 5 / 本角色 0；原文用 human_words（action=list））：'
	const constraint = (n, size) => `- [HD-00${n}] 约束：` + String.fromCharCode(64 + n).repeat(size)
	const veto = (n, size) => `- [HD-1${String(n).padStart(2, '0')}] 否决：` + String.fromCharCode(96 + n).repeat(size)
	const lines = [
		header,
		constraint(1, 80),
		constraint(2, 80),
		constraint(3, 80),
		veto(1, 20),
		veto(2, 20),
		veto(3, 20),
		'- 角色作用域：qa 2 条',
		'…（另有 4 条未列出；human_words action=list 看全量）',
	]
	const fitted = fitConstraints(lines, 300)
	assert.equal(fitted.budgetExceeded, false)
	assert.ok(fitted.chars <= 300, 'chars = ' + fitted.chars)
	assert.ok(fitted.lines.includes(header), 'header 保留')
	for (const id of ['HD-101', 'HD-102', 'HD-103']) assert.ok(fitted.lines.some((line) => line.includes('[' + id + ']')), 'veto 钉子：' + id)
	assert.ok(!fitted.lines.includes(constraint(3, 80)), '非 veto 约束行从后往前丢：最后一条先丢')
	assert.ok(!fitted.lines.includes(constraint(2, 80)), '非 veto 约束行从后往前丢：第二条也丢')
	assert.ok(fitted.lines.filter((line) => line.startsWith('- [HD-00')).length < 3, '至少丢掉一条非 veto 约束行')
	assert.ok(!fitted.lines.some((line) => line.startsWith('- 角色作用域：')), '角色摘要先于非 veto 被丢')
	assert.ok(!fitted.lines.some((line) => line.includes('条未列出')), '未列出计数行最先被丢')
	assert.equal(fitted.omitted, lines.length - fitted.lines.length, 'omitted = 被丢行数')
	assert.ok(fitted.lines.every((line) => lines.includes(line)), '每行要么完整保留、要么整行不出现（不截半句）')

	const extremeVeto = veto(9, 400)
	const extreme = fitConstraints([header, extremeVeto, constraint(4, 200)], 300)
	assert.equal(extreme.budgetExceeded, true)
	assert.ok(extreme.chars > 300)
	assert.deepEqual(extreme.lines, [header, extremeVeto], '超长 veto 完整保留；可丢行全部丢掉')
	assert.equal(extreme.omitted, 1)
	assert.match(extreme.hint, /human_words.*action=list/)
	assert.equal(fitConstraints([], 300), null)
})

test('recall：v2 只回 active（旧的 status=stale 输入按 active 落盘，includeStale 开关被忽略）', async () => {
	const { ctx, dir, deps, exec } = await harness()
	try {
		await addEntry(ctx, dir, { id: IDS.hit1, text: '活跃条目：仍在用。', evidence: 'docs/a.md#L1' })
		// v2 解析器/写入器都只有 active：传 status=stale 也不会落成第二档。
		await addEntry(ctx, dir, { id: IDS.stale, text: '这段正文会按 active 落盘（v2 没有 stale）。', status: 'stale', evidence: 'docs/s.md#L1' })
		const depsLead = leadDeps(deps)
		const dflt = await teamMemory(ctx, exec('lead'), { action: 'recall', query: '落盘' }, depsLead)
		assert.equal(dflt.ok, true)
		assert.equal(dflt.count, 1)
		assert.equal(dflt.entries[0].id, IDS.stale)
		assert.equal(dflt.entries[0].status, 'active')
		const ignored = await teamMemory(ctx, exec('lead'), { action: 'recall', query: '落盘', includeStale: true }, depsLead)
		assert.deepEqual(ignored.entries.map((row) => row.id), dflt.entries.map((row) => row.id), 'includeStale 被忽略')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('treeNorm：根叶 0.6 / 叶有父 0.5 / 孤儿 0 参与 rank（修订 1）', async () => {
	const { ctx, dir, deps, exec } = await harness()
	try {
		// 根叶（根、无子）、叶有父（挂在汇总父下）、孤儿（父不存在）。
		await addEntry(ctx, dir, { id: IDS.a, text: '树状记忆 根叶。', evidence: 'docs/a.md#L1' })
		await addEntry(ctx, dir, { id: IDS.b, text: '主题汇总（不命中）。', evidence: 'docs/b.md#L1' })
		await addEntry(ctx, dir, { id: IDS.c, text: '树状记忆 叶有父。', evidence: 'docs/c.md#L1' })
		await addEntry(ctx, dir, { id: IDS.d, text: '树状记忆 孤儿。', evidence: 'docs/d.md#L1' })
		await writeTree(dir, 'project', '', [edgeLine(IDS.c, IDS.b), edgeLine(IDS.d, 'M-00000000')])
		const result = await teamMemory(ctx, exec('lead'), { action: 'inject', scope: 'project', query: '树状记忆', budget: 1200, limit: 8 }, leadDeps(deps))
		assert.equal(result.ok, true, JSON.stringify(result))
		const byId = new Map(result.items.map((item) => [item.id, item]))
		const expectRank = (item, norm) => Math.round((0.5 * item.relevance + 0.3 * item.score / 100 + 0.2 * norm) * 1000) / 1000
		const rootLeaf = byId.get(IDS.a)
		const leaf = byId.get(IDS.c)
		const orphan = byId.get(IDS.d)
		assert.ok(rootLeaf && leaf && orphan, JSON.stringify(result.items.map((item) => item.id)))
		assert.equal(rootLeaf.rank, expectRank(rootLeaf, 0.6), '根叶 treeNorm=0.6')
		assert.equal(leaf.rank, expectRank(leaf, 0.5), '叶有父 treeNorm=0.5')
		assert.equal(orphan.rank, expectRank(orphan, 0), '孤儿 treeNorm=0')
		assert.ok(orphan.rank < rootLeaf.rank && orphan.rank < leaf.rank, '同分下根叶/叶有父排在孤儿前')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('errors 与 warnings 同源：坏行进 errors，E-CYCLE/E-DEPTH/R-dangling 进 warnings', async () => {
	const { ctx, dir, deps, exec } = await harness()
	try {
		// 项目：命中节点 + 父缺失边 + R 悬空 + 环 + 超深链。
		const chain = Array.from({ length: 10 }, (_, index) => 'M-' + String(100 + index).padStart(8, '0'))
		// 一次性直写节点文件（appendMemoryEntry 的同桶 ≤5 会把 15 条夹具删剩 5 条）。
		await writeNodeFixture(dir, [
			{ id: IDS.a, text: '树状记忆 坏行夹具。', evidence: 'docs/a.md#L1' },
			{ id: IDS.b, text: '树状记忆 子节点。', evidence: 'docs/b.md#L1' },
			{ id: IDS.d, text: '树状记忆 孤儿。', evidence: 'docs/d.md#L1' },
			{ id: IDS.e, text: '环节点一。', evidence: 'docs/e.md#L1' },
			{ id: IDS.f, text: '环节点二。', evidence: 'docs/f.md#L1' },
			...chain.map((id, index) => ({ id, text: '深链 ' + index, evidence: 'docs/deep.md#L' + (index + 1) })),
		])
		const lines = [edgeLine(IDS.b, IDS.a), edgeLine(IDS.d, 'M-00000000'), relatedLine(IDS.a, 'M-00000000'), edgeLine(IDS.e, IDS.f), edgeLine(IDS.f, IDS.e), '- 这不是合法树边']
		for (let index = 1; index < chain.length; index += 1) lines.push(edgeLine(chain[index], chain[index - 1]))
		await writeTree(dir, 'project', '', lines)
		const projectPath = join(memoryRootOf(dir), 'project.md')
		await writeFile(projectPath, (await readFile(projectPath, 'utf8')) + '- 坏行没有字段\n', 'utf8')

		const depsLead = leadDeps(deps)
		const tree = await teamMemory(ctx, exec('lead'), { action: 'tree', scope: 'project', depth: 4 }, depsLead)
		assert.equal(tree.ok, true, JSON.stringify(tree))
		assert.equal(tree.errors.length, 2, '节点坏行 + 树文件坏行都进 errors：' + JSON.stringify(tree.errors))
		assert.ok(tree.errors.every((row) => row.path !== undefined && row.reason !== undefined && 'line' in row), 'errors 形状 {path,line,reason}')
		const codes = new Set(tree.warnings.map((row) => row.code))
		for (const code of ['E-CYCLE', 'E-DEPTH', 'R-dangling']) assert.ok(codes.has(code), '缺 warning code：' + code)
		assert.ok(tree.warnings.every((row) => row.code !== null && row.code !== undefined), '语义 warning 带 code')
		assert.ok(!tree.warnings.some((row) => /坏行/.test(row.reason)), '坏行不许混进 warnings')

		const inject = await teamMemory(ctx, exec('lead'), { action: 'inject', scope: 'project', query: '树状记忆', budget: 1200 }, depsLead)
		assert.equal(inject.ok, true, JSON.stringify(inject))
		assert.deepEqual(inject.errors, tree.errors, 'inject 顶层 errors 与 tree 同源')
		assert.deepEqual(inject.warnings, tree.warnings, 'inject 顶层 warnings 与 tree 同源')
		assert.deepEqual(inject.tree.errors, inject.errors)
		assert.deepEqual(inject.tree.warnings, inject.warnings)

		const status = await teamMemory(ctx, exec('lead'), { action: 'status' }, depsLead)
		assert.ok(status.tree.errors.length >= 2, 'status.tree 也带 errors')
		assert.ok(status.tree.warnings.some((row) => row.code === 'E-CYCLE'))
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('status.tree：只读汇总字段齐全；tree / inject / status 前后所有节点文件 sha256 不变', async () => {
	const { ctx, dir, deps, exec } = await harness()
	try {
		await addEntry(ctx, dir, { id: IDS.a, text: '项目根节点。', evidence: 'docs/a.md#L1' })
		await addEntry(ctx, dir, { id: IDS.b, text: '项目子节点。', evidence: 'docs/b.md#L2' })
		await addEntry(ctx, dir, { id: IDS.stale, text: '项目第三节点（v2 只有 active）。', evidence: 'docs/s.md#L1' })
		await addEntry(ctx, dir, { id: IDS.hit1, text: 'qa 角色节点。', evidence: 'docs/q.md#L1' }, { scope: 'role', role: 'qa' })
		await writeTree(dir, 'project', '', [edgeLine(IDS.b, IDS.a), edgeLine(IDS.stale, IDS.a)])
		await writeTree(dir, 'role', 'qa', [edgeLine(IDS.hit1, IDS.a)])

		const before = await shaMapOf(dir)
		const depsLead = leadDeps(deps)
		const tree = await teamMemory(ctx, exec('lead'), { action: 'tree', scope: 'project', depth: 3 }, depsLead)
		assert.equal(tree.ok, true)
		const inject = await teamMemory(ctx, exec('lead'), { action: 'inject', scope: 'project', query: '节点' }, depsLead)
		assert.equal(inject.ok, true)
		const status = await teamMemory(ctx, exec('lead'), { action: 'status' }, depsLead)
		assert.equal(status.ok, true)
		// v2：status.tree 只报 active 汇总（没有 retired / stale / due / nextDueAt / overflow）。
		for (const key of ['roots', 'active', 'maxDepth', 'orphans', 'errors', 'warnings']) {
			assert.ok(Object.prototype.hasOwnProperty.call(status.tree, key), 'status.tree 缺 ' + key)
		}
		for (const key of ['retired', 'stale', 'due', 'nextDueAt', 'overflow']) {
			assert.equal(Object.prototype.hasOwnProperty.call(status.tree, key), false, 'v2 不该再有 status.tree.' + key)
		}
		assert.equal(status.tree.roots, 2, '项目 1 根 + qa 1 个孤儿根（qa 节点的父在项目文件里）')
		const after = await shaMapOf(dir)
		assert.deepEqual([...after.entries()].sort(), [...before.entries()].sort(), '读动作前后节点 / 树文件 sha256 必须不变')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('首装配系统提示：插件段只有两段，且 0 条 `- [M-`（记忆正文不进提示词）', async () => {
	const { dir } = await harness()
	try {
		const roots = memoryRootsOf(dir, { dshHome: join(dir, 'dsh-home') })
		await mkdir(join(roots.project, 'roles'), { recursive: true })
		await writeFile(join(roots.project, 'project.md'), '# 项目记忆\n\n- ' + [
			'M-aaaaaaaa', 'fact', RECENT, 'high', 'memory', 'docs/a.md#L1', 'lead', 'active', '1', '-', '系统提示不许出现的记忆正文。',
		].join(' · ') + '\n', 'utf8')
		const sections = new Map()
		const ctx = {
			fs: {
				resolve: async (path) => ({ path }),
				processPath: (target) => target.path,
				stat: (target) => stat(target.path),
				readText: (target) => readFile(target.path, 'utf8'),
				writeText: (target, text) => writeFile(target.path, text, 'utf8'),
			},
			get: () => undefined,
			logger: { warn() {}, info() {} },
			effect: (callback) => callback(),
			systemPrompt: {
				section(spec) {
					sections.set(spec.name, spec)
					return () => sections.delete(spec.name)
				},
				getSectionOrder: () => 600,
			},
		}
		const { createIdentityRuntime } = await import('../team/runtime/identity.js')
		const runtime = createIdentityRuntime(ctx, { roles: ['qa', 'reviewer'] })
		runtime.installSections()
		assert.deepEqual([...sections.keys()].sort(), ['company:policy', 'team-ops:identity'], '插件侧只有两段')
		assert.equal(sections.has('team-ops:memory'), false, '记忆段不许再注册')
		const agent = { id: 'agent-lead', session: { header: { cwd: dir } } }
		const assembled = [...sections.values()].map((spec) => String(spec.text({ agent }) ?? '')).join('\n')
		assert.equal((assembled.match(/^- \[M-/gm) ?? []).length, 0, '首装配系统提示 0 条条目行')
		assert.ok(!assembled.includes('系统提示不许出现的记忆正文'), '记忆正文不许进系统提示')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('resolveTreeScope：auto / role / user / all 的权限归一（与 recall 同口径）', () => {
	assert.deepEqual(resolveTreeScope({ scope: 'auto', isLead: false, own: 'qa' }), { ok: true, scopes: [{ scope: 'project', role: '' }, { scope: 'role', role: 'qa' }] })
	assert.deepEqual(resolveTreeScope({ scope: 'auto', isLead: true }), { ok: true, scopes: [{ scope: 'project', role: '' }] })
	assert.deepEqual(resolveTreeScope({ scope: 'auto', isLead: true, requested: 'reviewer' }), { ok: true, scopes: [{ scope: 'project', role: '' }, { scope: 'role', role: 'reviewer' }] })
	assert.equal(resolveTreeScope({ scope: 'user', isLead: false, own: 'qa', leadReason: '成员不是协调者' }).error, '成员不是协调者')
	assert.equal(resolveTreeScope({ scope: 'role', isLead: false, own: 'qa', requested: 'reviewer' }).error, '成员只能读自己的角色记忆（qa），不能读 reviewer。')
	assert.equal(resolveTreeScope({ scope: 'role', isLead: true }).error, 'scope=role 时必须给 role。')
	assert.deepEqual(resolveTreeScope({ scope: 'all', isLead: true }).scopes, [{ scope: 'project', role: '' }, { scope: 'user', role: '' }])
	assert.equal(resolveTreeScope({ scope: 'nope', isLead: true }).ok, false)
})
