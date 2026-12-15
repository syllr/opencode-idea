// JetBrains IDE MCP server: endpoint config and availability probe.
//
// HOW THE IDE MCP SERVER WORKS (verified against a real IntelliJ IDEA 2026.2
// server):
//
//   * The IDE exposes a local MCP server at the Streamable-HTTP endpoint
//     `http://127.0.0.1:<port>/stream` (IntelliJ 2026.2+). That is the only
//     transport this plugin supports. The IDE's `stdioMcpServer` bridge was
//     dropped: both transports die with the project's Location services, and the
//     HTTP one at least reports a dead endpoint as an ordinary tool error
//     (which the plugin then heals) instead of hanging silently.
//   * The project a call targets is selected by the project path, carried in the
//     HTTP header `IJ_MCP_SERVER_PROJECT_PATH` (see `serverConfig`).
//   * Availability probe is TWO phases with their own budgets, because they
//     answer different questions: `initialize` asks "is the endpoint there?"
//     (cheap, must be answered fast) and `get_project_context` asks "is THIS project
//     open in it?" (touches the project model, legitimately slow while the IDE
//     indexes after a restart). One shared budget made the second phase inherit
//     whatever the first one left over, so a cold IDE looked like "this project
//     is not open" — see `probeProject`.
//   * The probe reports WHAT it saw (`ok` / `no-project` / `down` / `busy`), not
//     a boolean: the caller has to decide between waiting, opening the project,
//     and telling the user to enable MCP, and those are not the same failure.

export const PROJECT_HEADER = 'IJ_MCP_SERVER_PROJECT_PATH';

/**
 * 探测结论。四种状态对应三种完全不同的后续动作，所以不能用布尔。
 *
 * - `ok`：端点活着，而且打开的就是这个项目 → 可以注册；
 * - `no-project`：MCP 服务正常应答，但目标项目没打开 → `open -a <dir>` 有用；
 * - `down`：连不上/握手被拒（IDE 没开、MCP 服务没启用）→ 拉起 IDE 有用；
 * - `busy`：连上了但没在预算内答完（冷启动、索引中）→ **等**，不要重复拉起。
 */
export const PROBE_OK = 'ok';
export const PROBE_NO_PROJECT = 'no-project';
export const PROBE_DOWN = 'down';
export const PROBE_BUSY = 'busy';

/** `initialize` 的预算：只判"端点在不在"，异常端点必须在 5s 内暴露。 */
export const PROBE_INITIALIZE_TIMEOUT_MS = 5000;
/** `get_project_context` 的预算：它要碰项目模型，冷启动/索引期就是慢。 */
export const PROBE_CALL_TIMEOUT_MS = 15000;

/**
 * The project path in the form the IDE matches against.
 *
 * The IDE takes the project selector in system-independent form (forward
 * slashes) — its own MCP client configuration ships
 * `IJ_MCP_SERVER_PROJECT_PATH: "E:/gitea/secondev-demo"`, even on Windows.
 * OpenCode's `location` is the platform-native path, so on Windows it carries
 * backslashes (`E:\gitea\secondev-demo`) that the IDE does not necessarily
 * match. Normalizing here keeps one spelling on the wire for BOTH senders
 * below; they must agree, or the plugin asks about the project with one path
 * and registers it with another and never matches. On macOS this is a no-op.
 *
 * @param {string} projectPath
 * @returns {string}
 */
export function ideProjectPath(projectPath) {
  return projectPath.replace(/\\/g, '/');
}

/** Streamable-HTTP endpoint exposed by the IDE MCP server (IntelliJ 2026.2+). */
export const MCP_STREAM_PATH = '/stream';

const PROTOCOL_VERSION = '2025-06-18';
const CALL_TIMEOUT_MS = 15000;

/**
 * 插件侧复用的 MCP session 空闲多久后关闭。
 *
 * 为什么复用：IDEA 的 MCP Server 在**每个新会话**上都会把全部工具（当前 120 个）重新
 * 注册一遍，并按工具逐条广播 `ToolListChanged`（实测：一次会话 = 120 条通知）。插件
 * 原来每次探测 / env 刷新都 initialize + DELETE，等于每分钟制造几十次全量注册；客户端
 * 因此反复重载工具目录。复用后一个项目只有一条会话。
 */
const SESSION_IDLE_TTL_MS = 5 * 60_000;

