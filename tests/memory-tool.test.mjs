#!/usr/bin/env node
/**
 * `team_memory` v2（HD-051 S2）：动作只剩 write / recall / status / delete / tree / inject / link / feedback；
 * 只写 active；删除 = 永久删除；没有退役 / 复核 / 压缩 / 恢复动作。
 */
import './isolate.mjs'
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resetIsolatedHome } from './isolate.mjs'

import { AUTO_NODE_MIN_TOP_RATIO, MEMORY_ACTIONS, teamMemory } from '../lib/memory-tool.js'
import { appendMemoryEntry, memoryFilePath, memoryRootsOf, parseMemoryText } from '../lib/memory-store.js'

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

function env({ lead = true } = {}) {
	const workspace = mkdtempSync(join(tmpdir(), 'team-ops-memtool-v2-'))
	mkdirSync(join(workspace, '.ops'), { recursive: true })
	const agent = lead ? { id: 'sess-lead', name: 'lead' } : { id: 'sess-member', name: 'qa-1', session: { header: { parentSession: 'sess-lead' } } }
	const ctx = { fs: makeFs(), logger: { warn() {} } }
	const exec = { workspace, agent }
	const deps = {
		coordinatorCheckOf: () => (lead ? { ok: true } : { ok: false, reason: '只有协调者能做。' }),
		roleOfName: () => (lead ? '' : 'qa'),
		roleIds: () => ['qa', 'backend-engineer'],
		now: () => Date.parse('2026-12-06T00:00:00.000Z'),
	}
	return { workspace, ctx, exec, deps }
}

/** 直接落一条记忆（绕过工具写路径的分数门槛；本文件测的是读路径的打分）。 */
async function addEntry(ctx, workspace, entry) {
	return appendMemoryEntry(ctx, workspace, {
		at: '2026-12-01T00:00:00.000Z',
		confidence: 'medium',
		tags: [],
		evidence: 'docs/a.md#L1',
		source: 'lead',
		supersedes: [],
		...entry,
	},{ scope: 'project' })
}

const WRITE = {
	action: 'write',
	scope: 'project',
	kind: 'decision',
	text: '记忆 v2 只保留 active：删除即永久删除。',
	evidence: 'docs/design/memory-active-only-001.md#二',
	confidence: 'high',
	tags: ['v2'],
}

test('动作清单：只剩 v2 动作（无退役 / 复核 / 压缩 / 恢复 / tidy）', () => {
	assert.deepEqual([...MEMORY_ACTIONS], ['write', 'recall', 'status', 'delete', 'tree', 'inject', 'link', 'feedback'])
	for (const gone of ['retire', 'review', 'compact', 'restore', 'tidy']) {
		assert.ok(!MEMORY_ACTIONS.includes(gone), gone + ' 不该还在动作清单')
	}
})

test('write：落盘 9 段、只有 active；回执不再带 reviewed / tidy / compress', async () => {
	const { workspace, ctx, exec, deps } = env()
	const written = await teamMemory(ctx, exec, WRITE, deps)
	assert.equal(written.ok, true, JSON.stringify(written))
	assert.equal(written.reviewed, undefined, 'v2 回执不带 reviewed')
	assert.equal(written.tidy, undefined)
	assert.equal(written.compress, undefined)
	const file = readFileSync(memoryFilePath(memoryRootsOf(workspace), 'project'), 'utf8')
	const parsed = parseMemoryText(file)
	assert.equal(parsed.errors.length, 0, JSON.stringify(parsed.errors))
	assert.equal(parsed.entries[0].status, 'active')
	const line = file.split('\n').find((item) => item.startsWith('- '))
	assert.equal(line.split(' · ').length, 9, 'v2 行 9 段：' + line)
	assert.ok(!line.includes(' · active · '), '不写 status 字段')
})

test('delete：协调者永久删除（1–500）；成员被拒；再删 not-found 不写盘', async () => {
	const { workspace, ctx, exec, deps } = env()
	const written = await teamMemory(ctx, exec, WRITE, deps)
	const path = memoryFilePath(memoryRootsOf(workspace), 'project')
	const afterWrite = readFileSync(path, 'utf8')
	const denied = await teamMemory(ctx, { ...exec, agent: { id: 'sess-member', name: 'qa-1' } }, { action: 'delete', scope: 'project', ids: [written.id] }, { ...deps, coordinatorCheckOf: () => ({ ok: false, reason: '只有协调者能做。' }) })
	assert.equal(denied.ok, false)
	assert.match(denied.error, /协调者/)
	const deleted = await teamMemory(ctx, exec, { action: 'delete', scope: 'project', ids: [written.id] }, deps)
	assert.equal(deleted.ok, true, JSON.stringify(deleted))
	assert.deepEqual(deleted.deleted, [written.id])
	assert.ok(!readFileSync(path, 'utf8').includes(written.id), '主文件行已删')
	const afterDelete = readFileSync(path, 'utf8')
	const again = await teamMemory(ctx, exec, { action: 'delete', scope: 'project', ids: [written.id] }, deps)
	assert.equal(again.deleted.length, 0)
	assert.equal(again.skipped[0].reason, 'not-found')
	assert.equal(readFileSync(path, 'utf8'), afterDelete, 'not-found 不写盘')
	assert.ok(afterWrite !== afterDelete, '第一次真删了')
})

