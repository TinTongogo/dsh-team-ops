#!/usr/bin/env node
/**
 * **一条命令回答「这套插件在这台机器上到底能不能用」**：版本 / 装载半边 / 宿主能力矩阵缺失 /
 * 状态文件可读性 / 修法；`--release` 再给发布检查；`--repair` 对坏状态文件给显式修复动作
 * （**默认 dry-run**；`--write` 才动盘，且先把原文件改名为 `.broken-<时间戳>` 保留原字节）。
 *
 * 为什么要有它：升级宿主（0.2.2 把成员面从 `TeamService` 搬到 `subagents`）、少装一个可选服务、
 * 或者某份状态文件被手改坏，症状都只有运行时一句「读不到」；排障靠人猜服务名与文件位置。
 *
 * 三条纪律（判据见 `docs/design/upgrade-doctor-001.md`）：
 *   ① **读不到如实说**：宿主版本找不到 → 「未取得：…」；没有活的宿主 ctx → 明写"CLI 读不到活 ctx"，
 *      不把"没探测"写成"齐全"，不把"读不到"写成"一个都没有"；
 *   ② **只读诊断**：doctor 不写盘（唯一会写的是 `--repair --write`，且只改名坏文件）；
 *   ③ **不重复定义**：能力矩阵与三档来自 `lib/host-capabilities.js`；状态文件名来自
 *      `lib/ops-files.js`；装载半边判定复用 `lib/diagnose.js`。
 *
 * 用法：`node scripts/doctor.mjs [--workspace <dir>] [--tier <档 id>] [--asar <path>] [--release] [--repair] [--write] [--json]`
 * 退出码：0 = 无 error 级发现；1 = 有；2 = 用法错。
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { engineHalfFindings, rosterFindings } from '../lib/diagnose.js'
import {
	HOST_CAPABILITIES,
	HOST_TIERS,
	capabilityFindingsOf,
	capabilitySummaryLine,
	presentServicesOfTier,
	tierOf,
} from '../lib/host-capabilities.js'
import { mandatesPathOf } from '../lib/mandates.js'
import { memoryRootsOf } from '../lib/memory-store.js'
import { LEGACY_FILES, OPS_CHECKPOINTS_DIR, OPS_DIR, OPS_FILES, opsFileOf } from '../lib/ops-files.js'

/** 本包根目录。 */
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 本机 DSH 的 `app.asar` 候选（先环境变量，再 Desktop 默认安装位置）。 */
const ASAR_CANDIDATES = [process.env.DSH_APP_ASAR, '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar'].filter(
	(value) => typeof value === 'string' && value !== '',
)

/** 发布说明的候选文件名（仓库里一个都没有时如实报「未取得」）。 */
const CHANGELOG_CANDIDATES = ['CHANGELOG.md', 'CHANGELOG', 'CHANGELOG.txt', 'docs/CHANGELOG.md']

/**
 * 状态文件清单：`key` 进 `opsFileOf`（`.ops/` 下），`what` 一句话，`countOf` 给可读时的读数。
 * **文件名只有 `OPS_FILES` 一份正文**（这里不另写字符串）。
 */
const STATE_FILES = [
	{ key: 'human', what: '人的话', countOf: (value) => (Array.isArray(value.words) ? `${value.words.length} 条` : null) },
	{ key: 'roles', what: '角色开关', countOf: (value) => (Array.isArray(value.disabled) ? `停用 ${value.disabled.length} 个` : null) },
	{ key: 'roster', what: '角色下架', countOf: (value) => (Array.isArray(value.hidden) ? `下架 ${value.hidden.length} 个` : null) },
	{ key: 'memberFlags', what: '成员停用', countOf: (value) => (Array.isArray(value.disabled) ? `停用 ${value.disabled.length} 个` : null) },
	{ key: 'handoff', what: '交接快照', countOf: (value) => (Array.isArray(value.tasks) ? `${value.tasks.length} 个任务` : null) },
	{ key: 'handoffs', what: '交接单', countOf: (value) => (Array.isArray(value.records) ? `${value.records.length} 条` : null) },
]

/* ── 版本号（只做 engines 需要的那点比较；不引依赖） ─────────────────────── */

/** 解析 `x.y.z[-pre][+build]`；不认识返回 `null`（不猜）。 */
export function parseVersion(text) {
	const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(text ?? '').trim())
	if (match === null) return null
	return { main: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] === undefined ? [] : match[4].split('.') }
}

