#!/usr/bin/env node
/**
 * 检索层 1 的机检：BM25 词面索引（`lib/memory-index.js`）、多 scope 融合检索（`lib/memory-retrieval.js`）、
 * 角色记忆摘要的按任务装配（`lib/role-memory-brief.js` 的 query-aware 部分）。
 *
 * 判据来自 `docs/design/role-memory-retrieval-and-learning-002.md` 的「二、检索层」「三、装配层」：
 *   · 分词（中文词 + 双字、英文、ID、路径、大小写）；
 *   · BM25 排序（稀有词优先、长度归一、id/路径/命令精确命中加权）；
 *   · 融合分权重与 `provider='bm25'` 的显式边界；
 *   · 角色隔离（qa 的查询不返回 reviewer 的条目）；
 *   · golden set ≥10 条「任务文本 → 期望条目 id」，Recall@5 ≥ 0.8；
 *   · 摘要装配（按任务取 top-K、同 supersedes 链只留活跃、同 kind 上限、MMR、预算截断、行格式）。
 */
import './isolate.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { BM25_B, BM25_FIELD_WEIGHTS, BM25_K1, buildIndex, matchedDocsOf, searchOf, tokenizeOf } from '../lib/memory-index.js'
import { RETRIEVAL_WEIGHTS, retrieveMemory } from '../lib/memory-retrieval.js'
import { memoryFilePath, memoryRootsOf, serializeMemory, validateMemoryEntry } from '../lib/memory-store.js'
import { ROLE_MEMORY_BRIEF_MMR_LAMBDA, memoryBriefLineOf, roleMemoryBriefOf, selectBriefEntriesOf } from '../lib/role-memory-brief.js'
import { readUsageLedger, removeUsageIds, usageQueryHash } from '../lib/memory-usage.js'
import { recordMemoryAssemblyOf } from '../lib/member-engine.js'

const NOW = Date.parse('2026-12-10T00:00:00Z')
const AT = '2026-12-01T00:00:00.000Z'

/** 一条合规的记忆条目（id 由用例给；其余字段给可通过 `validateMemoryEntry` 的缺省）。 */
function entryOf(id, kind, text, extra = {}) {
	return {
		id,
		kind,
		at: AT,
		confidence: 'medium',
		tags: [],
		evidence: 'docs/a.md#L1',
		source: 'lead',
		status: 'active',
		supersedes: [],
		text,
		...extra,
	}
}

// ── 一、分词 ────────────────────────────────────────────────────────────────

test('tokenizeOf：中文词 + 双字兜底，ASCII / ID / 路径整段与片段都收，统一小写', () => {
	const tokens = tokenizeOf('角色记忆检索 M-1A2B3C4D docs/design/x.md#L3 task-13 npm test')
	for (const expected of ['角色', '记忆', '检索', '色记', 'm-1a2b3c4d', '1a2b3c4d', 'docs/design/x.md#l3', 'docs', 'design', 'md', 'l3', 'task-13', 'task', '13', 'npm', 'test']) {
		assert.ok(tokens.includes(expected), `缺 token：${expected}（实际 ${tokens.slice(0, 40).join(' / ')}）`)
	}
	assert.ok(tokens.every((token) => token === token.toLowerCase()), '全部小写：' + tokens.filter((token) => token !== token.toLowerCase()).join(','))
	assert.deepEqual(tokenizeOf('   '), [], '空白查询没有词')
	assert.deepEqual(tokenizeOf('，。！？（）：'), [], '纯标点没有词')
	const deduped = tokenizeOf('检索 检索 检索')
	assert.equal(deduped.filter((token) => token === '检索').length, 1, '同一 token 只收一次')
})

// ── 二、建索引 ──────────────────────────────────────────────────────────────

test('buildIndex：每条一条 doc（id/tf/len），字段权重进 tf，df / avgdl / n 同源', () => {
	const entries = [
		entryOf('M-00000001', 'fact', '检索', { tags: ['retrieval'], evidence: 'npm test' }),
		entryOf('M-00000002', 'decision', '检索 检索'),
	]
	const index = buildIndex(entries)
	assert.equal(index.n, 2)
	assert.equal(index.docs.length, 2)
	assert.equal(index.docs[0].id, 'M-00000001')
	assert.equal(index.docs[0].tf.get('检索'), BM25_FIELD_WEIGHTS.text, '正文权重 1.0')
	assert.equal(index.docs[0].tf.get('retrieval'), BM25_FIELD_WEIGHTS.tags, 'tags 权重 0.7')
	assert.equal(index.docs[0].tf.get('npm'), BM25_FIELD_WEIGHTS.evidence, 'evidence 权重 0.4')
	assert.equal(index.docs[0].tf.get('fact'), BM25_FIELD_WEIGHTS.kind, 'kind 权重 0.2')
	assert.equal(index.docs[0].len, 1 + 0.7 + 0.4 + 0.4 + 0.2, 'len = 加权 tf 之和（' + index.docs[0].len + '）')
	assert.equal(index.df.get('检索'), 2, 'df 按"文档出现"计，不按 tf 加权')
	assert.equal(index.avgdl, (index.docs[0].len + index.docs[1].len) / 2)
	const empty = buildIndex([])
	assert.deepEqual([empty.n, empty.docs.length, empty.avgdl], [0, 0, 0], '空索引不除零')
})

// ── 三、BM25 排序 ───────────────────────────────────────────────────────────

