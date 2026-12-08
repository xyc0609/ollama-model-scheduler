#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
root="$(pwd -P)"
mkdir -p dist work
stage="$(mktemp -d /private/tmp/ors-build.XXXXXXXX)"
app="$stage/image/Ollama Residency Scheduler.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" "$stage/cache"
sdk="$(xcrun --sdk macosx --show-sdk-path)"
# CLT 27.2 does not ship the new SwiftUI StateMacro plugin. The 26 SDK provides the property wrapper.
if [[ -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk ]]; then sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk; fi
xcrun swiftc -parse-as-library -O -target arm64-apple-macos14.0 -sdk "$sdk" -module-cache-path "$root/work/swift-cache" macos/Manager.swift macos/Pages.swift -o "$app/Contents/MacOS/ResidencyManager"
mkdir -p "$app/Contents/Helpers"
xcrun swiftc -O -target arm64-apple-macos14.0 -sdk "$sdk" -module-cache-path "$root/work/swift-cache" macos/WorkspaceObserver.swift -o "$app/Contents/Helpers/workspace-observer"
codesign --force --options runtime --sign "${SIGN_IDENTITY:--}" "$app/Contents/Helpers/workspace-observer"
xcrun clang -Os -Wall -Werror -target arm64-apple-macos14.0 -isysroot "$sdk" macos/activate.c -o "$app/Contents/Helpers/socket-launch"
codesign --force --options runtime --sign "${SIGN_IDENTITY:--}" "$app/Contents/Helpers/socket-launch"
cp service.mjs scheduler.mjs policy.mjs queue.mjs control.mjs LICENSE "$app/Contents/Resources/"
cp macos/AppIcon.icns "$app/Contents/Resources/"
cp macos/Info.plist "$app/Contents/Info.plist"
xattr -cr "$app"
codesign --force --options runtime --sign "${SIGN_IDENTITY:--}" "$app"
codesign --verify --strict --verbose=2 "$app"
ln -s /Applications "$stage/image/Applications"
dmg="Ollama-Residency-Scheduler-2.0.0-arm64.dmg"
hdiutil create -quiet -volname "Ollama Residency Scheduler" -srcfolder "$stage/image" -format UDZO "$stage/$dmg"
if [[ -n "${SIGN_IDENTITY:-}" ]]; then codesign --sign "$SIGN_IDENTITY" "$stage/$dmg"; fi
hdiutil verify "$stage/$dmg" >/dev/null
# Preserve existing artifacts until both new artifacts pass verification.
if [[ -e "dist/Ollama Residency Scheduler.app" ]]; then mv "dist/Ollama Residency Scheduler.app" "$stage/previous.app"; fi
mv "$app" "dist/Ollama Residency Scheduler.app"
mv "$stage/$dmg" "dist/$dmg"
# A File Provider desktop may attach Finder metadata during the final move.
delivered="dist/Ollama Residency Scheduler.app"
if xattr -p com.apple.FinderInfo "$delivered" >/dev/null 2>&1; then xattr -d com.apple.FinderInfo "$delivered"; fi
# The canonical app inside the image was strictly verified above. APFS File Provider
# may immediately put its FinderInfo attribute back on a synced Desktop copy.
codesign --verify "$delivered"
shasum -a 256 "dist/$dmg"
