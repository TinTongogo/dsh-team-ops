/**
 * **协作度量的派生层**（task-4 / 报告 §三 P1-4）：任务行 + 交接单 + 成员上下文 → 可复盘读数与 Markdown 摘要。
 *
 * 边界（三条）：
 *   · **纯派生不读盘**：`taskDerivationsOf` / `handoffGapMetricsOf` / `markdownSummaryOf` 只吃入参，
 *     不读 `now`、不读文件 —— 同一份输入永远同一份读数（复盘要能"同一快照复算一致"）；
 *   · **宿主读数只有一处**：`contextCostOf` 复用 `lib/member-context-routes.js` 的 `occupancyOf` /
 *     `cachedOccupancyOf`（与成员卡、详情页**同一个**占用口径），本模块不另写 token 估算器；
 *   · **不编时间**：原生 `TeamTaskView` 的 schema 没有 `createdAt` / `updatedAt`（只有 id / revision /
 *     subject / description / status / owner / blockedBy / writeScopes / ready / writeScopeWarnings），
 *     所以实盘通常没有时间读数 —— 没有就如实标「无时间读数」，**不拿 now 或文件 mtime 顶替**。
 *
 * 旧字段（`tasks` / `handoffs` / `conflicts` / `packMissing`）仍由 `lib/collab.js` 产出，这里不碰。
 */
import { cachedOccupancyOf, occupancyOf, sessionHeaderMapOf } from './member-context-routes.js'
import { TASK_PACKAGE_MARKER, readTaskPackage } from './task-package.js'
import { memberBackendOf } from '../team/member-backend.js'

/** 时间读数的单位：毫秒（摘要里再换成人话）。 */
export const METRICS_TIME_UNIT = 'ms'

/** 复核卡的识别词（与 `team/gate/board-task.js` 的 `reviewCardOf` 同一套「复核 / 审查 / review」约定）。 */
const REVIEW_CARD_RE = /复核|审查|review/i
/** 任务包块（展示剥离用）：marker 只从 `lib/task-package.js` 取，不在这里抄第二份字面量。 */
const TASK_PACKAGE_BLOCK_RE = new RegExp(`<!--\\s*${TASK_PACKAGE_MARKER}[\\s\\S]*?-->`, 'g')
/** 返工的**文本**线索（更窄的辅助口径；主口径见 `rework.basis`）。 */
const REWORK_MENTION_RE = /打回|返工|返修|rework|reject/i
/** 任务号引用：`task-12` / `T-12` 都归一成 `task-12`。 */
const TASK_REF_RE = /(?:task|T)-(\d+)/g
/** 成员名约定 `<角色 id>-<序号>`（与 `roleOfName` 同一约定：取最后一段数字之前的全部）。 */
const MEMBER_ROLE_RE = /^(.+)-\d+$/

/** 可选服务取值：`ctx.get(name)` 优先（宿主 Guard 只放行这一条），取不到再退回直接读属性。 */
function serviceOf(ctx, name) {
	if (typeof ctx?.get === 'function') {
		try {
			const service = ctx.get(name)
			if (service !== undefined) return service
		} catch {
			/* 注册表读不到 ⇒ 试下面那条 */
		}
	}
	try {
		return ctx?.[name]
	} catch {
		return undefined
	}
}

/** 原生三态归一：中文三档（面板/旧账写法）与英文三档都认。 */
function statusOf(row) {
	const raw = typeof row?.status === 'string' ? row.status.trim() : ''
	if (raw === '已完成' || raw === 'completed') return 'completed'
	if (raw === '进行中' || raw === 'in_progress') return 'in_progress'
	if (raw === '待办' || raw === 'pending') return 'pending'
	if (raw === 'deleted') return 'deleted'
	return 'other'
}

/** 任务行负责人的角色 id：`<角色>-<序号>` 取角色部分，否则原样；空 ⇒ `未认领`。 */
export function roleOfOwner(value) {
	const text = typeof value === 'string' ? value.trim() : ''
	if (text === '') return '未认领'
	const matched = MEMBER_ROLE_RE.exec(text)
	return matched === null ? text : matched[1]
}

/** 计数字典加一。 */
function increment(map, key, delta = 1) {
	map.set(key, (map.get(key) ?? 0) + delta)
}

