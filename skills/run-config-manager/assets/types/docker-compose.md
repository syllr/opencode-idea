# Docker 部署（`docker-deploy`）

**用途**：把项目部署到一个 Docker server —— Compose 项目、Dockerfile 或 Docker Image。
它**不产生 Run 内容**（没有进程、没有 exit code、没有本地日志），结果通过 `tools.ide.run_docker` 拿。

> **它会改动目标机器。** 只想传文件时用 `tools.ide.upload_deployment` / `download_deployment`。

## 发布代码：一条 `run_docker({ build: true })`

镜像是在部署机上从本项目的 compose 构建上下文构建的（服务有 `build:` 段）时，发布代码就是这一条：

```text
tools.ide.run_docker({ runConfig, services: ["agent-server"], build: true })
```

- `build: true`：IDE 同步 compose 的构建上下文（按 `.dockerignore` 裁剪）→ Compose 构建有 `build:` 段的
  服务 → `up` 重建容器；
- `build` 默认 **false** = `--no-build`，只重启已有镜像，源码不会被同步 / 构建；
- 日志里出现 `up --no-build` 只说明**这次**没构建，不代表 docker-deploy 不能构建；
- **构建范围 = 本次选中的服务 + 它们的 `depends_on` 依赖**。传 `services: ["agent-server"]` 时，
  如果 `agent-server` 依赖 `platform`，`platform` 也会被构建 / 重建；无关的 build 服务不会构建
  （已用 `a` / `b` / `c(depends_on a)` 探针实测：只选 `a` 时 b、c 不动，只选 `c` 时 a、c 重建）；
- **不要**用 `upload_deployment` + 远端 `docker compose build` + `run_docker` 拼一条路：
  源码同步与构建由 docker-deploy 自己完成；upload 只用于「只同步文件、不部署」的场景。

只有镜像已经构建好、这次只想重启时才用 `build: false`。

## 粒度

一条配置 = `(Docker server, 源, 可选的服务子集)`：

| 源 | 说明 |
| --- | --- |
| Docker Compose | 指定 compose 文件；可只部署其中一部分服务 |
| Dockerfile | 构建并运行单个镜像 |
| Docker Image | 直接运行已有镜像 |

compose 源上的服务子集有两种写法：

- 写进配置（`services` 列表）→ 这条配置固定只部署这些服务；
- **不写进配置**（= 整个项目），需要时用 `tools.ide.run_docker({ runConfig, services: ["web", "sleeper"] })`
  按次覆盖。覆盖只作用于本次调用的**副本**，不落盘、不新建配置。

编辑器里 compose 文件行号旁的 ▶：文件头部 = 整个项目，每个服务行 = 单服务配置 —— 那是 IDE 生成的
`.run` 文件；用本 skill 建一条“整项目”的配置 + 按次 `services` 通常就够了。

## XML 形状

```xml

<component name="ProjectRunConfigurationManager">
    <configuration default="false" name="mcp-poc@ubuntu" type="docker-deploy" factoryName="docker-compose.yml" server-name="ubuntu">
        <deployment type="docker-compose.yml">
            <settings>
                <option name="sourceFilePath" value="docker/compose.yml" />
            </settings>
        </deployment>
        <method v="2" />
    </configuration>
</component>
```

- `server-name`：IDE 里配置好的 Docker server（SSH 或本地），**不是** `hosts.json` 的 deployment 名；
- `sourceFilePath`：**相对项目根**的 compose 文件路径（IDE 把项目文件都存成相对路径）；
- `deployment type`：compose 用 `docker-compose.yml`；Dockerfile / Image 用 IDE 生成的对应类型；
- `factoryName`：IDE 生成时写的展示名，照抄同类配置即可。

只想固定部署部分服务时，在 `<settings>` 里加：

```xml
<option name="services">
    <list>
        <option value="web" />
        <option value="sleeper" />
    </list>
</option>
```

## Before launch：构建 + 铺产物

需要先构建（打包前端、编译二进制）时，把构建配置挂在 `<method v="2">` 里，和本地 build 规则一致：

```xml
<method v="2">
    <option name="RunConfigurationTask" enabled="true"
            run_configuration_name="mcp-poc-build@ubuntu"
            run_configuration_type="NodeJSConfigurationType"/>
</method>
```

- `run_configuration_name` 必须与那条 `.run/<名字>.run.xml` 的 `name` 逐字一致，且带同一个 `@env`；
- `run_configuration_type` 是被挂配置自己的类型 id；
- compose 的 `build:` 在 `run_docker({ build: true })` 时由 Compose 执行；Before launch 只负责
  “compose 文件之外”的产物，不能替代 `build: true`。

## 部署与状态

- `tools.ide.run_docker({ runConfig })`：最多等 15s → `DEPLOYED` / `FAILED`，或 `DEPLOYING` + `runID`；
- 拿到 `runID` 就**立刻再调**并传回去（500ms → 1s → 2s → 4s → 8s 退避），不要 sleep、不要重跑；
- 同一配置已在部署 → `ALREADY_DEPLOYING` + 它的 `runID`；**docker-deploy 不能取消（没有 force；
  `upload_deployment` 的 `force` 是取消文件传输，不是 Docker 部署）**；
- `tools.ide.docker_status(runConfig)` 看单条配置，`tools.ide.list_compose_projects` 看全部项目与服务状态；
  部署成功时 `run_docker` 自己就带 `composeServices`（服务状态 + 容器原文状态），不用再上机器 `docker ps`；