test('delete 边界：空 ids / 501 条 / 坏 id 形状都拒绝或 skipped', async () => {
	const { ctx, exec, deps } = env()
	const empty = await teamMemory(ctx, exec, { action: 'delete', scope: 'project', ids: [] }, deps)
	assert.equal(empty.ok, false)
	await assert.rejects(() => teamMemory(ctx, exec, { action: 'delete', scope: 'project', ids: Array.from({ length: 501 }, (unused, index) => `M-${String(index).padStart(8, '0')}`) }, deps), /最多删除 500 条/)
	const bad = await teamMemory(ctx, exec, { action: 'delete', scope: 'project', ids: ['bad'] }, deps)
	assert.equal(bad.ok, true)
	assert.deepEqual(bad.skipped, [{ id: 'bad', reason: 'bad-id' }])
})

test('status：只报 active；没有 retired / pendingReview / due / overflow 中间态', async () => {
	const { ctx, exec, deps } = env()
	await teamMemory(ctx, exec, WRITE, deps)
	const status = await teamMemory(ctx, exec, { action: 'status' }, deps)
	assert.equal(status.ok, true)
	assert.equal(status.entryTotals, undefined)
	assert.equal(status.project.retired, undefined)
	assert.equal(status.project.pendingReview, undefined, 'v2 无待复核')
	assert.equal(status.entries.retired, undefined)
	assert.equal(status.tree.retired, undefined)
	assert.equal(status.tree.due, undefined)
	assert.equal(status.entries.active, 1)
})

test('recall / tree：只回 active；includeStale 不再有用例入口', async () => {
	const { ctx, exec, deps } = env()
	await teamMemory(ctx, exec, WRITE, deps)
	const recall = await teamMemory(ctx, exec, { action: 'recall', scope: 'project', query: 'active' }, deps)
	assert.equal(recall.ok, true)
	assert.equal(recall.entries.length, 1)
	const tree = await teamMemory(ctx, exec, { action: 'tree', scope: 'project' }, deps)
	assert.equal(tree.ok, true)
	assert.equal(tree.count, 1)
	assert.equal(tree.includeStale, undefined)
})

// ── 检索层 1：recall / inject 的打分换成 BM25（过滤语义与回执形状不变）──────────────────

test('recall：相关度换 BM25（稀有关键词优先），无关条目不回，0 命中提示保留', async () => {
	const { workspace, ctx, exec, deps } = env()
	await addEntry(ctx, workspace, { id: 'M-0000000a', kind: 'decision', text: '检索层改用 BM25 做词面打分。', tags: ['retrieval'], evidence: 'docs/retrieval.md#L1' })
	await addEntry(ctx, workspace, { id: 'M-0000000b', kind: 'fact', text: '检索层保留 kind 与 tags 过滤。', tags: ['retrieval'], evidence: 'docs/filter.md#L2' })
	await addEntry(ctx, workspace, { id: 'M-0000000c', kind: 'fact', text: '完全无关的条目。', evidence: 'docs/other.md#L3' })
	const hit = await teamMemory(ctx, exec, { action: 'recall', scope: 'project', query: '检索层 BM25 词面' }, deps)
	assert.equal(hit.ok, true, JSON.stringify(hit))
	assert.equal(hit.entries[0].id, 'M-0000000a', 'BM25 命中词更多的那条优先：' + JSON.stringify(hit.entries.map((entry) => entry.id)))
	assert.ok(!hit.entries.some((entry) => entry.id === 'M-0000000c'), '无关条目不回：' + JSON.stringify(hit.entries.map((entry) => entry.id)))
	assert.deepEqual(hit.retrieval, { action: 'recall', returned: hit.count, empty: false }, 'retrieval 回执形状不变')
	assert.equal(hit.entries[0].reason, undefined, 'entries 仍是记忆条目本体，不掺检索字段')
	const none = await teamMemory(ctx, exec, { action: 'recall', scope: 'project', query: '量子纠缠拓扑绝缘体' }, deps)
	assert.equal(none.ok, true)
	assert.equal(none.count, 0)
	assert.match(none.hint, /没有命中/, '0 命中提示保留')
	assert.equal(none.retrieval.empty, true)
})

