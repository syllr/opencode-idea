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
// A root that was never configured is left untouched. Everything is manual:
// setup does NOT probe or connect any IDE. The commands probe, open the IDE, and
// load the MCP server + guidance on demand.
//
// `/open-in-ide` opens the configured project in its IDE, waits until its MCP
// endpoint is ready, registers it as `ide`, and keeps the config in
// `ctx.storage`. A live endpoint alone does NOT mean our project is open there
// (the running IDE may have a different project open), so the open flow asks the
// IDE directly — one project-scoped MCP call — and runs `open -a` only when the
// project is not open yet.
//
// Recovery is request-driven: there is NO background polling. The config gates it,
// and it fires from three places, each observing a real fact:
//   * the `prompt` hook, when the project is configured but this plugin instance
//     has no IDE server at all. That is exactly what a fresh instance looks like
//     after OpenCode evicted the project's Location services (the Location's
//     LayerMap uses `idleTimeToLive: "60 minutes"`) or after the process
//     restarted — setup deliberately does not connect, so without this the
//     session would stay tool-less until the user ran `/open-in-ide` by hand.
//     `prompt` is awaited before the request is built, so the message that
//     triggers it already carries the tools;
//   * the `context` hook, when a request that HAD IDE tools no longer does;
//   * the `execute.after` hook, when an IDE tool call fails in a way that means
//     the IDE MCP is not usable (the server dropped, or the project is not open
//     in the IDE). A plain business error is classified apart and left alone.
//
// Two rules make that recovery survive a cold IDE instead of dying quietly:
//   * the probe reports WHAT it saw (`ok` / `no-project` / `down` / `busy`), and
//     only the last one is retried in place — see `probeProjectNow`;
//   * failures are REMEMBERED across messages (`probeFailures`): each further
//     attempt waits longer, and a project that keeps failing gets a truthful
//     "we stopped reconnecting" guidance instead of a claim that a reconnect is
//     under way. Before this, every message re-ran the same doomed attempt and
//     nothing was logged, so a dead session looked exactly like a lazy model.
//
// `Plugin.define` from `@opencode/plugin` is an identity function, so a plain
// `{ id, setup }` object is the whole plugin contract. Exporting it directly
// avoids a runtime dependency on `@opencode/plugin`; the only runtime dependency
// is `ssh2`.

import {statSync} from 'node:fs';

