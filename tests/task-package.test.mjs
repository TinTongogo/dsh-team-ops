#!/usr/bin/env node
/**
 * 任务包 v1（报告 §4）：`<!-- team-task:v1 {json} -->` 块的解析、写前校验、
 * query / get 回执、面板协作读数的精确计数、收口 `reviewRequired`。
 *
 * 两层用例：
 *   · 纯函数（解析 / 字段形状）—— 逐条钉住"合法、非法、缺失、多行、坏 JSON、超长、路径越界"；
 *   · 走 `board_task` 真 handler（register / edit / query / get / complete）—— 钉住"非法输入不写盘"、
 *     "edit 保留块"、"坏块不丢任务"、"reviewRequired 与关联复核卡"。
 */
import { beforeEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resetIsolatedHome } from './isolate.mjs'
import { collabMetricsOf } from '../lib/collab.js'
import { TASK_PACKAGE_MAX_BYTES, parseTaskPackage, readTaskPackage, validateTaskPackage } from '../lib/task-package.js'
import { nativeBoardTask } from '../team/gate/board-task.js'

beforeEach(resetIsolatedHome)

/** 合法任务包（"合法"只有这一处定义，下面各条只改自己关心的那一格）。 */
const VALID_PACKAGE = {
	priority: 'P1',
	acceptance: ['npm test 全绿', 'reviewer 复核 0 阻断'],
	artifact: { form: 'code', paths: ['lib/task-package.js'] },
	evidence: 'npm test 退出码 0',
}

/** 拼一个单行块（`pretty: true` 则 JSON 跨行 —— 多行块与单行块必须同样认）。 */
function blockOf(pkg = VALID_PACKAGE, { pretty = false } = {}) {
	return `<!-- team-task:v1 ${JSON.stringify(pkg, null, pretty ? 2 : undefined)} -->`
}

/** 真文件系统之上的最小 `ctx.fs`（与其余自检同一套方法名）。 */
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
			mkdirSync(dirname(pathOf(target)), { recursive: true })
			writeFileSync(pathOf(target), data)
		},
		processPath(target) {
			return pathOf(target)
		},
	}
}

/**
 * 原生任务板的**最小假件**：只实现 `board_task` 真会用到的四个方法。
 * 状态机照原生：claim 只从 pending、complete 只从 in_progress、CAS 对不上即拒。
 */
function nativeBoard() {
	const tasks = new Map()
	let seq = 0
	const viewOf = (task) => ({
		id: task.id,
		revision: task.revision,
		subject: task.subject,
		description: task.description,
		status: task.status,
		blockedBy: [],
		writeScopes: [],
		...(task.ownerName === undefined ? {} : { ownerName: task.ownerName }),
		ready: task.status === 'pending',
	})
	return {
		tasks,
		/** 直接塞一条（模拟"原生 `team_task_create` 建的 / 迁移期的旧任务"，不经过 board_task 校验）。 */
		seed(task) {
			tasks.set(task.id, { revision: 1, blockedBy: [], writeScopes: [], ...task })
			return viewOf(tasks.get(task.id))
		},
		service: {
			async createTask(_caller, request) {
				const created = { id: 'task-' + String(++seq), revision: 1, subject: request.subject, description: request.description, status: 'pending' }
				tasks.set(created.id, created)
				return viewOf(created)
			},
			getTask: (_caller, id) => {
				const found = tasks.get(id)
				if (found === undefined) throw new Error(`team task "${id}" not found`)
				return viewOf(found)
			},
			listTasks: () => [...tasks.values()].map(viewOf),
			async updateTask(_caller, request) {
				const current = tasks.get(request.taskId)
				if (current === undefined) throw new Error(`team task "${request.taskId}" not found`)
				if (request.expectedRevision !== current.revision) throw new Error(`team task "${request.taskId}" revision mismatch`)
				let next
				switch (request.action) {
					case 'claim':
						if (current.status !== 'pending') throw new Error('only a pending task can be claimed')
						next = { ...current, status: 'in_progress', ownerName: 'lead' }
						break
					case 'complete':
						if (current.status !== 'in_progress') throw new Error('only an in-progress task can complete')
						next = { ...current, status: 'completed' }
						break
					case 'reopen':
						next = { ...current, status: 'pending', ownerName: undefined }
						break
					case 'edit':
						next = {
							...current,
							...(request.subject === undefined ? {} : { subject: request.subject }),
							...(request.description === undefined ? {} : { description: request.description }),
						}
						break
					default:
						throw new Error(`unknown action "${String(request.action)}"`)
				}
				next.revision = current.revision + 1
				next.id = current.id
				tasks.set(next.id, next)
				return viewOf(next)
			},
		},
	}
}

