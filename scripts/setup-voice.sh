#!/usr/bin/env bash
# Install Whisper for Telegram voice notes. Safe to run again: it skips what is there.
# Needs a Mac with Apple silicon, uv and ffmpeg. Downloads about 2.5 GB in total.
set -euo pipefail

DIR="${VOICE_DIR:-$HOME/.local/share/agentic-collab/voice}"
MODEL_REPO="mlx-community/whisper-large-v3-turbo"
WORDS="$HOME/.config/agentic-collab/voice-words.txt"

[ "$(uname -s)-$(uname -m)" = "Darwin-arm64" ] || { echo "Voice notes need a Mac with Apple silicon." >&2; exit 1; }
for tool in uv ffmpeg; do
  command -v "$tool" >/dev/null || { echo "$tool is missing. Install it: brew install $tool" >&2; exit 1; }
done

mkdir -p "$DIR"
if ! "$DIR/venv/bin/python" -c 'import mlx_whisper' 2>/dev/null; then
  uv venv --quiet --clear --python 3.12 "$DIR/venv"
  uv pip install --quiet --python "$DIR/venv/bin/python" mlx-whisper==0.4.3
fi

if [ ! -d "$DIR/model" ]; then
  # Moved into place only when complete, so a broken download never looks installed.
  "$DIR/venv/bin/python" - "$MODEL_REPO" "$DIR/model.partial" <<'PY'
import sys
from huggingface_hub import snapshot_download
snapshot_download(sys.argv[1], local_dir=sys.argv[2])
PY
  mv "$DIR/model.partial" "$DIR/model"
fi

echo "Voice notes are ready: $DIR"
[ -f "$WORDS" ] || echo "Optional: list names Whisper should expect, such as agents and products, in $WORDS"
