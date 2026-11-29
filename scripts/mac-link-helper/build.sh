#!/bin/sh
# Builds and installs "Ticket Links.app", which makes ticketboard:// links open in the Ticket board Chrome app.
# Run: sh scripts/mac-link-helper/build.sh
set -e
here=$(cd "$(dirname "$0")" && pwd)
board_app=$(ls -d "$HOME/Applications/Chrome Apps.localized/Ticket board.app" "$HOME/Applications/Chrome Apps/Ticket board.app" 2>/dev/null | head -1)
[ -n "$board_app" ] || { echo "Install the Ticket board app from Chrome first."; exit 1; }
app_id=$(/usr/libexec/PlistBuddy -c "Print :CrAppModeShortcutID" "$board_app/Contents/Info.plist")
# The app's own address, e.g. https://my-board.firebaseapp.com
origin=$(/usr/libexec/PlistBuddy -c "Print :CrAppModeShortcutURL" "$board_app/Contents/Info.plist" | sed -E 's#^(https?://[^/]+).*#\1#')
chrome="$HOME/Library/Application Support/Google/Chrome"
profile=""
for p in "$chrome"/Default "$chrome"/Profile*; do
  [ -d "$p/Web Applications/Manifest Resources/$app_id" ] && profile=$(basename "$p") && break
done
[ -n "$profile" ] || { echo "Couldn't find which Chrome profile has the app."; exit 1; }

out="$HOME/Applications/Ticket Links.app"
rm -rf "$out"
osacompile -o "$out" "$here/open-ticket.applescript"
sed -e "s#__PROFILE__#$profile#" -e "s#__APPID__#$app_id#" -e "s#__ORIGIN__#$origin#g" "$here/open-ticket.sh.in" > "$out/Contents/Resources/open-ticket.sh"
chmod +x "$out/Contents/Resources/open-ticket.sh"
cp "$board_app/Contents/Resources/app.icns" "$out/Contents/Resources/applet.icns" 2>/dev/null || true
plist="$out/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier com.ticketboard.links" "$plist" 2>/dev/null || /usr/libexec/PlistBuddy -c "Add :CFBundleIdentifier string com.ticketboard.links" "$plist"
/usr/libexec/PlistBuddy -c "Add :LSUIElement bool true" "$plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleURLTypes array" \
  -c "Add :CFBundleURLTypes:0 dict" \
  -c "Add :CFBundleURLTypes:0:CFBundleURLName string Ticket board link" \
  -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes array" \
  -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string ticketboard" "$plist"
codesign --force --deep -s - "$out" 2>/dev/null || true
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$out"
echo "Installed $out (profile: $profile, app: $origin). ticketboard:// links now open in Ticket board."
