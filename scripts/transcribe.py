"""Turn one recording into text with a local Whisper model. Called by src/proxy/transcribe.ts.

Usage: transcribe.py <audio file> <model folder> <words file, may be missing>
Prints {"text": "..."}.
"""
import json
import os
import sys

import mlx_whisper

audio, model, words_file = sys.argv[1:4]
words = None
if os.path.exists(words_file):
    with open(words_file, encoding="utf-8") as f:
        words = " ".join(f.read().split()) or None
result = mlx_whisper.transcribe(audio, path_or_hf_repo=model, language="en", initial_prompt=words)
print(json.dumps({"text": result["text"]}))