/** 一套能真跑 `board_task` 的环境：假原生任务板 + 真工作区（交接快照会落 `.ops/handoff.json`）。 */
function makeEnv() {
	const workspace = mkdtempSync(join(tmpdir(), 'team-ops-task-package-'))
	mkdirSync(join(workspace, '.ops'), { recursive: true })
	const native = nativeBoard()
	const ctx = {
		fs: makeFs(),
		logger: { warn() {} },
		get: (name) => (name === 'agentTeams' ? native.service : undefined),
	}
	const agent = { id: 'session-lead', session: { header: { id: 'session-lead', cwd: workspace } } }
	const exec = { workspace, agent }
	return { workspace, native, ctx, exec, board: (args) => nativeBoardTask(ctx, exec, args) }
}

// ── 纯函数：解析 ─────────────────────────────────────────────────────────────

describe('任务包 v1 解析：单行 / 多行 / 缺失 / 坏 JSON / 超长', () => {
	test('合法单行块：解析出对象、packageMissing 为 false，嵌套 JSON 照常认', () => {
		const info = readTaskPackage(`背景说明。\n${blockOf({ ...VALID_PACKAGE, meta: { nested: { ok: true } } })}\n后续说明。`)
		assert.equal(info.present, true)
		assert.equal(info.parsed, true)
		assert.equal(info.ok, true, '嵌套 JSON 不该让整块判坏：' + JSON.stringify(info.errors))
		assert.equal(info.packageMissing, false)
		assert.equal(info.package.priority, 'P1')
		assert.deepEqual(info.package.acceptance, VALID_PACKAGE.acceptance)
		assert.equal(info.package.artifact.form, 'code')
		assert.ok(
			info.warnings.some((line) => line.includes('meta')),
			'v1 之外的字段只告警、不拦：' + JSON.stringify(info.warnings),
		)
	})

	test('多行块（JSON 跨行）与单行块同结论', () => {
		const single = readTaskPackage(blockOf())
		const multi = readTaskPackage(`前文\n${blockOf(VALID_PACKAGE, { pretty: true })}\n后文`)
		assert.equal(multi.parsed, true, '多行块必须认：' + JSON.stringify(multi.errors))
		assert.equal(multi.ok, true)
		assert.deepEqual(multi.package, single.package, '单行与多行的解析结果要一致')
		assert.equal(parseTaskPackage(blockOf(VALID_PACKAGE, { pretty: true })).parsed, true)
	})

	test('无块：packageMissing 为 true，但**不是**错误（旧任务不拒）', () => {
		const info = readTaskPackage('产物形态：判断；验收判据：跑 npm test')
		assert.equal(info.present, false)
		assert.equal(info.parsed, false)
		assert.equal(info.packageMissing, true)
		assert.deepEqual(info.errors, [], '没有块不算"非法输入"：' + JSON.stringify(info.errors))
	})

	test('坏 JSON：只回可读原因、不抛，任务不丢', () => {
		const info = readTaskPackage('<!-- team-task:v1 {"priority":"P1",} -->')
		assert.equal(info.present, true)
		assert.equal(info.parsed, false)
		assert.equal(info.packageMissing, true)
		assert.ok(info.errors.length > 0, '坏 JSON 要给原因')
		assert.match(info.errors.join('\n'), /解析失败/)
		assert.match(info.warnings.join('\n'), /解析失败/, '同一句原因也要看得见（warnings）')
		// 不是注释块 / 没有闭合：同样只回原因，不抛
		assert.match(readTaskPackage('team-task:v1 {"priority":"P1"}').errors.join('\n'), /不在 .*注释块/)
		assert.match(readTaskPackage('<!-- team-task:v1 {"priority":"P1"}').errors.join('\n'), /没有闭合/)
	})

	test('超长块（> 2KB）：拒写并说清超了多少', () => {
		const huge = blockOf({ ...VALID_PACKAGE, evidence: 'x'.repeat(TASK_PACKAGE_MAX_BYTES + 100) })
		const info = readTaskPackage(huge)
		assert.equal(info.parsed, false)
		assert.equal(info.packageMissing, true)
		assert.match(info.errors.join('\n'), /2KB/)
		// 边界：正好压在上限内的块照收
		const short = blockOf({ ...VALID_PACKAGE, origin: 'HD-047' })
		assert.equal(readTaskPackage(short).ok, true)
	})
})

