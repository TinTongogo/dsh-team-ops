#!/usr/bin/env node
/**
 * 记忆 v2 存储（HD-051 / memory-active-only-001 S2）：
 *   · 行只有 active，序列化 9 段（不写 status / reviewed）；旧 11 段 active 兼容、inactive 报 legacy；
 *   · 永久删除：主文件行 + 树边/关系 + scores/usage/extract 的 id 引用一并清，不写 trash/archive；
 *   · 再删 not-found 不写盘；坏行拒绝删除。
 */
import './isolate.mjs'
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resetIsolatedHome } from './isolate.mjs'

import {
	appendMemoryEntry,
	cleanupOf,
	deleteMemoryEntriesDirect,
	entryScoreOf,
	formatMemoryEntry,
	maturityOf,
	memoryFilePath,
	memoryRootsOf,
	parseMemoryLine,
	parseMemoryText,
	projectMaturityOf,
	readMemoryFile,
	serializeMemory,
	validateMemoryEntry,
} from '../lib/memory-store.js'

beforeEach(resetIsolatedHome)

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

const ctx = { fs: makeFs(), logger: { warn() {} } }

function workspaceOf() {
	const workspace = mkdtempSync(join(tmpdir(), 'team-ops-memory-v2-'))
	mkdirSync(join(workspace, '.dsh/team-ops/memory'), { recursive: true })
	return workspace
}

function entryOf(id, overrides = {}) {
	return {
		id,
		kind: 'decision',
		at: '2026-12-06T00:00:00.000Z',
		confidence: 'high',
		tags: ['v2'],
		evidence: 'docs/design/memory-active-only-001.md#二',
		source: 'lead',
		supersedes: [],
		text: `条目 ${id}`,
		...overrides,
	}
}

async function writeEntry(ctx, workspace, id, scope = 'project', role = '', overrides = {}) {
	const roots = memoryRootsOf(workspace)
	const path = memoryFilePath(roots, scope, role)
	const file = await readMemoryFile(ctx, path, {})
	const text = serializeMemory(file.entries.concat(entryOf(id, overrides)), scope === 'user' ? '用户记忆' : '项目记忆')
	mkdirSync(dirname(path), { recursive: true })
	writeFileSync(path, text)
	return { roots, path }
}

function readJson(path) {
	return JSON.parse(readFileSync(path, 'utf8'))
}

// ── 行格式与解析 ─────────────────────────────────────────────────────────────

test('v2 行：9 段、不写 status / reviewed；旧 11 段 active 兼容、inactive 报 legacy', () => {
	const entry = validateMemoryEntry(entryOf('M-00000001'))
	const line = formatMemoryEntry(entry)
	const parts = line.split(' · ')
	assert.equal(parts.length, 9, 'v2 行必须 9 段：' + line)
	assert.ok(!parts.includes('active'), 'v2 行不写 status')
	assert.ok(!parts.includes('0') && !parts.includes('1'), 'v2 行不写 reviewed')
	assert.ok(!line.includes(' · active · ') && !line.includes(' · reviewed · '))
	const parsed = parseMemoryLine('- ' + line)
	assert.equal(parsed.ok, true, JSON.stringify(parsed))
	assert.equal(parsed.entry.id, 'M-00000001')
	assert.equal(parsed.entry.status, 'active', '内部仍带 active（兼容读方）')
	assert.equal(parsed.entry.reviewed, 1, 'v2 不落盘 reviewed：内部按 source=lead 视为已复核')
	// 旧 11 段（status=active）可读入；status=retired 报 legacy-inactive，不静默读。
	const legacyActive = '- M-00000002 · fact · 2026-12-06T00:00:00.000Z · high · - · npm test 退出码 0 · lead · active · 0 · - · 旧行正文'
	const oldOk = parseMemoryLine(legacyActive)
	assert.equal(oldOk.ok, true, JSON.stringify(oldOk))
	const legacyInactive = legacyActive.replace(' · active ·', ' · retired ·')
	const oldBad = parseMemoryLine(legacyInactive)
	assert.equal(oldBad.ok, false)
	assert.match(oldBad.error, /legacy-inactive/)
	// 8 段（不足 v2 最少段数）坏行；10 段不再一律坏 —— 那是 v2 正文里含一个「 · 」的正常行。
	assert.equal(parseMemoryLine('- M-00000003 · fact · 2026-12-06T00:00:00.000Z · high · - · e · lead · -').ok, false)
})

