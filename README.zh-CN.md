# Ollama Residency Scheduler

[English](README.md)

让 AI 助手、代码补全和向量检索共用本机模型。在 macOS 或 Windows 原生界面中管理内存、模型驻留和服务启动方式。Ollama 和 OpenAI 兼容客户端可沿用原有本机地址。

**下载 3.0.0-rc.1 · 预发布版** &nbsp; [版本说明](https://github.com/xyc0609/ollama-model-scheduler/releases/tag/v3.0.0-rc.1) · [SHA-256 校验值](https://github.com/xyc0609/ollama-model-scheduler/releases/download/v3.0.0-rc.1/SHA256SUMS)

[![下载 macOS Apple 芯片版（DMG）](docs/assets/download-macos.svg)](https://github.com/xyc0609/ollama-model-scheduler/releases/download/v3.0.0-rc.1/Ollama-Residency-Scheduler-3.0.0-rc.1-arm64.dmg) [![下载 Windows x64 版（EXE）](docs/assets/download-windows-x64.svg)](https://github.com/xyc0609/ollama-model-scheduler/releases/download/v3.0.0-rc.1/Ollama-Residency-Scheduler-3.0.0-rc.1-windows-x64-setup.exe) [![下载 Windows ARM64 版（EXE）](docs/assets/download-windows-arm64.svg)](https://github.com/xyc0609/ollama-model-scheduler/releases/download/v3.0.0-rc.1/Ollama-Residency-Scheduler-3.0.0-rc.1-windows-arm64-setup.exe)

**稳定版** · [下载 macOS 2.3.0（Apple 芯片）](https://github.com/xyc0609/ollama-model-scheduler/releases/download/v2.3.0/Ollama-Residency-Scheduler-2.3.0-arm64.dmg)

候选版已在 Apple 芯片 Mac 真机和 Windows 11 ARM64 虚拟机上测试。Windows 测试使用 CPU，x64 真机和独立显卡仍待验证。Mac 应用使用临时签名，未经 Apple 公证。Windows 安装包未签名。详见[硬件兼容性](docs/hardware.md)和[测试记录](docs/validation.md#300-rc1)。

## Windows 安装与使用

1. 使用与操作系统一致的安装包。目标为 Windows 10 22H2 及以上 x64 和 Windows 11 x64 或 ARM64。x64 需要 .NET Framework 4.8，ARM64 需要 4.8.1。另行安装同架构的 Node.js 22 或以上版本、Windows 版 Ollama 和所需模型。安装程序不会下载模型或驱动。
2. 打开对应的 `windows-x64-setup.exe` 或 `windows-arm64-setup.exe` 结尾的文件。安装器检查系统、依赖与新程序的启动情况，按当前用户安装。候选包尚未进行 Authenticode 签名，请核对来源和 SHA-256。
3. 首次默认手动启动。首页选择“启动服务”。若 11434 已被占用，可在设置改用空闲端口并修改客户端地址。若已确认监听程序属于本机 Ollama，首页可记录并接管。请先等原任务结束，再按提示从原应用托盘退出。调度器不会强制停止其他实例。
4. 设置中可选登录启动、按需或手动。按需启动由本机 API 连接或匹配的进程名触发，例如 `Code.exe`。关闭窗口后保留托盘。可从首页或托盘暂停、恢复、切换工作模式和释放空闲模型。退出托盘前先完成正在执行的任务。
5. 使用相同架构安装包更新。在首页选“恢复原 Ollama”可停用调度、改回手动并按接管记录恢复原本地服务。卸载使用 Windows 的“已安装的应用”。程序目录为 `%LOCALAPPDATA%\Programs\OllamaResidencyScheduler\app`，配置和记录保留在 `%LOCALAPPDATA%\Ollama Residency Scheduler\Data`。

内存显示采用十进制 GB。独立显存与共享内存分开显示。显卡名称和驱动版本不能证明加速可用，实际放置以 Ollama 运行记录为准。无可信采样时显示未知，缺少必要数据时限制并发与预加载。应用级优先级需要本机登记的调用密钥。跨平台导入配置后请核对关联应用名称，Mac 使用应用标识，Windows 使用可执行文件名。

## macOS 开始使用

1. 在 Apple 芯片 Mac 上准备 macOS 14 或以上版本，把 Ollama.app 装到“应用程序”，安装 Node.js 22 或以上版本，并在 Ollama 中准备至少一个模型。安装包包含管理器和服务组件。Node、Ollama 和模型权重需单独安装。
2. 打开 arm64 安装镜像，将 **Ollama Residency Scheduler.app** 拖到“应用程序”。打开软件的“设置”，选择启动方式，在现有客户端空闲时点“启用 AI 服务”。已注册旧版后台服务的用户可在窗口内更新服务。
3. 建议从**平衡模式**开始。在“模型”中展开一行，即可编辑显示名称、用途和分类。希望代码补全随时可用时，在符合条件的本地模型编辑页勾选常驻代码补全。新安装由用户指定模型。
4. 打开常用 AI 软件即可使用。首页按实际运行内存从大到小显示当前驻留模型，以十进制 GB 显示整机内存，并列出等待任务。“运行记录”可查看释放原因、筛选类型、搜索模型和展开详情。关闭管理器窗口后，后台继续处理任务。

## 两个平台的模型驻留

一个主模型可以与多个轻量模型同时驻留，例如 BGE 向量检索和专用代码补全模型。网关通过 Ollama 的驻留清单和真实请求响应验证热 runner 并行。证据不足或开启「串行处理任务」时，每次处理一个任务。切换主模型时，调度器确认旧主模型卸载后再加载新模型。

调度器结合系统内存压力、模型权重、上下文、已观测的 runner 内存和系统安全预留来判断能否加载。内存紧张时，其他活动任务可以继续运行，空闲的普通辅助模型、向量检索或重排序模型、主模型依次释放。专用补全模型仅在严重内存压力下最后释放，内存稳定后自动恢复。原生重排序取决于当前 Ollama 的支持情况。

| 工作模式 | 主模型和普通辅助模型完成最后一个任务后的行为 |
|---|---|
| 节能 | 空闲 3 分钟后释放 |
| 平衡 | 空闲 15 分钟后释放 |
| 性能 | 内存充足时持续驻留。切换时可释放旧主模型。 |
| 智能 | 结合内存压力和余量、供电、热状态、近期使用和加载成本调整驻留时间。 |

可在模型编辑页单独设置空闲时间、优先保留、任务完成后释放，或让符合条件的轻量模型持续驻留。每种策略都受系统内存保护、主模型上限和启动方式约束。本地运行档案分别记录 Ollama 报告的运行内存、预计运行内存和预计加载峰值。

首页、Mac 菜单栏和 Windows 托盘可等待活动任务结束后释放非必要模型、仅保留常驻补全，或暂停和恢复接收任务。模型详情按实际可用预算给出安全上下文建议。网关原样转发客户端指定的上下文和推理参数。

运行记录支持按模型、任务类型和时间范围查看首 Token、Token/s、加载和排队耗时、成功率、内存历史与估算偏差。高级设置可以开启智能预加载、设置任务和应用优先级，以及分别设置排队、加载和推理超时。推理默认不限时。

启动方式可以与任意工作模式组合。**随登录启动**会在登录后启动服务，无需打开窗口。**手动启动**可在设置中开始或停止。**按需自动启动**支持选择本机应用，也支持本地 API 唤醒。在 macOS 上，launchd 保留本机端口，原生轻量监听组件接收应用列表变更。全部关联应用退出且任务结束后，通常在 60 至 90 秒内释放托管模型并停止本次调度会话。监听组件继续等待下一次启动，独立运行的 Ollama 服务保留自己的生命周期。

## macOS 安装与恢复

默认代理端口为 **11434**，后端端口为 **11435**，仅监听本机 IPv4 回环地址。安装时检查已有服务归属，遇到未知端口占用会提示。设置的“高级设置”可以检查端口和分类限制。“停用并恢复原 Ollama 服务”会先要求确认，再恢复安装时记录的服务。“释放内存”保留磁盘上的模型文件。

首次打开时请按 macOS 提示操作。历史版本可在 [GitHub Releases](https://github.com/xyc0609/ollama-model-scheduler/releases) 查看。

设置中可运行只读服务诊断并导出脱敏 JSON。版本检查在 App 中读取 GitHub Releases，可查看正式版、预发布版和更新日志，再打开下载页。可选的正式版提醒仅在窗口处于前台时检查。调度可完全离线运行。

配置文件包含模型分类、名称、优先级、驻留规则、调度模式、高级设置和关联应用。导入时验证格式，可在设置恢复上次导入前的配置。需要应用级优先级时，在高级设置登记本机调用密钥，再填入客户端 API 密钥栏。其他请求按模型或任务优先级处理，导出文件省略本机调用密钥。

## 构建与验收

Windows 使用系统提供的 .NET Framework 编译器。在对应架构上构建并检查安装器。

```powershell
node scripts/build-windows.mjs x64 --verify
# ARM64 系统使用下列命令
node scripts/build-windows.mjs arm64 --verify
```

在配有 Apple 命令行工具和 Node.js 22 或以上版本的 Apple 芯片 Mac 上执行以下命令。

```sh
node --test --test-timeout=30000 tests/scheduler.test.mjs tests/policy.test.mjs tests/cross-platform.test.mjs
bash scripts/build-macos.sh
```

新项目的构建产物位于 `dist/`。当该目录的 App 已链接到安装位置时，构建暂存至 `work/build/`。参见 [跨平台验证](docs/validation.md#300-rc1)、[架构说明](docs/architecture.md)、[客户端兼容性](docs/compatibility.md)、[开源调研](docs/research.zh-CN.md)和[版本记录](CHANGELOG.md)。项目使用 MIT 许可证。
