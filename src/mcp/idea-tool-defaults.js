// Arguments and descriptions this plugin OWNS on the IDE's own MCP tools.
//
// Two files, two different subjects — kept apart on purpose:
//
//   * `idea.js`             the IDE's bundled MCP server: endpoint, transport, probe
//   * `idea-tool-defaults`  (this file) that server's TOOL CATALOG, and the
//                           arguments on it that this plugin controls
//
// The companion plugin's own tools are not managed here at all: they are a hard
// prerequisite, passed through untouched.
//
// ## Why an argument can be owned at all
//
// `ide_build_project` 是模型判断
// 刚写的代码能否编译的唯一手段,而它的结论依赖模型看不到的文件新鲜度:
// an INCREMENTAL build compares against the IDE's own view of the files and
// recompiles only what that view calls dirty. When the edit happened OUTSIDE the
// IDE, the view can still be clean and the build becomes a no-op that reports
// success — a false "it compiles", the worst possible answer for a model
// verifying its own edit.
//
// MEASURED (IntelliJ 2026.2.3, decompiled `AnalysisToolset` plus 6 live
// scenarios): `build_project` maps to
// `ProjectTaskManager.createAllModulesBuildTask(project, isIncrementalBuild = !rebuild)`,
// so `rebuild: true` is the switch that makes the answer independent of VFS
// freshness. All six scenarios (edit an existing file / add a new one, in any
// package, open in the editor or not) were detected with `rebuild: true`, and
// only intermittently without it.
//
// ## Two halves of the same decision
//
// An argument that is always overwritten must not also be advertised. Leaving it
// in the schema would let the model set it, reason about it, and be wrong, while
// the value it wrote is silently discarded. So [`FORCED_ARGUMENTS`] drives both
// halves from one table:
//
//   * [hideForcedArguments]     drops it from the published input schema
//   * [applyIdeToolDefaults]   sets the value on every call
//
// ## On rewriting a tool's schema
//
// This is a departure from the earlier "never touch tool definitions" rule, and it
// is deliberately narrow: nothing here INVENTS or EXPLAINS. The IDE's own
// `build_project` description does not mention the argument at all — only its
// per-property description does — so removing the property leaves a schema that
// is still internally consistent and still entirely the IDE's. What a schema
// transform must never do is add advice; that belongs to the guidance text.

/**
 * Arguments this plugin sets on every call, and therefore must not advertise.
 *
 * 工具用**后缀**标识，不写完整名字：IDE 工具都以 `ide_` 开头，写死 `idea_...` 会
 * 永远命中不了 —— 那正是这个模块要避免的"schema 说一套、调用做另一套"。
 *
 * @type {ReadonlyArray<{ suffix: string, argument: string, value: unknown }>}
 */
export const FORCED_ARGUMENTS = [
  {
    suffix: 'build_project',
    argument: 'rebuild',
    value: true,
  },
];

/**
 * 覆盖 IDE 自带工具的描述。
 *
 * 只改**事实**：这个工具做什么、返回什么、什么时候用不上。不写"你应该怎么用"——那是引导的事。
 *
 * 为什么需要：IDE 的描述是 JetBrains 写的，参数含义、默认值、返回结构都可能随版本变；
 * 我们只在**原文说错了**或**该说清的关键事实没提**时覆盖，并且只覆盖事实、不动参数。
 *
 * 覆盖是**整段替换**，不与原文拼接：半原文半我们的句子，读起来像两套口径，容易自相矛盾。
 * 被覆盖的工具说明我们为什么必须改它。
 *
 * @type {ReadonlyArray<{ suffix: string, description: string, why: string }>}
 */
