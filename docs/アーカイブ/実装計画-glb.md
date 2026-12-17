# 実装計画-glb

## 変更履歴

| 日付 | 変更者 | 変更内容 |
| --- | --- | --- |
| 2026-12-17 | Junpei Wada | 0.6.0（`e4f8ee5`）で計画と別の形で実装・公開済みと確かめ、進捗と「実装との差」を実態に合わせてアーカイブへ移した。 |
| 2026-11-20 | Junpei Wada | 初版作成。一般の GLB の表示・計測と再読込・材質・圧縮・文書の 5 フェーズに分けた。 |

## 概要

一般の `.glb`（Blender・Sketchfab などの書き出し）を、three の GLTFLoader でファイルどおりの階層・材質・テクスチャのまま表示する。KiCad が書き出した GLB は今の自前パーサ（`glb.ts`）と層パネルのまま残す。

- **対象**: `.glb` のプレビュー（テクスチャ・PBR 材質・材質の拡張）、材質プリセットでの質感の上書き、材質ごとの色の置き換え、計測、自動再読込、meshopt / Draco / KTX2 の圧縮
- **やらないこと**: `.gltf`（ファイルが分かれた形式）。アニメーションの再生（初期の姿勢で止めて表示）。テクスチャの中の色の置き換え。`.kicad_pcb` の流れの変更
- **関連**: [相談資料](../../_temp/consult/glb_full/consult.md)（git 管理外）、[実装計画-kicad_pcb](実装計画-kicad_pcb.md)、テスト用のサンプルは `sample/`（git 管理外。出典は `sample/LICENSES.md`）

### 実装との差（2026-12-17 に記録）

この計画を書いた直後の 0.6.0（コミット `e4f8ee5`）で、下の「決めたこと」「約束」とは別の形で実装した。本文は当初の計画のまま残す。今の仕様は README の「glTF（.glb / .gltf）について」を見る。

- 登録: 別のエディタ（`jpstlviewer.glbPreview`・`option`）は作らず、`jpstlviewer.preview`（`default`）に `*.glb` と `*.gltf` を足した。`.gltf` と、それが参照する `.bin`・画像も対象にした（`src/gltfResources.ts`）
- 判別: `isKicadGlb` は作らず、`.glb` / `.gltf` は拡張子で GLTFLoader に回す。層パネルは `.kicad_pcb` を開いたときだけ
- 色: 材質ごとの色の置き換えはせず、「ファイルの色を使う」で元の色・テクスチャを残すか 1 色で塗るかを選ぶ。`applyPresetToFile` は作らず `main.ts` の `applyGltfMaterials` にした
- 部品: 計画に無かった「部品」パネル（シーンの根のノードごとの表示切り替え）を足した
- 圧縮: meshopt だけ対応した。デコーダの同梱が要る Draco / KTX2 は対象外にし、分かる文言のエラーで止める

### 決めたこと

