/**
 * **文档索引的统一检查入口**（U-16）：一处跑完 README 角色索引 + 工具索引 + BASELINE 最小必读块。
 *
 * 用法：
 *   node scripts/docs.mjs            # 检查（默认）；任何一块与现算不一致就非零退出
 *   node scripts/docs.mjs --write    # 一次刷新所有生成块（之后再跑检查应退 0）
 *
 * 原则：**生成物只由真源派生，检查与生成走同一对函数**（checkRoster / checkToolIndex）。
 * 这个脚本不重写名册判定、不复制工具描述 —— 它只调度。
 */
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { checkRoster, writeRoster } from '../lib/roster.js'
import { mountTools } from './mounted-tools.mjs'
import { checkToolIndex, writeToolIndex } from './tool-index.mjs'
import { checkReadingGuide, writeReadingGuide } from './reading-guide.mjs'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)

if (argv.includes('--help') || argv.includes('-h')) {
	console.log('用法：node scripts/docs.mjs [--check（默认）|--write]')
	process.exit(2)
}

const write = argv.includes('--write')

// ── 源字段先查（缺字段属"源要补"，`--write` 也不会替人写） ────────────────────
const findings = []
const rosterSource = checkRoster(packageRoot)
for (const finding of rosterSource[0]?.findings ?? []) findings.push(`[docs]（未通过） ${finding}`)
const { tools } = mountTools()
for (const finding of checkToolIndex(packageRoot, tools).findings) findings.push(`[docs]（未通过） ${finding}`)
for (const finding of checkReadingGuide(packageRoot).findings) findings.push(`[docs]（未通过） ${finding}`)

// ── 生成块：`--write` 先刷新，再统一按"刷新后的现场"检查 ─────────────────────
if (write) {
	for (const result of writeRoster(packageRoot)) {
		if (result.ok) console.log(`[docs] ${result.changed === false ? '已是最新' : '已刷新'} ${result.label}（${relative(packageRoot, result.path)}）`)
		else findings.push(`[docs]（未通过） ${result.label}：${result.reason}`)
	}
	const toolWrite = writeToolIndex(packageRoot, tools)
	if (toolWrite.ok) console.log(`[docs] ${toolWrite.changed === false ? '已是最新' : '已刷新'} README 工具索引（${relative(packageRoot, toolWrite.path)}）`)
	else findings.push(`[docs]（未通过） README 工具索引：${toolWrite.reason}`)
	const readingWrite = writeReadingGuide(packageRoot)
	if (readingWrite.ok) console.log(`[docs] ${readingWrite.changed === false ? '已是最新' : '已刷新'} BASELINE 最小必读清单（${relative(packageRoot, readingWrite.path)}）`)
	else findings.push(`[docs]（未通过） BASELINE 最小必读清单：${readingWrite.reason}`)
}

const problems = [...findings]
const rosterChecks = checkRoster(packageRoot)
const toolCheck = checkToolIndex(packageRoot, tools)
const readingCheck = checkReadingGuide(packageRoot)
for (const check of rosterChecks) {
	if (!check.ok) problems.push(`[docs]（未通过） ${check.label}（${relative(packageRoot, check.path)}）与现场枚举不一致`)
}
if (!toolCheck.ok) problems.push(`[docs]（未通过） ${toolCheck.label}（${relative(packageRoot, toolCheck.path)}）与注册面不一致`)
if (!readingCheck.ok) problems.push(`[docs]（未通过） ${readingCheck.label}（${relative(packageRoot, readingCheck.path)}）与现场派生不一致`)

if (problems.length > 0) {
	for (const line of problems) console.error(line)
	console.error('[docs] 修法：生成块漂移跑 `npm run docs:write`；源字段缺失（角色定位/何时找它、工具「边界：」句）由对应 owner 补，本工具不代写。')
	process.exit(1)
}
console.log('[docs] 角色索引 + 工具索引 + 最小必读都与现算一致。')
