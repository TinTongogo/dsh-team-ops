/**
 * **统一的工具定义**（U-13 S1：从门面入口抽出）。
 *
 * 参数 schema 用原始 JSON Schema（注册表直接投影给模型），输出声明为字符串，
 * `execute` 把动作结果序列化成 JSON 字符串。制度层与运行时层的工具都经这里装配，
 * 于是两边的形状、失败语义与输出声明只可能有一份。
 */
import { failJson, okJson } from '../../lib/ledger-store.js'

/**
 * 统一的工具定义：参数 schema 用原始 JSON Schema（注册表直接投影给模型），
 * 输出声明为字符串，`execute` 把动作结果序列化成 JSON 字符串。
 * 一切失败都在这里转成 `{ ok: false, error }`，不向调用方抛异常。
 */
export function textTool(options) {
	return {
		name: options.name,
		description: options.description,
		parameters: options.parameters,
		output: {
			schema: { type: 'string', description: 'JSON 字符串：成功形如 {"ok":true,...}，失败形如 {"ok":false,"error":"原因"}。' },
			render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
		},
		async execute(args, exec) {
			try {
				return okJson(await options.run(args ?? {}, exec ?? {}))
			} catch (error) {
				return failJson(error)
			}
		},
	}
}
