/**
 * 一人公司团队 —— **制度层**（文件事务 + 任务看板 + 人的话 + 产物校验 + 状态行）。
 *
 * 与 `team-runtime.js` 的分工（两者都由 `lib/board-view.host.js` 的 `mountTeamEngines` 装载，先制度层后运行时）：
 *   · 本文件 = **公司制度**：四份文件的读改写事务、任务看板（含 CAS 版本号与执行代能力凭据）、
 *     人的话、产物校验、状态行。**没有任何宿主能力依赖**（只 inject `fs` + `tools`），
 *     因此它就是「同一份文件」的**唯一写入口**。
 *   · `team-runtime.js` = **运行时**：成员面那一层（DSH 原生 Agent Teams 的薄层：叫人 / 发消息 / 等变化）
 *     与制度工具的装配。它 **import 本文件**再往下写，于是两个插件共用同一份 `fileQueues`
 *     （同一文件串行）—— 一个文件只有一个写队列。
 *
 * 装载形状：宿主插件行（`lib/board-view.host.js`）直接 import 本文件再 `apply`，不新增指向本包的 loader entry。
 * 本文件只做**门面**：幂等闸 + 装配顺序 + 原导出面；注册面与业务 handler 在 `team/gate/` 下按工具族分文件，
 * 共享缝（常量 / 工具形状 / 协调者门 / 纯派生 / 交接快照）各只有一份。
 *
 * 对外契约（工具名与命令名逐字固定，注册面共 **13 个**）：制度层注册 `human_words` / `team_status` / `board_task` /
 * `team_checkpoint` / `check_artifact`；成员面与其余（`member_defaults` / `member_spawn` / `member_send` /
 * `role_admin` / `define` / `handoff` / `project_plan` / `team_memory`）在 `team-runtime.js`，
 * 走 DSH 原生 Agent Teams。人的决定在文件前端页（`lib/board-view.*`）；本模块只发工具。
 *
 * **为什么人的话单独一份文件**：其余对象都是 AI 产的（任务、产物），人的贡献只以散落的对话存在，
 * 下一个会话的 AI 读不到；而人最贵的产出就是他的判断。
 * 它**按需建立**：没有记过任何一条时文件根本不存在 —— 这是正常状态，不是「读不到」。
 *
 * 边界：只写工作区内的插件状态文件（**完整清单以 `lib/ops-files.js` 的 `OPS_FILES` / `LEDGER_FILE` 为准**，
 * 本注释不手抄份数；派生目录与账见 README「状态文件」表，机检 `tests/single-source.test.mjs`）及其同目录临时文件；不删文件、不移动工作区文件（唯一的改名是
 * 自身临时文件发布为文件）、不写工作区外任何路径、不读用户技能根、不判断加载器行为、不做清退归档。
 * 跨进程并发只由递交前重读比对事后收窄：比对与改名之间仍有 TOCTOU 窗口，静默丢更新无法消除，
 * 本引擎不引入分布式锁，也不自动合并他方写入，只检出并告警。
 *
 * 状态文件（工作区根下的 `.ops/`；**唯一清单是 `lib/ops-files.js`**，本文件不重复枚举）：
 *   · 账本类由 `LEDGER_FILE` 给出（人的话 / 角色开关 / 角色下架 / 成员停用 / 交接快照 / 交接单）；
 *   · 派生目录与账（检查点 / 记忆候选 / 免批使用账）见 README 的状态文件表。
 *
 * **看板 / 名册两份不在这一层**：任务与成员归 DSH 原生 Agent Teams（`ctx.agentTeams`），
 * 工作区里同名的 `.ops/board.json` / `.members.json` 是历史遗留文件，
 * 本插件没有写者（`lib/ledger-digest.js` 那条摘要 hook 只读它们，给一句"这是历史账"）。
 *
 * 读写纪律（每个写 action 都遵守，实现见 `readLedger` / `commitLedger` / `transact`）：
 *   · 同一文件的读-改-写经文件队列串行；只读 action 不入队，入队会让它等自己的队尾而自锁。
 *   · 写 action 内不再调用同一文件的写 action——非重入。
 *   · 只有结构化「未找到」信号算空状态；其余读取异常一律中止本次写，绝不降级成空文件。
 *   · 冲突抛出点落在真正写盘之前，因此事务边界重跑幂等安全，重跑上限见 `MAX_CAS_ATTEMPTS`。
 *   · 没写进文件就不返回 ok：失败一律 `{ ok: false, error }`，不向调用方抛异常。
 */

import { collectionOf, commitLedger, foreignWriterWarnings, ledgerPath, optionalText, readLedger, requireText, transact, workspaceRootOf, writerStamp } from '../lib/ledger-store.js'

/** 幂等闸：**同一个运行时只挂一次**（`WeakMap`；值随子 fiber 经 `ctx.effect` 释放，见 `apply` 顶部）。 */
const gateMounted = new WeakMap()

export const inject = ['fs', 'tools']

