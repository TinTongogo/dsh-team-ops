#!/usr/bin/env node
/**
 * 门禁与读数诚实性自检（`node --test tests/gate-ledger.test.mjs`）。
 *
 * 为什么单独一份：这一批毛病**都不会崩、不会报错**，只会让读到的人做出错误判断 ——
 *   · 注入摘要把**已经停止更新的遗留文件**当现状说（任务板与名册现在在 DSH 原生 Agent Teams 里）；
 *   · `/status` 端点同一件事，且它读不出"现在读的是哪一种"；
 *   · `/team-tasks` 把 `blockedBy` / `writeScopes` 静默截到 16 条，而同一份载荷里行的截断却带告警；
 *   · 技能写入失败后把残骸留在技能根里，而下一次写入的守卫是"已存在就不许重试"。
 * 所以每条断言都对着"读的人会据此做什么"来写，而不是对着实现里的分支写。
 *
 * 假件照别处同一套：真文件系统之上的最小 `ctx.fs`，端点直接调导出函数（不经过 HTTP）。
 */

// **测试与用户真实目录隔离**：这一行必须在读取引擎之前 —— 见 `tests/isolate.mjs`（它设临时 `DSH_HOME` /
// `DSH_TEAM_OPS_ROLES`）。隔离只做这一处，不靠每条用例各自记得设。
import { ISOLATION_PREFIX, resetIsolatedHome } from './isolate.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { beforeEach, describe, test } from 'node:test'

// **每个用例从一个干净的用户根开始**：用例之间不许看见对方写进用户根的
// 角色/技能（"单跑绿、合起来红"的两个成因都是它）。
beforeEach(resetIsolatedHome)

// **哨兵**：测试进程的用户根必须落在隔离 home 里 —— 去掉 `tests/isolate.mjs` 里那两行赋值，
// 这条就当场红（不给"忘了设根"任何复活的机会）。
test('哨兵：测试进程的用户根落在临时目录里（不许碰用户真实目录）', async () => {
	const { userRolesRoot } = await import('../lib/roster.js')
	const { skillRootOf } = await import('../lib/skill-write.js')
	assert.ok(userRolesRoot().startsWith(ISOLATION_PREFIX), `角色根必须落在隔离 home 里，实际是 ${userRolesRoot()}`)
	assert.ok(skillRootOf('user', '<工作区>').startsWith(ISOLATION_PREFIX), `用户技能根同理，实际是 ${skillRootOf('user', '<工作区>')}`)
})


const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const HOST = join(ROOT, 'lib', 'board-view.host.js')
const SKILL_WRITE_URL = pathToFileURL(join(ROOT, 'lib', 'skill-write.js')).href

/** 真文件系统之上的最小 `ctx.fs`（与其余自检同一套：方法名与宿主一一对应）。 */
function makeFs() {
	const pathOf = (target) => (typeof target === 'string' ? target : target?.path)
	return {
		async resolve(path) {
			return { path, displayPath: path }
		},
		async stat(target) {
			try {
				const info = statSync(pathOf(target))
				return { type: info.isDirectory() ? 'directory' : 'file', size: info.size }
			} catch (error) {
				if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined
				throw error
			}
		},
		async readText(target) {
			return readFileSync(pathOf(target), 'utf8')
		},
		async writeText(target, data) {
			writeFileSync(pathOf(target), data)
		},
		processPath(target) {
			return pathOf(target)
		},
	}
}

/** 收一次端点回执（`writeJson` 走 `writeHead` + `end`）。 */
function makeRes() {
	const captured = { status: 0, body: '' }
	return {
		captured,
		res: {
			writeHead(status) {
				captured.status = status
			},
			end(body) {
				captured.body = body
			},
		},
	}
}

/** 调一个真端点：直接调导出的处理函数（与经 HTTP 走的是同一条读取与判定路径）。 */
async function call(handlerName, url, ctx, method = 'GET') {
	const host = await import(HOST)
	const { res, captured } = makeRes()
	await host[handlerName](ctx, { method, url }, res, null)
	return { status: captured.status, payload: captured.body === '' ? null : JSON.parse(captured.body) }
}

/** 一份最小 ctx：`fs` 是真文件系统桩，其余服务按需给。 */
function makeCtx(services = {}) {
	return { fs: makeFs(), get: (name) => services[name], logger: { warn() {}, info() {} } }
}

/** 跑一次注入摘要（`--text` 的纯文本形态，给人看与给自检看的是同一段）。 */
function runDigest(workspace) {
	const result = spawnSync(process.execPath, [join(ROOT, 'lib', 'ledger-digest.js'), '--workspace', workspace, '--text'], {
		cwd: ROOT,
		encoding: 'utf8',
	})
	assert.equal(result.status, 0, `摘要进程在任何情况下都退 0（实际 ${result.status}）：${result.stderr ?? ''}`)
	return result.stdout ?? ''
}

/**
 * 跑一次注入摘要（**按事件**那条路：stdin 喂 hook 载荷，取 `additionalContext`）。
 * `runDigest` 走 `--text`，那条固定按 `UserPromptSubmit` 渲染，测不到 SessionStart 那一档。
 */
function runDigestEvent(workspace, event) {
	const result = spawnSync(process.execPath, [join(ROOT, 'lib', 'ledger-digest.js'), '--workspace', workspace], {
		cwd: ROOT,
		encoding: 'utf8',
		input: JSON.stringify({ hook_event_name: event }),
	})
	assert.equal(result.status, 0, `摘要进程在任何情况下都退 0（实际 ${result.status}）：${result.stderr ?? ''}`)
	const text = (result.stdout ?? '').trim()
	if (text === '') return ''
	return JSON.parse(text).hookSpecificOutput.additionalContext ?? ''
}

