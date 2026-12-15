import { describe, expect, it } from 'vitest';
import { deriveConnection, healthFromProbe, nextProbeFailure } from './ide-connection.js';

const same = (a, b) => a === b;

describe('deriveConnection', () => {
  const applied = { port: 100, projectPath: '/p', generation: 0, ready: true };
  const health = { state: 'ok', port: 100, projectPath: '/p', generation: 0 };

  it('reports connected only when the OpenCode status, applied binding and health generation agree', () => {
    expect(deriveConnection({
      configured: true,
      applied,
      health,
      mcpStatus: 'connected',
      hasTools: true,
      sameProjectPath: same,
    })).toMatchObject({ connected: true, stale: false });
  });

  it('treats a connected OpenCode status as stale after the IDE MCP server was restarted', () => {
    // 线上回归：OpenCode 的 status 仍是 connected、旧工具也还在，但插件直连侧已经因为
    // IDE 重启重建过 session（generation +1），旧绑定必须重建。
    expect(deriveConnection({
      configured: true,
      applied,
      health: {...health, generation: 1},
      mcpStatus: 'connected',
      hasTools: true,
      sameProjectPath: same,
    })).toMatchObject({ connected: false, stale: true });
  });

  it('marks a registration stale when OpenCode reports it failed or its tools vanished', () => {
    expect(deriveConnection({
      configured: true,
      applied,
      health,
      mcpStatus: 'failed',
      hasTools: true,
      sameProjectPath: same,
    })).toMatchObject({ connected: false, stale: true });
    expect(deriveConnection({
      configured: true,
      applied,
      health,
      mcpStatus: 'none',
      hasTools: false,
      sameProjectPath: same,
    })).toMatchObject({ connected: false, stale: true });
  });

  it('does not call a fresh or unconfigured project stale', () => {
    expect(deriveConnection({
      configured: true,
      applied: null,
      health: undefined,
      mcpStatus: 'none',
      hasTools: false,
      sameProjectPath: same,
    })).toMatchObject({ connected: false, stale: false });
    expect(deriveConnection({
      configured: false,
      applied: null,
      health: undefined,
      mcpStatus: 'failed',
      hasTools: false,
      sameProjectPath: same,
    })).toMatchObject({ connected: false, stale: false });
  });
});

describe('healthFromProbe / nextProbeFailure', () => {
  it('only keeps a generation for an ok probe', () => {
    expect(healthFromProbe({ state: 'ok', port: 1, projectPath: '/p' }, { projectPath: '/p', generation: 3 }))
      .toMatchObject({ state: 'ok', port: 1, generation: 3 });
    expect(healthFromProbe({ state: 'down', port: 1 }, { projectPath: '/p', generation: 3 }))
      .toMatchObject({ state: 'down', generation: undefined });
  });

  it('backs off by failure count using the shared retry delay', () => {
    const first = nextProbeFailure(undefined, 'down', { now: 1000, retryDelay: (n) => [1000, 2000, 4000][n] ?? 4000 });
    expect(first).toMatchObject({ count: 1, state: 'down', wait: 1000, nextAt: 2000 });
    const second = nextProbeFailure(first, 'down', { now: 2500, retryDelay: (n) => [1000, 2000, 4000][n] ?? 4000 });
    expect(second).toMatchObject({ count: 2, wait: 2000, nextAt: 4500 });
  });
});
