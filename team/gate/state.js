/**
 * **制度层的共享常量与边界文本**（U-13 S1：从门面入口抽出）。
 *
 * 为什么单独一个文件：`runtimeBridge` 的 25 键里有一半来自这里；它们既是工具描述的一部分，
 * 也是运行时半边写回执时用的同一份正文。放在门面里会让「谁改了这句话」只能靠 diff 猜，
 * 抽出来以后每个常量只有一个落点。
 *
 * 边界：不碰 `ctx`、不读盘。
 *
 * U-17：**数据常量**（`LEDGER_VERSION` / `LEDGER_FILE` / 成员状态）的唯一正文在共享层
 * `lib/ops-files.js` / `lib/member-flags.js`；本文件只转手 re-export（旧 import 路径不破）。
 * 描述文本常量仍归制度层（与工具措辞一起评审）。
 */
export { LEDGER_FILE, LEDGER_VERSION } from '../../lib/ops-files.js'
export { MEMBER_PRESENT_STATUS, MEMBER_RETIRED_STATUS } from '../../lib/member-flags.js'

// 编制上限的唯一正文仍在 `lib/team-limits.js`（制度层与薄层都要用；这里只转手给门面）。
export { MEMBER_PRESENT_MAX, MEMBER_ROLE_MAX, MEMBER_WARN_LINE } from '../../lib/team-limits.js'

/** 序号前缀：本插件还在发的编号空间（看板 / 成员那两套随账本一起归原生）。 */
export const ID_PREFIX = {
	human: 'HD',
}
/**
 * 「人的话」的类别：人给的**目标 / 约束 / 偏好 / 否决理由**（人的决定与约束，含口头的、含理由）。
 *
 * 取值只此四类，不许自造：类别是读的时候唯一的筛选维度（`human_words` action=list 的 kind=…），
 * 多一个写法就多一种没人筛得到的落点，也把「这条算哪一类」变成每次都要现场裁定的问题。
 */
export const HUMAN_KINDS = ['goal', 'constraint', 'preference', 'veto']
/** 类别的中文标签：工具回执与文件表里印这个；枚举值只作筛选与落库用。 */
export const HUMAN_KIND_LABEL = { goal: '目标', constraint: '约束', preference: '偏好', veto: '否决理由' }
/**
 * 一句话的长度上限，超出只告警、不阻断登记（与看板「一句话」同一口径）。
 * 上限不是为了好看：这份文件要**压进每个会话开局的注入**，一条散文会把注入挤掉。
 */
export const HUMAN_TEXT_MAX_CHARS = 160

// 编制上限的**唯一正文**在 `lib/team-limits.js`（制度层与薄层都要用；放这里会与薄层成环）。

/** 单次 `check_artifact` 编号唯一性扫描的同目录文件数上限，超出部分不读并显式告警。 */
export const UNIQUENESS_SCAN_MAX = 200

