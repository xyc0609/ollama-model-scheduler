import AppKit
import SwiftUI
import UniformTypeIdentifiers
import UserNotifications

struct Dashboard: View {
  @EnvironmentObject var app: Manager
  var en: Bool
  var service: (String, Color) {
    if app.starting { return (en ? "Starting AI service" : "正在启动 AI 服务", .orange) }
    guard let s = app.status else {
      if app.installed && app.startup.mode == "login" { return (en ? "Service needs attention" : "服务需要处理", .red) }
      return (en ? "AI service is stopped" : "AI 服务暂未启动", .secondary)
    }
    if s.phases?.values.contains("loading") == true { return (en ? "Loading a model" : "正在加载模型", .orange) }
    if s.queue.active != nil || s.autocompleteQueue.active != nil || (s.activeRequests ?? 0) > 0 {
      return (en ? "AI is working" : "AI 正在工作", .green)
    }
    if s.residencyFresh == false || s.startupProblem != nil { return (en ? "Service needs attention" : "服务需要处理", .orange) }
    return (en ? "AI service is ready" : "AI 服务运行正常", .green)
  }
  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        Label(service.0, systemImage: "circle.fill").font(.title2.weight(.semibold)).foregroundStyle(service.1)
        if let memory = app.status?.memory ?? app.localMemory {
          GroupBox(en ? "Memory" : "内存") {
            VStack(alignment: .leading, spacing: 8) {
              HStack { Text(en ? "Available memory" : "可用内存"); Spacer()
                Text(gib(memory.available) + " / " + gib(memory.total)).monospacedDigit().fontWeight(.medium) }
              ProgressView(value: min(1, max(0, memory.available / max(1,memory.total))))
                .accessibilityLabel(en ? "Available memory" : "可用内存比例")
              LabeledContent(en ? "Memory pressure" : "内存压力", value: localized(memory.pressure, en))
              Text(memory.pressure == "normal" ? (en ? "There is enough memory to use AI." : "内存充足，可以正常使用 AI。") :
                (en ? "Memory is tight. Idle AI models can be released." : "内存紧张，服务会释放空闲的主模型。")).foregroundStyle(.secondary)
            }.padding(6)
          }
        }
        if let s = app.status {
          if s.startupProblem != nil {
            Text(en ? "Check that the selected completion model is installed and enough memory is free." : "请检查指定的代码补全模型是否已安装，以及可用内存是否充足。").foregroundStyle(.orange)
          }
          GroupBox(en ? "Current AI models" : "当前 AI 模型") {
            VStack(alignment: .leading, spacing: 10) {
              if s.residencyFresh == false {
                Text(en ? "Waiting for Ollama. Showing the last reading." : "正在等待 Ollama，以下为上次读取的状态。").foregroundStyle(.orange)
              } else if !s.residents.contains(where: { $0.name != s.settings.autocomplete }) {
                Text(en ? "The main AI model will load when needed." : "主 AI 模型暂未加载，需要使用时将自动加载。").foregroundStyle(.secondary)
              }
              ForEach(s.residents) { r in
                let m = app.models.first { $0.name == r.name }
                LabeledContent {
                  Text(r.name == s.settings.autocomplete && app.modelState(r.name) == "ready"
                    ? (en ? "Kept ready" : "保持就绪") : localized(app.modelState(r.name), en))
                } label: {
                  Text(m?.displayName ?? r.name)
                  Text((m?.purpose?.nonempty ?? localized(m?.group ?? "llm", en)) + " · " + gib(r.size)).font(.caption)
                }
              }
            }.padding(6).frame(maxWidth: .infinity, alignment: .leading)
          }
          LabeledContent(en ? "Waiting tasks" : "等待处理的任务", value: String(s.queue.waiting + s.autocompleteQueue.waiting))
        } else { Text(en ? "Open Settings to manage when your AI service starts." : "可以在设置中启动 AI 服务或选择启动方式。").foregroundStyle(.secondary) }
        Divider()
        HStack(alignment: .top, spacing: 36) {
          VStack(alignment: .leading) { Text(en ? "Work mode" : "工作模式").font(.caption).foregroundStyle(.secondary); Text(localized(app.config.workMode ?? "balanced", en)) }
          VStack(alignment: .leading) { Text(en ? "Startup" : "启动方式").font(.caption).foregroundStyle(.secondary); Text(localized(app.startup.mode, en)) }
        }
      }.padding(2)
    }
  }
}

