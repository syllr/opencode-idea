# 工具使用规则

- **远端机器**：`remote_list_servers` 选服务器；命令用 `remote_shell`。只同步文件用 `tools.ide.upload_deployment` / `tools.ide.download_deployment`；
  要构建 / 重启用 `tools.ide.run_docker`（它会同步 compose 构建上下文并构建）。
- **deployment / `hosts.json`** → 加载 `remote-file-manager` skill。
- **跑 service / job / Docker 部署** → 用 IDE 侧的 run 工具（接入 IDE 后由 IDE 引导列出具体名字）；
  配置怎么写归 `run-config-manager` skill；可重复流程归 `workflow-manager`（`workflow-*` skill）。
- **IDE 工具连接**：连接过 IDE 后由插件自动维护；IDE 重启 / 插件重载后 `tools.ide.*` 短暂消失属于预期行为，
  插件会自动重连，重试原操作即可，继续当前任务，不需要打断用户。它与 Docker server 是两条独立通道。
- **等待异步结果**：有结果就 await，有状态就轮询终态；拿到 `runID` 就立刻再调同一个工具（插件自己等，结束即返回），
  不要用固定 `sleep N` 猜时间。
