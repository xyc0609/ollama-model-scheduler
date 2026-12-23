#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
root="$(pwd -P)"
output="${ORS_BUILD_OUT:-$root/dist}"
if [[ -L "$output/Ollama Residency Scheduler.app" ]]; then
  if [[ -n "${ORS_BUILD_OUT:-}" ]]; then
    echo "Choose a staging directory without an installed app link." >&2
    exit 1
  fi
  output="$root/work/build"
fi
mkdir -p "$output" work
stage="$(mktemp -d /private/tmp/ors-build.XXXXXXXX)"
trap 'rm -rf -- "$stage"' EXIT
app="$stage/image/Ollama Residency Scheduler.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" "$stage/cache"
sdk="$(xcrun --sdk macosx --show-sdk-path)"
# CLT 27.2 does not ship the new SwiftUI StateMacro plugin. The 26 SDK provides the property wrapper.
if [[ -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk ]]; then sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk; fi
xcrun swiftc -parse-as-library -O -target arm64-apple-macos14.0 -sdk "$sdk" -module-cache-path "$root/work/swift-cache" src/macos/Manager.swift src/macos/Pages.swift src/macos/Memory.swift src/macos/Components.swift src/macos/Support.swift -o "$app/Contents/MacOS/ResidencyManager"
mkdir -p "$app/Contents/Helpers"
xcrun swiftc -O -target arm64-apple-macos14.0 -sdk "$sdk" -module-cache-path "$root/work/swift-cache" src/macos/WorkspaceObserver.swift -o "$app/Contents/Helpers/workspace-observer"
codesign --force --options runtime --sign "${SIGN_IDENTITY:--}" "$app/Contents/Helpers/workspace-observer"
xcrun clang -Os -Wall -Werror -target arm64-apple-macos14.0 -isysroot "$sdk" src/macos/activate.c -o "$app/Contents/Helpers/socket-launch"
codesign --force --options runtime --sign "${SIGN_IDENTITY:--}" "$app/Contents/Helpers/socket-launch"
node_path="$(node -p 'process.execPath')"
node_headers="${NODE_HEADERS:-$(dirname "$(dirname "$node_path")")/include/node}"
if [[ -f "$node_headers/node_api.h" ]]; then
  monitor="$app/Contents/Resources/memory-monitor.node"
  xcrun clang -Os -Wall -Wextra -Werror -bundle -undefined dynamic_lookup \
    -target arm64-apple-macos14.0 -isysroot "$sdk" -I "$node_headers" src/macos/memory-monitor.c src/macos/power.m \
    -framework Foundation -framework IOKit -o "$monitor"
  codesign --force --options runtime --sign "${SIGN_IDENTITY:--}" "$monitor"
else
  echo "Node-API headers unavailable. The gateway will use adaptive memory sampling."
fi
cp src/service.mjs src/scheduler.mjs src/policy.mjs src/queue.mjs src/control.mjs src/profiles.mjs src/layouts.mjs src/adaptive.mjs src/telemetry.mjs src/resources.mjs src/mac-platform.mjs LICENSE "$app/Contents/Resources/"
cp src/macos/AppIcon.icns "$app/Contents/Resources/"
cp src/macos/Info.plist "$app/Contents/Info.plist"
xattr -cr "$app"
codesign --force --options runtime --sign "${SIGN_IDENTITY:--}" "$app"
codesign --verify --strict --verbose=2 "$app"
ln -s /Applications "$stage/image/Applications"
version="$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' src/macos/Info.plist)"
dmg="Ollama-Residency-Scheduler-$version-arm64.dmg"
hdiutil create -quiet -volname "Ollama Residency Scheduler" -srcfolder "$stage/image" -format UDZO "$stage/$dmg"
if [[ -n "${SIGN_IDENTITY:-}" ]]; then codesign --sign "$SIGN_IDENTITY" "$stage/$dmg"; fi
hdiutil verify "$stage/$dmg" >/dev/null
# Preserve existing artifacts until both new artifacts pass verification.
delivered="$output/Ollama Residency Scheduler.app"
if [[ -e "$delivered" ]]; then
  mv "$delivered" "$stage/replaced.app"
fi
if mv "$app" "$delivered"; then
  xattr -d com.apple.FinderInfo "$delivered" 2>/dev/null || true
fi
if ! codesign --verify "$delivered"; then
  if [[ -e "$delivered" ]]; then mv "$delivered" "$stage/rejected.app"; fi
  if [[ -e "$stage/replaced.app" ]]; then mv "$stage/replaced.app" "$delivered"; fi
  exit 1
fi
mv "$stage/$dmg" "$output/$dmg"
# A File Provider desktop may attach Finder metadata during the final move.
if xattr -p com.apple.FinderInfo "$delivered" >/dev/null 2>&1; then xattr -d com.apple.FinderInfo "$delivered"; fi
# The canonical app inside the image was strictly verified above. APFS File Provider
# may immediately put its FinderInfo attribute back on a synced Desktop copy.
codesign --verify "$delivered"
shasum -a 256 "$output/$dmg"
