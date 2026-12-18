#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
app=out/JPSTLViewer.app
mkdir -p "$app/Contents/MacOS"
node esbuild.mjs --mac
cp media/webview.css macos/index.html LICENSE ThirdPartyNotices.txt media/LICENSE-Apache-2.0.txt "$app/Contents/Resources/"
cp macos/Info.plist "$app/Contents/"
version=$(node -p 'require("./package.json").version')
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $version" "$app/Contents/Info.plist"
icons=out/Viewer.iconset
mkdir -p "$icons"
for n in 16 32 128 256 512; do
  sips -z "$n" "$n" images/icon.png --out "$icons/icon_${n}x$n.png" >/dev/null
  sips -z "$((2*n))" "$((2*n))" images/icon.png --out "$icons/icon_${n}x$n@2x.png" >/dev/null
done
iconutil -c icns "$icons" -o "$app/Contents/Resources/Viewer.icns"
swiftc -O macos/main.swift -o "$app/Contents/MacOS/JPSTLViewer"
codesign --force --sign - "$app"
codesign --verify "$app"
