/**
 * **薄的角色感知层**：把 DSH 原生 Agent Teams 的成员与任务接口，包成"按角色办事"的那几个动作。
 *
 * 为什么要有这一层：原生队伍（`ctx.agentTeams`）只有三种身份 —— `lead` 和 `teammate`，
 * 成员行上**没有角色字段**，也没有任何"同一角色先复用"的判断。角色这套东西是本插件的资产
 * （19 份 `ROLE.md` 的职责边界、检查表、落点），所以由这一层来补：
 *
 *   · 取名约定 `<角色 id>-<序号>` —— 名字里带得出角色，原生名册因此**能被读成"哪一档有谁"**；
 *   · **复用优先**：派活前先看这一档有没有现成的成员，有就把活派给它（`sendMessage`，原生对空闲成员
 *     会唤醒或冷恢复），没有才 `spawnTeammate`；
 *   · **两条硬上限**：同角色 ≤ `MEMBER_ROLE_MAX` 位、**在场总人数** ≤ `MEMBER_PRESENT_MAX` 位（口径见 `company-gate.js`，
 *     这里只是按原生名册现算）；
 *   · **身份走提示词**：原生 `spawnTeammate` 的 request 只有 `name` / `description` / `prompt` /
 *     `context` / `provider`，**没有 `persona` 字段** —— 所以角色的身份与作业程序只能按路径写进首活提示词。
 *
 * 成员那四件事现在走**端口**（`team/member-backend.js`）：旧宿主是 `agentTeams.spawnTeammate` 那一套，
 * 新宿主是 `subagents.startActivation` 那一套；本层只保留「按角色办事」的判断，不直接认宿主方法。
 * 任务板仍是 `agentTeams` 的四个方法（`createTask` / `getTask` / `listTasks` / `updateTask`，新旧宿主都在）。
 * 其中 `caller` 必须是**确切的活着的 agent**（主会话自己，即 Lead）。
 */

import { MEMBER_PRESENT_MAX, MEMBER_ROLE_MAX } from '../lib/team-limits.js'
import { MEMBER_BACKEND_MISSING, memberBackendOf } from './member-backend.js'

/**
 * U-14：成员后端 / 名册不可用时的**下一步**（保留原错误事实，只追加「先做什么、查哪里」）。
 * 文案要可执行：给出工具名与两条自查路径（名册本身、原生 Agent Teams 是否启用）。
 */
const MEMBER_BACKEND_NEXT_STEP =
	'下一步：先用 `list_agents` 看原生名册；若名册也读不到，确认原生 Agent Teams 已启用（宿主版本 / 插件装载），或把这一条回报给协调者（`member_send` target `lead`）。'

/** U-14：任务板服务不在时的下一步（与成员面同一写法：先查、再确认服务）。 */
const BOARD_UNAVAILABLE_NEXT_STEP =
	'下一步：先用 `team_status` 或 `team_task_list` 看任务板是否可用；读不到就确认原生 Agent Teams 已启用（宿主版本 / 插件装载），或把这一条回报给协调者。'
import { shapeMemberRows } from './member-shape.js'

// 正文 → 内容块的形状转换在 `team/member-shape.js` 的 `textBlocks`（两套后端共用一处）。

/** 任务板服务是否可用（四个任务方法都在才算数；成员能力看 `memberBackendOf`）。 */
export function boardServiceOf(ctx) {
	const service = typeof ctx?.get === 'function' ? ctx.get('agentTeams') : undefined
	if (service === undefined || service === null) return null
	return ['createTask', 'getTask', 'listTasks', 'updateTask'].every((name) => typeof service[name] === 'function') ? service : null
}

/**
 * 从成员名里读出角色 id（取名约定 `<角色 id>-<序号>`；不认的返回空串，**不猜**）。
 * 按最长前缀匹配：`data-eng-2` 要读成 `data-eng`，不能被 `data` 前缀骗到。
 * @param name - 成员名。
 * @param roleIds - 现场枚举出来的角色 id 列表。
 */
export function roleOfName(name, roleIds) {
	const value = typeof name === 'string' ? name : ''
	let best = ''
	for (const id of Array.isArray(roleIds) ? roleIds : []) {
		const prefix = `${id}-`
		if (!value.startsWith(prefix)) continue
		const tail = value.slice(prefix.length)
		if (!/^\d+$/.test(tail)) continue
		if (id.length > best.length) best = id
	}
	return best
}

/** 名册里这一档已经用过的号（**用过的号不复用** —— 名字与人对得上，是追责的前提）。 */
export function takenNumbersOf(role, names) {
	const used = new Set()
	const prefix = `${role}-`
	for (const name of Array.isArray(names) ? names : []) {
		if (typeof name !== 'string' || !name.startsWith(prefix)) continue
		const tail = name.slice(prefix.length)
		if (/^\d+$/.test(tail)) used.add(Number(tail))
	}
	return used
}