// ── 注入摘要：读得到也要说清来源 ─────────────────────────────────────────────

describe('注入摘要：三份旧账（看板 / 名册 / 邮箱）从注入里彻底拿掉', () => {
	/**
	 * 一个"**三份**旧账都在"的工作区（还带一条任务号，专门用来查它会不会漏进来）。
	 *
	 * 名字里的份数就按现场数：工作区里出现过的 `.company-gate.*.json` 一共 7 个名字 ——
	 * **还在写的 4 个**（human / roles / roster / handoff）与**遗留的 2 个**（board / members，见
	 * `lib/ledger-digest.js` 的 `LEGACY_LEDGERS`）。所以旧账是**三份**，不是四份；
	 * 夹具也照这个数造（给"遗留"多造一份不存在的文件，等于让用例去描述一个产品里没有的东西）。
	 */
	const legacyWorkspace = () => {
		const dir = mkdtempSync(join(tmpdir(), 'gate-digest-legacy-'))
		mkdirSync(join(dir, '.ops'), { recursive: true })
		writeFileSync(
			join(dir, '.ops/board.json'),
			JSON.stringify({ version: 1, seq: 1, tasks: [{ id: 'T-004', status: '已完成' }] }),
		)
		mkdirSync(join(dir, '.ops'), { recursive: true })
		writeFileSync(join(dir, '.ops/members.json'), JSON.stringify({ version: 1, seq: 1, members: [] }))
		return dir
	}

	test('只有遗留文件的工作区 = **全新工作区**（旧账不再算"跑过团队"的凭据）', () => {
		// 人的决定：`board.json` / `members.json` 已废弃（不读、不写、可删），所以它们的存在**不许**
		// 再影响"这次要不要注入"。只有它们的目录与空工作区一样处理。
		const dir = legacyWorkspace()
		const out = runDigest(dir)
		assert.equal(out.trim(), '', '提示词那次一个字都不注入（与全新工作区同档）：' + out.slice(0, 260))
		for (const dead of ['看板：共', '名册：在场', '未读邮件', '冻结的旧账', 'T-004']) {
			assert.ok(!out.includes(dead), `注入里不该再出现「${dead}」：${out.slice(0, 260)}`)
		}
		const started = runDigestEvent(dir, 'SessionStart')
		assert.match(started, /这是新工作区/, '会话开始那一次给开局语（与空工作区同一档）：' + started.slice(0, 120))
	})

	test('新工作区开场只有一处所有者：kickoffLine 交代「用自己的话」，策略段不再有旧开场行', async () => {
		// P2（review B3）：开场指令从策略段挪进 ledger-digest 的 kickoffLine —— 这是它唯一的所有者。
		// ① 真跑一次 SessionStart（空工作区 = 全新工作区那一档），看注入里有没有那句行为指令。
		const dir = mkdtempSync(join(tmpdir(), 'gate-kickoff-'))
		try {
			const started = runDigestEvent(dir, 'SessionStart')
			assert.match(started, /这是新工作区/, '会话开始那一次给开局语：' + started.slice(0, 120))
			assert.match(started, /用\*\*你自己的话\*\*/u, '要交代"开场用你自己的话"：' + started.slice(0, 200))
			assert.match(started, /不要逐字复述本段/, '要交代"不要逐字复述本段"：' + started.slice(0, 200))
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
		// ② 旧开场行（「装完打开就能开工…【这是新工作区】」）只许留在 ledger-digest，策略段里一个字都不许回。
		const { teamPolicyTextFor } = await import('../lib/role-persona.js')
		assert.ok(!teamPolicyTextFor('lead').includes('装完打开就能开工'), '旧开场行不许回到策略段')
	})

	test('project_plan 工具描述：A/B/C 风险分级写在这里（隐藏契约变显式），且不抄阈值表', () => {
		// 复核结论 A4：A/B/C 只存在于 plan-store / mandates 的代码里，工具描述没定义 —— 调用方读不到。
		// 判据：描述（登记块里 name 到 parameters 之间那段）要写清三级含义 + 逐份批准 + 判定在哪看；
		// 同时不许把阈值/预算字段抄进来（那会变成第二份判定，改代码忘改描述就分叉）。
		const source = readFileSync(join(ROOT, 'team', 'runtime', 'plan.js'), 'utf8')
		const start = source.indexOf("name: 'project_plan'")
		assert.notEqual(start, -1, '要能找到 project_plan 的工具登记')
		const end = source.indexOf('parameters:', start)
		assert.ok(end > start, 'project_plan 登记块要有 parameters 段')
		const description = source.slice(start, end)
		for (const needle of ['A 级', 'B 级', 'C 级', '逐份批准', 'risk_scope', 'write_allowlist', 'riskClassOf', 'risk']) {
			assert.ok(description.includes(needle), 'project_plan 描述里要有：' + needle)
		}
		for (const forbidden of ['maxSteps', 'maxHours', 'maxFailures', 'maxRoundsPerSession', '≤ 8', '≤8', '≤ 12', '≤12']) {
			assert.ok(!description.includes(forbidden), '描述不许抄阈值表（判定在 plan-store）：' + forbidden)
		}
	})

	test('文件在而读不成（同名目录）⇒ 同样按全新工作区处理（读都不读了）', () => {
		const dir = legacyWorkspace()
		// 把 board 换成"同名目录"（`statSync` 成功、不是常规文件）—— 从前的"真故障"那一档
		rmSync(join(dir, '.ops/board.json'), { recursive: true, force: true })
		mkdirSync(join(dir, '.ops/board.json'))
		const out = runDigest(dir)
		assert.equal(out.trim(), '', '不注入：' + out.slice(0, 200))
		assert.ok(!out.includes('读不到'), '连"读不到"也不说了 —— 它已经不在读的清单里：' + out.slice(0, 200))
	})

	test('结构扫描：注入的组装里不许把"来自文件的对象字段"直接插值（尽力而为，边界写在下面）', () => {
		// 判据：`lib/ledger-digest.js` 的模板串里**不许出现** `${word.x}` / `${data.x}` / `${task.x}` / `${entry.x}`
		// 这类**直接插值**——它们是"来自磁盘文件的值"，必须经 `fileTextShown`（压一行 + 截断）或
		// `shapedShown`（形状校验 + 压一行）进来。
		//
		// **边界（写清，别装作全覆盖）**：这条只兜住**本文件里这几种写法**：
		//   · 兜得住：模板里直接 `${data.sessionId}`、`${word.id}`、`${task.subject}`；
		//   · 兜不住：先赋给局部变量再拼（`const x = data.sessionId; \`…${x}…\``）——那种写法要靠
		//     `tests/team-ops.test.mjs` 的行为扫查用例（把伪造串塞进每个字段，断言注入行数不变多）。
		// 两条一起用才叫"两道"：扫描管"新写的那一行是不是又直插了"，行为扫查管"插进去的东西真的被压住了"。
		const source = readFileSync(join(ROOT, 'lib', 'ledger-digest.js'), 'utf8')
		const risky = [...source.matchAll(/\$\{(?:word|data|task|entry)\??\.[A-Za-z_][^}]*\}/g)].map((match) => match[0])
		assert.deepEqual(risky, [], `这些插值没过单行化：${risky.join('、')}`)
	})

	test('旧布局：摘要只给一句提示、不建 .ops（SEC-06 读路径）', () => {
		const dir = mkdtempSync(join(tmpdir(), 'gate-digest-legacy-hint-'))
		try {
			const legacyFile = join(dir, '.company-gate.human.json')
			writeFileSync(legacyFile, JSON.stringify({ version: 1, seq: 1, words: [] }))
			const out = runDigest(dir)
			assert.match(out, /旧布局提示/, '旧布局要在摘要里给一句提示：' + out.slice(0, 260))
			assert.ok(!existsSync(join(dir, '.ops')), '读摘要不许建 .ops（读路径不是写动作）')
			assert.ok(existsSync(legacyFile), '旧文件仍在')
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	test('人的话那一行照旧（它是真源，不在被拿掉的三份里）', () => {
		const dir = legacyWorkspace()
		writeFileSync(
			join(dir, '.ops/human.json'),
			JSON.stringify({ version: 1, seq: 1, words: [{ id: 'HD-001', kind: 'goal', text: '把这件事做掉', by: 'agent', at: '2026-10-12T00:00:00.000Z' }] }),
		)
		const out = runDigest(dir)
		assert.match(out, /人的话：共 1 条/, '人的话那一行要在：' + out.slice(0, 260))
		assert.ok(!out.includes('看板：'), '三份旧账照旧不出现')
	})
})

// ── /status：按现场能力取数，并说清是哪一种 ──────────────────────────────────

describe('/status 端点：能拿到活会话就读原生，拿不到才回落并标明来源', () => {
	/** 一份带文件的临时工作区（文件里 1 条已完成 —— 与原生那份读数刻意不同，用来分辨读的是哪一本账）。 */
	const workspaceWithFile = () => {
		const dir = mkdtempSync(join(tmpdir(), 'gate-status-'))
		mkdirSync(join(dir, '.ops'), { recursive: true })
		writeFileSync(
			join(dir, '.ops/board.json'),
			JSON.stringify({ version: 1, seq: 3, tasks: [{ id: 'T-001', status: '已完成', revision: 2 }] }),
		)
		return dir
	}
	const NATIVE_ROWS = [
		{ id: 'task-1', status: 'pending' },
		{ id: 'task-2', status: 'pending' },
		{ id: 'task-3', status: 'completed' },
	]

	test('本会话活着 ⇒ 计数按原生三档词给，source = native', async () => {
		const dir = workspaceWithFile()
		const ctx = makeCtx({
			agentTeams: { listTasks: (caller) => (caller === 'lead-agent' ? NATIVE_ROWS : []) },
			agents: { get: (id) => (id === 'sess-1' ? 'lead-agent' : undefined) },
		})
		const out = await call('handleStatus', `/company-board/api/status?workspace=${encodeURIComponent(dir)}&session=sess-1`, ctx)
		assert.equal(out.status, 200, JSON.stringify(out.payload).slice(0, 200))
		assert.equal(out.payload.source, 'native', '要能一眼看出读的是原生那一本账')
		assert.deepEqual(out.payload.counts, { pending: 2, in_progress: 0, completed: 1 }, '计数照原生三档词：' + JSON.stringify(out.payload.counts))
		assert.equal(out.payload.markdown, '待办 2 · 进行中 0 · 已完成 1', '文本与 team_status 同源')
		assert.equal(out.payload.native.available, true)
		assert.match(out.payload.sourceLine, /原生 Agent Teams 任务板/, '那一句话要说清是原生：' + out.payload.sourceLine)
		assert.ok(!out.payload.sourceLine.includes('遗留文件'), '原生档不许说自己在读遗留文件：' + out.payload.sourceLine)
	})

	test('会话不在 / 服务缺席 ⇒ source = unavailable，不读旧文件、说清凭什么读不到', async () => {
		const dir = workspaceWithFile() // 文件里有一条「已完成 1」——新口径下这个数不许出现
		const ctx = makeCtx({}) // 没有 agentTeams 服务、没有活会话
		const out = await call('handleStatus', `/company-board/api/status?workspace=${encodeURIComponent(dir)}&session=sess-404`, ctx)
		assert.equal(out.status, 200, JSON.stringify(out.payload).slice(0, 200))
		assert.equal(out.payload.source, 'unavailable')
		assert.equal(out.payload.counts, null, '不再回落读 .ops/board.json：' + JSON.stringify(out.payload.counts))
		assert.equal(out.payload.markdown, '')
		assert.equal(out.payload.native.available, false)
		assert.ok(typeof out.payload.native.reason === 'string' && out.payload.native.reason !== '', '要给出原因')
		assert.match(out.payload.sourceLine, /读不到本会话的看板/, '只说读不到：' + out.payload.sourceLine)
		assert.ok(!out.payload.sourceLine.includes('board.json'), '不许再提遗留文件：' + out.payload.sourceLine)
		assert.match(String(out.payload.native.reason), /sess-404|agentTeams/, '原因在 native.reason 里照原样带出：' + out.payload.native.reason)
		assert.ok(!out.payload.warnings.some((line) => line.includes('不再承载实时状态')), '那段遗留文件说明整条删掉')
	})

	test('原生可用 ⇒ 仍读原生（与旧文件在不在无关）', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'gate-status-'))
		mkdirSync(join(dir, '.ops'), { recursive: true })
		const ctx = makeCtx({
			agentTeams: { listTasks: () => [{ id: 'task-9', status: 'in_progress' }] },
			agents: { get: () => 'lead-agent' },
		})
		const out = await call('handleStatus', `/company-board/api/status?workspace=${encodeURIComponent(dir)}&session=sess-1`, ctx)
		assert.equal(out.status, 200, JSON.stringify(out.payload).slice(0, 200))
		assert.equal(out.payload.source, 'native')
		assert.equal(out.payload.counts.in_progress, 1)
		assert.equal(out.payload.source, 'native')
	})
})

