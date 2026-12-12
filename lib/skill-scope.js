/**
 * **技能目录的"读哪一层"判定**（`ctx.skills` 是按作用域分层的；读错层会得出相反的结论）。
 *
 * 为什么单独一个文件：宿主半边要用它给面板列目录，运行时半边要用它核对"角色声明的常驻技能本机有没有"。
 * 两处各写一份的代价，现场已经付过一次 —— 运行时那份没带作用域 ⇒ 读到全局层 ⇒ 把**明明存在**的四个技能
 * 判成"本机没有"，回执当场报假警（假的比没有更坏：它会让人去改本来就对的角色定义）。
 *
 * 唯一的正文就是下面这两个函数，宿主与运行时都从这里引。
 */

/**
 * 读活着的 Agent 清单（`agents.list()`）。
 *
 * **为什么不是 `agents.roots()`**：宿主 0.2.2-rc.5 的 `agents` 服务只有 `get` / `list`
 * （已安装的 `dsh-tool-cordis` api-catalog 的 `agents` 方法表只列到 `list()`；
 * `dsh-agent/src/index.ts:580` 是 `get`、`:588` 是 `list`，没有 `roots`）。
 * 从前这里写的是 `agents.roots?.()` ⇒ 永远取不到 ⇒ 退层**静默落到全局层**：
 * 本部署的全局层没有预设那一层的技能提供者，于是"清单里有 dsh-doc、点正文却 404"。
 * @param agents - 宿主 `ctx.agents`（可空）。
 * @returns 活着的 Agent 数组（取不到时为空数组，不抛）。
 */
function liveAgentsOf(agents) {
	if (agents === null || agents === undefined || typeof agents.list !== 'function') return []
	try {
		const rows = agents.list()
		return Array.isArray(rows) ? rows.filter((agent) => agent !== null && agent !== undefined) : []
	} catch {
		return []
	}
}

/** 按会话 id 取活着的 Agent（宿主 `agents.get`；取不到 / 抛错都按"不活着"算）。 */
function liveAgentOf(agents, sessionId) {
	if (typeof agents.get !== 'function') return undefined
	try {
		const agent = agents.get(sessionId)
		return agent === undefined || agent === null ? undefined : agent
	} catch {
		return undefined
	}
}

/**
 * 一个 Agent 是不是**根会话** Agent：会话头没有 `parentSession`（`workspace-io.js` 的
 * `rootSessionsOf` 用的是同一条判据：子会话都带 `parentSession`）。
 * @param agent - 活着的 Agent（真宿主里带 `session.header`）。
 * @returns 是根会话返回 true；读不到会话头返回 false（**不猜**）。
 */
function isRootAgent(agent) {
	const header = agent === null || agent === undefined ? undefined : agent.session?.header
	if (header === null || header === undefined || typeof header !== 'object') return false
	const parent = header.parentSession
	return parent === undefined || parent === ''
}

/**
 * 请求会话的**活着的链上祖先**：会话头 `parentSession` 逐级上走，第一个活着的 Agent 就是它。
 *
 * 为什么要这一步：客户端会把子会话折到根会话（`teamSessionIdOf`），但折不到时请求里带的就是
 * 子会话 id；子会话干完活 Agent 会被回收，而它那棵树上的根会话往往还活着 —— 用根会话那一层读，
 * 才与"这个会话里的模型看到的那份目录"同源。
 * @param ctx - 宿主 ctx（`sessions` 是可选服务，不进 inject）。
 * @param agents - 宿主 `ctx.agents`。
 * @param sessionId - 请求里带的会话 id。
 * @returns `{ agent, id }`，或 undefined。
 */
function liveAncestorOf(ctx, agents, sessionId) {
	const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
	if (sessions === null || sessions === undefined || typeof sessions.get !== 'function') return undefined
	let cursor = sessionId
	// 深度上限与环检测：会话血缘是数据，坏了也不许把请求挂死。
	const seen = new Set()
	for (let depth = 0; depth < 8; depth += 1) {
		if (seen.has(cursor)) return undefined
		seen.add(cursor)
		let header
		try {
			header = sessions.get(cursor)?.header
		} catch {
			return undefined
		}
		const parent = header === null || header === undefined || typeof header !== 'object' ? undefined : header.parentSession
		if (typeof parent !== 'string' || parent === '' || parent === cursor) return undefined
		const agent = liveAgentOf(agents, parent)
		if (agent !== undefined) return { agent, id: parent }
		cursor = parent
	}
	return undefined
}

