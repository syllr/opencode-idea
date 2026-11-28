---
name: run-config-manager
description: "管理本项目的 run configuration：新建 / 修改 / 删除 / 改名都直接读写项目 `.run/<名字>.run.xml`，写完用 `tools.ide.inspect_run_configuration` 做静态检查，必要时再真跑一次。覆盖三种形态：service（常驻）、job（跑完即退）、docker（`docker-deploy`：compose / Dockerfile / image）。创建 / 修改 / 删除 run configuration、处理 Before launch 与构建产物时使用；Docker server 取自 IDE 的 Docker/SSH 配置；`hosts.json` 与文件同步归 `remote-file-manager`；跨步骤的操作知识（跑前跑后、热加载、授权）归 `workflow-manager`。"
---

# run-config-manager — 读写 `.run/`

一条配置就是项目根 `.run/<名字>.run.xml` 里的一个文件：新增、修改、改名、删除都是直接改文件。

## 边界与联动

| 要做的事 | 归谁 |
|---|---|
| `.run/*.run.xml` 的增 / 删 / 改、Before launch、构建产物 | **本 skill** |
| `hosts.json` 的 server / deployment、IDE Deployment 面板、`tools.ide.upload_deployment` / `download_deployment` | `remote-file-manager` |
| 跑前跑后、热加载、谁能触发、失败处理 | `workflow-manager`（固化成 `workflow-*`） |

联动只有一种：容器**依赖远端文件**时，先用 `remote-file-manager` 建 deployment 并 `tools.ide.upload_deployment`，
再用本 skill 的 `docker-deploy` 配置部署。

IDE 侧只有读和跑：`tools.ide.list_run_configurations` 列出现有配置（可按 `kind` 过滤），
`tools.ide.inspect_run_configuration` 看一条的全貌，`tools.ide.run_service` / `tools.ide.run_job` 起 service / job，
`tools.ide.run_docker` 部署 docker 配置，`tools.ide.service_status` / `tools.ide.job_status` / `tools.ide.docker_status`
看结果。连 `tools.ide.list_run_configurations` 都调不到，说明项目还没接入 IDE，让用户执行 `/open-in-ide`；
在那之前不要手写文件假装做完。

**选哪条工具由形态决定**：service → `tools.ide.run_service`（在跑就返回 `ALREADY_RUNNING`，`force: true` 才停旧起新）、
job → `tools.ide.run_job`（等退出并回 `exitCode`）、docker → `tools.ide.run_docker`。项目侧只需要记这一条。

job / docker 是「先拿 runID 再续等」：第一次最多等 15s，没结束返回 `RUNNING` / `DEPLOYING` + `runID`；
拿到 `runID` 就立刻再调同一个工具并传回去，插件按 500ms → 1s → 2s → 4s → 8s 退避 —— 不要 sleep、不要重跑。

下面两条是完整路径：本地配置，和 Docker 部署配置。

## 本地配置：从零到能跑

1. **摸清现状**。读 `.run/*.run.xml`，再用 `tools.ide.list_run_configurations` 列一遍 ——
   它会带出 IDE 自己存储里、翻文件看不到的配置。
   查重按 `(base, env)` 比：远端配置两段都要相同，本机配置只看 `base`，同一个 base 做同一件事才算重复。