- `*.glb` / `*.GLB` を `jpstlviewer.preview` に **priority `option`** の別の selector として登録する（STL / 3MF の `default` は変えない。ほかの glTF 拡張の既定を奪わない）。`package.json` の `customEditors` に 3 つ目のエディタ `jpstlviewer.glbPreview` を足し、同じ provider で開く
- 判別: 先頭が `glTF` で、JSON チャンクの `asset.generator` に `KiCad` を含む → 今の Worker の流れ（`parseModel`・層パネル）。それ以外の GLB → メインスレッドで GLTFLoader。`.kicad_pcb` から書き出した GLB は常に今の流れ
- 前の計画で GLTFLoader を見送った理由（非同期で読み込みの順序制御を崩す）は、Worker 化で `tryLoad` が非同期になり `parseSeq` で追い越しを捨てているので当たらない。GLTFLoader の結果も同じ `parseSeq` で捨てる
- 単位と向き: glTF は m・Y 上向きで three と同じ向き。ルートの Group を `scale = 1000` にして mm にそろえる（回転はしない）。寸法の表示は今と同じく CAD の軸（X × Z × Y の順に three の値を出す）
- 材質（Q1）: 材質の一覧の先頭に `file`「ファイルの材質」を足す。GLB を初めて開いたときの既定は `file`。プリセットを選ぶと、色（`color`・`map`）・法線・発光・AO・透明度は残し、粗さ・金属度・クリアコート・シーン・透過はプリセットの値にする（`roughnessMap` / `metalnessMap` は外す）。STL / 3MF で `file` が来たら `pla_matte` に戻す
- 色パネル: GLB では「材質ごとの `color`（baseColorFactor）」を色の行にする。キーは今と同じ元の色の `#rrggbb`（同じ色の材質はまとめて置き換わる）。テクスチャの中の色は置き換えない
- 圧縮（Q2）: meshopt（`three/addons/libs/meshopt_decoder.module.js`。webview.js に入る）、Draco（`DRACOLoader`）、KTX2（`KTX2Loader`）。Draco と KTX2 のデコーダは `media/decoders/` にビルドでコピーし、webview の URI から読む。CSP に `script-src 'wasm-unsafe-eval'` と `connect-src ${cspSource}` を足す
- 法線: GLB の法線を使い、creaseAngle は当てない。法線の無いメッシュだけ `computeVertexNormals`

### 約束（タスクをまたいで使う形）

- `src/webview/gltf.ts`（新規）
  - `isKicadGlb(data: Uint8Array): boolean` — JSON チャンクの `asset.generator` に `KiCad` を含むか
  - `loadGltf(data: Uint8Array, renderer: THREE.WebGLRenderer): Promise<GltfModel>`
  - `interface GltfModel { root: THREE.Group; triangles: number; materials: THREE.MeshStandardMaterial[]; }`（`root` は mm・接地前。`materials` はファイルの材質の元。重複なし）
  - `disposeGltf(m: GltfModel): void` — ジオメトリ・材質・テクスチャを捨てる
- `src/webview/looks.ts`: `applyPresetToFile(mat: THREE.MeshPhysicalMaterial, orig: THREE.MeshStandardMaterial, key: string, color: string | null): void`（`key === 'file'` なら元のとおり。`color` は置き換え後の色、null なら元の色）
- `src/webview/measure.ts`: コンストラクタの `model` を `THREE.Object3D` にし、子孫も含めてレイを当てる。座標は `model` のローカル（mm）で持つ

## 進捗

**現在**: 0.6.0 で計画と別の形で実装・公開済みなので、この計画は閉じた（残り: P2-3 の確認と P5-2 の文書。Draco / KTX2 は取りやめ）

| フェーズ | 状態 | 完了 | 備考 |
| --- | --- | --- | --- |
| 1. 圧縮なしの GLB を表示 | ✅ 完了 | 3/3 | 既定のエディタに登録し、`.gltf` も対象にした（P1-4 は取りやめ） |
| 2. 計測・再読込・GPU 復帰 | 🔄 進行中 | 2/3 | P2-3 は確かめた記録が無い |
| 3. 材質プリセットと色パネル | ✅ 完了 | 3/3 | 色は置き換えではなく「ファイルの色を使う」の切り替えにした |
| 4. 圧縮への対応 | ✅ 完了 | 2/2 | meshopt だけ対応し、Draco / KTX2 は対象外にした（P4-1 は取りやめ） |
| 5. 文書 | 🔄 進行中 | 1/2 | P5-2（開発メモの glTF の節と ThirdPartyNotices）が残り |

> 状態: ⬜ 未着手 / 🔄 進行中 / ✅ 完了 / ⏸️ 保留。タスクは `- [ ]` / `- [x]`。
> フェーズ内の全タスクが `- [x]` になったら ✅ にする。備考は1行まで（詳細は各フェーズ本文へ）。
> タスクの「触る」は書き換えるファイルを全部（宣言・登録・索引への追記も含む）、「依存」は先に終わっている必要があるタスク ID。

