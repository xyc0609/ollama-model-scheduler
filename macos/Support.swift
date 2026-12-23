import Foundation
import Charts
import SwiftUI
import UniformTypeIdentifiers
import UserNotifications

private struct Release: Decodable, Identifiable {
  let tag_name: String
  let name, body: String?
  let prerelease, draft: Bool
  var id: String { tag_name }
  var version: [Int]? {
    let tag = tag_name.hasPrefix("v") ? String(tag_name.dropFirst()) : tag_name
    guard tag.range(of: #"^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$"#, options: .regularExpression) != nil else {
      return nil
    }
    let values = tag.prefix { $0 != "-" && $0 != "+" }.split(separator: ".").compactMap { Int($0) }
    return values.count == 3 ? values : nil
  }
  var page: URL? {
    guard version != nil else { return nil }
    return URL(string: "https://github.com/xyc0609/ollama-model-scheduler/releases/tag/" + tag_name)
  }
}

@MainActor final class ReleaseUpdates: ObservableObject {
  @Published private(set) var checking = false
  @Published private(set) var offline = false
  @Published private var stable: Release?
  @Published private var preview: Release?

  static let current = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "—"
  private var currentVersion: [Int] {
    Release(tag_name: Self.current, name: nil, body: nil, prerelease: false, draft: false).version ?? [0, 0, 0]
  }
  var stableTag: String? { stable?.tag_name }
  var previewTag: String? { preview?.tag_name }
  var notes: String? { stable?.body.map { String($0.prefix(8000)) }?.nonempty }
  var page: URL? { stable?.page }
  var hasNewer: Bool { stable?.version.map { currentVersion.lexicographicallyPrecedes($0) } ?? false }

  func checkIfDue(english: Bool) async {
    let defaults = UserDefaults.standard
    let now = Date.now.timeIntervalSince1970
    guard now - defaults.double(forKey: "lastReleaseCheck") >= 86_400 else { return }
    await check()
    guard hasNewer, let tag = stableTag, tag != defaults.string(forKey: "lastReleaseReminder"),
          !Task.isCancelled else { return }
    defaults.set(tag, forKey: "lastReleaseReminder")
    let content = UNMutableNotificationContent()
    content.title = "Ollama Residency Scheduler"
    content.body = english ? "Version \(tag) is available. See Settings for release notes." :
      "\(tag) 已发布，可在设置查看更新内容。"
    try? await UNUserNotificationCenter.current().add(
      UNNotificationRequest(identifier: "ors-release", content: content, trigger: nil))
  }

  func check() async {
    guard !checking else { return }
    checking = true
    offline = false
    defer { checking = false }
    UserDefaults.standard.set(Date.now.timeIntervalSince1970, forKey: "lastReleaseCheck")
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = 7
    config.timeoutIntervalForResource = 12
    let session = URLSession(configuration: config)
    defer { session.finishTasksAndInvalidate() }
    do {
      let url = URL(string: "https://api.github.com/repos/xyc0609/ollama-model-scheduler/releases?per_page=20")!
      var request = URLRequest(url: url)
      request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
      let (data, response) = try await session.data(for: request)
      guard let http = response as? HTTPURLResponse, http.statusCode == 200,
            http.url?.scheme == "https", http.url?.host == "api.github.com", data.count <= 2_000_000 else {
        offline = true
        return
      }
      let releases = try JSONDecoder().decode([Release].self, from: data).filter { !$0.draft && $0.version != nil }
      stable = releases.filter { !$0.prerelease && !$0.tag_name.contains("-") }.max {
        ($0.version ?? []).lexicographicallyPrecedes($1.version ?? [])
      }
      preview = releases.first { $0.prerelease }
    } catch {
      if !Task.isCancelled { offline = true }
    }
  }
}

struct UpdateControls: View {
  @EnvironmentObject private var updates: ReleaseUpdates
  @AppStorage("updateReminders") private var reminders = false
  @State private var showNotes = false
  var en: Bool

