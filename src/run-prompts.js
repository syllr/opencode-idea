// 运行 / 配置管理 / workflow 三类提示词命令的正文。
//
// 和 `remote/prompts.js` 分开：那边是「远程机器」的三个命令，这里是「IDE 里跑什么」与
// 「可重复流程怎么固化成 skill」。
//
// 所有 IDE 工具名都走 `ideTool()`（Code Mode 下是 `tools.ide.<tool>`），不要手写裸名。

import {ideTool} from './remote/prompts.js';

const list = ideTool('list_run_configurations');
const inspect = ideTool('inspect_run_configuration');

/**
 * 把用户原话附在末尾；没给就要求先问清楚。
 *
 * @param {string} ask
 * @param {string} fallback
 */
function withRequest(ask, fallback) {
    return ask ? `${fallback}\n\n用户本次的要求：${ask}` : fallback;
}

/**
 * `/run-service`：运行 service 类型。
 *
 * @param {string} request
 */
export function runServicePrompt(request) {
    const run = ideTool('run_service');
    const restart = ideTool('restart_service');
    const stop = ideTool('stop_service');
    const status = ideTool('service_status');
    const running = ideTool('list_running_services');
    return [
        `【运行 service】都走 IDE 工具。`,
        '',
        `1. 配置名不确定 → 先调 ${list}({ kind: "service" })；要看全貌用 ${inspect}。配置名从列表里选。`,
        `2. 启动 → ${run}({ runConfig })`,
        `   · 只等「启动被触发」，进程起没起以 \`${status}\` 为准`,
        '   · 已在跑 → `ALREADY_RUNNING`（**不杀进程**）；确实要替换用 `force: true`，或显式调用 restart',
        `3. 状态 / 停止 → ${status}、${running}；停止用 ${stop}`,
        '4. 显式重启（会杀旧实例）→ 只在用户要求或改完代码需要重启时用',
        '5. 没有合适的配置 → 用 `/run-service-manager` 建',
        '',
        withRequest(
            request.trim(),
            '用户这次没有说要跑哪个 service。先调列表（kind: "service"）给出候选，问清楚再运行。',
        ),
    ].join('\n');
}

/**
 * `/run-job`：运行 job 类型。
 *
 * @param {string} request
 */
export function runJobPrompt(request) {
    const run = ideTool('run_job');
    const status = ideTool('job_status');
    const stop = ideTool('stop_job');
    const running = ideTool('list_running_jobs');
    return [
        '【运行 job】跑一次就退出：构建 / 测试 / 迁移这一类别。',
        '',
        `1. 配置名不确定 → 先调 ${list}({ kind: "job" })；要看全貌用 ${inspect}。配置名从列表里选。`,
        `2. 运行 → ${run}({ runConfig })`,
        '   · 最多等 300s：退出就返回 `exitCode` 与输出',
        '   · 还在跑 → `RUNNING` + `runID`：**立刻再调同一个工具并传 `runID`**（每次同样等 300s，进程一退立刻返回），',
        '     继续用同一个 runID 续等；结果已返回后再传同一个 runID 会被拒绝',
        `3. 状态 / 停止 → ${status}、${running}；停止用 ${stop}`,
        '4. 已在跑默认返回 `ALREADY_RUNNING`（不杀正在跑的构建）；确实要替换用 `force: true`',
        '5. 没有合适的配置 → 用 `/run-job-manager` 建',
        '',
        withRequest(
            request.trim(),
            '用户这次没有说要跑哪个 job。先调列表（kind: "job"）给出候选，问清楚再运行。',
        ),
    ].join('\n');
}

/**
 * 三个 manager 的共同骨架。
 *
 * @param {{ kind: string, label: string, toolKind: string, extra: string[] }} spec
 * @param {string} request
 */
function managerPrompt(spec, request) {
    return [
        `【${spec.label}配置管理】增 / 删 / 改 run configuration；先查重，再改文件，最后 inspect。`,
        '',
        `1. 摸清现状：${list}({ kind: "${spec.toolKind}" })，再用 ${inspect} 看候选的全貌；`,
        '   名字文法 `base@env`（本机配置不带 `@env`）。',
        '2. 增 / 改：加载 `run-config-manager` skill，按它的类型模板直接读写 `.run/<名字>.run.xml`',
        ...spec.extra.map((line) => `   · ${line}`),
        '3. 删：先确认没有引用它的 workflow / Before launch，再**问用户**；确认后删文件。',
        '   IDE 对删除不一定热更新，列表里还挂着就让用户重启 IDE 或在 IDE 里删掉。',
        `4. 每次改完 → ${inspect}：\`typeKnown\` / \`canRun\` / \`warnings\` 都干净才算完成；`,
        '   要验证能跑就真跑一次（需要用户授权），别只停在文件写好了。',
        '5. 操作知识（跑前跑后、热加载、谁可以触发）固化到 workflow：用 `/workflow-manager` 建。',
        '',
        withRequest(
            request.trim(),
            `用户这次没有说要管理哪个 ${spec.kind} 配置。先列出候选并问清楚是新建、修改还是删除。`,
        ),
    ].join('\n');
}

/** @param {string} request */
export function serviceManagerPrompt(request) {
    return managerPrompt(
        {
            kind: 'service',
            label: 'service ',
            toolKind: 'service',
            extra: [
                'service 常驻：在 `<envs>` 里加 `IDEA_MCP_ENHANCE_SERVER_RUN_CONFIG=true`，否则会被当成 job',
                '类型照旧：shell / npm / node / maven / gradle / python / go',
            ],
        },
        request,
    );
}

