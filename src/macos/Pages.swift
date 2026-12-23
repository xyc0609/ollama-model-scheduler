import AppKit
import SwiftUI
import UniformTypeIdentifiers
import UserNotifications

struct Dashboard: View {
  @EnvironmentObject private var app: Manager
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  var en: Bool

  private var service: (label: String, color: Color) {
    if app.starting { return (en ? "Starting AI service" : "正在启动 AI 服务", .orange) }
    guard let status = app.status else {
      if app.installed && app.startup.mode == "login" { return (en ? "Service needs attention" : "服务需要处理", .red) }
      return (en ? "AI service is stopped" : "AI 服务暂未启动", .secondary)
    }
    if status.phases?.values.contains("loading") == true {
      return (en ? "Loading a model" : "正在加载模型", .orange)
    }
    if status.startupProblem != nil || status.residencyFresh == false {
      return (en ? "Service needs attention" : "服务需要处理", .orange)
    }
    if (status.execution?.active ?? 0) > 0 || status.queue.active != nil || status.autocompleteQueue.active != nil {
      return (en ? "AI is working" : "AI 正在工作", .green)
    }
    return (en ? "AI service is ready" : "AI 服务运行正常", .green)
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        Label(service.label, systemImage: "circle.fill")
          .font(.title2.weight(.semibold))
          .foregroundStyle(service.color)
          .contentTransition(reduceMotion ? .identity : .opacity)
          .animation(reduceMotion ? nil : .easeInOut(duration: 0.18), value: service.label)
        if let memory = app.displayMemory { MemoryCard(memory: memory, en: en) }
        if let status = app.status {
          residentCard(status)
          if status.residencyFresh == false {
            Text(en ? "Waiting for a fresh model reading from Ollama." : "正在等待 Ollama 返回最新的模型状态。")
              .foregroundStyle(.secondary)
          }
          taskSummary(status)
          if status.resources != nil {
            HStack(alignment: .firstTextBaseline) {
              ResourceMenu(en: en)
              if let resources = status.resources {
                if let pending = resources.pending {
                  Text(en ? "Waiting for tasks before release" : "等待任务结束后释放").foregroundStyle(.secondary)
                    .help(localized(pending, en))
                } else if resources.paused {
                  Text(en ? "New tasks paused" : "已暂停接收新任务").foregroundStyle(.secondary)
                } else if let issue = resources.issue { Text(localized(issue, en)).foregroundStyle(.secondary) }
              }
            }.font(.callout)
          }
          if ["critical", "warning", "unknown"].contains(status.memory.pressure) || status.memory.recovering == true {
            let message = status.memory.recovering == true
              ? (en ? "Waiting for memory pressure to stabilize." : "正在等待内存压力稳定。")
              : status.memory.pressure == "unknown" ? localized("memory-unavailable", en)
              : (en ? "Memory pressure is limiting new model loads." : "当前内存压力限制加载新模型。")
            Label(message, systemImage: "exclamationmark.circle").font(.callout).foregroundStyle(.secondary)
          }
        } else {
          Text(en ? "Manage service startup in Settings." : "可在设置中管理服务启动。").foregroundStyle(.secondary)
        }
        Divider()
        HStack(alignment: .top, spacing: 30) {
          setting(en ? "Work mode" : "工作模式", localized(app.config.workMode ?? "balanced", en))
          setting(en ? "Startup" : "启动方式", localized(app.startup.mode, en))
        }
      }.padding(2)
    }
  }

  private func setting(_ label: String, _ value: String) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(label).font(.callout).foregroundStyle(.secondary)
      Text(value).fontWeight(.medium)
    }
  }
  private func taskSummary(_ status: Status) -> some View {
    let waiting = status.execution?.waiting ?? status.queue.waiting + status.autocompleteQueue.waiting
    let running = status.execution?.active ?? [status.queue.active, status.autocompleteQueue.active].compactMap { $0 }.count
    let residentIDs = Set(status.residencyFresh == false ? [] : status.residents.map { app.modelID($0.name) })
    let pending = (status.execution?.tasks ?? []).filter {
      !residentIDs.contains(app.modelID($0.model)) && ["waiting", "loading", "preparing"].contains($0.state)
    }
    return VStack(alignment: .leading, spacing: 8) {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 18) { taskCounts(running, waiting) }
        VStack(alignment: .leading, spacing: 7) { taskCounts(running, waiting) }
      }
      ForEach(pending.prefix(3)) { task in
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Text(app.title(for: task.model)).lineLimit(2)
          Text("·")
          Text(localized(task.state, en)).foregroundStyle(.secondary)
        }.font(.callout)
        .help(task.reason.map { localized($0, en) } ?? localized(task.state, en))
      }
    }
  }
  @ViewBuilder private func taskCounts(_ running: Int, _ waiting: Int) -> some View {
    Label(en ? "Running tasks · \(running)" : "正在执行 · \(running)", systemImage: "bolt.circle")
    Label(waiting == 0 ? (en ? "No waiting tasks" : "暂无等待任务") :
      (en ? "Waiting tasks · \(waiting)" : "等待任务 · \(waiting)"), systemImage: "clock")
      .foregroundStyle(.secondary)
  }
  private func residentCard(_ status: Status) -> some View {
    let residents = status.residencyFresh == false ? [] : status.residents.sorted { lhs, rhs in
      lhs.size == rhs.size ? lhs.name < rhs.name : lhs.size > rhs.size
    }
    let mains = residents.filter { ($0.role ?? "llm") == "llm" }.count
    let total = residents.reduce(0) { $0 + $1.size }
    return GroupBox(en ? "Resident models" : "驻留模型") {
      VStack(alignment: .leading, spacing: 10) {
        if status.residencyFresh != false {
          Text(en ? "\(residents.count) resident · Main \(mains) · Auxiliary \(residents.count - mains) · \(gigabytes(total))" :
            "共 \(residents.count) 个 · 主模型 \(mains) 个 · 辅助模型 \(residents.count - mains) 个 · \(gigabytes(total))")
            .font(.callout).foregroundStyle(.secondary)
        }
        if residents.isEmpty {
          Text(status.residencyFresh == false ? localized("unknown", en) :
            (en ? "No models currently loaded" : "当前没有驻留模型")).foregroundStyle(.secondary)
        }
        ForEach(residents) { resident in
          let role = resident.role ?? "llm"
          let summary = (en ? "Priority " : "优先级 ") + String(resident.priority ?? 4)
          HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 4) {
              Text(app.title(for: resident.name)).font(.headline)
              Text([localized(role, en), summary, durationSince(resident.residentSince, en)]
                .compactMap { $0 }.joined(separator: " · "))
                .font(.callout).foregroundStyle(.secondary)
            }
            Spacer()
            Text(gigabytes(resident.size)).font(.callout.monospacedDigit()).fixedSize()
            ModelBadge(state: app.modelState(resident.name), en: en)
          }
          if resident.id != residents.last?.id {
            residentDivider
          }
        }
        if status.settings.autocomplete.isEmpty {
          Text(en ? "You can designate a completion model in Models." : "可在「模型」中指定优先常驻的补全模型。")
            .font(.callout).foregroundStyle(.secondary)
        }
      }.padding(8).frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  private var residentDivider: some View {
    Rectangle()
      .fill(.primary.opacity(0.2))
      .frame(height: 1)
      .accessibilityHidden(true)
  }

}

