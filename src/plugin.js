// opencode-idea — OpenCode plugin entry.
//
// 一个 OpenCode 会话只对应**一个** JetBrains 项目：当前 workspace root。
// 工具前缀固定 `ide_`，IDE 打开的项目目录必须和 workspace root 完全相同。
//
// 数据模型在 `ide-projects.js`；这里只做编排：探测、注册、提示词、命令、工具。
//
// For a root project the user opted in, this plugin:
//   1. registers one IDE MCP server (`ide`) scoped to the project through the
//      `IJ_MCP_SERVER_PROJECT_PATH` header; injects direct-call guidance; and
//      hides the IDE tools that must not reach the model;
//   2. registers `/open-in-ide` (接入当前项目) and `/delete-in-ide` (删掉配置);
//   3. registers the shipped skills (`skills/<id>/SKILL.md`) — marked projects
//      only, and each one also gated on the IDE tools it drives.
//
// 未写过标记的 root 完全不动；setup 只读标记，不探测、不连接 IDE。接入由
// `/open-in-ide` 触发：写标记 → 探测（必要时 open -a）→ 注册 `ide` MCP → 拉环境变量。
//
// 连接状态只有一份事实源（见 ide-connection.js）：
//   * 插件直连 IDE 的 health（含 MCP 服务代次 generation，IDE 重启导致 404 重建时 +1）；
//   * 已注册进 OpenCode 的 applied 绑定（port + projectPath + generation + tools ready）；
//   * 配置标记 config。
//
// `ctx.mcp.list()` 的 connected 只作参考：OpenCode 2.5.1 在 SSE 断线后状态不会变，
// 旧工具也会残留；真正判断是否过期要靠 health.generation 与 applied 比较。
//
// 所有入口（prompt / context / 工具错误 / 10s 同步 / 重试定时器）都只调用同一个串行化
// 的 `ensureConnection`：探测 → 必要时拉起（受 guard/冷却约束）→ 按需拆装注册 → 拉 env。
// 10s 同步走插件自己的 MCP session；IDE 重启后旧 session 404 重建会让 generation 增长，
// 下一轮同步立刻触发后台重建注册（≤10s 兜底）。busy 只退避不拉起，down/no-project 才允许
// `open -g`；失败按 1/2/4 秒退避并记日志，`/open-in-ide` 可绕过冷却。
//
// `Plugin.define` from `@opencode/plugin` is an identity function, so a plain
// `{ id, setup }` object is the whole plugin contract. Exporting it directly
// avoids a runtime dependency on `@opencode/plugin`; the only runtime dependency
// is `ssh2`.

import {statSync} from 'node:fs';

import {
    callTool,
    closeIdeSession,
    ideSessionRevision,
    PROBE_DOWN,
    PROBE_INITIALIZE_TIMEOUT_MS,
    PROBE_NO_PROJECT,
    PROBE_BUSY,
    PROBE_OK,
    probeProject,
    serverConfig,
    toolResultJson,
} from './mcp/idea.js';
import {
    applyDescriptionOverrides,
    applyIdeToolDefaults,
    hideForcedArguments,
    raiseMinimumArguments,
} from './mcp/idea-tool-defaults.js';
import {appendDirectoryTreeTruncationNotice, appendIdeStructuredOutput} from './mcp/idea-tool-output.js';
import {currentProjectPath} from './project.js';
import {RETRY_BACKOFF_MS, retryDelayMs} from './backoff.js';
import {deriveConnection, healthFromProbe, nextProbeFailure} from './ide-connection.js';
import {
    autoLaunchSupported,
    createLaunchGuard,
    ideAppName,
    openInIde,
} from './ide-launcher.js';
import {
    appendGuidance,
    appendIdeRecoveryGuidance,
} from './ide-guidance.js';
import {
    IDE_PORTS,
    IDEA_PORT_SCAN_SPAN,
    MARK_VERSION,
    ROOT_SERVER_NAME,
    markKeyFor,
    parseCurrentMark,
    parseMark,
    serializeMark,
} from './ide-projects.js';
import {readSkills} from './skill/loader.js';
import {
    appendPlanGuidance,
    formatPlanList,
    planChoosePrompt,
    planDeletePrompt,
    planDirectory,
} from './plan.js';
import {logEvent} from './log.js';
import {
    createRemoteToolset,
    remoteShellTool,
    remoteListServersTool,
} from './remote/tools.js';
import {HostsConfigError, mergeIdeDeployments, syncRemoteConfig} from './remote/persist.js';
import {projectHostsPath} from './remote/hosts.js';
import {
    DOCKER_DEPLOY_DISPLAY,
    REMOTE_SHELL_DISPLAY,
    REMOTE_FILES_DISPLAY,
    ideTool,
    dockerDeployPrompt,
    remoteShellPrompt,
    remoteFilesPrompt,
} from './remote/prompts.js';
import {
    DOCKER_MANAGER_DISPLAY,
    JOB_MANAGER_DISPLAY,
    RUN_JOB_DISPLAY,
    RUN_SERVICE_DISPLAY,
    SERVICE_MANAGER_DISPLAY,
    WORKFLOW_DISPLAY,
    WORKFLOW_MANAGER_DISPLAY,
    dockerManagerPrompt,
    jobManagerPrompt,
    runJobPrompt,
    runServicePrompt,
    serviceManagerPrompt,
    workflowManagerPrompt,
    workflowPrompt,
} from './run-prompts.js';

/**
 * 一次**逻辑探测**的总预算：在这段时间里按退避重试着探测，直到拿到结论。
 *
 * 为什么不是"单次请求超时"：冷启动/索引期 IDE 会把 `get_project_context` 拖住，单发一次短预算
 * 必然误判成"这个项目没打开"。这里给的是"这次探测最多等多久"，内部的两次握手各有
 * 自己的预算（见 `mcp/idea.js` 的 `probeProject`）。
 */
const DEFAULT_MCP_PROBE_TIMEOUT_MS = 25000;
// 单次尝试里 `get_project_context` 的等待上限。索引期它会明显变慢，不能按 localhost 的
// 速度假设给它 15s；总预算 25s 仍然留有重试空间。
const DEFAULT_PROBE_ATTEMPT_TIMEOUT_MS = 15000;
// `prompt` 钩子会 await 探测；给它一个更短的预算，避免索引期把用户消息卡住。
const PROMPT_PROBE_BUDGET_MS = 6000;
// 后台 busy/失败重试链的总次数：1s、2s、4s… 最多 8 次（约 25s）。
// 拉长没有意义 —— IDE 真回去了，下一条消息的自愈会立刻接上；无限重试只会让
// 一个关掉的 IDE 每 4s 被探测一次，直到进程退出。
const BUSY_RETRY_MAX_ATTEMPTS = 8;
// A cold IDE can take tens of seconds before its bundled MCP server listens.
// After `open -a`, poll for the endpoint instead of reporting failure once.
const DEFAULT_MCP_START_TIMEOUT_MS = 60000;
const DEFAULT_TOOL_REFRESH_TIMEOUT_MS = 5000;
// Hard cap on ONE IDE MCP tool call. OpenCode's own default is 12 hours, and a
// wedged IDE MCP server can accept a POST and never answer it — so a call made
// after the IDE died would otherwise sit unresolved for 12h. 10 minutes is far
// beyond any normal IDE tool and turns that hang into a normal error the failure
// classifier can act on.
const DEFAULT_EXECUTION_TIMEOUT_MS = 600000;
// `get_project_context` is a small read that the connect flow AWAITS. Three seconds
// is enough for a healthy IDE and short enough that a wedged one cannot stall
// `/open-in-ide` or a shell creation.
const PROJECT_ENV_TIMEOUT_MS = 5000;
// `get_project_context` 的客户端缓存：10s 内的多次读取共用一个快照。
// 它同时是探活 / shell 注入 / remote_shell / 部署对账的唯一数据源。
const IDE_CONTEXT_TTL_MS = 10000;
// 定时同步间隔：每次都是全量快照，两边都没变时合并与推 IDE 都是空操作。
const IDE_CONTEXT_POLL_MS = 10000;
// `get_project_context.servers` / `sync_deployments`：前者是一次读，后者会写 IDE 的 Deployment 配置
// 并触发 UI 刷新，给 10s 的余量；仍然是一个有界上限，不会挂住命令。
const IDE_CONFIG_TIMEOUT_MS = 10000;

// The project environment is also re-read while the session runs (SDK / Maven
// settings can change under a live IDE). One read per minute per session is
// plenty: a shell that starts within the window reuses the cached value.
const PROJECT_ENV_TTL_MS = 60000;
// PATH is the one variable the caller owns: IDE directories are PREPENDED so the
// configured SDK wins over whatever the host shell already had.
const PATH_DELIMITER = process.platform === 'win32' ? ';' : ':';

/**
 * 是否在命令文本最前面再前置一次 PATH。
 *
 * 这段前置存在的唯一理由：Linux/macOS 上 `~/.zshenv` 里的 `brew shellenv`、
 * `export PATH="...:$PATH"` 会在 spawn 之后把 PATH 再排一遍，把注入的 SDK 挤到后面。
 * Windows 上 PATH 已由 `create.before` 写进 spawn env，且 PowerShell 以
 * `-NoProfile -Command` 启动、不读启动脚本，不存在这个重排问题；而生成的
 * `export PATH='a';'b':"$PATH"` 是 bash 语法，pwsh 解析阶段就 ParserError
 * （整条命令一个字都执行不到）。Git Bash 也不该走：PATH_DELIMITER 是 `;`、
 * 路径是 `C:\...`，与 bash 的 `:` 语义并不兼容。
 *
 * @param {string} [platform] 默认取当前平台；参数化只是为了可测。
 * @returns {boolean}
 */
export function needsCommandPathPrelude(platform = process.platform) {
    return platform !== 'win32';
}

/**
 * Parse a `get_project_context` result into `{ PATH, variables }`.
 *
 * `structuredContent` is preferred (registered with the tool's output schema);
 * the text body is the fallback because an error result carries no structured
 * content and some IDE builds only fill the text part.
 *
 * @param {{ isError?: boolean, content?: unknown, structuredContent?: unknown } | undefined} result
 * @returns {{ PATH: string, variables: Record<string, string>, projectPath?: string } | undefined}
 */
export function projectEnvFromResult(result) {
    if (!result || result.isError === true) return undefined;
    const payload = (result.structuredContent && typeof result.structuredContent === 'object')
        ? result.structuredContent
        : toolResultJson(result);
    // 新形状把环境塞在 `env` 下（沿 `get_project_context` 的字段分组）；
    // 旧形状是顶层 `{PATH, variables}`，两条都认，调用方不用关心版本。
    const nested = payload?.env && typeof payload.env === 'object' ? payload.env : payload;
    const env = normalizeProjectEnv(nested);
    if (!env) return undefined;
    if (typeof payload?.projectPath === 'string' && payload.projectPath !== '') {
        env.projectPath = payload.projectPath;
    }
    return env;
}

/**
 * 两个项目路径是否**完全同一个目录**（不是父子关系）。
 *
 * IDE 会把"落在某个已打开项目目录树内"的路径解析到那个项目，所以只靠一次成功的
 * 工具调用无法判断 IDE 打开的是不是同一个目录；必须比较 `get_project_context` 返回的
 * `projectPath`。macOS / Windows 的文件系统大小写不敏感，比较时统一小写。
 *
 * @param {string} left
 * @param {string} right
 */
export function sameProjectPath(left, right) {
    const normalize = (value) => value.replace(/\\/g, '/').replace(/\/+$/, '');
    const a = normalize(left);
    const b = normalize(right);
    return process.platform === 'win32' || process.platform === 'darwin'
        ? a.toLowerCase() === b.toLowerCase()
        : a === b;
}

/** @param {unknown} value */
function normalizeProjectEnv(value) {
    if (!value || typeof value !== 'object') return undefined;
    const record = /** @type {Record<string, unknown>} */ (value);
    const hasPath = typeof record.PATH === 'string';
    const hasVariables = Boolean(record.variables) && typeof record.variables === 'object';
    // 其它工具也会返回 JSON（`{"modules":[]}` 之类）。没有这两个键就不是 env，
    // 否则任何一次成功的工具调用都会被误当成"环境已就绪"。
    if (!hasPath && !hasVariables) return undefined;
    const PATH = hasPath ? /** @type {string} */ (record.PATH) : '';
    /** @type {Record<string, string>} */
    const variables = {};
    const raw = record.variables;
    if (raw && typeof raw === 'object') {
        for (const [key, entry] of Object.entries(/** @type {Record<string, unknown>} */ (raw))) {
            if (typeof entry === 'string') variables[key] = entry;
        }
    }
    return {PATH, variables};
}

/**
 * Parse a `get_project_context.servers` result into the plugin's own server shape.
 *
 * 只认有 name + host 的条目；其余字段缺了就用默认值 —— 凭据缺失的服务器仍然列出来
 * （`remote_list_servers` 要能看到它），执行时才报"没有凭据"。
 *
 * IDE 只提供 SSH 配置与凭据：deployment / exclude 全部来自 hosts.json，
 * 所以这里固定给一个空数组，由 `mergeServers` 保留项目层的 mapping。
 *
 * @param {{ isError?: boolean, content?: unknown, structuredContent?: unknown } | undefined} result
 */
export function ideServersFromResult(result) {
    if (!result || result.isError === true) return [];
    const payload = (result.structuredContent && typeof result.structuredContent === 'object')
        ? result.structuredContent
        : toolResultJson(result);
    const servers = /** @type {{ servers?: unknown }} */ (payload)?.servers;
    if (!Array.isArray(servers)) return [];

    return servers.flatMap((entry) => {
        if (!entry || typeof entry !== 'object') return [];
        const record = /** @type {Record<string, unknown>} */ (entry);
        const name = typeof record.name === 'string' ? record.name.trim() : '';
        const host = typeof record.host === 'string' ? record.host : '';
        if (!name || !host) return [];
        const password = typeof record.password === 'string' && record.password !== ''
            ? record.password
            : undefined;
        const passphrase = typeof record.passphrase === 'string' && record.passphrase !== ''
            ? record.passphrase
            : undefined;
        const privateKeyPath = typeof record.privateKeyPath === 'string' && record.privateKeyPath !== ''
            ? record.privateKeyPath
            : undefined;
        // `authType` 必须带出去：persist.js 的写回逻辑靠它决定写哪一套凭据，
        // 丢了它就会把 hosts.json 里的密码删掉且不补回。
        const authType = typeof record.authType === 'string' && record.authType !== ''
            ? record.authType
            : password
                ? 'PASSWORD'
                : privateKeyPath
                    ? 'KEY_PAIR'
                    : 'OPEN_SSH';
        return [{
            name,
            host,
            port: typeof record.port === 'number' && record.port > 0 ? record.port : 22,
            username: typeof record.username === 'string' ? record.username : '',
            authType,
            password,
            passphrase,
            privateKeyPath,
            deployments: [],
            source: 'ide',
        }];
    });
}

