// `/remote-config-sync` 的纯函数测试：只更新连接字段、保留 deployment / exclude 等已有字段。

import {mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterAll, describe, expect, it} from 'vitest';

import {HostsConfigError, mergeIdeDeployments, remoteConfigPath, syncRemoteConfig, toHostEntry, toProjectRelativePath} from './persist.js';

const workDir = mkdtempSync(join(tmpdir(), 'sync-config-'));
afterAll(() => rmSync(workDir, {recursive: true, force: true}));

const project = () => mkdtempSync(join(workDir, 'project-'));

const server = (name, overrides = {}) => ({
    name,
    host: '10.0.0.1',
    port: 22,
    username: 'u',
    authType: 'PASSWORD',
    password: 'p',
    deployments: [],
    source: 'ide',
    ...overrides,
});

describe('toHostEntry', () => {
    it('只写连接字段，保留已有的 deployment / exclude 等字段', () => {
        const previous = {
            alias: '自定义名',
            deployments: [{name: 'app', localPath: 'references/app', deployPath: '/srv/app', exclude: ['target']}],
            customField: {keep: true},
        };
        const entry = toHostEntry(server('a'), previous);

        expect(entry.alias).toBe('自定义名');
        expect(entry.host).toBe('10.0.0.1');
        expect(entry.password).toBe('p');
        expect(entry.deployments).toEqual(previous.deployments);
        expect(entry.customField).toEqual(previous.customField);
    });

    it('同一种认证方式下 IDE 没给密码时保留原密码', () => {
        const entry = toHostEntry(
            server('a', {authType: 'PASSWORD', password: undefined}),
            {authType: 'PASSWORD', password: 'old'},
        );
        expect(entry.authType).toBe('PASSWORD');
        expect(entry.password).toBe('old');
    });

    it('换认证方式时清掉上一种方式的凭据字段', () => {
        const previous = {password: 'old'};
        const entry = toHostEntry(
            server('b', {authType: 'KEY_PAIR', password: undefined, privateKeyPath: '/k'}),
            previous,
        );

        expect(entry).not.toHaveProperty('password');
        expect(entry.privateKeyPath).toBe('/k');
    });
});

