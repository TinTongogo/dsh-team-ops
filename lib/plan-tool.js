/**
 * `project_plan` 工具：create / approve / start / status / next / step_done / pause / block / finish / abandon / resume。
 *
 * 计划是**协调器专属**：批准、推进、暂停、收口都要协调者做；成员只回报。
 * start 有原生 `goals` 服务就建 goal；没有时返回 `mode: "manual"`，如实说明续行靠人/协调器催下一轮，
 * 不假装自动续行。standing mandate 与停止条件已接。
 */
import { join } from 'node:path'
import { readLedger, requireText, workspaceRootOf } from './ledger-store.js'
import { activePlanOf, canTransition, currentStepOf, newPlanId, planPathOf, readPlan, riskClassOf, writePlan } from './plan-store.js'
import { latestLowRiskWord, mandateCovers, readMandateUsage, useMandate } from './mandates.js'
import { invalidateMemoryDigest } from './memory-digest.js'

const ACTIONS = ['create', 'approve', 'start', 'status', 'next', 'step_done', 'pause', 'block', 'finish', 'abandon', 'resume']

function isHd(value) {
	return typeof value === 'string' && value.length === 6 && value.startsWith('HD-') && /^\d{3}$/.test(value.slice(3))
}

function budgetOf(args, key, fallback) {
	const value = args[key] === undefined ? fallback : Number(args[key])
	if (!Number.isInteger(value) || value < 1) throw new Error(`${key} 必须是正整数。`)
	return value
}

async function savePlan(ctx, workspace, plan, options) {
	plan.updatedAt = new Date().toISOString()
	const written = await writePlan(ctx, workspace, plan, options)
	invalidateMemoryDigest(workspace)
	return written
}

async function readHumanWords(ctx, workspace, exec) {
	const path = join(workspace, '.ops', 'human.json')
	const ledger = await readLedger(ctx, path, exec)
	if (ledger.kind === 'absent') return []
	if (!Array.isArray(ledger.value.words)) throw new Error('.ops/human.json 的 words 不是数组。')
	return ledger.value.words
}

async function closeGoalOf(ctx, exec, plan, mode) {
	const goals = typeof ctx.get === 'function' ? ctx.get('goals') : undefined
	if (goals === null || goals === undefined || typeof goals.get !== 'function') return { ok: true, skipped: 'no-goals-service' }
	const existing = goals.get(exec.agent)
	if (existing === undefined || existing === null || existing.phase === 'complete') return { ok: true, skipped: 'no-active-goal' }
	if (existing.objective !== plan.objective) return { ok: true, skipped: 'objective-mismatch' }
	try {
		if (mode === 'finish' && typeof goals.complete === 'function') {
			const view = goals.complete(exec.agent, { id: existing.id, revision: existing.revision })
			return { ok: true, id: view.id, phase: view.phase }
		}
		if (mode === 'abandon' && typeof goals.clear === 'function') {
			const ref = goals.clear(exec.agent, { id: existing.id, revision: existing.revision })
			return { ok: true, id: ref.id, phase: 'cleared' }
		}
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) }
	}
	return { ok: true, skipped: 'no-verb' }
}

function summaryOf(plan) {
	const step = currentStepOf(plan)
	return {
		id: plan.id,
		status: plan.status,
		objective: plan.objective,
		riskClass: plan.riskClass || null,
		approvedBy: plan.approvedBy || null,
		resumedBy: plan.resumedBy || null,
		failures: plan.failures ?? 0,
		blockedReason: plan.blockedReason || null,
		step: step === null ? null : { id: step.id, title: step.title, acceptance: step.acceptance, writeScopes: step.writeScopes, depends: step.depends },
		steps: plan.steps.map((row) => ({ id: row.id, title: row.title, done: row.done })),
		budget: { maxSteps: plan.maxSteps, maxFailures: plan.maxFailures, maxHours: plan.maxHours, maxRoundsPerSession: plan.maxRoundsPerSession },
	}
}

