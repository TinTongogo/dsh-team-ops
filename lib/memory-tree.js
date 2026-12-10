/**
 * 树状记忆的**读模型（P1）**：边账本路径、6 段 E/R 行解析、有效边、森林派生与读权限。
 *
 * 为什么单开一份：节点行格式与 `lib/memory-store.js` 一字不动（ADR-004 决策 1.1），树的全部信息
 * 只放在独立、append-only 的边账本里。于是本文件只做三件事：
 *   ① 路径与解析：`trees/<scope>.tree.md`（role 为 `trees/role-<role>.tree.md`），一行一条
 *      `类型 · child · parent · rel · at · source`；坏行逐条进 `warnings`，不静默跳过；
 *   ② 有效边：同一个 child 的 E 行以**文件里最后一次出现**为准（改父 = 追加一行，不删旧行）；
 *      R 行是 `related`，不影响父子关系，重复行去重；
 *   ③ 森林派生：parent / children / depth / orphan / cycle / orphanReason；孤儿不丢（按根处理），
 *      环在**读侧**断开并逐条告警（读路径绝不改边）。
 *
 * 本文件**不写边**：写边（`appendTreeEdge` / 环检测拒写）属于 P2，P1 只读。
 * 读失败与 absent 严格分开：文件不在返回 `kind:'absent'`，其余读取异常抛 `LedgerReadError`
 * （与记忆文件同一口径，调用方把失败转成可见 warning，不降级成"没有树"）。
 */
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { roleIdFindings } from './roster.js'
import { MEMORY_ID_RE, MEMORY_SCOPES, memoryFilePath } from './memory-store.js'
import { commitText, readTextSnapshot, transact } from './ledger-store.js'

/** 树边账本支持的 scope（与节点文件一一对应）。 */
export const TREE_SCOPES = MEMORY_SCOPES
/** E 行允许的 rel（v1）。 */
export const TREE_EDGE_RELS = ['part-of', 'folded-into']
/** R 行唯一取值（v1）。 */
export const TREE_RELATION_REL = 'related'
/** 树深上限：写边时拒超（P2）；读侧只告警，不改边。 */
export const TREE_MAX_DEPTH = 8
/** 边账本第一行格式说明（人可读、可 diff）。 */
export const TREE_HEADER = '<!-- memory-tree:v1 · 同一 child 的树边以最后一次出现为准；parent 写 - 表示根；id 必须同文件存在 -->'

const ISO_RE = /^\d{4}-\d{2}-\d{2}(?:T[0-9:.+-]+Z?)?$/
const OBJECT_ID = '-'

/** 源标记：`member:<lower-kebab>`（与 memory-store 的 `isMemorySource` 同一条规则；那边没有导出）。 */
function isLowerKebab(text) {
	if (typeof text !== 'string' || text.length === 0) return false
	for (let index = 0; index < text.length; index += 1) {
		const code = text.charCodeAt(index)
		const lower = code >= 97 && code <= 122
		const digit = code >= 48 && code <= 57
		const dash = code === 45
		if (!lower && !digit && !dash) return false
		if (index === 0 && !lower) return false
		if (index > 0 && dash && text.charCodeAt(index - 1) === 45) return false
	}
	return text.charCodeAt(text.length - 1) !== 45
}

function isMemorySource(text) {
	if (text === 'human' || text === 'lead' || text === 'auto') return true
	return typeof text === 'string' && text.startsWith('member:') && isLowerKebab(text.slice(7))
}

function isValidId(value) {
	return typeof value === 'string' && MEMORY_ID_RE.test(value)
}

function isValidIso(value) {
	return typeof value === 'string' && ISO_RE.test(value) && Number.isFinite(Date.parse(value))
}

/**
 * 边账本路径：按 scope 分文件，与节点文件一一对应。
 * @param {{project:string,user:string}} roots - `memoryRootsOf` 的回执。
 * @param {'project'|'role'|'user'} scope - 作用域。
 * @param {string} [role] - scope=role 时必填，且必须是安全角色 id。
 * @returns {string} 绝对路径。
 */
