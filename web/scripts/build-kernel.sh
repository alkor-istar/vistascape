#!/usr/bin/env bash
# Build the Rust/WASM kernel and emit the wasm-bindgen glue into src/kernel/pkg.
#
#   bash scripts/build-kernel.sh          release: cargo build --release + wasm-opt -O3
#   bash scripts/build-kernel.sh --dev    debug:   cargo build (fast, no wasm-opt)
#
# Requires: rustc/cargo with the wasm32-unknown-unknown target, wasm-bindgen-cli
# matching the crate's wasm-bindgen version, and binaryen (wasm-opt) for release.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

DEV=0
for arg in "$@"; do
  case "$arg" in
    --dev) DEV=1 ;;
    -h | --help)
      sed -n '2,9p' "$0"
      exit 0
      ;;
    *)
      echo "unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

CRATE_DIR="kernel"
OUT_DIR="src/kernel/pkg"
TARGET_DIR="$CRATE_DIR/target/wasm32-unknown-unknown"
LIB_NAME="vistascape_kernel"

if [ "$DEV" = 1 ]; then
  PROFILE_DIR="debug"
  CARGO_ARGS=(build --manifest-path "$CRATE_DIR/Cargo.toml" --target wasm32-unknown-unknown)
else
  PROFILE_DIR="release"
  CARGO_ARGS=(build --release --manifest-path "$CRATE_DIR/Cargo.toml" --target wasm32-unknown-unknown)
fi

echo "==> cargo ${CARGO_ARGS[*]}"
cargo "${CARGO_ARGS[@]}"

WASM="$TARGET_DIR/$PROFILE_DIR/$LIB_NAME.wasm"
if [ ! -f "$WASM" ]; then
  echo "error: expected $WASM after cargo build" >&2
  exit 1
fi

echo "==> wasm-bindgen --target web -> $OUT_DIR"
rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"
wasm-bindgen --target web --out-dir "$OUT_DIR" --out-name "$LIB_NAME" "$WASM"

if [ "$DEV" = 0 ]; then
  if command -v wasm-opt >/dev/null 2>&1; then
    echo "==> wasm-opt -O3"
    wasm-opt -O3 "$OUT_DIR/${LIB_NAME}_bg.wasm" -o "$OUT_DIR/${LIB_NAME}_bg.wasm"
  else
    echo "warning: wasm-opt not found; shipping an unoptimised release module" >&2
  fi
fi

BYTES=$(wc -c <"$OUT_DIR/${LIB_NAME}_bg.wasm")
echo "==> done: $OUT_DIR/${LIB_NAME}_bg.wasm ($BYTES bytes)"