private func durationSince(_ since: Double?, _ en: Bool) -> String? {
  guard let since else { return nil }
  let seconds = max(0, Int(Date().timeIntervalSince1970 - since / 1000))
  if seconds < 60 { return en ? "Resident \(seconds)s" : "已驻留 \(seconds) 秒" }
  let minutes = seconds / 60
  if minutes < 60 { return en ? "Resident \(minutes)m" : "已驻留 \(minutes) 分钟" }
  return en ? "Resident \(minutes / 60)h \(minutes % 60)m" : "已驻留 \(minutes / 60) 小时 \(minutes % 60) 分钟"
}

struct MemoryCard: View {
  let memory: DisplayMemory
  var en: Bool
  @Environment(\.locale) private var locale
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var pressureColor: Color {
    switch memory.pressure {
    case "normal": .green
    case "warning": .yellow
    case "critical": .red
    default: .secondary
    }
  }
  var body: some View {
    GroupBox {
      VStack(alignment: .leading, spacing: 14) {
        let percent = memory.fraction.formatted(.percent.precision(.fractionLength(1)).locale(locale))
        HStack(spacing: 12) {
          GeometryReader { geometry in
            ZStack(alignment: .leading) {
              Capsule().fill(.primary.opacity(0.1))
              Capsule().fill(pressureColor).frame(width: max(0, geometry.size.width * memory.fraction))
            }
          }.frame(height: 12)
          Text(percent).font(.title2.weight(.semibold).monospacedDigit()).fixedSize()
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(en ? "Memory usage" : "内存占用")
        .accessibilityValue(percent)
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: memory)
        HStack(alignment: .top, spacing: 14) {
          metric(en ? "Used" : "已用内存", memory.used)
          metric(en ? "Available" : "可用内存", memory.available)
          metric(en ? "Total" : "总内存", memory.total)
        }
      }.padding(.horizontal, 8).padding(.vertical, 10)
    } label: {
      HStack {
        Text(en ? "Memory usage" : "内存占用").font(.headline)
        Spacer()
        Label(memory.pressure.map { localized($0, en) } ?? localized("unknown", en),
              systemImage: "circle.fill")
          .labelStyle(PressureLabelStyle(color: pressureColor))
          .font(.callout)
          .foregroundStyle(.secondary)
          .accessibilityLabel(en ? "Memory pressure" : "内存压力")
          .accessibilityValue(memory.pressure.map { localized($0, en) } ?? localized("unknown", en))
      }
    }
    .help(en ? "1 GB = 1,000,000,000 bytes. Used memory includes app, wired and compressed memory." :
      "1 GB = 10 亿字节。内存占用计入应用、有线与压缩内存。")
  }
  private func metric(_ label: String, _ bytes: Double) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(label).font(.callout).foregroundStyle(.secondary)
      Text(gigabytes(bytes, locale: locale)).font(.title3.weight(.semibold).monospacedDigit())
    }.frame(maxWidth: .infinity, alignment: .leading)
  }
}

