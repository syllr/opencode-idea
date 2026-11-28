# 工具使用规则

- **远端机器**：`remote_list_servers` 选服务器；命令用 `remote_shell`，只同步文件用 `tools.ide.upload_deployment` / `download_deployment`。
  部署虽然也会同步 compose 构建上下文，但它会构建 / 重启，不能用部署代替纯文件同步。
- **deployment / `hosts.json`** → 加载 `remote-file-manager` skill。
- **跑 service / job / Docker 部署** → 用 IDE 侧的 run 工具（接入 IDE 后由 IDE 引导列出具体名字）；
  配置怎么写归 `run-config-manager` skill；可重复流程归 `workflow-manager`（`workflow-*` skill）。
- **等待异步结果**：有结果就 await，有状态就轮询终态；拿到 `runID` 就立刻再调同一个工具（插件自己退避），
  不要用固定 `sleep N` 猜时间。