/** 按 key 升序把 Map 摊成数组（读数顺序稳定，摘要才能逐字复算）。 */
function sortedEntries(map) {
	return [...map.entries()].sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
}

/** 一位小数（百分比用；避免 0.30000000000000004 这种读数）。 */
function round1(value) {
	return Math.round(value * 10) / 10
}

/** 时刻归一：接受 ISO 字符串或 epoch 毫秒非负数；其余（含 NaN / 负数 / 空串）⇒ null。 */
export function timeMsOf(value) {
	if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null
	if (typeof value !== 'string') return null
	const text = value.trim()
	if (text === '') return null
	const parsed = Date.parse(text)
	return Number.isFinite(parsed) ? parsed : null
}

/** 中位数（偶数个取中间两个的均值后取整；空数组 ⇒ null）。 */
function medianOf(list) {
	if (list.length === 0) return null
	const sorted = [...list].sort((left, right) => left - right)
	const middle = Math.floor(sorted.length / 2)
	return sorted.length % 2 === 1 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2)
}

/** 一行的可读文本（subject + description；判定词与任务号都从这里取）。 */
function textOf(row) {
	return `${typeof row?.subject === 'string' ? row.subject : ''}\n${typeof row?.description === 'string' ? row.description : ''}`
}

/** 一段文本里出现的**任务号引用**（`task-12` / `T-12` 都归一；排除自己的号）。 */
function taskRefsInTextOf(row, text = textOf(row)) {
	const refs = new Set()
	const own = typeof row?.id === 'string' ? row.id.trim() : ''
	for (const matched of text.matchAll(TASK_REF_RE)) {
		const id = `task-${matched[1]}`
		if (id !== own) refs.add(id)
	}
	return refs
}

/**
 * 复核判定用的文本：**去掉任务包块**后的 subject + description。
 * 不剥块的话，返工卡任务包里的 `origin:"task-2 复核…"` 会把它自己误判成一张复核卡。
 */
function reviewTextOf(row) {
	return textOf(row).replace(TASK_PACKAGE_BLOCK_RE, ' ')
}

/**
 * 一条任务的**派生引用**：只认任务包 `origin` 里的显式任务号。
 * 为什么不扫自由文本：叙述里提到别的任务号很常见（"来源：task-11 / task-2"），那不等于派生。
 */
function taskRefsOf(row) {
	const refs = new Set()
	const own = typeof row?.id === 'string' ? row.id.trim() : ''
	const description = typeof row?.description === 'string' ? row.description : ''
	if (description === '') return refs
	const read = readTaskPackage(description)
	if (read.ok !== true || typeof read.package.origin !== 'string') return refs
	for (const matched of read.package.origin.matchAll(TASK_REF_RE)) {
		const id = `task-${matched[1]}`
		if (id !== own) refs.add(id)
	}
	return refs
}

/** 任务数量的**纯派生**：cycle time / WIP / 每角色吞吐 / 复核打回 / 返工。 */
/**
 * @param rows - 原生任务视图数组（`listTasks` 给的那一份；字段可以多，这里只读需要的）。
 * @returns `{ cycleTime, wip, throughput, review, rework }` —— 全部是确定性派生。
 */
