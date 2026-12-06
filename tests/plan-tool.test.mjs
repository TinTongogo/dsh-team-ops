import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { teamPlan } from '../lib/plan-tool.js'

async function harness() {
	const dir = await mkdtemp(join(tmpdir(), 'dsh-plan-tool-'))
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
	const deps = { coordinatorCheckOf: () => ({ ok: true }) }
	const exec = { agent: { name: 'lead', session: { header: { cwd: dir } } } }
	return { ctx, dir, deps, exec }
}

const steps = [
	{ title: '拆出折叠状态', acceptance: 'npm test 全绿', write_scopes: ['tests/a.test.mjs'], depends: [] },
	{ title: '主从联动回归', acceptance: 'npm test 全绿', write_scopes: ['docs/design/a.md'], depends: ['S1'] },
]

test('project_plan：create → approve → start → step_done → finish', async () => {
	const { ctx, dir, deps, exec } = await harness()
	try {
		const created = await teamPlan(ctx, exec, { action: 'create', objective: '把逐项行做成可折叠', acceptance: 'npm test 全绿', steps, write_scopes: ['tests/a.test.mjs', 'docs/design/a.md'], max_steps: 8, max_hours: 8, max_failures: 1, max_rounds_per_session: 8 }, deps)
		assert.equal(created.ok, true)
		assert.equal(created.plan.status, 'draft')
		assert.equal(created.plan.riskClass, 'A')
		const planId = created.plan.id
		await mkdir(join(dir, '.ops'), { recursive: true })
		await writeFile(join(dir, '.ops/human.json'), JSON.stringify({ version: 1, seq: 1, words: [
			{ id: 'HD-001', kind: 'goal', text: '批准这个计划', ref: planId, by: 'agent', at: '2026-12-01' },
		] }), 'utf8')
		const approved = await teamPlan(ctx, exec, { action: 'approve', plan: planId, approval: 'HD-001' }, deps)
		assert.equal(approved.ok, true)
		assert.equal(approved.plan.status, 'approved')
		assert.equal(approved.risk?.riskClass, 'A', 'approve 回执要带 risk（project_plan 描述这么承诺）')
		assert.deepEqual(approved.risk?.reasons, [])
		const started = await teamPlan(ctx, exec, { action: 'start', plan: planId }, deps)
		assert.equal(started.ok, true)
		assert.equal(started.mode, 'manual')
		const done = await teamPlan(ctx, exec, { action: 'step_done', plan: planId, step: 'S1', evidence: 'npm test 退出码 0 · 42 passed' }, deps)
		assert.equal(done.ok, true)
		assert.equal(done.plan.step.id, 'S2')
		await teamPlan(ctx, exec, { action: 'step_done', plan: planId, step: 'S2', evidence: 'npm test 退出码 0 · 42 passed' }, deps)
		const finished = await teamPlan(ctx, exec, { action: 'finish', plan: planId }, deps)
		assert.equal(finished.ok, true)
		assert.equal(finished.plan.status, 'done')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('project_plan：批准号 ref 不匹配即拒；非协调者全拒', async () => {
	const { ctx, dir, deps, exec } = await harness()
	try {
		const created = await teamPlan(ctx, exec, { action: 'create', objective: 'x', acceptance: 'npm test', steps: [{ title: 'S', acceptance: 'npm test', write_scopes: ['tests/a.test.mjs'] }], write_scopes: ['tests/a.test.mjs'] }, deps)
		await mkdir(join(dir, '.ops'), { recursive: true })
		await writeFile(join(dir, '.ops/human.json'), JSON.stringify({ version: 1, seq: 1, words: [
			{ id: 'HD-002', kind: 'goal', text: '别的计划', ref: 'P-20260101-0000', by: 'agent', at: '2026-12-01' },
		] }), 'utf8')
		const denied = await teamPlan(ctx, exec, { action: 'approve', plan: created.plan.id, approval: 'HD-002' }, deps)
		assert.equal(denied.ok, false)
		assert.match(denied.error, /ref/)
		const memberDeps = { coordinatorCheckOf: () => ({ ok: false, reason: '成员不是协调者' }) }
		const member = await teamPlan(ctx, exec, { action: 'status', plan: created.plan.id }, memberDeps)
		assert.equal(member.ok, false)
		assert.match(member.error, /协调者/)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('project_plan：A 级 standing mandate 免批，次数用完即回逐份批', async () => {
	const { ctx, dir, deps, exec } = await harness()
	try {
		const create = async () => teamPlan(ctx, exec, { action: 'create', objective: '文档/测试改动', acceptance: 'npm test', steps: [{ title: 'S', acceptance: 'npm test', write_scopes: ['tests/a.test.mjs'] }], write_scopes: ['tests/a.test.mjs'], max_steps: 8, max_hours: 8, max_failures: 1, max_rounds_per_session: 8 }, deps)
		const first = await create()
		await mkdir(join(dir, '.ops'), { recursive: true })
		await writeFile(join(dir, '.ops/human.json'), JSON.stringify({ version: 1, seq: 1, words: [
			{ id: 'HD-010', kind: 'constraint', text: '允许低风险文档/测试计划免批，最多 1 份。', ref: 'policy:low-risk', risk_scope: 'A', max_plans: 1, by: 'agent', at: '2026-12-01' },
		] }), 'utf8')
		const started = await teamPlan(ctx, exec, { action: 'start', plan: first.plan.id }, deps)
		assert.equal(started.ok, true)
		assert.equal(started.approvalSource, 'standing')
		await teamPlan(ctx, exec, { action: 'abandon', plan: first.plan.id }, deps)
		const second = await create()
		const denied = await teamPlan(ctx, exec, { action: 'start', plan: second.plan.id }, deps)
		assert.equal(denied.ok, false)
		assert.match(denied.error, /次数已用完|不能免批/)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('project_plan：最新的 low-risk veto 撤销免批', async () => {
	const { ctx, dir, deps, exec } = await harness()
	try {
		const created = await teamPlan(ctx, exec, { action: 'create', objective: '文档改动', acceptance: 'npm test', steps: [{ title: 'S', acceptance: 'npm test', write_scopes: ['docs/a.md'] }], write_scopes: ['docs/a.md'], max_steps: 8, max_hours: 8, max_failures: 1, max_rounds_per_session: 8 }, deps)
		await mkdir(join(dir, '.ops'), { recursive: true })
		await writeFile(join(dir, '.ops/human.json'), JSON.stringify({ version: 1, seq: 2, words: [
			{ id: 'HD-011', kind: 'constraint', text: '允许低风险免批。', ref: 'policy:low-risk', risk_scope: 'A', max_plans: 5, by: 'agent', at: '2026-12-01T10:00:00Z' },
			{ id: 'HD-012', kind: 'veto', text: '撤销低风险免批。', ref: 'policy:low-risk', by: 'agent', at: '2026-12-01T11:00:00Z' },
		] }), 'utf8')
		const denied = await teamPlan(ctx, exec, { action: 'start', plan: created.plan.id }, deps)
		assert.equal(denied.ok, false)
		assert.match(denied.error, /撤销|不能免批/)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('project_plan：有 goals 服务时 start 建原生 goal；已有非完成 goal 即拒', async () => {
	const { ctx, dir, deps, exec } = await harness()
	try {
		const created = await teamPlan(ctx, exec, { action: 'create', objective: 'x', acceptance: 'npm test', steps: [{ title: 'S', acceptance: 'npm test', write_scopes: ['tests/a.test.mjs'] }], write_scopes: ['tests/a.test.mjs'], max_steps: 8, max_hours: 8, max_failures: 1, max_rounds_per_session: 8 }, deps)
		await mkdir(join(dir, '.ops'), { recursive: true })
		await writeFile(join(dir, '.ops/human.json'), JSON.stringify({ version: 1, seq: 1, words: [{ id: 'HD-020', kind: 'goal', text: '批', ref: created.plan.id, by: 'agent', at: '2026-12-01' }] }), 'utf8')
		await teamPlan(ctx, exec, { action: 'approve', plan: created.plan.id, approval: 'HD-020' }, deps)
		ctx.get = (name) => name === 'goals' ? { get: () => undefined, create: () => ({ id: 'G-1', phase: 'active', roundsStarted: 0, maxGoalRounds: 8, activation: 'armed' }) } : undefined
		const started = await teamPlan(ctx, exec, { action: 'start', plan: created.plan.id }, deps)
		assert.equal(started.ok, true)
		assert.equal(started.mode, 'native')
		assert.equal(started.goal.id, 'G-1')
		await teamPlan(ctx, exec, { action: 'abandon', plan: created.plan.id }, deps)

		const second = await teamPlan(ctx, exec, { action: 'create', objective: 'y', acceptance: 'npm test', steps: [{ title: 'S', acceptance: 'npm test', write_scopes: ['tests/b.test.mjs'] }], write_scopes: ['tests/b.test.mjs'] }, deps)
		await writeFile(join(dir, '.ops/human.json'), JSON.stringify({ version: 1, seq: 2, words: [{ id: 'HD-021', kind: 'goal', text: '批', ref: second.plan.id, by: 'agent', at: '2026-12-01' }] }), 'utf8')
		await teamPlan(ctx, exec, { action: 'approve', plan: second.plan.id, approval: 'HD-021' }, deps)
		ctx.get = (name) => name === 'goals' ? { get: () => ({ id: 'G-1', phase: 'active', objective: 'x' }), create: () => ({}) } : undefined
		const blocked = await teamPlan(ctx, exec, { action: 'start', plan: second.plan.id }, deps)
		assert.equal(blocked.ok, false)
		assert.match(blocked.error, /已有 goal/)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('project_plan：pause 后 resume 必须用之后的新 HD', async () => {
	const { ctx, dir, deps, exec } = await harness()
	try {
		const created = await teamPlan(ctx, exec, { action: 'create', objective: 'x', acceptance: 'npm test', steps: [{ title: 'S', acceptance: 'npm test', write_scopes: ['tests/a.test.mjs'] }], write_scopes: ['tests/a.test.mjs'], max_steps: 8, max_hours: 8, max_failures: 1, max_rounds_per_session: 8 }, deps)
		await mkdir(join(dir, '.ops'), { recursive: true })
		await writeFile(join(dir, '.ops/human.json'), JSON.stringify({ version: 1, seq: 1, words: [{ id: 'HD-030', kind: 'goal', text: '批', ref: created.plan.id, by: 'agent', at: '2026-12-01T09:00:00Z' }] }), 'utf8')
		await teamPlan(ctx, exec, { action: 'approve', plan: created.plan.id, approval: 'HD-030' }, deps)
		await teamPlan(ctx, exec, { action: 'start', plan: created.plan.id }, deps)
		await teamPlan(ctx, exec, { action: 'pause', plan: created.plan.id }, deps)
		const later = new Date(Date.now() + 60_000).toISOString()
		await writeFile(join(dir, '.ops/human.json'), JSON.stringify({ version: 1, seq: 2, words: [
			{ id: 'HD-030', kind: 'goal', text: '批', ref: created.plan.id, by: 'agent', at: '2026-12-01T09:00:00Z' },
			{ id: 'HD-031', kind: 'goal', text: '恢复', ref: created.plan.id, by: 'agent', at: later },
		] }), 'utf8')
		const resumed = await teamPlan(ctx, exec, { action: 'resume', plan: created.plan.id, approval: 'HD-031' }, deps)
		assert.equal(resumed.ok, true)
		assert.equal(resumed.plan.status, 'running')
		assert.equal(resumed.plan.resumedBy, 'HD-031')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('project_plan：连续失败达到 max_failures 自动 blocked；status 报原因', async () => {
	const { ctx, dir, deps, exec } = await harness()
	try {
		const created = await teamPlan(ctx, exec, { action: 'create', objective: 'x', acceptance: 'npm test', steps: [{ title: 'S', acceptance: 'npm test', write_scopes: ['tests/a.test.mjs'] }], write_scopes: ['tests/a.test.mjs'], max_steps: 8, max_hours: 8, max_failures: 1, max_rounds_per_session: 8 }, deps)
		await mkdir(join(dir, '.ops'), { recursive: true })
		await writeFile(join(dir, '.ops/human.json'), JSON.stringify({ version: 1, seq: 1, words: [{ id: 'HD-040', kind: 'goal', text: '批', ref: created.plan.id, by: 'agent', at: '2026-12-01' }] }), 'utf8')
		await teamPlan(ctx, exec, { action: 'approve', plan: created.plan.id, approval: 'HD-040' }, deps)
		await teamPlan(ctx, exec, { action: 'start', plan: created.plan.id }, deps)
		const failed = await teamPlan(ctx, exec, { action: 'step_done', plan: created.plan.id, step: 'S1', evidence: 'npm test 退出码 1', result: 'failed' }, deps)
		assert.equal(failed.ok, true)
		assert.equal(failed.blocked, true)
		const status = await teamPlan(ctx, exec, { action: 'status', plan: created.plan.id }, deps)
		assert.equal(status.stop.blocked, true)
		assert.match(status.stop.reason, /连续失败/)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})
