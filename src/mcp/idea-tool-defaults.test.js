import { describe, expect, it } from 'vitest';
import {
  applyDescriptionOverrides,
  applyIdeToolDefaults,
  forcedToolNames,
  hideForcedArguments,
  removeSchemaProperty,
} from './idea-tool-defaults.js';

/** 本会话只有一个 IDE 项目，前缀固定 `ide_`。 */
const PREFIXES = ['ide_'];

describe('applyIdeToolDefaults', () => {
  it('forces rebuild to true for the IDE tool', () => {
    for (const tool of ['ide_build_project']) {
      const empty = {};
      expect(applyIdeToolDefaults(tool, empty, PREFIXES)).toBe(true);
      expect(empty).toEqual({ rebuild: true });

      // 调用方显式要了增量构建 —— 那正是"可能悄悄错"的答案,调用方从结果里分辨不出来。
      const explicit = { rebuild: false };
      expect(applyIdeToolDefaults(tool, explicit, PREFIXES)).toBe(true);
      expect(explicit.rebuild).toBe(true);

      // 已经是对的 → 不动,而且**报告没变**:调用方要能分清这两种情况。
      const matching = { rebuild: true };
      expect(applyIdeToolDefaults(tool, matching, PREFIXES)).toBe(false);
      expect(matching).toEqual({ rebuild: true });
    }
  });

  it('preserves every other argument', () => {
    const input = { rebuild: false, filesToRebuild: ['src/A.java'], timeout: 120000 };
    applyIdeToolDefaults('ide_build_project', input, PREFIXES);
    expect(input).toEqual({ rebuild: true, filesToRebuild: ['src/A.java'], timeout: 120000 });
  });

  it('touches only the tool it owns', () => {
    for (const tool of [
      'ide_lint_files',
      'read',
      'shell',
      // 名字相近的也不能碰
      'build_project',
      'other_build_project',
      'ide_build_projects',
      'ide_build_project_x',
      undefined,
      null,
      42,
    ]) {
      const input = { rebuild: false };
      expect(applyIdeToolDefaults(tool, input, PREFIXES)).toBe(false);
      expect(input).toEqual({ rebuild: false });
    }
  });

  it('is safe on a missing or malformed draft, and on no connected project', () => {
    for (const input of [undefined, null, 'string', 7, true]) {
      expect(() => applyIdeToolDefaults('ide_build_project', input, PREFIXES)).not.toThrow();
      expect(applyIdeToolDefaults('ide_build_project', input, PREFIXES)).toBe(false);
    }
    const input = { rebuild: false };
    expect(applyIdeToolDefaults('ide_build_project', input, [])).toBe(false);
    expect(input.rebuild).toBe(false);
  });

  it('is idempotent', () => {
    const input = {};
    expect(applyIdeToolDefaults('ide_build_project', input, PREFIXES)).toBe(true);
    expect(applyIdeToolDefaults('ide_build_project', input, PREFIXES)).toBe(false);
    expect(input).toEqual({ rebuild: true });
  });
});

describe('forcedToolNames', () => {
  it('composes the real tool name for the IDE prefix', () => {
    // 表里有什么就展开出什么；这里只盯"前缀被拼上了"。
    for (const name of forcedToolNames(PREFIXES)) expect(name.startsWith('ide_')).toBe(true);
    expect(forcedToolNames(PREFIXES).length).toBeGreaterThan(0);
    expect(forcedToolNames([])).toEqual([]);
  });
});