export function taskDerivationsOf(rows) {
	const list = (Array.isArray(rows) ? rows : []).filter((row) => row !== null && typeof row === 'object')
	const completedIds = new Set()
	const wipByRole = new Map()
	const doneByRole = new Map()
	const cycles = []
	let completed = 0
	let missingTime = 0
	for (const row of list) {
		const status = statusOf(row)
		const id = typeof row.id === 'string' ? row.id.trim() : ''
		const role = roleOfOwner(row.ownerName ?? row.owner)
		if (status === 'completed') {
			completed += 1
			if (id !== '') completedIds.add(id)
			increment(doneByRole, role)
			const created = timeMsOf(row.createdAt ?? row.created_at)
			const updated = timeMsOf(row.updatedAt ?? row.updated_at)
			if (created === null || updated === null || updated < created) missingTime += 1
			else cycles.push(updated - created)
			continue
		}
		// WIP = **还没交出的已认领**（原生只有 in_progress 这一档；pending 是"还没开工"，不算在制）。
		if (status === 'in_progress') increment(wipByRole, role)
	}

	// ── cycle time（register → complete） ────────────────────────────────────
	// 原生没有时间字段：有 `createdAt` / `updatedAt` 才用；没有就不给数（不拿 now 估）。
	const cycleTime = cycles.length === 0
		? {
				available: false,
				reason:
					missingTime > 0
						? `无时间读数：${missingTime} 张已完成任务没有可用的 createdAt / updatedAt（原生任务视图不含时间字段，不拿 now 顶替）`
						: '无时间读数：还没有已完成任务',
				unit: METRICS_TIME_UNIT,
				samples: 0,
				missing: missingTime,
			}
		: {
				available: true,
				unit: METRICS_TIME_UNIT,
				samples: cycles.length,
				missing: missingTime,
				...(missingTime > 0 ? { note: `${missingTime} 张已完成任务缺时间戳，未计入` } : {}),
				averageMs: Math.round(cycles.reduce((sum, value) => sum + value, 0) / cycles.length),
				medianMs: medianOf(cycles),
				minMs: Math.min(...cycles),
				maxMs: Math.max(...cycles),
			}

	// ── 复核卡与打回 ────────────────────────────────────────────────────────
	// 复核卡 = 文本命中「复核 / 审查 / review」且**引用了板上另一条任务号**的卡（与 board-task 的
	// reviewCardOf 同一约定；不在文本里点名任务号的"复核"不当作某一次复核）。
	const reviewCards = new Map()
	for (const row of list) {
		const id = typeof row.id === 'string' ? row.id.trim() : ''
		if (id === '') continue
		const reviewText = reviewTextOf(row)
		if (!REVIEW_CARD_RE.test(reviewText)) continue
		// 复核卡要点名被复核的任务号（文本里点名即可；与 board-task 的 reviewCardOf 同一约定）。
		if (taskRefsInTextOf(row, reviewText).size === 0) continue
		reviewCards.set(id, row)
	}
	const reviewIds = new Set(reviewCards.keys())

	// ── 返工（复核后重开的派生卡） ──────────────────────────────────────────
	// **主口径**（结构性）：任务包 `origin` 里显式引用了板上一条**复核卡** ⇒ 该卡是复核打回后的返工。
	// 依据：BASELINE《验收、复核、放行》第 2 条「打回与返工一律开一条新任务并关联原任务号」。
	// 没有显式引用（自由文本、口头打回）的返工这里看不到 —— 不猜；`mentioned` 只给更窄的文本线索。
	const reworkRows = []
	const rejectedReviewIds = new Set()
	for (const row of list) {
		const refs = taskRefsOf(row)
		if (refs.size === 0) continue
		const rejected = [...refs].filter((ref) => reviewIds.has(ref))
		if (rejected.length === 0) continue
		reworkRows.push(row)
		for (const ref of rejected) rejectedReviewIds.add(ref)
	}
	const reworkByRole = new Map()
	for (const row of reworkRows) increment(reworkByRole, roleOfOwner(row.ownerName ?? row.owner))
	const mentioned = list
		.filter((row) => REWORK_MENTION_RE.test(textOf(row)))
		.map((row) => (typeof row.id === 'string' ? row.id.trim() : ''))
		.filter((id) => id !== '')

	const review =
		reviewCards.size === 0
			? {
					available: false,
					reason: '还没有复核卡（识别条件：文本含「复核 / 审查 / review」且引用板上任务号）',
					cards: 0,
					rejected: 0,
					rejectionRate: null,
				}
			: {
					available: true,
					cards: reviewCards.size,
					rejected: rejectedReviewIds.size,
					rejectionRate: round1((rejectedReviewIds.size / reviewCards.size) * 100),
					basis: '打回 = 有派生卡的任务包 origin 显式引用了这张复核卡（BASELINE：打回/返工开新任务并关联原任务号）；比例 = 被打回的复核卡 / 复核卡',
				}

	const rework = {
		count: reworkRows.length,
		byRole: sortedEntries(reworkByRole).map(([role, count]) => ({ role, count })),
		tasks: reworkRows.map((row) => (typeof row.id === 'string' ? row.id.trim() : '')).filter((id) => id !== ''),
		mentioned,
		basis: '返工主口径 = 任务包 origin 显式引用复核卡（结构性、可核）；mentioned 是文本线索（打回 / 返工 / rework / reject），只作辅助，不当结构判据',
	}

	return {
		cycleTime,
		wip: {
			count: [...wipByRole.values()].reduce((sum, value) => sum + value, 0),
			byRole: sortedEntries(wipByRole).map(([role, count]) => ({ role, count })),
		},
		throughput: {
			// **累计吞吐**，不是速率：原生没有时间窗，无法给"每小时完成数"。
			done: completed,
			byRole: sortedEntries(doneByRole).map(([role, count]) => ({ role, count })),
		},
		review,
		rework,
	}
}

