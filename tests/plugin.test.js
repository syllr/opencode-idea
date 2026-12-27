// Integration tests for the plugin entry.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const openCalls = vi.hoisted(() => []);
// The platform the mocked launcher pretends to run on. Tests that need a
// platform without a launcher set this to e.g. 'win32'; afterEach restores it.
const launcher = vi.hoisted(() => ({ platform: 'darwin', onOpen: null }));
vi.mock('../src/ide-launcher.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    // Only macOS has `open -a`. Everywhere else no app resolves, and the
    // command asks the user to open the IDE by hand.
    autoLaunchSupported: () => launcher.platform === 'darwin',
    ideAppName: () => (launcher.platform === 'darwin' ? actual.ideAppName() : undefined),
    // 本机装了哪些 IDE:测试里固定成"只装了 IDEA",好断言提问文本里那句探测结论。
    openInIde: async (...args) => {
      openCalls.push(args);
      // A real `open -a` makes the IDE open the project, which is what the
      // "wait for THIS project to be served" loop is waiting for — so a test that
      // exercises that path has to simulate the project appearing.
      launcher.onOpen?.(args[0]);
      return true;
    },
  };
});

import plugin, { ideFeedback, ideServersFromResult, needsCommandPathPrelude, projectEnvFromResult, sameProjectPath } from '../src/plugin.js';
import { IDE_PORTS, MARK_VERSION } from '../src/ide-projects.js';
import { appendPlanGuidance, planDirectory } from '../src/plan.js';
import { startFakeIde } from './helpers/fake-ide.js';

/** 端口是硬编码的固定值；测试会把 `IDE_PORTS` 指到假端口，用完必须还原。 */
const REAL_IDE_PORTS = { ...IDE_PORTS };

const projectPath = mkdtempSync(path.join(tmpdir(), 'ojbm-'));

/**
 * 一个已接入的配置（当前格式）。
 *
 * 需要「已接入」前提的测试用它预置 storage；旧格式（布尔 `true` 等）会被读取侧
 * 迁移，另有专门测试覆盖（见 `src/ide-projects.js` 的 `parseMark`）。
 */
function ideConfig() {
  return { version: MARK_VERSION };
}

/**
 * What the IDE's bundled MCP server exposes — the catalog every supported IDE
 * serves. The companion plugin's tools are assumed present and are named by the
 * guidance unconditionally, so tests do not need to extend this for them.
 */
const DEFAULT_IDE_TOOLS = ['ide_read_file'];

afterAll(() => rmSync(projectPath, { recursive: true, force: true }));

let running;
afterEach(async () => {
  openCalls.length = 0;
  launcher.platform = 'darwin';
  launcher.onOpen = null;
  IDE_PORTS.idea = REAL_IDE_PORTS.idea;
  if (running) {
    // Most tests run one fake IDE; multi-project tests run two.
    const servers = Array.isArray(running) ? running : [running];
    for (const server of servers) {
      await new Promise((resolve) => server.close(resolve));
    }
    running = undefined;
  }
});

/**
 * Start a fake IDE whose single project IS the test project, so the serving
 * branch resolves it and skips the redundant `open -a`.
 */
async function startFakeIdeForProject(port) {
  const fake = await startFakeIde(port);
  fake.setProjectOpen(projectPath, true);
  return fake;
}

/** Reserve a free localhost port (closed immediately, reused by the fake IDE). */
function freePort() {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

/** 等一个条件成立（后台动作完成时断言才不会飘）。超时就直接失败。 */
async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** 等一个计数安静下来（后台轮询结束），避免拿"还在涨的数字"去断言。 */
async function waitForStable(read, quietMs = 80, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  let last = read();
  let since = Date.now();
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const now = read();
    if (now !== last) {
      last = now;
      since = Date.now();
    } else if (Date.now() - since >= quietMs) {
      return last;
    }
  }
  return last;
}

/**
 * 一个最小可用的 tool editor（transform / reload 共用）。
 *
 * @param {any} state
 */
function editorFor(state) {
  return (callback) => callback({
    list: () => Object.keys(state.toolDefinitions).map((id) => ({ id })),
    get: (id) => {
      const definition = state.toolDefinitions[id];
      return definition ? { id, ...definition } : undefined;
    },
    add: (definition) => {
      if (definition && typeof definition.name === 'string') {
        state.registeredTools[definition.name] = definition;
      }
    },
    update: (id, update) => {
      const draft = { ...state.toolDefinitions[id] };
      update(draft);
      state.toolDefinitions[id] = draft;
    },
    remove: (id) => {
      state.removedTools.push(id);
    },
  });
}

function fakeCtx(options = {}) {
  const {
    toolsReadyAfter = 1,
    directory = projectPath,
    // 端口在生产代码里按 IDE 硬编码(`IDE_PORTS`),不开放配置;测试把假端口指进去,
    // IDEA 内置 MCP 的端口（唯一支持的 IDE）。
    ports,
    // What the IDE's MCP catalog exposes. Overridable so a test can pin what
    // "the IDE is serving" means without depending on tool names.
    ideaTools = DEFAULT_IDE_TOOLS,
    // 这个 OpenCode 版本是否有 `session.synthetic`（只上屏、不调度模型）。
    syntheticFeedback = false,
    ...ctxOptions
  } = options;
  if (ports) {
    IDE_PORTS.idea = ports[0];
  }
  const state = {
    mcp: 0,
    mcpReload: 0,
    toolReload: 0,
    toolList: 0,
    toolsReadyAfter,
    tools: [],
    sessionHook: undefined,
    sessionHooks: {},
    shellHooks: {},
    toolHook: undefined,
    toolHooks: {},
    toolDefinitions: {},
    commands: new Map(),
    skills: new Map(),
    agents: {
      plan: {
        id: 'plan',
        instructions: {
          selected: 'You are in Plan mode.',
          unselected: 'You are no longer the Plan agent.',
        },
      },
    },
    prompts: [],
    /** `session.synthetic` 收到的通知（不上屏到模型的那条通道）。 */
    synthetics: [],
    storage: new Map(),
    storageGets: 0,
    mcpServers: [],
    mcpConfig: undefined,
    /** 每一次注册里 `set` 过的全部 server（多项目会一次 set 多个）。 */
    mcpConfigs: [],
    mcpDisposed: 0,
    /** 插件自己注册的工具（remote_*）。 */
    registeredTools: {},
    /** `editor.remove` 删掉的工具 id（Code Mode 下隐藏工具走注册表）。 */
    removedTools: [],
    /** 注册过的 tool transform；`reload` 时重放（模拟真实 OpenCode 的行为）。 */
    toolTransforms: [],
  };
  return {
    state,
    ctx: {
      location: { project: { directory } },
      options: { ...ctxOptions },
      tool: {
        list: async () => {
          state.toolList += 1;
          return state.toolList < state.toolsReadyAfter ? [] : state.tools;
        },
        reload: async () => {
          state.toolReload += 1;
          state.tools = ideaTools.map((id) => ({ id }));
          // 真实 OpenCode 会在 reload 时重放所有 transform（Code Mode 下隐藏工具靠它）。
          for (const callback of state.toolTransforms) editorFor(state)(callback);
        },
        transform: async (callback) => {
          state.toolTransforms.push(callback);
          editorFor(state)(callback);
          return { dispose: () => {} };
        },
        hook: async (name, callback) => {
          state.toolHooks[name] = callback;
          // `toolHook` stays the `execute.after` hook for the existing assertions.
          if (name === 'execute.after') state.toolHook = callback;
          return { dispose: () => {} };
        },
      },
      mcp: {
        transform: async (callback) => {
          state.mcp += 1;
          state.mcpConfigs = [];
          // Simulate OpenCode registering the servers and reaching `connected`.
          callback({
            set: (name, config) => {
              state.mcpConfig = { name, config };
              state.mcpConfigs.push({ name, config });
              state.mcpServers = state.mcpConfigs.map((entry) => ({
                name: entry.name,
                status: { status: 'connected' },
              }));
            },
          });
          return {
            dispose: () => {
              state.mcpDisposed += 1;
            },
          };
        },
        reload: async () => {
          state.mcpReload += 1;
        },
        list: async () => ({ data: state.mcpServers }),
      },
      shell: {
        hook: async (name, callback) => {
          state.shellHooks[name] = callback;
          return { dispose: () => {} };
        },
      },
      command: {
        transform: async (callback) => {
          callback({ add: (definition) => state.commands.set(definition.name, definition) });
          return { dispose: () => {} };
        },
      },
      skill: {
        transform: async (callback) => {
          const added = [];
          callback({
            add: (definition) => {
              state.skills.set(definition.id, definition);
              added.push(definition.id);
            },
          });
          return {
            dispose: () => {
              for (const id of added) state.skills.delete(id);
            },
          };
        },
      },
      agent: {
        transform: async (callback) => {
          callback({
            update: (id, update) => {
              const agent = state.agents[id];
              if (agent) update(agent);
            },
          });
          return { dispose: () => {} };
        },
      },
      session: {
        hook: async (name, callback) => {
          state.sessionHooks[name] = callback;
          // `sessionHook` stays the context hook for the existing assertions.
          if (name === 'context') state.sessionHook = callback;
          return { dispose: () => {} };
        },
        prompt: async (input) => {
          state.prompts.push(input);
        },
        // 只有显式要求时才提供 `synthetic`（见 `fakeCtx` 的 `synthetic` 选项）：
        // 默认没有它，走的是"注入 user 消息"那条老路径。
        ...(syntheticFeedback
          ? {
              synthetic: async (input) => {
                state.synthetics.push(input);
              },
            }
          : {}),
      },
      storage: {
        get: async (key) => {
          state.storageGets += 1;
          return state.storage.get(key);
        },
        set: async (key, value) => {
          state.storage.set(key, value);
        },
        remove: async (key) => {
          state.storage.delete(key);
        },
      },
    },
  };
}

