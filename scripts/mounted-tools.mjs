/**
 * **注册面挂载（共享一份）**（U-16 / F-10）：在假 ctx 上依次挂制度层与运行时层，返回注册的工具对象。
 *
 * 为什么抽出来：`scripts/tool-surface.mjs`（U-13 的快照判据）与 `scripts/tool-index.mjs`（U-16 的
 * README 工具索引）必须看**同一份挂载结果**；各写一份假 ctx 迟早分叉（挂载顺序/假服务形状漂了，
 * 一边绿一边红）。这里只负责挂载，**不加工任何字段** —— 快照字段与顺序是 U-13 的判据本身。
 */
import { apply as applyGate } from '../team/company-gate.js'
import { apply as applyRuntime } from '../team/team-runtime.js'

/**
 * 挂两个引擎，按注册顺序收工具。
 * @returns `{ tools, gateCount }`：`tools` 是原始注册对象；`gateCount` 是制度层注册数（前 6 个）。
 */
export function mountTools() {
	const tools = []
	const ctx = {
		root: {},
		logger: { info() {}, warn() {} },
		effect: (fn) => (typeof fn === 'function' ? fn() : undefined),
		on: () => {},
		get: (name) => (name === 'agents' ? { list: () => [] } : undefined),
		systemPrompt: { section: (spec) => spec, getSectionOrder: () => 100 },
		tools: { register: (spec) => tools.push(spec) },
	}
	applyGate(ctx)
	const gateCount = tools.length
	applyRuntime(ctx)
	return { tools, gateCount }
}
