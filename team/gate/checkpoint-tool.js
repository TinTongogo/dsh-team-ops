/**
 * **团队检查点工具**（U-13 S3：handler + 注册块从门面入口抽出）。
 *
 * 收口 / 压缩前把「事实 / 决定 / 产物路径 / 未决 / 下一步」落成 append-only 的 Markdown；
 * 落点在 `docs/team/checkpoints/`（按会话隔离、超限轮转）。团队根会话解析只在
 * `handoff-snapshot.js`（`teamRootOf`）一处；本模块不另写解析。
 */
import { isAbsolute as isAbsolutePath, join as joinPath } from 'node:path'

import { appendStructured, assertTaskId, clampToBytes, listStructured, readCheckpoint, sameTaskCheckpoints, sessionTagOf, structuredExists, structuredPathOf } from '../../lib/checkpoint.js'
import { requireEnum, requireText, workspaceRootOf } from '../../lib/ledger-store.js'
import { recordHandoff, teamRootOf } from './handoff-snapshot.js'
import { checkpointWriterAttributionOf, recordCheckpointActive, workspaceRelativeEvidence } from '../../lib/memory-candidates.js'
import { WRITE_BOUNDARY_CHECKPOINT } from './state.js'
import { textTool } from './tool-shape.js'

/**
 * `team_checkpoint`：压缩 / 收口前的**落点**。
 *
 * 为什么要有它：会话压缩会把早期轮次变成摘要，工具结果只留头尾 —— 细节一旦没落盘就真丢了。
 * 结构化的关键结论（事实 / 决定 / 产物路径 / 未决 / 下一步）由成员主动写；自动压缩的原始转储
 * 由 `lib/session-watch.js` 另写（`.ops/checkpoints/`，派生、可删）。
 *
 * 边界：只在**团队会话**里可用（读得到队内身份）；只写工作区里 `docs/team/checkpoints/`；
 * 任务编号必须形如 `task-<数字>`；append-only、超限轮转。
 */