describe('projectEnvFromResult', () => {
  it('reads the structured payload first and falls back to the text body', () => {
    expect(projectEnvFromResult({ structuredContent: { PATH: '/a', variables: { GOPATH: '/g' } } })).toEqual({
      PATH: '/a',
      variables: { GOPATH: '/g' },
    });
    expect(
      projectEnvFromResult({
        content: [{ type: 'text', text: JSON.stringify({ PATH: '/b', variables: {} }) }],
      }),
    ).toEqual({ PATH: '/b', variables: {} });
  });

  it('rejects a result that is not an environment', () => {
    expect(projectEnvFromResult(undefined)).toBeUndefined();
    expect(
      projectEnvFromResult({ isError: true, content: [{ type: 'text', text: '{"PATH":"/a"}' }] }),
    ).toBeUndefined();
    // 其它 IDE 工具也会回 JSON；没有 PATH / variables 就不是环境
    expect(projectEnvFromResult({ content: [{ type: 'text', text: '{"modules":[]}' }] })).toBeUndefined();
  });

  it('drops non-string variable values', () => {
    const env = projectEnvFromResult({ structuredContent: { PATH: '/a', variables: { A: 'x', B: 1 } } });
    expect(env.variables).toEqual({ A: 'x' });
  });

  it('carries the IDE project path when present', () => {
    expect(
      projectEnvFromResult({ structuredContent: { projectPath: '/p', PATH: '', variables: {} } }),
    ).toEqual({ PATH: '', variables: {}, projectPath: '/p' });
  });

  it('compares exact project directories, not prefixes', () => {
    expect(sameProjectPath('/a/b', '/a/b/')).toBe(true);
    expect(sameProjectPath('/a/b', '/a')).toBe(false);
    expect(sameProjectPath('/a/b', '/a/b/c')).toBe(false);
  });
});

describe('ideServersFromResult', () => {
  const server = {
    name: 'mbp',
    host: '10.0.0.1',
    port: 2222,
    username: 'u',
    authType: 'PASSWORD',
    password: 'p',
    passphrase: null,
    privateKeyPath: null,
  };

  it('解析 structuredContent 与 text，缺 name/host 的条目丢掉', () => {
    expect(ideServersFromResult({ structuredContent: { servers: [server] } })).toEqual([
      {
        name: 'mbp',
        host: '10.0.0.1',
        port: 2222,
        username: 'u',
        authType: 'PASSWORD',
        password: 'p',
        passphrase: undefined,
        privateKeyPath: undefined,
        deployments: [],
        source: 'ide',
      },
    ]);
    expect(
      ideServersFromResult({ content: [{ type: 'text', text: JSON.stringify({ servers: [server] }) }] }),
    ).toHaveLength(1);
    // IDE 没给 authType 时按凭据推断；凭据写回不能因此删掉密码。
    expect(
      ideServersFromResult({ structuredContent: { servers: [{ name: 'x', host: 'h', password: 'p' }] } })[0].authType,
    ).toBe('PASSWORD');
    expect(ideServersFromResult({ structuredContent: { servers: [{ name: 'x' }] } })).toEqual([]);
  });

  it('错误结果与空载荷返回空数组', () => {
    expect(ideServersFromResult({ isError: true, structuredContent: { servers: [server] } })).toEqual([]);
    expect(ideServersFromResult(undefined)).toEqual([]);
    expect(ideServersFromResult({ content: [{ type: 'text', text: '{}' }] })).toEqual([]);
  });
});

