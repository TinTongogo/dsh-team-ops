/**
 * **注册面快照机检**（U-13 的「不变项」判据）：在假 ctx 上挂两个引擎，把 13 个工具按
 * `index / engine / name / description / parameters / outputSchema / render` 收成一份快照，
 * 打印它的 sha256。拆分只会搬代码位置，**快照必须逐字节不变**（含顺序与 schema 键序）。
 *
 * 用法：
 *   node scripts/tool-surface.mjs --sha256        # 只打印哈希（拆分每片后与基线比）
 *   node scripts/tool-surface.mjs --json          # 整份快照（存成基线文件）
 *   node scripts/tool-surface.mjs --diff <file>   # 与基线逐工具比，打印第一处差异
 *
 * 说明：快照的字段与顺序是**判据本身**（设计 §5.1）。改这个脚本的字段/顺序 = 改判据。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { mountTools } from './mounted-tools.mjs'

/** 挂载与 U-16 工具索引共用 `scripts/mounted-tools.mjs`（同一份假 ctx 与挂载顺序）。 */
function snapshotOf() {
	const { tools, gateCount } = mountTools()
	return {
		gateCount,
		snapshot: tools.map((tool, index) => ({
			index,
			engine: index < gateCount ? 'gate' : 'runtime',
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
			outputSchema: tool.output?.schema,
			render: typeof tool.output?.render,
		})),
	}
}

const sha256Of = (snapshot) => createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')

const [mode = '--sha256', target] = process.argv.slice(2)
const { gateCount, snapshot } = snapshotOf()

if (mode === '--json') {
	console.log(JSON.stringify(snapshot, null, '\t'))
} else if (mode === '--diff') {
	if (target === undefined) {
		console.error('[tool-surface] --diff 需要基线文件路径：node scripts/tool-surface.mjs --diff /tmp/u13-baseline.json')
		process.exit(2)
	}
	const baseline = JSON.parse(readFileSync(target, 'utf8'))
	const differences = []
	const length = Math.max(baseline.length, snapshot.length)
	for (let index = 0; index < length; index += 1) {
		const before = baseline[index]
		const after = snapshot[index]
		if (before === undefined || after === undefined) {
			differences.push(`tool #${index}：${before === undefined ? '基线里没有' : '当前快照里没有'}`)
			break
		}
		for (const field of ['index', 'engine', 'name', 'description', 'parameters', 'outputSchema', 'render']) {
			const a = JSON.stringify(before[field])
			const b = JSON.stringify(after[field])
			if (a !== b) {
				differences.push(`tool #${index}（${after.name ?? before.name}）字段 ${field} 变了：\n  基线：${String(a).slice(0, 300)}\n  当前：${String(b).slice(0, 300)}`)
			}
		}
		if (differences.length > 0) break
	}
	if (differences.length === 0) {
		console.log(`[tool-surface] 与基线一致：13 工具快照 sha256 ${sha256Of(snapshot)}`)
	} else {
		console.error('[tool-surface] 快照与基线不一致：')
		for (const line of differences) console.error('  ' + line)
		process.exit(1)
	}
} else if (mode === '--sha256') {
	console.log(sha256Of(snapshot))
} else {
	console.error(`[tool-surface] 不认识的参数 ${JSON.stringify(mode)}：只认 --sha256 / --json / --diff <file>。`)
	process.exit(2)
}

// 供调试时一眼核对（不打进 stdout，避免污染 --json 的重定向）。
if (mode !== '--json' && process.env.TOOL_SURFACE_VERBOSE === '1') {
	console.error(`[tool-surface] tools ${snapshot.length}（gate ${gateCount} / runtime ${snapshot.length - gateCount}）`)
}
