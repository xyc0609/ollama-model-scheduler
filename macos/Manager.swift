import AppKit
import SwiftUI
import UserNotifications

struct Host: Decodable {
  var total, available: Double
  var pressure: String
}
extension Host {
  static func localReading() -> Host? {
    var vm = vm_statistics64()
    var count = mach_msg_type_number_t(MemoryLayout<vm_statistics64>.size / MemoryLayout<integer_t>.size)
    let result = withUnsafeMutablePointer(to: &vm) {
      $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
        host_statistics64(mach_host_self(), HOST_VM_INFO64, $0, &count)
      }
    }
    var level: Int32 = 0
    var length = MemoryLayout<Int32>.size
    guard result == KERN_SUCCESS, sysctlbyname("kern.memorystatus_vm_pressure_level", &level, &length, nil, 0) == 0,
          let pressure = [1:"normal", 2:"warning", 4:"critical"][Int(level)] else { return nil }
    return Host(total: Double(ProcessInfo.processInfo.physicalMemory),
                available: (Double(vm.free_count) + Double(vm.inactive_count)) * Double(vm_kernel_page_size),
                pressure: pressure)
  }
}
struct Resident: Decodable, Identifiable {
  var name: String
  var size: Double
  var context_length: Int?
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
}
struct Settings: Codable {
  var maxResident = 2, reserveGiB = 8, idleSeconds = 900, queueTimeoutSeconds = 180
  var workMode: String? = "balanced"
  var autocomplete = ""
  var groups = ["llm": 1, "autocomplete": 1, "embedding": 1]
  var models = [String: Rule]()
}
struct Activity: Codable, Identifiable {
  var at, event: String
  var model, reason, group, requestId: String?
  var status: Int?
  var models: [String]?
  var elapsedMs, waitMs: Int?
  var available: Double?
  var id: String { at + event + (model ?? "") }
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
}
struct Model: Decodable, Identifiable {
  var name, group: String
  var pinned: Bool
  var priority: Int
  var displayName, purpose, parameterSize, quantization: String?
  var aliases: [String]?
  var contextLength: Int?
  var parameters: Double?
  var capabilities: [String]
  var bytes: Double
  var id: String { name }
}
enum Tool {
  static let fm = FileManager.default
  static let env = ProcessInfo.processInfo.environment
  static var root: URL {
    let profile = env["ORS_TEST_PROFILE"].map { " " + $0 } ?? ""
    return fm.homeDirectoryForCurrentUser.appendingPathComponent(
      "Library/Application Support/Ollama Residency Manager" + profile)
  }
  static func run(_ exe: String, _ args: [String]) async throws -> Data {
    try await Task.detached {
      let task = Process()
      let pipe = Pipe()
      task.executableURL = URL(fileURLWithPath: exe)
      task.arguments = args
      task.standardOutput = pipe
      task.standardError = pipe
      try task.run()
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
  static func request(_ route: String, body: Data? = nil) async throws -> Data {
    var args = [
      "--silent", "--show-error", "--fail-with-body", "--max-time", "240", "--unix-socket",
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
  @discardableResult static func service(_ args: [String]) async throws -> Data {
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
    return try await run(node, [script.path] + args)
  }
}
func localized(_ code: String, _ en: Bool) -> String {
  let names = [
    "normal": ["正常", "Normal"], "warning": ["偏高", "Elevated"], "critical": ["高", "High"],
    "eco": ["节能模式", "Eco"], "balanced": ["平衡模式", "Balanced"], "performance": ["性能模式", "Performance"],
    "login": ["登录电脑时自动启动", "Start at login"], "demand": ["使用 AI 软件时自动启动", "Start on demand"],
    "manual": ["由我手动启动", "Start manually"], "llm": ["通用 AI 助手", "AI assistant"],
    "embedding": ["向量检索", "Vector search"], "autocomplete": ["代码自动补全", "Code completion"],
    "admitted": ["已通过内存检查", "Memory check passed"], "dispatch": ["开始处理任务", "Task started"],
    "loading": ["正在加载", "Loading"], "switch-ready": ["已就绪", "Ready"], "finished": ["任务完成", "Task completed"],
    "unloaded": ["已释放内存", "Memory released"], "releasing": ["正在释放", "Releasing"],
    "waiting": ["等待执行", "Waiting"], "error": ["异常", "Issue"], "ready": ["已就绪", "Ready"],
    "active": ["正在使用", "In use"], "cold": ["未加载", "Unloaded"], "unknown": ["等待确认", "Awaiting status"]
  ]
  return names[code]?[en ? 1 : 0] ?? code
}
func gib(_ bytes: Double) -> String { String(format: "%.1f GiB", bytes / 1_073_741_824) }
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
  if text.contains("disabled") || text.contains("limit") { return en ? "Check the enabled model groups and residency limit in Advanced." : "请在高级设置中检查模型分类和驻留数量限制。" }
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
  @Published var starting = false
  @Published var localMemory: Host?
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
    legacyService = installed && installation?.version != 2
    startup = installation?.startup
      ?? (installed ? Startup(mode: "login") : saved("startup.json", Startup.self) ?? Startup())
    if let local = saved("settings.json", Settings.self) { config = local }
    let en = UserDefaults.standard.object(forKey: "English") as? Bool ?? !(Locale.preferredLanguages.first ?? "en").hasPrefix("zh")
    do {
      status = try await JSONDecoder().decode(Status.self, from: Tool.request("/status"))
      if let current = status?.settings { config = current }
      if status?.startupProblem != nil {
        notifyIssue(en ? "Check the selected completion model and available memory in Settings." : "请在设置中检查常驻补全模型和可用内存。")
      } else { notifyIssue("") }
      if include || models.isEmpty {
        if let updated = try? await JSONDecoder().decode(
          [Model].self, from: Tool.request("/models"))
        {
          models = updated
        }
      }
    } catch {
      status = nil
      localMemory = Host.localReading()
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
    Task {
      feedback = ""
      do { try await work(); feedback = "ok" } catch { self.error = error.localizedDescription }
      starting = false
      working = false
      await refresh(models: true)
    }
  }
  func save(_ settings: Settings) {
    act {
      let data = try JSONEncoder().encode(settings)
      if self.status != nil { _ = try await Tool.request("/settings", body: data) }
      else { _ = try await Tool.service(["settings", String(decoding: data, as: UTF8.self)]) }
    }
  }
  func setStartup(_ value: Startup) {
    act {
      let ids = try JSONEncoder().encode(value.apps)
      _ = try await Tool.service(["configure", value.mode, String(decoding: ids, as: UTF8.self)])
    }
  }
  func start(port: String, backend: String) {
    starting = true
    act {
      let ids = try JSONEncoder().encode(self.startup.apps)
      _ = try await Tool.service(self.installed ? ["start"] : ["install", port, backend, self.startup.mode, String(decoding: ids, as: UTF8.self)])
    }
  }
  func modelState(_ name: String) -> String {
    guard let s = status else { return "unknown" }
    if let phase = s.phases?[name.lowercased()] { return phase }
    if [s.queue.active, s.autocompleteQueue.active].contains(name) { return "active" }
    if ((s.queue.pending ?? []) + (s.autocompleteQueue.pending ?? [])).contains(name) { return "waiting" }
    if s.residencyFresh == false { return "unknown" }
    if s.residents.contains(where: { $0.name == name }) { return "ready" }
    if s.activity.last(where: { $0.model == name })?.event == "error" { return "error" }
    return "cold"
  }
  func change(_ model: Model, _ action: String) {
    act {
      _ = try await Tool.request(
        "/model", body: JSONEncoder().encode(["model": model.name, "action": action]))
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
  var body: some View {
    NavigationSplitView {
      List(Page.allCases, selection: Binding<Page?>(get: { page }, set: { if let p = $0 { page = p } })) { p in Label(p.title(en), systemImage: p.icon).tag(p) }
        .navigationSplitViewColumnWidth(min: 145, ideal: 165)
    } detail: {
      VStack(alignment: .leading, spacing: 16) {
        HStack {
          Text(page.title(en)).font(.largeTitle.bold())
          Spacer()
          if app.working { ProgressView().controlSize(.small) }
          Button {
            Task { await app.refresh(models: true) }
          } label: {
            Image(systemName: "arrow.clockwise")
          }
          .help(en ? "Refresh" : "刷新")
        }
        if app.legacyService {
          Button(en ? "Update the installed background service to 2.0" : "将已安装的后台服务更新到 2.0") {
            app.act { _ = try await Tool.service(["upgrade"]) }
          }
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
        if app.error.isEmpty && !app.feedback.isEmpty {
          Text(en ? "Changes applied" : "操作已完成").font(.caption).foregroundStyle(.secondary)
        }
        switch page {
        case .dashboard: Dashboard(en: en)
        case .models: Models(en: en)
        case .settings: Preferences(en: en)
        case .activity: Events(en: en)
        }
        Spacer(minLength: 0)
      }.padding(24).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }.frame(minWidth: 640, minHeight: 450)
      .environment(\.locale, Locale(identifier: en ? "en" : "zh_CN"))
      .preferredColorScheme(appearance == 0 ? nil : appearance == 1 ? .light : .dark)
      .task(id: phase) {
        guard phase == .active else { return }
        await app.refresh(models: true)
        while !Task.isCancelled {
          try? await Task.sleep(nanoseconds: 5_000_000_000)
          if !Task.isCancelled { await app.refresh() }
        }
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
          Text((en ? "Available · " : "可用内存 · ") + gib(st.memory.available))
          ForEach(st.residents) { Text($0.name + " · " + gib($0.size)).font(.caption) }
        }
        Divider()
        Button(en ? "Open manager" : "打开管理器") {
          NSApp.activate(ignoringOtherApps: true)
          openWindow(id: "manager")
        }
        Button(en ? "Quit manager" : "退出管理器") { NSApp.terminate(nil) }
      }.padding().task { await app.refresh() }
    }.menuBarExtraStyle(.window)
  }
}
