# Docker 部署（`docker-deploy`）

**用途**：把项目部署到一个 Docker server —— Compose 项目、Dockerfile 或 Docker Image。
它**不产生 Run 内容**（没有进程、没有 exit code、没有本地日志），结果通过 `tools.ide.run_docker` 拿。

> **它会改动目标机器。** 只想传文件时用 `tools.ide.upload_deployment` / `download_deployment`。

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
- compose 的 `build:` 由 Docker 自己执行，Before launch 只负责“compose 文件之外”的产物。

## 部署与状态

- `tools.ide.run_docker({ runConfig })`：最多等 15s → `DEPLOYED` / `FAILED`，或 `DEPLOYING` + `runID`；
- 拿到 `runID` 就**立刻再调**并传回去（2s → 4s → 8s 退避），不要 sleep、不要重跑；
- 同一配置已在部署 → `ALREADY_DEPLOYING` + 它的 `runID`；**Docker 部署不能取消**（没有 force）；
- `tools.ide.docker_status(runConfig)` 看单条配置，`tools.ide.list_compose_projects` 看全部项目与服务状态；
- 部署长时间停在 `DEPLOYING`、远端却没有容器：多半是 Docker-over-SSH 连接断了，让用户重启 IDE
  （或先在 Services 面板重连 Docker server）。

## 常见错误

| 写错的 | 为什么错 | 正确写法 |
| --- | --- | --- |
| 把 `server-name` 写成 hosts.json 的 deployment 名 | deployment 是 SFTP 同步目标 | 用 IDE 里 Docker server 的名字 |
| `sourceFilePath` 写绝对路径 | 项目文件在 IDE 里统一存相对路径 | 相对项目根，如 `docker/compose.yml` |
| 为每种服务组合各建一条配置 | `.run` 会越堆越多 | 一条整项目配置 + `tools.ide.run_docker({ ..., services: [...] })` |
| 用 `/remote-deploy` 或 `tools.ide.deploy_remote_process` | 那个命令与工具已移除 | `/docker-deploy`、`tools.ide.run_docker` |