test('BM25：稀有词优先（IDF 有区分力）', () => {
	const entries = [
		entryOf('M-00000001', 'fact', '部署前必须跑完整测试。'),
		entryOf('M-00000002', 'fact', '部署前检查回滚脚本。'),
	]
	const index = buildIndex(entries)
	const ranked = searchOf(index, entries, '回滚', { limit: 5 })
	assert.equal(ranked[0].id, 'M-00000002', '只命中"回滚"的那条排第一：' + JSON.stringify(ranked))
	assert.equal(ranked.length, 1, '没有词面命中的条目不进结果')
})

test('BM25：长度归一（同样命中一次时短文档排前）', () => {
	const entries = [
		entryOf('M-00000001', 'fact', '测试 无关 条目 填充 内容 很长'),
		entryOf('M-00000002', 'fact', '测试 条目'),
	]
	const index = buildIndex(entries)
	const ranked = searchOf(index, entries, '测试', { limit: 5 })
	assert.equal(ranked[0].id, 'M-00000002', '短文档长度归一后更高：' + JSON.stringify(ranked))
	assert.ok(ranked[0].score > ranked[1].score)
})

test('BM25：字段权重（正文命中优先于 tags 命中）', () => {
	const entries = [
		entryOf('M-00000001', 'fact', 'deploy 部署前必须跑测试。'),
		entryOf('M-00000002', 'fact', '部署前检查清单。', { tags: ['deploy'] }),
	]
	const index = buildIndex(entries)
	const ranked = searchOf(index, entries, 'deploy', { limit: 5 })
	assert.deepEqual(ranked.map((row) => row.id), ['M-00000001', 'M-00000002'], 'text 1.0 > tags 0.7：' + JSON.stringify(ranked))
})

test('精确命中加权：点名记忆 id / 证据路径 / 命令时那一条排前并写进 reason', () => {
	const entries = [
		entryOf('M-12345678', 'fact', '一条普通的记忆正文。', { evidence: 'docs/a.md#L1' }),
		entryOf('M-87654321', 'fact', '另一条普通的记忆正文。', { evidence: 'docs/b.md#L2' }),
		entryOf('M-00000003', 'fact', '跑测试的命令记录。', { evidence: 'npm test' }),
	]
	const index = buildIndex(entries)
	const byId = searchOf(index, entries, 'M-12345678', { limit: 5 })
	assert.equal(byId[0].id, 'M-12345678', '按 id 找回：' + JSON.stringify(byId))
	assert.match(byId[0].reason, /id/)
	const byPath = searchOf(index, entries, '看 docs/b.md#L2 那段证据', { limit: 5 })
	assert.equal(byPath[0].id, 'M-87654321', '按证据路径找回：' + JSON.stringify(byPath))
	assert.match(byPath[0].reason, /path/)
	const byCommand = searchOf(index, entries, 'npm test 怎么跑', { limit: 5 })
	assert.equal(byCommand[0].id, 'M-00000003', '按命令找回：' + JSON.stringify(byCommand))
	assert.match(byCommand[0].reason, /command/)
})

test('matchedDocsOf：返回按入参下标回指的结果，排序稳定且 limit 生效', () => {
	const entries = [entryOf('M-00000002', 'fact', '检索 检索'), entryOf('M-00000001', 'fact', '检索')]
	const index = buildIndex(entries)
	const all = matchedDocsOf(index, entries, '检索', { limit: 10 })
	assert.equal(all.length, 2)
	assert.ok(all.every((row) => Number.isInteger(row.index)), '带下标：' + JSON.stringify(all))
	const limited = matchedDocsOf(index, entries, '检索', { limit: 1 })
	assert.equal(limited.length, 1)
	// 同一输入两次结果逐值一致。
	assert.deepEqual(matchedDocsOf(index, entries, '检索', { limit: 10 }), all)
	assert.equal(BM25_K1, 1.2)
	assert.equal(BM25_B, 0.75)
})

// ── 四、融合检索 ────────────────────────────────────────────────────────────

test('retrieveMemory：融合分权重单源（合计 1.00），parts 明细齐全', () => {
	const total = Object.values(RETRIEVAL_WEIGHTS).reduce((sum, value) => sum + value, 0)
	assert.ok(Math.abs(total - 1) < 1e-12, '权重合计 1.00，实际 ' + total)
	const entries = [entryOf('M-00000001', 'pitfall', '验收取证 用例。', { confidence: 'high' })]
	const result = retrieveMemory({ scopes: [{ scope: 'role', role: 'qa', entries }], query: '验收取证', now: NOW, limit: 5 })
	assert.equal(result.length, 1)
	assert.deepEqual(Object.keys(result[0].parts).sort(), ['bm25', 'confidence', 'entryScore', 'kindPrior', 'recency'])
	assert.equal(result[0].score, Math.round(Object.entries(RETRIEVAL_WEIGHTS).reduce((sum, [key, weight]) => sum + weight * result[0].parts[key], 0) * 10000) / 10000, 'score 可由 parts × 权重复算')
})

