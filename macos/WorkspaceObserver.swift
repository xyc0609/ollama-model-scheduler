import AppKit
import Foundation

// AppKit reports running application changes, including accessory apps. A directory
// source also detects atomic installation.json replacements without polling.
let arguments = Array(CommandLine.arguments.dropFirst())
guard arguments.count >= 2, let port = Int(arguments[1]), (1024...65535).contains(port) else { exit(64) }
let root = URL(fileURLWithPath: arguments[0], isDirectory: true)
let state = root.appendingPathComponent("workspace.json")
let configuration = root.appendingPathComponent("installation.json")
let workspace = NSWorkspace.shared
var associated = Set<String>()
var last: Bool?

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
  if active, let url = URL(string: "http://127.0.0.1:\(port)/api/version") {
    URLSession.shared.dataTask(with: url).resume()
  }
}
func reloadConfiguration() {
  guard let data = try? Data(contentsOf: configuration),
        let record = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
        let startup = record["startup"] as? [String: Any], startup["mode"] as? String == "demand",
        let ids = startup["apps"] as? [String] else { return }
  let next = Set(ids)
  guard next != associated || last == nil else { return }
  associated = next
  update()
}

let fd = open(root.path, O_EVTONLY)
guard fd >= 0 else { exit(1) }
let changes = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: .write, queue: .main)
changes.setEventHandler(handler: reloadConfiguration)
changes.resume()
reloadConfiguration()
let observation = workspace.observe(\.runningApplications, options: [.new]) { _, _ in
  DispatchQueue.main.async { update() }
}
withExtendedLifetime((changes, observation)) { RunLoop.main.run() }
