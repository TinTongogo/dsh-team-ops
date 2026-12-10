#!/usr/bin/env node
/**
 * 记忆 v2（HD-051）的「压缩/中间态」已下线：`lib/memory-tidy.js` 只保留 `linkMemory`（改树）。
 * 本文件钉两件事：
 *   · 改父 / related / 回根只追加树行，不写任何 archive / trash / 审计；
 *   · 旧导出（tidyMemory / restoreMemory / archiveMemoryEntriesDirect …）不再存在。
 */
import './isolate.mjs'
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resetIsolatedHome } from './isolate.mjs'

import { memoryFilePath, memoryRootsOf, serializeMemory, validateMemoryEntry } from '../lib/memory-store.js'
import { linkMemory } from '../lib/memory-tidy.js'
import { treePathFor } from '../lib/memory-tree.js'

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

function entryOf(id) {
	return validateMemoryEntry({ id, kind: 'decision', at: '2026-12-06T00:00:00.000Z', confidence: 'high', tags: [], evidence: 'docs/design/memory-active-only-001.md#二', source: 'lead', text: `正文 ${id}` })
}

function workspaceWith(ids) {
	const workspace = mkdtempSync(join(tmpdir(), 'team-ops-tidy-v2-'))
	const roots = memoryRootsOf(workspace)
	const path = memoryFilePath(roots, 'project')
	mkdirSync(dirname(path), { recursive: true })
	writeFileSync(path, serializeMemory(ids.map(entryOf), '项目记忆'))
	return { workspace, roots, path }
}

test('link：改父 / 加 related 只追加树行；dryRun 不写盘', async () => {
	const { workspace, roots } = workspaceWith(['M-00000001', 'M-00000002', 'M-00000003'])
	const dry = await linkMemory(ctx, workspace, { scope: 'project', id: 'M-00000002', parent: 'M-00000001', related: ['M-00000003'], dryRun: true }, { now: Date.parse('2026-12-06T01:00:00.000Z'), exec: {} })
	assert.equal(dry.ok, true, JSON.stringify(dry))
	assert.equal(dry.changes.length, 1)
	assert.equal(dry.related.length, 1)
	const treePath = treePathFor(roots, 'project')
	assert.throws(() => readFileSync(treePath, 'utf8'), /ENOENT/, 'dryRun 不建树文件')
	const written = await linkMemory(ctx, workspace, { scope: 'project', id: 'M-00000002', parent: 'M-00000001', related: ['M-00000003'], dryRun: false }, { now: Date.parse('2026-12-06T01:00:00.000Z'), exec: {} })
	assert.equal(written.ok, true, JSON.stringify(written))
	const treeText = readFileSync(treePath, 'utf8')
	assert.match(treeText, /- E · M-00000002 · M-00000001 · part-of /)
	assert.match(treeText, /- R · M-00000002 · M-00000003 · related /)
	// 不产生任何压缩/归档/回收站中间态。
	assert.throws(() => statSync(join(roots.project, 'archive')), /ENOENT/)
	assert.throws(() => statSync(join(roots.project, 'trash')), /ENOENT/)
	assert.throws(() => statSync(join(workspace, '.ops', 'memory')), /ENOENT/)
})

test('link：回根 / 父不存在 / 同 scope 校验；失败不写树', async () => {
	const { workspace, roots } = workspaceWith(['M-00000010', 'M-00000011'])
	const missing = await linkMemory(ctx, workspace, { scope: 'project', id: 'M-00000011', parent: 'M-00000099', dryRun: false }, { exec: {} })
	assert.equal(missing.ok, false)
	assert.match(missing.error, /父节点/)
	const otherScope = await linkMemory(ctx, workspace, { scope: 'role', role: 'qa', id: 'M-00000011', parent: '-' }, { exec: {} })
	assert.equal(otherScope.ok, false, '角色 scope 里没有这条记忆')
	await linkMemory(ctx, workspace, { scope: 'project', ids: ['M-00000011'], parent: 'M-00000010', dryRun: false }, { exec: {}, now: Date.parse('2026-12-06T01:00:00.000Z') })
	const rooted = await linkMemory(ctx, workspace, { scope: 'project', ids: ['M-00000011'], parent: '-', dryRun: false }, { exec: {}, now: Date.parse('2026-12-06T01:01:00.000Z') })
	assert.equal(rooted.ok, true, JSON.stringify(rooted))
	assert.match(readFileSync(treePathFor(roots, 'project'), 'utf8'), /- E · M-00000011 · - · part-of /)
})

test('v2 不再导出压缩 / 归档 / 恢复 / 审计入口', async () => {
	const module = await import('../lib/memory-tidy.js')
	for (const name of ['tidyMemory', 'restoreMemory', 'archiveMemoryEntriesDirect', 'readTidyConfig', 'readTidyAudit', 'dueOf', 'autoTidyForWorkspace']) {
		assert.equal(module[name], undefined, `${name} 不该再存在（v2 只有 active，无中间态）`)
	}
	assert.equal(typeof module.linkMemory, 'function')
})