// ── 纯函数：字段形状 ─────────────────────────────────────────────────────────

describe('任务包 v1 校验：必填 4 项、推荐项、路径越界', () => {
	test('必填 4 项：缺一项都不合法，且原因点名是哪一项', () => {
		for (const [field, needle] of [
			['priority', 'priority'],
			['acceptance', 'acceptance'],
			['artifact', 'artifact'],
			['evidence', 'evidence'],
		]) {
			const pkg = { ...VALID_PACKAGE }
			delete pkg[field]
			const checked = validateTaskPackage(pkg)
			assert.equal(checked.ok, false, `缺 ${field} 要判非法`)
			assert.ok(checked.errors.some((line) => line.includes(needle)), `${field} 的原因要点名它：` + JSON.stringify(checked.errors))
		}
	})

	test('非法枚举与条数：priority / artifact.form / acceptance / evidence 只写"已完成"', () => {
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, priority: 'P9' }).ok, false, 'P0–P3 之外要拒')
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, priority: 'p1' }).ok, false, '取值区分大小写')
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, artifact: { form: 'video', paths: ['x'] } }).ok, false)
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, acceptance: [] }).ok, false, '0 条要拒')
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, acceptance: ['1', '2', '3', '4', '5', '6'] }).ok, false, '6 条要拒')
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, acceptance: ['好的', ''] }).ok, false, '空白条目要拒')
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, evidence: '已完成' }).ok, false, 'evidence 不能只写"已完成"')
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, review: 'Reviewer_1' }).ok, false, 'review 必须是角色 id 或 none')
	})

	test('artifact.paths：必须工作区相对、不许绝对路径与 .. 越界', () => {
		for (const bad of ['../secret.md', 'docs/../../etc/passwd', '/etc/passwd', '~/notes.md', 'C:\\Windows\\x', 'C:/x']) {
			const checked = validateTaskPackage({ ...VALID_PACKAGE, artifact: { form: 'doc', paths: [bad] } })
			assert.equal(checked.ok, false, `越界落点要拒：${bad}`)
			assert.ok(checked.errors.some((line) => line.includes('paths')), `原因要点到 paths：${bad} → ${JSON.stringify(checked.errors)}`)
		}
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, artifact: { form: 'doc', paths: ['docs/team/tasks/x.md', 'lib/x.js'] } }).ok, true, '正常相对路径要放行')
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, artifact: { form: 'none', paths: [] } }).ok, true, 'form=none 允许空落点')
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, artifact: { form: 'code', paths: [] } }).ok, false, 'form 非 none 时落点不能为空')
	})

	test('推荐项形状：review=none / due / origin / needs 逐条校验；原生字段不许写进块', () => {
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, review: 'none' }).ok, true)
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, review: 'reviewer' }).ok, true)
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, due: '2026-12-09' }).ok, true)
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, due: '2026-13-01' }).ok, false, '不存在的月份要拒')
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, due: '2026/12/09' }).ok, false, '形状必须是 YYYY-MM-DD')
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, origin: 'HD-047 / P-20261206-191c' }).ok, true)
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, origin: '' }).ok, false, 'origin 给了就不能是空串')
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, needs: ['人确认开关注入位置'] }).ok, true)
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, needs: ['ok', ''] }).ok, false, 'needs 里空白条目要拒')
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, needs: '等人裁决' }).ok, false, 'needs 必须是数组')
		// 原生字段由原生拥有：写进块就是第二本账
		for (const owned of ['subject', 'status', 'owner', 'blockedBy', 'writeScopes']) {
			assert.equal(validateTaskPackage({ ...VALID_PACKAGE, [owned]: 'x' }).ok, false, `原生字段 ${owned} 不许写进块`)
		}
	})
})

// ── 走 `board_task`：register / edit / query / get / complete ─────────────────

