// IDE 工具的**输出**增强。
//
// 和 `idea-tool-defaults.js` 分开:那个管"调用前要传什么",这个管"回来以后怎么读"。
//
// 核心问题:**结构化输出模型看不见**。IDE 的 MCP Server 把 JSON 放在
// `structuredContent` 里,OpenCode 的 MCP client 把它映射成工具的 `output` 字段
// (`packages/core/src/tool/mcp.ts`),而送给模型的 tool-result **只带 `content`**(文本那一份)。
// 于是插件明明返回了 `history[].logFile`、`beforeRunTasks` 这些字段,模型那边一个字都看不到 ——
// 只有那句人话摘要。这就是"工具返回了但 agent 看不见"的根因,这里把它补成文本。

/**
 * 把一段提示接到结果的文本后面,不改原有内容。
 *
 * `Tool.Result.content` 允许 `string` 或 `Content[]`,两种都要覆盖。
 *
 * @param {{ content?: unknown }} result
 * @param {string} text
 * @returns {unknown} 新结果;格式不认识时返回 `undefined`。
 */
function appendText(result, text) {
  const content = result.content;
  if (typeof content === 'string') {
    return { ...result, content: `${content}\n\n${text}` };
  }
  if (Array.isArray(content)) {
    return { ...result, content: [...content, { type: 'text', text }] };
  }
  return undefined;
}

/**
 * 把 IDE 工具的 `structuredContent` 追加成一段文本。
 *
 * 为什么需要:IDE 的 MCP Server 把 JSON 放在 `structuredContent`,OpenCode 的 MCP client
 * 把它映射成工具的 `output`,而**送给模型的 tool-result 只带 `content`**(文本那一份)。
 * 于是插件返回的所有字段(`history[].logFile`、`beforeRunTasks`、`options` …)模型都看不见。
 *
 * 追加而不是替换:那句人话摘要是给模型看的第一眼,JSON 是"要哪个字段自己取"的底稿。
 *
 * @param {unknown} result `Tool.Result`(只读,不改原对象)
 * @param {{ tool: string, prefixes: readonly string[] }} call
 * @returns {unknown} 新的 result;没有结构化输出时返回**原引用**,调用方据此跳过改写。
 */
export function appendIdeStructuredOutput(result, { tool, prefixes }) {
  if (typeof tool !== 'string') return result;
  if (!prefixes.some((prefix) => tool.startsWith(prefix))) return result;
  if (result === null || typeof result !== 'object') return result;

  const structured = result.structuredContent;
  if (structured === null || typeof structured !== 'object') return result;

  // 已经有文本才追加;空 content 的工具(纯 JSON 返回)本来就靠 output 兜底,不用重复。
  const content = result.content;
  const texts =
    typeof content === 'string'
      ? [content]
      : Array.isArray(content)
        ? content
            .filter((item) => item?.type === 'text' && typeof item.text === 'string')
            .map((item) => item.text)
        : [];
  if (texts.length === 0) return result;

  let serialized;
  try {
    serialized = JSON.stringify(structured, null, 2);
  } catch {
    return result;
  }
  if (!serialized) return result;

  const next = appendText(result, `结构化输出（structuredContent）：\n${serialized}`);
  return next ?? result;
}