export function treePathFor(roots, scope, role) {
	if (!TREE_SCOPES.includes(scope)) throw new Error(`scope 取值必须是 ${TREE_SCOPES.join(' / ')} 之一。`)
	if (scope === 'role') {
		const findings = roleIdFindings(role)
		if (findings.length > 0) throw new Error(findings.join('；'))
		return join(roots.project, 'trees', 'role-' + role + '.tree.md')
	}
	if (scope === 'user') return join(roots.user, 'trees', 'user.tree.md')
	return join(roots.project, 'trees', 'project.tree.md')
}

/** 节点文件路径（树与节点必须同一 scope；导出给调用方核对，不重复算）。 */
export function nodePathFor(roots, scope, role) {
	return memoryFilePath(roots, scope, role)
}

/**
 * 解析一份边账本文本。
 *
 * 形状：`E · child · parent(或 -) · part-of/folded-into · at · source`、
 * `R · 左端 · 右端 · related · at · source`；`#` / `<!--` / 空行跳过。
 *
 * @param {string} text - 文件原文。
 * @returns {{edges:Array<object>, effectiveEdges:Array<object>, relations:Array<object>, warnings:Array<{line:number,reason:string}>}}
 *   `edges` 是全部合法 E 行（按出现顺序，带 `line`）；`effectiveEdges` 是同一 child 的最后一行。
 */
export function parseTreeText(text) {
	const edges = []
	const relations = []
	const warnings = []
	const seenRelations = new Set()
	const lines = String(text ?? '').split(/\r?\n/)
	for (let index = 0; index < lines.length; index += 1) {
		const lineNumber = index + 1
		let raw = lines[index].trim()
		if (raw === '' || raw.startsWith('#') || raw.startsWith('<!--')) continue
		if (raw.startsWith('- ')) raw = raw.slice(2).trim()
		const parts = raw.split(' · ')
		// 两种等价写法都收（ADR 的字段表与示例各是一种）：
		//   ① 6 段：`E · child · parent · rel · at · source`；
		//   ② 示例写法：`E child · parent · rel · at · source`（类型与 child 用空格分隔，共 5 段）。
		// 其余段数一律逐条报坏行，不猜。
		let type
		let childRaw
		let parentRaw
		let rel
		let at
		let source
		if (parts.length === 6 && (parts[0] === 'E' || parts[0] === 'R')) {
			;[type, childRaw, parentRaw, rel, at, source] = parts
		} else if (parts.length === 5) {
			const head = /^(E|R)\s+(\S+)$/.exec(parts[0])
			if (head === null) {
				warnings.push({ line: lineNumber, reason: '字段不是 6 段（类型 · child · parent · rel · at · source）或示例写法 `E <child> · parent · rel · at · source`。' })
				continue
			}
			type = head[1]
			childRaw = head[2]
			;[, parentRaw, rel, at, source] = parts
		} else {
			warnings.push({ line: lineNumber, reason: '字段不是 6 段（类型 · child · parent · rel · at · source）或示例写法 `E <child> · parent · rel · at · source`。' })
			continue
		}
		if (type !== 'E' && type !== 'R') {
			warnings.push({ line: lineNumber, reason: `类型只认 E（树边）/ R（关联），收到 ${JSON.stringify(type)}。` })
			continue
		}
		if (!isValidId(childRaw)) {
			warnings.push({ line: lineNumber, reason: `${type} 行的左端 ${JSON.stringify(childRaw)} 不是合法记忆 id（M- 加 8 位小写 hex）。` })
			continue
		}
		if (!isValidIso(at)) {
			warnings.push({ line: lineNumber, reason: `at ${JSON.stringify(at)} 不是 ISO 日期/时刻。` })
			continue
		}
		if (!isMemorySource(source)) {
			warnings.push({ line: lineNumber, reason: `source ${JSON.stringify(source)} 不是 human / lead / auto / member:<name>。` })
			continue
		}
		if (type === 'E') {
			if (!TREE_EDGE_RELS.includes(rel)) {
				warnings.push({ line: lineNumber, reason: `E 行 rel 只认 ${TREE_EDGE_RELS.join(' / ')}，收到 ${JSON.stringify(rel)}。` })
				continue
			}
			if (parentRaw !== OBJECT_ID && !isValidId(parentRaw)) {
				warnings.push({ line: lineNumber, reason: `E 行 parent ${JSON.stringify(parentRaw)} 不是合法记忆 id 或 "-"。` })
				continue
			}
			if (parentRaw === childRaw) {
				warnings.push({ line: lineNumber, reason: 'E 行 child 与 parent 相同（自环），已忽略。' })
				continue
			}
			edges.push({ type: 'E', child: childRaw, parent: parentRaw === OBJECT_ID ? null : parentRaw, rel, at, source, line: lineNumber })
			continue
		}
		if (parentRaw === OBJECT_ID || !isValidId(parentRaw)) {
			warnings.push({ line: lineNumber, reason: `R 行右端 ${JSON.stringify(parentRaw)} 不是合法记忆 id。` })
			continue
		}
		if (rel !== TREE_RELATION_REL) {
			warnings.push({ line: lineNumber, reason: `R 行 rel 只认 ${TREE_RELATION_REL}，收到 ${JSON.stringify(rel)}。` })
			continue
		}
		const key = childRaw + '\u0000' + parentRaw
		if (seenRelations.has(key)) continue
		seenRelations.add(key)
		relations.push({ type: 'R', left: childRaw, right: parentRaw, rel, at, source, line: lineNumber })
	}
	return { edges, effectiveEdges: effectiveEdgesOf(edges), relations, warnings }
}

