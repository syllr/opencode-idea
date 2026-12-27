// Plan 目录相关的纯逻辑：列表格式化、提示词正文、Plan agent 追加提示。
//
// 和 IDE 连接无关：plan 文件固定放在 `~/.opencode/plan`，只读写这个目录。

import {readdirSync, readFileSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

/** `~/.opencode/plan`：与 OpenCode 内置 plan 插件的目录保持一致。 */
export function planDirectory() {
    return path.join(homedir(), '.opencode', 'plan');
}

function pad(value) {
    return String(value).padStart(2, '0');
}

function formatMtime(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function escapeCell(text) {
    return text.replace(/\|/g, '\\|');
}

/**
 * 把 plan 目录下的 `*.md` 渲染成 Markdown 表格（按修改时间从新到旧）。
 *
 * 只读第一行标题与文件内容统计；目录或单个文件读不到时降级，不抛错。
 *
 * @param {string} planDir
 * @returns {string}
 */
export function formatPlanList(planDir) {
    let names;
    try {
        names = readdirSync(planDir).filter((name) => name.endsWith('.md'));
    } catch (error) {
        if (error?.code === 'ENOENT') return `没有找到 plan 目录：${planDir}`;
        return `无法读取 plan 目录：${planDir}（${error?.code ?? error}）`;
    }
    if (names.length === 0) return `没有 plan 文件（${planDir}）。`;

    const rows = names.flatMap((name) => {
        const full = path.join(planDir, name);
        try {
            const stat = statSync(full);
            if (!stat.isFile()) return [];
            const text = readFileSync(full, 'utf8');
            const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
            return [{
                name,
                full,
                title: firstLine.replace(/^#[ \t]*/, ''),
                mtime: stat.mtimeMs,
                mtimeText: formatMtime(stat.mtimeMs),
                lines: text === '' ? 0 : text.split(/\r?\n/).length - (text.endsWith('\n') ? 1 : 0),
                kb: Math.floor(stat.size / 1024),
            }];
        } catch {
            return [];
        }
    }).sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));

    if (rows.length === 0) return `没有可读取的 plan 文件（${planDir}）。`;

    return [
        '| Plan 文件 | 标题 | 修改时间 | 行数 | 大小 |',
        '| --- | --- | --- | --- | --- |',
        ...rows.map((row) => {
            const href = pathToFileURL(row.full).href;
            return `| [${row.name}](${href}) | ${escapeCell(row.title)} | ${row.mtimeText} | ${row.lines} | ${row.kb} KB |`;
        }),
    ].join('\n');
}

/**
 * 把 Plan Skills 提示追加到 plan agent 的 instructions.selected；已追加过则不再重复。
 *
 * 只负责“用哪三个 skill”，不重复原生 Plan 模式的编辑限制。
 *
 * @param {{ instructions?: { selected?: string, unselected?: string } }} agent
 * @param {string} planDir
 * @returns {boolean} 是否修改了 agent
 */
export function appendPlanGuidance(agent, planDir) {
    const current = agent?.instructions?.selected;
    if (typeof current !== 'string') return false;
    const hint = [
        '【Plan Skills】',
        `${planDir} 下的 plan：新建用 plan-add，修改用 plan-edit，拆分/合并/收尾用 plan-tidy。`,
    ].join('\n');
    if (current.includes(hint)) return false;
    agent.instructions = {
        ...agent.instructions,
        selected: `${current.trimEnd()}\n\n${hint}`,
    };
    return true;
}

function withRequest(request, fallback) {
    const ask = (request ?? '').trim();
    return ask ? `${fallback}\n\n用户本次的要求：${ask}` : fallback;
}

/**
 * `/plan-delete` 提示词：删除交给 AI 匹配、列候选、确认，不写确定性脚本。
 *
 * @param {string} request
 * @param {string} planDir
 */
export function planDeletePrompt(request, planDir) {
    return [
        '【删除 Plan】',
        '',
        `1. 先列出 \`${planDir}\` 下的所有 \`*.md\`（不递归子目录）`,
        '2. 按文件名或标题匹配用户的指定',
        '3. 参数为空、没有匹配、或匹配到多个 → 列出候选（文件名 + 标题）让我选；不要猜，也不要删任何东西',
        '4. 恰好匹配一个 → 先告诉我将删除的完整路径，等我确认一次后用 rm 直接删除该文件，并回报结果',
        '5. 不删除或修改其他任何文件',
        '',
        withRequest(request, `用户这次没有说要删除哪个 plan。先列出 \`${planDir}\` 下的候选并问清楚。`),
    ].join('\n');
}

/**
 * `/plan-choose` 提示词：选定一个 plan 作为后续对话的依据。
 *
 * @param {string} request
 * @param {string} planDir
 */
export function planChoosePrompt(request, planDir) {
    return [
        '【选择当前 Plan】',
        '',
        `从 \`${planDir}\` 中选出用户指定的 plan，作为后续对话的依据。`,
        '1. 按文件名或标题匹配 `*.md`；参数为空、没有匹配或有多个候选 → 列出候选让我选，不要猜',
        '2. 选中后完整读取该文件，不要只看开头',
        '3. 回复开头写明：`当前 plan：<文件名>`，然后给出简短摘要（目标、当前进度、待决项），接着按 plan 内容和我讨论',
        '4. 这一步不要修改 plan 文件或其他任何文件',
        '5. 后续对话凡提到“当前 plan”，以该文件为准；上下文被压缩或不确定时重新读取该文件',
        '',
        withRequest(request, '用户这次没有指定 plan。先列出候选让我选。'),
    ].join('\n');
}
