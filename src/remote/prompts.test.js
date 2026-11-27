// 三条提示词命令的正文测试：用户的要求原样带进去；IDE 工具名必须是模型真的能调到的那个。

import {describe, expect, it} from 'vitest';

import {
    DOCKER_DEPLOY_DISPLAY,
    dockerDeployPrompt,
    remoteFilesPrompt,
    remoteShellPrompt,
} from './prompts.js';

describe('提示词命令', () => {
    it('原样带上用户的要求', () => {
        expect(remoteShellPrompt('mbp 看下磁盘')).toContain('用户本次的要求：mbp 看下磁盘');
        expect(dockerDeployPrompt('aidata-api 上线')).toContain('用户本次的要求：aidata-api 上线');
        expect(remoteFilesPrompt('mcp-test-project download')).toContain('用户本次的要求：mcp-test-project download');
    });

    it('没带参数时不注入用户要求', () => {
        expect(remoteShellPrompt('')).not.toContain('用户本次的要求：');
        expect(dockerDeployPrompt('   ')).not.toContain('用户本次的要求：');
        expect(remoteFilesPrompt('')).not.toContain('用户本次的要求：');
    });
});

describe('/docker-deploy 的 Code Mode 工具路径', () => {
    it('点名的 IDE 工具都走 tools.ide.<name>', () => {
        const text = [
            dockerDeployPrompt('aidata-api 上线'),
            dockerDeployPrompt(''),
            DOCKER_DEPLOY_DISPLAY,
        ].join('\n');

        // Code Mode 下没有 `ide_<tool>` 这种扁平工具：出现就是在推荐一个调不到的名字。
        expect(text).not.toMatch(/\bide_/);
        for (const name of ['run_docker', 'list_run_configurations', 'inspect_run_configuration']) {
            expect(text).toContain(`tools.ide.${name}`);
        }
    });
});
