#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
runtime=uewasm/runtime
cc=${CC:-cc}
"$cc" -std=gnu11 -O2 -I"$runtime" tests/resource-layout.c "$runtime/gpu_null.c" -o "$work/layout"
"$work/layout"
"$cc" -std=gnu11 -O2 -I"$runtime" tests/shader-translation.c "$runtime/dxbc_wgsl.c" "$runtime/d3d9_wgsl.c" -lm -o "$work/shaders"
"$work/shaders"
for script in "$runtime"/web/*.js; do node --check "$script"; done
bash -n ./webport
node tests/draw.cjs