/**
 * 交接单的**缺字段率**（与旧 `handoffs.gaps` 同一判据：artifact / path / need 任一为空）。
 * @param notes - 本次读到的交接单数组（`listHandoffNotes` 的 `notes`）。
 * @param total - 账上的总条数（不给就用数组长度）。
 * @returns `{ available, reason?, total, sampled, gaps, gapRate }`；`gapRate` 是百分比。
 */
export function handoffGapMetricsOf(notes, total) {
	const list = Array.isArray(notes) ? notes.filter((note) => note !== null && typeof note === 'object') : []
	const gaps = list.filter((note) => !note.artifact || !note.path || !note.need).length
	const totalCount = Number.isInteger(total) && total >= 0 ? total : list.length
	if (list.length === 0) {
		return { available: false, reason: '还没有交接单（缺字段率没有分母，不写 0%）', total: totalCount, sampled: 0, gaps: 0, gapRate: null }
	}
	return {
		available: true,
		total: totalCount,
		sampled: list.length,
		gaps,
		gapRate: round1((gaps / list.length) * 100),
		basis: '缺字段 = artifact / path / need 任一为空（与旧 handoffs.gaps 同一判据）；率按本次读到的交接单算',
	}
}

/** 一位成员的上下文占用 → 成员行（token / 窗口 / 百分比；读不到就是 null，不写 0）。 */
function memberCostRowOf(member, occupancy) {
	const name = typeof member?.name === 'string' && member.name !== '' ? member.name : typeof member?.id === 'string' ? member.id : ''
	const tokens = Number.isFinite(occupancy?.pressureTokens) ? occupancy.pressureTokens : Number.isFinite(occupancy?.projectedTokens) ? occupancy.projectedTokens : null
	const contextWindow = Number.isFinite(occupancy?.contextWindow) ? occupancy.contextWindow : null
	return {
		name,
		role: roleOfOwner(name),
		state: typeof occupancy?.state === 'string' ? occupancy.state : 'unknown',
		source: typeof occupancy?.source === 'string' ? occupancy.source : 'live',
		ended: occupancy?.ended === true,
		tokens,
		contextWindow,
		percent: tokens !== null && contextWindow !== null && contextWindow > 0 ? round1((tokens / contextWindow) * 100) : null,
		...(typeof occupancy?.reason === 'string' && occupancy.reason !== '' ? { reason: occupancy.reason } : {}),
	}
}

/** 成员名册：调用方给了就用那一份（/collab 已经读过），否则按成员后端 / agentTeams 现读。 */
async function memberRowsOf(ctx, exec, options) {
	if (Array.isArray(options?.members)) return { available: true, rows: options.members, source: 'options' }
	const backend = memberBackendOf(ctx)
	if (backend !== null && backend.capabilities.list === true) {
		try {
			const listed = await backend.list(exec?.agent)
			if (listed.ok === true) return { available: true, rows: Array.isArray(listed.rows) ? listed.rows : [], source: 'backend' }
			return { available: false, reason: listed.reason ?? '读不到成员名册', rows: [] }
		} catch (error) {
			return { available: false, reason: error instanceof Error ? error.message : String(error), rows: [] }
		}
	}
	const teams = serviceOf(ctx, 'agentTeams')
	if (teams !== null && teams !== undefined && typeof teams.listMembers === 'function') {
		try {
			const listed = await teams.listMembers(exec?.agent)
			return { available: true, rows: Array.isArray(listed) ? listed : [], source: 'agentTeams' }
		} catch (error) {
			return { available: false, reason: error instanceof Error ? error.message : String(error), rows: [] }
		}
	}
	return { available: false, reason: '读不到成员名册（这个部署没有成员后端，也没有 `agentTeams.listMembers`）', rows: [] }
}