struct Models: View {
  @EnvironmentObject var app: Manager
  var en: Bool
  @State private var editing: Model?
  var body: some View {
    List {
      if app.models.isEmpty { Text(en ? "Start the service to discover your installed models." : "启动服务后即可查看本机已安装的模型。") }
      ForEach([false, true], id: \.self) { auxiliary in
        let rows = app.models.filter { ["embedding", "autocomplete"].contains($0.group) == auxiliary }
        if !rows.isEmpty {
          Section(auxiliary ? (en ? "Supporting models" : "辅助模型") : (en ? "Main AI models" : "主 AI 模型")) {
            ForEach(rows) { m in
              DisclosureGroup {
                VStack(alignment: .leading, spacing: 6) {
                  LabeledContent("Ollama", value: m.name)
                  LabeledContent(en ? "Parameters / quantization" : "参数规模 / 量化精度", value: (m.parameterSize ?? "—") + " / " + (m.quantization ?? "—"))
                  LabeledContent(en ? "Model file" : "模型文件", value: gib(m.bytes))
                  LabeledContent(en ? "Runtime memory" : "实际运行内存", value: app.status?.residents.first(where: { $0.name == m.name }).map { gib($0.size) } ?? "—")
                  LabeledContent(en ? "Running context" : "运行上下文", value: app.status?.residents.first(where: { $0.name == m.name })?.context_length.map(String.init) ?? "—")
                  LabeledContent(en ? "Maximum context" : "最大上下文", value: m.contextLength.map(String.init) ?? "—")
                  LabeledContent(en ? "Capabilities" : "支持能力", value: m.capabilities.joined(separator: ", "))
                  LabeledContent(en ? "Classification" : "模型分类", value: localized(m.group, en))
                  LabeledContent(en ? "Residency" : "驻留配置", value: m.pinned ? (en ? "Kept ready" : "保持就绪") : localized(app.config.workMode ?? "balanced", en))
                  LabeledContent(en ? "Shared weights" : "共享权重", value: m.aliases?.joined(separator: ", ").nonempty ?? "—")
                  HStack {
                    Button(en ? "Edit model" : "编辑模型") { editing = m }

                  }
                }.font(.callout).textSelection(.enabled).padding(.vertical, 6)
              } label: {
                HStack {
                  VStack(alignment: .leading, spacing: 4) {
                    Text(m.displayName ?? m.name).font(.headline)
                    Text((m.purpose?.nonempty ?? localized(m.group, en)) + " · " + gib(m.bytes)).font(.caption).foregroundStyle(.secondary)
                  }
                  Spacer()
                  if m.pinned { Label(en ? "Kept ready" : "常驻", systemImage: "pin").font(.caption) }
                  Text(localized(app.modelState(m.name), en)).font(.callout).foregroundStyle(.secondary)
                    let warm = app.status?.residents.contains { $0.name == m.name } ?? false
                    Button(warm ? (en ? "Release memory" : "释放内存") : (en ? "Load model" : "加载模型")) { app.change(m, warm ? "unload" : "load") }
                      .disabled(app.working || app.status == nil || (warm && m.pinned))
                }.padding(.vertical, 4)
              }
            }
          }
        }
      }
    }.listStyle(.inset).sheet(item: $editing) { ModelEditor(model: $0, settings: app.config, en: en) }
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
    let rule = Binding<Rule>(get: { settings.models[id] ?? Rule() }, set: { settings.models[id] = $0 })
    Form {
      Text(model.name).font(.headline)
      TextField(en ? "Display name" : "显示名称", text: Binding(get: { rule.wrappedValue.displayName ?? "" }, set: { rule.wrappedValue.displayName = $0 }))
      TextField(en ? "Purpose" : "用途", text: Binding(get: { rule.wrappedValue.purpose ?? "" }, set: { rule.wrappedValue.purpose = $0 }))
      Picker(en ? "Classify as" : "分类方式", selection: Binding(get: { rule.wrappedValue.group ?? "" }, set: { rule.wrappedValue.group = $0.nonempty })) {
        Text(en ? "Automatic" : "自动识别").tag("")
        ForEach(settings.groups.keys.sorted(), id: \.self) { Text(localized($0, en)).tag($0) }
      }
      Stepper((en ? "Queue priority · " : "排队优先级 · ") + String(rule.wrappedValue.priority ?? 4),
        value: Binding(get: { rule.wrappedValue.priority ?? 4 }, set: { rule.wrappedValue.priority = $0 }), in: 0...9)
      if model.capabilities.contains("completion") && model.bytes <= 12 * 1_073_741_824 && (model.parameters ?? 0) > 0 && (model.parameters ?? 0) <= 14e9 {
        Toggle(en ? "Keep ready for code completion" : "设为常驻代码补全模型", isOn: Binding(get: { settings.autocomplete == model.name }, set: { on in
          settings.autocomplete = on ? model.name : ""
          if on { rule.wrappedValue.group = "autocomplete"; settings.groups["autocomplete"] = 1 }
        }))
      }
      HStack { Button(en ? "Cancel" : "取消") { dismiss() }; Spacer()
        Button(en ? "Save" : "保存") { app.save(settings); dismiss() }.keyboardShortcut(.defaultAction) }
    }.padding(24).frame(width: 440)
  }
}