// ── /team-tasks：截断必须看得见 ──────────────────────────────────────────────

describe('/team-tasks：字段级的按条数截断必须在载荷里看得见', () => {
	const ctxWith = (rows) => ({
		fs: makeFs(),
		get: (name) =>
			name === 'agentTeams'
				? { listTasks: () => rows }
				: name === 'agents'
					? { get: () => (rows === null ? undefined : 'lead-agent') }
					: undefined,
		logger: { warn() {} },
	})

	test('20 条依赖只回前 16 条：truncations 带上 shown / total；截断读数不进告警（卡片自己说）', async () => {
		const blockedBy = Array.from({ length: 20 }, (unused, index) => `task-${index + 100}`)
		const out = await call('handleTeamTasks', '/company-board/api/team-tasks?session=sess-1', ctxWith([
			{ id: 'task-1', revision: 1, subject: '改 A', status: 'pending', ready: false, blockedBy, writeScopes: ['a'], writeScopeWarnings: [] },
		]))
		assert.equal(out.status, 200, JSON.stringify(out.payload).slice(0, 200))
		assert.equal(out.payload.available, true)
		const row = out.payload.rows[0]
		assert.equal(row.blockedBy.length, 16, '照旧只回前 16 条（载荷要有界）')
		// **行形状不许被这批读数改动**：截断读数走载荷（行形状另有自检逐字钉住）。
		// task-14 起行上多一格 `package`（任务包读数，规格要求随行下发）；原生那几格一个不少。
		assert.deepEqual(
			Object.keys(row).sort(),
			['blockedBy', 'description', 'id', 'ownerName', 'package', 'ready', 'revision', 'status', 'subject', 'writeScopeWarnings', 'writeScopes'],
			'行形状不变，截断读数走 truncations',
		)
		assert.deepEqual(
			out.payload.truncations,
			[{ id: 'task-1', field: 'blockedBy', shown: 16, total: 20, limit: 16 }],
			'逐行的 shown / total 要原样给：' + JSON.stringify(out.payload.truncations),
		)
		// 字段截断的读数只在 `truncations`（面板按卡印「只列了前 N 条（共 M 条）」）；
		// 不往 warnings 里塞给实现者看的说明 —— 那会原样显示在列表底部，变成用户的噪音。
		assert.deepEqual(
			out.payload.warnings.filter((line) => line.includes('按条数截断') || line.includes('truncations') || line.includes('面板要按它')),
			[],
			'截断读数不许写成告警/开发说明：' + JSON.stringify(out.payload.warnings),
		)
	})

	test('没有截断时 truncations 是空数组、也不加那条告警（不许拿它当常驻噪音）', async () => {
		const out = await call('handleTeamTasks', '/company-board/api/team-tasks?session=sess-1', ctxWith([
			{ id: 'task-2', revision: 1, subject: '改 B', status: 'pending', ready: true, blockedBy: ['task-1'], writeScopes: [], writeScopeWarnings: [] },
		]))
		assert.deepEqual(out.payload.truncations, [], '没截断就是空的：' + JSON.stringify(out.payload.truncations))
		assert.ok(!out.payload.warnings.some((line) => line.includes('按条数截断')), '不许无中生有一条告警')
	})

	test('非标量元素被整形丢掉也算"少了"：shown 要照实际回来的条数给', async () => {
		// `asScalarArray` 只留标量 ⇒ 元素里混一个对象时，回来的条数会比 total 少，但并没有碰到 16 条上限。
		const out = await call('handleTeamTasks', '/company-board/api/team-tasks?session=sess-1', ctxWith([
			{ id: 'task-3', revision: 1, subject: '改 C', status: 'pending', ready: true, blockedBy: ['task-1', { nested: true }], writeScopes: [], writeScopeWarnings: [] },
		]))
		assert.equal(out.payload.rows[0].blockedBy.length, 1)
		assert.deepEqual(
			out.payload.truncations,
			[{ id: 'task-3', field: 'blockedBy', shown: 1, total: 2, limit: 16 }],
			'少了就要说出来（不论是因为上限还是因为形状）：' + JSON.stringify(out.payload.truncations),
		)
	})
})

