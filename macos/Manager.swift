import AppKit
import SwiftUI

struct Host: Decodable {
  var total, available: Double
  var pressure: String
}
struct Resident: Decodable, Identifiable {
  var name: String
  var size: Double
  var id: String { name }
}
struct QueueState: Decodable {
  var active: String?
  var waiting: Int
}
struct Rule: Codable {
  var group: String?
  var pinned: Bool?
  var priority: Int?
}
struct Settings: Codable {
  var maxResident = 2, reserveGiB = 8, idleSeconds = 300, queueTimeoutSeconds = 180
  var autocomplete = "qwen2.5-coder:7b-base"
  var groups = ["llm": 1, "autocomplete": 1, "embedding": 1]
  var models = [String: Rule]()
}
struct Activity: Decodable, Identifiable {
  var at, event: String
  var model, reason, group: String?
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
}
struct Model: Decodable, Identifiable {
  var name, group: String
  var pinned: Bool
  var priority: Int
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
  static func service(_ args: [String]) async throws {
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
    _ = try await run(node, [script.path] + args)
  }
}
func localized(_ code: String, _ en: Bool) -> String {
  let names = [
    "normal": ["正常", "Normal"], "warning": ["偏高", "Elevated"], "critical": ["严重", "Critical"],
    "llm": ["大语言模型", "LLM"], "autocomplete": ["代码补全", "Autocomplete"],
    "embedding": ["向量嵌入", "Embedding"],
    "admitted": ["已通过内存检查", "Memory check passed"], "dispatch": ["已派发请求", "Request dispatched"],
    "switch-ready": ["模型已就绪", "Model ready"], "finished": ["请求完成", "Request completed"],
    "unloaded": ["已确认卸载", "Unload confirmed"], "error": ["请求异常", "Request error"],
  ]
  return names[code]?[en ? 1 : 0] ?? code
}
func gib(_ bytes: Double) -> String { String(format: "%.1f GiB", bytes / 1_073_741_824) }

