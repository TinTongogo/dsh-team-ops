/**
 * **人的话**（U-13 S2：handler + 2 个注册块从门面入口抽出）。
 *
 * 记一条 / 列一批「人的决定与约束」（目标 / 约束 / 偏好 / 否决理由）。判据与落点：
 * 账本事务经 `lib/ledger-store.js`，作用域可见性在 `lib/human-constraints.js`，
 * 协调者门在 `team/gate/coordinator.js`。本模块不另造写路径、不复制判定。
 */
import { filterWordsForView, parseScopeFilter, planWordWrite, scopesOf } from '../../lib/human-constraints.js'
import { collectionOf, commitLedger, formatId, foreignWriterWarnings, ledgerPath, nextNumber, numbersOf, optionalText, readLedger, requireEnum, requireText, transact, workspaceRootOf, writerStamp } from '../../lib/ledger-store.js'
import { recordHumanWordCandidate } from '../../lib/memory-candidates.js'
import { invalidateMemoryDigest } from '../../lib/memory-digest.js'
import { readRoster } from '../../lib/roster.js'
import { agentNameInfoOf } from '../../lib/agent-name.js'
import * as NL from '../native-layer.js'
import { coordinatorCheckOf } from './coordinator.js'
import { HUMAN_KINDS, HUMAN_KIND_LABEL, HUMAN_TEXT_MAX_CHARS, ID_PREFIX, LEDGER_FILE, LEDGER_VERSION, WRITE_BOUNDARY_HUMAN } from './state.js'
import { textTool } from './tool-shape.js'
import { listHumanWords } from './human-words-list.js'

// ── 人的话（目标 / 约束 / 偏好 / 否决理由）────────────────────────────────────

/**
 * 空「人的话」文件。只在本文件确实不在时使用。
 *
 * 这份文件**按需建立**：没有记过任何一条时文件不存在，是正常状态而非异常 ——
 * 于是「文件不在」与「文件在但读不成」必须分开读：前者是「没记过」，后者是「读不到」。
 */
function emptyHumanLedger() {
	return { version: LEDGER_VERSION, seq: 0, words: [] }
}

/**
 * 记一条的规范性告警。**只说这条记录自己缺什么、以及缺了会怎样**，不改写调用方给的原话。
 * 文件里没有「改一条」的入口（只有记账），所以一处毛病在写下时就该被人看见。
 */
function humanWordWarnings({ text, kind, reason }) {
	const warnings = []
	if (text.length > HUMAN_TEXT_MAX_CHARS) {
		warnings.push(`这一句话长度 ${text.length} 字符，超过 ${HUMAN_TEXT_MAX_CHARS} 字符上限：这份文件要压进每个会话开局的注入，一条散文会把注入挤掉；把长说明写进产物、这里只留那句话本身。`)
	}
	if (kind === 'veto' && (reason === undefined || reason === '')) {
		warnings.push('否决理由没给 reason：这条记录就只剩一个「不许」，下一个会话读不出为什么被否，也就躲不开同一个问题再问一次 —— 那正是这份文件要治的那个毛病。')
	}
	return warnings
}

/**
 * 记一条人说过的话，分配 HD-<三位序号>。
 *
 * **记录人由写入路径决定，不由参数决定**（与其余写入口同一口径）：会话里的工具调用记
 * `agent`（AI 代记），面板那条路径记 `human`（人亲录）。工具参数里没有 `by`，模型改不了这个值。
 * 它记的**不是**「这句话是谁说的」—— 这份文件里的每一句都是人说的，那是它的定义；
 * 它记的是**这一条由谁落的笔**，于是「AI 转述过」与「人自己写的」在文件上可分辨。
 * @param actor - `'agent'`（会话工具路径，缺省）或 `'human'`（面板路径）。取不到就是 `agent`。
 */