/** 同一 child 以最后一次出现的 E 行为准（改父 = 追加一行）。 */
export function effectiveEdgesOf(edges) {
	const byChild = new Map()
	for (const edge of Array.isArray(edges) ? edges : []) byChild.set(edge.child, edge)
	return [...byChild.values()]
}

/**
 * 读边账本：absent 与读失败分开。
 * @returns `{kind:'absent'|'present', path, text, edges, effectiveEdges, relations, warnings}`
 *   `warnings` 已带 `path`，形状与 `memoryErrorRowsOf` 一致（`{path,line,reason}`）。
 */
export async function readTreeFile(ctx, absPath, exec) {
	const snapshot = await readTextSnapshot(ctx, absPath, exec)
	if (snapshot.kind === 'absent') {
		return { kind: 'absent', path: absPath, text: '', edges: [], effectiveEdges: [], relations: [], warnings: [] }
	}
	const parsed = parseTreeText(snapshot.text)
	return {
		kind: 'present',
		path: absPath,
		text: snapshot.text,
		edges: parsed.edges,
		effectiveEdges: parsed.effectiveEdges,
		relations: parsed.relations,
		warnings: parsed.warnings.map((warning) => ({ path: absPath, line: warning.line, reason: warning.reason })),
	}
}

/**
 * 从节点行 + 有效 E 边派生森林（纯函数，不读盘、不写盘）。
 *
 * 规则（ADR-004 决策 1.3 / 1.5）：
 *   · 每个 scope 是一片森林，`parent=null` 的是根；允许多个根，不造虚拟根；
 *   · 同一 child 最多一个父；`related` 不参与父子；
 *   · 父 id 不存在 ⇒ 该节点按根处理，`orphan:true` + `orphanReason`（不丢）；
 *   · 环在读侧断开（`cycle:true`，按根处理），并逐条告警；读路径绝不改边；
 *   · depth 从根向下 0 起算；超过 `TREE_MAX_DEPTH` 只告警，不拒读。
 *
 * @param {Array<object>} entries - 同一节点文件解析出的条目（文件顺序）。
 * @param {Array<object>} edges - `effectiveEdges`（parseTreeText / readTreeFile）。
 * @param {{path?:string}} [options] - 告警里带的文件路径。
 * @returns {{byId:Map<string,object>, order:Array<object>, roots:string[], warnings:Array<object>, stats:object}}
 */