/**
 * IDE MCP tools that must never reach the model, listed by **suffix**.
 *
 * 存后缀而不是完整工具名:IDE 工具都以 `ide_` 开头,写死 `idea_...` 会永远命中不了。
 * 展开由 `removeHiddenIdeTools` 按当前前缀从注册表里删除。
 *
 * Grouped by the IDE's Exposed Tools page so the list stays auditable. Anything
 * listed here is stripped from every model request, even while the IDE is up.
 *
 * - VCS: `git_status` returns porcelain codes only and `get_repositories` is
 *   covered by the native git tool, which also handles diff/log/blame.
 * - Router: `execute_tool` is the IDE's router-mode dispatcher. Router-only
 *   mode is off, so every routed tool is exposed directly with its full schema
 *   and this dispatcher is redundant. Revisit if router-only mode is enabled.
 * - Debugger (`xdebug_*`): the Debugger MCP toolset. Rarely needed, and a real
 *   debug session is driven from the IDE window anyway.
 * - Dev Kit MCP: IntelliJ Platform plugin-development tools (Split Mode module
 *   kinds, the New IntelliJ Module scaffold, Read/Write lock and EDT threading
 *   analysis). Useless outside IntelliJ Platform plugin work.
 * - Inspection KTS MCP: inspection.kts authoring helpers (PSI tree, API docs,
 *   examples, run). Also IntelliJ Platform plugin-development only.
 * - Python Environment MCP: Python interpreter detection and configuration.
 *   Hidden; a project's interpreter is chosen in the IDE's own settings, and the
 *   model has no business reconfiguring it.
 * - Database: the connection tools (`create` / `edit`) stay hidden because the
 *   user configures data sources in the IDE. The query tools are hidden too —
 *   the IDE is not this plugin's idea of a database client, and a model that
 *   wants to inspect a database should be told to use a real one.
 * - Plain file **search**: `search_text` / `search_regex` / `search_file` each
 *   have a native tool that does the job (`grep` / `grep -E` / `glob`);
 *   routing them through the IDE only adds a hop. `read_file` is NOT hidden —
 *   it is the only way to read a file inside a jar (`<jar>!/<entry>`) or the
 *   JDK's `jrt://` image, so the guidance keeps it for exactly that and sends
 *   ordinary reads to the native tool.
 * - Plain file **write**: `create_new_file` is **hidden** — the native `write`
 *   does the same job without the extra hop. `apply_patch` is **kept**, and the
 *   reason it used to be hidden turned out to be wrong.
 *   It was hidden because "the IDE's patch tool is brittle in a way that costs
 *   real time — it matches hunks by exact context text, so a quote or a corner
 *   bracket normalised somewhere on the way in fails the whole hunk
 *   (`Hunk context not found`)". Measured against a real IDE (2026.2.3), that
 *   brittleness is **contained, not destructive**: a hunk that does not match
 *   fails on its own and leaves the file untouched, and the tool names the file
 *   it failed on ("scratch/a.ts: Hunk context not found"). It is not a reason
 *   to hide the tool.
 *   What made it worth keeping is what it does that nothing else here does:
 *   **one call patches many files** (Codex `*** Update File:` sections or a
 *   unified git diff, both verified). The native `edit` / `write` are
 *   single-file. OpenCode has a multi-file `patch` of its own — a DIFFERENT
 *   tool, with a different parameter and a different patch dialect, and it is
 *   only exposed to GPT models — so on any other model there is nothing for a
 *   "same change across a dozen files" job. Measured, the model answered that
 *   gap by writing a Python script that rewrites whole files: slower, and it
 *   silently reformats the parts it was not asked to touch. `apply_patch`
 *   touches only the lines it declares, reports how many hunks applied, and
 *   names the ones that did not.
 *   The guidance never mentions the native `patch`: most models do not have it
 *   in their tool list, and naming a tool that is not there only makes the
 *   model look for it (or mix the two parameter names up).
 *   `rename_refactoring` and `reformat_file` stay: both are capabilities the
 *   native tools do not have.
 * - IDE terminal: `execute_terminal_command` does NOT inherit the project's
 *   environment. It was exposed on the assumption that it ran with the SDKs the
 *   user configured in the IDE (JDK, Node, Python, ...), but measured against a
 *   real IDE it brings no environment a native `shell` call does not already
 *   have. The project environment is delivered by `get_project_context` through the
 *   plugin's own `shell` hook, so the native shell IS the project shell. Remote
 *   commands are handled by this plugin's `remote_shell` (over SSH) instead of the
 *   IDE's own remote terminal, so those tools are hidden as well.
 * - Environment / credential channels: `get_project_context` and
 *   `get_project_context.servers` are data channels for this plugin, not tasks. The
 *   model never needs them, and exposing them only invites calls that duplicate
 *   what the plugin already does.
 */
export const HIDDEN_IDE_TOOL_SUFFIXES = [
    // VCS
    'git_status',
    'get_repositories',
    // Router
    'execute_tool',
    // Run: the built-in `execute_run_configuration` waits for the process to EXIT, which is
    // wrong for services (never exits) and useless for Docker deployments (no Run content at
    // all). The dedicated `run_service` / `run_job` / `run_docker` tools return what each kind
    // actually means — triggered / exit code / deployment status — and its "temporary
    // configuration from a code location" mode is not needed here. Keeping it would only give
    // the model another way to hang.
    'execute_run_configuration',
    // `get_run_configurations` is the built-in listing tool; the companion plugin's
    // `list_run_configurations` replaces it (kind filter + our shape). Leaving both visible made the
    // model call the wrong one and get a different JSON shape.
    'get_run_configurations',
    // IDE terminal: no advantage over the native shell (see the note above).
    'execute_terminal_command',
    // Remote terminal / transfer: replaced by this plugin's remote_shell and the IDE's own
    // upload_deployment / download_deployment. These suffixes name tools the companion plugin
    // no longer ships — they stay here so an older installation cannot leak them to the model.
    'execute_in_remote_host',
    'terminal_read',
    'terminal_interrupt',
    'list_terminals',
    'list_server_deployments',
    'upload_to_deployment',
    'download_from_deployment',
    'get_deployment_task_status',
    // The one read channel: project env + SSH credentials + deployment mappings. Consumed by
    // the shell hook, remote_shell and the periodic reconcile (see the note above).
    'get_project_context',
    // Retired names from the previous channel split: keep hiding them so a not-yet-upgraded
    // companion plugin cannot leak them to the model.
    'get_project_env',
    'get_ssh_servers',
    // Deployment writer: consumed by the periodic reconcile (hosts.json → IDE).
    'sync_deployments',
    // Debugger
    'xdebug_control_session',
    'xdebug_evaluate_expression',
    'xdebug_get_debugger_status',
    'xdebug_get_frame_values',
    'xdebug_get_stack',
    'xdebug_get_threads',
    'xdebug_get_value_by_path',
    'xdebug_list_breakpoints',
    'xdebug_remove_breakpoint',
    'xdebug_run_to_line',
    'xdebug_set_breakpoint',
    'xdebug_set_variable',
    'xdebug_start_debugger_session',
    // Dev Kit MCP
    'collect_split_mode_compatibility_issues',
    'create_ij_module',
    'find_lock_requirements_usages',
    'find_threading_requirements_usages',
    'recognize_ij_module_kind',
    'recognize_split_mode_api_kind',
    // Inspection KTS MCP
    'generate_inspection_kts_api',
    'generate_inspection_kts_examples',
    'generate_psi_tree',
    'run_inspection_kts',
    // Python Environment MCP
    'configure_python_interpreter',
    'get_python_environment',
    // Database: connections are the user's, and the IDE is not this plugin's
    // database client.
    'create_database_connection',
    'edit_database_connection',
    'list_database_connections',
    'test_database_connection',
    'list_database_schemas',
    'list_schema_object_kinds',
    'list_schema_objects',
    'introspect_schema',
    'get_database_object_description',
    'execute_sql_query',
    'fetch_query_result',
    'preview_table_data',
    'list_recent_sql_queries',
    'cancel_sql_query',
    // Plain file SEARCH with a native equivalent (`read_file` stays: only it can
    // read inside a jar or the jrt:// image). Plain file WRITE stays visible on
    // purpose — see the note above: writing through the IDE is what keeps the
    // IDE's in-memory copy and the file on disk the same thing.
    'search_text',
    'search_regex',
    'search_file',
    // File WRITE: `create_new_file` is dropped (the native `write` covers it),
    // but `apply_patch` STAYS — it is the only multi-file writer on models that
    // do not get OpenCode's own `patch` tool (a DIFFERENT tool, GPT-only).
    // `edit_file` is the companion plugin's own writer, dropped by the plugin
    // itself — hiding it only covers the older installed copies.
    'create_new_file',
    'edit_file',
];

/**
 * Remove the hidden IDE tools from one request's tool record, for every prefix.
 *
 * 入参是**后缀**列表,这里按当前前缀展开成完整工具名。
 *
 * @param {Record<string, unknown> | undefined} tools
 * @param {readonly string[]} suffixes
 * @param {readonly string[]} prefixes 当前所有项目的工具前缀（含下划线）。
 */
/**
 * 从工具注册表里删掉不给模型看的 IDE 工具。
 *
 * Code Mode 下这些工具不在请求的工具快照里（快照里只有 `execute`），所以只能在注册表这一层
 * 删除——`Tool.Service.transform` 的 `remove` 会同时把它们从 Code Mode 的 catalog 里拿掉。
 * 注册顺序决定了优先级：插件的 transform 晚于 MCP 的，因此删除会覆盖 MCP 的 `add`。
 *
 * @param {{ remove: (id: string) => void }} editor
 * @param {readonly string[]} suffixes
 * @param {readonly string[]} prefixes
 */
function removeHiddenIdeTools(editor, suffixes, prefixes) {
    for (const prefix of prefixes) {
        for (const suffix of suffixes) editor.remove(`${prefix}${suffix}`);
    }
}

/** @param {ReadonlyArray<{ id?: string }> | undefined} tools */
function toolIds(tools) {
    return (tools ?? []).map((tool) => tool.id).filter((id) => typeof id === 'string').sort();
}

/**
 * Classify an IDE tool failure for the reconnect decision.
 *
 * It must never mistake a plain business error (a bad path, a missing file) for
 * a broken connection, so only two shapes trigger action:
 *
 * - `project`: the IDE is up but the requested project is not open in it, e.g.
 *   "`projectPath`=... doesn't correspond to any open project." Re-opening the
 *   project fixes it.
 * - `mcp`: the IDE MCP server itself is gone — the endpoint stopped answering,
 *   the transport closed, or the connection was refused. See the marker list in
 *   the body; it includes the connect failure OpenCode's own MCP client emits
 *   (`Unable to connect…`, and the structural `code: "ConnectionRefused"`).
 *
 * Everything else is `none`.
 *
 * @param {{ message?: unknown } | undefined} error
 * @param {readonly string[]} serverNames 当前注册的 server 名（现在只有 `ide`）。
 * @returns {'project' | 'mcp' | 'none'}
 */
function classifyIdeFailure(error, serverNames) {
    const message = typeof error?.message === 'string' ? error.message : '';
    // "Project not open in the IDE" comes in two shapes, both meaning the same
    // thing and both fixed by opening the project again:
    //   - the server could not pick a project for the call: "Unable to determine
    //     the target project for the current MCP tool call." (the project path in
    //     the request header did not resolve — the IDE may still be opening it)
    //   - the project was resolved but is not open: "`projectPath`=...
    //     doesn't correspond to any open project."
    if (
        message.includes('Unable to determine the target project') ||
        message.includes('correspond to any open project')
    ) {
        return 'project';
    }
    // Only transport-level markers, which OpenCode's own MCP client emits. The
    // message of an MCP *tool error* is the tool's own content (`tool/mcp.ts`
    // turns `result.isError` into `ToolFailure({ message: <text> })`), so a
    // generic string such as "Connection refused" from a SQL or run-config tool
    // would otherwise be misread as a dropped connection and rebuild a healthy
    // server.
    //
    // MEASURED (2026-09-30, OpenCode 2.0.19, IDE process killed): a dead remote
    // MCP endpoint does NOT produce any of the shapes above. OpenCode's client
    // reports its own connect failure instead:
    //
    //   level=WARN message="mcp http request failed"
    //     errors="[{\"type\":\"TypeError\",
    //               \"message\":\"Unable to connect. Is the computer able to access the url?\",
    //               \"code\":\"ConnectionRefused\",\"errno\":0}]"
    //
    // so the text is matched on its stable prefix, and the underlying `code` is
    // accepted as a structural signal too (a wording change must not silently
    // disable the heal).
    //
    // serverNames 是当前注册的 server 名（现在只有 `ide`）：错误里点名的是哪个 server，
    // 取决于失败的工具，所以逐个匹配。
    if (
        serverNames.some((name) => message.includes(`MCP server "${name}" is not available`)) ||
        message.includes('MCP server is not connected') ||
        message.includes('Error POSTing to endpoint') ||
        message.includes('Unable to connect')
    ) {
        return 'mcp';
    }
    const causeCode = error?.error?.code ?? error?.cause?.code ?? error?.code;
    if (causeCode === 'ConnectionRefused' || causeCode === 'ECONNREFUSED') return 'mcp';
    return 'none';
}

/**
 * Replace a tool error's message, so the model sees the replacement. OpenCode
 * returns `event.error` after the `execute.after` hook resolves, so rewriting it
 * is how the plugin steers the model after an automatic reconnect.
 *
 * The error is a `Tool.Error` instance (`ToolFailure` extends it). It is rebuilt
 * through its own constructor — no runtime dependency on `@opencode/ai` — with a
 * direct field mutation as a fallback.
 *
 * @param {{ error?: unknown }} event
 * @param {string} message
 * @returns {boolean}
 */
