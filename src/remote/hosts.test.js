// 三级合并的纯函数测试：合并顺序、来源标记、坏配置容错。

import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterAll, describe, expect, it} from 'vitest';

import {
    assertDeploymentLocalPath,
    assertExcludePatterns,
    collectDeployments,
    deploymentNotFoundText,
    findServer,
    isExcluded,
    normalizeDeployPath,
    resolveLocalPath,
    mergeServers,
    readHostsFile,
    readHostsFileReport,
    serverNotFoundText,
} from './hosts.js';

const workDir = mkdtempSync(join(tmpdir(), 'remote-hosts-'));
afterAll(() => rmSync(workDir, {recursive: true, force: true}));

/** @param {string} name @param {string} host @param {'ide'|'project'|'global'} source */
const server = (name, host, source) => ({name, host, port: 22, username: 'u', source});

describe('mergeServers', () => {
    it('同名时后传的层覆盖先传的（global < project < ide）', () => {
        const merged = mergeServers([
            [server('a', 'global-host', 'global'), server('g', 'g-host', 'global')],
            [server('b', 'project-host', 'project')],
            [server('a', 'ide-host', 'ide')],
        ]);
        expect(merged.map((entry) => `${entry.name}:${entry.host}:${entry.source}`)).toEqual([
            'a:ide-host:ide',
            'b:project-host:project',
            'g:g-host:global',
        ]);
    });

    it('空层不丢其它层', () => {
        expect(mergeServers([[], [server('a', 'h', 'project')], []])).toHaveLength(1);
    });

    it('项目级只补 deployment 时沿用低优先级的连接信息', () => {
        const merged = mergeServers([
            [{name: 'mbp', host: 'h', port: 22, username: 'u', password: 'p', deployments: [], source: 'global'}],
            [{name: 'mbp', deployments: [{name: 'app', localPath: 'app', deployPath: '/r'}], source: 'project'}],
        ]);
        expect(merged).toHaveLength(1);
        expect(merged[0].host).toBe('h');
        expect(merged[0].password).toBe('p');
        expect(merged[0].deployments).toEqual([{name: 'app', localPath: 'app', deployPath: '/r'}]);
        // 来源标最高优先级那层
        expect(merged[0].source).toBe('project');
    });

    it('deployment 级 exclude：高优先级没写时保留，显式写 [] 才清空', () => {
        const base = [{
            name: 'a', host: 'h', port: 22, username: 'u', source: 'global',
            deployments: [{name: 'app', localPath: '/g/app', deployPath: '/r', exclude: ['cache']}],
        }];
        const preserve = mergeServers([base, [{
            name: 'a', source: 'project',
            deployments: [{name: 'app', localPath: 'apps/app', deployPath: '/r2'}],
        }]]);
        expect(preserve[0].deployments[0].exclude).toEqual(['cache']);

        const clear = mergeServers([base, [{
            name: 'a', source: 'project',
            deployments: [{name: 'app', localPath: 'apps/app', deployPath: '/r2', exclude: []}],
        }]]);
        expect(clear[0].deployments[0].exclude).toEqual([]);
    });

    it('高优先级层给了 authType 时以它的凭据为准（KEY_PAIR 能清掉旧的 password）', () => {
        const merged = mergeServers([
            [{name: 'a', host: 'h', username: 'u', password: 'p', source: 'global'}],
            [{name: 'a', authType: 'KEY_PAIR', privateKeyPath: '/k', source: 'ide'}],
        ]);
        expect(merged[0].password).toBeUndefined();
        expect(merged[0].privateKeyPath).toBe('/k');
    });
});