/** 下一个可用名字：`<角色 id>-<序号>`。 */
export function nextMemberNameFor(role, names) {
	const used = takenNumbersOf(role, names)
	let n = 1
	while (used.has(n)) n += 1
	return `${role}-${n}`
}

/**
 * 这一档**现在还有谁**（按名字约定读原生名册）。
 * @returns `{ all, usable, disabled }`：`all` 是这一档的全部成员名；`usable` 是"**还能接活**"的那些
 *   （原生里 `failed` 的不能；**被本插件停用的也不算** —— 停用者不占**角色槽位**、也不被自动复用，见 `lib/member-flags.js`）；
 *   `disabled` 是被停用的那些（它们在原生名册里**仍然在**，所以单列出来给面板说清）。
 * @param disabledNames - 本插件这一层的停用名单（可选）。
 */
export function teammatesOfRole(role, members, roleIds, disabledNames = []) {
	const disabledSet = new Set(Array.isArray(disabledNames) ? disabledNames : [])
	const all = []
	const usable = []
	const disabled = []
	for (const row of Array.isArray(members) ? members : []) {
		if (row === null || typeof row !== 'object') continue
		if (row.role !== 'teammate') continue
		if (roleOfName(row.name, roleIds) !== role) continue
		all.push(row.name)
		if (disabledSet.has(row.name)) disabled.push(row.name)
		if (row.status !== 'failed' && !disabledSet.has(row.name)) usable.push(row.name)
	}
	return { all, usable, disabled }
}

/** 名册行的形状收敛：**正文在 `team/member-shape.js`**（两套后端与面板共用一处），这里只是旧名字的别名。 */
export const shapeTeammateRows = shapeMemberRows

/**
 * 两条硬上限的判定（口径与 `company-gate.js` 的常量一处）：到顶就拒绝，除非调用方写了 `line_reason`。
 *
 * **历史**：HD-004 那条"在场角色种类 ≤ 8"已在 HD-005 里删掉（它会在"种类满 8、总数远不到 24"时卡住新角色）；
 * 现在管住总数就够了 —— **同角色 ≤3 位 + 在场总数 ≤24 位**。
 * @returns `null` 放行；否则一句可读的拒绝理由。
 */
export function memberCapFindings({ role, members, roleIds, lineReason, disabledNames }) {
	if (typeof lineReason === 'string' && lineReason.trim() !== '') return null
	const same = teammatesOfRole(role, members, roleIds, disabledNames)
	if (same.usable.length >= MEMBER_ROLE_MAX) {
		return (
			`这一档已经有 ${same.usable.length} 位成员（上限 ${MEMBER_ROLE_MAX}）：${same.usable.join('、')}。` +
			`（**停用者不算这 ${MEMBER_ROLE_MAX} 位的角色槽位** —— 要腾角色槽位就把旧的那位停用，再建一位换干净上下文。）\n` +
			`要干活先派给现有的那几位（member_send({ target: "<名字>", message })）—— 复用不付冷启动，它上下文里还有这个工作区的来龙去脉。` +
			`确实需要下一位，就在这次调用里带 line_reason 写清为什么。`
		)
	}
	// 第二条：**在场总人数**——**数全部名册行（含 `failed`）**。
	//
	// **为什么含 failed**（复核凿出来的真错）：宿主那道硬拒是
	// `if (state.members.length >= this.maxMembers) throw new TeamError('Team member limit … reached', 'TEAM_MEMBER_LIMIT')`
	// —— `state.members` 是**全部名册行、不按 phase 过滤**。我们若把 `failed` 排除在外，就会出现
	// "23 位在用 + 1 位 failed（宿主眼里 24 行）"时**插件放行、宿主抛 `TEAM_MEMBER_LIMIT`** 的分叉：
	// 人看到的是宿主那句生硬报错，而不是我们这条能照做的拒绝。两层**值同、成员范围也同**才叫真的对齐。
	//
	// 与**上面那条**的区别（别把两条改成一个口径）：同角色 ≤ `MEMBER_ROLE_MAX` 是"**这一档还能不能干活**"
	// （`failed` 的不算人），这条是"**宿主那堵墙还放不放得下**"（`failed` 也占一行）。被停用的成员两条都数。
	const rows = (Array.isArray(members) ? members : []).filter((row) => row?.role === 'teammate')
	const failedCount = rows.filter((row) => row?.status === 'failed').length
	if (rows.length + 1 > MEMBER_PRESENT_MAX) {
		return (
			`在场已经有 ${rows.length} 位（**在场总人数上限 ${MEMBER_PRESENT_MAX}，含已失败的成员**` +
			`${failedCount > 0 ? `，其中 ${failedCount} 位是 failed` : ''}）：先把不用的收掉（面板上可以**停用**它们），` +
			`或者给这次调用带上 line_reason 说明为什么还要加人。\n` +
			`（同角色的活优先交给同一位成员；**上限算法**：同角色 ≤ ${MEMBER_ROLE_MAX} 位 × 8 个角色 = ${MEMBER_PRESENT_MAX} 位 —— ` +
			`这个数与宿主那份 maxMembers 同值，**数的也是同一批成员**。）`
		)
	}
	return null
}

