/**
 * 人的硬约束（HD）的**纯函数派生层**：作用域、状态、排序、分桶预算、视图过滤、写入计划。
 *
 * 为什么单开一份：真源只有一个（`.ops/human.json`，append-only），**不复制、不写角色文件**；
 * 每个 agent 能看到的子集由装配期按「global + 本角色」现算（ADR-003 决策 1）。
 * 本文件因此**不依赖 `team/`、不读文件、不打印**：同一输入两次输出逐字相等（`now` 相同时）。
 *
 * 口径（ADR-003 决策 3/4/7/8）：
 *   · 状态四档，优先级 `revoked > superseded > expired > active`；撤销 / 取代不可逆、无递归。
 *   · `overrides` 不改变被覆盖条的状态，只在**该角色视角**里把它排除。
 *   · 排序：作用域具体度（`role:<id>` 先于 `global`）→ veto 先于 constraint → 时间倒序。
 *   · 预算分桶（缺省「全局 3 + 本角色 2」）：veto 不占配额、永不因配额丢弃；被挡下的条数
 *     不静默，由调用方渲染成「另有 N 条未列出」一行。
 *   · 读侧容错：坏 `scope` 跳过并返回 notes；坏 `expires_at` 按不过期处理并返回 notes。不抛。
 *
 * 修订 1（HD-023）：`scope` 还接受**非空数组**（只列 `role:<id>`），一条给多个角色。
 * 归一函数是 `scopesOf`（返回 scopes / roles / isGlobal / invalid）；计数按 word（一条多角色只算 1 条），
 * lead 的角色摘要按 membership（每个列出的角色各 +1）——两个数不是同一个数，别混用。
 */

import { roleIdFindings } from './roster.js'

/** 分桶预算缺省值（单源）：全局桶 3 条非 veto + 本角色桶 2 条非 veto。 */
export const HUMAN_BUDGET_DEFAULT = { global: 3, role: 2 }

/** 硬约束的类别（只有这两类进系统提示段）。 */
const HARD_KINDS = ['constraint', 'veto']
/** 预算配置读不懂时的那句（调用方原样放进段里的失败行）。 */
const BUDGET_WARNING = '人的约束预算配置读不懂（已用缺省 3,2）'
const ID_PATTERN = /^HD-\d{3}$/

/** 时间戳读取（与 `memory-digest` 原来的 `recencyKeyOf` 同口径；那是排序的唯一正文）。 */
function recencyKeyOf(word) {
	const at = typeof word?.at === 'string' ? Date.parse(word.at) : NaN
	const id = String(word?.id ?? '')
	const parsed = ID_PATTERN.exec(id)
	return {
		hasAt: Number.isFinite(at) ? 1 : 0,
		at: Number.isFinite(at) ? at : 0,
		idNumber: parsed === null ? -1 : Number(parsed[1]),
	}
}

function isValidIso(value) {
	return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Date.parse(value))
}

/**
 * 预算：常量单源在本文件；环境变量 `DSH_TEAM_HUMAN_BUDGET="3,2"` 可覆盖（两个 0–10 的整数）。
 * 值读不懂 ⇒ 回落缺省，并把 warning 交给调用方（不静默）。
 */
export function budgetOf(env = process.env) {
	const raw = env?.DSH_TEAM_HUMAN_BUDGET
	if (raw === undefined || raw === null || String(raw).trim() === '') return { ...HUMAN_BUDGET_DEFAULT, warning: '' }
	const parts = String(raw).split(',').map((part) => part.trim())
	if (parts.length !== 2 || parts.some((part) => !/^\d+$/.test(part))) return { ...HUMAN_BUDGET_DEFAULT, warning: BUDGET_WARNING }
	const [global, role] = parts.map(Number)
	if (global > 10 || role > 10) return { ...HUMAN_BUDGET_DEFAULT, warning: BUDGET_WARNING }
	return { global, role, warning: '' }
}

/** 单个 `role:<id>` 字符串 → 角色 id（不合法返回空串）；形状正文仍是 `roleIdFindings`。 */
function roleOfScopeString(value) {
	if (typeof value !== 'string' || !value.startsWith('role:')) return ''
	const roleId = value.slice('role:'.length)
	return value === 'role:' + roleId && roleIdFindings(roleId).length === 0 ? roleId : ''
}

