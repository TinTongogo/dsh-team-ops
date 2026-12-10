#!/usr/bin/env node
/**
 * **三档宿主形状的 conformance smoke** —— 升级宿主前后各跑一次，判定"这一档上插件该降级的
 * 地方是不是真降级、该在的服务是不是真在"。
 *
 * 为什么要有它：`lib/host-capabilities.js` 的矩阵说了"缺 X 时降级成 Y"，`lib/diagnose.js` 说了
 * "两个引擎半边没了会怎样"，但这些都是**声明与自检**；真升级时（0.2.2 把成员面从 `TeamService`
 * 搬到 `subagents`、某些部署没有 `skills` / `goals` / `llm`）要能一条命令把三档形状跑一遍。
 *
 * 判据（每档逐条，见 `docs/design/upgrade-doctor-001.md` §一）：
 *   ① 缺失服务集合 == 档位声明（多一项少一项都红），且必需项缺失为空；
 *   ② 一行摘要：有缺失 ⇒ 有摘要，齐全 ⇒ `null`；
 *   ③ 任务板形状：`boardServiceOf` 有/无与档位一致；无则 `boardCall` 回**可读拒绝**，不抛；
 *   ④ 成员后端：`memberBackendOf(ctx).id` 与档位一致（0.2.2 的 `agentTeams` 没有成员方法 ⇒ 落 `subagent`）；
 *   ⑤ 装载半边：`engineHalfFindings` 为空；
 *   ⑥ 能力降级真降级：`skills` 读不到要说"读不到 ≠ 一个技能都没有"、`goals` 缺 ⇒ `mode: "manual"`、
 *      `llm` 缺 ⇒ 润色抛 `POLISH_NO_LLM`；旧宿主那档 `skills` 仍在（只降任务板/成员面）。
 *
 * 不做什么（边界）：不启动真宿主、不挂 13 个工具、不测面板；只钉**矩阵契约 + 降级分支**。
 *
 * 用法：`node scripts/conformance.mjs [--tier <档 id>] [--json]`；退出码 0 = 全过，1 = 有失败，2 = 用法错。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { engineHalfFindings, rosterFindings } from '../lib/diagnose.js'
import {
	HOST_CAPABILITIES,
	HOST_TIERS,
	capabilityFindings,
	capabilityFindingsOf,
	capabilitySummaryLine,
	presentServicesOfTier,
	tierOf,
} from '../lib/host-capabilities.js'
import { skillCatalogOf } from '../lib/member-engine.js'
import { teamPlan } from '../lib/plan-tool.js'
import { createPolishService } from '../lib/polish.js'
import { memberBackendOf } from '../team/member-backend.js'
import { boardCall, boardServiceOf } from '../team/native-layer.js'

/** 本包根目录（引擎、名册、宿主行都从这里算）。 */
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 一个"工作区"会话执行的形状（`workspaceRootOf` 从 `exec.agent.session.header.cwd` 取工作区）。 */
function execOf(workspace) {
	return { agent: { id: 'lead', name: 'lead', session: { header: { cwd: workspace } } } }
}

/**
 * 某一档里"取得到的服务"的**最小桩**：只实现被测代码真正会调到的那些方法。
 * 桩的形状按真实宿主写（`agentTeams` 只有四个任务方法 = 0.2.2 的真实形状）。
 * @param name - 服务名。
 */
export function stubService(name) {
	switch (name) {
		// `fs` 在 plan-tool 的建计划路径上会被真用到：给一个按本机文件系统工作的最小实现
		// （与 `tests/plan-tool.test.mjs` 的 harness 同形），否则 goals 探针会在读计划文件时抛错。
		case 'fs':
			return {
				resolve: async (path) => ({ path }),
				processPath: (target) => target.path,
				stat: (target) => stat(target.path),
				readText: (target) => readFile(target.path, 'utf8'),
				writeText: (target, text) => writeFile(target.path, text, 'utf8'),
			}
		case 'agentTeams':
			return { createTask() {}, getTask() {}, listTasks() { return [] }, updateTask() {} }
		case 'subagents':
			return {
				listDescendants() {
					return { items: [] }
				},
				rootOf() {
					return null
				},
				startActivation() {
					return { childId: 'stub-child' }
				},
				sendMessage() {
					return {}
				},
				resolveName() {
					return null
				},
				interrupt() {
					return {}
				},
				namesOf() {
					return []
				},
			}
		case 'agents':
			return {
				get() {
					return undefined
				},
				list() {
					return []
				},
			}
		case 'tools':
			return { register() {} }
		case 'skills':
			return {
				snapshot() {
					return { skills: [] }
				},
			}
		case 'goals':
			return {
				get() {
					return undefined
				},
				create() {
					return { id: 'stub-goal', phase: 'active' }
				},
				complete() {
					return {}
				},
				clear() {
					return {}
				},
			}
		case 'llm':
			return {
				prepareCall() {
					throw new Error('conformance 的桩不真的调模型')
				},
				resolveCallConfig() {},
			}
		case 'sessions':
			return {
				get() {
					return undefined
				},
			}
		case 'sessionProjections':
			return {
				snapshot() {
					return { values: {} }
				},
			}
		case 'agentDefaultModel':
			return {
				currentSelection() {
					return undefined
				},
			}
		default:
			return {}
	}
}

