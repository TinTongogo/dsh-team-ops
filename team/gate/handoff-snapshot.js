/**
 * **交接快照**（U-13 S3：从门面入口抽出；跨会话续接的**派生物**）。
 *
 * 原生看板按会话（`TeamId = SessionId`），新会话从零开始；这一份让新会话接得上上一本账。
 * 它**不是**第二本账、也不是实时看板 —— 写不进去只警告，绝不影响一次已经成功的任务改动。
 * 另外这里有两处**团队根会话解析**（`teamRootOf` / `leadAgentOf`）：检查点落点与收口检查共用，
 * 解析只许存在一处（两套解析分叉过，成员写了检查点仍被判缺失）。
 *
 * 边界：写盘只经 `lib/ledger-store.js` 的 `transact` / `commitLedger`（同一文件同一队列）；
 * 不 import 门面（会成环），也不 import 兄弟族模块。
 */
import { readdir } from 'node:fs/promises'
import { join as joinPath } from 'node:path'

import { listStructured } from '../../lib/checkpoint.js'
import { commitLedger, failureReason, ledgerPath, readLedger, transact, workspaceRootOf } from '../../lib/ledger-store.js'
import { memoryFilePath, memoryRootsOf, readMemoryFile } from '../../lib/memory-store.js'
import { activePlanOf, currentStepOf } from '../../lib/plan-store.js'
import { readRoster } from '../../lib/roster.js'
import * as NL from '../native-layer.js'
import { LEDGER_FILE, LEDGER_VERSION } from './state.js'

// ── 交接快照（跨会话续接的**派生物**） ───────────────────────────────────────
//
// 人的问题：「任务看板只在当前会话中能看到，『我的上下文已到极限』这种情况，新开一个会话工作区任务就
// 不能续接了。」根因不是 bug 而是当初"全切原生"的代价：成员与任务都在 DSH 原生 Agent Teams 里，
// 而原生队伍**按会话**（`TeamId = SessionId`）—— 任务存在会话日志里，新会话那本账**读不到**
// （唯一能读的路径是去动会话日志，那是宿主的地盘，不做）。
//
// 所以这一份是**工作区级的交接快照**：由 `board_task` 每次成功改动之后**顺手写**（上下文到极限是
// **突然**发生的，不能指望"收工前记得写"）。三条口径写死在这里：
//   · 它是**派生物**，不是第二本账 —— 真相仍在原生队伍日志里，这一份只为了让新会话接得上；
//   · 它是**快照**，不是实时看板 —— 文件里自带 `note`，人直接打开也读得懂；实时读数以 `team_status` 为准；
//   · **成员不能跨会话接手**（名册按会话）：快照只记"该叫哪些角色"，新会话要重新 `member_spawn`。

/** 快照文件里自带的那句话（人直接打开这个文件时，第一眼就该看懂它是什么）。 */
const HANDOFF_NOTE =
	'这是**交接快照**，不是实时看板：原生 Agent Teams 的任务板按会话（`TeamId = SessionId`），新会话从零开始；' +
	'实时读数以 `team_status` / `board_task query` 为准。**成员也不能跨会话接手**（名册按会话）—— ' +
	'`roles` 记的是"该叫哪些角色"，新会话要按它重新 `member_spawn role=<id>`（名字会是 `<角色>-1` 这种，不是沿用旧名字）。'

/** 空交接快照。只在本文件确实不在时使用。 */
function emptyHandoffLedger() {
	return { version: LEDGER_VERSION, seq: 0, note: HANDOFF_NOTE, at: '', sessionId: '', tasks: [], roles: [], members: [], checkpoints: { count: 0, dir: '', missingForCompleted: [] } }
}

/** 任务清单里那一格（只留接手要的四样：编号 / 标题 / 状态 / owner **角色**）。 */
function handoffTaskOf(row, roleOf) {
	const ownerName = typeof row?.ownerName === 'string' ? row.ownerName : ''
	const role = roleOf(ownerName)
	return {
		id: typeof row?.id === 'string' ? row.id : '',
		revision: typeof row?.revision === 'number' ? row.revision : undefined,
		subject: typeof row?.subject === 'string' ? row.subject : '',
		status: typeof row?.status === 'string' ? row.status : '',
		// owner 那一格要的是**角色**（新会话是按角色重新叫人的）；反读不出来就原样写成员名，不编。
		owner: role !== '' ? role : ownerName,
	}
}

