#!/usr/bin/env node
/**
 * 记忆 v2（S2）：旧「候选直入 / 桶压缩 / ingest 审计」路径已下线；
 * memory-candidates 只保留读面评分（entryScoresForOf）与旧调用方的同形空回执。
 * 五类自动提取在 S3 重做（不在本文件测）。
 */
import './isolate.mjs'
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { resetIsolatedHome } from './isolate.mjs'

import { entryScoresForOf, recordCheckpointCandidates, recordHumanWordCandidate } from '../lib/memory-candidates.js'

beforeEach(resetIsolatedHome)

/** 最小真文件系统 ctx（T2 人的话会写记忆文件，S2 的 `{}` 桩不够）。 */
function makeFs() {
	const pathOf = (target) => (typeof target === 'string' ? target : target?.path)
	return {
		resolve: async (path) => ({ path }),
		processPath: (target) => pathOf(target),
		stat: async (target) => {
			try {
				const info = statSync(pathOf(target))
				return { type: info.isDirectory() ? 'directory' : 'file', size: info.size }
			} catch (error) {
				if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined
				throw error
			}
		},
		readText: async (target) => readFileSync(pathOf(target), 'utf8'),
		writeText: async (target, text) => {
			mkdirSync(dirname(pathOf(target)), { recursive: true })
			writeFileSync(pathOf(target), text)
		},
	}
}

test('旧候选入口保持空回执；人的话（T2）按 HD 编号直入 active（无候选账）', async () => {
	const workspace = mkdtempSync(join(tmpdir(), 'team-ops-candidates-v2-'))
	const ctx = { fs: makeFs(), logger: { warn() {} } }
	const checkpoint = await recordCheckpointCandidates(ctx, workspace, { decisions: ['一条决定'] }, { exec: {} })
	assert.equal(checkpoint.ok, true)
	assert.equal(checkpoint.added, 0, '旧入口不再写记忆（S3 走 recordCheckpointActive）')
	assert.equal(checkpoint.promoted, 0)
	assert.equal(checkpoint.pending, 0)
	assert.ok(Array.isArray(checkpoint.skipped))
	// T2：constraint → convention、source=human、证据=HD 编号、直入 active。
	const human = await recordHumanWordCandidate(ctx, workspace, { id: 'HD-900', kind: 'constraint', text: '对外发布前必须先征得人的同意' }, { exec: {} })
	assert.equal(human.ok, true, JSON.stringify(human))
	assert.equal(human.added, 1)
	assert.equal(human.written[0].kind, 'convention')
	const text = readFileSync(join(workspace, '.dsh', 'team-ops', 'memory', 'project.md'), 'utf8')
	assert.ok(text.includes('HD-900'), '人的话按 HD 编号落盘')
	assert.ok(!existsSync(join(workspace, '.ops', 'memory', 'candidates.json')), '不再写候选账')
	// 同 HD 重放：按编号去重（不写第二条）。
	const again = await recordHumanWordCandidate(ctx, workspace, { id: 'HD-900', kind: 'constraint', text: '对外发布前必须先征得人的同意' }, { exec: {} })
	assert.equal(again.added, 0)
	assert.ok(again.skipped.some((item) => /duplicate/.test(item.reason)))
})

test('读面逐条分数：有侧车用侧车，缺侧车用同一公式现算（不写盘）', async () => {
	const workspace = mkdtempSync(join(tmpdir(), 'team-ops-candidates-score-'))
	const ctx = { fs: {}, logger: { warn() {} } }
	const entries = [
		{ id: 'M-00000001', kind: 'decision', at: '2026-12-01T00:00:00.000Z', confidence: 'high', tags: ['v2'], evidence: 'docs/x.md#a', source: 'lead', text: '正文一' },
		{ id: 'M-00000002', kind: 'fact', at: '2026-12-02T00:00:00.000Z', confidence: 'low', tags: [], evidence: '印象', source: 'auto', text: '正文二' },
	]
	const scores = await entryScoresForOf(ctx, workspace, entries, { role: '', now: Date.parse('2026-12-06T00:00:00.000Z'), exec: {} })
	assert.equal(scores.size, 2)
	for (const entry of entries) {
		const row = scores.get(entry.id)
		assert.equal(typeof row.score, 'number', entry.id + ' 要有 score')
		assert.equal(typeof row.parts, 'object')
	}
	assert.ok(scores.get('M-00000001').score >= scores.get('M-00000002').score, '强证据 + high 的条目分不该低于弱条目')
})