function rewriteToolError(event, message) {
    const current = event?.error;
    if (!current || typeof current !== 'object') return false;
    try {
        const Ctor = current.constructor;
        if (typeof Ctor === 'function') {
            const next = {message};
            if (current.error !== undefined) next.error = current.error;
            if (current.metadata !== undefined) next.metadata = current.metadata;
            event.error = new Ctor(next);
            return true;
        }
    } catch {
        // fall through to mutation
    }
    try {
        current.message = message;
        return true;
    } catch {
        return false;
    }
}

/**
 * @typedef {{
 *   status:
 *     | 'connected'
 *     | 'tools-loading'
 *     | 'env-unready'
 *     | 'mcp-unavailable'
 *     | 'launch-failed'
 *     | 'disabled'
 *     | 'manual-launch'
 *     | 'deleted'
 *     | 'synced'
 *     | 'sync-partial'
 *     | 'sync-failed'
 *     | 'not-configured'
 *   // `manual-launch` = this platform has no launcher at all (the user must
 *   // open the IDE by hand); `disabled` = the user turned launching off. Both
 *   // mean "no app to open", so only `autoLaunchSupported()` tells them apart.
 *   port?: number,
 *   opened?: boolean,
 *   unavailableNoticeSent?: boolean,
 *   project?: { app?: string },
 *   // 探测结论（`down` / `busy` / `no-project`），让提示文案说得清原因。
 *   state?: string,
 *   message?: string
 * }} IdeCommandResult
 */

/**
 * @param {unknown} value
 * @param {number} fallback
 */
const asPositiveNumber = (value, fallback) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;

/** 退避用的等待。调用方在每次迭代之间检查 `disposed` / `config`，所以删配置能立刻停下。 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 插件探测的 MCP 端口范围文案（如 `64342-64361`），让用户知道插件在找哪里。 */
const ideaPortRangeText = () => `${IDE_PORTS.idea}-${IDE_PORTS.idea + IDEA_PORT_SCAN_SPAN - 1}`;

/** 面向用户的状态文案（两个接入命令共用）。 */
/** @param {IdeCommandResult} result */
export function ideFeedback(result) {
    const nameOf = () => 'IntelliJ IDEA';
    const note = typeof result?.message === 'string' && result.message !== '' ? `\n${result.message}` : '';
    switch (result?.status) {
        case 'connected':
            return `IDE MCP 已连接并接入。${note}`;
        case 'tools-loading':
            return 'IDE MCP 已连接,但原生 IDE 工具列表尚未完成注册。请稍后再次执行 /open-in-ide。';
        case 'env-unready': {
            const where = nameOf(result?.project);
            return `IDE MCP 已连接(${where}),但项目环境变量没取到(get_project_context 失败),连接未完成。请重试 /open-in-ide;若一直失败,检查 IDE 的日志。`;
        }
        case 'mcp-unavailable': {
            const where = nameOf(result?.project);
            const ide = 'IntelliJ IDEA';
            // 先按探测结论说原因：把"没开 MCP"和"项目没打开"混成一句话，用户只能挨个试。
            if (result?.state === 'busy') {
                const prefix = result?.opened ? `已请求打开/激活 ${where},` : '';
                return `${prefix}但 MCP 服务在超时时间内没有应答(IDE 可能还在启动或索引)。插件会自动按 1/2/4 秒退避重试;若一直这样,检查 ${ide} 是否卡住。`;
            }
            if (result?.state === 'no-project') {
                return `MCP 服务正常,但 ${where} 没有在 ${ide} 里打开(MCP 服务是全局的,项目要单独打开)。请在 ${ide} 中打开这个项目,然后再次执行 /open-in-ide。`;
            }
            return result?.opened
                ? `已请求打开/激活 ${where} 并等待 MCP 服务启动,但在 127.0.0.1 的 ${ideaPortRangeText()} 范围内未检测到 MCP 服务。请在 ${ide} 的 Settings → AI → MCP Server 里开启 MCP 服务(需 2026.3+,端口保持默认或落在 ${ideaPortRangeText()} 内),并启用 Brave Mode,然后再次执行 /open-in-ide。`
                : `未检测到 ${where} 的 MCP 服务(探测了 127.0.0.1 的 ${ideaPortRangeText()})。请确认已打开,在 Settings → AI → MCP Server 开启 MCP 服务(端口保持默认或落在 ${ideaPortRangeText()} 内)并启用 Brave Mode,然后再次执行 /open-in-ide。`;
        }
        case 'launch-failed':
            return `无法拉起 ${nameOf(result?.project)}(未找到应用或启动失败)。请确认它已安装 —— 没装的话先装上,再重试 /open-in-ide。`;
        case 'disabled':
            return '插件已通过 openInIde: false 关闭 IDE 启动。请手动打开 IDE,在 Settings → MCP Server 开启 MCP 服务并启用 Brave Mode,然后重试 /open-in-ide。';
        case 'manual-launch':
            return '当前系统不支持自动打开 IDE(仅 macOS 实现了启动)。请手动打开 IDE,在 Settings → MCP Server 开启 MCP 服务并启用 Brave Mode,然后再次执行 /open-in-ide。';
        case 'deleted':
            return `已删除本项目的 IDE 配置:已注销全部 IDE MCP 并清除配置。如需重新接入,请执行 /open-in-ide。${note}`;
        case 'synced':
        case 'sync-partial':
            return result?.message ?? '已对齐远程配置。';
        case 'sync-failed':
            return result?.message ?? '对齐远程配置失败。';
        case 'not-configured':
            return '当前项目还没有 IDE 配置。请先执行 /open-in-ide。';
        default:
            return '已处理。';
    }
}

/**
 * The text the MODEL sees for `/open-in-ide` feedback. It is explicitly a
 * notification, not a task: the model must only acknowledge it. The user sees
 * the clean notice instead, via `metadata.displayText`.
 */
/** Marks the plugin's own session notices, so recovery never reacts to them. */
export const NOTICE_PREFIX = '【插件通知】';

/**
 * 成功类结果：只通知，不调度模型。
 *
 * `connected` / `deleted` / `synced` 都表示“命令做完了”，用户不需要为这条提示再等一次
 * 模型往返。`deleted` 曾经漏在这里，导致 `/delete-in-ide` 仍然走 user 消息、叫醒模型。
 * 失败或需要用户立刻动手的状态（`mcp-unavailable` / `env-unready` / `sync-partial` …）
 * 不在此列：它们必须马上上屏。
 */
const QUIET_FEEDBACK_STATUSES = new Set(['connected', 'deleted', 'synced']);

export function idePromptText(result) {
    return [`${NOTICE_PREFIX}${ideFeedback(result)}`, '这是发给用户的通知,你无需处理。请只回复"收到"。'].join('\n\n');
}

/** `metadata` so the UI shows the clean notice while the model sees the instruction. */
export function idePromptMetadata(result) {
    return {displayText: ideFeedback(result), comments: []};
}

