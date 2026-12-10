/**
 * 角色 persona、基线路径/版本与团队策略段：**纯文本**，不碰 ctx、不读账本状态（只取编号位数常量）。
 *
 * 从 `team/team-runtime.js` 分出来：这些文本是工具回执与注入段的共同正文，
 * 宿主侧也能直接渲染/核对；引擎只保留工具 handler 与装载。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 编号位数只取常量（不读账本状态）：审批号格式与账本补齐位数从同一处派生。
import { ID_DIGITS } from './ledger-store.js'
import { roleCatalog, roleRecords, roleRootRecords, roleRosterLine } from './role-store.js'

/**
 * **本插件自己的版本号**（读包内 `package.json` 的那一格）。
 *
 * 为什么要在启动日志里印它：升级是**人手动做**的（`pnpm install` / 同步文件），
 * 做完之后"到底升上去了没有"必须能一眼答出来 —— 从前那句装载日志只说角色数与成员提供方，
 * 升级前后长得一模一样，只能靠翻文件或看 `PANE_MARK` 去猜。
 * 读不到就如实印"读不到"，**不编一个版本号出来**。
 */
export function pluginVersionOf() {
	try {
		const file = fileURLToPath(new URL('../package.json', import.meta.url))
		const parsed = JSON.parse(readFileSync(file, 'utf8'))
		const version = parsed !== null && typeof parsed === 'object' ? parsed.version : undefined
		return typeof version === 'string' && version !== '' ? version : '读不到'
	} catch {
		return '读不到'
	}
}


/** 协调者在自己会话里的名字（成员被这样告知）。 */
/**
 * **「名册只增不减」那一句的唯一正文**（策略段与四个成员面工具的描述共用同一句 —— 两处各写一份迟早分叉，
 * 而"手抄的第二份"正是复核抓出来的）。来路是**人的一问**：「`probe-role-1` 成员为什么没有移除？
 * 按道理应该移除的。」
 *
 * 答案是**宿主没有这个能力**，不是我们漏接：`TeamService` 的公开方法只有 `spawnTeammate` /
 * `sendMessage` / 任务那一组加 `interrupt` / `recoverFor` 等；`removeTeammate` / `removeMember` /
 * `deleteMember` / `dropMember` 在宿主包里**全仓 0 命中**；工具面里含 teammate 的只有 `spawn_teammate`
 * 一个；成员状态只有 `provisioning` / `active` / `failed`（`…/dsh-experimental-agent-team/lib/index.js`
 * 的 `teamMemberSnapshotSchema.phase`）—— 没有"已移除"这一档。本插件当初删掉 `member_remove` /
 * `member_retire` / `member_touch` 三个工具也是因为这个。
 *
 * **导出是给自检用的**：自检拿它逐字比对各处的文本（手抄的第二份会因为措辞漂移当场露出来），
 * 再对源码里几个记号计数（只许常量里出现一次）。
 */
export const NO_REMOVAL_NOTE =
	'**原生名册只增不减**，宿主**没有移除成员的接口**（状态只有 `provisioning` / `active` / `failed`）；不用的队友不再派活即可。'

/**
 * **策略段纯文本化**（人的要求：系统提示词里不许出现 Markdown 记号）。
 *
 * 工具描述可以继续用加粗与行内代码，但注入给模型的策略段要是可直读的中文 ——
 * 同一份正文不许手抄第二遍：这里只做「去掉 `**` 与反引号」的派生，语义一个字不改。
 * @param {string} text - 带 Markdown 记号的正文。
 * @returns {string} 纯文本正文。
 */