test('retrieveMemory：置信度 / 新鲜度 / kind 先验按权重参与排序', () => {
	const base = { text: '验收取证 用例。' }
	const high = entryOf('M-00000001', 'fact', base.text, { confidence: 'high' })
	const low = entryOf('M-00000002', 'fact', base.text, { confidence: 'low' })
	const byConfidence = retrieveMemory({ scopes: [{ entries: [low, high] }], query: '验收取证', now: NOW, limit: 5 })
	assert.deepEqual(byConfidence.map((item) => item.entry.id), ['M-00000001', 'M-00000002'], '置信度高在前')

	const fresh = entryOf('M-00000003', 'fact', base.text, { at: '2026-12-09T00:00:00.000Z' })
	const stale = entryOf('M-00000004', 'fact', base.text, { at: '2025-01-01T00:00:00.000Z' })
	const byRecency = retrieveMemory({ scopes: [{ entries: [stale, fresh] }], query: '验收取证', now: NOW, limit: 5 })
	assert.deepEqual(byRecency.map((item) => item.entry.id), ['M-00000003', 'M-00000004'], '新的在前')

	const pitfall = entryOf('M-00000005', 'pitfall', base.text)
	const fact = entryOf('M-00000006', 'fact', base.text)
	const byKind = retrieveMemory({ scopes: [{ entries: [fact, pitfall] }], query: '验收取证', now: NOW, limit: 5 })
	assert.deepEqual(byKind.map((item) => item.entry.id), ['M-00000005', 'M-00000006'], '坑的 kind 先验更高')
})

test('retrieveMemory：查询无词面命中返回空（不靠先验把无关条目抬进来）；空查询保持传入顺序', () => {
	const entries = [entryOf('M-00000001', 'pitfall', '完全无关的正文。'), entryOf('M-00000002', 'fact', '另一个无关正文。')]
	assert.deepEqual(retrieveMemory({ scopes: [{ entries }], query: '量子纠缠', now: NOW, limit: 5 }), [], '0 命中就是 0 命中')
	const noQuery = retrieveMemory({ scopes: [{ entries }], query: '', now: NOW, limit: 5 })
	assert.deepEqual(noQuery.map((item) => item.entry.id), ['M-00000001', 'M-00000002'], '无查询按文件顺序')
	assert.equal(retrieveMemory({ scopes: [{ entries }], query: '', now: NOW, limit: 1 }).length, 1, 'limit 仍生效')
})

test('provider：目前只认 bm25；hybrid 显式报错，不静默降级', () => {
	const entries = [entryOf('M-00000001', 'fact', '检索 检索')]
	assert.equal(retrieveMemory({ scopes: [{ entries }], query: '检索', now: NOW, provider: 'bm25' }).length, 1)
	assert.throws(() => retrieveMemory({ scopes: [{ entries }], query: '检索', now: NOW, provider: 'hybrid' }), /不支持的检索 provider/)
})

test('确定性：同一输入两次检索逐值一致', () => {
	const entries = [
		entryOf('M-00000001', 'fact', '检索层用 BM25 打分。', { tags: ['retrieval'] }),
		entryOf('M-00000002', 'pitfall', 'BM25 的 k1 与 b 不能乱调。', { tags: ['retrieval'] }),
		entryOf('M-00000003', 'decision', '不上向量层，先做词面检索。'),
	]
	const run = () => retrieveMemory({ scopes: [{ scope: 'role', role: 'qa', entries }], query: 'BM25 检索层', now: NOW, limit: 5 })
	assert.deepEqual(run(), run())
})

// ── 五、角色隔离 ────────────────────────────────────────────────────────────

test('角色隔离：scopes 由调用方按权限裁好，qa 的查询永远不返回 reviewer 的条目', () => {
	const qaEntries = [
		entryOf('M-00000001', 'pitfall', 'qa 的坑：先跑定向用例再全量。'),
		entryOf('M-00000002', 'fact', 'qa 的事实：夹具用临时工作区。'),
	]
	const reviewerEntries = [
		entryOf('M-00000003', 'decision', 'reviewer 的结论：复核先看测试证据。'),
		entryOf('M-00000004', 'convention', 'reviewer 的约定：只写判断不改代码。'),
	]
	const qaOnly = retrieveMemory({ scopes: [{ scope: 'role', role: 'qa', entries: qaEntries }], query: '复核 测试证据 用例', now: NOW, limit: 10 })
	assert.ok(qaOnly.every((item) => qaEntries.includes(item.entry)), '只回 qa 范围内的条目')
	assert.ok(!qaOnly.some((item) => item.entry.id === 'M-00000003' || item.entry.id === 'M-00000004'), 'reviewer 的条目不混入')
	const reviewerOnly = retrieveMemory({ scopes: [{ scope: 'role', role: 'reviewer', entries: reviewerEntries }], query: '复核 测试证据 用例', now: NOW, limit: 10 })
	assert.ok(reviewerOnly.length > 0, '换到 reviewer 的 scopes 才看得到 reviewer 的条目')
	assert.ok(reviewerOnly.every((item) => reviewerEntries.includes(item.entry)))
})

// ── 六、golden set：任务文本 → 期望条目 id，Recall@5 ─────────────────────────

