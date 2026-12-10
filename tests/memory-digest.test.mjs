import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { invalidateMemoryDigest, memoryDigestFor } from '../lib/memory-digest.js'
import { scopesOf, statusesOf } from '../lib/human-constraints.js'
import { serializeMemory } from '../lib/memory-store.js'
import { formatPlan } from '../lib/plan-store.js'

const base = {
	id: 'M-3f9a2c1b',
	kind: 'pitfall',
	at: '2026-12-01',
	confidence: 'high',
	tags: ['build'],
	evidence: 'package.json#L24',
	source: 'lead',
	status: 'active',
	reviewed: 1,
	supersedes: [],
	text: '改前端片段后先 build:client 再跑测试。',
}

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), 'dsh-memory-digest-'))
	const project = join(root, '.dsh/team-ops/memory/project.md')
	const role = join(root, '.dsh/team-ops/memory/roles/qa.md')
	const userHome = join(root, 'dsh-home')
	const user = join(userHome, 'team-ops/memory/user.md')
	await mkdir(join(root, '.dsh/team-ops/memory/roles'), { recursive: true })
	await mkdir(join(userHome, 'team-ops/memory'), { recursive: true })
	await writeFile(project, serializeMemory([base]), 'utf8')
	await writeFile(role, serializeMemory([{ ...base, id: 'M-11111111', kind: 'fact', text: 'QA 自己的角色经验。', reviewed: 0 }], '角色记忆'), 'utf8')
	await writeFile(user, serializeMemory([{ ...base, id: 'M-22222222', kind: 'convention', evidence: 'HD-007', text: '用户级通用约定。' }], '用户记忆'), 'utf8')
	return { root, project, role, user, userHome }
}

