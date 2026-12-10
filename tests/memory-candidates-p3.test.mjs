/**
 * 记忆 v2 S3：五类自动提取 + 评分过滤 + 无待复核（HD-051）。
 *
 * 口径原文 `docs/design/memory-active-only-001.md` §四/§五：
 *   · 源 = 检查点 summary/facts/decisions + artifacts 里 ≤2 份 docs（不读原始会话日志）；
 *   · 可选宿主 LLM（1 次/触发、坏 JSON/超时/无服务 ⇒ 规则版降级）；
 *   · 过 `activeScoreOf` ≥60 + 可靠性门槛直落 active；不过不落盘；无 pending/review/retire；
 *   · 同桶 ≤perKindCap（缺省 5）按 score/at/id 永久淘汰。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { recordCheckpointActive } from '../lib/memory-candidates.js'
import { memoryFilePath, memoryRootsOf, parseMemoryLine, readMemoryFile } from '../lib/memory-store.js'

const NOW = Date.parse('2026-12-10T00:00:00.000Z')
const CHECKPOINT = 'docs/team/checkpoints/task-36--abc12345.md'

async function harness() {
	const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-s3-'))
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
	}
	return { dir, ctx }
}

async function entriesOf(dir, scope = 'project', role = '') {
	const roots = memoryRootsOf(dir, { dshHome: join(dir, 'dsh-home') })
	const file = await readMemoryFile({ fs: ctxOf(dir).fs }, memoryFilePath(roots, scope, role), {})
	return file.entries
}

function ctxOf(dir) {
	return {
		fs: {
			resolve: async (path) => ({ path }),
			processPath: (target) => target.path,
			stat: (target) => stat(target.path),
			readText: (target) => readFile(target.path, 'utf8'),
			writeText: (target, text) => writeFile(target.path, text, 'utf8'),
		},
		get: () => undefined,
	}
}

/** 一个只回固定 JSON 的宿主 LLM 桩（不重试：只允许一次 prepareCall）。 */
function llmStubOf(payload, options = {}) {
	const calls = []
	return {
		calls,
		service: {
			async prepareCall(config) {
				calls.push(config)
				if (options.throwOnCall === true) throw Object.assign(new Error('模型超时'), { name: 'TimeoutError' })
				return {
					config,
					async *stream() {
						yield { type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload) }
						yield { type: 'finish', reason: { kind: 'stop' } }
					},
				}
			},
		},
	}
}

/** 假 dsh-llm 模块（只用到 createUserMessage / BlockAssembler 两个形状）。 */
function fakeLlmModule() {
	return {
		createUserMessage: (input) => ({ role: 'user', ...input }),
		BlockAssembler: class {
			constructor() {
				this.chunks = []
			}
			push(chunk) {
				if (chunk !== null && typeof chunk === 'object' && chunk.type === 'text') this.chunks.push(chunk)
			}
			blocks() {
				return this.chunks
			}
		},
	}
}

function inputOf(patch = {}) {
	return {
		task: 'task-36',
		summary: '先复核再收口：先跑定向测试再写检查点（步骤流程）',
		facts: ['必须用 npm test 验收，否则会漏回归'],
		decisions: ['所有度量统计一律走 memory-score 的 activeScoreOf'],
		artifacts: [],
		role: 'project',
		checkpointPath: CHECKPOINT,
		trigger: 'checkpoint',
		...patch,
	}
}

function optionsOf(extra = {}) {
	return { now: NOW, exec: {}, dshHome: extra.dshHome, ...extra }
}

