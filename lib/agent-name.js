/**
 * 取一个 agent 的成员名。
 *
 * 宿主 `Agent` 只有 `id`，没有 `name`；成员名由 `subagents.namesOf(agent)` 给出
 * （`self` 是当前成员名，`path` 是从根起的全名）。插件历史上直接读 `agent.name`，
 * 在真实宿主里恒空 ⇒ 角色反读、成员记忆写入全部失效。
 */

/**
 * 解析成员名，并保留失败原因（用于回执 / 日志；不静默把“解析失败”当成“没有名字”）。
 * @param ctx - 宿主 ctx。
 * @param agent - agent 对象。
 * @returns {{ name: string, error: string }} 名字与失败原因（成功时 error 为空）。
 */
export function agentNameInfoOf(ctx, agent) {
	const direct = typeof agent?.name === 'string' ? agent.name.trim() : ''
	if (direct !== '') return { name: direct, error: '' }
	const contexts = [ctx, agent?.ctx].filter((value) => value !== undefined && value !== null)
	const services = []
	for (const scope of contexts) {
		for (const key of ['subagents', 'subagent']) {
			try {
				const found = typeof scope.get === 'function' ? scope.get(key) : undefined
				if (found !== undefined && found !== null && !services.includes(found)) services.push(found)
			} catch {
				/* Cordis 不允许无 inject 直取服务；继续试下一个来源 */
			}
			try {
				const direct = scope[key]
				if (direct !== undefined && direct !== null && !services.includes(direct)) services.push(direct)
			} catch {
				/* 属性访问在 Cordis 上会抛 without inject：不能让它冒出去 */
			}
		}
	}
	if (services.length === 0) return { name: '', error: '宿主没有 subagents / subagent 服务' }
	const failures = []
	for (const service of services) {
		if (typeof service.namesOf !== 'function') {
			failures.push('服务没有 namesOf')
			continue
		}
		try {
			const names = service.namesOf(agent)
			const value = names?.self ?? names?.path ?? names?.name
			const name = typeof value === 'string' ? value.trim() : ''
			if (name !== '') return { name, error: '' }
			failures.push('namesOf 返回空名')
		} catch (error) {
			failures.push('namesOf 失败：' + String(error?.message ?? error))
		}
	}
	return { name: '', error: failures.join('；') }
}

/**
 * 取成员名；读不到给空串（旧调用面）。
 * @param ctx - 宿主 ctx。
 * @param agent - agent 对象。
 * @returns {string} 成员名或空串。
 */
export function agentNameOf(ctx, agent) {
	return agentNameInfoOf(ctx, agent).name
}
