#!/bin/sh
# 開発中の版を試す・普段の VSCode をストア版に戻す（JP 系の拡張で同じ中身を使う）
# 手元の VSIX は普段の VSCode に入れない。入れると、その版に固定されてストアからの自動更新が止まる
set -e
root=$(cd "$(dirname "$0")/.." && pwd)
code=$(command -v code || echo '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code')

# 設定も拡張も普段と別の VSCode で、開発中の版を開く
open_dev() {
  "$code" --user-data-dir "$root/node_modules/.try/data" --extensions-dir "$root/node_modules/.try/extensions" \
    --extensionDevelopmentPath="$root" --new-window "$@"
}

case "$1" in
  try) open_dev "${2:-$root}" ;; # フォルダを省くと、このリポジトリを開く
  try-empty) shift; open_dev "$@" ;; # フォルダを省くと、フォルダの無いウィンドウを開く
  store) # 上書きでは固定が外れないので、一度外してから入れる
    id=$(cd "$root" && node -p 'const p = require("./package.json"); `${p.publisher}.${p.name}`')
    if "$code" --list-extensions | grep -qix "$id"; then "$code" --uninstall-extension "$id"; fi
    "$code" --install-extension "$id"
    echo "✅ $id のストア版を入れました。Developer: Reload Window で有効になります。"
    ;;
  *) echo "使い方: code.sh try [フォルダ] | try-empty [フォルダ] | store" >&2; exit 1 ;;
esac