export async function recordHumanWords(ctx, exec, args, actor) {
	const text = requireText(args.text, 'text')
	const kind = requireEnum(args.kind, HUMAN_KINDS, 'kind')
	const ref = optionalText(args.ref, 'ref')
	if (ref !== undefined && !/^(?:P-\d{8}-[0-9a-f]{4}|policy:low-risk)$/.test(ref)) throw new Error('ref 只认计划 id（P-YYYYMMDD-4hex）或 policy:low-risk。')
	const expiresAt = optionalText(args.expires_at, 'expires_at')
	if (expiresAt !== undefined && Number.isNaN(Date.parse(expiresAt))) throw new Error('expires_at 必须是 ISO 日期/时刻。')
	const maxPlans = args.max_plans === undefined ? undefined : Number(args.max_plans)
	if (maxPlans !== undefined && (!Number.isInteger(maxPlans) || maxPlans < 1)) throw new Error('max_plans 必须是正整数。')
	const riskScope = optionalText(args.risk_scope, 'risk_scope')
	if (riskScope !== undefined && !/^(?:A|B|AB)$/.test(riskScope)) throw new Error('risk_scope 只认 A / B / AB。')
	const writeAllowlist = Array.isArray(args.write_allowlist) ? args.write_allowlist.filter((item) => typeof item === 'string' && item.trim() !== '') : undefined
	const by = actor === 'human' ? 'human' : 'agent'
	// 空串与不给同义：一条空理由等于没有理由，不留一个空字符串装成"给过理由"。
	const rawReason = optionalText(args.reason, 'reason')
	const reason = rawReason === undefined || rawReason === '' ? undefined : rawReason
	const workspace = workspaceRootOf(exec)
	const absPath = ledgerPath(workspace, LEDGER_FILE.human)
	const warnings = humanWordWarnings({ text, kind, reason })
	// 现场名册只用于校验 `role:<id>`；它在事务外读（名册与账本不是同一份文件、也不共享写队列）。
	const roleIds = readRoster([], { includeUser: true, workspace }).roles.map((role) => role.id)

	const written = await transact(ctx, absPath, exec, async () => {
		const snapshot = await readLedger(ctx, absPath, exec)
		const value = snapshot.kind === 'absent' ? emptyHumanLedger() : snapshot.value
		const words = collectionOf(value, absPath, 'words')
		// **校验与写入同一事务**：目标存在、同 scope 取代、overrides 只指向 global 等，都要对着
		// 刚刚读到的账本判 —— 校验完再被改，校验就等于没做（ADR-003 决策 7）。
		const planned = planWordWrite({ words, args: { ...args, kind }, roleIds, now: Date.now() })
		const number = nextNumber(value.seq, numbersOf(words))
		const id = formatId(ID_PREFIX.human, number)
		// `at` 是**记录时刻**（落库那一刻），不是"人说话的那一刻" —— 两者可以差很远，
		// 名字与实际含义不许互相顶替：要写后者就写进 text，别让读的人把前者当成后者。
		const word = {
			id,
			kind,
			text,
			...(reason === undefined ? {} : { reason }),
			...(ref === undefined ? {} : { ref }),
			...planned.fields,
			...(maxPlans === undefined ? {} : { max_plans: maxPlans }),
			...(riskScope === undefined ? {} : { risk_scope: riskScope }),
			...(writeAllowlist === undefined ? {} : { write_allowlist: writeAllowlist }),
			by,
			at: new Date().toISOString(),
		}
		const next = { ...value, version: LEDGER_VERSION, seq: number, writer: writerStamp(), words: [...words, word] }
		await commitLedger(ctx, absPath, snapshot, next, exec)
		return {
			id,
			word,
			file: absPath,
			scope: planned.fields.scope ?? 'global',
			status: 'active',
			...planned.fields,
			conflictHints: planned.hints,
			warnings: [...warnings, ...planned.warnings, ...foreignWriterWarnings(value)],
		}
	})
	// 人的否决/约束 → 候选（只进候选，不自动提升）；失败不挡这次记录。
	let memory = null
	try {
		memory = await recordHumanWordCandidate(ctx, workspace, written.word, { exec })
		if (written.word.kind === 'constraint' || written.word.kind === 'veto') invalidateMemoryDigest(workspace)
	} catch (error) {
		memory = { added: 0, pending: 0, warnings: ['人的话记忆候选失败：' + (error instanceof Error ? error.message : String(error))] }
	}
	return { ...written, memory }
}