/** key = port | fetch 实现 | 规范化项目路径；fetch 身份进 key 是为了测试里不同假端点互不串。 */
const sessionCache = new Map();
// MCP 服务代次：同一个 key 的缓存 session 因为 IDE 重启被 404 失效并重建时 +1。
// OpenCode 自己的 MCP 客户端在 SSE 断线后仍可能报 connected；这个代次是插件直连侧能
// 最早观测到的「IDE 这一代服务已经换了」信号，用来判断已注册绑定是否过期。
const sessionRevisions = new Map();
const sessionInflight = new Map();
const fetchIds = new WeakMap();
let nextFetchId = 1;

function fetchIdentity(fetchImpl) {
  let id = fetchIds.get(fetchImpl);
  if (id === undefined) {
    id = nextFetchId++;
    fetchIds.set(fetchImpl, id);
  }
  return id;
}

function sessionKey(port, projectPath, fetchImpl) {
  return `${port}|${fetchIdentity(fetchImpl)}|${ideProjectPath(projectPath)}`;
}

async function closeCachedSession(key, fetchImpl) {
  const entry = sessionCache.get(key);
  if (!entry) return;
  sessionCache.delete(key);
  if (!entry.sessionId) return;
  await deleteSession(entry.port, entry.projectPath, entry.sessionId, {fetchImpl, timeoutMs: 1500});
}

/**
 * 取一条可用的 session；没有、过期或换了 fetch 实现就 initialize 一次。
 * 同一 key 的并发调用共享同一次 initialize。
 *
 * @param {number} port
 * @param {string} projectPath
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 * @returns {Promise<string | undefined>}
 */
async function ensureSession(port, projectPath, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const key = sessionKey(port, projectPath, fetchImpl);
  const cached = sessionCache.get(key);
  if (cached && Date.now() - cached.lastUsedAt < SESSION_IDLE_TTL_MS) {
    cached.lastUsedAt = Date.now();
    return cached.sessionId;
  }
  if (cached) void closeCachedSession(key, fetchImpl);

  const running = sessionInflight.get(key);
  if (running) return running;

  const run = (async () => {
    const initialized = await postRequest(
      {fetchImpl, port, projectPath, timeoutMs: options.timeoutMs},
      initializePayload(),
    );
    if (initialized.state) {
      const error = new Error(`IDE MCP 初始化失败（${initialized.state}）：端口 ${port}`);
      error.state = initialized.state;
      throw error;
    }
    if (!initialized.response.ok) {
      const error = new Error(`IDE MCP 初始化返回 HTTP ${initialized.response.status}：端口 ${port}`);
      error.state = PROBE_BUSY;
      throw error;
    }
    const sessionId = sessionIdOf(initialized.response);
    sessionCache.set(key, {
      sessionId,
      lastUsedAt: Date.now(),
      port,
      projectPath,
    });
    return sessionId;
  })();
  sessionInflight.set(key, run);
  try {
    return await run;
  } finally {
    sessionInflight.delete(key);
  }
}

/**
 * 丢掉一条缓存的 session（404 / 结构变化时）。下一次调用会重新 initialize。
 *
 * @param {number} port
 * @param {string} projectPath
 * @param {{ fetchImpl?: typeof fetch }} [options]
 */
export function invalidateIdeSession(port, projectPath, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const key = sessionKey(port, projectPath, fetchImpl);
  sessionRevisions.set(key, (sessionRevisions.get(key) ?? 0) + 1);
  void closeCachedSession(key, fetchImpl);
}

/**
 * 读当前 key 的 MCP 服务代次。只有因 404 重建缓存 session 时才会增长。
 *
 * @param {number} port
 * @param {string} projectPath
 * @param {{ fetchImpl?: typeof fetch }} [options]
 */
export function ideSessionRevision(port, projectPath, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  return sessionRevisions.get(sessionKey(port, projectPath, fetchImpl)) ?? 0;
}

/**
 * 主动关闭本项目缓存的 session（插件卸载 / 删除配置时）。
 *
 * @param {number} port
 * @param {string} projectPath
 * @param {{ fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<void>}
 */
export function closeIdeSession(port, projectPath, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const key = sessionKey(port, projectPath, fetchImpl);
  const run = closeCachedSession(key, fetchImpl);
  // 插件卸载 / 删除配置后，下一次接入从新的代次开始。
  sessionRevisions.delete(key);
  return run;
}