export function forestOf(entries, edges, options = {}) {
	const path = typeof options.path === 'string' ? options.path : ''
	const byId = new Map()
	const order = []
	const warnings = []
	for (const entry of Array.isArray(entries) ? entries : []) {
		if (entry === null || typeof entry !== 'object') continue
		const id = typeof entry.id === 'string' ? entry.id : ''
		if (id === '') continue
		if (byId.has(id)) {
			warnings.push({ code: 'duplicateId', path, line: null, id, reason: `节点 id ${id} 重复出现，按首次出现处理。` })
			continue
		}
		const view = {
			...entry,
			parent: null,
			children: [],
			activeChildren: 0,
			depth: 0,
			orphan: false,
			orphanReason: '',
			cycle: false,
			truncated: false,
			related: [],
		}
		byId.set(id, view)
		order.push(view)
	}
	// ① 先挂有效父边：父缺失 / 已退役 ⇒ 孤儿按根；自环（解析已挡）与父为自身再兜一次。
	for (const edge of Array.isArray(edges) ? edges : []) {
		if (edge === null || typeof edge !== 'object') continue
		const child = byId.get(edge.child)
		if (child === undefined) {
			warnings.push({ code: 'danglingEdge', path, line: Number.isInteger(edge.line) ? edge.line : null, child: edge.child, parent: edge.parent, reason: `树边 child ${String(edge.child)} 不在节点文件里（已忽略）。` })
			continue
		}
		if (edge.parent === null) continue
		const parent = byId.get(edge.parent)
		if (parent === undefined) {
			child.orphan = true
			child.orphanReason = `父节点 ${edge.parent} 不存在`
			warnings.push({ code: 'danglingEdge', path, line: Number.isInteger(edge.line) ? edge.line : null, child: child.id, parent: edge.parent, reason: `树边 parent ${edge.parent} 不在节点文件里：${child.id} 按根处理。` })
			continue
		}
		child.parent = edge.parent
	}
	// ② 环检测：沿 parent 向上走；命中当前路径 ⇒ 整段环按根处理并断开。
	for (const start of order) {
		const trail = []
		const indexOf = new Map()
		let cursor = start
		while (cursor !== undefined && cursor.parent !== null) {
			if (indexOf.has(cursor.id)) {
				const from = indexOf.get(cursor.id)
				const cycleNodes = trail.slice(from).map((item) => item.id)
				const chain = cycleNodes.concat(cursor.id)
				for (const node of trail.slice(from)) {
					node.cycle = true
					node.orphan = true
					node.parent = null
					node.orphanReason = `环：${chain.join(' → ')}`
				}
				warnings.push({ code: 'E-CYCLE', path, line: null, id: cycleNodes[0] ?? cursor.id, chain, reason: `检测到树环（${chain.join(' → ')}）：读侧已断开、按根处理；写边时应在 P2 拒绝。` })
				break
			}
			indexOf.set(cursor.id, trail.length)
			trail.push(cursor)
			cursor = cursor.parent === null ? undefined : byId.get(cursor.parent)
		}
	}
	// ③ children 反查（父只从**有效且未断**的边来）+ 活跃子计数。
	for (const node of order) {
		if (node.parent === null) continue
		const parentId = node.parent
		const parent = byId.get(parentId)
		if (parent === undefined) {
			// ① 已保证父存在且 active；这一支只防未来改动把「有效父」放宽后留下悬空指针。
			node.parent = null
			node.orphan = true
			node.orphanReason = `父节点 ${parentId} 不存在`
			continue
		}
		parent.children.push(node.id)
		parent.activeChildren += 1
	}
	// ④ related（R 行）：只挂在已存在的节点上；不影响父子。
	for (const relation of Array.isArray(options.relations) ? options.relations : []) {
		const left = byId.get(relation.left)
		const right = byId.get(relation.right)
		if (left === undefined || right === undefined) {
			const missing = left === undefined ? relation.left : relation.right
			warnings.push({ code: 'R-dangling', path, line: Number.isInteger(relation.line) ? relation.line : null, id: relation.left, missing, reason: `R 行端点 ${missing} 不在节点文件里（已忽略）。` })
		}
		if (left !== undefined && !left.related.includes(relation.right)) left.related.push(relation.right)
		if (right !== undefined && !right.related.includes(relation.left)) right.related.push(relation.left)
	}
	// ⑤ depth：从根（parent=null）向下 BFS，0 起算。
	//    **读侧深度上限**：手改的树文件可能写出超过 TREE_MAX_DEPTH 的链；遍历到上限就截断子树，
	//    被截的 child 按根处理（不丢节点），并逐条告警 —— 读路径绝不改边，也不依赖写边校验。
	const roots = order.filter((node) => node.parent === null).map((node) => node.id)
	let maxDepth = 0
	const queue = roots.map((id) => ({ id, depth: 0 }))
	while (queue.length > 0) {
		const { id, depth } = queue.shift()
		const node = byId.get(id)
		if (node === undefined) continue
		node.depth = depth
		if (depth > maxDepth) maxDepth = depth
		if (depth >= TREE_MAX_DEPTH && node.children.length > 0) {
			const cut = node.children.slice()
			node.children = []
			node.activeChildren = 0
			for (const childId of cut) {
				const child = byId.get(childId)
				if (child === undefined) continue
				child.parent = null
				child.orphan = true
				child.truncated = true
				child.orphanReason = `深度超过 TREE_MAX_DEPTH=${TREE_MAX_DEPTH}（读侧截断，按根处理）`
				roots.push(childId)
				queue.push({ id: childId, depth: 0 })
			}
			warnings.push({ code: 'E-DEPTH', path, line: null, id: node.id, depth, reason: `节点 ${node.id} 在深度 ${depth} 处触顶 TREE_MAX_DEPTH=${TREE_MAX_DEPTH}：读侧已截断子树并逐个按根处理（未改边）。` })
			continue
		}
		for (const childId of node.children) queue.push({ id: childId, depth: depth + 1 })
	}
	// v2：节点只有 active 一种，没有第二档状态。
	const stats = {
		roots: roots.length,
		active: order.length,
		maxDepth,
		orphans: order.filter((node) => node.orphan === true).length,
	}
	return { byId, order, roots, warnings, stats }
}

