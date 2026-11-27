#!/usr/bin/env bash
# Make videos with AC3 / EAC3 / DTS / TrueHD audio playable in the browser.
# Converts only those audio tracks to AAC; video, subtitles, other audio and
# attachments are copied untouched (fast, no quality loss for video).
#
#   ./fix-audio.sh movie.mkv [more.mkv ...]     ->  movie.aac.mkv next to each file
#   ./fix-audio.sh /path/to/folder               ->  every .mkv/.mp4 in that folder
set -euo pipefail
files=()
for a in "$@"; do
  if [ -d "$a" ]; then while IFS= read -r -d '' f; do files+=("$f"); done < <(find "$a" -maxdepth 1 -type f \( -iname '*.mkv' -o -iname '*.mp4' \) ! -name '*.aac.*' -print0 | sort -z)
  else files+=("$a"); fi
done
[ ${#files[@]} -eq 0 ] && { echo "Usage: $0 FILE|FOLDER ..."; exit 1; }

for f in "${files[@]}"; do
  codecs=$(ffprobe -v error -select_streams a -show_entries stream=codec_name -of csv=p=0 "$f" | tr '\n' ' ')
  if ! grep -qE 'ac3|eac3|dts|truehd|mlp' <<<"$codecs"; then echo "skip (audio already OK: $codecs): $f"; continue; fi
  out="${f%.*}.aac.mkv"
  [ -e "$out" ] && { echo "exists, skipping: $out"; continue; }
  # per-track codec: re-encode only the unsupported ones
  args=(); i=0
  for c in $codecs; do
    if grep -qE '^(ac3|eac3|dts|truehd|mlp)$' <<<"$c"; then args+=(-c:a:$i aac -b:a:$i 256k); fi
    i=$((i+1))
  done
  echo "converting ($codecs): $f"
  ffmpeg -v error -stats -i "$f" -map 0 -c copy "${args[@]}" "$out"
done
