// 运行 / 配置管理 / workflow 提示词：只测行为契约 —— 用户要求原样带入、工具名必须是 Code Mode 路径。

import {describe, expect, it} from 'vitest';

import {
    dockerManagerPrompt,
    jobManagerPrompt,
    runJobPrompt,
    runServicePrompt,
    serviceManagerPrompt,
    workflowManagerPrompt,
    workflowPrompt,
} from './run-prompts.js';

const PROMPTS = [
    runServicePrompt,
    runJobPrompt,
    serviceManagerPrompt,
    jobManagerPrompt,
    dockerManagerPrompt,
    workflowPrompt,
    workflowManagerPrompt,
];

describe('运行 / 管理 / workflow 提示词', () => {
    it('原样带上用户的要求', () => {
        for (const build of PROMPTS) {
            expect(build('workaide 的 api')).toContain('用户本次的要求：workaide 的 api');
        }
    });

    it('没带参数时要求先问清楚', () => {
        for (const build of PROMPTS) {
            expect(build('   ')).not.toContain('用户本次的要求：');
        }
    });

    it('IDE 工具只以 Code Mode 路径出现', () => {
        const text = PROMPTS.map((build) => build('x')).join('\n');
        // 扁平名在 Code Mode 下调不到。
        expect(text).not.toMatch(/\bide_/);
        for (const name of ['run_service', 'run_job', 'list_run_configurations', 'inspect_run_configuration']) {
            expect(text).toContain(`tools.ide.${name}`);
        }
    });

    it('三类运行命令各自点名正确的工具', () => {
        expect(runServicePrompt('x')).toContain('tools.ide.run_service');
        expect(runJobPrompt('x')).toContain('tools.ide.run_job');
    });
});