  var body: some View {
    LabeledContent(en ? "Installed version" : "当前版本", value: ReleaseUpdates.current)
    Toggle(en ? "Remind me about stable updates" : "提醒我更新正式版", isOn: $reminders)
      .onChange(of: reminders) { _, enabled in
        guard enabled else { return }
        Task {
          if (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert])) != true {
            reminders = false
          }
        }
      }
    HStack {
      Button(en ? "Check for updates" : "检查更新") { Task { await updates.check() } }.disabled(updates.checking)
      if updates.checking { ProgressView().controlSize(.small) }
    }
    if updates.offline {
      Text(en ? "GitHub is temporarily unavailable." : "暂时无法连接 GitHub。").foregroundStyle(.secondary)
    }
    if let version = updates.stableTag {
      LabeledContent(updates.hasNewer ? (en ? "Stable update available" : "可更新正式版") :
        (en ? "Latest stable release" : "最新正式版"), value: version)
      if updates.notes != nil {
        Button(en ? "Show release notes" : "查看更新日志") { showNotes = true }
      }
      if let page = updates.page {
        Link(en ? "Open GitHub release" : "打开 GitHub 发行页", destination: page)
      }
    }
    if let version = updates.previewTag {
      LabeledContent(en ? "Recent preview" : "近期预发布版", value: version)
    }
    Color.clear.frame(height: 0).accessibilityHidden(true)
      .sheet(isPresented: $showNotes) {
        VStack(alignment: .leading, spacing: 12) {
          Text(en ? "Release notes" : "更新日志").font(.headline)
          ScrollView {
            Text(updates.notes ?? "").textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
          }
          Button(en ? "Close" : "关闭") { showNotes = false }.keyboardShortcut(.cancelAction)
        }.padding(20).frame(width: 480, height: 380)
      }
  }
}

private struct DiagnosticReport: Decodable {
  var startup: String
  var checks: [String: String]
  var backendVersion: String?
}

struct DiagnosisControls: View {
  @State private var report: DiagnosticReport?
  @State private var data: Data?
  @State private var reading = false
  @State private var failed = false
  var en: Bool

  var body: some View {
    HStack {
      Button(en ? "Run service diagnosis" : "检查后台服务") {
        reading = true
        failed = false
        Task {
          defer { reading = false }
          do {
            let result = try await Tool.service(["diagnose"])
            report = try JSONDecoder().decode(DiagnosticReport.self, from: result)
            let object = try JSONSerialization.jsonObject(with: result)
            data = try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys])
          } catch { failed = true }
        }
      }.disabled(reading)
      if reading { ProgressView().controlSize(.small) }
      if let data {
        Button(en ? "Export report…" : "导出报告…") {
          let panel = NSSavePanel()
          panel.allowedContentTypes = [.json]
          panel.nameFieldStringValue = "Ollama-Residency-Diagnosis.json"
          if panel.runModal() == .OK, let url = panel.url {
            do { try data.write(to: url, options: .atomic) }
            catch { failed = true }
          }
        }
      }
    }
    if failed { Text(en ? "The diagnostic operation could not finish." : "诊断操作未完成。").foregroundStyle(.secondary) }
    if let report {
      if let version = report.backendVersion { LabeledContent("Ollama", value: version) }
      let labels = [
        ("gateway", "Gateway", "调度网关"), ("backend", "Backend", "Ollama 后端"),
        ("proxyPort", "Proxy port", "代理端口"), ("backendPort", "Backend port", "后端端口"),
        ("launchAgents", "LaunchAgents", "LaunchAgent 配置"), ("startup", "Startup method", "启动方式"),
        ("compatibility", "Backend compatibility", "后端兼容性"), ("connection", "Backend connection", "后端连接"),
        ("models", "Model operations", "模型加载与释放"), ("tasks", "Task health", "任务状态")
      ]
      ForEach(labels, id: \.0) { label in
        if let result = report.checks[label.0] {
          LabeledContent(en ? label.1 : label.2, value: localized(result, en))
        }
      }
    }
  }
}

struct ResourceMenu: View {
  @EnvironmentObject private var app: Manager
  var en: Bool

  var body: some View {
    Menu(en ? "Resources" : "资源管理") {
      Menu(en ? "Work mode" : "工作模式") {
        ForEach(["eco", "balanced", "performance", "adaptive"], id: \.self) { mode in
          Button {
            var settings = app.config
            settings.workMode = mode
            app.save(settings)
          } label: {
            if app.config.workMode == mode { Label(localized(mode, en), systemImage: "checkmark") }
            else { Text(localized(mode, en)) }
          }
        }
      }
      Divider()
      Button(localized("release-support", en)) { app.manageResources("release-support") }
      Button(localized("completion-only", en)) { app.manageResources("completion-only") }
      Divider()
      Button(en ? "Pause new tasks" : "暂停接收新任务") { app.manageResources("pause") }
        .disabled(app.status?.resources?.paused == true)
      Button(en ? "Resume scheduling" : "恢复调度") { app.manageResources("resume") }
    }.disabled(app.working || app.status?.resources == nil)
  }
}