struct Preferences: View {
  @EnvironmentObject var app: Manager
  var en: Bool
  @AppStorage("English") var english = !(Locale.preferredLanguages.first ?? "en").hasPrefix("zh")
  @AppStorage("appearance") var appearance = 0
  @AppStorage("notifications") var notifications = false
  @AppStorage("proxyPort") var port = "11434"
  @AppStorage("backendPort") var backend = "11435"
  @State private var confirm = ""
  @State private var advanced = false
  @State private var config = Settings()
  @State private var newGroup = ""
  func addApp() {
    let panel = NSOpenPanel()
    panel.allowedContentTypes = [.applicationBundle]
    panel.directoryURL = URL(fileURLWithPath: "/Applications")
    panel.allowsMultipleSelection = true
    guard panel.runModal() == .OK else { return }
    let ids = panel.urls.compactMap { Bundle(url: $0)?.bundleIdentifier }
    app.setStartup(Startup(mode: "demand", apps: Array(Set(app.startup.apps + ids)).sorted()))
  }
  var body: some View {
    Form {
      Section(en ? "AI work mode" : "AI 工作模式") {
        Picker(en ? "Work mode" : "工作模式", selection: Binding(get: { app.config.workMode ?? "balanced" }, set: { value in
          var s = app.config; s.workMode = value; app.save(s)
        })) {
          ForEach(["eco","balanced","performance"], id: \.self) { Text(localized($0,en)).tag($0) }
        }.pickerStyle(.segmented)
        Text(en ? "Eco frees idle memory after 3 min. Balanced (recommended) keeps AI ready for 15 min. Performance keeps it ready until a switch or memory pressure." : "节能模式在空闲 3 分钟后释放内存。推荐的平衡模式保留 15 分钟。性能模式持续保持就绪，直到切换模型或内存紧张。").font(.callout).foregroundStyle(.secondary)
      }
      Section(en ? "Startup" : "启动方式") {
        Picker(en ? "Start AI service" : "启动 AI 服务", selection: Binding(get: { app.startup.mode }, set: { app.setStartup(Startup(mode: $0, apps: app.startup.apps)) })) {
          ForEach(["demand","login","manual"], id: \.self) { Text(localized($0,en)).tag($0) }
        }
        if app.startup.mode == "demand" {
          ForEach(app.startup.apps, id: \.self) { id in
            HStack {
              Text(NSWorkspace.shared.urlForApplication(withBundleIdentifier: id)?.deletingPathExtension().lastPathComponent ?? id)
              Spacer(); Button(en ? "Remove" : "移除") { app.setStartup(Startup(mode: "demand", apps: app.startup.apps.filter { $0 != id })) }
            }
          }
          Button(en ? "Choose applications…" : "选择关联应用…", action: addApp)
          Text(en ? "A lightweight observer watches app launches. Local API connections also wake the service. After at least one idle minute it releases managed models and sleeps." : "轻量监听组件接收应用启动通知，本机 API 请求也可唤醒服务。关联应用退出且空闲至少一分钟后，服务释放托管模型并停止。").font(.caption)
        }
        if !app.installed || app.status == nil {
          Button(app.installed ? (en ? "Start now" : "立即启动") : (en ? "Enable AI service" : "启用 AI 服务")) { app.start(port: port, backend: backend) }
        } else if app.startup.mode == "manual" {
          Button(en ? "Stop AI service" : "停止 AI 服务") { app.act { _ = try await Tool.service(["stop"]) } }
        }
      }
      Section(en ? "General" : "通用设置") {
        Picker(en ? "Language" : "语言", selection: $english) { Text("中文").tag(false); Text("English").tag(true) }
        Picker(en ? "Appearance" : "外观", selection: $appearance) {
          Text(en ? "System" : "跟随系统").tag(0); Text(en ? "Light" : "浅色").tag(1); Text(en ? "Dark" : "深色").tag(2)
        }
        Toggle(en ? "Notify me about service issues" : "服务异常时通知我", isOn: $notifications)
          .onChange(of: notifications) { if notifications { Task {
            let allowed = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert])) ?? false
            if !allowed { notifications = false; app.error = en ? "Enable notifications in System Settings." : "请在系统设置中允许通知。" }
          } } }
        Button(en ? "Restore default preferences…" : "恢复默认设置…") { confirm = "defaults" }
      }
      DisclosureGroup(en ? "Advanced" : "高级设置", isExpanded: $advanced) {
        TextField(en ? "Proxy port" : "代理端口", text: $port).disabled(app.installed)
        TextField(en ? "Backend port" : "后端端口", text: $backend).disabled(app.installed)
        Text(config.maxResident == 2 ? (en ? "Run one main AI model and one code completion model." : "同时运行一个主 AI 模型和一个代码补全模型。") : (en ? "Run one model at a time." : "同时仅运行一个模型。"))
        Stepper(en ? "Resident limit" : "驻留数量限制", value: $config.maxResident, in: 1...2)
        TextField(en ? "Memory reserve (GiB)" : "保留内存（GiB）", value: $config.reserveGiB, format: .number)
        TextField(en ? "Queue timeout (seconds)" : "排队超时（秒）", value: $config.queueTimeoutSeconds, format: .number)
        ForEach(config.groups.keys.sorted(), id: \.self) { k in
          Toggle(localized(k,en), isOn: Binding(get: { config.groups[k] == 1 }, set: { config.groups[k] = $0 ? 1 : 0 }))
        }
        HStack {
          TextField(en ? "Custom classification" : "自定义分类", text: $newGroup)
          Button(en ? "Add" : "添加") { config.groups[newGroup] = 1; newGroup = "" }.disabled(newGroup.isEmpty)
        }
        LabeledContent(en ? "Dedicated completion" : "常驻补全模型", value: app.config.autocomplete.nonempty ?? (en ? "Choose in Models" : "可在模型页指定"))
        Button(en ? "Save advanced rules" : "保存高级规则") {
          var s = app.config; s.maxResident = config.maxResident; s.reserveGiB = config.reserveGiB; s.groups = config.groups; s.queueTimeoutSeconds = config.queueTimeoutSeconds; app.save(s)
        }
        Text(app.status == nil ? (en ? "Service stopped" : "服务未运行") : (en ? "Service connected" : "服务已连接"))
        if !app.error.isEmpty { Text(app.error).font(.caption.monospaced()).textSelection(.enabled) }
        Button(en ? "Show service logs" : "查看服务日志") { NSWorkspace.shared.open(Tool.root) }
        if app.installed { Button(en ? "Disable and restore original Ollama…" : "停用并恢复原 Ollama 服务…") { confirm = "restore" } }
      }
    }.disabled(app.working).formStyle(.grouped).onAppear { config = app.config }
    .alert(confirm == "restore" ? (en ? "Restore the previous service?" : "恢复原服务？") : (en ? "Restore defaults?" : "恢复默认设置？"), isPresented: Binding(get: { !confirm.isEmpty }, set: { if !$0 { confirm = "" } })) {
      Button(en ? "Cancel" : "取消", role: .cancel) {}
      Button(en ? "Confirm" : "确认", role: .destructive) {
        if confirm == "restore" { app.act { _ = try await Tool.service(["disable"]) } }
        else { config = Settings(); app.save(config); appearance = 0; notifications = false; english = !(Locale.preferredLanguages.first ?? "en").hasPrefix("zh") }
      }
    } message: {
      Text(confirm == "restore" ? (en ? "Scheduling stops and the previous Ollama connection is restored. Active tasks must finish first. Model files stay on disk." : "调度将停止，并恢复原来的 Ollama 连接方式。正在执行的任务须先完成，模型文件保留在磁盘上。") :
        (en ? "Reset model rules, names, language and appearance. Startup and installed ports are managed separately." : "重置模型规则、命名、语言和外观。启动方式及已安装端口单独管理。"))
    }
  }
}

