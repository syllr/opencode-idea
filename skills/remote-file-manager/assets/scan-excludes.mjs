#!/usr/bin/env node
/**
 * 扫描 localPath 下所有指定名字的目录，输出相对 localPath 的路径（每行一条）。
 *
 * 为什么需要：IDE 的 Excluded Paths 只按**字面路径前缀**匹配，不递归、不认 glob。
 * `exclude: ["node_modules"]` 只等于 `<localPath>/node_modules`；子目录里的
 * `apps/client-web/node_modules` 必须单独写一条。这个脚本负责把嵌套目录找全。
 *
 * 用法：
 *   node scan-excludes.mjs <localPath> <dirName> [<dirName> ...]
 *
 * 例：
 *   node scan-excludes.mjs apps node_modules
 *   → node_modules
 *     client-web/node_modules
 *     client-web/bundle/node_modules
 *
 * 输出直接放进 hosts.json 的 `exclude`。命中一个目录后不再向下遍历；
 * 不跟随符号链接，权限错误跳过，`.git` / `.svn` / `.hg` 不深入。
 */

import { readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const [rootArg, ...names] = process.argv.slice(2);
if (!rootArg || names.length === 0) {
    console.error('usage: node scan-excludes.mjs <localPath> <dirName> [<dirName> ...]');
    process.exit(2);
}

const root = resolve(rootArg);
if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    console.error(`not a directory: ${root}`);
    process.exit(2);
}

const wanted = new Set(names);
const alwaysPrune = new Set(['.git', '.svn', '.hg']);
const found = [];

function walk(dir) {
    let entries;
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    } catch {
        return;
    }
    for (const entry of entries) {
        if (!entry.isDirectory()) continue; // 不跟符号链接，也不把同名文件当目录
        const full = join(dir, entry.name);
        if (wanted.has(entry.name)) {
            found.push(relative(root, full).split(sep).join('/'));
            continue;
        }
        if (alwaysPrune.has(entry.name)) continue;
        walk(full);
    }
}

walk(root);
found.sort();
if (found.length > 0) process.stdout.write(`${found.join('\n')}\n`);
