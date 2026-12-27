#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WEB="$ROOT/web"
BUILD_DIR="$ROOT/build/tizen"
OUT_WGT="$ROOT/build/msflix-tizen.wgt"

echo "[tizen] building web assets..."
cd "$WEB"
npx vite build --config vite.config.tizen.ts

echo "[tizen] assembling package..."
rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR"
cp -r "$WEB/dist-tizen/." "$BUILD_DIR/"
cp "$ROOT/tizen/config.xml" "$BUILD_DIR/config.xml"
cp "$WEB/public/android-chrome-512x512.png" "$BUILD_DIR/icon.png"
# Tizen handles caching itself; drop the PWA service worker from the package.
rm -f "$BUILD_DIR/sw.js" "$BUILD_DIR/site.webmanifest"

echo "[tizen] packaging .wgt..."
rm -f "$OUT_WGT"
cd "$BUILD_DIR"
zip -r "$OUT_WGT" . -x "*.map"

echo "[tizen] done: $OUT_WGT"
ls -lh "$OUT_WGT"