describe('项目级路径规范', () => {
    it('localPath 只允许 /，反斜杠直接报错', () => {
        expect(() => assertDeploymentLocalPath('project', {name: 'app', localPath: '~/app'}))
            .toThrow(/不能用 ~/);
        // 前导空格会先被 trim：校验口径与 IDE 侧（也 trim）一致，不能让空格绕过绝对路径判断。
        expect(() => assertDeploymentLocalPath('project', {name: 'app', localPath: ' /abs/app'}))
            .toThrow(/必须是相对项目根目录/);
        expect(() => assertDeploymentLocalPath('project', {name: 'app', localPath: 'apps\\app'}))
            .toThrow(/必须使用/);
        expect(() => assertDeploymentLocalPath('project', {name: 'app', localPath: 'C:\\work\\app'}))
            .toThrow(/绝对路径/);
    });

    it('deployPath 归一成 / 开头，Windows 盘符自动补前导 /', () => {
        const base = {name: 'app', localPath: 'apps/app'};
        for (const ok of ['/srv/app', '/C:/app', 'C:/app', 'C:\\app']) {
            expect(() => assertDeploymentLocalPath('project', {...base, deployPath: ok})).not.toThrow();
        }
        for (const bad of ['srv/app', 'C:app', '/', '/C:/', '//server/share', '/srv/../etc']) {
            expect(() => assertDeploymentLocalPath('project', {...base, deployPath: bad}))
                .toThrow(/远端绝对路径/);
        }
    });

    it('Windows deployPath 读进来归一成 /C:/...', () => {
        const path = join(workDir, 'win-deploy.json');
        writeFileSync(path, JSON.stringify({
            hosts: {
                win: {
                    host: 'h', username: 'u', password: 'p',
                    deployments: [{name: 'app', localPath: 'apps/app', deployPath: 'C:\\srv\\app'}],
                },
            },
        }));
        const [server] = readHostsFile(path, 'project');
        expect(server.deployments[0].deployPath).toBe('/C:/srv/app');
    });
});

describe('findServer', () => {
    it('按 alias 也能找到（兼容旧 remote-shell 配置）', () => {
        const servers = [{
            name: 'remote-dev',
            alias: '远程开发机',
            host: 'h',
            port: 22,
            username: 'u',
            source: 'global',
        }];
        expect(findServer(servers, '远程开发机')?.name).toBe('remote-dev');
        expect(findServer(servers, 'remote-dev')?.name).toBe('remote-dev');
    });

    it('只做精确匹配，不猜', () => {
        const servers = [server('deploy1', 'h', 'ide')];
        expect(findServer(servers, 'deploy1')?.name).toBe('deploy1');
        expect(findServer(servers, 'dev1')).toBeUndefined();
    });
});

describe('serverNotFoundText', () => {
    it('列出全部候选并标出来源', () => {
        const text = serverNotFoundText(
            [server('deploy1', '10.0.0.5', 'ide'), server('5090', '10.0.0.9', 'global')],
            'dev1',
        );
        expect(text).toContain('没有名为 "dev1" 的服务器');
        expect(text).toContain('- deploy1  10.0.0.5:22  u  [IDE]');
        expect(text).toContain('- 5090  10.0.0.9:22  u  [全局]');
    });
});

describe('readHostsFile', () => {
    it('读 hosts 并标来源', () => {
        const path = join(workDir, 'good.json');
        writeFileSync(path, JSON.stringify({
            hosts: {dev: {host: '10.0.0.1', port: 2222, username: 'root', password: 'p'}},
        }));
        const servers = readHostsFile(path, 'project');
        expect(servers).toEqual([
            {
                name: 'dev',
                host: '10.0.0.1',
                port: 2222,
                username: 'root',
                authType: 'PASSWORD',
                password: 'p',
                deployments: [],
                source: 'project',
            },
        ]);
    });

    it('文件不存在 / JSON 坏 / 缺 host 时返回空数组，不抛', () => {
        const missing = join(workDir, 'missing.json');
        expect(readHostsFile(missing, 'global')).toEqual([]);

        const broken = join(workDir, 'broken.json');
        writeFileSync(broken, '{not json');
        expect(readHostsFile(broken, 'global')).toEqual([]);

        const noHost = join(workDir, 'no-host.json');
        writeFileSync(noHost, JSON.stringify({hosts: {bad: {username: 'u'}}}));
        expect(readHostsFile(noHost, 'global')).toEqual([]);
    });
});