test('规则版（无 LLM）：summary/facts/decisions → 五类映射；直落 active、无候选文件、审计记 no-llm', async () => {
	const h = await harness()
	try {
		const result = await recordCheckpointActive(h.ctx, h.dir, inputOf(), optionsOf({ dshHome: join(h.dir, 'dsh-home') }))
		assert.equal(result.ok, true, JSON.stringify(result))
		assert.equal(result.degraded, 'no-llm')
		assert.equal(result.written.length, 3, JSON.stringify(result))
		const kinds = result.written.map((item) => item.kind).sort()
		assert.deepEqual(kinds, ['convention', 'pitfall', 'workflow'], '规则映射：步骤→workflow / 必须否则→pitfall / 一律→convention')
		// 直落 active：主文件里 3 行，v2 9 段（无 status/reviewed 列）。
		const roots = memoryRootsOf(h.dir, { dshHome: join(h.dir, 'dsh-home') })
		const text = await readFile(memoryFilePath(roots, 'project'), 'utf8')
		const lines = text.split('\n').filter((line) => line.startsWith('- '))
		assert.equal(lines.length, 3)
		for (const line of lines) assert.equal(parseMemoryLine(line).ok, true)
		// 无候选队列 / 回收站 / 归档目录；审计在 .ops/memory/extract.json 且不带正文。
		for (const name of ['candidates.json', 'ingest.json', 'triage.json']) assert.equal(existsSync(join(h.dir, '.ops', 'memory', name)), false)
		assert.equal(existsSync(join(h.dir, '.ops', 'memory', 'trash')), false)
		assert.equal(existsSync(join(h.dir, '.ops', 'memory', 'archive')), false)
		const audit = JSON.parse(await readFile(join(h.dir, '.ops', 'memory', 'extract.json'), 'utf8'))
		assert.equal(audit.runs.length, 1)
		assert.equal(audit.runs[0].degraded, 'no-llm')
		assert.equal(audit.runs[0].written.length, 3)
		assert.equal(JSON.stringify(audit).includes('所有度量统计'), false, '审计不存条目正文')
	} finally {
		await rm(h.dir, { recursive: true, force: true })
	}
})

test('LLM 五类：一次调用产 fact/decision/pitfall/convention/workflow 各 1 条，全部 active', async () => {
	const h = await harness()
	try {
		const items = [
			{ kind: 'fact', text: '记忆文件是 .dsh/team-ops/memory 下的 Markdown（v2 只有 active）。', confidence: 'high', tags: ['memory', 'v2'], role: 'project', evidence: 'npm test' },
			{ kind: 'decision', text: 'v2 起删除即永久删除，不写回收站/归档。', confidence: 'high', tags: ['memory'], role: 'project', evidence: 'HD-051' },
			{ kind: 'pitfall', text: '给读动作加派生账时新建 .ops 会被「读路径不迁移」用例当场咬住。', confidence: 'medium', tags: ['memory'], role: 'project', evidence: 'npm test' },
			{ kind: 'convention', text: '自动提取只写 active，低分不落盘也不排队。', confidence: 'high', tags: ['memory'], role: 'project', evidence: 'docs/design/memory-active-only-001.md#五' },
			{ kind: 'workflow', text: '先跑定向测试，再写检查点，最后收口。', confidence: 'medium', tags: ['workflow'], role: 'project', evidence: 'npm test' },
		]
		const stub = llmStubOf({ items })
		const ctx = { ...h.ctx, get: (name) => (name === 'llm' ? stub.service : undefined) }
		const result = await recordCheckpointActive(ctx, h.dir, inputOf(), optionsOf({ dshHome: join(h.dir, 'dsh-home'), route: { provider: 'p', model: 'm' }, importLlm: async () => fakeLlmModule() }))
		assert.equal(result.ok, true, JSON.stringify(result))
		assert.equal(result.degraded, null)
		assert.equal(result.written.length, 5, JSON.stringify(result))
		assert.deepEqual(result.written.map((item) => item.kind).sort(), ['convention', 'decision', 'fact', 'pitfall', 'workflow'])
		assert.equal(stub.calls.length, 1, '一次触发只调一次模型（不重试）')
		assert.equal(stub.calls[0].maxTokens, 1200)
		// 审计：calls 记录（24h 预算）+ 不带正文。
		const audit = JSON.parse(await readFile(join(h.dir, '.ops', 'memory', 'extract.json'), 'utf8'))
		assert.equal(audit.calls.length, 1)
		assert.ok(audit.calls[0].bytes <= 12288)
		assert.equal(JSON.stringify(audit).includes('先跑定向测试'), false)
	} finally {
		await rm(h.dir, { recursive: true, force: true })
	}
})

