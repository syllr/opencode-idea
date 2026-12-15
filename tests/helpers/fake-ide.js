// Fake JetBrains IDE MCP server for tests: the Streamable-HTTP endpoint the
// plugin uses (`/stream`). Answers `initialize` with a 2xx JSON reply, which is
// all the availability probe needs, and answers `tools/call` like the real IDE:
// it binds follow-up requests to the `Mcp-Session-Id` returned by `initialize`,
// and resolves the target project from `IJ_MCP_SERVER_PROJECT_PATH` — a path the
// server does not consider open fails with the real "Unable to determine the
// target project" message.

import { createServer } from 'node:http';

/**
 * Start a fake IDE MCP server. Resolves `{ server, port, streamRequests,
 * setProjectOpen }`. Pass `port` to bind a specific port (0 = random).
 *
 * 每个实例有**自己**的一份"已打开项目"集合：不同实例之间互不可见。
 *
 * `setProjectOpen(path, open)`: live switch for whether a project path counts as
 * open. `setProjectOpen(false)` is shorthand for clearing this instance's set.
 *
 * `setDelay(fn)`: `(message) => ms`，人为拖慢应答，用来模拟 IDE 冷启动/索引期间的
 * 慢响应（这正是"探测超时"要覆盖的场景）。
 *
 * @param {number} [port]
 */
export function startFakeIde(port = 0) {
  return new Promise((resolve) => {
    let streamRequests = 0;
    let sessionCounter = 0;
    const validSessions = new Set();
    const openProjects = new Set();
    // 按工具名给不同的 text 结果；没登记的走默认的模块清单。`get_project_env` 这类
    // 有自己输出契约的工具靠它返回真实形状。
    const toolResults = new Map();
    // 人为拖慢某次应答：`(message) => ms`。用来模拟"IDE 还在索引、答得很慢"。
    let delayFor = () => 0;

    /** 应答一次请求。单独抽出来只为了能延迟调用。 */
    const respond = (message, req, res) => {
      if (message.method === 'initialize') {
        sessionCounter += 1;
        const sessionId = `fake-session-${sessionCounter}`;
        validSessions.add(sessionId);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: { protocolVersion: '2025-06-18', serverInfo: { name: 'fake', version: '1' } },
          }),
        );
        return;
      }
      if (message.method === 'tools/call') {
        const session = req.headers['mcp-session-id'];
        if (session !== undefined && !validSessions.has(session)) {
          res.writeHead(404).end();
          return;
        }
        const project = req.headers['ij_mcp_server_project_path'];
        if (!project || !openProjects.has(project)) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: 'Unable to determine the target project for the current MCP tool call.',
                  },
                ],
                isError: true,
              },
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        const name = message.params?.name;
        let text = toolResults.get(name)
          ?? (name === 'get_project_context'
            ? '{"revision":"fake","unchanged":false,"PATH":"","variables":{},"servers":[],"deployments":[],"problems":[]}'
            : name === 'get_project_env'
              ? '{"PATH":"","variables":{}}'
              : '{"modules":[]}');
        // `get_project_context` / `get_project_env` 都是项目路径的探测通道：默认返回
        // 当前 header 的项目，已经设置过的结果若缺 `projectPath` 也补上，避免每个测试都手写。
        if (name === 'get_project_context' || name === 'get_project_env') {
          try {
            const parsed = JSON.parse(text);
            if (parsed && typeof parsed === 'object' && typeof parsed.projectPath !== 'string') {
              parsed.projectPath = project;
              text = JSON.stringify(parsed);
            }
          } catch {
            // 不是 JSON：保持原样，让调用方按错误处理
          }
        }
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: { content: [{ type: 'text', text }], isError: false },
          }),
        );
        return;
      }
      res.writeHead(202).end();
    };

    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname !== '/stream' || req.method !== 'POST') {
        res.writeHead(404).end();
        return;
      }
      streamRequests += 1;
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        let message = {};
        try {
          message = JSON.parse(body);
        } catch {
          // ignore
        }
        const delay = delayFor(message) ?? 0;
        if (delay > 0) {
          setTimeout(() => respond(message, req, res), delay);
          return;
        }
        respond(message, req, res);
      });
    });

    server.listen(port, '127.0.0.1', () =>
      resolve({
        server,
        port: server.address().port,
        streamRequests: () => streamRequests,
        /** 模拟 IDE 重启：旧 MCP session 全部失效，后续 tools/call 会收到 404。 */
        revokeSessions: () => {
          validSessions.clear();
        },
        /** Mark a project path as open in this fake IDE (a string path, or `false`). */
        setProjectOpen: (path, open = true) => {
          if (typeof path === 'string' && open) openProjects.add(path);
          else if (typeof path === 'string') openProjects.delete(path);
          else openProjects.clear();
        },
        /** Answer one tool name with a fixed text payload (e.g. `get_project_env`). */
        setToolResult: (name, text) => {
          if (typeof text === 'string') toolResults.set(name, text);
          else toolResults.delete(name);
        },
        /** 人为拖慢应答（`(message) => ms`），模拟 IDE 冷启动/索引期间的慢响应。 */
        setDelay: (fn) => {
          delayFor = typeof fn === 'function' ? fn : () => 0;
        },
      }),
    );
  });
}