/**
 * 把当前的原生看板 + 名册压成一份交接快照写进工作区（复用既有账本管道：`transact` / `readLedger` / `commitLedger`）。
 *
 * **只警告不拦**：快照是派生物，写不进去不该让一次已经成功的任务改动变成失败（调用方 `recordHandoff` 兜住）。
 * @returns `{ ok: true, file, at, counts }` 或 `{ ok: false, reason }`。
 */
async function writeHandoffSnapshot(ctx, exec, source = 'tool') {
	const workspace = workspaceRootOf(exec)
	const absPath = ledgerPath(workspace, LEDGER_FILE.handoff)
	// **快照永远记 Lead 的会话**：成员调 `board_task` / `team_checkpoint` 时也会刷快照，
	// 不能把 `sessionId` 短暂改成成员会话（下一次团队事件才写回来 = 一会儿一个值）。
	const agent = leadAgentOf(ctx, exec?.agent)
	const listed = await NL.boardCall(ctx, agent, 'list', {})
	if (listed.ok !== true) return { ok: false, reason: `读不到原生任务板：${listed.reason}` }
	const rows = Array.isArray(listed.value) ? listed.value : []
	// 角色清单从**文档侧那一份真相源**读（`lib/roster.js`），成员名 → 角色用薄层那一处约定（`NL.roleOfName`）——
	// 两处都不另写第二份判定。
	const roleIds = readRoster([], { includeUser: true }).roles.map((role) => role.id)
	const roleOf = (name) => (typeof name === 'string' && name !== '' ? NL.roleOfName(name, roleIds) : '')
	const members = await NL.listTeammates(ctx, agent)
	const rosterRows = members.ok === true ? members.rows : []
	const present = rosterRows.filter((row) => row.role !== 'lead')
	const roles = [...new Set(present.map((row) => roleOf(row.name)).filter((role) => role !== ''))]
	const tasks = rows.map((row) => handoffTaskOf(row, roleOf))
	const sessionId = typeof agent?.id === 'string' ? agent.id : ''
	// **检查点读数**（人的设计）：有多少份结构化检查点、哪些已完成的任务还没有检查点。
	// 按**团队根会话**读：不同会话的 task-1 是两条记录，不能互相冒充检查点。
	// 读不到就当 0（它是派生物；不影响快照本身）。
	let checkpointRows = []
	try {
		checkpointRows = await listStructured(workspace, sessionId)
	} catch {
		checkpointRows = []
	}
	const checkpointTasks = new Set(checkpointRows.map((row) => row.task))
	const missingForCompleted = tasks.filter((task) => task.status === 'completed' && !checkpointTasks.has(task.id)).map((task) => task.id)
	const checkpoints = {
		count: checkpointRows.length,
		dir: 'docs/team/checkpoints',
		missingForCompleted,
	}
	let planPointer = null
	try {
		const active = await activePlanOf(ctx, workspace)
		if (active !== null) {
			const step = currentStepOf(active)
			planPointer = { id: active.id, status: active.status, step: step === null ? null : step.id }
		}
	} catch {
		planPointer = null
	}
	let memoryPointer = { dir: '.dsh/team-ops/memory', projectCount: 0, roleCounts: 0 }
	try {
		const roots = memoryRootsOf(workspace)
		const project = await readMemoryFile(ctx, memoryFilePath(roots, 'project'), exec)
		memoryPointer = { dir: '.dsh/team-ops/memory', projectCount: project.entries.filter((entry) => entry.status === 'active').length, roleCounts: 0 }
		try {
			memoryPointer.roleCounts = (await readdir(joinPath(roots.project, 'roles'))).filter((name) => name.endsWith('.md')).length
		} catch {
			memoryPointer.roleCounts = 0
		}
	} catch {
		// 记忆读不到不影响快照（它是派生读数；不是第二本账）。
	}
	const at = new Date().toISOString()
	const counts = {
		pending: tasks.filter((task) => task.status === 'pending').length,
		inProgress: tasks.filter((task) => task.status === 'in_progress').length,
		completed: tasks.filter((task) => task.status === 'completed').length,
	}
	await transact(ctx, absPath, exec, async () => {
		const snapshot = await readLedger(ctx, absPath, exec)
		const value = snapshot.kind === 'absent' ? emptyHandoffLedger() : snapshot.value
		const next = {
			...value,
			version: LEDGER_VERSION,
			// `seq` 在这里是**快照的版本号**（每写一次 +1），不是编号空间的序号 —— 这个文件里没有编号族。
			seq: (Number.isFinite(value.seq) ? value.seq : 0) + 1,
			note: HANDOFF_NOTE,
			at,
			sessionId,
			source,
			schemaVersion: 3,
			plan: planPointer,
			memory: memoryPointer,
			tasks,
			roles,
			members: present.map((row) => ({ name: row.name, role: roleOf(row.name), status: row.status })),
			checkpoints,
		}
		await commitLedger(ctx, absPath, snapshot, next, exec)
	})
	return { ok: true, file: absPath, at, counts }
}

