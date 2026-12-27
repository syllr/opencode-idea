// Plan 目录与 Plan agent 提示：只负责 `~/.opencode/plan` 的路径和提示词追加。
//
// 列表 / 选择 / 删除 / 新建 / 修改 / 整理都写在 `skills/plan-*` 里，不注册命令。

import {homedir} from 'node:os';
import path from 'node:path';

/** `~/.opencode/plan`：与 OpenCode 内置 plan 插件的目录保持一致。 */
export function planDirectory() {
    return path.join(homedir(), '.opencode', 'plan');
}

/**
 * 把 Plan Skills 提示追加到 plan agent 的 instructions.selected；已追加过则不再重复。
 *
 * 只负责“用哪几个 skill”，不重复原生 Plan 模式的编辑限制。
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
        `${planDir} 下的 plan：新建用 plan-add，修改用 plan-edit，拆分/合并/收尾用 plan-tidy，查看/选择/删除用 plan-manage。`,
    ].join('\n');
    if (current.includes(hint)) return false;
    agent.instructions = {
        ...agent.instructions,
        selected: `${current.trimEnd()}\n\n${hint}`,
    };
    return true;
}
