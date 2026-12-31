## IDE 工具

- **IDE 工具在 Code Mode 里**：只能通过 `execute` 里的 `tools.ide.<tool>` 调用
  （例如 `tools.ide.run_job({ runConfig: "build" })`），不存在 `ide_<tool>` 这种扁平工具。
- **IDE 工具补原生工具做不到的**：`tools.ide.get_symbol_info`（按已知位置读取解析后的声明、签名、类型与文档，
  包括 Javadoc / `@contract`；位置先用 CodeGraph 或 grep 找到）、`tools.ide.rename_refactoring`、`tools.ide.lint_files` /
  `tools.ide.get_file_problems`、`tools.ide.build_project`、`tools.ide.reformat_file`。IDE 工具只作用于当前项目。
- **校验**：改一处收尾跑一次 `tools.ide.lint_files`；改一大片 / 动接口 / 动依赖，全部改完跑一次
  `tools.ide.build_project`；全仓检查只在最后跑一次。
- **Run configuration 按「跑起来是什么」分三类**，各有自己的工具：
  - **service**（常驻进程）：`tools.ide.run_service` / `tools.ide.restart_service` / `tools.ide.stop_service` / `tools.ide.service_status`；
  - **job**（跑完即退）：`tools.ide.run_job` / `tools.ide.stop_job` / `tools.ide.job_status`；
  - **docker**（`docker-deploy` 配置）：`tools.ide.run_docker` / `tools.ide.docker_status`。
  `tools.ide.list_run_configurations` 列配置（可按 `kind` 过滤），`tools.ide.inspect_run_configuration` 看一条的全貌。
- **job / docker 是「先拿 runID 再续等」**：每次最多等 300s；没结束就返回 `RUNNING` / `DEPLOYING` + `runID`。
  拿到 `runID` **立刻再调同一个工具**并传回去，同样是 300s 窗口、进程一结束就立刻返回；不要 sleep、不要重跑。
  结果已返回后再传同一个 `runID` 会被拒绝。
- **已在跑 / 已在部署**：`tools.ide.run_service` 返回 `ALREADY_RUNNING`（不杀进程；`force: true` 才停旧起新）；
  `tools.ide.run_docker` 返回 `ALREADY_DEPLOYING` + 该部署的 `runID`。**Docker 部署没有 force，不能取消。**
- **Docker 部署的粒度**：`tools.ide.run_docker(runConfig, services?)` 的 `services` 只作用于**本次调用的副本**
  （`["web","sleeper"]` 只部署这两个服务；`[]` = 全部；不传 = 用配置自己的选择），不会新建或持久化配置。
- **代码发布 → `tools.ide.run_docker({ runConfig, services?, build: true })`**：docker-deploy 自己按
  compose 的 `build:` 段同步构建上下文（按 `.dockerignore` 裁剪）、构建镜像并 `up`。源码由这次调用
  同步，**不需要另做 upload**。`build` 默认 false 只是 `--no-build`、复用现有镜像；日志里的
  `up --no-build` **不代表** docker-deploy 不能构建。`services` 同时收敛构建范围，但会连带构建 /
  重建它的 `depends_on` 依赖。**不要**用 `tools.ide.upload_deployment` + 远端 `docker compose build` 代替部署。
- **只同步文件（不部署）→ `tools.ide.upload_deployment` / `tools.ide.download_deployment`。** 部署会同步构建上下文、
  构建并重建容器；只同步文件用 upload。
- **增删改 run configuration** 走 `run-config-manager` skill：直接读写项目 `.run/*.run.xml`，
  写完 `inspect` 检查、再真跑。三种形态各有管理命令：`/run-service-manager`、`/run-job-manager`、
  `/run-docker-manager`。
- **可重复流程**（构建、发布、迁移、批处理）固化成 `workflow-*` skill，用 `/workflow` 执行；
  跑前跑后、热加载、谁可以触发这些操作知识写在 workflow 里。
- **Before launch 是独立 Run 会话**：构建 / 另一个配置先跑，通常几秒就结束，之后列表里只剩父配置。
  **列表里看不到构建 ≠ 没执行** —— 构建的日志与退出码直接在这些工具的返回里（`beforeRunTasks[]`，
  含 `output` 尾部预览与 `exitCode`）；要看多次历史，用 `tools.ide.inspect_run_configuration` 的
  `beforeRunTasks[].recentRuns[]`（最多 3 条，最近一次是 `[0]`）。不用去临时目录按时间猜。
- 启动 / 停止 service / job、部署 Docker 都用上面的 IDE 工具，不要自己拼 `nohup` / `docker run`。