/** **首份**快照的 `note`：在标准那句后面补一句"这里还没有看板活动"，免得读的人以为这是交接。 */
const FIRST_HANDOFF_NOTE =
	HANDOFF_NOTE + ' **本工作区第一次跑团队会话，还没有看板活动** —— 登记第一条任务之后，这里由看板改动自动刷新。'

/**
 * **装载时建立首份快照**（没有那份文件才写）。
 *
 * 为什么要有这一步：快照原先是"**看板改动之后**才写" ⇒ 一个只开过会话、只问过事（`query` / `get`）
 * 的工作区**永远不会有这个文件**（现场：人新开一个工作区，那里什么都没有）。所以装载时先落一份空的。
 *
 * **最关键的一条：文件已存在就绝不动它** —— 否则"新会话一打开"就会把上一次那份交接（可能正是唯一
 * 有价值的那份）覆盖成空的。判断与写入都在同一条 `transact` 队列里，进程内不会两条并发各写一份。
 * @param ctx - 上下文。
 * @param exec - 带 `agent` 的调用方（装载钩子传 `{ agent }`）。
 * @returns `{ ok: true, created: boolean, file }` 或 `{ ok: false, reason }`。
 */
export async function ensureHandoffSnapshot(ctx, exec) {
	const workspace = workspaceRootOf(exec)
	const absPath = ledgerPath(workspace, LEDGER_FILE.handoff)
	try {
		return await transact(ctx, absPath, exec, async () => {
			const snapshot = await readLedger(ctx, absPath, exec)
			// **已存在 ⇒ 什么都不做**（这里是整件事的重点：装载不许覆盖上一次的交接）。
			if (snapshot.kind !== 'absent') return { ok: true, created: false, file: absPath }
			const at = new Date().toISOString()
			const sessionId = typeof exec?.agent?.id === 'string' ? exec.agent.id : ''
			const next = { ...emptyHandoffLedger(), note: FIRST_HANDOFF_NOTE, at, sessionId }
			await commitLedger(ctx, absPath, snapshot, next, exec)
			return { ok: true, created: true, file: absPath, at, sessionId }
		})
	} catch (error) {
		return { ok: false, reason: failureReason(error) }
	}
}

/** 写快照的**兜底**：这是派生物，失败只回一句警告，绝不把一次已经成功的任务改动说成失败。 */
export async function recordHandoff(ctx, exec, source = 'tool') {
	try {
		return await writeHandoffSnapshot(ctx, exec, source)
	} catch (error) {
		return { ok: false, reason: failureReason(error) }
	}
}