/**
 * 作用域归一（唯一正文）：缺省 / `global` / 单值 `role:<id>` / **非空数组**。
 * 数组里出现 `global`、空数组、非字符串元素、坏形状 ⇒ `invalid`（读侧跳过并记 note）。
 * 数组内重复去重（保留首次出现顺序）；去重后只剩 1 个仍按数组返回（形状由调用方声明）。
 * 只做**形状**判定，不查名册（名册校验在写入计划 `planWordWrite` 里）。
 */
export function scopesOf(word) {
	const raw = word?.scope
	if (raw === undefined || raw === null || raw === '') return { scopes: ['global'], roles: [], isGlobal: true, invalid: false }
	if (typeof raw === 'string') {
		if (raw === 'global') return { scopes: ['global'], roles: [], isGlobal: true, invalid: false }
		const roleId = roleOfScopeString(raw)
		if (roleId !== '') return { scopes: ['role:' + roleId], roles: [roleId], isGlobal: false, invalid: false }
		return { scopes: [], roles: [], isGlobal: false, invalid: true }
	}
	if (Array.isArray(raw)) {
		for (const item of raw) {
			// 数组里混 `global` ⇒ 拒收（不归一）：归一成 global 会静默扩大适用面。
			if (item === 'global') return { scopes: [], roles: [], isGlobal: false, invalid: true }
		}
		const scopes = []
		const roles = []
		for (const item of raw) {
			const roleId = roleOfScopeString(item)
			if (roleId === '') return { scopes: [], roles: [], isGlobal: false, invalid: true }
			const scope = 'role:' + roleId
			if (scopes.includes(scope)) continue
			scopes.push(scope)
			roles.push(roleId)
		}
		if (scopes.length === 0) return { scopes: [], roles: [], isGlobal: false, invalid: true }
		return { scopes, roles, isGlobal: false, invalid: false }
	}
	return { scopes: [], roles: [], isGlobal: false, invalid: true }
}

/**
 * `human_words`（action=list）的 scope 过滤值归一：`all` / 单值 / 数组。
 * 数组元素只认 `global` / `role:<id>`，**不许含 `all`**（混写语义不明确）、不许为空；数组内去重。
 * @returns `{ filter: 'all' | 'set', values: string[], invalid: boolean }`
 */
export function parseScopeFilter(value) {
	if (value === undefined || value === null || value === '') return { filter: 'all', values: [], invalid: false }
	if (typeof value === 'string') {
		if (value === 'all') return { filter: 'all', values: [], invalid: false }
		if (value === 'global') return { filter: 'set', values: ['global'], invalid: false }
		const roleId = roleOfScopeString(value)
		if (roleId === '') return { filter: 'set', values: [], invalid: true }
		return { filter: 'set', values: ['role:' + roleId], invalid: false }
	}
	if (Array.isArray(value)) {
		const values = []
		for (const item of value) {
			if (item === 'all') return { filter: 'set', values: [], invalid: true }
			if (item === 'global') {
				if (!values.includes('global')) values.push('global')
				continue
			}
			const roleId = roleOfScopeString(item)
			if (roleId === '') return { filter: 'set', values: [], invalid: true }
			const scope = 'role:' + roleId
			if (!values.includes(scope)) values.push(scope)
		}
		if (values.length === 0) return { filter: 'set', values: [], invalid: true }
		return { filter: 'set', values, invalid: false }
	}
	return { filter: 'set', values: [], invalid: true }
}

/**
 * 状态派生（纯函数）：`revoked > superseded > expired > active`，前两者不可逆、不看声明者自身状态。
 * @returns `Map<id, { status, by?, note? }>`
 */
