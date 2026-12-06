/**
 * **协作面注册块**（U-13 S6 抽出）。
 *
 * `handoff`（结构化交接单）；实现与副作用在 `lib/collab.js`。面板任务卡读它写的
 * `.ops/handoffs.json`（交接单 chip），**这档必须保留**。
 */
import { recordHandoffNote } from '../../lib/collab.js'
import { runtimeBridge as B } from '../company-gate.js'

/** 登记协作面工具；**不幂等**（只由门面的 `apply` 调一次）。 */
export function registerCollabTools(ctx) {
	ctx.tools.register(
		B.textTool({
			name: 'handoff',
			description: [
				'写一条结构化交接单（跨角色传递产物）：to / artifact / path / need 四项必填。只传指针，不传长文：对方读 path；过程材料留在看板与交接单，不进 docs/。缺一项退回补全。',
				'写工作区文件：.ops/handoffs.json（只增）。',
				B.WRITE_BOUNDARY_HANDOFF,
			].join('\n'),
			parameters: {
				type: 'object',
				properties: {
					to: { type: 'string', description: '接收角色 id。' },
					artifact: { type: 'string', description: '产物名。' },
					path: { type: 'string', description: '落点路径。' },
					need: { type: 'string', description: '要对方做什么。' },
					task: { type: 'string', description: '关联任务（可选）。' },
				},
				required: ['to', 'artifact', 'path', 'need'],
				additionalProperties: false,
			},
			run: async (args, exec) => {
				try {
					// **协调者门**（U-01）：交接单是协调者写给接收角色的。
					const identity = B.coordinatorCheckOf(ctx, exec?.agent, { tool: 'handoff', why: '交接单是协调者写给接收角色的' })
					if (identity.ok !== true) return { ok: false, error: identity.reason }
					const outcome = await recordHandoffNote(ctx, exec, args)
					return { ok: true, note: outcome.note, file: outcome.file, total: outcome.total }
				} catch (error) {
					return { ok: false, error: error instanceof Error ? error.message : String(error) }
				}
			},
		}),
	)
}