// **身份文本已迁出本层**（ADR-001 决策 4/5）：spawn 与复用的消息只留「任务 + 收口规则」，
// 身份由 `team/team-runtime.js` 的 `team-ops:identity` section 在**每次装配**时现算，
// 文本的唯一生产者是 `lib/role-persona.js` 的 `rolePersonaOf()`。
// 这里原先的身份段实现与技能行已删：同一事实只留一个生产者。

/**
 * **复用优先的派活**：这一档已经有能接活的成员时，把活派给它；否则才新建一位。
 *
 * 为什么复用要写在这一层：原生没有角色概念、也没有"先看看有没有人"的动作，而现场反复证明
 * （同一个角色叫到第 7 位、第 14 位）光靠提示拦不住。这里是**代码保证**。
 *
 * @param ctx - 宿主 ctx（`agentTeams` 可选服务）。
 * @param caller - 确切的活着的 Lead agent（主会话自己）。
 * @param request - `{ role, roleIds, name?, description, prompt, context?, provider?, lineReason?, reuse, signal? }`
 *   `reuse` 为 `true` 时才复用现有成员；缺省 `false` 表示"这次要新起一位"（仍会做上限判定并给出提示）。
 *   `prompt` 只带**任务 + 收口规则**：身份不在这里（ADR-001 决策 4 —— 身份由系统提示的
 *   `team-ops:identity` 段在装配时给，消息通道会被会话压缩、复用也不重发）。
 *   `signal` 是调用方的取消信号：**必须原样转给原生**（见下面的"signal 契约"）。
 * @returns `{ ok, action: 'reused' | 'spawned', name, childId?, reason?, row? }`。
 *   `childId` 是宿主新建那一位时返回的会话 id（`spawned` 那一支才有）：调用方据此在**空窗期**记兜底身份。
 *
 * **signal 契约（三条路同一条）**：原生那几个入口**无条件**解引用 `request.signal`
 * （`AbortSignal.any([request.signal, lifecycle.signal])` / `signal.throwIfAborted()`），
 * 收到 `undefined` 当场抛 —— 所以调用方拿得到信号就必须传下来；拿不到时**不传这个键**
 * （传 `undefined` 与不传在原生那一侧是同一件事，但少一个键至少不会把"缺信号"伪装成"有信号"）。
 */
export async function spawnOrReuseTeammate(ctx, caller, request) {
	const backend = memberBackendOf(ctx)
	if (backend === null) return { ok: false, action: 'unavailable', name: '', reason: MEMBER_BACKEND_MISSING + MEMBER_BACKEND_NEXT_STEP }
	const role = String(request?.role ?? '')
	if (role === '') return { ok: false, action: 'bad-request', name: '', reason: 'role 必填：先确定这件事该由哪一档角色承接。' }
	const listed = await backend.list(caller)
	if (listed.ok !== true) return { ok: false, action: 'unavailable', name: '', reason: `读不到原生名册：${listed.reason}。${MEMBER_BACKEND_NEXT_STEP}` }
	const members = shapeTeammateRows(listed.rows)
	const same = teammatesOfRole(role, members, request.roleIds, request.disabledNames)
	// **自动复用跳过停用者**（HD-006）：`usable` 里已经没有它们了（`teammatesOfRole` 那一处是唯一正文）。
	if (request.reuse === true && same.usable.length > 0) {
		return { ok: true, action: 'reused', name: same.usable[0], members: same.usable }
	}
	const findings = memberCapFindings({ role, members, roleIds: request.roleIds, lineReason: request.lineReason, disabledNames: request.disabledNames })
	if (findings !== null) return { ok: false, action: 'over-cap', name: '', reason: findings }
	// `provider` 是"用哪个子代理提供方起这个人"：新宿主按它选 provider（fresh/fork），旧宿主也要求它非空。
	if (typeof request.provider !== 'string' || request.provider === '') {
		return { ok: false, action: 'bad-request', name: '', reason: 'provider 必填：成员的创建入口要求它（缺省取配置里那一档，调用方要传下来）。' }
	}
	const name = typeof request.name === 'string' && request.name !== '' ? request.name : nextMemberNameFor(role, members.map((row) => row.name))
	// **消息只留任务**（ADR-001 决策 4）：身份段与技能行不再拼进来 —— 它们在系统提示的身份段里，
	// 每轮装配都在场；拼进消息只会随会话压缩一起消失。
	const spawned = await backend.spawn(
		caller,
		{
			name,
			label: typeof request.description === 'string' && request.description !== '' ? request.description : (request.duty ?? role),
			prompt: String(request.prompt ?? ''),
			context: request.context === 'fork' ? 'fork' : 'fresh',
			provider: request.provider,
		},
		request.signal,
	)
	if (spawned.ok !== true) return { ok: false, action: 'spawn-failed', name, reason: spawned.reason }
	// **宿主返回的 child id**（空窗兜底身份的键）：两套后端形状不同 —— `subagent` 后端回 `{ childId }`，
	// `agent-team` 后端回名册行（`{ id }`，那一版里成员 id 就是名字）。取不到就是 `''`（不编一个 id）。
	const row = spawned.row !== null && typeof spawned.row === 'object' ? spawned.row : {}
	const childId = typeof row.childId === 'string' && row.childId !== '' ? row.childId : typeof row.id === 'string' ? row.id : ''
	return { ok: true, action: 'spawned', name: spawned.name !== '' ? spawned.name : name, childId, row: spawned.row }
}