test('成员段：只有索引/指针，不展开条目正文', async () => {
	const { root, userHome } = await fixture()
	const previous = process.env.DSH_HOME
	process.env.DSH_HOME = userHome
	try {
		const text = memoryDigestFor(root, { role: 'qa', isLead: false })
		// 索引行只给计数；段内不再有 `- [M-...]` 条目正文（ADR-002 决策 1/3）。
		assert.match(text, /项目记忆 1 条/)
		assert.match(text, /本角色 1 条/)
		assert.match(text, /team_memory recall/)
		assert.match(text, /【常驻段结束】/)
		assert.ok(!/^- \[M-/m.test(text), '段里不许出现条目正文：\n' + text)
		assert.ok(!text.includes('QA 自己的角色经验'), '本角色条目正文不进段：\n' + text)
		assert.ok(!text.includes('改前端片段'), '项目条目正文不进段：\n' + text)
		assert.ok(!text.includes('用户级通用约定'), '成员档不读用户级：\n' + text)
		assert.ok(text.length <= 1400)
	} finally {
		if (previous === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previous
		await rm(root, { recursive: true, force: true })
	}
})

test('lead 段：用户级只给计数，不展开任何条目正文', async () => {
	const { root, userHome } = await fixture()
	const previous = process.env.DSH_HOME
	process.env.DSH_HOME = userHome
	try {
		const text = memoryDigestFor(root, { isLead: true })
		assert.match(text, /用户级 1 条/)
		assert.match(text, /项目记忆 1 条/)
		assert.match(text, /team_memory recall/)
		assert.ok(!/^- \[M-/m.test(text), '段里不许出现条目正文：\n' + text)
		assert.ok(!text.includes('用户级通用约定'), '用户级条目正文不进段：\n' + text)
		assert.ok(!text.includes('QA 自己的角色经验'), 'lead 档不读角色条目：\n' + text)
	} finally {
		if (previous === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previous
		await rm(root, { recursive: true, force: true })
	}
})

test('记忆段：缓存 15 秒，写路径失效后索引跟着新条数变', async () => {
	const { root, project, userHome } = await fixture()
	const previous = process.env.DSH_HOME
	process.env.DSH_HOME = userHome
	try {
		const first = memoryDigestFor(root, { role: 'qa', isLead: false })
		// 夹具改成 2 条（原 1 条 + 新条）：段里不展开正文，判据只能是索引里的条数。
		await writeFile(project, serializeMemory([base, { ...base, id: 'M-33333333', at: '2026-12-02', text: '新写入的条目。' }]), 'utf8')
		const cached = memoryDigestFor(root, { role: 'qa', isLead: false })
		assert.equal(cached, first)
		invalidateMemoryDigest(root)
		const fresh = memoryDigestFor(root, { role: 'qa', isLead: false })
		assert.notEqual(fresh, first, '失效后段文本要跟着新条数变')
		assert.match(fresh, /项目记忆 2 条/, '失效后要看到新条数：\n' + fresh)
	} finally {
		if (previous === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previous
		await rm(root, { recursive: true, force: true })
	}
})

test('记忆段：没有文件返回空串，不注册空段', async () => {
	const root = await mkdtemp(join(tmpdir(), 'dsh-memory-empty-'))
	const previous = process.env.DSH_HOME
	process.env.DSH_HOME = join(root, 'dsh-home')
	try {
		assert.equal(memoryDigestFor(root, { role: 'qa', isLead: false }), '')
	} finally {
		if (previous === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previous
		await rm(root, { recursive: true, force: true })
	}
})

test('记忆段：人的约束进段，且排在 recall 指针之前（条目正文不进段）', async () => {
	const { root, userHome } = await fixture()
	const previous = process.env.DSH_HOME
	process.env.DSH_HOME = userHome
	try {
		await mkdir(join(root, '.ops'), { recursive: true })
		await writeFile(join(root, '.ops/human.json'), JSON.stringify({ version: 1, seq: 1, words: [
			{ id: 'HD-003', kind: 'constraint', text: '对外发布前必须问人。', by: 'agent', at: '2026-12-01' },
			{ id: 'HD-004', kind: 'veto', text: '不要覆盖用户数据。', reason: '会丢数据。', by: 'agent', at: '2026-12-01' },
		] }), 'utf8')
		invalidateMemoryDigest(root)
		const text = memoryDigestFor(root, { role: 'qa', isLead: false })
		assert.match(text, /人的硬约束（生效：全局 2 \/ 本角色 0；原文用 human_words（action=list））：/)
		assert.match(text, /HD-003/)
		assert.match(text, /HD-004/)
		assert.ok(!/^- \[HD-\d+\] (?:约束|否决)（role:/.test(text), '全局条不带 role 标记：\n' + text)
		assert.ok(text.indexOf('人的硬约束') < text.indexOf('team_memory recall'), '人的硬约束排在 recall 指针之前：\n' + text)
		assert.ok(!text.includes('[M-'), '条目正文不进段：\n' + text)
	} finally {
		if (previous === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previous
		await rm(root, { recursive: true, force: true })
	}
})

test('记忆段：当前计划步进段，不把计划正文铺进提示词', async () => {
	const root = await mkdtemp(join(tmpdir(), 'dsh-memory-plan-'))
	const previous = process.env.DSH_HOME
	process.env.DSH_HOME = join(root, 'dsh-home')
	try {
		await mkdir(join(root, 'docs/team/plans'), { recursive: true })
		const plan = {
			id: 'P-20261201-a1b2', status: 'running', objective: '把 x 做成可折叠', approvedBy: 'HD-001', approvedAt: '2026-12-01T10:00:00Z', createdAt: '2026-12-01T09:00:00Z', riskClass: 'A', actions: [], maxSteps: 8, maxFailures: 1, maxHours: 8, maxRoundsPerSession: 8, writeScopes: ['docs/x.md'],
			steps: [{ done: false, id: 'S1', title: '拆出状态', acceptance: 'npm test 全绿', writeScopes: ['docs/x.md'], depends: [], task: '', evidence: '' }],
		}
		await writeFile(join(root, 'docs/team/plans/P-20261201-a1b2.md'), formatPlan(plan), 'utf8')
		invalidateMemoryDigest(root)
		const text = memoryDigestFor(root, { isLead: true })
		assert.match(text, /P-20261201-a1b2/)
		assert.match(text, /第 1\/1 步/)
		assert.match(text, /npm test 全绿/)
	} finally {
		if (previous === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previous
		await rm(root, { recursive: true, force: true })
	}
})

test('记忆段：人的约束取最新 4 条，veto 优先保留，末尾有常驻段结束哨兵', async () => {
	const { root, userHome } = await fixture()
	const previous = process.env.DSH_HOME
	process.env.DSH_HOME = userHome
	try {
		await mkdir(join(root, '.ops'), { recursive: true })
		const constraints = [1, 2, 3, 4, 5, 6].map((index) => ({
			id: 'HD-10' + index, kind: 'constraint', text: '约束 ' + index, by: 'agent', at: `2026-11-0${index}T00:00:00.000Z`,
		}))
		await writeFile(join(root, '.ops/human.json'), JSON.stringify({ version: 1, seq: 7, words: [
			...constraints,
			{ id: 'HD-007', kind: 'veto', text: '旧否决', reason: '不可逆', by: 'agent', at: '2026-10-01T00:00:00.000Z' },
		] }), 'utf8')
		invalidateMemoryDigest(root)
		const text = memoryDigestFor(root, { role: 'qa', isLead: false })
		const picked = text.match(/^- \[HD-\d+\] (?:约束|否决)：/gm) ?? []
		assert.equal(picked.length, 4, '人的约束最多 4 条：' + picked.join(' / '))
		assert.ok(text.includes('[HD-106]'), '最新约束 HD-106 要在：' + text)
		assert.ok(text.includes('[HD-105]') && text.includes('[HD-104]'), '次新约束要在')
		assert.ok(!text.includes('[HD-101]') && !text.includes('[HD-102]') && !text.includes('[HD-103]'), '最旧三条约束不许再进：' + text)
		assert.ok(text.includes('[HD-007]') && text.includes('否决：不可逆'), 'veto 必须保留（哪怕更早）')
		const order = ['HD-007', 'HD-106', 'HD-105', 'HD-104'].map((id) => text.indexOf('[' + id + ']'))
		assert.deepEqual([...order].sort((a, b) => a - b), order, '输出顺序要稳定：veto 在前，其余按时间倒序')
		assert.match(text, /另有 3 条未列出：全局 3 \/ 本角色 0/, '被挡下的 3 条要显式计数：\n' + text)
		assert.ok(text.trimEnd().endsWith('【常驻段结束】'), '段非空时末尾要有常驻段结束哨兵')
	} finally {
		if (previous === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previous
		await rm(root, { recursive: true, force: true })
	}
})

test('记忆段：无 at 的约束按 HD 编号数值倒序', async () => {
	const { root, userHome } = await fixture()
	const previous = process.env.DSH_HOME
	process.env.DSH_HOME = userHome
	try {
		await mkdir(join(root, '.ops'), { recursive: true })
		await writeFile(join(root, '.ops/human.json'), JSON.stringify({ version: 1, seq: 3, words: [
			{ id: 'HD-101', kind: 'constraint', text: '编号一百零一', by: 'agent' },
			{ id: 'HD-103', kind: 'constraint', text: '编号一百零三', by: 'agent' },
			{ id: 'HD-102', kind: 'constraint', text: '编号一百零二', by: 'agent' },
		] }), 'utf8')
		invalidateMemoryDigest(root)
		const text = memoryDigestFor(root, { role: 'qa', isLead: false })
		const positions = ['HD-103', 'HD-102', 'HD-101'].map((id) => text.indexOf('[' + id + ']'))
		assert.deepEqual([...positions].sort((a, b) => a - b), positions, '无 at 时按编号数值倒序：' + text)
	} finally {
		if (previous === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previous
		await rm(root, { recursive: true, force: true })
	}
})

test('记忆段：合成账本 digest 按可见性现算（最新全局 constraint / 全部全局 veto，不钉固定 id）', async () => {
	const root = await mkdtemp(join(tmpdir(), 'dsh-memory-human-live-'))
	const previous = process.env.DSH_HOME
	process.env.DSH_HOME = join(root, 'dsh-home')
	// 合成账本（临时 workspace，不读本仓 `.ops/`）：global / role / scope 数组 / overrides /
	// supersedes / 纯 revoke / expired 七种形态各出现一次；期望值仍按可见性现算。
	const words = [
		{ id: 'HD-001', kind: 'veto', reason: '不许覆盖用户数据', by: 'agent', at: '2026-11-01T00:00:00.000Z' },
		{ id: 'HD-002', kind: 'constraint', text: '会被 frontend 覆盖的全局条', by: 'agent', at: '2026-11-02T00:00:00.000Z' },
		{ id: 'HD-003', kind: 'constraint', text: '会被撤销的全局条', by: 'agent', at: '2026-11-03T00:00:00.000Z' },
		{ id: 'HD-004', kind: 'constraint', text: '会被取代的全局条', by: 'agent', at: '2026-11-04T00:00:00.000Z' },
		{ id: 'HD-005', kind: 'constraint', text: '全局约束五', by: 'agent', at: '2026-11-05T00:00:00.000Z' },
		{ id: 'HD-006', kind: 'constraint', scope: 'role:qa', text: 'qa 角色约束', by: 'agent', at: '2026-11-06T00:00:00.000Z' },
		{ id: 'HD-007', kind: 'constraint', scope: ['role:qa', 'role:reviewer'], text: 'qa+reviewer 共享约束', by: 'agent', at: '2026-11-07T00:00:00.000Z' },
		{ id: 'HD-008', kind: 'constraint', scope: 'role:frontend-engineer', overrides: ['HD-002'], text: 'frontend 覆盖全局条', by: 'agent', at: '2026-11-08T00:00:00.000Z' },
		{ id: 'HD-009', kind: 'constraint', revokes: ['HD-003'], text: '纯撤销条', by: 'agent', at: '2026-11-09T00:00:00.000Z' },
		{ id: 'HD-010', kind: 'constraint', expires_at: '2026-12-01T00:00:00.000Z', text: '已过期条', by: 'agent', at: '2026-11-10T00:00:00.000Z' },
		{ id: 'HD-011', kind: 'constraint', supersedes: ['HD-004'], text: '取代 HD-004', by: 'agent', at: '2026-11-11T00:00:00.000Z' },
		{ id: 'HD-012', kind: 'constraint', text: '最新全局约束', by: 'agent', at: '2026-11-12T00:00:00.000Z' },
	]
	await mkdir(join(root, '.ops'), { recursive: true })
	await writeFile(join(root, '.ops/human.json'), JSON.stringify({ version: 1, seq: words.length, words }), 'utf8')
	try {
		invalidateMemoryDigest(root)
		const text = memoryDigestFor(root, { isLead: true })
		// 期望值从 fixture **按可见性现算**：不钉死任何 HD id 的选择结果（只钉 fixture 自检与段头计数）。
		const statuses = statusesOf(words, { now: Date.now() })
		assert.equal(statuses.get('HD-003').status, 'revoked', 'fixture：纯撤销条 HD-009 撤销 HD-003')
		assert.equal(statuses.get('HD-004').status, 'superseded', 'fixture：HD-011 取代 HD-004')
		assert.equal(statuses.get('HD-010').status, 'expired', 'fixture：HD-010 已过期')
		const isPureRevoke = (word) => Array.isArray(word?.revokes) && word.revokes.length > 0 && !(Array.isArray(word?.supersedes) && word.supersedes.length > 0) && !(Array.isArray(word?.overrides) && word.overrides.length > 0)
		const eligible = words.filter(
			(word) => (word?.kind === 'constraint' || word?.kind === 'veto') && typeof word?.id === 'string' && statuses.get(word.id)?.status === 'active' && !scopesOf(word).invalid && !isPureRevoke(word),
		)
		const globalWords = eligible.filter((word) => scopesOf(word).isGlobal)
		const globalVetoes = globalWords.filter((word) => word.kind === 'veto')
		const roleWords = eligible.filter((word) => !scopesOf(word).isGlobal)
		const roleIds = [...new Set(roleWords.flatMap((word) => scopesOf(word).roles))].sort()
		assert.deepEqual(roleIds, ['frontend-engineer', 'qa', 'reviewer'], 'fixture：角色并集（含数组条）')
		const newestFirst = (a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')) || String(b.id ?? '').localeCompare(String(a.id ?? ''))
		const newest = globalWords.filter((word) => word.kind === 'constraint').sort(newestFirst)[0]
		assert.ok(newest !== undefined, 'fixture 至少要有一条**可见全局** constraint 才能测')
		assert.equal(newest.id, 'HD-012', 'fixture：最新可见全局 constraint 是 HD-012')
		assert.ok(text.includes('[' + newest.id + ']'), 'digest 要含最新可见全局 constraint ' + newest.id + '：\n' + text)
		for (const veto of globalVetoes) assert.ok(text.includes('[' + veto.id + ']'), '可见全局 veto 都要在：' + veto.id + '\n' + text)
		// 计数也按可见集现算（不钉死条数：新增/撤销一条不该让本用例无故变红）。
		assert.match(text, new RegExp(`生效：全局 ${globalWords.length} / 角色作用域 ${roleWords.length} 条·${roleIds.length} 个角色`), 'digest 的段头计数与 fixture 现算一致：\n' + text)
		const dropped = Math.max(0, globalWords.filter((word) => word.kind === 'constraint').length - 3)
		assert.ok(dropped > 0, 'fixture 要触发全局桶截断（4 条可见全局 constraint）')
		assert.match(text, new RegExp(`另有 ${dropped} 条全局约束未列出`), '被挡下的条数要显式写：\n' + text)
		// lead 段不列角色条正文（角色条只给列出的角色）；也不出现任何不可见条 id。
		for (const word of roleWords) assert.ok(!text.includes('[' + word.id + ']'), 'lead 段不列角色条正文：' + word.id)
		const visibleIds = new Set([...globalWords, ...roleWords].map((word) => word.id))
		for (const match of text.matchAll(/^- \[(HD-\d{3})\]/gm)) assert.ok(visibleIds.has(match[1]), 'digest 混进了不可见条：' + match[1] + '\n' + text)
		for (const id of ['HD-003', 'HD-004', 'HD-009', 'HD-010']) assert.ok(!text.includes('[' + id + ']'), '被撤销 / 被取代 / 过期 / 纯撤销条不进段：' + id + '\n' + text)
		assert.ok(globalWords.some((word) => word.id === 'HD-002'), 'overrides 只影响 frontend 视角，lead 的可见集仍含 HD-002（是否展示受全局桶预算）')
		assert.ok(text.trimEnd().endsWith('【常驻段结束】'), 'digest 末尾要有常驻段结束哨兵')
		assert.ok(!/^- \[M-/m.test(text), '合成工作区也不许有条目正文：\n' + text)
	} finally {
		if (previous === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previous
		await rm(root, { recursive: true, force: true })
	}
})

test('条目正文不再进段：撑满夹具下成员与 lead 都只给索引计数', async () => {
	const root = await mkdtemp(join(tmpdir(), 'dsh-memory-budget-'))
	const userHome = join(root, 'dsh-home')
	const previous = process.env.DSH_HOME
	process.env.DSH_HOME = userHome
	await mkdir(join(root, '.dsh/team-ops/memory/roles'), { recursive: true })
	await mkdir(join(root, '.ops'), { recursive: true })
	await mkdir(join(userHome, 'team-ops/memory'), { recursive: true })
	const longText = (marker) => marker + '：' + '这是一条用于把预算撑满的长记忆。'.repeat(12)
	try {
		// 项目条目 5 条长条目（旧实现会把正文铺进段里；新实现只该数出 5）
		const projectEntries = [1, 2, 3, 4, 5].map((n) => ({ ...base, id: 'M-aaaaaa0' + n, at: '2026-12-0' + n, text: longText('项目条目 ' + n) }))
		await writeFile(join(root, '.dsh/team-ops/memory/project.md'), serializeMemory(projectEntries), 'utf8')
		// 本角色两条 + 别的角色一条：只数本角色的两条，且两条正文都不进段
		await writeFile(join(root, '.dsh/team-ops/memory/roles/qa.md'), serializeMemory([
			{ ...base, id: 'M-bbbbbb01', at: '2026-12-01', text: 'QA 自己的角色经验（预算压力下也必须留下）。' },
			{ ...base, id: 'M-bbbbbb02', at: '2026-12-01', text: 'QA 的第二条角色经验。' },
		], '角色记忆'), 'utf8')
		await writeFile(join(root, '.dsh/team-ops/memory/roles/reviewer.md'), serializeMemory([{ ...base, id: 'M-cccccc01', at: '2026-12-01', text: '评审员的角色经验，不该出现在 qa 的段里。' }], '角色记忆'), 'utf8')
		// 用户级一条：lead 档只给计数
		await writeFile(join(userHome, 'team-ops/memory/user.md'), serializeMemory([{ ...base, id: 'M-dddddd01', kind: 'convention', evidence: 'HD-007', text: '用户级通用约定。' }], '用户记忆'), 'utf8')
		// 人的硬约束：4 条长约束（占满 body 的前半段，但恒不展开条目）
		const words = [1, 2, 3, 4].map((n) => ({ id: 'HD-10' + n, kind: 'constraint', text: longText('人的约束 ' + n), by: 'agent', at: '2026-12-01' }))
		await writeFile(join(root, '.ops/human.json'), JSON.stringify({ version: 1, seq: words.length, words }), 'utf8')
		invalidateMemoryDigest(root)
		const member = memoryDigestFor(root, { role: 'qa', isLead: false })
		const lead = memoryDigestFor(root, { isLead: true })
		for (const [label, text] of [['成员', member], ['lead', lead]]) {
			assert.ok(!/^- \[M-/m.test(text), label + '段不许出现条目正文：\n' + text)
			assert.ok(text.includes('开工前用 team_memory recall 取经验'), label + '段要有 recall 指针：\n' + text)
			assert.ok(text.trimEnd().endsWith('【常驻段结束】'), label + '段末尾要有常驻段结束哨兵')
			assert.ok(text.length <= 1400, label + '段仍受 DIGEST_MAX 约束，实际 ' + text.length)
			assert.match(text, /项目记忆 5 条/, label + '段索引要数出 5 条项目记忆：\n' + text)
		}
		assert.match(member, /人的硬约束（生效：全局 4 \/ 本角色 0；原文用 human_words（action=list））：/, '成员段头计数按可见集算：\n' + member)
		assert.match(member, /另有 1 条未列出：全局 1 \/ 本角色 0/, '全局桶 3 ⇒ 4 条里挡下 1 条并显式写：\n' + member)
		assert.match(member, /本角色 2 条/, '成员档第二格是本角色计数：\n' + member)
		assert.ok(!member.includes('用户级'), '成员档不读用户级：\n' + member)
		assert.match(lead, /用户级 1 条/, 'lead 档第二格是用户级计数：\n' + lead)
		assert.ok(!lead.includes('本角色'), 'lead 档不读角色条目：\n' + lead)
	} finally {
		if (previous === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previous
		await rm(root, { recursive: true, force: true })
	}
})

test('超预算：先砍计划，指针与哨兵不被截断', async () => {
	const root = await mkdtemp(join(tmpdir(), 'dsh-memory-overbudget-'))
	const previous = process.env.DSH_HOME
	process.env.DSH_HOME = join(root, 'dsh-home')
	await mkdir(join(root, '.ops'), { recursive: true })
	await mkdir(join(root, 'docs/team/plans'), { recursive: true })
	// 4 条超长 HD（各约 400 字）：按前提 A 的极端情形，能把 1400 的防御上限撑爆。
	const longText = (marker) => marker + '：' + '人的决定写得很长。'.repeat(60)
	try {
		const words = [1, 2, 3, 4].map((n) => ({ id: 'HD-10' + n, kind: 'constraint', text: longText('人的约束 ' + n), by: 'agent', at: '2026-12-01' }))
		await writeFile(join(root, '.ops/human.json'), JSON.stringify({ version: 1, seq: words.length, words }), 'utf8')
		const plan = {
			id: 'P-20261201-a1b2', status: 'running', objective: '把 x 做成可折叠', approvedBy: 'HD-001', approvedAt: '2026-12-01T10:00:00Z', createdAt: '2026-12-01T09:00:00Z', riskClass: 'A', actions: [], maxSteps: 8, maxFailures: 1, maxHours: 8, maxRoundsPerSession: 8, writeScopes: ['docs/x.md'],
			steps: [{ done: false, id: 'S1', title: '拆出状态', acceptance: 'npm test 全绿', writeScopes: ['docs/x.md'], depends: [], task: '', evidence: '' }],
		}
		await writeFile(join(root, 'docs/team/plans/P-20261201-a1b2.md'), formatPlan(plan), 'utf8')
		invalidateMemoryDigest(root)
		const text = memoryDigestFor(root, { role: 'qa', isLead: false })
		assert.match(text, /常驻段超预算，已截断/, '夹具要真的把防御上限撑爆：\n' + text.slice(0, 200))
		assert.ok(text.length <= 1400, '截断后仍 ≤ DIGEST_MAX，实际 ' + text.length)
		assert.ok(text.includes('开工前用 team_memory recall 取经验'), '指针永不被截断：\n' + text)
		assert.ok(text.trimEnd().endsWith('【常驻段结束】'), '哨兵永不被截断：\n' + text)
		assert.ok(!/^- \[M-/m.test(text), '段里不许出现条目正文：\n' + text)
		assert.ok(!text.includes('P-20261201-a1b2'), '超预算时计划两行先被砍（计划可现读）：\n' + text)
		assert.ok(text.includes('人的硬约束') && text.includes('[HD-104]'), 'HD 不先丢（宁可截断计划）：\n' + text)
	} finally {
		if (previous === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previous
		await rm(root, { recursive: true, force: true })
	}
})

test('多角色条只给列出的角色：frontend/ux 可见、qa/backend 不可见、lead 摘要按 membership', async () => {
	const root = await mkdtemp(join(tmpdir(), 'dsh-memory-multirole-'))
	const previous = process.env.DSH_HOME
	process.env.DSH_HOME = join(root, 'dsh-home')
	await mkdir(join(root, '.ops'), { recursive: true })
	try {
		const words = [
			{ ...base, kind: 'constraint', id: 'HD-030', scope: ['role:frontend-engineer', 'role:ux-designer'], text: '配色只看主题色' },
			{ ...base, kind: 'constraint', id: 'HD-040', scope: 'role:qa', text: 'QA 的边界路径要求' },
			{ ...base, kind: 'constraint', id: 'HD-050', text: '全局共用约束' },
		]
		await writeFile(join(root, '.ops/human.json'), JSON.stringify({ version: 1, seq: words.length, words }), 'utf8')
		invalidateMemoryDigest(root)
		const frontend = memoryDigestFor(root, { role: 'frontend-engineer', isLead: false })
		const ux = memoryDigestFor(root, { role: 'ux-designer', isLead: false })
		const qa = memoryDigestFor(root, { role: 'qa', isLead: false })
		const backend = memoryDigestFor(root, { role: 'backend-engineer', isLead: false })
		for (const [label, text] of [['frontend', frontend], ['ux', ux]]) {
			assert.match(text, /生效：全局 1 \/ 本角色 1/, label + ' 段头要数到这一条：\n' + text)
			assert.ok(text.includes('配色只看主题色'), label + ' 要看到多角色条正文')
			assert.ok(text.includes('role:frontend-engineer / role:ux-designer'), label + ' 的行标记用 / 连接：\n' + text)
			assert.ok(!text.includes('QA 的边界路径要求'), label + ' 不许看到 qa 的角色条')
		}
		assert.match(qa, /生效：全局 1 \/ 本角色 1/)
		assert.ok(qa.includes('QA 的边界路径要求'))
		assert.ok(!qa.includes('配色只看主题色'), 'qa 不在数组里 ⇒ 看不到')
		assert.match(backend, /生效：全局 1 \/ 本角色 0/, '未被列出的角色只有 global：\n' + backend)
		assert.ok(backend.includes('全局共用约束'), 'backend 仍看得到全局条')
		assert.ok(!backend.includes('配色只看主题色') && !backend.includes('QA 的边界路径要求'))
		const lead = memoryDigestFor(root, { isLead: true })
		assert.match(lead, /生效：全局 1 \/ 角色作用域 2 条·3 个角色/, 'lead 段头按条计：\n' + lead)
		assert.ok(lead.includes('frontend-engineer 1 条') && lead.includes('ux-designer 1 条') && lead.includes('qa 1 条'), 'lead 摘要按 membership 列角色：\n' + lead)
		assert.ok(!lead.includes('配色只看主题色') && !lead.includes('QA 的边界路径要求'), 'lead 不列角色正文')
	} finally {
		if (previous === undefined) delete process.env.DSH_HOME
		else process.env.DSH_HOME = previous
		await rm(root, { recursive: true, force: true })
	}
})
