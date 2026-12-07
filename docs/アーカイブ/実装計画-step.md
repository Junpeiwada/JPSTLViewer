# 実装計画-step

## 変更履歴

| 日付 | 変更者 | 変更内容 |
| --- | --- | --- |
| 2026-12-07 | Junpei Wada | 0.7.0 として Marketplace に公開した。 |
| 2026-12-07 | Junpei Wada | 実際の webview で occt が CSP（unsafe-eval）で止まったので、CAD のパネルだけ unsafe-eval を許し、二重 UTF-8 の部品名を戻すようにした。 |
| 2026-12-07 | Junpei Wada | 波 2 でフェーズ4 と P3-3 を終え、レビューの指摘（occt の色が線形 RGB である点など）を直した。VSIX は 3.33MB。 |
| 2026-12-07 | Junpei Wada | 波 1 でフェーズ1〜2 と P3-1・P3-2 を実装し、確認コマンドのサンプルを実物に合わせて差し替えた。 |
| 2026-12-07 | Junpei Wada | 初版作成。STEP / IGES の表示・色と部品・細かさと読み込みの扱い・文書の 4 フェーズに分けた。 |

## 概要

CAD の受け渡し形式の STEP（.step / .stp）と IGES（.iges / .igs）を、occt-import-js（OpenCASCADE の WebAssembly 版）で三角形に分割して表示する。分割した結果を STL / 3MF と同じ `ParsedModel` にして、今の `loadModel` に渡す。そうすることで、計測・色パネル・層パネル（部品の表示切り替え）・再読込が今の仕組みのまま動く。

- **対象**: STEP / IGES のプレビュー（形・ファイルの色・部品ごとの表示切り替え）、曲面の細かさの設定、自動再読込
- **やらないこと**: B-rep のまま扱う計測（円の直径・面どうしの距離など。計測は三角形の頂点で行う）、稜線（エッジ）を線で描くこと、BREP（.brep）形式、PMI（寸法・公差の注記）の表示、`.kicad_pcb` と glTF の流れの変更
- **関連**: [相談資料](../../_temp/consult/step_scope/consult.md)（git 管理外）、[実装計画-glb](../実装計画-glb.md)（別台帳。main.ts を共有するが、glb は 0.6.0 で実装済み）、テスト用のサンプルは `node_modules/occt-import-js/test/testfiles/`（STEP）と `sample/`（IGES。git 管理外）

**図**:

![データの通り道](../images/計画-step-データの通り道.svg)

occt の js と wasm は手を加えずに `media/occt/` に置く。拡張がそれを読んで webview に渡し、webview が STEP / IGES 専用の Worker を blob から起こす。Worker の結果は今の `loadModel` で置く。

### 決めたこと

- 登録: `*.step` `*.stp` `*.iges` `*.igs`（大文字も）を `jpstlviewer.preview` の **default** の selector に足す（STL・glb と同じ扱い）。右クリックの「プレビューで開く」と `jpstlviewer.open` の対象にも足す
- ライブラリ: `occt-import-js` を **版を固定して** devDependencies に入れる（0.0.23）。ビルドで `dist/occt-import-js.js`・`occt-import-js.wasm`・`license.occt-import-js.txt`・`license.occt.txt` を `media/occt/` にコピーする。webview.js には混ぜない（LGPL-2.1 の「利用者が差し替えられること」を満たしやすくするため）
- 渡し方: webview から fetch すると CSP に `connect-src ${cspSource}` が要るので、そうはしない。拡張が `media/occt/` の js（テキスト）と wasm（バイト列）を読み、STEP / IGES のときだけ `init` に載せて送る。拡張側では一度読んだら覚えておく
- Worker: STL / 3MF の解析の Worker とは**別のもの**を、STEP / IGES を開いたときだけ起こす。中身は「occt の js ＋ esbuild で束ねた `cadWorker.ts`」をつないだ blob。wasm は `occtimportjs({ wasmBinary })` で渡す（CSP は `worker-src blob:` に加え、STEP / IGES のパネルだけ `script-src` に `'unsafe-eval'` を足す。occt の embind が呼び出しの関数を `new Function` で作るため。STL・glTF・基板のパネルは今の CSP のまま）。wasm の初期化に時間がかかるので、Worker は再読込をまたいで使い回す
- 単位と向き: `linearUnit: 'millimeter'` で mm にそろえる。CAD の Z 上向きを、STL と同じく X 軸で -90° 回して three の Y 上向きにする
- 法線: occt が返す法線を使う（B-rep の面の中は滑らか、稜線では折れる）。`creaseAngle` は当てない
- 判別: 拡張子で決める（STEP は先頭が `ISO-10303-21;`。IGES は 80 桁の固定長の行）。拡張は `init` に `cad: 'step' | 'iges' | null` を載せる
- 書き込み途中の判定: STEP は末尾に `END-ISO-10303-21;` があるか。IGES は最後の空でない行の 73 桁目が `T`（終わりの節）か