/**
 * 读 tree/inject 的读权限归一到「可读 scope 列表」（与 `recall` 完全同一套判定）。
 *
 * 默认（`auto`）：成员 = 项目 + 本角色；协调者 = 项目（与 recall 的默认读范围一致）。
 * `all`：该 agent 的全部可读 scope（成员 = 项目 + 本角色；协调者 = 项目 + 用户级 + 指定角色）。
 *
 * @param {{scope?:string,isLead:boolean,own?:string,requested?:string,leadReason?:string}} input
 * @returns {{ok:true, scopes:Array<{scope:string,role:string}>} | {ok:false,error:string}}
 */
export function resolveTreeScope(input = {}) {
	const requestedScope = input.scope === undefined || input.scope === null || input.scope === '' ? 'auto' : String(input.scope)
	if (!['auto', 'project', 'role', 'user', 'all'].includes(requestedScope)) {
		return { ok: false, error: 'scope 取值必须是 auto / project / role / user / all 之一。' }
	}
	const isLead = input.isLead === true
	const own = typeof input.own === 'string' ? input.own : ''
	const requested = typeof input.requested === 'string' ? input.requested.trim() : ''
	const leadReason = typeof input.leadReason === 'string' ? input.leadReason : ''
	if (!isLead && requested !== '' && requested !== own) {
		return { ok: false, error: `成员只能读自己的角色记忆（${own}），不能读 ${requested}。` }
	}
	if (!isLead && (requestedScope === 'user' || requestedScope === 'all' && requested !== '' && requested !== own)) {
		return { ok: false, error: leadReason || '成员不能读用户级记忆。' }
	}
	if (requestedScope === 'user' && !isLead) return { ok: false, error: leadReason || '成员不能读用户级记忆。' }
	const selected = []
	const push = (scope, role = '') => {
		if (!selected.some((item) => item.scope === scope && item.role === role)) selected.push({ scope, role })
	}
	const roleFor = isLead ? requested : own
	if (requestedScope === 'role') {
		if (roleFor === '') {
			return { ok: false, error: isLead ? 'scope=role 时必须给 role。' : '成员名读不出角色：先按 <角色>-<序号> 命名，或回给协调者代记。' }
		}
		const findings = roleIdFindings(roleFor)
		if (findings.length > 0) return { ok: false, error: findings.join('；') }
		push('role', roleFor)
		return { ok: true, scopes: selected }
	}
	if (requestedScope === 'project') {
		push('project')
		return { ok: true, scopes: selected }
	}
	if (requestedScope === 'user') {
		if (!isLead) return { ok: false, error: leadReason || '成员不能读用户级记忆。' }
		push('user')
		return { ok: true, scopes: selected }
	}
	// auto / all：项目永远可读；成员再加本角色，协调者加指定角色（若有）。
	push('project')
	if (!isLead && own === '') {
		return { ok: false, error: '成员名读不出角色：先按 <角色>-<序号> 命名，或回给协调者代记。' }
	}
	if (roleFor !== '') {
		const findings = roleIdFindings(roleFor)
		if (findings.length > 0) return { ok: false, error: findings.join('；') }
		push('role', roleFor)
	}
	if (requestedScope === 'all' && isLead) push('user')
	return { ok: true, scopes: selected }
}

