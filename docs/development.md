# 開発メモ

---

## 目次

- [開発](#開発)
- [手元で試す・ストア版に戻す](#手元で試すストア版に戻す)
- [公開（Marketplace）](#公開marketplace)
- [設計メモ](#設計メモ)
  - [ライティング](#ライティング)
  - [自動リロード](#自動リロード)
  - [見た目の記憶](#見た目の記憶)
  - [STL の色の読み方](#stl-の色の読み方)
  - [3MF の読み方](#3mf-の読み方)
  - [KiCad 基板の読み方](#kicad-基板の読み方)
  - [STEP / IGES の読み方](#step--iges-の読み方)
  - [webview への STL の渡し方](#webview-への-stl-の渡し方)
  - [裏のタブと GPU コンテキスト](#裏のタブと-gpu-コンテキスト)
  - [拡張ホストの再起動からの復旧](#拡張ホストの再起動からの復旧)
  - [指示モードの通り道](#指示モードの通り道)
  - [指示モードの宛先の決め方](#指示モードの宛先の決め方)
  - [指示モードの座標の軸](#指示モードの座標の軸)
  - [断面の切り口](#断面の切り口)
  - [指示モードの印の持ち方](#指示モードの印の持ち方)
  - [ログ（出力パネル「JP STL Viewer」）](#ログ出力パネルjp-stl-viewer)
  - [描けているのに画面に出ない（背景だけに見える）](#描けているのに画面に出ない背景だけに見える)

---

## 開発

```bash
npm install
npm run compile     # 型チェック（拡張・webview）→ webview を esbuild で束ねる
npm run watch       # webview の監視ビルド
```

VSCode でこのフォルダを開いて F5（拡張機能開発ホスト）で動作確認。

## 手元で試す・ストア版に戻す

```bash
npm run try             # 開発中の版を、普段と別の VSCode で開く（-- <フォルダ> で開く場所を指定）
npm run install-store   # 普段の VSCode をストア版に入れ直す
```

VSCode から実行する場合は ⌘⇧P →「Tasks: Run Task」→「npm: try」か「npm: install-store」。
`install-store` のあとは、ウィンドウをリロード（⌘⇧P →「Developer: Reload Window」）すると反映される。

普段の VSCode に手元の VSIX や、版を指定した導入（`@1.2.3` など）は使わない。その版に固定され、ストアからの自動更新が止まる。ストア版を上書きしても直らないので、`npm run install-store` で入れ直す。

## 公開（Marketplace）

公開・更新の手順とトークンの扱いは [publish.md](publish.md) を参照。

## 設計メモ

### ライティング

キーライトはポイント光源で、光度はモデル中心での照度がスライダーの値になるよう距離² を掛けて決める。既定はキー 1.6・補助 1.0・環境 0.3・カメラ 0.3。
カメラの光はカメラの子に付けた影なしの点光源で、注視点での照度がスライダーの値になるよう、視点が動くたびにカメラから注視点までの距離² を掛け直す（見ている側の暗がりを少し持ち上げる）。
床下の補助光は影を落とさず、底面・裏側に届く。床は上向きの片面で、床下に回り込むと床は消えて底が見える。全体の露出は `src/webview/main.ts` の `toneMappingExposure`、ライトの既定値は `src/webview/looks.ts` の `DEFAULT_LOOK` で変える。

### 自動リロード

ファイルの更新を監視し、書き込み完了（バイナリ STL はヘッダの三角形数とファイル長の一致、ASCII STL は `endsolid`、3MF は ZIP の中央ディレクトリ終端がファイル末尾にそろうこと）を待ってから読み直す。

### 見た目の記憶

材質・色・「STL の色を使う」・STL の色の置き換えは STL のパスごとに globalState に覚える（最近の 500 件）。初めて開く STL は直前に使った見た目で始まる（STL の色の置き換えは引き継がない）。背景とライトは全ファイル共通。

### STL の色の読み方

Three.js の STLLoader と同じ解釈で読む。

- 80 バイトのヘッダのどこかに `COLOR=` ＋ R・G・B・A の 4 バイト → ファイル全体の既定色。**これが無いと色なしとして扱う**
- 三角形ごとの予備 2 バイト（リトルエンディアン）: 最上位ビットが 0 なら固有色で、`r | g<<5 | b<<10`（各 5 ビット）。最上位ビットが 1 ならヘッダの既定色

### 3MF の読み方

`src/webview/threemf.ts` の自前パーサで読む。Three.js の 3MFLoader は、`p:path` で別の .model を指す部品をオブジェクト番号だけで引くため番号が重なると崩れ、Bambu Studio のフィラメント色も取れないので使わない。

- ZIP は Three.js 同梱の fflate で展開する（`.model` / `.rels` / `.config` だけ。サムネイルや G-code は展開しない）
- .model は数 MB になるので DOM に組み立てず、正規表現で走査する。属性値の中の `>` や CDATA は扱えない
- build の item から components をたどって変換を掛け合わせ、全オブジェクトを 1 つの形にまとめる。鏡映の変換では三角形の頂点の順を入れ替えて表を保つ。展開後の三角形は 2,000 万を上限にする
- 色は Bambu の `Metadata/model_settings.config` のフィラメント番号を `Metadata/project_settings.config` の `filament_colour` で引いたものを優先し、無ければ `basematerials` / `colorgroup`。`<part>` は components と同じ順に並ぶ前提で対応付ける（`<part>` の id は component の objectid と別物）
- 色の一覧は STL と同じく三角形ごとの番号で持ち、色パネル（色ごとの置き換え）は STL と共通

### KiCad 基板の読み方

`.kicad_pcb` は自前で解釈せず、kicad-cli（KiCad 8 以降）で GLB に書き出して読む。

- 書き出し: `kicad-cli pcb export glb -f --no-dnp --include-tracks --include-pads --include-zones --include-silkscreen --include-soldermask -o <一時ファイル> <pcb>`。全部入りで 10 秒ほどかかり、14MB・32 万三角形ほどになることがある。`fs.mkdtemp` の一時フォルダに書き出して読み、フォルダごと消す。新しい保存が来たら書き出し中のものを中断する。KiCad 8 の `pcb export glb` には `--include-pads` / `--include-silkscreen` / `--include-soldermask` が無いので、KiCad 9 以降のときだけこの 3 つを付ける（8 ではパターンとベタだけで、パッド・シルク・レジストは入らない）。`--no-dnp` は KiCad 8 からあり、「実装しない（DNP）」の部品の 3D モデルを出さない（穴だけのつもりでピンヘッダーのフットプリントを借りた所などに、ピンが立って見えないように）
- 保存の完了は判定せず（`isCompleteFile` は使わない）、書き出しに失敗したら 1 回だけ間を置いて書き出し直す
- キャッシュ（`src/glbCache.ts`）: 書き出した GLB を `globalStorageUri/glb/<sha1>.glb` に残す。鍵は書式の版（`FORMAT`）・基板のパス・更新日時・大きさ・kicad-cli のパスと版。使った順に 20 件まで。`kicad.ts` の書き出しの指定を変えたら `FORMAT` を上げる。部品の 3D モデルだけの差し替えには気づかない
- 進み具合: kicad-cli は途中経過を出さない（測った限り、v2 基板で約 23 秒のうち起動と板で約 6 秒、残りは銅の形作り）。基板ごとの前回の書き出し時間を globalState（`jpstlviewer.exportMs`）に覚えて `status` に `expectedMs` として添え、webview が経過秒数と見込みのバーを出す
- kicad-cli の探し方: 設定 `jpstlviewer.kicadCliPath` → PATH → macOS の `/Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli` → Windows の `C:\Program Files\KiCad\*\bin\kicad-cli.exe`。無ければ案内とダウンロードボタン、`kicad-cli version` が 8 未満なら更新の案内を出す
- GLB は `src/webview/glb.ts` の自前の同期パーサで読む。GLTFLoader は非同期で、今の同期の読み込みと再読込の順序制御を崩すので使わない
- GLB は単位がメートル・Y 上向き。読むときに mm（×1000）・Z 上向き（`(x, y, z) → (x, -z, y)`）へ直す
- ノードの TRS / `matrix` を親から掛け合わせ、三角形のプリミティブをすべて 1 つの非インデックスのメッシュにまとめる。材質の `baseColorFactor`（リニア）を sRGB の `#rrggbb` に直し、三角形ごとの色番号にする（3MF と同じ色の流れなので、色の置き換え・計測・材質プリセットはそのまま使える）
- レジスト（`alphaMode` が `BLEND` の材質。alpha は 0.83 ほど）だけは本体に入れず、`GlbMesh.overlay` として別に集め、半透明（`transparent`・`depthWrite: false`・影なし）のメッシュを本体の子として重ねる。不透明にすると下の銅の配線が全部隠れるため。色の一覧は本体と共有する。不透明度はファイルの alpha ではなく `Look.maskOpacity`（既定 0.6、ライトのパネルの「レジストの濃さ」、全ファイル共通。重ねる層があるときだけ表示。「既定に戻す」では戻さない）を使う。表の銅とレジストは 15 µm しか違わず深度の分解能（12 µm 前後）で銅が勝つため、`polygonOffset`（factor -1・units -4）でカメラ側へ寄せている。計測は `intersectObject(model, false)` で本体だけに当たる
- 層の判定: GLB には KiCad の層名が入らないので、`glb.ts` が三角形ごとに層を推定して `GlbMesh.layers`（`list` は表示する層、`face` / `overlayFace` は三角形ごとの層の番号）に入れる。部品はノード名、ほかは材質と高さで推定する。銅は高さの固まりで分け、内層（KiCad 9 以降）まで別の層にする
- 層の表示・非表示はインデックスの張り替えで行う（`main.ts` の `applyLayerVisibility`）。ジオメトリは作り直さず、見せる三角形の頂点番号だけの `Uint32Array` を本体と overlay に `setIndex` し、何も隠さないときは `setIndex(null)`。`toCreasedNormals` は三角形の順を保つので `face` の番号をそのまま使える。計測はインデックスに従うので見えている層にだけ当たる（`measure.ts` は変えていない）。隠した層は `Look.hiddenLayers`（層の key の一覧）でファイルごとに保存し、再読込で層の並びが変わっても key で引くので保たれる。STL / 3MF では「層」ボタンを出さず、インデックスも張らない
- `.kicad_pcb` 用のカスタムエディタ `jpstlviewer.pcbPreview` は priority `option`。ダブルクリックはテキストのままで、右クリックの「JP STL Viewer: STL / 3MF / glTF / STEP / IGES / KiCad 基板をプレビューで開く」か「Open With…」→「JP STL Viewer（KiCad 基板）」で開く

### STEP / IGES の読み方

STEP / IGES は自前で解釈せず、occt-import-js 0.0.23（OpenCASCADE の WebAssembly 版。`package.json` で版を固定）で三角形に分けて、STL / 3MF と同じ `ParsedModel` に写す。色・層・計測・再読込は今の流れのまま動く。

- 対象: `.step` `.stp` `.iges` `.igs`。判別は拡張子（`extension.ts` の `cadKindOf`）で、`init` に `cad: 'step' | 'iges' | null` を載せる。書き込み途中の判定は、STEP は末尾の空白類を飛ばした最後の 4KB に `END-ISO-10303-21;`（`;` の前の空白も可。第 3 版の署名の節が後ろに続くことがあるので窓を広めにとる。`isCompleteStep`）、IGES は末尾の空白類を飛ばした最後の行（改行の無い固定長ファイルは末尾 80 文字）の 73 桁目が `T`（`isCompleteIges`）
- occt を拡張から渡す理由: webview から `fetch` すると CSP に `connect-src ${cspSource}` が要るので、そうしない。拡張が `media/occt/` の js（テキスト）と wasm（バイト列）を `loadOcct` で読み（一度読んだら覚える）、STEP / IGES のときだけ `init` に `occt: { js, wasm }` で載せる。STEP / IGES を開くたびに 7.6MB 級の wasm が webview に渡る。STL などでは載せない
- 専用の Worker: STL / 3MF の `parseWorker` とは別に、STEP / IGES を開いたときだけ `main.ts` が blob から起こす。中身は「occt の js ＋ esbuild で束ねた `cadWorker.ts`（`esbuild.mjs` が `cad-worker-code` として文字列で埋め込む）」。wasm は `occtimportjs({ wasmBinary })` で渡す。occt の js（emscripten の embind）は呼び出しの関数を `new Function` で作るので、STEP / IGES のパネルだけ `buildHtml` が `script-src` に `'unsafe-eval'` を足す（blob の Worker も webview の CSP を引き継ぐため、Worker の中だけ緩めることはできない）。STL・glTF・基板のパネルは `'wasm-unsafe-eval'` までのまま。部品名は、OCCT が二重に UTF-8 にして書いた日本語（「ãã¼ã¹」のような化け方）を `cad.ts` の `fixDoubleUtf8` で戻す。wasm の初期化に時間がかかるので、Worker は再読込をまたいで使い回す。解析中に新しい読み込みが来たら Worker ごと止めて作り直す。起こせないときはメインスレッドでは読まずにエラーを出す
- 写し方（`src/webview/cad.ts`。DOM を使わず、Worker と `Tools/CheckCad/check.mjs` で共有）
  - 添字を展開して非インデックスにし、occt が返す法線を使う（B-rep の面の中は滑らか、稜線では折れる。`creaseAngle` は当てない）
  - 色は B-rep の面の色 → メッシュの色 → 灰色の順で三角形ごとに決め、重複なしの `colors` と `faceColor` にする。色が 1 つも無いファイルは `colors: null`
  - 部品は、子が 1 つの段は下へたどり、子が 2 つ以上ある段の子（glTF の `findParts` と同じきまり）。部品の下のメッシュすべてを、その部品の番号にして `layers` に入れる。部品が 1 つなら `layers: null`。部品が 256 以上の組立図のため、`GlbLayers.face` / `overlayFace` は `Uint8Array | Uint16Array`
  - 三角形が 0 なら「表示できる面がありません」で止める。部品を外部の STEP ファイルで参照する組立図は occt-import-js が読まないので、この表示になる
- 単位と向き: `linearUnit: 'millimeter'` で mm にそろえる。CAD は Z 上向きなので、STL と同じ向きの扱いで X 軸まわりに -90° 回して three の Y 上向きにする
- 細かさ: 設定 `jpstlviewer.cadQuality`（`coarse` / `normal` / `fine`）を `readConfig` で送り、`occtParams` が `bounding_box_ratio` の `linearDeflection`（0.003 / 0.001 / 0.0003）と `angularDeflection`（0.8 / 0.5 / 0.25）にする。`main.ts` は `config` で細かさが変わったら、CAD のときだけ読み直す
- LGPL-2.1 のために別ファイルで同梱している: `esbuild.mjs` が `occt-import-js.js`・`occt-import-js.wasm`・`license.occt-import-js.txt`・`license.occt.txt` を手を加えずに `media/occt/` へコピーする（`.gitignore` 対象で、ビルドのたびに作られる）。`webview.js` には混ぜず、minify もしない。利用者が差し替えられるようにするため。ライセンス文と出典は `ThirdPartyNotices.txt` から `media/occt/` を指す
- `occt-import-js` を上げるとき
  1. `package.json` の版を変えて `npm install`（固定のまま。範囲指定にしない）
  2. `npm run compile` で `media/occt/` のコピーを作り直し、`dist/` の 4 ファイルの名前が変わっていないか確かめる（変わったら `esbuild.mjs` の `occtFiles` を直す）
  3. `node Tools/CheckCad/check.mjs <STEP / IGES のファイル>` を `node_modules/occt-import-js/test/testfiles/` のサンプルなどで流し、三角形数・外接箱（mm）・色の数・部品の数を前の版と見比べる。インチのファイルが mm に直ること、組立図の色と部品が出ることも見る
  4. 返り値の形（`success` / `root` / `meshes` / `brep_faces`）が変わっていれば `cad.ts` の型と `occtToParsed` を直す
  5. `ThirdPartyNotices.txt` の版と「対応するソース」（occt-import-js のタグと、そのタグがサブモジュールとして参照する OCCT のコミット。`https://api.github.com/repos/kovacsv/occt-import-js/contents/occt?ref=<タグ>` の sha で分かる）を更新し、ライセンス文（`license.*.txt`）に変更があれば内容も見直す
  6. VSIX に `media/occt/` の 4 ファイルが入り、`node_modules/` が入らないことを `npx @vscode/vsce ls` で確かめる

### webview への STL の渡し方

拡張側で読んだ STL のバイト列を `postMessage` で webview に渡す。Three.js は esbuild で `media/webview.js` に同梱しており、オフラインで動く。

### 裏のタブと GPU コンテキスト

`retainContextWhenHidden` は使わない。裏のタブも WebGL コンテキストと GPU メモリ（影・MSAA・GTAO・環境マップ）を持ち続けると、webview 全体で共有するコンテキスト数の上限やメモリ不足で、表のタブの 3D だけが消える（ツールは残る）ことがある。
裏に回ると webview は破棄され、戻ると作り直してファイルを読み直す。視点（カメラ・注視点・上方向）と計測の線は `vscode.setState` に覚えておき、作り直したときに戻す。

それでもコンテキストを失ったとき（GPU のリセットなど）は、three の自動復帰を待ち、戻ったら PMREM の環境マップを焼き直して描き直す。3 秒たっても戻らなければ webview が `reinit` を送り、拡張が HTML を入れ直して作り直す（作り直しは 10 秒に 1 回まで）。

### 拡張ホストの再起動からの復旧

拡張ホストだけが再起動すると（拡張の更新・有効化の変更・異常終了）、VSCode は開いていたカスタムエディタを新しい拡張ホストに渡し直さない。画面は残るが `postMessage` はどこにも届かず、裏から戻ると「ファイルを受け取り中…」のまま止まる（0.10.1 まで）。

- `extension.ts` の `reopenOrphans` が、表に出て 1.5 秒たっても `resolveCustomEditor` に来ないタブを閉じて開き直す。裏のタブはウィンドウの復元待ちのことがあるので、表に出るまで触らない
- 同じファイルのタブは全部閉じてから開く。1 枚でも残ると前の拡張ホストの文書が使い回され、`An error occurred while loading view` になる
- 視点・計測・描き込みは、webview が `viewState` で送る控え（`workspaceState`）から引き継ぐ
- 使えなかった方法: `deactivate` からの `postMessage` は画面に届かない。webview からの `command:` リンクは人のクリックでしか動かない（`isTrusted` の確認）

### 指示モードの通り道

Claude とビューアのやり取りは、ワークスペースのファイル（置き場 `jpstlviewer.pointingDir` の `inbox` / `outbox`）で行います。図と約束の全体は [実装計画-指示モード](実装計画-指示モード.md)・[約束](実装計画-指示モード-約束.md) を参照（中身はここに写しません）。

- 拡張が起動時（`onStartupFinished`）から `inbox` を見張る。命令は `inbox/.<id>.taken` への改名で取り、取れたウィンドウだけが実行する（複数ウィンドウの二重実行を避ける）
- 時間切れは `send.mjs` 30 秒 ＞ 拡張 20 秒。拡張が理由つきの `ok: false` を先に返せるようにするため。webview は期限（`deadline`）を過ぎた命令を実行せず捨てる
- 見張りを始めたとき inbox に残っていた命令は、30 秒以内なら実行し、古いものは `ok: false` を書いて消す（最初の 1 回だけ）
- 置き場・`inbox`・`outbox`・`latest`・日時のフォルダの実体がワークスペースの中にあることを、書く前・消す前に確かめる（リンクで外へ出さない）。`outbox` の掃除は拡張が書く名前（id の形 `[A-Za-z0-9_-]{1,64}` ＋ `.json` / `.png`）だけ

### 当たり判定と「Claude に送る」の速さ

- 当たり判定（計測・印・線）は `src/webview/raycast.ts` が `three-mesh-bvh` の索引で調べる。索引はレイが外接球に当たったメッシュだけ、最初に要ったときに作り、頂点か index が替わったら作り直す
- 索引は必ず `indirect: true` で作る。既定だと形の index が並べ替わり、面の番号（`faceIndex`）を使う面の塗りがずれる
- 線を 3D の点に直す処理は 12 ms ごとに画面へ返す。返すのに `setTimeout` を使わない（ブラウザが 1 回 1 秒まで間引くことがあり、待ちだけで十数秒になる）。`MessageChannel` を使う
- 送るたびに段階ごとの時間を出力パネルに書く。「直前の線の処理」の「計算」と「画面に返した待ち」で、遅い原因を見分ける

### 指示モードの宛先の決め方

- provider が、ファイルごとのパネルの台帳（uri・表か・最後に触った時刻・読み込み済みか）を持つ
- 裏のタブへ撮影が来たら `reveal` で前に出す。開いていないファイルは `vscode.openWith` で開く
- 読み込み中の命令は webview が溜め、終わってから届いた順に実行する。書き出した直後でも古い形を撮らないよう、拡張は再読込が終わる（`loaded`）まで待つ
- 同じファイルへの命令は拡張がファイルごとに直列にする

### 指示モードの座標の軸

描き込み・命令・note の座標は、すべてファイルの CAD の軸・mm。変換は `src/webview/axes.ts` の `toCad` / `fromCad`（位置。表示の移動量 `origin` を引く・足す）と `dirToCad` / `dirFromCad`（向き。`origin` なし）に集めてある。STL / 3MF / STEP / 基板 GLB は Z 上のファイルを three の Y 上に回して置き、glTF はもともと Y 上なので、CAD の軸に戻すときの式がどちらも `(x, -z, y)` になる（`kind` は意図を書き分けるために残している）。

### 断面の切り口

切り口は `src/webview/sectionCap.ts` が、平面と三角形の交線を輪郭につないで面にし、`main.ts` の `updateCaps` が `content` の子のメッシュとして置く（当たり判定・計測・面の道具はモデルと同じに扱う）。

- 平面は上側（`at`）と下側（`from`）の最大 2 枚。切り口は平面ごとに作る
- 範囲のスライダーは `input[type=range]` を 2 つ重ねたもの。ポインタに近いつまみの方を、押す前（`pointermove`）に上へ出す
- 前の版を重ねている間は作らない
- 基板（.kicad_pcb）は層ごとでは輪郭が閉じないことがある（板を貫くビアの壁を「穴・ビア」の層に振り分けているため）。`glb.ts` の `findSolids` がノードと層の組で立体の番号（`GlbLayers.solids`）を付け、「穴・ビア」の三角形があるノードは分けずに全体を「穴・ビア」とみなす。立体の層を隠すと切り口も出さない
- 基板の切り口は金属（銅・ビア・パッド）とそれ以外の 2 色。内層の銅は板の立体と重なっているので、金属の材質を `polygonOffset` で手前に寄せる。シルク（厚みのない面で、輪郭が閉じない）とレジスト（約 0.01 mm の半透明の膜）は作らない
- glTF は `gltf.ts` の `collectTriangles` が表示中の三角形を部品ごとに集める（1 つの立体が材質ごとに別のメッシュに分かれても輪郭が閉じるように、メッシュではなく部品でまとめる）。切り口のメッシュも部品ごとに分け、ピンに部品名を付ける
- 輪郭は部品（層）ごとにつなぐ。逆回りの輪は、それを囲むいちばん小さい外周の穴にする
- 平面とぴったり同じ高さの面がちらつかないよう、描く切り取り平面はモデル半径の 1e-5 だけ残す側へずらす。印・計測に渡す平面は、切り口の上の点を残すよう逆へずらす
- AO は `clipGtao` が GTAOPass の `_renderOverride`（three の非公開メソッド）を差し替えて切る。three を上げたら、断面の切り口に見えない部品の陰りが乗っていないかを見る
- 閉じられない輪郭があるときは塗りすぎない側に倒し（外周なら塗らない、空洞なら両端を直線で結んで抜く）、断面の設定欄と「断面」ボタンの説明に警告を出す
- 平面とぴったり同じ高さにもとからある面（段の上面など）も切り口の色になる（割り切り。0.1 mm ずらせば区別できる）
- 計算時間は穴の数のほぼ 2 乗で伸びる（丸穴 1600 個で約 2 秒）。前回 50 ms を超えたモデルでは、スライダーを動かす間は切り口を省き、止まってから作る
- 検査: `node Tools/Pointing/check.mjs` の「切り口」

### 指示モードの印の持ち方

- Claude の印の正本は拡張が `workspaceState` にファイルごとに持つ（上限あり）。webview は命令のたびに `claudeMarks` を受けて描き直すだけ。webview が作り直されても拡張から戻せる
- ユーザーの描き込みは `src/webview/markStore.ts`（DOM と three に依存しない。並び・取り消しの履歴・id と label・検査・間引き）が持ち、`Marks` が使う。ViewState（`marks`・`pointMemo`・`pointOpen`）にも覚えるので、タブの切り替えや再読込で残る
- 面を拾う `src/webview/facepick.ts` は、隣り合う三角形の表から面を塗り広げ、平面・円筒・その他（surface）に当てはめる。限界は冒頭のコメントが正本。主なもの: 接線でつながるフィレットを巻き込むと円筒が surface になる／狭い弧（25〜50°）の円筒は直径が 0.04 mm ほどずれる／抜き勾配のある穴は surface になる
- 検査: `node Tools/Pointing/check.mjs`（描き込みの保存・note の形・座標の変換などを DOM なしで確かめる）

### ログ（出力パネル「JP STL Viewer」）

3D が白くなる・消えるといった、後から再現しにくい不具合を追うために、出力パネルの「JP STL Viewer」にログを書く。行頭の `[ファイル名#番号]` でパネルを見分ける。

- 拡張側：開いた・閉じた・表に出た／裏に回った・ready（世代）・load / reload を送った（バイト数・何回目・世代）・世代が替わって中断／破棄した・reinit
- webview 側（`log` メッセージで拡張に送る）：起動（GPU 名・画素比）・受け取った読み込み・視点の復元・コンテキストの喪失／復帰・エラー
- 描画の確認：10 秒ごと（と表に戻ったとき・フォーカスを得たとき・読み込みのあと）に描き直し、描いた直後の画面の中央と左上の隅の色を `readPixels` で読んで、前回と変わったときだけ書く。白くなったとき、ここが白（255 近く）なら「描いた結果が白い」、白でなければ「描いた結果は正しいのに画面が白い（合成側の問題）」と見分けられる。値はトーンマップ後なので、正常な背景も `#dfe2e7` そのままではない
- 行には理由（定期・表示・フォーカス・読み込み・手動）と前回の描画からの経過時間を付ける。定期のときは前回と変わったときだけ、それ以外は必ず書く
- 表示中に描画ループ（requestAnimationFrame）が 2 秒以上止まっていたら書く。画素比の変化（ディスプレイをまたいだとき）も書く
- 白いときはコマンド「JP STL Viewer: 描画の状態をログに出す」で手動の確認を書かせる。定期の描き直しは設定 `jpstlviewer.periodicRedraw` で切れる（切ると白い状態が残り、原因を調べやすい）

### 描けているのに画面に出ない（背景だけに見える）

2026-11-13 のログでは、モデルが見えないと報告された時間帯でも、描いた直後の `readPixels` にはモデルの色が写っていた（コンテキストの喪失もなし）。描画は済んでいて、canvas が画面に合成されていないと見ている。以前は HTML の地の色が 3D の背景色とほぼ同じで、この状態が「背景だけでモデルが無い」に見えていた。

- 見分け：HTML の地（canvas の後ろ）を赤い縞＋「3D が画面に出ていません（描画は済んでいます）」にした。これが見えたら合成の問題
- 対策：レンダラを `alpha: false`（canvas を不透明にし、透けて地が見える余地をなくす）・`preserveDrawingBuffer: true` にした。表示・読み込み・フォーカス・大きさの変化のあと 2 秒は毎フレーム描く
- 確認ログの色は `R,G,B,A` の 4 つ。A が 255 でなければ透けている
- 直らないときはツールバーの「作り直す」で webview ごと作り直す（タブを開き直すのと同じ。視点と計測は state から戻る）。ボタンからの reinit は 10 秒の間隔制限を受けない
