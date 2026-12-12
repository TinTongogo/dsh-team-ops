/**
 * **看板条目的纯派生**（U-13 S2 从门面入口抽出；U-17 下移到共享层）。
 *
 * 任务板已整本迁到 DSH 原生 Agent Teams，这里只剩读数要用的几个派生：
 * 执行代凭据、写盘面规范化与重叠提示、状态行快照。全部是**纯函数**，不碰文件系统，
 * 可以脱离宿主单测；看板五档的唯一正文在 `lib/board-status.js`。
 */
import {
	BOARD_DONE_STATUS,
	BOARD_REJECTED_STATUS,
	BOARD_STATUSES,
	STATUS_LINE_ORDER,
} from './board-status.js'

/** 已被认领、还没交出的状态：**有开放执行代**就是它。 */
export const BOARD_CLAIMED_STATUS = '进行中'
// ── 看板条目的运行时语义（**只留下读数要用的那几个派生**） ────────────────────
//
// 任务板已整本迁到 DSH 原生 Agent Teams（`board_task` 走 `ctx.agentTeams`）——CAS 版本号、
// 执行代凭据、依赖门禁这三条机制**都在原生那一侧**，本文件不再实现、也不再写看板文件。
// 这一段剩下的全是**纯函数派生**，只服务两处读数：
//   · `taskAttemptIdOf` —— 任务当前执行代凭据（工具回执与面板用）；
//   · `writeScopesOf` / `writeScopeWarningsOf` —— 写盘面重叠提示（只告警，绝不拦）。
// 它们不碰文件系统，可以脱离宿主单测。

/** 任务当前执行代凭据；没有开放执行代时返回 undefined。 */
export function taskAttemptIdOf(task) {
	return typeof task?.attemptId === 'string' && task.attemptId !== '' ? task.attemptId : undefined
}

/** 任务的写盘面清单（规范化：去空白、去重、保序）。 */
export function writeScopesOf(task) {
	const scopes = task?.writeScopes
	if (!Array.isArray(scopes)) return []
	const seen = new Set()
	const out = []
	for (const raw of scopes) {
		if (typeof raw !== 'string') continue
		const scope = raw.trim().replace(/^\.\//, '').replace(/\/+$/, '')
		if (scope === '' || seen.has(scope)) continue
		seen.add(scope)
		out.push(scope)
	}
	return out
}

/**
 * 写盘面重叠提示：**只告警，绝不拦**（内置 Agent Teams 同一条口径 —— 重叠是提醒，
 * 不是锁；Bash、formatter 与代码生成器本来就能绕过任何文件版本检查）。
 * 判定：两条**进行中**的任务，一方写盘面是另一方的前缀（含相等）即重叠。
 */
export function writeScopeWarningsOf(tasks, selfId) {
	const active = (tasks ?? []).filter((task) => task?.status === BOARD_CLAIMED_STATUS && typeof task?.id === 'string' && task.id !== selfId)
	const warnings = []
	for (const task of tasks ?? []) {
		if (task === null || typeof task !== 'object' || typeof task.id !== 'string') continue
		if (selfId !== undefined && task.id !== selfId) continue
		const mine = writeScopesOf(task)
		for (const other of active) {
			const theirs = writeScopesOf(other)
			for (const a of mine) {
				const hit = theirs.find((b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`))
				if (hit !== undefined) {
					warnings.push(`${task.id} 与 ${other.id}（进行中）的写盘面重叠：${a} 与 ${hit}。这只是提醒，不拦任何操作 —— 请 Coordinator 协调 owner，避免同一批文件被两处同时改。`)
				}
			}
		}
	}
	return warnings
}

/**
 * **状态快照**：两行口径的**唯一一处正文**（会话里的 `team_status` 与面板 host 共用同一份）。
 *
 * 入参只有文件内容：`tasks` 传 `undefined` 表示**看板文件读不到**（文件不在、读不成）。
 * 纯函数，不碰文件系统 —— 于是面板不需要另写一套判定，也就不会与 `team_status` 各说各话。
 *
 * 判定条件（口径写死在这里，改这里即改判定条件）：
 *   · 第一行的数 = **看板五个分栏各自的名字与条目数**（待办 / 进行中 / 已完成 / 待验收 / 已打回）；
 *   · **卡住**（只做明细行、不占第一行的数）= `status = 已打回`，**加上**未完成且带 `blockedBy` 的条目。
 * **各档合起来等于看板总条数**：登记的活一件都不能落在这些档之外。读不到时那一个数写 `?`，**不许写成 0**。
 * 输出最多两行：第一行的分栏计数 + 「需要动作」的明细行（卡住）。
 * @param input - `{ tasks, now? }`；`now` 今天只用于告警。
 */
export function statusSnapshot(input) {
	const tasks = input?.tasks
	// 期限判定的基准：调用方传进来（可测）。今天只用于告警，不影响第一行那几个数。
	const now = input?.now
	const byStatus = (status) => (tasks === undefined ? undefined : tasks.filter((task) => task?.status === status))
	// 第一行的每一档都**直接用看板分栏的名字与条目数** —— 一个数对一个可见的栏，
	// 合计等于板子上的总条数。改名（例如把「进行中 + 待验收」并成「推进中」）会让
	// 状态行与分栏**对不上**，读的人第一反应是"这两个数打架"（现场就是这么被打回的）。
	const perStatus = BOARD_STATUSES.map((status) => ({ status, list: byStatus(status) }))
	const stuck =
		tasks === undefined
			? undefined
			: tasks.filter(
					(task) =>
						task?.status === BOARD_REJECTED_STATUS ||
						(task?.status !== BOARD_DONE_STATUS && typeof task?.blockedBy === 'string' && task.blockedBy.trim() !== ''),
				)

	const count = (value) => (value === undefined ? '?' : String(value.length))
	const unread = tasks === undefined || stuck === undefined
	// 明细行最多印几条：印满一屏就不再是「一句话说清现状」，超出的收成「等 N 项」。
	const CAP = 4
	const brief = (list, render) => {
		if (list === undefined) return '（读不到）'
		if (list.length === 0) return '无'
		const head = list.slice(0, CAP).map(render).join(' ／ ')
		return list.length > CAP ? `${head} 等 ${list.length} 项` : head
	}
	const oneLine = (text) => text.replace(/\s+/g, ' ').trim().slice(0, 80)

	// 第一行 = 五个读数，名字与值都取自同一处口径（看板各分栏），**顺序按 STATUS_LINE_ORDER**。
	const byStatusCount = new Map(perStatus.map(({ status, list }) => [status, count(list)]))
	const head = STATUS_LINE_ORDER.map(({ key, label }) => `${label} ${byStatusCount.get(key)}`).join(' · ')
	const lines = [`${head}${unread ? '（带 ? 的是文件读不到，不等于 0）' : ''}`]
	// 「卡住」是**子集**（已打回 ∪ 带阻塞的未完成），不是分栏里的一档 ⇒ 它只做明细行，不进第一行，
	// 免得又一个与分栏对不上的数。
	if (stuck === undefined || stuck.length > 0) {
		lines.push(`卡住：${brief(stuck, (task) => `${task.id} ${oneLine(task.blockedBy ?? '已打回')}`)}`)
	}

	const counts = {}
	for (const { status, list } of perStatus) counts[status] = list === undefined ? null : list.length
	return { counts, markdown: lines.join('\n') }
}