/** 比较两个已解析版本：`-1 / 0 / 1`。预发布按 semver：无 pre > 有 pre，数字段 < 字母段。 */
export function compareVersions(left, right) {
	for (let index = 0; index < 3; index += 1) {
		if (left.main[index] !== right.main[index]) return left.main[index] < right.main[index] ? -1 : 1
	}
	if (left.pre.length === 0 && right.pre.length === 0) return 0
	if (left.pre.length === 0) return 1
	if (right.pre.length === 0) return -1
	const size = Math.max(left.pre.length, right.pre.length)
	for (let index = 0; index < size; index += 1) {
		const a = left.pre[index]
		const b = right.pre[index]
		if (a === undefined) return -1
		if (b === undefined) return 1
		const aNumeric = /^\d+$/.test(a)
		const bNumeric = /^\d+$/.test(b)
		if (aNumeric && bNumeric) {
			if (Number(a) !== Number(b)) return Number(a) < Number(b) ? -1 : 1
			continue
		}
		// 数字段 < 字母段（semver §11）。
		if (aNumeric) return -1
		if (bNumeric) return 1
		if (a !== b) return a < b ? -1 : 1
	}
	return 0
}

/** 单个比较符（`^` / `>=` / `>` / `<=` / `<` / `=`）。 */
function comparatorHolds(version, comparator) {
	const match = /^(\^|>=|<=|>|<|=)?\s*(.+)$/.exec(comparator.trim())
	if (match === null) return false
	const operator = match[1] ?? '='
	const target = parseVersion(match[2])
	if (target === null) return false
	const order = compareVersions(version, target)
	if (operator === '^') {
		if (order < 0) return false
		const upper = target.main[0] === 0 ? { main: [0, target.main[1] + 1, 0], pre: [] } : { main: [target.main[0] + 1, 0, 0], pre: [] }
		return compareVersions(version, upper) < 0
	}
	if (operator === '>=') return order >= 0
	if (operator === '>') return order > 0
	if (operator === '<=') return order <= 0
	if (operator === '<') return order < 0
	return order === 0
}

/**
 * `engines` 那种 `^x.y.z || >=a.b.c` 范围。
 * @returns `true` / `false` / `null`（版本或范围解析不了 ⇒ 无法判断，**不**当成满足）。
 */
export function satisfiesRange(versionText, rangeText) {
	const version = parseVersion(versionText)
	if (version === null) return null
	const alternatives = String(rangeText ?? '')
		.split('||')
		.map((part) => part.trim())
		.filter((part) => part !== '')
	if (alternatives.length === 0) return null
	let checked = false
	for (const alternative of alternatives) {
		const comparators = alternative.split(/\s+/).filter((part) => part !== '')
		if (comparators.length === 0) continue
		checked = true
		if (comparators.every((comparator) => comparatorHolds(version, comparator))) return true
	}
	return checked ? false : null
}

/* ── 宿主版本（读本机 DSH 的 app.asar） ─────────────────────────────────── */

/**
 * 打开 asar 读单个文件（头部 JSON + 偏移；不载入整个包 —— Desktop 的 asar 有两百多 MB）。
 * @returns `{ read(path), close() }`。
 */
export function openAsar(file) {
	const fd = openSync(file, 'r')
	const head = Buffer.alloc(16)
	readSync(fd, head, 0, 16, 0)
	const headerSize = head.readUInt32LE(4)
	const headerBuffer = Buffer.alloc(headerSize)
	readSync(fd, headerBuffer, 0, headerSize, 8)
	const header = JSON.parse(headerBuffer.subarray(8, 8 + headerBuffer.readUInt32LE(4)).toString('utf8'))
	const entryOf = (path) => {
		let current = header
		for (const part of path.split('/').filter(Boolean)) current = current?.files?.[part]
		return current
	}
	return {
		read(path) {
			const entry = entryOf(path)
			if (entry === undefined || entry.files !== undefined) throw new Error('asar 里没有这个文件：' + path)
			const start = 8 + headerSize + Number(entry.offset)
			const buffer = Buffer.alloc(Number(entry.size))
			readSync(fd, buffer, 0, buffer.length, start)
			return buffer.toString('utf8')
		},
		close() {
			closeSync(fd)
		},
	}
}

/**
 * 读本机 DSH 的版本（从 `app.asar` 里的 `dsh/package.json`）。
 * @param asarPath - 显式指定 asar（可选；缺省按 {@link ASAR_CANDIDATES} 找）。
 * @returns `{ version, source }` 或 `{ version: null, reason }`（读不到如实说，不猜版本）。
 */
