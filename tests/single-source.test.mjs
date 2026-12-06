#!/usr/bin/env node
/**
 * U-18「单源 + 口径」的机检（一份文件覆盖四项）：
 *   ① 记忆 `kind` 枚举由 `MEMORY_KINDS` 派生（工具 schema 不许手抄第二个数组）；
 *   ② 活跃计划集合单源（`lib/plan-store.js` 的 `ACTIVE_STATUSES` / `isActiveStatus`；摘要不许再写一份字面量）；
 *   ③ 状态文件清单三处对账（`lib/ops-files.js` 的数据 ↔ README 状态文件表；company-gate 注释不再手抄份数）；
 *   ④ 过期装载说法的反漂移 grep（`agent.cordis.yml` 预设装载 / 「不 import 任何包」/ 成员作用域注册旧说法）。
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { mountTools } from '../scripts/mounted-tools.mjs'
import { ACTIVE_STATUSES, PLAN_STATUSES, isActiveStatus } from '../lib/plan-store.js'
import { MEMORY_KINDS } from '../lib/memory-store.js'
import { LEGACY_ONLY_OPS_KEYS, OPS_CHECKPOINTS_DIR, OPS_FILES, opsFileOf } from '../lib/ops-files.js'
import { mandatesPathOf } from '../lib/mandates.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (file) => readFileSync(join(ROOT, file), 'utf8')

test('① 记忆 kind 枚举由 MEMORY_KINDS 派生（schema 不许手抄第二个数组）', () => {
	const { tools } = mountTools()
	const memory = tools.find((tool) => tool.name === 'team_memory')
	assert.ok(memory !== undefined, 'team_memory 要注册')
	assert.deepEqual(memory.parameters.properties.kind.enum, MEMORY_KINDS, 'schema 的 kind enum 必须与 MEMORY_KINDS 逐条相等')
	// 静态面：源文件不许再出现手抄数组（否则两条真源迟早分叉）。
	const source = read('team/runtime/memory.js')
	assert.match(source, /enum: MEMORY_KINDS/, 'schema 要用 MEMORY_KINDS 派生')
	assert.ok(!/enum: \['fact'/.test(source), '不许再手抄 kind 枚举数组')
})

test('② 活跃计划集合单源：摘要与工具都走 isActiveStatus', () => {
	// 规范集合（唯一判据）：draft/done/abandoned 不是活跃，其余四个是。
	assert.deepEqual([...ACTIVE_STATUSES].sort(), ['approved', 'blocked', 'paused', 'running'])
	for (const status of PLAN_STATUSES) {
		assert.equal(isActiveStatus(status), ACTIVE_STATUSES.has(status), 'isActiveStatus 与集合同口径：' + status)
	}
	assert.equal(isActiveStatus('draft'), false)
	assert.equal(isActiveStatus('done'), false)
	assert.equal(isActiveStatus('abandoned'), false)
	// 静态面：摘要里不许再有第二份字面量数组。
	const digest = read('lib/memory-digest.js')
	assert.match(digest, /isActiveStatus\(plan\.status\)/, '摘要必须复用 isActiveStatus')
	assert.ok(!/'approved', 'running', 'paused', 'blocked'/.test(digest), '摘要里不许再写第二份活跃状态数组')
})

test('③ 状态文件清单：README 表 == lib/ops-files.js 的写清单 + 派生账/目录', () => {
	const table = read('README.md')
		.split('\n')
		.filter((line) => /^\|\s*`\.ops\//.test(line))
		.map((line) => line.split('|')[1].trim().replace(/^`|`$/g, ''))
	const written = Object.keys(OPS_FILES)
		.filter((key) => !LEGACY_ONLY_OPS_KEYS.has(key))
		.map((key) => opsFileOf(key))
	const derived = [
		'.ops/memory/', // 记忆目录（含 legacy 候选账历史文件，不再由代码读写）
		mandatesPathOf(''),
		`${OPS_CHECKPOINTS_DIR}/`,
	]
	assert.deepEqual([...table].sort(), [...written, ...derived].sort(), 'README 状态文件表与数据清单对不上（改一处要同批改另一处）')
	// company-gate 头部不再手抄份数/清单，改为指向单源。
	const gate = read('team/company-gate.js').split('\n').slice(0, 60).join('\n')
	assert.ok(gate.includes('lib/ops-files.js'), 'company-gate 头部要指向 ops-files 这个单源')
	assert.ok(!gate.includes('只有三份'), 'company-gate 头部不许再手抄「三份」')
})

test('④ 反漂移：过期装载说法与旧作用域注册说法全仓零命中', () => {
	const walk = (dir, out) => {
		for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
			if (entry.name.startsWith('.')) continue
			const next = `${dir}/${entry.name}`
			if (entry.isDirectory()) walk(next, out)
			else if (entry.name.endsWith('.js')) out.push(next)
		}
	}
	const files = []
	walk('lib', files)
	walk('team', files)
	files.push('README.md')
	const expired = [
		[/由预设\s*`?agent\.cordis\.yml`?\s*装载/, '旧装载方式（预设 agent.cordis.yml）'],
		[/不 import 任何包/, '旧「自包含、不 import 任何包」说法'],
		[/只依赖 Node 内建与 `ctx` 提供的服务/, '旧「只依赖 Node 内建」说法'],
		[/在该成员自己的\s*`?agent`?\s*作用域（里）?注册/, '旧「成员作用域注册同名 section」说法'],
	]
	const hits = []
	for (const file of files) {
		const text = read(file)
		for (const [pattern, label] of expired) {
			const matched = text.match(pattern)
			if (matched !== null) hits.push(`${file}：${label}（${matched[0]}）`)
		}
	}
	assert.deepEqual(hits, [], '过期说法命中：\n' + hits.join('\n'))
})
