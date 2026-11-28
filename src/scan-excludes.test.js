import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * `skills/remote-file-manager/assets/scan-excludes.mjs` 的行为测试。
 *
 * 只测脚本对目录的判定：嵌套命中、真正跳过文件 / 符号链接、不误伤相似名字。
 * 不测它在 SKILL.md 里怎么被引用。
 */

const script = resolve('skills/remote-file-manager/assets/scan-excludes.mjs');
const roots = [];

function makeTree() {
    const root = mkdtempSync(join(tmpdir(), 'scan-excludes-'));
    roots.push(root);
    const dirs = [
        'node_modules',
        'sub/node_modules',
        'apps/a/node_modules',
        'apps/b/c/node_modules',
        'node_modules_backup',
        'nested-file',
        'link-target',
    ];
    for (const dir of dirs) mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, 'keep.txt'), 'keep\n');
    writeFileSync(join(root, 'nested-file/node_modules'), 'a file, not a directory\n');
    symlinkSync('../node_modules', join(root, 'link-target/node_modules'));
    return root;
}

function scan(root, ...names) {
    return execFileSync(process.execPath, [script, root, ...names], {
        encoding: 'utf8',
        // 预期内的“根目录不存在”只靠退出码断言，不把脚本的 usage 错误混进测试输出。
        stdio: ['ignore', 'pipe', 'ignore'],
    })
        .split('\n')
        .filter(Boolean);
}

afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('scan-excludes.mjs', () => {
    it('找出所有同名目录，输出相对路径并排序', () => {
        expect(scan(makeTree(), 'node_modules')).toEqual([
            'apps/a/node_modules',
            'apps/b/c/node_modules',
            'node_modules',
            'sub/node_modules',
        ]);
    });

    it('同名普通文件按文件处理，不当成目录排除', () => {
        const root = makeTree();
        expect(scan(root, 'node_modules')).not.toContain('nested-file/node_modules');
    });

    it('不跟随符号链接', () => {
        const root = makeTree();
        expect(scan(root, 'node_modules')).not.toContain('link-target/node_modules');
    });

    it('相似名字不误伤', () => {
        const root = makeTree();
        mkdirSync(join(root, 'sub/node_modules.bak'));
        expect(scan(root, 'node_modules')).not.toContain('sub/node_modules.bak');
    });

    it('可以一次扫多个目录名', () => {
        const root = makeTree();
        mkdirSync(join(root, 'logs'));
        mkdirSync(join(root, 'sub/logs'));
        expect(scan(root, 'node_modules', 'logs')).toEqual([
            'apps/a/node_modules',
            'apps/b/c/node_modules',
            'logs',
            'node_modules',
            'sub/logs',
            'sub/node_modules',
        ]);
    });

    it('没有命中时输出为空', () => {
        expect(scan(makeTree(), 'not-there')).toEqual([]);
    });

    it('根目录不存在时报错退出', () => {
        expect(() => scan('/definitely/not/here', 'node_modules')).toThrow();
    });
});
