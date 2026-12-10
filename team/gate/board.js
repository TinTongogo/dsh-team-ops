/**
 * **原生看板注册面**（U-13 S4：从门面入口抽出）。
 *
 * `team_status` 与 `board_task` 的 schema、描述与**注册顺序**都在这里（顺序含在快照 index 里）；
 * 任务板的动作翻译与回执在 `board-task.js`。边界文本在 `state.js`。
 */
import * as NL from '../native-layer.js'
import { nativeBoardTask } from './board-task.js'
import { BOARD_BOUNDARY, READ_BOUNDARY } from './state.js'
import { textTool } from './tool-shape.js'

async function nativeTeamStatus(ctx, exec) {
	const called = await NL.boardCall(ctx, exec?.agent, 'list', {})
	if (called.ok !== true) return { ok: false, error: `读不到原生任务板：${called.reason}` }
	const rows = Array.isArray(called.value) ? called.value : []
	const countOf = (status) => rows.filter((row) => row?.status === status).length
	const line = `待办 ${countOf('pending')} · 进行中 ${countOf('in_progress')} · 已完成 ${countOf('completed')}`
	// **卡住 = 依赖还没全完成**（不是"写了依赖"就算卡住）：一条依赖已全部完成的待办只是还没人认领，
	// 把它列进「卡住」会同时把它挡在「可认领」之外 —— 两个结论互相打架，人就不知道该不该开工。
	const statusById = new Map(rows.map((row) => [row?.id, row?.status]))
	const stuck = rows
		.filter((row) => row?.status !== 'completed' && Array.isArray(row?.blockedBy) && row.blockedBy.some((id) => statusById.get(id) !== 'completed'))
		.map((row) => `${row.id} 等 ${row.blockedBy.join('、')}`)
	// 「可认领」直接用**原生算好的那一格**（`ready` = 待办且依赖全完成，宿主 `projectTaskView` 给的）。
	const ready = rows.filter((row) => row?.ready === true)
	return { ok: true, line, stuck, ready: ready.map((row) => row.id), source: 'DSH 原生 Agent Teams 任务板' }
}






/** 登记看板两个工具，**顺序固定**：`team_status` 在前、`board_task` 在后（含在快照 index 里）。 */
export function registerBoardTools(ctx) {
	ctx.tools.register(
		textTool({
			name: 'team_status',
			description: [
				'一条命令回答「现在到哪了」：最多两行，给人看的。人问状态时用这个，不要人肉读任务板。',
				'第一行三栏计数（待办 / 进行中 / 已完成，逐字取原生）；卡住＝未完成且依赖未全完成；可认领用原生 ready。读不到时说清读不到，读不到不等于 0 条。',
				READ_BOUNDARY,
			].join('\n'),
			parameters: { type: 'object', properties: {}, additionalProperties: false },
			run: (_args, exec) => nativeTeamStatus(ctx, exec),
		}),
	)

	ctx.tools.register(
		textTool({
			name: 'board_task',
			description: [
				'共享任务看板，建在 DSH 原生 Agent Teams 里（ctx.agentTeams）。',
				'动作：register 建卡；query / get；claim / release / complete / reopen；edit（= update）/ set_dependencies / delete。**claim** 认领（成员可用：只认领点名给自己、且无 owner 的那一条）；**reassign** 转派（仅协调者，把卡推进「进行中」，会通知新 owner 但不保证它马上动；带 assignee / owner 与 expected_revision，已有负责人须 handover: true）。',
				'原生只有三态：待办 / 进行中 / 已完成；submit / accept / reject / view 会如实拒绝。',
				'任务包 v1：description 内嵌 <!-- team-task:v1 {json} -->（priority / acceptance / artifact / evidence 必填；块坏不写盘，无块只告警）；query / get / complete 回执带 package / packageMissing。',
				BOARD_BOUNDARY,
			].join('\n'),
			parameters: {
				type: 'object',
				properties: {
					action: {
						type: 'string',
						enum: ['register', 'query', 'get', 'claim', 'release', 'complete', 'reopen', 'reassign', 'edit', 'update', 'set_dependencies', 'delete', 'submit', 'accept', 'reject', 'view'],
						description: '取值即动作；claim 只认领点名给自己且无 owner 的卡；reassign 仅协调者；改状态 / 归属要 expected_revision。',
					},
					id: { type: 'string', description: '任务编号，形如 `task-<n>`；register / query 之外必填。' },
					expected_revision: { type: 'integer', description: 'CAS 版本号（读到的 revision）；改归属或状态必填。' },
					assignee: { type: 'string', description: 'reassign 的归属成员名；不等于叫它开工。' },
					subject: { type: 'string', description: '一句话（≤200 字符）；register / edit 用。' },
					description: { type: 'string', description: '完整说明（≤16384 字符）：目标、落点、验收。' },
					owner: { type: 'string', description: '显示的负责人（reassign 用，与 assignee 同义）。' },
					handover: { type: 'boolean', description: '已有负责人时改派须传 true。' },
					blocked_by_tasks: { type: 'array', items: { type: 'string' }, description: '依赖任务编号数组（如 `task-3`）；传 [] 清空。' },
					write_scopes: { type: 'array', items: { type: 'string' }, description: '工作区相对路径前缀；提示性，重叠只告警。' },
					filter_status: { type: 'string', enum: ['待办', '进行中', '已完成', 'pending', 'in_progress', 'completed'], description: 'query 状态筛选（只有原生三态）。' },
					filter_owner: { type: 'string', description: 'query 按负责人（ownerName）筛。' },
					ready: { type: 'boolean', description: 'query 只列原生 ready=true 的卡。' },
				},
				required: ['action'],
				additionalProperties: false,
			},
			run: (args, exec) => nativeBoardTask(ctx, exec, args),
		}),
	)
}
