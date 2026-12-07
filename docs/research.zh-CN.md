# 开源方案调研与选型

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