import { LEDGER_FILE, LEDGER_VERSION, MEMBER_PRESENT_STATUS, MEMBER_RETIRED_STATUS, MEMBER_ROLE_MAX, READ_BOUNDARY, WRITE_BOUNDARY_HANDOFF, WRITE_BOUNDARY_MEMBERS, WRITE_BOUNDARY_ROLES } from './gate/state.js'
import { textTool } from './gate/tool-shape.js'
import { coordinatorCheckOf } from './gate/coordinator.js'
import { statusSnapshot, taskAttemptIdOf, writeScopeWarningsOf, writeScopesOf } from './gate/task-derivations.js'
import { recordHumanWords, registerHumanWordsTools } from './gate/human-words.js'
import { ensureHandoffSnapshot } from './gate/handoff-snapshot.js'
import { registerCheckpointTool, teamCheckpoint } from './gate/checkpoint-tool.js'
import { registerArtifactTool } from './gate/artifact-check.js'
import { registerBoardTools } from './gate/board.js'

// 这两个判定搬进了 `team/gate/`，门面按原导出面重导出（下游契约不变）。
export { coordinatorCheckOf }
export { statusSnapshot, taskAttemptIdOf, writeScopeWarningsOf, writeScopesOf }
export { recordHumanWords }
export { ensureHandoffSnapshot }
export { recordHandoffFor } from './gate/handoff-snapshot.js'
export { teamCheckpoint }



// ── 看板 ─────────────────────────────────────────────────────────────────────

// 里程碑清单的解析在 `lib/milestones.js`（纯函数，引擎与面板宿主共用）。
// 这里 re-export 只为保留引擎原有的导出面，内部不再有第二份实现。
export { parseMilestones } from '../lib/milestones.js'



// ── 工具装配 ─────────────────────────────────────────────────────────────────

/** 登记全部工具。apply 必须是同步函数，异步只发生在各 handler 内。 */
export function apply(ctx) {
	// **一进程只挂一次**（幂等，理由同 team-runtime.js 顶部那段）：旧预设副本 + 插件宿主行
	// 两条路都可能来挂同一份制度层 ⇒ 第二次直接返回。
	// 键 → 本次挂载的标记：**标记随子 fiber 释放**（`ctx.effect`）。宿主行用
	// `ctx.inject(deps, child => apply(child))` 装载，依赖变化时 cordis 会卸载并重跑回调
	// （`cordis/src/registry.ts:169-176`）—— 旧闸不释放会把重挂挡住，工具就再也注册不回来。
	let key = null
	try {
		key = ctx?.root ?? ctx
	} catch {
		key = null // 假 ctx（不是对象）⇒ 不做这道幂等，交给宿主/引擎自己那道
	}
	if (key !== null && key !== undefined) {
		if (gateMounted.has(key)) {
			ctx.logger?.info?.('team-ops 制度层：这个运行时里已经挂过一次，跳过（幂等）。')
			return
		}
		const token = {}
		gateMounted.set(key, token)
		try {
			if (typeof ctx.effect === 'function') {
				ctx.effect(() => () => {
					// 只释放**自己那一份**：新的挂载可能已经改过闸，旧 disposer 不许把新闸删掉。
					if (gateMounted.get(key) === token) gateMounted.delete(key)
				}, 'team-ops: 制度层幂等闸')
			}
		} catch {
			// 注册不了释放回调 ⇒ 退化成进程级闸（旧行为），不影响本次挂载。
		}
	}

	registerHumanWordsTools(ctx)




	registerBoardTools(ctx)


	registerCheckpointTool(ctx)

	registerArtifactTool(ctx)

}

// ── 对运行时那半边的公开面（`team-runtime.js` 唯一允许 import 的东西） ──────────
//
// 为什么不把这些符号一个个 `export`：那会把「谁可以碰文件事务」变成一件靠自觉的事。
// 这里给出一张**点名的清单**，而且只列**运行时真正用到的那些** —— 模块外的插件拿不到
// 各工具的 handler、校验分支与渲染细节；两张清单的差集就是"半边之间的缝"。
//
// 最要紧的一条：清单里的 `transact` 与 `commitLedger` 是**同一个模块实例**里那一份
// （两个插件在同一预设作用域里 import 同一个文件 URL），因此**一个状态文件只有一个写队列**。
// 这条不能靠约定，靠模块单例 —— 所以运行时那半边**必须** import 本模块，不许自己再写一套 IO。
//
// 两组（**只放运行时真在用的**；旧的"文件看板引擎"整簇删掉之后，看板动作与派生不再进这份清单）：
//   · **文件事务**：读、写、递交、按文件串行、路径与工作区解析、写者标记；
//   · **工具装配与判据**：`textTool`（让两边的工具形状完全一致）、`coordinatorCheckOf`（行政面的门）。
export const runtimeBridge = {
	LEDGER_FILE,
	LEDGER_VERSION,
	MEMBER_PRESENT_STATUS,
	MEMBER_RETIRED_STATUS,
	MEMBER_ROLE_MAX,
	READ_BOUNDARY,
	WRITE_BOUNDARY_HANDOFF,
	WRITE_BOUNDARY_MEMBERS,
	WRITE_BOUNDARY_ROLES,
	collectionOf,
	commitLedger,
	coordinatorCheckOf,
	ensureHandoffSnapshot,
	foreignWriterWarnings,
	ledgerPath,
	optionalText,
	readLedger,
	requireText,
	taskAttemptIdOf,
	textTool,
	transact,
	workspaceRootOf,
	writerStamp,
}