// ── 技能写入：三条路径同一条「先暂存再改名 + 失败清理」 ───────────────────────

describe('技能写入的回滚：失败之后目标目录不存在、残骸不留、重试不被自己挡住', () => {
	/** 注入一次 `writeFileSync` 失败：在子进程里先补 `node:fs`，再装载被测模块。 */
	const runWithWriteFailure = (script, env) => {
		const dir = mkdtempSync(join(tmpdir(), 'gate-skill-'))
		mkdirSync(join(dir, '.ops'), { recursive: true })
		writeFileSync(
			join(dir, 'patch.cjs'),
			"const fs = require('node:fs')\nfs.writeFileSync = () => { throw new Error('注入的写失败') }\n",
		)
		writeFileSync(
			join(dir, 'run.mjs'),
			`import { createSkill, importSkill } from ${JSON.stringify(SKILL_WRITE_URL)}\n` +
				`const out = ${script}\n` +
				`process.stdout.write(JSON.stringify(out))\n`,
		)
		const result = spawnSync(process.execPath, ['--require', join(dir, 'patch.cjs'), join(dir, 'run.mjs')], {
			cwd: ROOT,
			encoding: 'utf8',
			env: { ...process.env, ...env },
		})
		assert.equal(result.status, 0, `子进程要正常退出：${result.stderr ?? ''}`)
		return JSON.parse(result.stdout)
	}
	const skillRootOf = (workspace) => join(workspace, '.dsh', 'skills')

	test('createSkill：写失败后目标目录**不存在**、暂存目录也被清掉，随后重试能成功', async () => {
		const { createSkill } = await import(SKILL_WRITE_URL)
		const ws = mkdtempSync(join(tmpdir(), 'gate-skill-ws-'))
		mkdirSync(join(ws, '.ops'), { recursive: true })
		const failed = runWithWriteFailure(
			'createSkill({ kind: "project", workspace: process.env.GATE_FAIL_WS, name: "injected-fail", description: "d", body: "b" })',
			{ GATE_FAIL_WS: ws },
		)
		assert.equal(failed.ok, false, '写失败要如实报失败：' + JSON.stringify(failed))
		assert.match(failed.reason, /写文件失败/, '理由要说清是写失败：' + failed.reason)
		const root = skillRootOf(ws)
		const target = join(root, 'injected-fail')
		assert.equal(existsSync(target), false, '失败后目标目录**不许**留下（否则它会被"已存在"的守卫当成一份技能）')
		const leftovers = existsSync(root) ? readdirSync(root).filter((name) => name.startsWith('injected-fail.')) : []
		assert.deepEqual(leftovers, [], '暂存目录也要清掉：' + JSON.stringify(leftovers))
		// 这一条是原症状：上一版的空目录留在原地，而下一行的守卫是"已存在就不许重试"。
		const retry = createSkill({ kind: 'project', workspace: ws, name: 'injected-fail', description: 'd', body: 'b' })
		assert.equal(retry.ok, true, '失败之后重试必须能过（不再被上一次的残骸挡住）：' + JSON.stringify(retry))
		assert.ok(readFileSync(join(target, 'SKILL.md'), 'utf8').includes('name: injected-fail'), '重试要真的落成一份技能')
	})

	test('importSkill（单个 .md）写失败后暂存目录也清掉，技能根里不留 `.importing-<pid>`', async () => {
		const ws = mkdtempSync(join(tmpdir(), 'gate-skill-ws-'))
		mkdirSync(join(ws, '.ops'), { recursive: true })
		const source = join(ws, 'source-skill.md')
		writeFileSync(source, '# 一份技能\n')
		const failed = runWithWriteFailure(
			'importSkill({ kind: "project", workspace: process.env.GATE_FAIL_WS, source: process.env.GATE_FAIL_SRC })',
			{ GATE_FAIL_WS: ws, GATE_FAIL_SRC: source },
		)
		assert.equal(failed.ok, false, '写失败要如实报失败：' + JSON.stringify(failed))
		const root = skillRootOf(ws)
		const leftovers = existsSync(root) ? readdirSync(root).filter((name) => name.includes('.importing-')) : []
		assert.deepEqual(leftovers, [], '暂存目录要清掉（对照 importSkillFiles 一直是清的）：' + JSON.stringify(leftovers))
		assert.equal(existsSync(join(root, 'source-skill')), false, '目标目录不许留下')
	})

	test('skillRootLabel 从 skillRootOf 派生：显示的那个根就是真正写入的那个根', async () => {
		const { skillRootLabel, skillRootOf } = await import(SKILL_WRITE_URL)
		const previous = process.env.DSH_HOME
		try {
			process.env.DSH_HOME = '/tmp/gate-dsh-home-probe'
			assert.equal(skillRootOf('user'), '/tmp/gate-dsh-home-probe/skills')
			assert.match(skillRootLabel('user'), /\/tmp\/gate-dsh-home-probe\/skills/, '标签要带上真正那个根：' + skillRootLabel('user'))
			assert.ok(!skillRootLabel('user').includes('~/.dsh/skills'), '不许再硬编码 ~/.dsh/skills（DSH_HOME 优先）')
			assert.match(skillRootLabel('project'), /\.dsh\/skills/, '项目级根照旧：' + skillRootLabel('project'))
		} finally {
			if (previous === undefined) delete process.env.DSH_HOME
			else process.env.DSH_HOME = previous
		}
	})
})