function plainPolicyTextOf(text) {
	return String(text).replace(/\*\*/g, '').replace(/`/g, '')
}

/** 编制说明的纯文本版（工具描述继续用带记号的 {@link NO_REMOVAL_NOTE}）。 */
export const NO_REMOVAL_PLAIN = plainPolicyTextOf(NO_REMOVAL_NOTE)


export const LEAD_TARGET = 'lead'

// ── 角色名册（角色定位的**唯一载体**：现场枚举） ───────────────────────────────

// ── 名册域（纯判定） ─────────────────────────────────────────────────────────

// ── 文件写入：名册（经制度层那一份事务层，同一文件只有一个写队列） ─────────────


// ── 名册写动作 ───────────────────────────────────────────────────────────────



// ── 邮箱写动作 ───────────────────────────────────────────────────────────────


// ── 对子代理的接缝（宿主能力的唯一使用处） ───────────────────────────────────


/**
 * 一个角色的**定位句**（只用这一句，不碰 ROLE.md 正文）：优先角色定义标题后那一段
 * （`duty`），没有就回落 front-matter 的 `description`（去掉 `Use when`）。
 *
 * **为什么单独抽出来**：默认队友清单、成员的职责默认值、面板上的那一行都印同一句 ——
 * 一处算、三处用，免得"清单上写的是 A、成员 persona 里写的是 B"。
 * @param role - {@link roleDefinitionOf} / {@link roleRecords} 的一条记录。
 * @returns 一句话定位；取不到给空串（调用方自己决定怎么如实说）。
 */
export function positioningOfRole(role) {
	const duty = typeof role?.duty === 'string' ? role.duty.trim() : ''
	if (duty !== '') return duty
	const when = typeof role?.when === 'string' ? role.when.trim() : ''
	return when
}


/**
 * 取一个角色的定义（`roles/<id>/ROLE.md`；枚举顺序 **工作区根 > 用户根 > 包内**，同名高处赢）。
 * @param role - 角色 id。
 * @returns 记录（含 `body` 正文与 `skills`）。
 * @throws 角色不在现场名册里时抛出（错误里列出全部角色 id）。
 */
export function roleDefinitionOf(role) {
	const wanted = typeof role === 'string' ? role.trim() : ''
	const record = roleRecords().find((item) => item.id === wanted && item.kind === 'role')
	if (record === undefined) {
		throw new Error(`角色 "${wanted}" 不在角色名册里（枚举顺序：**工作区根 > 用户根 > 包内**）：现在是 ${roleRosterLine(roleCatalog())}。角色定义是 \`roles/<id>/ROLE.md\`（技能在 \`skills/\`，不是角色）。`)
	}
	return record
}

/**
 * 团队基线全文的**绝对路径**（按引擎自身位置算）。
 *
 * 它**不注册进技能表**（人的口径：都插件化了，不用再包一层技能）⇒ 成员与协调器照**路径直接读**。
 * 这份文件就是宪法全文：角色职责表、点名规矩、按需组建、记账与论据纪律、问人四问。
 */
export function baselinePath() {
	return fileURLToPath(new URL('../team/BASELINE.md', import.meta.url))
}

/**
 * `team/BASELINE.md` 那一行「**版本**：X」里的 **X**（衍生值，不手写常量）。
 *
 * 为什么派生：注入策略段要带一行"这是哪一版纪律"的标记 —— 手写成字符串常量就等于**又一处要人记得同步的数字**
 * （插件版本已经在 `pluginVersionOf()` 里派生过一次，同一套判据）。**读不到就如实印"读不到"，不编一个版本号。**
 */
export function baselineVersionOf() {
	try {
		const text = readFileSync(baselinePath(), 'utf8')
		const matched = /\*\*版本\*\*：([0-9][0-9A-Za-z.\-]*)/.exec(text)
		return matched === null ? '读不到' : matched[1]
	} catch {
		return '读不到'
	}
}

/**
 * 成员的**身份段文本** —— **身份文本的唯一生产者**（ADR-001 决策 5）。
 *
 * 调用点只有一个：`team/team-runtime.js` 的 `team-ops:identity` 全局 section，在**每次装配**时
 * 按 `context.agent` 现算（身份不再写进首活提示词 —— 那条通道会被会话压缩，复用也不重发）。
 *
 * **读盘**：角色元数据由调用方从现场枚举拿（走 `lib/role-record-cache.js` 的签名缓存）；
 * 本函数只收一条记录与一个成员名，不自己扫目录 —— 这样缓存与失败语义都只有一处。
 *
 * **失败语义**（不静默为空）：记录拿不到（`ROLE.md` 不可读 / 角色已不在名册）时，保留路径并明写「读不到」，
 * 不抛、不编一份正文 —— 编一份正文等于把"文件是真相源"换成"这段文本是真相源"。
 *
 * **只给定位，不搬角色定义正文**（人的指令）：两个理由 ——
 *   ① 20 份角色定义正文合计两万多字符，每个成员的系统提示里塞一份是白占（而且成员常常只要其中几段）；
 *   ② 正文一旦复制进 persona 就会**与文件分叉** —— 文件改了、冻在旧会话里的副本不会跟着改。
 * **稳定**：同一份输入两次调用输出逐字相等（不写时间戳 / 计数 / 随机值）。
 *
 * @param role - 角色记录（{@link roleDefinitionOf} / `roleRecords` 的一条）；读不到时传 `null`。
 * @param options - `{ name, description, leadName, roleId, roleFile }`：
 *   `name` 是成员名（必填，由 `subagents.namesOf` 或空窗兜底给）；
 *   `description` 是**本次交办**的职责（身份段不传 —— 它是任务级信息，属消息）；
 *   `roleId` / `roleFile` 只在记录读不到时用（保留路径 + 读不到）。
 * @returns 身份段文本。
 */