/**
 * Build the OpenCode MCP server config for a given IDE port + project.
 *
 * `codemode: true` exposes the IDE tools through OpenCode's Code Mode: the model
 * reaches them as `tools.ide.<tool>` inside the `execute` tool, instead of every
 * tool (with its full schema) sitting on the provider tool list. The guidance text
 * therefore addresses them by that path, not by the flattened `ide_<tool>` name.
 *
 * The server NAME is not decided here: it is the project's tool prefix, chosen
 * by the caller (always `ide`). See
 * `ide-projects.js` for why the prefix encodes the LEVEL, not the IDE product.
 *
 * @param {number} port
 * @param {string} projectPath
 * @param {{ executionTimeoutMs?: number }} [options]
 */
export function serverConfig(port, projectPath, options = {}) {
  /** @type {Record<string, unknown>} */
  const config = {
    type: 'remote',
    url: `http://127.0.0.1:${port}${MCP_STREAM_PATH}`,
    headers: { [PROJECT_HEADER]: ideProjectPath(projectPath) },
    codemode: true,
  };
  return withExecutionTimeout(config, options);
}

/**
 * Attach OpenCode's per-server execution timeout to an MCP config.
 *
 * OpenCode defaults this to **12 hours**. A wedged IDE MCP server can accept the
 * POST and never answer it, so without a cap a call made after the IDE died
 * would sit unresolved for the whole default. A finite cap turns that hang into
 * an ordinary timeout error the plugin can classify and heal from.
 *
 * @param {Record<string, unknown>} config
 * @param {{ executionTimeoutMs?: number }} options
 */
function withExecutionTimeout(config, options) {
  if (typeof options.executionTimeoutMs === 'number') {
    return { ...config, timeout: { execution: options.executionTimeoutMs } };
  }
  return config;
}


/**
 * Call one MCP tool over the Streamable-HTTP endpoint. Returns the raw tool
 * result (with `isError`), or `undefined` on transport/connect failure.
 *
 * The IDE server answers each POST with a single JSON-RPC response (it does not
 * stream for these calls), so this is a plain request/response.
 *
 * @param {number} port
 * @param {string} projectPath
 * @param {string} name
 * @param {object} [args]
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [options] `timeoutMs: 0` 表示不设超时
 * @returns {Promise<{ isError?: boolean, content?: Array<{ type: string, text?: string }> }>}
 */
/** 每个 IDE 端点一条串行队列：IDE 同一时刻只处理一个工具调用，并发调用只会收到 `busy`。 */
const ideQueues = new Map();