test('v2 正文含 1 个 / 2 个「 · 」：serialize → parse → serialize 逐字节一致', () => {
	for (const [index, text] of ['正文带一个分隔符 · 的条目', '正文带两个 · 分隔符 · 的条目'].entries()) {
		const entry = validateMemoryEntry(entryOf('M-0000000' + (index + 5), { text }))
		const serialized = serializeMemory([entry])
		const parsed = parseMemoryText(serialized)
		assert.deepEqual(parsed.errors, [], '正文含分隔符不许判坏行：' + JSON.stringify(parsed.errors))
		assert.equal(parsed.entries.length, 1)
		assert.equal(parsed.entries[0].text, text, '正文要完整读回：' + parsed.entries[0].text)
		assert.equal(serializeMemory(parsed.entries), serialized, 'write → parse → format 逐字节一致')
		const single = parseMemoryLine('- ' + formatMemoryEntry(entry))
		assert.equal(single.ok, true, JSON.stringify(single))
		assert.equal(formatMemoryEntry(single.entry), formatMemoryEntry(entry))
	}
})

test('旧 11 段只在明确签名时识别：active 读入、retired 报 legacy、坏 status 仍拒；正文分隔符完整', () => {
	const legacy = (status, text = '旧行正文 · 含分隔符') =>
		'- M-00000006 · fact · 2026-12-06T00:00:00.000Z · high · - · npm test 退出码 0 · lead · ' + status + ' · 0 · - · ' + text
	const active = parseMemoryLine(legacy('active'))
	assert.equal(active.ok, true, JSON.stringify(active))
	assert.equal(active.entry.text, '旧行正文 · 含分隔符', '旧格式正文里的分隔符也要完整')
	const retired = parseMemoryLine(legacy('retired'))
	assert.equal(retired.ok, false)
	assert.match(retired.error, /legacy-inactive/)
	// 坏 status 不再被当成"旧格式的一态"：落到 v2 分支后由字段校验拒收（不静默读入）。
	const broken = parseMemoryLine(legacy('garbage'))
	assert.equal(broken.ok, false, '坏 status 的旧行仍要拒：' + JSON.stringify(broken))
	assert.match(String(broken.error), /supersedes|不是合法/, '坏 status 落 v2 后按字段校验拒收：' + broken.error)
	// **签名不齐的 11 段按 v2**：第 8 段 supersedes 必须合法，否则当场拒（不会误读成旧行）。
	assert.equal(parseMemoryLine('- M-00000007 · fact · 2026-12-06T00:00:00.000Z · high · - · e · lead · not-a-status · 0 · - · 正文').ok, false)
})

test('角色记忆夹具：backend-engineer.md（正文含「 · 」的行）复制到临时目录后 errors=[] 且 text 完整', () => {
	const real = join(process.cwd(), '.dsh', 'team-ops', 'memory', 'roles', 'backend-engineer.md')
	const dir = mkdtempSync(join(tmpdir(), 'team-ops-memory-fixture-'))
	const copy = join(dir, 'backend-engineer.md')
	if (existsSync(real)) {
		writeFileSync(copy, readFileSync(real))
	} else {
		// 别的机器没有这份工作区本地记忆 ⇒ 用等价夹具（同一形状：v2 行正文含一个分隔符）。
		writeFileSync(
			copy,
			serializeMemory([validateMemoryEntry(entryOf('M-0000000b', { source: 'auto', text: 'B：格式 `【角色记忆 · <role>】` + 条目（正文里带分隔符）' }))]),
		)
	}
	const parsed = parseMemoryText(readFileSync(copy, 'utf8'))
	assert.deepEqual(parsed.errors, [], '夹具里不许再有坏行：' + JSON.stringify(parsed.errors))
	const hit = parsed.entries.find((entry) => entry.text.includes('【角色记忆 · '))
	assert.ok(hit !== undefined, '正文含「 · 」的那条要能读回')
})