import {
    callTool,
    closeIdeSession,
    PROBE_DOWN,
    PROBE_INITIALIZE_TIMEOUT_MS,
    PROBE_NO_PROJECT,
    PROBE_BUSY,
    PROBE_OK,
    probeProject,
    serverConfig,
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

// 跨实例保留的 busy 重试链：本地插件热加载会换实例，闭包里的定时器会跟着丢。
const BUSY_STATE = globalThis[Symbol.for('opencode-idea.busy-state')] ??= {
    retries: new Map(),
    attempts: new Map(),
};
const launchStates = globalThis[Symbol.for('opencode-idea.launch-states')] ??= new Map();
// 后台自愈的最小间隔也按项目存，避免换实例后立刻重复拉起。
const LAST_REVIVE_AT = globalThis[Symbol.for('opencode-idea.last-revive-at')] ??= new Map();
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
        : textJson(result);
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

/** @param {{ content?: unknown } | undefined} result */
function textJson(result) {
    const parts = Array.isArray(result?.content) ? result.content : [];
    const text = parts
        .filter((part) => part?.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n');
    if (!text) return undefined;
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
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
        : textJson(result);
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
     *   session?: {
     *     prompt: (input: { sessionID: string, text: string, delivery: unknown }) => Promise<unknown>,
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
        let disposed = false;
        /** 10s 定时同步：全量合并 IDE 映射与 hosts.json（幂等，不变就不写）。 */
        let contextTimer;
        let contextPollInFlight = false;

        // Latches when a request showed the IDE tools are gone. It is cleared
        // only by a successful rebuild. It is set from the `context` hook (a request
        // that HAD the tools no longer does); the `prompt` hook also heals without
        // this latch when the instance has no registration at all.
        let needsRebuild = false;
        // Set once a request in this session actually carried IDE tools, so a
        // later request without them is a DROP of this session's own connection —
        // not a root that simply never connected.
        let wasServing = false;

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

        /** 注销当前注册的全部 IDE server。 */
        const deactivateIde = async () => {
            // 连接不复存在，环境变量缓存也一起作废：下一条 shell 不会再拿到旧项目的 PATH。
            projectEnv = undefined;
            projectEnvAt = 0;
            ideContext = undefined;
            stopContextPoll();
            const current = registrations.slice();
            registrations.length = 0;
            activeBindings = [];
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

        /**
         * IDE 是否真的连着。
         *
         * Code Mode 下工具不再出现在请求的工具快照里，所以不能再靠"快照里有 `ide_*`"判断。
         * 以 MCP 连接状态为准（`ctx.mcp.list()`），更老/更新的客户端没有这个 API 时退回工具目录。
         */
        const ideServing = async () => {
            if (typeof ctx.mcp?.list === 'function') {
                try {
                    const result = await ctx.mcp.list();
                    const server = (result?.data ?? []).find((entry) => entry?.name === ROOT_SERVER_NAME);
                    const status = server?.status?.status;
                    if (status === 'connected') return true;
                    // 明确的失败态：不要拿残留工具骗自己。
                    if (status === 'failed' || status === 'disabled' || status === 'needs_auth') return false;
                    // pending / 没有条目：连接还在建立。以注册表里的工具为准（Code Mode 下也在）。
                    return await hasIdeTools();
                } catch {
                    // 查询失败时退回工具目录，不要因此误判成"没连"
                }
            }
            return hasIdeTools();
        };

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
        /** 当前注册的绑定（端口 + 项目）；空表示没有有效注册。 */
        let activeBindings = [];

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
         * 这是**连接的硬条件**：`reconcileOnce` 只有它成功才算 ready，失败时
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
                    : textJson(result) ?? {};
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
                : textJson(result);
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
        const stopContextPoll = () => {
            if (contextTimer === undefined) return;
            clearInterval(contextTimer);
            contextTimer = undefined;
        };

        /**
         * 一轮定时同步：全量合并（每一次都跑，靠下游的幂等保证没有副作用）。
         *
         * 方向：
         *   hosts.json 是 deployment 的唯一事实源 → 推 IDE（以 hosts 为准）；
         *   IDE 有、hosts.json 没有 → 只记录为 `ideOnlyDeployments` 并报告，**不自动导入**。
         */
        const pollContext = async () => {
            if (disposed || !config || contextPollInFlight) return;
            contextPollInFlight = true;
            try {
                if (!(await ideServing())) return;
                const context = await fetchIdeContext({force: true}).catch(() => undefined);
                if (!context) return;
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
                contextPollInFlight = false;
            }
        };

        /** 连上 IDE 后启动 10s 定时同步；重复调用是空操作。 */
        const startContextPoll = () => {
            if (contextTimer !== undefined || disposed) return;
            contextTimer = setInterval(() => {
                void pollContext();
            }, IDE_CONTEXT_POLL_MS);
            // Node 的 timer 不阻挡进程退出；OpenCode 插件进程里也一样。
            contextTimer.unref?.();
            void pollContext();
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
                    if (failure !== hostsReconcileFailure) {
                        if (failure) logEvent('remote.hosts.reconcile.failed', {detail: failure.replace(/\n/g, ' | ')});
                        else logEvent('remote.hosts.reconcile.recovered', {});
                    }
                    hostsReconcileFailure = failure;
                    lastHostsFingerprint = hostsFingerprint();
                    await remoteToolset.load({force: true}).catch(() => {});
                } catch (error) {
                    // IDE 没开 / 读配置失败：记下来，下一轮再试。
                    const message = error instanceof Error ? error.message : String(error);
                    if (message !== hostsReconcileFailure) {
                        logEvent('remote.hosts.reconcile.failed', {detail: message});
                    }
                    hostsReconcileFailure = message;
                    // 文件本身坏了：等用户改文件，不要每个工具调用都重读并再造一份备份。
                    lastHostsFingerprint = error instanceof HostsConfigError ? hostsFingerprint() : '';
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

        const activateIde = async (bindings) => {
            const mcpRegistration = await ctx.mcp.transform((editor) => {
                for (const binding of bindings) {
                    editor.set(
                        binding.project.server,
                        serverConfig(binding.port, binding.project.path, {executionTimeoutMs}),
                    );
                }
            });
            registrations = [mcpRegistration];
            activeBindings = bindings.map((binding) => ({
                port: binding.port,
                projectPath: binding.project.path,
            }));
            const ready = await refreshIdeTools();
            if (ready) {
                await ensureToolOverrides();
                startContextPoll();
            }
            return ready;
        };

        /**
         * 重连一次，返回这次连接走到了哪一步：
         * - `ready`：工具目录 + root 环境变量都到位；
         * - `tools`：server 注册了，但工具目录没落地；
         * - `env`：工具可用，但 `get_project_context` 没取到；
         * - `offline`：有配置，但这次探测证明 IDE 端连不上/没服务这个项目；
         * - `none`：没有可连的项目 / 未配置 / 本次不探测。
         *
         * `offline` 与 `none` 必须分开：`none` 是"不用连"，`offline` 是"该连但连不上"。
         * 混在一起正是之前"每条消息都从零重试、失败后被静默丢掉"的根源。
         *
         * @param {{ probeIde?: boolean, budgetMs?: number, force?: boolean }} [options]
         *   `force` 只影响“要不要重建注册”，不会绕过拉起限制。
         * @returns {Promise<'ready' | 'tools' | 'env' | 'busy' | 'offline' | 'none'>}
         */
        const reconcileOnce = async ({probeIde = true, budgetMs, force = false} = {}) => {
            if (disposed) return 'none';

            // 未配置：没有任何项目要接入。
            if (!config) {
                await deactivateIde();
                resetProbeFailures();
                return 'none';
            }
            // Manual: only the commands probe the IDE. Setup calls this with
            // `probeIde: false` so it never connects until a command asks.
            if (!probeIde) {
                await deactivateIde();
                return 'none';
            }

            const project = currentProject();
            if (!project) return 'none';
            // 探测没成功时**不要**把它记成"没有可连的项目"：那是把"暂时连不上"当成
            // "这个项目不需要 IDE"。返回 `offline` 并把原因留在失败状态里，调用方才能
            // 决定是等、是拉起、还是让用户开 MCP。
            const probe = await probeProjectNow(project, {budgetMs});
            if (probe.state === PROBE_BUSY) {
                // 端点活着、只是没答完（索引/忙）：保留现有注册，按 1/2/4 重试，
                // 绝不拆掉重建、也绝不拉起 IDE。
                recordProbeFailure(PROBE_BUSY);
                scheduleBusyRetry(project.path);
                return 'busy';
            }
            if (probe.state !== PROBE_OK) {
                await deactivateIde();
                recordProbeFailure(probe.state);
                // down / no-project 也继续按 1/2/4 探测；拉起只由 ensureProject 的
                // guard 控制，探测本身不该因为 3 次拉起失败就停掉。
                scheduleBusyRetry(project.path);
                return 'offline';
            }
            // 探测期间配置被删 / 插件被回收：不要往一个已经失效的实例里注册。
            if (disposed || !config) {
                await deactivateIde();
                return 'none';
            }
            const bindings = [{project, port: probe.port}];
            // 快路径：绑定没变、不是用户强制重连、也没有掉线标记，且工具其实还在 ——
            // 不要为了再注册一遍去断一次 MCP 连接。busy 重试成功、重复 reconcile 都会
            // 走到这里。
            const sameBinding = activeBindings.length === 1
                && activeBindings[0].port === probe.port
                && sameProjectPath(activeBindings[0].projectPath, project.path);
            if (!force && !needsRebuild && sameBinding && await hasIdeTools()) {
                if (!(await loadProjectEnv())) {
                    recordProbeFailure('env');
                    scheduleBusyRetry(project.path);
                    return 'env';
                }
                needsRebuild = false;
                resetProbeFailures();
                return 'ready';
            }

            // Always tear the servers down and register them again. OpenCode's reconcile
            // SKIPS a re-`set` whose config is unchanged, so re-registering without a
            // teardown would leave a dropped server in place forever. The commands and
            // the request hooks are rare; rebuilding costs one restart, which is the
            // right trade for never leaving a dead registration behind.
            await deactivateIde();
            const toolsReady = await activateIde(bindings);
            if (!toolsReady) {
                recordProbeFailure('tools');
                scheduleBusyRetry(project.path);
                return 'tools';
            }
            // 环境变量是连接完成的最后一步：拉不到就等于这次连接没做完，
            // 调用方（`/open-in-ide`、自愈）会据此重试，而不是当作 ready。
            //
            // 失败时**不要**清退避：否则下一条消息会立刻再拆装一次 MCP server，
            // 变成"每条消息重启一次"。
            if (!(await loadProjectEnv())) {
                recordProbeFailure('env');
                scheduleBusyRetry(project.path);
                return 'env';
            }
            needsRebuild = false;
            resetProbeFailures();
            return 'ready';
        };

        // Serialize reconciles so overlapping callers can never register/activate
        // the IDE concurrently (which would leak registrations).
        let reconcileChain = Promise.resolve();
        const enqueue = (task) => {
            const next = reconcileChain.then(task);
            reconcileChain = next.then(
                () => {
                },
                () => {
                },
            );
            return next;
        };
        const reconcile = (options) => enqueue(() => reconcileOnce(options));

        /**
         * busy 的跨消息重试：1s → 2s → 4s → 4s…
         *
         * 同一项目只保留一条定时器；命中即停；down/no-project 交给拉起策略，不再走这里。
         *
         * @param {string} path
         */
        const scheduleBusyRetry = (path) => {
            if (BUSY_STATE.retries.has(path)) return;
            const attempt = BUSY_STATE.attempts.get(path) ?? 0;
            if (attempt >= BUSY_RETRY_MAX_ATTEMPTS) {
                // 后台链到此为止：之后只由用户消息的自愈触发，不再自己定闹钟。
                logEvent('ide.probe.retry.exhausted', {project: path, attempts: attempt});
                return;
            }
            const delay = retryDelayMs(attempt);
            const timer = setTimeout(() => {
                BUSY_STATE.retries.delete(path);
                if (disposed || !config) return;
                BUSY_STATE.attempts.set(path, attempt + 1);
                void reconcile({
                    probeIde: true,
                    budgetMs: Math.min(PROMPT_PROBE_BUDGET_MS, mcpProbeTimeoutMs),
                }).catch(() => {
                });
            }, delay);
            timer.unref?.();
            BUSY_STATE.retries.set(path, timer);
        };

        /** @param {string} path */
        const clearBusyRetry = (path) => {
            const timer = BUSY_STATE.retries.get(path);
            if (timer) clearTimeout(timer);
            BUSY_STATE.retries.delete(path);
            BUSY_STATE.attempts.delete(path);
        };

        /**
         * 探测/重连的失败状态。**跨消息保留**，这是退避的前提：之前每条消息都从零开始
         * 单发一次，所以同一堵墙被撞了 11 分钟。
         */
        const probeFailures = {count: 0, nextAt: 0, state: undefined, at: 0};

        /** 一次探测成功：清掉失败状态，恢复正常节奏。 */
        const resetProbeFailures = () => {
            clearBusyRetry(projectPath);
            if (probeFailures.count > 0) logEvent('ide.probe.recovered', {after: probeFailures.count});
            probeFailures.count = 0;
            probeFailures.nextAt = 0;
            probeFailures.state = undefined;
            probeFailures.at = 0;
        };

        /**
         * 记一次探测失败，并按次数安排下一次最早何时再试。
         *
         * @param {string} state 探测结论（`down` / `busy` / `no-project`）
         */
        const recordProbeFailure = (state) => {
            probeFailures.count += 1;
            probeFailures.state = state;
            probeFailures.at = Date.now();
            const wait = retryDelayMs(probeFailures.count - 1);
            probeFailures.nextAt = probeFailures.at + wait;
            logEvent('ide.probe.failed', {
                state,
                failures: probeFailures.count,
                retryInMs: wait,
                project: projectPath,
            });
        };

        /** 现在是否处在跨消息退避里（`/open-in-ide` 不理会它，用户是显式要连）。 */
        const probeCoolingDown = () => Date.now() < probeFailures.nextAt;


        /**
         * **单次**探测，不重试。从 `IDE_PORTS.idea` 起向上扫最多 `IDEA_PORT_SCAN_SPAN`
         * 个端口（默认 64342~64361），`ok` 即命中并记住该端口。
         *
         * 为什么扫：IDEA 的 MCP 端口**会漂** —— 2026.3 起用户可自配；端口被占时 IDEA
         * 自己还会静默上浮（`findFirstFreePort` 逐个 +1）。回环上拒连是即时的，扫描的
         * 代价只在"端口开着但不应答"这种少数情况，由共享预算约束。
         *
         * 结论优先级：`ok`（命中即返回）> `busy`（某个端口在但没答完，值得退避重试）
         * > `no-project`（扫到过 IDE 但没这个项目，比"没检测到服务"可操作）> `down`
         * （整个范围都没有）。`busy` 不中断扫描，扫完整个范围再返回。
         *
         * @param {{ path: string }} project
         * @param {number} remainingMs 预算里还剩多少
         * @returns {Promise<{ state: string, port?: number, projectPath?: string, detail?: string }>}
         */
        const probeAttempt = async (project, remainingMs) => {
            const start = IDE_PORTS.idea;
            if (typeof start !== 'number') return {state: PROBE_DOWN, detail: 'no-port'};
            // 扫描的预算是**动态的**：每个端口从还剩的时间里取自己的一份。没有这个
            // 钳制，一排"开着但不应答"的端口会各吃满一次 initialize 超时，单次扫描
            // 最多 20 × 5s，远超调用方给的总预算。
            const deadline = Date.now() + remainingMs;
            // 两段预算：initialize 只判"端点在不在"（短、失败要快），get_project_context 才
            // 判"项目在不在"（要碰项目模型，冷启动就是慢）。
            //
            // 单次尝试有自己的上限，否则第一次 `busy` 就会把整个预算吃光，"重试"永远
            // 不会发生。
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
                // 探到了项目、但不是这个目录（IDE 会把子目录解析到父项目）：算"没打开"，
                // 记下来继续扫 —— 多个 IDE / 多个端口下，别的端口可能正在服务这个项目。
                if (result.state === PROBE_OK && !sameProjectPath(result.projectPath, project.path)) {
                    last = {...result, state: PROBE_NO_PROJECT, port, detail: `serving ${result.projectPath}`};
                    sawNoProject ??= last;
                    continue;
                }
                last = {...result, port};
                if (result.state === PROBE_OK) {
                    activeIdePort = port;
                    // 起始端口之外命中 = 端口漂移，值得留一条线上可见的证据。
                    if (port !== start) logEvent('ide.probe.drift', {port});
                    return last;
                }
                if (result.state === PROBE_BUSY) {
                    // 记下来但**继续扫**：低端口被一个半死的监听占住时，真正的 IDE
                    // 往往在更高的漂移端口上。立刻返回等于把扫描能力作废。
                    sawBusy ??= {...result, port};
                    last = sawBusy;
                    continue;
                }
                // down：这个端口没有 MCP，继续扫下一个。
            }
            // 整个范围都没有 `ok`：记住的命中端口一并作废，下轮从头重扫。
            activeIdePort = undefined;
            return sawBusy ?? sawNoProject ?? last;
        };

        /**
         * 一次**逻辑**探测：在预算内按退避重试，直到结论明确。
         *
         * 只有 `busy` 值得重试 —— 它表示"端点可能有，只是没答完"，等一会儿常常就好了。
         * `down`（连不上）和 `no-project`（服务正常、项目没开）在同一个请求里再试也不会
         * 变，交给调用方决定是拉起 IDE 还是别动。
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
                // 退避期间用户可能删了配置或插件被回收：立刻停，别把这条链拖住。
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
         * `open -a` only requests activation/opening. A cold IDE needs time before
         * its bundled MCP server listens, so poll until the endpoint appears AND
         * answers for THIS project. This is the step that makes a single
         * `/open-in-ide` enough on a cold start.
         *
         * 轮询间隔走统一的 `RETRY_BACKOFF_MS`（1s → 2s → 4s）。
         *
         * @param {{ path: string }} project
         * @returns {Promise<{ state: string, port?: number, projectPath?: string, detail?: string }>}
         */
        const waitForProjectServer = async (project) => {
            const deadline = Date.now() + mcpStartTimeoutMs;
            let attempt = 0;
            let last = {state: PROBE_DOWN, port: portFor()};
            while (Date.now() < deadline) {
                // 用户中途执行 `/delete-in-ide`：不要再替一个已删除的项目等 IDE。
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

        /**
         * 本项目的启动状态：in-flight、拉起冷却、是否已发过通知。
         *
         * 按项目路径分开：不同项目的插件实例互不影响；同一个项目的重复调用仍然共享
         * 一次拉起（re-entrant）。
         */
        const launchStateFor = (path) => {
            let state = launchStates.get(path);
            if (!state) {
                state = {
                    /** @type {Promise<IdeCommandResult> | undefined} */
                    inFlight: undefined,
                    noticeSent: false,
                    guard: createLaunchGuard({cooldownsMs: launchCooldownsMs, maxAttempts: launchMaxAttempts}),
                };
                launchStates.set(path, state);
            }
            return state;
        };

        /** 自动拉起是不是已经连续失败到上限（只影响拉起，不影响探测）。 */
        const launchGaveUp = () => launchStateFor(projectPath).guard.exhausted();

        /**
         * 确保 `project` 的 IDE 正开着、并且打开着这个项目；返回它的端口。
         *
         * @param {{ path: string, server: string, app: string }} project
         * @param {{
         *   onUnavailable?: (result: IdeCommandResult) => Promise<boolean>,
         *   budgetMs?: number,
         *   force?: boolean,
         * }} [options] `force` = 用户显式要连（`/open-in-ide`）：跳过自动拉起的历史
         *   冷却与预算。自动重连（`reviveIde`）永远不带它 —— 那正是冷却要挡的东西。
         * @returns {Promise<IdeCommandResult>}
         */
        const ensureProject = (project, {onUnavailable, budgetMs, force = false} = {}) => {
            const state = launchStateFor(project.path);
            if (state.inFlight) {
                if (!force) return state.inFlight;
                // 用户显式要连：先等后台那次结束，再按 force 语义重新跑一遍。直接复用
                // 后台那次会把「被冷却挡下」的结果当成用户这次的结果，等于没拉起。
                return state.inFlight
                    .catch(() => undefined)
                    .then(() => ensureProject(project, {onUnavailable, budgetMs, force}));
            }
            const reportUnavailable = async (opened, probeState) => {
                if (state.noticeSent || typeof onUnavailable !== 'function') return;
                // Fast-fail: notify as soon as the endpoint is known to be missing so
                // the user can enable MCP + Brave Mode and retry the command.
                const delivered = await onUnavailable({
                    status: 'mcp-unavailable',
                    opened,
                    project,
                    state: probeState,
                });
                if (delivered) state.noticeSent = true;
            };
            const run = (async () => {
                // 用户显式要连：清掉上一次自动重连留下的通知与后台重试链，
                // 这一次的结果必须重新上屏（否则 busy 时会静默通过）。
                if (force) {
                    state.noticeSent = false;
                    clearBusyRetry(project.path);
                }
                // 已经开着并且就打开着这个项目：什么都不用做。
                const serving = await probeProjectNow(project, {budgetMs});
                // 探测期间用户可能执行了 /delete-in-ide，或插件被 dispose：不要再拉起。
                if (disposed || !config) return {status: 'not-configured'};
                if (serving.state === PROBE_OK) {
                    state.guard.reset();
                    state.noticeSent = false;
                    resetProbeFailures();
                    return {status: 'connected', port: serving.port, project, unavailableNoticeSent: false};
                }
                if (serving.state === PROBE_BUSY) {
                    // IDE 在、只是没答完（索引/忙）：只退避重试，绝不拉起。
                    recordProbeFailure(PROBE_BUSY);
                    scheduleBusyRetry(project.path);
                    // 显式命令要把"还在索引"说出来；后台自愈没有回调，这里是空操作。
                    await reportUnavailable(false, PROBE_BUSY);
                    return {
                        status: 'mcp-unavailable',
                        opened: false,
                        project,
                        state: PROBE_BUSY,
                        unavailableNoticeSent: state.noticeSent,
                    };
                }
                // 需要一个 app 才能拉起。拿不到 app 的原因有两种，交给 autoLaunchSupported 区分。
                const app = launchEnabled ? ideAppName() : undefined;
                if (!app) {
                    recordProbeFailure(serving.state);
                    return {status: autoLaunchSupported() ? 'disabled' : 'manual-launch', project};
                }
                if (!force && (state.guard.exhausted() || state.guard.coolingDown())) {
                    // 拉起次数用完 / 冷却中：只探测，不再 open -g。
                    scheduleBusyRetry(project.path);
                    await reportUnavailable(false, serving.state);
                    return {
                        status: 'mcp-unavailable',
                        opened: false,
                        project,
                        state: serving.state,
                        unavailableNoticeSent: state.noticeSent,
                    };
                }
                if (force) {
                    // 用户显式执行 `/open-in-ide`：把自动重连留下的冷却/次数清掉，这一次
                    // 必须真的去拉起。否则"三次失败后放弃"会把用户的主动修复也挡在门外
                    // （实测：还有个 180s 冷却时，`/open-in-ide` 直接报 mcp-unavailable）。
                    state.guard.reset();
                    state.noticeSent = false;
                }
                if (disposed || !config) return {status: 'not-configured'};
                state.guard.markSpawn();
                logEvent('ide.launch', {project: project.path, attempt: state.guard.state().attempts, reason: serving.state});
                const launched = await openInIde(project.path, {app, background: !force});
                if (!launched) {
                    logEvent('ide.launch.failed', {project: project.path});
                    recordProbeFailure(serving.state);
                    return {status: 'launch-failed', project};
                }
                const started = await waitForProjectServer(project);
                if (started.state === PROBE_OK) {
                    state.guard.reset();
                    state.noticeSent = false;
                    resetProbeFailures();
                    return {status: 'connected', port: started.port, project, unavailableNoticeSent: false};
                }
                logEvent('ide.launch.timeout', {project: project.path, state: started.state, detail: started.detail});
                recordProbeFailure(started.state);
                scheduleBusyRetry(project.path);
                await reportUnavailable(true, started.state);
                return {
                    status: 'mcp-unavailable',
                    opened: true,
                    project,
                    state: started.state,
                    unavailableNoticeSent: state.noticeSent,
                };
            })();
            state.inFlight = run;
            void run
                .catch(() => {
                })
                .then(() => {
                    if (state.inFlight === run) state.inFlight = undefined;
                });
            return run;
        };

        /**
         * `/open-in-ide` 的主流程：让每个已登记项目的 IDE 都就绪，然后把它们注册进
         * OpenCode。
         *
         * 现在只有一个项目，拉起它配置的 IDE 即可。
         *
         * @param {{ onUnavailable?: (result: IdeCommandResult) => Promise<boolean> }} [options]
         * @returns {Promise<IdeCommandResult>}
         */
        const runOpenInIdea = async ({onUnavailable, budgetMs, force, rebuild = false} = {}) => {
            const project = currentProject();
            if (!project) return {status: 'not-configured'};
            const result = await ensureProject(project, {onUnavailable, budgetMs, force});
            if (result.status !== 'connected') {
                // busy 时保留现有注册；只有确认 offline 才拆。
                if (result.state !== PROBE_BUSY) {
                    await reconcile({probeIde: false}).catch(() => {
                    });
                }
                return result;
            }
            let stage = 'none';
            try {
                // 重新探测一次并注册：ensureProject 只保证 IDE 就绪，注册要按"现在真的
                // 打开着这个项目"重来一遍，这样 `/open-in-ide` 每次都是同一套结果。
                // `rebuild` 只影响“要不要重建注册”：传输层报错时工具快照可能还在，
                // 但客户端连接已经坏了，必须重建；它不会像 force 那样绕过拉起限制。
                stage = await reconcile({probeIde: true, budgetMs, force: force || rebuild});
            } catch {
                // capability load is best effort; feedback still matters
            }
            if (stage === 'ready') return {status: 'connected', port: result.port, project};
            if (stage === 'busy') {
                return {status: 'mcp-unavailable', opened: false, project, state: PROBE_BUSY};
            }
            // IDE 已连上、但 env 没拉到：连接按"没做完"处理，命令会要求重试，
            // 而不是报一个看起来成功的 connected。
            if (stage === 'env') return {status: 'env-unready', port: result.port, project};
            // ensureProject 说连上了、重新探测却说连不上：IDE 在这两次之间变了。
            // 按"连不上"报，别报成 tools-loading（那句会让用户以为马上就好）。
            if (stage === 'offline') {
                return {
                    status: 'mcp-unavailable',
                    opened: true,
                    project,
                    state: probeFailures.state,
                };
            }
            return {...result, status: 'tools-loading', project};
        };

        /**
         * Coalesced background reconnect.
         *
         * The `context` hook latches the rebuild the moment a request shows the tools
         * are gone, but a latch alone only fires on the NEXT user message — one whole
         * turn later, which is exactly the gap that made a dead session sit there
         * until `/open-in-ide` was run by hand. This runs out of band (it never
         * blocks the request) so the next request — the following agent-loop step, or
         * any later message — already carries the tools again.
         *
         * @returns {Promise<void>}
         */
        /** @type {Promise<void> | undefined} */
        let reviveInFlight;
        const reviveIde = () => {
            // 配置 gate 住每一次重连，包括后台发起的那些：后台尝试绝不能把用户已经用
            // `/delete-in-ide` 删掉的项目重新拉起来。
            if (disposed || !config) return Promise.resolve();
            if (reviveInFlight) return reviveInFlight;
            // `context` 钩子每个 agent-loop step 都跑，而"没有工具"在同一步里可能连着出现
            // 好几次（工具续跑）。一次重连本身要重建注册，不能被这种频率放大成 churn。
            const lastReviveAt = LAST_REVIVE_AT.get(projectPath) ?? 0;
            if (Date.now() - lastReviveAt < retryDelayMs(RETRY_BACKOFF_MS.length - 1)) return Promise.resolve();
            LAST_REVIVE_AT.set(projectPath, Date.now());
            const run = (async () => {
                try {
                    const result = await runOpenInIdea();
                    // `/delete-in-ide` 可能在这期间落地；它赢。
                    if (!config) {
                        await deactivateIde();
                        return;
                    }
                    if (result.status === 'connected') {
                        needsRebuild = false;
                        return;
                    }
                    logEvent('ide.revive.failed', {
                        status: result.status,
                        state: result.state,
                        opened: result.opened,
                        failures: probeFailures.count,
                    });
                } catch {
                    // best effort: the latch stays set, and the prompt hook retries
                }
            })();
            reviveInFlight = run;
            void run.then(() => {
                if (reviveInFlight === run) reviveInFlight = undefined;
            });
            return run;
        };

        // Setup never probes or connects any IDE — everything is on the commands.
        await reconcile({probeIde: false});

        /**
         * 把命令结果送上屏。
         *
         * **成功**走 `session.synthetic`：这是"入库 + 不调度模型"的通道（TUI 自己发"编辑器
         * 上下文"就走它）。消息进 `session_inbox`，下一次交互随上下文送达 —— 一条"已连接"
         * 的提示不值得一次模型调用：在 48 万 token 的会话里那是一次 64 秒的往返。
         * `connected` / `deleted` / `synced` 都算成功，见 `QUIET_FEEDBACK_STATUSES`。
         *
         * **失败**仍走 `session.prompt`（立刻上屏）：用户需要马上知道该去开 MCP / 打开
         * 项目，模型也据此避开 IDE 工具 —— 这种提示晚一轮才到就失去意义了。
         *
         * 老版本 OpenCode 没有 `synthetic` 时全部退回 user 消息。
         */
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
                        const result = await runOpenInIdea({
                            // 用户显式要接入：不受自动重连的冷却/次数限制。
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
                        // 注销全部 server。走串行化的 reconcile，所以在飞的重建（另一个
                        // `/open-in-ide`、请求期自愈）不会在配置已删之后再注册回来。
                        await reconcile({probeIde: false});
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
        // config and this request's own tool snapshot, and takes no action.
        //
        // `event.tools` is this request's tool snapshot, and OpenCode's own registry
        // adds IDE tools when the servers connect and drops them when they stop
        // (`stopServer` publishes `mcp.tools.changed`, which the registry turns into
        // a reload). So the snapshot is also the honest answer to "is the IDE
        // serving?".
        if (typeof ctx.session?.hook === 'function') {
            sessionRegistration = await ctx.session.hook('context', async (event) => {
                // Code Mode 下请求快照里没有 IDE 工具（只有 `execute`），连接状态以 MCP 为准。
                const serving = await ideServing();
                if (serving) {
                    wasServing = true;
                    // 兜底：连接是异步建立的，activateIde 那次可能还没看到工具。
                    // 这里在工具真的出现后再补注册一次（只注册一次）。
                    await ensureToolOverrides();
                } else if (config && registrations.length > 0) {
                    // 本实例**注册过** server，而这次请求里没有 IDE 工具 —— 两种形状都该
                    // 立刻重连:
                    //   * `wasServing`：这个会话之前真的带着工具，现在没了（掉线）；
                    //   * 没 `wasServing`：连接是在某次请求的处理过程中建立的，那一轮的
                    //     工具快照早就定好了，所以"注册了却从没在请求里见过工具"。
                    //     如果 IDE 在那之后、下一条消息之前死掉，旧条件（只认 wasServing）
                    //     永远等不到 latch，会话就静默地没有工具 —— 实测撞到过。
                    // 没注册（新实例）不由这里管：那是 `prompt` 钩子的 fresh 分支。
                    needsRebuild = true;
                    wasServing = false;
                    // Do not wait for the next user message. The latch is read by the
                    // `prompt` hook, which has ALREADY run for this request — so without
                    // this the session would stay tool-less for the rest of the turn and
                    // need one more message before anything happened.
                    void reviveIde();
                }
                if (config || serving) {
                    appendIdeRecoveryGuidance(event?.system, {
                        marked: Boolean(config),
                        serving,
                        // 只有"确实试过并且放弃了"才说放弃。否则那句话是假的，而模型会
                        // 原样转给你（线上就是连续 5 轮一声不吭）。
                        gaveUp: Boolean(config) && !serving && launchGaveUp(),
                    });
                }
                if (!injectGuidance) return;
                // 两份模板：IDE 段只在 IDE 工具真的在本次请求里时注入；
                // 通用段（原生工具 + 远端工具）与连接状态无关，始终出现。
                appendGuidance(event?.system, serving);
            });

            // 自愈入口(钩子型)。OpenCode 会 await `prompt`,所以在这里修好的连接会在
            // **本次请求**里就带上 IDE 工具,没有"先回一句正在重连、下一条才行"
            // 的空窗。
            //
            // 两种"需要重连"的形状都从这里进:
            //   * `needsRebuild` — 之前的请求已经证明工具没了;
            //   * `registrations.length === 0` — 本插件实例压根没有注册任何 IDE server,这
            //     正是 OpenCode 回收 Location 服务(LayerMap idleTimeToLive = 60 分钟)
            //     或进程重启后新实例的样子。setup 故意不连接,没有这一步会话就会永久
            //     没有工具,只能靠用户手敲 `/open-in-ide`。
            //
            // 探测本身走统一的 1s → 2s → 4s 退避：失败之后不是每条消息都重撞一次。
            // 拉起 IDE 放在后台(`void reviveIde()`)，不阻塞这条消息。
            promptRegistration = await ctx.session.hook('prompt', async (event) => {
                if (disposed) return;
                // hosts.json 可能被用户手改过：一次 stat，变了就静默对齐（不注入任何消息）。
                reconcileHostsIfChanged();
                // setup 那一刻 storage 可能还没就绪（读失败 → `undefined`，不是「没有标记」）：
                // 这里补读，否则这个实例会永久停在"未配置"、对话永远不自动连。
                if (config === undefined) await readConfig();
                if (!config) return;
                const fresh = registrations.length === 0;
                if (!needsRebuild && !fresh) return;
                // Never react to the plugin's own notices, or recovery would feed on
                // itself. Match the notice TEXT, never `metadata.displayText`: OpenCode
                // also sets `displayText` on ordinary user messages (it is the message
                // text itself), so a displayText guard silently skips every real message
                // — verified live, and it made this rebuild never run.
                const text = event?.prompt?.text;
                if (typeof text === 'string' && text.startsWith(NOTICE_PREFIX)) return;
                // 冷却中：这条消息不再探测。没有这一步，五条消息会用同样的预算撞同一堵墙。
                if (probeCoolingDown()) return;
                try {
                    // 只有"连接完整"（工具 + env 都到位）才清 latch；env 没拉到必须继续重试，
                    // 否则会话会永久停在"工具有、环境是空的"这个中间态。
                    const stage = await reconcile({probeIde: true, budgetMs: Math.min(PROMPT_PROBE_BUDGET_MS, mcpProbeTimeoutMs)});
                    if (stage === 'ready') {
                        needsRebuild = false;
                        return;
                    }
                    if (stage !== 'offline') return;
                    // 该连却连不上：端点不在、或者项目没在 IDE 里打开 —— 这两种 `open -g`
                    // 才有用。`busy`（IDE 在、只是没答完）已经在 reconcileOnce 里排了重试。
                    const why = probeFailures.state;
                    if (why !== PROBE_DOWN && why !== PROBE_NO_PROJECT) return;
                    if (!launchEnabled || !autoLaunchSupported() || launchGaveUp()) return;
                    void reviveIde();
                } catch {
                    // best effort: the latch stays set, the cooldown decides when to retry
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
                    const result = await runOpenInIdea({rebuild: true});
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
            clearBusyRetry(projectPath);
            LAST_REVIVE_AT.delete(projectPath);
            launchStates.delete(projectPath);
            // 等在飞的 reconcile 落地：它已经过了 `disposed` 检查时仍会把 `ide` server
            // 注册进去，而那个注册只能由这里清。不等就会留下一个没人管理的死连接。
            await reconcileChain.catch(() => undefined);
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
            try {
                remoteToolset.dispose?.();
            } catch {
                // best effort
            }
            await deactivateIde();
        };
    },
};