describe('syncRemoteConfig', () => {
    it('项目里没有文件时新建，只写连接信息', () => {
        const projectPath = project();
        const result = syncRemoteConfig({projectPath, servers: [server('a')]});

        expect(result.added).toBe(1);
        expect(result.updated).toBe(0);
        expect(result.kept).toBe(0);
        expect(result.deploymentCount).toBe(0);

        const json = JSON.parse(readFileSync(remoteConfigPath(projectPath), 'utf8'));
        expect(json.hosts.a.alias).toBe('a');
        expect(json.hosts.a.password).toBe('p');
        // deployment 由用户维护，IDE 不提供，这里不能凭空造一条。
        expect(json.hosts.a.deployments).toBeUndefined();
    });

    it('同名覆盖连接字段、项目独有的 server 与 deployment 原样保留', () => {
        const projectPath = project();
        const file = remoteConfigPath(projectPath);
        mkdirSync(join(projectPath, '.opencode', 'remote-shell'), {recursive: true});
        writeFileSync(file, JSON.stringify({
            hosts: {
                a: {
                    host: 'old-host',
                    username: 'old-user',
                    deployments: [{name: 'app', localPath: 'references/app', deployPath: '/r'}],
                },
                manual: {host: 'manual-host', username: 'u'},
            },
        }));

        const result = syncRemoteConfig({projectPath, servers: [server('a', {host: 'new-host'})]});

        expect(result.added).toBe(0);
        expect(result.updated).toBe(1);
        expect(result.kept).toBe(1);
        expect(result.total).toBe(2);
        expect(result.deploymentCount).toBe(1);
        expect(result.syncTargets).toEqual([
            {
                server: 'a',
                deployments: [{name: 'app', localPath: 'references/app', deployPath: '/r', exclude: []}],
            },
        ]);

        const json = JSON.parse(readFileSync(file, 'utf8'));
        expect(json.hosts.a.host).toBe('new-host');
        expect(json.hosts.a.password).toBe('p');
        expect(json.hosts.a.deployments).toEqual([{name: 'app', localPath: 'references/app', deployPath: '/r'}]);
        expect(json.hosts.manual.host).toBe('manual-host');
    });

    it('项目级绝对 localPath 记进 invalid，其余 deployment 照常推', () => {
        const projectPath = project();
        const file = remoteConfigPath(projectPath);
        mkdirSync(join(projectPath, '.opencode', 'remote-shell'), {recursive: true});
        writeFileSync(file, JSON.stringify({
            hosts: {
                a: {
                    host: 'h',
                    username: 'u',
                    deployments: [
                        {name: 'good', localPath: 'apps/good', deployPath: '/srv/good'},
                        {name: 'bad', localPath: '/Users/me/apps/bad', deployPath: '/srv/bad'},
                    ],
                },
            },
        }));

        const result = syncRemoteConfig({projectPath, servers: [server('a')]});

        expect(result.invalid).toEqual([{
            server: 'a',
            deployment: 'bad',
            localPath: '/Users/me/apps/bad',
            message: expect.stringContaining('必须是相对项目根目录'),
        }]);
        // 一条写错不能拖垮整份配置：合规的那条仍在推送清单里。
        expect(result.syncTargets).toEqual([{
            server: 'a',
            deployments: [{name: 'good', localPath: 'apps/good', deployPath: '/srv/good', exclude: []}],
        }]);
    });

    it('前导空格不能绕过项目级的绝对路径校验', () => {
        const projectPath = project();
        const file = remoteConfigPath(projectPath);
        mkdirSync(join(projectPath, '.opencode', 'remote-shell'), {recursive: true});
        writeFileSync(file, JSON.stringify({
            hosts: {
                a: {
                    host: 'h',
                    username: 'u',
                    deployments: [{name: 'spaced', localPath: ' /abs/app', deployPath: '/srv/app'}],
                },
            },
        }));

        const result = syncRemoteConfig({projectPath, servers: [server('a')]});

        expect(result.invalid).toEqual([{
            server: 'a',
            deployment: 'spaced',
            localPath: '/abs/app',
            message: expect.stringContaining('必须是相对项目根目录'),
        }]);
        expect(result.syncTargets).toEqual([]);
    });

    it('旧文件坏掉时报错，不覆盖原文件，也不另存备份', () => {
        const projectPath = project();
        const file = remoteConfigPath(projectPath);
        const dir = join(projectPath, '.opencode', 'remote-shell');
        mkdirSync(dir, {recursive: true});
        writeFileSync(file, '{not json');

        expect(() => syncRemoteConfig({projectPath, servers: [server('a')]})).toThrow(/不是合法 JSON/);
        expect(readFileSync(file, 'utf8')).toBe('{not json');
        expect(readdirSync(dir)).toEqual(['hosts.json']);
    });

    it('内容没变时不重写（mtime 不变）', () => {
        const projectPath = project();
        const servers = [server('a')];
        syncRemoteConfig({projectPath, servers});
        const before = statSync(remoteConfigPath(projectPath)).mtimeMs;

        const result = syncRemoteConfig({projectPath, servers});

        expect(result.changed).toBe(false);
        expect(statSync(remoteConfigPath(projectPath)).mtimeMs).toBe(before);
    });

    it('server 级 exclude 会合并进推给 IDE 的 deployment', () => {
        const projectPath = project();
        mkdirSync(join(projectPath, '.opencode', 'remote-shell'), {recursive: true});
        writeFileSync(remoteConfigPath(projectPath), JSON.stringify({
            hosts: {
                a: {
                    host: 'h',
                    username: 'u',
                    exclude: ['node_modules'],
                    deployments: [{name: 'app', localPath: 'apps/app', deployPath: '/srv/app', exclude: ['target']}],
                },
            },
        }));

        const result = syncRemoteConfig({projectPath, servers: []});

        expect(result.syncTargets[0].deployments[0].exclude).toEqual(['node_modules', 'target']);
    });

    it('通配符 exclude 记进 invalid，不推给 IDE', () => {
        const projectPath = project();
        mkdirSync(join(projectPath, '.opencode', 'remote-shell'), {recursive: true});
        writeFileSync(remoteConfigPath(projectPath), JSON.stringify({
            hosts: {
                a: {
                    host: 'h',
                    username: 'u',
                    deployments: [{name: 'app', localPath: 'apps/app', deployPath: '/srv/app', exclude: ['logs/*.log']}],
                },
            },
        }));

        const result = syncRemoteConfig({projectPath, servers: []});

        expect(result.syncTargets).toEqual([]);
        expect(result.invalid).toHaveLength(1);
        expect(result.invalid[0].deployment).toBe('app');
        expect(result.invalid[0].message).toContain('不支持通配符');
    });
});


describe('hosts.json 是目录', () => {
    it('syncRemoteConfig 给出明确错误而不是 EISDIR', () => {
        const p = project();
        mkdirSync(remoteConfigPath(p), {recursive: true});
        expect(() => syncRemoteConfig({projectPath: p, servers: []})).toThrow(HostsConfigError);
        expect(() => syncRemoteConfig({projectPath: p, servers: []})).toThrow('是一个目录');
    });
});