export function rolePersonaOf(role, { name, description, leadName = LEAD_TARGET, roleId, roleFile } = {}) {
	const memberName = typeof name === 'string' ? name : ''
	// **基线按路径读**（它是一份文件，不是技能、也不写角色名单）：这一句给的就是绝对路径，
	// 成员用读文件的工具打开它。角色清单**只在现场**（`member_defaults` 现读 `team/roles/`）。
	// 策略段与身份段都要纯文本（人的要求）：这里不出现 Markdown 记号，路径直接给。
	const baseline = baselinePath()
	// 记录读不到 ⇒ 照样给身份（角色 id + 成员名 + 路径），但明写"读不到"：空串会让成员在无身份状态下工作。
	if (role === null || role === undefined) {
		const missingId = typeof roleId === 'string' && roleId !== '' ? roleId : '<id>'
		const missingFile = typeof roleFile === 'string' && roleFile !== '' ? roleFile : 'roles/<id>/ROLE.md'
		return [
			`你是一人公司团队的「${missingId}」角色成员（角色 id ${missingId}），团队里你的成员名是 "${memberName}"。`,
			`你的角色定义文件（ROLE.md）这一轮读不到，身份只到这一步，候选路径是 ${missingFile}`,
			'读不到就说读不到，不要按印象编一份作业程序（身份、职责边界、检查表、落点、产物形态都在那个文件里，编出来的会与它分叉）。',
			`把这一条写进回报，交给协调者（member_send target "${leadName}"）核实这个角色是不是被删了、改过名、或换了个角色根。`,
			'协作纪律上，你只在自己的角色职责内下结论，跨角色的事回给协调者（member_send target "' + leadName + '"）转派，不替别的角色定案。' +
				'交付要落成文件（产物路径写进回报；任务说明写进看板条目的 description），关键事实可核；没核实的部分点名说没核实。' +
				`团队规则全文读 ${baseline}。`,
		].join('\n\n').trim()
	}
	// **只印专属技能**（角色自己声明的那些）；基线不在其中 —— 它是团队规则，不是某个角色的技能。
	const exclusive = (Array.isArray(role.skills) ? role.skills : []).filter((entry) => String(entry ?? '').trim() !== '')
	// 这一行只说**归属**，**绝不能读成"你没有技能可用"**：技能池是按 agent 注入的（宿主 `agent/pre-step` 里
	// `ctx.tools.get(skillTool.name, agent) === skillTool` 就给整份目录），成员带着 `skill` 工具、也就带着那份目录。
	// 从前这里写「本角色**没有专属技能**」—— 一句真话，但读起来像"没技能可用"，于是技能池里的东西没人碰。
	const skillsLine =
		exclusive.length === 0
			? `本角色没有常驻的专属技能；但会话里那份技能目录（<available_skills>）照常可用 ——` +
				`任务对得上其中任何一项时，动手之前先调 skill 载入它，按它写的做法做（技能目录里那些不是可选参考）。`
			 : `本角色常驻的作业程序有${exclusive.join('、')}。做属于这些能力的事之前，先调 skill 把它们载入，按它写的做法做` +
				`（这些是角色专属的作业程序，不是可选参考；读不到就如实说读不到，别凭印象编一套）。` +
				`会话里那份技能目录（<available_skills>）里的其他技能同样可以按需载入。`
	const positioning = positioningOfRole(role)
	const lines = [
		`你是一人公司团队的「${role.title ?? role.id}」角色成员（角色 id ${role.id}${role.category === undefined || role.category === '' ? '' : `，分类 ${role.category}`}），团队里你的成员名是 "${memberName}"。`,
		positioning === '' ? '' : `你的角色定位是${positioning}`,
		description === undefined || description === '' ? '' : `这次交办给你的职责是${description}。`,
		'你就是这个角色，不是在扮演它。你的作业程序在下面这个文件里，动手前先读它（身份、职责边界、检查表、落点、产物形态都在那儿，文件是真相源）。',
		`${role?.file ?? 'roles/<id>/ROLE.md'}`,
		'读不到就如实说读不到、把这一条写进回报，不要按印象编一份出来（本段只给定位，不给正文，就是为了不让"编一份"变成好走的路）。',
		`协作纪律上，你只在自己的角色职责内下结论，跨角色的事回给协调者（member_send target "${leadName}"）转派，不替别的角色定案。` +
			'交付落文件，路径写进回报；未核实点名。' +
			'共享任务板写一律走 board_task（带 expected_revision）；原生 team_task_* 只用于查询。',
		skillsLine,
	]
	// 空行是**段落分隔**（下一段的协作纪律不能贴在上一条消息上）：只收掉连续空行，不整段删掉。
	return lines.filter((line) => line !== '').join('\n\n').trim()
}