describe('任务包 v1 走看板：写前校验、坏块不丢任务、edit 保留块', () => {
	test('register 合法块：回执带 package，get 读回来一致', async () => {
		const env = makeEnv()
		const created = await env.board({ action: 'register', subject: '带任务包的任务', description: `目标：做一件事。\n${blockOf()}` })
		assert.equal(created.ok, true, JSON.stringify(created).slice(0, 300))
		assert.equal(created.packageMissing, false)
		assert.equal(created.package.priority, 'P1')
		const got = await env.board({ action: 'get', id: created.task.id })
		assert.equal(got.ok, true)
		assert.equal(got.packageMissing, false)
		assert.deepEqual(got.package, created.package, 'get 回执的 package 要与写进去的一致')
	})

	test('register 坏 JSON：不写盘，回执给可读原因', async () => {
		const env = makeEnv()
		const refused = await env.board({ action: 'register', subject: '坏块', description: '<!-- team-task:v1 {"priority":"P1",} -->' })
		assert.equal(refused.ok, false, JSON.stringify(refused))
		assert.match(refused.error, /没有写盘/, '要说清没写：' + refused.error)
		assert.match(refused.error, /解析失败/, '要给可读原因：' + refused.error)
		assert.equal(env.native.tasks.size, 0, '非法输入一个字节都不许落')
	})

	test('register 非法枚举 / 路径越界：同样不写盘', async () => {
		const env = makeEnv()
		const badPriority = await env.board({ action: 'register', subject: 'P9', description: blockOf({ ...VALID_PACKAGE, priority: 'P9' }) })
		assert.equal(badPriority.ok, false, JSON.stringify(badPriority))
		const badPath = await env.board({
			action: 'register',
			subject: '越界',
			description: blockOf({ ...VALID_PACKAGE, artifact: { form: 'doc', paths: ['../escape.md'] } }),
		})
		assert.equal(badPath.ok, false, JSON.stringify(badPath))
		assert.match(badPath.error, /paths/, '路径越界的回执要指到 paths：' + badPath.error)
		assert.equal(env.native.tasks.size, 0, '两次都拒 ⇒ 板上零条')
	})

	test('register 无块：迁移期只告警、不拒（旧写法照写）', async () => {
		const env = makeEnv()
		const created = await env.board({ action: 'register', subject: '旧写法', description: '产物形态：判断；验收判据：看回执' })
		assert.equal(created.ok, true, '无块旧写法不许被拒：' + JSON.stringify(created).slice(0, 300))
		assert.equal(created.packageMissing, true)
		assert.ok(
			(created.warnings ?? []).some((line) => line.includes('迁移期只告警')),
			'要明说是迁移期告警：' + JSON.stringify(created.warnings),
		)
	})

	test('edit 保留块：只改 subject 时包不动；改 description 时换新包；新包非法则不写盘', async () => {
		const env = makeEnv()
		const created = await env.board({ action: 'register', subject: '原题', description: blockOf() })
		const id = created.task.id
		const edited = await env.board({ action: 'edit', id, expected_revision: 1, subject: '改过的题' })
		assert.equal(edited.ok, true, JSON.stringify(edited).slice(0, 300))
		const afterSubject = await env.board({ action: 'get', id })
		assert.equal(afterSubject.task.subject, '改过的题')
		assert.deepEqual(afterSubject.package, created.package, '只改 subject 时任务包必须原样保留')
		// 带新包的 edit：包跟着换
		const replaced = await env.board({ action: 'edit', id, expected_revision: 2, description: blockOf({ ...VALID_PACKAGE, priority: 'P0' }) })
		assert.equal(replaced.ok, true, JSON.stringify(replaced).slice(0, 300))
		assert.equal((await env.board({ action: 'get', id })).package.priority, 'P0')
		// 带坏包的 edit：拒，且旧包一个字节都不变
		const broken = await env.board({ action: 'edit', id, expected_revision: 3, description: '<!-- team-task:v1 {"priority":"P0",} -->' })
		assert.equal(broken.ok, false, JSON.stringify(broken))
		const afterBroken = await env.board({ action: 'get', id })
		assert.equal(afterBroken.package.priority, 'P0', '被拒的 edit 不许改动 description')
		assert.equal(afterBroken.task.revision, 3, '被拒的 edit 不许推进版本号')
	})

	test('query / get：坏块不丢任务，回执带 packageMissing 与可读警告', async () => {
		const env = makeEnv()
		const bad = env.native.seed({ id: 'task-90', subject: '原生建的任务', description: '<!-- team-task:v1 {not json} -->', status: 'pending' })
		const legacy = env.native.seed({ id: 'task-91', subject: '旧任务', description: '产物形态：判断；验收判据：看回执', status: 'pending' })
		const listed = await env.board({ action: 'query' })
		assert.equal(listed.ok, true)
		assert.equal(listed.count, 2, '坏块任务也要列出来（不丢任务）')
		const row = (id) => listed.rows.find((item) => item.id === id)
		assert.equal(row(bad.id).packageMissing, true)
		assert.ok((row(bad.id).packageWarnings ?? []).some((line) => line.includes('解析失败')), '坏块要给可读警告：' + JSON.stringify(row(bad.id).packageWarnings))
		assert.equal(row(legacy.id).packageMissing, true, '无块旧任务标缺失')
		assert.equal(row(legacy.id).package, null)
		const got = await env.board({ action: 'get', id: bad.id })
		assert.equal(got.ok, true, '坏块任务要读得到')
		assert.equal(got.packageMissing, true)
	})
})