/**
 * 把任务排到同一个 IDE 端点的队尾。
 *
 * 排队而不是并发，是因为 IDE 的 MCP server 不排队：第二个并发请求直接返回 `busy`。
 * 队列里的任务仍受各自的 deadline 约束，轮到它时已经超时就立刻失败，不再发起请求。
 *
 * @template T
 * @param {string} key
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
function enqueueIdeCall(key, task) {
  const previous = ideQueues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(task);
  const tail = run.catch(() => {});
  ideQueues.set(key, tail);
  tail.finally(() => {
    if (ideQueues.get(key) === tail) ideQueues.delete(key);
  });
  return run;
}

export async function callTool(port, projectPath, name, args = {}, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  // remote_* 不设内部超时（用户明确要求卡住由自己取消）；0 / Infinity 表示不挂定时器。
  const timeoutMs = options.timeoutMs ?? CALL_TIMEOUT_MS;
  // 整次调用共用一个预算：调用方给的是"这次工具调用最多等多久"。
  const deadline = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Date.now() + timeoutMs : undefined;
  const remaining = () => (deadline === undefined ? timeoutMs : Math.max(1, deadline - Date.now()));
  if (deadline !== undefined && Date.now() >= deadline) {
    throw new Error(`IDE 调用排队超时（${name}）：前一个工具调用还没结束。`);
  }
  const call = (sessionId) => postRequest(
    {fetchImpl, port, projectPath, sessionId, timeoutMs: remaining()},
    callPayload(name, args),
  );

  return enqueueIdeCall(`${port}|${projectPath}`, async () => {
  let sessionId = await ensureSession(port, projectPath, {fetchImpl, timeoutMs: remaining()});
  let response = await call(sessionId);
  // 缓存的会话被 IDE 关掉了：丢掉它，重新 initialize 一次再重试。
  if (response.response?.status === 404) {
    invalidateIdeSession(port, projectPath, {fetchImpl});
    sessionId = await ensureSession(port, projectPath, {fetchImpl, timeoutMs: remaining()});
    response = await call(sessionId);
  }
  // `busy` 是 IDE 的正常状态（同一时刻只处理一个工具调用），不是失败：
  // 并发调用 / 上一次传输还没收尾时都会遇到。短退避重试，别把原始状态丢给模型。
  for (let attempt = 0; response.state === 'busy' && attempt < 3; attempt += 1) {
    const wait = Math.min(500 * (attempt + 1), Math.max(0, remaining() - 200));
    if (wait <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, wait));
    response = await call(sessionId);
  }
  if (response.state === 'busy') {
    throw new Error(`IDE 正忙（另一个工具调用还在执行）：${name}。稍后再试；并发调用不会排队。`);
  }
  if (response.state) throw new Error(`IDE MCP 调用失败（${response.state}）：${name}`);
  if (!response.response.ok) throw new Error(`IDE MCP 返回 HTTP ${response.response.status}：${name}`);
  const message = await parseToolResponse(response.response, remaining());
  if (!message) throw new Error(`IDE MCP 返回了无法解析的响应：${name}`);
  if (message.error) {
    const detail = message.error?.message ?? JSON.stringify(message.error);
    throw new Error(`IDE MCP 拒绝调用 ${name}：${detail}`);
  }
  return message.result;
  });
}

/**
 * 探测「这个 IDE 的 MCP 服务里，此刻打开着的是不是 `projectPath`」。
 *
 * 两段各有预算：`initialize` 只证明端点在（短），`get_project_context` 才回答项目问题
 * （长）。返回**结论**而不是布尔，调用方才能区分"等"、"开项目"、"拉起 IDE"。
 *
 * 永不抛错：任何失败都折算成一个 `state`。
 *
 * @param {number} port
 * @param {string} projectPath
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   initializeTimeoutMs?: number,
 *   callTimeoutMs?: number,
 * }} [options]
 * @returns {Promise<{ state: string, projectPath?: string, detail?: string }>}
 */
