/**
 * **路径安全的唯一真相源**：写落点越界判定里「按真实路径判」的那一道。
 *
 * 为什么单独一个文件：同一类越界判定原先在 `lib/roster.js` 与 `lib/skill-write.js`
 * 各写一份（`realPathOfExisting` 逐字两份、`realInsideFindings` 近似两套）——
 * 安全修复漏一处就留一个洞。判定与文案都收在这里，调用方只给信任根与根的中文说法。
 *
 * 只依赖 `node:path` / `node:fs`（不反向依赖任何业务模块）。
 */

import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

/**
 * 路径**已存在的那一段**的真实路径（不存在的尾部原样拼回去）。
 *
 * 为什么不能直接 `realpathSync(resolve(path))`：写落点通常还不存在（新建目录 / 文件），
 * 整条 realpath 会抛 ENOENT；这里退化到最近一个存在的祖先，再把缺失的尾部拼回去。
 * @param path - 任意路径（可以还不存在）。
 * @returns 真实路径；整条路径都不存在（连根也解析不了）时退回 `resolve(path)`。
 */
export function realPathOfExisting(path) {
	let current = resolve(path)
	const rest = []
	for (;;) {
		try {
			return join(realpathSync(current), ...rest.reverse())
		} catch {
			const parent = dirname(current)
			if (parent === current) return resolve(path)
			rest.push(basename(current))
			current = parent
		}
	}
}

/**
 * **按真实路径**判定 `target` 是否仍在信任根 `root` 之内。
 *
 * 为什么必须再判一次：字符串比对挡得住 `../`，挡不住**符号链接** —— 根里某一级是指向
 * 别处的链接时，写会落到根外去。口径是：**写落点以真实路径为准，不许越出信任根**；
 * 根内部自己指来指去（真实路径仍在根内）照旧放行。
 * @param root - 信任根。
 * @param target - 本次要写的路径（可以还不存在）。
 * @param options - `{ rootLabel, mentionReal }`：
 *   · `rootLabel` —— 拒绝理由里的根叫什么（角色根 / 本工作区 / 用户级技能根所在目录 …）；
 *   · `mentionReal` —— 理由里是否点名 `target` 的真实路径（技能侧要，角色侧不要）。
 * @returns `null` 放行；否则一句可读的拒绝理由。
 */
export function realInsideFindings(root, target, { rootLabel = '角色根', mentionReal = false } = {}) {
	const trusted = realPathOfExisting(root)
	const real = realPathOfExisting(target)
	const rel = relative(trusted, real)
	if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return null
	const realPart = mentionReal ? `是 ${real}，` : ''
	return `写落点越界：${target} 的真实路径${realPart}不在${rootLabel}（${trusted}）之内 —— 中间某一级是不是符号链接指到了外面？`
}