// ── 分发面：引用到的路径必须真的存在 ───────────────────────────────────────

describe('分发面的引用：指向的那份基线路径要真的在包里', () => {
	test('不再指 team/skills/...，README 指的 team/BASELINE.md 存在', () => {
		const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
		const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
		assert.ok(!patch.includes('team/skills/team-playbooks/references/TEAM-BASELINE.md'), '那条不存在的路径不许再出现')
		assert.ok(!existsSync(join(ROOT, 'team', 'skills')), '现场确实没有 team/skills（这条断言的依据）')
		assert.ok(readme.includes('team/BASELINE.md'), '门面要指向包内那份基线')
		assert.ok(existsSync(join(ROOT, 'team', 'BASELINE.md')), '指的那份文件要真的存在')
	})
})

// ── 路由兜底：未匹配的写请求不许抛 ───────────────────────────────────────────

describe('路由兜底：未匹配的 POST 要回一句可读的 405，而不是抛', () => {
	/**
	 * 把**真路由**挂起来：`apply` 会把前缀 handler 交给宿主（`webServer.register`），
	 * 这里把它截下来直接调 —— 于是测的是那条 route 上的真实分支，而不是某个复刻件。
	 */
	async function mountedRoute() {
		const { apply, ROUTE_PATH } = await import(HOST)
		const specs = []
		// U-11：没有宿主登录凭据服务时写面一律 403（fail-closed），405 兜底测不到了。
		// 这一组测的是**过了访问检查之后**的路由兜底，所以给一个放行的 `connection`（判定本身在下一组）。
		const services = { connection: { requestRejection: () => undefined } }
		const base = {
			get: (name) => services[name],
			effect: (fn) => {
				const disposer = typeof fn === 'function' ? fn() : undefined
				return () => {
					if (typeof disposer === 'function') disposer()
				}
			},
			inject: () => () => {},
			on: () => () => {},
			logger: { warn() {}, info() {} },
			webServer: {
				get: () => null,
				post: () => null,
				register: (spec) => {
					specs.push(spec)
					return () => {}
				},
			},
		}
		// 真的 cordis ctx 上 `inject` 里声明过的服务是属性、其余走 `ctx.get`：两种读法都支持。
		const ctx = new Proxy(base, {
			get: (target, key) => (typeof key === 'string' && !Reflect.has(target, key) ? services[key] : Reflect.get(target, key)),
		})
		apply(ctx, {})
		const spec = specs.find((entry) => entry.path === ROUTE_PATH)
		assert.ok(spec !== undefined, '前缀路由要挂上：' + specs.map((entry) => entry.path).join('、'))
		return spec
	}

	/** 打一条真请求进去；handler 抛出来的异常不许被这里吞掉（那正是"崩溃路径"的样子）。 */
	async function hit(handler, method, url) {
		const { res, captured } = makeRes()
		await handler({ method, url, headers: { host: '127.0.0.1:19387' } }, res)
		return { status: captured.status, payload: captured.body === '' ? null : JSON.parse(captured.body) }
	}

	test('POST 到未匹配的路径：可读的 405（退回旧实现会抛 ReferenceError ⇒ 这条红）', async () => {
		const spec = await mountedRoute()
		const out = await hit(spec.handler, 'POST', '/company-board/api/not-a-real-endpoint')
		assert.equal(out.status, 405, '要回 405（抛出去在宿主侧就是一次 500）：' + JSON.stringify(out.payload))
		assert.equal(out.payload.ok, false)
		assert.match(out.payload.error, /GET/, '理由要说出这条面收什么方法：' + out.payload.error)
		assert.ok(!String(out.payload.error).includes('DECIDE'), '文案里不许再拼那个不存在的标识符：' + out.payload.error)
		// 静态面一起钉：那句话不许再引用它（只钉行为的话，换一处再拼一次仍然绿）。
		assert.ok(!readFileSync(HOST, 'utf8').includes('DECIDE_PATH'), '源码里不许再有 DECIDE_PATH')
	})

	test('POST 到**存在**的那条只读路径：也是 405，绝不被当成一次读答成 200', async () => {
		// 这一条钉的是"别把兜底分支删掉了事"：删掉之后写方法会落进下面的读路径，
		// 于是 `POST /company-board/api/board` 会被当成一次读 —— 静默接受写方法比回错码更坏。
		const spec = await mountedRoute()
		for (const url of ['/company-board/api', '/company-board/api/board']) {
			const out = await hit(spec.handler, 'POST', url)
			assert.equal(out.status, 405, `${url} 上的写方法要回 405：` + JSON.stringify(out.payload))
		}
	})

	test('GET 照旧走读路径：兜底那一改不许动到只读面', async () => {
		// 无工作区参数 + 没有可回落的工作区 ⇒ 503（"没有可读的工作区"那一句），
		// 关键是它**没有**变成 405 —— 方法判定与读路径的先后关系没被改坏。
		const spec = await mountedRoute()
		const out = await hit(spec.handler, 'GET', '/company-board/api/status')
		assert.equal(out.status, 503, '读端点照旧走它自己那条：' + JSON.stringify(out.payload))
		assert.equal(out.payload.ok, false)
	})
})