/** golden 夹具：一个 qa 角色 16 条记忆（不依赖真实用户数据）。 */
function goldenEntries() {
	return [
		entryOf('M-00000001', 'workflow', 'qa 的验收流程：先跑定向用例，全绿后再跑 npm test 全量。', { tags: ['testing'], evidence: 'docs/qa/acceptance.md#L12' }),
		entryOf('M-00000002', 'workflow', '写验收记录前先用 node --test tests/xxx.test.mjs 取证，记录命令输出尾部。', { tags: ['qa'], evidence: 'npm test' }),
		entryOf('M-00000003', 'pitfall', '测试夹具要用临时工作区，不能读真实用户数据 .dsh/team-ops。', { tags: ['fixture'], evidence: 'tests/isolate.mjs#L3' }),
		entryOf('M-00000004', 'convention', '面板只写 draft，不改 lib/board-view.client.js 生成物。', { tags: ['panel'], evidence: 'docs/design/memory-role-card-layout-002.md' }),
		entryOf('M-00000005', 'decision', '记忆检索先上 BM25 词面索引，不上向量层。', { tags: ['memory', 'retrieval'], evidence: 'docs/design/role-memory-retrieval-and-learning-002.md#二' }),
		entryOf('M-00000006', 'pitfall', '停用名单必须按会话隔离，不能写成工作区全局扁平名单。', { tags: ['member-flags'], evidence: 'lib/member-flags.js#L20' }),
		entryOf('M-00000007', 'workflow', '成员派活复用前先读原生名册 list_agents，不要自建影子名册。', { tags: ['member'], evidence: 'lib/member-engine.js#L190' }),
		entryOf('M-00000008', 'fact', '团队工具面收敛到 13 个，human_words 用 action=record/list 合并。', { tags: ['tools'], evidence: 'README.md#工具索引' }),
		entryOf('M-00000009', 'convention', '角色记忆按角色落盘在 .dsh/team-ops/memory/roles/<role>.md。', { tags: ['memory'], evidence: 'lib/memory-store.js#L55' }),
		entryOf('M-00000010', 'pitfall', '记忆行正文允许含 · 分隔符，解析器按前 8 段固定 + 其余为 text。', { tags: ['memory', 'parser'], evidence: 'lib/memory-store.js#L203' }),
		entryOf('M-00000011', 'decision', '看板 complete 后异步跑学习 pass，失败只告警不挡收口。', { tags: ['learning'], evidence: 'docs/design/role-memory-retrieval-and-learning-002.md#四' }),
		entryOf('M-00000012', 'workflow', '复核记录第一行只写标题，不写任务编号与协作坐标。', { tags: ['review'], evidence: 'docs/team/reviews#L1' }),
		entryOf('M-00000013', 'fact', 'package.json 版本号 0.29.0，engines 要求 node ^22.19.0。', { tags: ['release'], evidence: 'package.json#L3' }),
		entryOf('M-00000014', 'convention', '提交前跑 npm run docs，生成块漂移要 docs:write 再检查。', { tags: ['docs'], evidence: 'scripts/docs.mjs' }),
		entryOf('M-00000015', 'pitfall', 'inject 的预算装包整条取舍，放不下就跳过，不截半句。', { tags: ['inject'], evidence: 'lib/memory-tool.js#L552' }),
		entryOf('M-00000016', 'fact', 'golden set 用 fixture，不依赖真实用户数据。', { tags: ['test'], evidence: 'tests/memory-index.test.mjs' }),
		// 「共享词但主题不同」的干扰条：都含部署 / 测试 / 发布 / 回滚，正确答案不能只靠查询词直接出现在正文里。
		entryOf('M-00000017', 'fact', '发布流程：部署前先写发布说明，部署后观察十分钟。', { tags: ['release'], evidence: 'docs/design/upgrade-doctor-001.md#五' }),
		entryOf('M-00000018', 'pitfall', '回滚流程：部署出问题先回滚数据库，再写复盘记录。', { tags: ['rollback'], evidence: 'docs/design/rollback.md#L2' }),
		entryOf('M-00000019', 'fact', '测试报告：每次部署都附上测试覆盖率截图。', { tags: ['qa'], evidence: 'docs/qa/coverage.md#L7' }),
	]
}

/** ≥10 条「任务文本 → 期望条目 id」；不依赖真实用户数据。 */
const GOLDEN = [
	{ query: '先跑定向用例再跑全量', id: 'M-00000001' },
	{ query: '验收记录 命令输出取证', id: 'M-00000002' },
	{ query: '测试夹具 临时工作区', id: 'M-00000003' },
	{ query: '面板生成物不要手改', id: 'M-00000004' },
	{ query: 'BM25 词面索引 向量层', id: 'M-00000005' },
	{ query: '停用名单 会话隔离', id: 'M-00000006' },
	{ query: '派活复用 原生名册', id: 'M-00000007' },
	{ query: 'human_words action 合并', id: 'M-00000008' },
	{ query: '角色记忆落盘 哪个目录', id: 'M-00000009' },
	{ query: '记忆行正文 分隔符 解析', id: 'M-00000010' },
	{ query: '看板 complete 学习 pass 收口', id: 'M-00000011' },
	{ query: '复核记录 第一行 标题', id: 'M-00000012' },
	{ query: 'package.json 版本号 engines', id: 'M-00000013' },
	{ query: 'docs 生成块漂移', id: 'M-00000014' },
	{ query: 'inject 预算 整条取舍', id: 'M-00000015' },
	// 干扰条自己的任务文本：正确答案靠主题词区分，而不是查询词只出现在一条里。
	{ query: '发布说明 部署后观察十分钟', id: 'M-00000017' },
	{ query: '部署出问题 回滚数据库 复盘记录', id: 'M-00000018' },
	{ query: '部署 测试覆盖率截图', id: 'M-00000019' },
]

