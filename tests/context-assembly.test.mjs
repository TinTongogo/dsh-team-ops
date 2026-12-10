#!/usr/bin/env node
/**
 * 上下文装配「项目记忆」段（设计 §三的第二段）的机检：
 *   · `projectMemoryBriefOf` 按任务文本检索项目记忆 top-K，行格式与角色段一致、evidence ≤80；
 *   · 独立标题 `【项目记忆】`、预算/截断指路句；
 *   · 与角色段去重（角色段优先：id + 近重复 Dice ≥0.9）；
 *   · 空 / 缺 / 读坏不注入、不抛（error 交给调用方 warning）；
 *   · 预算常量单源（角色 1200 / 项目 800）可复核。
 */
import './isolate.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
	CONTEXT_ASSEMBLY_BUDGET,
	CONTEXT_ASSEMBLY_MAX_ENTRIES,
	PROJECT_MEMORY_TITLE,
	PROJECT_MEMORY_TRUNCATED_NOTE,
	projectMemoryBriefOf,
} from '../lib/context-assembly.js'
import { memoryFilePath, memoryRootsOf, serializeMemory, validateMemoryEntry } from '../lib/memory-store.js'
import { memoryBriefLineOf } from '../lib/role-memory-brief.js'

const AT = '2026-12-01T00:00:00.000Z'

/** 一条合规记忆（id 由用例给；其余给可通过 `validateMemoryEntry` 的缺省）。 */
function entryOf(id, kind, text, extra = {}) {
	return {
		id,
		kind,
		at: AT,
		confidence: 'high',
		tags: [],
		evidence: 'docs/a.md#L1',
		source: 'lead',
		status: 'active',
		supersedes: [],
		text,
		...extra,
	}
}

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

/** 造一个工作区 + 项目 / 角色记忆文件（用生产格式化写，不手抄 9 段）。 */
function envOf(fixtures = {}) {
	const workspace = mkdtempSync(join(tmpdir(), 'team-ops-context-'))
	const roots = memoryRootsOf(workspace)
	const write = (path, entries) => {
		mkdirSync(dirname(path), { recursive: true })
		writeFileSync(path, serializeMemory(entries.map((entry) => validateMemoryEntry(entry))))
	}
	const projectPath = memoryFilePath(roots, 'project')
	if (fixtures.project !== undefined) write(projectPath, fixtures.project)
	if (fixtures.role !== undefined) write(memoryFilePath(roots, 'role', fixtures.roleName ?? 'qa'), fixtures.role)
	return { workspace, roots, projectPath, ctx: { fs: makeFs(), logger: { warn() {} } }, exec: { workspace } }
}

function lineIdsOf(text) {
	return [...String(text).matchAll(/（(M-[0-9a-f]{8})[；）]/g)].map((match) => match[1])
}

// ── 一、按任务检索 + 行格式 ─────────────────────────────────────────────────

test('projectMemoryBriefOf：按任务文本取相关项目条目（独立标题 / 行格式与角色段一致）', async () => {
	const env = envOf({
		project: [
			entryOf('M-00000001', 'pitfall', '部署前必须跑完整测试再上线。', { evidence: 'docs/qa/acceptance.md#L12' }),
			entryOf('M-00000002', 'fact', '验收记录先取证并记录命令输出。'),
			entryOf('M-00000003', 'fact', '面板配色用暖色。'),
		],
	})
	try {
		const brief = await projectMemoryBriefOf(env.ctx, env.exec, { query: '部署前跑完整测试' })
		assert.equal(brief.error, null)
		assert.ok(brief.text.startsWith(PROJECT_MEMORY_TITLE), '独立标题：\n' + brief.text)
		assert.ok(brief.text.includes('- [坑] 部署前必须跑完整测试再上线。（M-00000001；docs/qa/acceptance.md#L12）'), '行格式与角色段一致（含 evidence ≤80）：\n' + brief.text)
		assert.deepEqual(brief.ids, ['M-00000001'], '只注入相关的：' + JSON.stringify(brief.ids))
		assert.ok(!brief.text.includes('验收记录'), '无关项目条目不注入：\n' + brief.text)
		assert.ok(!brief.text.includes('配色'))
		assert.equal(brief.count, lineIdsOf(brief.text).length, 'ids 与文本行数一一对应')
		// 行格式与角色段共用同一份函数口径。
		assert.equal(memoryBriefLineOf(entryOf('M-00000001', 'pitfall', '部署前必须跑完整测试再上线。', { evidence: 'docs/qa/acceptance.md#L12' })).includes('（M-00000001；docs/qa/acceptance.md#L12）'), true)
		// 零命中 / 无查询 ⇒ 不注入（项目段严格按任务相关取数）。
		assert.equal((await projectMemoryBriefOf(env.ctx, env.exec, { query: '量子纠缠拓扑绝缘体' })).text, '')
		assert.equal((await projectMemoryBriefOf(env.ctx, env.exec, { query: '' })).text, '')
	} finally {
		rmSync(env.workspace, { recursive: true, force: true })
	}
})