### 約束（タスクをまたいで使う形）

- `src/webview/cad.ts`（新規。DOM を使わない。Worker と確認スクリプトで使う）
  - `type CadKind = 'step' | 'iges'`、`type CadQuality = 'coarse' | 'normal' | 'fine'`
  - `interface OcctResult`（occt の返り値の型。`success`・`root`・`meshes`）
  - `occtParams(quality: CadQuality): object` — `ReadStepFile` / `ReadIgesFile` に渡す細かさ
  - `occtToParsed(result: OcctResult): ParsedModel` — 図 2 のとおりに写す
- `src/webview/cadWorker.ts`（新規）: 受け取るのは `{ type: 'init', wasm: Uint8Array }` と `{ type: 'parse', id, data, kind: CadKind, quality: CadQuality }`。返すのは `{ id, model?: ParsedModel, error?: string }`（`parseWorker.ts` と同じ形）
- `esbuild.mjs`: `cad-worker-code` を `parse-worker-code` と同じやり方で文字列として main.ts に埋め込む
- `src/webview/glb.ts`: `GlbLayers.face` / `overlayFace` を `Uint8Array | Uint16Array` に広げる（部品が 256 以上ある組立図のため）

## 進捗

**現在**: 全フェーズ完了。0.7.0 で Marketplace に公開済み（目視の確認と著作権者の表記の確認が残り）

| フェーズ | 状態 | 完了 | 備考 |
| --- | --- | --- | --- |
| 1. STEP / IGES を単色で表示 | ✅ 完了 | 6/6 | IGES は build123d で作った試料（_temp/step_samples）で確認 |
| 2. ファイルの色と部品 | ✅ 完了 | 3/3 | — |
| 3. 曲面の細かさと読み込みの扱い | ✅ 完了 | 3/3 | VSIX は 329KB → 3.33MB |
| 4. 文書とライセンス | ✅ 完了 | 2/2 | 著作権者の表記は要確認 |

> 状態: ⬜ 未着手 / 🔄 進行中 / ✅ 完了 / ⏸️ 保留。タスクは `- [ ]` / `- [x]`。
> フェーズ内の全タスクが `- [x]` になったら ✅ にする。備考は1行まで（詳細は各フェーズ本文へ）。
> タスクの「触る」は書き換えるファイルを全部（宣言・登録・索引への追記も含む）、「依存」は先に終わっている必要があるタスク ID。

### 更新のきまり

- 更新は実装したターン内で行う（「動いた＝更新済み」と錯覚しない）
- **状態はこの表だけに書く**。フェーズ見出しには書かない
- 変更履歴は**新しい行を上に**足す。1行1文
- 計画とズレたら計画側を直し、変更履歴に残す

---

## フェーズ1: STEP / IGES を単色で表示

**目標**: STEP / IGES を開くと、灰色の単色で床に接地して表示され、寸法（mm）と三角形数が出る。計測もできる。

### タスク

