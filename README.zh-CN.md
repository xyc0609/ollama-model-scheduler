# Ollama Model Scheduler

[English](README.md)

面向 Apple Silicon Mac 的本地 Ollama 模型驻留管理器。默认一个槽位保护代码补全，另一个槽位供大模型切换或 Embedding 临时使用。关闭管理器窗口后，后台服务继续工作。

![macOS 管理界面](docs/dashboard-macos.png)

## 安装

1. 准备位于「应用程序」中的 Ollama.app，以及 Node.js 22 或更高版本。管理器可发现 Homebrew 常用路径、/usr/local/bin 和启动环境 PATH 内的 Node。安装包内含原生界面和调度服务脚本。
2. v0.1.0-rc.1 安装包内的应用仍显示为 **Ollama Residency Scheduler.app**。打开 arm64 DMG，将 App 拖入「应用程序」。先结束客户端正在进行的推理，在「设置」检查代理与后端端口，再选「启用并随登录启动」。默认客户端使用 `http://127.0.0.1:11434`。在默认端口上，安装器识别并暂时停用 Ollama 官方的 Squirrel 后台登录任务。自行配置的其他 Ollama 启动项需要单独关闭，以免争用端口。
3. 在「模型」选择受保护的小型补全模型。默认选择 `qwen2.5-coder:7b-base`。可调整分组、优先级、常驻规则，以及手动加载或释放模型。新模型在下次请求或刷新模型列表时识别。
4. 在「活动」查看内存检查、请求派发、切换和异常。菜单栏可查看当前驻留与可用内存。中文、英文和浅深色模式在「设置」切换。

## 停用与恢复

先选择「停用并恢复原服务」，再移除 App。安装器会核对旧服务的归属，保存原 LaunchAgent 并在停用时恢复。遇到未知的端口占用或已被修改的服务定义时会报告冲突。安装器会重新启用由它暂时停用的官方后台任务。自行关闭的其他启动项可在恢复原服务后重新开启。备份和运行记录保留在用户的 `~/Library/Application Support/Ollama Residency Manager/` 下。

当前为预览候选版，使用 ad-hoc 签名，尚未通过 Apple 公证。macOS 首次打开时可能需要在“隐私与安全性”中明确允许。支持范围及实测记录见 [验收报告](docs/validation.md)。[架构与配置](docs/architecture.md) · [API 兼容性](docs/compatibility.md) · [版本记录](CHANGELOG.md)

[开源方案与许可证调研](docs/research.zh-CN.md)