test('projectMemoryBriefOf：query 非空但分词为空（纯标点 / 排版符号）⇒ 不注入（不退回"按文件顺序"分支）', async () => {
	const env = envOf({
		project: [
			entryOf('M-00000001', 'fact', '部署前要备份数据库。'),
			entryOf('M-00000002', 'fact', '验收记录先取证。'),
			entryOf('M-00000003', 'fact', '面板配色用暖色。'),
		],
	})
	try {
		// 这些 query 都非空（不触发 `query === ''` 早退），但分词为空；旧实现会落到
		// retrieveMemory 的"无查询 ⇒ 按文件顺序"兼容分支，把前 8 条无关项目记忆全注入。
		for (const query of ['！！！', '——', '，，，？？']) {
			const brief = await projectMemoryBriefOf(env.ctx, env.exec, { query })
			assert.equal(brief.text, '', 'query=' + JSON.stringify(query) + ' 不许注入项目段：\n' + brief.text)
			assert.deepEqual(brief.ids, [], '也不该有 ids（调用方据此不记 assembly）：' + JSON.stringify(brief.ids))
			assert.equal(brief.error, null)
		}
		// 反证：正常 query 仍然注入（不是把项目段整体关掉）。
		assert.ok((await projectMemoryBriefOf(env.ctx, env.exec, { query: '部署前要备份数据库' })).ids.length >= 1)
	} finally {
		rmSync(env.workspace, { recursive: true, force: true })
	}
})

test('projectMemoryBriefOf：evidence 过长截到 ≤80 字符 + …', async () => {
	const longEvidence = 'docs/design/some-really-long-design-document-name-with-many-segments.md#L123-L456'
	const env = envOf({ project: [entryOf('M-00000001', 'fact', '证据很长的项目条目。', { evidence: longEvidence })] })
	try {
		const brief = await projectMemoryBriefOf(env.ctx, env.exec, { query: '证据很长' })
		assert.ok(brief.text.includes('…'), '截断有 …：\n' + brief.text)
		const evidencePart = brief.text.slice(brief.text.lastIndexOf('；') + 1, brief.text.lastIndexOf('）'))
		assert.equal(evidencePart.length, 81, 'evidence ≤80 + …（实际 ' + evidencePart.length + '）')
	} finally {
		rmSync(env.workspace, { recursive: true, force: true })
	}
})

// ── 二、预算与截断 ──────────────────────────────────────────────────────────

test('projectMemoryBriefOf：预算内截断并标「摘要已截断…recall scope=project」指路句', async () => {
	const env = envOf({ project: Array.from({ length: 6 }, (unused, index) => entryOf(`M-${String(index + 1).padStart(8, '0')}`, 'fact', `部署条目${index}：` + String.fromCharCode(65 + index).repeat(120))) })
	try {
		const brief = await projectMemoryBriefOf(env.ctx, env.exec, { query: '部署' , budgetChars: 300 })
		assert.ok(brief.text.length <= 300, '不超过预算：' + brief.text.length)
		assert.ok(brief.text.includes(PROJECT_MEMORY_TRUNCATED_NOTE), '标截断指路句：\n' + brief.text)
		assert.ok(brief.text.includes('team_memory recall scope=project'), '指路句指向项目 scope')
		assert.ok(brief.count < brief.total, '有截断计数：' + JSON.stringify({ count: brief.count, total: brief.total }))
		assert.deepEqual(brief.ids, lineIdsOf(brief.text), 'ids 与文本行数一一对应')
	} finally {
		rmSync(env.workspace, { recursive: true, force: true })
	}
})