export async function probeProject(port, projectPath, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const callTimeoutMs = options.callTimeoutMs ?? PROBE_CALL_TIMEOUT_MS;
  const deadline = Date.now() + callTimeoutMs;
  const contextRequest = (sessionId) => postRequest({
    fetchImpl,
    port,
    projectPath,
    sessionId,
    timeoutMs: Math.max(1, deadline - Date.now()),
  }, callPayload('get_project_context', {}));

  let sessionId;
  try {
    sessionId = await ensureSession(port, projectPath, {
      fetchImpl,
      timeoutMs: options.initializeTimeoutMs ?? PROBE_INITIALIZE_TIMEOUT_MS,
    });
  } catch (error) {
    return {
      state: error?.state ?? PROBE_DOWN,
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  let response = await contextRequest(sessionId);
  // 缓存会话被 IDE 关掉了：重建一次再判，不能把"session 过期"误读成 down/busy。
  if (response.response?.status === 404) {
    invalidateIdeSession(port, projectPath, {fetchImpl});
    try {
      sessionId = await ensureSession(port, projectPath, {
        fetchImpl,
        timeoutMs: options.initializeTimeoutMs ?? PROBE_INITIALIZE_TIMEOUT_MS,
      });
    } catch (error) {
      return {
        state: error?.state ?? PROBE_DOWN,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    response = await contextRequest(sessionId);
  }
  if (response.state) return {state: response.state};
  if (!response.response.ok) {
    return {state: PROBE_BUSY, detail: `get_project_context HTTP ${response.response.status}`};
  }
  let message;
  try {
    message = await parseToolResponse(response.response, Math.max(1, deadline - Date.now()));
  } catch (error) {
    return {state: PROBE_BUSY, detail: error instanceof Error ? error.message : String(error)};
  }
  if (!message || message.error) {
    return {state: PROBE_BUSY, detail: 'get_project_context JSON-RPC error'};
  }
  const result = message.result;
  if (result?.isError === true) {
    const detail = toolResultText(result);
    // 只有 IDE 明确说“项目没打开”才是 no-project；其它 isError 是服务没答好。
    if (/Unable to determine the target project|doesn't correspond to any open project/i.test(detail)) {
      return {state: PROBE_NO_PROJECT, detail};
    }
    return {state: PROBE_BUSY, detail};
  }
  const payload = (result?.structuredContent && typeof result.structuredContent === 'object')
    ? result.structuredContent
    : toolResultJson(result);
  const reported = typeof payload?.projectPath === 'string' && payload.projectPath !== ''
    ? payload.projectPath
    : undefined;
  if (!reported) return {state: PROBE_BUSY, detail: 'no projectPath in get_project_context'};
  return {state: PROBE_OK, projectPath: reported};
}

/**
 * 终止一次 MCP session（best effort）。
 *
 * @param {number} port
 * @param {string} projectPath
 * @param {string | undefined} sessionId
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 */
export async function deleteSession(port, projectPath, sessionId, options = {}) {
  if (!sessionId) return false;
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 1500);
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}${MCP_STREAM_PATH}`, {
      method: 'DELETE',
      headers: {
        [PROJECT_HEADER]: ideProjectPath(projectPath),
        'Mcp-Session-Id': sessionId,
      },
      signal: controller.signal,
    });
    try {
      response.body?.cancel?.();
    } catch {
      // best effort
    }
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** `tools/call` 的 JSON-RPC 载荷。 */
function callPayload(name, args) {
  return {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name, arguments: args },
  };
}

/** `initialize` 的 JSON-RPC 载荷。 */
function initializePayload() {
  return {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'opencode-idea', version: '0.1.25' },
    },
  };
}

/** The session id `initialize` binds the rest of the exchange to. */
function sessionIdOf(response) {
  return response?.headers?.get?.('mcp-session-id') ?? undefined;
}

/**
 * 一次 POST，带自己的预算。返回 `{response}` 或 `{state}`：超时是 `busy`（端点可能
 * 在，只是没答完），其它传输错误是 `down`（连不上）。
 *
 * 预算按调用单独计算 —— 这正是原来的 bug：两次 POST 共用一个 AbortController，第二次
 * 只能吃第一次的剩饭。
 */
async function postRequest({fetchImpl, port, projectPath, sessionId, timeoutMs}, payload) {
  const controller = new AbortController();
  const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? setTimeout(() => controller.abort(), timeoutMs)
    : undefined;
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}${MCP_STREAM_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        [PROJECT_HEADER]: ideProjectPath(projectPath),
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    return {response};
  } catch (error) {
    return {state: aborted(error) ? PROBE_BUSY : PROBE_DOWN};
  } finally {
    clearTimeout(timer);
  }
}

/** 这个异常是不是"我们自己掐断的"（超时），而不是对端拒绝。 */
function aborted(error) {
  return error?.name === 'AbortError' || error?.cause?.name === 'AbortError';
}

/**
 * 工具结果里的文本（多个 text part 拼成一段）。
 *
 * 导出是因为 `plugin.js` 也要从 `get_project_context` 的结果里读 JSON —— 两处各写一份
 * 「过滤 text part → 拼接 → JSON.parse」只会漂成两种行为。
 */
export function toolResultText(result) {
  const parts = Array.isArray(result?.content) ? result.content : [];
  return parts
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

/** 工具结果文本里的 JSON（IDE 把结构塞进 text 时用）。 */
export function toolResultJson(result) {
  try {
    return JSON.parse(toolResultText(result));
  } catch {
    return undefined;
  }
}

/**
 * 读响应体也要受预算约束：`fetch` 只等到响应头，body 可能永远不来。
 *
 * @param {Response} response
 * @param {number} timeoutMs
 */
async function readResponseText(response, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return response.text();
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        response.body?.cancel?.();
      } catch {
        // best effort
      }
      reject(new Error('读取 IDE MCP 响应体超时'));
    }, timeoutMs);
    response.text().then(
      (text) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(text);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Read a JSON-RPC reply that may arrive as plain JSON or as an SSE `message`. */
async function parseToolResponse(response, timeoutMs) {
  const text = await readResponseText(response, timeoutMs);
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('text/event-stream')) {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  }
  for (const block of text.split('\n\n')) {
    const data = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trim())
      .join('\n');
    if (!data) continue;
    try {
      const message = JSON.parse(data);
      if (message.id === 2) return message;
    } catch {
      // ignore malformed frame
    }
  }
  return undefined;
}
