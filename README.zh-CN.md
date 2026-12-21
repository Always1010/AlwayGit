# AlwayGit

[English](README.md) | 简体中文

AlwayGit 是 VS Code 中的多仓库 Git 工作台。你可以沿提交图追踪当前分支，并排比较两个版本，按补丁块暂存改动。无需切换分支，就能浏览任意提交的文件树，查看图片差异和 GIF 动画。工作台也支持同时管理多个工作树。

![AlwayGit 工作台：仓库与分支导航、提交历史、工作区状态及文件并排 Diff](docs/images/user-manual/figure-03.png)

工作台全景展示 8 个仓库、两个项目分组和五个分支的提交图（包含并行开发与未合并分支），并保留工作区状态与并排 Diff；由真实界面组件与示例数据渲染。采集来源见[用户手册的截图说明](docs/USER_MANUAL.zh-CN.md#screenshot-notes)，点击图片可查看原图。

提交快照还支持可视化文件树：横向树便于查看变更在目录中的分布，径向树展示同一版本的整体结构。以下两图使用手册中的 `AlwayGit-Demo` 示例数据。

![AlwayGit-Demo 提交快照的横向树：只显示变更文件及其必要目录](docs/images/user-manual/figure-51.png)

![AlwayGit-Demo 同一提交快照的径向树：完整目录与文件结构](docs/images/user-manual/figure-52.png)

查看入口见[用户手册：完整文件树](docs/USER_MANUAL.zh-CN.md#commit-tree)。

## 安装与启动

需要 VS Code 1.106 或更新版本和 Git 2.40 或更新版本。[高级操作](docs/USER_MANUAL.zh-CN.md#section-01-01)推荐使用 Git 2.46+。

在扩展视图中搜索 `@id:alwaygit-dev.alwaygit`，点击 **安装**。手动安装时，选择 **Install from VSIX…**，再选取对应平台的[发布包](https://github.com/Always1010/AlwayGit/releases)。

1. 打开受信任的工作区。从命令面板运行 **AlwayGit: 显示 Workbench**（英文界面为 **AlwayGit: Show Workbench**），或点击活动栏的 **AlwayGit → 打开工作台**。
2. 在 **Repositories** 旁选择 **Add… → Add Repository**，添加本地 Git 仓库。双击仓库即可查看提交历史。
3. 选择一条提交，再点击文件查看差异。要检查尚未提交的改动，请打开 **Working Tree**。

点击 AlwayGit 视图标题栏的齿轮可设置工作台的默认打开位置。编辑器标签页、主侧边栏、第二侧边栏和面板各自保留独立状态。操作示例见[快速开始](docs/USER_MANUAL.zh-CN.md#quick-start)。

使用 [Remote SSH](docs/USER_MANUAL.zh-CN.md#remote-install) 时，请将扩展安装到远端。手动安装 VSIX 时，按运行 Git 的主机选择对应平台的包。发布目标为 `win32-x64`、`linux-x64` 和 `linux-arm64`。

### 安装 VSIX 或从源码构建

本地打包生成 `artifacts/alwaygit.vsix`。Windows 和 Linux 可运行 `node scripts/install.mjs` 打开安装菜单，Linux 也可运行 `bash scripts/install.sh`。

源码构建使用 Node.js 24 和 npm。依次运行 `npm ci` 和 `npm run build`，然后在 VS Code 中按 F5 启动 Extension Development Host。打包、安装校验和 GitHub Release 流程见[验证与本地更新](docs/VALIDATION.md#打包与本地更新)。

## 主要功能

- 多仓库和工作树导航、确认式递归发现、仓库移除与自定义项目分组、同窗口多个独立工作台标签。
- 多引用筛选、递归分支树、可分页的拓扑提交图、文件历史、作者/日期/路径/代码变化组合搜索及 HEAD 定位。
- Commit 详情、独立标签页中的提交完整文件树与双提交树差异、可选变更标记、Merge Parent 选择、双 Commit 自动比较、双向分支比较、文件路径筛选及文本与图片只读 Diff。
- 底部 Diff 与多终端共用标签面板，支持 Shell 选择、重命名、终止/重启、折叠及最大化。
- Working Tree 的冲突、Unstaged 和 Staged 管理，整文件、Git 补丁块及批量暂存操作、Commit、Amend 与每仓库草稿。
- 冲突文件导航、原生三方合并编辑器与手动回退、完整一侧选择，以及暂存审阅后继续操作。
- Git LFS 状态、跟踪规则预览、对象获取与上传、从缓存还原和历史对象显式下载预览。
- 分支、远程分支、Tag、Stash 和 工作树 管理，以及 Fetch、Pull、Push、Merge、普通与交互式 Rebase、Cherry-pick、Reset、Revert 与进行中操作处理。
- Reflog 浏览与恢复分支创建，以及工作树状态总览。
- 四区 Workbench 布局、可调面板与列宽、明暗主题、Graph 配色、字号、密度、English / 简体中文和会话恢复。
- 工作台内离线帮助与指南，包含快速开始、常见任务、排错和完整中英文手册，支持主题筛选与章节跳转。
- 文本文件的 VS Code 原生编辑与 Diff、项目窗口复用及跨窗口打开。

完整交互、配置和功能边界见 [工作台规格](docs/WORKBENCH_SPEC.md)。

## 文档导航

| 文档 | 职责 |
| --- | --- |
| [用户手册（简体中文）](docs/USER_MANUAL.zh-CN.md) / [User Manual (English)](docs/USER_MANUAL.en.md) | 快速开始、日常操作、终端、快捷键、进阶任务与排错；两版与应用内帮助共用截图 |
| [工作台规格](docs/WORKBENCH_SPEC.md) / [Workbench Specification (English)](docs/WORKBENCH_SPEC.en.md) | 当前产品行为、交互、配置及功能边界 |
| [架构与开发约定](docs/ARCHITECTURE.md) / [Architecture (English)](docs/ARCHITECTURE.en.md) | 运行结构、代码入口、跨层约定、开发流程与当前维护边界 |
| [验证与本地更新](docs/VALIDATION.md) / [Validation (English)](docs/VALIDATION.en.md) | 按改动选择检查、验收范围、验证证据及打包安装流程 |
| [问题日志](docs/ISSUES.md) | 已确认问题的原因、处理与验证记录 |
| [项目协作规则](AGENTS.md) | 提交、文档治理、测试和本机更新的执行规则 |

本项目尚未指定开源许可证。

## 发布版本代码分析

图卡标明对应的发布 Tag，仅在稳定版本 Release 成功后更新。[统计口径、Pages 设置与恢复方式](docs/VALIDATION.md#发布版本代码分析)。

[![发布版本代码分析：语言占比、文件类型与数量、Vitest 测试用例](https://always1010.github.io/AlwayGit/repository-stats.svg)](https://always1010.github.io/AlwayGit/)