- [x] **P1-1**: STEP / IGES をエディタに登録する。`package.json` の `jpstlviewer.preview` の selector に 8 つのパターンを足し、`explorer/context` の `when` の正規表現と `jpstlviewer.open` の題に足す。`extension.ts` に `cadKindOf(uri)` と、STEP / IGES の書き込み途中の判定を足し、`sendFile` で使う。`init` に `cad` を載せる（触る: `package.json`, `src/extension.ts`／依存: なし）
- [x] **P1-2**: `occt-import-js@0.0.23` を devDependencies に入れる。`esbuild.mjs` に、`media/occt/` へのコピーと、`cad-worker-code` の埋め込み（`parseWorkerPlugin` と同じ形）を足す。`.gitignore` に `media/occt/` を足し、`src/webview/cadWorkerCode.d.ts` を作る（触る: `package.json`, `package-lock.json`, `esbuild.mjs`, `.gitignore`, `src/webview/cadWorkerCode.d.ts`／依存: なし）
- [x] **P1-3**: `src/webview/cad.ts` を作る。この段では形だけ写す（添字を展開して非インデックスにし、occt の法線を使い、X 軸で -90° 回す）。`colors` と `layers` は null。三角形が 0 なら「表示できる面がありません」で止める。`occtParams` は `normal` だけ（触る: `src/webview/cad.ts`／依存: なし）
- [x] **P1-4**: `src/webview/cadWorker.ts` を作る。`init` で `occtimportjs({ wasmBinary })` を待ち、`parse` で `ReadStepFile` / `ReadIgesFile` → `occtToParsed` して、配列を手渡しで返す。`success: false` は「〇〇として読めませんでした」で返す（触る: `src/webview/cadWorker.ts`／依存: P1-2, P1-3）
- [x] **P1-5**: 拡張から occt を渡し、webview で振り分ける。`extension.ts` で `media/occt/` の js と wasm を一度だけ読み、`cad` があるときだけ `init` に `occt: { js, wasm }` で載せる。`main.ts` は `init` で受け取って覚えておき、`tryLoad` で `cad` なら CAD の Worker に頼む（blob は `occt の js ＋ cad-worker-code`。`parseSeq` で追い越しを捨てる）。結果は `loadModel` に渡す（触る: `src/extension.ts`, `src/webview/main.ts`／依存: P1-1, P1-4）
- [x] **P1-6**: 確認用のスクリプトを作る。Node で `cad.ts` を esbuild でその場で束ね、`occt-import-js` で引数のファイルを読む。ファイルごとに三角形数・外接箱（mm）・色の数・部品の数を出す（触る: `Tools/CheckCad/check.mjs`／依存: P1-3）

### 完了確認

```bash
npm run compile && ls media/occt
# 期待: エラーなしで終わり、occt-import-js.js occt-import-js.wasm license.occt-import-js.txt license.occt.txt がある
T=node_modules/occt-import-js/test/testfiles
node Tools/CheckCad/check.mjs $T/simple-basic-cube/cube.stp $T/cube-units/cube-mm.step $T/cax-if/as1-oc-214.stp $T/cax-if/as1_pe_203.stp
# 期待: 4 つとも三角形数が 1 以上。インチの as1_pe_203 は mm の as1-oc-214（200 × 150 × 84）の 25.4 倍（5080 × 2209.80 × 3810）
node Tools/CheckCad/check.mjs sample/*.igs
# 期待: IGES も三角形数が 1 以上（sample/ の IGES は FreeCAD などで STEP から書き出して用意する）
```

- [ ] `as1-oc-214.stp` をダブルクリックで開くと、灰色の組立図が床に接地して表示され、寸法と三角形数が出る（目視）
- [ ] 2 点を測ると頂点に吸着し、mm の長さが出る（目視）
- [ ] STL・3MF・glb・`.kicad_pcb` が今までどおり開ける（目視）

---

## フェーズ2: ファイルの色と部品

**目標**: STEP / IGES の色がそのまま出て色パネルで置き換えられ、組立図は部品ごとに表示・非表示を切り替えられる。

**図**:

![occt の結果から ParsedModel へ](../images/計画-step-occtからParsedModel.svg)