/** 产物模板要素与追溯标记的检查表，键即 `check_artifact` 的 kind。 */
export const ARTIFACT_RULES = {
	story: {
		label: '故事',
		idPattern: /US-[A-Za-z0-9\u4e00-\u9fa5]+-\d+/g,
		idSpec: 'US-<模块>-<序号>',
		elements: [
			{ key: '用户故事', test: (text) => /用户故事|作为[^\n]{0,20}我(希望|想要|需要)/.test(text) },
			{ key: '验收标准', test: (text) => /验收标准|验收条件|AC[：:\s]/.test(text) },
			{ key: '优先级', test: (text) => /优先级|P[0-3](?![\d])/.test(text) },
		],
		trace: { spec: '需求来源或追溯标记（来源／追溯／关联／Refs）', test: (text) => /来源|追溯|关联|Refs?[：:]/i.test(text) },
	},
	testcase: {
		label: '测试用例',
		idPattern: /TC-[A-Za-z0-9\u4e00-\u9fa5]+-\d+-\d+/g,
		idSpec: 'TC-<模块>-<故事号>-<序号>',
		elements: [
			{ key: '前置条件', test: (text) => /前置条件|前置|前提/.test(text) },
			{ key: '测试步骤', test: (text) => /测试步骤|操作步骤|步骤/.test(text) },
			{ key: '预期结果', test: (text) => /预期结果|期望结果|预期/.test(text) },
		],
		trace: { spec: '至少一条 US-<模块>-<序号> 故事编号', test: (text) => /US-[A-Za-z0-9\u4e00-\u9fa5]+-\d+/.test(text) },
	},
	adr: {
		label: '架构决策',
		idPattern: /ADR-\d+/g,
		idSpec: 'ADR-<序号>',
		elements: [
			{ key: '背景', test: (text) => /背景|上下文|Context/i.test(text) },
			{ key: '决策', test: (text) => /决策|决定|Decision/i.test(text) },
			{ key: '后果', test: (text) => /后果|影响|Consequences/i.test(text) },
			{ key: '状态', test: (text) => /状态|Status/i.test(text) },
		],
		trace: { spec: '关联条目编号（US-／T-／ADR-）或关联说明', test: (text) => /US-[A-Za-z0-9\u4e00-\u9fa5]+-\d+|T-\d+|ADR-\d+|关联|来源/.test(text) },
	},
	generic: {
		label: '通用产物',
		idPattern: /\b(?:US|TC|ADR|TM|API|DM|CT|E|T|AP|CV)-[A-Za-z0-9\u4e00-\u9fa5-]+/g,
		idSpec: '任一已登记编号族（US-／TC-／ADR-／TM-／API-／DM-／CT-／E-／T-…）',
		elements: [{ key: '标题层级', test: (text) => /^#{1,6}\s+\S/m.test(text) }],
		trace: { spec: '关联任一编号族的条目', test: (text) => /\b(?:US|TC|ADR|TM|API|DM|CT)-[A-Za-z0-9\u4e00-\u9fa5-]+/.test(text), warnOnly: true },
	},
}

/** `check_artifact` 的只读边界声明。 */
export const READ_BOUNDARY = '边界：只读工作区内产物；不写 / 删 / 移。'

/**
 * `board_task` 的边界声明：任务本体存在**原生队伍**里，本插件不写看板文件；但每次成功改动之后会往工作区
 * 写**一份交接快照**（`LEDGER_FILE.handoff`）—— 边界声明要逐字点名这件事，不能再说"不写工作区里任何文件"
 * （那是一句已经过时的话：读的人会以为看板改动不留任何痕迹）。
 */
export const BOARD_BOUNDARY =
	'边界：任务本体在 DSH 原生 Agent Teams 的队伍日志里，本插件不写看板 / 名册 / 邮箱文件；' +
	'每次成功改动后写一份交接快照 `.ops/handoff.json`（派生物）。不写工作区外、不删文件、不移动工作区文件。'

export const WRITE_BOUNDARY_HUMAN =
	'边界：只写工作区内 `.ops/human.json` 一份文件；只有协调器能写（成员调用会被拒）。不写工作区外、不删 / 移。'

/**
 * 成员面那几个工具共用的边界声明（`member_spawn` / `member_send`）。
 *
 * **它们一个状态文件都不写**：成员与消息都是 DSH 原生 Agent Teams 的对象（`ctx.agentTeams`），
 * 名册 / 邮箱文件已经不在本插件的写盘清单里（见 `LEDGER_FILE`）。这一条从前写的是"只写
 * `.ops/members.json`" —— 成员面迁原生之后那就是一句没做到的话，改成事实。
 */
export const WRITE_BOUNDARY_MEMBERS =
	'边界：不写任何状态文件（成员与消息都在原生 Agent Teams）；不写工作区外、不删 / 移。'

/** `team_checkpoint` 的边界声明：它写的是 docs/team/checkpoints/（追加 + 轮转）。 */
export const WRITE_BOUNDARY_CHECKPOINT =
	'边界：只写工作区内 `docs/team/checkpoints/<task>.md`（append-only，超上限轮转）；不写工作区外、不移动。'

/**
 * `role_admin` 那一档的边界声明（它和成员面不是一回事：这一条**真的**写工作区文件）。
 * 同一理由：逐字点名本次真正写的那一份文件，别拿点名别处的边界来声明。
 */
export const WRITE_BOUNDARY_ROLES =
	'边界：只写工作区内 `.ops/roles.json` 一份文件（角色启用开关）；只有协调器能写。不写工作区外、不删 / 移。'

/** `handoff` 的边界声明（只增账本；与角色开关不是同一份文件，不复用带括号说明的那条）。 */
export const WRITE_BOUNDARY_HANDOFF =
	'边界：只写工作区内 `.ops/handoffs.json` 一份文件（只增，保留最近 200 条）；只有协调器能写（成员身份调用会被拒）。不写工作区外、不删 / 移。'