describe('removeSchemaProperty', () => {
  const schema = () => ({
    type: 'object',
    properties: {
      rebuild: { type: 'boolean' },
      filesToRebuild: { type: 'array' },
      timeout: { type: 'integer' },
    },
    required: ['rebuild', 'timeout'],
    additionalProperties: false,
  });

  it('removes the property and its required entry, without mutating the input', () => {
    const input = schema();
    const before = JSON.stringify(input);
    expect(removeSchemaProperty(input, 'rebuild')).toEqual({
      type: 'object',
      properties: { filesToRebuild: { type: 'array' }, timeout: { type: 'integer' } },
      required: ['timeout'],
      additionalProperties: false,
    });
    expect(JSON.stringify(input)).toBe(before);
  });

  it('drops an emptied required array instead of leaving [] behind', () => {
    const only = { type: 'object', properties: { rebuild: {} }, required: ['rebuild'] };
    const next = removeSchemaProperty(only, 'rebuild');
    expect(next).toEqual({ type: 'object', properties: {} });
    expect('required' in next).toBe(false);
  });

  it('returns the same reference when there is nothing to remove', () => {
    // 调用方靠引用相同来跳过这次编辑,所以"多余的 schema 重建"必须是看得见的。
    const input = schema();
    expect(removeSchemaProperty(input, 'absent')).toBe(input);
    expect(removeSchemaProperty(input, 'absent')).toBe(input);
    expect(removeSchemaProperty(input, 'timeout')).not.toBe(input);
  });

  it('is safe on a malformed schema', () => {
    for (const bad of [undefined, null, 'x', 42, {}, { properties: null }, { properties: 'x' }]) {
      expect(() => removeSchemaProperty(bad, 'rebuild')).not.toThrow();
      expect(removeSchemaProperty(bad, 'rebuild')).toBe(bad);
    }
  });
});

describe('hideForcedArguments', () => {
  /** Minimal stand-in for OpenCode's `ctx.tool.transform` editor. */
  function fakeEditor(tools) {
    return {
      tools,
      get: (id) => tools[id],
      update: (id, update) => {
        const draft = { ...tools[id] };
        update(draft);
        tools[id] = draft;
      },
    };
  }

  const withRebuild = () => ({
    input: {
      type: 'object',
      properties: { rebuild: { type: 'boolean' }, timeout: { type: 'integer' } },
      required: ['rebuild'],
    },
  });
  const expected = {
    input: {
      type: 'object',
      properties: { timeout: { type: 'integer' } },
    },
  };

  it('strips rebuild from the IDE tool', () => {
    const tools = { ide_build_project: withRebuild() };
    hideForcedArguments(fakeEditor(tools), PREFIXES);
    expect(tools.ide_build_project).toEqual(expected);
  });

  it('leaves every other tool alone', () => {
    const untouched = { input: { type: 'object', properties: { rebuild: {} } } };
    const tools = { ide_lint_files: JSON.parse(JSON.stringify(untouched)) };
    hideForcedArguments(fakeEditor(tools), PREFIXES);
    expect(tools.ide_lint_files).toEqual(untouched);
  });

  it('is a silent no-op while the tool is absent, and is idempotent', () => {
    // IDE 工具只在 MCP server 注册之后才出现,而 OpenCode 每次刷新目录都会重放这个 transform,
    // 所以这里必须是静默的空操作,而不是抛异常。
    const empty = {};
    expect(() => hideForcedArguments(fakeEditor(empty), PREFIXES)).not.toThrow();
    expect(empty).toEqual({});

    const tools = { ide_build_project: withRebuild() };
    const editor = fakeEditor(tools);
    hideForcedArguments(editor, PREFIXES);
    const afterFirst = JSON.stringify(tools);
    hideForcedArguments(editor, PREFIXES);
    expect(JSON.stringify(tools)).toBe(afterFirst);
  });
});

describe('applyDescriptionOverrides', () => {
  it('整段替换被覆盖工具的描述，其他工具不动', () => {
    const tools = {
      ide_build_project: {description: 'original', input: {}},
      ide_lint_files: {description: 'original', input: {}},
      ide_get_symbol_info: {description: 'original', input: {}},
      ide_something_else: {description: 'original', input: {}},
    };
    const editor = {
      tools,
      get: (id) => tools[id],
      update: (id, update) => {
        const draft = { ...tools[id] };
        update(draft);
        tools[id] = draft;
      },
    };

    applyDescriptionOverrides(editor, PREFIXES);

    expect(tools.ide_build_project.description).not.toBe('original');
    expect(tools.ide_lint_files.description).not.toBe('original');
    expect(tools.ide_get_symbol_info.description).not.toBe('original');
    // 没被覆盖的工具保持原样
    expect(tools.ide_something_else.description).toBe('original');
  });
});