部品は「子が 2 つ以上ある段の子」。色は B-rep の面の色、メッシュの色、灰色の順に採る。どちらも三角形ごとの番号にして、今の色パネルと層パネルにそのまま渡す。

### タスク

- [x] **P2-1**: `occtToParsed` で色を写す。三角形ごとに「B-rep の面の色 → メッシュの色 → 既定の灰色」の順で決め、`colors`（重複なし）と `faceColor` を作る。色が 1 つも書かれていないファイルは `colors: null`（触る: `src/webview/cad.ts`／依存: P1-3）
- [x] **P2-2**: `occtToParsed` で部品を写す。部品の木を、子が 1 つの段は下へたどり、子が 2 つ以上ある段の子を部品にする。部品の下のメッシュをすべて、その部品の番号にする。同じ名前には `#2` を付け、名前が無ければ `名前なし N` にする。部品が 1 つなら `layers: null`。`GlbLayers.face` / `overlayFace` を `Uint8Array | Uint16Array` に広げる（触る: `src/webview/cad.ts`, `src/webview/glb.ts`／依存: P1-3）
- [x] **P2-3**: `main.ts` で、CAD のときの層パネルのボタン名を「部品」にし、説明文を部品向けにする（今は `gltfModel` があるかで分けている）（触る: `src/webview/main.ts`／依存: P1-5, P2-2）

### 完了確認

```bash
npm run compile
# 期待: エラーなしで終わる
node Tools/CheckCad/check.mjs node_modules/occt-import-js/test/testfiles/cax-if/as1-oc-214.stp node_modules/occt-import-js/test/testfiles/cax-if/dm1-id-214.stp
# 期待: 2 つとも色の数と部品の数が 2 以上（s1-c5-214 などの部品を外部ファイルで参照する組立図は occt-import-js が読まないので使わない）
```

- [ ] `as1-oc-214.stp` が部品ごとの色で出る。色パネルで 1 色を変えると、その色の部分だけ変わり、開き直しても残る（目視）
- [ ] 「部品」パネルで部品を隠すと、その部品だけ消える。開き直しても隠したまま（目視）
- [ ] `.kicad_pcb` の層パネルが今までどおり動く（目視）

---

## フェーズ3: 曲面の細かさと読み込みの扱い

**目標**: 曲面の細かさを設定で選べ、大きいファイルの読み込み中も画面が固まらず、書き換えや設定の変更で正しく読み直される。

### タスク

- [x] **P3-1**: 設定 `jpstlviewer.cadQuality`（`coarse` / `normal` / `fine`。既定 `normal`）を足す。`occtParams` に 3 段を入れる（目安: `bounding_box_ratio` で 0.003 / 0.001 / 0.0003、角度 0.8 / 0.5 / 0.25。サンプルで見比べて決める）。`readConfig` で送り、`main.ts` の `config` で細かさが変わったら、CAD のときだけ読み直す（`creaseAngle` と同じ道）（触る: `package.json`, `src/extension.ts`, `src/webview/cad.ts`, `src/webview/main.ts`／依存: P1-5）
- [x] **P3-2**: Worker の扱いを固める。再読込は wasm の初期化を済ませた Worker で行う。解析中に新しい読み込みが来たら、Worker ごと止めて作り直す（初期化はやり直しになるが、重い分割を最後まで待たない）。Worker を起こせないときは「STEP / IGES を読むための Worker を起動できませんでした」と出す（メインスレッドでは読まない）。読み込み中の表示の文言を「曲面を分割しています」にする（触る: `src/webview/main.ts`／依存: P1-5）
- [x] **P3-3**: VSIX の中身と大きさを確かめる。`.vscodeignore` で `media/occt/` が入り、`node_modules/` が入らないことを確かめる。VSIX の大きさを変更履歴に残す（触る: `.vscodeignore`（要るときだけ）／依存: P1-2）

### 完了確認

```bash
npm run compile && npx @vscode/vsce ls | grep -E "occt|node_modules"
# 期待: media/occt/ の 4 ファイルだけが出る
node -e "const p=require('./package.json');console.log(p.contributes.configuration.properties['jpstlviewer.cadQuality'].enum.join(','))"
# 期待: coarse,normal,fine
```