/**
 * 给某个成员发一条消息（原生的持久点对点消息 + 立即投递尝试）。`request.signal` 按上面的 signal 契约转给原生。
 *
 * **调用面只收字符串正文**（`request.content`）：块的形状是本层的事 —— 调用方（`team-runtime.js`
 * 的 `member_send` / 复用分支的派活）传文本，这里包成宿主 schema 要的块数组（见 `textBlocks`）。
 */
export async function sendToTeammate(ctx, caller, request) {
	const backend = memberBackendOf(ctx)
	if (backend === null) return { ok: false, reason: MEMBER_BACKEND_MISSING + MEMBER_BACKEND_NEXT_STEP }
	const sent = await backend.send(
		caller,
		{ target: String(request?.target ?? ''), content: request?.content },
		request?.signal,
	)
	return sent.ok === true ? { ok: true, outcome: sent } : { ok: false, reason: sent.reason }
}

/** 读名册（与宿主 `list_agents` 同一处正文；两套后端各自实现）。 */
export async function listTeammates(ctx, caller) {
	const backend = memberBackendOf(ctx)
	if (backend === null) return { ok: false, reason: MEMBER_BACKEND_MISSING + MEMBER_BACKEND_NEXT_STEP }
	const listed = await backend.list(caller)
	return listed.ok === true
		? { ok: true, rows: shapeTeammateRows(listed.rows), warnings: listed.warnings }
		: { ok: false, reason: listed.reason }
}

/**
 * 任务板：把四个动作转给原生（CAS 由原生的 `expected_revision` 负责，本层不另做一套）。
 * @param action - `create` / `get` / `list` / `update`。
 */
export async function boardCall(ctx, caller, action, fields = {}) {
	const service = boardServiceOf(ctx)
	if (service === null) return { ok: false, reason: '这个部署没有可用的任务板服务（`ctx.agentTeams` 的四个任务方法取不到）。' + BOARD_UNAVAILABLE_NEXT_STEP }
	try {
		if (action === 'create') return { ok: true, value: await service.createTask(caller, fields) }
		if (action === 'get') return { ok: true, value: service.getTask(caller, fields.id) }
		if (action === 'list') return { ok: true, value: service.listTasks(caller) }
		if (action === 'update') return { ok: true, value: await service.updateTask(caller, fields) }
		return { ok: false, reason: `不认的动作：${String(action)}（只支持 create / get / list / update）` }
	} catch (error) {
		return { ok: false, reason: error?.message ?? String(error) }
	}
}

// `member_wait` 已退役：宿主 `wait_agent` 覆盖同一能力，这里不再保留自建的等待入口。

/** 这一档现在有谁（薄层的对外读数：`member_defaults` 用）。 */
export async function roleStaffing(ctx, caller, roleIds, disabledNames = []) {
	const listed = await listTeammates(ctx, caller)
	if (listed.ok !== true) return listed
	const disabled = new Set(Array.isArray(disabledNames) ? disabledNames : [])
	const byRole = new Map()
	for (const row of listed.rows) {
		const role = roleOfName(row.name, roleIds)
		if (role === '') continue
		const bucket = byRole.get(role) ?? []
		// **停用者不在这一档的"能接活"清单里**（HD-006）——`roleStaffing` 与 `teammatesOfRole`
		// 是同一件事的两个读法，两处都得让停用者出局（否则 `member_defaults` 会说"这一档有人"）。
		if (row.status !== 'failed' && !disabled.has(row.name)) bucket.push({ name: row.name, status: row.status })
		byRole.set(role, bucket)
	}
	return { ok: true, byRole }
}