test('golden set：≥10 条任务文本的 Recall@5 ≥ 0.8', () => {
	const entries = goldenEntries()
	const index = buildIndex(entries)
	const missed = []
	for (const row of GOLDEN) {
		const top5 = searchOf(index, entries, row.query, { limit: 5 }).map((item) => item.id)
		if (!top5.includes(row.id)) missed.push({ ...row, top5 })
	}
	const recall = (GOLDEN.length - missed.length) / GOLDEN.length
	assert.ok(GOLDEN.length >= 10, 'golden set 至少 10 条')
	assert.ok(recall >= 0.8, `Recall@5 = ${recall.toFixed(3)} < 0.8；未命中：${JSON.stringify(missed)}`)
})

test('IDF：稀有词条目排在共享高频词条目之前（去掉 idf 的变异会被咬住）', () => {
	// 5 条共享「部署」的普通条目 + 1 条只含稀有词「回滚」的条目；查询同时含两个词。
	const commonIds = ['M-00000101', 'M-00000102', 'M-00000103', 'M-00000104', 'M-00000105']
	const entries = commonIds.map((id) => entryOf(id, 'fact', '部署 部署'))
	const rare = entryOf('M-00000200', 'fact', '验收')
	entries.push(rare)
	const index = buildIndex(entries)
	const ranked = searchOf(index, entries, '验收 部署', { limit: 10 })
	assert.equal(ranked[0].id, 'M-00000200', '稀有词的 idf 更高，应排第一：' + JSON.stringify(ranked.slice(0, 3)))
	// 变异自证：把 idf 固定为 1（相当于去掉 idf）后，共享高频词的条目反而排前 ——
	// 所以上一条断言咬的就是 idf，而不是别的因素。
	const tokens = tokenizeOf('验收 部署')
	const scoreWithoutIdf = (doc) => {
		let total = 0
		for (const token of tokens) {
			const tf = doc.tf.get(token) ?? 0
			if (tf <= 0) continue
			total += (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + (BM25_B * doc.len) / index.avgdl))
		}
		return total
	}
	const bestWithoutIdf = index.docs
		.map((doc) => ({ id: doc.id, score: scoreWithoutIdf(doc) }))
		.sort((left, right) => right.score - left.score || (left.id < right.id ? -1 : 1))[0]
	assert.notEqual(bestWithoutIdf.id, 'M-00000200', '去掉 idf 后第一名会换人（这正是变异应该被咬住的地方）：' + JSON.stringify(bestWithoutIdf))
})

// ── 七、角色记忆摘要：按任务文本装配（检索层 2 的最小装配） ──────────────────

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

/** 造一个工作区 + 该角色的记忆文件（用生产格式化写，不手抄 9 段）。 */
function briefEnv(roleEntries) {
	const workspace = mkdtempSync(join(tmpdir(), 'team-ops-brief-'))
	const path = memoryFilePath(memoryRootsOf(workspace), 'role', 'qa')
	mkdirSync(dirname(path), { recursive: true })
	writeFileSync(path, serializeMemory(roleEntries.map((entry) => validateMemoryEntry(entry))))
	return { workspace, path, ctx: { fs: makeFs() }, exec: { workspace } }
}

function linesOf(text) {
	return String(text).split('\n').filter((line) => line.startsWith('- ['))
}

test('brief 行格式：`- [kind标签] 文本（M-xxxxxxxx；evidence）`，证据过长截到 ≤80 + …', () => {
	assert.equal(memoryBriefLineOf(entryOf('M-12345678', 'pitfall', '先跑定向用例')), '- [坑] 先跑定向用例（M-12345678；docs/a.md#L1）')
	assert.equal(memoryBriefLineOf({ kind: 'fact', text: '   ' }), '', '空正文不出行')
	const longEvidence = 'docs/design/some-really-long-design-document-name-with-many-segments.md#L123-L456'
	const line = memoryBriefLineOf(entryOf('M-12345678', 'fact', '证据很长', { evidence: longEvidence }))
	const pointer = line.slice(line.indexOf('（') + 1, -1)
	const evidencePart = pointer.split('；')[1]
	assert.equal(evidencePart.length, 81, '证据截到 80 字符 + …（实际 ' + evidencePart.length + '）')
	assert.ok(evidencePart.endsWith('…'), '截断有 …：' + evidencePart)
	assert.ok(longEvidence.startsWith(evidencePart.slice(0, 80)), '保留证据前 80 字符')
})