// ── 三、与角色段去重（角色段优先） ─────────────────────────────────────────

test('projectMemoryBriefOf：角色段已选条目按 id 去掉（角色段优先）', async () => {
	const env = envOf({
		project: [
			entryOf('M-00000001', 'pitfall', '角色与项目同 id 的同一条目。'),
			entryOf('M-00000002', 'fact', '项目独立的部署条目。'),
		],
		role: [entryOf('M-00000001', 'pitfall', '角色与项目同 id 的同一条目。')],
		roleName: 'qa',
	})
	try {
		const brief = await projectMemoryBriefOf(env.ctx, env.exec, { query: '部署 条目', role: 'qa', excludeIds: ['M-00000001'] })
		assert.ok(!brief.ids.includes('M-00000001'), '角色段已选的 id 不再进项目段：' + JSON.stringify(brief.ids))
		assert.ok(brief.ids.includes('M-00000002'), '项目独立条目照常注入：' + JSON.stringify(brief.ids))
		assert.equal(brief.ids.length, lineIdsOf(brief.text).length)
	} finally {
		rmSync(env.workspace, { recursive: true, force: true })
	}
})

test('projectMemoryBriefOf：与角色段近重复（Dice ≥0.9）的条目也跳过（不同 id 也算重复）', async () => {
	const env = envOf({
		project: [
			entryOf('M-0000000a', 'pitfall', '回滚脚本必须双人复核再上线！'),
			entryOf('M-0000000b', 'fact', '部署前要备份数据库。'),
		],
		role: [entryOf('M-0000000c', 'pitfall', '回滚脚本必须双人复核再上线。')],
		roleName: 'qa',
	})
	try {
		const brief = await projectMemoryBriefOf(env.ctx, env.exec, { query: '回滚脚本 备份数据库', role: 'qa', excludeIds: ['M-0000000c'] })
		assert.ok(!brief.text.includes('M-0000000a') && !brief.text.includes('回滚脚本必须双人复核再上线！'), '角色段的近重复不重复注入：\n' + brief.text)
		assert.ok(brief.text.includes('M-0000000b'), '不重复的项目条目照常注入：\n' + brief.text)
	} finally {
		rmSync(env.workspace, { recursive: true, force: true })
	}
})

// ── 四、空 / 缺 / 读坏 / 常量 ──────────────────────────────────────────────

test('projectMemoryBriefOf：缺失 / 空文件 ⇒ 不注入、不报错；读坏 ⇒ 只给 error', async () => {
	const missing = envOf({})
	try {
		const brief = await projectMemoryBriefOf(missing.ctx, missing.exec, { query: '部署' })
		assert.equal(brief.text, '')
		assert.equal(brief.error, null, '文件不在不是错误')
		assert.deepEqual(brief.ids, [])
	} finally {
		rmSync(missing.workspace, { recursive: true, force: true })
	}
	const broken = envOf({})
	try {
		mkdirSync(dirname(broken.projectPath), { recursive: true })
		writeFileSync(broken.projectPath, '# 项目记忆\n\n- 这不是一行合法记忆\n')
		const brief = await projectMemoryBriefOf(broken.ctx, broken.exec, { query: '部署' })
		assert.equal(brief.text, '')
		assert.match(brief.error, /读不懂/, '读坏给 error（调用方写 warnings）：' + brief.error)
	} finally {
		rmSync(broken.workspace, { recursive: true, force: true })
	}
})

test('预算常量单源：角色 1200 / 项目 800；项目段条数上限 8', () => {
	assert.deepEqual({ ...CONTEXT_ASSEMBLY_BUDGET }, { role: 1200, project: 800 })
	assert.equal(CONTEXT_ASSEMBLY_MAX_ENTRIES.role, 20)
	assert.equal(CONTEXT_ASSEMBLY_MAX_ENTRIES.project, 8)
	assert.equal(PROJECT_MEMORY_TITLE, '【项目记忆】')
	assert.ok(PROJECT_MEMORY_TRUNCATED_NOTE.includes('team_memory recall scope=project'))
})