struct Events: View {
  @EnvironmentObject var app: Manager
  var en: Bool
  @State private var filter = "all"
  @State private var search = ""
  @State private var clear = false
  private let iso: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime,.withFractionalSeconds]; return f
  }()
  var groups: [[Activity]] {
    let rows = app.status?.activity ?? app.offlineEvents
    var order = [String](), map = [String: [Activity]]()
    for (i, item) in rows.enumerated() {
      let key = item.requestId ?? "row-\(i)"
      if map[key] == nil { order.append(key) }; map[key, default: []].append(item)
    }
    let filtered: [[Activity]] = order.compactMap { key in
      guard let group = map[key], group.contains(where: { filter == "all" || $0.event == filter }),
        search.isEmpty || group.contains(where: { ([$0.model ?? ""] + ($0.models ?? [])).joined(separator: " ").localizedCaseInsensitiveContains(search) }) else { return nil }
      return group
    }
    return filtered.sorted { ($0.last?.at ?? "") > ($1.last?.at ?? "") }
  }
  func duration(_ ms: Int) -> String {
    if ms < 1000 { return "\(ms) ms" }
    if ms < 60000 { return String(format: "%.2f s", Double(ms)/1000) }
    return String(format: "%.1f min", Double(ms)/60000)
  }
  func date(_ a: Activity) -> Date? { iso.date(from: a.at) ?? ISO8601DateFormatter().date(from: a.at) }
  var body: some View {
    HStack {
      TextField(en ? "Search model names" : "搜索模型名称", text: $search)
      Picker(en ? "Type" : "类型", selection: $filter) {
        Text(en ? "All events" : "全部事件").tag("all")
        ForEach(["loading","switch-ready","unloaded","finished","waiting","error"], id: \.self) { Text(localized($0,en)).tag($0) }
      }.fixedSize()
    }
    let days = Dictionary(grouping: groups, by: { group in group.last.flatMap(date).map { Calendar.current.startOfDay(for: $0) } ?? .distantPast })
    List {
      if days.isEmpty { Text(en ? "No matching events" : "暂无符合条件的记录").foregroundStyle(.secondary) }
      ForEach(days.keys.sorted(by: >), id: \.self) { day in
        Section(day.formatted(date: .abbreviated, time: .omitted)) {
          ForEach(Array((days[day] ?? []).enumerated()), id: \.offset) { _, rows in
            if let a = rows.last(where: { filter == "all" || $0.event == filter }) {
              DisclosureGroup {
                ForEach(Array(rows.enumerated()), id: \.offset) { _, item in
                  Text(String(decoding: (try? JSONEncoder().encode(item)) ?? Data(), as: UTF8.self)).font(.caption.monospaced()).textSelection(.enabled)
                }
              } label: {
                HStack {
                  Text(date(a)?.formatted(date: .omitted, time: .standard) ?? "—").monospacedDigit().foregroundStyle(.secondary)
                  Text(localized(a.event,en))
                  Text(a.model ?? a.models?.joined(separator: ", ") ?? "").lineLimit(1)
                  Spacer()
                  if let ms = a.elapsedMs ?? a.waitMs { Text(duration(ms)).monospacedDigit() }
                }
              }
            }
          }
        }
      }
    }
    Button(en ? "Clear activity…" : "清除运行记录…") { clear = true }.disabled(app.status == nil)
      .alert(en ? "Clear recorded events?" : "清除已有运行记录？", isPresented: $clear) {
        Button(en ? "Cancel" : "取消", role: .cancel) {}
        Button(en ? "Clear" : "清除", role: .destructive) { app.act { _ = try await Tool.request("/clear", body: Data("{}".utf8)) } }
      }
  }
}
