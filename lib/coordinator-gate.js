/**
 * **协调者门**（U-13 S1 从门面入口抽出；U-17 下移到共享层；判据的唯一正文）。
 *
 * 为什么要有它：`member_spawn` 有原生兜底，而插件自注册的行政面没有这把门 ——
 * 权限只能在 `execute` 里按"谁在调"判。成员的日常（发消息、抢活、读）不设门；
 * 登记与裁决、写盘面、角色清单归协调者。
 *
 * 边界：不读盘、不碰文件；只读宿主给的 `ctx.get('agentTeams')` 与 agent 自身字段。
 *
 * 这里同时是「**这个 agent 是不是团队成员**」的唯一正文（{@link isTeammateOf}）：e 的
 * `agent.ctx.tools.restrict` 只用它判档（0.2.2 的 `TeamService` 没有 `tryMembership`）。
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
 * **这个 agent 是不是团队成员**（唯一正文；e 的 `agent.ctx.tools.restrict` 据此判档）。
 *
 * 为什么不能只看 `tryMembership`：0.2.2-rc.5 的 `TeamService` **没有**这个方法
 * （宿主只有 `isEnabled` / 任务方法；迁移说明写的是 "Replace membership/tryMembership with rootOf"），
 * 只看它会让真宿主上 `membership` 恒 `undefined` ⇒ 成员从不被收窄（B1）。判据顺序：
 *   ① 服务上有 `tryMembership` ⇒ 以它为准（`role === 'teammate'`；老宿主 / 假件走这条）；
 *   ② 没有则回落宿主的 `isEnabled(agent)`（0.2.2 有；team mode 对整棵树生效）——
 *      `false` / 抛错 ⇒ 不是成员（团队没启用时不要去收窄一个本来就没有原生任务工具的面）；
 *   ③ 两道宿主判据之后再看会话本身：**有父会话**才是子代理（协调者 / 主会话恒 false）。
 * @param ctx - 上下文。
 * @param agent - 要判的 agent。
 * @returns {boolean} 是团队成员（teammate）时 true。
 */
export function isTeammateOf(ctx, agent) {
	if (agent === undefined || agent === null) return false
	let service
	try {
		service = typeof ctx?.get === 'function' ? ctx.get('agentTeams') : undefined
	} catch {
		service = undefined
	}
	// ① 宿主给了 tryMembership：以它的 role 为准（它自己就是这么判的，见 coordinatorCheckOf 的注释）。
	if (service !== null && service !== undefined && typeof service.tryMembership === 'function') {
		try {
			return service.tryMembership(agent)?.role === 'teammate'
		} catch {
			return false
		}
	}
	// ② 0.2.2 的 TeamService：没有 tryMembership，只有 isEnabled。
	if (service !== null && service !== undefined && typeof service.isEnabled === 'function') {
		try {
			if (service.isEnabled(agent) !== true) return false
		} catch {
			return false
		}
	}
	// ③ 宿主判据之后看会话：没有父会话的是协调者 / 主会话，恒不是成员。
	const parentId = agent?.session?.header?.parentSession
	return typeof parentId === 'string' && parentId !== ''
}

/**
 * `board_task` 里**只有协调者能做**的动作（登记与裁决）。
 *
 * 分档的口径来自基线：看板的登记与裁决类写入是协调器那三件专属动作之一；而
 * `claim` / `release` / `complete` / `query` / `get` 是执行者的日常 —— 成员照旧可用
 * （否则"成员能抢活"这句话就落不了地）。
 */
export const COORDINATOR_ONLY_TASK_ACTIONS = new Set(['register', 'reassign', 'delete', 'set_dependencies', 'edit', 'update', 'reopen'])