- 失败时返回里带 `Deployment output (tail)`（部署输出末尾），先读它定位。
- 部署长时间停在 `DEPLOYING`、远端却没有容器：多半是 Docker-over-SSH 连接断了，让用户重启 IDE
  （或先在 Services 面板重连 Docker server）。
- **`tools.ide.*` 完全不存在 / 调用报 not available**：这是 **IDE MCP 连接**断了（IDE 重启、插件重装、
  会话断开），用 `/open-in-ide` 重连或等插件自动重连；**不是 Docker server 断了**，重连 Docker server
  不会恢复 `tools.ide`。
- **`run_docker` 能调用、但报 Docker server / connection 错误**：这才是 Docker server 断开，
  在 IDE 的 Services 面板重连 Docker server。

## `build` 细节

- 显式传了 `services` 且 `build: true` 时，每个服务都必须在 compose（含 `include`）里有 `build:`，
  否则调用直接失败，不会触发部署；
- `services` 里的名字会在触发前校验，拼错立即报错并列出可用服务；
- `build: false` 且镜像不存在时，compose 明确失败（`No such image`），不会回退成构建；
- `build` 只对 compose 源有效。

发布顺序：

1. 只改应用代码 → `run_docker({ runConfig, services: [...], build: true })`，只构建并重建这些服务
   （含它们的 `depends_on` 依赖）；
2. 改了 SQL / provision / platform → 先让包含 platform 的部署 `build: true`（例如全量 `ubuntu`，
   或单独针对 platform 的配置），再发应用；`build: false` 会复用旧 platform 镜像，迁移会跑旧代码；
3. 镜像已经构建过、只想重启 → `build: false`。

全量发布的成本：不传 `services` 时会对所有服务执行 build/up（`pull_policy: build` 的服务全部重建），
耗时通常是定向发布的几倍；只改部分组件时务必传 `services`。

失败提示里出现 `allocating new name: Conflict` / `Conflict. The container name` 时，
是上次 recreate 中断留下的临时容器（`<12位hash>_<容器名>`）：

```bash
docker ps -a --format '{{.Names}}' | grep -E '^[0-9a-f]{12}_'
docker rm -f <上面列出的名字>
```

不清理的话，下一次 `up` 仍会抢不到容器名。

## Docker-over-SSH：并行构建会把连接打断

这是 Docker 部署最常见的“不是配置错”的失败。先认它，别去改 compose 文件。

**现象**

- `run_docker` 失败时，返回的 `Deployment output (tail)` 末行附近是：

  ```text
  target <service>: failed to receive status: rpc error: code = Unavailable ... EOF
  ```

- 目标机 Docker 守护进程日志里是同一条链路（守护进程侧证据）：

  ```text
  level=error msg="healthcheck failed fatally"
    error="session healthcheck failed fatally: Unavailable: connection error: \"only one connection allowed\""
  ```

**原因**

Docker server 走 SSH 时，一条 SSH 通道只允许一个连接；而 compose 会**并行**构建多个服务，
每个构建都要开自己的 BuildKit 会话。两个条件同时成立就整批失败 —— 与 compose 文件、镜像内容、
插件逻辑都无关；同一份配置换成本地/TCP server 或串行执行就不会出现。

**已实测无效**：只在 run config 里设 `COMPOSE_BAKE=false` 关并行，仍然失败（并发构建不只看 bake），
不要把它当解法。

**按可靠性排序的处理**

1. **部署时不构建**（最稳）：镜像在 CI / 本机构建并推到 registry，compose 只写 `image:`，部署只做 `up`。
   没有 build 就没有并发 BuildKit 会话。
2. **换连接方式**：Docker server 从 SSH 改成 TCP/TLS。
3. **拆成单服务部署**：一次只 `run_docker({ runConfig, services: ["一个服务"], build: true })`，把并发构建压到 1，
   其余服务逐个来。慢，但不用改基础设施；`depends_on` 拉起的依赖仍可能带一次构建。
4. **在目标机顺序构建**：目标机上本来就有源码时，先 `docker compose build <svc1> <svc2>`（串行）
   再部署。

失败是并发确定性触发的：不要“重跑一次说不定好了”，重跑前先按上面的方式减少并发。

### 局部发布（`services` 子集）卡在 recreate

- **现象**：带 `services` 的部署停在 recreate 阶段，`docker compose` 进程还在但 CPU 空转；
  同一份配置的全量发布正常。
- **处理**：局部重建直接在目标机上执行 `docker compose -f <文件> up -d --no-deps <service>`，不走 run config。
- **已经卡住**：结束残留的 compose 进程后，IDE 可能短暂仍报 `ALREADY_DEPLOYING`（部署记录还没收尾）；
  等它自己清掉，或用 `tools.ide.docker_status` 确认后再试；一直不消失就重启 IDE。

## 常见错误

| 写错的 | 为什么错 | 正确写法 |
| --- | --- | --- |
| 把 `server-name` 写成 hosts.json 的 deployment 名 | deployment 是 SFTP 同步目标 | 用 IDE 里 Docker server 的名字 |
| `sourceFilePath` 写绝对路径 | 项目文件在 IDE 里统一存相对路径 | 相对项目根，如 `docker/compose.yml` |
| 为每种服务组合各建一条配置 | `.run` 会越堆越多 | 一条整项目配置 + `tools.ide.run_docker({ ..., services: [...] })` |
| 看到 `only one connection allowed` 就改 compose / 换镜像 | 是 Docker-over-SSH 的并发构建限制 | 按上一节去掉部署期 build，或换 TCP/TLS、拆单服务 |
| 用 `/remote-deploy` 或 `tools.ide.deploy_remote_process` | 那个命令与工具已移除 | `/docker-deploy`、`tools.ide.run_docker` |
