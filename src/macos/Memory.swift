import Foundation

struct DisplayMemory: Equatable {
  let total: Double
  let used: Double
  let pressure: String?

  var available: Double { max(0, total - used) }
  var fraction: Double { total > 0 ? min(1, max(0, used / total)) : 0 }

  static func read() -> Self? {
    let host = mach_host_self()
    defer { mach_port_deallocate(mach_task_self_, host) }
    var pageSize: vm_size_t = 0
    guard host_page_size(host, &pageSize) == KERN_SUCCESS else { return nil }

    var vm = vm_statistics64()
    let capacity = MemoryLayout<vm_statistics64>.size / MemoryLayout<integer_t>.size
    var count = mach_msg_type_number_t(capacity)
    let result = withUnsafeMutablePointer(to: &vm) {
      $0.withMemoryRebound(to: integer_t.self, capacity: capacity) {
        host_statistics64(host, HOST_VM_INFO64, $0, &count)
      }
    }
    guard result == KERN_SUCCESS else { return nil }

    // Activity Monitor groups used RAM into app, wired and compressed memory.
    // Purgeable pages and file cache are reclaimable. Count physical compressor
    // pages, since pages stored in the compressor describe the uncompressed size.
    let appPages = max(0, Double(vm.internal_page_count) - Double(vm.purgeable_count))
    let used = (appPages + Double(vm.wire_count) + Double(vm.compressor_page_count)) * Double(pageSize)
    let total = Double(ProcessInfo.processInfo.physicalMemory)
    var level: Int32 = 0
    var length = MemoryLayout<Int32>.size
    let measured = sysctlbyname("kern.memorystatus_vm_pressure_level", &level, &length, nil, 0) == 0
    let pressure = measured ? [1: "normal", 2: "warning", 4: "critical"][Int(level)] : nil
    return Self(total: total, used: used, pressure: pressure)
  }
}

func gigabytes(_ bytes: Double, locale: Locale = .current, precision: Int = 1) -> String {
  decimalGB(bytes).formatted(.number.precision(.fractionLength(precision)).locale(locale)) + " GB"
}
func decimalGB(_ bytes: Double) -> Double { bytes / 1_000_000_000 }
let gibibyte = 1_073_741_824.0

func decimalCapacityInMessage(_ message: String) -> String {
  let pattern = #/([0-9]+(?:\.[0-9]+)?) GiB/#
  return message.replacing(pattern) { match in
    guard let value = Double(match.1) else { return String(match.0) }
    return gigabytes(value * gibibyte, locale: Locale(identifier: "en_US_POSIX"))
  }
}