describe('deployments', () => {
    it('从 host 条目里解析路径映射，缺一头的丢掉', () => {
        const path = join(workDir, 'with-deployments.json');
        writeFileSync(path, JSON.stringify({
            hosts: {
                dev: {
                    host: '10.0.0.1',
                    username: 'u',
                    deployments: [
                        {name: 'app', localPath: 'local/app', deployPath: '/srv/app'},
                        {name: 'broken', localPath: '/local/x'},
                    ],
                },
            },
        }));
        expect(readHostsFile(path, 'project')[0].deployments).toEqual([
            {name: 'app', localPath: 'local/app', deployPath: '/srv/app', source: 'project'},
        ]);
    });

    it('collectDeployments 摊平成全局表，并挂上所属 server', () => {
        const servers = [
            {...server('a', 'h1', 'global'), deployments: [{name: 'x', localPath: '/l', deployPath: '/r'}]},
            {...server('b', 'h2', 'ide'), deployments: [{name: 'y', localPath: '/l2', deployPath: '/r2'}]},
        ];
        const deployments = collectDeployments(servers);
        expect(deployments.map((entry) => `${entry.name}:${entry.server.name}`)).toEqual(['x:a', 'y:b']);
    });

    it('找不到 deployment 时列出全部候选', () => {
        const deployments = [{name: 'app', localPath: '/l', deployPath: '/r', server: server('a', 'h', 'ide')}];
        expect(deploymentNotFoundText(deployments, 'api')).toContain('app  /l ↔ a:/r');
    });
});

describe('只补 mapping 的条目', () => {
    it('没有 host / username 但带了 deployments 时保留为补丁', () => {
        const path = join(workDir, 'patch-only.json');
        writeFileSync(path, JSON.stringify({
            hosts: {mbp: {deployments: [{name: 'app', localPath: 'app', deployPath: '/r'}]}},
        }));
        const servers = readHostsFile(path, 'project');
        expect(servers).toHaveLength(1);
        expect(servers[0].host).toBeUndefined();
        expect(servers[0].deployments).toHaveLength(1);
    });
});