export async function teamCheckpoint(ctx, exec, args) {
	const agent = exec?.agent
	const service = typeof ctx?.get === 'function' ? ctx.get('agentTeams') : undefined
	// **必须有 agentTeams 服务**：没有服务的环境（离线自检 / 老宿主）不是团队会话，照旧拒。
	// 但**不要求**它一定有 `tryMembership`：宿主各版本暴露的方法不一样，缺这个方法时走下面的回落。
	if (agent === undefined || agent === null || service === null || service === undefined) {
		return { ok: false, error: 'team_checkpoint 只在团队会话里可用：读不到你的队内身份（成员 / 协调者）。' }
	}
	// **根会话解析只此一处**（`teamRootOf`）：与 `board_task complete` 的检查共用同一函数 ——
	// 从前这里用 `parentSession` 回落、收口那边用"调用者自己"，成员写了检查点仍被判缺失。
	const root = teamRootOf(ctx, agent)
	if (root === null) return { ok: false, error: 'team_checkpoint 只在团队会话里可用：读不到你的队内身份（成员 / 协调者）。' }
	const sessionId = root.sessionId
	const role = root.role
	const workspace = workspaceRootOf(exec)
	const action = requireEnum(args.action, ['write', 'list', 'read'], 'action')
	if (action === 'list') {
		return { ok: true, dir: joinPath(workspace, 'docs', 'team', 'checkpoints'), session: sessionTagOf(sessionId), rows: await listStructured(workspace, sessionId) }
	}
	const task = assertTaskId(args.task)
	const path = structuredPathOf(workspace, sessionId, task)
	if (action === 'read') {
		if (!(await structuredExists(workspace, sessionId, task))) {
			// U-06：当前会话没有，但磁盘上可能有同号的**其它会话 / 轮转**检查点（评估实测同号最多 6 份）。
			// 仍回 ok:false（当前会话的确实没有），但把可选路径列出来 —— 别让一句「没有」把旧结论埋掉。
			const same = await sameTaskCheckpoints(workspace, task, { sessionId, limit: 5 })
			const rows = same.entries.map((row) => ({ path: row.path, session: row.session, task: row.task, rotation: row.rotation }))
			const found = same.error !== ''
				? `列目录失败（${same.error}），无法确认有没有同号副本。`
				: same.total === 0
					? '同号没有别的会话副本。'
					: `同号另有 ${same.total} 份，可用 team_checkpoint list 或按路径读${same.total > rows.length ? `（只列前 ${rows.length} 份）` : ''}。`
			return {
				ok: false,
				error: `没有 ${task} 的检查点（当前会话 ${sessionTagOf(sessionId)}；${found}）`,
				session: sessionTagOf(sessionId),
				sameTask: rows,
				sameTaskTotal: same.total,
				...(same.error === '' ? {} : { listError: same.error }),
			}
		}
		const content = await readCheckpoint(path)
		return { ok: true, task, session: sessionTagOf(sessionId), path, content: clampToBytes(content, 200 * 1024) }
	}
	// **summary 必填**（设计的口径：一句话结论是这份检查点的头）；产物路径只收工作区相对路径。
	const summary = requireText(args.summary, 'summary')
	for (const artifact of Array.isArray(args.artifacts) ? args.artifacts : []) {
		if (typeof artifact !== 'string' || artifact.trim() === '') continue
		if (isAbsolutePath(artifact.trim()) || artifact.trim().split(/[\\/]/).includes('..')) {
			throw new Error(`artifacts 必须是工作区相对路径（不许绝对路径或 ..）：${artifact}`)
		}
	}
	const written = await appendStructured(workspace, sessionId, task, {
		role,
		summary,
		facts: args.facts,
		decisions: args.decisions,
		artifacts: args.artifacts,
		open: args.open,
		next: args.next,
	})
	// **写完顺手刷新快照**：否则「缺检查点」要等到下一次团队事件才消失（现场就会读成"还没写"）。
	// 失败只影响快照（派生物），不影响这次写入。
	await recordHandoff(ctx, { agent: root.rootAgent })
	// **v2 自动提取**（HD-051 / S3）：summary / facts / decisions + artifacts 里 ≤2 份文档为源，
	// 五类候选 → 评分与可靠性门槛 → 直落 active（无候选队列 / 无待复核）。提取失败只 warning，
	// **绝不回滚已完成的检查点**（规格 §四.1）。
	let memory = null
	try {
		// 写入者角色（设计 §二第 1 档）：root.role 只是 lead/teammate，角色 id 由成员名反读。
		const attribution = checkpointWriterAttributionOf(ctx, root.rootAgent, root.role, { workspace })
		memory = await recordCheckpointActive(
			ctx,
			workspace,
			{
				task,
				summary,
				facts: args.facts,
				decisions: args.decisions,
				artifacts: args.artifacts,
				role: attribution === null ? 'project' : attribution.role,
				checkpointPath: workspaceRelativeEvidence(workspace, written),
				sessionId,
				trigger: 'checkpoint',
			},
			{ exec: { ...exec, workspace } },
		)
	} catch (error) {
		memory = {
			ok: true,
			written: [],
			skipped: [],
			evicted: [],
			degraded: 'error',
			warnings: [`自动提取失败（${error instanceof Error ? error.message : String(error)}）；检查点已保存。`],
		}
	}
	return { ok: true, task, session: sessionTagOf(sessionId), path: written, memory }
}

/** 登记 `team_checkpoint`（不幂等：只由门面的 `apply` 调一次）。 */
export function registerCheckpointTool(ctx) {
	ctx.tools.register(
		textTool({
			name: 'team_checkpoint',
			description: [
				'把一个任务的关键结论落成检查点（append-only）：收口 / 压缩前写事实 / 决定 / 产物路径 / 未决 / 下一步到 docs/team/checkpoints/<task>--<会话短标签>.md（按会话隔离、超限轮转）；自动压缩转储另存 .ops/checkpoints/（派生）。',
				'任务编号是原生 task-<数字>。read 读回（≤200KB），list 列出。',
				'贴命令输出时把 TAP 装饰符号（对勾 / 叉号）换成中文词（失败 / 通过）—— 全仓有 emoji 规则；留结论不留符号。',
				WRITE_BOUNDARY_CHECKPOINT,
			].join('\n'),
			parameters: {
				type: 'object',
				properties: {
					action: { type: 'string', enum: ['write', 'list', 'read'], description: 'write / list / read。' },
					task: { type: 'string', description: 'task-1；write / read 必填。' },
					summary: { type: 'string', description: '一句话结论（write 必填）。' },
					facts: { type: 'array', items: { type: 'string' }, description: '逐条 ≤120 字。' },
					decisions: { type: 'array', items: { type: 'string' }, description: '决定及理由。' },
					artifacts: { type: 'array', items: { type: 'string' }, description: '工作区相对路径。' },
					open: { type: 'array', items: { type: 'string' }, description: '未决问题。' },
					next: { type: 'array', items: { type: 'string' }, description: '下一步。' },
				},
				required: ['action'],
				additionalProperties: false,
			},
			run: (args, exec) => teamCheckpoint(ctx, exec, args),
		}),
	)
}
