// 三条"提示词命令"的正文：`/remote-shell`、`/docker-deploy` 与 `/remote-files`。
//
// 它们不执行任何东西，只往会话里注入一段规则，让模型走本插件的 remote_* 工具，
// 而不是自己拼 ssh / scp。和 `~/.config/opencode/commands/readonly.md` 是同一个思路，
// 区别只是注册在插件里（跟着包分发，不需要用户再放一个 md 文件）。
// hosts.json / deployment 的完整流程归 `remote-file-manager` skill，这里只留模式切换。

/**
 * IDE 工具在 Code Mode 里的调用路径。
 *
 * 插件把 IDE 侧 MCP server 固定注册成 `ide`，并且开启了 `codemode` —— 模型只能通过
 * `execute` 里的 `tools.ide.<tool>` 访问它们，不存在 `ide_<tool>` 这种扁平名字。
 * 本插件自己的 `remote_*` 工具仍是普通工具。写提示词时一律走这里，不要手写裸名：
 * 两种名字混用会让模型去调一个根本不存在的工具。
 */
export const IDE_TOOL_PREFIX = 'ide.';

/** @param {string} name */
export const ideTool = (name) => `tools.${IDE_TOOL_PREFIX}${name}`;

/**
 * `/remote-shell` 注入的提示词：只负责远程命令，不碰文件同步 / 部署。
 *
 * @param {string} request 命令后面跟的原始文本（可能为空）
 */
export function remoteShellPrompt(request) {
    const ask = request.trim();
    return [
        '【远程执行】本次会话的远程命令一律走本插件的工具，不要用 shell 里的 ssh / scp / rsync。',
        '',
        '1. 服务器名不确定 → 先调 remote_list_servers（列出 IDE / 项目 / 全局三层，带来源）',
        '2. 跑命令 → remote_shell(server, command)，需要目录就传 workingDirectory',
        '   · 每条命令是独立 SSH 连接：cd / export 不跨命令保留',
        '   · 返回里带了 runID（且没有 exitCode）说明命令还在远端跑：**不要 sleep、不要等**，',
        '     直接再调 remote_shell 并传 runID；服务端按 500ms → 1s → 2s 退避等待，命令一结束立刻返回。',
        '   · 返回里出现 exitCode = 命令**已经结束**，结果给全了：**不要再用这个 runID 调用**。',
        '     不要重跑同一条命令，进程不会因为这次超时被杀',
        '   · **不要用固定 sleep 当等待**：同步接口直接执行，不要 & 到后台；等状态就把条件判断和',
        '     sleep 0.5 写进同一条命令，命中终态就 break；超时只作为失败上界，不猜秒数',
        '   · 常驻命令（docker run 不带 -d、compose up、tail -f、前台 server）不要直接跑：',
        '     看已在跑的服务用 docker exec，要后台就 nohup … > 日志 2>&1 & 再单独读日志',
        '   · & 只加在最后一条命令上：`a && b && nohup c &` 会把整条链扔进后台，后面的命令和它抢时序',
        '3. 名字传错时工具会列出全部候选，按列表重新调用，不要猜',
        '',
        ask
            ? `如果用户没有指定服务器或要执行的命令，先问清楚再调用，不要自己挑一台。\n\n用户本次的要求：${ask}`
            : '用户这次没有说要在哪台机器上做什么。先问清楚：服务器是哪台、要执行的命令是什么，再调用工具。',
    ].join('\n');
}

/**
 * `/docker-deploy` 注入的提示词：部署走 IDE 的 `ide_run_docker`。
 *
 * @param {string} request
 */