private struct PressureLabelStyle: LabelStyle {
  let color: Color
  func makeBody(configuration: Configuration) -> some View {
    HStack(spacing: 5) {
      configuration.icon.font(.system(size: 8)).foregroundStyle(color)
      configuration.title
    }
  }
}

struct Models: View {
  @EnvironmentObject private var app: Manager
  @Environment(\.locale) private var locale
  var en: Bool
  @State private var editing: Model?
  @State private var preview: Model?
  @State private var search = ""

  private var matches: [Model] {
    let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
    return app.models.filter { model in
      query.isEmpty || [model.name, app.title(for: model.name)].contains { $0.localizedCaseInsensitiveContains(query) }
    }.sorted { lhs, rhs in
      let left = app.resident(lhs.name) != nil, right = app.resident(rhs.name) != nil
      return left != right ? left : lhs.name.localizedStandardCompare(rhs.name) == .orderedAscending
    }
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      searchField(en ? "Search models" : "搜索模型", text: $search)
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 0) {
          if matches.isEmpty {
            Text(app.models.isEmpty ? (en ? "No model list available" : "暂未获得模型列表") :
              (en ? "No matching models" : "暂无匹配的模型"))
              .foregroundStyle(.secondary).padding(.vertical, 18)
          }
          ForEach([false, true], id: \.self) { auxiliary in
            let models = matches.filter { (app.role(for: $0) != "llm") == auxiliary }
            if !models.isEmpty {
              Text(auxiliary ? (en ? "Supporting models" : "辅助模型") : (en ? "Main AI models" : "主 AI 模型"))
                .font(.headline).padding(.top, 12).padding(.bottom, 5).accessibilityAddTraits(.isHeader)
              ForEach(models) { model in
                row(model)
                Divider()
              }
            }
          }
        }.padding(.trailing, 8)
      }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    .sheet(item: $editing) { ModelEditor(model: $0, settings: app.config, en: en) }
    .alert(en ? "Change dedicated completion model?" : "更换常驻补全模型？",
           isPresented: Binding(get: { preview != nil }, set: { if !$0 { preview = nil } }),
           presenting: preview) { model in
      Button(en ? "Cancel" : "取消", role: .cancel) {}
      Button(en ? "Set dedicated model" : "设为常驻补全") { app.keepCompletionReady(model) }
    } message: { model in
      let current = app.title(for: app.config.autocomplete)
      let next = app.title(for: model.name)
      Text(en ? "\(next) will take the dedicated completion slot from \(current)." :
        "\(next) 将接替 \(current) 使用独立的补全位置。")
    }
  }

  private func row(_ model: Model) -> some View {
    let resident = app.resident(model.name)
    let state = app.modelState(model.name)
    let canChooseCompletion = model.supportsDedicatedCompletion && model.group == "autocomplete" && !model.pinned
    let connected = app.status != nil && app.status?.residencyFresh != false && !app.working
    return DetailRow(en ? "Show or hide model details" : "展开或收起模型详情") {
      let isIdle = !["loading", "releasing", "waiting", "active", "generating", "retrieving", "ranking", "completing"].contains(state)
      if canChooseCompletion && resident == nil {
        Button(en ? "Set dedicated" : "设为常驻补全") { chooseCompletion(model) }
          .help(en ? "Warm this model in the dedicated completion slot." : "将此模型加载到独立的补全位置。")
          .disabled(!connected || !isIdle)
      } else {
        Button(resident == nil ? (en ? "Load" : "加载模型") : (en ? "Release memory" : "释放内存")) {
          app.change(model, resident == nil ? "load" : "unload")
        }
        .disabled(!connected || !isIdle || (resident != nil && model.pinned))
      }
    } summary: {
      VStack(alignment: .leading, spacing: 5) {
        Text(app.title(for: model.name)).font(.system(size: 16, weight: .semibold)).lineLimit(2)
        Text((en ? "File " : "文件 ") + gigabytes(model.bytes, locale: locale))
          .font(.callout).foregroundStyle(.secondary)
        Text(localized(app.role(for: model), en)).font(.callout).foregroundStyle(.secondary)
        if let resident {
          Text((en ? "In memory " : "运行内存 ") + gigabytes(resident.size, locale: locale))
            .font(.callout).foregroundStyle(.secondary)
        }
      }.padding(.vertical, 5).frame(minHeight: 56, alignment: .leading)
      Spacer(minLength: 4)
      ModelBadge(state: state, en: en)
    } details: {
      VStack(alignment: .leading, spacing: 7) {
        LabeledContent(en ? "Model ID" : "模型 ID", value: model.name)
        LabeledContent(en ? "Purpose" : "用途", value: model.purpose?.nonempty ?? localized(model.group, en))
        LabeledContent(en ? "Runtime memory" : "实际运行内存", value: resident.map { gigabytes($0.size, locale: locale) } ?? "—")
        LabeledContent(en ? "Estimated runtime memory" : "预计运行内存",
          value: model.forecast.map { gigabytes($0.runtime, locale: locale) } ?? (en ? "Unknown" : "未知"))
        LabeledContent(en ? "Running context" : "运行上下文", value: resident?.context_length.map(String.init) ?? "—")
        if let contexts = model.contexts, !contexts.isEmpty {
          DisclosureGroup(en ? "Context estimates" : "不同上下文的内存估算") {
            ForEach(contexts, id: \.context) { entry in
              LabeledContent("\(entry.context) tokens",
                value: gigabytes(entry.runtime, locale: locale) + (en ? " · Peak " : " · 峰值 ") + gigabytes(entry.peak, locale: locale))
            }
          }
        }
        if let recommendation = model.recommendation {
          LabeledContent(en ? "Suggested safe context" : "建议安全上下文",
            value: recommendation.context == 0 ? (en ? "Unavailable at current pressure" : "当前内存状态不适合加载") :
              recommendation.context.formatted(.number.locale(locale)) + " tokens")
          if recommendation.warning {
            Text(en ? "The current estimate exceeds safe headroom." : "当前内存余量不足以覆盖预计加载需求。")
              .foregroundStyle(.secondary)
            let names = recommendation.releasable.map(app.title(for:)).joined(separator: ", ")
            if !names.isEmpty {
              Text(en ? "Idle models that can be released · \(names)" : "可释放的空闲模型 · \(names)")
                .foregroundStyle(.secondary)
            }
          }
        }
        LabeledContent(en ? "Residency" : "驻留策略",
          value: model.pinned ? (en ? "Dedicated completion" : "常驻补全") : localized(model.residency ?? "global", en))
        LabeledContent(en ? "Last load" : "最近加载耗时", value: model.profile?.loadMs.map { formatDuration($0, locale) } ?? "—")
        LabeledContent(en ? "Last used" : "最近使用", value: (resident?.idleSince ?? model.profile?.lastUsed).map {
          Date(timeIntervalSince1970: $0 / 1000).formatted(.dateTime.month().day().hour().minute().locale(locale))
        } ?? "—")
        LabeledContent(en ? "Priority" : "优先级", value: String(model.priority))
        if let time = durationSince(resident?.residentSince, en) { Text(time) }
        if let reason = app.lastRelease(for: model.name)?.reason {
          LabeledContent(en ? "Last release reason" : "上次释放原因", value: localized(reason, en))
        }
        DisclosureGroup(en ? "Technical details" : "高级数据") {
          LabeledContent(en ? "Parameters / quantization" : "参数规模 / 量化精度",
            value: (model.parameterSize?.nonempty ?? "—") + " / " + (model.quantization?.nonempty ?? "—"))
          LabeledContent(en ? "Maximum context" : "最大上下文", value: model.contextLength.map(String.init) ?? "—")
          LabeledContent(en ? "Estimate context" : "估算使用的上下文", value: model.forecast.map { String($0.context) } ?? "—")
          LabeledContent(en ? "Estimated load peak" : "预计加载峰值",
            value: model.forecast.map { gigabytes($0.peak, locale: locale) } ?? "—")
          LabeledContent(en ? "Observed rise in system memory" : "加载时系统内存增量采样",
            value: model.profile?.hostDelta.map { gigabytes($0, locale: locale) } ?? "—")
          LabeledContent(en ? "Capabilities" : "支持能力", value: model.capabilities.joined(separator: ", "))
          LabeledContent(en ? "Shared weights" : "共享权重", value: model.aliases?.joined(separator: ", ").nonempty ?? "—")
        }
        HStack {
          Button(en ? "Edit model" : "编辑模型") { editing = model }
          if canChooseCompletion && resident != nil {
            Button(en ? "Set dedicated" : "设为常驻补全") { chooseCompletion(model) }
              .disabled(!connected)
          }
        }
      }.font(.callout).textSelection(.enabled)
    }
  }
  private func chooseCompletion(_ model: Model) {
    if app.config.autocomplete.isEmpty {
      app.keepCompletionReady(model)
    } else {
      preview = model
    }
  }

}

