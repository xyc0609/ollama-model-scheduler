import Foundation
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