export const DESCRIPTION_OVERRIDES = [
  {
    suffix: 'build_project',
    why: '原文读起来像增量构建；我们把 rebuild 恒定为 true，每次都是全量。',
    description: `Triggers a build of the project — or of the given files — waits for completion, and returns
compilation errors and warnings.

Use it to check that edits compile. The build is always a full one: the incremental switch is not
exposed, so expect it to take a while on a large project.`,
  },
  {
    suffix: 'rename_refactoring',
    why: '原文很长且重复；没提"只改代码"和 with N usages 的含义。',
    description: `Renames a symbol and updates every real reference to it across the project — classes, methods,
fields, variables. It matches meaning, not text, so it is the right tool whenever the thing being
renamed is a declared symbol.

It only touches code: comments, string literals and same-named symbols in other languages are
left alone. \`with N usages\` reports how many real references were updated; a smaller number than
you expect means some files are not in the IDE index yet.

To change something that is not a symbol — a config key, a placeholder, a string in a doc — edit
that text directly instead.`,
  },
  {
    suffix: 'lint_files',
    why: '原文罗列了部分结果机制，却没说"没被分析"不等于"没问题"。',
    description: `Runs IntelliJ's inspections over a set of files and returns the problems it finds — severity,
description and location.

Use it on the files you changed; \`get_file_problems\` is the single-file version with the same
detail.

Only files inside the project are analyzed, and only the file types IntelliJ supports.
\`min_severity\` is \`warning\` by default, or \`error\`.

The batch can be partial: an entry with \`timedOut: true\` or a \`notAnalyzedReason\` was not
analyzed, and a top-level \`more: true\` means files are missing from the result. Those files are
**unchecked**, not clean.`,
  },
  {
    suffix: 'get_file_problems',
    why: '原文同一件事说三遍；没提和 lint_files 的分工。',
    description: `Runs IntelliJ's inspections on one file and returns the problems it finds — severity, description
and location. Lines and columns are 1-based.

Use it for the single file you want the detail on; \`lint_files\` is the batch version. Files
outside the project cannot be analyzed.`,
  },
  {
    suffix: 'get_symbol_info',
    why: '原文同一件事说三遍；要写清输入位置是 filePath + 1-based line/column，以及它返回的是解析后的声明与文档。',
    description: `Returns the symbol at a file position: its declaration, signature, type and documentation — the
same information the IDE's Quick Documentation shows. Input is the project-relative \`filePath\` with
1-based \`line\` and \`column\`. When the position is a reference, the declaration is included when
the IDE can resolve it.

Use it with a position found by CodeGraph, grep or read; it reads the IDE's resolved PSI, so it
also works for symbols the symbol index cannot find (unless the IDE is in dumb mode).`,
  },
  {
    suffix: 'reformat_file',
    why: '原文只说"代码格式化规则"，丢掉了文档也能格式化、以及从磁盘重读这两个事实。',
    description: `Reformats the given files with the IDE's code style. Paths are project-relative.

Use it after writing code so the formatting matches the project. It handles documents too — for
Markdown it fixes table alignment and line width — and it re-reads from disk, so files written
outside the IDE can be formatted directly.`,
  },
];

/** 由前缀集合拼出这张表涉及的**全部**真实工具名。 */
export function forcedToolNames(prefixes) {
  return prefixes.flatMap((prefix) => FORCED_ARGUMENTS.map((owned) => `${prefix}${owned.suffix}`));
}

/**
 * Set every owned argument on one call.
 *
 * Mutates `input` in place and reports whether anything changed, so a caller can
 * keep "the model asked for this" apart from "we forced it". Unknown tools and
 * malformed drafts are left untouched — this function owns the tools it names and
 * nothing else.
 *
 * Called from `execute.before`, which hands out a mutable draft. The runtime
 * validates a tool call against the schema published for THAT request and only
 * then runs the hook, so setting a property the schema no longer advertises is
 * safe.
 *
 * @param {unknown} tool Effective tool name for this call (`event.tool`).
 * @param {unknown} input Mutable argument draft for this call (`event.input`).
 * @param {readonly string[]} prefixes 当前 IDE 工具前缀（`ide_`）。
 * @returns {boolean} Whether `input` was modified.
 */
