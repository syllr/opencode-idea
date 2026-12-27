// SSH 层的纯函数测试：命令包装、引用、错误翻译。真连接只能手工验证。

import {EventEmitter} from 'node:events';

import {afterEach, describe, expect, it, vi} from 'vitest';

import {
    POOL_IDLE_MS,
    TerminalText,
    acquireConnection,
    closePooledConnections,
    createRemoteRun,
    describeSshError,
    encodeExecCommand,
    expandTilde,
    powershellQuote,
    shellQuote,
    withWorkingDirectory,
} from './ssh.js';

describe('acquireConnection', () => {
    afterEach(() => {
        closePooledConnections();
        vi.useRealTimers();
    });

    const server = {username: 'root', host: 'example', port: 22};
    const fakeConn = () => {
        const conn = new EventEmitter();
        conn.end = vi.fn();
        return conn;
    };

    it('同一个 server 空闲窗口内复用同一条连接', async () => {
        const conn = fakeConn();
        const connectImpl = vi.fn(async () => conn);
        const first = await acquireConnection(server, connectImpl);
        const second = await acquireConnection(server, connectImpl);
        expect(connectImpl).toHaveBeenCalledTimes(1);
        expect(first.conn).toBe(conn);
        expect(second.conn).toBe(conn);
        first.release();
        second.release();
    });

    it('最后一个引用释放后经过空闲窗口才关闭', async () => {
        vi.useFakeTimers();
        const conn = fakeConn();
        const lease = await acquireConnection(server, async () => conn);
        lease.release();
        expect(conn.end).not.toHaveBeenCalled();
        vi.advanceTimersByTime(POOL_IDLE_MS);
        expect(conn.end).toHaveBeenCalledTimes(1);
    });

    it('同一个 server 的并发 acquire 只建立一条连接', async () => {
        let resolveConnect;
        const conn = fakeConn();
        const connectImpl = vi.fn(() => new Promise((resolve) => {
            resolveConnect = () => resolve(conn);
        }));
        const first = acquireConnection(server, connectImpl);
        const second = acquireConnection(server, connectImpl);
        resolveConnect();
        const [a, b] = await Promise.all([first, second]);

        expect(connectImpl).toHaveBeenCalledTimes(1);
        expect(a.conn).toBe(conn);
        expect(b.conn).toBe(conn);
        a.release();
        b.release();
    });

    it('连接自己关闭后不再复用，下一次重新建连', async () => {
        const firstConn = fakeConn();
        const secondConn = fakeConn();
        const connectImpl = vi.fn()
            .mockResolvedValueOnce(firstConn)
            .mockResolvedValueOnce(secondConn);
        const first = await acquireConnection(server, connectImpl);
        first.release();
        firstConn.emit('close');
        const second = await acquireConnection(server, connectImpl);
        expect(connectImpl).toHaveBeenCalledTimes(2);
        expect(second.conn).toBe(secondConn);
        second.release();
    });
});

describe('shellQuote', () => {
    it('包住单引号并在内部转义', () => {
        expect(shellQuote('/data/app')).toBe("'/data/app'");
        expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    });
});

describe('powershellQuote', () => {
    it('单引号翻倍转义', () => {
        expect(powershellQuote("C:\\it's")).toBe("'C:\\it''s'");
    });
});

describe('withWorkingDirectory', () => {
    it('没传目录时原样返回', () => {
        expect(withWorkingDirectory('ls', undefined)).toBe('ls');
        expect(withWorkingDirectory('ls', '   ')).toBe('ls');
    });

    it('绝对路径直接 cd', () => {
        expect(withWorkingDirectory('ls', '/data/app')).toBe("cd '/data/app' && ls");
    });

    it('~ 展开成远程 $HOME，而不是字面量 ~', () => {
        expect(withWorkingDirectory('ls', '~')).toBe('cd "$HOME" && ls');
        expect(withWorkingDirectory('ls', '~/app')).toBe('cd "$HOME"/\'app\' && ls');
    });

    it('powershell 用 Set-Location + 分号', () => {
        expect(withWorkingDirectory('ls', 'C:\\data', 'powershell'))
            .toBe("Set-Location -LiteralPath 'C:\\data' -ErrorAction Stop; ls");
        expect(withWorkingDirectory('ls', '~', 'powershell'))
            .toBe('Set-Location -LiteralPath $HOME -ErrorAction Stop; ls');
        expect(withWorkingDirectory('ls', '~/app', 'powershell'))
            .toBe("Set-Location -LiteralPath (Join-Path $HOME 'app') -ErrorAction Stop; ls");
    });
});

describe('encodeExecCommand', () => {
    it('posix 用 sh 解码', () => {
        const text = encodeExecCommand('echo hi');
        expect(text).toContain(`printf '%s' '${Buffer.from('echo hi', 'utf8').toString('base64')}' | base64 -d | sh`);
    });

    it('powershell 固定输出编码、按脚本执行并透传退出码', () => {
        const text = encodeExecCommand('echo hi', 'powershell');
        expect(text).toContain('[Console]::OutputEncoding=[Text.Encoding]::UTF8');
        expect(text).toContain('[Convert]::FromBase64String(');
        expect(text).toContain('Invoke-Expression');
        expect(text).toContain('$__err0=$Error.Count');
        expect(text).toContain('if ($Error.Count -gt $__err0) { exit 1 }');
        expect(text).not.toContain('| sh');
    });
});