describe('plugin setup', () => {
  it('gives an actionable MCP/Brave Mode notice when the endpoint is unavailable', () => {
    const opened = ideFeedback({ status: 'mcp-unavailable', opened: true });
    const notOpened = ideFeedback({ status: 'mcp-unavailable', opened: false });
    // 只锁"指路要素"(MCP 设置、Brave Mode、重试命令),不锁菜单路径的具体措辞 ——
    // IDE 版本会改菜单位置,那不是这个插件的行为契约。
    expect(opened).toContain('MCP Server');
    expect(opened).toContain('Brave Mode');
    expect(opened).toContain('/open-in-ide');
    expect(notOpened).toContain('开启 MCP 服务');
    expect(notOpened).toContain('Brave Mode');
  });

  it('does not report every probe failure as the same problem', () => {
    // 三种失败要三句话：拉起有没有用、用户该去改什么，完全不同。
    const down = ideFeedback({ status: 'mcp-unavailable', opened: true, state: 'down' });
    const busy = ideFeedback({ status: 'mcp-unavailable', opened: false, state: 'busy' });
    const noProject = ideFeedback({ status: 'mcp-unavailable', state: 'no-project' });
    expect(new Set([down, busy, noProject]).size).toBe(3);
  });

  it('registers the commands and the skills without touching the IDE', async () => {
    const plain = mkdtempSync(path.join(tmpdir(), 'no-idea-'));
    const { ctx, state } = fakeCtx({ directory: plain });
    const cleanup = await plugin.setup(ctx);

    // Manual mode: setup never connects. The command does.
    expect(state.mcp).toBe(0);
    expect(state.commands.has('open-in-ide')).toBe(true);
    expect(state.commands.has('delete-in-ide')).toBe(true);
    expect(state.commands.has('remote-shell')).toBe(true);
    expect(state.commands.has('docker-deploy')).toBe(true);
    expect(state.commands.has('remote-files')).toBe(true);
    expect(state.commands.has('run-service')).toBe(true);
    expect(state.commands.has('run-job')).toBe(true);
    expect(state.commands.has('run-service-manager')).toBe(true);
    expect(state.commands.has('run-job-manager')).toBe(true);
    expect(state.commands.has('run-docker-manager')).toBe(true);
    expect(state.commands.has('workflow')).toBe(true);
    expect(state.commands.has('workflow-manager')).toBe(true);
    expect(state.commands.has('plan-list')).toBe(true);
    expect(state.commands.has('plan-delete')).toBe(true);
    expect(state.commands.has('plan-choose')).toBe(true);
    // The skills are static knowledge and go in as soon as the plugin loads.
    expect([...state.skills.keys()].sort()).toEqual([
      'plan-add',
      'plan-edit',
      'plan-tidy',
      'remote-file-manager',
      'run-config-manager',
      'workflow-manager',
    ]);
    // Plan mode keeps its native instructions and gets guidance appended once.
    expect(state.agents.plan.instructions.selected.startsWith('You are in Plan mode.')).toBe(true);
    expect(state.agents.plan.instructions.selected).not.toBe('You are in Plan mode.');
    expect(appendPlanGuidance(state.agents.plan, planDirectory())).toBe(false);
    expect(state.agents.plan.instructions.unselected).toBe('You are no longer the Plan agent.');

    // Never marked, so no per-request prompt may mention IDEA. Nothing probes,
    // ever: the plugin only reacts to the request it sees.
    const system = [];
    await state.sessionHook({ system, tools: { read: {} } });
    // 远程工具常驻，所以即使 IDE 没接入也有这一条；它不承诺任何 IDE 工具。
    expect(system).toHaveLength(1);
    // IDE 没接入时不该推荐 IDE 工具
    expect(system[0].text).not.toContain('ide_');

    await cleanup();
    rmSync(plain, { recursive: true, force: true });
  });

  it('connects the IDE and loads capabilities when /open-in-ide runs', async () => {
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port], toolsReadyAfter: 3 });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    expect(state.mcp).toBe(1);
    expect(state.mcpReload).toBe(1);
    expect(state.toolReload).toBe(1);
    expect(state.toolList).toBeGreaterThanOrEqual(3);

    // The IDE MCP is a remote Streamable-HTTP server, scoped to this project.
    expect(state.mcpConfig.name).toBe('ide');
    expect(state.mcpConfig.config.type).toBe('remote');
    expect(state.mcpConfig.config.url).toContain(`:${fake.port}/stream`);
    expect(state.mcpConfig.config.headers.IJ_MCP_SERVER_PROJECT_PATH).toBe(projectPath);
    // IDE tools go through Code Mode (`tools.ide.<tool>` inside `execute`).
    expect(state.mcpConfig.config.codemode).toBe(true);
    // 10-minute cap by default, so a wedged server fails in finite time instead
    // of OpenCode's 12h default.
    expect(state.mcpConfig.config.timeout).toEqual({ execution: 600000 });

    // Default feedback is a clearly-labelled notification: the model sees the
    // instruction and only acknowledges; the user sees the clean notice.
    expect(state.prompts).toHaveLength(1);
    const prompt = state.prompts[0];
    expect(prompt.sessionID).toBe('s1');
    expect(prompt.text).toContain('【插件通知】');
    expect(prompt.text).toContain('请只回复"收到"');
    expect(prompt.metadata.displayText).toContain('IDE MCP 已连接');
    expect(Array.isArray(prompt.metadata.comments)).toBe(true);

    await cleanup();
  });

  it('bounds the whole scan when a port is open but never answers', async () => {
    // 拒连是即时的,扫描唯一耗时的形态是"端口开着但不应答"(挂着的服务)。
    // 预算必须钳住**整轮扫描**:没有钳制时,每个候选端口各吃一份 initialize 超时,
    // 20 个端口串起来会到数秒级。
    const sink = createServer((socket) => socket.on('error', () => {}));
    await new Promise((resolve) => sink.listen(0, '127.0.0.1', resolve));
    running = sink;
    const started = Date.now();
    const { ctx, state } = fakeCtx({
      ports: [sink.address().port],
      mcpProbeTimeoutMs: 800,
      mcpStartTimeoutMs: 100,
      toolRefreshTimeoutMs: 100,
    });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    // 扫描(含挂起端口 300ms 保底 ×2)≈0.7s;未钳制的旧形态会是 20 × 300ms = 6s。
    expect(Date.now() - started).toBeLessThan(3000);
    expect(state.mcp).toBe(0);

    await cleanup();
  });

  it('scans forward and connects when the IDE drifted off the start port', async () => {
    // IDEA's MCP port drifts: the start port can be taken and the IDE silently
    // binds the next free one. The plugin must find it by scanning, then keep
    // talking to the port it hit (the registered server URL is the hit port).
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port - 3], toolsReadyAfter: 1 });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    expect(state.mcp).toBe(1);
    expect(state.mcpConfig.config.url).toContain(`:${fake.port}/stream`);
    expect(state.prompts[0].metadata.displayText).toContain('IDE MCP 已连接');

    await cleanup();
  });

  it('opens the project only when the IDE does not already have it', async () => {
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port], toolRefreshTimeoutMs: 100 });
    const cleanup = await plugin.setup(ctx);

    openCalls.length = 0;
    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    // The fake IDE answers `get_project_modules` with a real result, which means
    // the project WAS resolved — so it must NOT be opened again. This is the
    // regression the probe exists for: a redundant `open -a` makes the IDE run a
    // short reopen-then-dispose cycle.
    expect(openCalls).toHaveLength(0);
    expect(state.prompts[0].metadata.displayText).toContain('IDE MCP 已连接');

    await cleanup();
  });

  it('asks the running IDE to open the project when it does not have it', async () => {
    const fake = await startFakeIdeForProject();
    fake.setProjectOpen(false);
    running = fake.server;
    // A real `open -a` ends with the project actually open, which is what the
    // "wait until THIS project is served" loop waits for.
    launcher.onOpen = () => fake.setProjectOpen(projectPath, true);
    const { ctx, state } = fakeCtx({
      ports: [fake.port],
      toolRefreshTimeoutMs: 100,
      // 全量跑时端口附近可能有别的测试实例；预算收紧，避免扫描 20 个端口吃掉 5s。
      mcpProbeTimeoutMs: 1000,
      mcpStartTimeoutMs: 2000,
      probeAttemptTimeoutMs: 500,
      probeRetryBackoffsMs: [10],
    });
    const cleanup = await plugin.setup(ctx);

    openCalls.length = 0;
    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    // The IDE reports "cannot determine the target project", so the command must
    // ask the running instance to open THIS project.
    expect(openCalls).toHaveLength(1);
    expect(openCalls[0][0]).toBe(projectPath);

    await cleanup();
  });

  it('connects but never launches when openInIde is false', async () => {
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port], openInIde: false, toolRefreshTimeoutMs: 100 });
    const cleanup = await plugin.setup(ctx);

    openCalls.length = 0;
    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    // `openInIde: false` still connects to an already-running endpoint, but must
    // never ask the OS to open the project.
    expect(openCalls).toHaveLength(0);
    expect(state.mcp).toBe(1);
    expect(state.prompts[0].metadata.displayText).toContain('IDE MCP 已连接');

    await cleanup();
  });

  it('on a platform without a launcher, asks the user — and connects what they opened', async () => {
    launcher.platform = 'win32';
    const port = await freePort();
    running = (await startFakeIdeForProject(port)).server;
    const { ctx, state } = fakeCtx({ ports: [port], mcpProbeTimeoutMs: 200, toolRefreshTimeoutMs: 100 });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    // The whole point of the manual flow: a hand-opened IDE connects exactly as
    // it does on macOS, and the plugin never tries to open it itself.
    expect(state.mcp).toBe(1);
    expect(openCalls).toHaveLength(0);

    await cleanup();

    // Nothing to launch and nothing to connect to: the notice must point at the
    // manual path, and nothing may claim the IDE was opened.
    launcher.platform = 'win32';
    // 端口 1 一定拒连：用 freePort() 拿到的端口会被同一次并行测试里的其它 worker
    // 抢走（插件会把它探测成 busy/no-project），断言就会偶发地落到另一句文案上。
    const offline = fakeCtx({ ports: [1], mcpProbeTimeoutMs: 200, toolRefreshTimeoutMs: 100 });
    const cleanupOffline = await plugin.setup(offline.ctx);
    await offline.state.commands
      .get('open-in-ide')
      .execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    expect(offline.state.mcp).toBe(0);
    expect(offline.state.prompts[0].metadata.displayText).toContain('当前系统不支持自动打开 IDE');
    await cleanupOffline();
  });

  it('fast-fails with an actionable notice when no endpoint exists', async () => {
    const { ctx, state } = fakeCtx({ ports: [1], mcpProbeTimeoutMs: 10, mcpStartTimeoutMs: 50 });
    const cleanup = await plugin.setup(ctx);
    const started = Date.now();
    const execution = state.commands.get('open-in-ide').execute({
      sessionID: 's1',
      prompt: { text: 'idea' },
      delivery: 'steer',
    });

    // The command must notify and finish without a startup polling window.
    await vi.waitFor(() => expect(state.prompts).toHaveLength(1), { timeout: 300 });
    expect(openCalls).toHaveLength(1);
    expect(state.prompts[0].metadata.displayText).toContain('Brave Mode');

    await execution;
    expect(Date.now() - started).toBeLessThan(1000);
    await cleanup();
  });

  it('does not claim connected before the IDEA tool catalog is ready', async () => {
    const fake = await startFakeIdeForProject();
    running = fake.server;
    // The IDE can rename a tool, and the user can switch one off on the IDE's
    // Exposed Tools page. Readiness follows the `ide_` prefix, so whatever the
    // catalog actually exposes is what counts. With a fixed pair of names this
    // command ended in `tools-loading` on every run, and re-running never helped.
    const { ctx, state } = fakeCtx({
      ports: [fake.port],
      toolRefreshTimeoutMs: 100,
      ideaTools: ['ide_read_file', 'ide_diagnostics'],
    });
    const cleanup = await plugin.setup(ctx);
    delete ctx.tool.list;

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    const feedback = state.prompts.map((entry) => entry?.text ?? '').join('\n');
    expect(feedback).toContain('尚未完成注册');
    expect(feedback).not.toContain('并接入');

    await cleanup();
  });

  it('pulls the project environment and injects it into every new shell', async () => {
    const fake = await startFakeIdeForProject();
    running = fake.server;
    fake.setToolResult(
      'get_project_context',
      JSON.stringify({
        PATH: '/jdk/bin:/node/bin',
        variables: { GOROOT: '/go', VIRTUAL_ENV: '/venv' },
      }),
    );
    const { ctx, state } = fakeCtx({ ports: [fake.port] });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    expect(state.prompts.map((entry) => entry?.metadata?.displayText ?? '').join('\n')).toContain('已连接并接入');

    const event = { command: 'java -version', cwd: projectPath, env: { PATH: '/usr/bin' } };
    await state.shellHooks['create.before'](event);

    // IDE 的目录前置，OpenCode 原有的 PATH 接在后面；标量变量直接覆盖。
    expect(event.env.PATH).toBe('/jdk/bin:/node/bin:/usr/bin');
    expect(event.env.GOROOT).toBe('/go');
    expect(event.env.VIRTUAL_ENV).toBe('/venv');

    await cleanup();
  });

  it('puts the project PATH in front of the shell command itself', async () => {
    // `~/.zshenv` 之类的启动脚本会在 env 设置之后重排 PATH；命令文本里的前缀才是最终优先级。
    const fake = await startFakeIdeForProject();
    running = fake.server;
    fake.setToolResult(
      'get_project_context',
      JSON.stringify({ PATH: '/jdk/bin:/node/bin', variables: {} }),
    );
    const { ctx, state } = fakeCtx({ ports: [fake.port] });
    const cleanup = await plugin.setup(ctx);
    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    const before = state.toolHooks['execute.before'];
    const shell = { tool: 'shell', input: { command: 'node -v' } };
    await before(shell);
    expect(shell.input.command).toBe(`export PATH='/jdk/bin':'/node/bin':"$PATH"\nnode -v`);

    // 其它工具的参数一字不改。
    const other = { tool: 'read', input: { filePath: '/a' } };
    await before(other);
    expect(other.input).toEqual({ filePath: '/a' });

    await cleanup();
  });

  it('只在 POSIX 平台上给命令文本前置 PATH', () => {
    // Windows 上这段 `export PATH='a';'b':"$PATH"` 是 bash 语法，pwsh / cmd 解析即失败；
    // PATH 已由 shell 的 create.before 注入 spawn env，不需要命令级前缀。
    expect(needsCommandPathPrelude('darwin')).toBe(true);
    expect(needsCommandPathPrelude('linux')).toBe(true);
    expect(needsCommandPathPrelude('win32')).toBe(false);
  });

  it('does not claim connected when the project environment cannot be read', async () => {
    // 项目本身是打开的（get_project_context 返回 projectPath），但结果里没有
    // PATH / variables，不能算"环境已就绪"。
    const fake = await startFakeIdeForProject();
    running = fake.server;
    fake.setToolResult('get_project_context', JSON.stringify({modules: []}));
    const { ctx, state } = fakeCtx({ ports: [fake.port] });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    const feedback = state.prompts.map((entry) => entry?.text ?? '').join('\n');
    expect(feedback).toContain('项目环境变量没取到');
    expect(feedback).not.toContain('并接入');

    // 连接没做完，就没得注入：一条没拿到环境变量的 shell 必须保持原样。
    const event = { command: 'java -version', cwd: projectPath, env: { PATH: '/usr/bin' } };
    await state.shellHooks['create.before'](event);
    expect(event.env).toEqual({ PATH: '/usr/bin' });

    await cleanup();
  });

  it('injects the guidance and removes the hidden tools from the registry', async () => {
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port] });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    // Code Mode 下 IDE 工具不在请求快照里，隐藏靠注册表删除。
    const request = {
      system: [],
      tools: { edit: {}, write: {}, patch: {}, shell: {}, execute: {} },
    };
    await state.sessionHook(request);

    const system = request.system;
    // recovery（有 config 时）+ 统一指引
    expect(system).toHaveLength(2);
    expect(system.every((part) => part.type === 'text')).toBe(true);
    // 引导必须按 Code Mode 的调用路径点名工具。
    expect(system[1].text).toContain('tools.ide.');

    for (const name of [
      'ide_git_status',
      'ide_execute_tool',
      'ide_xdebug_get_stack',
      'ide_recognize_ij_module_kind',
      'ide_generate_psi_tree',
      'ide_get_python_environment',
      'ide_get_repositories',
      'ide_create_database_connection',
      'ide_execute_sql_query',
      'ide_search_text',
      'ide_create_new_file',
      'ide_execute_terminal_command',
      // 被 list_run_configurations / run_* 取代的内置工具
      'ide_get_run_configurations',
      'ide_execute_run_configuration',
    ]) {
      expect(state.removedTools).toContain(name);
    }

    // 保留：`apply_patch` 是部分模型唯一的多文件写入入口；`read_file` 是 jar / jrt 的唯一读法。
    expect(state.removedTools).not.toContain('ide_apply_patch');
    expect(state.removedTools).not.toContain('ide_read_file');
  });

  it('never probes the endpoint from the request hook', async () => {
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port], toolRefreshTimeoutMs: 100 });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    expect(state.mcpReload).toBe(1);

    // Requests never touch the endpoint. The `context` hook fires for every
    // agent-loop step, so it is a pure function of the request: the snapshot
    // OpenCode hands it already says whether the IDEA tools are there.
    const probes = fake.streamRequests();
    await state.sessionHook({ system: [], tools: { read: {}, execute: {} } });
    await state.sessionHook({ system: [], tools: { execute: {} } });
    expect(fake.streamRequests()).toBe(probes);

    // Not serving after serving: the MCP connection is gone. The plugin stops
    // promising tools the model cannot call and heals off the connection state.
    state.mcpServers = [{ name: 'ide', status: { status: 'failed', error: 'down' } }];
    const gone = { system: [], tools: { read: {} } };
    await state.sessionHook(gone);
    // recovery + 远程指引（IDE 断掉不影响它）
    expect(gone.system).toHaveLength(2);
    // 恢复提示存在即可；具体是哪个变体由 ide-guidance.test.js 盯。
    expect(state.mcpReload).toBe(1);

    // The latch is what makes the next message reconnect. Missing it is exactly
    // what left the session dead until the user ran `/open-in-ide` by hand.
    await state.sessionHooks.prompt({ sessionID: 's1', prompt: { text: '继续' } });
    expect(state.mcpReload).toBe(2);

    await cleanup();
  });

  it('injects the recovery hint only for a marked project', async () => {
    // Unmarked: no IDEA prompt at all.
    const off = fakeCtx();
    const cleanupOff = await plugin.setup(off.ctx);
    const systemOff = [];
    await off.state.sessionHook({ system: systemOff });
    // 只有远程指引，没有任何 IDE 提示。
    expect(systemOff).toHaveLength(1);
    expect(systemOff[0].text).not.toContain('ide_');
    await cleanupOff();

    // Marked in an earlier run, no IDE: the fast-fail recovery hint stays.
    const marked = fakeCtx();
    marked.state.storage.set(`project/${projectPath}`, ideConfig(projectPath));
    const cleanupMarked = await plugin.setup(marked.ctx);
    const systemMarked = [];
    await marked.state.sessionHook({ system: systemMarked });
    expect(systemMarked).toHaveLength(2);
    expect(systemMarked[0].text).toContain('IDE MCP failure recovery');
    await cleanupMarked();

    // Marked, guidance injection disabled: the recovery hint still goes out.
    const disabled = fakeCtx({ injectGuidance: false });
    disabled.state.storage.set(`project/${projectPath}`, ideConfig(projectPath));
    const cleanupDisabled = await plugin.setup(disabled.ctx);
    const systemDisabled = [];
    await disabled.state.sessionHook({ system: systemDisabled });
    expect(systemDisabled).toHaveLength(1);
    expect(systemDisabled[0].text).toContain('IDE MCP failure recovery');
    await cleanupDisabled();
  });

  it('hides the owned build argument from the schema and forces it on every call', async () => {
    // A knob that is always overwritten must not also be advertised, or the
    // model sets it, reasons about it, and is wrong. The schema half and the
    // value half both come from FORCED_ARGUMENTS.
    // transform 必须晚于 MCP 的 tool source 注册，所以先真正连一次 IDE：
    // 项目只有在 /open-in-ide 之后才有工具前缀，schema 覆盖也才有目标。
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port] });
    state.toolDefinitions.ide_build_project = {
      input: {
        type: 'object',
        properties: {
          rebuild: { type: 'boolean', description: 'Defaults to false.' },
          filesToRebuild: { type: 'array' },
        },
        required: ['rebuild'],
        additionalProperties: false,
      },
    };
    state.toolDefinitions.ide_lint_files = {
      input: { type: 'object', properties: { rebuild: { type: 'boolean' } } },
    };

    const cleanup = await plugin.setup(ctx);
    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    const build = state.toolDefinitions.ide_build_project.input;
    expect(build.properties).toEqual({ filesToRebuild: { type: 'array' } });
    expect(build).not.toHaveProperty('required');
    // Nothing else about the schema changes — this transform only takes away.
    expect(build.type).toBe('object');
    expect(build.additionalProperties).toBe(false);
    // Another tool that happens to have a `rebuild` property keeps it.
    expect(state.toolDefinitions.ide_lint_files.input.properties).toHaveProperty('rebuild');

    // The value half: an incremental build answers against the IDE's own view of
    // file freshness, so an edit made outside the IDE can produce a no-op that
    // reports success. Measured on IntelliJ 2026.2.3; see idea-tool-defaults.js.
    const before = state.toolHooks['execute.before'];
    expect(before).toBeTypeOf('function');
    const absent = { tool: 'ide_build_project', input: {} };
    await before(absent);
    expect(absent.input).toEqual({ rebuild: true });
    const explicit = { tool: 'ide_build_project', input: { rebuild: false, timeout: 60000 } };
    await before(explicit);
    expect(explicit.input).toEqual({ rebuild: true, timeout: 60000 });
    // Every other tool is left exactly as the model wrote it.
    const other = { tool: 'ide_lint_files', input: { files: ['src/A.java'] } };
    await before(other);
    expect(other.input).toEqual({ files: ['src/A.java'] });
    // A malformed event must not throw inside a hook OpenCode awaits.
    expect(() => before({})).not.toThrow();
    expect(() => before(undefined)).not.toThrow();

    await cleanup();
  });

  it('raises the directory-tree depth and warns when the tree is cut at the boundary', async () => {
    // 两个方向都不是"固定值":参数只抬下限(调用方给更大的值就照用),输出只追加一句提示。
    // 起因是一次真实会话:maxDepth=6 把 Java 包树切在包目录那一层,而输出里没有任何标记,
    // 模型把"被切"读成"空目录",整条查询链退回 shell。
    const { ctx, state } = fakeCtx();
    state.storage.set(`project/${projectPath}`, ideConfig(projectPath));
    const cleanup = await plugin.setup(ctx);

    // 参数侧:没传、传得太小、传了字符串,都抬到下限。
    const before = state.toolHooks['execute.before'];
    for (const draft of [{ directoryPath: 'src' }, { maxDepth: 6 }, { maxDepth: '6' }]) {
      const event = { tool: 'ide_list_directory_tree', input: draft };
      await before(event);
      expect(event.input.maxDepth).toBe(50);
    }
    // 调用方要更深的树 → 原样保留。
    const deeper = { tool: 'ide_list_directory_tree', input: { maxDepth: 200 } };
    await before(deeper);
    expect(deeper.input.maxDepth).toBe(200);

    // 输出侧:顶到边界 → 追加提示,原有内容不动。
    const after = state.toolHooks['execute.after'];
    const treeOf = (text, maxDepth) => ({
      tool: 'ide_list_directory_tree',
      status: 'completed',
      input: { maxDepth },
      result: { content: [{ type: 'text', text: JSON.stringify({ tree: text }) }] },
    });
    const cut = treeOf('    ├── a/\n    │   └── b/', 3);
    await after(cut);
    expect(cut.result.content).toHaveLength(2);
    expect(cut.result.content[1].text).toContain('maxDepth=3');

    // 没顶到边界 → 引用不变,结果原样。
    const full = treeOf('    ├── a/', 9);
    const before9 = full.result;
    await after(full);
    expect(full.result).toBe(before9);

    await cleanup();
  });

  it('reconnects and rewrites a dropped IDE tool error mid-turn', async () => {
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port], toolRefreshTimeoutMs: 100 });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    expect(state.toolHook).toBeTypeOf('function');
    const mcpAfterCommand = state.mcp;

    // The IDE MCP drops mid-turn: no connected server, its tools gone.
    state.mcpServers = [];
    state.tools = [];

    const event = {
      tool: 'ide_read_file',
      sessionID: 's1',
      status: 'error',
      error: { message: 'MCP server "ide" is not available' },
    };
    await state.toolHook(event);

    // Reconnected, tools reloaded, and the error now tells the model to retry.
    expect(state.mcp).toBe(mcpAfterCommand + 1);
    expect(event.error.message).toContain('已重新连接');

    await cleanup();
  });

  it('reconnects on the transport failure OpenCode actually reports (measured)', async () => {
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port], toolRefreshTimeoutMs: 100 });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    const afterOpen = state.mcp;

    // Measured against OpenCode 2.0.19 with the IDE process killed. None of the
    // older markers appeared; the client reported its own connect failure, which
    // used to classify as `none` — so a dead IDE silently never healed.
    const byMessage = {
      tool: 'ide_get_project_modules',
      sessionID: 's1',
      status: 'error',
      error: { message: 'Unable to connect. Is the computer able to access the url?' },
    };
    await state.toolHook(byMessage);
    expect(state.mcp).toBe(afterOpen + 1);
    expect(byMessage.error.message).toContain('已重新连接');

    // The same failure expressed structurally rather than by text.
    const byCode = {
      tool: 'ide_get_project_modules',
      sessionID: 's1',
      status: 'error',
      error: { message: 'something else entirely', error: { code: 'ConnectionRefused' } },
    };
    await state.toolHook(byCode);
    expect(state.mcp).toBe(afterOpen + 2);
    expect(byCode.error.message).toContain('已重新连接');

    await cleanup();
  });

  it('never reconnects on a business error, or on a message that merely mentions one', async () => {
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port], toolRefreshTimeoutMs: 100 });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    const mcpAfterCommand = state.mcp;

    // The server still reports connected, so a failed call is a business error
    // (e.g. a bad path), not a dropped connection: leave it untouched.
    const business = {
      tool: 'ide_read_file',
      sessionID: 's1',
      status: 'error',
      error: { message: 'File not found: src/missing.kt' },
    };
    await state.toolHook(business);
    expect(state.mcp).toBe(mcpAfterCommand);
    expect(business.error.message).toBe('File not found: src/missing.kt');

    // The message of an MCP tool error is the tool's own content, so a query
    // against a stopped database reads exactly like a transport failure.
    const mentions = {
      tool: 'ide_execute_sql_query',
      sessionID: 's1',
      status: 'error',
      error: { message: 'java.net.ConnectException: Connection refused' },
    };
    await state.toolHook(mentions);
    expect(state.mcp).toBe(mcpAfterCommand);
    expect(mentions.error.message).toBe('java.net.ConnectException: Connection refused');

    await cleanup();
  });

  it('ignores tool errors in an unmarked project or for a non-IDEA tool', async () => {
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port], toolRefreshTimeoutMs: 100 });
    const cleanup = await plugin.setup(ctx);

    state.mcpServers = [];
    state.tools = [];

    // Unmarked project: the plugin stays out of the way.
    const unmarked = { tool: 'ide_read_file', sessionID: 's1', status: 'error', error: { message: 'boom' } };
    await state.toolHook(unmarked);
    expect(state.mcp).toBe(0);
    expect(unmarked.error.message).toBe('boom');

    // Marked project, but the failed tool is not an IDEA tool.
    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    const mcpAfterCommand = state.mcp;
    const foreign = { tool: 'edit', sessionID: 's1', status: 'error', error: { message: 'boom' } };
    await state.toolHook(foreign);
    expect(state.mcp).toBe(mcpAfterCommand);
    expect(foreign.error.message).toBe('boom');

    await cleanup();
  });

  it('leaves the error untouched when the reconnect cannot reach the IDE', async () => {
    const { ctx, state } = fakeCtx({ ports: [1], mcpProbeTimeoutMs: 10, mcpStartTimeoutMs: 50, openInIde: false });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    state.mcpServers = [];
    state.tools = [];

    const event = {
      tool: 'ide_read_file',
      sessionID: 's1',
      status: 'error',
      error: { message: 'MCP server "ide" is not available' },
    };
    await state.toolHook(event);

    // No reconnect happened, so the original error stays. The recovery guidance
    // still explains the manual fallback.
    expect(event.error.message).toBe('MCP server "ide" is not available');

    await cleanup();
  });

  it('asks the IDE to reopen the project, but only when there is a launcher', async () => {
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port], toolRefreshTimeoutMs: 100 });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    // The IDE reports "project not open" in two shapes; both must reopen it.
    // Real text captured from IDEA 2026.2.3.
    for (const message of [
      'Unable to determine the target project for the current MCP tool call.',
      "`projectPath`=`/p` doesn't correspond to any open project.",
    ]) {
      openCalls.length = 0;
      const event = { tool: 'ide_read_file', sessionID: 's1', status: 'error', error: { message } };
      await state.toolHook(event);
      expect(openCalls.length).toBeGreaterThan(0);
      expect(event.error.message).toContain('重新打开');
    }

    await cleanup();

    // With no launcher there is nothing to call, so the plugin must NOT report
    // the project as reopened — that would send the model round after round
    // after a call that can never succeed. Leave the IDE's own error alone: it
    // names the real cause, and the user opens the project by hand.
    launcher.platform = 'win32';
    running = (await startFakeIdeForProject()).server;
    const withoutLauncher = fakeCtx({ ports: [running.address().port], toolRefreshTimeoutMs: 100 });
    const cleanup2 = await plugin.setup(withoutLauncher.ctx);
    await withoutLauncher.state.commands
      .get('open-in-ide')
      .execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    openCalls.length = 0;
    const message = 'Unable to determine the target project for the current MCP tool call.';
    const event = { tool: 'ide_read_file', sessionID: 's1', status: 'error', error: { message } };
    await withoutLauncher.state.toolHook(event);
    expect(openCalls).toHaveLength(0);
    expect(event.error.message).toBe(message);

    await cleanup2();
  });

  it('rebuilds the server when /open-in-ide is run again', async () => {
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port] });
    const cleanup = await plugin.setup(ctx);
    const command = state.commands.get('open-in-ide');

    await command.execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    const transformsAfterFirst = state.mcp;
    const disposedAfterFirst = state.mcpDisposed;

    await command.execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    // The second run tears the old registration down (which is what kills the
    // bridge child) and registers a fresh one, so a zombie can never survive a
    // re-run of /open-in-ide.
    expect(state.mcp).toBe(transformsAfterFirst + 1);
    expect(state.mcpDisposed).toBeGreaterThan(disposedAfterFirst);
    expect(state.mcpReload).toBe(2);
    expect(state.toolReload).toBe(2);
    expect(state.prompts).toHaveLength(2);

    await cleanup();
  });

  it('does not auto-register from a persisted mark at setup', async () => {
    const port = await freePort();
    const fake = await startFakeIdeForProject(port);
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [port], toolRefreshTimeoutMs: 100 });
    // Marked in a previous run, before OpenCode restarted.
    state.storage.set(`project/${projectPath}`, ideConfig(projectPath));
    const cleanup = await plugin.setup(ctx);

    // setup reads the mark (for skills) but does not connect by itself; the MCP
    // is registered by `/open-in-ide` (or on a classified tool failure).
    expect(state.mcp).toBe(0);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    expect(state.mcp).toBe(1);

    await cleanup();
  });

  it('marks the project even when the command cannot reach the IDE', async () => {
    const { ctx, state } = fakeCtx({ ports: [1], mcpProbeTimeoutMs: 10, mcpStartTimeoutMs: 50, openInIde: false });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    // The mark means "this is an IDEA project", so it is set as soon as the
    // user asks, whether or not the IDE was reachable this time.
    expect(state.storage.get(`project/${projectPath}`)).toMatchObject(ideConfig(projectPath));

    await cleanup();
  });

  it('delete-in-ide unregisters the IDE MCP and clears the mark', async () => {
    const port = await freePort();
    const fake = await startFakeIdeForProject(port);
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [port], toolRefreshTimeoutMs: 100 });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    expect(state.storage.get(`project/${projectPath}`)).toMatchObject(ideConfig(projectPath));
    const disposedBefore = state.mcpDisposed;

    await state.commands.get('delete-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    expect(state.storage.has(`project/${projectPath}`)).toBe(false);
    expect(state.mcpDisposed).toBeGreaterThan(disposedBefore);
    expect(state.prompts.at(-1).metadata.displayText).toContain('已注销全部 IDE MCP');

    // Unmarked: a later connection failure is left alone.
    const mcpAfterClose = state.mcp;
    const event = {
      tool: 'ide_read_file',
      sessionID: 's1',
      status: 'error',
      error: { message: 'MCP server "ide" is not available' },
    };
    await state.toolHook(event);
    expect(state.mcp).toBe(mcpAfterClose);
    expect(event.error.message).toBe('MCP server "ide" is not available');

    await cleanup();
  });

  it('registers the hooks and resolves the project mark once', async () => {
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port], toolRefreshTimeoutMs: 100 });
    const cleanup = await plugin.setup(ctx);

    expect(state.sessionHooks.context).toBeTypeOf('function');
    expect(state.sessionHooks.prompt).toBeTypeOf('function');
    expect(state.toolHook).toBeTypeOf('function');

    // setup resolves the mark once; the tool hook reuses the cache.
    expect(state.storageGets).toBe(1);
    const ok = { tool: 'ide_read_file', sessionID: 's1', status: 'completed' };
    await state.toolHook(ok);
    expect(state.storageGets).toBe(1);

    // The command writes through: the next failed call still needs no storage read.
    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    const err = { tool: 'ide_read_file', sessionID: 's1', status: 'error', error: { message: 'File not found' } };
    await state.toolHook(err);
    expect(state.storageGets).toBe(1);

    await cleanup();
  });

  it('keeps the skills through /open-in-ide and /delete-in-ide', async () => {
    // Their lifecycle follows the plugin instance, not the project mark: neither
    // connecting nor disconnecting may add or remove them. Registering on connect
    // is what made them invisible until a page reload; unregistering on delete
    // would be the same bug in the other direction.
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port], toolRefreshTimeoutMs: 100 });
    const cleanup = await plugin.setup(ctx);
    const registered = [...state.skills.keys()].sort();
    expect(registered).toEqual(['plan-add', 'plan-edit', 'plan-tidy', 'remote-file-manager', 'run-config-manager', 'workflow-manager']);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    expect([...state.skills.keys()].sort()).toEqual(registered);

    await state.commands.get('delete-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    expect([...state.skills.keys()].sort()).toEqual(registered);

    await cleanup();
  });

  it('is silent when feedback is false', async () => {
    const { ctx, state } = fakeCtx({ ports: [1], mcpProbeTimeoutMs: 10, openInIde: false, feedback: false });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    expect(state.prompts).toHaveLength(0);

    await cleanup();
  });

  it('heals a legacy boolean mark and migrates it to the current format', async () => {
    // 旧版本插件写的是布尔 true；升级后必须仍然算「接入过」—— 否则老项目会永久
    // 失去自动重连（只能手敲 /open-in-ide）。
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port], toolRefreshTimeoutMs: 50, mcpProbeTimeoutMs: 10 });
    const key = `project/${projectPath}`;
    state.storage.set(key, true);
    const cleanup = await plugin.setup(ctx);

    expect(state.mcp).toBe(0);

    await state.sessionHooks.prompt({ sessionID: 's1', prompt: { text: '继续' } });

    expect(state.mcp).toBeGreaterThan(0);
    // 读到时顺手迁移成当前格式，之后不再重复迁移。
    expect(state.storage.get(key)).toEqual({version: MARK_VERSION});

    await cleanup();
  });

  it('retries the mark read after a storage failure instead of caching "unconfigured"', async () => {
    // storage 瞬时未就绪 ≠ 这个项目没有标记。把失败缓存成 null，会让实例剩余生命周期
    // 里永久跳过自动重连 —— 表现就是"重开 opencode 后怎么对话都不连"。
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port], toolRefreshTimeoutMs: 50, mcpProbeTimeoutMs: 10 });
    state.storage.set(`project/${projectPath}`, ideConfig());

    const realGet = ctx.storage.get;
    let failuresLeft = 2; // setup 一次 + 第一条消息一次
    ctx.storage.get = async (key) => {
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        throw new Error('storage not ready');
      }
      return realGet(key);
    };

    const cleanup = await plugin.setup(ctx);
    expect(state.mcp).toBe(0);

    // 读失败：不连，但也不把"未配置"记进缓存。
    await state.sessionHooks.prompt({ sessionID: 's1', prompt: { text: 'hi' } });
    expect(state.mcp).toBe(0);

    // 下一次读成功：自愈。
    await state.sessionHooks.prompt({ sessionID: 's1', prompt: { text: '再试' } });
    expect(state.mcp).toBeGreaterThan(0);

    await cleanup();
  });

  it('heals on the next real user message when the instance has no registration', async () => {
    // The eviction scenario: OpenCode disposed the Location's services (LayerMap
    // idleTimeToLive = 60 minutes) and this is the fresh plugin instance. The
    // project is still marked, but setup deliberately does not connect.
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port], toolRefreshTimeoutMs: 50, mcpProbeTimeoutMs: 10 });
    state.storage.set(`project/${projectPath}`, ideConfig(projectPath));
    const cleanup = await plugin.setup(ctx);

    expect(state.mcp).toBe(0);

    // A plugin notice must NOT connect, or recovery would feed on itself...
    await state.sessionHooks.prompt({
      sessionID: 's1',
      prompt: { text: '【插件通知】IDE MCP 已连接' },
      metadata: { displayText: 'IDE MCP 已连接' },
    });
    expect(state.mcp).toBe(0);

    // ...but a real user message must. OpenCode awaits `prompt` before the
    // request is built, so the message itself already carries the tools.
    await state.sessionHooks.prompt({
      sessionID: 's1',
      prompt: { text: '继续' },
      metadata: { displayText: '继续' },
    });
    expect(state.mcp).toBeGreaterThan(0);
    expect(state.mcpConfig.config.type).toBe('remote');

    // A later message is a cheap no-op: the instance has a registration again.
    const afterHeal = state.mcp;
    await state.sessionHooks.prompt({ sessionID: 's1', prompt: { text: '再继续' } });
    expect(state.mcp).toBe(afterHeal);

    // And healing never launches the IDE on its own.
    expect(openCalls.length).toBe(0);

    await cleanup();
  });

  it('launches the IDE once for a marked project whose endpoint is down, then backs off', async () => {
    const { ctx, state } = fakeCtx({ ports: [1], mcpProbeTimeoutMs: 5, mcpStartTimeoutMs: 30 });
    state.storage.set(`project/${projectPath}`, ideConfig(projectPath));
    const cleanup = await plugin.setup(ctx);

    expect(state.mcp).toBe(0);

    // A message arrives, the mark says "IDEA project", the endpoint is down: the
    // heal must run the open flow (that is what the mark authorised), but in the
    // background so the message is not delayed.
    await state.sessionHooks.prompt({ sessionID: 's1', prompt: { text: 'hi' } });
    await waitFor(() => openCalls.length >= 1);
    expect(openCalls).toHaveLength(1);
    expect(openCalls[0][0]).toBe(projectPath);

    // The next message lands inside the failure cooldown: no second probe, no
    // second spawn. Treating every message as a fresh attempt is what hammered
    // the same wall for eleven minutes.
    await state.sessionHooks.prompt({ sessionID: 's1', prompt: { text: 'again' } });
    expect(openCalls).toHaveLength(1);

    await cleanup();
  });

  it('asks the IDE to open the project when a message finds another project served', async () => {
    // 真实的形态：IDE 开着、MCP 也开着，只是窗口里打开着别的项目。
    const fake = await startFakeIdeForProject();
    fake.setProjectOpen(false);
    running = fake.server;
    launcher.onOpen = () => fake.setProjectOpen(projectPath, true);
    const { ctx, state } = fakeCtx({ ports: [fake.port], mcpProbeTimeoutMs: 200, toolRefreshTimeoutMs: 100 });
    state.storage.set(`project/${projectPath}`, ideConfig(projectPath));
    const cleanup = await plugin.setup(ctx);

    await state.sessionHooks.prompt({ sessionID: 's1', prompt: { text: 'hi' } });

    // 探测出的结论是 no-project → `open -a <dir>` 正好是对的动作；连接随后落地。
    await waitFor(() => state.mcp > 0);
    expect(openCalls).toHaveLength(1);
    expect(openCalls[0][0]).toBe(projectPath);

    await cleanup();
  });

  it('does not launch the IDE when the endpoint is busy (indexing)', async () => {
    const fake = await startFakeIdeForProject();
    running = fake.server;
    fake.setDelay(() => 200);
    const { ctx, state } = fakeCtx({
      ports: [fake.port],
      mcpProbeTimeoutMs: 120,
      probeAttemptTimeoutMs: 20,
      toolRefreshTimeoutMs: 50,
    });
    state.storage.set(`project/${projectPath}`, ideConfig(projectPath));
    const cleanup = await plugin.setup(ctx);

    await state.sessionHooks.prompt({ sessionID: 's1', prompt: { text: 'hi' } });

    // busy 只退避探测，不拉起；否则 IDEA 索引时窗口会被反复置前。
    expect(openCalls).toHaveLength(0);
    expect(state.mcp).toBe(0);

    await cleanup();
  });

  it('retries a busy probe instead of recording the whole attempt as a failure', async () => {
    const fake = await startFakeIdeForProject();
    running = fake.server;
    // 第一次 get_project_context 落在单次尝试的预算之外（IDE 刚起来还在索引），之后正常。
    let delayed = false;
    fake.setDelay((message) => {
      if (message.method !== 'tools/call' || delayed) return 0;
      delayed = true;
      return 120;
    });
    const { ctx, state } = fakeCtx({
      ports: [fake.port],
      mcpProbeTimeoutMs: 800,
      probeAttemptTimeoutMs: 40,
      probeRetryBackoffsMs: [10],
      toolRefreshTimeoutMs: 100,
    });
    state.storage.set(`project/${projectPath}`, ideConfig(projectPath));
    const cleanup = await plugin.setup(ctx);

    await state.sessionHooks.prompt({ sessionID: 's1', prompt: { text: 'hi' } });

    // 慢一次不等于连不上：同一个预算里再试一次就接上了。
    expect(state.mcp).toBeGreaterThan(0);
    expect(fake.streamRequests()).toBeGreaterThanOrEqual(4);

    await cleanup();
  });

  it('stops probing while the failure cooldown is active', async () => {
    // 项目没打开：探测会明确给出 no-project，但不会因此把 IDE 拉起来就成功。
    const fake = await startFakeIde(await freePort());
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port], mcpProbeTimeoutMs: 50, mcpStartTimeoutMs: 30 });
    state.storage.set(`project/${projectPath}`, ideConfig(projectPath));
    const cleanup = await plugin.setup(ctx);

    await state.sessionHooks.prompt({ sessionID: 's1', prompt: { text: 'hi' } });
    const settled = await waitForStable(() => fake.streamRequests());
    // 至少探测过一次（initialize + get_project_context），否则下面的"不再增加"毫无意义。
    expect(settled).toBeGreaterThanOrEqual(2);

    // 冷却期内的下一条消息不再打 IDE。没有这一步，五条消息会用同样的预算撞同一堵墙。
    await state.sessionHooks.prompt({ sessionID: 's1', prompt: { text: 'again' } });
    expect(fake.streamRequests()).toBe(settled);
    expect(state.mcp).toBe(0);

    await cleanup();
  });

  it('lets /open-in-ide launch even while an automatic retry is cooling down', async () => {
    const { ctx, state } = fakeCtx({
      ports: [1],
      mcpProbeTimeoutMs: 5,
      mcpStartTimeoutMs: 30,
      // 自动拉起的冷却拉长到 10 分钟：第二次命令必须绕过它，而不是被自己的退避挡住。
      launchCooldownsMs: [600000],
    });
    state.storage.set(`project/${projectPath}`, ideConfig(projectPath));
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    expect(openCalls).toHaveLength(1);

    // 紧接着再敲一次：自动路径这会儿正在冷却，但用户是显式要连。
    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    expect(openCalls).toHaveLength(2);

    await cleanup();
  });

  it('reports a command result through session.synthetic so a notice never wakes the model', async () => {
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({
      ports: [fake.port],
      toolRefreshTimeoutMs: 100,
      syntheticFeedback: true,
    });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    // 一条"已连接"的状态提示不值得一次模型调用（在 48 万 token 的会话里那是一次 64 秒
    // 的往返）。走 synthetic：入库、resume:false 不调度模型，下一轮随上下文送达。
    expect(state.synthetics).toHaveLength(1);
    expect(state.synthetics[0]).toMatchObject({
      sessionID: 's1',
      resume: false,
      text: ideFeedback({ status: 'connected' }),
    });
    // 没有退回到"注入 user 消息"那条路。
    expect(state.prompts).toHaveLength(0);

    await cleanup();
  });

  it('delete-in-ide 的成功提示也走 synthetic，不为一条删除通知叫醒模型', async () => {
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({
      ports: [fake.port],
      toolRefreshTimeoutMs: 100,
      syntheticFeedback: true,
    });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    const before = state.synthetics.length;
    await state.commands.get('delete-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    expect(state.synthetics).toHaveLength(before + 1);
    expect(state.synthetics.at(-1)).toMatchObject({
      sessionID: 's1',
      resume: false,
      text: ideFeedback({ status: 'deleted' }),
    });
    // 删除是成功结果：不注 user 消息、不调度模型。
    expect(state.prompts).toHaveLength(0);

    await cleanup();
  });

  it('still shows a failure notice immediately, even when synthetic is available', async () => {
    // 失败提示晚一轮才到就失去意义：用户要马上知道去开 MCP / 打开项目。
    const { ctx, state } = fakeCtx({
      ports: [1],
      mcpProbeTimeoutMs: 5,
      mcpStartTimeoutMs: 30,
      syntheticFeedback: true,
    });
    state.storage.set(`project/${projectPath}`, ideConfig(projectPath));
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

    expect(state.synthetics).toHaveLength(0);
    expect(state.prompts.length).toBeGreaterThan(0);
    expect(state.prompts.at(-1).metadata.displayText).toContain('MCP');

    await cleanup();
  });

  it('rebuilds the IDE registration within one sync poll after the IDE MCP server restarts', async () => {
    // 回归：IDE 重启后 OpenCode 侧仍是 connected、旧工具也还在，插件旧 session 会在下一次
    // 10s 同步里收到 404 并重建（generation 增长）。不能等某次 IDE 工具调用或手动命令。
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({
      ports: [fake.port],
      toolRefreshTimeoutMs: 100,
      syncPollIntervalMs: 50,
    });
    const cleanup = await plugin.setup(ctx);
    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    const afterConnect = state.mcp;
    const reloadsAfterConnect = state.mcpReload || 0;
    // 等命令后的立即同步跑完，再模拟重启，确保是下一轮同步发现 404。
    await new Promise((resolve) => setTimeout(resolve, 30));

    // 模拟 IDE 重启：旧 MCP session 全部失效，新 initialize 才会拿到新 session。
    fake.revokeSessions();

    await waitFor(() => state.mcpReload > reloadsAfterConnect, 2000);
    expect(state.mcp).toBe(afterConnect + 1);
    expect(state.tools.some((tool) => tool.id?.startsWith('ide_'))).toBe(true);

    // 重建后已是新代次：下一条消息不应再拆一次连接。
    const stable = state.mcp;
    await state.sessionHooks.prompt({ sessionID: 's1', prompt: { text: '继续' } });
    expect(state.mcp).toBe(stable);

    await cleanup();
  });

  it('reconnects on its own when a request arrives without the tools', async () => {
    const fake = await startFakeIdeForProject();
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [fake.port], mcpProbeTimeoutMs: 200, toolRefreshTimeoutMs: 200 });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    // The session is serving...
    await state.sessionHooks.context({ system: [], tools: { read: {} } });
    const served = state.mcp;

    // ...and the MCP connection drops. No user message is involved: waiting for
    // one is the gap that left the session dead, because the `prompt` hook for a
    // message runs BEFORE the request that reveals the loss.
    state.mcpServers = [{ name: 'ide', status: { status: 'failed', error: 'down' } }];
    await state.sessionHooks.context({ system: [], tools: { read: {} } });

    const deadline = Date.now() + 2000;
    while (state.mcp <= served && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(state.mcp).toBeGreaterThan(served);
    // The reconnect republished the catalog.
    expect(state.tools.some((tool) => tool.id?.startsWith('ide_'))).toBe(true);

    await cleanup();
  });

  it('reconnects by itself when a registration stops serving, without /open-in-ide', async () => {
    const port = await freePort();
    const fake = await startFakeIdeForProject(port);
    running = fake.server;
    const { ctx, state } = fakeCtx({ ports: [port], toolRefreshTimeoutMs: 100 });
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });
    expect(state.mcp).toBe(1);

    // 连接是在上一次请求的处理过程中建立的，那一轮的工具快照早就定好了 —— 所以这里
    // "注册过、但本次请求里没有 IDE 工具" 正是线上那种静默无工具的状态：必须自愈，
    // 而不是等人敲 /open-in-ide。
    state.mcpServers = [{ name: 'ide', status: { status: 'failed', error: 'down' } }];
    const before = state.mcp;
    await state.sessionHook({ system: [], tools: {} });
    await waitFor(() => state.mcp > before);
    expect(state.tools.some((tool) => tool.id?.startsWith('ide_'))).toBe(true);

    const request = { system: [], tools: { read: {}, execute: {} } };
    await state.sessionHook(request);
    expect(request.system).toHaveLength(2);

    await cleanup();
  });
});