test('低分/弱证据不过门槛：不落盘，skipped 给可读原因（不建候选/不建文件）', async () => {
	const h = await harness()
	try {
		const items = [
			// docs 路径不是命令/锚点/HD：auto 提取必须有强证据 ⇒ 拒。
			{ kind: 'fact', text: '这条只有 docs 路径证据，auto 不该落盘。', confidence: 'high', tags: [], role: 'project', evidence: 'docs/design/x.md' },
			// confidence=low 且非人工 ⇒ 拒。
			{ kind: 'fact', text: '这条置信度是 low，自动提取不该落盘。', confidence: 'low', tags: [], role: 'project', evidence: 'npm test' },
		]
		const stub = llmStubOf({ items })
		const ctx = { ...h.ctx, get: (name) => (name === 'llm' ? stub.service : undefined) }
		const result = await recordCheckpointActive(ctx, h.dir, inputOf({ facts: [], decisions: [], summary: '' }), optionsOf({ dshHome: join(h.dir, 'dsh-home'), route: { provider: 'p', model: 'm' }, importLlm: async () => fakeLlmModule() }))
		assert.equal(result.ok, true)
		assert.equal(result.written.length, 0, JSON.stringify(result))
		assert.ok(result.skipped.length >= 2)
		assert.ok(result.skipped.some((item) => /auto 提取必须有命令/.test(item.reason)), JSON.stringify(result.skipped))
		assert.ok(result.skipped.some((item) => /confidence=low/.test(item.reason)), JSON.stringify(result.skipped))
		// 不落盘 ⇒ 不建主文件。
		const roots = memoryRootsOf(h.dir, { dshHome: join(h.dir, 'dsh-home') })
		assert.equal(existsSync(memoryFilePath(roots, 'project')), false)
	} finally {
		await rm(h.dir, { recursive: true, force: true })
	}
})

test('LLM 坏 JSON / 超时：整批降级到规则版，检查点侧不受影响（本函数不抛）', async () => {
	const h = await harness()
	try {
		const bad = llmStubOf('这不是 JSON')
		const ctxBad = { ...h.ctx, get: (name) => (name === 'llm' ? bad.service : undefined) }
		const degraded = await recordCheckpointActive(ctxBad, h.dir, inputOf(), optionsOf({ dshHome: join(h.dir, 'dsh-home'), route: { provider: 'p', model: 'm' }, importLlm: async () => fakeLlmModule() }))
		assert.equal(degraded.ok, true)
		assert.equal(degraded.degraded, 'bad-json')
		assert.ok(degraded.written.length >= 1, '规则版兜底：' + JSON.stringify(degraded))
		// 超时：不抛、降级。
		const h2 = await harness()
		try {
			const timeout = llmStubOf('{}', { throwOnCall: true })
			const ctxTimeout = { ...h2.ctx, get: (name) => (name === 'llm' ? timeout.service : undefined) }
			const timedOut = await recordCheckpointActive(ctxTimeout, h2.dir, inputOf(), optionsOf({ dshHome: join(h2.dir, 'dsh-home'), route: { provider: 'p', model: 'm' }, importLlm: async () => fakeLlmModule() }))
			assert.equal(timedOut.ok, true)
			assert.equal(timedOut.degraded, 'timeout', JSON.stringify(timedOut))
		} finally {
			await rm(h2.dir, { recursive: true, force: true })
		}
	} finally {
		await rm(h.dir, { recursive: true, force: true })
	}
})

test('LLM 单条非法：只丢坏项，其余照写（items ≤8；role 越界也丢）', async () => {
	const h = await harness()
	try {
		const items = [
			{ kind: 'fact', text: '合法条目：记忆 v2 只有 active，没有待复核。', confidence: 'high', tags: [], role: 'project', evidence: 'npm test' },
			{ kind: 'not-a-kind', text: '非法 kind 应该被丢掉，不进记忆。', confidence: 'high', tags: [], role: 'project', evidence: 'npm test' },
			{ kind: 'fact', text: '角色越界也应该被丢掉，不进记忆。', confidence: 'high', tags: [], role: 'ghost-role', evidence: 'npm test' },
		]
		const stub = llmStubOf({ items })
		const ctx = { ...h.ctx, get: (name) => (name === 'llm' ? stub.service : undefined) }
		const result = await recordCheckpointActive(ctx, h.dir, inputOf({ facts: [], decisions: [], summary: '' }), optionsOf({ dshHome: join(h.dir, 'dsh-home'), route: { provider: 'p', model: 'm' }, importLlm: async () => fakeLlmModule() }))
		assert.equal(result.written.length, 1, JSON.stringify(result))
		assert.ok(result.skipped.some((item) => /kind 非法/.test(item.reason)))
		assert.ok(result.skipped.some((item) => /role ghost-role/.test(item.reason)))
	} finally {
		await rm(h.dir, { recursive: true, force: true })
	}
})

