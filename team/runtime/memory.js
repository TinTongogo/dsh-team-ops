/**
 * **记忆面**（U-13 S7：从 `team/team-runtime.js` 抽出；工具序号 18 + 依赖装配）。
 *
 * `memoryToolDepsFor` 之所以单独导出：生产装配与测试必须走同一个函数（`row.id` 那类装配错误
 * 只有到成员真写记忆时才暴露）。判定与落点在 `lib/memory-tool.js`。
 */
import { defaultRosterOf } from '../../lib/member-engine.js'
import { MEMORY_KINDS } from '../../lib/memory-store.js'
import { MEMORY_ACTIONS, teamMemory } from '../../lib/memory-tool.js'
import * as NL from '../native-layer.js'
import { runtimeBridge as B } from '../company-gate.js'

/**
 * `team_memory` 工具注入的依赖（装配处在这一层，判据与落点都在 `lib/memory-tool.js`）。
 *
 * **为什么单独一个导出函数**：`roleIds` 曾经在这里写成 `.map((row) => row.id)`，而
 * `defaultRosterOf` 的行字段是 `role`（没有 `id`）⇒ roleIds 恒空、成员角色解析恒失败（复核 B0）。
 * 装配写错的代价只有到成员真写记忆时才会暴露，所以**生产装配与测试走同一个函数**：
 * 谁把 `row.role` 改回去，`tests/memory-tool.test.mjs` 的装配用例立刻红。
 *
 * @param options - `{ skillsRoot?, coordinatorCheckOf?, roleOfName?, dshHome? }`；测试可替身，
 *   生产缺省取制度层与本层的同一份正文。
 */
export function memoryToolDepsFor(options = {}) {
	return {
		coordinatorCheckOf: options.coordinatorCheckOf ?? B.coordinatorCheckOf,
		roleOfName: options.roleOfName ?? NL.roleOfName,
		// 每次现枚举（面板上刚加的角色马上认得出来）；行字段是 `role`，不是 `id`。
		roleIds: () => defaultRosterOf(options.skillsRoot).map((row) => row.role),
		...(options.dshHome === undefined ? {} : { dshHome: options.dshHome }),
	}
}


/** 登记 `team_memory`；**不幂等**（只由门面的 `apply` 调一次）。 */
export function registerMemoryTool(ctx, { skillsRoot }) {
	ctx.tools.register(
		B.textTool({
			name: 'team_memory',
			description: [
				'项目记忆 / 角色经验 / 用户级记忆（只有 active）：写、查、状态、永久删除。真源是 Markdown（.dsh/team-ops/memory/）。',
				'权限：成员只能写自己的角色记忆（scope=role，角色按成员名反读）；项目 / 用户级、删除、改树仅协调者。',
				'动作：write / recall / status / delete / tree / inject / link / feedback；evidence 必填。delete 永久删除不可恢复；tree 看森林，inject 取节点，link 改父。',
				'边界：只写工作区内的 .dsh/team-ops/memory/ 与用户级记忆根。',
			].join('\n'),
			parameters: {
				type: 'object',
				properties: {
					action: { type: 'string', enum: MEMORY_ACTIONS, description: '动作；delete 永久删除。' },
					scope: { type: 'string', enum: ['project', 'role', 'user', 'auto', 'all'], description: '作用域；tree / inject 缺省 auto。' },
					role: { type: 'string', description: 'scope=role 必填。' },
					kind: { type: 'string', enum: MEMORY_KINDS, description: 'write 类别。' },
					text: { type: 'string', description: 'write 正文（≤400 字）。' },
					evidence: { type: 'string', description: 'write 证据（≤300 字）。' },
					confidence: { type: 'string', enum: ['high', 'medium', 'low'], description: 'write 置信度。' },
					tags: { type: 'array', items: { type: 'string' }, description: 'write 标签（≤6 个）。' },
					supersedes: { type: 'array', items: { type: 'string' }, description: 'write 取代 id。' },
					parent: { type: 'string', description: 'write/link 父 id。' },
					related: { type: 'array', items: { type: 'string' }, description: 'write/link related id。' },
					id: { type: 'string', description: '单条 delete 的 id。' },
					ids: { type: 'array', items: { type: 'string' }, description: 'delete 的 id 数组（1–500）。' },
					query: { type: 'string', description: 'recall/inject 关键词（inject 必填）。' },
					kinds: { type: 'array', items: { type: 'string' }, description: 'recall kind 过滤。' },
					limit: { type: 'integer', minimum: 1, maximum: 200, description: '条数上限。' },
					node: { type: 'string', description: 'tree 节点子树。' },
					depth: { type: 'integer', minimum: 1, maximum: 4, description: 'tree 层数。' },
					budget: { type: 'integer', minimum: 200, maximum: 3000, description: 'inject 字符上限。' },
					includeConstraints: { type: 'boolean', description: 'inject 带人话。' },
				},
				required: ['action'],
				additionalProperties: false,
			},
			run: (args, exec) => teamMemory(ctx, exec, args, memoryToolDepsFor({ skillsRoot })),
		}),
	)
}