test('序列化：标题只保留单个 #；坏行不被混进 entries', () => {
	const text = serializeMemory([validateMemoryEntry(entryOf('M-00000004'))], '# # 项目记忆')
	assert.match(text.split('\n')[0], /^# 项目记忆$/)
	const parsed = parseMemoryText(`${text}\n- 坏行只有几段`)
	assert.equal(parsed.entries.length, 1)
	assert.equal(parsed.errors.length, 1)
})

// ── 永久删除 ────────────────────────────────────────────────────────────────

test('直删：主文件行 + 树边/关系 + scores/usage/extract 引用全清；不写 trash/archive', async () => {
	const workspace = workspaceOf()
	const roots = memoryRootsOf(workspace)
	const keep = 'M-00000010'
	const gone = 'M-00000011'
	await writeEntry(ctx, workspace, keep)
	await writeEntry(ctx, workspace, gone)
	const mainPath = memoryFilePath(roots, 'project')
	const treePath = join(roots.project, 'trees', 'project.tree.md')
	mkdirSync(dirname(treePath), { recursive: true })
	writeFileSync(treePath, `<!-- memory-tree:v1 -->\n\n- E · ${gone} · ${keep} · part-of · 2026-12-06T00:00:00.000Z · lead\n- R · ${gone} · ${keep} · related · 2026-12-06T00:00:00.000Z · lead\n`)
	const scoresPath = join(workspace, '.ops', 'memory', 'scores.json')
	mkdirSync(dirname(scoresPath), { recursive: true })
	writeFileSync(scoresPath, JSON.stringify({ version: 1, seq: 3, scores: { [keep]: { score: 90 }, [gone]: { score: 50 } } }, null, 2))
	const usagePath = join(workspace, '.ops', 'memory', 'usage.json')
	writeFileSync(usagePath, JSON.stringify({ version: 1, seq: 1, events: [{ at: '2026-12-06T00:00:00.000Z', scope: 'project', queryHash: 'x', budget: 100, ids: [keep, gone] }], retrievals: [], feedback: [] }, null, 2))
	const extractPath = join(workspace, '.ops', 'memory', 'extract.json')
	writeFileSync(extractPath, JSON.stringify({ written: [{ id: keep }, { id: gone }], ids: [keep, gone] }, null, 2))

	const result = await deleteMemoryEntriesDirect(ctx, workspace, { scope: 'project', ids: [gone], exec: {} })
	assert.equal(result.ok, true)
	assert.deepEqual(result.deleted, [gone])
	assert.equal(result.trashPath, undefined, '不返回回收站路径')
	const mainText = readFileSync(mainPath, 'utf8')
	assert.ok(mainText.includes(keep) && !mainText.includes(gone), '主文件只删目标行')
	const treeText = readFileSync(treePath, 'utf8')
	assert.ok(!treeText.includes(gone), '树里引用目标 id 的 E/R 行要清掉')
	assert.ok(!/^- (E|R) /m.test(treeText), '引用被删 id 的边/关系行不留下半条')
	const scores = readJson(scoresPath)
	assert.equal(scores.scores[gone], undefined)
	assert.ok(scores.scores[keep] !== undefined)
	const usage = readJson(usagePath)
	assert.ok(!usage.events[0].ids.includes(gone), 'usage ids 要摘掉')
	assert.equal(readJson(extractPath).ids.includes(gone), false, 'extract ids 要摘掉')
	assert.deepEqual(readJson(extractPath).written.map((row) => row.id), [keep], 'extract 里带 id 的对象要摘掉')
	// 不写任何回收站 / 归档副本。
	assert.equal(existsSync(join(roots.project, 'trash')), false)
	assert.equal(existsSync(join(roots.project, 'archive')), false)
	assert.equal(readdirSync(join(workspace, '.ops', 'memory')).includes('trash'), false)
})

test('再删 not-found：不写盘（主文件与派生账逐字节不变）', async () => {
	const workspace = workspaceOf()
	await writeEntry(ctx, workspace, 'M-00000020')
	const mainPath = memoryFilePath(memoryRootsOf(workspace), 'project')
	const before = readFileSync(mainPath, 'utf8')
	const result = await deleteMemoryEntriesDirect(ctx, workspace, { scope: 'project', ids: ['M-00000021'], exec: {} })
	assert.equal(result.ok, true)
	assert.deepEqual(result.deleted, [])
	assert.deepEqual(result.skipped, [{ id: 'M-00000021', reason: 'not-found' }])
	assert.equal(readFileSync(mainPath, 'utf8'), before, 'not-found 不许重写主文件')
})

test('删除边界：空 ids / 超过 500 / 坏 id 走 skipped；主文件坏行整单拒绝', async () => {
	const workspace = workspaceOf()
	await assert.rejects(() => deleteMemoryEntriesDirect(ctx, workspace, { scope: 'project', ids: [] }), /至少要有 1 条/)
	await assert.rejects(() => deleteMemoryEntriesDirect(ctx, workspace, { scope: 'project', ids: Array.from({ length: 501 }, (unused, index) => `M-${String(index).padStart(8, '0')}`) }), /最多删除 500 条/)
	const mixed = await deleteMemoryEntriesDirect(ctx, workspace, { scope: 'project', ids: ['bad-id'], exec: {} })
	assert.deepEqual(mixed.skipped, [{ id: 'bad-id', reason: 'bad-id' }])
	// 坏行：拒绝删除，不写。
	await writeEntry(ctx, workspace, 'M-00000030')
	const mainPath = memoryFilePath(memoryRootsOf(workspace), 'project')
	writeFileSync(mainPath, readFileSync(mainPath, 'utf8') + '- 坏行\n')
	await assert.rejects(() => deleteMemoryEntriesDirect(ctx, workspace, { scope: 'project', ids: ['M-00000030'], exec: {} }), /解析失败/)
})

// ── 派生读数不再有中间状态 ─────────────────────────────────────────────────

test('成熟度 / cleanup 只看现存条目（没有 status 门槛）；project 不再报 retired/stale', () => {
	const rows = [entryOf('M-00000040'), entryOf('M-00000041', { source: 'auto', confidence: 'low' })]
	assert.ok(maturityOf(rows, Date.now()).activeCount === 2)
	assert.equal(typeof projectMaturityOf(rows).score, 'number')
	assert.ok(!Object.hasOwn(projectMaturityOf(rows), 'retired'))
	const low = cleanupOf(entryOf('M-00000042', { at: '2020-01-01T00:00:00.000Z', evidence: '印象', source: 'auto', confidence: 'low' }), Date.parse('2026-12-06T00:00:00.000Z'))
	assert.equal(typeof low.cleanup, 'boolean')
	assert.ok(entryScoreOf(rows[0]).score > 0)
})

test('write 声明 supersedes：旧条目当场永久删除（不留 retired / 归档）', async () => {
	const workspace = workspaceOf()
	const oldId = 'M-00000050'
	await writeEntry(ctx, workspace, oldId)
	const path = memoryFilePath(memoryRootsOf(workspace), 'project')
	const added = await appendMemoryEntry(ctx, workspace, entryOf('M-00000051', { supersedes: [oldId] }), { scope: 'project', exec: {} })
	assert.equal(added.ok, true, JSON.stringify(added))
	assert.deepEqual(added.superseded, [oldId], '回执要写清被永久删除的旧 id')
	const parsed = parseMemoryText(readFileSync(path, 'utf8'))
	assert.deepEqual(parsed.entries.map((entry) => entry.id), ['M-00000051'])
	assert.ok(!readFileSync(path, 'utf8').includes('条目 ' + oldId), '旧正文不留（新行 supersedes 里保留 id 引用是规格要求）')
	assert.equal(existsSync(join(memoryRootsOf(workspace).project, 'archive')), false)
})

test('桶上限：同桶第 6 条按分永久淘汰（回执 evicted；不留归档）', async () => {
	const workspace = workspaceOf()
	const roots = memoryRootsOf(workspace)
	let last = null
	for (let index = 0; index < 6; index += 1) {
		const id = `M-0000006${index}`
		last = await appendMemoryEntry(ctx, workspace, entryOf(id, {
			confidence: index === 5 ? 'low' : 'high',
			evidence: index === 5 ? '印象' : 'docs/design/memory-active-only-001.md#三',
			at: `2026-12-0${index + 1}T00:00:00.000Z`,
		}), { scope: 'project', exec: {}, now: Date.parse('2026-12-06T00:00:00.000Z') })
	}
	const entries = (await readMemoryFile(ctx, memoryFilePath(roots, 'project'), {})).entries
	assert.ok(entries.length <= 5, '桶最多 5 条：' + entries.length)
	assert.ok((last.evicted ?? []).length >= 1, '第 6 条写入回执要带 evicted：' + JSON.stringify(last.evicted))
	assert.ok(!entries.some((entry) => (last.evicted ?? []).includes(entry.id)))
	assert.equal(existsSync(join(roots.project, 'archive')), false)
})

test('透传（S3）：perKindCap 覆盖桶上限、scoreOf 覆盖排序；缺省行为不变', async () => {
	const workspace = workspaceOf()
	const roots = memoryRootsOf(workspace)
	// 自定义排名：按 id 末位数字当分（让 M-…1 最低），并压到 cap=2。
	const scoreOf = (item) => Number(String(item.id).slice(-1))
	let last = null
	for (const id of ['M-00000081', 'M-00000082', 'M-00000083']) {
		last = await appendMemoryEntry(ctx, workspace, entryOf(id, { source: 'auto' }), {
			scope: 'project',
			exec: {},
			now: Date.parse('2026-12-06T00:00:00.000Z'),
			perKindCap: 2,
			scoreOf,
		})
	}
	const entries = (await readMemoryFile(ctx, memoryFilePath(roots, 'project'), {})).entries
	assert.equal(entries.length, 2, 'perKindCap=2 生效：' + JSON.stringify(entries.map((entry) => entry.id)))
	assert.deepEqual(entries.map((entry) => entry.id).sort(), ['M-00000082', 'M-00000083'], 'scoreOf 排序生效（81 分最低被删）')
	assert.deepEqual(last.evicted, ['M-00000081'])
	// 缺省路径仍按 PER_KIND_CAP_DEFAULT=5：再写 3 条同桶不会淘汰到 2。
	const workspace2 = workspaceOf()
	for (let index = 0; index < 5; index += 1) {
		await appendMemoryEntry(ctx, workspace2, entryOf(`M-0000009${index}`), { scope: 'project', exec: {} })
	}
	const kept = (await readMemoryFile(ctx, memoryFilePath(memoryRootsOf(workspace2), 'project'), {})).entries
	assert.equal(kept.length, 5, '缺省上限仍是 5')
})

test('human 低分不被桶上限删掉（V10）', async () => {
	const workspace = workspaceOf()
	const roots = memoryRootsOf(workspace)
	for (let index = 0; index < 5; index += 1) {
		await appendMemoryEntry(ctx, workspace, entryOf(`M-0000007${index}`, { confidence: 'high', evidence: 'docs/design/memory-active-only-001.md#三' }), { scope: 'project', exec: {} })
	}
	const human = await appendMemoryEntry(ctx, workspace, entryOf('M-00000079', { source: 'human', confidence: 'low', evidence: '印象' }), { scope: 'project', exec: {}, now: Date.parse('2026-12-06T00:00:00.000Z') })
	assert.equal(human.evicted, undefined, 'human 不该被淘汰')
	const entries = (await readMemoryFile(ctx, memoryFilePath(roots, 'project'), {})).entries
	assert.ok(entries.some((entry) => entry.id === 'M-00000079'), 'human 低分条目要留')
})
