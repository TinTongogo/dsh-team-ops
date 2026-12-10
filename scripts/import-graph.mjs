/**
 * **模块导入图机检**（U-13 的「无环」判据）：扫 `lib/**` 与 `team/**`（跳过 `team/roles`），
 * 只算相对说明符之间的边，DFS 三色找环。
 *
 * 输出：`files / edges / cycles / lib→team`，有环时打印环路径并以退出码 1 结束。
 *
 * 不变量（设计 §2.3）：
 *   · `cycles = 0`（每一片验收）；
 *   · `lib→team` 文件数不增长（基线 14）—— `lib/` 反向 import 新家族模块会立刻让这条变大，
 *     那正是 U-17 的病灶，本轮不许扩散；
 *   · `files` 随拆分递增，不是不变量。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
/** 收集面：`lib/**` 与 `team/**` 里的 `.js`，跳过 `team/roles`（角色定义是 Markdown，不参与图）。 */
const SCAN_DIRS = ['lib', 'team']
const SKIP_DIRS = new Set(['roles', 'node_modules'])

function collectJs(dir, out) {
	let entries
	try {
		entries = readdirSync(dir, { withFileTypes: true })
	} catch {
		return
	}
	for (const entry of entries) {
		if (entry.name.startsWith('.')) continue
		const full = join(dir, entry.name)
		if (entry.isDirectory()) {
			if (SKIP_DIRS.has(entry.name)) continue
			collectJs(full, out)
			continue
		}
		if (entry.isFile() && entry.name.endsWith('.js')) out.push(full)
	}
}

const files = []
for (const dir of SCAN_DIRS) collectJs(join(root, dir), files)
const fileSet = new Set(files.map((file) => resolve(file)))
const edges = []
const libToTeamFiles = new Set()
/** 相对说明符：`from './x.js'` / `from '../lib/x.js'`（静态 import 与 re-export 同一条正则）。 */
const RELATIVE_SPECIFIER = /from\s+['"](\.[^'"]+)['"]/g

for (const file of files) {
	const source = readFileSync(file, 'utf8')
	let match
	while ((match = RELATIVE_SPECIFIER.exec(source)) !== null) {
		const target = resolve(dirname(file), match[1])
		if (!fileSet.has(target)) continue
		edges.push([resolve(file), target])
		if (resolve(file).startsWith(join(root, 'lib') + '/') && target.startsWith(join(root, 'team') + '/')) {
			libToTeamFiles.add(resolve(file))
		}
	}
}

const adjacency = new Map()
for (const [from, to] of edges) {
	if (!adjacency.has(from)) adjacency.set(from, [])
	adjacency.get(from).push(to)
}

/** DFS 三色：0 未访问 / 1 在栈上 / 2 已定。环 = 走到「在栈上」的节点。 */
const WHITE = 0
const GRAY = 1
const BLACK = 2
const color = new Map()
const cycles = []
const stack = []
function visit(node) {
	color.set(node, GRAY)
	stack.push(node)
	for (const next of adjacency.get(node) ?? []) {
		const state = color.get(next) ?? WHITE
		if (state === GRAY) {
			const start = stack.indexOf(next)
			cycles.push([...stack.slice(start), next].map((file) => file.slice(root.length + 1)))
			continue
		}
		if (state === WHITE) visit(next)
	}
	stack.pop()
	color.set(node, BLACK)
}
for (const file of files) {
	const full = resolve(file)
	if ((color.get(full) ?? WHITE) === WHITE) visit(full)
}

console.log(`[import-graph] files ${files.length} · edges ${edges.length} · cycles ${cycles.length} · lib→team ${libToTeamFiles.size}`)
for (const cycle of cycles) console.log('[import-graph] 环：' + cycle.join(' -> '))
process.exit(cycles.length === 0 ? 0 : 1)