struct PriorityControls: View {
  @EnvironmentObject private var app: Manager
  @Binding var config: Settings
  var en: Bool
  @State private var bundleID = ""
  @State private var token: String?
  @State private var issue = false
  @State private var busy = false
  private let tasks = ["llm", "autocomplete", "embedding", "reranker", "auxiliary", "embedding-batch"]

  var body: some View {
    DisclosureGroup(en ? "Application and task priorities" : "应用与任务优先级") {
      ForEach(tasks, id: \.self) { task in
        priorityPicker(localized(task, en), value: Binding(
          get: { config.taskPriorities?[task] ?? -1 },
          set: { config.taskPriorities = updating(config.taskPriorities, key: task, value: $0) }))
      }
      ForEach(Array(Set(app.startup.apps + (config.appPriorities?.keys.sorted() ?? []))).sorted(), id: \.self) { id in
        priorityPicker(appName(id), value: Binding(get: { config.appPriorities?[id] ?? -1 },
          set: { config.appPriorities = updating(config.appPriorities, key: id, value: $0) }))
      }
      HStack {
        TextField(en ? "Application bundle ID" : "应用 Bundle ID", text: $bundleID)
        Button(en ? "Add" : "添加") {
          if config.appPriorities?[appID] == nil {
            config.appPriorities = updating(config.appPriorities, key: appID, value: 4)
          }
        }.disabled(!validID)
      }
      HStack {
        Button(en ? "Generate local caller key" : "生成本机调用密钥") { register(revoke: false) }
        Button(en ? "Revoke key" : "撤销密钥") { register(revoke: true) }
      }.disabled(!validID || app.status?.resources == nil || busy)
      Text(en ? "Use the key in the client's API key field to apply the registered app priority. Other requests use the model or task priority." :
        "在客户端的 API 密钥栏填入本机调用密钥，即可使用登记的应用优先级。其他请求按模型或任务优先级排队。")
        .font(.callout).foregroundStyle(.secondary)
      if issue { Text(en ? "The caller key could not be updated." : "本机调用密钥更新失败。").foregroundStyle(.secondary) }
    }
    .sheet(isPresented: Binding(get: { token != nil }, set: { if !$0 { token = nil } })) {
      VStack(alignment: .leading, spacing: 14) {
        Text(en ? "Local caller key" : "本机调用密钥").font(.headline)
        Text(token ?? "").font(.callout.monospaced()).textSelection(.enabled)
        HStack {
          Button(en ? "Copy key" : "复制密钥") {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(token ?? "", forType: .string)
          }.keyboardShortcut(.defaultAction)
          Button(en ? "Close" : "关闭") { token = nil }
        }
      }.padding(24).frame(width: 430)
    }
  }

