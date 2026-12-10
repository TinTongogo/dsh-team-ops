/**
 * **角色面注册块**（U-13 S6 抽出；S1 合并为 `role_admin`）。
 *
 * `role_admin`：角色开关（enable / disable，写 `.ops/roles.json`）与职责契约（contracts，只读）
 * 同属角色目录，动作进 `action`。实现分别在 `lib/role-store.js`、`lib/role-contract.js`；
 * 协调者门在 `team/gate/coordinator.js`（经 bridge）。
 */
import { allRoleContracts, contractConflicts, roleContractOf } from '../../lib/role-contract.js'
import { setRoleEnabled } from '../../lib/role-store.js'
import { runtimeBridge as B } from '../company-gate.js'

/** 登记角色面工具；**不幂等**（只由门面的 `apply` 调一次）。 */
export function registerRoleTools(ctx) {
	ctx.tools.register(
		B.textTool({
			name: 'role_admin',
			description: [
				'管理当前团队的角色：职责契约（contracts，只读）与开关（enable / disable，仅协调器写）。',
				'contracts：从 ROLE.md 落点段解析角色 owns 哪些路径、不碰哪些，并检归属冲突；不传 role ⇒ 全量 + 冲突（必须 0）；传 role ⇒ { owns, excludes }。',
				'enable / disable：开 / 关一个角色（role 必填）。停用只改这一份状态文件 .ops/roles.json（缺省全启用，只记关掉的）。',
				'权限按 action 分：contracts 都可用（只读）；enable / disable 只有协调器能写。',
				B.WRITE_BOUNDARY_ROLES,
			].join('\n'),
			parameters: {
				type: 'object',
				properties: {
					action: { type: 'string', enum: ['contracts', 'enable', 'disable'], description: 'contracts / enable / disable。' },
					role: { type: 'string', description: '角色 id；写动作必填。' },
				},
				required: ['action'],
				additionalProperties: false,
			},
			async run(args, exec) {
				const action = B.requireText(args.action, 'action')
				if (action === 'contracts') {
					// **只读**（原职责契约语义，无协调者门）：不改文件、不改角色。
					try {
						const wanted = typeof args?.role === 'string' ? args.role.trim() : ''
						if (wanted !== '') {
							// 只回这一个角色：**不给 `conflicts`** —— 单角色的冲突集合恒为空，印出来会被读成"没冲突"。
							return { ok: true, contract: roleContractOf(wanted) }
						}
						const contracts = allRoleContracts()
						return { ok: true, contracts, conflicts: contractConflicts(contracts) }
					} catch (error) {
						return { ok: false, error: error instanceof Error ? error.message : String(error) }
					}
				}
				if (action !== 'enable' && action !== 'disable') throw new Error(`action 只能是 contracts / enable / disable，收到 ${JSON.stringify(action)}。`)
				// **协调者专属**：角色开关写的是这个工作区的角色开关文件（`.ops/roles.json`）。
				const identity = B.coordinatorCheckOf(ctx, exec?.agent, {
					tool: 'role_admin action=' + action,
					why: '角色开关是制度面，它写的是这个工作区的角色开关文件',
				})
				if (identity.ok !== true) return { ok: false, error: identity.reason }
				const done = await setRoleEnabled(ctx, exec, { role: args.role, enabled: action === 'enable' })
				return {
					summary: `角色 ${done.role} 已${action === 'enable' ? '启用' : '停用'}${done.changed ? '' : '（原本就是这个状态）'}｜当前停用名单：${done.disabled.length === 0 ? '（空）' : done.disabled.join('、')}`,
					file: done.file,
				}
			},
		}),
	)
}
