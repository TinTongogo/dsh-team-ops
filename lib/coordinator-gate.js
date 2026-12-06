/**
 * **协调者门**（U-13 S1 从门面入口抽出；U-17 下移到共享层；判据的唯一正文）。
 *
 * 为什么要有它：`member_spawn` 有原生兜底，而插件自注册的行政面没有这把门 ——
 * 权限只能在 `execute` 里按"谁在调"判。成员的日常（发消息、抢活、读）不设门；
 * 登记与裁决、写盘面、角色清单归协调者。
 *
 * 边界：不读盘、不碰文件；只读宿主给的 `ctx.get('agentTeams')` 与 agent 自身字段。
 */

/**
 * **行政面的身份判据**：这个调用者是不是**协调者**（唯一正文；`role_admin` 与 `board_task` 共用）。
 *
 * 为什么要有它：`member_spawn` 有原生兜底（成员身份调用拿到 `only the Team Lead can create teammates`），
 * 而**插件自注册**的那两个行政面没有这把门 —— 成员身份从前能直接改角色开关、直接建/删/转派任务。
 * 门补在 handler 里（那是唯一能落地的位置）：工具面对每个成员都注册（成员得能互相发消息、能抢活），
 * 权限只能在 `execute` 里按"谁在调"判。
 *
 * 两条判据，按可靠性排序：
 *   ① `ctx.agentTeams.tryMembership(agent).role === 'lead'` —— **宿主的答案**。宿主自己就是这么判的
 *      （`tryMembership`：有 `parentSession` 且它指着根会话、而这个 agent 在名册里 ⇒ `teammate`；
 *      根会话 / 没有父会话的活 agent ⇒ `lead`）；
 *   ② 服务那一版拿不到 `tryMembership`（老宿主、假件）时回落：**看会话有没有父会话** ——
 *      有父会话的是子代理（成员），没有的就是主会话（协调者）。这条与宿主的分支同源，但只是回落；
 *      **判不出来时宁拒不放**（行政面拒绝的代价是"找协调者去办"，放行的代价是制度被绕过）。
 * @param ctx - 上下文。
 * @param agent - 调用者（工具 handler 的 `exec.agent`）。
 * @param spec - `{ tool, why }`：工具名（进回执）与"为什么这一档只有协调者能做"（一句话，进回执）。
 * @returns `{ ok: true }`，或 `{ ok: false, reason }`（reason 是给人看的一句话：为什么不行、该找谁）。
 */
export function coordinatorCheckOf(ctx, agent, { tool, why }) {
	if (agent === undefined || agent === null) {
		return { ok: false, reason: `调 ${tool} 需要调用者身份（Agent）：拿不到就不执行。` }
	}
	let role
	const service = typeof ctx?.get === 'function' ? ctx.get('agentTeams') : undefined
	if (service !== null && service !== undefined && typeof service.tryMembership === 'function') {
		try {
			role = service.tryMembership(agent)?.role
		} catch {
			role = undefined // 宿主抛（agent 不是活的队内成员）⇒ 走回落那条，不在这一层编答案
		}
	}
	if (role === undefined) {
		const parentId = agent?.session?.header?.parentSession
		role = typeof parentId === 'string' && parentId !== '' ? 'teammate' : 'lead'
	}
	if (role === 'lead') return { ok: true }
	return {
		ok: false,
		reason:
			`agent "${String(agent?.id ?? '')}" 是**团队成员**，不是协调者：${tool} 不能由它调 —— ${why}。` +
			'这件事回给协调者（`member_send` target `lead`），由它来做：成员之间可以互相发消息、可以抢活，' +
			'但**建人与派活**、**登记与裁决**（建条 / 转派 / 删条 / 设依赖 / 改字段 / 重开）与**角色清单**只有协调者能动。',
	}
}

/**
 * `board_task` 里**只有协调者能做**的动作（登记与裁决）。
 *
 * 分档的口径来自基线：看板的登记与裁决类写入是协调器那三件专属动作之一；而
 * `claim` / `release` / `complete` / `query` / `get` 是执行者的日常 —— 成员照旧可用
 * （否则"成员能抢活"这句话就落不了地）。
 */
export const COORDINATOR_ONLY_TASK_ACTIONS = new Set(['register', 'reassign', 'delete', 'set_dependencies', 'edit', 'update', 'reopen'])