/**
 * 按档位造一个假 ctx：`get(name)` 只回该档**取得到**的服务，其余 `undefined`。
 * @param tier - `HOST_TIERS` 的档位对象或 id。
 * @param workspace - 工作区绝对路径（少数探针要读它）。
 */
export function ctxOfTier(tier, workspace) {
	const shape = typeof tier === 'string' ? tierOf(tier) : tier
	if (shape === null) throw new Error('没有这一档：' + String(tier))
	const present = presentServicesOfTier(shape)
	const services = new Map()
	for (const name of present) services.set(name, stubService(name))
	return {
		get: (name) => services.get(name),
		// `fs` 是本插件宿主行 `inject` 里声明过的服务：引擎按**属性**直取它（`ctx.fs.resolve`），
		// 不是 `ctx.get('fs')`。假 ctx 也按真实形状给属性，否则计划/账本探针会读到 undefined。
		fs: services.get('fs'),
		logger: { warn() {}, info() {} },
		workspace,
	}
}

/** 一条检查的读数（`ok` 布尔 + 一句给人看的 detail）。 */
function check(name, ok, detail) {
	return { name, ok: ok === true, detail: String(detail ?? '') }
}

/** 以"逐字节相等"为判据的 JSON 比较（缺失集合判据用）。 */
function sameList(actual, expected) {
	const left = [...actual].sort()
	const right = [...expected].sort()
	return left.length === right.length && left.every((item, index) => item === right[index])
}

