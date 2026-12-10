/**
 * **计划工具注册块**（U-13 S7：从 `team/team-runtime.js` 抽出；工具序号 17）。
 *
 * `project_plan` 的文件与判定都在 `lib/plan-tool.js` / `lib/plan-store.js`；
 * 本模块只放注册面（描述里的 A/B/C 分级是隐藏契约的显式说明，别与代码阈值抄成两份）。
 */
import { teamPlan } from '../../lib/plan-tool.js'
import { runtimeBridge as B } from '../company-gate.js'

/** 登记 `project_plan`；**不幂等**（只由门面的 `apply` 调一次）。 */
export function registerPlanTool(ctx) {
	ctx.tools.register(
		B.textTool({
			name: 'project_plan',
			description: [
				'项目计划：跨轮 / 跨会话的活才建；单轮小任务直接做（L0）。只有协调者能调。',
				'文件 docs/team/plans/<plan-id>.md；状态 draft→approved→running→paused/blocked→done/abandoned。',
				'approve 要 .ops/human.json 里真实存在、ref === plan.id 的 HD-xxx。风险分级：A 级可被 policy:low-risk mandate 覆盖；B 级须 risk_scope: B 且 write_allowlist 覆盖全部写盘面；C 级逐份批准。判级见 lib/plan-store.js 的 riskClassOf()，不抄阈值。',
				'单活跃计划：一个工作区只能有一份 approved/running/paused/blocked。一步一验收：step_done 带证据（命令+退出码+输出尾部 / 检查点#节）。',
				'边界：只写 docs/team/plans/ 与计划文件；不写看板、不建成员、不碰记忆。',
			].join('\n'),
			parameters: {
				type: 'object',
				properties: {
					action: { type: 'string', enum: ['create', 'approve', 'start', 'status', 'next', 'step_done', 'pause', 'block', 'finish', 'abandon', 'resume'], description: 'approve 要 HD；resume 要新 HD。' },
					plan: { type: 'string', description: '计划 id；除 create 外必填。' },
					approval: { type: 'string', description: 'HD-三位序号；必须 ref === plan.id。' },
					objective: { type: 'string', description: 'create 的目标（一句话）。' },
					acceptance: { type: 'string', description: '总体验收（至少一条）。' },
					steps: {
						type: 'array',
						items: {
							type: 'object',
							properties: {
								title: { type: 'string', description: '步骤标题。' },
								acceptance: { type: 'string', description: '这步验收；缺省用总体。' },
								write_scopes: { type: 'array', items: { type: 'string' }, description: '写盘面（具体文件）。' },
								depends: { type: 'array', items: { type: 'string' }, description: '依赖步骤 id。' },
							},
							required: ['title'],
							additionalProperties: false,
						},
						description: '步骤（1–24 步）。',
					},
					write_scopes: { type: 'array', items: { type: 'string' }, description: '计划级写盘面。' },
					actions: { type: 'array', items: { type: 'string' }, description: '声明的高风险动作。' },
					max_steps: { type: 'integer', minimum: 1, maximum: 24, description: '预算：最多步数。' },
					max_failures: { type: 'integer', minimum: 1, maximum: 10, description: '预算：最多连续失败。' },
					max_hours: { type: 'integer', minimum: 1, maximum: 720, description: '预算：最多小时。' },
					max_rounds_per_session: { type: 'integer', minimum: 1, maximum: 100, description: '预算：每会话轮次。' },
					step: { type: 'string', description: '步骤 id（S1…）。' },
					evidence: { type: 'string', description: '证据指针（命令+退出码+输出尾部 / 检查点#节）。' },
					result: { type: 'string', enum: ['ok', 'failed'], description: 'ok / failed；failed 计入连续失败。' },
					reason: { type: 'string', description: 'abandon 理由（可选）。' },
				},
				required: ['action'],
				additionalProperties: false,
			},
			run: (args, exec) => teamPlan(ctx, exec, args, { coordinatorCheckOf: B.coordinatorCheckOf }),
		}),
	)
}