@MainActor final class Manager: ObservableObject {
  @Published var status: Status?
  @Published var models = [Model]()
  @Published var error = ""
  @Published var working = false
  @Published var installed = false
  private var reading = false
  func refresh(models include: Bool = false) async {
    guard !reading else { return }
    reading = true
    defer { reading = false }
    installed = FileManager.default.fileExists(
      atPath: Tool.root.appendingPathComponent("installation.json").path)
    do {
      status = try await JSONDecoder().decode(Status.self, from: Tool.request("/status"))
      if include || models.isEmpty {
        if let updated = try? await JSONDecoder().decode(
          [Model].self, from: Tool.request("/models"))
        {
          models = updated
        }
      }
    } catch {
      status = nil
      if installed { self.error = error.localizedDescription }
    }
  }
  func act(_ work: @escaping () async throws -> Void) {
    guard !working else { return }
    working = true
    error = ""
    Task {
      do { try await work() } catch { self.error = error.localizedDescription }
      working = false
      await refresh(models: true)
    }
  }
  func save(_ settings: Settings) {
    act { _ = try await Tool.request("/settings", body: JSONEncoder().encode(settings)) }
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
    case .dashboard: en ? "Dashboard" : "概览"
    case .models: en ? "Models" : "模型"
    case .settings: en ? "Settings" : "设置"
    case .activity: en ? "Activity" : "活动"
    }
  }
}
struct Console: View {
  @EnvironmentObject var app: Manager
  @AppStorage("English") var en = !(Locale.preferredLanguages.first ?? "en").hasPrefix("zh")
  @AppStorage("appearance") var appearance = 0
  @State var page: Page? = .dashboard
  @Environment(\.scenePhase) var phase
  var body: some View {
    NavigationSplitView {
      List(Page.allCases, selection: $page) { p in Label(p.title(en), systemImage: p.icon).tag(p) }
        .navigationSplitViewColumnWidth(min: 145, ideal: 165)
    } detail: {
      VStack(alignment: .leading, spacing: 16) {
        HStack {
          Text((page ?? .dashboard).title(en)).font(.largeTitle.bold())
          Spacer()
          if app.working { ProgressView().controlSize(.small) }
          Button {
            Task { await app.refresh(models: true) }
          } label: {
            Image(systemName: "arrow.clockwise")
          }
          .help(en ? "Refresh" : "刷新")
        }
        if !app.error.isEmpty {
          HStack {
            Text(app.error).font(.caption).textSelection(.enabled)
            Spacer()
            Button {
              app.error = ""
            } label: {
              Image(systemName: "xmark")
            }
          }
        }
        switch page ?? .dashboard {
        case .dashboard: Dashboard(en: en)
        case .models: Models(en: en)
        case .settings: Preferences(en: en)
        case .activity: Events(en: en)
        }
        Spacer(minLength: 0)
      }.padding(24).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }.frame(minWidth: 720, minHeight: 465)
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
struct Dashboard: View {
  @EnvironmentObject var app: Manager
  var en: Bool
  var body: some View {
    Label(
      app.status != nil
        ? (en ? "Scheduler running" : "调度器运行中") : (en ? "Service offline" : "服务未运行"),
      systemImage: "circle.fill"
    )
    .foregroundStyle(app.status != nil ? Color.green : Color.secondary)
    if let st = app.status {
      GroupBox {
        VStack(alignment: .leading, spacing: 10) {
          HStack {
            Text(en ? "Available memory" : "可用内存")
            Spacer()
            Text(gib(st.memory.available)).font(.title2.monospacedDigit())
          }
          ProgressView(value: max(0, min(1, 1 - st.memory.available / st.memory.total)))
          HStack {
            Text((en ? "Total " : "总计 ") + gib(st.memory.total))
            Spacer()
            Text((en ? "Pressure · " : "内存压力 · ") + localized(st.memory.pressure, en))
          }.font(.caption)
        }.padding(6)
      }
      Text(en ? "Resident models" : "已驻留模型").font(.headline)
      if st.residencyFresh == false {
        Text(
          en
            ? "Ollama is busy or unavailable. Showing the last residency reading."
            : "Ollama 忙碌或暂不可用，显示上次驻留记录。"
        ).font(.caption).foregroundStyle(.secondary)
      }
      ForEach(st.residents) { r in
        HStack {
          Image(systemName: "cpu")
          VStack(alignment: .leading) {
            Text(r.name)
            Text(localized(app.models.first { $0.name == r.name }?.group ?? "—", en)).font(.caption)
              .foregroundStyle(.secondary)
          }
          Spacer()
          Text(gib(r.size)).monospacedDigit()
        }.padding(.vertical, 3)
        Divider()
      }
      Text(
        (en ? "In flight · " : "正在推理 · ")
          + ([st.queue.active, st.autocompleteQueue.active].compactMap { $0 }.joined(
            separator: ", "
          ).nonempty ?? "—"))
      Text(
        (en ? "Waiting · " : "等待请求 · ") + String(st.queue.waiting + st.autocompleteQueue.waiting)
      ).foregroundStyle(.secondary)
    } else {
      Text(en ? "Open Settings to start the background service." : "可在设置中启动后台服务。").foregroundStyle(
        .secondary)
    }
  }
}
extension String { var nonempty: String? { isEmpty ? nil : self } }
struct Models: View {
  @EnvironmentObject var app: Manager
  var en: Bool
  @State var editing: Model?
  var body: some View {
    List(app.models) { m in
      HStack {
        VStack(alignment: .leading) {
          Text(m.name)
          Text(
            localized(m.group, en) + "  ·  " + gib(m.bytes) + "  ·  "
              + m.capabilities.joined(separator: ", ")
          ).font(.caption).foregroundStyle(.secondary)
        }
        Spacer()
        if m.pinned { Image(systemName: "pin.fill") }
        let warm = app.status?.residents.contains { $0.name == m.name } ?? false
        Button(warm ? (en ? "Unload" : "卸载") : (en ? "Load" : "加载")) {
          app.change(m, warm ? "unload" : "load")
        }.disabled(app.working || app.status == nil)
        Button {
          editing = m
        } label: {
          Image(systemName: "slider.horizontal.3")
        }
      }.padding(.vertical, 4)
    }.listStyle(.inset)
      .sheet(item: $editing) { m in
        if let s = app.status?.settings { ModelEditor(model: m, settings: s, en: en) }
      }
  }
}
struct ModelEditor: View {
  @EnvironmentObject var app: Manager
  @Environment(\.dismiss) var dismiss
  var model: Model
  @State var settings: Settings
  var en: Bool
  var body: some View {
    let id = model.name.lowercased()
    let rule = Binding<Rule>(
      get: { settings.models[id] ?? Rule() }, set: { settings.models[id] = $0 })
    Form {
      Text(model.name).font(.headline)
      Picker(
        en ? "Group" : "分组",
        selection: Binding(
          get: { rule.wrappedValue.group ?? "" }, set: { rule.wrappedValue.group = $0.nonempty })
      ) {
        Text(en ? "Automatic" : "自动").tag("")
        ForEach(settings.groups.keys.sorted(), id: \.self) { Text(localized($0, en)).tag($0) }
      }
      Toggle(
        en ? "Pin when loaded" : "加载后常驻",
        isOn: Binding(
          get: { rule.wrappedValue.pinned ?? false }, set: { rule.wrappedValue.pinned = $0 }))
      Stepper(
        (en ? "Priority · " : "优先级 · ") + String(rule.wrappedValue.priority ?? 4),
        value: Binding(
          get: { rule.wrappedValue.priority ?? 4 }, set: { rule.wrappedValue.priority = $0 }),
        in: 0...9)
      if model.capabilities.contains("completion") && model.bytes <= 12 * 1_073_741_824 {
        Button(en ? "Use for protected autocomplete" : "设为受保护的补全模型") {
          settings.autocomplete = model.name
        }
      }
      HStack {
        Button(en ? "Cancel" : "取消") { dismiss() }
        Spacer()
        Button(en ? "Save" : "保存") {
          app.save(settings)
          dismiss()
        }.keyboardShortcut(.defaultAction)
      }
    }.padding(24).frame(width: 400)
  }
}
struct Preferences: View {
  @EnvironmentObject var app: Manager
  var en: Bool
  @AppStorage("English") var english = !(Locale.preferredLanguages.first ?? "en").hasPrefix("zh")
  @AppStorage("appearance") var appearance = 0
  @AppStorage("proxyPort") var port = "11434"
  @AppStorage("backendPort") var backend = "11435"
  @State var config = Settings()
  @State var newGroup = ""
  var body: some View {
    Form {
      Section(en ? "Interface" : "界面") {
        Picker(en ? "Language" : "语言", selection: $english) {
          Text("中文").tag(false)
          Text("English").tag(true)
        }
        Picker(en ? "Appearance" : "外观", selection: $appearance) {
          Text(en ? "System" : "跟随系统").tag(0)
          Text(en ? "Light" : "浅色").tag(1)
          Text(en ? "Dark" : "深色").tag(2)
        }
      }
      Section(en ? "Background service" : "后台服务") {
        TextField(en ? "Proxy port" : "代理端口", text: $port).disabled(app.installed)
        TextField(en ? "Backend port" : "后端端口", text: $backend).disabled(app.installed)
        Button(
          app.installed
            ? (en ? "Disable and restore previous service" : "停用并恢复原服务")
            : (en ? "Enable at login" : "启用并随登录启动")
        ) {
          let args = app.installed ? ["disable"] : ["install", port, backend]
          app.act { try await Tool.service(args) }
        }.disabled(app.working)
      }
      if app.status != nil {
        Section(en ? "Residency" : "驻留规则") {
          Stepper(
            (en ? "Maximum residents · " : "最多驻留 · ") + String(config.maxResident),
            value: $config.maxResident, in: 1...2)
          TextField(
            en ? "Minimum available GiB" : "最低可用 GiB", value: $config.reserveGiB, format: .number)
          TextField(en ? "Idle seconds" : "空闲卸载秒数", value: $config.idleSeconds, format: .number)
          TextField(
            en ? "Queue timeout (s)" : "排队超时（秒）", value: $config.queueTimeoutSeconds,
            format: .number)
          ForEach(config.groups.keys.sorted(), id: \.self) { k in
            Toggle(
              localized(k, en),
              isOn: Binding(get: { config.groups[k] == 1 }, set: { config.groups[k] = $0 ? 1 : 0 }))
          }
          HStack {
            TextField(en ? "Custom group" : "自定义分组", text: $newGroup)
            Button(en ? "Add" : "添加") {
              config.groups[newGroup] = 1
              newGroup = ""
            }.disabled(newGroup.trimmingCharacters(in: .whitespaces).isEmpty)
          }
          HStack {
            Button(en ? "Restore defaults" : "恢复默认") { config = Settings() }
            Spacer()
            Button(en ? "Save rules" : "保存规则") { app.save(config) }
          }
        }
      }
    }.formStyle(.grouped).onAppear { config = app.status?.settings ?? Settings() }.onChange(
      of: app.status != nil
    ) { if let s = app.status?.settings { config = s } }
  }
}
struct Events: View {
  @EnvironmentObject var app: Manager
  var en: Bool
  var body: some View {
    List(Array((app.status?.activity ?? []).reversed().enumerated()), id: \.offset) { _, a in
      HStack(alignment: .top) {
        VStack(alignment: .leading) {
          Text(localized(a.event, en)).font(.headline)
          Text(a.model ?? a.reason ?? a.models?.joined(separator: ", ") ?? "").textSelection(
            .enabled)
        }
        Spacer()
        VStack(alignment: .trailing) {
          Text(a.at).font(.caption)
          if let ms = a.elapsedMs ?? a.waitMs { Text("\(ms) ms").monospacedDigit() }
          if let available = a.available { Text(gib(available)) }
        }
      }
    }
    Button(en ? "Clear activity log" : "清除活动日志") {
      app.act { _ = try await Tool.request("/clear", body: Data("{}".utf8)) }
    }.disabled(app.status == nil)
  }
}
@main struct ResidencyApp: App {
  @StateObject var app = Manager()
  @AppStorage("English") var en = !(Locale.preferredLanguages.first ?? "en").hasPrefix("zh")
  @Environment(\.openWindow) var openWindow
  var body: some Scene {
    Window("Ollama Residency Scheduler", id: "manager") { Console().environmentObject(app) }
      .defaultSize(width: 850, height: 540)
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
        Button(app.installed ? (en ? "Disable service" : "停用服务") : (en ? "Enable service" : "启用服务"))
        {
          let d = UserDefaults.standard
          let args =
            app.installed
            ? ["disable"]
            : [
              "install", d.string(forKey: "proxyPort") ?? "11434",
              d.string(forKey: "backendPort") ?? "11435",
            ]
          app.act { try await Tool.service(args) }
        }.disabled(app.working)
        Button(en ? "Quit manager" : "退出管理器") { NSApp.terminate(nil) }
      }.padding().task { await app.refresh() }
    }.menuBarExtraStyle(.window)
  }
}