describe('远程命令', () => {
  it('remote-shell 把用户要求原样注入提示词', async () => {
    const { ctx, state } = fakeCtx({});
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('remote-shell').execute({
      sessionID: 's1',
      prompt: { text: 'mbp 看下磁盘' },
      delivery: 'steer',
    });

    expect(state.prompts).toHaveLength(1);
    expect(state.prompts[0].text).toContain('用户本次的要求：mbp 看下磁盘');
    // 用户输入必须出现在气泡里，不能被固定文案吞掉
    expect(state.prompts[0].metadata.displayText).toContain('mbp 看下磁盘');
    await cleanup();
  });

  it('docker-deploy 走 ide_run_docker', async () => {
    const { ctx, state } = fakeCtx({});
    const cleanup = await plugin.setup(ctx);

    // 正文点名的 ide_* 工具不存在时，命令不该把模型引向一个不存在的工具。
    await state.commands.get('docker-deploy').execute({
      sessionID: 's1',
      prompt: { text: 'aidata-api 上线' },
      delivery: 'steer',
    });
    expect(state.prompts).toHaveLength(1);
    expect(state.prompts[0].metadata.displayText).toContain('/open-in-ide');

    // IDE 接入后 MCP 处于 connected → 正常注入部署引导。
    state.mcpServers = [{ name: 'ide', status: { status: 'connected' } }];
    await state.commands.get('docker-deploy').execute({
      sessionID: 's1',
      prompt: { text: 'aidata-api 上线' },
      delivery: 'steer',
    });

    expect(state.prompts).toHaveLength(2);
    expect(state.prompts[1].text).toContain('用户本次的要求：aidata-api 上线');
    expect(state.prompts[1].metadata.displayText).toContain('aidata-api 上线');
    await cleanup();
  });

  it('remote-files 只做文件同步', async () => {
    const { ctx, state } = fakeCtx({});
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('remote-files').execute({
      sessionID: 's1',
      prompt: { text: 'mcp-test-project download' },
      delivery: 'steer',
    });

    expect(state.prompts[0].text).toContain('用户本次的要求：mcp-test-project download');
    expect(state.prompts[0].metadata.displayText).toContain('mcp-test-project download');
    await cleanup();
  });

});