  private var appID: String { bundleID.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var validID: Bool {
    appID.count <= 240 && appID.range(of: #"^(?:[A-Za-z0-9-]+\.)+[A-Za-z0-9-]+$"#, options: .regularExpression) != nil
  }
  private func appName(_ id: String) -> String {
    NSWorkspace.shared.urlForApplication(withBundleIdentifier: id)?.deletingPathExtension().lastPathComponent ?? id
  }
  private func updating(_ before: [String: Int]?, key: String, value: Int) -> [String: Int]? {
    var values = before ?? [:]
    values[key] = value < 0 ? nil : value
    return values.isEmpty ? nil : values
  }
  private func priorityPicker(_ title: String, value: Binding<Int>) -> some View {
    Picker(title, selection: value) {
      Text(en ? "Default" : "默认").tag(-1)
      Text(en ? "Low" : "低").tag(1)
      Text(en ? "Normal" : "正常").tag(4)
      Text(en ? "High" : "高").tag(8)
      if ![-1, 1, 4, 8].contains(value.wrappedValue) { Text(String(value.wrappedValue)).tag(value.wrappedValue) }
    }
  }
  private func register(revoke: Bool) {
    let id = appID
    busy = true
    issue = false
    Task {
      defer { busy = false }
      do {
        let payload = try JSONSerialization.data(withJSONObject: ["app": id, "revoke": revoke])
        let data = try await Tool.request("/caller", body: payload, timeout: 5)
        let result = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        token = result?["token"] as? String
      } catch { issue = true }
    }
  }
}

struct ConfigurationControls: View {
  @EnvironmentObject private var app: Manager
  var en: Bool
  @State private var pending: Data?
  @State private var message = ""
  @State private var confirmation = ""
  @State private var reading = false
  @State private var problem = false

  var body: some View {
    DisclosureGroup(en ? "Configuration files" : "配置文件") {
      Button(en ? "Export configuration…" : "导出配置…") { exportConfig() }
      Button(en ? "Import configuration…" : "导入配置…") { importConfig() }
      Button(en ? "Restore configuration before the last import…" : "恢复上次导入前的配置…") {
        message = en ? "Apply the scheduler settings and associated apps saved before the last import." :
          "恢复上次导入前保存的调度设置及关联应用。"
        confirmation = "restore"
      }.disabled(!FileManager.default.fileExists(atPath: Tool.root.appendingPathComponent("config-before-import.json").path))
      if reading { ProgressView().controlSize(.small) }
      if problem { Text(en ? "The configuration file could not be read or written." : "无法读取或写入该配置文件。").font(.callout) }
    }
    .disabled(reading)
    .alert(en ? "Apply scheduler configuration?" : "应用调度配置？", isPresented: Binding(
      get: { !confirmation.isEmpty }, set: { if !$0 { confirmation = "" } })) {
      Button(en ? "Cancel" : "取消", role: .cancel) { pending = nil }
      Button(en ? "Apply" : "应用") {
        let data = pending, action = confirmation
        pending = nil
        app.act { _ = try await Tool.service([action == "restore" ? "config-restore" : "config-import"], input: data) }
      }
    } message: { Text(message) }
  }

  private func exportConfig() {
    reading = true
    problem = false
    Task {
      defer { reading = false }
      do {
        let data = try await Tool.service(["config-export"])
        let contents = try JSONSerialization.data(withJSONObject: JSONSerialization.jsonObject(with: data),
          options: [.prettyPrinted, .sortedKeys])
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.json]
        panel.nameFieldStringValue = "Ollama-Residency-Configuration.json"
        if panel.runModal() == .OK, let url = panel.url { try contents.write(to: url, options: .atomic) }
      } catch { problem = true }
    }
  }

  private func importConfig() {
    let panel = NSOpenPanel()
    panel.allowedContentTypes = [.json]
    guard panel.runModal() == .OK, let url = panel.url else { return }
    reading = true
    problem = false
    Task {
      defer { reading = false }
      do {
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        guard let data = try file.read(upToCount: 65_537), data.count <= 65_536 else {
          problem = true
          return
        }
        let verified = try await Tool.service(["config-validate"], input: data)
        let payload = try JSONDecoder().decode(ImportedConfiguration.self, from: verified)
        pending = verified
        let mode = localized(payload.settings.workMode ?? "balanced", en)
        message = en ? "\(mode) · \(payload.settings.models.count) model rules · \(payload.associatedApps.count) associated apps" :
          "\(mode) · \(payload.settings.models.count) 条模型规则 · \(payload.associatedApps.count) 个关联应用"
        confirmation = "import"
      } catch { problem = true }
    }
  }

  private struct ImportedConfiguration: Decodable {
    let settings: Settings
    let associatedApps: [String]
  }
}

private struct PerformanceReport: Decodable {
  struct Statistic: Decodable {
    var count: Int
    var mean, p50, p95: Double
  }
  struct Sample: Decodable, Identifiable {
    var at, used, total: Double
    var cpu: Double?
    var pressure: String
    var id: Double { at }
    var date: Date { Date(timeIntervalSince1970: at / 1000) }
  }
  var models: [String]
  var successful, failed, cancelled: Int
  var metrics: [String: Statistic]
  var memory: [Sample]
}

struct PerformanceControls: View {
  @EnvironmentObject private var app: Manager
  @Environment(\.locale) private var locale
  @State private var expanded = false
  @State private var hours = 24
  @State private var model = ""
  @State private var kind = ""
  @State private var report: PerformanceReport?
  @State private var reading = false
  @State private var error = false
  var en: Bool

