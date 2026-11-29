#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")"
export NO_DNA=1
export PATH="$HOME/.elan/bin:$PATH"
lake build
(cd .lake/packages/lean-svm && lake build lean-svm)
mkdir -p build
lake env .lake/packages/lean-svm/.lake/build/bin/lean-svm build \
  TwoKeyCleanRoom TwoKeyCleanRoom.entrypoint --sbpf v0 -o build/two_key_clean_room_candidate.so
node check-sbpf.mjs build/two_key_clean_room_candidate.so
lake env lean build/two_key_clean_room_candidate.so.Opcodes.lean