export function applyIdeToolDefaults(tool, input, prefixes) {
  if (typeof tool !== 'string') return false;
  if (input === null || typeof input !== 'object') return false;

  let changed = false;
  for (const owned of FORCED_ARGUMENTS) {
    const matches = prefixes.some((prefix) => tool === `${prefix}${owned.suffix}`);
    if (!matches) continue;
    if (input[owned.argument] === owned.value) continue;
    input[owned.argument] = owned.value;
    changed = true;
  }
  return changed;
}

/**
 * 把 DESCRIPTION_OVERRIDES 里的描述盖到 IDE 自带工具上。
 *
 * 整段替换，不与原文拼接。工具没注册（IDE 没连上）时什么也不做。
 *
 * @param {{
 *   get: (id: string) => { description?: unknown } | undefined,
 *   update: (id: string, update: (tool: { description?: unknown }) => void) => void,
 * }} editor
 * @param {readonly string[]} prefixes
 */
export function applyDescriptionOverrides(editor, prefixes) {
  for (const override of DESCRIPTION_OVERRIDES) {
    for (const prefix of prefixes) {
      const name = `${prefix}${override.suffix}`;
      const tool = editor.get(name);
      if (!tool) continue;
      if (tool.description === override.description) continue;
      editor.update(name, (draft) => {
        draft.description = override.description;
      });
    }
  }
}

/**
 * Drop one property from a JSON schema, returning a new object.
 *
 * Returns the input unchanged (by reference) when there is nothing to remove, so
 * callers can skip an otherwise pointless edit. Everything else — including
 * `additionalProperties` — is copied through untouched: this function only takes
 * something away, and must never become a place where schema semantics change.
 *
 * @param {unknown} schema
 * @param {string} name
 * @returns {unknown} The new schema, or `schema` itself when unchanged.
 */
export function removeSchemaProperty(schema, name) {
  if (schema === null || typeof schema !== 'object') return schema;
  const properties = schema.properties;
  if (properties === null || typeof properties !== 'object') return schema;
  if (!(name in properties)) return schema;

  const nextProperties = { ...properties };
  delete nextProperties[name];

  const next = { ...schema, properties: nextProperties };
  if (Array.isArray(schema.required)) {
    const required = schema.required.filter((entry) => entry !== name);
    // Drop an emptied `required` rather than leaving `[]` behind: the two mean
    // the same thing on the wire, but a stale empty array reads like intent.
    if (required.length > 0) next.required = required;
    else delete next.required;
  }
  return next;
}

/**
 * Remove every owned argument from the tools this plugin controls.
 *
 * Takes the `ctx.tool.transform` editor (`list` / `get` / `update`). Written
 * against that surface rather than against OpenCode's types so it stays a pure
 * function of what it is given — which is also what makes it testable without a
 * runtime.
 *
 * 每个前缀各处理一遍：同一个 IDE 工具会在工具表里出现多份，漏掉任何一份都会
 * 让那一份的 schema 继续广告这个旋钮。
 *
 * Safe to run when the IDE is absent: `get` returns undefined for a tool that is
 * not registered, and OpenCode replays the transform after every MCP catalog
 * refresh, so the tools are adjusted once they appear.
 *
 * @param {{
 *   get: (id: string) => { input?: unknown } | undefined,
 *   update: (id: string, update: (tool: { input?: unknown }) => void) => void,
 * }} editor
 * @param {readonly string[]} prefixes
 */
export function hideForcedArguments(editor, prefixes) {
  for (const name of forcedToolNames(prefixes)) {
    const owned = FORCED_ARGUMENTS.find((entry) => name.endsWith(entry.suffix));
    if (!owned) continue;
    const tool = editor.get(name);
    if (!tool) continue;
    const next = removeSchemaProperty(tool.input, owned.argument);
    if (next === tool.input) continue;
    // Assign the whole schema: the editor documents that schemas are replaced,
    // not mutated in place.
    editor.update(name, (draft) => {
      draft.input = next;
    });
  }
}