### 更新のきまり

- 更新は実装したターン内で行う（「動いた＝更新済み」と錯覚しない）
- **状態はこの表だけに書く**。フェーズ見出しには書かない
- 変更履歴は**新しい行を上に**足す。1行1文
- 計画とズレたら計画側を直し、変更履歴に残す

---

## フェーズ1: 圧縮なしの GLB を表示

**目標**: `sample/` の圧縮なしの GLB を開くと、ファイルの材質・テクスチャのまま接地して表示され、寸法と三角形数が出る。

### タスク

- [x] **P1-1**: `.glb` をエディタに登録する。`jpstlviewer.glbPreview`（priority `option`）を足し、同じ provider で開く。右クリックの「プレビューで開く」と `jpstlviewer.open` の対象にも `.glb` を足す。`isCompleteFile` に GLB（ヘッダの全長 = ファイル長）の判定を足す。`.vscodeignore` に `sample/**` を足す（触る: `package.json`, `src/extension.ts`, `.vscodeignore`／依存: なし）（方針変更: 別のエディタにせず `jpstlviewer.preview` の `default` に `*.glb` / `*.gltf` を足した。書き込み完了の判定は `src/gltfResources.ts` の `isCompleteGltf`。`.vscodeignore` の `sample/**` は抜けていたので 2026-12-17 に足した）
- [x] **P1-2**: `src/webview/gltf.ts` を作る。`isKicadGlb`・`loadGltf`（`GLTFLoader.parseAsync`、ルートを `scale = 1000`、全メッシュに影を設定、法線の無いメッシュは計算、三角形数を数える、材質を集める）・`disposeGltf`（触る: `src/webview/gltf.ts`／依存: なし）（方針変更: `isKicadGlb` は作らず、`loadGltf` は `.gltf` の外部ファイルを受け取り、根のノードを部品にして返す）
- [x] **P1-3**: `main.ts` に GLB の表示の流れを足す。`tryLoad` で一般の GLB なら `loadGltf` に回し（`parseSeq` で追い越しを捨てる）、`model` を隠して `gltfRoot` を出す。配置・全体表示・ライト・床・AO の半径を「今出している物」の外接箱で計算するよう `loadModel` / `layoutScene` / `fitView` を分ける。寸法・三角形数を出す。材質・色・層のボタンは GLB ではまだ隠す（触る: `src/webview/main.ts`／依存: P1-2）
- [ ] **P1-4**: 開発用の確認スクリプトを作る。Node で `sample/*.glb` を `isKicadGlb` に通し、KiCad の GLB と一般の GLB を見分けられることを確かめる（触る: `Tools/CheckGlb/check.mjs`／依存: P1-2）（取りやめ: KiCad の GLB を見分けないことにしたので要らない）

### 完了確認

```bash
npm run compile
# 期待: エラーなしで終わる
node Tools/CheckGlb/check.mjs sample
# 期待: sample の GLB がすべて「一般」と出る（KiCad の GLB があれば「KiCad」）
node -e "const p=require('./package.json');console.log(p.contributes.customEditors.map(e=>e.viewType+':'+e.priority).join(','))"
# 期待: jpstlviewer.preview:default,jpstlviewer.pcbPreview:option,jpstlviewer.glbPreview:option
```

- [ ] Avocado・WaterBottle・Lantern・SheenChair・ToyCar・Fox がテクスチャ付きで、床に接地して表示される（目視）
- [ ] Avocado（約 6 cm）と Lantern（約 25 m）の寸法が mm で出る（目視）
- [ ] `.kicad_pcb` のプレビューと層パネルが今までどおり動く（目視）

---

## フェーズ2: 計測・再読込・GPU 復帰

**目標**: GLB でも計測ができ、ファイルの書き換えで視点を保ったまま読み直され、裏に回して戻しても同じ視点と計測で再開する。

### タスク