export function statusesOf(words, { now = Date.now() } = {}) {
	const rows = Array.isArray(words) ? words : []
	const revokedBy = new Map()
	const supersededBy = new Map()
	for (const word of rows) {
		if (Array.isArray(word?.revokes)) for (const id of word.revokes) if (!revokedBy.has(id)) revokedBy.set(id, word.id)
		if (Array.isArray(word?.supersedes)) for (const id of word.supersedes) if (!supersededBy.has(id)) supersededBy.set(id, word.id)
	}
	const statuses = new Map()
	for (const word of rows) {
		const id = typeof word?.id === 'string' ? word.id : ''
		if (id === '') continue
		if (revokedBy.has(id)) {
			statuses.set(id, { status: 'revoked', by: revokedBy.get(id) })
			continue
		}
		if (supersededBy.has(id)) {
			statuses.set(id, { status: 'superseded', by: supersededBy.get(id) })
			continue
		}
		const expires = word?.expires_at
		if (expires !== undefined && expires !== null && expires !== '') {
			if (!isValidIso(expires)) {
				statuses.set(id, { status: 'active', note: 'expires_at 读不懂（按不过期处理）' })
				continue
			}
			if (Date.parse(expires) <= now) {
				statuses.set(id, { status: 'expired' })
				continue
			}
		}
		statuses.set(id, { status: 'active' })
	}
	return statuses
}

/** 排序：作用域具体度 → veto 先于 constraint → 时间倒序（同 recencyKeyOf）。 */
function compareWords(left, right) {
	const ka = recencyKeyOf(left)
	const kb = recencyKeyOf(right)
	const leftScope = scopesOf(left)
	const rightScope = scopesOf(right)
	const roleA = leftScope.roles.length > 0 ? 1 : 0
	const roleB = rightScope.roles.length > 0 ? 1 : 0
	const vetoA = left?.kind === 'veto' ? 1 : 0
	const vetoB = right?.kind === 'veto' ? 1 : 0
	return (
		roleB - roleA ||
		leftScope.roles.length - rightScope.roles.length ||
		vetoB - vetoA ||
		kb.hasAt - ka.hasAt ||
		kb.at - ka.at ||
		kb.idNumber - ka.idNumber ||
		String(right?.id ?? '').localeCompare(String(left?.id ?? ''))
	)
}

function bodyOf(word) {
	return word.kind === 'veto' ? String(word.reason || word.text || '') : String(word.text ?? '')
}

function scopeTagOf(word) {
	const normalized = scopesOf(word)
	return normalized.isGlobal ? '' : normalized.scopes.join(' / ')
}

function lineOf(word) {
	const tag = scopeTagOf(word)
	const label = word.kind === 'veto' ? '否决' : '约束'
	return `- [${String(word.id ?? 'HD-???')}] ${label}${tag === '' ? '' : `（${tag}）`}：${bodyOf(word)}`
}

/** 纯撤销条（只 revokes、没有 supersedes/overrides）不进段：正文只供审计与列表。 */
function isPureRevoke(word) {
	return Array.isArray(word?.revokes) && word.revokes.length > 0 && !(Array.isArray(word?.supersedes) && word.supersedes.length > 0) && !(Array.isArray(word?.overrides) && word.overrides.length > 0)
}

/** `overrides` 声明要排除的全局条 id（只取可见的角色条；覆盖是声明式的，不改状态）。 */
function overriddenGlobalIds(visibleRoleWords) {
	const ids = new Set()
	for (const word of visibleRoleWords) {
		if (Array.isArray(word?.overrides)) for (const id of word.overrides) ids.add(id)
	}
	return ids
}

function normalizeBudget(budget) {
	if (budget === undefined || budget === null) return { ...HUMAN_BUDGET_DEFAULT, warning: '' }
	const global = Number.isInteger(budget.global) ? budget.global : HUMAN_BUDGET_DEFAULT.global
	const role = Number.isInteger(budget.role) ? budget.role : HUMAN_BUDGET_DEFAULT.role
	return { global, role, warning: typeof budget.warning === 'string' ? budget.warning : '' }
}

/**
 * 可见集：硬约束 + active + 作用域匹配 + 本角色视角排除 `overrides` 的全局条。
 * 返回 `{ visible, notes }`；`visible` 元素是原 word。
 */
