#!/bin/bash
# Builds Slate.app and installs it into /Applications.
#
#   ./build.sh          build and install
#   ./build.sh --dist   build build/Slate.dmg (Apple Silicon and Intel) for GitHub Releases
#
# Needs Xcode or the Command Line Tools (xcode-select --install).
#
# Google sign-in needs an OAuth client ID (see README). Put it in macos/google.json, or set
# SLATE_GOOGLE_CLIENT_ID and SLATE_GOOGLE_CLIENT_SECRET. Without one, Slate works with local files only.
set -e
cd "$(dirname "$0")"

if ! command -v swiftc >/dev/null 2>&1; then
  echo "swiftc not found. Install Xcode or run: xcode-select --install"
  exit 1
fi

APP="build/Slate.app"
rm -rf build
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp macos/Info.plist "$APP/Contents/"
cp macos/AppIcon.icns "$APP/Contents/Resources/"
rsync -a --exclude .DS_Store web/ "$APP/Contents/Resources/web/"
if [ -n "$SLATE_GOOGLE_CLIENT_ID" ]; then
  printf '{"client_id": "%s", "client_secret": "%s"}\n' "$SLATE_GOOGLE_CLIENT_ID" "$SLATE_GOOGLE_CLIENT_SECRET" \
    > "$APP/Contents/Resources/google.json"
elif [ -f macos/google.json ]; then
  cp macos/google.json "$APP/Contents/Resources/google.json"
else
  echo "Note: no Google client ID, so this build has no Google sign-in."
fi

echo "Compiling..."
BIN="$APP/Contents/MacOS/Slate"
if [ "$1" = "--dist" ]; then
  swiftc -O -target arm64-apple-macos11 macos/*.swift -o build/slate-arm64
  swiftc -O -target x86_64-apple-macos11 macos/*.swift -o build/slate-x86_64
  lipo -create build/slate-arm64 build/slate-x86_64 -output "$BIN"
  rm build/slate-arm64 build/slate-x86_64
else
  swiftc -O macos/*.swift -o "$BIN"
fi
codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || true

if [ "$1" = "--dist" ]; then
  # a disk image with the app and a shortcut to Applications, so installing is one drag
  mkdir -p build/dmg
  cp -R "$APP" build/dmg/
  ln -s /Applications build/dmg/Applications
  hdiutil create -volname Slate -srcfolder build/dmg -ov -format UDZO build/Slate.dmg >/dev/null
  rm -rf build/dmg
  echo "Done: build/Slate.dmg"
  exit 0
fi

echo "Installing to /Applications..."
osascript -e 'tell application id "local.slate.app" to quit' >/dev/null 2>&1 || true
sleep 1
rm -rf /Applications/Slate.app
cp -R "$APP" /Applications/
xattr -dr com.apple.quarantine /Applications/Slate.app 2>/dev/null || true
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f /Applications/Slate.app >/dev/null 2>&1 || true
echo "Done."
open /Applications/Slate.app