- [ ] 細かさを `fine` にすると、`rounded-cube.step` の角の丸みが滑らかになり、三角形数が増える（目視）
- [ ] STEP ファイルを別の STEP で上書きすると、視点を保ったまま切り替わる。連続で上書きしても最後のファイルが出る（目視）
- [ ] タブを裏に回して戻すと、視点と計測が戻る（目視）

---

## フェーズ4: 文書とライセンス

**目標**: README と開発メモが STEP / IGES の対応範囲と仕組みを説明し、同梱ライブラリのライセンスが表示されている。

### タスク

- [x] **P4-1**: README に「STEP / IGES について」の節を足す（開き方、色と部品、細かさの設定、やらないこと）。`package.json` の `description` / `keywords` に STEP・IGES を足す（触る: `README.md`, `package.json`／依存: P2-3, P3-1）
- [x] **P4-2**: `docs/development.md` に読み方を書く（occt を拡張から渡す理由、専用の Worker、単位と向き、LGPL のために別ファイルで同梱していること、`occt-import-js` を上げるときの手順）。`ThirdPartyNotices.txt` に occt-import-js（LGPL-2.1）と Open CASCADE Technology（LGPL-2.1 と例外）を足し、`media/occt/` のライセンス文を指す（触る: `docs/development.md`, `ThirdPartyNotices.txt`／依存: P3-2）

### 完了確認

```bash
grep -c "STEP" README.md && grep -c "occt-import-js" ThirdPartyNotices.txt
# 期待: どちらも 1 以上
```

---

## 全体の完了基準

- [ ] `occt-import-js` の STEP サンプルと `sample/` の IGES が、色・部品つきで表示・計測できる
- [ ] STL・3MF・glTF・`.kicad_pcb` の流れが変わっていない
- [x] `npm run compile` と `npm run package` がエラーなしで終わり、VSIX に `media/occt/` が入り、`node_modules/` が入らない

## 注意点

- occt の js は emscripten の出力で、Node か画面かを `typeof` で見分ける。blob の Worker の中で `document` や `require` に触らずに動くかを、P1-4 で最初に確かめる（だめなら `locateFile` などの Module の引数で逃がす）
- occt の返り値は素の JS 配列なので、大きい組立図では Worker の中で一時的にメモリを多く使う。`Float32Array` に移したら元の配列は捨てる
- wasm の初期化（7.6MB のコンパイル）に 1 秒前後かかる見込み。初回の読み込みが遅く見えるので、読み込み中の表示を早めに出す
- `init` に wasm を載せるので、STEP / IGES を開くたびに 7.6MB が webview に渡る。STL などでは載せない
- LGPL-2.1: occt の js と wasm は改変せず別ファイルで同梱し、出典と版を ThirdPartyNotices に書く。束ねたり minify したりしない

## 並列実行の割り振り

| 波 | レーン | タスク | 書き込み先 |
| --- | --- | --- | --- |
| 1 | A | P1-1, P1-2（依存の追加と .gitignore）, P1-5（拡張側）, P3-1（設定と readConfig） | package.json, package-lock.json, .gitignore, src/extension.ts |
| 1 | B | P1-2（esbuild）, P1-4 | esbuild.mjs, src/webview/cadWorkerCode.d.ts, src/webview/cadWorker.ts |
| 1 | C | P1-3, P2-1, P2-2, P3-1（occtParams） | src/webview/cad.ts, src/webview/glb.ts |
| 1 | D | P1-5（webview 側）, P2-3, P3-1（main 側）, P3-2 | src/webview/main.ts |
| 1 | E | P1-6 | Tools/CheckCad/check.mjs |
| 2 | F | P4-1 | README.md, package.json |
| 2 | G | P4-2 | docs/development.md, ThirdPartyNotices.txt |
| 2 | メイン | P3-3（VSIX の確認） | .vscodeignore（要るときだけ） |

前提: 波 1 のレーンどうしは、計画書の「約束」と下の約束（依頼文で渡す）だけで同時に進める。
