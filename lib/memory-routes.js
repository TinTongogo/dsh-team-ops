/**
 * 记忆面板的 HTTP 面：`/company-board/api/memory/*`。
 *
 * 记忆 v2（HD-051）：只读 active；唯一写动作是 `delete`（永久删除，1–500 条，协调者）。
 * 退役 / 复核 / 归档 / 恢复端点已下线（旧导出保留为 410 兼容壳，避免宿主路由表先断）。
 * 读走 memory-store；权限用 `coordinatorCheckOf`（与 `team_memory` 同一道门）。
 */
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DECIDE_BODY_LIMIT, messageOf, queryValue, readBody, writeJson } from './http-tools.js'
import { coordinatorCheckOf } from './coordinator-gate.js'
import { entryScoresForOf } from './memory-candidates.js'
import { memoryConflictsOf, readUsageLedger, retrievalMetricsOf, usagePathFor } from './memory-usage.js'
import {
	cleanupOf,
	deleteMemoryEntriesDirect,
	entryScoreOf,
	maturityOf,
	memoryErrorRowsOf,
	memoryFilePath,
	memoryRootsOf,
	projectMaturityOf,
	readMemoryFile,
	teamMeanDimsOf,
} from './memory-store.js'
import { roleRecordsFor } from './role-store.js'
import { avatarOf, avatarToneOf } from './role-avatar.js'
import { invalidateMemoryDigest } from './memory-digest.js'
import { resolvedSessionOf } from './workspace-io.js'
import { requestedSession, teamCredentialOf } from './team-routes.js'

function scopeOf(value) {
	const scope = typeof value === 'string' && value !== '' ? value : 'project'
	if (!['project', 'role', 'user'].includes(scope)) throw new Error('scope 只认 project / role / user。')
	return scope
}

function roleOf(value) {
	return typeof value === 'string' ? value.trim() : ''
}

function bodyOf(req) {
	return readBody(req, DECIDE_BODY_LIMIT).then((raw) => {
		const value = JSON.parse(raw)
		if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('请求体必须是 JSON 对象。')
		return value
	})
}

function requireLead(ctx, req) {
	const credential = teamCredentialOf(ctx, requestedSession(req.url), '记忆写操作')
	if (credential.ok !== true) return { ok: false, error: credential.reason }
	const identity = coordinatorCheckOf(ctx, credential.lead, { tool: 'memory', why: '记忆删除只有协调者能做' })
	if (identity.ok !== true) return { ok: false, error: identity.reason }
	return { ok: true, lead: credential.lead }
}

/**
 * @param deps - `{ openWorkspaceOf }`。
 */