export default {
    id: 'opencode-idea',

    /**
     * @param {{
     *   location?: unknown,
     *   options?: {
     *     openInIde?: boolean,
     *     launchCooldownsMs?: number[],
     *     launchMaxAttempts?: number,
     *     injectGuidance?: boolean,
     *     mcpProbeTimeoutMs?: number,
     *     probeAttemptTimeoutMs?: number,
     *     probeRetryBackoffsMs?: number[],
     *     mcpStartTimeoutMs?: number,
     *     toolRefreshTimeoutMs?: number,
     *     executionTimeoutMs?: number,
     *     feedback?: false | 'message',
     *     syncPollIntervalMs?: number,
     *   },
     *   command?: {
     *     transform: (cb: (editor: { add: (definition: {
     *       name: string,
     *       description?: string,
     *       execute: (input: { sessionID: string, prompt: { text: string }, delivery: unknown }) => Promise<void>,
     *     }) => void }) => void) => Promise<{ dispose: () => Promise<void> | void }>,
     *   },
     *   skill?: {
     *     transform: (cb: (editor: { add: (definition: {
     *       id: string,
     *       name: string,
     *       description?: string,
     *       autoinvoke?: boolean,
     *       path: string,
     *       content: string,
     *     }) => void }) => void) => Promise<{ dispose: () => Promise<void> | void }>,
     *   },
     *   agent?: {
     *     transform: (cb: (editor: { update: (id: string, update: (agent: {
     *       instructions?: { selected?: string, unselected?: string },
     *     }) => void) => void }) => void) => Promise<{ dispose: () => Promise<void> | void }>,
     *   },
     *   session?: {
     *     prompt: (input: { sessionID: string, text: string, delivery: unknown }) => Promise<unknown>,
     *     synthetic?: (input: {
     *       sessionID: string,
     *       text: string,
     *       description?: string,
     *       metadata?: unknown,
     *       resume?: boolean,
     *     }) => Promise<unknown>,
     *     hook: (name: string, cb: (event: {
     *       sessionID?: string,
     *       agent?: string,
     *       system?: unknown[],
     *       tools?: Record<string, unknown>,
     *     }) => void | Promise<void>) => Promise<{ dispose: () => Promise<void> | void }>,
     *   },
     *   tool?: {
     *     list?: () => Promise<ReadonlyArray<{ id?: string }>>,
     *     reload?: () => Promise<void>,
     *     transform?: (cb: (editor: {
     *       list: () => ReadonlyArray<{ id?: string, input?: unknown }>,
     *       get: (id: string) => ({ id?: string, input?: unknown } | undefined),
     *       add: (definition: unknown) => void,
     *       update: (id: string, update: (tool: { input?: unknown, description?: string }) => void) => void,
     *       remove: (id: string) => void,
     *     }) => void) => Promise<{ dispose: () => Promise<void> | void }>,
     *     hook?: (name: string, cb: (event: {
     *       tool?: string,
     *       sessionID?: string,
     *       input?: Record<string, unknown>,
     *       status?: string,
     *       result?: unknown,
     *       error?: unknown,
     *     }) => void | Promise<void>) => Promise<{ dispose: () => Promise<void> | void }>,
     *   },
     *   mcp: {
     *     transform: (cb: (editor: { set: (name: string, config: unknown) => void }) => void) => Promise<{ dispose: () => Promise<void> | void }>,
     *     reload?: () => Promise<void>,
     *     list?: () => Promise<{ data?: ReadonlyArray<{ name?: string, status?: { status?: string } }> }>,
     *   },
     *   shell: { hook: (name: string, cb: (event: {
     *     command: string,
     *     cwd: string,
     *     env: Record<string, string | undefined>,
     *   }) => Promise<void> | void) => Promise<{ dispose: () => Promise<void> | void }> },
     *   storage?: {
     *     get: (key: string) => Promise<unknown>,
     *     set: (key: string, value: unknown) => Promise<void>,
     *     remove: (key: string) => Promise<void>,
     *   },
     * }} ctx
     */
    async setup(ctx) {
        const projectPath = currentProjectPath(ctx.location);
        if (!projectPath) return;
        if (process.env.OPENCODE_IDEA_LOG) logEvent('ide.setup', {pid: process.pid, project: projectPath});

        const options = ctx.options || {};
        const injectGuidance = options.injectGuidance !== false;
        // 自动拉起 IDE 的总开关。只支持 IntelliJ IDEA，这个选项只决定"允不允许拉起"。
        const launchEnabled = options.openInIde !== false;
        // 一次逻辑探测（含内部退避重试）的总预算。
        const mcpProbeTimeoutMs = asPositiveNumber(options.mcpProbeTimeoutMs, DEFAULT_MCP_PROBE_TIMEOUT_MS);
        // 单次尝试里 `get_project_context` 最多等多久。必须小于总预算，否则第一次 `busy`
        // 就吃掉全部预算，重试等于不存在。
        const probeAttemptTimeoutMs = asPositiveNumber(options.probeAttemptTimeoutMs, DEFAULT_PROBE_ATTEMPT_TIMEOUT_MS);
        const probeRetryOverride = Array.isArray(options.probeRetryBackoffsMs)
            ? options.probeRetryBackoffsMs.filter((value) => typeof value === 'number' && value >= 0)
            : [];
        // 过滤后为空（例如配了 `[-1]`）必须回退默认值：空数组会让重试间隔变成
        // `undefined` → NaN，退化成零延迟的紧循环。
        const probeRetryBackoffsMs = probeRetryOverride.length > 0 ? probeRetryOverride : RETRY_BACKOFF_MS;
        const mcpStartTimeoutMs = asPositiveNumber(options.mcpStartTimeoutMs, DEFAULT_MCP_START_TIMEOUT_MS);
        const toolRefreshTimeoutMs = asPositiveNumber(options.toolRefreshTimeoutMs, DEFAULT_TOOL_REFRESH_TIMEOUT_MS);
        // Cap on a single IDE tool call, so a wedged server fails in finite time
        // instead of OpenCode's 12h default. See DEFAULT_EXECUTION_TIMEOUT_MS.
        const executionTimeoutMs = asPositiveNumber(options.executionTimeoutMs, DEFAULT_EXECUTION_TIMEOUT_MS);
        // "message" (default) injects a clearly-labelled notification that the
        // model only acknowledges ("收到"); the user sees the clean notice via
        // metadata.displayText. false is silent.
        const feedback = options.feedback === false ? false : 'message';
        // 拉起冷却：前密后疏（见 `LAUNCH_COOLDOWNS_MS`）。
        const launchCooldownOverride = Array.isArray(options.launchCooldownsMs)
            ? options.launchCooldownsMs.filter((value) => typeof value === 'number' && value > 0)
            : [];
        // 空数组回退默认冷却：`createLaunchGuard` 拿空表会算出 NaN，冷却永远不生效。
        const launchCooldownsMs = launchCooldownOverride.length > 0 ? launchCooldownOverride : undefined;
        const launchMaxAttempts = asPositiveNumber(options.launchMaxAttempts, undefined);
        const syncPollIntervalMs = asPositiveNumber(options.syncPollIntervalMs, IDE_CONTEXT_POLL_MS);

        /** @type {Array<{ dispose: () => Promise<void> | void }>} */
        let registrations = [];
        /** @type {{ dispose: () => Promise<void> | void } | undefined} */
        let sessionRegistration;
        /** @type {{ dispose: () => Promise<void> | void } | undefined} */
        let toolRegistration;
        let toolBeforeRegistration;
        let toolTransformRegistration;
        /** `shell.hook("create.before")` 的注册：把项目环境注入每条新 shell。 */
        let shellRegistration;
        /** `remote_shell` / `remote_list_servers` 的注册。 */
        let remoteToolsRegistration;
        /** @type {{ dispose: () => Promise<void> | void } | undefined} */
        let promptRegistration;
        /** @type {{ dispose: () => Promise<void> | void } | undefined} */
        let commandRegistration;
        /** @type {{ dispose: () => Promise<void> | void } | undefined} */
        let skillRegistration;
        /** @type {{ dispose: () => Promise<void> | void } | undefined} */
        let agentRegistration;
        let disposed = false;
        const planDir = planDirectory();

        // IDE 直连侧最近一次观测到的健康快照：{ state, port, projectPath, generation, at }。
        // generation 是 mcp/idea.js 的 MCP 服务代次，IDE 重启导致 404 重建时增长。
        /** @type {{ state?: string, port?: number, projectPath?: string, generation?: number, at: number } | undefined} */
        let health;
        // 当前已注册进 OpenCode 的绑定；空表示没有有效注册。
        /** @type {{ port: number, projectPath: string, generation: number, ready: boolean } | null} */
        let applied = null;
        /**
         * 连接协调器的运行态：所有探测退避、拉起守卫、后台重试、10s 同步定时器都只在这里，
         * 不再散落成多个 latch。
         */
        const control = {
            probeFailures: {count: 0, nextAt: 0, state: undefined, at: 0},
            guard: createLaunchGuard({cooldownsMs: launchCooldownsMs, maxAttempts: launchMaxAttempts}),
            noticeSent: false,
            retryTimer: undefined,
            retryAttempts: 0,
            lastBackgroundAt: 0,
            ensureInFlight: undefined,
            /** 10s 定时同步：更新健康快照并合并 IDE 映射 / hosts.json。 */
            syncTimer: undefined,
            syncInFlight: false,
        };

        // root 项目的环境变量（`get_project_context` 的结果）。连接成功后才会有值；
        // 每次 shell 创建时读它，出 TTL 就同一次同步重拉（5s 上限，失败不注入）。
        /** @type {{ PATH: string, variables: Record<string, string> } | undefined} */
        let projectEnv;
        let projectEnvAt = 0;
        /** @type {Promise<boolean> | undefined} */
        let envLoadInFlight;

        // 本会话的 IDE 配置：只记录"用户已经接入过"。
        // 一个插件实例服务一个 root（OpenCode 按 Location 激活插件），所以这就是全部
        // 状态。持久化在 `ctx.storage` 的 `project/<rootPath>` 下。
        //
        // `undefined` = 还没读过；`null` = 读过、但没有配置。两者必须分开：混成一种，
        // 请求钩子就会把"还没读"当成"未配置"，漏掉一次本该发生的自愈。
        const storageOf = () => ctx.storage;
        const markKey = markKeyFor(projectPath);
        /** @type {import('./ide-projects.js').IdeConfig | null | undefined} */
        let config;

        /**
         * 读一次持久化配置（之后走内存缓存）。
         *
         * 三个要点：
         * 1. `undefined` = 还没读过，`null` = 读过且确实没有标记。两者必须分开。
         * 2. **严格解析判健康，解析不出来就覆写**：值存在但按当前版本解析不出来
         *    （旧版的 `true`、带 root/children/app 的旧对象、坏数据），说明这个 value
         *    有问题 —— 标记的语义只是「这个项目接入过 IDE」，按当前格式覆写即可。
         * 3. **读失败不缓存**：storage 未就绪 / `get` 抛错都**不是**「没有标记」这个
         *    事实。缓存成 `null` 会让这个插件实例在剩余生命周期里永久跳过自动重连
         *    （只能手敲 `/open-in-ide`），所以失败时保持 `undefined`，下一条消息重试。
         */
        const readConfig = async () => {
            if (config !== undefined) return config;
            const storage = storageOf();
            if (!storage || typeof storage.get !== 'function') {
                // storage 暂不可用 ≠ 没有标记：不缓存，等它就绪后的下一次调用。
                return undefined;
            }
            try {
                const raw = await storage.get(markKey);
                const current = parseCurrentMark(raw);
                if (current) {
                    config = current;
                } else if (raw !== null && raw !== undefined) {
                    // 值存在，但按当前版本解析不出来：这个 value 有问题，覆写。
                    const migrated = parseMark(raw);
                    // 先写成功再缓存：写失败还缓存成 migrated 的话，下一次读会直接命中
                    // 缓存，旧格式的 value 就永远留在 storage 里了。
                    try {
                        if (typeof storage.set === 'function') {
                            await storage.set(markKey, serializeMark());
                        }
                        config = migrated;
                    } catch {
                        return undefined;
                    }
                } else {
                    config = null;
                }
            } catch {
                // 读失败：保持 undefined，让下一次调用重试而不是永久放弃。
                return undefined;
            }
            return config;
        };

        /**
         * 写入配置（`null` = 删除），并同步内存缓存。
         *
         * 先写 storage 再更新缓存（write-through）：写失败也要更新缓存，否则用户刚做的
         * 配置在本进程里不可见，行为会自相矛盾。`/open-in-ide` 与 `/delete-in-ide` 是唯一的
         * 写入者。
         *
         * @param {import('./ide-projects.js').IdeConfig | null} next
         */
        const writeConfig = async (next) => {
            const storage = storageOf();
            let persisted = true;
            try {
                if (next) {
                    if (typeof storage?.set !== 'function') persisted = false;
                    else await storage.set(markKey, serializeMark());
                } else if (typeof storage?.remove !== 'function') {
                    persisted = false;
                } else {
                    await storage.remove(markKey);
                }
            } catch {
                persisted = false;
            }
            if (!persisted) logEvent('ide.storage.write.failed', {op: next ? 'set' : 'remove'});
            // 写失败也要更新内存，否则本次会话行为自相矛盾；但调用方会收到 false。
            config = next;
            return persisted;
        };

        /** 当前接入的项目；未配置时为 `undefined`。只有一个项目，路径就是工作区根。 */
        const currentProject = () =>
            config ? {path: projectPath, server: ROOT_SERVER_NAME} : undefined;

        /** 当前工具前缀（含下划线）；未配置时为空。 */
        const prefixes = () => (config ? [`${ROOT_SERVER_NAME}_`] : []);

        /** 当前注册的 server 名（= 前缀去掉下划线）。 */
        const serverNames = () => (config ? [ROOT_SERVER_NAME] : []);

        /** 这个工具名是否属于 IDE server（插件自己的工具不算）。 */
        const isIdeToolName = (name) => prefixes().some((prefix) => name.startsWith(prefix));

        /**
         * 这个 IDE 工具是否属于当前项目。
         *
         * @param {string} name
         */
        const projectForTool = (name) => {
            const project = currentProject();
            return project && name.startsWith(`${project.server}_`) ? project : undefined;
        };

        // 先解析一次，请求钩子之后就能同步读到。
        await readConfig();

        /** 注销当前注册的全部 IDE server，并清掉与旧连接绑定的缓存。 */
        const deactivateIde = async () => {
            // 连接不复存在，环境变量缓存也一起作废：下一条 shell 不会再拿到旧项目的 PATH。
            projectEnv = undefined;
            projectEnvAt = 0;
            ideContext = undefined;
            applied = null;
            stopSyncPoll();
            const current = registrations.slice();
            registrations.length = 0;
            if (current.length === 0) return;
            for (const registration of current) {
                try {
                    await registration.dispose();
                } catch {
                    // best effort
                }
            }
        };

        /** 一次廉价检查：工具目录里现在有没有 `ide_*`。 */
        const hasIdeTools = async () => {
            if (typeof ctx.tool?.list !== 'function') return false;
            try {
                return toolIds(await ctx.tool.list()).some((id) => isIdeToolName(id));
            } catch {
                return false;
            }
        };

        /** 读 OpenCode 侧 `ide` server 的状态；拿不到时回退工具目录。 */
        const readMcpStatus = async () => {
            if (typeof ctx.mcp?.list !== 'function') return 'unknown';
            try {
                const result = await ctx.mcp.list();
                const server = (result?.data ?? []).find((entry) => entry?.name === ROOT_SERVER_NAME);
                return server?.status?.status ?? 'none';
            } catch {
                return 'unknown';
            }
        };

        /**
         * 当前连接结论（唯一事实源）。
         *
         * 不只信 OpenCode 的 `connected`：结合已注册绑定与插件直连观测到的服务代次，
         * 才能发现「IDE 重启了但 OpenCode 状态还停在 connected」这种假存活。
         */
        const connectionSnapshot = async () => {
            const status = await readMcpStatus();
            // 明确的 connected / failed 等状态不需要再扫一遍工具目录；只有 pending / none /
            // unknown 才回退到注册表工具判断，避免每个 agent-loop step 都多一次 tool.list。
            const needsTools = status !== 'connected'
                && status !== 'failed'
                && status !== 'disabled'
                && status !== 'needs_auth';
            const tools = needsTools ? await hasIdeTools() : false;
            const view = deriveConnection({
                configured: Boolean(config),
                applied,
                health,
                mcpStatus: status,
                hasTools: tools,
                sameProjectPath,
            });
            return {...view, status};
        };

        /** 兼容命令守卫 / guidance 用的「IDE 是否可用」布尔。 */
        const ideServing = async () => (await connectionSnapshot()).connected;

        const waitForIdeTools = async () => {
            if (typeof ctx.tool?.list !== 'function') return false;
            const deadline = Date.now() + toolRefreshTimeoutMs;
            let attempt = 0;
            while (Date.now() < deadline) {
                try {
                    const ids = toolIds(await ctx.tool.list());
                    if (ids.some((id) => isIdeToolName(id))) return true;
                } catch {
                    // The MCP catalog may still be settling; retry within the bounded wait.
                }
                const wait = retryDelayMs(attempt);
                attempt += 1;
                const remaining = deadline - Date.now();
                if (remaining <= 0) break;
                await sleep(Math.min(wait, remaining));
            }
            return false;
        };

        /**
         * 最近一次探测命中的 MCP 端口。
         *
         * IDEA 的 MCP 端口**会漂**：2026.3 起用户可自配，端口被占时 IDEA 又会静默上浮
         * （见 `ide-projects.js` 的 `IDEA_PORT_SCAN_SPAN`）。所以连接后的工具调用
         * （`get_project_context`、`get_project_context.servers`）不再打写死的端口，而是打**这次探测
         * 命中的那个**；探测拿不到 `ok` 时它会被清空，等下一轮重扫。
         *
         * @type {number | undefined}
         */
        let activeIdePort;

        /**
         * IDE 的 MCP 端口：优先用最近一次探测命中的端口，没探测过（或上次扫空了）时
         * 退回起始端口。
         *
         * @returns {number | undefined}
         */
        const portFor = () => activeIdePort ?? IDE_PORTS.idea;

        /**
         * 拉 **root 项目** 的环境变量（`get_project_context`）。
         *
         * 只取 root：PATH 的语义是"这个会话的基础环境"，按子目录分流会把同一份
         * shell 状态切成几套互不相干的 PATH。
         *
         * 这是**连接的硬条件**：注册流程只有它成功才算 ready，失败时
         * `/open-in-ide` 报 `env-unready`，不会静默降级成"工具有了但环境是空的"。
         *
         * @returns {Promise<boolean>}
         */
        const loadProjectEnv = async () => {
            if (envLoadInFlight) return envLoadInFlight;
            const run = (async () => {
                const context = await fetchIdeContext({timeoutMs: PROJECT_ENV_TIMEOUT_MS}).catch(() => undefined);
                if (!context?.env) return false;
                projectEnv = context.env;
                projectEnvAt = Date.now();
                return true;
            })();
            envLoadInFlight = run;
            try {
                return await run;
            } finally {
                if (envLoadInFlight === run) envLoadInFlight = undefined;
            }
        };

        /**
         * 调一次 IDE 的隐藏工具（`get_project_context.servers` / `sync_deployments`）。
         *
         * 与模型可见的 IDE 工具分开：这两个是数据通道，参数固定、结果由插件消费。
         * 工具自己的错误文本（例如 `[deployment_config_incomplete]` 点名了哪台缺配置）
         * 原样往上抛，调用方直接转给用户，不要覆盖成一句"不可用"。
         *
         * @param {string} name
         * @param {Record<string, unknown>} args
         */
        const callIdeTool = async (name, args, options = {}) => {
            const project = currentProject();
            const port = project ? portFor() : undefined;
            if (!project || port === undefined) {
                throw new Error('还没有接入 IDE 项目：先执行 /open-in-ide。');
            }
            const result = await callTool(port, project.path, name, args, {
                timeoutMs: options.timeoutMs ?? IDE_CONFIG_TIMEOUT_MS,
            }).catch((error) => {
                throw error instanceof Error ? error : new Error(String(error));
            });
            if (!result) throw new Error('IDE MCP 未连接：先执行 /open-in-ide。');
            if (result.isError === true) {
                const text = (result.content ?? [])
                    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
                    .map((part) => part.text)
                    .join('\n');
                throw new Error(text || `${name} 返回错误。`);
            }
            return result;
        };

        /**
         * 这个 IDE 会话的全部上下文：`get_project_context` 的一次快照。
         *
         * 探活、shell 注入、`remote_shell`、部署对账都读它，10s 内共享同一个结果。
         * 无状态全量：每次都拿完整快照，调用方自己保持合并/写盘的幂等。
         *
         * @type {{
         *   projectPath: string,
         *   env?: { PATH: string, variables: Record<string, string> },
         *   servers: Array<import('./remote/hosts.js').RemoteServer>,
         *   deployments: Array<Record<string, unknown>>,
         *   problems: Array<Record<string, unknown>>,
         *   at: number,
         * } | undefined}
         */
        let ideContext;
        /** @type {Promise<NonNullable<typeof ideContext>> | undefined} */
        let ideContextInFlight;

        /**
         * 读一次 `get_project_context`（带 10s 缓存）。
         *
         * @param {{ force?: boolean }} [options]
         */
        const fetchIdeContext = async ({force = false, timeoutMs} = {}) => {
            const now = Date.now();
            if (!force && ideContext && now - ideContext.at < IDE_CONTEXT_TTL_MS) return ideContext;
            if (ideContextInFlight) return ideContextInFlight;
            const run = (async () => {
                // 无状态全量：不传 `since`，每次都是完整快照。调用方（合并 / 写盘）自己幂等。
                const result = await callIdeTool('get_project_context', {}, {
                    timeoutMs: timeoutMs ?? IDE_CONFIG_TIMEOUT_MS,
                });
                /** @type {Record<string, unknown>} */
                const payload = (result.structuredContent && typeof result.structuredContent === 'object')
                    ? /** @type {Record<string, unknown>} */ (result.structuredContent)
                    : toolResultJson(result) ?? {};
                const env = projectEnvFromResult(result);
                ideContext = {
                    projectPath: typeof payload.projectPath === 'string' ? payload.projectPath : projectPath,
                    env: env ? {PATH: env.PATH, variables: env.variables} : undefined,
                    servers: ideServersFromResult(result),
                    deployments: Array.isArray(payload.deployments)
                        ? /** @type {Array<Record<string, unknown>>} */ (payload.deployments)
                        : [],
                    problems: Array.isArray(payload.problems)
                        ? /** @type {Array<Record<string, unknown>>} */ (payload.problems)
                        : [],
                    at: Date.now(),
                };
                return ideContext;
            })();
            ideContextInFlight = run;
            try {
                return await run;
            } finally {
                if (ideContextInFlight === run) ideContextInFlight = undefined;
            }
        };

        /**
         * 远程执行的数据源：IDE 的 SSH 配置 + 凭据。
         *
         * 每次 `remote_shell` 命中缓存就不打 IDE；未命中或连接失败才强制刷新（见
         * `createRemoteToolset`）。IDE 没开时抛错，toolset 会吞掉并退到项目级 /
         * 全局的 hosts.json。
         */
        const fetchIdeServers = async (options = {}) => {
            const context = await fetchIdeContext({force: options.force === true});
            return context.servers;
        };

        /**
         * 把一条 server 的 deployment 推到 IDE。
         *
         * @param {{ server: string, deployments: Array<{ name: string, localPath: string, deployPath: string, exclude: string[] }> }} target
         */
        const pushDeployments = async (target) => {
            const result = await callIdeTool('sync_deployments', {
                server: target.server,
                deployments: target.deployments,
            });
            const payload = (result.structuredContent && typeof result.structuredContent === 'object')
                ? result.structuredContent
                : toolResultJson(result);
            /** @param {unknown} value */
            const names = (value) => Array.isArray(value)
                ? value.filter((name) => typeof name === 'string')
                : [];
            return {
                server: target.server,
                created: names(payload?.created),
                updated: names(payload?.updated),
                unchanged: names(payload?.unchanged),
                // IDE 里有、hosts.json 没给的条目：IDE 侧只报告不删除，这边至少让用户看见。
                orphaned: names(payload?.orphaned),
            };
        };

        /**
         * 一条 deployment 最近一次推送到 IDE 的结果：`名字 → 状态文本`。
         *
         * 推到 IDE 这件事在插件侧是后台发生的，用户在 IDE 面板里只看到“有 / 没有”，看不到
         * 为什么没有。`remote_list_servers` 把这份状态带出去，才是可排查的。
         *
         * @type {Map<string, string>}
         */
        const deploymentPushStatus = new Map();
        /** 最近一次 hosts.json → IDE 自动对账的失败原因；成功后清空。 */
        /** @type {string | undefined} */
        let hostsReconcileFailure;
        /** IDE 里有、hosts.json 没有的 deployment（只报告，不自动导入）。 */
        /** @type {Set<string>} */
        let ideOnlyDeployments = new Set();

        /**
         * 推一条 server 的 deployment，并记录每一名的结果。
         *
         * 不抛错：调用方（定时对账）要的是一份“哪几条没推成”的报告，
         * 一条失败不该让其余的部署停摆。
         *
         * @param {{ server: string, deployments: Array<{ name: string, localPath: string, deployPath: string, exclude: string[] }> }} target
         */
        const pushDeploymentsWithStatus = async (target) => {
            try {
                const pushed = await pushDeployments(target);
                const states = new Map([
                    ...pushed.created.map((name) => [name, 'created']),
                    ...pushed.updated.map((name) => [name, 'updated']),
                    ...pushed.unchanged.map((name) => [name, 'unchanged']),
                ]);
                for (const deployment of target.deployments) {
                    const state = states.get(deployment.name);
                    deploymentPushStatus.set(
                        deployment.name,
                        state ? `已同步到 IDE（${state}）` : '已同步到 IDE',
                    );
                }
                return {ok: true, pushed};
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                for (const deployment of target.deployments) {
                    deploymentPushStatus.set(deployment.name, `未推到 IDE：${message}`);
                }
                logEvent('remote.deployments.push.failed', {server: target.server, detail: message});
                return {ok: false, message};
            }
        };

        /** 停掉 10s 定时同步（连接断开 / 插件回收时）。 */
        const stopSyncPoll = () => {
            if (control.syncTimer === undefined) return;
            clearInterval(control.syncTimer);
            control.syncTimer = undefined;
        };

        /**
         * 一轮 10s 同步：先更新 IDE 健康快照，再合并 deployment 与 hosts.json。
         *
         * 这里不再用 OpenCode 的 `connected` 挡在前面：那正是 IDE 重启后假存活、永远
         * 发现不了 404 重建的根源。`fetchIdeContext` 走插件自己的 MCP session，IDE 重启后
         * 旧 session 会收到 404 → 自动重建 → 服务代次 generation +1；代次与已注册绑定不一致
         * 就触发后台重建注册。
         */
        const pollIdeSync = async () => {
            if (disposed || !config || control.syncInFlight) return;
            control.syncInFlight = true;
            try {
                const port = portFor();
                const context = await fetchIdeContext({force: true}).catch(() => undefined);
                if (disposed || !config) return;
                if (!context) {
                    // IDE 暂时不可达：更新事实，并做一次不拉起的后台探测（端口漂移 / 恢复都能
                    // 在一个同步周期内接上；拉起仍由请求/工具错误路径按 guard 决定）。
                    if (health?.state !== PROBE_DOWN) {
                        health = {
                            state: PROBE_DOWN,
                            port,
                            projectPath,
                            generation: undefined,
                            at: Date.now(),
                        };
                    }
                    triggerBackgroundEnsure({
                        reason: 'poll-recover',
                        allowLaunch: false,
                        budgetMs: Math.min(PROMPT_PROBE_BUDGET_MS, mcpProbeTimeoutMs),
                    });
                    return;
                }
                const generation = ideSessionRevision(port, projectPath);
                const generationChanged = Boolean(applied)
                    && (applied.generation !== generation || applied.port !== port);
                health = {
                    state: PROBE_OK,
                    port,
                    projectPath,
                    generation,
                    at: Date.now(),
                };
                if (generationChanged) {
                    logEvent('ide.session.restarted', {project: projectPath, port, generation});
                    // 代次变化是明确的过期信号，直接重建，不受后台自愈节流影响；
                    // 每 10s 才走到这里，且 ensureConnection 自身会合并并发调用。
                    void ensureConnection({reason: 'poll', forceRebuild: true}).catch(() => {
                    });
                }
                // 无状态全量：每轮都合并。两边都没变时 `mergeIdeDeployments` 不写盘、
                // `sync_deployments` 返回 unchanged，所以这一轮没有副作用。
                try {
                    // 空快照也要走这里：否则 IDE 里的 deployment 全删掉后，
                    // `ideOnlyDeployments` 会一直保留上一次的提示。
                    const inspected = context.deployments.length > 0
                        ? mergeIdeDeployments({projectPath, deployments: context.deployments})
                        : {orphaned: []};
                    const next = new Set(inspected.orphaned);
                    const changed = next.size !== ideOnlyDeployments.size
                        || [...next].some((name) => !ideOnlyDeployments.has(name));
                    if (changed) {
                        logEvent('remote.deployments.ide_only', {names: [...next].join(',')});
                    }
                    ideOnlyDeployments = next;
                } catch (error) {
                    logEvent('remote.deployments.inspect_failed', {
                        detail: error instanceof Error ? error.message : String(error),
                    });
                }
                await syncHostsAndIde();
            } finally {
                control.syncInFlight = false;
            }
        };

        /** 连上 IDE 后启动 10s 同步+兜底探测；重复调用是空操作。 */
        const startSyncPoll = () => {
            if (control.syncTimer !== undefined || disposed) return;
            control.syncTimer = setInterval(() => {
                void pollIdeSync();
            }, syncPollIntervalMs);
            // Node 的 timer 不阻挡进程退出；OpenCode 插件进程里也一样。
            control.syncTimer.unref?.();
            void pollIdeSync();
        };

        const remoteToolset = createRemoteToolset({
            projectPath,
            fetchIdeServers,
            reconcileFailure: () => hostsReconcileFailure,
            deploymentPush: () => deploymentPushStatus,
            ideOnly: () => ideOnlyDeployments,
        });

        /**
         * hosts.json 的指纹：mtime + size。
         *
         * 不做文件监听：OpenCode 没有文件系统事件，而且编辑器保存 / rename 会让 watch 失效。
         * 每次工具执行后 stat 一次就够了 —— AI 改完，下一个工具调用就对账。
         */
        const hostsFingerprint = () => {
            try {
                const info = statSync(projectHostsPath(projectPath));
                return `${info.mtimeMs}:${info.size}`;
            } catch {
                return '';
            }
        };

        let lastHostsFingerprint = hostsFingerprint();
        /** 最近一次临时失败（IDE 不可达等）：只写日志，不冒充 hosts.json 的配置告警。 */
        /** @type {string | undefined} */
        let lastHostsSyncError;
        /** @type {Promise<void> | undefined} */
        let hostsReconcile;

        /**
         * 无条件把 hosts.json 与 IDE 对齐一次（两个方向，内部全程幂等）。
         *
         * 定时器每 10s 调一次；`reconcileHostsIfChanged` 在工具调用后按指纹兜底调一次。
         * 单飞：两条路径不会同时跑。
         */
        const syncHostsAndIde = () => {
            if (hostsReconcile) return hostsReconcile;
            hostsReconcile = (async () => {
                try {
                    const servers = await fetchIdeServers();
                    const result = syncRemoteConfig({projectPath, servers});
                    /** @type {string[]} */
                    const problems = [];
                    // 路径不合规的条目：点名是哪条 deployment，别让它悄悄消失。
                    for (const entry of result.invalid) {
                        deploymentPushStatus.set(entry.deployment, `未推到 IDE：${entry.message}`);
                        problems.push(entry.message);
                    }
                    for (const target of result.syncTargets) {
                        const outcome = await pushDeploymentsWithStatus(target);
                        if (!outcome.ok) problems.push(`${target.server}: ${outcome.message}`);
                    }
                    const failure = problems.length > 0 ? problems.join('\n') : undefined;
                    if (failure) {
                        if (failure !== hostsReconcileFailure) {
                            logEvent('remote.hosts.reconcile.failed', {detail: failure.replace(/\n/g, ' | ')});
                        }
                    } else if (hostsReconcileFailure || lastHostsSyncError) {
                        logEvent('remote.hosts.reconcile.recovered', {});
                    }
                    hostsReconcileFailure = failure;
                    lastHostsSyncError = undefined;
                    lastHostsFingerprint = hostsFingerprint();
                    await remoteToolset.load({force: true}).catch(() => {});
                } catch (error) {
                    // IDE 没开 / 读配置失败：记下来，下一轮再试。
                    const message = error instanceof Error ? error.message : String(error);
                    if (error instanceof HostsConfigError) {
                        // 只有文件本身的问题才进 remote_list_servers 的 hosts.json 告警。
                        if (message !== hostsReconcileFailure) {
                            logEvent('remote.hosts.reconcile.failed', {detail: message});
                        }
                        hostsReconcileFailure = message;
                        lastHostsSyncError = undefined;
                        // 文件本身坏了：等用户改文件，不要每个工具调用都重读。
                        lastHostsFingerprint = hostsFingerprint();
                    } else {
                        // IDE 不可达等临时错误：只记日志，不当成 hosts.json 配置错误。
                        if (message !== lastHostsSyncError) {
                            logEvent('remote.hosts.sync.failed', {detail: message});
                        }
                        lastHostsSyncError = message;
                        lastHostsFingerprint = '';
                    }
                } finally {
                    hostsReconcile = undefined;
                }
            })();
            return hostsReconcile;
        };

        /**
         * 工具调用后按指纹决定要不要对齐。
         *
         * 不做文件监听：OpenCode 没有文件系统事件，编辑器保存 / rename 会让 watch 失效。
         * 每次工具执行后 stat 一次就够了 —— AI 改完，下一个工具调用就对账。
         *
         * 失败**不弹窗**，但必须留痕：写日志 + 把原因挂到 `remote_list_servers` 的输出上。
         */
        const reconcileHostsIfChanged = () => {
            // 没接入 IDE 的项目只把 hosts.json 给 remote_* 用，不需要也没法对账到 IDE。
            if (!config) return undefined;
            const current = hostsFingerprint();
            if (current === '' || current === lastHostsFingerprint) return undefined;
            lastHostsFingerprint = current;
            return syncHostsAndIde();
        };

        const refreshIdeTools = async () => {
            if (typeof ctx.mcp.reload === 'function') await ctx.mcp.reload();
            // Reconcile the MCP servers above, then replay the tool registry so the
            // refreshed catalog lands in the next model request's tool snapshot.
            // Without this, a session that already captured a snapshot keeps the old
            // tool list until the session is reopened.
            if (typeof ctx.tool?.reload === 'function') await ctx.tool.reload();
            return await waitForIdeTools();
        };

        /**
         * 按配置给**每个**已打开的项目各注册一个 MCP server。
         *
         * server 名就是工具前缀（现在固定 `ide`），所以 `editor.set`
         * 的 key 与 `serverConfig` 里带的项目路径必须成对出现 —— 一个 server 只服务一个
         * 项目（路径走 header，注册后无法逐次改写）。
         *
         * @param {ReadonlyArray<{ project: { path: string, server: string }, port: number }>} bindings
         */
        /**
         * 工具目录的接管：删隐藏工具、去强制参数、换描述。
         *
         * **必须晚于 MCP 的 tool source 注册**：transform 按注册顺序重放，早于 MCP 的 `add`
         * 就成了空操作（实测：Code Mode 的 catalog 里 `git_status` 仍在）。
         * MCP 的 source 不是 `ctx.mcp.transform` 时装的 —— 它在**连接成功、发现工具**之后才注册，
         * 所以这里要等 `waitForIdeTools()` 看到工具之后再注册自己，顺序才在 MCP 之后。
         * 只注册一次；之后 MCP 刷新会连同我们的 transform 一起重放。
         */
        const ensureToolOverrides = async () => {
            if (toolTransformRegistration || typeof ctx.tool?.transform !== 'function') return;
            // 工具还没出现 = MCP 的 source 还没装；此时注册的 transform 会排在它前面，等于空操作。
            if (!(await hasIdeTools())) return;
            toolTransformRegistration = await ctx.tool.transform((editor) => {
                removeHiddenIdeTools(editor, HIDDEN_IDE_TOOL_SUFFIXES, prefixes());
                hideForcedArguments(editor, prefixes());
                // IDE 自带工具的描述整段替换：只在原文说错、或关键事实没说时改。
                applyDescriptionOverrides(editor, prefixes());
            });
        };

        /** 把一次成功探测的端口 + 服务代次写成已注册绑定。 */
        const activateIde = async (binding) => {
            const mcpRegistration = await ctx.mcp.transform((editor) => {
                editor.set(
                    binding.project.server,
                    serverConfig(binding.port, binding.project.path, {executionTimeoutMs}),
                );
            });
            registrations = [mcpRegistration];
            applied = {
                port: binding.port,
                projectPath: binding.project.path,
                generation: binding.generation,
                ready: false,
            };
            const ready = await refreshIdeTools();
            if (ready) {
                applied.ready = true;
                await ensureToolOverrides();
                startSyncPoll();
            }
            return ready;
        };

        // ---- 连接协调器的退避 / 重试状态 ----

        const clearRetry = () => {
            if (control.retryTimer !== undefined) clearTimeout(control.retryTimer);
            control.retryTimer = undefined;
            control.retryAttempts = 0;
        };

        const resetProbeFailures = () => {
            if (control.probeFailures.count > 0) {
                logEvent('ide.probe.recovered', {after: control.probeFailures.count});
            }
            control.probeFailures = {count: 0, nextAt: 0, state: undefined, at: 0};
            clearRetry();
        };

        /** 记一次探测失败，并按次数安排下一次最早何时再试。 */
        const recordProbeFailure = (state) => {
            const next = nextProbeFailure(control.probeFailures, state, {
                now: Date.now(),
                retryDelay: retryDelayMs,
            });
            control.probeFailures = {
                count: next.count,
                state: next.state,
                at: next.at,
                nextAt: next.nextAt,
            };
            logEvent('ide.probe.failed', {
                state,
                failures: next.count,
                retryInMs: next.wait,
                project: projectPath,
            });
        };

        /** 现在是否处在跨消息退避里（`/open-in-ide` 不理会它）。 */
        const probeCoolingDown = () => Date.now() < control.probeFailures.nextAt;

        /** 统一的失败重试定时器：只探测/注册，不负责拉起（拉起由 ensureOnce 决策）。 */
        const scheduleRetry = () => {
            if (control.retryTimer !== undefined) return;
            if (control.retryAttempts >= BUSY_RETRY_MAX_ATTEMPTS) {
                logEvent('ide.probe.retry.exhausted', {project: projectPath, attempts: control.retryAttempts});
                return;
            }
            const delay = retryDelayMs(control.retryAttempts);
            const timer = setTimeout(() => {
                control.retryTimer = undefined;
                if (disposed || !config) return;
                control.retryAttempts += 1;
                void ensureConnection({
                    reason: 'retry',
                    budgetMs: Math.min(PROMPT_PROBE_BUDGET_MS, mcpProbeTimeoutMs),
                    allowLaunch: false,
                }).catch(() => {
                });
            }, delay);
            timer.unref?.();
            control.retryTimer = timer;
        };

        const launchGaveUp = () => control.guard.exhausted();

        // ---- 探测 ----

        const probeAttempt = async (project, remainingMs) => {
            const start = IDE_PORTS.idea;
            if (typeof start !== 'number') return {state: PROBE_DOWN, detail: 'no-port'};
            // 扫描的预算是动态的：每个端口从还剩的时间里取自己的一份。没有这个钳制，
            // 一排"开着但不应答"的端口会各吃满一次 initialize 超时，远超总预算。
            const deadline = Date.now() + remainingMs;
            let sawNoProject;
            let sawBusy;
            let last = {state: PROBE_DOWN, port: start};
            for (let offset = 0; offset < IDEA_PORT_SCAN_SPAN; offset += 1) {
                const remaining = deadline - Date.now();
                if (remaining <= 0) break;
                const port = start + offset;
                const initializeTimeoutMs = Math.max(300, Math.min(PROBE_INITIALIZE_TIMEOUT_MS, Math.floor(remaining / 4)));
                const result = await probeProject(port, project.path, {
                    initializeTimeoutMs,
                    callTimeoutMs: Math.min(remaining, probeAttemptTimeoutMs),
                });
                // 探到了项目、但不是这个目录：算"没打开"，继续扫别的端口。
                if (result.state === PROBE_OK && !sameProjectPath(result.projectPath, project.path)) {
                    last = {...result, state: PROBE_NO_PROJECT, port, detail: `serving ${result.projectPath}`};
                    sawNoProject ??= last;
                    continue;
                }
                last = {...result, port};
                if (result.state === PROBE_OK) {
                    activeIdePort = port;
                    if (port !== start) logEvent('ide.probe.drift', {port});
                    return last;
                }
                if (result.state === PROBE_BUSY) {
                    sawBusy ??= {...result, port};
                    last = sawBusy;
                    continue;
                }
            }
            activeIdePort = undefined;
            return sawBusy ?? sawNoProject ?? last;
        };

        /**
         * 一次逻辑探测：预算内只对 `busy` 退避重试；`down` / `no-project` 直接返回结论。
         *
         * @param {{ path: string }} project
         * @param {{ budgetMs?: number }} [options]
         */
        const probeProjectNow = async (project, options = {}) => {
            const budgetMs = options.budgetMs ?? mcpProbeTimeoutMs;
            const deadline = Date.now() + budgetMs;
            let attempt = 0;
            let last = {state: PROBE_DOWN, port: portFor()};
            for (;;) {
                if (disposed || !config) return last;
                const remaining = deadline - Date.now();
                if (remaining <= 0) break;
                last = await probeAttempt(project, remaining);
                if (last.state !== PROBE_BUSY) return last;
                const wait = probeRetryBackoffsMs[Math.min(attempt, probeRetryBackoffsMs.length - 1)];
                attempt += 1;
                if (Date.now() + wait >= deadline) break;
                await sleep(wait);
            }
            return last;
        };

        /**
         * 拉起 IDE 后轮询直到它开始服务这个项目（冷启动可能几十秒）。
         *
         * @param {{ path: string }} project
         */
        const waitForProjectServer = async (project) => {
            const deadline = Date.now() + mcpStartTimeoutMs;
            let attempt = 0;
            let last = {state: PROBE_DOWN, port: portFor()};
            while (Date.now() < deadline) {
                if (disposed || !config) return last;
                last = await probeAttempt(project, Math.max(1, deadline - Date.now()));
                if (last.state === PROBE_OK) return last;
                const wait = retryDelayMs(attempt);
                attempt += 1;
                const remaining = deadline - Date.now();
                if (remaining <= 0) break;
                await sleep(Math.min(wait, remaining));
            }
            return last;
        };

        /** 把探测结论写进唯一 health 事实；只有 ok 才记录该端口的服务代次。 */
        const noteProbe = (project, result) => {
            // busy（索引/未答完）不是掉线：已有健康注册时保留原代次，只刷新观测时间，
            // 否则一次忙探会把已注册绑定误判成过期，触发不必要的重建/告警。
            if (result?.state === PROBE_BUSY && health?.state === PROBE_OK && applied?.ready) {
                health = {...health, at: Date.now()};
                return health;
            }
            const generation = result?.state === PROBE_OK && typeof result.port === 'number'
                ? ideSessionRevision(result.port, project.path)
                : undefined;
            health = healthFromProbe(result, {projectPath: project.path, generation});
            return health;
        };

        /**
         * 让 OpenCode 侧的 `ide` 注册与当前 health 匹配：
         * 绑定 + 服务代次都相同且工具在，走快路径只检查 env；否则拆掉旧注册重建。
         *
         * @returns {Promise<'ready' | 'tools' | 'env'>}
         */
        const registerBinding = async ({port, generation, force = false}) => {
            const project = currentProject();
            if (!project) return 'tools';
            const sameBinding = Boolean(applied)
                && applied.port === port
                && sameProjectPath(applied.projectPath, project.path)
                && applied.generation === generation;
            if (!force && sameBinding && applied.ready && await hasIdeTools()) {
                if (!(await loadProjectEnv())) {
                    recordProbeFailure('env');
                    scheduleRetry();
                    return 'env';
                }
                control.guard.reset();
                control.noticeSent = false;
                resetProbeFailures();
                return 'ready';
            }
            // 必须拆旧再注册：OpenCode 对配置未变的 re-set 会跳过，死连接会一直留着。
            await deactivateIde();
            const toolsReady = await activateIde({project, port, generation});
            if (!toolsReady) {
                recordProbeFailure('tools');
                scheduleRetry();
                return 'tools';
            }
            if (!(await loadProjectEnv())) {
                recordProbeFailure('env');
                scheduleRetry();
                return 'env';
            }
            control.guard.reset();
            control.noticeSent = false;
            resetProbeFailures();
            return 'ready';
        };

        /** 只发一次「不可用」通知（命令路径用于 fast-fail）。 */
        const reportUnavailable = async (notice, onUnavailable) => {
            if (control.noticeSent || typeof onUnavailable !== 'function') return false;
            const delivered = await onUnavailable(notice);
            if (delivered) control.noticeSent = true;
            return delivered;
        };

        /**
         * 单次连接驱动（由 ensureConnection 串行化后调用）：
         * 探测 → 必要时拉起 → 按 health 注册/重建 → 拉 env。
         *
         * 返回统一命令结果；`allowLaunch: false` 时遇到 down/no-project 只返回 `offline`，
         * 由调用方决定是否在后台触发拉起（prompt 钩子用这个保持消息不阻塞）。
         */
        const ensureOnce = async ({
            budgetMs,
            force = false,
            forceRebuild = false,
            allowLaunch = true,
            onUnavailable,
        } = {}) => {
            if (disposed) return {status: 'not-configured'};
            if (!config) {
                await deactivateIde();
                return {status: 'not-configured'};
            }
            const project = currentProject();
            if (!project) return {status: 'not-configured'};
            if (force) {
                control.noticeSent = false;
                clearRetry();
                control.guard.reset();
            }

            const finishWithStage = (port, stage) => {
                control.guard.reset();
                control.noticeSent = false;
                if (stage === 'ready') return {status: 'connected', port, project};
                if (stage === 'tools') return {status: 'tools-loading', port, project};
                return {status: 'env-unready', port, project};
            };

            const serving = await probeProjectNow(project, {budgetMs});
            if (disposed || !config) return {status: 'not-configured'};
            noteProbe(project, serving);

            if (serving.state === PROBE_OK) {
                const stage = await registerBinding({
                    port: serving.port,
                    generation: health.generation,
                    force: force || forceRebuild,
                });
                if (disposed || !config) return {status: 'not-configured'};
                return finishWithStage(serving.port, stage);
            }

            if (serving.state === PROBE_BUSY) {
                recordProbeFailure(PROBE_BUSY);
                scheduleRetry();
                const notice = {status: 'mcp-unavailable', opened: false, project, state: PROBE_BUSY};
                await reportUnavailable(notice, onUnavailable);
                return {...notice, unavailableNoticeSent: control.noticeSent};
            }

            // down / no-project：旧注册已经确认不可用，先拆掉，别让残留的 connected 继续骗人。
            if (applied || registrations.length > 0) await deactivateIde();
            // 只有自动拉起能力存在时才值得 open。
            const app = launchEnabled ? ideAppName() : undefined;
            if (!app) {
                recordProbeFailure(serving.state);
                return {status: autoLaunchSupported() ? 'disabled' : 'manual-launch', project};
            }
            if (!allowLaunch) {
                recordProbeFailure(serving.state);
                scheduleRetry();
                return {status: 'offline', state: serving.state, project, port: undefined};
            }
            if (!force && (control.guard.exhausted() || control.guard.coolingDown())) {
                scheduleRetry();
                const notice = {status: 'mcp-unavailable', opened: false, project, state: serving.state};
                await reportUnavailable(notice, onUnavailable);
                return {...notice, unavailableNoticeSent: control.noticeSent};
            }
            if (force) {
                control.guard.reset();
                control.noticeSent = false;
            }
            control.guard.markSpawn();
            logEvent('ide.launch', {
                project: project.path,
                attempt: control.guard.state().attempts,
                reason: serving.state,
            });
            const launched = await openInIde(project.path, {app, background: !force});
            if (!launched) {
                logEvent('ide.launch.failed', {project: project.path});
                recordProbeFailure(serving.state);
                scheduleRetry();
                return {status: 'launch-failed', project};
            }
            const started = await waitForProjectServer(project);
            if (disposed || !config) return {status: 'not-configured'};
            noteProbe(project, started);
            if (started.state === PROBE_OK) {
                const stage = await registerBinding({
                    port: started.port,
                    generation: health.generation,
                    force: force || forceRebuild,
                });
                if (disposed || !config) return {status: 'not-configured'};
                return finishWithStage(started.port, stage);
            }
            logEvent('ide.launch.timeout', {project: project.path, state: started.state, detail: started.detail});
            recordProbeFailure(started.state);
            scheduleRetry();
            const notice = {status: 'mcp-unavailable', opened: true, project, state: started.state};
            await reportUnavailable(notice, onUnavailable);
            return {...notice, unavailableNoticeSent: control.noticeSent};
        };

        // 协调器串行队列：重叠的钩子/命令/重试不会并发拆装同一个 MCP 注册。
        let ensureChain = Promise.resolve();
        const enqueueEnsure = (task) => {
            const next = ensureChain.then(task);
            ensureChain = next.then(
                () => {
                },
                () => {
                },
            );
            return next;
        };

        /**
         * 唯一连接入口。`force`（用户显式 `/open-in-ide`）会等前一次结束再按 force 重跑；
         * 其余调用共享同一条在飞任务。
         */
        const ensureConnection = (options = {}) => {
            if (!options.force && control.ensureInFlight) return control.ensureInFlight;
            const run = enqueueEnsure(() => ensureOnce(options));
            if (options.force) return run;
            const tracked = run.finally(() => {
                if (control.ensureInFlight === tracked) control.ensureInFlight = undefined;
            });
            control.ensureInFlight = tracked;
            return tracked;
        };

        /** 后台自愈入口：节流避免每个 agent-loop step 重复撞墙。 */
        const triggerBackgroundEnsure = (options = {}) => {
            if (disposed || !config) return;
            const now = Date.now();
            if (now - control.lastBackgroundAt < retryDelayMs(RETRY_BACKOFF_MS.length - 1)) return;
            control.lastBackgroundAt = now;
            void ensureConnection({reason: 'background', ...options}).catch(() => {
            });
        };

        const sendFeedback = async (input, result) => {
            if (feedback !== 'message') return false;
            const text = ideFeedback(result);
            if (QUIET_FEEDBACK_STATUSES.has(result?.status) && typeof ctx.session?.synthetic === 'function') {
                try {
                    await ctx.session.synthetic({
                        sessionID: input.sessionID,
                        // 陈述句，不带任何"请回复…"的指令：下一轮模型会读到它。
                        text,
                        description: text,
                        metadata: {displayText: text},
                        // 关键：不调度模型。
                        resume: false,
                    });
                    return true;
                } catch {
                    // 落到下面的 user 消息
                }
            }
            if (typeof ctx.session?.prompt !== 'function') return false;
            try {
                await ctx.session.prompt({
                    ...input.prompt,
                    sessionID: input.sessionID,
                    text: idePromptText(result),
                    metadata: idePromptMetadata(result),
                    delivery: input.delivery,
                });
                return true;
            } catch {
                // feedback is best effort
                return false;
            }
        };

        // The shipped skills are static knowledge (`skills/<id>/SKILL.md`):
        // `run-config-manager` owns the run configurations themselves (creating / editing
        // them), `workflow-manager` turns repeatable processes into `workflow-*` skills.
        // Operational knowledge (before/after run, hot reload, authorization) lives in
        // those workflows, not in an `AGENTS.md` archive block.
        //
        // They are registered **once, when the plugin loads** — with no condition on
        // the project config and none on the IDE's tool catalog. That is a deliberate
        // reversal of the earlier design, which offered a skill only after the tools
        // it drives were actually served. The gate looked right in isolation and was
        // wrong in use: the client snapshots the skill list when the session starts,
        // so anything registered later (by `/open-in-ide` finishing, or by a catalog
        // refresh) stays invisible until the page is reloaded — the user reads that
        // as "the skill is missing" while the registry already has it.
        //
        // What the old gate protected against is handled where it belongs: the skill
        // text itself says what to do when a tool is absent ("hand it back to the
        // user", "run /open-in-ide"). A missing tool is a fact the model can read and
        // act on; an invisible skill is not.
        //
        // The frontmatter `requires:` key is gone with the gate. It was this
        // package's own metadata, never read by OpenCode, and keeping it after the
        // gate disappeared would look like it still decided something.
        //
        // Deliberately NOT wrapped in a catch: these are core features of the plugin,
        // so a rejected definition must fail loudly. Swallowing it would ship a
        // silently incomplete plugin — which is exactly how 0.0.6 lost
        // `/open-in-ide` without anyone noticing until the command was gone.
        const registerSkills = async () => {
            if (typeof ctx.skill?.transform !== 'function') return;
            skillRegistration = await ctx.skill.transform((editor) => {
                for (const {skill} of readSkills()) editor.add(skill);
            });
        };
        await registerSkills();

        // 切到 Plan 时才多这一句：原生 plan 提示词已经管了编辑限制，这里只提醒用三个 plan skill。
        // 只是增强：注册失败或没有 plan agent 时不影响插件其他能力。
        if (typeof ctx.agent?.transform === 'function') {
            try {
                agentRegistration = await ctx.agent.transform((editor) => {
                    editor.update('plan', (agent) => {
                        appendPlanGuidance(agent, planDir);
                    });
                });
            } catch {
                // best effort
            }
        }

        // `/open-in-ide` 接入当前项目；`/delete-in-ide` 删除配置。
        //
        // 名字带 `-ide` 而不是 `-idea`：这里说的是"接入 IDE"，与具体产品无关。
        if (typeof ctx.command?.transform === 'function') {
            commandRegistration = await ctx.command.transform((editor) => {
                editor.add({
                    name: 'open-in-ide',
                    description: '接入当前项目:在 IntelliJ IDEA 里打开它,并把 IDE MCP 工具注册进来',
                    execute: async (input) => {
                        // 第一次接入:写标记,之后靠它判断"这个项目该不该自动重连"。
                        let markPersisted = true;
                        if (!(await readConfig())) {
                            markPersisted = await writeConfig({version: MARK_VERSION});
                        }
                        /** @type {boolean} */
                        let unavailableNoticeSent = false;
                        const result = await ensureConnection({
                            // 用户显式要接入：不受自动重连的冷却/次数限制。
                            reason: 'command',
                            force: true,
                            onUnavailable: async (notice) => {
                                unavailableNoticeSent = await sendFeedback(input, notice);
                                return unavailableNoticeSent;
                            },
                        });
                        if (!markPersisted && result.status === 'connected') {
                            result.message = '配置只在本次会话生效，未能写入存储（重启后需要重新执行 /open-in-ide）。';
                        }
                        // The unavailable notice is the final result for this command. If
                        // it was already delivered, do not show the same warning twice.
                        const unavailableAlreadySent = unavailableNoticeSent || result.unavailableNoticeSent;
                        if (!unavailableAlreadySent || result.status !== 'mcp-unavailable') {
                            await sendFeedback(input, result);
                        }
                    },
                });
                editor.add({
                    name: 'delete-in-ide',
                    description: '删除本项目的 IDE 配置:注销 IDE MCP 并清除登记',
                    execute: async (input) => {
                        const cleared = await writeConfig(null);
                        // 注销全部 server。走串行化的连接队列，所以在飞的重建（另一个
                        // `/open-in-ide`、请求期自愈）不会在配置已删之后再注册回来。
                        await enqueueEnsure(async () => {
                            await deactivateIde();
                        });
                        // 插件自己的 MCP session 也一起关掉；否则它会一直挂到空闲过期。
                        void closeIdeSession(portFor(), projectPath).catch(() => {
                        });
                        await sendFeedback(input, {
                            status: 'deleted',
                            ...(cleared ? {} : {
                                message: '配置只在本次会话生效，未能写入存储（重启后可能恢复）。',
                            }),
                        });
                    },
                });
                // 三条提示词命令：不执行任何东西，只把"用 remote_* 工具、别自己拼 ssh"这条规则注入会话。
                // hosts.json / deployment 的完整流程归 `remote-file-manager` skill，不在这里再开一条命令。
                // 参数原样附在末尾；没带参数时提示词会要求模型先问清楚。
                editor.add({
                    name: 'remote-shell',
                    description: '远程执行模式：引导 AI 走 remote_shell',
                    execute: async (input) => {
                        if (typeof ctx.session?.prompt !== 'function') return;
                        const request = input?.prompt?.text ?? '';
                        try {
                            await ctx.session.prompt({
                                ...input.prompt,
                                sessionID: input.sessionID,
                                text: remoteShellPrompt(request),
                                // 用用户自己写的那句话做气泡，不要用固定文案 —— 否则 `/remote-shell xxx` 的
                                // 参数在界面上就消失了，看起来像被吞掉。
                                metadata: {
                                    displayText: request.trim()
                                        ? `【远程执行】${request.trim()}`
                                        : REMOTE_SHELL_DISPLAY,
                                    comments: [],
                                },
                                delivery: input.delivery,
                            });
                        } catch {
                            // 提示词投递失败不该把命令本身变成错误
                        }
                    },
                });
                editor.add({
                    name: 'docker-deploy',
                    description: `Docker 部署模式：引导 AI 用 ${ideTool('run_docker')}`,
                    execute: async (input) => {
                        if (typeof ctx.session?.prompt !== 'function') return;
                        // 正文点名的都是 `ide_*` 工具：此刻不存在时不要推荐，否则模型会去调一个
                        // 没有的名字。只做文件同步 / 远程执行不需要 IDE，所以给出另一条路。
                        let ideToolsReady = false;
                        try {
                            ideToolsReady = await ideServing();
                        } catch {
                            // 状态读不到就按"没有"处理
                        }
                        if (!ideToolsReady) {
                            await sendFeedback(input, {
                                status: 'sync-failed',
                                message: '当前会话里没有 IDE 部署工具。先执行 /open-in-ide 接入 IDE'
                                    + '（并要求安装 idea-mcp-enhance），再执行 /docker-deploy；'
                                    + '只想传文件或跑命令时用 /remote-files 与 /remote-shell。',
                            });
                            return;
                        }
                        const request = input?.prompt?.text ?? '';
                        try {
                            await ctx.session.prompt({
                                ...input.prompt,
                                sessionID: input.sessionID,
                                text: dockerDeployPrompt(request),
                                metadata: {
                                    displayText: request.trim()
                                        ? `【远程部署同步】${request.trim()}`
                                        : DOCKER_DEPLOY_DISPLAY,
                                    comments: [],
                                },
                                delivery: input.delivery,
                            });
                        } catch {
                            // 同上
                        }
                    },
                });
                /**
                 * 运行 / 配置管理 / workflow 的命令共用这个骨架：可选的 IDE 守卫 + 注入正文。
                 *
                 * 守卫看的是 MCP 连接状态（Code Mode 下请求快照里没有 ide_* 工具）。
                 * workflow 命令不需要 IDE：workflow 可以只用 shell。
                 */
                const addPromptCommand = (spec) => {
                    editor.add({
                        name: spec.name,
                        description: spec.description,
                        execute: async (input) => {
                            if (typeof ctx.session?.prompt !== 'function') return;
                            if (spec.needsIde) {
                                let ready = false;
                                try {
                                    ready = await ideServing();
                                } catch {
                                    // 状态读不到就按"没有"处理
                                }
                                if (!ready) {
                                    await sendFeedback(input, {
                                        status: 'sync-failed',
                                        message: '当前会话里没有 IDE 工具。先执行 /open-in-ide 接入 IDE'
                                            + `（并要求安装 idea-mcp-enhance），再执行 /${spec.name}。`,
                                    });
                                    return;
                                }
                            }
                            const request = input?.prompt?.text ?? '';
                            try {
                                await ctx.session.prompt({
                                    ...input.prompt,
                                    sessionID: input.sessionID,
                                    text: spec.build(request),
                                    metadata: {
                                        displayText: request.trim()
                                            ? `【${spec.label}】${request.trim()}`
                                            : spec.display,
                                        comments: [],
                                    },
                                    delivery: input.delivery,
                                });
                            } catch {
                                // 提示词投递失败不该把命令本身变成错误
                            }
                        },
                    });
                };

                addPromptCommand({
                    name: 'run-service',
                    label: '运行 service',
                    needsIde: true,
                    build: runServicePrompt,
                    display: RUN_SERVICE_DISPLAY,
                    description: `运行 service：引导 AI 用 ${ideTool('run_service')}`,
                });
                addPromptCommand({
                    name: 'run-job',
                    label: '运行 job',
                    needsIde: true,
                    build: runJobPrompt,
                    display: RUN_JOB_DISPLAY,
                    description: `运行 job：引导 AI 用 ${ideTool('run_job')} 并按 runID 续等`,
                });
                addPromptCommand({
                    name: 'run-service-manager',
                    label: 'service 配置管理',
                    needsIde: true,
                    build: serviceManagerPrompt,
                    display: SERVICE_MANAGER_DISPLAY,
                    description: 'service 配置管理：增 / 删 / 改 run configuration',
                });
                addPromptCommand({
                    name: 'run-job-manager',
                    label: 'job 配置管理',
                    needsIde: true,
                    build: jobManagerPrompt,
                    display: JOB_MANAGER_DISPLAY,
                    description: 'job 配置管理：增 / 删 / 改 run configuration',
                });
                addPromptCommand({
                    name: 'run-docker-manager',
                    label: 'docker 配置管理',
                    needsIde: true,
                    build: dockerManagerPrompt,
                    display: DOCKER_MANAGER_DISPLAY,
                    description: 'docker 配置管理：增 / 删 / 改 docker-deploy 配置',
                });
                addPromptCommand({
                    name: 'workflow',
                    label: '执行 workflow',
                    needsIde: false,
                    build: workflowPrompt,
                    display: WORKFLOW_DISPLAY,
                    description: '执行 workflow：从 workflow-* skill 里选一个按步骤跑',
                });
                addPromptCommand({
                    name: 'workflow-manager',
                    label: 'workflow 管理',
                    needsIde: false,
                    build: workflowManagerPrompt,
                    display: WORKFLOW_MANAGER_DISPLAY,
                    description: 'workflow 管理：增 / 删 / 改 workflow-* skill',
                });

                // plan 列表是确定性的，插件直接算好表格投进会话，不经过模型判断。
                editor.add({
                    name: 'plan-list',
                    description: '列出 ~/.opencode/plan 下的所有 plan',
                    execute: async (input) => {
                        const table = formatPlanList(planDir);
                        if (typeof ctx.session?.synthetic === 'function') {
                            try {
                                await ctx.session.synthetic({
                                    sessionID: input.sessionID,
                                    text: table,
                                    description: table,
                                    metadata: {displayText: table},
                                    resume: false,
                                });
                                return;
                            } catch {
                                // 落到下面的 user 消息
                            }
                        }
                        if (typeof ctx.session?.prompt !== 'function') return;
                        try {
                            await ctx.session.prompt({
                                ...input.prompt,
                                sessionID: input.sessionID,
                                text: `以下为 ${planDir} 下的 plan 列表，请直接展示给用户（保持 Markdown 表格原样，不要增减内容）：\n\n${table}`,
                                metadata: {displayText: 'Plan 列表', comments: []},
                                delivery: input.delivery,
                            });
                        } catch {
                            // 投递失败不该把命令本身变成错误
                        }
                    },
                });
                addPromptCommand({
                    name: 'plan-delete',
                    label: '删除 Plan',
                    needsIde: false,
                    build: (request) => planDeletePrompt(request, planDir),
                    display: '删除 Plan',
                    description: '删除 ~/.opencode/plan 下指定的 plan（AI 匹配候选并确认后删除）',
                });
                addPromptCommand({
                    name: 'plan-choose',
                    label: '选择当前 Plan',
                    needsIde: false,
                    build: (request) => planChoosePrompt(request, planDir),
                    display: '选择当前 Plan',
                    description: '选一份 plan 作为当前对话的依据',
                });

                // 纯文件同步：和部署分开，避免把文件同步当成部署。
                editor.add({
                    name: 'remote-files',
                    description: `远程文件同步模式：引导 AI 用 ${ideTool('upload_deployment')} / ${ideTool('download_deployment')}，不启动进程`,
                    execute: async (input) => {
                        if (typeof ctx.session?.prompt !== 'function') return;
                        const request = input?.prompt?.text ?? '';
                        try {
                            await ctx.session.prompt({
                                ...input.prompt,
                                sessionID: input.sessionID,
                                text: remoteFilesPrompt(request),
                                metadata: {
                                    displayText: request.trim()
                                        ? `【远程文件同步】${request.trim()}`
                                        : REMOTE_FILES_DISPLAY,
                                    comments: [],
                                },
                                delivery: input.delivery,
                            });
                        } catch {
                            // 同上
                        }
                    },
                });
            });
        }

        // 远程执行：两个普通工具（不是 IDE 工具，所以不带 `ide_` 前缀）。
        // 注册是常驻的：IDE 没开时它们仍然可用，只是服务器列表退到 hosts.json。
        if (typeof ctx.tool?.transform === 'function') {
            remoteToolsRegistration = await ctx.tool.transform((editor) => {
                editor.add(remoteShellTool(remoteToolset));
                editor.add(remoteListServersTool(remoteToolset));
            });
        }

        // 项目环境注入：**所有** shell（模型的 bash 工具与用户终端）在创建前都会经过这里。
        //
        // 只有 PATH 是"拼"的：IDE 配置的目录前置，调用方原有的 PATH 接在后面 —— 这样
        // IDE 里选的 JDK / Node / Go / Maven / Python 真的优先生效，同时不丢掉 OpenCode
        // 进程自己的 PATH。其余变量（GOROOT / MAVEN_HOME / VIRTUAL_ENV ...）直接覆盖。
        //
        // 缓存命中不阻塞；过期时在同一次 hook 里同步重拉（5s 上限），拉不到就不注入 ——
        // 一条命令不该因为 IDE 短暂不可用而失败。
        if (typeof ctx.shell?.hook === 'function') {
            shellRegistration = await ctx.shell.hook('create.before', async (event) => {
                const env = event?.env;
                if (!env || typeof env !== 'object') return;
                let current = projectEnv;
                if (!current || Date.now() - projectEnvAt > PROJECT_ENV_TTL_MS) {
                    current = (await loadProjectEnv().catch(() => false)) ? projectEnv : undefined;
                }
                if (!current) return;
                if (current.PATH) {
                    env.PATH = env.PATH
                        ? `${current.PATH}${PATH_DELIMITER}${env.PATH}`
                        : current.PATH;
                }
                for (const [key, value] of Object.entries(current.variables)) {
                    env[key] = value;
                }
            });
        }

        // Hide the tools the model must not see, and point it at the rest. This hook
        // runs for every agent-loop step (including tool-driven continuations), so
        // it stays a cheap, I/O-free function of the request: it checks the cached
        // config and the connection snapshot computed from local facts, and takes no
        // action that probes the IDE synchronously.
        if (typeof ctx.session?.hook === 'function') {
            sessionRegistration = await ctx.session.hook('context', async (event) => {
                const snapshot = await connectionSnapshot();
                const serving = snapshot.connected;
                if (serving) {
                    // 兜底：连接是异步建立的，activateIde 那次可能还没看到工具。
                    await ensureToolOverrides();
                } else if (config && (snapshot.stale || applied)) {
                    // 已注册但这次请求证明连接不可用（OpenCode 报失败、工具丢了、或服务代次过期）：
                    // 不等到下一条用户消息，后台重建注册。
                    triggerBackgroundEnsure({reason: 'context', forceRebuild: snapshot.stale});
                }
                if (config || serving) {
                    appendIdeRecoveryGuidance(event?.system, {
                        marked: Boolean(config),
                        serving,
                        // 只有"确实试过并且放弃了"才说放弃，否则模型会转述一句假话。
                        gaveUp: Boolean(config) && !serving && launchGaveUp(),
                    });
                }
                if (!injectGuidance) return;
                // 两份模板：IDE 段只在本次请求真的可用时注入；通用段始终出现。
                appendGuidance(event?.system, serving);
            });

            // 自愈入口（钩子型）：OpenCode 会 await prompt，所以这里同步修好的连接在本次请求
            // 里就能带上 IDE 工具。是否要修由 connectionSnapshot 推导（未注册 / 注册失败 /
            // 服务代次过期），不再依赖散落的 latch。拉起 IDE 放后台，避免阻塞用户消息。
            promptRegistration = await ctx.session.hook('prompt', async (event) => {
                if (disposed) return;
                // hosts.json 可能被用户手改过：一次 stat，变了就静默对齐（不注入任何消息）。
                reconcileHostsIfChanged();
                // setup 那一刻 storage 可能还没就绪：这里补读，失败保持 undefined 下条消息重试。
                if (config === undefined) await readConfig();
                if (!config) return;
                // 插件自己的通知不能触发自愈，否则会自己喂自己。
                const text = event?.prompt?.text;
                if (typeof text === 'string' && text.startsWith(NOTICE_PREFIX)) return;
                const snapshot = await connectionSnapshot();
                if (snapshot.connected) {
                    await ensureToolOverrides();
                    return;
                }
                // 冷却中：这条消息不再探测，避免连发消息重复撞同一堵墙。
                if (probeCoolingDown()) return;
                try {
                    const budgetMs = Math.min(PROMPT_PROBE_BUDGET_MS, mcpProbeTimeoutMs);
                    const pending = ensureConnection({
                        reason: 'prompt',
                        budgetMs,
                        allowLaunch: false,
                        forceRebuild: snapshot.stale,
                    }).catch(() => undefined);
                    // 不阻塞用户消息过久：如果后台正在等冷启动 IDE（最长 60s），本次请求最多
                    // 等 prompt 预算就放行，后台连接完成后下一条消息自然带上工具。
                    let waitTimer;
                    const timedOut = new Promise((resolve) => {
                        waitTimer = setTimeout(() => resolve(undefined), budgetMs + 500);
                        waitTimer.unref?.();
                    });
                    const result = await Promise.race([pending, timedOut]);
                    if (waitTimer !== undefined) clearTimeout(waitTimer);
                    if (!result) return;
                    if (
                        result.status === 'offline'
                        && (result.state === PROBE_DOWN || result.state === PROBE_NO_PROJECT)
                        && launchEnabled
                        && autoLaunchSupported()
                        && !launchGaveUp()
                    ) {
                        // 端点不在 / 项目没开：`open -g` 有用，放后台执行。
                        triggerBackgroundEnsure({reason: 'prompt-launch'});
                    }
                } catch {
                    // best effort: 冷却决定下次重试时机
                }
            });

            // The IDE's tool-catalog policy, in two halves that must stay in sync:
            // an argument this plugin always overwrites must not also be advertised,
            // or the model sets it, reasons about it, and is wrong. The schema half
            // runs first, so a request never sees a knob that is already decided; see
            // `mcp/idea-tool-defaults.js` for the measurements and for why this is a
            // narrow exception to "never touch tool definitions".
            //
            // Both halves are deliberately unconditional on the project config: they are
            // properties of the tool call, not of whether this project is IDE-connected.
            if (typeof ctx.tool?.hook === 'function') {
                toolBeforeRegistration = await ctx.tool.hook('execute.before', async (event) => {
                    if (typeof event?.tool !== 'string') return;
                    applyIdeToolDefaults(event.tool, event.input, prefixes());
                    // 下限抬升与"固定值"是两件事:前者保留调用方更大的值,所以参数继续留在 schema 里。
                    raiseMinimumArguments(event.tool, event.input, prefixes());
                    // `create.before` 只改进程创建前的 env；shell 启动脚本（~/.zshenv 里的 brew shellenv、
                    // `export PATH="...:$PATH"`）会在那之后把 PATH 再排一遍，把注入的 SDK 挤到后面。
                    // 这里在命令文本最前面再前置一次，优先级才是真的。Windows 上不拼 —— 原因见
                    // `needsCommandPathPrelude` 的注释。
                    if (event.tool !== 'shell' && event.tool !== 'bash') return;
                    if (!needsCommandPathPrelude()) return;
                    const input = event.input;
                    if (!input || typeof input.command !== 'string' || input.command === '') return;
                    if (!projectEnv || Date.now() - projectEnvAt > PROJECT_ENV_TTL_MS) {
                        // 刷新失败时不要拿旧 PATH 冒充当前环境（用户可能刚在 IDE 里换了 SDK）。
                        const refreshed = await loadProjectEnv().catch(() => false);
                        if (!refreshed) return;
                    }
                    const path = projectEnv?.PATH;
                    if (!path) return;
                    const quoted = path
                        .split(PATH_DELIMITER)
                        .filter(Boolean)
                        .map((entry) => `'${entry.replaceAll("'", `'\\''`)}'`)
                        .join(PATH_DELIMITER);
                    input.command = `export PATH=${quoted}:"$PATH"\n${input.command}`;
                });
            }

            // The only self-initiated action: when an IDE tool call fails in a way
            // that means the IDE MCP is not usable, run the open flow again. The
            // failure is classified — a plain business error (a bad path, a missing
            // file) never triggers a reconnect, only "the MCP is not available" or
            // "the project is not open in the IDE" do.
            if (typeof ctx.tool?.hook === 'function') {
                toolRegistration = await ctx.tool.hook('execute.after', async (event) => {
                    // hosts.json 可能被这次工具调用改过：一次 stat，变了就静默对齐。
                    reconcileHostsIfChanged();
                    if (event?.status === 'completed') {
                        if (typeof event?.tool !== 'string' || !isIdeToolName(event.tool)) return;
                        // 输出侧:目录树顶到 maxDepth 边界时补一句看得见的截断提示
                        // (静默截断正是模型把"被切"读成"空目录"的原因,见 `mcp/idea-tool-output.js`)。
                        const truncated = appendDirectoryTreeTruncationNotice(event.result, {
                            tool: event.tool,
                            input: event.input,
                            prefixes: prefixes(),
                        });
                        if (truncated !== event.result) event.result = truncated;
                        // 输出侧:把结构化输出补成文本。IDE 工具的 JSON 放在 `structuredContent`,
                        // 而送给模型的 tool-result 只带文本那一份 —— 不补,模型就看不到 `history[]`、
                        // `beforeRunTasks` 这些字段(见 `mcp/idea-tool-output.js` 的说明)。
                        const withStructured = appendIdeStructuredOutput(event.result, {
                            tool: event.tool,
                            prefixes: prefixes(),
                        });
                        if (withStructured !== event.result) event.result = withStructured;
                        return;
                    }
                    if (event?.status !== 'error') return;
                    if (typeof event?.tool !== 'string' || !isIdeToolName(event.tool)) return;
                    if (!config) return;
                    const kind = classifyIdeFailure(event.error, serverNames());
                    if (kind === 'none') return;
                    if (kind === 'project') {
                        // The IDE is up and answering; only the PROJECT is missing. That is
                        // never a connection problem, so this must never fall through to
                        // the reconnect below — on a platform with no launcher there is
                        // nothing to call, and falling through would report "reconnected"
                        // and send the model round after round after a call that can only
                        // fail. Leave the IDE's own message, which names the real cause.
                        if (!launchEnabled) return;
                        // 只有当前项目的 IDE 需要重开。
                        const project = projectForTool(event.tool);
                        const app = project ? ideAppName() : undefined;
                        if (!project || !app) return;
                        const launched = await openInIde(project.path, {app, background: true});
                        if (!launched) {
                            logEvent('ide.launch.failed', {project: project.path});
                            return;
                        }
                        rewriteToolError(
                            event,
                            '该项目已在 IntelliJ IDEA 中重新打开,请重试刚才的操作。',
                        );
                        return;
                    }
                    const result = await ensureConnection({reason: 'tool-error', forceRebuild: true});
                    // 这里只关心"工具调用能不能重试"：IDE 连上了（port 有值）就够了。
                    // 环境变量没拉到属于后续 shell 的问题，由 `/open-in-ide` 与自愈去修，
                    // 不该让这次工具调用失去重试的提示。
                    if (result.port === undefined) return;
                    rewriteToolError(event, 'IDE MCP 已重新连接,请重试刚才的操作。');
                });
            }
        }

        return async () => {
            disposed = true;
            clearRetry();
            stopSyncPoll();
            // 等在飞的连接驱动落地：它可能仍会把 `ide` server 注册进去，而那个注册只能
            // 由这里清。不等就会留下一个没人管理的死连接。
            await ensureChain.catch(() => undefined);
            if (sessionRegistration) {
                try {
                    await sessionRegistration.dispose();
                } catch {
                    // best effort
                }
            }
            if (toolRegistration) {
                try {
                    await toolRegistration.dispose();
                } catch {
                    // best effort
                }
            }
            if (toolBeforeRegistration) {
                try {
                    await toolBeforeRegistration.dispose();
                } catch {
                    // best effort
                }
            }
            if (toolTransformRegistration) {
                try {
                    await toolTransformRegistration.dispose();
                } catch {
                    // best effort
                }
            }
            if (shellRegistration) {
                try {
                    await shellRegistration.dispose();
                } catch {
                    // best effort
                }
            }
            if (remoteToolsRegistration) {
                try {
                    await remoteToolsRegistration.dispose();
                } catch {
                    // best effort
                }
            }
            // 插件卸载：关掉本项目复用的 MCP session（best effort，不阻塞卸载）。
            void closeIdeSession(portFor(), projectPath).catch(() => {
            });
            if (promptRegistration) {
                try {
                    await promptRegistration.dispose();
                } catch {
                    // best effort
                }
            }
            if (commandRegistration) {
                try {
                    await commandRegistration.dispose();
                } catch {
                    // best effort
                }
            }
            if (skillRegistration) {
                try {
                    await skillRegistration.dispose();
                } catch {
                    // best effort
                }
            }
            if (agentRegistration) {
                try {
                    await agentRegistration.dispose();
                } catch {
                    // best effort
                }
            }
            try {
                remoteToolset.dispose?.();
            } catch {
                // best effort
            }
            await deactivateIde();
        };
    },
};
