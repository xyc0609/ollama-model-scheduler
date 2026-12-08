import AppKit
import Foundation

// One per-user observer for on-demand mode. AppKit delivers changes on the run loop,
// including accessory apps. Never activates the user's application or reads its windows.
let args = Array(CommandLine.arguments.dropFirst())
guard args.count >= 3, let port = Int(args[1]), (1024...65535).contains(port) else { exit(64) }
let state = URL(fileURLWithPath: args[0]).appendingPathComponent("workspace.json")
let associated = Set(args.dropFirst(3))
var last: Bool?
let workspace = NSWorkspace.shared
func update() {
    let active = workspace.runningApplications.contains { associated.contains($0.bundleIdentifier ?? "") }
    guard last != active else { return }
    let value: [String: Any] = ["running": active, "changed": Date().timeIntervalSince1970 * 1000,
                                 "pid": ProcessInfo.processInfo.processIdentifier]
    do {
        let data = try JSONSerialization.data(withJSONObject: value)
        try data.write(to: state, options: .atomic)
        last = active
    } catch { exit(1) }
    if active {
        // A local API connection also wakes a socket waiting in launchd.
        let url = URL(string: "http://127.0.0.1:\(port)/api/version")!
        URLSession.shared.dataTask(with: url).resume()
    }
}
let observation = workspace.observe(\.runningApplications, options: [.initial, .new]) { _, _ in
    DispatchQueue.main.async { update() }
}
withExtendedLifetime(observation) { RunLoop.main.run() }