/** 登记「人的话」的工具（不幂等：只由门面的 `apply` 调一次）。 */
export function registerHumanWordsTools(ctx) {
	ctx.tools.register(
		textTool({
			name: 'human_words',
			description: [
				'记一条人的话 / 列出人说过的话（目标 / 约束 / 偏好 / 否决理由）—— 人的决定与约束，一等对象。',
				'action=record：记一条，返回 HD-<三位序号>。只有协调器能写（成员只能读）；类别只此四类；text 写原话（转述自带「转述」），记 agent。常驻段：只放按作用域生效的 constraint / veto + 计数与指针；goal / preference 不常驻，全文用 action: list 读。',
				'record 参数：scope 缺省 `global`；supersedes / revokes / overrides 只指向已存在条目；conflictHints 只提示未声明冲突；带 ref 必须 global。',
				'action: list：列出并渲染 Markdown 表；成员视角只读 global + 本角色（别的作用域拒），lead 读全量；可按 kind / scope / status 筛，status 为派生状态；文件不在按空态。',
				'权限按 action 分：record 仅协调器；list 都可用（成员按角色作用域过滤）。',
				WRITE_BOUNDARY_HUMAN,
			].join('\n'),
			parameters: {
				type: 'object',
				properties: {
					action: { type: 'string', enum: ['record', 'list'], description: 'record 记一条（仅协调器）；list 列出（成员可用）。' },
					text: { type: 'string', description: `人说过的那句话本身（≤${HUMAN_TEXT_MAX_CHARS} 字符）；转述自带「转述」。` },
					kind: { type: 'string', enum: HUMAN_KINDS, description: 'goal / constraint / preference / veto；record 必填。' },
					reason: { type: 'string', description: '为什么（可选）；veto 不给会告警。' },
					ref: { type: 'string', description: '计划 id 或 policy:low-risk；带 ref 必须 global。' },
					expires_at: { type: 'string', description: '到期失效时刻（ISO）。' },
					scope: { description: 'global（缺省）/ role:<id> / 数组；list 时按 all / global / role:<id> 筛。' },
					supersedes: { type: 'array', items: { type: 'string' }, description: '同 scope 取代的 HD 数组。' },
					revokes: { type: 'array', items: { type: 'string' }, description: '撤销的 HD 数组。' },
					overrides: { type: 'array', items: { type: 'string' }, description: '仅 role 条：被覆盖的 global HD 数组。' },
					max_plans: { type: 'integer', minimum: 1, description: 'mandate 最多免批几份计划。' },
					risk_scope: { type: 'string', enum: ['A', 'B', 'AB'], description: 'A / B / AB。' },
					write_allowlist: { type: 'array', items: { type: 'string' }, description: 'B 级 mandate 允许的写盘面。' },
					status: { type: 'string', enum: ['all', 'active', 'superseded', 'revoked', 'expired'], description: 'all / active / superseded / revoked / expired。' },
				},
				// record 的 text / kind 必填，list 的 kind 可选 ⇒ required 只列 action，其余由 handler 按 action 校验。
				required: ['action'],
				additionalProperties: false,
			},
			run: (args, exec) => {
				const action = requireText(args.action, 'action')
				if (action === 'record') {
					// **协调器专属**（原 record 那道门）：成员只能读人的话。
					const identity = coordinatorCheckOf(ctx, exec?.agent, {
						tool: 'human_words action=record',
						why: '「人的话」是人的判断本身，只有协调器（主会话）能代记',
					})
					if (identity.ok !== true) return { ok: false, error: identity.reason }
					return recordHumanWords(ctx, exec, args)
				}
				if (action === 'list') return listHumanWords(ctx, exec, args)
				return { ok: false, error: `action 只能是 record / list，收到 ${JSON.stringify(action)}。` }
			},
		}),
	)
}