- [x] **P2-1**: 計測を `THREE.Object3D` に広げる。子孫まで含めてレイを当て、頂点への吸着は当たったメッシュのジオメトリとワールド行列で行う（触る: `src/webview/measure.ts`, `src/webview/main.ts`／依存: P1-3）
- [x] **P2-2**: 再読込で前の GLB を `disposeGltf` で捨てる。STL ↔ GLB の切り替えでも片方が残らないようにする（触る: `src/webview/main.ts`／依存: P1-3）
- [ ] **P2-3**: GPU のコンテキストを失って戻ったとき、テクスチャも含めて描き直されることを確かめ、要るなら `needsUpdate` を立てる（触る: `src/webview/main.ts`／依存: P1-3）（確かめた記録が無い。復帰の処理そのものは 0.4.1 からある）

### 完了確認

```bash
npm run compile
# 期待: エラーなしで終わる
```

- [ ] ToyCar で 2 点を測ると、頂点に吸着し、mm の長さが出る（目視）
- [ ] `sample/` の GLB を別の GLB で上書きすると、視点を保ったまま切り替わる（目視）
- [ ] タブを裏に回して戻すと、視点と計測が戻る。コマンド「描画の状態をログに出す」の画素が背景だけにならない（目視）

---

## フェーズ3: 材質プリセットと色パネル

**目標**: GLB で「ファイルの材質」とプリセットを切り替えられ、材質ごとの色を置き換えられる。

### タスク

- [x] **P3-1**: `looks.ts` に `file` の材質と `applyPresetToFile` を足す。`MATERIALS` には入れず、一覧の先頭に GLB のときだけ出す（触る: `src/webview/looks.ts`／依存: なし）（方針変更: `FILE_MATERIAL` だけ足し、`applyPresetToFile` は作らず `main.ts` の `applyGltfMaterials` にした）
- [x] **P3-2**: `main.ts` で、GLB の各メッシュに元の材質から作った `MeshPhysicalMaterial` を当て、`applyLook` でプリセットと色を反映する。材質の一覧の先頭の「ファイルの材質」を GLB のときだけ出す。STL / 3MF で `file` が来たら `pla_matte` にする。色パネルの行を「材質の色（表面積の多い順）」で作り、`look.colorMap` で置き換える。「色をコピー」も同じ一覧を使う（触る: `src/webview/main.ts`／依存: P1-3, P3-1）（方針変更: 材質ごとの色の行は作らず、「ファイルの色を使う」で元の色・テクスチャを残すか 1 色で塗るかを選ぶ）
- [x] **P3-3**: 拡張側で、見た目を覚えていない `.glb` を開くときの材質を `file` にする（ほかの形式から引き継いだプリセットで始めない）（触る: `src/extension.ts`／依存: P1-1）

### 完了確認

```bash
npm run compile
# 期待: エラーなしで終わる
```

- [ ] 初めて開いた GLB が「ファイルの材質」で表示され、STL の材質の選択は前のまま（目視）
- [ ] WaterBottle で「アルミ」を選ぶと、ラベルのテクスチャは残って質感だけ金属になる。「ファイルの材質」に戻すと元どおり（目視）
- [ ] SheenChair の材質の色を色パネルで変えると、その材質だけ色が変わる。開き直しても残る（目視）

---

## フェーズ4: 圧縮への対応

**目標**: meshopt・Draco・KTX2 で圧縮した GLB が開け、それ以外の必須の拡張は分かる文言で止まる。

### タスク

