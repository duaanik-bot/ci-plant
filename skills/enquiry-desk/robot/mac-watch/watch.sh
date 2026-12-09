#!/bin/bash
# The Mac's watcher for "Fetch from dua.anik" (owner, 9 Dec 2026: "This button should fire from my Claude").
# launchd runs this every minute. It asks CI Plant whether a fetch for the trial mailbox is waiting (yes or no, no
# key). No: exit at once. Yes: start ONE Claude run in this folder, as the enquiry desk robot, which works the job
# with the enquiry-desk skill and the Gmail connector of dua.anik@gmail.com. The guard
# (.claude/hooks/enquiry-robot-guard.py) keeps that run to its job; it may never send mail.
export PATH="$HOME/.local/node/bin:$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin"
DIR="$(cd "$(dirname "$0")" && pwd)"
LOG="$DIR/watch.log"
LOCK="$DIR/run.lock"
NOLOGIN="$DIR/not-signed-in"

w=$(curl -s -m 15 "https://motionci.in/api/enquiry-desk/waiting?mailbox=trial") || exit 0
case "$w" in *'"waiting":true'*) ;; *) exit 0 ;; esac
if [ -f "$NOLOGIN" ] && [ -z "$(find "$NOLOGIN" -mmin +30)" ]; then exit 0; fi
if [ -d "$LOCK" ] && [ -z "$(find "$LOCK" -maxdepth 0 -mmin +45)" ]; then exit 0; fi
rm -rf "$LOCK"; mkdir "$LOCK" || exit 0
trap 'rm -rf "$LOCK"' EXIT

if [ -f "$LOG" ] && [ "$(wc -c < "$LOG")" -gt 1000000 ]; then tail -n 2000 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"; fi
echo "$(date '+%F %T') a Fetch from dua.anik is waiting - starting Claude" >> "$LOG"
G=mcp__claude_ai_Gmail__
out=$(cd "$DIR" && claude -p "$(cat "$DIR/run-prompt.txt")" --output-format text \
  --allowedTools Bash Read Glob Grep Write Edit Skill ToolSearch \
    ${G}search_threads ${G}get_thread ${G}get_message ${G}get_draft ${G}list_drafts ${G}list_labels ${G}create_draft 2>&1)
code=$?
printf '%s\n' "$out" | tail -n 40 >> "$LOG"
if printf '%s' "$out" | grep -qiE 'not logged in|please run /login'; then
  [ -f "$NOLOGIN" ] || echo "$(date '+%F %T') Claude is not signed in on this Mac. In Terminal run: claude auth login" >> "$LOG"
  touch "$NOLOGIN"
else
  rm -f "$NOLOGIN"
fi
echo "$(date '+%F %T') run finished ($code)" >> "$LOG"