/** @param {string} request */
export function jobManagerPrompt(request) {
    return managerPrompt(
        {
            kind: 'job',
            label: 'job ',
            toolKind: 'job',
            extra: [
                'job 跑完即退：**不要**加 `IDEA_MCP_ENHANCE_SERVER_RUN_CONFIG`',
                '类型照旧：shell / npm / node / maven / gradle / python / go',
            ],
        },
        request,
    );
}

/** @param {string} request */
export function dockerManagerPrompt(request) {
    return managerPrompt(
        {
            kind: 'docker',
            label: 'docker ',
            toolKind: 'docker',
            extra: [
                '`type="docker-deploy"`，`server-name` 用 IDE 里的 Docker server，`sourceFilePath` 相对项目根',
                '只固定部署部分服务时才在配置里写 `services`；否则留给 `tools.ide.run_docker` 按次覆盖',
                '需要先构建的产物挂 Before launch，不要塞进 compose',
            ],
        },
        request,
    );
}

/**
 * `/workflow`：列出 / 执行 workflow skill。
 *
 * @param {string} request
 */
export function workflowPrompt(request) {
    return [
        '【执行 workflow】workflow 是 `.opencode/skills/workflow-*` 里的 skill：一串按顺序执行的步骤，',
        '可以只用 shell，也可以在中间调用 IDE 的 run 工具或 remote_*。',
        '',
        '1. 名字不确定 → 先看当前可用的 skills 里 `workflow-*` 的，把候选列给用户选。',
        '2. 选定后**先读它的触发与授权**（description 前缀 + 正文四行），再加载：',
        '   · `[仅用户]` → **不要执行**，说明这是人工流程，可以列出步骤 / 检查前置；',
        '   · `[需授权]` → 本次运行前必须拿到用户明确授权（或本会话已授权），否则停；',
        '   · `[AI 可触发]` → 满足场景直接执行。',
        '3. 执行时**严格按它的步骤**，任一步失败即停；不要自己加步骤、不要绕开它。',
        '4. 步骤里出现 run config：用 `tools.ide.run_service` / `tools.ide.run_job` / `tools.ide.run_docker`，',
        '   遵守各自语义（`runID` 续等、`ALREADY_RUNNING`、docker 不能取消）。',
        '5. 没有合适的 workflow → 用 `/workflow-manager` 建，不要临场编一套步骤。',
        '',
        withRequest(
            request.trim(),
            '用户这次没有说要用哪个 workflow。先列出当前可用的 workflow-* 让用户选。',
        ),
    ].join('\n');
}

/**
 * `/workflow-manager`：增删改 workflow skill。
 *
 * @param {string} request
 */
export function workflowManagerPrompt(request) {
    return [
        '【workflow 管理】增 / 删 / 改 `.opencode/skills/workflow-<名>/`（加载 `workflow-manager` skill）。',
        '',
        '1. 先看现有 `workflow-*` 查重；同一件事已有就改它，不新开 v2。',
        '2. **先问触发与授权**（不能猜）：触发场景、谁能触发（AI 可触发 / 需授权 / 仅用户）、',
        '   授权方式（每次 / 本会话一次）、前置判断。写进 description 前缀与正文四行，两处必须一致；',
        '   没写清就不落盘。',
        '3. 增 / 改：新建按 `assets/SKILL.template.md` 的标题层级与结构写；已有栏目式 workflow 可保留栏目骨架，但必须保留触发四行与 description 前缀，正文只写步骤。',
        '   · description 必须加引号或块标量（`"[需授权] ..."` 或 `>-`），避免 `[` 开头被 YAML 当数组。',
        '   · 脚本语言按项目与目标平台选择（Node / PowerShell / POSIX shell 均可）；每一步可以是脚本、命令、一次工具调用或一组动作，步骤数不固定。',
        '   · 涉及 run config 的步骤只写**配置名**，字段用 `tools.ide.list_run_configurations` /',
        '     `tools.ide.inspect_run_configuration` 现读，不抄进 workflow。',
        '   · 操作知识写在这里：跑前跑后、就绪判据、热加载、谁可以触发、失败怎么处理。',
        '4. 删：**先问用户**，确认后再删整个 `workflow-*` 目录，不留占位。',
        '5. 写完把 workflow 名字、触发档位与用途告诉用户；能被 `/workflow` 找到才算完成。',
        '',
        withRequest(
            request.trim(),
            '用户这次没有说要建 / 改 / 删哪个 workflow。先说明要固化的流程，并列出已有候选。',
        ),
    ].join('\n');
}

/** 用户看到的简短提示（`metadata.displayText`）。 */
export const RUN_SERVICE_DISPLAY = `【运行 service】已切到 ${ideTool('run_service')}；没指定配置时会先问你。`;
export const RUN_JOB_DISPLAY = `【运行 job】已切到 ${ideTool('run_job')}；没指定配置时会先问你。`;
export const SERVICE_MANAGER_DISPLAY = '【service 配置管理】增 / 删 / 改 run configuration；先查重再动手。';
export const JOB_MANAGER_DISPLAY = '【job 配置管理】增 / 删 / 改 run configuration；先查重再动手。';
export const DOCKER_MANAGER_DISPLAY = '【docker 配置管理】增 / 删 / 改 run configuration；先查重再动手。';
export const WORKFLOW_DISPLAY = '【执行 workflow】已切到 workflow-* skill；没指定时会先列出候选。';
export const WORKFLOW_MANAGER_DISPLAY = '【workflow 管理】增 / 删 / 改 workflow-* skill；先查重再动手。';
