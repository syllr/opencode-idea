// hosts.json ↔ IDE 的持久化：连接字段写回 + deployment 合并。
//
// 方向：
//
//   server     IDE → hosts.json   连接信息与凭据写回；alias / deployments / exclude 等字段不动
//   deployment 单向               hosts.json 是唯一事实源 → plugin.js 调 `sync_deployments` 推 IDE；
//                                 IDE 有 hosts 无 → 只报告，不自动导入（否则删了会被写回）
//
// 为什么 server 只写连接字段：hosts.json 里的 deployment / exclude 是用户维护的，
// IDE 不提供这些信息，整条覆盖会把它们冲掉。

import {copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync} from 'node:fs';

import {
    assertAbsoluteDeployPath,
    assertDeploymentLocalPath,
    isAbsoluteAnyOs,
    resolveProjectRelative,
} from './hosts.js';
import {join, relative, resolve} from 'node:path';

/** hosts.json 本身不合法：调用方应停止自动写回，等用户修文件。 */
export class HostsConfigError extends Error {
    constructor(message) {
        super(message);
        this.name = 'HostsConfigError';
    }
}

/** 项目级配置目录。 */
export function remoteConfigDir(projectPath) {
    return join(projectPath, '.opencode', 'remote-shell');
}

/** 项目级配置文件。 */
export function remoteConfigPath(projectPath) {
    return join(remoteConfigDir(projectPath), 'hosts.json');
}

/**
 * 读一份 hosts.json 文本（去 BOM）。
 *
 * 路径存在但是**目录**时给出明确错误：直接 `readFileSync` 会抛 EISDIR，
 * 上层只能看到「不是合法 JSON」这种误导性的文案。
 *
 * @param {string} file
 * @returns {string}
 */
function readHostsText(file) {
    if (!existsSync(file)) return '';
    if (statSync(file).isDirectory()) {
        throw new HostsConfigError(`${file} 是一个目录，不是文件。`);
    }
    return readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
}

/** hosts.json 条目的规范键顺序：连接字段在前，deployment / exclude 在后。 */
const HOST_ENTRY_ORDER = [
    'alias', 'host', 'port', 'username', 'authType',
    'password', 'passphrase', 'privateKeyPath',
    'shell', 'dockerCommand', 'connectTimeoutMs',
    'exclude', 'deployments',
];

/**
 * 按固定顺序重排一条 server 条目；未知字段保持原相对顺序放到最后。
 *
 * 不这么做的话，`{...previous}` 会让键顺序取决于「先写的是凭据还是 deployment」，
 * 同一个文件里不同 host 看起来会不一致。
 *
 * @param {Record<string, unknown>} entry
 * @returns {Record<string, unknown>}
 */
export function orderHostEntry(entry) {
    const ordered = {};
    for (const key of HOST_ENTRY_ORDER) {
        // deployments 永远放最后：它通常最长，放中间会让文件很难扫。
        if (key !== 'deployments' && Object.hasOwn(entry, key)) ordered[key] = entry[key];
    }
    for (const [key, value] of Object.entries(entry)) {
        if (!Object.hasOwn(ordered, key) && key !== 'deployments') ordered[key] = value;
    }
    if (Object.hasOwn(entry, 'deployments')) ordered.deployments = entry.deployments;
    return ordered;
}

/**
 * 本地绝对路径 → 项目内相对路径（仓库里统一 `/`）。
 *
 * 只用于**本地**路径（私钥、deployment 的 localPath）；远端 deployPath 不适用。
 * - 不在项目内：原样返回绝对路径
 * - IDEA 的 `$PROJECT_DIR$/...` 宏：按项目根展开
 * - 已经是相对路径：原样返回
 *
 * @param {string | undefined} projectPath
 * @param {string} value
 * @returns {string}
 */
export function toProjectRelativePath(projectPath, value) {
    if (!projectPath || typeof value !== 'string' || value === '') return value;
    let path = value;
    if (path.startsWith('$PROJECT_DIR$/')) path = path.slice('$PROJECT_DIR$/'.length);
    if (!isAbsoluteAnyOs(path)) return path;
    const base = resolve(projectPath);
    const absolute = resolve(path);
    const rel = relative(base, absolute);
    if (!rel || rel === '' || rel.startsWith('..') || isAbsoluteAnyOs(rel)) return value;
    return rel.replace(/\\/g, '/');
}

/**
 * 一条 `RemoteServer` + 已有的 hosts.json 条目 → 新条目。
 *
 * 只覆盖连接字段；`alias` 只在没有时补，deployments / exclude 等字段原样保留。
 *
 * @param {import('./hosts.js').RemoteServer} server
 * @param {Record<string, unknown>} [previous]
 */
