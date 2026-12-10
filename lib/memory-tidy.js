/**
 * 树记忆的**只读/改树薄层**（v2 / HD-051）：只保留 `linkMemory`（改父 / 加 related / 回根）。
 *
 * v2 删掉了旧的压缩编排（S0–S5）、归档 / 恢复 / 审计 / due 判定与 tidy 配置：
 * 记忆只有 active，桶超限由 S3 的提取/评分路径**永久删除**落选条目，不再搬去 archive、不再写审计。
 * 本文件不写节点行格式、不碰记忆正文、不写面板/系统提示。
 */
import { memoryFilePath, memoryRootsOf, readMemoryFile } from './memory-store.js'
import { appendTreeEdges, readTreeFile, treePathFor, TREE_MAX_DEPTH } from './memory-tree.js'

/** 改树时间（与树行 `at` 同一格式）。 */
function edgeNowIso(now) {
	return new Date(now).toISOString()
}

/**
 * `link`：改父 / 加 related / unlink（parent='-' 回根）；append-only，改父可反向追加回退。
 * @returns 回执；参数 / 环 / 深度 / 存在性错误给可读 error，不写任何字节。
 */
export async function linkMemory(ctx, workspace, args = {}, options = {}) {
	const scope = String(args.scope ?? 'project')
	if (!['project', 'role', 'user'].includes(scope)) return { ok: false, action: 'link', error: 'scope 取值必须是 project / role / user 之一。' }
	const role = scope === 'role' ? String(args.role ?? '').trim() : ''
	if (scope === 'role' && role === '') return { ok: false, action: 'link', error: 'scope=role 时必须给 role。' }
	const ids = []
	if (Array.isArray(args.ids)) ids.push(...args.ids)
	if (typeof args.id === 'string' && args.id.trim() !== '') ids.push(args.id.trim())
	const children = [...new Set(ids.map((id) => String(id).trim()).filter((id) => id !== ''))]
	if (children.length === 0) return { ok: false, action: 'link', error: 'link 需要 id 或 ids（要改父 / 关联的子节点）。' }
	if (children.length > 100) return { ok: false, action: 'link', error: 'link 一次最多 100 条。' }
	const hasParent = args.parent !== undefined
	const related = Array.isArray(args.related) ? [...new Set(args.related.map((id) => String(id).trim()).filter((id) => id !== ''))] : []
	if (!hasParent && related.length === 0) return { ok: false, action: 'link', error: 'link 需要 parent（- 表示回根）或 related。' }
	const dryRun = args.dryRun === true
	const roots = options.roots ?? memoryRootsOf(workspace, options.dshHome === undefined ? {} : { dshHome: options.dshHome })
	const exec = options.exec
	const now = Number.isFinite(options.now) ? options.now : Date.now()
	const at = edgeNowIso(now)
	const nodePath = memoryFilePath(roots, scope, role)
	const nodeFile = await readMemoryFile(ctx, nodePath, exec)
	if (nodeFile.errors.length > 0) return { ok: false, action: 'link', error: `记忆文件有 ${nodeFile.errors.length} 行解析失败；先修复再改树。` }
	const treePath = treePathFor(roots, scope, role)
	const treeFile = await readTreeFile(ctx, treePath, exec)
	if (treeFile.warnings.length > 0) return { ok: false, action: 'link', error: `树文件有 ${treeFile.warnings.length} 行解析失败；先修复再改树。` }
	const nodes = new Map(nodeFile.entries.map((entry) => [entry.id, entry]))
	for (const id of children) if (!nodes.has(id)) return { ok: false, action: 'link', error: `记忆 ${id} 不在 ${scope} scope。` }
	let parent = undefined
	if (hasParent) {
		parent = args.parent === '-' || args.parent === null ? null : String(args.parent).trim()
		if (parent !== null && !nodes.has(parent)) return { ok: false, action: 'link', error: `父节点 ${parent} 不存在。` }
	}
	for (const id of related) if (!nodes.has(id)) return { ok: false, action: 'link', error: `related 节点 ${id} 不存在。` }
	const effective = new Map(treeFile.effectiveEdges.map((edge) => [edge.child, edge.parent]))
	const edges = []
	const planned = []
	if (parent !== undefined) {
		for (const child of children) {
			if ((effective.get(child) ?? null) === parent) continue
			edges.push({ child, parent, rel: 'part-of', at, source: 'lead' })
			planned.push({ child, parent })
		}
	}
	const relationRows = []
	for (const left of children) {
		for (const right of related) {
			if (left === right) continue
			relationRows.push({ left, right })
		}
	}
	if (dryRun) return { ok: true, action: 'link', scope, role, dryRun: true, changes: planned, related: relationRows, skipped: children.length - planned.length }
	try {
		const relations = relationRows.map((row) => ({ left: row.left, right: row.right, at, source: 'lead' }))
		const appended = await appendTreeEdges(ctx, treePath, edges, { exec, nodes, maxDepth: Number.isInteger(args.maxDepth) ? args.maxDepth : TREE_MAX_DEPTH, relations })
		return { ok: true, action: 'link', scope, role, dryRun: false, changes: planned, related: relationRows, skipped: appended.skipped, path: treePath, appended: appended.appended, appendedRelations: appended.relations }
	} catch (error) {
		return { ok: false, action: 'link', scope, role, error: error instanceof Error ? error.message : String(error) }
	}
}