/**
 * 按角色 id 取**现场**记录（工作区根 > 用户根 > 包内根，同名高处赢），读不到返回 `null`。
 *
 * 读盘走 `roleRecords` → `lib/role-record-cache.js` 的签名缓存：文件不变不重读正文，改了下一轮可见。
 * **不抛**：角色根不可读、目录被删、文件名对不上都只是"读不到"，由调用方渲染成可读文本。
 * @param role - 角色 id（从成员名反读出来的那个）。
 * @param workspace - 会话工作区（决定工作区角色根；不给就只看用户根 + 包内根）。
 * @returns 记录或 `null`。
 */
export function roleRecordFor(role, workspace) {
	const wanted = typeof role === 'string' ? role.trim() : ''
	if (wanted === '') return null
	try {
		const roots = typeof workspace === 'string' && workspace !== '' ? roleRootRecords(workspace) : roleRootRecords()
		const record = roleRecords(roots).find((item) => item.id === wanted && item.kind === 'role')
		return record ?? null
	} catch {
		return null
	}
}

/**
 * 记录读不到时**该显示哪个路径**（保留路径是 ADR 的失败语义：让读的人知道去哪核实）。
 *
 * 只算候选、不读文件：枚举顺序的第一个根 + `<id>/ROLE.md`。工作区没给就看用户根（包内根兜底）。
 * @param role - 角色 id。
 * @param workspace - 会话工作区。
 * @returns 绝对路径（拿不到根时给相对形状）。
 */
export function roleFileCandidateOf(role, workspace) {
	const wanted = typeof role === 'string' && role !== '' ? role : '<id>'
	try {
		const roots = typeof workspace === 'string' && workspace !== '' ? roleRootRecords(workspace) : roleRootRecords()
		const first = roots.length > 0 ? roots[0].root : ''
		return first === '' ? `roles/${wanted}/ROLE.md` : join(first, wanted, 'ROLE.md')
	} catch {
		return `roles/${wanted}/ROLE.md`
	}
}


/**
 * 策略段的**规则清单**：规则存在性的真相源（导出给自检与宿主核对，同 `NO_REMOVAL_NOTE`）。
 *
 * 从前自检里手抄一份中文短语、逐条 `policy.includes(...)`：锁的是**排版**（改一个字就红），
 * 且清单与生产文本两处并存、靠人同步（本段纪律第 6 条禁止的形态）。现在规则归这份清单所有：
 * · `anchor` 是稳定锚点（工具名 / 参数名 / 编号形态 / 短术语），不是可改写的整句 ——
 *   措辞可自由改，抽掉整条规则会让锚点消失 ⇒ 自检红。
 * · `audience` 标这条**语义上**给谁：自检据此要求锚点落在对应读者的那份注入里（lead / member / 两份都要）。
 * · 规则正文仍在策略段与 `team/BASELINE.md` 两处 —— 那是「数据驱动渲染」那一步要收掉的，
 *   本步只解锁断言，不假装已经收掉。
 */
