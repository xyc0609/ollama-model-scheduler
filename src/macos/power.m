#import <Foundation/Foundation.h>
#import <IOKit/ps/IOPowerSources.h>
#import <IOKit/ps/IOPSKeys.h>
#include "power.h"

struct ors_power_state ors_platform_power(void) {
    struct ors_power_state value = { "unknown", "unknown", -1 };
    @autoreleasepool {
        switch (NSProcessInfo.processInfo.thermalState) {
            case NSProcessInfoThermalStateNominal: value.thermal = "nominal"; break;
            case NSProcessInfoThermalStateFair: value.thermal = "fair"; break;
            case NSProcessInfoThermalStateSerious: value.thermal = "serious"; break;
            case NSProcessInfoThermalStateCritical: value.thermal = "critical"; break;
        }
        CFTypeRef snapshot = IOPSCopyPowerSourcesInfo();
        if (!snapshot) return value;
        CFStringRef provider = IOPSGetProvidingPowerSourceType(snapshot);
        if (provider && CFEqual(provider, CFSTR(kIOPSACPowerValue))) value.source = "ac";
        if (provider && CFEqual(provider, CFSTR(kIOPSBatteryPowerValue))) value.source = "battery";
        CFArrayRef sources = IOPSCopyPowerSourcesList(snapshot);
        if (sources) {
            for (CFIndex i = 0; i < CFArrayGetCount(sources); ++i) {
                CFDictionaryRef entry = IOPSGetPowerSourceDescription(snapshot, CFArrayGetValueAtIndex(sources, i));
                if (!entry) continue;
                CFStringRef type = CFDictionaryGetValue(entry, CFSTR(kIOPSTypeKey));
                if (!type || !CFEqual(type, CFSTR(kIOPSInternalBatteryType))) continue;
                CFNumberRef current = CFDictionaryGetValue(entry, CFSTR(kIOPSCurrentCapacityKey));
                CFNumberRef max = CFDictionaryGetValue(entry, CFSTR(kIOPSMaxCapacityKey));
                int capacity = 0, maximum = 0;
                if (current && max && CFNumberGetValue(current, kCFNumberIntType, &capacity) &&
                    CFNumberGetValue(max, kCFNumberIntType, &maximum) && maximum > 0 &&
                    capacity >= 0 && capacity <= maximum) value.percent = 100 * capacity / maximum;
                break;
            }
            CFRelease(sources);
        }
        CFRelease(snapshot);
    }
    return value;
}