/** 跑一个档位的全部检查（异步：plan / polish 探针是 async）。 */
async function runTier(tier) {
	const workspace = mkdtempSync(join(tmpdir(), 'dsh-conformance-'))
	const checks = []
	try {
		const ctx = ctxOfTier(tier, workspace)
		const exec = execOf(workspace)
		const present = presentServicesOfTier(tier)

		// ① 缺失项 == 档位声明（同一条矩阵，纯函数那一支）。
		const findings = capabilityFindingsOf(present)
		const requiredMissing = findings.filter((entry) => entry.required).map((entry) => entry.service)
		checks.push(
			check(
				'矩阵缺失项',
				sameList(findings.map((entry) => entry.service), tier.missing) && requiredMissing.length === 0,
				`缺 ${findings.length} 项：${findings.map((entry) => entry.service).join('、') || '（无）'}；必需缺失：${requiredMissing.join('、') || '（无）'}`,
			),
		)
		// 真实探针（假 ctx）与档位纯函数必须给同一份缺失集合 —— 两条读法不许各说各的。
		const liveFindings = capabilityFindings(ctx)
		checks.push(
			check(
				'真实探针与档位一致',
				sameList(liveFindings.map((entry) => entry.service), findings.map((entry) => entry.service)),
				`capabilityFindings：${liveFindings.map((entry) => entry.service).join('、') || '（无）'}`,
			),
		)
		// ② 一行摘要。
		const summary = capabilitySummaryLine(findings)
		checks.push(
			check(
				'一行摘要',
				findings.length === 0 ? summary === null : typeof summary === 'string' && summary.includes('缺'),
				findings.length === 0 ? '齐全 ⇒ 零输出' : '有缺失 ⇒ 一行摘要',
			),
		)
		// ③ 任务板形状 + 可读拒绝。
		const board = boardServiceOf(ctx)
		checks.push(check('任务板服务', (board !== null) === tier.expect.boardAvailable, board !== null ? '四个任务方法都在' : '取不到任务板服务'))
		const listed = await boardCall(ctx, 'lead', 'list')
		checks.push(
			check(
				'任务板动作',
				tier.expect.boardAvailable ? listed.ok === true : listed.ok === false && String(listed.reason).includes('任务板'),
				tier.expect.boardAvailable ? 'list 返回 ok' : '回可读拒绝（含「任务板」）',
			),
		)
		// ④ 成员后端：选择顺序是「旧接口在就优先旧接口」—— 所以还要看这一档的 agentTeams 有没有成员方法。
		//    `agentTeamsMembers === false` 时后端**不许**落在 `agent-team`（0.2.2 的真实形状就是这个坑）。
		const backend = memberBackendOf(ctx)
		checks.push(check('成员后端', backend?.id === tier.expect.memberBackend, `选中 ${backend?.id ?? '（无后端）'}`))
		checks.push(
			check(
				'成员方法形状与后端一致',
				tier.agentTeamsMembers === true ? backend?.id === 'agent-team' : backend?.id !== 'agent-team',
				tier.agentTeamsMembers === true ? '这一档 agentTeams 有成员方法 ⇒ 走旧接口' : '这一档 agentTeams 没有成员方法 ⇒ 不选旧接口',
			),
		)

		// ⑤ 装载半边（真包读盘）。
		const halves = engineHalfFindings(join(PACKAGE_ROOT, 'team'), join(PACKAGE_ROOT, 'lib', 'board-view.host.js'))
		checks.push(check('装载半边', halves.length === 0, halves.length === 0 ? '两个引擎文件在，宿主行都引用了' : halves.join('；')))
		const roster = rosterFindings(join(PACKAGE_ROOT, 'team', 'roles'))
		checks.push(check('启动自诊断·名册', roster.length === 0, roster.length === 0 ? '角色根里有角色' : roster.join('；')))

		// ⑥ 能力降级分支（按档位跑真实代码路径）。
		const catalog = await skillCatalogOf(ctx, exec)
		const skillsPresent = present.has('skills')
		checks.push(
			check(
				'技能目录读法',
				skillsPresent ? catalog.ok === true : catalog.ok === false && String(catalog.reason).includes('读不到 ≠ 一个技能都没有'),
				skillsPresent ? '读得到技能目录' : '如实说读不到（不冒充"一个技能都没有"）',
			),
		)
		if (!present.has('goals')) {
			const manual = await goalsManualProbe(ctx, exec)
			checks.push(check('缺 goals ⇒ 计划回 manual', manual.ok && manual.mode === 'manual', manual.ok ? `mode=${manual.mode ?? '（无）'}` : manual.reason))
		}
		if (!present.has('llm')) {
			const polish = await polishNoLlmProbe(ctx)
			checks.push(check('缺 llm ⇒ 润色可读报错', polish.code === 'POLISH_NO_LLM', `code=${polish.code ?? '（无）'}${polish.message ? '：' + polish.message : ''}`))
		}
		return { id: tier.id, label: tier.label, ok: checks.every((item) => item.ok), checks }
	} finally {
		rmSync(workspace, { recursive: true, force: true })
	}
}

/** `goals` 缺席时的真实路径：create → approve → start，`start` 必须回 `mode: "manual"`。 */
async function goalsManualProbe(ctx, exec) {
	const deps = { coordinatorCheckOf: () => ({ ok: true }) }
	try {
		const created = await teamPlan(
			ctx,
			exec,
			{
				action: 'create',
				objective: 'conformance：缺 goals 服务时计划要回 manual',
				acceptance: 'start 回 mode: "manual"',
				steps: [{ title: '冒烟', acceptance: 'start 回 mode: "manual"', write_scopes: ['scripts/conformance.mjs'] }],
				write_scopes: ['scripts/conformance.mjs'],
			},
			deps,
		)
		if (created.ok !== true) return { ok: false, reason: `create 失败：${created.error ?? created.reason ?? '（无原因）'}` }
		const planId = created.plan.id
		await mkdir(join(ctx.workspace, '.ops'), { recursive: true })
		await writeFile(
			join(ctx.workspace, '.ops', 'human.json'),
			JSON.stringify({ version: 1, seq: 1, words: [{ id: 'HD-001', kind: 'goal', text: 'conformance 探针：批准计划', ref: planId, by: 'agent', at: '2026-12-06' }] }),
			'utf8',
		)
		const approved = await teamPlan(ctx, exec, { action: 'approve', plan: planId, approval: 'HD-001' }, deps)
		if (approved.ok !== true) return { ok: false, reason: `approve 失败：${approved.error ?? approved.reason ?? '（无原因）'}` }
		const started = await teamPlan(ctx, exec, { action: 'start', plan: planId }, deps)
		return started.ok === true ? { ok: true, mode: started.mode } : { ok: false, reason: `start 失败：${started.error ?? started.reason ?? '（无原因）'}` }
	} catch (error) {
		return { ok: false, reason: 'goals 探针抛错：' + (error instanceof Error ? error.message : String(error)) }
	}
}

