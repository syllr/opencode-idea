---
name: workflow-manager
description: "把可重复的确定性流程固化成 workflow skill（`.opencode/skills/workflow-<名>/`：SKILL.md 触发与授权 + 一串按顺序执行的步骤 + assets 脚本）。先与用户定清触发场景与授权档位（AI 可触发 / 需授权 / 仅用户），再落盘。新增 / 修改 / 删除 workflow，或要一份「这个项目有哪些 workflow」的说明时使用。"
---

# workflow-manager

workflow 就是一个 skill：`SKILL.md` 里一串按顺序执行的步骤（几步、每步做什么都由这个 workflow 自己决定），`assets/` 放本 workflow 自己的脚本（也可直接引用仓库别处已有的脚本）。
AI 加载后逐步执行，任一步失败即停。

workflow 是**通用容器**：可以只是几条 shell，也可以在中间调用三种 run 工具
（`tools.ide.run_service` / `tools.ide.run_job` / `tools.ide.run_docker`）、`remote_shell`，或别的 skill；
部署、构建、迁移、批处理都可以写成 workflow。

## 判据

同一件事会不会以同样的形态再发生？会（构建、生成、迁移、发布、批处理）→ 固化成 workflow；不会（查一条数据、看一次日志）→ 就地跑完。
常驻应用（dev server）的启停归 `run-config-manager`（配置本身在 `.run/`）。

run configuration 的**静态事实**（Before launch、env、docker 源、services）不抄进 workflow：
用 `tools.ide.list_run_configurations` / `tools.ide.inspect_run_configuration` 现读。
workflow 里只写**操作知识**：跑前跑后、就绪判据、热加载、谁能触发、失败怎么办。

## 触发与授权（必须先问，不能猜）

三档，**建 / 改 workflow 时必须先问用户选哪一档**：

| 档位 | 语义 | AI 的行为 |
|---|---|---|
| `AI 可触发` | 只读检查、本地构建、生成报告这类 | 满足场景就自己跑 |
| `需授权` | 部署、迁移、动线上数据 | 先问用户；本会话授权一次即可，不授权不动 |
| `仅用户` | 必须由人判断时机 / 人手执行 | AI **完全不执行**，只说明步骤或检查前置 |

落盘时必须写两处，且保持一致：

1. **description 前缀**：`[AI 可触发]` / `[需授权]` / `[仅用户]`（加载前唯一可见的线索）；
2. **正文 H1 下固定四行**：触发场景、谁能触发、授权方式、前置判断。

建 / 改时必须问清楚这四件事：

1. 触发场景：用户说什么话、或者什么状态出现时用它；
2. 谁能触发：三档选一；
3. 授权方式：每次 / 本会话一次（只有「需授权」需要）；
4. 前置判断：不满足时停，还是先修什么。

没写触发块、或 description 前缀与正文不一致 = 没写完（红线）。

## 布局

```text
.opencode/skills/workflow-<名>/
├── SKILL.md        照 assets/SKILL.template.md 写
└── assets/         本 workflow 自己的脚本，可以不止一个（仓库别处已有脚本就直接指过去，不复制）
```

- **结构以模板为准**：新建 workflow 照 `assets/SKILL.template.md`（一级标题是 workflow 名，二级标题是「序号 + 简短动作名」，要点用无序列表）；已有栏目式 workflow（如「运行参数 / 运行约定 / 编排 / 收尾」）可保留栏目骨架，但必须保留触发四行与 description 前缀；落盘前先读模板，写完对着核一遍
- 目录名与 `name` 都带 `workflow-` 前缀，便于与其他技能目录区分
- frontmatter 只有 `name` 与 `description`；**干什么、什么时候用、什么时候不要用只写在 description**，正文不重复——它是模型加载这个 skill 之前唯一的线索
- 正文就是一串按顺序执行的步骤，**步骤数量与形态都不固定**：每步可以是脚本、任意命令、一次工具调用，或一组连续动作，写清每步做什么即可
- POSIX / Node 脚本自带 shebang 与可执行位，能从任意目录直接跑，正文里写路径本身、不写 `bash` 前缀；PowerShell 脚本用 `powershell -File` 调用，不要求 shebang 与可执行位，正文写解释器与路径
- 涉及 run config 的步骤写**配置名**，不重复它的字段；需要新配置时交给 `/run-<类型>-manager`
- 新建 workflow 的 description 必须加引号或块标量（`description: "[需授权] ..."` 或 `>-`），避免 `[` 开头被 YAML 当作数组解析失败

## 脚本与路径约定

- workflow 自身的执行脚本与命令按项目与目标平台选择语言（Node / PowerShell / POSIX shell 均可）；需要第三方依赖时走项目已有方式，不探测个人安装路径，也不把个人路径写进脚本
- 仓库内文件用仓库根相对路径或由脚本自身位置推导（`import.meta.url`），禁止硬编码 `/Users/<name>/...` 等本机绝对路径；环境差异走参数或环境变量
- 多个 workflow 共用的脚本/小模块放在项目约定的共享脚本目录（纯 Node 内置模块可为单文件 `.mjs`），不要在每个 skill 下复制一份

## 给已有 workflow 加系统 / 环境

不新建 workflow —— 同一个 skill 里扩展：

1. 脚本先能选：按参数或分支区分（如 `build.sh <环境>`），默认值保持现有环境，不带参数时行为不变
2. 只在**受影响的那一步**下面加表格行（系统 / 环境 → 怎么做）；没有差异的步骤不动
3. 差异不一定是换脚本：换命令、换目标地址、换配置文件都算，写在同一格里
4. 新环境的前置资产先备齐（部署目录 / compose / env、`hosts.json` 里的 deployment 映射），再写进步骤
5. description 不写环境：触发条件是「什么时候用」，环境是执行细节

## 流程

1. 查重：技能清单里已有同类 `workflow-*` 就改它，不新开 v2
2. 建：先读 `assets/SKILL.template.md`，按它的标题层级与结构落 `SKILL.md`，再放脚本
3. 删：删整个目录，不留占位

## 红线

- 一次性命令不写进 workflow
- 新建 workflow 版式不照模板、或改动既有栏目时破坏触发四行视为没写完
- 没写触发与授权（description 前缀 + 正文四行）= 没写完
- `仅用户` 的 workflow，AI 不得执行；`需授权` 的必须在本次运行前拿到明确授权
- 需授权的动作（推迁移、动线上数据、部署）在对应步骤里写明「必须用户授权」，AI 不自行触发
- workflow 脚本写死个人本机绝对路径视为没写完；脚本语言按项目与平台选择
