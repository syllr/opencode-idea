---
name: remote-file-manager
description: "维护项目 `.opencode/remote-shell/hosts.json` 里的 deployment（本地目录 ↔ 远端目录）与项目内私钥路径。正常只改这个 JSON 文件，接入 IDE 后 10 秒内自动同步到 IDE 的 Deployment 面板，不需要调用任何工具。新增 / 修改 / 删除同步目录、排查 localPath / deployPath 报错时使用。server 的连接信息（host / 账号 / 密码 / 私钥文件）在 IDE 的 SSH Configurations 里配。容器部署归 run-config-manager。"
---

# remote-file-manager

`hosts.json` 是 deployment 的唯一事实源；IDE 的 Deployment 面板只是它的投影。
**只改配置文件，10 秒内自动同步**，不要为此调用任何工具。

## 文件

```
<项目>/.opencode/remote-shell/hosts.json
```

## deployment

```json
{
  "hosts": {
    "mbp": {
      "deployments": [
        {
          "name": "my-app",
          "localPath": "apps/my-app",
          "deployPath": "/srv/my-app",
          "exclude": ["node_modules", "logs"]
        }
      ]
    }
  }
}
```

规则：

- `localPath`：相对项目根、必须是子目录、只用 `/`；不能是绝对路径、`~`、`..`、`\`
- `deployPath`：远端绝对路径，POSIX 写 `/srv/app`，Windows 写 `/C:/app`；
  不能是 `/`、`/C:/` 或含 `..`
- `exclude`：相对 `localPath` 的路径前缀或精确文件；**不递归**、不支持 `*` / `?`；
  每个嵌套目录都要单独一条（见下节 `exclude` 的生成）
- `name`：全局唯一（同一台机器上也不能重名）
- Windows 远端加 `"shell": "powershell"`

## exclude：按目录逐条写（不递归）

IDE 的 Excluded Paths 只按**字面路径前缀**匹配：`exclude: ["node_modules"]` 只等于
`<localPath>/node_modules`，`apps/client-web/node_modules` 这种嵌套目录不会自动命中。

新建 / 修改 deployment、改 `localPath`、新增依赖目录之后，都先用脚本扫一遍，把每个嵌套目录
都写成一条：

```bash
node assets/scan-excludes.mjs apps node_modules
# node_modules
# client-web/node_modules
# client-web/bundle/node_modules
```

- 输出是相对 `localPath` 的路径，原样放进 `exclude`；
- 只扫用户明确要排的目录名。不要顺手排 `dist` / `build` —— 它们可能正是要发布的产物
  （例如 `workaide-admin` 的 `localPath` 就是 `apps/admin/dist`）；
- **改 `localPath` 时旧列表不能复用**：所有条目都以旧 `localPath` 为基准，必须重新生成；
- 新增目录后同理：新出现的 `node_modules` 不会自动排除，重新扫 + 等 10 秒同步。

改完等 10 秒，`remote_list_servers` 里出现 `[已同步到 IDE]` 就生效了。

## server

host / port / username / password / 私钥文件都在 **IDE 的 SSH Configurations** 里配；
不要往 `hosts.json` 写这些字段，也不要在 `hosts.json` 里新建 server。

- 需要新 server：让用户去 IDE 里配，配好后 10 秒内自动写回 `hosts.json`
- 项目内私钥：IDE 的 key 指到项目里的文件后，写回 `hosts.json` 会自动变成相对路径
  （推荐 `.opencode/remote-shell/privatekey/...`）；绝对路径和 `~/` 也支持

## 删除

- **deployment**：先在 `hosts.json` 删，**等 10 秒同步窗口过去**，再在 IDE 的 Deployment 面板删。
  IDE 里有、`hosts.json` 没有的条目**不会自动导入**，`remote_list_servers` 会列出来提醒。
- **server**：先在 IDE 删，再从 `hosts.json` 删条目。

## 注意

- **部署代码不要用上传**：`upload_deployment` 只同步文件，不构建、不启动容器；镜像从 compose
  构建上下文构建时，用 `run_docker({ runConfig, services, build: true })`，源码同步与构建由
  docker-deploy 自己完成
- 上传 / 下载是同步调用：返回时 IDE 任务已经结束，按 `state` 判断（`DONE` / `FAILED` / `CANCELLED`）；
  `FAILED` 时 `failed` 是失败文件数，关键产物再用 `remote_shell` 校验大小 / md5
- 同一 deployment 单飞：已有传输在跑时默认先等它传完，再传本次的，不会叠第二条；
  想立刻用新内容替换就传 `force: true`（先取消旧的、等它停下再起新的，取消超时返回 `[transfer_busy]`）
- 远端 root 目录必须已存在（插件只补 root 下面的子目录）
- IDE 不传空目录、不保留权限；win10 + OpenSSH 不支持非 ASCII 文件名
- 列表里的 `[未推到 IDE：…]` 就是没同步成功的原因，按提示改 `hosts.json`