export const POLICY_RULES = [
	{ id: 'R02', anchor: '给这个团队下指令的人', audience: 'both', rule: '三方对照（各自第一人称，不是代词消解）' },
	{ id: 'R03', anchor: 'AGENTS.md', audience: 'both', rule: '层级三档 + 默认宪法' },
	{ id: 'R04', anchor: '包内', audience: 'lead', rule: '角色根 + 枚举顺序' },
	{ id: 'R05', anchor: 'BASELINE.md', audience: 'both', rule: '团队规则全文指针' },
	{ id: 'R06', anchor: 'expected_revision', audience: 'both', rule: '协调器五步 + 版本号收口' },
	{ id: 'R08', anchor: '各派一份', audience: 'lead', rule: '点名规矩（多个 @ 各派一份）' },
	{ id: 'R09', anchor: '独立复核', audience: 'lead', rule: '实现流程：独立复核，lead 不自己复核自己' },
	{ id: 'R10', anchor: 'member_defaults', audience: 'lead', rule: '角色清单现场枚举' },
	{ id: 'R11', anchor: 'npm run role:new', audience: 'lead', rule: '怎么叫一个人 / 加角色' },
	{ id: 'R13', anchor: 'provisioning', audience: 'lead', rule: '编制归原生：名册只增不减、没有移除接口' },
	{ id: 'R17', anchor: 'define', audience: 'lead', rule: '能力沉淀：define（kind=role / skill）' },
	{ id: 'R20', anchor: '提问一律由协调器', audience: 'lead', rule: '提问一律由协调器发出' },
	{ id: 'R21', anchor: '人确认', audience: 'lead', rule: '复盘：只有人确认算前提' },
	{ id: 'R22', anchor: '参数含义', audience: 'both', rule: '边界三类' },
	{ id: 'R22b', anchor: '只许报告', audience: 'both', rule: '顺手核同类只许报告' },
	{ id: 'R23', anchor: 'write_scopes', audience: 'both', rule: 'write_scopes 写具体文件' },
	{ id: 'R25', anchor: 'reassign', audience: 'lead', rule: '派活：register / reassign 或 claim / member_send' },
	{ id: 'R26', anchor: 'claim', audience: 'member', rule: 'claim：别人的不许动' },
	{ id: 'R30', anchor: '回报的第一行', audience: 'both', rule: '回报第一行是指针' },
	{ id: 'R30b', anchor: '不写进产物', audience: 'both', rule: '指针不写进产物' },
	{ id: 'R31', anchor: '对外输出', audience: 'both', rule: '对外输出层级' },
	{ id: 'R32', anchor: '工具映射', audience: 'both', rule: '插件词 ↔ 宿主原生词映射表' },
	{ id: 'R33', anchor: 'team_memory', audience: 'both', rule: '记忆：开工前 recall、结论写回、自动提取走候选' },
	{ id: 'R34', anchor: 'project_plan', audience: 'lead', rule: '计划：跨轮 / 跨会话用 project_plan（细则见工具描述）' },
]

/**
 * **工具映射表**：插件词与宿主原生词指同一件事，正文由它渲染（表与代码同一处；
 * 自检再核"表里的插件工具都真实注册了"，不手抄第二份）。
 */
export const TOOL_MAPPING = [
	{ plugin: 'member_defaults', native: '—', note: '现场枚举角色清单' },
	{ plugin: 'member_spawn', native: 'spawn_teammate', note: '建人入口（插件加同角色复用与槽位上限）' },
	{ plugin: 'member_send', native: 'send_message', note: '投递同一条队伍日志' },
	{ plugin: 'board_task', native: 'team_task_list / team_task_get / team_task_update', note: 'register / reassign / complete 落 team_task_update；三态 + expected_revision；claim 限点名给自己' },
]

/** 协调器版策略段的字符预算（自检引用同一常量，不在测试里再手写一遍）。S1 精简单一工具映射后实测 1,858。 */
export const POLICY_CHAR_BUDGET = 1858