function visibleHardWords(words, { role, isLead, now, notes }) {
	const rows = Array.isArray(words) ? words : []
	const statuses = statusesOf(rows, { now })
	const visible = []
	for (const word of rows) {
		if (word === null || typeof word !== 'object') continue
		if (!HARD_KINDS.includes(word.kind)) continue
		const id = typeof word.id === 'string' ? word.id : ''
		if (id === '') continue
		const scope = scopesOf(word)
		if (scope.invalid) {
			notes.push(`${id} 的 scope 读不懂（已忽略）`)
			continue
		}
		const status = statuses.get(id)?.status ?? 'active'
		const note = statuses.get(id)?.note
		if (note !== undefined) notes.push(`${id} 的 ${note}`)
		if (status !== 'active') continue
		if (isPureRevoke(word)) continue
		if (!isLead) {
			if (!(scope.isGlobal || (role !== '' && scope.roles.includes(role)))) continue
		}
		visible.push(word)
	}
	if (!isLead) {
		// 覆盖只在本角色视角生效：本角色条声明 overrides 的全局条被排除；别的角色与 lead 不受影响。
		const roleWords = visible.filter((word) => scopesOf(word).roles.includes(role))
		const overridden = overriddenGlobalIds(roleWords)
		return { visible: visible.filter((word) => !(scopesOf(word).isGlobal && overridden.has(word.id))), notes }
	}
	return { visible, notes }
}

/**
 * 段里的「人的硬约束」小节：header + 行 + （lead 的角色摘要）+ 被挡下计数行。
 * @returns `{ lines, counts, shown, dropped, notes }`
 *   `counts` 是**可见集**（active 硬约束）的条数，`shown` 是正文行数，`dropped` 是可见集 - 展示集。
 */
