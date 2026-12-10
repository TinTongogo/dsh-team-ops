/**
 * **轻量变异脚本**（U-21）：就地改一处 → 跑指定测试 → 期望测试失败 → **finally 还原** → 校验 sha256。
 *
 * 为什么要有它：变异证明以前靠人手 cp / sed / 还原，现场出现过"变异没还原干净、下一次连跑读到脏树"
 * 的假红（见 `team/rules/交付与复核.md`）。这个脚本把「快照 → 替换 → 跑测试 → 还原 → 校验」做成
 * 一条命令，**不依赖 git**（纯内存快照 + finally），因此在没有 `.git` 的临时目录也能用。
 *
 * 用法：
 *   node scripts/mutate.mjs --file lib/x.js --find "<原文>" --replace "<变异>" --test tests/x.test.mjs [--timeout 120000]
 *
 * 安全边界：
 *   · `--file` 只接受**当前工作区（process.cwd()）之内**的路径；
 *   · `--find` 必须**恰好命中 1 次**（0 次 / 多次都拒，先不写任何字节）；
 *   · 无论测试结果如何，**finally 都会还原原文件**；还原后再算 sha256 与原值比对；
 *   · SIGINT / SIGTERM 也还原（不让中断把变异留在树里）。
 *
 * 退出码：
 *   · 0 = 变异被测试咬住（测试失败）且还原校验一致；
 *   · 1 = 测试仍然绿（未被咬住），已还原；
 *   · 2 = 拒绝执行 / 还原失败 / 测试执行失败或超时（协议或环境问题），已尽力还原；
 *   · 64 = 用法错误。
 */
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const USAGE =
	'用法：node scripts/mutate.mjs --file <工作区内文件> --find <原文> --replace <变异> --test <测试文件> [--timeout <毫秒>]'
const DEFAULT_TIMEOUT_MS = 120_000
const KNOWN_FLAGS = new Set(['--file', '--find', '--replace', '--test', '--timeout'])

/** 用法错误：打印用法并与退出码 64 结束（与 CLI 惯例一致）。 */
function usageError(message) {
	console.error(`[mutate] ${message}`)
	console.error(USAGE)
	process.exitCode = 64
	process.exit(64)
}

/** 解析 `--key value` 形式；未知参数、缺值都算用法错误。 */
function parseArgs(argv) {
	const options = {}
	for (let index = 0; index < argv.length; index += 1) {
		const flag = argv[index]
		if (!KNOWN_FLAGS.has(flag)) usageError(`不认识的参数：${flag}`)
		if (index + 1 >= argv.length) usageError(`${flag} 后面缺少值`)
		options[flag.slice(2)] = argv[index + 1]
		index += 1
	}
	if (options.file === undefined || options.file === '') usageError('缺 --file')
	if (options.find === undefined || options.find === '') usageError('缺 --find（且不能是空串）')
	if (options.replace === undefined) usageError('缺 --replace（允许空串，用来删除命中文本）')
	if (options.test === undefined || options.test === '') usageError('缺 --test')
	const timeout = options.timeout === undefined ? DEFAULT_TIMEOUT_MS : Number(options.timeout)
	if (!Number.isFinite(timeout) || timeout <= 0) usageError(`--timeout 必须是正数毫秒，收到 ${JSON.stringify(options.timeout)}`)
	return { file: options.file, find: options.find, replace: options.replace, test: options.test, timeout }
}

/**
 * 工作区内的文件（**按真实路径**校验：字面在内、软链指到外面也要拒）。
 *
 * 两道：① 字面路径必须在工作区内；② `realpath` 之后仍在工作区的真实路径之内。
 * 文件必须存在（`realpath` 拿不到就是不存在 / 读不到），拒时返回 `null`。
 */
function insideWorkspace(workspace, requested) {
	const lexical = resolve(workspace, requested)
	const relLexical = relative(workspace, lexical)
	if (relLexical === '' || relLexical.startsWith('..') || isAbsolute(relLexical)) return null
	let real
	try {
		real = realpathSync(lexical)
	} catch {
		return null
	}
	let workspaceReal
	try {
		workspaceReal = realpathSync(workspace)
	} catch {
		return null
	}
	const relReal = relative(workspaceReal, real)
	if (relReal === '' || relReal.startsWith('..') || isAbsolute(relReal)) return null
	return real
}

/** 命中次数（非重叠；0 与多次都拒）。 */
function countOccurrences(text, needle) {
	let count = 0
	let index = text.indexOf(needle)
	while (index !== -1) {
		count += 1
		index = text.indexOf(needle, index + needle.length)
	}
	return count
}

const sha256Of = (buffer) => createHash('sha256').update(buffer).digest('hex')

const args = parseArgs(process.argv.slice(2))
const workspace = process.cwd()
const file = insideWorkspace(workspace, args.file)
if (file === null) {
	console.error(`[mutate] 只接受当前工作区内的文件：${args.file} 不在 ${workspace} 之内（或不存在 / 真实路径越界，例如软链指到外面；未写任何字节）`)
	process.exit(2)
}
// `--test` 先校验存在且是文件：不存在 / 语法坏时不许把"测试没跑完"当成"咬住"。
const testFile = resolve(workspace, args.test)
try {
	if (!statSync(testFile).isFile()) throw new Error('不是常规文件')
} catch {
	console.error(`[mutate] --test 必须指向一个**存在的文件**：${testFile}（未写任何字节）`)
	process.exit(2)
}

