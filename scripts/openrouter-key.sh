#!/usr/bin/env bash
# Prints the OpenRouter API key for Claude Code's apiKeyHelper, so the key stays
# in conductor's .env and is never copied into an agent's settings file.
# Reads OPENROUTER_API_KEY from $OPENROUTER_ENV_FILE (default: conductor's .env).
set -euo pipefail

env_file="${OPENROUTER_ENV_FILE:-$(cd "$(dirname "$0")/.." && pwd)/.env}"
if [ ! -r "$env_file" ]; then
  echo "openrouter-key: cannot read $env_file" >&2
  exit 1
fi

key="$(sed -n 's/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}OPENROUTER_API_KEY=//p' "$env_file" | tail -1)"
key="${key%$'\r'}"
key="${key#\"}"; key="${key%\"}"
key="${key#\'}"; key="${key%\'}"
if [ -z "$key" ]; then
  echo "openrouter-key: OPENROUTER_API_KEY is not set in $env_file" >&2
  exit 1
fi
printf '%s\n' "$key"
