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
- `exclude`：路径前缀或精确文件；不支持 `*` / `?`；server 级与 deployment 级会合并
- `name`：全局唯一（同一台机器上也不能重名）
- Windows 远端加 `"shell": "powershell"`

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

- 上传 / 下载同一 deployment 单飞：已在跑时再调用只会接上那一条（`triggered: false`），
  不会叠出第二条全量传输；15 秒没结束就按返回的 `transferID` 继续等，别重新触发
- 要用新内容替换正在跑的传输：传 `force: true`，工具会先取消旧的、等它停下再起新的；
  取消超时不会硬起第二条，会返回 `[transfer_busy]`
- 结束时看 `state`：`DONE` 才代表传完；`FAILED` 时 `failed` 是失败文件数，关键产物再用
  `remote_shell` 校验大小 / md5
- 远端 root 目录必须已存在（插件只补 root 下面的子目录）
- IDE 不传空目录、不保留权限；win10 + OpenSSH 不支持非 ASCII 文件名
- 列表里的 `[未推到 IDE：…]` 就是没同步成功的原因，按提示改 `hosts.json`