describe('exclude', () => {
    it('server 级与 deployment 级取并集', () => {
        const path = join(workDir, 'exclude.json');
        writeFileSync(path, JSON.stringify({
            hosts: {
                mbp: {
                    host: 'h',
                    username: 'u',
                    exclude: ['node_modules'],
                    deployments: [
                        {name: 'app', localPath: 'app', deployPath: '/r', exclude: ['node_modules', 'target']},
                    ],
                },
            },
        }));
        const servers = readHostsFile(path, 'project');
        expect(servers[0].exclude).toEqual(['node_modules']);
        expect(collectDeployments(servers)[0].exclude).toEqual(['node_modules', 'target']);
    });

    it('高优先级层没给 exclude 时保留低优先级的', () => {
        const merged = mergeServers([
            [{name: 'a', host: 'h', username: 'u', deployments: [], exclude: ['cache'], source: 'project'}],
            [{name: 'a', host: 'h2', deployments: [], source: 'ide'}],
        ]);
        expect(merged[0].exclude).toEqual(['cache']);
    });

    it('数字字符串端口也接受，非法端口忽略', () => {
        const file = join(workDir, 'ports.json');
        writeFileSync(file, JSON.stringify({hosts: {
            a: {host: '1.1.1.1', port: '2222', username: 'u', password: 'p'},
            b: {host: '1.1.1.1', port: 0, username: 'u', password: 'p'},
        }}));
        const {servers} = readHostsFileReport(file, 'project');
        expect(servers.find((s) => s.name === 'a').port).toBe(2222);
        expect(servers.find((s) => s.name === 'b').port).toBeUndefined();
    });

    it('hosts 路径是目录时给出明确错误', () => {
        const dir = join(workDir, 'hosts-as-dir');
        mkdirSync(dir, {recursive: true});
        const report = readHostsFileReport(dir, 'project');
        expect(report.error).toContain('是一个目录');
    });

    it('isExcluded 把尾斜杠 / 点斜杠归一后再匹配', () => {
        expect(isExcluded('a/b', ['a/'])).toBe(true);
        expect(isExcluded('a/b', ['./a'])).toBe(true);
        expect(isExcluded('a', ['a/'])).toBe(true);
        expect(isExcluded('a//b', ['a'])).toBe(true);
    });

    it('normalizeDeployPath 去掉 . 段与重复斜杠', () => {
        expect(normalizeDeployPath('/srv//app//')).toBe('/srv/app');
        expect(normalizeDeployPath('/srv/./app')).toBe('/srv/app');
        expect(normalizeDeployPath('/srv/app/.')).toBe('/srv/app');
        expect(normalizeDeployPath('C:\\Temp\\x')).toBe('/C:/Temp/x');
        expect(normalizeDeployPath('//server/share')).toBe('//server/share');
    });

    it('isExcluded 按路径前缀匹配', () => {
        expect(isExcluded('node_modules', ['node_modules'])).toBe(true);
        expect(isExcluded('node_modules/a/b.js', ['node_modules'])).toBe(true);
        expect(isExcluded('node_modules2/a.js', ['node_modules'])).toBe(false);
        expect(isExcluded('logs/app.log', ['logs/app.log'])).toBe(true);
        expect(isExcluded('logs/app.log.1', ['logs/app.log'])).toBe(false);
    });

    it('含通配符的配置报错，而不是静默不生效', () => {
        expect(() => assertExcludePatterns(['logs/*.log'])).toThrow('不支持通配符');
        expect(() => assertExcludePatterns(['logs'])).not.toThrow();
    });

    it('localPath 按来源约束：项目级相对、全局绝对', () => {
        expect(() => assertDeploymentLocalPath('project', {name: 'app', localPath: '/abs/app'}))
            .toThrow('必须是相对项目根目录');
        expect(() => assertDeploymentLocalPath('global', {name: 'app', localPath: 'rel/app'}))
            .toThrow('必须是绝对路径');
        expect(() => assertDeploymentLocalPath('project', {name: 'app', localPath: 'rel/app'})).not.toThrow();
        expect(() => assertDeploymentLocalPath('global', {name: 'app', localPath: '/abs/app'})).not.toThrow();
    });

    it('项目级相对路径按项目根解析', () => {
        expect(resolveLocalPath('/repo', 'references/app')).toBe('/repo/references/app');
        expect(resolveLocalPath('/repo', '/abs/app')).toBe('/abs/app');
    });
});

describe('server 级 dockerCommand', () => {
    it('读 hosts.json 里配置的 docker 命令', () => {
        const path = join(workDir, 'containers.json');
        writeFileSync(path, JSON.stringify({
            hosts: {
                mbp: {
                    host: 'h',
                    username: 'u',
                    dockerCommand: '/opt/homebrew/bin/docker',
                },
            },
        }));

        const server = readHostsFile(path, 'project')[0];
        expect(server.dockerCommand).toBe('/opt/homebrew/bin/docker');
    });
});


describe('privateKeyPath', () => {
    const writeHosts = (value) => {
        const dir = mkdtempSync(join(workDir, 'key-'));
        mkdirSync(join(dir, '.opencode', 'remote-shell'), {recursive: true});
        const file = join(dir, '.opencode', 'remote-shell', 'hosts.json');
        writeFileSync(file, JSON.stringify({hosts: {
            w: {host: '1.1.1.1', username: 'u', authType: 'KEY_PAIR', privateKeyPath: value},
        }}));
        return {dir, servers: readHostsFileReport(file, 'project').servers};
    };

    it('privateKeyPath 支持项目内相对路径（/ 与 \\ 都可）', () => {
        for (const value of ['privatekey/id', 'privatekey\\id']) {
            const {dir, servers} = writeHosts(value);
            expect(servers[0].privateKeyPath).toBe(join(dir, 'privatekey', 'id'));
        }
    });

    it('privateKeyPath 的绝对路径原样保留', () => {
        const abs = join(workDir, 'abs-key');
        const {servers} = writeHosts(abs);
        expect(servers[0].privateKeyPath).toBe(abs);
    });

    it('Windows 盘符路径不会被当成项目相对路径', () => {
        const {servers} = writeHosts('C:/keys/id');
        expect(servers[0].privateKeyPath).toBe('C:/keys/id');
    });
});