/** `llm` 缺席时的真实路径：润色必须抛 `POLISH_NO_LLM`（可读错误，不静默成功）。 */
async function polishNoLlmProbe(ctx) {
	try {
		const service = createPolishService({
			importLlm: async () => ({
				createUserMessage: () => ({}),
				BlockAssembler: class {},
			}),
		})
		await service.polish({ ctx, sessionId: 'lead', text: '把登录页的提示文案改得更清楚一点', provider: 'deepseek', model: 'deepseek-chat' })
		return { code: '', message: '没有抛错（不该静默成功）' }
	} catch (error) {
		return { code: error?.code ?? '', message: error instanceof Error ? error.message : String(error) }
	}
}

/**
 * 三档全跑（导出给测试与发布前脚本用）。
 * @param {{ tiers?: string[] }} options - 只跑指定档（缺省三档全跑）。
 * @returns `{ ok, tiers, counts }`。
 */
export async function runConformance(options = {}) {
	const wanted = Array.isArray(options.tiers) && options.tiers.length > 0 ? options.tiers : HOST_TIERS.map((tier) => tier.id)
	const tiers = []
	for (const id of wanted) {
		const tier = tierOf(id)
		if (tier === null) {
			tiers.push({ id, label: '（没有这一档）', ok: false, checks: [check('档位', false, `没有这一档：${id}；可选：${HOST_TIERS.map((item) => item.id).join(' / ')}`)] })
			continue
		}
		tiers.push(await runTier(tier))
	}
	return {
		ok: tiers.every((tier) => tier.ok),
		tiers,
		counts: { tiers: tiers.length, checks: tiers.reduce((sum, tier) => sum + tier.checks.length, 0), matrix: HOST_CAPABILITIES.length },
	}
}

/** 把结果渲染成给人看的文本（稳定：同样的结果逐字节相同，无时间戳）。 */
export function formatConformance(result) {
	const lines = [`[conformance] 三档宿主形状 smoke：矩阵 ${result.counts.matrix} 项，档 ${result.counts.tiers} 个，检查 ${result.counts.checks} 条`]
	for (const [index, tier] of result.tiers.entries()) {
		lines.push(`[conformance] 档 ${index + 1}/${result.tiers.length} ${tier.id}（${tier.label}）：${tier.ok ? '通过' : '失败'}`)
		for (const item of tier.checks) {
			lines.push(`[conformance]   [${item.ok ? '通过' : '失败'}] ${item.name}：${item.detail}`)
		}
	}
	lines.push(`[conformance] ${result.ok ? '全部通过' : '未通过：先修上面点名的那几条'}`)
	return lines.join('\n') + '\n'
}

/* ── CLI ─────────────────────────────────────────────────────────────── */

const USAGE = [
	'用法：node scripts/conformance.mjs [--tier <档 id>] [--json]',
	'  档：' + HOST_TIERS.map((tier) => tier.id).join(' / '),
	'  退出码：0 = 全过；1 = 有失败；2 = 用法错。',
].join('\n')

function parseArgs(argv) {
	const options = { json: false, tiers: [] }
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index]
		if (arg === '--help' || arg === '-h') return { help: true }
		if (arg === '--json') {
			options.json = true
			continue
		}
		if (arg === '--tier') {
			const value = argv[index + 1]
			if (value === undefined || value.startsWith('--')) throw new Error('--tier 后面缺少档 id')
			options.tiers.push(value)
			index += 1
			continue
		}
		throw new Error('不认识的参数：' + arg)
	}
	return options
}

async function main() {
	let options
	try {
		options = parseArgs(process.argv.slice(2))
	} catch (error) {
		console.error('[conformance] ' + (error instanceof Error ? error.message : String(error)))
		console.error(USAGE)
		process.exitCode = 2
		return
	}
	if (options.help === true) {
		console.log(USAGE)
		return
	}
	const result = await runConformance({ tiers: options.tiers })
	if (options.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n')
	else process.stdout.write(formatConformance(result))
	process.exitCode = result.ok ? 0 : 1
}

// 被测试 import 时不跑 CLI（只有直接执行才跑）。
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch((error) => {
		console.error('[conformance] 抛错：' + (error instanceof Error ? error.stack ?? error.message : String(error)))
		process.exitCode = 1
	})
}
