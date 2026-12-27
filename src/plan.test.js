import {mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';

import {appendPlanGuidance, formatPlanList, planDirectory} from './plan.js';

const dirs = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, {recursive: true, force: true});
});

function tempDir() {
    const dir = mkdtempSync(path.join(tmpdir(), 'plan-list-'));
    dirs.push(dir);
    return dir;
}

describe('formatPlanList', () => {
    it('lists markdown files as a table sorted by mtime, with links, titles, lines and size', () => {
        const dir = tempDir();
        const older = path.join(dir, 'older.md');
        const newer = path.join(dir, 'newer.md');
        writeFileSync(older, '# Older | Plan\nbody\n');
        writeFileSync(newer, '# Newer Plan\nline 1\nline 2\n');
        writeFileSync(path.join(dir, 'ignore.txt'), 'nope');
        const t1 = new Date('2026-12-20T10:00:00Z');
        const t2 = new Date('2026-12-27T11:42:00Z');
        utimesSync(older, t1, t1);
        utimesSync(newer, t2, t2);

        const table = formatPlanList(dir);
        const lines = table.split('\n');
        expect(lines[0]).toBe('| Plan 文件 | 标题 | 修改时间 | 行数 | 大小 |');
        expect(lines[1]).toBe('| --- | --- | --- | --- | --- |');
        expect(lines).toHaveLength(4);
        // Newer first; the title pipe is escaped so it cannot break the table.
        expect(lines[2]).toContain('[newer.md](file://');
        expect(lines[2]).toContain('Newer Plan');
        expect(lines[2]).toMatch(/\| 3 \| \d+ KB \|$/);
        expect(lines[3]).toContain('[older.md](file://');
        expect(lines[3]).toContain('Older \\| Plan');
        expect(lines[3]).toMatch(/\| 2 \| \d+ KB \|$/);
    });

    it('returns a plain message for missing or empty directories', () => {
        const dir = tempDir();
        expect(formatPlanList(path.join(dir, 'missing'))).toContain('没有找到 plan 目录');
        expect(formatPlanList(dir)).toContain('没有 plan 文件');
        // A file passed as the directory is a different error than "missing".
        const file = path.join(dir, 'not-a-dir');
        writeFileSync(file, '');
        expect(formatPlanList(file)).toContain('无法读取 plan 目录');
    });

    it('counts a one-line file without trailing newline as one line and skips unreadable entries', () => {
        const dir = tempDir();
        writeFileSync(path.join(dir, 'short.md'), '# Short');
        mkdirSync(path.join(dir, 'folder.md'));

        const table = formatPlanList(dir);
        expect(table).toContain('[short.md]');
        expect(table).toMatch(/\| \[short\.md\]\([^)]+\) \| Short \| .* \| 1 \|/);
        expect(table).not.toContain('folder.md');
    });
});

describe('appendPlanGuidance', () => {
    it('appends the plan skills hint to selected instructions once and leaves unselected alone', () => {
        const planDir = planDirectory();
        const agent = {instructions: {selected: 'You are in Plan mode.', unselected: 'left it'}};

        expect(appendPlanGuidance(agent, planDir)).toBe(true);
        expect(agent.instructions.selected.startsWith('You are in Plan mode.')).toBe(true);
        expect(agent.instructions.selected).toContain(planDir);
        expect(agent.instructions.unselected).toBe('left it');

        expect(appendPlanGuidance(agent, planDir)).toBe(false);
        expect(appendPlanGuidance(agent, planDir)).toBe(false);
    });

    it('does nothing when the agent has no selected instructions', () => {
        expect(appendPlanGuidance({}, planDirectory())).toBe(false);
        expect(appendPlanGuidance({instructions: {}}, planDirectory())).toBe(false);
    });
});