describe('expandTilde', () => {
    it('只展开开头的 ~', () => {
        expect(expandTilde('/a/~/b')).toBe('/a/~/b');
    });
});

describe('describeSshError', () => {
    const target = {name: 'mbp', host: '10.0.0.1', port: 22, username: 'root', source: 'ide'};

    it('认证失败给出可执行的下一步', () => {
        expect(describeSshError(new Error('All configured authentication methods failed'), target))
            .toContain('认证失败');
    });

    it('连接拒绝 / 超时各有自己的文案', () => {
        expect(describeSshError(new Error('connect ECONNREFUSED'), target)).toContain('连接被拒绝');
        expect(describeSshError(new Error('Timed out while waiting for handshake'), target)).toContain('连接超时');
    });
});


describe('TerminalText', () => {
    it('多字节字符被切在 chunk 边界时不会变成乱码', () => {
        const text = new TerminalText();
        const bytes = Buffer.from('构建完成 ✅ 中文 🚀 done\n', 'utf8');
        let out = '';
        for (let i = 0; i < bytes.length; i += 3) out += text.write(bytes.subarray(i, i + 3));
        out += text.end();
        expect(out).toBe('构建完成 ✅ 中文 🚀 done\n');
    });

    it('剥离 ANSI 颜色，跨 chunk 的半截序列不会漏进正文', () => {
        const text = new TerminalText();
        let out = text.write(Buffer.from('\x1b[32mOK\x1b[0m', 'utf8'));
        // 序列被切成两半：前半截必须先挂起，不能当正文吐出去
        out += text.write(Buffer.from('\x1b[3', 'utf8'));
        out += text.write(Buffer.from('1mOK\x1b[0m done\n', 'utf8'));
        out += text.end();
        expect(out).toBe('OKOK done\n');
    });

    it('\\r 覆盖当前行，只保留最后状态', () => {
        const text = new TerminalText();
        expect(text.write(Buffer.from('10%\r50%\r99%', 'utf8'))).toBe('');
        expect(text.flushLine()).toBe('99%');
        expect(text.write(Buffer.from('\n', 'utf8'))).toBe('\n');
    });

    it('CRLF 换行不会被 \\r 当成覆盖而清空整行', () => {
        const text = new TerminalText();
        expect(text.write(Buffer.from('HELLO\r\nWORLD\r\n', 'utf8'))).toBe('HELLO\nWORLD\n');
    });

    it('跨 chunk 的 CRLF 也不丢内容', () => {
        const text = new TerminalText();
        let out = text.write(Buffer.from('HELLO\r', 'utf8'));
        out += text.write(Buffer.from('\nWORLD\r\n', 'utf8'));
        expect(out).toBe('HELLO\nWORLD\n');
    });

    it('跨 chunk 的孤立 \\r 仍按行内覆盖处理', () => {
        const text = new TerminalText();
        expect(text.write(Buffer.from('10%\r', 'utf8'))).toBe('');
        expect(text.write(Buffer.from('50%', 'utf8'))).toBe('');
        expect(text.flushLine()).toBe('50%');
    });
});

describe('createRemoteRun', () => {
    function runConn(stream) {
        return {
            exec: (_command, callback) => callback(undefined, stream),
            end: () => {},
        };
    }

    function runStream() {
        const stream = new EventEmitter();
        stream.stderr = new EventEmitter();
        return stream;
    }

    it('take 取走队列并清空，take 会把未换行的那一行一起带走', () => {
        const stream = runStream();
        const run = createRemoteRun(runConn(stream), 'x');
        stream.emit('data', Buffer.from('a\n10%\r99%', 'utf8'));
        expect(run.take()).toBe('a\n99%');
        expect(run.take()).toBe('');
    });

    it('wait 在命令结束时提前返回，超时返回 false 且输出留在队列里', async () => {
        vi.useFakeTimers();
        const stream = runStream();
        const run = createRemoteRun(runConn(stream), 'x');
        stream.emit('data', Buffer.from('working\n', 'utf8'));

        const pending = run.wait(8000);
        await vi.advanceTimersByTimeAsync(8000);
        await expect(pending).resolves.toBe(false);
        expect(run.take()).toBe('working\n');

        const next = run.wait(8000);
        stream.emit('data', Buffer.from('done\n', 'utf8'));
        stream.emit('close');
        await expect(next).resolves.toBe(true);
        expect(run.done).toBe(true);
        expect(run.take()).toBe('done\n');
        vi.useRealTimers();
    });
});


describe('输出清洗', () => {
    it('去掉 NUL 字节', () => {
        const sink = new TerminalText();
        const text = sink.write(Buffer.from('a\0b\n'));
        expect(text).toBe('ab\n');
    });
});
