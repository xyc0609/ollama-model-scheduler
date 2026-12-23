# 开源方案调研与选型

## 3.0.0-rc.1 跨平台调研

2026 年 12 月 21 日核对 GitHub 仓库、上游源码、公开维护活动和许可证。这些仓库均可见近期更新。下面记录适用范围和采用方式，后续打包仍需要单独核对所用系统组件与发行版的安全公告。

| 项目 | 许可与维护观察 | 选择及限制 |
|---|---|---|
| [Ollama 调度器](https://github.com/ollama/ollama/blob/main/server/sched.go) | MIT，近期有提交 | 复用原生模型管理、[运行清单](https://docs.ollama.com/api/ps)、嵌入和保活接口。更新版本后重新核对驻留与并行证据。 |
| [llama-swap](https://github.com/mostlygeek/llama-swap) | MIT，近期有提交 | 参考互斥和空闲释放。沿用现有队列及单一 Ollama 后端，避免重复代理。 |
| [Stats](https://github.com/exelban/stats) | MIT，近期有提交 | 参考独立系统采样方式，Mac 沿用自带 IOKit 和 Mach 接口。 |
| [LiteLLM](https://github.com/BerriAI/litellm/blob/main/LICENSE) | 主体 MIT，企业目录独立授权，近期有提交 | 参考负载管理和优先级思路，避免附加 Python 网关、云路由和凭据管理。 |
| [WinSW](https://github.com/winsw/winsw) | MIT，2.x 稳定线及 3.x 预发布线 | 机器级服务包装会增加安装权限和恢复范围。本项目用每用户托盘、原生 Job 和登录项。 |
| [LibreHardwareMonitor](https://github.com/LibreHardwareMonitor/LibreHardwareMonitor) | MPL-2.0，近期有提交 | 仅尝试只读查询已有 WMI 温度数据，缺失时降级。无捆绑组件与内核驱动。 |
| [WPF](https://github.com/dotnet/wpf) / [WinForms](https://github.com/dotnet/winforms) | MIT 仓库，均有近期更新 | 使用系统 .NET Framework 提供的桌面控件和托盘。按机器架构选择 CLR，复用现有图标。 |

显存统计按适配器计数器读取。[DXGI 进程预算](https://learn.microsoft.com/en-us/windows/win32/api/dxgi1_4/nf-dxgi1_4-idxgiadapter3-queryvideomemoryinfo)只反映调用进程可见的用量和预算，因此不能直接用作整机显存占用。跨平台持续集成采用 [GitHub 托管运行器](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)，实际 GPU 能力另行在硬件上验收。

## 2.3.0 调度、系统状态和优先级

| 项目 | 检查的发行版与许可 | 采用方式 |
|---|---|---|
| [llama-swap](https://github.com/mostlygeek/llama-swap/releases/tag/v285) | v285，MIT | 参考模型 TTL、互斥组和独立加载健康检查。现有 Ollama 来负责 runner 进程，保留本项目的卸载确认和安全预算。 |
| [Stats](https://github.com/exelban/stats/releases/tag/v3.1.5) | v3.1.5，MIT | 参考供电和热状态的数据分工。调度只读 Apple IOKit 和 Foundation 状态，不需要传感器映射或额外常驻进程。 |
| [LiteLLM](https://github.com/BerriAI/litellm/releases/tag/v1.114.2) | v1.114.2，MIT 主体与单独许可的企业目录 | 参考优先级和后端拥堵降级。该项目面向跨服务路由并维护公开安全公告。本机单后端继续使用现有 Node 队列。 |

此次核对了发行记录、许可证、公开安全页和运行要求，新增调度代码沿用项目的 MIT 许可。系统状态来自 Apple 公开接口，兼容性判断以本机 Ollama 的驻留清单和请求响应为依据。[llama-swap 配置](https://github.com/mostlygeek/llama-swap/blob/main/docs/config.example.yaml) · [Stats 安全页](https://github.com/exelban/stats/security) · [LiteLLM 许可证](https://github.com/BerriAI/litellm/blob/main/LICENSE) · [LiteLLM 安全公告](https://github.com/BerriAI/litellm/security/advisories)

## 2.0 的 macOS 实现选型

2026 年 12 月 8 日从 GitHub 仓库 API 核实下列项目均未归档，许可证均为 MIT。最近推送反映仓库活动，不能代替安全审计。

| 项目 | 最近推送 | 优势、局限与采用方式 |
|---|---|---|
| [Ollama](https://github.com/ollama/ollama) | 2026-12-08 | 复用机器上已有的原生 API、runner 和真实驻留清单。不同版本对兼容 API 的参数支持可能不同，使用本机版本实测。 |
| [LaunchAtLogin-Modern](https://github.com/sindresorhus/LaunchAtLogin-Modern) | 2024-01-11 | 简洁地封装 macOS 13+ 登录项，适合启动应用本体。本项目另需保留监听端口、排空任务与恢复原服务，继续使用既有 launchd 安装器。 |
| [Stats](https://github.com/exelban/stats) | 2026-12-07 | 可参考成熟的 macOS 资源监控界面，完整菜单栏监控包含本项目无需使用的采样和模块。采用系统内存压力读数及按需内存统计。 |
| [Settings](https://github.com/sindresorhus/Settings) | 2025-11-10 | 提供原生设置窗与 SwiftUI 支持，适合多面板独立设置窗口。本项目保留四页导航，直接使用系统表单、折叠项和确认对话框。 |

2.0 采用系统 SwiftUI、AppKit、launchd、原有 Node 内置模块及独立安装的 Ollama。候选包均未加入依赖，也未复制其源码。监听器用系统应用列表变更通知，可覆盖后台型应用。参考 [Apple 的应用生命周期说明](https://developer.apple.com/documentation/appkit/nsworkspace/didlaunchapplicationnotification)、[socket activation](https://developer.apple.com/documentation/xpc/launch_activate_socket) 及 [macOS HIG](https://developer.apple.com/design/human-interface-guidelines/designing-for-macos)。

## 早期调度方案对比

2026 年 12 月 7 日核对仓库、许可证及发布记录。下表的最近推送与发行版取自 GitHub 仓库及 Releases API，四个仓库均未标记归档。只有 Ollama 原生服务和 Model Queue Proxy 参加了本机性能对照。

| 项目 | 维护情况与许可证 | 可复用能力与适用范围 |
|---|---|---|
| [Ollama](https://github.com/ollama/ollama) | 最近推送 12 月 5 日，v0.40.21，MIT | 原生服务管理 runner，支持查看驻留、通过 keep_alive 卸载及限制驻留总数。本项目直接调用这些接口。总数设为二仍需额外策略来保护特定的补全模型。 |
| [Ollama Model Queue Proxy](https://github.com/megamen32/ollama-model-queue-proxy) | 最近推送 11 月 16 日，未见正式 GitHub Release，MIT | 单 Python 文件、标准库、按模型合并排队。实测版本使用一个推理 worker，现代原生 /api/embed 会绕过该版本的推理队列。其默认监听回环地址，日志包含客户端与模型标识。 |
| [llama-swap](https://github.com/mostlygeek/llama-swap) | 最近推送 12 月 5 日，v279，MIT | 可基于配置启停模型服务，并表达分组和互斥。引入它会增加对模型服务进程和启动命令的管理，本项目已有一个负责全部 runner 的 Ollama 后端。 |
| [ollamaMQ](https://github.com/Chleba/ollamaMQ) | 最近推送 10 月 30 日，v0.5.0，MIT | 多后端路由、按用户公平排队和终端监控适合共享部署。本机的主要需求是约束单个 Metal 后端及保留 Continue 的补全 runner。 |

## 本项目的取舍

保留原有网关和一个 Ollama 后端。补全模型有独立请求通道，大模型与临时 Embedding 共用互斥槽；卸载后检查原生库存，再检查内存并派发。用户可覆盖元数据分类，所有分组共同遵守驻留上限。回环地址接收推理请求，文件权限为 0600 的 Unix 套接字接收管理命令。具有本机同用户权限的软件，以及直接访问后端端口的客户端，仍处于这个调度边界之外。

本项目通过公开接口调用 Ollama，复用 macOS 的 launchd 与内存统计。调度代码和原生界面沿用本地项目并以 MIT 提供。DMG 内含项目自身的 Swift 可执行程序、套接字辅助程序、JavaScript 服务及 MIT 许可文本；Ollama、模型权重与 Node 运行时均由本机提供。性能对照使用的上游 Python 文件仅在忽略的本地工作目录，未纳入源码仓库或安装包。以上为选型和打包范围审查，未对其他项目进行独立安全审计。

[官方调度实现](https://github.com/ollama/ollama/blob/v0.40.21/server/sched.go) · [对照代理固定版本](https://github.com/megamen32/ollama-model-queue-proxy/tree/66fdbcc0da62411df512a4ccabd468558a16eadc) · [本机性能与兼容性报告](validation.md)