// ── 收口：reviewRequired 与关联复核卡 ────────────────────────────────────────

describe('任务包 v1 收口：reviewRequired 与 evidence 告警', () => {
	test('review 非 none 且无复核卡 ⇒ 回 reviewRequired 与可读下一步；建了关联卡之后不再报', async () => {
		const env = makeEnv()
		const created = await env.board({ action: 'register', subject: '要复核的实现', description: blockOf({ ...VALID_PACKAGE, review: 'reviewer' }) })
		const id = created.task.id
		const claimed = await env.board({ action: 'claim', id, expected_revision: 1 })
		assert.equal(claimed.ok, true, JSON.stringify(claimed).slice(0, 300))
		const done = await env.board({ action: 'complete', id, expected_revision: claimed.task.revision })
		assert.equal(done.ok, true, JSON.stringify(done).slice(0, 300))
		assert.ok(done.reviewRequired !== undefined && done.reviewRequired !== null, '有 review 且没有复核卡 ⇒ 必须回 reviewRequired：' + JSON.stringify(done))
		assert.equal(done.reviewRequired.role, 'reviewer')
		assert.equal(done.reviewRequired.task, id)
		assert.ok(String(done.reviewRequired.next).includes('board_task action=register'), '下一步要给出建卡动作：' + done.reviewRequired.next)
		// v1 **不自动建卡**：板上仍然只有这一条
		assert.equal(env.native.tasks.size, 1, '收口不许偷偷建复核卡')
		// 协调者按下一步建了关联复核卡 ⇒ 再收口一次就不再报
		await env.board({ action: 'register', subject: `复核 ${id}`, description: '复核人：reviewer-1；范围：任务包 v1 实现' })
		const reopened = await env.board({ action: 'reopen', id, expected_revision: done.task.revision })
		assert.equal(reopened.ok, true, JSON.stringify(reopened).slice(0, 300))
		const reclaimed = await env.board({ action: 'claim', id, expected_revision: reopened.task.revision })
		const doneAgain = await env.board({ action: 'complete', id, expected_revision: reclaimed.task.revision })
		assert.equal(doneAgain.ok, true, JSON.stringify(doneAgain).slice(0, 300))
		assert.equal(doneAgain.reviewRequired, undefined, '有关联复核卡之后不该再报 reviewRequired：' + JSON.stringify(doneAgain.reviewRequired))
	})

	test('review 缺省或 none ⇒ 不报 reviewRequired；无块旧任务收口只给 evidence 告警', async () => {
		const env = makeEnv()
		const plain = await env.board({ action: 'register', subject: '不用复核', description: blockOf({ ...VALID_PACKAGE, review: 'none' }) })
		await env.board({ action: 'claim', id: plain.task.id, expected_revision: 1 })
		const done = await env.board({ action: 'complete', id: plain.task.id, expected_revision: 2 })
		assert.equal(done.ok, true)
		assert.equal(done.reviewRequired, undefined)
		const legacy = await env.board({ action: 'register', subject: '旧任务', description: '只有描述' })
		await env.board({ action: 'claim', id: legacy.task.id, expected_revision: 1 })
		const legacyDone = await env.board({ action: 'complete', id: legacy.task.id, expected_revision: 2 })
		assert.equal(legacyDone.ok, true)
		assert.ok(
			(legacyDone.warnings ?? []).some((line) => line.includes('evidence') && line.includes('没有任务包')),
			'无块旧任务收口要给 evidence 相关的可读告警：' + JSON.stringify(legacyDone.warnings),
		)
	})

	test('task_metrics 的 packMissing：按块解析精确计数（有合法块才算齐）', async () => {
		const env = makeEnv()
		// 一条合法包、两条"以前用正则会被误判为齐"的纯文本、一条坏块
		await env.board({ action: 'register', subject: '合法包', description: blockOf() })
		env.native.seed({ id: 'task-90', subject: '纯文本一', description: '产物形态：判断；验收判据：跑测试', status: 'completed' })
		env.native.seed({ id: 'task-91', subject: '纯文本二', description: 'artifactForm: 规格 / acceptance: 看回执', status: 'completed' })
		env.native.seed({ id: 'task-92', subject: '坏块', description: '<!-- team-task:v1 {"priority":"P1",} -->', status: 'completed' })
		const metrics = await collabMetricsOf(env.ctx, env.exec)
		assert.equal(metrics.ok, true)
		assert.equal(metrics.tasks.total, 4)
		assert.equal(metrics.packMissing, 3, '只有那条合法包不算缺失：' + JSON.stringify(metrics))
	})
})