private func searchField(_ label: String, text: Binding<String>) -> some View {
  HStack(spacing: 7) {
    Image(systemName: "magnifyingglass").foregroundStyle(.secondary).accessibilityHidden(true)
    TextField(label, text: text).textFieldStyle(.plain)
    if !text.wrappedValue.isEmpty {
      Button { text.wrappedValue = "" } label: { Image(systemName: "xmark.circle.fill") }
        .buttonStyle(.borderless).foregroundStyle(.secondary)
        .accessibilityLabel(Text(label + " ×"))
    }
  }.padding(9)
    .background(.quaternary.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
}
struct ModelEditor: View {
  @EnvironmentObject var app: Manager
  @Environment(\.dismiss) var dismiss
  var model: Model
  @State var settings: Settings
  var en: Bool
  var body: some View {
    let id = app.modelID(model.name)
    let rule = Binding<Rule>(get: { settings.models[id] ?? Rule() }, set: { settings.models[id] = $0 })
    let selectedGroup = rule.wrappedValue.group ?? model.group
    let canStay = ["auxiliary", "embedding", "reranker", "autocomplete"].contains(selectedGroup) &&
      model.bytes > 0 && model.bytes <= 12 * gibibyte && (model.parameters ?? 0) > 0 && (model.parameters ?? 0) <= 14e9
    let policies = ["global", "prefer", "idle-3", "idle-5", "idle-15", "idle-30", "custom", "immediate"]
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
      if model.supportsDedicatedCompletion {
        Toggle(en ? "Keep ready for code completion" : "设为常驻代码补全模型", isOn: Binding(get: { settings.autocomplete == model.name }, set: { on in
          if on { app.selectCompletion(model, in: &settings) }
          else { settings.autocomplete = "" }
        }))
      }
      if settings.autocomplete != model.name && !app.legacyService {
        Picker(en ? "Residency policy" : "驻留策略", selection: Binding(
          get: { rule.wrappedValue.residency == "always" && !canStay ? "global" : rule.wrappedValue.residency ?? "global" },
          set: {
            rule.wrappedValue.residency = $0 == "global" ? nil : $0
            rule.wrappedValue.idleSeconds = $0 == "custom" ? rule.wrappedValue.idleSeconds ?? 300 : nil
          }
        )) {
          ForEach(policies + (canStay ? ["always"] : []), id: \.self) { Text(localized($0, en)).tag($0) }
        }
        if rule.wrappedValue.residency == "custom" {
          TextField(en ? "Idle seconds (1–86,400)" : "空闲秒数（1–86,400）",
            value: Binding(get: { rule.wrappedValue.idleSeconds ?? 300 },
              set: { rule.wrappedValue.idleSeconds = min(86400, max(1, $0)) }), format: .number)
        }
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
  @Environment(\.locale) private var locale
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Namespace private var modeSelection

  private var workMode: String { app.pendingMode ?? app.config.workMode ?? "balanced" }
  private var startMode: String { app.pendingStartup ?? app.startup.mode }
  private var reserveGB: Binding<Double> {
    Binding(get: { decimalGB(Double(config.reserveGiB) * gibibyte) }, set: {
      if $0.isFinite {
        config.reserveGiB = Int(min(2048, max(1, ($0 * 1_000_000_000 / gibibyte).rounded())))
      }
    })
  }
  private func modeDescription(_ mode: String) -> String {
    switch mode {
    case "adaptive": en ? "Adjust residency using memory, power, temperature and recent model use." :
      "根据内存、供电、热状态和近期模型使用情况调整驻留时间。"
    case "eco": en ? "Release idle main and auxiliary models after 3 minutes." : "主模型和普通辅助模型空闲 3 分钟后自动释放内存。"
    case "performance": en ? "Keep the main and auxiliary models resident while memory allows." : "内存充足时持续保留主模型和辅助模型。"
    default: en ? "Release idle main and auxiliary models after 15 minutes." : "主模型和普通辅助模型空闲 15 分钟后自动释放内存。"
    }
  }
  private func startupDescription(_ mode: String) -> String {
    switch mode {
    case "demand": en ? "An associated app or local API request wakes the service. When apps and tasks are idle, the service sleeps." :
      "关联应用打开或收到本机 API 请求时启动。关联应用退出、任务空闲后，服务自动停止。"
    case "login": en ? "Start the background service when you log in to macOS." : "登录 macOS 时自动启动后台服务。"
    default: en ? "Use the buttons below to start or stop the service." : "通过下方的按钮手动启动或停止服务。"
    }
  }
  private func changingDescription(_ value: String) -> some View {
    Text(value)
      .font(.body)
      .foregroundStyle(.secondary)
      .fixedSize(horizontal: false, vertical: true)
      .frame(minHeight: 43, alignment: .topLeading)
      .contentTransition(reduceMotion ? .identity : .opacity)
      .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: value)
  }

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
        HStack(spacing: 3) {
          ForEach(app.legacyService ? ["eco", "balanced", "performance"] : ["eco", "balanced", "performance", "adaptive"], id: \.self) { mode in
            Button {
              guard workMode != mode else { return }
              var settings = app.config
              settings.workMode = mode
              app.save(settings)
            } label: {
              Text(localized(mode, en))
                .font(.body.weight(.medium))
                .frame(maxWidth: .infinity, minHeight: 31)
                .background {
                  if workMode == mode {
                    RoundedRectangle(cornerRadius: 5)
                      .fill(Color.accentColor.opacity(0.22))
                      .matchedGeometryEffect(id: "selected mode", in: modeSelection)
                  }
                }
            }.buttonStyle(RowButtonStyle())
              .accessibilityAddTraits(workMode == mode ? .isSelected : [])
          }
        }.padding(3)
          .background(.quaternary.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
          .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: workMode)
        changingDescription(modeDescription(workMode))
        if workMode == "adaptive", let state = app.status?.adaptive {
          LabeledContent(en ? "Current adaptive policy" : "当前智能策略", value: localized(state.state, en))
          if let power = state.power, power.source != "unknown" {
            Text([localized(power.source, en), power.percent.map { "\($0)%" },
                  (en ? "Thermal · " : "热状态 · ") + localized(power.thermal, en)]
              .compactMap { $0 }.joined(separator: " · ")).font(.callout).foregroundStyle(.secondary)
          }
        }
        Text(en ? "Code completion has priority and is restored after severe pressure clears." : "指定的补全模型优先常驻，严重内存压力缓解后会自动恢复。")
          .font(.callout).foregroundStyle(.secondary)
      }
      Section(en ? "Startup" : "启动方式") {
        Picker(en ? "Start AI service" : "启动 AI 服务", selection: Binding(get: { startMode }, set: {
          app.setStartup(Startup(mode: $0, apps: app.startup.apps))
        })) {
          ForEach(["demand","login","manual"], id: \.self) { Text(localized($0,en)).tag($0) }
        }
        changingDescription(startupDescription(startMode))
        if app.startup.mode == "demand" {
          ForEach(app.startup.apps, id: \.self) { id in
            HStack {
              Text(NSWorkspace.shared.urlForApplication(withBundleIdentifier: id)?.deletingPathExtension().lastPathComponent ?? id)
              Spacer(); Button(en ? "Remove" : "移除") { app.setStartup(Startup(mode: "demand", apps: app.startup.apps.filter { $0 != id })) }
            }
          }
          Button(en ? "Choose applications…" : "选择关联应用…", action: addApp)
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
      Section(en ? "Version and updates" : "版本与更新") {
        UpdateControls(en: en)
      }
      DisclosureGroup(en ? "Advanced" : "高级设置", isExpanded: $advanced) {
        TextField(en ? "Proxy port" : "代理端口", text: $port).disabled(app.installed)
        TextField(en ? "Backend port" : "后端端口", text: $backend).disabled(app.installed)
        Text(en ? "One main model and multiple lightweight models can stay loaded while memory allows." : "内存充足时，可同时保留一个主模型和多个轻量模型。")
        TextField(en ? "Memory reserve (GB)" : "保留内存（GB）", value: reserveGB,
          format: .number.precision(.fractionLength(2)).locale(locale))
        TextField(en ? "Queue timeout (seconds)" : "排队超时（秒）", value: $config.queueTimeoutSeconds, format: .number)
        if !app.legacyService {
          TextField(en ? "Model load timeout (seconds)" : "模型加载超时（秒）",
            value: Binding(get: { config.loadTimeoutSeconds ?? 300 },
              set: { config.loadTimeoutSeconds = min(3600, max(5, $0)) }), format: .number)
          TextField(en ? "Inference timeout (0 = unlimited)" : "推理超时（0 为不限，单位秒）",
            value: Binding(get: { config.inferenceTimeoutSeconds ?? 0 },
              set: { config.inferenceTimeoutSeconds = min(86400, max(0, $0)) }), format: .number)
          if workMode == "adaptive" {
            Toggle(en ? "Preload from associated app history" : "按关联应用历史智能预加载",
              isOn: Binding(get: { config.preload == true }, set: { config.preload = $0 ? true : nil }))
            Text(en ? "Preload uses registered caller history while the Mac is on external power and memory is available." :
              "外接电源且内存充足时，参考已登记调用方的历史记录预加载。")
              .font(.callout).foregroundStyle(.secondary)
          }
          PriorityControls(config: $config, en: en)
          Toggle(en ? "Run tasks serially" : "串行处理任务",
            isOn: Binding(get: { config.serial == true }, set: { config.serial = $0 ? true : nil }))
          Text(config.serial == true ?
            (en ? "Only one task runs at a time." : "同时只执行一个任务。") :
            (en ? "Verified resident models can run in parallel when memory allows." : "内存允许时，已验证的驻留模型可以并行执行。"))
            .font(.callout).foregroundStyle(.secondary)
        }
        ForEach(config.groups.keys.sorted(), id: \.self) { k in
          Toggle(localized(k,en), isOn: Binding(get: { config.groups[k] == 1 }, set: { config.groups[k] = $0 ? 1 : 0 }))
        }
        HStack {
          TextField(en ? "Custom classification" : "自定义分类", text: $newGroup)
          Button(en ? "Add" : "添加") { config.groups[newGroup] = 1; newGroup = "" }.disabled(newGroup.isEmpty)
        }
        LabeledContent(en ? "Dedicated completion" : "常驻补全模型", value: app.config.autocomplete.nonempty ?? (en ? "Choose in Models" : "可在模型页指定"))
        Button(en ? "Save advanced rules" : "保存高级规则") {
          var s = app.config; s.reserveGiB = config.reserveGiB; s.groups = config.groups; s.queueTimeoutSeconds = config.queueTimeoutSeconds
          s.serial = config.serial
          s.loadTimeoutSeconds = config.loadTimeoutSeconds
          s.inferenceTimeoutSeconds = config.inferenceTimeoutSeconds
          s.preload = config.preload
          s.taskPriorities = config.taskPriorities
          s.appPriorities = config.appPriorities
          app.save(s)
        }
        Text(app.status == nil ? (en ? "Service stopped" : "服务未运行") : (en ? "Service connected" : "服务已连接"))
        if !app.error.isEmpty { Text(decimalCapacityInMessage(app.error)).font(.caption.monospaced()).textSelection(.enabled) }
        DiagnosisControls(en: en)
        if !app.legacyService { ConfigurationControls(en: en) }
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

private struct EventGroup: Identifiable {
  let rows: [Activity]
  var id: String { rows.first?.requestId ?? rows.first?.id ?? "" }
}

struct Events: View {
  @EnvironmentObject var app: Manager
  @Environment(\.locale) private var locale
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
        search.isEmpty || group.contains(where: { ([$0.model ?? ""] + ($0.models ?? [])).flatMap { [$0, app.title(for: $0)] }.joined(separator: " ").localizedCaseInsensitiveContains(search) }) else { return nil }
      return group
    }
    return filtered.sorted { ($0.last?.at ?? "") > ($1.last?.at ?? "") }
  }
  func date(_ a: Activity) -> Date? { iso.date(from: a.at) ?? ISO8601DateFormatter().date(from: a.at) }
  private func eventIcon(_ event: String) -> (String, Color) {
    switch event {
    case "finished": ("checkmark.circle.fill", .green)
    case "loading", "switch-ready", "resident-ready": ("arrow.down.circle", .blue)
    case "releasing", "unloaded": ("arrow.up.circle", .purple)
    case "waiting": ("clock", .orange)
    case "dispatch": ("play.circle", .blue)
    case "parallel": ("bolt.horizontal.circle", .blue)
    case "cancelled": ("xmark.circle", .secondary)
    case "pressure": ("exclamationmark.circle", .orange)
    case "recovered": ("checkmark.circle", .green)
    case "error": ("exclamationmark.circle.fill", .red)
    default: ("info.circle", .secondary)
    }
  }
  private func eventName(_ event: Activity) -> String {
    ([event.model].compactMap { $0 } + (event.models ?? [])).map { app.title(for: $0) }.joined(separator: ", ")
  }
  private func eventRow(_ rows: [Activity], event: Activity) -> some View {
    let (symbol, color) = eventIcon(event.event)
    // A switch and its release share a request ID. Keep the confirmed release
    // visible even when the group headline is the new model's completed task.
    let released = rows.filter { $0.event == "unloaded" && $0.id != event.id }
      .flatMap { $0.models ?? [] }
    let releasedNames = released.map { app.title(for: $0) }.joined(separator: ", ")
    return DetailRow(en ? "Show or hide event details" : "展开或收起记录详情") {
      if let ms = event.elapsedMs ?? event.waitMs {
        Text(formatDuration(ms, locale)).font(.callout.monospacedDigit()).foregroundStyle(.secondary)
      }
    } summary: {
      Image(systemName: symbol).font(.title3).foregroundStyle(color).accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 4) {
        Text(localized(event.event, en)).font(.system(size: 15, weight: .semibold))
        if let name = eventName(event).nonempty {
          Text(name).font(.callout).foregroundStyle(.secondary).lineLimit(2)
        }
        if filter == "all", !releasedNames.isEmpty {
          Label {
            Text((en ? "Released memory · " : "已释放内存 · ") + releasedNames)
              .lineLimit(2)
          } icon: {
            Image(systemName: "arrow.up.circle").foregroundStyle(.purple)
          }.font(.callout).foregroundStyle(.secondary)
        }
      }.frame(minHeight: 48, alignment: .leading)
      Spacer(minLength: 6)
      Text(date(event)?.formatted(.dateTime.hour().minute().second().locale(locale)) ?? "—")
        .font(.callout.monospacedDigit()).foregroundStyle(.secondary)
    } details: {
      VStack(alignment: .leading, spacing: 8) {
        ForEach(rows) { item in
          VStack(alignment: .leading, spacing: 3) {
            LabeledContent(localized(item.event, en), value: eventName(item))
            if let reason = item.reason {
              Text(decimalCapacityInMessage(localized(reason, en))).foregroundStyle(.secondary)
            }
            if let elapsed = item.elapsedMs ?? item.waitMs {
              Text(formatDuration(elapsed, locale)).foregroundStyle(.secondary).monospacedDigit()
            }
          }.font(.callout).textSelection(.enabled)
        }
      }
    }
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if !app.legacyService { PerformanceControls(en: en) }
      HStack(spacing: 10) {
        searchField(en ? "Search model names" : "搜索模型名称", text: $search)
        Picker(en ? "Type" : "类型", selection: $filter) {
          Text(en ? "All events" : "全部事件").tag("all")
          ForEach(["dispatch","waiting","loading","parallel","finished","cancelled","unloaded","pressure","recovered","fallback","error"], id: \.self) {
            Text(localized($0,en)).tag($0)
          }
        }.labelsHidden().fixedSize().accessibilityLabel(en ? "Event type" : "事件类型")
        Button { clear = true } label: { Image(systemName: "trash") }
          .help(en ? "Clear activity…" : "清除运行记录…")
          .accessibilityLabel(en ? "Clear activity" : "清除运行记录")
          .disabled(app.status == nil || (app.status?.activity.isEmpty ?? true) || app.working)
      }
      let days = Dictionary(grouping: groups, by: { group in
        group.last(where: { filter == "all" || $0.event == filter }).flatMap(date).map { Calendar.current.startOfDay(for: $0) } ?? .distantPast
      })
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 0) {
          if days.isEmpty {
            Text(en ? "No matching events" : "暂无符合条件的记录").foregroundStyle(.secondary).padding(.vertical, 18)
          }
          ForEach(days.keys.sorted(by: >), id: \.self) { day in
            Text(day.formatted(.dateTime.year().month(.abbreviated).day().locale(locale)))
              .font(.headline).padding(.top, 12).padding(.bottom, 5).accessibilityAddTraits(.isHeader)
            ForEach((days[day] ?? []).map(EventGroup.init)) { group in
              let rows = group.rows
              if let event = rows.last(where: { filter == "all" || $0.event == filter }) {
                eventRow(rows, event: event)
                Divider()
              }
            }
          }
        }.padding(.trailing, 8)
      }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    .alert(en ? "Clear activity and performance history?" : "清除运行记录和性能统计？", isPresented: $clear) {
      Button(en ? "Cancel" : "取消", role: .cancel) {}
      Button(en ? "Clear" : "清除", role: .destructive) {
        app.act { _ = try await Tool.request("/clear", body: Data("{}".utf8)) }
      }
    }
  }
}

private func formatDuration(_ ms: Int, _ locale: Locale) -> String {
  if ms < 1000 { return ms.formatted(.number.locale(locale)) + " ms" }
  return (Double(ms) / 1000).formatted(.number.precision(.fractionLength(2)).locale(locale)) + " s"
}