export function toHostEntry(server, previous = {}, projectPath) {
    /** @type {Record<string, unknown>} */
    const entry = {...previous};

    if (server.host) entry.host = server.host;
    entry.port = server.port ?? (typeof entry.port === 'number' ? entry.port : 22);
    if (server.username) entry.username = server.username;
    if (!entry.alias) entry.alias = server.alias ?? server.name;

    // IDE 是连接信息的源：有值就每次覆盖。但只有**认证方式真的变了**才清掉另一套
    // 互斥凭据；同一种方式下 IDE 没返回某个字段（例如没有 passphrase）时保留原值。
    const previousAuthType = typeof entry.authType === 'string' ? entry.authType : undefined;
    const authType = server.authType
        ?? (server.password ? 'PASSWORD' : server.privateKeyPath ? 'KEY_PAIR' : 'OPEN_SSH');
    entry.authType = authType;
    if (previousAuthType !== undefined && previousAuthType !== authType) {
        delete entry.password;
        delete entry.passphrase;
        delete entry.privateKeyPath;
    }
    if (authType === 'PASSWORD') {
        if (server.password) entry.password = server.password;
        delete entry.privateKeyPath;
    } else if (authType === 'KEY_PAIR') {
        // IDE 是凭据来源；项目内的绝对路径转成相对路径再写回，仓库换台机器也能直接用。
        if (server.privateKeyPath) {
            entry.privateKeyPath = toProjectRelativePath(projectPath, server.privateKeyPath);
        }
        if (server.passphrase) entry.passphrase = server.passphrase;
        delete entry.password;
    } else {
        // OPEN_SSH：凭据在 ~/.ssh/config 与 agent 里，配置里不该留密码 / 私钥。
        delete entry.password;
        delete entry.passphrase;
        delete entry.privateKeyPath;
    }
    return entry;
}

/**
 * 把 IDE 的服务器写进项目配置，并产出需要推到 IDE 的 deployment 清单。
 *
 * @param {{
 *   projectPath: string,
 *   servers: ReadonlyArray<import('./hosts.js').RemoteServer>,
 * }} options
 * @returns {{
 *   path: string,
 *   added: number,
 *   updated: number,
 *   kept: number,
 *   total: number,
 *   deploymentCount: number,
 *   changed: boolean,
 *   invalid: Array<{ server: string, deployment: string, localPath: string, message: string }>,
 *   syncTargets: Array<{ server: string, deployments: Array<{ name: string, localPath: string, deployPath: string, exclude: string[] }> }>,
 * }}
 */
export function syncRemoteConfig({projectPath, servers}) {
    const dir = remoteConfigDir(projectPath);
    const file = remoteConfigPath(projectPath);

    const text = readHostsText(file);
    /** @type {Record<string, unknown>} */
    let document = {hosts: {}};
    if (text.trim() !== '') {
        const backup = () => {
            const target = `${file}.bad`;
            copyFileSync(file, target);
            return target;
        };
        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch (error) {
            const target = backup();
            throw new HostsConfigError(
                `${file} 不是合法 JSON（已备份到 ${target}，未覆盖）：` +
                (error instanceof Error ? error.message : String(error)),
            );
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            const target = backup();
            throw new HostsConfigError(`${file} 顶层必须是对象（已备份到 ${target}，未覆盖）。`);
        }
        if (!parsed.hosts || typeof parsed.hosts !== 'object' || Array.isArray(parsed.hosts)) {
            const target = backup();
            throw new HostsConfigError(`${file} 缺少 hosts 对象（已备份到 ${target}，未覆盖）。`);
        }
        document = parsed;
    }

    /** @type {Record<string, unknown>} */
    const existing = /** @type {Record<string, unknown>} */ (document.hosts ?? {});
    const next = {...existing};
    let added = 0;
    let updated = 0;
    for (const server of servers) {
        const previous = /** @type {Record<string, unknown>} */ (next[server.name] ?? {});
        if (next[server.name]) updated += 1;
        else added += 1;
        next[server.name] = toHostEntry(server, previous, projectPath);
    }
    const ideNames = new Set(servers.map((server) => server.name));
    const kept = Object.keys(existing).filter((name) => !ideNames.has(name)).length;

    const orderedHosts = Object.fromEntries(
        Object.entries(next).map(([name, entry]) => [name, orderHostEntry(entry)]),
    );
    const nextDocument = {...document, hosts: orderedHosts};
    const serialized = `${JSON.stringify(nextDocument, null, 2)}\n`;
    // 内容没变就不落盘：写回会刷新 mtime，进而让指纹对账自己再次触发。
    const changed = text !== serialized && !(text === '' && Object.keys(next).length === 0);
    if (changed) {
        mkdirSync(dir, {recursive: true});
        writeJsonAtomic(file, nextDocument);
    }

    const syncTargets = [];
    const invalid = [];
    let deploymentCount = 0;
    for (const [serverName, raw] of Object.entries(orderedHosts)) {
        const entry = /** @type {Record<string, unknown>} */ (raw ?? {});
        const deployments = Array.isArray(entry.deployments) ? entry.deployments : [];
        const serverExclude = Array.isArray(entry.exclude)
            ? entry.exclude.filter((item) => typeof item === 'string')
            : [];
        if (deployments.length === 0) continue;
        /** @type {Array<{ name: string, localPath: string, deployPath: string, exclude: string[] }>} */
        const valid = [];
        for (const deployment of deployments) {
            if (!deployment || typeof deployment !== 'object') continue;
            const record = /** @type {Record<string, unknown>} */ (deployment);
            const name = typeof record.name === 'string' ? record.name.trim() : '';
            const localPath = typeof record.localPath === 'string' ? record.localPath.trim() : '';
            const deployPath = typeof record.deployPath === 'string' ? record.deployPath.trim() : '';
            if (!name || !localPath || !deployPath) continue;
            const exclude = Array.isArray(record.exclude)
                ? record.exclude.filter((item) => typeof item === 'string')
                : [];
            // IDE 的 Deployment 面板只认 deployment 级 excludes；server 级是在这里
            // 合并进去的，否则 IDE 的上传排除了、同步回来的 hosts.json 却没排除。
            const mergedExclude = [...new Set([...serverExclude, ...exclude])];
            const parsed = {name, localPath, deployPath, exclude: mergedExclude};
            // 项目级 hosts.json 跟着仓库走：只允许相对路径，否则换台电脑就传错目录。
            // 一条写错不能拖垮整份配置：记进 invalid 交给调用方点名，其它条目照常推。
            try {
                assertDeploymentLocalPath('project', parsed);
            } catch (error) {
                invalid.push({
                    server: serverName,
                    deployment: name,
                    localPath,
                    message: error instanceof Error ? error.message : String(error),
                });
                continue;
            }
            valid.push(parsed);
        }
        if (valid.length === 0) continue;
        deploymentCount += valid.length;
        syncTargets.push({server: serverName, deployments: valid});
    }

    return {
        path: file,
        added,
        updated,
        kept,
        total: Object.keys(next).length,
        deploymentCount,
        changed,
        invalid,
        syncTargets,
    };
}