// ── task-13：复核 6 条建议 + 敏感信息扫描（v1.1） ───────────────────────────

describe('v1.1 建议 1：due 严格日历（Date.parse 的滚动进位不算有效）', () => {
	test('不存在的那一天被拒：非闰年 2/29、4/31；闰年 2/29 与普通日期照收', () => {
		const withDue = (due) => validateTaskPackage({ ...VALID_PACKAGE, due })
		for (const bad of ['2026-02-29', '2026-04-31', '2026-13-01', '2026-00-10']) {
			const checked = withDue(bad)
			assert.equal(checked.ok, false, `不存在 / 越界的日期要拒：${bad}`)
			assert.ok(checked.errors.some((line) => line.includes('due')), `原因要点到 due：${bad} → ${JSON.stringify(checked.errors)}`)
		}
		assert.equal(withDue('2028-02-29').ok, true, '闰年 2/29 合法')
		assert.equal(withDue('2026-12-09').ok, true, '普通日期合法')
	})
})

describe('v1.1 建议 3：坏块在前不遮蔽后面的真块（块选择口径见 task-21）', () => {
	test('坏块在前 + 合法块在后 ⇒ 认后面那个；全部坏才回第一个原因', () => {
		const brokenFirst = `举例（坏块）：\n<!-- team-task:v1 {"priority":"P1",} -->\n真块：\n${blockOf()}`
		const info = readTaskPackage(brokenFirst)
		assert.equal(info.parsed, true, '坏块不许压掉后面的真块：' + JSON.stringify(info.errors))
		assert.equal(info.ok, true)
		assert.equal(info.package.priority, 'P1')
		assert.ok(info.warnings.some((line) => line.includes('多个任务包块')), '多块要告警：' + JSON.stringify(info.warnings))
		// 只有坏块：回第一个原因（可读），不抛。
		const allBroken = '<!-- team-task:v1 {"priority":"P1",} -->\n<!-- team-task:v1 {"priority":"",} -->'
		const bad = readTaskPackage(allBroken)
		assert.equal(bad.parsed, false)
		assert.match(bad.errors.join('\n'), /解析失败/)
	})
})

// ── task-21：多块口径「取最后一个可解析块」（真块放 description 末尾） ─────────