/**
 * **团队根会话的解析（唯一正文）**：`team_checkpoint` 的落点与 `board_task complete` 的检查都读这一处
 * （交接快照那一格要的是"代表队伍的 agent 对象"，仍由 `leadAgentOf` 给 —— 两个问题，不混成一个）。
 *
 * 为什么必须是一处：两套解析曾经分叉过 —— 检查点按 `parentSession` 落到 Lead 那个会话，
 * 收口却按"调用者自己"去查（`leadAgentOf` 在宿主没有 `tryMembership` 时恒回调用者），
 * 于是成员按纪律写了检查点、收口回执仍报「没有检查点」（verification-003 §六 #13）。
 *
 * 顺序（先可靠、后回落）：
 *   ① 宿主 `tryMembership(agent).root` —— 有它就以它为准（宿主的答案，跨宿主版本最稳的一条）；
 *   ② `agent.session.header.parentSession` —— 成员与普通子代理的父会话都指向团队根会话；
 *   ③ `agent.id` —— 没有父会话 ⇒ 它自己就是根（主会话 / 独立 agent）。
 * 三格都读不出来时返回 `null`：由调用方各自如实说"读不到"，不在这里编一个会话。
 *
 * @param ctx - 宿主上下文。
 * @param agent - 要解析的调用者。
 * @returns `{ sessionId, role, rootAgent, source }` 或 `null`。
 *   `role` 优先取宿主那一格；回落时按分支推（父会话 ⇒ teammate，自己 ⇒ lead）。
 *   `rootAgent` 是"代表根会话的那个 agent 对象"（写快照、调原生板要它）；取不到宿主那一份时
 *   原样给调用者自己（与旧 `leadAgentOf` 的回落一致，快照那一路行为不变）。
 */
export function teamRootOf(ctx, agent) {
	const service = typeof ctx?.get === 'function' ? ctx.get('agentTeams') : undefined
	let membership = null
	try {
		membership = service?.tryMembership?.(agent) ?? null
	} catch {
		membership = null
	}
	const root = membership !== null && typeof membership === 'object' && membership.root !== undefined && membership.root !== null ? membership.root : null
	const hostRole = membership !== null && typeof membership === 'object' && (membership.role === 'lead' || membership.role === 'teammate') ? membership.role : ''
	const parentId = typeof agent?.session?.header?.parentSession === 'string' && agent.session.header.parentSession !== '' ? agent.session.header.parentSession : ''
	const rootId = typeof root?.id === 'string' ? root.id : ''
	// ① 宿主给的根
	if (rootId !== '') {
		return { sessionId: rootId, role: hostRole !== '' ? hostRole : parentId !== '' ? 'teammate' : 'lead', rootAgent: root, source: 'membership' }
	}
	// ② 父会话
	if (parentId !== '') return { sessionId: parentId, role: hostRole !== '' ? hostRole : 'teammate', rootAgent: root ?? agent, source: 'parentSession' }
	// ③ 自己
	const ownId = typeof agent?.id === 'string' ? agent.id : ''
	if (ownId !== '') return { sessionId: ownId, role: hostRole !== '' ? hostRole : 'lead', rootAgent: root ?? agent, source: 'agent' }
	return null
}

/**
 * 调用的 agent 若是队友，返回它所属队伍的 Lead；否则原样返回。
 *
 * 与 `teamRootOf` 的分工：这一处要的是"代表队伍的那个 **agent 对象**"（写交接快照、调原生板要用它），
 * 不是"根会话 id"；宿主给了 `membership.root` 就用它，否则原样给调用者（旧行为，不额外猜一个根）。
 */
export function leadAgentOf(ctx, agent) {
	const service = typeof ctx?.get === 'function' ? ctx.get('agentTeams') : undefined
	try {
		const membership = service?.tryMembership?.(agent)
		return membership !== null && typeof membership === 'object' && membership.root !== undefined ? membership.root : agent
	} catch {
		return agent
	}
}

/**
 * 给**事件监听**用的入口（`lib/session-watch.js`）：拿一个活着的 Lead 直接重算并写快照。
 *
 * 与工具路径共用同一份 `writeHandoffSnapshot`；失败照样只回 `{ ok: false, reason }`，
 * 由调用方吞掉 —— 快照是派生物，不能影响任何任务操作。
 * @param ctx - 宿主上下文。
 * @param {object} agent - 活着的 Lead（`ctx.agents.get(sessionId)`）。
 * @returns `{ ok: true, file, at, counts }` 或 `{ ok: false, reason }`。
 */
export async function recordHandoffFor(ctx, agent) {
	return await recordHandoff(ctx, { agent }, 'event')
}

/** 收到回执里那一格（成功写进快照 ⇒ 给文件路径与时刻；失败 ⇒ 给一行 `warnings`）。 */
export function handoffReceiptOf(handoff) {
	return handoff.ok === true
		? { handoff: { file: handoff.file, at: handoff.at, counts: handoff.counts } }
		: { warnings: [`交接快照没写成功（不影响这次看板改动）：${handoff.reason}`] }
}