/**
 * **成本 / 上下文读数**：每成员 token 占用 + 每任务粗估。
 *
 * 两条数据都复用成员卡那份口径（`occupancyOf` / `cachedOccupancyOf`）；**没有就如实说读不到**：
 * token-meter 缺 ⇒ `state: 'no-service'`；成员没有活会话且缓存 miss ⇒ `state: 'absent'`。
 * 每任务估算 = 同角色成员的已用 token 之和 ÷ 该角色已完成任务数 —— 是**粗估**（不是计量：
 * 一个成员可能同时在多条任务上），返回里标 `estimated: true` 与 `basis`，不冒充精确值。
 * @param ctx - 宿主 ctx。
 * @param exec - 调用方（`{ agent }` 给名册读；可缺）。
 * @param options - `{ rows, members }`：`rows` 是任务行（算每角色完成数），`members` 是已读到的名册行。
 */
export async function contextCostOf(ctx, exec, options = {}) {
	const roster = await memberRowsOf(ctx, exec, options)
	if (roster.available !== true) {
		return {
			available: false,
			reason: roster.reason,
			source: roster.source,
			members: [],
			perTask: { available: false, estimated: true, reason: roster.reason, byRole: [] },
		}
	}
	const rows = roster.rows.filter((row) => row !== null && typeof row === 'object')
	const agents = serviceOf(ctx, 'agents')
	const getLive = typeof agents?.get === 'function' ? (id) => agents.get(id) : () => undefined
	const live = []
	const pending = []
	for (const row of rows) {
		const id = typeof row?.id === 'string' ? row.id : ''
		const agent = id === '' ? undefined : getLive(id)
		if (agent !== undefined && agent !== null) live.push({ row, agent })
		else pending.push({ row, id })
	}
	// 已结束的成员才需要表头（一次 listSessions 全部共用；全活着就一次都不调）。
	const headerMap = pending.length === 0 ? null : await sessionHeaderMapOf(ctx)
	const members = []
	for (const { row, agent } of live) members.push(memberCostRowOf(row, occupancyOf(ctx, agent)))
	for (const { row, id } of pending) members.push(memberCostRowOf(row, cachedOccupancyOf(ctx, headerMap === null ? undefined : headerMap.get(id))))
	members.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))

	// 每任务粗估：按角色把成员 token 加起来，除以该角色的已完成任务数（任务行缺失 ⇒ 只给成员读数）。
	const doneByRole = new Map()
	for (const row of Array.isArray(options.rows) ? options.rows : []) {
		if (statusOf(row) !== 'completed') continue
		increment(doneByRole, roleOfOwner(row.ownerName ?? row.owner))
	}
	const tokensByRole = new Map()
	for (const member of members) {
		if (member.tokens === null) continue
		increment(tokensByRole, member.role, member.tokens)
	}
	const byRole = sortedEntries(tokensByRole).map(([role, tokens]) => {
		const done = doneByRole.get(role) ?? 0
		return {
			role,
			tokens,
			done,
			tokensPerTask: done > 0 ? Math.round(tokens / done) : null,
			...(done > 0 ? {} : { reason: '该角色没有已完成任务：不估算每任务 token' }),
		}
	})
	const withTokens = members.filter((member) => member.tokens !== null).length
	return {
		available: withTokens > 0,
		reason: withTokens > 0 ? null : members.length === 0 ? '成员名册是空的：没有成员，就没有上下文成本可读' : '读不到上下文占用（token-meter 缺，或成员都没有可读快照）',
		source: roster.source,
		members,
		perTask: {
			available: byRole.some((entry) => entry.tokensPerTask !== null),
			estimated: true,
			basis: '粗估（不是计量）：同角色成员已用 token 之和 ÷ 该角色已完成任务数；任务行读不到时只给成员读数',
			byRole,
		},
	}
}