// ── 访问检查：宿主的连接服务说了算 ─────────────────────────────────────────────

describe('访问检查：宿主 `connection.requestRejection` 优先，缺了才回落到本机同源', () => {
	/**
	 * 挂上**真路由**，并把 `connection` 服务塞进 ctx（`ctx.get('connection')` 读的就是它）。
	 * @param connection - 假的连接服务；`undefined` = 老宿主没有这个服务。
	 * @returns 前缀路由的 spec。
	 */
	async function mountedRoute(connection) {
		const { apply, ROUTE_PATH } = await import(HOST)
		const specs = []
		const services = { connection: connection }
		const base = {
			get: (name) => services[name],
			effect: (fn) => {
				const disposer = typeof fn === 'function' ? fn() : undefined
				return () => {
					if (typeof disposer === 'function') disposer()
				}
			},
			inject: () => () => {},
			on: () => () => {},
			logger: { warn() {}, info() {} },
			webServer: {
				get: () => null,
				post: () => null,
				register: (spec) => {
					specs.push(spec)
					return () => {}
				},
			},
		}
		const ctx = new Proxy(base, {
			get: (target, key) => (typeof key === 'string' && !Reflect.has(target, key) ? services[key] : Reflect.get(target, key)),
		})
		apply(ctx, {})
		const spec = specs.find((entry) => entry.path === ROUTE_PATH)
		assert.ok(spec !== undefined, '前缀路由要挂上：' + specs.map((entry) => entry.path).join('、'))
		return spec
	}

	/** 打一条请求（headers 可覆盖）：返回状态码与载荷。 */
	async function hit(handler, method, url, headers = { host: '127.0.0.1:19387' }) {
		const { res, captured } = makeRes()
		await handler({ method, url, headers }, res)
		return { status: captured.status, payload: captured.body === '' ? null : JSON.parse(captured.body) }
	}

	test('连接服务说 403 ⇒ 这条面什么都处理，直接回 403', async () => {
		const seen = []
		const spec = await mountedRoute({ requestRejection: (request) => { seen.push(request.headers); return 403 } })
		const out = await hit(spec.handler, 'GET', '/company-board/api/status')
		assert.equal(out.status, 403)
		assert.equal(out.payload.ok, false, '被拒的请求不许返回任何读数')
		assert.equal(seen.length, 1, '每条请求都要问过连接服务')
	})

	test('连接服务说 401 ⇒ 原样回 401（缺登录凭据，不是"同源不对"）', async () => {
		const spec = await mountedRoute({ requestRejection: () => 401 })
		const out = await hit(spec.handler, 'GET', '/company-board/api/status')
		assert.equal(out.status, 401)
		assert.match(out.payload.error, /凭据/, '理由要指到凭据上：' + out.payload.error)
	})

	test('连接服务放行（undefined）⇒ 照常走读路径；本机同源那条不再拦它', async () => {
		// 放行之后没有可读的工作区 ⇒ 503，关键是**不是** 403/401。
		const spec = await mountedRoute({ requestRejection: () => undefined })
		const out = await hit(spec.handler, 'GET', '/company-board/api/status')
		assert.equal(out.status, 503, '放行之后该走它自己那条：' + JSON.stringify(out.payload))
	})

	test('老宿主没有 connection 服务 ⇒ 回落到本机同源：跨站请求被拒', async () => {
		const spec = await mountedRoute(undefined)
		const crossSite = await hit(spec.handler, 'GET', '/company-board/api/status', { host: '127.0.0.1:19387', 'sec-fetch-site': 'cross-site' })
		assert.equal(crossSite.status, 403, '跨站 + 没有连接服务 ⇒ 403')
		const foreignHost = await hit(spec.handler, 'GET', '/company-board/api/status', { host: 'example.com' })
		assert.equal(foreignHost.status, 403, 'Host 不是本机 ⇒ 403')
		const loopback = await hit(spec.handler, 'GET', '/company-board/api/status', { host: '127.0.0.1:19387' })
		assert.equal(loopback.status, 503, '本机同源 ⇒ 放行（走到读路径）')
	})

	test('连接服务自己抛错 ⇒ 不变成 500，回落到本机同源', async () => {
		const spec = await mountedRoute({ requestRejection: () => { throw new Error('boom') } })
		const ok = await hit(spec.handler, 'GET', '/company-board/api/status', { host: '127.0.0.1:19387' })
		assert.equal(ok.status, 503, '抛错不许把整条面变成 500：' + JSON.stringify(ok.payload))
		const cross = await hit(spec.handler, 'GET', '/company-board/api/status', { host: '127.0.0.1:19387', 'sec-fetch-site': 'cross-site' })
		assert.equal(cross.status, 403, '回落后那条判定照旧生效')
	})

	// ── U-11 残余 1：没有宿主登录凭据服务时，写面 fail-closed（读面保持同源回落） ──
	// 修前：老宿主（没有 `connection`）的 POST 会穿过认证门进处理器（止于工作区解析的 503），
	// 带合法请求体与 ?workspace= 时就能写盘 —— 本机任意进程都可写。

	test('老宿主（无 connection）写面 fail-closed：POST /roles/update 403，文案点名缺凭据服务', async () => {
		const spec = await mountedRoute(undefined)
		const out = await hit(spec.handler, 'POST', '/company-board/api/roles/update', { host: '127.0.0.1:19387' })
		assert.equal(out.status, 403, '没有凭据服务时写方法不许放行：' + JSON.stringify(out.payload))
		assert.equal(out.payload.ok, false)
		assert.match(out.payload.error, /登录凭据服务/, '要指名缺的是什么服务：' + out.payload.error)
		assert.match(out.payload.error, /写面一律拒绝/, '要说清判定是写面 fail-closed：' + out.payload.error)
		assert.ok(!out.payload.error.includes('仅接受本机同源请求'), '不许把"没凭据服务"说成"跨站"：' + out.payload.error)
	})

	test('老宿主（无 connection）写面 fail-closed：POST /memory/retire 同样 403', async () => {
		const spec = await mountedRoute(undefined)
		const out = await hit(spec.handler, 'POST', '/company-board/api/memory/retire', { host: '127.0.0.1:19387' })
		assert.equal(out.status, 403, '记忆写面也不许在无凭据服务时放行：' + JSON.stringify(out.payload))
		assert.match(out.payload.error, /写面一律拒绝/)
	})

	test('老宿主（无 connection）读面未被误伤：本机同源 GET /status 仍是 503（进入读路径）', async () => {
		// 503 = 过了认证门、走到读路径但工作区解析不出来；关键**不是** 403/401。
		const spec = await mountedRoute(undefined)
		const out = await hit(spec.handler, 'GET', '/company-board/api/status', { host: '127.0.0.1:19387' })
		assert.equal(out.status, 503, '读面照旧走同源回落：' + JSON.stringify(out.payload))
		assert.equal(out.payload.ok, false)
	})

	test('connection.requestRejection 抛错 ⇒ 写方法 403（不再回落放行），读方法仍回落', async () => {
		const spec = await mountedRoute({ requestRejection: () => { throw new Error('boom') } })
		const write = await hit(spec.handler, 'POST', '/company-board/api/roles/update', { host: '127.0.0.1:19387' })
		assert.equal(write.status, 403, '判定失败不许当成通过（写面）：' + JSON.stringify(write.payload))
		assert.match(write.payload.error, /访问检查失败/)
		const read = await hit(spec.handler, 'GET', '/company-board/api/status', { host: '127.0.0.1:19387' })
		assert.equal(read.status, 503, '读方法仍走同源回落（不误伤老宿主读面）：' + JSON.stringify(read.payload))
	})

	// ── 0.3.0：`admit` 存在但插件**不调用它**（Guard + 启动安全），只做本机同源围栏 ──
	test('0.3.0 宿主：有 admit 也不调用它；同源写面放行到业务分支', async () => {
		let admitted = 0
		const spec = await mountedRoute({ admit: () => { admitted += 1; return { peer: { dispose: async () => {} } } } })
		const out = await hit(spec.handler, 'POST', '/company-board/api/roles/update', { host: '127.0.0.1:19387' })
		assert.equal(admitted, 0, 'admit 是启动期硬依赖（connection.authentication）的来源，插件不调它')
		assert.equal(out.status, 503, '同源写面应进业务分支（这里没有 workspace ⇒ 503）：' + JSON.stringify(out.payload))
	})

	test('0.3.0 宿主：跨站写面仍 403（同源围栏保留）', async () => {
		const spec = await mountedRoute({ admit: () => ({ peer: { dispose: async () => {} } }) })
		const out = await hit(spec.handler, 'POST', '/company-board/api/roles/update', { host: '127.0.0.1:19387', 'sec-fetch-site': 'cross-site' })
		assert.equal(out.status, 403)
		assert.match(out.payload.error, /同源/)
	})

	test('0.3.0 宿主：没有连接服务时写面仍 fail-closed（U-11 不放松）', async () => {
		const spec = await mountedRoute(undefined)
		const out = await hit(spec.handler, 'POST', '/company-board/api/roles/update', { host: '127.0.0.1:19387' })
		assert.equal(out.status, 403)
		assert.match(out.payload.error, /登录凭据服务/)
	})
})