describe('task-21 多块口径：取最后一个可解析块，真块放 description 末尾', () => {
	test('合法示例块在前 + 真块在后 ⇒ 取真块（示例哪怕放在反引号里、且恰好合法，也不压真块）', () => {
		const example = '`' + blockOf({ ...VALID_PACKAGE, priority: 'P3', origin: '写法示例' }) + '`'
		const real = blockOf({ ...VALID_PACKAGE, priority: 'P0' })
		const info = readTaskPackage(`写法示例：${example}\n\n真任务包：\n${real}`)
		assert.equal(info.parsed, true, '示例块不许压掉末尾真块：' + JSON.stringify(info.errors))
		assert.equal(info.ok, true)
		assert.equal(info.package.priority, 'P0', '必须取末尾真块：' + JSON.stringify(info.package))
		assert.ok(info.warnings.some((line) => line.includes('多个可解析的任务包块')), '多块要告警：' + JSON.stringify(info.warnings))
	})

	test('两个合法块 ⇒ 取最后一个 + warning；register 成功回执也带回 warning', async () => {
		const first = blockOf({ ...VALID_PACKAGE, priority: 'P2', origin: '第一块（示例）' })
		const last = blockOf({ ...VALID_PACKAGE, priority: 'P0', origin: '最后一个（真块）' })
		const description = `${first}\n${last}`
		const info = readTaskPackage(description)
		assert.equal(info.package.priority, 'P0', '两个合法块取最后一个')
		assert.ok(info.warnings.some((line) => line.includes('只认最后一个')), '要说明只认最后一个：' + JSON.stringify(info.warnings))
		const env = makeEnv()
		const created = await env.board({ action: 'register', subject: '两块的卡', description })
		assert.equal(created.ok, true, JSON.stringify(created).slice(0, 300))
		assert.equal(created.package.priority, 'P0', '写进看板的也必须是最后一个块：' + JSON.stringify(created.package))
		assert.ok(
			(created.warnings ?? []).some((line) => line.includes('多个可解析的任务包块')),
			'成功回执不许吞掉多块 warning：' + JSON.stringify(created.warnings),
		)
	})

	test('无块 / 只有坏块 / 坏块在前 + 真块在后：行为不变', () => {
		const none = readTaskPackage('产物形态：判断；验收判据：跑测试')
		assert.equal(none.present, false)
		assert.equal(none.packageMissing, true)
		assert.deepEqual(none.errors, [])
		const allBroken = '<!-- team-task:v1 {"priority":"P1",} -->\n<!-- team-task:v1 {"priority":"",} -->'
		const bad = readTaskPackage(allBroken)
		assert.equal(bad.parsed, false)
		assert.equal(bad.errors.length, 1, '全是坏块只回文档顺序第一个原因')
		assert.match(bad.errors.join('\n'), /解析失败/)
		const recovered = readTaskPackage(`举例（坏块）：\n<!-- team-task:v1 {"priority":"P1",} -->\n真块：\n${blockOf()}`)
		assert.equal(recovered.parsed, true)
		assert.equal(recovered.package.priority, 'P1')
	})
})

describe('v1.1 建议 4：超长块回执带真实字节数（不是 bytes: 0）', () => {
	test('超过 2KB：bytes = 实测值，且 > 上限', () => {
		const body = JSON.stringify({ ...VALID_PACKAGE, evidence: 'x'.repeat(TASK_PACKAGE_MAX_BYTES + 100) })
		const info = readTaskPackage(`<!-- team-task:v1 ${body} -->`)
		assert.equal(info.parsed, false)
		assert.equal(info.bytes, Buffer.byteLength(body, 'utf8'), 'bytes 要是实测字节数')
		assert.ok(info.bytes > TASK_PACKAGE_MAX_BYTES)
		assert.match(info.errors.join('\n'), /2KB/)
	})
})

describe('v1.1 建议 6：成功写盘回执带回解析 / 校验 warnings', () => {
	test('register 带未知字段 meta：成功回执里要见 meta 那条 warning', async () => {
		const env = makeEnv()
		const created = await env.board({ action: 'register', subject: '带未知字段', description: blockOf({ ...VALID_PACKAGE, meta: { nested: true } }) })
		assert.equal(created.ok, true, JSON.stringify(created).slice(0, 300))
		assert.equal(created.packageMissing, false)
		assert.ok(
			(created.warnings ?? []).some((line) => line.includes('meta')),
			'成功回执丢了 info.warnings：' + JSON.stringify(created.warnings),
		)
	})
	test('edit 带未知字段：成功回执同样带回 warning', async () => {
		const env = makeEnv()
		const created = await env.board({ action: 'register', subject: '原题', description: blockOf() })
		const edited = await env.board({
			action: 'edit',
			id: created.task.id,
			expected_revision: 1,
			description: blockOf({ ...VALID_PACKAGE, extraField: 'x' }),
		})
		assert.equal(edited.ok, true, JSON.stringify(edited).slice(0, 300))
		assert.ok((edited.warnings ?? []).some((line) => line.includes('extraField')), 'edit 成功回执丢了 warning：' + JSON.stringify(edited.warnings))
	})
})