export function readHostVersion(asarPath) {
	const candidates = asarPath === undefined || asarPath === null ? ASAR_CANDIDATES : [asarPath]
	const found = candidates.find((candidate) => existsSync(candidate))
	if (found === undefined) {
		return { version: null, reason: `找不到本机 DSH 安装（${asarPath === undefined || asarPath === null ? 'DSH_APP_ASAR 未设置，且 ' + ASAR_CANDIDATES.join(' / ') + ' 都不在' : asarPath + ' 不在'}）` }
	}
	let reader
	try {
		reader = openAsar(found)
		const manifest = JSON.parse(reader.read('/dsh/package.json'))
		const version = typeof manifest.version === 'string' ? manifest.version : ''
		if (version === '') return { version: null, reason: `app.asar 里的 dsh/package.json 没有 version（${found}）` }
		return { version, source: found }
	} catch (error) {
		return { version: null, reason: `读 ${found} 失败：${error instanceof Error ? error.message : String(error)}` }
	} finally {
		try {
			reader?.close()
		} catch {
			/* 关不上也不影响结论 */
		}
	}
}

/* ── 发现（engine / 状态文件） ───────────────────────────────────────────── */

/** 一条发现：`level` ∈ ok / info / warn / error。 */
function line(level, text) {
	return { level, text }
}

/**
 * 扫一遍状态文件（doctor 与 repair 共用这一份读数）。
 * @param workspace - 工作区绝对路径。
 * @returns `{ rows, opsDirReadable, workspaceReadable, reason }`。
 */
export function scanStateFiles(workspace) {
	try {
		if (!statSync(workspace).isDirectory()) return { rows: [], workspaceReadable: false, reason: `${workspace} 不是目录` }
	} catch (error) {
		return { rows: [], workspaceReadable: false, reason: `${workspace} 读不到：${error instanceof Error ? error.message : String(error)}` }
	}
	const entries = STATE_FILES.map((item) => ({ ...item, path: join(workspace, opsFileOf(item.key)), label: `.ops/${OPS_FILES[item.key]}` }))
	entries.push({ key: 'mandates', what: '低风险授权账', path: mandatesPathOf(workspace), label: '.ops/mandates.json', countOf: (value) => (Array.isArray(value.planIds) ? `${value.planIds.length} 份计划` : null) })
	const rows = []
	for (const entry of entries) {
		const row = { key: entry.key, what: entry.what, label: entry.label, path: entry.path, status: 'absent', reason: '', value: null, text: '', count: null }
		let info
		try {
			info = statSync(entry.path)
		} catch (error) {
			if (error?.code === 'ENOENT') {
				rows.push(row)
				continue
			}
			row.status = 'unreadable'
			row.reason = error instanceof Error ? error.message : String(error)
			rows.push(row)
			continue
		}
		if (!info.isFile()) {
			row.status = 'not-file'
			rows.push(row)
			continue
		}
		try {
			row.text = readFileSync(entry.path, 'utf8')
		} catch (error) {
			row.status = 'unreadable'
			row.reason = error instanceof Error ? error.message : String(error)
			rows.push(row)
			continue
		}
		try {
			const value = JSON.parse(row.text)
			if (value === null || typeof value !== 'object' || Array.isArray(value)) {
				row.status = 'broken'
				row.reason = '顶层不是 JSON 对象'
			} else {
				row.status = 'ok'
				row.value = value
				row.count = entry.countOf(value)
			}
		} catch (error) {
			row.status = 'broken'
			row.reason = error instanceof Error ? error.message : String(error)
		}
		rows.push(row)
	}
	return { rows, workspaceReadable: true, reason: '' }
}

/** 记忆根的可读性（项目 / 用户两级；目录不在 = 按需建立，不是错误）。 */
function memoryRows(workspace) {
	let roots
	try {
		roots = memoryRootsOf(workspace)
	} catch (error) {
		return [line('warn', `记忆根路径算不出来：${error instanceof Error ? error.message : String(error)}`)]
	}
	const rows = []
	for (const [scope, dir] of [['项目', roots.project], ['用户', roots.user]]) {
		let info
		try {
			info = statSync(dir)
		} catch (error) {
			if (error?.code === 'ENOENT') rows.push(line('info', `${scope}记忆根：未建立（按需建立：没写过记忆就没有这个目录）—— ${dir}`))
			else rows.push(line('error', `${scope}记忆根读不到：${dir}（${error instanceof Error ? error.message : String(error)}）`))
			continue
		}
		if (!info.isDirectory()) {
			rows.push(line('warn', `${scope}记忆根不是目录：${dir}`))
			continue
		}
		let names = []
		try {
			names = readdirSync(dir)
		} catch (error) {
			rows.push(line('error', `${scope}记忆根读不到目录：${dir}（${error instanceof Error ? error.message : String(error)}）`))
			continue
		}
		rows.push(line('info', `${scope}记忆根：可读${names.length === 0 ? '（还没有文件）' : `（${names.length} 个条目）`} —— ${dir}`))
	}
	return rows
}