export function constraintLinesFor(words, { role = '', isLead = false, now = Date.now(), budget } = {}) {
	const notes = []
	const info = normalizeBudget(budget)
	if (info.warning !== '') notes.push(info.warning)
	const { visible } = visibleHardWords(words, { role, isLead, now, notes })
	const globalWords = visible.filter((word) => scopesOf(word).isGlobal)
	const roleWords = visible.filter((word) => !scopesOf(word).isGlobal)
	const byRole = new Map()
	// lead 摘要按 **membership** 计：一条多角色在每个列出的角色下各 +1（合计可以大于 counts.role）。
	for (const word of roleWords) {
		for (const roleId of scopesOf(word).roles) byRole.set(roleId, (byRole.get(roleId) ?? 0) + 1)
	}
	const counts = { global: globalWords.length, role: roleWords.length, total: visible.length, roles: byRole.size }
	if (visible.length === 0) return { lines: [], counts, shown: 0, dropped: { global: 0, role: 0 }, notes }
	const vetoes = visible.filter((word) => word.kind === 'veto')
	const globalNonVeto = globalWords.filter((word) => word.kind !== 'veto').sort(compareWords)
	const roleNonVeto = roleWords.filter((word) => word.kind !== 'veto').sort(compareWords)
	const selected = []
	let droppedGlobal = 0
	let droppedRole = 0
	if (isLead) {
		// lead：全局桶 3 条非 veto + 全部全局 veto；角色作用域只给计数摘要，不列正文。
		const shownGlobal = globalNonVeto.slice(0, info.global)
		droppedGlobal = globalNonVeto.length - shownGlobal.length
		droppedRole = roleNonVeto.length
		selected.push(...shownGlobal)
		selected.push(...vetoes.filter((word) => scopesOf(word).isGlobal))
	} else {
		const shownGlobal = globalNonVeto.slice(0, info.global)
		const shownRole = roleNonVeto.slice(0, info.role)
		droppedGlobal = globalNonVeto.length - shownGlobal.length
		droppedRole = roleNonVeto.length - shownRole.length
		selected.push(...shownRole, ...shownGlobal, ...vetoes)
	}
	selected.sort(compareWords)
	const lines = []
	lines.push(
		isLead
			? `人的硬约束（生效：全局 ${counts.global} / 角色作用域 ${counts.role} 条·${counts.roles} 个角色；原文用 human_words（action=list））：`
			: `人的硬约束（生效：全局 ${counts.global} / 本角色 ${counts.role}；原文用 human_words（action=list））：`,
	)
	for (const word of selected) lines.push(lineOf(word))
	if (isLead && roleWords.length > 0) {
		// 最多 5 个角色，按条数降序、同数按 id 升序；超出写「等 N 个角色」。
		const ranked = [...byRole.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		const head = ranked.slice(0, 5).map(([id, count]) => `${id} ${count} 条`).join(' / ')
		const overflow = ranked.length > 5 ? ` 等 ${ranked.length} 个角色` : ''
		lines.push(`- 角色作用域：${head}${overflow}（human_words action=list 看全量）`)
	}
	const droppedTotal = droppedGlobal + droppedRole
	if (isLead ? droppedGlobal > 0 : droppedTotal > 0) {
		// lead 的角色条由上面的摘要行交代，不进「未列出」计数（两者不重复计同一批条）。
		lines.push(isLead ? `…（另有 ${droppedGlobal} 条全局约束未列出；human_words action=list 看全量）` : `…（另有 ${droppedTotal} 条未列出：全局 ${droppedGlobal} / 本角色 ${droppedRole}；human_words action=list 看全量）`)
	}
	return { lines, counts, shown: selected.length, dropped: { global: droppedGlobal, role: droppedRole }, notes }
}

/**
 * 列表视图（`human_words` action=list 用）：可见集 + scope / status / kind 过滤。
 * `counts.hard` 与系统提示段的计数同口径（消费方据此证明「段头 == 工具读数」）。
 */
export function filterWordsForView(words, { role = '', isLead = false, kind, scope = 'all', status = 'all', now = Date.now() } = {}) {
	const notes = []
	const rows = Array.isArray(words) ? words : []
	const statuses = statusesOf(rows, { now })
	const { visible } = visibleHardWords(rows, { role, isLead, now, notes })
	// 列表要能审计纯撤销条与软类别：以「作用域可见」为准重新算一遍（不套硬约束/active 过滤）。
	const base = []
	for (const word of rows) {
		if (word === null || typeof word !== 'object') continue
		const id = typeof word?.id === 'string' ? word.id : ''
		if (id === '') continue
		const wordScope = scopesOf(word)
		if (wordScope.invalid) continue
		if (!isLead) {
			if (!(wordScope.isGlobal || (role !== '' && wordScope.roles.includes(role)))) continue
		}
		base.push(word)
	}
	// `overrides` 与系统提示段（`visibleHardWords`）同一口径：只从**可见集**里的角色条收集 ——
	// active、非纯撤销、作用域匹配。`base` 不看 status，不能拿它收 overrides：声明覆盖的角色条被
	// 撤销 / 取代 / 过期后，段里全局条已经回来，列表却还会继续把它藏起来。
	const roleWords = visible.filter((word) => !scopesOf(word).isGlobal)
	const overridden = isLead ? new Set() : overriddenGlobalIds(roleWords)
	const viewable = base.filter((word) => !(scopesOf(word).isGlobal && overridden.has(word.id)))
	// scope 过滤：`all` / 单值 / 数组；数组按**交集**命中（与请求集合有交集即命中）。
	const wanted = parseScopeFilter(scope)
	if (wanted.invalid) throw new Error('scope 过滤值读不懂（只认 all / global / role:<id>，或它们的非空数组；数组不许含 all）。')
	const filtered = viewable.filter((word) => {
		if (kind !== undefined && kind !== null && kind !== 'all' && word.kind !== kind) return false
		if (wanted.filter !== 'all' && !scopesOf(word).scopes.some((scopeValue) => wanted.values.includes(scopeValue))) return false
		const wordStatus = statuses.get(word.id)?.status ?? 'active'
		if (status !== undefined && status !== null && status !== 'all' && wordStatus !== status) return false
		return true
	})
	const rowsOut = filtered.map((word) => ({ ...word, status: statuses.get(word.id)?.status ?? 'active' }))
	const counts = { total: rowsOut.length, global: 0, role: 0, byStatus: { active: 0, superseded: 0, revoked: 0, expired: 0 } }
	for (const word of rowsOut) {
		if (scopesOf(word).isGlobal) counts.global += 1
		else counts.role += 1
		counts.byStatus[word.status] = (counts.byStatus[word.status] ?? 0) + 1
	}
	// 与系统提示段同口径的硬约束计数（active、非纯撤销、已按角色视角排除 overrides）。
	const hard = { global: 0, role: 0 }
	const visibleIds = new Set(visible.map((word) => word.id))
	for (const word of rows) {
		if (!visibleIds.has(word.id)) continue
		if (scopesOf(word).isGlobal) hard.global += 1
		else hard.role += 1
	}
	counts.hard = hard
	return { rows: rowsOut, counts, notes }
}

function normalizeIdList(value, label) {
	if (value === undefined || value === null) return undefined
	if (!Array.isArray(value)) throw new Error(`${label} 必须是 HD 编号数组。`)
	const ids = []
	for (const item of value) {
		if (typeof item !== 'string' || !ID_PATTERN.test(item)) throw new Error(`${label} 里只认 HD-<三位序号> 形状：${JSON.stringify(item)}。`)
		if (!ids.includes(item)) ids.push(item)
	}
	return ids.length === 0 ? undefined : ids
}

/**
 * 写入计划（`human_words` 的 record 用）：把新条的作用域 / 取代 / 撤销 / 覆盖字段校验一遍。
 *
 * 校验不过一律抛 `Error`（调用方不落盘）。不判语义：`conflictHints` 只列出「生效范围内同类且
 * active」的已有条，提示协调器需要时显式取代 / 覆盖 —— 未声明时两条同时生效（ADR-003 决策 8）。
 * @returns `{ fields, warnings, hints }`
 */
export function planWordWrite({ words, args, roleIds = [], now = Date.now() } = {}) {
	const rows = Array.isArray(words) ? words : []
	const input = args ?? {}
	const kind = input.kind
	const hard = HARD_KINDS.includes(kind)
	const fields = {}
	const warnings = []
	const rawListFields = ['supersedes', 'revokes', 'overrides']
	const hasScope = input.scope !== undefined && input.scope !== null && input.scope !== ''
	const hasRelation = rawListFields.some((name) => input[name] !== undefined && input[name] !== null && (Array.isArray(input[name]) ? input[name].length > 0 : true))
	const hasExpires = input.expires_at !== undefined && input.expires_at !== null && input.expires_at !== ''
	if (!hard && (hasScope || hasRelation)) {
		throw new Error('作用域与 supersedes / revokes / overrides 只能出现在 constraint / veto 上（goal / preference 带这些字段 ⇒ 拒绝）。')
	}
	// ① scope 归一（单值 / 数组）+ 现场角色 id；数组逐个校验、去重、不许含 global
	let isGlobal = true
	let scopes = ['global']
	let roles = []
	let scopeValue = 'global'
	if (hasScope) {
		if (input.scope === 'global') {
			// 单值 global：保持默认
		} else if (Array.isArray(input.scope)) {
			if (input.scope.length === 0) throw new Error('scope 数组不能为空（没有作用域不是合法约束）。')
			if (input.scope.includes('global')) throw new Error('scope 数组里不许出现 "global"：要全局就写单值 "global"，要角色就只列 role:<id>。')
			const seen = []
			for (const item of input.scope) {
				const roleId = roleOfScopeString(item)
				if (roleId === '') throw new Error(`scope 数组元素只认 "role:<角色 id>" 字符串：${JSON.stringify(item)}。`)
				if (!Array.isArray(roleIds) || !roleIds.includes(roleId)) {
					throw new Error(`role:${roleId} 不是现场角色 id；当前角色：${Array.isArray(roleIds) && roleIds.length > 0 ? roleIds.join(' / ') : '（名册为空）'}。`)
				}
				const normalized = 'role:' + roleId
				if (seen.includes(normalized)) continue
				seen.push(normalized)
			}
			scopes = seen
			roles = seen.map((scopeText) => scopeText.slice('role:'.length))
			isGlobal = false
			scopeValue = seen.slice()
		} else if (typeof input.scope === 'string') {
			const roleId = roleOfScopeString(input.scope)
			if (roleId === '') throw new Error(`scope 只认 "global"、单值 "role:<角色 id>" 或只含角色的非空数组：${JSON.stringify(input.scope)}。`)
			if (!Array.isArray(roleIds) || !roleIds.includes(roleId)) {
				throw new Error(`role:${roleId} 不是现场角色 id；当前角色：${Array.isArray(roleIds) && roleIds.length > 0 ? roleIds.join(' / ') : '（名册为空）'}。`)
			}
			scopes = ['role:' + roleId]
			roles = [roleId]
			isGlobal = false
			scopeValue = 'role:' + roleId
		} else {
			throw new Error(`scope 只认 "global"、单值 "role:<角色 id>" 或只含角色的非空数组：${JSON.stringify(input.scope)}。`)
		}
	}
	const scopeSetLine = (values) => (values.length === 0 ? '读不懂的 scope' : values.join(' / '))
	/** 「同 scope」= 归一后的作用域集合完全相等（顺序无关；`['role:qa']` 与 `'role:qa'` 视为相等）。 */
	const sameScopeSet = (left, right) => left.length === right.length && left.every((value) => right.includes(value))
	// ② ref 非空必须是单值 global
	const ref = typeof input.ref === 'string' ? input.ref.trim() : ''
	if (ref !== '' && !isGlobal) throw new Error('带 ref（计划批准 / mandate）的条必须是 scope: global。')
	// ③ 目标存在且 kind ∈ {constraint, veto}
	const byId = new Map(rows.filter((word) => typeof word?.id === 'string').map((word) => [word.id, word]))
	const targetOf = (id) => {
		const target = byId.get(id)
		if (target === undefined) throw new Error(`目标 ${id} 不在 .ops/human.json 里。`)
		if (!HARD_KINDS.includes(target.kind)) throw new Error(`目标 ${id} 的类别是 ${String(target.kind)}；supersedes / revokes / overrides 只指向 constraint / veto。`)
		return target
	}
	const supersedes = normalizeIdList(input.supersedes, 'supersedes')
	const revokes = normalizeIdList(input.revokes, 'revokes')
	const overrides = normalizeIdList(input.overrides, 'overrides')
	for (const id of supersedes ?? []) {
		const target = targetOf(id)
		if (!sameScopeSet(scopesOf(target).scopes, scopes)) {
			throw new Error(`supersedes 只能取代**同作用域集合**的条：${id} 是 ${scopeSetLine(scopesOf(target).scopes)}，新条是 ${scopeSetLine(scopes)}。要换范围请先记一条 global 纯撤销条再记新条，或对个别角色用 overrides。`)
		}
	}
	for (const id of revokes ?? []) {
		const target = targetOf(id)
		if (!isGlobal && !sameScopeSet(scopesOf(target).scopes, scopes)) {
			throw new Error(`role 作用域的新条只能撤销**同作用域集合**的条：${id} 是 ${scopeSetLine(scopesOf(target).scopes)}，新条是 ${scopeSetLine(scopes)}。`)
		}
	}
	for (const id of overrides ?? []) {
		const target = targetOf(id)
		if (isGlobal) throw new Error('overrides 只能出现在含角色的条上（role:<id> 单值或数组），用来排除全局条。')
		if (!scopesOf(target).isGlobal) throw new Error(`overrides 只能指向 global 条：${id} 是 ${scopeSetLine(scopesOf(target).scopes)}。`)
	}
	// ④ expires_at：非法拒收；早于落库时刻只告警。
	const expiresAt = typeof input.expires_at === 'string' ? input.expires_at.trim() : hasExpires ? String(input.expires_at) : ''
	if (hasExpires) {
		if (!isValidIso(expiresAt)) throw new Error('expires_at 必须是 ISO 日期/时刻。')
		if (Date.parse(expiresAt) <= now) warnings.push('expires_at 早于落库时刻：这条一落库即过期。')
	}
	if (hasScope) fields.scope = scopeValue
	if (supersedes !== undefined) fields.supersedes = supersedes
	if (revokes !== undefined) fields.revokes = revokes
	if (overrides !== undefined) fields.overrides = overrides
	if (hasExpires) fields.expires_at = expiresAt
	// ⑤ conflictHints：只提示，不判语义。生效范围 = 新条的作用域可见范围；同类 = 同 kind；只列 active。
	const statuses = statusesOf(rows, { now })
	const declared = new Set([...(supersedes ?? []), ...(revokes ?? []), ...(overrides ?? [])])
	const inEffect = (word) => {
		const wordScope = scopesOf(word)
		if (isGlobal) return true
		if (wordScope.isGlobal) return true
		return wordScope.roles.some((roleId) => roles.includes(roleId))
	}
	const related = rows
		.filter((word) => HARD_KINDS.includes(word.kind) && word.kind === kind && !declared.has(word.id) && statuses.get(word.id)?.status === 'active' && inEffect(word) && !isPureRevoke(word))
		.sort(compareWords)
	const ids = related.slice(0, 5).map((word) => word.id)
	return {
		fields,
		warnings,
		hints: {
			total: related.length,
			ids,
			message: '可能相关，需要取代 / 覆盖请用 supersedes / overrides；未声明时两条同时生效。',
		},
	}
}
