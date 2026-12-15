// IDE MCP 连接状态的纯决策。
//
// 插件里同时存在两个「看起来连着」的来源：
//   * OpenCode 的 MCP 连接状态（ctx.mcp.list）与工具注册表；
//   * 插件自己直连 IDE 的探测结果（health）与已经注册进 OpenCode 的绑定（applied）。
//
// OpenCode 2.5.1 的 remote MCP 在 SSE 断线后不会立刻改状态：它只打 transport error，
// 状态仍然是 connected、旧工具也还在，直到某次工具调用收到 404 才转为失败并重连。
// 所以「OpenCode 说 connected」不能单独作为存活证据。这里把三个事实（配置、IDE 健康
// 代次、已注册绑定）合成唯一的「是否可用 / 是否过期」结论，避免散落的布尔 latch。

/**
 * 推导当前连接结论。
 *
 * - `configured`：项目是否写过接入标记；
 * - `applied`：当前已注册进 OpenCode 的绑定 `{ port, projectPath, generation, ready }`；
 * - `health`：插件直连侧最近一次观测 `{ state, port, projectPath, generation }`；
 * - `mcpStatus`：OpenCode `ctx.mcp.list()` 里 `ide` 的 status（`connected` / `failed` /
 *   `disabled` / `needs_auth` / `pending` / `none` / `unknown`）；
 * - `hasTools`：注册表里是否还有 `ide_*` 工具（只作兼容回退，不作为独立存活证据）；
 * - `sameProjectPath`：两个路径是否同一个项目目录。
 *
 * @returns {{ connected: boolean, stale: boolean, reason: string }}
 */
export function deriveConnection({
    configured,
    applied,
    health,
    mcpStatus = 'unknown',
    hasTools = false,
    sameProjectPath = (a, b) => a === b,
}) {
    const failedStatus = mcpStatus === 'failed' || mcpStatus === 'disabled' || mcpStatus === 'needs_auth';
    const toolsFallback = mcpStatus === 'connected' ? true : failedStatus ? false : Boolean(hasTools);

    if (!configured) {
        return {connected: toolsFallback, stale: false, reason: 'unconfigured'};
    }
    if (!applied || !applied.ready) {
        return {connected: false, stale: false, reason: 'unregistered'};
    }
    if (failedStatus) {
        return {connected: false, stale: true, reason: `mcp-${mcpStatus}`};
    }
    // IDE 重启后服务代次会变；health 掉线 / 端口漂移 / 项目不匹配都说明旧绑定过期。
    const healthy = Boolean(health)
        && health.state === 'ok'
        && health.port === applied.port
        && health.generation === applied.generation
        && sameProjectPath(health.projectPath ?? applied.projectPath, applied.projectPath);
    if (!healthy) {
        return {connected: false, stale: true, reason: 'stale'};
    }
    if (mcpStatus === 'connected') {
        return {connected: true, stale: false, reason: 'connected'};
    }
    if (hasTools) {
        return {connected: true, stale: false, reason: 'tools'};
    }
    return {connected: false, stale: true, reason: 'tools-missing'};
}

/**
 * 把一次探测结论折算成 health 快照。只有 `ok` 才携带该端口的服务代次。
 *
 * @param {{ state: string, port?: number, projectPath?: string }} probe
 * @param {{ projectPath: string, generation?: number, now?: number }} context
 */
export function healthFromProbe(probe, {projectPath, generation, now = Date.now()}) {
    return {
        state: probe?.state,
        port: probe?.port,
        projectPath: probe?.state === 'ok' ? (probe.projectPath ?? projectPath) : projectPath,
        generation: probe?.state === 'ok' ? generation : undefined,
        at: now,
    };
}

/**
 * 记录一次探测失败后的跨消息退避状态（纯函数，调用方负责持久化到自己的 state）。
 *
 * @param {{ count?: number, state?: string, at?: number, nextAt?: number }} previous
 * @param {string} state 探测结论（`down` / `no-project` / `busy` / `env` / `tools`）
 * @param {{ now?: number, retryDelay: (attempt: number) => number }} options
 */
export function nextProbeFailure(previous, state, {now = Date.now(), retryDelay}) {
    const count = (previous?.count ?? 0) + 1;
    const wait = retryDelay(count - 1);
    return {count, state, at: now, nextAt: now + wait, wait};
}