/**
 * **读技能目录时的视图层**：技能注册表是 host + 按作用域分层的，而本部署里本地技能由
 * **预设那一层**提供（web-app 的 bundle 把宿主那行 `skill-filesystem` 关掉了，"presets own local discovery"）。
 * 于是"面板上有的"要等于"模型能加载的"，就必须带上**会话那一层的作用域**去读。
 *
 * 三层退法（每一层的理由都由 `why` 带着，面板只照印）：
 *   ① `session` —— 请求里的会话有活着的 Agent：用**那个 Agent**当视图作用域（它就是该会话的作用域键，
 *      `dsh-agent-loop` 用 `createScope(loopCtx, agent)` 铸的；预设那一层是它的祖先，链上取得到）；
 *   ② `root-agent` —— 那个会话不活着（或请求没带 session）：先找**它活着的链上祖先**，再退用
 *      **当前活着的根会话**（没有根会话就退最近一个活着的会话）那一层 —— 这一档靠宿主真有的
 *      `agents.list()` 现算，**不再用不存在的 `agents.roots()`**（见 `liveAgentsOf` 的注释）；
 *   ③ `global` —— 一个活着的 Agent 都没有：只读全局层（本部署的全局层没有**预设那一层**的技能提供者
 *      ⇒ 读不到 dsh-doc 这类随预设发布的技能，而不是"它们不存在"）。
 * @param ctx - 宿主 ctx（`agents` / `sessions` 都是可选服务，不进 inject）。
 * @param sessionId - 请求里带的会话 id（可空）。
 * @returns `{ scope, layer, why }`；`scope` 为 `undefined` 表示按全局层读。
 */
export function skillScopeOf(ctx, sessionId) {
	const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
	if (agents === undefined || agents === null) {
		return { scope: undefined, layer: 'global', why: '本进程里取不到活着的 Agent 注册表（`ctx.agents` 没有），本次只读了**全局层**' }
	}
	const id = typeof sessionId === 'string' ? sessionId : ''
	if (id !== '') {
		const live = liveAgentOf(agents, id)
		if (live !== undefined) return { scope: live, layer: 'session', why: '' }
	}
	// ②-a 请求会话的链上祖先还活着：用它那一层（子会话折到根会话，与客户端同一口径）。
	const ancestor = id === '' ? undefined : liveAncestorOf(ctx, agents, id)
	if (ancestor !== undefined) {
		return {
			scope: ancestor.agent,
			layer: 'root-agent',
			why: `会话 ${id} 现在不活着（没有正在跑的 Agent），本次按**它活着的上级会话 ${ancestor.id}**那一层读`,
		}
	}
	// ②-b 当前活着的根会话：根会话 = 会话头没有 parentSession 的活 Agent。
	const live = liveAgentsOf(agents)
	const root = live.find((agent) => isRootAgent(agent))
	if (root !== undefined) {
		return {
			scope: root,
			layer: 'root-agent',
			why: id === '' ? '请求里没带会话 id（不知道你在哪个会话里），本次按**当前活着的根会话**那一层读' : `会话 ${id} 现在不活着（没有正在跑的 Agent），本次按**当前活着的根会话**那一层读`,
		}
	}
	// ②-c 一个根会话都不活着（只剩子会话）：用第一个活着的会话 —— 同一条树上的预设层通常仍是对的。
	if (live.length > 0) {
		return { scope: live[0], layer: 'root-agent', why: '没有活着的根会话，本次按**最近一个活着的会话**那一层读' }
	}
	return { scope: undefined, layer: 'global', why: '没有任何活着的 Agent（会话都没在跑），本次只读了**全局层**' }
}

/** 把"工作区 + 视图作用域"拼成注册表认的那个 options 形状（缺哪一项就不传哪一项）。 */
export function skillViewOptions(root, view) {
	const options = {}
	if (root !== null) options.cwd = root
	if (view !== null && view !== undefined && view.scope !== undefined) options.scope = view.scope
	return options
}
