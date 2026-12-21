import SwiftUI

struct RowButtonStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    Face(configuration: configuration)
  }
  private struct Face: View {
    let configuration: Configuration
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hovered = false

    var body: some View {
      configuration.label
        .padding(5)
        .background {
          RoundedRectangle(cornerRadius: 6)
            .fill(.primary.opacity(configuration.isPressed ? 0.12 : hovered ? 0.07 : 0))
        }
        .contentShape(Rectangle())
        .onHover { hovered = $0 }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: hovered)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: configuration.isPressed)
    }
  }
}

struct DetailRow<Summary: View, Accessory: View, Details: View>: View {
  let expandLabel: String
  var accessory: Accessory
  var summary: Summary
  var details: Details
  @State private var expanded = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  init(_ expandLabel: String, @ViewBuilder accessory: () -> Accessory,
       @ViewBuilder summary: () -> Summary, @ViewBuilder details: () -> Details) {
    self.expandLabel = expandLabel
    self.accessory = accessory()
    self.summary = summary()
    self.details = details()
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 9) {
        Button {
          withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) { expanded.toggle() }
        } label: {
          HStack(spacing: 8) {
            Image(systemName: "chevron.right")
              .font(.caption.weight(.semibold))
              .rotationEffect(.degrees(expanded ? 90 : 0))
              .foregroundStyle(.secondary)
              .accessibilityHidden(true)
            summary
          }
          .frame(maxWidth: .infinity, alignment: .leading)
        }
        .buttonStyle(RowButtonStyle())
        .accessibilityHint(Text(expandLabel))
        .accessibilityAddTraits(expanded ? .isSelected : [])
        accessory
      }
      if expanded {
        details
          .padding(.leading, 22)
          .padding(.trailing, 5)
          .padding(.bottom, 12)
          .transition(reduceMotion ? .identity : .opacity)
      }
    }
    .clipped()
  }
}

struct ModelBadge: View {
  let state: String
  let en: Bool
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var appearance: (String, Color) {
    switch state {
    case "ready", "idle-resident": return ("checkmark.circle.fill", .green)
    case "active", "generating", "retrieving", "completing", "ranking": return ("bolt.circle.fill", .green)
    case "loading": return ("arrow.down.circle", .orange)
    case "releasing": return ("arrow.up.circle", .orange)
    case "waiting": return ("clock", .orange)
    case "error": return ("exclamationmark.circle.fill", .red)
    case "cold": return ("circle", .secondary)
    default: return ("questionmark.circle", .secondary)
    }
  }
  var body: some View {
    let (icon, color) = appearance
    Label {
      Text(localized(state, en))
    } icon: {
      Image(systemName: icon).foregroundStyle(color)
    }
    .font(.callout)
    .foregroundStyle(.secondary)
    .contentTransition(reduceMotion ? .identity : .opacity)
    .animation(reduceMotion ? nil : .easeInOut(duration: 0.18), value: state)
  }
}
