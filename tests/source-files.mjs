/**
 * **测试专用**的源码收集器（不是生产代码）：给"按源码文本下判据"的用例一份**同一份**文件清单。
 *
 * 为什么要有它：U-13 把两个入口拆成 `team/gate/`、`team/runtime/` 之后，测试里原来平铺
 * `readdirSync('team')` / `readdirSync('lib')` 的扫描点全部**漏掉子目录** —— absence 断言不会假红，
 * 但守卫悄悄变弱（子目录里新写一份 `id` 判定 / 遗留账本写盘 / 坏条款指针，扫不到）。
 * 收进一处递归收集，新族模块自动进语料，不用逐个扫描点记得改。
 *
 * 口径（四处扫描点共用，越界一次就全错）：
 * - 只收 `.js`（Markdown 语料另有枚举）；
 * - 跳过 `node_modules` 与一切点开头的目录 / 文件（`.git`、`.ops`、Finder 的 `.DS_Store`）；
 * - 跳过 `team/roles/**`（角色定义是 `ROLE.md`，不是源码；这里没有 `.js` 也不该混进来）；
 * - 目录从 `team/`、`lib/` 起递归 —— 产品的源码面就在这里，`scripts/` 不在判据范围内。
 */
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

/** 递归的根：按**相对仓库根**的 posix 路径拼，不随平台变。 */
const ROOTS = ['team', 'lib']
const SKIP_DIR_NAMES = new Set(['node_modules'])
const SKIP_PREFIXES = ['team/roles']

/**
 * 递归收集源码 `.js`。
 * @param root - 仓库根（绝对路径或 `process.cwd()`）。
 * @returns 相对 `root` 的 posix 路径，已排序（断言里逐字比较，顺序必须稳定）。
 */
export function sourceFilesOf(root) {
	const found = []
	for (const dir of ROOTS) walk(root, dir, found)
	return found.sort()
}

function walk(root, relative, found) {
	for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
		if (entry.name.startsWith('.')) continue
		const path = relative === '' ? entry.name : relative + '/' + entry.name
		if (entry.isDirectory()) {
			if (SKIP_DIR_NAMES.has(entry.name)) continue
			if (SKIP_PREFIXES.some((prefix) => path === prefix || path.startsWith(prefix + '/'))) continue
			walk(root, path, found)
			continue
		}
		if (entry.isFile() && entry.name.endsWith('.js')) found.push(path)
	}
}
