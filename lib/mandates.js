/**
 * 低风险长期免批（standing mandate）。
 *
 * mandate 本身是**人的话**：`.ops/human.json` 里一条 `ref: "policy:low-risk"` 的
 * `constraint` / `goal`，可带 `expires_at` / `max_plans` / `risk_scope` / `write_allowlist`。
 * 使用账在 `.ops/mandates.json`（used / planIds），不回头改人的原话。
 * 最新一条 `ref: policy:low-risk` 的 `veto` = 撤销。
 */
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { commitLedger, readLedger, transact } from './ledger-store.js'

export function mandatesPathOf(workspace) {
	return join(workspace, '.ops', 'mandates.json')
}

function emptyUsage() {
	return { version: 1, used: 0, planIds: [] }
}

/** 读使用账；absent ⇒ 空账；坏形状抛（不降级成“没用过”）。 */
export async function readMandateUsage(ctx, workspace, exec) {
	const path = mandatesPathOf(workspace)
	const snapshot = await readLedger(ctx, path, exec)
	if (snapshot.kind === 'absent') return { kind: 'absent', path, text: '', value: emptyUsage() }
	if (!Array.isArray(snapshot.value.planIds)) throw new Error(`mandates 账 ${path} 的 planIds 不是数组。`)
	return { kind: 'present', path, text: snapshot.text, value: snapshot.value }
}

/** 最新一条 low-risk mandate / veto；返回 `{ mandate, revoked }`。 */
export function latestLowRiskWord(words) {
	const rows = (Array.isArray(words) ? words : [])
		.filter((word) => word?.ref === 'policy:low-risk' && (word.kind === 'constraint' || word.kind === 'goal' || word.kind === 'veto'))
		.sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')))
	const latest = rows[rows.length - 1]
	if (latest === undefined) return { mandate: null, revoked: false }
	if (latest.kind === 'veto') return { mandate: null, revoked: true, word: latest }
	return { mandate: latest, revoked: false }
}

/**
 * mandate 是否覆盖这份计划。A 级默认；B 级要求显式 `risk_scope` 含 B 且 `write_allowlist` 覆盖全部写盘面。
 * 返回 `{ ok, reason }`。
 */
export function mandateCovers(mandate, plan, riskClass, usage) {
	if (mandate === null || mandate === undefined) return { ok: false, reason: '没有有效的 low-risk mandate。' }
	if (typeof mandate.expires_at === 'string' && Date.parse(mandate.expires_at) <= Date.now()) return { ok: false, reason: 'mandate 已过期。' }
	const scope = typeof mandate.risk_scope === 'string' ? mandate.risk_scope : 'A'
	if (riskClass === 'A' && !scope.includes('A')) return { ok: false, reason: 'mandate 的 risk_scope 不含 A。' }
	if (riskClass === 'B' && (!scope.includes('B') || !Array.isArray(mandate.write_allowlist))) return { ok: false, reason: 'B 级免批需要 mandate 显式写 risk_scope=B 与 write_allowlist。' }
	if (riskClass === 'B') {
		const allow = mandate.write_allowlist
		const uncovered = (plan.writeScopes ?? []).filter((scopeName) => !allow.some((prefix) => String(scopeName).startsWith(String(prefix))))
		if (uncovered.length > 0) return { ok: false, reason: `这些写盘面不在 mandate 的 write_allowlist 内：${uncovered.join(' / ')}` }
	}
	if (riskClass === 'C') return { ok: false, reason: 'C 级计划永远逐份批准。' }
	const maxPlans = Number.isInteger(Number(mandate.max_plans)) ? Number(mandate.max_plans) : 1
	const used = Array.isArray(usage?.planIds) ? usage.planIds : []
	const already = used.includes(plan.id)
	if (!already && used.length >= maxPlans) return { ok: false, reason: `mandate 的次数已用完（${used.length}/${maxPlans}）。` }
	return { ok: true }
}

/** 记一次使用（幂等：同一计划只加一次）。 */
export async function useMandate(ctx, workspace, planId, exec) {
	const path = mandatesPathOf(workspace)
	await mkdir(dirname(path), { recursive: true })
	return transact(ctx, path, exec, async () => {
		const current = await readMandateUsage(ctx, workspace, exec)
		const planIds = Array.isArray(current.value.planIds) ? current.value.planIds.slice() : []
		if (!planIds.includes(planId)) planIds.push(planId)
		const value = { version: 1, used: planIds.length, planIds }
		await commitLedger(ctx, path, current.kind === 'absent' ? { kind: 'absent', path } : { kind: 'present', path, text: current.text }, value, exec)
		return { ok: true, used: value.used, planIds }
	})
}