- [ ] **P4-1**: ビルドで Draco（`draco_wasm_wrapper.js`, `draco_decoder.wasm`）と KTX2（`basis_transcoder.js`, `basis_transcoder.wasm`）を `node_modules/three/examples/jsm/libs/` から `media/decoders/` にコピーする。`.gitignore` に `media/decoders/` を足す（触る: `esbuild.mjs`, `.gitignore`／依存: なし）（取りやめ: Draco / KTX2 を対象外にしたので、デコーダは同梱しない）
- [x] **P4-2**: CSP に `script-src 'wasm-unsafe-eval'` と `connect-src ${webview.cspSource}` を足し、`init` でデコーダの場所（`media/decoders/` の webview URI）を渡す（触る: `src/extension.ts`／依存: P1-1, P4-1）（方針変更: CSP は `'wasm-unsafe-eval'` と `connect-src blob: data:` にし、デコーダの場所は渡さない）
- [x] **P4-3**: `loadGltf` に `MeshoptDecoder`・`DRACOLoader`・`KTX2Loader`（`detectSupport(renderer)`）を付ける。デコーダは最初に要ったときだけ作って使い回す。三者以外の `extensionsRequired` は「〇〇には対応していません」で止める（触る: `src/webview/gltf.ts`, `src/webview/main.ts`／依存: P1-2, P4-2）（方針変更: 付けたのは `MeshoptDecoder` だけ。Draco / KTX2 は「対応していません」の文言で止める）

### 完了確認

```bash
npm run compile && ls media/decoders
# 期待: エラーなしで終わり、basis_transcoder.js basis_transcoder.wasm draco_decoder.wasm draco_wasm_wrapper.js がある
npx @vscode/vsce ls | grep -E "decoders|sample"
# 期待: media/decoders/ の 4 ファイルが出て、sample/ は出ない
```

- [ ] `sample/WaterBottle_Draco.glb`・`Lantern_meshopt.glb`・`FlightHelmet_KTX2.glb` が圧縮なしの版と同じ見た目で表示される（目視）
- [ ] 出力パネル「JP STL Viewer」に CSP の違反が出ない（目視）

---

## フェーズ5: 文書

**目標**: README と開発メモが GLB の対応範囲と仕組みを説明している。

### タスク

- [x] **P5-1**: README に「GLB について」の節を足す（開き方は Open With、対応する拡張と圧縮、`.gltf` とアニメは対象外、材質と色パネルの扱い）。`package.json` の `description` / `keywords` / コマンド名に GLB を足す（触る: `README.md`, `package.json`／依存: P3-2, P4-3）（方針変更: 節の名前は「glTF（.glb / .gltf）について」で、中身は実装との差のとおり）
- [ ] **P5-2**: `docs/development.md` に GLB の読み方（KiCad との見分け、メインスレッドで読む理由、単位、デコーダと CSP）を書き、GLTFLoader を使わないとしていた古い記述を直す。`ThirdPartyNotices.txt` に Draco・Basis Universal（Apache-2.0）と meshoptimizer（MIT）を足す（触る: `docs/development.md`, `ThirdPartyNotices.txt`／依存: P4-3）（残り: 開発メモに glTF の節が無く、`ThirdPartyNotices.txt` に meshoptimizer が無い。Draco・Basis Universal は同梱しないので要らない）

### 完了確認

```bash
python3 Tools/GenDocsToc/gen_toc.py --check README.md docs/development.md 2>/dev/null || echo "目次は手で確認"
grep -c "GLB" README.md
# 期待: 1 以上
```

---

## 全体の完了基準

- [ ] `sample/` の 9 つの GLB がすべて表示・計測でき、`.kicad_pcb` の流れが変わっていない（Draco・KTX2 の 2 つは対象外にしたので、対象は 7 つ）
- [ ] `npm run compile` と `npm run package` がエラーなしで終わり、VSIX に `sample/` が入っていない

## 注意点

- GLTFLoader はメインスレッドで動く。FlightHelmet_KTX2（34MB）のような大きなファイルでは、読み込み中の表示が一瞬止まることがある
- `MeshPhysicalMaterial` に置き換えるとき、`KHR_materials_*` で GLTFLoader が付けた値（transmission・sheen など）を「ファイルの材質」で落とさないよう、元の材質を `copy` してから使う
- KTX2Loader は `detectSupport` に renderer が要るので、Worker では使えない（メインで読む理由の一つ）
- VSIX は `.vscodeignore` で入るファイルを決める。`sample/.gitignore` だけでは VSIX から外れない
