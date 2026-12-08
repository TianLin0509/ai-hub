#!/bin/sh
# AI Hub lifecycle hook relay for macOS / POSIX (counterpart of session-hub-hook.ps1).
#
# Claude Code / Codex run this for every configured hook event and write the
# event JSON to stdin. The script forwards the raw bytes to the local Hub
# (POST /api/hook-raw/<event>); the Hub extracts the fields itself
# (core/hook-payload.js). Only /bin/sh and /usr/bin/curl are needed, both
# present on every Mac, so no Python or Node is required.
#
# Sessions not started by the Hub have no CLAUDE_HUB_SESSION_ID and exit
# immediately, so the user's own Claude Code / Codex sessions are unaffected.
event="${1:-stop}"
[ -n "$CLAUDE_HUB_SESSION_ID" ] || exit 0

# JSON 字符串转义（反斜杠、双引号）。member-guard 组装请求体时用；值都来自单行 sed 提取、
# 不含换行，这里只需处理反斜杠与双引号。
escape() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }
# ask-gate (same as session-hub-hook.py): a synchronous PreToolUse registered only for the
# question tool (core/auto-dispatch-rules.js). Sessions the Hub dispatches automatically carry
# AI_HUB_NO_CHOICE=1; their question tool call is refused with exit code 2 and the reason on
# stderr. Everything else, including unreadable input, is allowed (exit 0) and nothing is posted.
if [ "$event" = "ask-gate" ]; then
  [ "$AI_HUB_NO_CHOICE" = "1" ] || exit 0
  tool=$(sed -n 's/.*"tool_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
  tools=$(printf '%s' "${AI_HUB_NO_CHOICE_TOOLS:-AskUserQuestion}" | tr -d ' ')
  case ",$tools," in *",$tool,"*) [ -n "$tool" ] || exit 0 ;; *) exit 0 ;; esac
  printf '%s' "${AI_HUB_NO_CHOICE_REASON:-This session is dispatched automatically and nobody can answer questions: continue with the most reasonable assumptions and state them in the answer.}" >&2
  exit 2
fi
# member-guard（同 session-hub-hook.py）：只登记给写类/命令类工具的同步 PreToolUse。
# 把 tool_name、cwd 与关键 tool_input 字段 POST 到 /api/member-guard；Hub 返回
# {"decision":"deny","reason":"…"} 时把原因写到 stderr 并 exit 2 拒绝这次调用；
# 放行、Hub 不可达、或这里出任何错，一律 exit 0（误放代价远小于误拦）。
if [ "$event" = "member-guard" ]; then
  [ -n "$CLAUDE_HUB_SESSION_ID" ] || exit 0
  payload=$(cat)
  tool_name=$(printf '%s' "$payload" | sed -n 's/.*"tool_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 | cut -c1-80)
  cwd=$(printf '%s' "$payload" | sed -n 's/.*"cwd"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 | cut -c1-1000)
  command=$(printf '%s' "$payload" | sed -n 's/.*"command"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 | cut -c1-8000)
  file_path=$(printf '%s' "$payload" | sed -n 's/.*"file_path"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 | cut -c1-8000)
  notebook_path=$(printf '%s' "$payload" | sed -n 's/.*"notebook_path"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 | cut -c1-8000)
  path=$(printf '%s' "$payload" | sed -n 's/.*"path"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 | cut -c1-8000)
  tool_input=""
  [ -n "$command" ] && tool_input="$tool_input,\"command\":\"$(escape "$command")\""
  [ -n "$file_path" ] && tool_input="$tool_input,\"file_path\":\"$(escape "$file_path")\""
  [ -n "$notebook_path" ] && tool_input="$tool_input,\"notebook_path\":\"$(escape "$notebook_path")\""
  [ -n "$path" ] && tool_input="$tool_input,\"path\":\"$(escape "$path")\""
  body="{\"sessionId\":\"$(escape "$CLAUDE_HUB_SESSION_ID")\",\"token\":\"$(escape "$CLAUDE_HUB_TOKEN")\",\"toolName\":\"$(escape "$tool_name")\",\"cwd\":\"$(escape "$cwd")\""
  if [ -n "$tool_input" ]; then body="$body,\"toolInput\":{${tool_input#,}}"; fi
  body="$body}"
  port="${CLAUDE_HUB_PORT:-3456}"
  response=$(/usr/bin/curl -s --noproxy '*' --connect-timeout 3 --max-time 15 -X POST \
    -H 'Content-Type: application/json' \
    --data-binary "$body" "http://127.0.0.1:$port/api/member-guard" 2>/dev/null)
  if printf '%s' "$response" | grep -q '"decision"[[:space:]]*:[[:space:]]*"deny"'; then
    reason=$(printf '%s' "$response" | sed -n 's/.*"reason"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
    [ -n "$reason" ] || reason='已拦截，已报告负责人'
    printf '%s' "$reason" >&2
    exit 2
  fi
  exit 0
fi
[ "$event" = "tool-use" ] && exit 0
port="${CLAUDE_HUB_PORT:-3456}"
set --
if [ -n "$CLAUDE_HUB_CODEX_ACCOUNT_ATTEMPT" ]; then
  set -- -H "X-Hub-Codex-Account-Attempt: $CLAUDE_HUB_CODEX_ACCOUNT_ATTEMPT"
fi
/usr/bin/curl -s -o /dev/null --noproxy '*' --connect-timeout 3 --max-time 3 -X POST \
  -H 'Content-Type: application/json; charset=utf-8' \
  -H "X-Hub-Session: $CLAUDE_HUB_SESSION_ID" \
  -H "X-Hub-Token: $CLAUDE_HUB_TOKEN" \
  "$@" --data-binary @- "http://127.0.0.1:$port/api/hook-raw/$event" 2>/dev/null
# The Hub not running is not an error for the CLI.
exit 0
