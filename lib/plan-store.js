/**
 * 项目计划存储：`docs/team/plans/<plan-id>.md` 的解析、格式化、状态机与风险分级。
 *
 * 计划是**可提交的真源**：目标、验收、步骤、证据都在 Markdown；看板与原生 goal 只是执行指针。
 * 这一层只做文件与状态机；goal 桥、看板与记忆写入在工具面（`lib/plan-tool.js`）接。
 */
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { commitText, readTextSnapshot, transact } from './ledger-store.js'
import { commaListOf, parseFrontMatter } from './role-text.js'

export const PLAN_STATUSES = ['draft', 'approved', 'running', 'paused', 'blocked', 'done', 'abandoned']
export const PLAN_RISK_CLASSES = ['A', 'B', 'C']
const PLAN_ID_RE = /^P-\d{8}-[0-9a-f]{4}$/
const STEP_FIELDS = 6
const PLAN_MAX_BYTES = 64 * 1024
const PLAN_MAX_STEPS = 24
export const ACTIVE_STATUSES = new Set(['approved', 'running', 'paused', 'blocked'])
const TERMINAL_STATUSES = new Set(['done', 'abandoned'])

/** 一份计划是否算「活跃」（`approved/running/paused/blocked`）—— 唯一判据；摘要与工具都走它。 */
export function isActiveStatus(status) {
	return ACTIVE_STATUSES.has(status)
}

/** 允许 A 级的前缀（按工作区相对路径；不是"允许写目录"）。 */
const A_PREFIXES = ['docs/', 'tests/', '.dsh/team-ops/memory/', 'docs/team/plans/']
/** C 级保护路径前缀 / 精确名。 */
const PROTECTED = [
	'AGENTS.md',
	'team/BASELINE.md',
	'team/rules/',
	'team/roles/',
	'package.json',
	'package-lock.json',
	'pnpm-lock.yaml',
	'yarn.lock',
	'.git/',
	'.github/',
	'deploy/',
	'docker-compose.yml',
]
const EXTERNAL_ACTIONS = ['publish', 'push', 'deploy', 'install', 'network', 'delete', 'credential', 'define', 'role_admin']

function normalizeText(value) {
	return String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
}

function safeRelativeScope(scope) {
	if (typeof scope !== 'string' || scope.trim() === '') return null
	const value = scope.trim().replace(/\\/g, '/')
	if (isAbsolute(value) || value.startsWith('../') || value.includes('/../') || value === '..') return null
	return value
}