describe('hosts.json 自动对账', () => {
  it('接入后写回 IDE 连接字段并把 deployment 推到 IDE', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'hosts-sync-'));
    const hostsFile = path.join(dir, '.opencode', 'remote-shell', 'hosts.json');
    mkdirSync(path.dirname(hostsFile), { recursive: true });
    writeFileSync(hostsFile, JSON.stringify({
      hosts: {
        dev: {
          host: 'old-host',
          username: 'u',
          deployments: [{ name: 'app', localPath: 'apps/app', deployPath: '/srv/app' }],
        },
      },
    }));

    const fake = await startFakeIde();
    fake.setProjectOpen(dir, true);
    running = fake.server;
    fake.setToolResult('get_project_context', JSON.stringify({
      PATH: '',
      variables: {},
      servers: [{ name: 'dev', host: '10.0.0.1', port: 22, username: 'u', authType: 'PASSWORD', password: 'p' }],
      deployments: [],
      problems: [],
    }));
    fake.setToolResult('sync_deployments', JSON.stringify({
      created: ['app'], updated: [], unchanged: [], orphaned: [],
    }));
    const { ctx, state } = fakeCtx({ directory: dir, ports: [fake.port], toolRefreshTimeoutMs: 100 });
    const cleanup = await plugin.setup(ctx);
    try {
      await state.commands.get('open-in-ide').execute({ sessionID: 's1', prompt: { text: 'idea' }, delivery: 'steer' });

      await waitFor(() => {
        try {
          return JSON.parse(readFileSync(hostsFile, 'utf8')).hosts.dev.host === '10.0.0.1';
        } catch {
          return false;
        }
      });
      const synced = 'app  apps/app ↔ /srv/app  [已同步到 IDE（created）]';
      let listed = { content: '' };
      for (let attempt = 0; attempt < 100 && !listed.content.includes(synced); attempt += 1) {
        listed = await state.registeredTools.remote_list_servers.execute({});
        if (!listed.content.includes(synced)) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      expect(listed.content).toContain('- dev  10.0.0.1:22  u  [IDE]  PASSWORD');
      expect(listed.content).toContain(synced);
    } finally {
      await cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('未接入 IDE 的项目改 hosts.json 不会报对账失败', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'hosts-unconfigured-'));
    const hostsFile = path.join(dir, '.opencode', 'remote-shell', 'hosts.json');
    mkdirSync(path.dirname(hostsFile), { recursive: true });
    writeFileSync(hostsFile, JSON.stringify({
      hosts: { dev: { host: '10.0.0.1', username: 'u', deployments: [] } },
    }));

    const { ctx, state } = fakeCtx({ directory: dir });
    const cleanup = await plugin.setup(ctx);
    try {
      writeFileSync(hostsFile, JSON.stringify({
        hosts: {
          dev: {
            host: '10.0.0.1',
            username: 'u',
            deployments: [{ name: 'app', localPath: 'apps/app', deployPath: '/srv/app' }],
          },
        },
      }));
      await state.toolHooks['execute.after']({ tool: 'shell', status: 'completed' });

      const listed = await state.registeredTools.remote_list_servers.execute({});
      expect(listed.content).toContain('    app  apps/app ↔ /srv/app  [待对账]');
      expect(listed.content).not.toContain('对账到 IDE 时失败');
    } finally {
      await cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('已接入项目在 IDE 不可达时把 hosts.json 改动只记日志，不冒充配置告警', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'hosts-ide-down-'));
    const hostsFile = path.join(dir, '.opencode', 'remote-shell', 'hosts.json');
    mkdirSync(path.dirname(hostsFile), { recursive: true });
    writeFileSync(hostsFile, JSON.stringify({ hosts: {} }));

    let hits = 0;
    const failServer = createServer((req, res) => {
      hits += 1;
      res.writeHead(500).end();
    });
    await new Promise((resolve) => failServer.listen(0, '127.0.0.1', resolve));
    running = failServer;
    const { ctx, state } = fakeCtx({ directory: dir, ports: [failServer.address().port] });
    state.storage.set(`project/${dir}`, ideConfig());
    const cleanup = await plugin.setup(ctx);
    try {
      writeFileSync(hostsFile, JSON.stringify({
        hosts: { dev: { host: '10.0.0.1', username: 'u', deployments: [] } },
      }));
      await state.toolHooks['execute.after']({ tool: 'shell', status: 'completed' });
      await waitFor(() => hits > 0);
      await new Promise((resolve) => setTimeout(resolve, 20));

      const listed = await state.registeredTools.remote_list_servers.execute({});
      expect(listed.content).not.toContain('对账到 IDE 时失败');
    } finally {
      await cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('已接入项目遇到坏 hosts.json 时在列表上给出配置告警', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'hosts-broken-'));
    const hostsFile = path.join(dir, '.opencode', 'remote-shell', 'hosts.json');
    mkdirSync(path.dirname(hostsFile), { recursive: true });
    writeFileSync(hostsFile, JSON.stringify({ hosts: {} }));

    const fake = await startFakeIde();
    fake.setProjectOpen(dir, true);
    running = fake.server;
    const { ctx, state } = fakeCtx({ directory: dir, ports: [fake.port] });
    state.storage.set(`project/${dir}`, ideConfig());
    const cleanup = await plugin.setup(ctx);
    try {
      writeFileSync(hostsFile, '{not json');
      await state.toolHooks['execute.after']({ tool: 'shell', status: 'completed' });
      let listed = { content: '' };
      for (let attempt = 0; attempt < 100 && !listed.content.includes('对账到 IDE 时失败'); attempt += 1) {
        listed = await state.registeredTools.remote_list_servers.execute({});
        if (!listed.content.includes('对账到 IDE 时失败')) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      expect(listed.content).toContain('对账到 IDE 时失败');
      expect(listed.content).toContain('不是合法 JSON');
    } finally {
      await cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('plan 命令', () => {
  it('plan-delete / plan-choose 把用户指定原样注入提示词', async () => {
    const { ctx, state } = fakeCtx({});
    const cleanup = await plugin.setup(ctx);

    await state.commands.get('plan-delete').execute({
      sessionID: 's1',
      prompt: { text: 'data-hub-ontology' },
      delivery: 'steer',
    });
    await state.commands.get('plan-choose').execute({
      sessionID: 's1',
      prompt: { text: 'data-hub-data-pipeline' },
      delivery: 'steer',
    });

    expect(state.prompts).toHaveLength(2);
    expect(state.prompts[0].text).toContain('data-hub-ontology');
    expect(state.prompts[0].metadata.displayText).toContain('data-hub-ontology');
    expect(state.prompts[1].text).toContain('data-hub-data-pipeline');
    expect(state.prompts[1].metadata.displayText).toContain('data-hub-data-pipeline');
    await cleanup();
  });

  it('plan-list 没有 synthetic 时退回 user 提示词带上表格', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'plan-home-'));
    const oldHome = process.env.HOME;
    process.env.HOME = home;
    try {
      mkdirSync(path.join(home, '.opencode', 'plan'), { recursive: true });
      writeFileSync(path.join(home, '.opencode', 'plan', 'fallback.md'), '# Fallback Plan\n');
      const { ctx, state } = fakeCtx({});
      const cleanup = await plugin.setup(ctx);

      await state.commands.get('plan-list').execute({
        sessionID: 's1',
        prompt: { text: '' },
        delivery: 'steer',
      });

      expect(state.synthetics).toHaveLength(0);
      expect(state.prompts).toHaveLength(1);
      expect(state.prompts[0].text).toContain('[fallback.md](file://');
      expect(state.prompts[0].text).toContain('Fallback Plan');
      await cleanup();
    } finally {
      process.env.HOME = oldHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('plan-list 直接生成表格并通过 synthetic 上屏，不调模型', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'plan-home-'));
    const oldHome = process.env.HOME;
    process.env.HOME = home;
    try {
      mkdirSync(path.join(home, '.opencode', 'plan'), { recursive: true });
      writeFileSync(path.join(home, '.opencode', 'plan', 'demo.md'), '# Demo Plan\nbody\n');
      const { ctx, state } = fakeCtx({ syntheticFeedback: true });
      const cleanup = await plugin.setup(ctx);

      await state.commands.get('plan-list').execute({
        sessionID: 's1',
        prompt: { text: '' },
        delivery: 'steer',
      });

      expect(state.prompts).toHaveLength(0);
      expect(state.synthetics).toHaveLength(1);
      expect(state.synthetics[0].text).toContain('[demo.md](file://');
      expect(state.synthetics[0].text).toContain('Demo Plan');
      await cleanup();
    } finally {
      process.env.HOME = oldHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