/**
 * @param ctx - 宿主 ctx。
 * @param exec - 工具执行体（coordinatorCheckOf 用它）。
 * @param args - 工具参数。
 * @param deps - `{ coordinatorCheckOf }`，运行时注入。
 */
export async function teamPlan(ctx, exec, args, deps = {}) {
	const action = String(args?.action ?? '')
	if (!ACTIONS.includes(action)) return { ok: false, error: `action 取值必须是 ${ACTIONS.join(' / ')} 之一。` }
	const check = typeof deps.coordinatorCheckOf === 'function'
		? deps.coordinatorCheckOf(ctx, exec?.agent, { tool: 'project_plan', why: '计划的创建、批准、推进与收口是协调者的事' })
		: { ok: false, reason: '缺少协调者判定。' }
	if (check.ok !== true) return { ok: false, error: check.reason }
	const workspace = workspaceRootOf(exec)

	if (action === 'create') {
		const objective = requireText(args.objective, 'objective')
		const acceptance = requireText(args.acceptance, 'acceptance')
		const rawSteps = Array.isArray(args.steps) ? args.steps : []
		if (rawSteps.length === 0) return { ok: false, error: '至少给一步 steps。' }
		if (rawSteps.length > 24) return { ok: false, error: 'steps 最多 24 步。' }
		const steps = rawSteps.map((step, index) => ({
			done: false,
			id: 'S' + String(index + 1),
			title: requireText(step?.title, `steps[${index}].title`),
			acceptance: requireText(step?.acceptance ?? acceptance, `steps[${index}].acceptance`),
			writeScopes: Array.isArray(step?.write_scopes) ? step.write_scopes : (Array.isArray(args.write_scopes) ? args.write_scopes : []),
			depends: Array.isArray(step?.depends) ? step.depends : [],
			task: '',
			evidence: '',
		}))
		const plan = {
			id: newPlanId(),
			status: 'draft',
			objective,
			approvedBy: '',
			approvedAt: '',
			createdAt: new Date().toISOString(),
			riskClass: '',
			actions: Array.isArray(args.actions) ? args.actions : [],
			maxSteps: budgetOf(args, 'max_steps', 24),
			maxFailures: budgetOf(args, 'max_failures', 2),
			maxHours: budgetOf(args, 'max_hours', 24),
			maxRoundsPerSession: budgetOf(args, 'max_rounds_per_session', 12),
			writeScopes: Array.isArray(args.write_scopes) ? args.write_scopes : [],
			steps,
		}
		plan.riskClass = riskClassOf(plan).riskClass
		await savePlan(ctx, workspace, plan, { create: true, exec })
		return { ok: true, action, path: planPathOf(workspace, plan.id), plan: summaryOf(plan), risk: riskClassOf(plan) }
	}

	const planName = requireText(args.plan, 'plan')
	if (action === 'status' || action === 'next') {
		const file = await readPlan(ctx, workspace, planName, exec)
		if (file.kind === 'absent') return { ok: false, error: `计划 ${planName} 不存在。` }
		if (action === 'status') {
			const goals = typeof ctx.get === 'function' ? ctx.get('goals') : undefined
			let drift = null
			if (goals !== null && goals !== undefined && typeof goals.get === 'function') {
				const goal = goals.get(exec.agent)
				const hasGoal = goal !== undefined && goal !== null
				if (file.plan.status === 'running' && (!hasGoal || goal.phase === 'complete')) drift = '计划 running，但原生 goal 不存在或已完成。'
				else if ((file.plan.status === 'paused' || file.plan.status === 'blocked') && hasGoal && (goal.phase === 'active' || goal.phase === 'paused')) drift = '计划 ' + file.plan.status + '，但原生 goal 仍是 ' + goal.phase + '。'
				if (hasGoal && goal.objective !== file.plan.objective) drift = '原生 goal 的 objective 与计划不一致。'
			}
			const overdue = file.plan.status === 'running' && Number.isFinite(Date.parse(file.plan.createdAt)) && Date.now() - Date.parse(file.plan.createdAt) > file.plan.maxHours * 3600_000
			return { ok: true, action, path: file.path, plan: summaryOf(file.plan), drift, stop: { overdue, blocked: file.plan.status === 'blocked', reason: file.plan.blockedReason || null } }
		}
		const step = currentStepOf(file.plan)
		return { ok: true, action, plan: summaryOf(file.plan), next: step === null ? null : { id: step.id, title: step.title, acceptance: step.acceptance, writeScopes: step.writeScopes, depends: step.depends } }
	}

	const file = await readPlan(ctx, workspace, planName, exec)
	if (file.kind === 'absent') return { ok: false, error: `计划 ${planName} 不存在。` }
	const plan = file.plan

	if (action === 'approve') {
		if (plan.status !== 'draft') return { ok: false, error: `计划 ${plan.id} 当前是 ${plan.status}，只有 draft 能批准。` }
		const approval = typeof args.approval === 'string' ? args.approval.trim() : ''
		if (!isHd(approval)) return { ok: false, error: 'approve 需要 approval（HD-三位序号）。' }
		const words = await readHumanWords(ctx, workspace, exec)
		const word = words.find((row) => row.id === approval)
		if (word === undefined) return { ok: false, error: `批准号 ${approval} 不在 .ops/human.json；先 human_words（action=record）。` }
		if (word.ref !== plan.id) return { ok: false, error: `批准号 ${approval} 的 ref 不是计划 ${plan.id}；不接受别的计划/旧批准。` }
		const transition = canTransition(plan.status, 'approved')
		if (!transition.ok) return { ok: false, error: transition.reason }
		plan.status = 'approved'
		plan.approvedBy = approval
		plan.approvedAt = new Date().toISOString()
		await savePlan(ctx, workspace, plan, { exec })
		return { ok: true, action, path: file.path, plan: summaryOf(plan), risk: riskClassOf(plan) }
	}

	if (action === 'start') {
		const active = await activePlanOf(ctx, workspace)
		if (active !== null && active.id !== plan.id) return { ok: false, error: `已有活跃计划 ${active.id}；先完成/放弃它。` }
		const risk = riskClassOf(plan)
		if (risk.riskClass === 'C' && plan.approvedBy === '' && plan.status !== 'approved') return { ok: false, error: 'C 级计划必须逐份批准。' }
		let approvalSource = 'plan'
		if (plan.status === 'draft') {
			if (risk.riskClass === 'C') return { ok: false, error: 'C 级计划必须逐份批准；先 human_words（action=record）+ approve。' }
			const words = await readHumanWords(ctx, workspace, exec)
			const { mandate, revoked } = latestLowRiskWord(words)
			if (revoked) return { ok: false, error: '最新的 policy:low-risk 是 veto：免批已撤销，按逐份批准走。' }
			const usage = await readMandateUsage(ctx, workspace, exec)
			const cover = mandateCovers(mandate, plan, risk.riskClass, usage.value)
			if (!cover.ok) return { ok: false, error: `不能免批：${cover.reason}；先 human_words（action=record）一条 ref=plan.id 的 HD 再 approve。` }
			plan.status = 'approved'
			plan.approvedBy = mandate.id
			plan.approvedAt = new Date().toISOString()
			await savePlan(ctx, workspace, plan, { exec })
			approvalSource = 'standing'
			const used = await useMandate(ctx, workspace, plan.id, exec)
			if (used.ok !== true) return { ok: false, error: 'mandate 使用账写入失败；计划停在 approved。' }
		} else if (plan.status !== 'approved') {
			return { ok: false, error: `计划 ${plan.id} 当前是 ${plan.status}，只有 draft（有 mandate）或 approved 能 start。` }
		}
		// goal 桥：有 goals 服务就建原生 goal；已有非本计划的 goal 直接拒，不静默复用。
		let mode = 'manual'
		let goal = null
		const goals = typeof ctx.get === 'function' ? ctx.get('goals') : undefined
		if (goals !== null && goals !== undefined && typeof goals.get === 'function' && typeof goals.create === 'function') {
			const existing = goals.get(exec.agent)
			if (existing !== undefined && existing !== null && existing.phase !== 'complete') {
				return { ok: false, error: `当前会话已有 goal（${existing.phase}，${existing.objective ?? ''}）；先 complete / clear，或换会话。` }
			}
			try {
				goal = goals.create(exec.agent, { objective: plan.objective, maxGoalRounds: plan.maxRoundsPerSession })
				mode = 'native'
			} catch (error) {
				return { ok: false, error: '原生 goal 创建失败：' + (error instanceof Error ? error.message : String(error)) + '；计划停在 approved。' }
			}
		}
		plan.status = 'running'
		plan.riskClass = risk.riskClass
		await savePlan(ctx, workspace, plan, { exec })
		return { ok: true, action, path: file.path, plan: summaryOf(plan), mode, goal: goal === null ? null : { id: goal.id, phase: goal.phase, roundsStarted: goal.roundsStarted, maxGoalRounds: goal.maxGoalRounds, activation: goal.activation }, approvalSource, note: mode === 'manual' ? '宿主没有 goals 服务：续行靠人/协调器催下一轮，不假装自动续行。' : '已接原生 goal；续行由宿主驱动器负责。', risk }
	}

	if (action === 'step_done') {
		if (plan.status !== 'running') return { ok: false, error: `计划 ${plan.id} 当前是 ${plan.status}，只有 running 能推进步骤。` }
		if (Number.isFinite(Date.parse(plan.createdAt)) && Date.now() - Date.parse(plan.createdAt) > plan.maxHours * 3600_000) {
			plan.status = 'blocked'
			plan.blockedAt = new Date().toISOString()
			plan.blockedReason = '超过 max_hours 预算'
			await savePlan(ctx, workspace, plan, { exec })
			return { ok: false, error: '计划已超过 max_hours，已置为 blocked。', plan: summaryOf(plan) }
		}
		const stepId = requireText(args.step, 'step')
		const evidence = requireText(args.evidence, 'evidence')
		const step = plan.steps.find((row) => row.id === stepId)
		if (step === undefined) return { ok: false, error: `步骤 ${stepId} 不存在。` }
		if (step.done) return { ok: false, error: `步骤 ${stepId} 已完成。` }
		if (args.result === 'failed') {
			plan.failures = (plan.failures ?? 0) + 1
			step.evidence = evidence
			if (plan.failures >= plan.maxFailures) {
				plan.status = 'blocked'
				plan.blockedAt = new Date().toISOString()
				plan.blockedReason = `连续失败 ${plan.failures} 次（max_failures=${plan.maxFailures}）`
			}
			await savePlan(ctx, workspace, plan, { exec })
			return { ok: true, action, failed: true, path: file.path, plan: summaryOf(plan), blocked: plan.status === 'blocked' }
		}
		step.done = true
		step.evidence = evidence
		plan.failures = 0
		await savePlan(ctx, workspace, plan, { exec })
		return { ok: true, action, path: file.path, plan: summaryOf(plan), next: currentStepOf(plan)?.id ?? null }
	}

	if (action === 'pause') {
		const transition = canTransition(plan.status, 'paused')
		if (!transition.ok) return { ok: false, error: transition.reason }
		plan.status = 'paused'
		plan.pausedAt = new Date().toISOString()
		await savePlan(ctx, workspace, plan, { exec })
		return { ok: true, action, plan: summaryOf(plan) }
	}

	if (action === 'block') {
		if (plan.status === 'done' || plan.status === 'abandoned') return { ok: false, error: `计划 ${plan.id} 已终止。` }
		const reason = requireText(args.reason, 'reason')
		plan.status = 'blocked'
		plan.blockedAt = new Date().toISOString()
		plan.blockedReason = reason
		await savePlan(ctx, workspace, plan, { exec })
		return { ok: true, action, plan: summaryOf(plan) }
	}

	if (action === 'finish') {
		if (plan.status !== 'running') return { ok: false, error: `计划 ${plan.id} 当前是 ${plan.status}，只有 running 能 finish。` }
		if (plan.steps.some((row) => !row.done)) return { ok: false, error: '还有未完成步骤，不能 finish。' }
		plan.status = 'done'
		await savePlan(ctx, workspace, plan, { exec })
		const goal = await closeGoalOf(ctx, exec, plan, 'finish')
		return { ok: true, action, plan: summaryOf(plan), goal }
	}

	if (action === 'abandon') {
		if (plan.status === 'done' || plan.status === 'abandoned') return { ok: false, error: `计划 ${plan.id} 已终止。` }
		plan.status = 'abandoned'
		await savePlan(ctx, workspace, plan, { exec })
		const goal = await closeGoalOf(ctx, exec, plan, 'abandon')
		return { ok: true, action, plan: summaryOf(plan), goal }
	}

	if (action === 'resume') {
		if (plan.status !== 'paused' && plan.status !== 'blocked') return { ok: false, error: `计划 ${plan.id} 当前是 ${plan.status}，只有 paused / blocked 能 resume。` }
		const approval = typeof args.approval === 'string' ? args.approval.trim() : ''
		if (!isHd(approval)) return { ok: false, error: 'resume 需要新的 approval（HD-三位序号）。' }
		const words = await readHumanWords(ctx, workspace, exec)
		const word = words.find((row) => row.id === approval)
		if (word === undefined) return { ok: false, error: `恢复号 ${approval} 不在 .ops/human.json。` }
		if (word.ref !== plan.id) return { ok: false, error: `恢复号 ${approval} 的 ref 不是计划 ${plan.id}。` }
		if (plan.resumedBy === approval) return { ok: false, error: '不能用上一次恢复用过的 HD；要一份新的。' }
		const base = plan.pausedAt || plan.blockedAt || plan.updatedAt || plan.approvedAt
		if (base === '') return { ok: false, error: '计划没有 pause/block 时刻，拒绝恢复。' }
		if (Number.isNaN(Date.parse(word.at)) || Date.parse(word.at) <= Date.parse(base)) return { ok: false, error: '恢复号必须晚于 pause/block 的时刻；先停再记新 HD。' }
		const transition = canTransition(plan.status, 'running')
		if (!transition.ok) return { ok: false, error: transition.reason }
		let mode = 'manual'
		let goal = null
		const goals = typeof ctx.get === 'function' ? ctx.get('goals') : undefined
		if (goals !== null && goals !== undefined && typeof goals.get === 'function') {
			const existing = goals.get(exec.agent)
			try {
				if (existing !== undefined && existing !== null && existing.phase !== 'complete') {
					if (existing.objective !== plan.objective) return { ok: false, error: '当前会话的 goal 不是这份计划的 objective；先 complete / clear。' }
					goal = goals.resume(exec.agent, { id: existing.id, revision: existing.revision })
					mode = 'native'
				} else if (typeof goals.create === 'function') {
					goal = goals.create(exec.agent, { objective: plan.objective, maxGoalRounds: plan.maxRoundsPerSession })
					mode = 'native'
				}
			} catch (error) {
				return { ok: false, error: '原生 goal 恢复失败：' + (error instanceof Error ? error.message : String(error)) + '；计划停在 ' + plan.status + '。' }
			}
		}
		plan.status = 'running'
		plan.resumedBy = approval
		plan.resumedAt = new Date().toISOString()
		await savePlan(ctx, workspace, plan, { exec })
		return { ok: true, action, plan: summaryOf(plan), mode, goal: goal === null ? null : { id: goal.id, phase: goal.phase, activation: goal.activation }, note: mode === 'manual' ? '宿主没有 goals 服务：续行靠人/协调器催下一轮。' : '已接原生 goal。' }
	}

	return { ok: false, error: `未知 action：${action}` }
}
