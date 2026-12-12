import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canTransition, formatPlan, newPlanId, parsePlan, planPathOf, readPlan, riskClassOf, writePlan, activePlanOf } from '../lib/plan-store.js'

function planOf(overrides = {}) {
	return {
		id: 'P-20261201-a1b2',
		status: 'draft',
		objective: '把成员上下文详情页的逐项行做成可折叠',
		approvedBy: '',
		approvedAt: '',
		createdAt: '2026-12-01T09:30:00+08:00',
		riskClass: '',
		actions: [],
		maxSteps: 8,
		maxFailures: 1,
		maxHours: 8,
		maxRoundsPerSession: 8,
		writeScopes: ['docs/design/x.md', 'tests/x.test.mjs'],
		steps: [
			{ done: false, id: 'S1', title: '拆出折叠状态', acceptance: 'npm test 全绿', writeScopes: ['tests/x.test.mjs'], depends: [], task: 'task-1', evidence: '' },
			{ done: false, id: 'S2', title: '主从联动回归', acceptance: 'npm test 全绿', writeScopes: ['docs/design/x.md'], depends: ['S1'], task: '', evidence: '' },
		],
		...overrides,
	}
}

test('计划：格式 ↔ 解析逐字段往返，步骤 6 段不被正文竖线干扰', () => {
	const plan = planOf()
	const text = formatPlan(plan)
	const parsed = parsePlan(text)
	assert.equal(parsed.id, plan.id)
	assert.equal(parsed.status, 'draft')
	assert.equal(parsed.steps.length, 2)
	assert.equal(parsed.steps[0].id, 'S1')
	assert.equal(parsed.steps[0].acceptance, 'npm test 全绿')
	assert.equal(parsed.steps[1].depends[0], 'S1')
	assert.deepEqual(formatPlan(parsed), text)
})

test('计划：状态迁移表只允许单向推进，终态不可再改', () => {
	assert.equal(canTransition('draft', 'approved').ok, true)
	assert.equal(canTransition('approved', 'running').ok, true)
	assert.equal(canTransition('running', 'done').ok, true)
	assert.equal(canTransition('done', 'running').ok, false)
	assert.equal(canTransition('draft', 'running').ok, false)
})

test('计划：风险分级 A/B/C 按写盘面 + 预算 + 动作判定', () => {
	const a = riskClassOf(planOf())
	assert.equal(a.riskClass, 'A')
	const b = riskClassOf(planOf({ writeScopes: ['client-src/12-members.part'], maxSteps: 12, maxHours: 12, maxRoundsPerSession: 10 }))
	assert.equal(b.riskClass, 'B')
	const cProtected = riskClassOf(planOf({ writeScopes: ['package.json'] }))
	assert.equal(cProtected.riskClass, 'C')
	const cAction = riskClassOf(planOf({ actions: ['push'] }))
	assert.equal(cAction.riskClass, 'C')
	const cBudget = riskClassOf(planOf({ maxSteps: 24, maxHours: 24 }))
	assert.equal(cBudget.riskClass, 'C')
})

test('计划：id 形状与路径安全', () => {
	assert.match(newPlanId(new Date('2026-12-01T00:00:00Z'), () => 0xabcd), /^P-20261201-abcd$/)
	assert.throws(() => planPathOf('/w', '../x'), /计划 id/)
	assert.equal(planPathOf('/w', 'P-20261201-a1b2'), join('/w', 'docs/team/plans/P-20261201-a1b2.md'))
})

async function fakeCtx() {
	const dir = await mkdtemp(join(tmpdir(), 'dsh-plan-'))
	const ctx = {
		fs: {
			resolve: async (path) => ({ path }),
			processPath: (target) => target.path,
			stat: (target) => stat(target.path),
			readText: (target) => readFile(target.path, 'utf8'),
			writeText: (target, text) => import('node:fs/promises').then(({ writeFile }) => writeFile(target.path, text, 'utf8')),
		},
		get: () => undefined,
	}
	return { ctx, dir }
}

test('计划：写盘 / 读回 / 活跃计划只允许一份', async () => {
	const { ctx, dir } = await fakeCtx()
	try {
		const plan = planOf({ status: 'running' })
		await writePlan(ctx, dir, plan, { create: true })
		const read = await readPlan(ctx, dir, plan.id)
		assert.equal(read.kind, 'present')
		assert.equal(read.plan.status, 'running')
		assert.equal((await activePlanOf(ctx, dir)).id, plan.id)
		const second = planOf({ id: 'P-20261201-b2c3', status: 'approved' })
		await writePlan(ctx, dir, second, { create: true })
		await assert.rejects(() => activePlanOf(ctx, dir), /活跃计划/)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})