  var body: some View {
    DisclosureGroup(en ? "Performance" : "性能统计", isExpanded: $expanded) {
      VStack(alignment: .leading, spacing: 8) {
        HStack {
          Picker(en ? "Time" : "时间范围", selection: $hours) {
            Text(en ? "1 hour" : "最近 1 小时").tag(1)
            Text(en ? "24 hours" : "最近 24 小时").tag(24)
            Text(en ? "7 days" : "最近 7 天").tag(168)
          }.labelsHidden().accessibilityLabel(en ? "Time range" : "时间范围")
          Picker(en ? "Model" : "模型", selection: $model) {
            Text(en ? "All models" : "全部模型").tag("")
            ForEach(Array(Set((report?.models ?? []) + (model.isEmpty ? [] : [model]))).sorted(), id: \.self) {
              Text(app.title(for: $0)).tag($0)
            }
          }.labelsHidden().accessibilityLabel(en ? "Model" : "模型")
          Picker(en ? "Task" : "任务类型", selection: $kind) {
            Text(en ? "All tasks" : "全部任务").tag("")
            ForEach(["llm", "autocomplete", "embedding", "embedding-batch", "reranker", "auxiliary"], id: \.self) {
              Text(localized($0, en)).tag($0)
            }
          }.labelsHidden().accessibilityLabel(en ? "Task type" : "任务类型")
          Button { Task { await read() } } label: { Image(systemName: "arrow.clockwise") }
            .help(en ? "Refresh performance" : "刷新性能统计")
          if reading { ProgressView().controlSize(.small) }
        }
        if error { Text(en ? "Performance data is unavailable." : "暂时无法读取性能统计。").foregroundStyle(.secondary) }
        if let report { statistics(report) }
      }.padding(.vertical, 6)
    }
    .task(id: "\(expanded)-\(hours)-\(kind)-\(model)") {
      if expanded { await read() }
    }
  }

  @ViewBuilder private func statistics(_ report: PerformanceReport) -> some View {
    let completed = report.successful + report.failed
    ScrollView {
      VStack(alignment: .leading, spacing: 6) {
        LabeledContent(en ? "Request success rate" : "请求成功率", value: completed == 0 ? "—" :
          (Double(report.successful) / Double(completed)).formatted(.percent.precision(.fractionLength(1)).locale(locale))
          + " · \(report.successful)/\(completed)")
        if report.cancelled > 0 {
          LabeledContent(en ? "Cancelled" : "已取消", value: report.cancelled.formatted(.number.locale(locale)))
        }
        let rows = [
          ("tokensPerSecond", "Output rate", "输出速度", " tokens/s"),
          ("firstTokenMs", "First token", "首 Token 延迟", " ms"),
          ("loadMs", "Backend load", "模型加载耗时", " ms"),
          ("waitMs", "Queue wait", "请求排队时间", " ms"),
          ("inferenceMs", "Inference", "推理总耗时", " ms"),
          ("estimateErrorBytes", "Memory estimate error", "内存估算绝对偏差", " GB")
        ]
        ForEach(rows, id: \.0) { row in
          LabeledContent(en ? row.1 : row.2, value: report.metrics[row.0].map { stat in
            let value = row.0 == "estimateErrorBytes" ? decimalGB(stat.mean) : stat.mean
            return value.formatted(.number.precision(.fractionLength(1)).locale(locale)) + row.3
          } ?? "—")
          .help(report.metrics[row.0].map { stat in
            en ? "\(stat.count) measured requests" : "\(stat.count) 条有测量数据的请求"
          } ?? (en ? "No measurement" : "暂无可用测量"))
        }
        if let latest = report.memory.last {
          if let cpu = latest.cpu {
            LabeledContent(en ? "CPU at last sample" : "最近采样 CPU 使用率",
              value: (cpu / 100).formatted(.percent.precision(.fractionLength(1)).locale(locale)))
          }
          LabeledContent(en ? "System memory history" : "系统内存历史", value: gigabytes(latest.used, locale: locale))
          if report.memory.count > 1 {
            Chart(report.memory) { sample in
              LineMark(x: .value("Time", sample.date), y: .value("GB", decimalGB(sample.used)))
                .foregroundStyle(Color.accentColor)
            }
            .chartYAxisLabel("GB")
            .frame(height: 68)
            .accessibilityLabel(en ? "System memory used over time" : "系统已用内存变化")
          }
        }
      }.padding(.trailing, 5)
    }.frame(maxHeight: 200)
  }

  private func read() async {
    let selectedModel = model, selectedHours = hours, selectedKind = kind
    reading = true
    error = false
    defer { if selectedModel == model && selectedHours == hours && selectedKind == kind { reading = false } }
    do {
      let data: Data
      if app.status?.resources != nil {
        let payload = try JSONSerialization.data(withJSONObject: ["model": selectedModel, "hours": selectedHours, "kind": selectedKind])
        data = try await Tool.request("/performance", body: payload, timeout: 5)
      } else {
        data = try await Tool.service(["performance", String(selectedHours), selectedModel, selectedKind])
      }
      if !Task.isCancelled && model == selectedModel && hours == selectedHours && kind == selectedKind {
        report = try JSONDecoder().decode(PerformanceReport.self, from: data)
      }
    } catch {
      if !Task.isCancelled && model == selectedModel && hours == selectedHours && kind == selectedKind { self.error = true }
    }
  }
}
