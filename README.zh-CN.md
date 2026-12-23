<p align="center">
  <img src="docs/assets/app-icon.png" width="104" height="104" alt="">
</p>

<h1 align="center">Ollama Residency Scheduler</h1>

<p align="center">
  在 macOS 和 Windows 上管理本地 Ollama 模型。<br>让一个主模型与代码补全、向量检索模型同时驻留，按需释放内存。
</p>

<p align="center">
  <a href="README.md">English</a> &nbsp;·&nbsp;
  <a href="#快速开始">快速开始</a> &nbsp;·&nbsp;
  <a href="#工作模式">工作模式</a> &nbsp;·&nbsp;
  <a href="CHANGELOG.md">版本记录</a>
</p>

<p align="center">
  <strong>下载 3.0.0-rc.1</strong> &nbsp;·&nbsp; <a href="https://github.com/xyc0609/ollama-model-scheduler/releases/tag/v3.0.0-rc.1">预发布版</a> &nbsp;·&nbsp; <a href="https://github.com/xyc0609/ollama-model-scheduler/releases/download/v3.0.0-rc.1/SHA256SUMS">SHA-256 校验值</a>
</p>

<p align="center">
  <a href="https://github.com/xyc0609/ollama-model-scheduler/releases/download/v3.0.0-rc.1/Ollama-Residency-Scheduler-3.0.0-rc.1-arm64.dmg"><img src="docs/assets/download-macos.svg" height="38" alt="下载 macOS Apple 芯片版（DMG）"></a>
  <a href="https://github.com/xyc0609/ollama-model-scheduler/releases/download/v3.0.0-rc.1/Ollama-Residency-Scheduler-3.0.0-rc.1-windows-x64-setup.exe"><img src="docs/assets/download-windows-x64.svg" height="38" alt="下载 Windows x64 版（EXE）"></a>
  <a href="https://github.com/xyc0609/ollama-model-scheduler/releases/download/v3.0.0-rc.1/Ollama-Residency-Scheduler-3.0.0-rc.1-windows-arm64-setup.exe"><img src="docs/assets/download-windows-arm64.svg" height="38" alt="下载 Windows ARM64 版（EXE）"></a>
</p>

<p align="center">
  <a href="https://github.com/xyc0609/ollama-model-scheduler/releases/download/v2.3.0/Ollama-Residency-Scheduler-2.3.0-arm64.dmg">macOS 2.3.0 稳定版 · Apple 芯片</a> &nbsp;·&nbsp; <a href="https://github.com/xyc0609/ollama-model-scheduler/releases">所有版本</a>
</p>

<p align="center">
  <a href="docs/assets/home-zh.png"><img src="docs/assets/home-zh.png" width="760" alt="macOS 版首页显示智能模式下同时驻留的 Qwen4、Qwen2.5 Coder 和 BGE-M3"></a>
  <br><sub>macOS · 3.0.0-rc.1 &nbsp;|&nbsp; Qwen4、Qwen2.5 Coder 和 BGE-M3 同时驻留。</sub>
</p>

## 快速开始

请先安装 **Node.js 22 或以上版本**、**Ollama**，并准备至少一个本地模型。调度器直接使用已有模型，安装包不包含模型权重或驱动。

| 安装包 | 系统要求 | 首次启动 |
| --- | --- | --- |
| **macOS** · Apple 芯片 | macOS 14 或以上版本，Ollama.app 位于“应用程序” | 打开 DMG，将应用拖入“应用程序”。在“设置”里选择启动方式，等现有任务完成后点“启用 AI 服务”。 |
| **Windows** · x64 | Windows 10 22H2 或 Windows 11，.NET Framework 4.8 | 运行 x64 安装包，安装到当前账户。在首页点“启动服务”。 |
| **Windows** · ARM64 | Windows 11，.NET Framework 4.8.1 | 选择 ARM64 版 Node.js、Ollama 和调度器。安装后在首页点“启动服务”。 |