let original
try {
	original = readFileSync(file)
} catch (error) {
	console.error(`[mutate] 读不到 --file：${file}（${error instanceof Error ? error.message : String(error)}）`)
	process.exit(2)
}
const originalSha = sha256Of(original)
const originalText = original.toString('utf8')
const hits = countOccurrences(originalText, args.find)
if (hits !== 1) {
	console.error(`[mutate] --find 必须恰好命中 1 次，实际命中 ${hits} 次：${file}（未写任何字节）`)
	process.exit(2)
}

const index = originalText.indexOf(args.find)
const mutatedText = originalText.slice(0, index) + args.replace + originalText.slice(index + args.find.length)

/** 还原是幂等的：finally、异常、信号都走这里；返回是否校验一致。 */
let restored = false
function restore() {
	if (restored) return true
	restored = true
	try {
		writeFileSync(file, original)
	} catch (error) {
		console.error(`[mutate]（还原失败） 写不回 ${file}：${error instanceof Error ? error.message : String(error)}；请人工恢复，原 sha256 ${originalSha}`)
		return false
	}
	const nowSha = sha256Of(readFileSync(file))
	if (nowSha !== originalSha) {
		console.error(`[mutate]（还原失败） sha256 不一致：期望 ${originalSha}，实际 ${nowSha}；请人工恢复 ${file}`)
		return false
	}
	return true
}

let interrupted = false
/**
 * 信号处理只做"尽力而为"：`spawnSync` 会**阻塞事件循环**，子进程运行期间的信号通常无法在这里及时执行；
 * 真正的还原保证是上面的 `finally` 与还原后的 sha256 校验。这里只在拿到执行机会时先还原。
 */
const onSignal = (signal) => {
	interrupted = true
	restore()
	console.error(`[mutate] 收到 ${signal}，已尽力还原 ${file}（sha256 ${originalSha}）`)
	process.exit(signal === 'SIGINT' ? 130 : 143)
}
process.once('SIGINT', () => onSignal('SIGINT'))
process.once('SIGTERM', () => onSignal('SIGTERM'))

let outcome = 2
try {
	writeFileSync(file, mutatedText)
	// **不继承调用方的测试上下文**：脚本自己也可能从 `node --test` 里被拉起，
	// 若子进程继承 `NODE_TEST_CONTEXT`，`node --test` 会提示"递归调用"并跳过测试（exit 0），
	// 于是变异永远"没咬住"。这里显式摘掉它，让子测试是独立的一次运行。
	const childEnv = { ...process.env }
	delete childEnv.NODE_TEST_CONTEXT
	const result = spawnSync(process.execPath, ['--test', testFile], {
		cwd: workspace,
		timeout: args.timeout,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		env: childEnv,
	})
	if (interrupted) {
		// 信号处理已 exit；这里只是防御。
		outcome = 2
	} else if (result.error !== undefined) {
		const code = typeof result.error.code === 'string' ? result.error.code : ''
		console.error(`[mutate] 测试没能跑完：${code === 'ETIMEDOUT' ? `超时（>${args.timeout}ms）` : result.error.message}`)
		outcome = 2
	} else {
		// **不能只看 exit code**：测试文件不存在 / 语法坏时 node --test 也可能 exit 1。
		// 咬住必须同时满足：统计里有 `tests ≥ 1`、`fail ≥ 1`，且输出里没有加载期错误。
		const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
		const tests = /^ℹ tests (\d+)$/m.exec(output)
		const fails = /^ℹ fail (\d+)$/m.exec(output)
		const loadError = /(^|\n)(SyntaxError|Could not find[^\n]*)/.test(output)
		if (loadError || tests === null || fails === null || Number(tests[1]) < 1) {
			const reason = loadError
				? '测试文件加载失败（SyntaxError / Could not find）'
				: tests === null || fails === null
					? '输出里解析不到 `ℹ tests` / `ℹ fail` 统计'
					: `统计是 tests 0（没有任何断言跑过）`
			console.error(`[mutate] 测试没跑完，不算变异咬住：${reason}（${testFile}，退出码 ${result.status}）`)
			const tail = output.trim().split('\n').slice(-20).join('\n')
			if (tail !== '') console.error(tail)
			outcome = 2
		} else if (Number(fails[1]) >= 1) {
			console.log(`[mutate] 变异被测试咬住：${testFile}（tests ${tests[1]} / fail ${fails[1]}，退出码 ${result.status}）`)
			outcome = 0
		} else {
			console.error(`[mutate] 变异未被测试咬住：${testFile}（tests ${tests[1]} / fail 0；变异没被断言发现）`)
			outcome = 1
		}
	}
} catch (error) {
	console.error(`[mutate] 执行失败：${error instanceof Error ? error.message : String(error)}`)
	outcome = 2
} finally {
	const ok = restore()
	if (!ok) process.exit(2)
}
console.log(`[mutate] 已还原 ${file}（sha256 ${sha256Of(readFileSync(file))}）`)
process.exit(outcome)