describe('v1.1 建议 5：收口预读失败给可读 warning（不静默跳过检查）', () => {
	test('complete 前 get 失败但 update 成功 ⇒ warnings 说明复核 / evidence 检查未做', async () => {
		const env = makeEnv()
		const created = await env.board({ action: 'register', subject: '收口读不到', description: blockOf() })
		await env.board({ action: 'claim', id: created.task.id, expected_revision: 1 })
		const originalGet = env.native.service.getTask
		let firstGet = true
		env.native.service.getTask = (caller, id) => {
			if (firstGet) {
				firstGet = false
				throw new Error('模拟预读失败')
			}
			return originalGet(caller, id)
		}
		try {
			const done = await env.board({ action: 'complete', id: created.task.id, expected_revision: 2 })
			assert.equal(done.ok, true, JSON.stringify(done).slice(0, 300))
			assert.ok(
				(done.warnings ?? []).some((line) => line.includes('读不到') && line.includes('复核') && line.includes('evidence')),
				'收口预读失败要留下可读 warning：' + JSON.stringify(done.warnings),
			)
		} finally {
			env.native.service.getTask = originalGet
		}
	})
})

describe('v1.1 建议 2：任务板读不到时 packMissing 不冒充 0', () => {
	test('没有会话凭据 ⇒ tasks 与 packMissing 都是 null，并给原因', async () => {
		const env = makeEnv()
		const metrics = await collabMetricsOf(env.ctx, { workspace: env.workspace })
		assert.equal(metrics.tasks, null, '任务读数给 null，不给零')
		assert.equal(metrics.packMissing, null, 'packMissing 也要 null（0 会被读成"一条都不缺"）')
		assert.match(metrics.tasksReason, /会话|凭据/)
	})
})

describe('v1.1 安全口径：acceptance / evidence / origin / needs 过 SECRET_RE', () => {
	const SECRET = `sk-${'a'.repeat(24)}`

	test('四个自由文本字段命中即拒写；回执不落原值', async () => {
		const env = makeEnv()
		const cases = [
			['acceptance', { ...VALID_PACKAGE, acceptance: [`用 ${SECRET} 跑通`] }],
			['evidence', { ...VALID_PACKAGE, evidence: `token ${SECRET}` }],
			['origin', { ...VALID_PACKAGE, origin: SECRET }],
			['needs', { ...VALID_PACKAGE, needs: [SECRET] }],
		]
		for (const [field, pkg] of cases) {
			const refused = await env.board({ action: 'register', subject: `密钥 ${field}`, description: blockOf(pkg) })
			assert.equal(refused.ok, false, field + ' 命中密钥必须拒写：' + JSON.stringify(refused).slice(0, 200))
			assert.match(refused.error, /疑似密钥/, field + ' 要给可读原因：' + refused.error)
			assert.ok(!JSON.stringify(refused).includes(SECRET), field + ' 回执不许回显原值')
			assert.equal(env.native.tasks.size, 0, field + ' 命中时一个字节都不许落')
		}
		// 纯函数层逐字段也要拒（不只走 board 那条路）。
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, acceptance: [SECRET] }).ok, false)
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, evidence: SECRET }).ok, false)
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, origin: SECRET }).ok, false)
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, needs: [SECRET] }).ok, false)
	})

	test('不误伤普通文本：task-38 路径 / sk-learn 短串都合法；必填 4 项 + review 缺省即合法', () => {
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, evidence: '路径 docs/team/checkpoints/task-38--8195031f.md#L1' }).ok, true, 'task-38 里的 sk-38 不算密钥')
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, evidence: '课程 sk-learn 的笔记' }).ok, true, 'sk-learn 不足 12 字符，不算密钥')
		assert.equal(validateTaskPackage(VALID_PACKAGE).ok, true, '必填 4 项齐、review 缺省（推荐项）即合法')
		assert.equal(validateTaskPackage({ ...VALID_PACKAGE, review: 'none' }).ok, true, '复核卡自身写 review:"none" 照常合法')
	})
})