export function createMemoryRoutes(deps) {
	async function handleStatus(ctx, req, res) {
		const workspace = await deps.openWorkspaceOf(ctx, req, res, null)
		if (workspace === null) return
		const roots = memoryRootsOf(workspace.root)
		const project = await readMemoryFile(ctx, memoryFilePath(roots, 'project'), {})
		const statusScopes = [{ scope: 'project', role: '', entries: project.entries }]
		let roleNames = []
		try {
			roleNames = (await readdir(join(roots.project, 'roles'))).filter((name) => name.endsWith('.md')).map((name) => name.slice(0, -3)).sort()
		} catch {
			roleNames = []
		}
		// **角色卡要一直有**（人要求 2026-12-02）：除了有记忆的角色文件，还把**名册里的角色**并进来 ——
		// 没有记忆的角色给一张 0 条的卡（样本不足），而不是整块不显示。有记忆的排前面。
		let rosterRoles = []
		try {
			rosterRoles = roleRecordsFor(workspace.root).filter((record) => record.kind === 'role').map((record) => record.id)
		} catch {
			rosterRoles = []
		}
		const allRoleNames = [...new Set([...roleNames, ...rosterRoles])].sort()
		const roles = []
		let activeTotal = project.entries.length
		for (const role of allRoleNames) {
			const file = await readMemoryFile(ctx, memoryFilePath(roots, 'role', role), {})
			statusScopes.push({ scope: 'role', role, entries: file.entries })
			const active = file.entries
			activeTotal += active.length
			// **传全量 entries，筛选在成熟度函数内部做**（面板与 `team_memory status` 同一份输入）。
			roles.push({ role, avatar: avatarOf(role), avatarTone: avatarToneOf(role), path: file.path, count: active.length, ...maturityOf(file.entries), errors: memoryErrorRowsOf(file) })
		}
		roles.sort((left, right) => right.count - left.count || String(left.role).localeCompare(String(right.role)))
		const user = await readMemoryFile(ctx, memoryFilePath(roots, 'user'), {})
		statusScopes.push({ scope: 'user', role: '', entries: user.entries })
		activeTotal += user.entries.length
		// **检索反馈 + 冲突提示**（task-5）：与工具面同一套口径（`lib/memory-usage.js`），面板只读。
		const usageWarnings = []
		const usage = { retrievals: [], feedback: [] }
		for (const ledgerScope of ['project', 'user']) {
			const reading = await readUsageLedger(ctx, usagePathFor(workspace.root, roots, ledgerScope), {})
			usageWarnings.push(...(reading.warnings ?? []))
			usage.retrievals.push(...(reading.retrievals ?? []))
			usage.feedback.push(...(reading.feedback ?? []))
		}
		const retrieval = { ...retrievalMetricsOf(usage), ...(usageWarnings.length === 0 ? {} : { warnings: usageWarnings }) }
		const conflicts = memoryConflictsOf(statusScopes)
		writeJson(res, 200, {
			ok: true,
			workspace: workspace.root,
			// 写操作要按会话取凭据；浏览器半边拿不到会话清单时靠这一格（读面本来就能靠宿主回落）。
			session: requestedSession(req.url) || resolvedSessionOf(ctx, workspace.root),
			project: {
				path: project.path,
				count: project.entries.length,
				errors: memoryErrorRowsOf(project),
				...projectMaturityOf(project.entries),
			},
			roles,
			// 团队均值：口径见 `teamMeanDimsOf`（只算本块展示且可评级的角色；<2 ⇒ null）。
			team: teamMeanDimsOf(roles),
			user: { path: user.path, count: user.entries.length, errors: memoryErrorRowsOf(user) },
			entries: { active: activeTotal },
			retrieval,
			conflicts,
		})
	}

	async function handleEntries(ctx, req, res) {
		const workspace = await deps.openWorkspaceOf(ctx, req, res, null)
		if (workspace === null) return
		try {
			const scope = scopeOf(queryValue(req.url, 'scope'))
			const role = roleOf(queryValue(req.url, 'role'))
			const kind = queryValue(req.url, 'kind')
			const q = queryValue(req.url, 'q').toLowerCase()
			const limit = Math.min(Number.parseInt(queryValue(req.url, 'limit'), 10) || 100, 200)
			const roots = memoryRootsOf(workspace.root)
			const file = await readMemoryFile(ctx, memoryFilePath(roots, scope, role), {})
			// v2 只有 active：status 参数只接受 active（旧档位给可读拒绝，不静默当 all）。
			const status = queryValue(req.url, 'status') || 'active'
			if (status !== 'active') throw new Error('v2 记忆只有 active：status 只认 active。')
			let entries = file.entries.slice()
			entries = entries
				.filter((entry) => kind === '' || entry.kind === kind)
				.filter((entry) => q === '' || (entry.text + ' ' + entry.id + ' ' + entry.evidence + ' ' + (entry.tags ?? []).join(' ')).toLowerCase().includes(q))
				.sort((left, right) => (Date.parse(right.at) || 0) - (Date.parse(left.at) || 0) || String(left.id).localeCompare(String(right.id)))
				.slice(0, limit)
			const scoreMap = await entryScoresForOf(ctx, workspace.root, entries, { role, now: Date.now(), exec: {} })
			entries = entries.map((entry) => {
				const scored = entryScoreOf(entry)
				const cleanup = cleanupOf(entry)
				const five = scoreMap.get(entry.id) ?? { score: null, scoreAt: null, parts: null }
				return {
					...entry,
					scope,
					...(scope === 'role' ? { role } : {}),
					entryScore: scored.score,
					score: five.score,
					scoreAt: five.scoreAt,
					parts: five.parts,
					cleanup: cleanup.cleanup,
					cleanupReason: cleanup.reason,
				}
			})
			const conflicts = memoryConflictsOf([{ scope, role, entries: file.entries }])
			writeJson(res, 200, {
				ok: true,
				scope,
				role,
				path: file.path,
				count: entries.length,
				counts: { active: file.entries.length },
				entries,
				conflicts,
				errors: memoryErrorRowsOf(file),
			})
		} catch (error) {
			writeJson(res, 400, { ok: false, error: messageOf(error) })
		}
	}

	async function handleWrite(ctx, req, res, action) {
		const method = typeof req.method === 'string' ? req.method.toUpperCase() : 'GET'
		if (method !== 'POST') {
			writeJson(res, 405, { ok: false, error: '只接受 POST。' })
			return
		}
		const workspace = await deps.openWorkspaceOf(ctx, req, res, null)
		if (workspace === null) return
		const identity = requireLead(ctx, req)
		if (identity.ok !== true) {
			writeJson(res, 403, { ok: false, error: identity.error })
			return
		}
		// **写盘面按协调者的会话解析沙箱策略**：面板请求没有 agent（`exec: {}`）时后端按默认
		// `workspace-write` 裁定，而 `.dsh/team-ops/memory` 在那一档下被拒。这里把协调者那个 lead 带进 exec。
		// **`workspace` 必须带**（SEC-06 残余 A）：`transact` 的 `.ops` 越界守卫与旧布局迁移都以
		// `workspaceRootOf(exec)` 为基线，而面板请求的目标工作区来自请求（`openWorkspaceOf`）。
		const exec = { agent: identity.lead, workspace: workspace.root }
		let body
		try {
			body = await bodyOf(req)
		} catch (error) {
			writeJson(res, 400, { ok: false, error: '请求体不合法：' + messageOf(error) })
			return
		}
		try {
			if (action === 'delete') {
				const scope = scopeOf(body.scope)
				const role = roleOf(body.role)
				const result = await deleteMemoryEntriesDirect(ctx, workspace.root, { scope, role, ids: body.ids, exec })
				invalidateMemoryDigest(workspace.root)
				writeJson(res, 200, { ok: true, scope, role, ...result })
				return
			}
			writeJson(res, 404, { ok: false, error: '未知记忆动作。' })
		} catch (error) {
			writeJson(res, 400, { ok: false, error: messageOf(error) })
		}
	}

	return {
		handleStatus,
		handleEntries,
		handleDelete: (ctx, req, res) => handleWrite(ctx, req, res, 'delete'),
	}
}