// ── U-23a SEC-07：宿主入口不再有子进程能力（删未使用的 spawn 导入） ─────────

test('宿主入口零 `child_process` 引用：不再有未使用的 spawn 导入（SEC-07）', () => {
	const source = readFileSync(HOST, 'utf8')
	assert.equal(source.includes('child_process'), false, '宿主入口不许再出现 child_process')
	assert.ok(!/import\s*\{[^}]*\bspawn\b[^}]*\}\s*from/.test(source), '也不许换一种写法再导回来')
})

test('连接服务只在 ctx 属性上（`ctx.get` 读不到）也认 —— 官方插件就是直接取属性的', async () => {
	const { apply, ROUTE_PATH } = await import(HOST)
	const specs = []
	let asked = 0
	const base = {
		// `ctx.get` 读不到 connection（服务没注册在能按名取的那一层）
		get: () => undefined,
		// 但它挂在 ctx 属性上 —— `dsh-host-open-in-app` 用的就是 `Reflect.get(ctx, 'connection')`
		connection: { requestRejection: () => { asked += 1; return 403 } },
		effect: (fn) => {
			const disposer = typeof fn === 'function' ? fn() : undefined
			return () => {
				if (typeof disposer === 'function') disposer()
			}
		},
		inject: () => () => {},
		on: () => () => {},
		logger: { warn() {}, info() {} },
		webServer: { get: () => null, post: () => null, register: (spec) => { specs.push(spec); return () => {} } },
	}
	apply(base, {})
	const spec = specs.find((entry) => entry.path === ROUTE_PATH)
	const { res, captured } = makeRes()
	await spec.handler({ method: 'GET', url: '/company-board/api/status', headers: { host: '127.0.0.1:19387' } }, res)
	assert.equal(asked, 1, '属性形态的连接服务也要被问到')
	assert.equal(captured.status, 403)
})