function isProtectedScope(scope) {
	const value = scope.replace(/^\.\//, '')
	return PROTECTED.some((prefix) => value === prefix || value.startsWith(prefix))
}

function isAPrefix(scope) {
	return A_PREFIXES.some((prefix) => scope.startsWith(prefix))
}

function hasExternalAction(plan) {
	const actions = Array.isArray(plan.actions) ? plan.actions : []
	return actions.some((action) => EXTERNAL_ACTIONS.includes(String(action).toLowerCase()))
}

function hasExecutableAcceptance(plan) {
	const corpus = (plan.steps ?? []).map((step) => step.acceptance ?? '').join('\n')
	return /(?:npm test|node --test|pytest|go test|cargo test|命令|退出码)/.test(corpus)
}

/** 计划 id：`P-YYYYMMDD-4hex`。 */
export function newPlanId(date = new Date(), random = () => Math.floor(Math.random() * 0xffff)) {
	const yyyy = String(date.getFullYear())
	const mm = String(date.getMonth() + 1).padStart(2, '0')
	const dd = String(date.getDate()).padStart(2, '0')
	return `P-${yyyy}${mm}${dd}-${Math.floor(random()).toString(16).padStart(4, '0').slice(-4)}`
}

/** 计划文件路径；id 不合法直接拒。 */
export function planPathOf(workspace, id) {
	if (typeof workspace !== 'string' || workspace === '') throw new Error('planPathOf 需要工作区绝对路径。')
	if (typeof id !== 'string' || !PLAN_ID_RE.test(id)) throw new Error('计划 id 必须是 P-YYYYMMDD-4hex。')
	return join(workspace, 'docs', 'team', 'plans', id + '.md')
}

/** 状态迁移表：只能由计划工具推进，手改 front-matter 会被解析成状态不一致。 */
const TRANSITIONS = {
	draft: ['approved'],
	approved: ['running', 'abandoned'],
	running: ['paused', 'blocked', 'done', 'abandoned'],
	paused: ['running', 'abandoned'],
	blocked: ['running', 'abandoned'],
	done: [],
	abandoned: [],
}

/** 迁移能否发生；返回 `{ ok, reason }`，不抛。 */
export function canTransition(from, to) {
	if (!PLAN_STATUSES.includes(from) || !PLAN_STATUSES.includes(to)) return { ok: false, reason: `状态必须是 ${PLAN_STATUSES.join(' / ')}。` }
	const allowed = TRANSITIONS[from] ?? []
	return allowed.includes(to) ? { ok: true } : { ok: false, reason: `不允许 ${from} → ${to}；允许：${allowed.join(' / ') || '无（终态）'}。` }
}

function parseNumber(value, field, fallback, min, max) {
	if (value === undefined || value === null || value === '') return fallback
	const number = Number.parseInt(String(value), 10)
	if (!Number.isInteger(number) || number < min || number > max) throw new Error(`${field} 必须是 ${min}–${max} 的整数。`)
	return number
}

function parseStep(line, index) {
	const raw = String(line ?? '').trim()
	const match = /^[-*]\s+\[([ xX])\]\s+(.+)$/.exec(raw)
	if (match === null) throw new Error(`步骤第 ${index + 1} 行不是 "- [ ] S1 ｜ …" 形状。`)
	const fields = match[2].split(' ｜ ')
	if (fields.length !== STEP_FIELDS) throw new Error(`步骤第 ${index + 1} 行需要 ${STEP_FIELDS} 段（编号+标题 ｜ 验收 ｜ 写盘面 ｜ 依赖 ｜ 任务 ｜ 证据）。`)
	const [head, acceptance, writeScopes, depends, task, evidence] = fields
	const idMatch = /^(S\d+)\s+(.+)$/.exec(head)
	if (idMatch === null) throw new Error(`步骤第 ${index + 1} 行缺少 S<数字> 编号。`)
	return {
		done: match[1].toLowerCase() === 'x',
		id: idMatch[1],
		title: normalizeText(idMatch[2]),
		acceptance: normalizeText(acceptance),
		writeScopes: commaListOf(writeScopes).map(safeRelativeScope).filter(Boolean),
		depends: commaListOf(depends),
		task: normalizeText(task) === '—' || normalizeText(task) === '-' ? '' : normalizeText(task),
		evidence: normalizeText(evidence) === '—' || normalizeText(evidence) === '-' ? '' : normalizeText(evidence),
	}
}

/** 解析计划文件；失败即抛（不把坏计划当成新计划）。 */
export function parsePlan(text) {
	const body = String(text ?? '')
	if (body.length > PLAN_MAX_BYTES) throw new Error(`计划文件超过 ${PLAN_MAX_BYTES} 字节上限。`)
	const meta = parseFrontMatter(body)
	if (meta.kind !== 'plan') throw new Error('front-matter 的 kind 必须是 plan。')
	const id = String(meta.id ?? '')
	if (!PLAN_ID_RE.test(id)) throw new Error('计划 id 必须是 P-YYYYMMDD-4hex。')
	const status = String(meta.status ?? 'draft')
	if (!PLAN_STATUSES.includes(status)) throw new Error(`status 取值必须是 ${PLAN_STATUSES.join(' / ')}。`)
	const objective = normalizeText(meta.objective)
	if (objective === '') throw new Error('objective 必填。')
	const writeScopes = commaListOf(meta.write_scopes).map(safeRelativeScope)
	if (writeScopes.some((scope) => scope === null)) throw new Error('write_scopes 必须是工作区相对具体文件，不能有绝对路径 / ..。')
	const actions = commaListOf(meta.actions).map((action) => normalizeText(action))
	const steps = []
	const stepLines = body.split(/\r?\n/).filter((line) => /^\s*[-*]\s+\[[ xX]\]\s+/.test(line))
	for (const line of stepLines) steps.push(parseStep(line, steps.length))
	if (steps.length === 0) throw new Error('计划至少要有一步。')
	if (steps.length > PLAN_MAX_STEPS) throw new Error(`计划步骤最多 ${PLAN_MAX_STEPS} 行。`)
	const seen = new Set()
	for (const step of steps) {
		if (seen.has(step.id)) throw new Error(`步骤编号 ${step.id} 重复。`)
		seen.add(step.id)
	}
	return {
		id,
		status,
		objective,
		approvedBy: normalizeText(meta.approved_by) === '-' ? '' : normalizeText(meta.approved_by),
		approvedAt: normalizeText(meta.approved_at) === '-' ? '' : normalizeText(meta.approved_at),
		pausedAt: normalizeText(meta.paused_at) === '-' || meta.paused_at === undefined ? '' : normalizeText(meta.paused_at),
		blockedAt: normalizeText(meta.blocked_at) === '-' || meta.blocked_at === undefined ? '' : normalizeText(meta.blocked_at),
		resumedBy: normalizeText(meta.resumed_by) === '-' || meta.resumed_by === undefined ? '' : normalizeText(meta.resumed_by),
		resumedAt: normalizeText(meta.resumed_at) === '-' || meta.resumed_at === undefined ? '' : normalizeText(meta.resumed_at),
		updatedAt: normalizeText(meta.updated_at) === '-' || meta.updated_at === undefined ? '' : normalizeText(meta.updated_at),
		createdAt: normalizeText(meta.created_at),
		riskClass: meta.risk_class === '-' || meta.risk_class === undefined ? '' : String(meta.risk_class),
		failures: parseNumber(meta.failures, 'failures', 0, 0, 99),
		blockedReason: normalizeText(meta.blocked_reason) === '-' || meta.blocked_reason === undefined ? '' : normalizeText(meta.blocked_reason),
		actions,
		maxSteps: parseNumber(meta.max_steps, 'max_steps', 24, 1, 24),
		maxFailures: parseNumber(meta.max_failures, 'max_failures', 2, 0, 10),
		maxHours: parseNumber(meta.max_hours, 'max_hours', 24, 1, 720),
		maxRoundsPerSession: parseNumber(meta.max_rounds_per_session, 'max_rounds_per_session', 12, 1, 100),
		writeScopes,
		steps,
	}
}

/** 格式化计划（front-matter + 验收判据 + 步骤）；写回时统一重排，避免两份格式并存。 */
export function formatPlan(plan) {
	const scopes = (plan.writeScopes ?? []).join(', ')
	const actions = (plan.actions ?? []).join(', ')
	const steps = (plan.steps ?? []).map((step) => {
		const flags = step.done ? 'x' : ' '
		const write = (step.writeScopes ?? []).join(', ') || '—'
		const depends = (step.depends ?? []).join(', ') || '—'
		return `- [${flags}] ${step.id} ${step.title} ｜ ${step.acceptance} ｜ ${write} ｜ ${depends} ｜ ${step.task || '—'} ｜ ${step.evidence || '—'}`
	})
	return [
		'---',
		'kind: plan',
		`id: ${plan.id}`,
		`status: ${plan.status}`,
		`objective: ${plan.objective}`,
		`approved_by: ${plan.approvedBy || '-'}`,
		`approved_at: ${plan.approvedAt || '-'}`,
		`paused_at: ${plan.pausedAt || '-'}`,
		`blocked_at: ${plan.blockedAt || '-'}`,
		`resumed_by: ${plan.resumedBy || '-'}`,
		`resumed_at: ${plan.resumedAt || '-'}`,
		`updated_at: ${plan.updatedAt || '-'}`,
		`created_at: ${plan.createdAt}`,
		`risk_class: ${plan.riskClass || '-'}`,
		`failures: ${plan.failures ?? 0}`,
		`blocked_reason: ${plan.blockedReason || '-'}`,
		`actions: ${actions}`,
		`max_steps: ${plan.maxSteps}`,
		`max_failures: ${plan.maxFailures}`,
		`max_hours: ${plan.maxHours}`,
		`max_rounds_per_session: ${plan.maxRoundsPerSession}`,
		`write_scopes: ${scopes}`,
		'---',
		'',
		`# 计划：${plan.objective}`,
		'',
		'## 验收判据',
		'',
		...((plan.steps ?? []).map((step) => `- ${step.id}：${step.acceptance}`)),
		'',
		'## 步骤',
		'',
		...steps,
		'',
	].join('\n')
}

/**
 * 风险分级（代码校验，不采信模型自报）：A/B/C。
 * 返回 `{ riskClass, reasons }`；任一保护路径 / 外部动作 / 越界 ⇒ C。
 */
export function riskClassOf(plan) {
	const reasons = []
	const scopes = Array.isArray(plan.writeScopes) ? plan.writeScopes : []
	if (scopes.length === 0) reasons.push('write_scopes 为空')
	if (scopes.some((scope) => safeRelativeScope(scope) === null)) reasons.push('write_scopes 有绝对路径 / ..')
	if (scopes.some((scope) => isProtectedScope(String(scope)))) reasons.push('write_scopes 命中保护路径')
	if (hasExternalAction(plan)) reasons.push('actions 命中外部/不可逆动作')
	const budgetsA = Number(plan.maxSteps) <= 8 && Number(plan.maxHours) <= 8 && Number(plan.maxFailures) <= 1 && Number(plan.maxRoundsPerSession) <= 8
	const budgetsB = Number(plan.maxSteps) <= 12 && Number(plan.maxHours) <= 12 && Number(plan.maxFailures) <= 1 && Number(plan.maxRoundsPerSession) <= 10
	if (reasons.length > 0) return { riskClass: 'C', reasons }
	if (scopes.every((scope) => isAPrefix(String(scope))) && budgetsA) return { riskClass: 'A', reasons: [] }
	if (scopes.every((scope) => safeRelativeScope(String(scope)) !== null) && budgetsB && hasExecutableAcceptance(plan)) return { riskClass: 'B', reasons: [] }
	return { riskClass: 'C', reasons: ['预算超 B 档或验收不含可执行测试命令'] }
}

/** 读计划；absent 返回 null，读失败抛（不把读失败当新计划）。 */
export async function readPlan(ctx, workspace, id, exec) {
	const path = planPathOf(workspace, id)
	const snapshot = await readTextSnapshot(ctx, path, exec)
	if (snapshot.kind === 'absent') return { kind: 'absent', path, plan: null, text: '' }
	return { kind: 'present', path, plan: parsePlan(snapshot.text), text: snapshot.text }
}

/** 列出全部计划（读不到目录按空；单个坏计划抛，不静默跳过）。 */
export async function listPlans(ctx, workspace) {
	const dir = join(workspace, 'docs', 'team', 'plans')
	let names = []
	try {
		names = await readdir(dir)
	} catch {
		return []
	}
	const rows = []
	for (const name of names.filter((item) => item.endsWith('.md')).sort()) {
		const text = await readFile(join(dir, name), 'utf8')
		const plan = parsePlan(text)
		rows.push({ ...plan, path: join(dir, name) })
	}
	return rows
}

/** 活跃计划（approved/running/paused/blocked）；多于一份即报错，不猜。 */
export async function activePlanOf(ctx, workspace) {
	const rows = (await listPlans(ctx, workspace)).filter((plan) => ACTIVE_STATUSES.has(plan.status))
	if (rows.length > 1) throw new Error(`同时有 ${rows.length} 份活跃计划：${rows.map((plan) => plan.id).join(' / ')}；先 done / abandoned 旧的。`)
	return rows[0] ?? null
}

/** 写计划：同文件串行 + 文本 CAS；创建父目录。 */
export async function writePlan(ctx, workspace, plan, options = {}) {
	const path = planPathOf(workspace, plan.id)
	await mkdir(dirname(path), { recursive: true })
	const nextText = formatPlan(plan)
	if (nextText.length > PLAN_MAX_BYTES) throw new Error(`计划文件超过 ${PLAN_MAX_BYTES} 字节上限。`)
	return transact(ctx, path, options.exec, async () => {
		const snapshot = await readTextSnapshot(ctx, path, options.exec)
		if (options.create === true && snapshot.kind === 'present') throw new Error(`计划 ${plan.id} 已存在；不改已批准计划，另开新计划。`)
		if (options.create !== true && snapshot.kind === 'absent') throw new Error(`计划 ${plan.id} 不存在。`)
		await commitText(ctx, path, snapshot, nextText, options.exec)
		return { ok: true, path, plan }
	})
}

/** 当前步骤：第一个未完成步骤；全部完成返回 null。 */
export function currentStepOf(plan) {
	return (plan.steps ?? []).find((step) => !step.done) ?? null
}

/** 终止计划（done/abandoned）不占活跃名额。 */
export function isTerminalPlan(plan) {
	return TERMINAL_STATUSES.has(plan.status)
}

/** 计划展示用的短标签（不放进交付文档标题；只用于回执/面板）。 */
export function planTagOf(plan) {
	return `${plan.id} · ${plan.status} · ${basename(plan.objective).slice(0, 60)}`
}