/** 毫秒 → 复盘里好读的人话（<1s 给 ms、<1min 给秒、其余给分钟）。 */
function durationTextOf(ms) {
	if (!Number.isFinite(ms)) return '读不到'
	if (ms < 1000) return `${Math.round(ms)} ms`
	if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`
	return `${(ms / 60000).toFixed(1)} 分钟`
}

/** 一行 Markdown 列表项；值为空就写「读不到」，不留空。 */
function bullet(label, value) {
	return `- ${label}：${typeof value === 'string' && value !== '' ? value : '读不到'}`
}

/**
 * **复盘用的 Markdown 摘要**（纯函数）：直接把 `collabMetricsOf` 的回执摊成可贴进复盘的一小段。
 * 每格要么给数、要么明说「读不到 / 无时间读数」—— 不拿 0 填空。
 * @param metrics - `collabMetricsOf` 的回执（新字段可缺，旧字段必须有）。
 */
export function markdownSummaryOf(metrics) {
	const lines = ['## 协作度量']
	const tasks = metrics?.tasks
	lines.push(
		tasks === null || tasks === undefined
			? bullet('任务', `读不到（${typeof metrics?.tasksReason === 'string' ? metrics.tasksReason : '未知原因'}）`)
			: bullet('任务', `待办 ${tasks.todo} · 进行中 ${tasks.doing} · 已完成 ${tasks.done} / 共 ${tasks.total}`),
	)
	const roleList = (entries, key) =>
		Array.isArray(entries) && entries.length > 0 ? entries.map((entry) => `${entry.role} ${entry[key]}`).join('、') : ''
	const wip = metrics?.wip
	lines.push(
		wip === null || wip === undefined
			? bullet('WIP', '读不到')
			: bullet('WIP', `在制 ${wip.count}${roleList(wip.byRole, 'count') === '' ? '' : `（${roleList(wip.byRole, 'count')}）`}`),
	)
	const throughput = metrics?.throughput
	lines.push(
		throughput === null || throughput === undefined
			? bullet('每角色吞吐', '读不到')
			: bullet('每角色吞吐', `累计完成 ${throughput.done}${roleList(throughput.byRole, 'count') === '' ? '' : `（${roleList(throughput.byRole, 'count')}）`}`),
	)
	const cycle = metrics?.cycleTime
	if (cycle === null || cycle === undefined) lines.push(bullet('cycle time', '读不到'))
	else if (cycle.available !== true) lines.push(bullet('cycle time', cycle.reason ?? '无时间读数'))
	else {
		const missing = cycle.missing > 0 ? `；${cycle.missing} 张缺时间戳未计入` : ''
		lines.push(
			bullet(
				'cycle time',
				`平均 ${durationTextOf(cycle.averageMs)} / 中位 ${durationTextOf(cycle.medianMs)} / 极值 ${durationTextOf(cycle.minMs)}–${durationTextOf(cycle.maxMs)}（n=${cycle.samples}${missing}）`,
			),
		)
	}
	const review = metrics?.review
	if (review === null || review === undefined) lines.push(bullet('复核', '读不到'))
	else if (review.available !== true) lines.push(bullet('复核', review.reason ?? '读不到'))
	else lines.push(bullet('复核', `${review.cards} 张，打回 ${review.rejected}，打回率 ${review.rejectionRate}%`))
	const rework = metrics?.rework
	lines.push(
		rework === null || rework === undefined
			? bullet('返工', '读不到')
			: bullet('返工', `${rework.count} 次${rework.tasks.length > 0 ? `（${rework.tasks.join('、')}）` : ''}`),
	)
	const gaps = metrics?.handoffGaps
	lines.push(
		gaps === null || gaps === undefined
			? bullet('交接缺字段', '读不到')
			: gaps.available === false
				? bullet('交接缺字段', gaps.reason ?? '读不到')
				: bullet('交接缺字段', `${gaps.gaps} / ${gaps.sampled}（${gaps.gapRate}%）`),
	)
	const cost = metrics?.cost
	if (cost === null || cost === undefined) lines.push(bullet('成本 / 上下文', '读不到'))
	else if (cost.available !== true) lines.push(bullet('成本 / 上下文', cost.reason ?? '读不到'))
	else {
		const members = Array.isArray(cost.members) ? cost.members : []
		const memberText = members
			.map((member) => `${member.name} ${member.tokens === null ? '无读数' : `${member.tokens} token${member.percent === null ? '' : `（${member.percent}%）`}`}`)
			.join('、')
		lines.push(bullet('成本 / 上下文', memberText === '' ? '读不到' : memberText))
		const perTask = cost.perTask
		const estimated = Array.isArray(perTask?.byRole) ? perTask.byRole.filter((entry) => entry.tokensPerTask !== null) : []
		lines.push(
			estimated.length === 0
				? bullet('每任务 token（粗估）', '读不到')
				: bullet('每任务 token（粗估）', estimated.map((entry) => `${entry.role} ≈ ${entry.tokensPerTask} token/任务（n=${entry.done}）`).join('；')),
		)
	}
	return lines.join('\n')
}