2. **写文件**。照 [支持矩阵](#支持矩阵)里对应类型的模板写 `.run/<名字>.run.xml`；名字按下面的命名文法
   （本机配置不写 `@env`）。模板里没有的字段不要写：`type` 写错 IDE 会静默忽略整个文件，字段名写错会静默用默认值，都不报错。
3. **静态检查**。`tools.ide.inspect_run_configuration`：报 unknown 是文件没被 IDE 加载（`type` / 文件名不对，
   IDE 有 1–2 秒延迟）；`typeKnown: false` 是类型 id 写错；`warnings` 非空或 `options` 缺字段是字段名写错。
4. **真跑**。按形态选：service 用 `tools.ide.run_service`（只等触发，起没起看 `tools.ide.service_status`）；
   job 用 `tools.ide.run_job`（等退出并回 `exitCode`；超过 15s 返回 `runID`，拿着它继续调）。
## Docker 部署配置（`docker-deploy`）：从零到能跑

`type="docker-deploy"` 是一条 **Deploy to Docker** 配置：源是 Docker Compose / Dockerfile / Docker Image，
由 IDE 在目标 Docker server 上执行部署。它**不产生 Run 内容**（没有进程、没有 exit code），结果用
`tools.ide.run_docker` 拿。

1. **确认 Docker server**。`server-name` 取自 IDE 里配置好的 Docker server（SSH 或本地）。
   缺 server 就请用户在 IDE 里加，不要编名字。compose 构建上下文的源码由 `run_docker({ build: true })`
   同步；只有容器运行期挂载的额外文件才用 `remote-file-manager` 同步，不要先上传源码。
   前置判断：`tools.ide.*` 全部不可用 = **IDE MCP 连接**断了，用 `/open-in-ide` 重连（重连 Docker server
   不解决）；`tools.ide` 在、只有 Docker 报连接错误 = Docker server 断了，在 Services 面板重连。
2. **产物型应用先建构建配置**（可选）。需要先打包前端 / 编译二进制时，建 `{应用}-build@{env}`，
   产物落进 compose 的构建上下文；compose 自己的 `build:` 在 `run_docker({ build: true })` 时由
   Compose 执行，Before launch 只负责 compose 之外的产物。
3. **写部署配置**。`{应用}@{env}`，模板见 [docker-compose](assets/types/docker-compose.md)：
   `type="docker-deploy"`、`factoryName="docker-compose.yml"`、`server-name`、`sourceFilePath`（相对项目根）。
   服务子集**不要**为每种组合各写一条配置：需要时用 `tools.ide.run_docker({ runConfig, services: [...] })`
   按次覆盖（只作用于本次调用的副本，不落盘）。确实要固定子集时才在 `<settings>` 里写 `services` 列表。
4. **静态检查**。`tools.ide.inspect_run_configuration`：`typeKnown` / `canRun` / `warnings`；
   docker 配置的 `options` 里能看到 `sourceFilePath`（以及显式写了的 `services`）。
5. **部署**。代码发布用 `tools.ide.run_docker({ runConfig, services?, build: true })`：
   - `build: true` 会同步 compose 构建上下文（按 `.dockerignore` 裁剪）、构建有 `build:` 段的服务
     （含选中服务的 `depends_on` 依赖）并 `up`；
   - `build` 默认 false = `--no-build`，只重启已有镜像；日志里的 `up --no-build` 不代表不能构建；
   - 最多等 15s：`DEPLOYED` / `FAILED`，或 `DEPLOYING` + `runID`；
   - 拿到 `runID` 就立刻再调并传回去（500ms → 1s → 2s → 4s → 8s 退避），不要 sleep、不要重跑；
   - 同一配置已在部署 → `ALREADY_DEPLOYING` + 它的 `runID`；**Docker 部署不能取消**（没有 force；
     `upload_deployment` 的 `force` 是取消文件传输，不是 Docker 部署）；
   - 失败先看返回里的 `Deployment output (tail)`。出现 `only one connection allowed` / `healthcheck failed`
     是 Docker-over-SSH 的并发构建限制，按模板对应一节减少并发，不要改 compose；
   - 部署会改动目标机器，**必须用户当场授权**才触发；没授权就停在 inspect 通过。

## build 还是 server：`IDEA_MCP_ENHANCE_SERVER_RUN_CONFIG`

`tools.ide.run_service` / `tools.ide.run_job` 对两种配置的行为不同：

| 配置 | 行为 | 怎么标 |
| --- | --- | --- |
| **build**（构建脚本、测试、迁移：跑完就退；工具返回的 `runKind` 是 `job`） | 等到进程退出，返回 `exitCode` 与完整输出 | **缺省就是 build / job**，不用标 |
| **server**（dev server、长驻进程：永不退出） | 只等启动被**触发**就返回（`triggered: true` + `started: null`），进程起没起自己退避查 | 在配置的 `<envs>` 里加 `IDEA_MCP_ENHANCE_SERVER_RUN_CONFIG=true` |

```xml
<envs>
  <env name="IDEA_MCP_ENHANCE_SERVER_RUN_CONFIG" value="true" />
</envs>
```

- 变量名只标注**例外的那一类**（server）：不写就是 build，和缺省语义同向，读的时候不用取反。
- `false` / `0` / `no` / `off` 会被当成 build —— 标记可以留着，临时想按 build 跑时不用删配置。
- 为什么写在 `<envs>` 里：它是配置类型**自己序列化**的字段，IDE 改配置、点 OK 都不会丢。
  自定义 `<option>` 不行 —— 平台每次保存都从空元素重拼，未知标签会**静默消失**。
- 代价：这个变量会真的注入进程环境；好处是它在 IDE 的 Environment variables 字段里**可见可编辑**。
- `docker-deploy` 不用标：它不产生 Run 内容，也不按 build / server 区分。
- 判错的代价不对称：build 误判成 server 只是少等一次；server 误判成 build 会白等满 300 秒才返回。

## 命名文法：`base@env`

| 段 | 位置 | 取值 |
| --- | --- | --- |
| `base` | 必填 | 配置本体，**不含 `@`**。默认就是**应用名**（`console-web`、`aidata`）；只有同一个应用需要多条配置时才加用途（见下） |
| `env` | 最后一段，**只有远端配置才写** | 部署到哪台服务器：Docker 配置用 IDE 的 Docker server 名；其他远端配置用 `hosts.json` 的 server 名 |

`env` 只表示**远端目标机器**：

- `aidata@mbp` / `aidata@handwrite` —— 同一套应用部署到两台服务器，各一条
- `console-web` —— **本机配置不写 env**，不管当前是 Mac 还是 Windows

**用途后缀只给「同一应用的额外配置」用**，最常见的就只有一条：挂进 Before launch 的构建配置必须叫
`{应用}-build@{env}`，否则和部署那条分不清。部署配置本身就用应用名，不必造 `-deploy`。

**本机配置不需要 `@env`**：脚本本身要求跨 OS 行为一致（见 [node](assets/types/node.md#构建脚本before-launch-用)），
同一份配置在哪台电脑上都能跑，加个后缀只会让同一个 base 分裂成好几条。

`@env` 也管整条部署链：Before launch 里挂的构建配置要带 `@env`，而且 build / deploy / 迁移脚本用**同一个 env**。

## 支持矩阵（一个类型一份模板）

| 类型 | `type` id | 模板 |
| --- | --- | --- |
| **Docker 部署** | `docker-deploy` | [docker-compose](assets/types/docker-compose.md) |
| Shell Script | `ShConfigurationType` | [shell](assets/types/shell.md) |
| Maven | `MavenRunConfiguration` | [maven](assets/types/maven.md) |
| Gradle | `GradleRunConfiguration` | [gradle](assets/types/gradle.md) |
| npm / yarn / pnpm | `js.build_tools.npm` | [npm](assets/types/npm.md) |
| Python | `PythonConfigurationType` | [python](assets/types/python.md) |
| Go Build | `GoApplicationRunConfiguration` | [go-build](assets/types/go-build.md) |
| Node.js | `NodeJSConfigurationType` | [node](assets/types/node.md) |

## 路径：本地 vs 服务端

两条规则，一句话：

- **本地路径**：配置里指向项目文件的，一律写 `$PROJECT_DIR$`（或它的子目录）。每个开发者机器上项目位置不同，
  写死绝对路径别人 clone 下来就是错的。
- **服务端路径**：远端只有一份，写绝对路径。IDE 宏在远端不会被展开 —— 写 `$USER_HOME$` 等于写了一个
  名字就叫 `$USER_HOME$` 的目录。

哪些字段属于哪边：

| 位置 | 属于 | 写法 |
| --- | --- | --- |
| shell 的 `SCRIPT_PATH` / `SCRIPT_WORKING_DIRECTORY` | 本地 | `$PROJECT_DIR$/…` |
| npm 的 `package-json`、node 的 `path-to-js-file` / `working-dir` | 本地 | `$PROJECT_DIR$/…` |
| maven `workingDirPath`、gradle `externalProjectPath`、python `SCRIPT_NAME` / `WORKING_DIRECTORY`、go `filePath` / `working_directory` | 本地 | `$PROJECT_DIR$/…` |
| docker-deploy 的 `sourceFilePath` | 本地 | **相对项目根**（如 `docker/compose.yml`） |
| `hosts.json` 的 `deployments[].localPath` | 本地 | **相对项目根，且只用 `/`**（IDE 部署的规则，不写绝对路径） |
| `hosts.json` 的 `deployments[].deployPath` | 服务端 | 绝对路径 |

## 硬性契约

1. **落盘位置固定**：`.run/<名字>.run.xml`，项目级共享配置，跟仓库走。
2. **XML 骨架不能少**：`<component name="ProjectRunConfigurationManager">`、`<configuration …>` 和结尾的
   `<method v="2" />`（挂 Before launch 时换成带 `RunConfigurationTask` 的 `<method v="2">…</method>`）。
3. **改名要改两处**：XML 里的 `name` 和文件名。**删除要确认**：IDE 对删除不一定热更新，列表里可能还挂着，
   这时让用户在 IDE 里删掉那一条（或重启 IDE）。
