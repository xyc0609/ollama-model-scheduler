import AppKit
import SwiftUI
import UserNotifications

struct Host: Decodable {
  var total, available: Double
  var pressure: String
  var recovering: Bool?
}
struct Resident: Decodable, Identifiable {
  var name: String
  var size: Double
  var context_length: Int?
  var role: String?
  var priority: Int?
  var preferred: Bool?
  var residentSince: Double?
  var idleSince: Double?
  var id: String { name }
}
struct QueueState: Decodable {
  var active: String?
  var waiting: Int
  var pending: [String]?
}
struct Rule: Codable {
  var group: String?
  var pinned: Bool?
  var displayName, purpose: String?
  var priority: Int?
  var residency: String?
  var idleSeconds: Int?
}
struct Settings: Codable {
  var maxResident = 2, reserveGiB = 8, idleSeconds = 900, queueTimeoutSeconds = 180
  var workMode: String? = "balanced"
  var autocomplete = ""
  var groups = ["llm": 1, "autocomplete": 1, "embedding": 1, "reranker": 1, "auxiliary": 1]
  var models = [String: Rule]()
  var serial: Bool?
  var loadTimeoutSeconds, inferenceTimeoutSeconds: Int?
  var preload: Bool?
  var taskPriorities, appPriorities: [String: Int]?
}
struct Activity: Codable, Identifiable {
  var at, event: String
  var model, reason, group, requestId, operation, pressure: String?
  var status: Int?
  var models: [String]?
  var elapsedMs, waitMs: Int?
  var available: Double?
  var id: String { at + event + (requestId ?? "") + (model ?? "") + (models ?? []).joined(separator: ",") }
}
struct TaskStatus: Decodable, Identifiable {
  var id, model, operation, state: String
  var reason: String?
}
struct ExecutionStatus: Decodable {
  var mode: String
  var active, waiting: Int
  var tasks: [TaskStatus]
}
struct Forecast: Decodable {
  var runtime, peak: Double
  var context: Int
}
struct ContextRecommendation: Decodable {
  var context: Int
  var warning: Bool
  var releasable: [String]
}
struct ModelProfile: Decodable {
  var loadMs, context, failures: Int?
  var lastUsed, hostDelta, errorBytes: Double?
}
struct ResourceState: Decodable {
  var paused: Bool
  var pending, issue: String?
}
struct PowerReading: Decodable {
  var source, thermal: String
  var percent: Int?
}
struct AdaptiveState: Decodable {
  var state: String
  var power: PowerReading?
}
struct Status: Decodable {
  var memory: Host
  var residencyFresh: Bool?
  var residents: [Resident]
  var queue, autocompleteQueue: QueueState
  var activity: [Activity]
  var settings: Settings
  var activeRequests: Int?
  var phases: [String:String]?
  var startupProblem: String?
  var execution: ExecutionStatus?
  var resources: ResourceState?
  var adaptive: AdaptiveState?
}
struct Model: Decodable, Identifiable {
  var name, group: String
  var role: String?
  var pinned: Bool
  var priority: Int
  var displayName, purpose, parameterSize, quantization: String?
  var aliases: [String]?
  var contextLength: Int?
  var parameters: Double?
  var capabilities: [String]
  var bytes: Double
  var residency: String?
  var forecast: Forecast?
  var contexts: [Forecast]?
  var recommendation: ContextRecommendation?
  var profile: ModelProfile?
  var id: String { name }
  var supportsDedicatedCompletion: Bool {
    let count = parameters ?? 0
    return capabilities.contains("completion") && bytes > 0 && bytes <= 12 * gibibyte
      && count > 0 && count <= 14e9
  }
}
enum Tool {
  static let fm = FileManager.default
  static let env = ProcessInfo.processInfo.environment
  static var root: URL {
    let profile = env["ORS_TEST_PROFILE"].map { " " + $0 } ?? ""
    return fm.homeDirectoryForCurrentUser.appendingPathComponent(
      "Library/Application Support/Ollama Residency Manager" + profile)
  }
  static func run(_ exe: String, _ args: [String], input: Data? = nil) async throws -> Data {
    try await Task.detached {
      let task = Process()
      let pipe = Pipe()
      task.executableURL = URL(fileURLWithPath: exe)
      task.arguments = args
      task.standardOutput = pipe
      task.standardError = pipe
      let standardInput = input.map { _ in Pipe() }
      if let standardInput { task.standardInput = standardInput }
      try task.run()
      if let input, let standardInput {
        try standardInput.fileHandleForWriting.write(contentsOf: input)
        try standardInput.fileHandleForWriting.close()
      }
      let bytes = pipe.fileHandleForReading.readDataToEndOfFile()
      task.waitUntilExit()
      guard task.terminationStatus == 0 else {
        throw NSError(
          domain: "Service", code: Int(task.terminationStatus),
          userInfo: [NSLocalizedDescriptionKey: String(decoding: bytes.prefix(1000), as: UTF8.self)]
        )
      }
      return bytes
    }.value
  }
  static func request(_ route: String, body: Data? = nil, timeout: Int = 600) async throws -> Data {
    var args = [
      "--silent", "--show-error", "--fail-with-body", "--max-time", String(timeout), "--unix-socket",
      root.appendingPathComponent("control.sock").path, "http://localhost" + route,
    ]
    if let body {
      args += [
        "-H", "Content-Type: application/json", "--data-binary",
        String(decoding: body, as: UTF8.self),
      ]
    }
    return try await run("/usr/bin/curl", args)
  }
  @discardableResult static func service(_ args: [String], input: Data? = nil) async throws -> Data {
    let paths =
      ["/opt/homebrew/bin/node", "/usr/local/bin/node"]
      + (env["PATH"] ?? "").components(separatedBy: ":").filter { $0.hasPrefix("/") }.map {
        $0 + "/node"
      }
    guard let node = paths.first(where: { fm.isExecutableFile(atPath: $0) }),
      let script = Bundle.main.url(forResource: "service", withExtension: "mjs")
    else {
      throw NSError(
        domain: "Service", code: 1,
        userInfo: [
          NSLocalizedDescriptionKey:
            "Node.js 22+ / Ollama.app required · 需要 Node.js 22+ 与 Ollama.app"
        ])
    }
    return try await run(node, [script.path] + args, input: input)
  }
}
func localized(_ code: String, _ en: Bool) -> String {
  let names = [
    "normal": ["正常", "Normal"], "warning": ["警告", "Warning"], "critical": ["严重", "Critical"],
    "eco": ["节能模式", "Eco"], "balanced": ["平衡模式", "Balanced"], "performance": ["性能模式", "Performance"],
    "adaptive": ["智能模式", "Adaptive"], "retaining": ["延长驻留", "Extended residency"],
    "resource-release-failed": ["释放操作未完成，请查看诊断", "Release needs attention. Check service diagnostics."],
    "release-support": ["释放非必要模型", "Release nonessential models"],
    "completion-only": ["仅保留常驻补全模型", "Keep dedicated completion only"],
    "preload-skipped": ["已跳过预加载", "Preload skipped"],
    "inference-failed": ["Ollama 返回推理错误", "Ollama returned an inference error"],
    "embedding-batch": ["批量向量化", "Batch embeddings"],
    "ac": ["外接电源", "External power"], "battery": ["电池供电", "Battery"],
    "nominal": ["正常", "Nominal"], "fair": ["轻度升温", "Fair"], "serious": ["较高", "Serious"],
    "login": ["登录电脑时自动启动", "Start at login"], "demand": ["使用 AI 软件时自动启动", "Start on demand"],
    "manual": ["由我手动启动", "Start manually"], "llm": ["通用 AI 助手", "AI assistant"],
    "embedding": ["向量检索", "Embedding"], "autocomplete": ["代码补全", "Code completion"],
    "reranker": ["重排序", "Reranking"], "auxiliary": ["轻量辅助", "Lightweight auxiliary"],
    "idle-timeout": ["空闲超时", "Idle timeout"], "memory-budget": ["需要为新模型释放内存", "Memory needed for a new model"],
    "memory-pressure": ["系统内存压力", "System memory pressure"], "main-switch": ["切换主模型", "Main model switch"],
    "manual-release": ["手动释放", "Manual release"], "main-limit": ["已达到主模型上限", "Main model limit"],
    "service-stop": ["服务停止", "Service stopped"], "backend-release": ["Ollama 释放", "Released by Ollama"],
    "completion-changed": ["更换补全模型", "Completion model changed"],
    "task-complete": ["任务完成后释放", "Release after task"],
    "resident-ready": ["已就绪", "Ready"],
    "admitted": ["已通过内存检查", "Memory check passed"], "dispatch": ["开始处理任务", "Task started"],
    "loading": ["正在加载", "Loading"], "switch-ready": ["已就绪", "Ready"], "finished": ["任务完成", "Task completed"],
    "unloaded": ["已释放内存", "Memory released"], "releasing": ["卸载中", "Releasing"],
    "waiting": ["等待执行", "Waiting"], "error": ["异常", "Issue"], "ready": ["已就绪", "Ready"],
    "active": ["正在使用", "In use"], "cold": ["未加载", "Unloaded"], "unknown": ["等待确认", "Awaiting status"],
    "generating": ["正在生成", "Generating"], "retrieving": ["正在检索", "Retrieving"],
    "completing": ["正在补全", "Completing"], "ranking": ["正在重排序", "Reranking"],
    "idle-resident": ["空闲驻留", "Resident and idle"], "preparing": ["准备执行", "Preparing"],
    "parallel": ["并行执行", "Parallel scheduling"], "cancelled": ["任务已取消", "Task cancelled"],
    "fallback": ["切换为串行调度", "Switched to serial scheduling"],
    "pressure": ["内存压力升高", "Memory pressure increased"], "recovered": ["已恢复", "Recovered"],
    "memory-recovered": ["内存已恢复", "Memory recovered"], "backend-reconnected": ["已重新连接 Ollama", "Ollama reconnected"],
    "backend-busy": ["Ollama 暂时繁忙，使用串行调度", "Ollama is busy. Scheduling is serial."],
    "unsupported-backend": ["当前 Ollama 版本使用串行调度", "This Ollama version uses serial scheduling"],
    "manual-serial": ["已启用串行调度", "Serial scheduling is enabled"],
    "memory-unavailable": ["无法读取内存状态", "Memory reading unavailable"],
    "memory-check-failed": ["暂时无法完成内存检查", "Memory check temporarily unavailable"],
    "lane-busy": ["等待同类任务或同一模型完成", "Waiting for the task on this lane or model"],
    "waiting-for-idle": ["等待活动任务完成后调整模型", "Waiting to change residency after active tasks finish"],
    "model-preparing": ["等待模型加载或释放确认", "Waiting for a model load or release to finish"],
    "model-cooldown": ["等待模型释放后的缓冲期", "Waiting for the model cooldown"],
    "load-unconfirmed": ["Ollama 未确认上一次加载", "Ollama has not confirmed the previous load"],
    "load-reconciled": ["已恢复模型加载状态", "Model loading state recovered"],
    "interrupted-load": ["网关恢复后清理中断的加载", "Interrupted load cleaned up after recovery"],
    "completion-retry": ["补全模型会在内存可用时重试", "Completion will retry when memory is available"],
    "service-busy": ["等待服务准备完成", "Waiting for the service to finish preparation"],
    "system-resumed": ["系统唤醒后已重新检查调度状态", "Scheduling state refreshed after system wake"],
    "verifying-parallel": ["等待确认后端并行能力", "Waiting to confirm backend concurrency"],
    "observing-parallel": ["验证后端并行能力中", "Checking backend concurrency"],
    "parallel-unobserved": ["暂时使用串行调度", "Temporarily using serial scheduling"],
    "global": ["跟随全局模式", "Follow global mode"], "prefer": ["优先保留", "Prefer keeping resident"],
    "always": ["持续驻留", "Keep resident"], "immediate": ["任务完成后释放", "Release after each task"],
    "idle-3": ["空闲 3 分钟后释放", "Release after 3 minutes idle"],
    "idle-5": ["空闲 5 分钟后释放", "Release after 5 minutes idle"],
    "idle-15": ["空闲 15 分钟后释放", "Release after 15 minutes idle"],
    "idle-30": ["空闲 30 分钟后释放", "Release after 30 minutes idle"],
    "custom": ["自定义空闲时间", "Custom idle time"],
    "healthy": ["正常", "Healthy"], "idle": ["待命", "Idle"], "free": ["空闲", "Free"],
    "owned": ["由本服务使用", "Owned by this service"], "unverified": ["尚未确认", "Unconfirmed"],
    "unconfigured": ["未配置", "Unconfigured"], "unavailable": ["未响应", "Unavailable"],
    "job-mismatch": ["注册状态或配置需检查", "Check registration or configuration"],
    "port-conflict": ["端口由其他进程占用", "Port owned by another process"],
    "long-task": ["有任务超过两分钟", "A task is older than two minutes"],
    "recent-failures": ["存在近期加载异常", "Recent load failures"],
    "initialization": ["模型初始化异常", "Model initialization issue"],
    "configuration": ["模型配置异常", "Model configuration issue"]
  ]
  return names[code]?[en ? 1 : 0] ?? code
}
extension String { var nonempty: String? { isEmpty ? nil : self } }
struct Startup: Codable, Equatable {
  var mode = "manual"
  var apps = [String]()
}
struct Installation: Decodable { var startup: Startup?; var version: Int? }
func saved<T: Decodable>(_ name: String, _ type: T.Type) -> T? {
  guard let data = try? Data(contentsOf: Tool.root.appendingPathComponent(name)) else { return nil }
  return try? JSONDecoder().decode(T.self, from: data)
}
func helpFor(_ message: String, _ en: Bool) -> String {
  let text = message.lowercased()
  if text.contains("active") || text.contains("drain") || text.contains("open connections") {
    return en ? "A task or connection is still active. Wait for it to finish and try again." : "仍有任务或连接正在使用服务，请等它结束后重试。"
  }
  if text.contains("memory") { return en ? "Memory is tight. Close unused apps or choose a smaller model." : "可用内存不足。请关闭闲置应用或选择较小的模型。" }
  if text.contains("port") || text.contains("launchagent") { return en ? "The service could not take its port. Check the ports and existing services in Advanced." : "服务未能接管端口。请在高级设置中检查端口及已有服务。" }
  if text.contains("completion") || text.contains("autocomplete") { return en ? "Choose an installed model that supports code completion." : "请在模型页选择已安装且支持代码补全的模型。" }
  if text.contains("node") || text.contains("ollama.app") { return en ? "Install Ollama in Applications and Node.js 22 or later, then retry." : "请将 Ollama 安装到“应用程序”，并安装 Node.js 22 或以上版本后重试。" }
  if text.contains("disabled") || text.contains("limit") { return en ? "Check enabled model groups in Advanced." : "请在高级设置中检查已启用的模型分类。" }
  return en ? "Could not complete the operation. Check that Ollama is available, then retry. Details are in Advanced." : "操作未完成。请检查 Ollama 是否可用后重试，可在高级设置查看详情。"
}
@MainActor final class Manager: ObservableObject {
  @Published var status: Status?
  @Published var models = [Model]()
  @Published var error = ""
  @Published var working = false
  @Published var installed = false
  @Published var config = Settings()
  @Published var startup = Startup()
  @Published var offlineEvents = [Activity]()
  @Published var feedback = ""
  private var dismissFeedback: Task<Void, Never>?
  @Published var starting = false
  @Published private(set) var displayMemory: DisplayMemory?
  @Published private(set) var pendingMode: String?
  @Published private(set) var pendingStartup: String?
  @Published private(set) var workingModel: Bool = false
  @Published var legacyService = false
  private var lastIssue = ""
  private var reading = false
  func notifyIssue(_ issue: String) {
    defer { lastIssue = issue }
    guard !issue.isEmpty, issue != lastIssue, UserDefaults.standard.bool(forKey: "notifications") else { return }
    let content = UNMutableNotificationContent()
    content.title = "Ollama Residency Scheduler"
    content.body = issue
    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "service-issue", content: content, trigger: nil))
  }
  func refresh(models include: Bool = false) async {
    guard !reading else { return }
    reading = true
    defer { reading = false }
    installed = FileManager.default.fileExists(
      atPath: Tool.root.appendingPathComponent("installation.json").path)
    let installation = saved("installation.json", Installation.self)
    legacyService = installed && (installation?.version ?? 0) < 8
    displayMemory = DisplayMemory.read()
    startup = installation?.startup
      ?? (installed ? Startup(mode: "login") : saved("startup.json", Startup.self) ?? Startup())
    if let local = saved("settings.json", Settings.self) { config = local }
    let en = UserDefaults.standard.object(forKey: "English") as? Bool ?? !(Locale.preferredLanguages.first ?? "en").hasPrefix("zh")
    do {
      status = try await JSONDecoder().decode(Status.self, from: Tool.request("/status", timeout: 4))
      if let current = status?.settings { config = current }
      if status?.startupProblem != nil {
        notifyIssue(en ? "Check the selected completion model and available memory in Settings." : "请在设置中检查常驻补全模型和可用内存。")
      } else { notifyIssue("") }
      if include || models.isEmpty {
        if let updated = try? await JSONDecoder().decode(
          [Model].self, from: Tool.request("/models", timeout: 15))
        {
          models = updated
        }
      }
    } catch {
      status = nil
      if let journal = try? String(contentsOf: Tool.root.appendingPathComponent("activity.jsonl"), encoding: .utf8) {
        offlineEvents = journal.split(separator: "\n").suffix(120).compactMap {
          try? JSONDecoder().decode(Activity.self, from: Data($0.utf8))
        }
      }
      if installed && startup.mode == "login" {
        self.error = error.localizedDescription
        notifyIssue(en ? "AI service is unavailable. Open the manager to check its status." : "AI 服务暂不可用，请打开管理器检查状态。")
      }

    }
  }
  func act(_ work: @escaping () async throws -> Void) {
    guard !working else { return }
    working = true
    error = ""
    dismissFeedback?.cancel()
    feedback = ""
    Task {
      do {
        try await work()
        feedback = "ok"
        dismissFeedback = Task {
          try? await Task.sleep(for: .seconds(3))
          if !Task.isCancelled { feedback = "" }
        }
      } catch { self.error = error.localizedDescription }
      while reading { try? await Task.sleep(for: .milliseconds(30)) }
      await refresh(models: true)
      starting = false
      working = false
      pendingMode = nil
      pendingStartup = nil
      workingModel = false
    }
  }
  func save(_ settings: Settings) {
    guard !working else { return }
    if settings.workMode != config.workMode { pendingMode = settings.workMode }
    act {
      let data = try JSONEncoder().encode(settings)
      if self.status != nil { _ = try await Tool.request("/settings", body: data) }
      else { _ = try await Tool.service(["settings", String(decoding: data, as: UTF8.self)]) }
    }
  }
  func selectCompletion(_ model: Model, in settings: inout Settings) {
    settings.autocomplete = model.name
    settings.models[modelID(model.name), default: Rule()].group = "autocomplete"
    settings.groups["autocomplete"] = 1
  }
  func keepCompletionReady(_ model: Model) {
    guard !working, model.supportsDedicatedCompletion else { return }
    var settings = config
    selectCompletion(model, in: &settings)
    workingModel = true
    save(settings)
  }
  func setStartup(_ value: Startup) {
    guard !working, value != startup else { return }
    if value.mode != startup.mode { pendingStartup = value.mode }
    act {
      let ids = try JSONEncoder().encode(value.apps)
      _ = try await Tool.service(["configure", value.mode, String(decoding: ids, as: UTF8.self)])
    }
  }
  func start(port: String, backend: String) {
    guard !working else { return }
    starting = true
    act {
      let ids = try JSONEncoder().encode(self.startup.apps)
      _ = try await Tool.service(self.installed ? ["start"] : ["install", port, backend, self.startup.mode, String(decoding: ids, as: UTF8.self)])
    }
  }
  func resident(_ name: String) -> Resident? {
    guard let status, status.residencyFresh != false else { return nil }
    return status.residents.first { modelID($0.name) == modelID(name) }
  }
  func modelID(_ name: String) -> String {
    var id = name.lowercased()
    for prefix in ["registry.ollama.ai/", "library/"] where id.hasPrefix(prefix) {
      id.removeFirst(prefix.count)
    }
    if id.split(separator: "/").last?.contains(":") == false { id += ":latest" }
    return id
  }
  func title(for name: String) -> String {
    if let title = config.models[modelID(name)]?.displayName?.nonempty { return title }
    let short = shortTitle(name)
    let hasNamesake = models.contains { modelID($0.name) != modelID(name) && shortTitle($0.name) == short }
    if hasNamesake, let separator = name.lastIndex(of: ":"), name[separator...].firstIndex(of: "/") == nil {
      let variant = readable(String(name[name.index(after: separator)...]))
      return short + " · " + variant
    }
    return short
  }
  private func shortTitle(_ name: String) -> String {
    let base = name.split(separator: "/").last.map(String.init) ?? name
    return readable(base.split(separator: ":").first.map(String.init) ?? name)
  }
  private func readable(_ text: String) -> String {
    text.replacingOccurrences(of: "[-_]+", with: " ", options: .regularExpression)
  }

  func role(for model: Model) -> String { model.role ?? model.group }
  func lastRelease(for name: String) -> Activity? {
    let id = modelID(name)
    return (status?.activity ?? offlineEvents).last {
      $0.event == "unloaded" && ($0.models ?? []).contains { modelID($0) == id }
    }
  }

  func modelState(_ name: String) -> String {
    guard let s = status else { return "unknown" }
    let id = modelID(name)
    if let phase = s.phases?[id] { return phase }
    if let execution = s.execution {
      if let task = execution.tasks.first(where: { modelID($0.model) == id && $0.state == "running" }) {
        switch task.operation {
        case "embedding": return "retrieving"
        case "reranker": return "ranking"
        case "completion": return "completing"
        default: return "generating"
        }
      }
      if s.residencyFresh == false { return "unknown" }
      if resident(name) != nil { return "idle-resident" }
      if execution.tasks.contains(where: { modelID($0.model) == id }) { return "waiting" }
      return "cold"
    }
    if [s.queue.active, s.autocompleteQueue.active].compactMap({ $0 }).map(modelID).contains(id) {
      return s.residencyFresh != false && resident(name) == nil ? "waiting" : "active"
    }
    if ((s.queue.pending ?? []) + (s.autocompleteQueue.pending ?? [])).map(modelID).contains(id) { return "waiting" }
    if s.residencyFresh == false { return "unknown" }
    if resident(name) != nil { return "ready" }
    if s.activity.last(where: { $0.model.map(modelID) == id })?.event == "error" { return "error" }
    return "cold"
  }
  func change(_ model: Model, _ action: String) {
    guard !working else { return }
    workingModel = true
    act {
      _ = try await Tool.request(
        "/model", body: JSONEncoder().encode(["model": model.name, "action": action]), timeout: 0)
    }
  }
  func manageResources(_ action: String) {
    act {
      _ = try await Tool.request("/resources", body: JSONEncoder().encode(["action": action]), timeout: 5)
    }
  }
}
enum Page: String, CaseIterable, Identifiable {
  case dashboard, models, settings, activity
  var id: String { rawValue }
  var icon: String {
    switch self {
    case .dashboard: "gauge.with.dots.needle.67percent"
    case .models: "square.stack.3d.up"
    case .settings: "slider.horizontal.3"
    case .activity: "waveform.path.ecg"
    }
  }
  func title(_ en: Bool) -> String {
    switch self {
    case .dashboard: en ? "Home" : "首页"
    case .models: en ? "Models" : "模型"
    case .settings: en ? "Settings" : "设置"
    case .activity: en ? "Activity" : "运行记录"
    }
  }
}
struct Console: View {
  @EnvironmentObject var app: Manager
  @AppStorage("English") var en = !(Locale.preferredLanguages.first ?? "en").hasPrefix("zh")
  @AppStorage("appearance") var appearance = 0
  @AppStorage("selectedPage") var page: Page = .dashboard
  @Environment(\.scenePhase) var phase
  @Environment(\.accessibilityReduceMotion) var reduceMotion
  @State private var confirmServiceUpdate = false
  @StateObject private var updates = ReleaseUpdates()
  @AppStorage("updateReminders") private var updateReminders = false
  var body: some View {
    NavigationSplitView {
      List(Page.allCases, selection: Binding<Page?>(get: { page }, set: { if let p = $0 { page = p } })) { p in Label(p.title(en), systemImage: p.icon).tag(p) }
        .navigationSplitViewColumnWidth(min: 145, ideal: 165)
    } detail: {
      VStack(alignment: .leading, spacing: 16) {
        HStack {
          Text(page.title(en)).font(.largeTitle.bold()).id(page)
          Spacer()
          if app.working { ProgressView().controlSize(.small) }
          else if app.error.isEmpty && !app.feedback.isEmpty {
            Label(en ? "Changes applied" : "操作已完成", systemImage: "checkmark")
              .font(.callout).foregroundStyle(.secondary)
          }
          Button {
            Task { await app.refresh(models: true) }
          } label: {
            Image(systemName: "arrow.clockwise")
          }
          .help(en ? "Refresh" : "刷新")
        }
        if app.legacyService {
          Button(en ? "Update background service…" : "更新后台服务…") { confirmServiceUpdate = true }
        }
        if !app.error.isEmpty {
          HStack {
            Text(helpFor(app.error, en)).font(.caption).textSelection(.enabled)
            Spacer()
            Button {
              app.error = ""
            } label: {
              Image(systemName: "xmark")
            }
          }
        }
        ZStack(alignment: .topLeading) {
          Group {
            switch page {
            case .dashboard: Dashboard(en: en)
            case .models: Models(en: en)
            case .settings: Preferences(en: en)
            case .activity: Events(en: en)
            }
          }
          .id(page)
          .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
          .transition(reduceMotion ? .identity : .opacity.combined(with: .offset(x: 5, y: 3)))
        }
        .clipped()
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: page)
      }
      .padding(.horizontal, 22)
      .padding(.vertical, 16)
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }.frame(minWidth: 640, minHeight: 450)
      .environmentObject(updates)
      .alert(en ? "Update the background service?" : "更新后台服务？", isPresented: $confirmServiceUpdate) {
        Button(en ? "Cancel" : "取消", role: .cancel) {}
        Button(en ? "Update service" : "更新服务") { app.act { _ = try await Tool.service(["upgrade"]) } }
      } message: {
        Text(en ? "The scheduler checks for active requests, backs up the existing installation and preserves your startup method." :
          "调度器会先确认没有活动任务，再备份现有安装，并保留你的启动方式。")
      }
      .environment(\.locale, Locale(identifier: en ? "en" : "zh_CN"))
      .preferredColorScheme(appearance == 0 ? nil : appearance == 1 ? .light : .dark)
      .task(id: "\(phase)-\(page)") {
        guard phase == .active else { return }
        await app.refresh(models: page == .models)
        while !Task.isCancelled {
          let state = app.status?.execution
          let busy = app.workingModel || !(app.status?.phases?.isEmpty ?? true) ||
            (state?.active ?? 0) + (state?.waiting ?? 0) > 0
          try? await Task.sleep(for: .milliseconds(busy ? 1000 : 5000))
          guard !Task.isCancelled else { break }
          await app.refresh()
        }
      }
      .task(id: updateReminders && phase == .active) {
        if updateReminders && phase == .active { await updates.checkIfDue(english: en) }
      }
  }
}
@main struct ResidencyApp: App {
  @StateObject var app = Manager()
  @AppStorage("English") var en = !(Locale.preferredLanguages.first ?? "en").hasPrefix("zh")
  @Environment(\.openWindow) var openWindow
  var body: some Scene {
    Window("Ollama Residency Scheduler", id: "manager") { Console().environmentObject(app) }
      .defaultSize(width: 900, height: 640)
      .commands {
        CommandMenu(en ? "Navigate" : "前往") {
          ForEach(Array(Page.allCases.enumerated()), id: \.offset) { index, page in
            Button(page.title(en)) { UserDefaults.standard.set(page.rawValue, forKey: "selectedPage") }
              .keyboardShortcut(KeyEquivalent(Character(String(index + 1))), modifiers: .command)
          }
        }
      }
    MenuBarExtra("Ollama Residency Scheduler", systemImage: "cpu") {
      VStack(alignment: .leading, spacing: 9) {
        Text(
          app.status != nil
            ? (en ? "Service running" : "服务运行中") : (en ? "Service offline" : "服务未运行")
        ).font(.headline)
        if let st = app.status {
          if let memory = app.displayMemory {
            Text((en ? "Available · " : "可用内存 · ") + gigabytes(memory.available))
          }
          if st.residencyFresh != false {
            ForEach(st.residents) { Text(app.title(for: $0.name) + " · " + gigabytes($0.size)).font(.caption) }
          }
        }
        Divider()
        if app.status?.resources != nil { ResourceMenu(en: en) }
        Button(en ? "Open manager" : "打开管理器") {
          NSApp.activate(ignoringOtherApps: true)
          openWindow(id: "manager")
        }
        Button(en ? "Quit manager" : "退出管理器") { NSApp.terminate(nil) }
      }.padding().environmentObject(app).task { await app.refresh() }
    }.menuBarExtraStyle(.window)
  }
}