/**
 * 层级三档（两份注入共用的**同一句**，逐字取自 `team/BASELINE.md` 第一条）。
 *
 * 为什么导出：自检要能机械核「策略段里这一整句与 BASELINE 同源」，又不许在测试里手抄第二份 ——
 * 白名单只认这个常量，且它必须逐字在 BASELINE 里出现（否则白名单就成了第二份正文）。
 */
export const POLICY_HIERARCHY =
	'工作区 `AGENTS.md` > 本基线 > 角色 `ROLE.md`；`AGENTS.md` 覆盖时须点名条号（`《节名》第 N 条`）。'

/** 团队规则全文指针（两份注入共用；策略段纯文本，路径直接给，不加反引号）。 */
function policyBaselinePointer() {
	return `团队规则全文读 ${baselinePath()}。`
}

/**
 * 工具映射的**纯文本渲染**：插件词与宿主原生词逐对说清，来源是 {@link TOOL_MAPPING}
 * （表与代码仍是一处；行内不出现表格 / 反引号）。
 */
function mappingProse() {
	const pairs = TOOL_MAPPING.map((row) => (row.native === '—'
		? `${row.plugin} 没有对应的原生工具，${row.note}`
		: `${row.plugin} 对应 ${row.native}，${row.note}`))
	return '工具映射上，插件词与宿主原生词指同一件事，状态机以原生为准。' + pairs.join('。') + '。'
}

/**
 * 团队策略段（`company:policy`，次序取宿主登记表里的 `TEAM_POLICY`）。
 *
 * **为什么不叫 `team:policy`（那个名字属于宿主内置的 Agent Teams）**：内置那一段注册在
 * **每个 agent 自己的作用域**里，而分段是按名解析、**离调用者最近的层赢** —— 预设层用同一个名字
 * 注册，会被内置那一段**静默遮蔽**（看起来装了、其实一个字都不生效）。同名同层还会直接抛
 * `prompt section "team:policy" is already registered`。
 *
 * 所以这里换一个名字，并把"本会话里团队协作只走本产品这套工具"写成**显式的禁令**
 * （正文里点名了内置那几个工具）：两个 profile 形态都成立 ——
 * 装了实验包时是"两段话 + 一条明确的取舍"，没装时这一段就是唯一的团队策略。
 *
 * **两份注入**：同一个**全局 section**（`company:policy`）的文本回调按**装配时的 `context.agent`**
 * 判档 —— 协调者读协调器版、成员读成员版、非成员子代理读到空串（与宿主原生 `team:policy` 同形，
 * ADR-001）。所以成员只读**成员版**，不再需要"把每个『你』读作你的协调器"那种代词消解指令。
 */
