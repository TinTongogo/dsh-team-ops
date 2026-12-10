/**
 * **看板纯派生（薄 re-export）**：四个纯函数的唯一正文在共享层 `lib/task-derivations.js`（U-17 下移）。
 *
 * 保留这个文件是为了门面 `team/company-gate.js` 的旧 re-export 不破；五档顺序仍来自
 * `lib/board-status.js`（与 `lib/task-derivations.js` 同一个引用）。
 */
export { BOARD_CLAIMED_STATUS, statusSnapshot, taskAttemptIdOf, writeScopeWarningsOf, writeScopesOf } from '../../lib/task-derivations.js'