/* ── 各章节 ─────────────────────────────────────────────────────────────── */

/** 读包清单（读不到时给 `null` + 原因）。 */
function readManifest(packageRoot) {
	try {
		return { manifest: JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')), reason: '' }
	} catch (error) {
		return { manifest: null, reason: error instanceof Error ? error.message : String(error) }
	}
}

function versionSection({ packageRoot, hostVersion, hostReason, hostSource }) {
	const { manifest, reason } = readManifest(packageRoot)
	const lines = []
	if (manifest === null) {
		lines.push(line('error', `包清单读不到：${join(packageRoot, 'package.json')}（${reason}）`))
		return lines
	}
	const name = typeof manifest.name === 'string' ? manifest.name : '（未命名）'
	const version = typeof manifest.version === 'string' ? manifest.version : '（缺 version）'
	lines.push(line('ok', `插件：${name}@${version}`))
	const engines = manifest.engines !== null && manifest.engines !== undefined && typeof manifest.engines === 'object' ? manifest.engines : {}
	const nodeRange = typeof engines.node === 'string' ? engines.node : ''
	const dshRange = typeof engines.dsh === 'string' ? engines.dsh : ''
	if (nodeRange === '') lines.push(line('warn', 'engines.node 缺失：安装时拦不住过旧的 Node。'))
	else {
		const verdict = satisfiesRange(process.version, nodeRange)
		lines.push(line(verdict === true ? 'ok' : verdict === null ? 'warn' : 'error', `engines.node：${nodeRange}（运行时 ${process.version}：${verdict === true ? '满足' : verdict === null ? '无法核对' : '不满足'}）`))
	}
	if (dshRange === '') lines.push(line('warn', 'engines.dsh 缺失：宿主升级时不会拦住不兼容的安装。'))
	else if (hostVersion === null || hostVersion === undefined) {
		lines.push(line('warn', `engines.dsh：${dshRange}（本机宿主版本未取得：${hostReason ?? '读不到'} ⇒ 无法核对）`))
	} else {
		const verdict = satisfiesRange(hostVersion, dshRange)
		lines.push(line(verdict === true ? 'ok' : verdict === null ? 'warn' : 'error', `engines.dsh：${dshRange}（本机宿主 ${hostVersion}${hostSource === undefined ? '' : `，${hostSource}`}：${verdict === true ? '满足' : verdict === null ? '无法核对' : '不满足'}）`))
	}
	return lines
}

function halvesSection({ packageRoot }) {
	const lines = []
	const teamDir = join(packageRoot, 'team')
	const hostEntry = join(packageRoot, 'lib', 'board-view.host.js')
	const findings = engineHalfFindings(teamDir, hostEntry)
	lines.push(findings.length === 0 ? line('ok', '装载半边：team/company-gate.js、team/team-runtime.js 都在，且 lib/board-view.host.js 都引用了') : line('error', `装载半边不全：${findings.join('；')} —— 修法：重装本包（这两个文件随包发布，宿主行会自己装载）`))
	const roster = rosterFindings(join(teamDir, 'roles'))
	lines.push(roster.length === 0 ? line('ok', '角色根：有含 ROLE.md 的角色（`member_spawn` 有可派的对象）') : line('error', `角色根不可用：${roster.join('；')} —— 修法：重装本包（team/ 随包发布）`))
	return lines
}

function capabilitySection({ tier, hostVersion, hostReason }) {
	const lines = []
	const required = HOST_CAPABILITIES.filter((entry) => entry.required).map((entry) => entry.service)
	const optional = HOST_CAPABILITIES.filter((entry) => !entry.required).map((entry) => entry.service)
	lines.push(line('info', `矩阵：${HOST_CAPABILITIES.length} 项（必需 ${required.length} / 可选 ${optional.length}）；三档：${HOST_TIERS.map((item) => item.id).join(' / ')}`))
	if (tier !== null && tier !== undefined) {
		const shape = tierOf(tier)
		if (shape === null) {
			lines.push(line('error', `没有这一档：${tier}（可选：${HOST_TIERS.map((item) => item.id).join(' / ')}）`))
			return lines
		}
		const findings = capabilityFindingsOf(presentServicesOfTier(shape))
		lines.push(line('info', `按档位模拟：${shape.id}（${shape.label}）—— 这是**模拟**，不是本机实测；缺 ${findings.length} 项`))
		for (const entry of findings) {
			lines.push(line(entry.required ? 'error' : 'warn', `缺 ${entry.service}（${entry.required ? '必需' : '可选'}）：${entry.consequence}现状降级：${entry.fallback}`))
		}
		const summary = capabilitySummaryLine(findings)
		if (summary !== null) lines.push(line('info', summary))
		return lines
	}
	lines.push(
		line(
			'info',
			`本机实测：读不到（CLI 进程没有活的宿主 ctx —— 「没探测」不等于「齐全」）；用 \`--tier <档 id>\` 按档对照，或看会话启动时那一行告警 \`[dsh-team-ops] 宿主能力缺 N 项\`。`,
		),
	)
	if (hostVersion === null || hostVersion === undefined) {
		lines.push(line('info', `档位推断：宿主版本未取得（${hostReason ?? '读不到'}）⇒ 不猜档位。`))
	} else {
		lines.push(line('info', `档位推断：本机宿主 ${hostVersion} —— 0.2.2 的形状按 \`--tier host-0.2.2\` 看，没有 Agent Teams 的按 \`--tier legacy-no-agent-teams\` 看，可选服务缺的按 \`--tier optional-gaps\` 看。`))
	}
	lines.push(line('info', `修法：升级宿主 / 补装对应宿主服务插件后重启；逐项后果与降级见 lib/host-capabilities.js（矩阵每项 consequence / fallback）。`))
	return lines
}

function stateSection({ workspace }) {
	const scanned = scanStateFiles(workspace)
	const lines = []
	if (scanned.workspaceReadable !== true) {
		lines.push(line('error', `工作区读不到：${scanned.reason} —— 状态文件这一节没有可读的对象（不是"状态文件都为 0"）。`))
		return lines
	}
	const opsDir = join(workspace, OPS_DIR)
	try {
		if (statSync(opsDir).isDirectory()) lines.push(line('info', `状态目录：${opsDir}`))
	} catch (error) {
		if (error?.code === 'ENOENT') lines.push(line('info', `状态目录未建立（按需建立：还没有任何团队状态要记）—— ${opsDir}`))
		else lines.push(line('error', `状态目录读不到：${opsDir}（${error instanceof Error ? error.message : String(error)}）`))
	}
	for (const row of scanned.rows) {
		if (row.status === 'absent') lines.push(line('info', `${row.label}（${row.what}）：未建立（按需建立，不是错误）`))
		else if (row.status === 'ok') lines.push(line('ok', `${row.label}（${row.what}）：可读${row.count === null ? '' : `（${row.count}）`}`))
		else if (row.status === 'not-file') lines.push(line('warn', `${row.label}（${row.what}）：不是普通文件 —— 读路径会报读不到`))
		else if (row.status === 'unreadable') lines.push(line('error', `${row.label}（${row.what}）：读不到（${row.reason}）—— 读不到就没法备份，repair 不动它`))
		else lines.push(line('error', `${row.label}（${row.what}）：坏文件（${row.reason}）—— 修法：node scripts/doctor.mjs --repair（先 dry-run 看清单，确认后加 --write）`))
	}
	// 旧布局残留（迁移只在写路径发生；doctor 只提示，不搬）
	const leftovers = Object.values(LEGACY_FILES).filter((name) => existsSync(join(workspace, name)))
	if (leftovers.length > 0) lines.push(line('warn', `旧布局残留：${leftovers.join('、')}（做一次写操作即迁到 .ops/；doctor 不搬）`))
	try {
		statSync(join(workspace, OPS_CHECKPOINTS_DIR))
		lines.push(line('info', `检查点目录：${join(workspace, OPS_CHECKPOINTS_DIR)}`))
	} catch {
		/* 没有就是还没写过检查点：不提示 */
	}
	lines.push(...memoryRows(workspace))
	return lines
}

/** 修法汇总：按发现给下一步（去重、稳定顺序）。 */
function fixSection(sections) {
	const lines = []
	const errors = sections.flatMap((section) => section.lines).filter((entry) => entry.level === 'error')
	const text = errors.map((entry) => entry.text).join('\n')
	const steps = []
	if (/坏文件/.test(text)) steps.push('坏状态文件：`node scripts/doctor.mjs --repair`（dry-run，先看清单），确认后 `--write`（改名备份，原字节保留）')
	if (/装载半边|角色根/.test(text)) steps.push('模块不全：重装本包（`team/` 与 `lib/` 随包发布）')
	if (/engines\.(node|dsh)|不满足/.test(text)) steps.push('版本不满足：升级 Node / DSH，或由人改 `engines` 下限后重新发布')
	if (/读不到|未取得/.test(text)) steps.push('读不到的东西：按对应行给的路径与原因现场核对（doctor 不猜、不替人补数据）')
	if (/缺 .*（必需）/.test(text)) steps.push('必需宿主服务缺席：升级宿主 / 补装对应服务插件后重启（逐项后果见 `lib/host-capabilities.js`）')
	if (steps.length === 0) lines.push(line('ok', '无需处理：本次没有 error 级发现。'))
	else for (const step of steps) lines.push(line('info', step))
	lines.push(line('info', '三档 smoke：`node scripts/conformance.mjs`（升级宿主前后各跑一次；退出码 0 = 三档全过）。'))
	return lines
}

/** 发布检查（`--release`）：版本号、engines、bundle 完整性、changelog。 */
function releaseSection({ packageRoot }) {
	const { manifest, reason } = readManifest(packageRoot)
	const lines = []
	if (manifest === null) {
		lines.push(line('error', `发布检查：包清单读不到（${reason}）`))
		return lines
	}
	const version = typeof manifest.version === 'string' ? manifest.version : ''
	if (version === '' || version === '0.0.0') lines.push(line('error', `版本号：${version === '' ? '缺失' : version}（发布前必须有真实版本号；doctor 只读，不改）`))
	else lines.push(line('ok', `版本号：${version}（只读；要不要涨版本由人定，本脚本不写 package.json）`))
	const engines = manifest.engines !== null && manifest.engines !== undefined ? manifest.engines : {}
	if (typeof engines.node === 'string' && engines.node !== '' && typeof engines.dsh === 'string' && engines.dsh !== '') lines.push(line('ok', `engines：node ${engines.node} / dsh ${engines.dsh}`))
	else lines.push(line('error', 'engines：node 与 dsh 都必须有值（宿主升级时靠它拦）'))
	const files = Array.isArray(manifest.files) ? manifest.files.filter((entry) => typeof entry === 'string' && entry !== '') : []
	const missingFiles = files.filter((entry) => !existsSync(join(packageRoot, entry)))
	if (missingFiles.length > 0) lines.push(line('error', `files：这些条目不在（打包会缺件）：${missingFiles.join('、')}`))
	else if (files.length === 0) lines.push(line('error', 'bundle：files 为空（发布面没有声明）'))
	else lines.push(line('ok', `files：${files.length} 条都在（${files.join('、')}）`))
	if (files.includes('lib') && files.includes('team')) lines.push(line('ok', 'bundle：lib/ 与 team/ 都在发布面里'))
	else lines.push(line('error', 'bundle：files 必须同时含 lib 与 team（发布面缺一半 = 装上去是半个插件）'))
	const patch = manifest.dsh?.bundle?.patch
	if (typeof patch === 'string' && patch !== '' && existsSync(join(packageRoot, patch))) lines.push(line('ok', `bundle.patch：${patch} 存在`))
	else lines.push(line('error', `bundle.patch：${typeof patch === 'string' && patch !== '' ? patch + ' 不在' : '缺失（dsh.bundle.patch）'}`))
	const exportPaths = Object.values(manifest.exports ?? {}).flatMap((value) => (typeof value === 'string' ? [value] : value !== null && typeof value === 'object' ? Object.values(value) : [])).filter((value) => typeof value === 'string' && value.startsWith('./'))
	const missingExports = exportPaths.filter((entry) => !existsSync(join(packageRoot, entry)))
	if (missingExports.length > 0) lines.push(line('error', `exports：这些路径不在：${missingExports.join('、')}`))
	else lines.push(line('ok', `exports：${exportPaths.length} 个路径都在`))
	const client = manifest.dsh?.client
	const clientOk = client !== null && client !== undefined && typeof client.platform === 'string' && Array.isArray(client.inject) && client.inject.length > 0
	lines.push(clientOk ? line('ok', 'dsh.client：platform 与 inject 都在') : line('warn', 'dsh.client：platform 或 inject 缺失（面板半边可能装不上）'))
	const changelog = CHANGELOG_CANDIDATES.find((entry) => existsSync(join(packageRoot, entry)))
	lines.push(changelog === undefined ? line('warn', `changelog：未取得（仓库里没有 ${CHANGELOG_CANDIDATES.join(' / ')}）—— 发布说明落点是人工项（见 docs/design/upgrade-doctor-001.md §五），不算机器失败`) : line('ok', `changelog：${changelog} 存在`))
	return lines
}

/* ── doctor 入口 ────────────────────────────────────────────────────────── */

/**
 * 跑完整诊断。
 * @param {object} options
 * @param {string} options.workspace - 工作区（缺省 `process.cwd()`）。
 * @param {string} options.packageRoot - 本包根（缺省脚本所在包）。
 * @param {string|null} options.tier - 显式档位；`null` = 不模拟，只给矩阵契约与"实测读不到"。
 * @param {string|null|undefined} options.hostVersion - `undefined` = 去读 asar；`null` = 显式未取得；字符串 = 指定。
 * @param {string} options.asarPath - 显式 asar 路径。
 * @param {boolean} options.release - 加发布检查章节。
 */
export function runDoctor(options = {}) {
	const workspace = resolve(options.workspace ?? process.cwd())
	const packageRoot = resolve(options.packageRoot ?? PACKAGE_ROOT)
	const tier = options.tier ?? null
	let hostVersion = options.hostVersion
	let hostReason = ''
	let hostSource
	if (hostVersion === undefined) {
		const probed = readHostVersion(options.asarPath)
		hostVersion = probed.version
		hostReason = probed.reason ?? ''
		hostSource = probed.source
	} else if (hostVersion === null) {
		hostReason = '按调用参数：未提供（测试/离线场景）'
	}
	const sections = [
		{ id: 'version', title: '一、版本', lines: versionSection({ packageRoot, hostVersion, hostReason, hostSource }) },
		{ id: 'halves', title: '二、装载半边', lines: halvesSection({ packageRoot }) },
		{ id: 'capabilities', title: '三、宿主能力矩阵', lines: capabilitySection({ tier, hostVersion, hostReason }) },
		{ id: 'state', title: '四、状态文件可读性', lines: stateSection({ workspace }) },
	]
	if (options.release === true) sections.push({ id: 'release', title: '五、发布检查', lines: releaseSection({ packageRoot }) })
	const fix = { id: 'fix', title: sections.length === 5 ? '六、修法' : '五、修法', lines: [] }
	fix.lines = fixSection(sections)
	sections.push(fix)
	const counts = { ok: 0, info: 0, warn: 0, error: 0 }
	for (const section of sections) for (const entry of section.lines) counts[entry.level] += 1
	return {
		ok: counts.error === 0,
		exitCode: counts.error === 0 ? 0 : 1,
		workspace,
		packageRoot,
		tier,
		hostVersion: hostVersion ?? null,
		sections,
		counts,
	}
}

/** 渲染成稳定文本（同一份 result ⇒ 逐字节相同；无时间戳）。 */
export function formatDoctor(result) {
	const lines = [`[doctor] dsh-team-ops 诊断（工作区 ${result.workspace}）`]
	const tagOf = { ok: '正常', info: '提示', warn: '注意', error: '问题' }
	for (const section of result.sections) {
		lines.push(`[doctor] ${section.title}`)
		for (const entry of section.lines) lines.push(`[doctor]   [${tagOf[entry.level]}] ${entry.text}`)
	}
	lines.push(
		`[doctor] 结论：${result.ok ? '无 error 级发现' : '有 error 级发现，先按修法处理'}（正常 ${result.counts.ok} / 提示 ${result.counts.info} / 注意 ${result.counts.warn} / 问题 ${result.counts.error}）`,
	)
	return lines.join('\n') + '\n'
}

/* ── repair（默认 dry-run） ─────────────────────────────────────────────── */

/**
 * 对坏状态文件给显式修复动作：`quarantine` = 把坏文件改名为 `<文件>.broken-<时间戳>`（原字节保留），
 * 插件随后按"文件不在 = 没记过"读成空状态 —— 空状态与文件不在一字等价，所以**不重写内容**
 * （重写会多出一份要跟着写者同步的空形状副本）。
 * @param {object} options
 * @param {string} options.workspace - 工作区。
 * @param {boolean} options.write - 缺省 false（只打印，不写盘）。
 * @returns `{ dryRun, actions, ok, text }`。
 */
export function runRepair(options = {}) {
	const workspace = resolve(options.workspace ?? process.cwd())
	const write = options.write === true
	const scanned = scanStateFiles(workspace)
	const actions = []
	if (scanned.workspaceReadable !== true) {
		return { dryRun: !write, ok: false, actions: [], text: `[repair] 工作区读不到：${scanned.reason}\n[repair] 什么都没动。\n` }
	}
	const stamp = new Date().toISOString().replace(/[:.]/g, '-')
	for (const row of scanned.rows) {
		if (row.status === 'broken') {
			let backup = `${row.path}.broken-${write ? stamp : '<时间戳>'}`
			let counter = 1
			// 同名备份已存在 ⇒ 编号递增：改名在 POSIX 上会**静默覆盖**，不先避让就毁掉上一份备份。
			while (write && existsSync(backup)) {
				backup = `${row.path}.broken-${stamp}-${counter}`
				counter += 1
			}
			const action = { file: row.path, label: row.label, action: 'quarantine', backup, display: `${row.label}${backup.slice(row.path.length)}`, ok: true, error: '' }
			if (write) {
				try {
					renameSync(row.path, backup)
				} catch (error) {
					action.ok = false
					action.error = error instanceof Error ? error.message : String(error)
				}
			}
			actions.push(action)
		} else if (row.status === 'unreadable' || row.status === 'not-file') {
			actions.push({ file: row.path, label: row.label, action: 'skip', backup: '', ok: true, error: row.reason, note: '读不到 / 不是普通文件：不修（读不到就没法备份）' })
		}
	}
	const lines = []
	lines.push(`[repair] ${write ? '' : '（dry-run，不写盘）'}计划处理 ${actions.filter((item) => item.action === 'quarantine').length} 份坏状态文件${write ? '' : '；加 --write 才动盘'}`)
	for (const action of actions) {
		if (action.action === 'quarantine') lines.push(`[repair]   quarantine ${action.label} → ${action.display}${action.ok ? '' : '（失败：' + action.error + '）'}`)
		else lines.push(`[repair]   skip ${action.label}：${action.note}`)
	}
	if (actions.length === 0) lines.push('[repair]   没有坏状态文件，无需处理。')
	else if (!write) lines.push('[repair] 改名为备份（原字节一字不动），插件随后按「文件不在」读成空状态；确认清单后再加 --write。')
	const failed = actions.filter((action) => !action.ok)
	return { dryRun: !write, ok: failed.length === 0, actions, text: lines.join('\n') + '\n' }
}

/* ── CLI ─────────────────────────────────────────────────────────────────── */

const USAGE = [
	'用法：node scripts/doctor.mjs [--workspace <dir>] [--tier <档 id>] [--asar <path>] [--release] [--repair] [--write] [--json]',
	'  档：' + HOST_TIERS.map((tier) => tier.id).join(' / '),
	'  --repair 默认 dry-run（不写盘）；--write 才会改坏状态文件的文件名（原文进 .broken-<时间戳>）。',
	'  退出码：0 = 无 error 级发现；1 = 有；2 = 用法错。',
].join('\n')

function parseArgs(argv) {
	const options = { json: false, release: false, repair: false, write: false, workspace: undefined, tier: null, asarPath: undefined }
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index]
		if (arg === '--help' || arg === '-h') return { help: true }
		if (arg === '--json') options.json = true
		else if (arg === '--release') options.release = true
		else if (arg === '--repair') options.repair = true
		else if (arg === '--write') options.write = true
		else if (arg === '--workspace' || arg === '--tier' || arg === '--asar') {
			const value = argv[index + 1]
			if (value === undefined || value.startsWith('--')) throw new Error(`${arg} 后面缺少值`)
			index += 1
			if (arg === '--workspace') options.workspace = value
			else if (arg === '--tier') options.tier = value
			else options.asarPath = value
		} else throw new Error('不认识的参数：' + arg)
	}
	if (options.write && !options.repair) throw new Error('--write 只能和 --repair 一起用（doctor 本身只读）')
	return options
}

function main() {
	let options
	try {
		options = parseArgs(process.argv.slice(2))
	} catch (error) {
		console.error('[doctor] ' + (error instanceof Error ? error.message : String(error)))
		console.error(USAGE)
		process.exitCode = 2
		return
	}
	if (options.help === true) {
		console.log(USAGE)
		return
	}
	if (options.repair) {
		const result = runRepair({ workspace: options.workspace, write: options.write })
		if (options.json) process.stdout.write(JSON.stringify({ dryRun: result.dryRun, ok: result.ok, actions: result.actions }, null, 2) + '\n')
		else process.stdout.write(result.text)
		process.exitCode = result.ok ? 0 : 1
		return
	}
	const result = runDoctor({ workspace: options.workspace, tier: options.tier, asarPath: options.asarPath, release: options.release })
	if (options.json) {
		const { sections, ...rest } = result
		process.stdout.write(JSON.stringify({ ...rest, sections }, null, 2) + '\n')
	} else process.stdout.write(formatDoctor(result))
	process.exitCode = result.exitCode
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
