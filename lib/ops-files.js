/**
 * 插件状态文件的位置 —— **一个目录、无前缀**。
 *
 * 人的口径（2026-11-05）：`.company-gate.*` 这类文件全部放进工作区的 `.ops/`，
 * 并把 `.company-gate.` 前缀去掉：`human.json` / `roles.json` / `roster.json` /
 * `member-flags.json` / `handoff.json`，压缩检查点在 `.ops/checkpoints/`。
 *
 * 旧布局的迁移 **只在首次写路径上做一次**（U-23a / SEC-06：读路径不再触发写动作）：
 *   · 新文件不在、旧文件在 ⇒ `rename` 过去（跨文件系统退化成 copy + unlink）；
 *   · 两边都在 ⇒ **不动旧的**（不替人删数据；新文件优先），由人自己清理；
 *   · `.ops` 的真实路径不在工作区内（软链指到外面）⇒ **拒绝迁移并回报**，绝不把文件搬出工作区。
 * 读路径只通过 {@link legacyLayoutHintOf} 给一句提示，不建目录、不搬文件。
 *
 * 只碰工作区里的这几个固定文件名；不删目录、不移动别的文件。
 */
import { copyFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

import { realInsideFindings } from './path-safety.js'

/** 状态目录（工作区相对）。 */
export const OPS_DIR = '.ops'

/** 新文件名（相对 `.ops/`）。 */
export const OPS_FILES = {
  human: 'human.json',
  roles: 'roles.json',
  roster: 'roster.json',
  memberFlags: 'member-flags.json',
  handoff: 'handoff.json',
  // 结构化交接单（阶段 3）：跨角色交接的 `{ artifact, path, need }`，与快照 `handoff.json` 不是一回事。
  handoffs: 'handoffs.json',
  // 历史遗留（**已废弃**：不读内容、不写；留在表里只为把那批带前缀的旧文件名迁移成新名字）
  board: 'board.json',
  members: 'members.json',
}

/**
 * `OPS_FILES` 里**只为迁移旧名字而保留**的键（本插件不再写它们）：
 * 状态文件清单（README 表 / 机检）要排除这几个。
 */
export const LEGACY_ONLY_OPS_KEYS = new Set(['board', 'members'])

/** 旧文件名（工作区根，带前缀）。 */
export const LEGACY_FILES = {
  human: '.company-gate.human.json',
  roles: '.company-gate.roles.json',
  roster: '.company-gate.roster.json',
  memberFlags: '.company-gate.member-flags.json',
  handoff: '.company-gate.handoff.json',
  board: '.company-gate.board.json',
  members: '.company-gate.members.json',
}

/** 压缩检查点：旧目录 → 新目录。 */
export const LEGACY_CHECKPOINTS_DIR = '.company-gate.checkpoints'
export const OPS_CHECKPOINTS_DIR = '.ops/checkpoints'

/** 这个进程里已经迁过的工作区（避免每次写都 stat 一圈）；有上限，工作区多了不常驻名单。 */
const migrated = new Set()
const MIGRATED_MAX = 256

/** 旧布局的提示文案（读路径给一句；不改读的结果，也不触发任何写）。 */
const LEGACY_LAYOUT_HINT = '旧布局提示：检测到旧布局（.company-gate.*）—— 读路径不再自动迁移；做一次写操作（例如任意一次 team_checkpoint write 或 human_words 的 record）即迁到 .ops/。'

/** 状态目录绝对路径。 */
export function opsDirOf(workspace) {
	return join(workspace, OPS_DIR)
}

/**
 * 状态文件的**工作区相对路径**（`.ops/<文件名>`）：文件名只有 `OPS_FILES` 一份正文，
 * 目录前缀只有 `OPS_DIR` 一处。引擎、摘要 hook、面板与停用名单都从这里取，不许各自拼字符串。
 * @param key - `OPS_FILES` 的键；拼错了当场抛，不静默给一个不存在的路径。
 */
export function opsFileOf(key) {
	const name = OPS_FILES[key]
	if (typeof name !== 'string') throw new Error(`未知的状态文件：${String(key)}`)
	return `${OPS_DIR}/${name}`
}

/** 状态文件数据版本（写进文件顶层；读取方按它分流）。 */
export const LEDGER_VERSION = 1

/**
 * **本插件会写的**状态文件名 → 工作区相对路径（`LEDGER_FILE.<key>`）。
 *
 * 这张表是**数据**（不是工具描述文本）：引擎、面板、写回执都要用它，因此 U-17 起放在共享层
 * `lib/`；`team/gate/state.js` 转手 re-export，旧 import 路径不受影响。
 */
export const LEDGER_FILE = {
	human: opsFileOf('human'),
	roles: opsFileOf('roles'),
	roster: opsFileOf('roster'),
	memberFlags: opsFileOf('memberFlags'),
	handoff: opsFileOf('handoff'),
}

/**
 * `.ops` 的真实路径是否已越出工作区（软链指到外面）：`null` 放行，否则一句可读理由。
 *
 * 为什么单独一个导出：写路径（`ledger-store.transact`）要在**每一次**写 `.ops/` 目标时都校验，
 * 不能只在"有旧账要迁"时才查 —— 否则没有旧布局的工作区照样能顺着软链把新账写到工作区外。
 * 判据与迁移守卫同一单源（`realInsideFindings`）。
 */
export function opsDirEscapeReasonOf(workspace) {
	const outside = realInsideFindings(workspace, opsDirOf(workspace), { rootLabel: '工作区' })
	if (outside === null) return null
	return '状态目录 .ops 的真实路径不在工作区内（可能是符号链接指到了外面）：写面已拒绝，避免状态文件落到工作区外；请先把 .ops 恢复成工作区内的普通目录。'
}

/** 工作区里还有没有旧布局（只 stat，不写）。读路径用这个决定给不给提示。 */
export function legacyLayoutOf(workspace) {
  if (typeof workspace !== 'string' || workspace === '') return false
  if (existsSync(join(workspace, LEGACY_CHECKPOINTS_DIR))) return true
  return Object.values(LEGACY_FILES).some((oldName) => existsSync(join(workspace, oldName)))
}

/** 旧布局提示（没有旧布局就是 `null`）；只读，供读路径原样带进 warnings / 注入。 */
export function legacyLayoutHintOf(workspace) {
  return legacyLayoutOf(workspace) ? LEGACY_LAYOUT_HINT : null
}

/**
 * 一次性迁移（幂等；同步）。**只在写路径上调用**（`ledger-store.transact` 入口）。
 * @param workspace - 工作区绝对路径。
 * @returns `{ ok: true }`（迁移完成 / 无需迁移 / 迁移失败但没搬出工作区）或
 *          `{ ok: false, reason }`（`.ops` 的真实路径在工作区外 —— 调用方必须 fail-closed）。
 */
export function migrateWorkspaceSync(workspace) {
  if (typeof workspace !== 'string' || workspace === '') return { ok: true }
  if (migrated.has(workspace)) return { ok: true }
  // 到顶整表清一次：只是下一次写多 stat 一圈，迁移本身幂等，不会漏做。
  if (migrated.size >= MIGRATED_MAX) migrated.clear()

  const dir = opsDirOf(workspace)
  const oldDir = join(workspace, LEGACY_CHECKPOINTS_DIR)
  let needed = existsSync(oldDir)
  if (!needed) {
    for (const oldName of Object.values(LEGACY_FILES)) {
      if (existsSync(join(workspace, oldName))) {
        needed = true
        break
      }
    }
  }
  // 没有旧文件：什么都不建（空工作区不该因为写一下多出一个目录）。
  if (!needed) {
    migrated.add(workspace)
    return { ok: true }
  }

  // **防软链越界**：`.ops` 若是指向工作区外的链接，迁移会把旧账搬到工作区外。
  // 用真实路径两侧判定（与 U-12 同一单源）；越界就拒绝迁移，由写路径 fail-closed。
  const escape = opsDirEscapeReasonOf(workspace)
  if (escape !== null) return { ok: false, reason: escape }

  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    return { ok: true }
  }

  for (const [key, oldName] of Object.entries(LEGACY_FILES)) {
    const from = join(workspace, oldName)
    const to = join(dir, OPS_FILES[key])
    if (!existsSync(from) || existsSync(to)) continue
    try {
      renameSync(from, to)
    } catch {
      // 跨文件系统 / 权限：退化成复制 + 删旧（失败就留旧文件，下次还能再试）。
      try {
        copyFileSync(from, to)
        unlinkSync(from)
      } catch {
        /* 留旧文件；读方按"新文件不在"处理 */
      }
    }
  }

  const newDir = join(workspace, OPS_CHECKPOINTS_DIR)
  if (existsSync(oldDir) && !existsSync(newDir)) {
    try {
      renameSync(oldDir, newDir)
    } catch {
      /* 目录迁移失败就不动它（旧目录下的压缩检查点仍可读） */
    }
  }
  migrated.add(workspace)
  return { ok: true }
}