/**
 * 原子写：临时文件 + rename。给进程状态这类高频写入用，避免读到写了一半的文件。
 *
 * @param {string} file
 * @param {unknown} value
 */
/**
 * 检查 IDE Deployment 面板里哪些条目**不在** hosts.json 里。
 *
 * **Deployment 的唯一事实源是 hosts.json**：IDE 只是投影，这里只报告“IDE 有、配置没有”，
 * **不会自动导入**。否则用户在 hosts.json 里删掉一条，下一轮又会被 IDE 写回来。
 *
 * 要保留 IDE 里手工建的条目：把它按同样的格式写进 hosts.json（server 必须已存在）；
 * 要删除：先在 hosts.json 删，再在 IDE 的 Deployment 面板删。
 *
 * @param {{
 *   projectPath: string,
 *   deployments: ReadonlyArray<Record<string, unknown>>,
 * }} options
 * @returns {{ added: string[], skipped: string[], orphaned: string[], problems: string[], changed: boolean }}
 */
export function mergeIdeDeployments({projectPath, deployments}) {
    const file = remoteConfigPath(projectPath);
    const text = readHostsText(file);
    /** @type {Record<string, unknown>} */
    let document = {hosts: {}};
    if (text.trim() !== '') {
        try {
            document = JSON.parse(text);
        } catch (error) {
            // 和 syncRemoteConfig 一样先留一份 .bad，避免用户改坏后再也找不回原内容。
            const target = `${file}.bad`;
            try {
                copyFileSync(file, target);
            } catch {
                // 备份失败不改变「拒绝覆盖」的行为
            }
            throw new HostsConfigError(
                `${file} 不是合法 JSON（已备份到 ${target}，未覆盖）：` +
                (error instanceof Error ? error.message : String(error)),
            );
        }
        if (!document || typeof document !== 'object' || Array.isArray(document)) {
            throw new HostsConfigError(`${file} 顶层必须是对象（未覆盖）。`);
        }
        if (!document.hosts || typeof document.hosts !== 'object' || Array.isArray(document.hosts)) {
            throw new HostsConfigError(`${file} 缺少 hosts 对象（未覆盖）。`);
        }
    }

    /** @type {Set<string>} */
    const existing = new Set();
    for (const entry of Object.values(/** @type {Record<string, unknown>} */ (document.hosts ?? {}))) {
        if (!entry || typeof entry !== 'object') continue;
        const list = /** @type {Record<string, unknown>} */ (entry).deployments;
        if (!Array.isArray(list)) continue;
        for (const deployment of list) {
            if (deployment && typeof deployment === 'object') {
                const name = /** @type {Record<string, unknown>} */ (deployment).name;
                if (typeof name === 'string' && name.trim() !== '') existing.add(name.trim());
            }
        }
    }

    const skipped = [];
    const orphaned = [];
    for (const item of deployments) {
        if (!item || typeof item !== 'object') continue;
        const name = /** @type {Record<string, unknown>} */ (item).name;
        if (typeof name !== 'string' || name.trim() === '') continue;
        const trimmed = name.trim();
        if (existing.has(trimmed)) skipped.push(trimmed);
        else orphaned.push(trimmed);
    }

    return {added: [], skipped, orphaned, problems: [], changed: false};
}

export function writeJsonAtomic(file, value) {
    const temporary = `${file}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    renameSync(temporary, file);
}
