import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';

import {alignFile} from './align-markdown-tables.js';

const dirs = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, {recursive: true, force: true});
});

describe('alignFile', () => {
    it('keeps an escaped pipe inside one cell and aligns the table idempotently', () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'align-tables-'));
        dirs.push(dir);
        const file = path.join(dir, 'table.md');
        const input = [
            '| 列一 | 列二 |',
            '| --- | --- |',
            '| a \\| b | c |',
            '',
        ].join('\n');
        writeFileSync(file, input);

        expect(alignFile(file)).toBe(true);
        const output = readFileSync(file, 'utf8');
        const row = output.split('\n')[2];
        // 仍然是两列：单元格边界是未转义的 `|`，内容里的 `\|` 原样保留。
        expect(row).toContain('a \\| b');
        expect(row.split(/(?<!\\)\|/).filter((part) => part.trim() !== '')).toHaveLength(2);
        expect(alignFile(file)).toBe(false);
    });

    it('treats a pipe after an even number of backslashes as a column separator', () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'align-tables-'));
        dirs.push(dir);
        const file = path.join(dir, 'table.md');
        writeFileSync(file, [
            '| c1 | c2 |',
            '| --- | --- |',
            '|a\\\\|b|',
            '',
        ].join('\n'));

        expect(alignFile(file)).toBe(true);
        const output = readFileSync(file, 'utf8');
        const row = output.split('\n')[2];
        expect(row.split('|').filter((cell) => cell.trim() !== '')).toHaveLength(2);
        expect(row).toContain('a\\\\');
        expect(row).toContain('b');
        expect(alignFile(file)).toBe(false);
    });
});
