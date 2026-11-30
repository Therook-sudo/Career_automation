#!/usr/bin/env bash
# =========================================================================
# Zero-downtime-ish deploy with automatic rollback. Run on the VPS from the
# repository root after `git reset --hard origin/main`:
#
#   bash deploy/deploy.sh <previous_commit_sha>
#
# 1. Builds new images while the current containers keep serving.
# 2. `docker compose up -d` recreates only services whose image or config
#    changed (a bot-only change restarts the bot for a few seconds; n8n and
#    the dashboard stay up). There is no `docker compose down`.
# 3. Waits for the bot's /health check. If it never turns healthy, resets the
#    checkout to the previous commit, rebuilds, restarts, and exits non-zero
#    so the GitHub Actions run is marked failed.
# 4. Sends the result to your Telegram chat and lists any new SQL migrations
#    you still need to run in Supabase.
# =========================================================================
set -euo pipefail

cd "$(dirname "$0")/.."

PREV_SHA="${1:-}"
NEW_SHA="$(git rev-parse --short HEAD)"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-150}"
BOT_CONTAINER="pipeline_bot"

log() { echo "[deploy] $*"; }

env_value() {
  # Reads KEY=value from .env without sourcing it (values may contain spaces).
  grep -E "^$1=" .env 2>/dev/null | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' || true
}

notify() {
  local token chat
  token="$(env_value TELEGRAM_BOT_TOKEN)"
  chat="$(env_value TELEGRAM_ALLOWED_USER_ID)"
  if [ -n "$token" ] && [ -n "$chat" ]; then
    curl -fsS -m 10 "https://api.telegram.org/bot${token}/sendMessage" \
      --data-urlencode "chat_id=${chat}" \
      --data-urlencode "text=$1" >/dev/null || log "Telegram notification failed (ignored)."
  fi
}

wait_for_bot() {
  # With a healthcheck (this release): wait for "healthy".
  # Without one (an older release after rollback): accept a container that
  # has stayed "running" across 6 consecutive checks (~30s) without restarting.
  local deadline=$((SECONDS + HEALTH_TIMEOUT)) status steady=0 last_restarts=""
  while [ "$SECONDS" -lt "$deadline" ]; do
    status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}no-healthcheck:{{.State.Status}}:{{.RestartCount}}{{end}}' "$BOT_CONTAINER" 2>/dev/null || echo missing)"
    case "$status" in
      healthy)
        return 0
        ;;
      no-healthcheck:running:*)
        if [ "${status##*:}" = "${last_restarts:-${status##*:}}" ]; then
          steady=$((steady + 1))
        else
          steady=0
        fi
        last_restarts="${status##*:}"
        [ "$steady" -ge 6 ] && return 0
        ;;
      *)
        steady=0
        ;;
    esac
    log "Bot status: ${status} (waiting...)"
    sleep 5
  done
  return 1
}

pending_migrations() {
  if [ -n "$PREV_SHA" ] && git cat-file -e "${PREV_SHA}^{commit}" 2>/dev/null; then
    git diff --name-only --diff-filter=A "$PREV_SHA" HEAD -- supabase/migrations || true
  fi
}

# Everything below runs inside main(), so bash has parsed the whole script
# before the rollback path runs `git reset` (which rewrites this file).
main() {
if [ ! -f .env ]; then
  log "ERROR: .env is missing; refusing to deploy."
  exit 1
fi

log "Deploying ${NEW_SHA} (previous: ${PREV_SHA:-none})"

log "Building images (current containers keep running)..."
docker compose build

log "Recreating changed containers..."
docker compose up -d --remove-orphans

if wait_for_bot; then
  log "Bot is healthy."
  docker compose ps
  docker image prune -f >/dev/null || true

  migrations="$(pending_migrations)"
  message="✅ Deployed ${NEW_SHA}. Bot is healthy."
  if [ -n "$migrations" ]; then
    log "New migrations to run in the Supabase SQL Editor:"
    echo "$migrations"
    message="${message}

⚠️ New SQL migrations to run in Supabase:
${migrations}"
  fi
  notify "$message"
  exit 0
fi

log "Bot did not become healthy within ${HEALTH_TIMEOUT}s. Recent logs:"
docker compose logs --tail=80 telegram_bot || true

if [ -z "$PREV_SHA" ] || ! git cat-file -e "${PREV_SHA}^{commit}" 2>/dev/null; then
  notify "❌ Deploy ${NEW_SHA} failed health checks and there is no previous commit to roll back to. Check the server."
  exit 1
fi

log "Rolling back to ${PREV_SHA}..."
git reset --hard "$PREV_SHA"
docker compose build
docker compose up -d --remove-orphans

if wait_for_bot; then
  notify "❌ Deploy ${NEW_SHA} failed health checks. Rolled back to ${PREV_SHA:0:7}; the bot is healthy again."
else
  notify "🚨 Deploy ${NEW_SHA} failed AND the rollback to ${PREV_SHA:0:7} is not healthy either. The bot is down; check the server."
fi
exit 1
}

main "$@"