test('同桶上限：perKindCap 由 config 覆盖，超额按 score/at/id 永久淘汰（回执 evicted）', async () => {
	const h = await harness()
	try {
		await mkdir(join(h.dir, '.ops', 'memory'), { recursive: true })
		await writeFile(join(h.dir, '.ops', 'memory', 'config.json'), JSON.stringify({ perKindCap: 2 }), 'utf8')
		const items = ['甲', '乙', '丙'].map((label, index) => ({
			kind: 'fact',
			text: `第 ${index + 1} 条同桶事实（${label}）：配置 perKindCap=2，超额要永久删除。`,
			confidence: 'high',
			tags: ['cap'],
			role: 'project',
			evidence: 'npm test',
		}))
		const stub = llmStubOf({ items })
		const ctx = { ...h.ctx, get: (name) => (name === 'llm' ? stub.service : undefined) }
		const result = await recordCheckpointActive(ctx, h.dir, inputOf({ facts: [], decisions: [], summary: '' }), optionsOf({ dshHome: join(h.dir, 'dsh-home'), route: { provider: 'p', model: 'm' }, importLlm: async () => fakeLlmModule() }))
		assert.equal(result.written.length, 3, JSON.stringify(result))
		assert.equal(result.evicted.length, 1, '该桶超过 2 条 ⇒ 淘汰 1 条：' + JSON.stringify(result))
		const roots = memoryRootsOf(h.dir, { dshHome: join(h.dir, 'dsh-home') })
		const entries = (await readMemoryFile(h.ctx, memoryFilePath(roots, 'project'), {})).entries
		assert.equal(entries.filter((entry) => entry.kind === 'fact').length, 2, '桶仍 ≤ 2')
		assert.ok(!entries.some((entry) => entry.id === result.evicted[0]), '被淘汰的 id 已从主文件消失')
		// 淘汰不留副本：无 trash/archive。
		assert.equal(existsSync(join(h.dir, '.ops', 'memory', 'trash')), false)
		assert.equal(existsSync(join(h.dir, '.ops', 'memory', 'archive')), false)
	} finally {
		await rm(h.dir, { recursive: true, force: true })
	}
})

test('24h 模型调用预算：用满 ⇒ 不再调 LLM，按规则版降级；审计记 budget', async () => {
	const h = await harness()
	try {
		await mkdir(join(h.dir, '.ops', 'memory'), { recursive: true })
		const calls = Array.from({ length: 60 }, (unused, index) => ({ at: new Date(NOW - index * 60_000).toISOString(), bytes: 100 }))
		await writeFile(join(h.dir, '.ops', 'memory', 'extract.json'), JSON.stringify({ version: 1, calls, runs: [] }), 'utf8')
		const stub = llmStubOf({ items: [] })
		const ctx = { ...h.ctx, get: (name) => (name === 'llm' ? stub.service : undefined) }
		const result = await recordCheckpointActive(ctx, h.dir, inputOf(), optionsOf({ dshHome: join(h.dir, 'dsh-home'), route: { provider: 'p', model: 'm' }, importLlm: async () => fakeLlmModule() }))
		assert.equal(result.degraded, 'budget')
		assert.equal(stub.calls.length, 0, '预算用满后不再调模型')
		assert.ok(result.written.length >= 1, '规则版照常提取')
		const audit = JSON.parse(await readFile(join(h.dir, '.ops', 'memory', 'extract.json'), 'utf8'))
		assert.equal(audit.runs[0].degraded, 'budget')
	} finally {
		await rm(h.dir, { recursive: true, force: true })
	}
})

test('引用文档摘录：artifacts 里 ≤2 份 docs、每份 ≤4KB，规则版产 fact/convention/workflow', async () => {
	const h = await harness()
	try {
		await mkdir(join(h.dir, 'docs', 'design'), { recursive: true })
		await writeFile(
			join(h.dir, 'docs', 'design', 'fixture.md'),
			['# 夹具', '', '接口行为：/memory/status 只给 active 条目。', '约定：一律先跑 npm test 再收口。', '步骤：先写检查点再提取记忆。'].join('\n'),
			'utf8',
		)
		const result = await recordCheckpointActive(h.ctx, h.dir, inputOf({ facts: [], decisions: [], summary: '', artifacts: ['docs/design/fixture.md', 'docs/design/fixture.md', 'README.md'] }), optionsOf({ dshHome: join(h.dir, 'dsh-home') }))
		assert.equal(result.ok, true)
		assert.ok(result.written.length >= 2, JSON.stringify(result))
		const kinds = result.written.map((item) => item.kind)
		assert.ok(kinds.includes('workflow') || kinds.includes('convention') || kinds.includes('fact'), JSON.stringify(kinds))
	} finally {
		await rm(h.dir, { recursive: true, force: true })
	}
})
