/**
 * **协调者门（薄 re-export）**：判据的唯一正文在共享层 `lib/coordinator-gate.js`（U-17 下移）。
 *
 * 保留这个文件是为了两类旧引用不破：team 家族内部的 `./coordinator.js`，以及门面
 * `team/company-gate.js` 的 `re-export`（导出面 / `runtimeBridge` 的 25 键都不变）。
 */
export { COORDINATOR_ONLY_TASK_ACTIONS, coordinatorCheckOf } from '../../lib/coordinator-gate.js'