/**
 * 一条 E 行 / R 行的规范化文本（写边用；与 `parseTreeText` 的 6 段写法一致）。
 * @param {{child:string,parent:string|null,rel:string,at:string,source:string}} edge
 */
export function treeEdgeLineOf(edge) {
	return ['- E', edge.child, edge.parent === null ? '-' : edge.parent, edge.rel, edge.at, edge.source].join(' · ')
}

/** 一条 R 行的规范化文本。 */
export function treeRelationLineOf(relation) {
	return ['- R', relation.left, relation.right, TREE_RELATION_REL, relation.at, relation.source].join(' · ')
}

/**
 * **写边（P2）**：append-only、同一文件串行、递交前 CAS。写前在事务内读**当前有效边**，判定：
 *   · child / parent 形状合法、child ≠ parent（自环拒）；
 *   · `options.nodes`（Map id→节点行）给了就核存在性与父的 active（`E-NO-PARENT`）；
 *   · 新父与当前有效父相同 ⇒ 幂等成功、不追加（`skipped`）；
 *   · 从新父向上走有效父边，遇 child ⇒ `E-CYCLE`；超 `maxDepth` ⇒ `E-DEPTH`。
 * 任一校验失败 ⇒ 整批拒、**零写入**（先把所有边算完再 commit）。
 *
 * @param {object} ctx - 宿主 ctx。
 * @param {string} absPath - 边账本路径（`treePathFor`）。
 * @param {Array<{child:string,parent:string|null,rel:string,at:string,source:string}>} edges - 要追加的边。
 * `options.relations` 给 R 行（`{left,right,at,source}`），与 E 行**同一事务**提交（父边 + related 不会半批落盘）。
 * @param {{exec?:object,nodes?:Map<string,object>,maxDepth?:number,relations?:Array<object>}} [options]
 * @returns {Promise<{ok:true,path:string,appended:number,skipped:number,relations:number}>}
 */
