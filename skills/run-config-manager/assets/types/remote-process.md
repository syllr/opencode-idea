# Remote Process 与部署链

部署型配置（`base@env`）把构建配置和远端运行/部署配置串成一条链。

## Before launch：构建 + 铺产物

需要先构建（打包前端、编译二进制等）时，在部署配置的 `<method v="2">` 里挂独立的构建配置：

```xml
<method v="2">
    <option name="RunConfigurationTask" enabled="true"
            run_configuration_name="aidata-build@mbp"
            run_configuration_type="NodeJSConfigurationType"/>
</method>
```

- `run_configuration_name` 必须与那条 `.run/<名字>.run.xml` 的 `name` 逐字一致，且带同一个 `@env`；
- `run_configuration_type` 是被挂配置自己的类型 id；
- 先构建再部署：构建配置负责 compose 之外的产物（前端构建、二进制编译等），
  compose 的 `build:` 在 `tools.ide.run_docker({ build: true })` 时由 Compose 执行；
- 本机配置不写 `@env`；远端配置的构建与部署必须使用同一个 `env`；
- 构建脚本固定用 Node，参数只走 argv，不读环境变量，跨 OS 不判断平台（见 [node.md](node.md#构建脚本before-launch-用)）。

## 与 run-config 的关系

- `run-config-manager` 负责 `.run/*.run.xml` 的增删改、Before launch 与三种形态（service / job / docker）；
- 部署文件同步归 `remote-file-manager`；跨步骤操作流程归 `workflow-manager`；
- 先配好 IDE 的 Docker server / SSH 配置，再用本模板生成对应 `@env` 配置。
