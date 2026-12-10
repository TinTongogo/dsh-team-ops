/**
 * 记忆 v2 评分（HD-051 / S3）：`activeScoreOf` 的五分量、准入门槛与可靠性、
 * 同桶排序的确定性；以及 `nodeScoreOf` 的 v2 口径（来源分量取代 reviewed）。
 *
 * 口径原文在 `docs/design/memory-active-only-001.md` §五：E35/C20/S20/K15/F10，
 * 阈值 60 + 强证据 + confidence≠low + auto 必须有命令/锚点/HD；human/lead 绕过分数门槛。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
	ACTIVE_SCORE_MIN_DEFAULT,
	ACTIVE_SCORE_RULES,
	NODE_SCORE_RULES,
	activeAdmissionOf,
	activeScoreOf,
	activeScoreOfAt,
	compareBucketItems,
	evidenceKindOf,
	nodeScoreOf,
	sourceClassOf,
} from '../lib/memory-score.js'

const NOW = Date.parse('2026-12-10T00:00:00.000Z')
const AT = '2026-12-01T00:00:00.000Z'
const base = { kind: 'fact', at: AT, confidence: 'high', tags: ['a', 'b', 'c'], evidence: 'npm test', source: 'auto' }

test('activeScoreOf：五分量 E35/C20/S20/K15/F10，同输入同一 now 复算一致', () => {
	const first = activeScoreOf(base, { now: NOW })
	assert.deepEqual(first.parts, { E: 35, C: 20, S: 8, K: 8, F: 10 })
	assert.equal(first.score, 81)
	assert.equal(first.ageDays, 9)
	assert.equal(first.evidenceKind, 'command')
	assert.equal(first.sourceClass, 'auto')
	assert.deepEqual(activeScoreOf(base, { now: NOW }), first, '同一份输入 + 同一 now ⇒ 同一读数')
	// now 必填（函数不读 Date.now，回放/测试要能逐值复现）。
	assert.throws(() => activeScoreOf(base, {}), /options\.now/)
})

test('activeScoreOf：证据档位 / 置信 / 来源 / 类型 / 新鲜 / 标签逐档可核', () => {
	const score = (patch) => activeScoreOf({ ...base, ...patch }, { now: NOW }).parts
	// E：命令 / #锚点 / HD = 30；docs 路径 = 22；仅路径 = 14；无 = 0。
	assert.equal(evidenceKindOf('npm test'), 'command')
	assert.equal(evidenceKindOf('docs/design/x.md#L1'), 'anchor')
	assert.equal(evidenceKindOf('HD-051'), 'hd')
	assert.equal(evidenceKindOf('docs/design/x.md'), 'docs')
	assert.equal(evidenceKindOf('src/index.js'), 'pathOnly')
	assert.equal(evidenceKindOf(''), 'none')
	assert.equal(score({ evidence: 'docs/design/x.md' }).E, ACTIVE_SCORE_RULES.evidence.docs)
	assert.equal(score({ evidence: 'src/index.js' }).E, ACTIVE_SCORE_RULES.evidence.pathOnly)
	assert.equal(score({ evidence: '' }).E, 0)
	// C / S / K。
	assert.equal(score({ confidence: 'medium' }).C, 12)
	assert.equal(score({ confidence: 'low' }).C, 4)
	assert.equal(sourceClassOf('human'), 'human')
	assert.equal(sourceClassOf('lead'), 'lead')
	assert.equal(sourceClassOf('member:qa-1'), 'member')
	assert.equal(sourceClassOf('auto'), 'auto')
	assert.equal(sourceClassOf('something-else'), 'unknown')
	assert.equal(score({ source: 'human' }).S, 20)
	assert.equal(score({ source: 'member:qa-1' }).S, 12)
	assert.equal(score({ source: 'auto' }).S, 8)
	assert.equal(score({ kind: 'pitfall' }).K, 15)
	assert.equal(score({ kind: 'fact' }).K, 8)
	// F：≤30d / ≤90d / ≤180d / 更旧。
	assert.equal(score({ at: '2026-11-20T00:00:00.000Z' }).F, 10)
	assert.equal(score({ at: '2026-10-01T00:00:00.000Z' }).F, 6)
	assert.equal(score({ at: '2026-07-01T00:00:00.000Z' }).F, 3)
	assert.equal(score({ at: '2025-01-01T00:00:00.000Z' }).F, 0)
	// 总分 clamp 0–100。
	assert.ok(activeScoreOf({ ...base, source: 'human', kind: 'pitfall', evidence: 'HD-123' }, { now: NOW }).score <= 100)
})

test('activeAdmissionOf：阈值 60 + 强证据 + confidence≠low + auto 必须有命令/锚点/HD', () => {
	// 过：命令证据 + high + auto。
	const pass = activeAdmissionOf(base, { now: NOW, minScore: ACTIVE_SCORE_MIN_DEFAULT })
	assert.equal(pass.ok, true)
	assert.deepEqual(pass.reasons, [])
	// 分数不过：低置信 + 仅路径 + fact。
	const low = activeAdmissionOf({ ...base, confidence: 'low', evidence: 'src/index.js', tags: [], kind: 'fact', at: '2025-01-01T00:00:00.000Z' }, { now: NOW })
	assert.equal(low.ok, false)
	assert.ok(low.reasons.some((reason) => /score .*< 60/.test(reason)), JSON.stringify(low.reasons))
	// auto 只给 docs 路径（E=22，不是命令/锚点/HD）⇒ 不落盘。
	const docsOnly = activeAdmissionOf({ ...base, evidence: 'docs/design/x.md' }, { now: NOW })
	assert.equal(docsOnly.ok, false)
	assert.ok(docsOnly.reasons.some((reason) => /auto 提取必须有命令/.test(reason)), JSON.stringify(docsOnly.reasons))
	// 弱证据（无锚点/命令）：非人工 ⇒ 拒；人工 ⇒ 只 warning、低分也保留。
	const weak = { ...base, evidence: '一段没有锚点的话', confidence: 'low', tags: [] }
	assert.equal(activeAdmissionOf(weak, { now: NOW }).ok, false)
	const humanWeak = activeAdmissionOf({ ...weak, source: 'human' }, { now: NOW })
	assert.equal(humanWeak.ok, true, JSON.stringify(humanWeak))
	assert.equal(humanWeak.manual, true)
	assert.ok(humanWeak.warnings.some((reason) => /证据不够强/.test(reason)))
})

test('compareBucketItems：score 降序 → at 降序 → id 升序（确定性）', () => {
	const items = [
		{ id: 'M-0000000a', score: 90, at: Date.parse('2026-12-01T00:00:00.000Z') },
		{ id: 'M-0000000b', score: 90, at: Date.parse('2026-12-02T00:00:00.000Z') },
		{ id: 'M-0000000c', score: 80, at: Date.parse('2026-12-03T00:00:00.000Z') },
		{ id: 'M-0000000d', score: 90, at: Date.parse('2026-12-02T00:00:00.000Z') },
	]
	const sorted = [...items].sort(compareBucketItems).map((item) => item.id)
	// 90 分里新者先：b 与 d 同 at ⇒ id 升序（b 在 d 前）；a 最旧。
	assert.deepEqual(sorted, ['M-0000000b', 'M-0000000d', 'M-0000000a', 'M-0000000c'])
	assert.deepEqual([...items].sort(compareBucketItems), [...items].sort(compareBucketItems), '同一组输入排序稳定')
	// 透传给 store 的评分函数：同一毫秒 ⇒ 同一分。
	assert.equal(activeScoreOfAt(base, NOW), activeScoreOf(base, { now: NOW }).score)
})

test('nodeScoreOf（v2）：R 分量按来源算（human/lead 得满分），reviewed 不再参与', () => {
	const node = { id: 'M-11111111', kind: 'fact', at: AT, confidence: 'medium', tags: [], evidence: 'npm test' }
	const withSource = (source) => nodeScoreOf({ ...node, source }, { now: NOW, usage: [], tree: { children: [], activeChildren: 0, parent: null }, successors: [], conflicts: [] })
	assert.equal(withSource('auto').parts.R, 0)
	assert.equal(withSource('member:qa-1').parts.R, 0)
	assert.equal(withSource('human').parts.R, NODE_SCORE_RULES.source)
	assert.equal(withSource('lead').parts.R, NODE_SCORE_RULES.source)
	// 旧字段 reviewed 不再影响 R（同一来源下加 reviewed 分数不变）。
	assert.equal(withSource('auto').score, nodeScoreOf({ ...node, source: 'auto', reviewed: 1 }, { now: NOW, usage: [], tree: { children: [], activeChildren: 0, parent: null }, successors: [], conflicts: [] }).score)
})