export async function appendTreeEdges(ctx, absPath, edges, options = {}) {
	const wanted = Array.isArray(edges) ? edges : []
	const wantedRelations = Array.isArray(options.relations) ? options.relations : []
	if (wanted.length === 0 && wantedRelations.length === 0) return { ok: true, path: absPath, appended: 0, skipped: 0, relations: 0 }
	const maxDepth = Number.isInteger(options.maxDepth) ? options.maxDepth : TREE_MAX_DEPTH
	const nodes = options.nodes instanceof Map ? options.nodes : null
	await mkdir(dirname(absPath), { recursive: true })
	return transact(ctx, absPath, options.exec, async () => {
		const current = await readTreeFile(ctx, absPath, options.exec)
		if (current.warnings.length > 0) throw new Error(`树文件有 ${current.warnings.length} 行解析失败（${absPath}）；先修复再写边，本次未改动。`)
		const snapshot = current.kind === 'absent' ? { kind: 'absent', path: absPath } : { kind: 'present', path: absPath, text: current.text }
		const parents = new Map()
		for (const edge of current.effectiveEdges) parents.set(edge.child, edge.parent)
		const lines = []
		let skipped = 0
		for (const edge of wanted) {
			if (!isValidId(edge?.child) || (edge.parent !== null && !isValidId(edge.parent))) throw new Error('边参数不合法：child / parent 必须是记忆 id 或 parent=null。')
			if (!TREE_EDGE_RELS.includes(edge.rel)) throw new Error(`E 行 rel 只认 ${TREE_EDGE_RELS.join(' / ')}。`)
			if (!isValidIso(edge.at) || !isMemorySource(edge.source)) throw new Error('边参数不合法：at 必须是 ISO，source 必须是 human / lead / auto / member:<name>。')
			if (edge.child === edge.parent) throw new Error(`E-CYCLE：${edge.child} 不能挂在自己下面。`)
			if (nodes !== null) {
				if (!nodes.has(edge.child)) throw new Error(`E-NO-CHILD：节点 ${edge.child} 不在当前 scope。`)
				if (edge.parent !== null) {
					const parent = nodes.get(edge.parent)
					if (parent === undefined) throw new Error(`E-NO-PARENT：父节点 ${edge.parent} 不存在。`)
				}
			}
			if (parents.has(edge.child) && parents.get(edge.child) === edge.parent) {
				skipped += 1
				continue
			}
			// 环 / 深度：从新父向上走；新父是自己 ⇒ 上面已拒；父链里遇 child ⇒ 环。
			let cursor = edge.parent
			let depth = 0
			while (cursor !== null && cursor !== undefined) {
				if (cursor === edge.child) throw new Error(`E-CYCLE：新父 ${edge.parent} 的父链回到 ${edge.child}。`)
				depth += 1
				if (depth > maxDepth) throw new Error(`E-DEPTH：挂到 ${edge.parent} 下会超过 ${maxDepth} 层上限。`)
				cursor = parents.get(cursor) ?? null
			}
			parents.set(edge.child, edge.parent)
			lines.push(treeEdgeLineOf(edge))
		}
		// R 行：去重（同一对端点只留一次）、同事务追加；at/source 原样保留。
		const knownRelations = new Set(current.relations.flatMap((relation) => [relation.left + ':' + relation.right, relation.right + ':' + relation.left]))
		let relationCount = 0
		for (const relation of wantedRelations) {
			if (!isValidId(relation?.left) || !isValidId(relation?.right) || relation.left === relation.right) throw new Error('R 行参数不合法：left / right 必须是不同的记忆 id。')
			if (!isValidIso(relation.at) || !isMemorySource(relation.source)) throw new Error('R 行参数不合法：at 必须是 ISO，source 必须是 human / lead / auto / member:<name>。')
			const key = relation.left + ':' + relation.right
			const reverse = relation.right + ':' + relation.left
			if (knownRelations.has(key) || knownRelations.has(reverse)) { skipped += 1; continue }
			knownRelations.add(key)
			lines.push(treeRelationLineOf({ left: relation.left, right: relation.right, at: relation.at, source: relation.source }))
			relationCount += 1
		}
		if (lines.length === 0) return { ok: true, path: absPath, appended: 0, skipped, relations: 0 }
		const header = current.kind === 'absent' ? `# 记忆树\n${TREE_HEADER}\n\n` : ''
		const base = current.kind === 'absent' ? '' : current.text.replace(/\s*$/, '') + '\n'
		await commitText(ctx, absPath, snapshot, base + header + lines.join('\n') + '\n', options.exec)
		return { ok: true, path: absPath, appended: lines.length - relationCount, skipped, relations: relationCount }
	})
}

/** 渲染用的 scope 标签：`project` / `role:<id>` / `user`。 */
export function scopeLabelOf(scope, role) {
	return scope === 'role' ? 'role:' + String(role ?? '') : scope
}