**预发布版说明**　Mac 应用使用临时签名，未经 Apple 公证。Windows 安装包未签名。已在 Apple 芯片 Mac 真机和 Windows 11 ARM64 虚拟机上完成推理验证。Windows 测试使用 CPU，x64 真机和独立显卡推理仍待验证。详见[硬件兼容性](docs/hardware.md)和[测试记录](docs/validation.md#300-rc1)。

### 连接客户端

| 接口 | 默认地址 |
| --- | --- |
| Ollama | `http://127.0.0.1:11434` |
| OpenAI 兼容接口 | `http://127.0.0.1:11434/v1` |

已使用上述地址的客户端可以沿用原配置。若更改了端口，请同步更新客户端地址。调度器保留客户端指定的模型、上下文长度和推理参数。有关 OpenCode、VS Code 中的 Continue、AnythingLLM 和 Ollama CLI 的实测范围，请查看[客户端兼容性](docs/compatibility.md)。

<details>
<summary><strong>端口 11434 已被占用怎么办？</strong></summary>

- **macOS** 会在接管前检查原服务归属。网关和后端默认分别使用本机回环端口 `11434` 和 `11435`。若安装中止，可在“设置 → 高级设置”中核对端口。
- **Windows** 可改用其他空闲的本机端口。如果首页识别出原有 Ollama，可选择“接管原 Ollama”，等正在运行的任务完成后按提示退出原托盘应用。调度器会保存恢复信息。

</details>

## 工作模式

初次使用建议选择**平衡模式**。如果希望编辑器随时提供代码补全，可在“模型”中编辑符合条件的模型，将它设为常驻代码补全模型。首次安装时默认不指定。

| 模式 | 主模型与普通辅助模型空闲后的行为 |
| --- | --- |
| **节能** | 空闲 3 分钟后释放。 |
| **平衡** | 空闲 15 分钟后释放。 |
| **性能** | 内存充足时持续驻留。 |
| **智能** | 根据内存压力、供电、温度、近期使用频率和重新加载成本调整驻留时间。 |

**启动方式与工作模式独立。** 可以随登录启动、手动启动，或由本机请求和关联应用按需唤醒。关闭 Mac 窗口后，服务独立运行。Windows 管理器会留在系统托盘。

### 模型何时加载和释放

- **切换主模型**　等待当前主模型的任务结束，确认旧模型已卸载后，再加载新模型。内存允许时保留辅助模型。
- **同时驻留**　一个主模型可与代码补全、向量检索和重排序模型共存。后端能力和内存检查通过后，已加载的模型可并行处理请求。其余情况按顺序执行。
- **内存紧张**　依次释放空闲的普通辅助模型、向量检索与重排序模型、主模型。只有在内存压力严重时才最后释放常驻补全模型，压力缓解后自动恢复。

<details>
<summary><strong>模型规则、性能统计与任务优先级</strong></summary>

**模型**页区分文件大小、实测运行内存和预计加载峰值。可单独设置空闲超时、同级优先保留、用完释放，或让符合条件的轻量模型常驻。上下文建议根据实时可用内存计算。原生重排序能力取决于 Ollama 版本。

**首页、Mac 菜单栏和 Windows 托盘**可暂停接收新任务、恢复调度或释放空闲模型。释放操作会等待已有任务完成。内存采用十进制 GB。Windows 分开显示独立显存和共享内存，缺少可靠读数时可能限制并发和预加载。

**运行记录**可按模型、任务及时间范围筛选，查看卸载原因、内存历史、排队和加载耗时、首个 Token 延迟、生成速度与成功率。排队、加载和推理分别设置超时，推理默认不限时。

**高级设置**可调整等待任务的优先级，也能在智能模式下开启预加载。需要按应用识别请求时，先登记本机调用密钥，再填入客户端的 API 密钥栏。没有匹配密钥时按模型或任务类型调度。按需启动在 macOS 上匹配应用标识，在 Windows 上匹配进程名，例如 `Code.exe`。

</details>

<details>
<summary><strong>更新、配置迁移与恢复</strong></summary>

- **配置文件**包含模型名称、分类、优先级、驻留规则、关联应用和高级选项。导入前会校验格式并保留恢复副本，导出时省略本机调用密钥。跨平台迁移后请核对关联应用。
- **macOS** 可在应用内升级已注册的旧服务。进入“设置 → 高级设置 → 停用并恢复原 Ollama 服务”可恢复接管前的配置。诊断功能支持导出脱敏报告。检查更新时访问 GitHub Releases，日常调度可离线运行。
- **Windows** 升级请运行相同架构的安装包。若曾接管原服务，先在首页选择“恢复原 Ollama”，再通过系统的“已安装的应用”卸载。程序位于 `%LOCALAPPDATA%\Programs\OllamaResidencyScheduler\app`，配置和历史记录保留在 `%LOCALAPPDATA%\Ollama Residency Scheduler\Data`。
- **释放内存**会保留磁盘上的模型文件。macOS 按需模式下，全部关联应用退出且请求结束后，网关通常在 60 至 90 秒内停止，监听组件继续等待唤醒。独立管理的 Ollama 服务保留自己的启停规则。

</details>

## 开发与文档

[![构建与测试](https://github.com/xyc0609/ollama-model-scheduler/actions/workflows/check.yml/badge.svg?branch=main)](https://github.com/xyc0609/ollama-model-scheduler/actions/workflows/check.yml)

[架构说明](docs/architecture.md) · [硬件支持](docs/hardware.md) · [客户端兼容性](docs/compatibility.md) · [测试记录](docs/validation.md) · [开源调研](docs/research.zh-CN.md) · [贡献指南](.github/CONTRIBUTING.md) · [MIT 许可证](LICENSE)

<details>
<summary><strong>从源码构建与验证</strong></summary>

在项目根目录使用 Node.js 22 或以上版本运行共享测试。

```sh
node --test --test-timeout=30000 tests/scheduler.test.mjs tests/policy.test.mjs tests/cross-platform.test.mjs
```

在装有 Apple 命令行工具的 Apple 芯片 Mac 上构建。

```sh
bash scripts/build-macos.sh
```

Windows 使用系统自带的 .NET Framework 编译器。只需运行与系统架构对应的那一行。

```powershell
node scripts/build-windows.mjs x64 --verify
node scripts/build-windows.mjs arm64 --verify
```

默认输出到 `dist/`。如果其中的 Mac 应用是指向安装位置的符号链接，构建脚本会改用 `work/build/` 暂存。

</details>
