#!/bin/bash
# Installs the Mac's "Fetch from dua.anik" watcher from this folder (owner, 9 Dec 2026). Run once:  bash install.sh
# To remove:  launchctl unload -w ~/Library/LaunchAgents/in.motionci.trial-enquiry-watch.plist
set -e
SRC="$(cd "$(dirname "$0")" && pwd)"
DIR="$HOME/.config/ci-plant/trial-enquiry-watch"
PLIST="$HOME/Library/LaunchAgents/in.motionci.trial-enquiry-watch.plist"
mkdir -p "$DIR/.claude/hooks" "$HOME/Library/LaunchAgents"
cp "$SRC/watch.sh" "$SRC/run-prompt.txt" "$DIR/"
cp "$SRC/../enquiry-robot-guard.py" "$DIR/.claude/hooks/enquiry-robot-guard.py"
chmod 700 "$DIR/watch.sh" "$DIR/.claude/hooks/enquiry-robot-guard.py"
cat > "$DIR/.claude/settings.json" <<JS
{"hooks": {"PreToolUse": [{"matcher": "*", "hooks": [{"type": "command",
  "command": "/usr/bin/python3 -I \"$DIR/.claude/hooks/enquiry-robot-guard.py\"", "timeout": 10}]}]}}
JS
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>in.motionci.trial-enquiry-watch</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$DIR/watch.sh</string></array>
  <key>StartInterval</key><integer>60</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardErrorPath</key><string>$DIR/launchd.err</string>
</dict>
</plist>
PL
launchctl unload "$PLIST" 2>/dev/null || true
launchctl load -w "$PLIST"
echo "Installed: this Mac answers \"Fetch from dua.anik\" within a minute."
