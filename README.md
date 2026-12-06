# Ollama 本机模型内存调度

OpenCode、Continue、长期记忆和 CLI 继续访问原有的 `localhost:11434`。用户级 LaunchAgent 用已安装的 Ollama App 内置 CLI 启动唯一的后端，后端只绑定 `127.0.0.1:11435`，环境变量 `OLLAMA_MAX_LOADED_MODELS=2` 提供总数上限。调度入口使用已安装的 Node.js，无需安装 npm 包。

调度入口保留 Continue 配置中的 `qwen2.5-coder:7b-base`。其余已安装模型通过 `/api/tags` 发现，共享另一个槽位。调度器等待上个请求结束，用 `/api/generate` 和 `keep_alive: 0` 卸载旧模型，并用 `/api/ps` 确认。BGE-M3 向量调用也占用共享槽位，并在结束后释放。模型请求正文会保留 OpenCode 的 `reasoning_effort`，嵌入和补全请求附加各自的驻留时间。

测试用 `node --test scheduler.test.mjs`。安装后的脚本和日志位于 `~/Library/Application Support/Ollama Residency Scheduler`，LaunchAgent 可从该位置运行，源代码保留在项目目录。网关事件只记录模型名、卸载确认和时间。两个 LaunchAgent 在当前 macOS 用户登录后启动，使用 Ollama App 中的固定可执行路径。保持 Ollama App 的独立登录项关闭，避免图形 App 另起一个原生服务争用端口。CLI 和客户端通过 11434 使用调度。11435 专供调度器，直接调用该端口会绕过策略。

若原生 Ollama 因硬件内存不足主动逐出补全 runner，网关会放弃该次大模型请求，释放相应槽位并尝试恢复补全。系统睡眠、进程退出和 Ollama 重启后，实际使用会重新加载模型。

安装前退出菜单栏 Ollama App，并确认 11434 和 11435 无监听。运行 `python3 macos-services.py install`。卸载运行 `python3 macos-services.py remove`，随后可重新打开 Ollama App 恢复原生启动方式。安装步骤不修改 OpenCode、Continue 或记忆配置文件。