test('recall：kinds / tags 仍是硬过滤（语义不变）；点名记忆 id 时按精确命中找回', async () => {
	const { workspace, ctx, exec, deps } = env()
	await addEntry(ctx, workspace, { id: 'M-0000000a', kind: 'decision', text: '检索层改用 BM25 做词面打分。', tags: ['retrieval'], evidence: 'docs/retrieval.md#L1' })
	await addEntry(ctx, workspace, { id: 'M-0000000b', kind: 'fact', text: '检索层保留 kind 与 tags 过滤。', tags: ['retrieval'], evidence: 'docs/filter.md#L2' })
	const byKind = await teamMemory(ctx, exec, { action: 'recall', scope: 'project', query: '检索层', kinds: ['decision'] }, deps)
	assert.deepEqual(byKind.entries.map((entry) => entry.id), ['M-0000000a'], 'kind 过滤仍然生效')
	const byTag = await teamMemory(ctx, exec, { action: 'recall', scope: 'project', query: '检索层', tags: ['retrieval'] }, deps)
	assert.deepEqual(byTag.entries.map((entry) => entry.id).sort(), ['M-0000000a', 'M-0000000b'], 'tags 过滤仍然生效')
	const mismatched = await teamMemory(ctx, exec, { action: 'recall', scope: 'project', query: '检索层', tags: ['nope'] }, deps)
	assert.equal(mismatched.count, 0, 'tag 不匹配 ⇒ 0 命中（不是退回全量）')
	const byId = await teamMemory(ctx, exec, { action: 'recall', scope: 'project', query: 'M-0000000b' }, deps)
	assert.equal(byId.entries.length, 1, '按 id 精确命中只回那一条：' + JSON.stringify(byId.entries.map((entry) => entry.id)))
	assert.equal(byId.entries[0].id, 'M-0000000b')
})

test('inject：排序换 BM25（正文命中 > tags 命中），回执字段与预算语义不变', async () => {
	const { workspace, ctx, exec, deps } = env()
	await addEntry(ctx, workspace, { id: 'M-0000000d', kind: 'decision', text: '预算装配：命中一。', evidence: 'docs/budget.md#L1' })
	await addEntry(ctx, workspace, { id: 'M-0000000e', kind: 'fact', text: '另一条完全不同的正文。', tags: ['预算'], evidence: 'docs/other2.md#L2' })
	const injected = await teamMemory(ctx, exec, { action: 'inject', scope: 'project', query: '预算', budget: 1200 }, deps)
	assert.equal(injected.ok, true, JSON.stringify(injected))
	const textHit = injected.items.find((item) => item.id === 'M-0000000d')
	const tagHit = injected.items.find((item) => item.id === 'M-0000000e')
	assert.ok(textHit !== undefined && tagHit !== undefined, JSON.stringify(injected.items))
	assert.ok(textHit.relevance > tagHit.relevance, `正文权重 1.0 > tags 权重 0.7（${textHit.relevance} vs ${tagHit.relevance}）`)
	assert.equal(injected.items[0].id, 'M-0000000d', '按 BM25 相关度排序：' + JSON.stringify(injected.items.map((item) => [item.id, item.relevance])))
	// 回执形状不变：items 仍带 relevance / rank / reason / source / score / parts，omitted 仍在。
	for (const key of ['relevance', 'rank', 'reason', 'source', 'score', 'parts']) assert.ok(Object.hasOwn(textHit, key), 'items 缺 ' + key)
	assert.equal(typeof injected.omitted, 'object')
	assert.equal(typeof injected.rendered, 'string')
	assert.ok(injected.rendered.split('\n').filter((line) => line.includes('M-0000000d')).length === 1)
})

// ── inject 的 auto 节点门槛：与「归一到本次最高分」的口径一致（相对 top 比例）──────