function leadPolicyText() {
	return [
		'你读到的是协调器版策略。人是给这个团队下指令的人，你是协调器（lead），成员是你派出去的具名队友。',
		'你的身份是本会话的协调器。规则按三档优先级排列，' + plainPolicyTextOf(POLICY_HIERARCHY) +
			'角色定义在 <角色根>/<id>/ROLE.md（工作区根、用户根、包内三档，前者优先，现场枚举用 member_defaults）；' +
			policyBaselinePointer(),
		mappingProse(),
		'协调器接活后判断拆不拆，用 board_task register 建卡，派活，带 expected_revision 验收。' +
			'派活按需组建，接活先判规模——小任务与小改动由 lead 直接做；' +
			'超出小改动范围的实现切片默认交给角色 owner，派活消息写清改哪、改成什么样；' +
			'跨角色、跨轮、要改既定口径或不可逆取舍的先出书面设计，已有被批准规格的照它直接做。' +
			'派活前报三样，即规模档、规格状态（未批还是已批，仅第三档适用）、是否可丢弃原型。' +
			'点名 @<角色 id> 就用 member_spawn role=<id>，多个 @ 各派一份。怎么叫一个人，角色清单现场枚举用 member_defaults，' +
			'加角色用 npm run role:new -- <id>。',
		'团队工具与编制方面，' + NO_REMOVAL_PLAIN,
		'选工具时，对应见上面的工具映射，参数与取值以工具描述为准。能力沉淀用 define（kind=role / skill），缺省写工作区，跨项目才写用户根。',
		'记忆方面，开工先 team_memory recall，结论与踩坑用 write 写回；成员经验在收口前用 review 结清；自动提取只进候选。' +
			'计划上，跨轮或跨会话用 project_plan，规则见工具描述。',
		'实现流程上，先 register；reassign 仅当 owner 是 lead 或 self，或原生允许时用，否则用 member_send 发任务号与规格、由成员 claim。' +
			'lead 只拆分、集成、验收；代码改动另开复核卡（独立复核）。',
		'在人批准前不写业务代码、不建脚手架（合法例外包括只看与探索，或人同意且标注可丢弃的原型）；' +
			'提问一律由协调器发出（形状见 team/rules/问人与决策.md）；复盘逐句标「人确认」或「我方推测」；' +
			'界面形状、控件类型、参数含义先问，顺手核同类只许报告。',
		'协作纪律上，看板条目 write_scopes 写具体文件（别写目录），git 提交显式列路径。' +
			'派活三件套按顺序走，先 register，owner 是 lead 或 self 或原生允许时 reassign（会把卡推进「进行中」并按门铃），' +
			'再 member_send（任务号加规格）；不适用时由成员 claim 推进。' +
			'说「派了」只许在工具调用之后，带任务号与 notified。' +
			'凡宣称状态必带凭据，即命令与输出（或路径与关键行）加时间；缺凭据不宣称。' +
			'回报默认落看板，不需要人裁决的不把人拉进来，要裁决才一条说清、不贴成员原文；' +
			'回报的第一行就是那条指针（产物路径加一句话），长内容落文件、不写进产物。' +
			'成员可以 claim，但只许认领点名给你、且无 owner 的那一条，已指派给别人的一律不许动（complete 同理）。' +
			'其余细则见 team/rules/ 下的看板与派活、交付与复核两份文件。',
		'对外输出按团队基线的默认层级走，精确、不拖泥带水、不绕弯子；明细等人展开再给。',
	].join('\n\n')
}

/**
 * **成员版策略段**：第一人称是成员，只留成员用得上的动作；协调器那一套（派活、名册、
 * 规模判定、向人提问…）不进来 —— 成员读到的就是写给自己的那份，不需要代词重写。
 */
function memberPolicyText() {
	return [
		'这是成员版策略，协调器读的是另一份。人是给这个团队下指令的人，lead 是你的协调者（派活给你、你向它回报），你是本团队的具名成员。',
		'你的身份是本团队的角色成员（身份见系统提示的「团队身份」段）。规则按三档优先级排列，' + plainPolicyTextOf(POLICY_HIERARCHY) +
			policyBaselinePointer(),
		mappingProse(),
		'成员协作时，记忆上开工先 team_memory recall，踩坑写自己角色（scope=role），不写项目级与用户级；' +
			'接活只认领 lead 点名给你、且无 owner 的那一条，别人的不动（claim 记归属，改动带 expected_revision）；' +
			'回报用 member_send 发给 lead，回报的第一行就是那条指针（产物路径加一句话），长内容落文件、不写进产物；' +
			'等变化用 wait_agent，看名册用 list_agents，其余工具是 lead 的入口，成员不派活、不管名册、不记录人的话；' +
			'写盘面上看板条目写 write_scopes（写具体文件，别写目录）；' +
			'边界上界面形状、控件类型、参数含义先问 lead，顺手核同类只许报告，人已指出的写法类同类一并处理；' +
			'凡宣称状态必带凭据，宣称已提交、已绿、已完成、已修好时附可复核凭据（命令与输出，或路径与关键行）加时间，缺凭据不宣称。',
		'对外输出按团队基线的默认层级走，精确地表达、不拖泥带水、不绕弯子；明细等人展开再给。',
	].join('\n\n')
}

/**
 * 按读者取策略段：`lead`（缺省）或 `member`。
 * @param audience - `lead` / `member`。
 * @returns 该读者那一份的正文。
 */
export function teamPolicyTextFor(audience = 'lead') {
	return audience === 'member' ? memberPolicyText() : leadPolicyText()
}

/** 协调器版（兼容旧调用面：全局那份就是它）。 */
export function teamPolicyText() {
	return teamPolicyTextFor('lead')
}

// ── 工具实现 ─────────────────────────────────────────────────────────────────