describe('hosts.json 键顺序', () => {
    it('写回后连接字段在前、deployments 在最后，且不丢未知字段', () => {
        const dir = project();
        const file = remoteConfigPath(dir);
        mkdirSync(join(dir, '.opencode', 'remote-shell'), {recursive: true});
        writeFileSync(file, JSON.stringify({hosts: {
            mbp: {
                deployments: [{name: 'd', localPath: 'a', deployPath: '/srv/d', exclude: []}],
                password: 'p',
                username: 'u',
                port: 22,
                host: '1.1.1.1',
                alias: 'mbp',
                authType: 'PASSWORD',
                custom: 'keep',
            },
        }}, null, 2) + '\n');
        syncRemoteConfig({projectPath: dir, servers: [{
            name: 'mbp', host: '1.1.1.1', port: 22, username: 'u', authType: 'PASSWORD', password: 'p',
        }]});
        const keys = Object.keys(JSON.parse(readFileSync(file, 'utf8')).hosts.mbp);
        expect(keys).toEqual([
            'alias', 'host', 'port', 'username', 'authType', 'password', 'custom', 'deployments',
        ]);
    });
});


describe('privateKeyPath 写回', () => {
    it('IDE 的绝对 key 与 hosts 相对 key 指向同一文件时保留相对写法', () => {
        const dir = project();
        const file = remoteConfigPath(dir);
        mkdirSync(join(dir, '.opencode', 'remote-shell'), {recursive: true});
        mkdirSync(join(dir, 'keys'), {recursive: true});
        writeFileSync(join(dir, 'keys', 'id'), 'KEY');
        writeFileSync(file, JSON.stringify({hosts: {
            w: {
                host: '1.1.1.1', port: 22, username: 'u', authType: 'KEY_PAIR',
                privateKeyPath: 'keys/id',
            },
        }}, null, 2) + '\n');
        syncRemoteConfig({
            projectPath: dir,
            servers: [{
                name: 'w', host: '1.1.1.1', port: 22, username: 'u',
                authType: 'KEY_PAIR', privateKeyPath: join(dir, 'keys', 'id'),
            }],
        });
        expect(JSON.parse(readFileSync(file, 'utf8')).hosts.w.privateKeyPath).toBe('keys/id');
    });
});


describe('toProjectRelativePath', () => {
    const project = '/work/proj';
    it('项目内绝对路径转相对，仓库用 /', () => {
        expect(toProjectRelativePath(project, '/work/proj/keys/id')).toBe('keys/id');
        expect(toProjectRelativePath(project, '/work/proj/.opencode/remote-shell/privatekey/id')).toBe(
            '.opencode/remote-shell/privatekey/id',
        );
    });
    it('项目外绝对路径保持绝对，相对路径原样', () => {
        expect(toProjectRelativePath(project, '/home/me/.ssh/id')).toBe('/home/me/.ssh/id');
        expect(toProjectRelativePath(project, 'keys/id')).toBe('keys/id');
        expect(toProjectRelativePath(project, '../outside')).toBe('../outside');
    });
    it('IDEA 的 $PROJECT_DIR$ 宏按项目根展开', () => {
        expect(toProjectRelativePath(project, '$PROJECT_DIR$/keys/id')).toBe('keys/id');
        expect(toProjectRelativePath(project, '$PROJECT_DIR$/.opencode/remote-shell/privatekey/id')).toBe(
            '.opencode/remote-shell/privatekey/id',
        );
    });
});


describe('IDE-only deployment', () => {
    it('不会自动写回 hosts.json，只报告 orphaned', () => {
        const dir = project();
        const file = remoteConfigPath(dir);
        mkdirSync(join(dir, '.opencode', 'remote-shell'), {recursive: true});
        const before = JSON.stringify({hosts: {
            mbp: {host: '1.1.1.1', port: 22, username: 'u', password: 'p', deployments: [
                {name: 'kept', localPath: 'src', deployPath: '/srv/kept', exclude: []},
            ]},
        }}, null, 2) + '\n';
        writeFileSync(file, before);
        const result = mergeIdeDeployments({
            projectPath: dir,
            deployments: [
                {name: 'kept', server: 'mbp', localPath: 'src', deployPath: '/srv/kept', exclude: []},
                {name: 'ide-only', server: 'mbp', localPath: 'src', deployPath: '/srv/ide', exclude: []},
            ],
        });
        expect(result.skipped).toEqual(['kept']);
        expect(result.orphaned).toEqual(['ide-only']);
        expect(readFileSync(file, 'utf8')).toBe(before);
    });
});