export function dockerDeployPrompt(request) {
    const ask = request.trim();
    const list = ideTool('list_run_configurations');
    const inspect = ideTool('inspect_run_configuration');
    const run = ideTool('run_docker');
    const status = ideTool('docker_status');
    const compose = ideTool('list_compose_projects');
    return [
        `【Docker 部署】本次部署走 IDE 的 ${run}，不要自己拼 ssh / docker compose。`,
        '',
        `1. 配置名不确定 → 先调 ${list}({ kind: "docker" })；要看一条配置的 server / compose 文件 / 服务子集，`,
        `   用 ${inspect}。不要猜配置名。`,
        '   · 列表为空时**不要停**：先确认 IDE 里配了 Docker server（SSH），再按 `run-config-manager` 的',
        '     docker-compose 模板建 `.run/<app>@<env>.run.xml`（`type="docker-deploy"` + `server-name` +',
        '     `sourceFilePath`），写完用 `' + inspect + '` 静态检查（typeKnown / canRun / warnings），通过后再部署。',
        '2. 触发前自检：配置是 docker-deploy、Docker server 已连接、compose 文件存在。',
        '   · 只想部署部分服务：传 `services: ["web","sleeper"]` —— 只作用于**本次调用的副本**，',
        '     不会新建或持久化 run configuration；不传 = 用配置自己的选择，`[]` = 所有服务。',
        '3. **代码发布用 `build: true`**：`' + run + '({ runConfig: "…", services?: [...], build: true })`',
        '   · build=true：IDE 同步 compose 构建上下文（按 .dockerignore 裁剪）→ Compose 构建有 `build:` 段的服务（含其 `depends_on` 依赖）→ up',
        '   · build 默认 false = `--no-build`：只重启已有镜像，源码不会被同步/构建。',
        '     日志里出现 `up --no-build` 只说明这次没构建，**不**表示 docker-deploy 不能构建。',
        '   · 不要用 `upload_deployment` + 远端 `docker compose build` 代替；部署的源码同步和构建',
        '     由 docker-deploy 自己完成，只改代码时一条 `build: true` 调用就够。',
        `4. 部署 → ${run}({ runConfig: "…", services?: ["web", "sleeper"], build: true })`,
        '   · 最多等 15s：到终态返回 `DEPLOYED` / `FAILED`；还在跑返回 `DEPLOYING` + `runID`',
        `   · 拿到 \`runID\` 就**立刻再调** ${run} 并传同一个 \`runID\`；插件在服务端按 500ms → 1s → 2s → 4s → 8s 退避，`,
        '     **不要 sleep、不要重跑、不要新起一次部署**；结果已返回后再传同一个 runID 会被拒绝',
        '   · 同一配置已在部署 → `ALREADY_DEPLOYING` + 它的 `runID`；Docker 部署**不能取消**（没有 force）',
        `5. 看状态 / 排查 → ${status}({ runConfig })、${compose}({})`,
        '   · 部署长时间停在 DEPLOYING、远端没有容器：多半是 Docker-over-SSH 连接断了，',
        '     让用户重启 IDE（或先在 Services 面板重连 Docker server）',
        '   · **`tools.ide.*` 不存在 / 报 not available**：是 IDE MCP 连接断了（IDE 重启、插件重装），',
        '     用 `/open-in-ide` 重连或等自动重连；**不是 Docker server 断了**，重连 Docker server 不解决',
        '6. 只要文件同步、不部署 → 用 `/remote-files`（上传 ≠ 部署）',
        '',
        ask
            ? `用户没有指定配置名时先问清楚，不要自己挑一条。\n\n用户本次的要求：${ask}`
            : `用户这次没有说要部署哪个配置。先调 ${list}(kind: "docker") 列出候选；` +
                '列表为空就按第 1 条建配置，问清楚应用名与环境，不要自己编一个名字。',
    ].join('\n');
}

/**
 * `/remote-files` 注入的提示词：只做文件上传 / 下载，不启动、不重启远端进程。
 *
 * @param {string} request
 */
export function remoteFilesPrompt(request) {
    const ask = request.trim();
    return [
        '【远程文件同步】本次只做文件上传 / 下载，不启动、不重启远端进程。',
        '',
        '1. deployment 名不确定 → 先调 remote_list_servers（每条 mapping 显示 本地 ↔ 远程）',
        `2. 上传 → ${ideTool('upload_deployment')}；下载 → ${ideTool('download_deployment')}`,
        '3. 上传 / 下载是同步调用：工具会一直等到 IDE 的传输任务结束才返回，返回后直接看 state（DONE / FAILED / CANCELLED）和 files / failed',
        '4. 同一 deployment 同时只有一个传输；已在跑时默认先等它传完，再传本次的，不会叠出两条并行传输',
        '5. 想立刻用新内容替换正在跑的传输就传 force: true：工具会先取消旧的、等它停下，再起新的',
        '6. IDE 按自己的 Deployment 缓存决定传哪些文件（speculative 模式下可能重传未变化文件），Excluded Paths 由 IDE 应用；目标端多余文件保留',
        '7. 远端根目录不存在时 IDE 不会自动创建：先用 remote_shell 建目录，再上传',
        '8. 要部署（构建 + 启动容器）用 /docker-deploy，不要用这个命令',
        '9. 部署的源码同步 / 构建由 docker-deploy 自己做，上传不是部署的前置步骤；这两个工具只用于独立的文件同步',
        '',
        ask
            ? `如果用户没有指定要同步的 deployment，先问清楚再调用，不要自己挑一条。\n\n用户本次的要求：${ask}`
            : '用户这次没有说要同步哪一条 deployment。先调 remote_list_servers 列出候选，问清楚是哪一条、上传还是下载，再动手。',
    ].join('\n');
}

/** 用户看到的简短提示（`metadata.displayText`）。 */
export const REMOTE_SHELL_DISPLAY = '【远程执行】已切到 remote_shell；没指定服务器或命令时会先问你。';
export const DOCKER_DEPLOY_DISPLAY =
    `【Docker 部署】已切到 ${ideTool('run_docker')}；没指定 docker-deploy 配置时会先问你。`;
export const REMOTE_FILES_DISPLAY = `【远程文件同步】已切到 ${ideTool('upload_deployment')} / ${ideTool('download_deployment')}；没指定 deployment 时会先问你。`;