test('inject：auto 节点按「本次最高分的 50%」准入（top raw<1 时与绝对 0.5 可区分）', async () => {
	assert.equal(AUTO_NODE_MIN_TOP_RATIO, 0.5, '门槛常量单源：归一相关度 top=1，0.5 = 相对最高分的一半')
	const { workspace, ctx, exec, deps } = env()
	const { buildIndex, matchedDocsOf } = await import('../lib/memory-index.js')
	const query = '验收 部署'
	// 语料设计：验收 / 部署 各 10 条（df 相等、idf 相等），top 正文按反序写 ⇒ 无「整串命中」加成。
	// 实测 raw：top=0.631(<1)、autoMid=0.344（落在 [0.5·top=0.315, 0.5) 的**区分带**）、
	// autoWeak=leadWeak=0.222（< 0.5·top）。区分带里的 auto：相对门槛放行、绝对 0.5 会拦下。
	const fixture = [
		{ id: 'M-000000a1', kind: 'decision', source: 'lead', text: '部署 验收' },
		{ id: 'M-000000b2', kind: 'fact', source: 'auto', text: '验收' },
		{ id: 'M-000000c3', kind: 'fact', source: 'auto', text: '验收 其他A项 其他B项 其他C项 其他D项' },
		{ id: 'M-000000d4', kind: 'fact', source: 'lead', text: '验收 其他A项 其他B项 其他C项 其他D项' },
		{ id: 'M-000000e5', kind: 'fact', source: 'lead', text: '部署 汇总' },
		{ id: 'M-000000f6', kind: 'fact', source: 'lead', text: '部署 汇总' },
		{ id: 'M-00000007', kind: 'fact', source: 'lead', text: '部署 汇总' },
		...Array.from({ length: 6 }, (unused, index) => ({ id: `M-0000030${index}`, kind: 'fact', source: 'lead', text: '部署 验收' })),
	]
	// 直写记忆文件（appendMemoryEntry 的同 kind 桶上限 5 会把 13 条夹具淘汰掉，这里测的是读路径）。
	const { memoryFilePath, memoryRootsOf, serializeMemory, validateMemoryEntry } = await import('../lib/memory-store.js')
	const projectPath = memoryFilePath(memoryRootsOf(workspace), 'project')
	mkdirSync(dirname(projectPath), { recursive: true })
	writeFileSync(projectPath, serializeMemory(fixture.map((entry) => validateMemoryEntry({
		at: '2026-12-01T00:00:00.000Z',
		confidence: 'medium',
		tags: [],
		evidence: 'docs/a.md#L1',
		supersedes: [],
		...entry,
	}))))
	// 夹具自证：先把 raw 分打出来，确认「区分带」真的存在（top<1 且 mid ∈ [0.5·top, 0.5)）。
	const index = buildIndex(fixture)
	const matches = matchedDocsOf(index, fixture, query, { limit: fixture.length })
	const rawOf = (id) => matches.find((match) => fixture[match.index].id === id)?.score ?? 0
	const topRaw = rawOf('M-000000a1')
	assert.ok(topRaw < 1, 'top raw 必须 <1 才能区分绝对/相对门槛：' + topRaw.toFixed(3))
	assert.ok(rawOf('M-000000b2') >= topRaw / 2 && rawOf('M-000000b2') < 0.5, `autoMid raw 应在 [0.5·top, 0.5)：raw=${rawOf('M-000000b2').toFixed(3)} top=${topRaw.toFixed(3)}`)
	assert.ok(rawOf('M-000000c3') < topRaw / 2, 'autoWeak raw 应 <0.5·top：' + rawOf('M-000000c3').toFixed(3))
	const injected = await teamMemory(ctx, exec, { action: 'inject', scope: 'project', query, budget: 3000, limit: 20 }, deps)
	assert.equal(injected.ok, true, JSON.stringify(injected))
	const ids = injected.items.map((item) => item.id)
	assert.ok(ids.includes('M-000000a1'), 'top 照常注入：' + JSON.stringify(ids))
	assert.equal(injected.items.find((item) => item.id === 'M-000000a1').relevance, 1, 'top 的归一相关度 = 1')
	assert.ok(ids.includes('M-000000b2'), '区分带里的 auto（≥0.5·top）按相对门槛要进（绝对 0.5 会误杀）：' + JSON.stringify(ids))
	assert.ok(!ids.includes('M-000000c3'), 'auto 弱命中（<0.5·top）要被过滤：' + JSON.stringify(ids))
	assert.ok(ids.includes('M-000000d4'), '同样弱命中来自 lead 时不受 auto 门槛影响（照常进）：' + JSON.stringify(ids))
	assert.ok(injected.omitted.auto >= 1, '被门槛过滤的 auto 节点进 omitted.auto：' + JSON.stringify(injected.omitted))
	const autoMid = injected.items.find((item) => item.id === 'M-000000b2')
	const weakLead = injected.items.find((item) => item.id === 'M-000000d4')
	assert.ok(autoMid.relevance >= AUTO_NODE_MIN_TOP_RATIO && autoMid.relevance < 1, `autoMid relevance=${autoMid.relevance}`)
	assert.ok(weakLead.relevance < AUTO_NODE_MIN_TOP_RATIO, `weakLead relevance=${weakLead.relevance}`)
})