test('roleMemoryBriefOf：按任务文本只注入相关条目（不同任务 → 不同条目）', async () => {
	const env = briefEnv([
		entryOf('M-00000001', 'pitfall', '部署前必须跑完整测试再上线。'),
		entryOf('M-00000002', 'workflow', '写验收记录前先取证并记录命令输出。'),
		entryOf('M-00000003', 'fact', '无关的事实：面板配色用暖色。'),
	])
	try {
		const deploy = await roleMemoryBriefOf(env.ctx, env.exec, 'qa', { query: '部署前跑完整测试' })
		assert.match(deploy.text, /【角色记忆 · qa】/)
		assert.match(deploy.text, /- \[坑\] 部署前必须跑完整测试再上线。（M-00000001；docs\/a\.md#L1）/)
		assert.ok(!deploy.text.includes('验收记录'), '无关条目不许混入：\n' + deploy.text)
		assert.deepEqual(Object.keys(deploy).sort(), ['count', 'error', 'ids', 'path', 'text', 'total', 'truncated'], '回执 = HD-055 六键 + 新增 ids')

		const acceptance = await roleMemoryBriefOf(env.ctx, env.exec, 'qa', { query: '验收记录 命令输出取证' })
		assert.match(acceptance.text, /- \[流程\] 写验收记录前先取证并记录命令输出。（M-00000002；docs\/a\.md#L1）/)
		assert.ok(!acceptance.text.includes('部署前必须'), '换任务文本换条目：\n' + acceptance.text)

		// 同一输入两次装配逐字节一致（确定性）。
		assert.equal((await roleMemoryBriefOf(env.ctx, env.exec, 'qa', { query: '验收记录 命令输出取证' })).text, acceptance.text)
	} finally {
		rmSync(env.workspace, { recursive: true, force: true })
	}
})

test('roleMemoryBriefOf：无查询 / 查询零命中回退文件顺序（兼容旧行为）', async () => {
	const env = briefEnv([
		entryOf('M-00000001', 'pitfall', '第一条记忆。'),
		entryOf('M-00000002', 'fact', '第二条记忆。'),
		entryOf('M-00000003', 'convention', '第三条记忆。'),
	])
	try {
		const noQuery = await roleMemoryBriefOf(env.ctx, env.exec, 'qa')
		assert.equal(linesOf(noQuery.text).length, 3, '无查询注入全部 active：\n' + noQuery.text)
		assert.ok(noQuery.text.indexOf('第一条记忆') < noQuery.text.indexOf('第二条记忆'), '回退文件顺序：\n' + noQuery.text)
		const noHit = await roleMemoryBriefOf(env.ctx, env.exec, 'qa', { query: '量子纠缠拓扑绝缘体' })
		assert.ok(noHit.text.includes('第一条记忆') && noHit.text.includes('第三条记忆'), '零命中回退文件顺序：\n' + noHit.text)
	} finally {
		rmSync(env.workspace, { recursive: true, force: true })
	}
})

test('roleMemoryBriefOf：同 supersedes 链只留活跃（被点名的旧条目不进摘要）', async () => {
	const env = briefEnv([
		entryOf('M-00000001', 'fact', '旧结论：回滚脚本只需一人看。'),
		entryOf('M-00000002', 'fact', '新结论：回滚脚本必须双人复核。', { supersedes: ['M-00000001'] }),
	])
	try {
		const brief = await roleMemoryBriefOf(env.ctx, env.exec, 'qa', { query: '回滚脚本' })
		assert.ok(brief.text.includes('新结论'), '活跃条目要注入：\n' + brief.text)
		assert.ok(!brief.text.includes('旧结论'), '被取代的旧条目不注入：\n' + brief.text)
	} finally {
		rmSync(env.workspace, { recursive: true, force: true })
	}
})

test('roleMemoryBriefOf：同 kind 最多一半条目（检索路径，缺省 20 条 ⇒ 同 kind 最多 10）', async () => {
	const env = briefEnv(Array.from({ length: 12 }, (unused, index) => entryOf(`M-${String(index + 1).padStart(8, '0')}`, 'fact', `验收条目 ${index}。`)))
	try {
		const brief = await roleMemoryBriefOf(env.ctx, env.exec, 'qa', { query: '验收' })
		const lines = linesOf(brief.text)
		assert.equal(lines.length, 10, '同 kind 最多占一半（20/2）：' + lines.length + '\n' + brief.text)
		assert.ok(brief.text.includes('摘要已截断') === false, '不是预算截断，是多样性上限')
	} finally {
		rmSync(env.workspace, { recursive: true, force: true })
	}
})

test('roleMemoryBriefOf：MMR λ=0.7 让不重复的条目先入选（相似条目排在后面）', () => {
	assert.equal(ROLE_MEMORY_BRIEF_MMR_LAMBDA, 0.7)
	// A 与 B 正文几乎一样（都与查询强相关），C 也相关但用词不同：MMR 先取 A，再从 B/C 里挑相似度更低的 C。
	const entries = [
		entryOf('M-00000001', 'pitfall', '检索层 BM25 词面打分 的 结论。'),
		entryOf('M-00000002', 'decision', '检索层 BM25 词面打分 的 结论。'),
		entryOf('M-00000003', 'convention', '检索层 BM25 词面打分 复核 召回 读数 要重跑。'),
	]
	const picked = selectBriefEntriesOf(entries, '检索层 BM25 词面打分')
	assert.equal(picked.ranked, true)
	assert.equal(picked.entries[0].id, 'M-00000001', 'MMR 第一轮取最高相关：' + picked.entries.map((entry) => entry.id).join(','))
	assert.equal(picked.entries[1].id, 'M-00000003', '第二轮避开与已选高相似的 B：' + picked.entries.map((entry) => entry.id).join(','))
})

test('roleMemoryBriefOf：ids 是实际注入条目的 id（按文本顺序；截断后只含留下的）', async () => {
	const env = briefEnv([
		entryOf('M-00000001', 'pitfall', '部署前必须跑完整测试再上线。'),
		entryOf('M-00000002', 'workflow', '部署前要备份数据库并记录命令。'),
		entryOf('M-00000003', 'fact', '无关的事实：面板配色用暖色。'),
	])
	try {
		const brief = await roleMemoryBriefOf(env.ctx, env.exec, 'qa', { query: '部署前 测试 备份' })
		const textIds = [...brief.text.matchAll(/（(M-[0-9a-f]{8})[；）]/g)].map((match) => match[1])
		assert.ok(textIds.length >= 2, '两条相关摘要都注入：\n' + brief.text)
		assert.deepEqual(brief.ids, textIds, 'ids 与文本顺序一致')
		assert.ok(!brief.ids.includes('M-00000003'), '无关条目不在 ids 里')
		// 预算截断后 ids 只含真正留下的那几条（与文本对得上）。
		const truncated = await roleMemoryBriefOf(env.ctx, env.exec, 'qa', { query: '部署前 测试 备份', budgetChars: 50 })
		const keptIds = [...truncated.text.matchAll(/（(M-[0-9a-f]{8})[；）]/g)].map((match) => match[1])
		assert.deepEqual(truncated.ids, keptIds)
		assert.ok(truncated.ids.length < brief.ids.length, '预算紧 ⇒ 注入更少：' + JSON.stringify({ full: brief.ids, truncated: truncated.ids }))
	} finally {
		rmSync(env.workspace, { recursive: true, force: true })
	}
})

// ── 八、装配反馈：注入的 ids 记进 usage 的 assembly 流 ──────────────────────

test('recordMemoryAssemblyOf：账本存在才追加 assembly（字段齐全、与其它流分流）', async () => {
	const workspace = mkdtempSync(join(tmpdir(), 'team-ops-assembly-'))
	const usagePath = join(workspace, '.ops', 'memory', 'usage.json')
	const ctx = { fs: makeFs(), logger: { warn() {} } }
	const exec = { workspace }
	const brief = { ids: ['M-00000001', 'M-00000002'] }
	try {
		// ① 账本不存在 ⇒ 不创建、不算失败（与 recall 的读路径同口径）。
		assert.equal(await recordMemoryAssemblyOf(ctx, exec, 'qa', '派活文本', brief), null)
		assert.equal(existsSync(usagePath), false, '账本不存在就不创建')
		// ② 账本存在 ⇒ 追加一条 assembly，字段与 ids 对得上。
		mkdirSync(dirname(usagePath), { recursive: true })
		writeFileSync(usagePath, JSON.stringify({ version: 1, seq: 0, events: [], retrievals: [], feedback: [], assembly: [] }, null, 2) + '\n')
		assert.equal(await recordMemoryAssemblyOf(ctx, exec, 'qa', '派活文本', brief), null)
		const read = await readUsageLedger(ctx, usagePath, exec)
		assert.equal(read.assembly.length, 1, JSON.stringify(read.assembly))
		const event = read.assembly[0]
		assert.equal(event.action, 'assembly')
		assert.equal(event.scope, 'role')
		assert.equal(event.role, 'qa')
		assert.deepEqual(event.ids, ['M-00000001', 'M-00000002'])
		assert.equal(event.queryHash, usageQueryHash('派活文本'))
		assert.deepEqual([read.events.length, read.retrievals.length, read.feedback.length], [0, 0, 0], '装配事件不进其它流')
		// ③ 空 ids 不写。
		assert.equal(await recordMemoryAssemblyOf(ctx, exec, 'qa', '派活文本', { ids: [] }), null)
		assert.equal((await readUsageLedger(ctx, usagePath, exec)).assembly.length, 1)
	} finally {
		rmSync(workspace, { recursive: true, force: true })
	}
})

test('recordMemoryAssemblyOf：写失败只回 warning 文本（不抛、不挡建人）', async () => {
	const workspace = mkdtempSync(join(tmpdir(), 'team-ops-assembly-fail-'))
	const usagePath = join(workspace, '.ops', 'memory', 'usage.json')
	mkdirSync(dirname(usagePath), { recursive: true })
	writeFileSync(usagePath, JSON.stringify({ version: 1, seq: 0, events: [], retrievals: [], feedback: [], assembly: [] }, null, 2) + '\n')
	const base = makeFs()
	const ctx = {
		logger: { warn() {} },
		fs: {
			...base,
			async writeText(target, data) {
				const path = typeof target === 'string' ? target : target?.path
				if (String(path).includes('usage.json')) {
					const error = new Error('磁盘只读')
					error.code = 'EROFS'
					throw error
				}
				return base.writeText(target, data)
			},
		},
	}
	try {
		const warning = await recordMemoryAssemblyOf(ctx, { workspace }, 'qa', '派活文本', { ids: ['M-00000001'] })
		assert.match(String(warning), /装配反馈没记上/, '失败给可读 warning：' + warning)
		assert.equal((await readUsageLedger({ fs: base }, usagePath, { workspace })).assembly.length, 0, '失败不落账')
	} finally {
		rmSync(workspace, { recursive: true, force: true })
	}
})

test('usage assembly 流：坏记录只 warning 忽略；删记忆时 assembly 里的 id 一并摘掉', async () => {
	const workspace = mkdtempSync(join(tmpdir(), 'team-ops-assembly-read-'))
	const usagePath = join(workspace, '.ops', 'memory', 'usage.json')
	const ctx = { fs: makeFs(), logger: { warn() {} } }
	const exec = { workspace }
	try {
		mkdirSync(dirname(usagePath), { recursive: true })
		writeFileSync(usagePath, JSON.stringify({
			version: 1,
			seq: 1,
			events: [],
			retrievals: [],
			feedback: [],
			assembly: [
				{ at: '2026-12-01T00:00:00.000Z', action: 'assembly', scope: 'role', role: 'qa', queryHash: 'h', ids: ['M-00000001', 'M-00000002'] },
				{ action: 'assembly', ids: '不是数组' },
			],
		}, null, 2) + '\n')
		const read = await readUsageLedger(ctx, usagePath, exec)
		assert.equal(read.kind, 'present')
		assert.equal(read.assembly.length, 1, '形状不对的装配记录被忽略')
		assert.ok(read.warnings.some((warning) => /装配记录/.test(warning.reason)), JSON.stringify(read.warnings))
		const removed = await removeUsageIds(ctx, usagePath, ['M-00000001'], { exec })
		assert.equal(removed.changed, true)
		const after = await readUsageLedger(ctx, usagePath, exec)
		assert.deepEqual(after.assembly[0].ids, ['M-00000002'], '删掉的 id 也从装配事件里摘掉')
	} finally {
		rmSync(workspace, { recursive: true, force: true })
	}
})

test('roleMemoryBriefOf：MMR 同分 / 近似时 pitfall、decision 优先（kind 加成），同 kind 上限保留', () => {
	// 两条正文只差一个末字（单字词不参与打分）⇒ BM25 同分；不加 kind 加成时按 id 升序会先取 fact。
	const entries = [
		entryOf('M-00000001', 'fact', '检索层 验收 用例 甲类'),
		entryOf('M-00000002', 'pitfall', '检索层 验收 用例 乙项'),
	]
	const picked = selectBriefEntriesOf(entries, '检索层 验收 用例')
	assert.equal(picked.ranked, true)
	assert.deepEqual(picked.entries.map((entry) => entry.id), ['M-00000002', 'M-00000001'], 'pitfall 优先（不是 id 小的 fact 先）：' + JSON.stringify(picked.entries.map((entry) => entry.id)))
	// 同 kind 最多一半的规则仍在（12 条 fact 只留 10）。
	const many = Array.from({ length: 12 }, (unused, index) => entryOf(`M-${String(index + 1).padStart(8, '0')}`, 'fact', `验收条目${index}号`))
	assert.equal(selectBriefEntriesOf(many, '验收').entries.length, 10, '同 kind 最多占一半（20/2）')
})

test('roleMemoryBriefOf：近重复（字符 bigram Dice ≥0.9）只留分数最高的一条，ids 与文本同步', async () => {
	const env = briefEnv([
		// A 比 B 多一个末字 ⇒ BM25 长度归一后 B 分更高；两条 Dice ≥0.9 视为近重复。
		entryOf('M-00000001', 'pitfall', '部署前必须跑完整测试再上线。甲'),
		entryOf('M-00000002', 'pitfall', '部署前必须跑完整测试再上线。'),
	])
	try {
		const brief = await roleMemoryBriefOf(env.ctx, env.exec, 'qa', { query: '部署前跑完整测试' })
		assert.ok(brief.text.includes('部署前必须跑完整测试再上线。'), '保留高分那条：\n' + brief.text)
		assert.ok(!brief.text.includes('甲'), '低分近重复不进 brief：\n' + brief.text)
		assert.deepEqual(brief.ids, ['M-00000002'], 'ids 同步只留高分那条')
		assert.equal(memoryBriefLineOf({ id: 'M-00000002', kind: 'pitfall', text: '部署前必须跑完整测试再上线。', evidence: 'docs/a.md#L1' }).includes('M-00000002'), true)
	} finally {
		rmSync(env.workspace, { recursive: true, force: true })
	}
})

test('roleMemoryBriefOf：预算内截断并标「摘要已截断…」指路句', async () => {
	const env = briefEnv(Array.from({ length: 6 }, (unused, index) => entryOf(`M-${String(index + 1).padStart(8, '0')}`, 'fact', `长条目${index}：` + 'x'.repeat(120))))
	try {
		const brief = await roleMemoryBriefOf(env.ctx, env.exec, 'qa', { budgetChars: 300 })
		assert.ok(brief.text.length <= 300, '不超过预算：' + brief.text.length)
		assert.ok(brief.text.includes('摘要已截断'), '标截断：\n' + brief.text)
		assert.ok(brief.text.includes('team_memory recall scope=role'), '截断给指路句')
		assert.ok(brief.count < brief.total)
	} finally {
		rmSync(env.workspace, { recursive: true, force: true })
	}
})

test('roleMemoryBriefOf：空/缺/读坏不注入、不抛（交给调用方 warnings）', async () => {
	const workspace = mkdtempSync(join(tmpdir(), 'team-ops-brief-empty-'))
	try {
		const ctx = { fs: makeFs() }
		const exec = { workspace }
		const missing = await roleMemoryBriefOf(ctx, exec, 'qa')
		assert.equal(missing.text, '')
		assert.equal(missing.error, null, '文件不在不是错误')
		mkdirSync(join(workspace, '.dsh', 'team-ops', 'memory', 'roles'), { recursive: true })
		writeFileSync(join(workspace, '.dsh', 'team-ops', 'memory', 'roles', 'qa.md'), '# 角色记忆\n\n- 这不是一行合法记忆\n')
		const broken = await roleMemoryBriefOf(ctx, exec, 'qa')
		assert.equal(broken.text, '')
		assert.match(broken.error, /读不懂/, '读坏给 error（调用方写 warnings）')
	} finally {
		rmSync(workspace, { recursive: true, force: true })
	}
})
