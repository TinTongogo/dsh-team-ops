/**
 * `lib/human-constraints.js` 的纯函数矩阵（ADR-003）：作用域、状态、排序、分桶预算、
 * 覆盖、段形状、稳定性、兼容与写入计划。
 *
 * 这一份**不碰文件系统**（合成账本在内存里构造）：`now` 固定注入，
 * 同一输入两次输出逐字相等。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { HUMAN_BUDGET_DEFAULT, budgetOf, constraintLinesFor, filterWordsForView, parseScopeFilter, planWordWrite, scopesOf, statusesOf } from '../lib/human-constraints.js'

const NOW = Date.parse('2026-12-03T00:00:00.000Z')

const word = (id, kind, extra = {}) => ({ id, kind, text: `${id} 的正文`, by: 'agent', at: '2026-12-01T00:00:00.000Z', ...extra })
const bodyLinesOf = (lines) => lines.filter((line) => line.startsWith('- [HD-'))
const idsOf = (lines) => bodyLinesOf(lines).map((line) => /^- \[(HD-\d{3})\]/.exec(line)[1])

test('预算：缺省 3+2；环境变量可覆盖；读不懂回落缺省并给 warning', () => {
	assert.deepEqual(HUMAN_BUDGET_DEFAULT, { global: 3, role: 2 })
	assert.deepEqual(budgetOf({}), { global: 3, role: 2, warning: '' })
	assert.deepEqual(budgetOf({ DSH_TEAM_HUMAN_BUDGET: '5,4' }), { global: 5, role: 4, warning: '' })
	assert.deepEqual(budgetOf({ DSH_TEAM_HUMAN_BUDGET: ' 1 , 0 ' }), { global: 1, role: 0, warning: '' })
	for (const bad of ['x,2', '3', '11,2', '-1,2', '3,2,1']) {
		const info = budgetOf({ DSH_TEAM_HUMAN_BUDGET: bad })
		assert.deepEqual({ global: info.global, role: info.role }, HUMAN_BUDGET_DEFAULT, bad + ' 应回落缺省')
		assert.match(info.warning, /预算配置读不懂/, bad + ' 要给 warning')
	}
})

test('作用域归一（修订 1）：缺省 global / 单角色 / 数组去重 / 坏形状', () => {
	assert.deepEqual(scopesOf({}), { scopes: ['global'], roles: [], isGlobal: true, invalid: false })
	assert.deepEqual(scopesOf({ scope: 'global' }), { scopes: ['global'], roles: [], isGlobal: true, invalid: false })
	assert.deepEqual(scopesOf({ scope: 'role:qa' }), { scopes: ['role:qa'], roles: ['qa'], isGlobal: false, invalid: false })
	assert.deepEqual(scopesOf({ scope: 'role:frontend-engineer' }), { scopes: ['role:frontend-engineer'], roles: ['frontend-engineer'], isGlobal: false, invalid: false })
	assert.deepEqual(
		scopesOf({ scope: ['role:frontend-engineer', 'role:ux-designer'] }),
		{ scopes: ['role:frontend-engineer', 'role:ux-designer'], roles: ['frontend-engineer', 'ux-designer'], isGlobal: false, invalid: false },
		'数组按首次出现顺序保留',
	)
	assert.deepEqual(scopesOf({ scope: ['role:qa', 'role:qa', 'role:reviewer'] }), { scopes: ['role:qa', 'role:reviewer'], roles: ['qa', 'reviewer'], isGlobal: false, invalid: false }, '数组去重保留首次顺序')
	for (const bad of [{ scope: 'ROLE:qa' }, { scope: 'role:' }, { scope: 'qa' }, { scope: 42 }, { scope: ['global'] }, { scope: ['role:qa', 'global'] }, { scope: [] }, { scope: ['role:qa', 42] }, { scope: ['role:'] }]) {
		const normalized = scopesOf(bad)
		assert.equal(normalized.invalid, true, JSON.stringify(bad) + ' 应判读不懂')
		assert.deepEqual(normalized.scopes, [], 'invalid 时 scopes 为空：' + JSON.stringify(bad))
	}
})

test('状态派生：revoked > superseded > expired > active；坏 expires_at 按不过期并给 note', () => {
	const words = [
		word('HD-001', 'constraint'),
		word('HD-002', 'constraint', { supersedes: ['HD-001'] }),
		word('HD-003', 'constraint', { revokes: ['HD-002'] }),
		word('HD-004', 'constraint', { expires_at: '2026-12-02T00:00:00.000Z' }),
		word('HD-005', 'constraint', { expires_at: '2026-12-04T00:00:00.000Z' }),
		word('HD-006', 'constraint', { expires_at: '不是时刻' }),
		word('HD-007', 'constraint'),
	]
	const statuses = statusesOf(words, { now: NOW })
	assert.equal(statuses.get('HD-001').status, 'superseded')
	assert.equal(statuses.get('HD-002').status, 'revoked')
	assert.equal(statuses.get('HD-003').status, 'active')
	assert.equal(statuses.get('HD-004').status, 'expired')
	assert.equal(statuses.get('HD-005').status, 'active')
	assert.equal(statuses.get('HD-006').status, 'active')
	assert.match(statuses.get('HD-006').note, /expires_at 读不懂/)
	assert.equal(statuses.get('HD-007').status, 'active')
})

test('作用域矩阵：成员只见 global + 本角色；未知角色只见 global；lead 见全部（正文只列全局）', () => {
	const words = [
		word('HD-001', 'constraint', { text: '全局约束' }),
		word('HD-002', 'veto', { text: '全局否决', reason: '理由' }),
		word('HD-003', 'constraint', { scope: 'role:alpha', text: 'alpha 的约束' }),
		word('HD-004', 'constraint', { scope: 'role:beta', text: 'beta 的约束' }),
	]
	const alpha = constraintLinesFor(words, { role: 'alpha', isLead: false, now: NOW })
	assert.match(alpha.lines[0], /生效：全局 2 \/ 本角色 1/)
	assert.deepEqual(idsOf(alpha.lines).sort(), ['HD-001', 'HD-002', 'HD-003'])
	assert.deepEqual(alpha.counts, { global: 2, role: 1, total: 3, roles: 1 })
	assert.ok(alpha.lines.some((line) => line.includes('HD-003') && line.includes('（role:alpha）')), '角色条要带作用域标记：\n' + alpha.lines.join('\n'))
	const beta = constraintLinesFor(words, { role: 'beta', isLead: false, now: NOW })
	assert.ok(!idsOf(beta.lines).includes('HD-003'), '别人的角色条不进我的段：\n' + beta.lines.join('\n'))
	assert.ok(idsOf(beta.lines).includes('HD-004'))
	const anonymous = constraintLinesFor(words, { role: '', isLead: false, now: NOW })
	assert.deepEqual(idsOf(anonymous.lines).sort(), ['HD-001', 'HD-002'], '角色读不出 ⇒ 只给 global：\n' + anonymous.lines.join('\n'))
	assert.equal(anonymous.counts.role, 0)
	const lead = constraintLinesFor(words, { isLead: true, now: NOW })
	assert.match(lead.lines[0], /生效：全局 2 \/ 角色作用域 2 条·2 个角色/)
	assert.deepEqual(idsOf(lead.lines).sort(), ['HD-001', 'HD-002'], 'lead 正文不列角色条：\n' + lead.lines.join('\n'))
	assert.ok(lead.lines.some((line) => line.includes('角色作用域：alpha 1 条 / beta 1 条')), 'lead 要有角色计数摘要：\n' + lead.lines.join('\n'))
})

test('排序：角色条先于全局；veto 先于 constraint；at 倒序；无 at 按编号倒序', () => {
	const words = [
		word('HD-201', 'constraint', { at: '2026-11-01T00:00:00.000Z', text: '旧全局约束' }),
		word('HD-202', 'constraint', { at: '2026-12-02T00:00:00.000Z', text: '新全局约束' }),
		word('HD-203', 'veto', { at: '2026-10-01T00:00:00.000Z', text: '旧全局否决', reason: '理由' }),
		word('HD-204', 'constraint', { at: '2026-11-15T00:00:00.000Z', scope: 'role:qa', text: 'qa 的角色约束' }),
	]
	const view = constraintLinesFor(words, { role: 'qa', isLead: false, now: NOW, budget: { global: 5, role: 5 } })
	assert.deepEqual(idsOf(view.lines), ['HD-204', 'HD-203', 'HD-202', 'HD-201'])
	// 无 at：按 HD 编号数值倒序（同 recencyKeyOf 口径）
	const noAt = [word('HD-101', 'constraint', { at: undefined }), word('HD-103', 'constraint', { at: undefined }), word('HD-102', 'constraint', { at: undefined })]
	assert.deepEqual(idsOf(constraintLinesFor(noAt, { role: 'qa', isLead: false, now: NOW, budget: { global: 5, role: 5 } }).lines), ['HD-103', 'HD-102', 'HD-101'])
})

test('配额：全局桶 3 + 本角色桶 2；counts = shown + dropped；可配预算', () => {
	const words = []
	for (let index = 1; index <= 5; index += 1) words.push(word('HD-30' + index, 'constraint', { at: `2026-12-0${index}T00:00:00.000Z` }))
	for (let index = 1; index <= 3; index += 1) words.push(word('HD-40' + index, 'constraint', { at: `2026-12-0${index}T00:00:00.000Z`, scope: 'role:qa' }))
	const member = constraintLinesFor(words, { role: 'qa', isLead: false, now: NOW })
	assert.equal(member.counts.global, 5)
	assert.equal(member.counts.role, 3)
	assert.equal(member.shown, 5, '3 条全局 + 2 条本角色')
	assert.deepEqual(member.dropped, { global: 2, role: 1 })
	assert.match(member.lines.join('\n'), /另有 3 条未列出：全局 2 \/ 本角色 1/)
	assert.equal(member.counts.total, member.shown + member.dropped.global + member.dropped.role, '可见 = 展示 + 被挡')
	const lead = constraintLinesFor(words, { isLead: true, now: NOW })
	assert.equal(lead.shown, 3)
	assert.deepEqual(lead.dropped, { global: 2, role: 3 })
	assert.match(lead.lines.join('\n'), /另有 2 条全局约束未列出/)
	// 预算可配（同一条数据，桶变 1+1）
	const tight = constraintLinesFor(words, { role: 'qa', isLead: false, now: NOW, budget: { global: 1, role: 1 } })
	assert.equal(tight.shown, 2)
	assert.deepEqual(tight.dropped, { global: 4, role: 2 })
})

test('veto 不占配额：多 veto 全展示，非 veto 仍按桶取', () => {
	const words = [
		word('HD-001', 'veto', { at: '2026-10-01T00:00:00.000Z', reason: '理由一' }),
		word('HD-002', 'veto', { at: '2026-10-02T00:00:00.000Z', reason: '理由二' }),
		word('HD-003', 'veto', { at: '2026-10-03T00:00:00.000Z', reason: '理由三' }),
		...['HD-011', 'HD-012', 'HD-013'].map((id, index) => word(id, 'constraint', { at: `2026-12-0${index + 1}T00:00:00.000Z` })),
	]
	const view = constraintLinesFor(words, { role: 'qa', isLead: false, now: NOW, budget: { global: 1, role: 0 } })
	assert.deepEqual(idsOf(view.lines).sort(), ['HD-001', 'HD-002', 'HD-003', 'HD-013'])
	assert.equal(view.dropped.global, 2)
})

test('状态矩阵：被取代 / 被撤销 / 过期的不进段；纯撤销条不进段；坏 expires_at 仍 active + note', () => {
	const words = [
		word('HD-001', 'constraint', { text: '会被取代的约束' }),
		word('HD-002', 'constraint', { supersedes: ['HD-001'], text: '取代者' }),
		word('HD-003', 'constraint', { text: '会被撤销的约束' }),
		word('HD-004', 'constraint', { revokes: ['HD-003'], text: '纯撤销条' }),
		word('HD-005', 'constraint', { expires_at: '2026-12-01T00:00:00.000Z', text: '已过期' }),
		word('HD-006', 'constraint', { expires_at: '坏时刻', text: '坏 expires 仍生效' }),
	]
	const view = constraintLinesFor(words, { role: 'qa', isLead: false, now: NOW, budget: { global: 10, role: 10 } })
	assert.deepEqual(idsOf(view.lines).sort(), ['HD-002', 'HD-006'])
	assert.ok(view.notes.some((note) => note.includes('HD-006') && note.includes('expires_at')), '坏 expires_at 要有 note：' + view.notes.join(' / '))
	// 纯撤销条本身不进段（正文只供审计）
	assert.ok(!view.lines.join('\n').includes('纯撤销条'))
})

test('overrides：只在声明的角色视角排除全局条；别人与 lead 不受影响', () => {
	const words = [
		word('HD-001', 'constraint', { text: '全局约束' }),
		word('HD-002', 'constraint', { scope: 'role:alpha', overrides: ['HD-001'], text: 'alpha 的替代约束' }),
		word('HD-003', 'constraint', { scope: 'role:beta', text: 'beta 的约束' }),
	]
	const alpha = constraintLinesFor(words, { role: 'alpha', isLead: false, now: NOW, budget: { global: 10, role: 10 } })
	assert.ok(!idsOf(alpha.lines).includes('HD-001'), 'alpha 视角里被 overrides 的全局条要排除：\n' + alpha.lines.join('\n'))
	assert.ok(idsOf(alpha.lines).includes('HD-002'))
	assert.equal(alpha.counts.global, 0, '排除后的可见计数不算它')
	const beta = constraintLinesFor(words, { role: 'beta', isLead: false, now: NOW, budget: { global: 10, role: 10 } })
	assert.ok(idsOf(beta.lines).includes('HD-001'), '别的角色不受影响：\n' + beta.lines.join('\n'))
	const lead = constraintLinesFor(words, { isLead: true, now: NOW })
	assert.ok(idsOf(lead.lines).includes('HD-001'), 'lead 不受影响')
	assert.match(lead.lines[0], /角色作用域 2 条·2 个角色/, 'lead 计数里仍含被覆盖条所在角色')
})

test('overrides 与段同口径：覆盖条被撤销后，全局条在列表与段两侧同时恢复；撤销条仍可审计', () => {
	// 合成数据，不依赖真实账本：全局 HD-001 + role:qa 的覆盖条 HD-002。
	const words = [
		word('HD-001', 'constraint', { text: '全局约束' }),
		word('HD-002', 'constraint', { scope: 'role:qa', overrides: ['HD-001'], text: 'qa 的替代约束' }),
	]
	const segment = (list, role) => constraintLinesFor(list, { role, isLead: false, now: NOW, budget: { global: 10, role: 10 } })
	const segmentIdsOf = (list, role) => idsOf(segment(list, role).lines)
	const activeIdsOf = (list, role) => filterWordsForView(list, { role, isLead: false, status: 'active', now: NOW }).rows.map((row) => row.id)
	const viewIdsOf = (list, role) => filterWordsForView(list, { role, isLead: false, now: NOW }).rows.map((row) => row.id)

	// ① 覆盖条 active：本角色视角的段与列表都把全局条排除；别的角色与 lead 不受影响。
	assert.ok(!segmentIdsOf(words, 'qa').includes('HD-001'), 'qa 段里被覆盖的全局条要排除：\n' + segment(words, 'qa').lines.join('\n'))
	assert.ok(!activeIdsOf(words, 'qa').includes('HD-001'), 'qa 列表里被覆盖的全局条要排除：' + JSON.stringify(activeIdsOf(words, 'qa')))
	assert.ok(segmentIdsOf(words, 'qa').includes('HD-002'))
	assert.ok(activeIdsOf(words, 'qa').includes('HD-002'))
	assert.equal(segment(words, 'qa').counts.global, 0, '段计数不含被覆盖条')
	assert.equal(filterWordsForView(words, { role: 'qa', isLead: false, now: NOW }).counts.hard.global, 0, '列表 hard 计数与段同口径')
	assert.ok(segmentIdsOf(words, 'reviewer').includes('HD-001'), '别的角色不受影响')
	assert.ok(activeIdsOf(words, 'reviewer').includes('HD-001'), '别的角色列表不受影响')
	assert.ok(idsOf(constraintLinesFor(words, { isLead: true, now: NOW }).lines).includes('HD-001'), 'lead 段不受影响')

	// ② 记一条全局撤销条撤销覆盖条 ⇒ 覆盖失效，全局条在段与列表两侧同时恢复。
	const revoked = [...words, word('HD-003', 'constraint', { revokes: ['HD-002'], text: '撤销 qa 覆盖条' })]
	assert.ok(segmentIdsOf(revoked, 'qa').includes('HD-001'), '撤销覆盖条后全局条要回到段里：\n' + segment(revoked, 'qa').lines.join('\n'))
	assert.ok(activeIdsOf(revoked, 'qa').includes('HD-001'), '撤销覆盖条后全局条要回到列表里（段与列表同口径）：' + JSON.stringify(activeIdsOf(revoked, 'qa')))
	assert.ok(!segmentIdsOf(revoked, 'qa').includes('HD-002'), '被撤销的覆盖条不进段')
	assert.ok(!activeIdsOf(revoked, 'qa').includes('HD-002'), '被撤销的覆盖条不在 active 列表')
	assert.equal(segment(revoked, 'qa').counts.global, 1, '段计数恢复为 1')
	assert.equal(filterWordsForView(revoked, { role: 'qa', isLead: false, now: NOW }).counts.hard.global, 1, '列表 hard 计数同步恢复')

	// ③ 审计：撤销条自身与被撤销的覆盖条都仍在列表里（status 过滤可查）。
	assert.ok(viewIdsOf(revoked, 'qa').includes('HD-003'), '撤销条自身要能在列表审计到')
	assert.ok(viewIdsOf(revoked, 'qa').includes('HD-002'), '被撤销的覆盖条要能在列表审计到')
	assert.deepEqual(
		filterWordsForView(revoked, { role: 'qa', isLead: false, status: 'revoked', now: NOW }).rows.map((row) => row.id),
		['HD-002'],
		'被撤销的覆盖条按 status=revoked 可查',
	)
	const revokerRow = filterWordsForView(revoked, { role: 'qa', isLead: false, now: NOW }).rows.find((row) => row.id === 'HD-003')
	assert.equal(revokerRow?.status, 'active', '撤销条自身仍是 active（纯撤销条不进段，只供列表审计）')
})

test('段形状两档逐行钉住（成员带 role 标记；lead 摘要 + 被挡行）', () => {
	const words = [
		word('HD-004', 'veto', { at: '2026-11-01T00:00:00.000Z', reason: '不许覆盖用户数据' }),
		word('HD-018', 'constraint', { at: '2026-11-02T00:00:00.000Z', text: '任务派给角色' }),
		word('HD-030', 'constraint', { at: '2026-11-03T00:00:00.000Z', scope: 'role:frontend-engineer', text: '颜色只用主题色' }),
	]
	const member = constraintLinesFor(words, { role: 'frontend-engineer', isLead: false, now: NOW, budget: { global: 3, role: 2 } })
	assert.deepEqual(member.lines, [
		'人的硬约束（生效：全局 2 / 本角色 1；原文用 human_words（action=list））：',
		'- [HD-030] 约束（role:frontend-engineer）：颜色只用主题色',
		'- [HD-004] 否决：不许覆盖用户数据',
		'- [HD-018] 约束：任务派给角色',
	])
	const lead = constraintLinesFor(words, { isLead: true, now: NOW, budget: { global: 3, role: 2 } })
	assert.deepEqual(lead.lines, [
		'人的硬约束（生效：全局 2 / 角色作用域 1 条·1 个角色；原文用 human_words（action=list））：',
		'- [HD-004] 否决：不许覆盖用户数据',
		'- [HD-018] 约束：任务派给角色',
		'- 角色作用域：frontend-engineer 1 条（human_words action=list 看全量）',
	])
	// 稳定性：同输入两次逐字相等
	assert.equal(member.lines.join('\n'), constraintLinesFor(words, { role: 'frontend-engineer', isLead: false, now: NOW, budget: { global: 3, role: 2 } }).lines.join('\n'))
})

test('filterWordsForView：成员只见 global + 本角色；scope / status / kind 过滤；counts.hard 与段头同口径', () => {
	const words = [
		word('HD-001', 'constraint', { text: '全局约束' }),
		word('HD-002', 'goal', { text: '全局目标' }),
		word('HD-003', 'constraint', { scope: 'role:qa', text: 'qa 约束' }),
		word('HD-004', 'constraint', { revokes: ['HD-001'], text: '纯撤销' }),
		word('HD-005', 'constraint', { scope: 'role:beta', text: 'beta 约束' }),
	]
	const member = filterWordsForView(words, { role: 'qa', isLead: false, now: NOW })
	assert.deepEqual(member.rows.map((row) => row.id).sort(), ['HD-001', 'HD-002', 'HD-003', 'HD-004'], '成员不见 beta 的角色条')
	assert.equal(member.counts.hard.global, 0, '段头同口径：HD-001 被 HD-004 撤销（revoked）⇒ 可见 global 硬约束为 0')
	assert.equal(member.counts.hard.role, 1)
	assert.equal(member.counts.global, 3)
	const revoked = filterWordsForView(words, { role: 'qa', isLead: false, status: 'revoked', now: NOW })
	assert.deepEqual(revoked.rows.map((row) => row.id), ['HD-001'])
	const scoped = filterWordsForView(words, { role: 'qa', isLead: false, scope: 'role:qa', now: NOW })
	assert.deepEqual(scoped.rows.map((row) => row.id), ['HD-003'])
	const goals = filterWordsForView(words, { role: 'qa', isLead: false, kind: 'goal', now: NOW })
	assert.deepEqual(goals.rows.map((row) => row.id), ['HD-002'])
	const lead = filterWordsForView(words, { isLead: true, now: NOW })
	assert.equal(lead.rows.length, 5, 'lead 全量')
})

test('兼容：旧记录与旧选择器逐字一致；合成账本按可见性现算（不钉固定 id）', () => {
	// 旧选择器（改造前 `memory-digest.js` 的 humanConstraintLines）原样复刻，作为**旧记录**的对照。
	const recency = (w) => {
		const at = typeof w?.at === 'string' ? Date.parse(w.at) : NaN
		const parsed = /^HD-(\d+)$/.exec(String(w?.id ?? ''))
		return { hasAt: Number.isFinite(at) ? 1 : 0, at: Number.isFinite(at) ? at : 0, idNumber: parsed === null ? -1 : Number(parsed[1]) }
	}
	const oldPick = (words) => {
		const rows = words
			.filter((w) => w?.kind === 'constraint' || w?.kind === 'veto')
			.sort((a, b) => {
				const ka = recency(a)
				const kb = recency(b)
				return kb.hasAt - ka.hasAt || kb.at - ka.at || kb.idNumber - ka.idNumber || String(b?.id ?? '').localeCompare(String(a?.id ?? ''))
			})
		const picked = rows.filter((w) => w.kind === 'veto').slice(0, 2)
		if (picked.length < 4) for (const w of rows) {
			if (picked.length >= 4) break
			if (w.kind !== 'veto') picked.push(w)
		}
		return picked
	}
	const lineOf = (w) => `- [${w.id}] ${w.kind === 'veto' ? '否决' : '约束'}：${w.kind === 'veto' ? String(w.reason || w.text || '') : String(w.text ?? '')}`
	// ① **旧记录**（无 scope / 无关系字段）：旧选择器与新算法逐字一致 —— 这是「旧单值条兼容」的真正落点。
	const legacy = [
		word('HD-001', 'veto', { reason: '旧否决', at: '2026-11-01T00:00:00.000Z' }),
		word('HD-002', 'constraint', { at: '2026-11-02T00:00:00.000Z' }),
		word('HD-003', 'constraint', { at: '2026-11-03T00:00:00.000Z' }),
		word('HD-004', 'constraint', { at: '2026-11-04T00:00:00.000Z' }),
		word('HD-005', 'constraint', { at: '2026-11-05T00:00:00.000Z' }),
	]
	assert.deepEqual(bodyLinesOf(constraintLinesFor(legacy, { isLead: true, now: NOW }).lines), oldPick(legacy).map(lineOf), '旧记录缺 scope ⇒ global，选择结果与旧口径逐字相同')

	// ② **合成账本**（自包含 fixture，不读本仓 `.ops/`）：global / role / scope 数组 / overrides /
	// supersedes / 纯 revoke / expired 七种形态各出现一次。期望值仍按可见性现算，不钉固定 id。
	const ledgerWords = [
		word('HD-001', 'veto', { at: '2026-11-01T00:00:00.000Z', reason: '不许覆盖用户数据' }),
		word('HD-002', 'constraint', { at: '2026-11-02T00:00:00.000Z', text: '会被 frontend 覆盖的全局条' }),
		word('HD-003', 'constraint', { at: '2026-11-03T00:00:00.000Z', text: '会被撤销的全局条' }),
		word('HD-004', 'constraint', { at: '2026-11-04T00:00:00.000Z', text: '会被取代的全局条' }),
		word('HD-005', 'constraint', { at: '2026-11-05T00:00:00.000Z', text: '全局约束五' }),
		word('HD-006', 'constraint', { at: '2026-11-06T00:00:00.000Z', scope: 'role:qa', text: 'qa 角色约束' }),
		word('HD-007', 'constraint', { at: '2026-11-07T00:00:00.000Z', scope: ['role:qa', 'role:reviewer'], text: 'qa+reviewer 共享约束' }),
		word('HD-008', 'constraint', { at: '2026-11-08T00:00:00.000Z', scope: 'role:frontend-engineer', overrides: ['HD-002'], text: 'frontend 覆盖全局条' }),
		word('HD-009', 'constraint', { at: '2026-11-09T00:00:00.000Z', revokes: ['HD-003'], text: '纯撤销条' }),
		word('HD-010', 'constraint', { at: '2026-11-10T00:00:00.000Z', expires_at: '2026-12-01T00:00:00.000Z', text: '已过期条' }),
		word('HD-011', 'constraint', { at: '2026-11-11T00:00:00.000Z', supersedes: ['HD-004'], text: '取代 HD-004' }),
		word('HD-012', 'constraint', { at: '2026-11-12T00:00:00.000Z', text: '最新全局约束' }),
	]
	const statuses = statusesOf(ledgerWords, { now: NOW })
	// fixture 自检：关系字段确实生效，避免断言建立在失效的 fixture 上。
	assert.equal(statuses.get('HD-003').status, 'revoked', 'fixture：纯撤销条 HD-009 撤销 HD-003')
	assert.equal(statuses.get('HD-004').status, 'superseded', 'fixture：HD-011 取代 HD-004')
	assert.equal(statuses.get('HD-010').status, 'expired', 'fixture：HD-010 已过期')
	const isPureRevoke = (w) => Array.isArray(w?.revokes) && w.revokes.length > 0 && !(Array.isArray(w?.supersedes) && w.supersedes.length > 0) && !(Array.isArray(w?.overrides) && w.overrides.length > 0)
	const eligible = ledgerWords.filter(
		(w) => (w?.kind === 'constraint' || w?.kind === 'veto') && typeof w?.id === 'string' && statuses.get(w.id)?.status === 'active' && !scopesOf(w).invalid && !isPureRevoke(w),
	)
	const globalWords = eligible.filter((w) => scopesOf(w).isGlobal)
	const globalVetoes = globalWords.filter((w) => w.kind === 'veto')
	const newestFirst = (a, b) => {
		const ka = recency(a)
		const kb = recency(b)
		return kb.hasAt - ka.hasAt || kb.at - ka.at || kb.idNumber - ka.idNumber || String(b?.id ?? '').localeCompare(String(a?.id ?? ''))
	}
	const globalConstraints = globalWords.filter((w) => w.kind === 'constraint').sort(newestFirst)
	const roleWords = eligible.filter((w) => !scopesOf(w).isGlobal)
	const lead = constraintLinesFor(ledgerWords, { isLead: true, now: NOW })
	const newest = globalConstraints[0]
	assert.ok(newest !== undefined, 'fixture 至少要有一条**可见全局** constraint 才能测')
	assert.equal(newest.id, 'HD-012', 'fixture：最新可见全局 constraint 是 HD-012')
	assert.ok(idsOf(lead.lines).includes(newest.id), 'lead 段要含最新可见全局 constraint ' + newest.id + '：\n' + lead.lines.join('\n'))
	assert.deepEqual(
		idsOf(lead.lines).filter((id) => globalVetoes.some((word) => word.id === id)).sort(),
		globalVetoes.map((word) => word.id).sort(),
		'全部可见全局 veto 都要在（veto 不占配额）：\n' + lead.lines.join('\n'),
	)
	const roleIds = [...new Set(roleWords.flatMap((w) => scopesOf(w).roles))].sort()
	assert.deepEqual(roleIds, ['frontend-engineer', 'qa', 'reviewer'], 'fixture：角色并集（含数组条）')
	assert.match(lead.lines[0], new RegExp(`生效：全局 ${globalWords.length} / 角色作用域 ${roleWords.length} 条·${roleIds.length} 个角色`), 'lead 段头按可见集现算：\n' + lead.lines.join('\n'))
	const dropped = Math.max(0, globalConstraints.length - 3)
	assert.ok(dropped > 0, 'fixture 要触发全局桶截断（4 条可见全局 constraint）')
	assert.match(lead.lines.join('\n'), new RegExp(`另有 ${dropped} 条全局约束未列出`), '被挡下的条数要显式写：\n' + lead.lines.join('\n'))
	// lead 段不列角色条正文；被撤销 / 被取代 / 过期 / 纯撤销的条都不进段。
	for (const word of roleWords) assert.ok(!lead.lines.join('\n').includes(`[${word.id}]`), 'lead 段不列角色条正文：' + word.id)
	for (const id of ['HD-003', 'HD-004', 'HD-009', 'HD-010']) assert.ok(!idsOf(lead.lines).includes(id), '不该进段的条进了 lead 段：' + id)
	assert.ok(globalWords.some((w) => w.id === 'HD-002'), 'overrides 只影响 frontend 视角，lead 的可见集仍含 HD-002（是否展示受全局桶预算）')
	// 成员视角：overrides 生效、数组条对两个角色都可见、任何档都不许混进不可见条。
	const frontend = constraintLinesFor(ledgerWords, { role: 'frontend-engineer', isLead: false, now: NOW })
	assert.ok(!idsOf(frontend.lines).includes('HD-002'), 'frontend 视角里被 overrides 的全局条要排除：\n' + frontend.lines.join('\n'))
	assert.ok(idsOf(frontend.lines).includes('HD-008'), 'frontend 自己的覆盖条要在段里')
	const qaView = constraintLinesFor(ledgerWords, { role: 'qa', isLead: false, now: NOW })
	assert.ok(idsOf(qaView.lines).includes('HD-006') && idsOf(qaView.lines).includes('HD-007'), 'qa 要看到单角色条与共享数组条')
	for (const role of ['qa', 'backend-engineer', 'frontend-engineer']) {
		const view = constraintLinesFor(ledgerWords, { role, isLead: false, now: NOW })
		const visible = filterWordsForView(ledgerWords, { role, isLead: false, status: 'active', now: NOW }).rows.filter((row) => row.kind === 'constraint' || row.kind === 'veto')
		const visibleIds = new Set(visible.map((row) => row.id))
		for (const id of idsOf(view.lines)) assert.ok(visibleIds.has(id), role + ' 段里混进了不可见条：' + id)
	}
})

test('planWordWrite：合法字段、未知角色、ref+role、跨 scope、overrides 指向、goal 带字段、expires 矩阵', () => {
	const words = [
		word('HD-001', 'constraint', { text: '全局约束' }),
		word('HD-002', 'constraint', { scope: 'role:qa', text: 'qa 约束' }),
		word('HD-003', 'veto', { reason: '全局否决' }),
		word('HD-004', 'goal', { text: '目标' }),
	]
	const roleIds = ['qa', 'reviewer']
	const ok = planWordWrite({ words, args: { kind: 'constraint', text: '新约束', scope: 'role:qa', supersedes: ['HD-002'] }, roleIds, now: NOW })
	assert.deepEqual(ok.fields, { scope: 'role:qa', supersedes: ['HD-002'] })
	assert.match(ok.hints.message, /supersedes \/ overrides/)
	assert.ok(Array.isArray(ok.hints.ids) && ok.hints.ids.length <= 5)
	// 未知角色
	assert.throws(() => planWordWrite({ words, args: { kind: 'constraint', scope: 'role:ghost' }, roleIds, now: NOW }), /不是现场角色/)
	// ref + role
	assert.throws(() => planWordWrite({ words, args: { kind: 'constraint', scope: 'role:qa', ref: 'P-20261201-abcd' }, roleIds, now: NOW }), /scope: global/)
	// 跨 scope supersedes
	assert.throws(() => planWordWrite({ words, args: { kind: 'constraint', scope: 'role:qa', supersedes: ['HD-001'] }, roleIds, now: NOW }), /同作用域/)
	// overrides：不存在 / 指向 role 条 / 在 global 条上
	assert.throws(() => planWordWrite({ words, args: { kind: 'constraint', scope: 'role:qa', overrides: ['HD-999'] }, roleIds, now: NOW }), /不在/)
	assert.throws(() => planWordWrite({ words, args: { kind: 'constraint', scope: 'role:qa', overrides: ['HD-002'] }, roleIds, now: NOW }), /只能指向 global/)
	assert.throws(() => planWordWrite({ words, args: { kind: 'constraint', overrides: ['HD-001'] }, roleIds, now: NOW }), /role:<id>/)
	// goal 带字段
	assert.throws(() => planWordWrite({ words, args: { kind: 'goal', scope: 'role:qa' }, roleIds, now: NOW }), /constraint \/ veto/)
	assert.throws(() => planWordWrite({ words, args: { kind: 'goal', text: 'x', supersedes: ['HD-001'] }, roleIds, now: NOW }), /constraint \/ veto/)
	// 目标不存在 / 目标不是硬约束
	assert.throws(() => planWordWrite({ words, args: { kind: 'constraint', supersedes: ['HD-004'] }, roleIds, now: NOW }), /只指向 constraint \/ veto/)
	// expires_at：非法拒收；早于 now 只告警
	assert.throws(() => planWordWrite({ words, args: { kind: 'constraint', expires_at: '坏时刻' }, roleIds, now: NOW }), /ISO/)
	const past = planWordWrite({ words, args: { kind: 'constraint', expires_at: '2026-12-01T00:00:00.000Z' }, roleIds, now: NOW })
	assert.equal(past.fields.expires_at, '2026-12-01T00:00:00.000Z')
	assert.ok(past.warnings.some((line) => line.includes('一落库即过期')), '过期只告警：' + past.warnings.join(' / '))
	// conflictHints：只提示生效范围内同类且 active 的条
	const hints = planWordWrite({ words, args: { kind: 'constraint', text: '新的全局约束' }, roleIds, now: NOW })
	assert.deepEqual(hints.hints.ids.sort(), ['HD-001', 'HD-002'], '同类（constraint）且 active；veto / goal 不进提示')
	assert.equal(hints.hints.total, 2)
})

test('数组可见性：多角色条对列出的每个角色可见、未列出的不可见；lead 正文只列全局', () => {
	const words = [
		word('HD-001', 'constraint', { text: '全局约束' }),
		word('HD-002', 'constraint', { scope: ['role:alpha', 'role:beta'], text: 'a+b 的约束' }),
		word('HD-003', 'constraint', { scope: 'role:gamma', text: 'gamma 的约束' }),
	]
	const alpha = constraintLinesFor(words, { role: 'alpha', isLead: false, now: NOW })
	assert.deepEqual(idsOf(alpha.lines).sort(), ['HD-001', 'HD-002'])
	assert.ok(alpha.lines.some((line) => line.includes('约束（role:alpha / role:beta）：a+b 的约束')), '数组条的行标记用 / 连接：\n' + alpha.lines.join('\n'))
	const beta = constraintLinesFor(words, { role: 'beta', isLead: false, now: NOW })
	assert.ok(idsOf(beta.lines).includes('HD-002'), 'beta 也可见')
	assert.ok(!idsOf(beta.lines).includes('HD-003'), '未列出的角色条不可见')
	const gamma = constraintLinesFor(words, { role: 'gamma', isLead: false, now: NOW })
	assert.deepEqual(idsOf(gamma.lines).sort(), ['HD-001', 'HD-003'])
	const lead = constraintLinesFor(words, { isLead: true, now: NOW })
	assert.deepEqual(idsOf(lead.lines), ['HD-001'], 'lead 正文不列角色条')
	assert.match(lead.lines[0], /角色作用域 2 条·3 个角色/)
	assert.match(lead.lines.join('\n'), /alpha 1 条 \/ beta 1 条 \/ gamma 1 条/, 'lead 摘要按 membership 列角色')
})

test('计数按 word：一条多角色只 +1；lead 摘要按 membership（合计可大于 counts.role）', () => {
	const words = [
		word('HD-010', 'constraint', { scope: ['role:a', 'role:b'], at: '2026-11-01T00:00:00.000Z' }),
		word('HD-011', 'constraint', { scope: 'role:a', at: '2026-11-02T00:00:00.000Z' }),
		word('HD-012', 'veto', { scope: ['role:a', 'role:c'], reason: '否决', at: '2026-11-03T00:00:00.000Z' }),
	]
	const memberA = constraintLinesFor(words, { role: 'a', isLead: false, now: NOW })
	assert.equal(memberA.counts.role, 3, '三条角色条，多角色条只算 1 条')
	assert.match(memberA.lines[0], /本角色 3/)
	const tight = constraintLinesFor(words, { role: 'a', isLead: false, now: NOW, budget: { global: 3, role: 1 } })
	assert.equal(tight.dropped.role, 1, 'dropped.role 同 word 口径（两条非 veto 角色条，桶 1 ⇒ 挡 1 条）')
	const lead = constraintLinesFor(words, { isLead: true, now: NOW })
	assert.equal(lead.counts.role, 3, 'lead counts.role 也按条')
	assert.equal(lead.counts.roles, 3, 'counts.roles = 角色 id 并集大小')
	assert.match(lead.lines[0], /角色作用域 3 条·3 个角色/)
	const summary = lead.lines.find((line) => line.startsWith('- 角色作用域'))
	assert.match(summary, /a 3 条/)
	assert.match(summary, /b 1 条/)
	assert.match(summary, /c 1 条/)
})

test('排序：单角色条先于多角色条（再 veto、时间）', () => {
	const words = [
		word('HD-020', 'constraint', { at: '2026-12-01T00:00:00.000Z', scope: ['role:a', 'role:b'] }),
		word('HD-021', 'constraint', { at: '2026-11-01T00:00:00.000Z', scope: 'role:a' }),
		word('HD-022', 'veto', { at: '2026-12-02T00:00:00.000Z', scope: ['role:a', 'role:b'], reason: '否决' }),
		word('HD-023', 'constraint', { at: '2026-12-03T00:00:00.000Z' }),
	]
	const view = constraintLinesFor(words, { role: 'a', isLead: false, now: NOW, budget: { global: 5, role: 5 } })
	assert.deepEqual(idsOf(view.lines), ['HD-021', 'HD-022', 'HD-020', 'HD-023'], '单角色 > 双角色；同角色数内 veto 先于 constraint')
})

test('overrides 在数组条上对列出的每个角色生效，第三个角色不受影响', () => {
	const words = [
		word('HD-030', 'constraint', { text: '全局约束' }),
		word('HD-031', 'constraint', { scope: ['role:a', 'role:b'], overrides: ['HD-030'], text: 'a+b 覆盖' }),
		word('HD-032', 'constraint', { scope: 'role:c', text: 'c 的约束' }),
	]
	for (const role of ['a', 'b']) {
		const view = constraintLinesFor(words, { role, isLead: false, now: NOW })
		assert.ok(!idsOf(view.lines).includes('HD-030'), role + ' 视角里被覆盖的全局条要排除：\n' + view.lines.join('\n'))
		assert.ok(idsOf(view.lines).includes('HD-031'))
	}
	const c = constraintLinesFor(words, { role: 'c', isLead: false, now: NOW })
	assert.ok(idsOf(c.lines).includes('HD-030'), '第三个角色不受影响')
	assert.ok(!idsOf(c.lines).includes('HD-031'))
	const lead = constraintLinesFor(words, { isLead: true, now: NOW })
	assert.ok(idsOf(lead.lines).includes('HD-030'), 'lead 不受影响')
	assert.match(lead.lines[0], /角色作用域 2 条·3 个角色/)
})

test('planWordWrite 数组形状：含 global / 空 / 未知角色 / 非字符串拒收；去重后仍按数组落盘', () => {
	const words = [word('HD-050', 'constraint')]
	const roleIds = ['a', 'b']
	assert.throws(() => planWordWrite({ words, args: { kind: 'constraint', scope: ['role:a', 'global'] }, roleIds, now: NOW }), /global/)
	assert.throws(() => planWordWrite({ words, args: { kind: 'constraint', scope: [] }, roleIds, now: NOW }), /scope|作用域/)
	assert.throws(() => planWordWrite({ words, args: { kind: 'constraint', scope: ['role:a', 'role:ghost'] }, roleIds, now: NOW }), /不是现场角色/)
	assert.throws(() => planWordWrite({ words, args: { kind: 'constraint', scope: ['role:a', 42] }, roleIds, now: NOW }), /scope|形状/)
	const deduped = planWordWrite({ words, args: { kind: 'constraint', scope: ['role:a', 'role:a'] }, roleIds, now: NOW })
	assert.deepEqual(deduped.fields.scope, ['role:a'], '去重后只剩 1 个仍按数组落盘')
	assert.deepEqual(planWordWrite({ words, args: { kind: 'constraint', scope: ['role:b', 'role:a'] }, roleIds, now: NOW }).fields.scope, ['role:b', 'role:a'], '保留调用方顺序')
	assert.throws(() => planWordWrite({ words, args: { kind: 'constraint', scope: ['role:a'], ref: 'P-20261201-abcd' }, roleIds, now: NOW }), /scope: global/)
})

test('supersedes / revokes 在数组口径下按作用域集合比较（换序算相等）', () => {
	const words = [
		word('HD-040', 'constraint', { scope: ['role:a', 'role:b'] }),
		word('HD-041', 'constraint', { scope: 'role:a' }),
	]
	const roleIds = ['a', 'b']
	const sameSet = planWordWrite({ words, args: { kind: 'constraint', scope: ['role:b', 'role:a'], supersedes: ['HD-040'] }, roleIds, now: NOW })
	assert.deepEqual(sameSet.fields.scope, ['role:b', 'role:a'])
	assert.throws(
		() => planWordWrite({ words, args: { kind: 'constraint', scope: 'role:a', supersedes: ['HD-040'] }, roleIds, now: NOW }),
		(error) => /同作用域/.test(error.message) && /global 纯撤销条|overrides/.test(error.message),
		'集合不等要拒收并指路',
	)
	assert.throws(() => planWordWrite({ words, args: { kind: 'constraint', scope: 'role:a', revokes: ['HD-040'] }, roleIds, now: NOW }), /同作用域|只能撤销/)
	const globalRevoke = planWordWrite({ words, args: { kind: 'constraint', revokes: ['HD-040'] }, roleIds, now: NOW })
	assert.deepEqual(globalRevoke.fields.revokes, ['HD-040'], 'global 条可撤销任意 scope')
	const single = planWordWrite({ words, args: { kind: 'constraint', scope: 'role:a', supersedes: ['HD-041'] }, roleIds, now: NOW })
	assert.deepEqual(single.fields.scope, 'role:a', '单值 vs 单值仍相等')
})

test('parseScopeFilter：all / 单值 / 数组；含 all 混写、空数组、坏元素拒收', () => {
	assert.deepEqual(parseScopeFilter(undefined), { filter: 'all', values: [], invalid: false })
	assert.deepEqual(parseScopeFilter('all'), { filter: 'all', values: [], invalid: false })
	assert.deepEqual(parseScopeFilter('global'), { filter: 'set', values: ['global'], invalid: false })
	assert.deepEqual(parseScopeFilter('role:qa'), { filter: 'set', values: ['role:qa'], invalid: false })
	assert.deepEqual(parseScopeFilter(['role:qa', 'global']), { filter: 'set', values: ['role:qa', 'global'], invalid: false })
	assert.deepEqual(parseScopeFilter(['role:qa', 'role:qa']), { filter: 'set', values: ['role:qa'], invalid: false }, '数组去重')
	for (const bad of [[], ['all'], ['all', 'role:qa'], ['role:qa', 42], 'ROLE:qa', 42]) {
		assert.equal(parseScopeFilter(bad).invalid, true, JSON.stringify(bad) + ' 应拒收')
	}
})

test('filterWordsForView：scope 传数组按交集命中', () => {
	const words = [
		word('HD-060', 'constraint', { scope: ['role:a', 'role:b'] }),
		word('HD-061', 'constraint', { scope: 'role:c' }),
		word('HD-062', 'constraint'),
	]
	const lead = filterWordsForView(words, { isLead: true, scope: ['role:a', 'role:c'], now: NOW })
	assert.deepEqual(lead.rows.map((row) => row.id), ['HD-060', 'HD-061'], '与请求集合有交集即命中')
	const memberA = filterWordsForView(words, { role: 'a', isLead: false, scope: ['role:a'], now: NOW })
	assert.deepEqual(memberA.rows.map((row) => row.id), ['HD-060'])
})
