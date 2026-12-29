// STL / 3MF / glTF / GLB（KiCad 基板）プレビューの webview 本体。
// リアルタイム PBR（環境光 IBL・ソフトシャドウ・GTAO・MSAA）で描く。
import * as THREE from 'three';
import { TrackballControls } from 'three/addons/controls/TrackballControls.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { BACKGROUNDS, DEFAULT_LOOK, FILE_MATERIAL, LIGHTS, Look, MATERIALS, RotateMode, applyMaterial } from './looks';
import parseWorkerCode from 'parse-worker-code';
import type { GlbLayer, GlbLayers } from './glb';
import { collectTriangles, disposeGltf, loadGltf, type GltfModel } from './gltf';
import { Measure } from './measure';
import { buildCap, type Cap, type CapInput } from './sectionCap';
import { Marks, type ClaudeMark, type Tool, type UserMark } from './marks';
import { isVec3 } from './markStore';
import { dirFromCad, dirToCad, fromCad, toCad, type Vec3 } from './axes';
import { IS_MAC, createPointUi, type PointUi } from './pointUi';
import { fromGeomData, parseModel, type ParsedModel } from './parse';
import type { ParseRequest } from './parseWorker';
import cadWorkerCode from 'cad-worker-code';
import type { CadKind, CadQuality } from './cad';
import type { CadWorkerRequest, CadWorkerResponse } from './cadWorker';

declare function acquireVsCodeApi(): { postMessage(msg: unknown): void; getState(): unknown; setState(state: unknown): void };
const vscode = acquireVsCodeApi();

/**
 * 裏に回ったタブは GPU を手放すため webview ごと破棄される（retainContextWhenHidden を使わない）。
 * 戻ったときに同じ視点・計測で再開できるよう、webview の state に覚えておく
 */
interface ViewState {
  camera: number[];
  target: number[];
  up: number[];
  segments: number[][];
  bytes: number; // 覚えたときのファイルの長さ。変わっていたら計測の線は捨てる（形が変わって宙に浮くので）
  // 指示モード。計測の線と違い、ファイルの長さが変わっても捨てない（自動では消さない）
  marks?: UserMark[];   // ユーザーの描き込み（CAD の軸・mm）
  pointMemo?: string;   // 「全体への指示」の欄の文字
  pointOpen?: boolean;  // 道具の帯と一覧を開いているか
  section?: Section | null; // 断面（CAD の軸・mm）。描き込みと同じ扱いで、ファイルの長さが変わっても捨てない
}

/** 断面。axis は CAD の軸、at・from は mm。at より＋側と from より−側を切り落とす（from〜at が残る）。null の側は切らない（両方 null にはしない） */
interface Section { axis: 'x' | 'y' | 'z'; at: number | null; from: number | null }
const VIEW_SAVE_DELAY_MS = 300;
// コンテキストを失ってからこの時間内に戻らなければ、webview を作り直してもらう
const CONTEXT_RESTORE_WAIT_MS = 3000;

interface Config {
  creaseAngle: number;
  floatRatio: number; // 床から浮かせる量（モデル半径に対する割合）
  periodicRedraw: boolean; // 一定間隔で描き直す（白くなる不具合の対策。切ると原因を調べやすい）
  cadQuality: CadQuality; // STEP / IGES の曲面の分割の細かさ
}

// ===== 見た目の定数 ===================================================
const FOV = 35;                                           // 画角（度）。狭めにしてパースの歪みを抑える
const VIEW_DIR = new THREE.Vector3(1, 0.75, 1.25).normalize(); // 初期視点の向き（右前の斜め上から見下ろす）
const KEY_DIR = new THREE.Vector3(-0.55, 1, 0.45).normalize(); // キーライトの方角（左前の上から）
const KEY_DIST = 4;                                       // キーライトまでの距離（モデル半径の倍数）。近いほど減衰のムラが強く出る
const FILL_DIR = new THREE.Vector3(0.5, -1, -0.35).normalize(); // 下からの補助光の方角（キーと反対寄りの床下から）
const FLOOR_RADIUS = 80;                                  // 床の半径（モデル半径の倍数）
const FOG_NEAR = 2;                                       // 霧の掛かり始め（注視点より奥へモデル半径の何倍か）
const FOG_FAR = 20;                                       // 床が背景色に溶けきる距離（同上）
const SETTLE_FRAMES = 4;                                  // 撮る前に、読み込み・表示の直後の描画ループがこの回数描いて落ち着くのを待つ
const SETTLE_MAX_WAIT_MS = 1500;                          // 待つ上限（隠れた webview は requestAnimationFrame が止まるので時間切れで撮る）
const SETTLE_RENDERS = 2;                                 // 撮る直前に続けて描く回数（影・陰りの描画先が最初の 1 回で埋まりきらない対策）
const SEND_RESULT_TIMEOUT_MS = 30000;                     // 「Claude に送る」の返事を待つ上限
const CAMERA_DIST_MIN_RATIO = 0.05;                       // camera の op の dist の下限（モデルの外接球の半径の倍数。これより近いと何も写らない）
const CAMERA_DIST_MAX_RATIO = 200;                        // 同じく上限（far の 400 倍より手前に収める）
const GHOST_REF = 'HEAD';                                 // 「前の版」ボタンが頼む版
const GHOST_PREV_COLOR = '#e5484d';                       // 前の版の色（半透明の赤）
const GHOST_CUR_COLOR = '#30a46c';                        // 今の版の色（半透明の緑。重ねている間だけ）
const GHOST_OPACITY = 0.45;                               // 前の版・今の版の不透明度
const CAP_COLORS = ['#f08c2e', '#3d7fd6', '#d6409f'];    // 断面の切り口の色の候補。モデルの色からいちばん遠いものを使う
const CAP_COMPARE_COLORS = 8;                             // ファイルの色で塗るとき、多い順にこの数の色と比べる
const CAP_SLOW_MS = 50;                                   // 切り口の計算がこれより長くかかったモデルでは、スライダーを動かす間は切り口を省く
const CAP_SETTLE_MS = 150;                                // スライダーがこの時間止まったら、省いた切り口を作る
const CLIP_NUDGE_RATIO = 1e-5;                            // 切り口を作ったとき、切り取り平面をずらす量（モデル半径の倍数）
const GHOST_ERROR_PREFIX = '前の版を重ねられません: ';       // 画面に出す理由の頭（成功したとき・消したときに、これで始まる表示だけ消す）
// ======================================================================

const SECTION_NOTE = 'メッシュに隙間があり、切り口の一部が正しくないことがあります';

// 画面の部品はここで組み立てる。HTML 側に置くと、拡張を入れ直してウィンドウを
// リロードしていないとき（古い HTML ＋新しい JS）に要素が足りず、何も描かれなくなる
document.body.insertAdjacentHTML(
  'beforeend',
  `<canvas id="view"></canvas>
<div id="panel">
  <label>材質 <select id="material"></select></label>
  <button id="colorBtn" title="色を選ぶ・コピーする">色 <span id="swatch"></span></button>
  <label>背景 <select id="background"></select></label>
  <button id="fit" title="全体が収まる視点に戻す（F）">全体表示</button>
  <button id="rotateMode"></button>
  <button id="lightsBtn" title="ライトの強さを調整する">ライト</button>
  <button id="sectionBtn" title="軸と範囲を決めてモデルを切り、中を見る（範囲の外を切り落とす）">断面</button>
  <button id="ghostBtn" title="git の前の版（HEAD）を半透明の赤、今の版を半透明の緑で重ねて、変わった所を見る。もう一度押すと消す" disabled>前の版</button>
  <button id="measureBtn" title="クリックした 2 点の間の長さを測る（M）。頂点の近くは頂点に吸着、Alt を押しながらで吸着しない">計測</button>
  <button id="measureClear" title="計測の線をすべて消す（Esc）" hidden>計測を消す</button>
  <button id="layersBtn" title="基板の層（部品・シルク・銅など）を表示・非表示にする" hidden>層</button>
  <button id="openKicad" title="この基板を KiCad の PCB エディタで開く" hidden>KiCad で開く</button>
  <button id="rebuild" title="3D が表示されないときに、表示部分（webview と canvas）を作り直す。タブを開き直すのと同じ。視点と計測は残る">作り直す</button>
</div>
<div id="colorPanel" class="popover" hidden>
  <div class="row"><input id="color" type="color"><input id="colorHex" type="text" maxlength="7" spellcheck="false"></div>
  <label id="stlColorWrap" hidden title="ファイルに埋め込まれた色（3MF はフィラメント・材質の色）で塗る"><input id="stlColor" type="checkbox"> ファイルの色を使う</label>
  <div id="stlColors" hidden></div>
  <button id="copyColor" title="ファイル名と色をクリップボードにコピーする">色をコピー</button>
</div>
<div id="lights" class="popover" hidden>
  ${LIGHTS.map((l) => `<label title="${l.title}"><span>${l.label}</span><input id="${l.key}" type="range" min="0" max="${l.max}" step="0.05"><output id="${l.key}Val"></output></label>`).join('')}
  <label id="maskRow" title="基板のレジスト（緑の半透明の層）の濃さ。下の銅の配線の見えやすさが変わる" hidden><span>レジストの濃さ</span><input id="maskOpacity" type="range" min="0" max="1" step="0.05"><output id="maskOpacityVal"></output></label>
  <button id="lightsReset">既定に戻す</button>
</div>
<div id="sectionPanel" class="popover" hidden>
  <div id="sectionAxes">
    <button data-axis="x" title="X 軸に垂直な面で切る">X</button>
    <button data-axis="y" title="Y 軸に垂直な面で切る">Y</button>
    <button data-axis="z" title="Z 軸に垂直な面で切る">Z</button>
  </div>
  <div id="sectionRow" title="見える範囲（CAD の軸の値・mm）。左右のつまみで両側から縮める。端まで戻すとその側は切らない">
    <span>範囲</span>
    <div id="sectionRange">
      <input id="sectionFrom" type="range" min="0" max="1" step="0.1" aria-label="範囲の下端">
      <input id="sectionAt" type="range" min="0" max="1" step="0.1" aria-label="範囲の上端">
    </div>
    <output id="sectionVal"></output>
  </div>
  <div id="sectionNote" hidden>${SECTION_NOTE}</div>
  <button id="sectionOff" title="断面を解除する（モデル全体を見る）">切らない</button>
</div>
<div id="layers" class="popover" hidden>
  <div id="layerList"></div>
  <button id="layersAll" title="隠した層をすべて表示する">すべて表示</button>
</div>
<div id="info"><span id="name"></span><span id="dims"></span><span id="status"></span><span id="progress" hidden><i></i></span></div>
<div id="kicadNotice" hidden>
  <p id="kicadNoticeText"></p>
  <button id="kicadDownload">ダウンロードページ</button>
</div>
<div id="loading" hidden>
  <div class="dots"><i></i><i></i><i></i></div>
  <div id="loadingText"></div>
  <div id="loadingName"></div>
  <div id="loadingTime"></div>
  <span id="loadingBar" hidden><i></i></span>
</div>
<div id="message"></div>`,
);

const canvas = document.getElementById('view') as HTMLCanvasElement;
const ui = {
  material: document.getElementById('material') as HTMLSelectElement,
  color: document.getElementById('color') as HTMLInputElement,
  colorHex: document.getElementById('colorHex') as HTMLInputElement,
  colorBtn: document.getElementById('colorBtn') as HTMLButtonElement,
  colorPanel: document.getElementById('colorPanel') as HTMLElement,
  colorRow: document.querySelector('#colorPanel .row') as HTMLElement,
  stlColors: document.getElementById('stlColors') as HTMLElement,
  swatch: document.getElementById('swatch') as HTMLElement,
  stlColor: document.getElementById('stlColor') as HTMLInputElement,
  stlColorWrap: document.getElementById('stlColorWrap') as HTMLElement,
  background: document.getElementById('background') as HTMLSelectElement,
  fit: document.getElementById('fit') as HTMLButtonElement,
  rotateMode: document.getElementById('rotateMode') as HTMLButtonElement,
  rebuild: document.getElementById('rebuild') as HTMLButtonElement,
  copyColor: document.getElementById('copyColor') as HTMLButtonElement,
  lightsBtn: document.getElementById('lightsBtn') as HTMLButtonElement,
  lights: document.getElementById('lights') as HTMLElement,
  sectionNote: document.getElementById('sectionNote') as HTMLElement,
  sectionBtn: document.getElementById('sectionBtn') as HTMLButtonElement,
  sectionPanel: document.getElementById('sectionPanel') as HTMLElement,
  sectionAxes: Array.from(document.querySelectorAll<HTMLButtonElement>('#sectionAxes button')),
  sectionAt: document.getElementById('sectionAt') as HTMLInputElement,
  sectionFrom: document.getElementById('sectionFrom') as HTMLInputElement,
  sectionRange: document.getElementById('sectionRange') as HTMLElement,
  sectionVal: document.getElementById('sectionVal') as HTMLOutputElement,
  sectionOff: document.getElementById('sectionOff') as HTMLButtonElement,
  maskRow: document.getElementById('maskRow') as HTMLElement,
  lightsReset: document.getElementById('lightsReset') as HTMLButtonElement,
  ghostBtn: document.getElementById('ghostBtn') as HTMLButtonElement,
  measureBtn: document.getElementById('measureBtn') as HTMLButtonElement,
  measureClear: document.getElementById('measureClear') as HTMLButtonElement,
  layersBtn: document.getElementById('layersBtn') as HTMLButtonElement,
  layers: document.getElementById('layers') as HTMLElement,
  layerList: document.getElementById('layerList') as HTMLElement,
  layersAll: document.getElementById('layersAll') as HTMLButtonElement,
  openKicad: document.getElementById('openKicad') as HTMLButtonElement,
  panel: document.getElementById('panel') as HTMLElement,
  status: document.getElementById('status') as HTMLElement,
  progress: document.getElementById('progress') as HTMLElement,
  progressBar: document.querySelector('#progress i') as HTMLElement,
  kicadNotice: document.getElementById('kicadNotice') as HTMLElement,
  kicadNoticeText: document.getElementById('kicadNoticeText') as HTMLElement,
  kicadDownload: document.getElementById('kicadDownload') as HTMLButtonElement,
  name: document.getElementById('name') as HTMLElement,
  dims: document.getElementById('dims') as HTMLElement,
  message: document.getElementById('message') as HTMLElement,
  loading: document.getElementById('loading') as HTMLElement,
  loadingText: document.getElementById('loadingText') as HTMLElement,
  loadingName: document.getElementById('loadingName') as HTMLElement,
  loadingTime: document.getElementById('loadingTime') as HTMLElement,
  loadingBar: document.getElementById('loadingBar') as HTMLElement,
  loadingBarFill: document.querySelector('#loadingBar i') as HTMLElement,
};

// 例外で黙って真っ白にならないよう、捕まえ損ねたエラーは画面に出す
const showError = (err: unknown) => {
  // 読み込み中の表示は消さない（読み込みの失敗は tryLoad と 'error' が消す。無関係な例外なら解析はそのまま続く）
  ui.message.textContent = `エラー: ${err instanceof Error ? err.message : String(err)}`;
  log(`エラー: ${err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err)}`);
};

/** 拡張の出力パネル「JP STL Viewer」に書く（webview の中のことは、外から見る手段がこれしかない）*/
function log(message: string) {
  vscode.postMessage({ type: 'log', message });
}
window.addEventListener('error', (e) => showError(e.error ?? e.message));
window.addEventListener('unhandledrejection', (e) => showError(e.reason));

const DEFAULT_CONFIG: Config = { creaseAngle: 30, floatRatio: 0.05, periodicRedraw: true, cadQuality: 'normal' };
let config: Config = { ...DEFAULT_CONFIG };
let look: Look = { ...DEFAULT_LOOK };
let lastData: Uint8Array | null = null;
let hasModel = false;
let stlHasColors = false; // 読み込んだファイルに色が埋め込まれているか（STL はヘッダの COLOR=、3MF はフィラメント・材質、GLB は材質の色）
let layers: GlbLayers | null = null; // 読み込んだ基板の層の分け方（STL / 3MF は null）
let palette: StlPalette | null = null; // 読み込んだファイルの色の一覧と、三角形ごとの色の番号
let isGltf = false; // .glb / .gltf を開いている（GLTFLoader で読み、ファイルの材質で描ける）
let cad: CadKind | null = null; // 開いているファイルが STEP / IGES か（それ以外は null）
let occt: { js: string; wasm: Uint8Array } | null = null; // STEP / IGES を読む OpenCascade（cad のときだけ届く）
let gltfModel: GltfModel | null = null; // 読み込んだ glTF（STL / 3MF / 基板は null）
let lastResources: Record<string, Uint8Array> | undefined; // glTF が参照する外部ファイル（拡張が読んで添える）
let lastMissing: string[] = []; // glTF が参照しているのに見つからなかったファイル
// 材質のプリセットで glTF を描くときの材質。ファイルの材質ごとに 1 つ作って使い回す
const presetMaterials = new Map<THREE.Material, THREE.MeshPhysicalMaterial>();
let viewSaveTimer: ReturnType<typeof setTimeout> | undefined;
let contextLost = false;
let receivedLoad = false; // この webview で最初の load を受け取ったか
const CONTEXT_LOST_MESSAGE = 'GPU の描画が途切れました。復帰を待っています…';
let contextRestoreTimer: ReturnType<typeof setTimeout> | undefined;

// 前の版（git の前の版を重ねて見比べる）。ViewState には覚えない（再読込・タブの切り替えで消えてよい）
const ghostPrevMat = new THREE.MeshStandardMaterial({
  color: GHOST_PREV_COLOR, roughness: 0.8, metalness: 0, side: THREE.DoubleSide, transparent: true, opacity: GHOST_OPACITY, depthWrite: false,
});
// 重ねている間の、glTF の今の版のメッシュに使う材質（STL / 3MF は modelMat を緑にして使う）
const ghostCurMat = new THREE.MeshStandardMaterial({
  color: GHOST_CUR_COLOR, roughness: 0.8, metalness: 0, side: THREE.DoubleSide, transparent: true, opacity: GHOST_OPACITY, depthWrite: false,
});
/** 重ねている前の版。group は content の子（userData.ghost）。glTF のときは gltf に読み込み結果を持つ */
let ghost: { group: THREE.Group; gltf: GltfModel | null; ref: string } | null = null;
let ghostSeq = 0;               // 重ねる・消すたびに進める。解析中の古い結果を捨てる目印
let ghostRequesting = false;    // ボタンで頼んで、届く・重ね終わるのを待っている
let ghostToken = 0;             // ボタンで頼むたびに進める（押し直しの見分け）

/** ファイルに埋め込まれた色の一覧（多い順）と、三角形ごとの色の番号 */
interface StlPalette {
  colors: string[];   // 元の色（"#rrggbb"。5 ビットの値を 8 ビットに広げたもの）
  shares: number[];   // 表面積に対する割合
  faceColor: Uint16Array;
  overlayFaceColor: Uint16Array | null; // 重ねる層（半透明のレジストなど）の三角形ごとの色の番号。同じ colors を指す
}

/** 色ごとの表面積を測り、多い順に並べた色の一覧にする。positions は三角形ごとに 3 頂点 */
function makePalette(
  colors: string[],
  raw: Uint16Array,
  positions: ArrayLike<number>,
  overlay: { faceColor: Uint16Array; positions: ArrayLike<number> } | null,
): StlPalette {
  const counts = new Array<number>(colors.length).fill(0); // 色ごとの表面積
  let total = 0;
  // 本体と重ねる層の両方の三角形を数える（レジストの色も色パネルに出す）
  const add = (face: Uint16Array, pos: ArrayLike<number>) => {
    for (let f = 0; f < face.length; f++) {
      const o = f * 9;
      const ux = pos[o + 3] - pos[o], uy = pos[o + 4] - pos[o + 1], uz = pos[o + 5] - pos[o + 2];
      const vx = pos[o + 6] - pos[o], vy = pos[o + 7] - pos[o + 1], vz = pos[o + 8] - pos[o + 2];
      const area = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
      total += area;
      counts[face[f]] += area;
    }
  };
  add(raw, positions);
  if (overlay) add(overlay.faceColor, overlay.positions);
  // 多い順に並べ直す（パネルの上ほど面積の大きい色）
  const order = counts.map((_, k) => k).sort((a, b) => counts[b] - counts[a]);
  const rank = new Uint16Array(counts.length);
  order.forEach((k, r) => (rank[k] = r));
  return {
    colors: order.map((k) => colors[k]),
    shares: order.map((k) => counts[k] / Math.max(total, 1e-12)),
    faceColor: raw.map((k) => rank[k]),
    overlayFaceColor: overlay && overlay.faceColor.map((k) => rank[k]),
  };
}

/** 色の置き換え（look.colorMap）を反映して、頂点色を塗り直す */
function applyStlColors() {
  const geom = model.geometry;
  if (!palette || geom.attributes.position.count !== palette.faceColor.length * 3) {
    return;
  }
  const c = new THREE.Color();
  const linear = palette.colors.map((hex) => c.set(look.colorMap[hex] ?? hex).toArray() as number[]);
  const paint = (g: THREE.BufferGeometry, face: Uint16Array) => {
    const arr = new Float32Array(face.length * 9);
    face.forEach((k, f) => {
      const [r, gg, b] = linear[k];
      for (let v = 0; v < 3; v++) {
        arr.set([r, gg, b], f * 9 + v * 3);
      }
    });
    g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  };
  paint(geom, palette.faceColor);
  const of = palette.overlayFaceColor;
  if (of && overlay.geometry.attributes.position?.count === of.length * 3) {
    paint(overlay.geometry, of);
  }
  requestRaster();
}

/** 色パネルに、ファイルの色ごとの行（ピッカー・16 進・元の色と割合・元に戻す）を作る。読み込むたびに作り直す */
function buildStlColorRows() {
  ui.stlColors.replaceChildren();
  if (!palette) {
    return;
  }
  palette.colors.forEach((orig, k) => {
    const row = document.createElement('div');
    row.className = 'stlColorRow';
    row.innerHTML = `<input type="color"><input type="text" maxlength="7" spellcheck="false">
<span class="orig" title="ファイルの元の色と、表面積に対する割合"><i></i>${orig} ${Math.max(palette!.shares[k] * 100, 0.1).toFixed(1)}%</span>
<button title="元の色に戻す">↺</button>`;
    (row.querySelector('.orig i') as HTMLElement).style.background = orig;
    const [picker, text] = Array.from(row.querySelectorAll('input'));
    const set = (hex: string) => {
      const map = { ...look.colorMap };
      if (hex === orig) {
        delete map[orig];
      } else {
        map[orig] = hex;
      }
      setLook({ colorMap: map });
      applyStlColors();
    };
    picker.addEventListener('input', () => set(picker.value));
    text.addEventListener('input', () => {
      const v = text.value.trim();
      const hex = v.startsWith('#') ? v : `#${v}`;
      if (/^#[0-9a-fA-F]{6}$/.test(hex)) {
        set(hex.toLowerCase());
      }
    });
    text.addEventListener('blur', () => (text.value = look.colorMap[orig] ?? orig));
    row.querySelector('button')!.addEventListener('click', () => set(orig));
    ui.stlColors.append(row);
  });
  syncStlColorRows();
}

/** 行の値を look.colorMap に合わせる（入力中の欄は触らない） */
function syncStlColorRows() {
  if (!palette) {
    return;
  }
  ui.stlColors.querySelectorAll<HTMLElement>('.stlColorRow').forEach((row, k) => {
    const orig = palette!.colors[k];
    const cur = look.colorMap[orig] ?? orig;
    const [picker, text] = Array.from(row.querySelectorAll('input'));
    picker.value = cur;
    if (document.activeElement !== text) {
      text.value = cur;
    }
    row.classList.toggle('changed', cur !== orig);
  });
}

// ---- レンダラ ----
// 「描けているのに画面に出ない（背景だけに見える）」対策:
// alpha: false で canvas を不透明にし、透けて後ろが見える余地をなくす（後ろの縞が見えたら合成の問題と言い切れる）。
// preserveDrawingBuffer: true で、合成側が絵を取り直しに来ても最後に描いた絵が残っているようにする
const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, preserveDrawingBuffer: true });
renderer.setPixelRatio(window.devicePixelRatio);
// PBR Neutral はフィラメントの色を崩さずにハイライトだけ丸める（ACES ほど彩度が落ちない）
renderer.toneMapping = THREE.NeutralToneMapping;
renderer.toneMappingExposure = 1.15;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.localClippingEnabled = true; // 断面（材質の clippingPlanes）を効かせる。平面を持たない材質には影響しない

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(FOV, 1, 0.1, 10000);
// マウスの回転は 2 通り（look.rotateMode で切り替える）。両方を作っておき、使う方だけ enabled にする。
// 注視点は同じ Vector3 を共有するので、切り替えても注視点は変わらない
// 自由回転: クォータニオンで回転を積むので、裏返しでも極で止まらずどの向きにも同じように回せる（水平は傾く）
const trackball = new TrackballControls(camera, canvas);
trackball.rotateSpeed = 3; // 画面の端から端までのドラッグでほぼ 1 周（OrbitControls と同じ手応え）
// 慣性は付けない。Trackball の慣性は止める公開 API が無く、全体表示の後も視点が流れてしまう
trackball.staticMoving = true;
trackball.keys = ['', '', '']; // A/S/D でドラッグの操作を切り替える機能は使わない（入力欄への入力でも反応するため）
// ターンテーブル: 上方向（ワールドの +Y）を固定して回す。水平が傾かない。camera.up は常に (0,1,0) に保つ
// （OrbitControls は作った時点の camera.up を上方向として覚える。作る時点の camera.up は既定の (0,1,0)）
const orbit = new OrbitControls(camera, canvas);
orbit.target = trackball.target;
orbit.enabled = false;
let controls: TrackballControls | OrbitControls = trackball;

// ---- 環境光：RoomEnvironment（スタジオ風の部屋）を PMREM に焼いて IBL にする ----
// 焼いた結果は GPU 上にしか無いので、コンテキストを失ったら焼き直す
let envTarget: THREE.WebGLRenderTarget | null = null;
function bakeEnvironment() {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const target = pmrem.fromScene(room, 0.04);
  room.dispose();
  pmrem.dispose();
  envTarget?.dispose();
  envTarget = target;
  scene.environment = target.texture;
}
bakeEnvironment();

// 背景は単色。床は霧で背景色に溶かし、床の縁（地平線）を見せない
const backgroundColor = new THREE.Color(BACKGROUNDS[DEFAULT_LOOK.background].background); // 見た目が届く前に塗っても黒くならないように
scene.background = backgroundColor;
const fog = new THREE.Fog(backgroundColor, 1, 2);
scene.fog = fog;

// ---- ライト：影を落とすポイント光源（キー）＋床下からの補助光（残りの光は IBL）----
// 平行光より距離の減衰で面ごとの明るさに差が付き、形が読み取りやすい
const keyLight = new THREE.PointLight(0xffffff, 0, 0, 2);
keyLight.castShadow = true;
keyLight.shadow.mapSize.set(2048, 2048);
keyLight.shadow.radius = 5;
scene.add(keyLight);

// 補助光は影を落とさないので床に遮られず、モデルの底面・裏側に届く。
// 床は上向きの片面なので下からの光では明るくならず、床下に回り込めば床は見えない
const fillLight = new THREE.PointLight(0xffffff, 0, 0, 2);
scene.add(fillLight);

// カメラに付けた弱い点光源（影なし）。どこから見ても見ている側の暗がりを少し持ち上げる。
// 子の光源を描かせるため、カメラもシーンに入れる
const camLight = new THREE.PointLight(0xffffff, 0, 0, 2);
camera.add(camLight);
scene.add(camera);

// ---- 床とモデル ----
const floorMat = new THREE.MeshStandardMaterial({ roughness: 0.92, metalness: 0 });
const floor = new THREE.Mesh(new THREE.CircleGeometry(1, 128).rotateX(-Math.PI / 2), floorMat);
floor.receiveShadow = true;
scene.add(floor);

// 両面にしておく（穴の空いた STL でも裏側が抜けて見えないように）
const modelMat = new THREE.MeshPhysicalMaterial({ side: THREE.DoubleSide });
const model = new THREE.Mesh(new THREE.BufferGeometry(), modelMat);
model.castShadow = true;
model.receiveShadow = true;
// 置いたモデル全体（STL / 3MF / 基板は model、glTF は読み込んだシーン）を入れる。床から浮かせるのはこのグループ
const content = new THREE.Group();
content.add(model);
scene.add(content);

// 重ねる層（半透明のレジストなど）。model の子にして、浮かせた位置がそのまま効くようにする。
// 影は落とさず（半透明の膜が本体に影を作らない）、深度も書かない（下の銅が透けて見えるように）
const overlayMat = new THREE.MeshPhysicalMaterial({ side: THREE.DoubleSide, transparent: true, depthWrite: false });
const overlay = new THREE.Mesh(new THREE.BufferGeometry(), overlayMat);
overlay.castShadow = false;
overlay.receiveShadow = true;
overlay.visible = false;
model.add(overlay);

// 断面の切り口（ふた）。content の子にして、ピン・計測がモデルと同じように当たるようにする
const capMat = new THREE.MeshStandardMaterial({ roughness: 0.9, metalness: 0, side: THREE.DoubleSide });
// 基板の銅・ビアの切り口。内層の銅は板の中に埋まって切り口が重なるので、手前に寄せて板より上に見せる
const capMetalMat = capMat.clone();
capMetalMat.polygonOffset = true;
capMetalMat.polygonOffsetFactor = -1;
capMetalMat.polygonOffsetUnits = -4;
// glTF は部品ごとに 1 つのメッシュ（ピンに部品名を付けるため）、基板は金属とそれ以外の 2 つ、ほかは全体で 1 つ。メッシュは使い回す（面の印が元のメッシュを覚えているため）
const cap = new THREE.Group();
cap.visible = false;
content.add(cap);

// ---- 長さの計測（画面に重ねる定規）----
// レイを当てる対象（計測と印で同じ絞り込みを使う）
/** marks.overlay（面の塗り。userData.overlay が付いたグループ）の中の物か */
function inMarksOverlay(o: THREE.Object3D): boolean {
  for (let p: THREE.Object3D | null = o; p; p = p.parent) {
    if (p.userData.overlay === true) {
      return true;
    }
  }
  return false;
}
/** 前の版（userData.ghost が付いたグループ）の中の物か。当たり判定・計測・印の対象にしない */
function inGhost(o: THREE.Object3D): boolean {
  for (let p: THREE.Object3D | null = o; p; p = p.parent) {
    if (p.userData.ghost === true) {
      return true;
    }
  }
  return false;
}
const isPickable = (o: THREE.Object3D) => o !== overlay && !inMarksOverlay(o) && !inGhost(o);
const measure = new Measure(canvas, camera, content, isPickable, () => {
  if (measure.active && marks.tool !== 'none') {
    marks.setTool('none'); // 計測と描く道具は同時に使わない（計測の線は残る）
  }
  ui.measureBtn.classList.toggle('active', measure.active);
  ui.measureClear.hidden = !measure.hasSegments;
  requestMeasureDraw();
  scheduleViewSave();
});

// ---- 印（Claude の点など。2D の canvas に重ねる）----
// content のローカル座標とファイルの CAD の軸の関係（axes.ts）。origin は読み込みのたびに更新する
let axesOrigin: Vec3 = [0, 0, 0];
let pointUi: PointUi | null = null;
let claudeMarkList: ClaudeMark[] = []; // 届いている Claude の印（一覧の表示用。描くのは marks）
let pointMemo = '';                    // 「全体への指示」の欄の文字（欄を開く前でも ViewState に残す）
let userMarksSnapshot: UserMark[] = []; // ViewState に覚える描き込みの写し。Marks の onChange のときだけ取り直す（視点を回すたびに深い写しを作らない）
const marks = new Marks(
  canvas,
  camera,
  content,
  () => ({ kind: isGltf ? 'gltf' : 'file', origin: axesOrigin }),
  // 撮影の直前の描き直し。1 回では影・陰りが落ち着かないことがあるので続けて描く（F3。waitSettled と組）
  () => {
    resize(); // 大きさが変わった直後でも、canvas の実寸と見た目の比をそろえてから描く
    if (!contextLost) {
      for (let i = 0; i < SETTLE_RENDERS; i++) {
        composer.render();
      }
    }
  },
  {
    pickable: isPickable,
    partOf: partNameOf,
    onChange: () => {
      userMarksSnapshot = marks.getUserMarks();
      pointUi?.refresh(userMarksSnapshot); // 同じ写しを渡す（打鍵のたびに getUserMarks を 2 回取らない）
      requestMeasureDraw();
      scheduleViewSave();
    },
    // 面の塗りの描き直しは描画ループの予約に乗せる（撮影の直前は renderNow が別に描く）
    requestRender: () => {
      rasterDirty = true;
    },
  },
);

// 面の塗り（marks.overlay）は content に常駐させる。モデルの入れ替え（STL の読み直し・glTF の root の入れ替え）は
// content の子の model・g.root だけを触るので、overlay は残る。当たり判定は isPickable、全体表示・外接箱は g.root と
// model のジオメトリだけから測る、部品の一覧は gltfModel.parts、三角形の数は読んだ形から数えるので、overlay は混ざらない
content.add(marks.overlay);

/** 当たった Object3D から、部品パネルの部品名をたどる。部品の無いファイル（STL・3MF・基板・部品 1 つの glTF）は undefined */
function partNameOf(o: THREE.Object3D): string | undefined {
  if (typeof o.userData.capPart === 'string') {
    return o.userData.capPart; // 断面の切り口
  }
  if (!gltfModel || gltfModel.parts.length < 2) {
    return undefined;
  }
  for (let p: THREE.Object3D | null = o; p; p = p.parent) {
    const part = gltfModel.parts.find((x) => x.object === p);
    if (part) {
      return part.label;
    }
  }
  return undefined;
}

// ---- ポストプロセス：MSAA ＋ GTAO（隅や接地部の陰り）----
const composer = new EffectComposer(
  renderer,
  new THREE.WebGLRenderTarget(1, 1, { samples: 4, type: THREE.HalfFloatType }),
);
composer.addPass(new RenderPass(scene, camera));
const gtao = new GTAOPass(scene, camera, 1, 1);
gtao.blendIntensity = 0.8;
composer.addPass(gtao);
clipGtao();

/**
 * AO の法線・深度の描画でもモデルを断面で切る（切らないと、切り落とした部分の陰りが切り口や床に乗る）。
 * 上書き材質は 1 つなので、そのまま平面を付けると床と切り口まで切れる。
 * 切っているときだけ、モデル（平面あり）と、床・切り口（平面なし）の 2 回に分けて描く
 */
function clipGtao() {
  type RenderOverride = (r: THREE.WebGLRenderer, m: THREE.Material, ...rest: unknown[]) => void;
  const pass = gtao as unknown as { _renderOverride?: RenderOverride; normalMaterial: THREE.Material };
  const original = pass._renderOverride;
  if (!original) {
    return; // three の作りが変わった。陰りは切る前の形のままになるが、描画は続ける
  }
  pass._renderOverride = function (r, material, ...rest) {
    if (clipPlanes.length === 0 || material !== pass.normalMaterial) {
      original.call(this, r, material, ...rest);
      return;
    }
    const capShown = cap.visible;
    const others = content.children.filter((o) => o !== cap && o.visible);
    const { autoClear } = r;
    const { background } = scene;
    const { autoUpdate } = r.shadowMap;
    try {
      floor.visible = false;
      cap.visible = false;
      material.clippingPlanes = clipPlanes;
      original.call(this, r, material, ...rest);

      floor.visible = true;
      cap.visible = capShown;
      for (const o of others) o.visible = false;
      material.clippingPlanes = null;
      r.autoClear = false;
      r.shadowMap.autoUpdate = false; // 影は法線の描画では使わない
      scene.background = null;        // 背景色があると、1 回目に描いた深度まで消される
      scene.overrideMaterial = material;
      r.render(scene, camera);
    } finally {
      scene.overrideMaterial = null;
      scene.background = background;
      r.shadowMap.autoUpdate = autoUpdate;
      r.autoClear = autoClear;
      material.clippingPlanes = null;
      floor.visible = true;
      cap.visible = capShown;
      for (const o of others) o.visible = true;
    }
  };
}
composer.addPass(new OutputPass());

// ---- STL / 3MF の読み込みと配置 ----
let radius = 1;
let modelTop = 0; // 床に置いたモデルの高さ（mm）。全体表示の注視点に使う
let lightDist = 1; // ライトからモデル中心までの距離（layoutScene で決める）

/** 前に読んだ glTF を外して捨てる */
function clearGltf() {
  if (!gltfModel) {
    return;
  }
  disposeGltf(gltfModel);
  gltfModel = null;
  gltfTriangles = null;
  for (const m of presetMaterials.values()) m.dispose();
  presetMaterials.clear();
}

/** 解析済みの形（parse.ts。向きと法線は直してある）を画面に置く */
function loadModel(parsed: ParsedModel, fit: boolean) {
  clearGhost(false); // 今のファイルが読み直されたら前の版の重ねは消す（この後の applyLook が材質を戻す）
  const geom = fromGeomData(parsed.geom);
  const overGeom = parsed.overlay ? fromGeomData(parsed.overlay.geom) : null;
  geom.computeBoundingBox();
  const box = geom.boundingBox!;
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  // 床（Y=0）に接地させ、XZ は原点中心に。
  // 移動量は先に取っておく: translate は boundingBox を計算し直して box（同じオブジェクト）を書き換えるので、
  // 後から box.min.y を読むと 0 になり、重ねる層が縦に動かない（裏に部品がある基板でレジストが部品の高さぶん浮く）
  const shift = new THREE.Vector3(-center.x, -box.min.y, -center.z);
  geom.translate(shift.x, shift.y, shift.z);
  axesOrigin = [shift.x, shift.y, shift.z]; // 印の CAD 座標 → ローカル座標の移動量
  geom.computeBoundingSphere();
  // 重ねる層は本体と同じ量だけ動かす（本体と同じ位置に重なるように）
  overGeom?.translate(shift.x, shift.y, shift.z);

  clearGltf();
  model.visible = true;
  model.geometry.dispose();
  model.geometry = geom;
  modelTop = size.y;
  overlay.geometry.dispose();
  overlay.geometry = overGeom ?? new THREE.BufferGeometry();
  overlay.visible = overGeom !== null;
  radius = Math.max(geom.boundingSphere!.radius, 1e-3);
  hasModel = true;
  pointUi?.setEnabled(true);
  palette = parsed.colors && makePalette(
    parsed.colors.colors,
    parsed.colors.faceColor,
    geom.attributes.position.array,
    parsed.overlay && overGeom && { faceColor: parsed.overlay.faceColor, positions: overGeom.attributes.position.array },
  );
  stlHasColors = palette !== null;
  layers = parsed.layers;
  boardIndex = null;
  applyStlColors();
  buildStlColorRows();
  buildLayerRows();
  applyLayerVisibility(false);
  applyLook();

  layoutScene();
  syncSectionUi(); // 断面のスライダーの範囲を新しいモデルに合わせる
  if (fit) {
    fitView();
  }

  // 表示は CAD の軸で（ファイルの X × Y × Z）
  const tris = geom.attributes.position.count / 3;
  ui.dims.textContent = `${size.x.toFixed(2)} × ${size.z.toFixed(2)} × ${size.y.toFixed(2)} mm ・ ${tris.toLocaleString()} 三角形`;
  ui.message.textContent = '';
  ui.kicadNotice.hidden = true; // モデルが読めたので KiCad の案内は要らない
  requestRaster();
}

/** 読み込んだ glTF を画面に置く。床に接地させ、XZ は原点中心に */
function loadGltfModel(g: GltfModel, fit: boolean) {
  clearGhost(false); // 今のファイルが読み直されたら前の版の重ねは消す
  clearGltf();
  // STL 用のメッシュは空にして隠す（計測・層の処理が古い形を見ないように）
  model.geometry.dispose();
  model.geometry = new THREE.BufferGeometry();
  model.visible = false;
  overlay.geometry.dispose();
  overlay.geometry = new THREE.BufferGeometry();
  overlay.visible = false;

  const box = new THREE.Box3().setFromObject(g.root);
  if (box.isEmpty()) {
    throw new Error('glTF の大きさを測れません（頂点がありません）');
  }
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  g.root.position.set(-center.x, -box.min.y, -center.z);
  axesOrigin = g.root.position.toArray() as Vec3;
  content.add(g.root);
  gltfModel = g;
  radius = Math.max(box.getBoundingSphere(new THREE.Sphere()).radius, 1e-3);
  modelTop = size.y;
  hasModel = true;
  pointUi?.setEnabled(true);
  palette = null;
  stlHasColors = true; // プリセットで描くときに「ファイルの色を使う」を選べる
  layers = null;
  applyStlColors();
  buildStlColorRows();
  buildLayerRows();
  applyLayerVisibility(false);
  applyLook();

  layoutScene();
  syncSectionUi();
  if (fit) {
    fitView();
  }

  // 表示は CAD の軸で（glTF は Y 上向きなので、three の X, -Z, Y がファイルを Z 上向きに見たときの X, Y, Z）
  const notes = [
    g.parts.length >= 2 ? `${g.parts.length} 部品` : '',
    g.textured ? 'テクスチャあり' : '',
  ].filter(Boolean).join(' ・ ');
  ui.dims.textContent = `${size.x.toFixed(2)} × ${size.z.toFixed(2)} × ${size.y.toFixed(2)} mm ・ ${g.triangles.toLocaleString()} 三角形${notes ? ` ・ ${notes}` : ''}`;
  ui.message.textContent = lastMissing.length ? `見つからないファイルがあります: ${lastMissing.join(', ')}` : '';
  ui.kicadNotice.hidden = true;
  requestRaster();
}

/** 隠してある層か（look.hiddenLayers は key で持つので、再読込で層の並びが変わっても効く） */
function isLayerHidden(key: string) {
  return !!look.hiddenLayers?.includes(key);
}

/** 層パネルに出す項目。基板は層、glTF は部品（2 つ以上あるとき）。どちらも無ければ null */
function layerItems(): { key: string; label: string }[] | null {
  if (gltfModel) {
    return gltfModel.parts.length >= 2 ? gltfModel.parts : null;
  }
  return layers ? layers.list : null;
}

/** 層パネルのチェックボックスを作り直す。層が無い（STL / 3MF）ときはボタンごと隠す */
function buildLayerRows() {
  ui.layerList.replaceChildren();
  const items = layerItems();
  ui.layersBtn.hidden = !items;
  // glTF では同じパネルで部品を切り替える
  const asParts = !!gltfModel || cad !== null;
  ui.layersBtn.textContent = asParts ? '部品' : '層';
  ui.layersBtn.title = gltfModel
    ? '部品（glTF のノード）ごとに表示・非表示を切り替える'
    : cad !== null
      ? '部品（STEP / IGES の形状や色のまとまり）ごとに表示・非表示を切り替える'
      : '基板の層（部品・シルク・銅など）を表示・非表示にする';
  ui.layersAll.title = asParts ? '隠した部品をすべて表示する' : '隠した層をすべて表示する';
  if (!items) {
    ui.layers.hidden = true;
    ui.layersBtn.classList.remove('active');
    return;
  }
  for (const l of items) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.dataset.key = l.key;
    box.checked = !isLayerHidden(l.key);
    box.addEventListener('change', () => {
      const hidden = new Set(look.hiddenLayers ?? []);
      if (box.checked) {
        hidden.delete(l.key);
      } else {
        hidden.add(l.key);
      }
      setLook({ hiddenLayers: [...hidden] });
      applyLayerVisibility();
    });
    const label = document.createElement('label');
    label.append(box, ` ${l.label}`);
    ui.layerList.append(label);
  }
}

/** 部品・層のチェックボックスの見た目を、隠している key の集合に合わせる（手で切り替えたときと parts の op で共通） */
function syncLayerChecks(hidden: ReadonlySet<string>) {
  for (const box of Array.from(ui.layerList.querySelectorAll<HTMLInputElement>('input'))) {
    box.checked = !hidden.has(box.dataset.key ?? '');
  }
}

/** 隠した層の三角形を外すインデックスを本体と重ねる層に張る（ジオメトリは作り直さない）。何も隠さないときは外して元どおり */
function applyLayerVisibility(notify = true) {
  applyLayerVisibilityBody();
  // STL の層の切り替えはインデックスを張り替えるので、面の塗りを拾い直させる（表示を当てた後に）。
  // glTF の部品の切り替えでは呼ばない（塗りの visible は元のメッシュの表示に連動し、2D の札は applyLayerVisibilityBody が描き直しを予約する）。
  // 読み込み中（loadModel / loadGltfModel の途中）は読み込みの後で modelChanged を呼ぶので知らせない
  if (notify) {
    if (section) {
      gltfTriangles = null;
      boardIndex = null;
      updateClipPlanes(); // 隠した部品の切り口も消す
    }
    if (!gltfModel) {
      marks.modelChanged();
    }
  }
}

function applyLayerVisibilityBody() {
  if (gltfModel) {
    // glTF は部品のノードごと隠す
    for (const p of gltfModel.parts) {
      p.object.visible = gltfModel.parts.length < 2 || !isLayerHidden(p.key);
    }
    requestMeasureDraw();
    requestRaster();
    return;
  }
  const apply = (geom: THREE.BufferGeometry, faces: Uint8Array | Uint16Array | null) => {
    const count = geom.attributes.position?.count ?? 0;
    // 三角形の数が合わない（想定外の並び）ときは、ずれた表示にならないよう全部見せる
    if (!layers || !faces || faces.length * 3 !== count) {
      geom.setIndex(null);
      return;
    }
    const hide = layers.list.map((l) => isLayerHidden(l.key));
    if (!hide.some(Boolean)) {
      geom.setIndex(null);
      return;
    }
    let shown = 0;
    for (let t = 0; t < faces.length; t++) {
      if (!hide[faces[t]]) shown++;
    }
    const index = new Uint32Array(shown * 3);
    let o = 0;
    for (let t = 0; t < faces.length; t++) {
      if (hide[faces[t]]) continue;
      index[o++] = t * 3;
      index[o++] = t * 3 + 1;
      index[o++] = t * 3 + 2;
    }
    geom.setIndex(new THREE.BufferAttribute(index, 1));
  };
  apply(model.geometry, layers?.face ?? null);
  apply(overlay.geometry, layers?.overlayFace ?? null);
  requestRaster();
}

/** モデルの大きさに合わせてライト・影・床・AO の半径を決め直す */
function layoutScene() {
  const r = radius;
  // 大きさに比例して浮かせる＝どの大きさでも画面上の浮き具合と影の離れ方がそろう
  const lift = r * config.floatRatio;
  content.position.y = lift;
  const target = new THREE.Vector3(0, lift + r * 0.5, 0);

  const d = r * KEY_DIST;
  lightDist = d;
  keyLight.position.copy(target).addScaledVector(KEY_DIR, d);
  const cam = keyLight.shadow.camera;
  cam.near = r * 0.2;
  cam.far = r * 40; // 床に長く伸びる影まで撮る
  cam.updateProjectionMatrix();
  keyLight.shadow.bias = -0.0005;
  keyLight.shadow.normalBias = r * 0.003;

  fillLight.position.copy(target).addScaledVector(FILL_DIR, d);
  applyLights();

  floor.scale.setScalar(r * FLOOR_RADIUS);
  floor.position.y = -r * 0.0005; // モデル底面と同じ高さだと Z ファイティングする

  camera.near = r * 0.01;
  camera.far = r * 400;
  camera.updateProjectionMatrix();

  gtao.updateGtaoMaterial({ radius: r * 0.12, distanceExponent: 1.5, thickness: r * 0.05, scale: 1 });
  updateClipPlanes(); // content の位置（lift）が変わると、断面のワールド座標の平面も動く
}

/** ターンテーブルの上方向。camera.up はこの向きに保つ */
const WORLD_UP = new THREE.Vector3(0, 1, 0);
/** 真上・真下から見るときに倒す角度（rad）。OrbitControls が極で止める角度（1e-6）より大きく、目では分からない程度 */
const POLE_TILT = 1e-3;

/**
 * ターンテーブルで置く向き。dir は注視点からカメラへの向き（長さ 1）、screenUp は画面の上にしたい向き。
 * 真上・真下から見るときは上方向（+Y）が視線と平行で画面の上向きが決まらないので、
 * screenUp の側に少しだけ視線を倒し、screenUp が画面の上に来るようにする
 */
function turntableDir(dir: THREE.Vector3, screenUp: THREE.Vector3): THREE.Vector3 {
  if (Math.abs(dir.y) < Math.cos(POLE_TILT)) {
    return dir.clone();
  }
  const h = new THREE.Vector3(screenUp.x, 0, screenUp.z);
  if (h.lengthSq() < 1e-12) {
    return dir.clone();
  }
  h.normalize();
  // 上から見るなら screenUp の反対側に、下から見るなら screenUp の側にカメラをずらすと、視線が screenUp の側へ傾く
  const s = Math.sign(dir.y);
  return new THREE.Vector3(0, s * Math.cos(POLE_TILT), 0).addScaledVector(h, -s * Math.sin(POLE_TILT));
}

/** いまの見え方（見る向きと画面の上向き）をできるだけ保ったまま、上方向を +Y に戻す＝水平にする */
function levelCamera() {
  camera.updateMatrixWorld(true);
  const screenUp = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.getWorldQuaternion(new THREE.Quaternion()));
  const offset = camera.position.clone().sub(controls.target);
  const dist = offset.length();
  if (dist > 0) {
    camera.position.copy(controls.target).addScaledVector(turntableDir(offset.normalize(), screenUp), dist);
  }
  camera.up.copy(WORLD_UP);
  camera.lookAt(controls.target);
}

/** 回転の方式を look.rotateMode に合わせる。ターンテーブルに変えたときは水平に戻す */
function applyRotateMode() {
  const mode: RotateMode = look.rotateMode === 'trackball' ? 'trackball' : 'turntable';
  const next = mode === 'trackball' ? trackball : orbit;
  ui.rotateMode.textContent = mode === 'trackball' ? '回転: 自由' : '回転: 水平';
  ui.rotateMode.title = mode === 'trackball'
    ? 'いまは自由回転（どの向きにも回せるが、水平が傾く）。押すと水平を保つ回転に切り替えて水平に戻す（R）'
    : 'いまは水平を保つ回転（ターンテーブル。真上・真下を越えては回らない）。押すと自由回転に切り替える（R）';
  if (next === controls) {
    return;
  }
  controls.enabled = false;
  next.enabled = true;
  controls = next;
  if (mode === 'turntable') {
    levelCamera();
  }
  controls.update();
  onCameraChange();
}

function fitView() {
  const target = new THREE.Vector3(0, content.position.y + modelTop * 0.45, 0);
  const dist = (radius / Math.sin(THREE.MathUtils.degToRad(FOV / 2))) * 1.35;
  camera.position.copy(target).addScaledVector(VIEW_DIR, dist);
  camera.up.set(0, 1, 0); // 自由回転で傾いた上方向を戻す
  controls.target.copy(target);
  controls.update();
  onCameraChange();
}

/** 点光源の照度 = 光度 / 距離² なので、モデル中心でスライダーの照度になるよう光度を決める */
function applyLights() {
  const d2 = lightDist * lightDist;
  keyLight.intensity = look.keyLight * d2;
  fillLight.intensity = look.fillLight * d2;
  scene.environmentIntensity = look.envLight;
  applyCamLight();
}

/** カメラの光は注視点での照度がスライダーの値になるよう、カメラから注視点までの距離で決める */
function applyCamLight() {
  const d = camera.position.distanceTo(controls.target);
  camLight.intensity = look.camLight * d * d;
}

// ---- 見た目（材質・色・背景・ライト）----
function applyLook() {
  applyLights();
  applyRotateMode();
  const fileMaterial = look.material === FILE_MATERIAL && isGltf;
  const useStlColor = stlHasColors && look.useStlColor;
  applyMaterial(modelMat, look.material, look.color, useStlColor);
  applyGltfMaterials();
  applyGhostLook(); // 前の版を重ねている間は、今の版の材質を半透明の緑に差し替える（プリセットを切り替えても毎回ここで当て直す）
  applyClipToMaterials(); // 材質が作り直された（プリセットの切り替え・読み込み）後でも断面が外れないように毎回付ける
  const capHex = capColor(fileMaterial || useStlColor);
  capMat.color.set(capHex);
  capMetalMat.color.set(capColor(fileMaterial || useStlColor, capHex));
  // ファイルの材質で描いているときは、色を選ぶ意味がない
  ui.colorBtn.disabled = fileMaterial;
  if (fileMaterial && !ui.colorPanel.hidden) {
    ui.colorPanel.hidden = true;
    ui.colorBtn.classList.remove('active');
  }
  // 重ねる層も同じプリセット・同じ単色（半透明は材質の opacity で効く）
  applyMaterial(overlayMat, look.material, look.color, useStlColor);
  overlayMat.transparent = true;
  overlayMat.depthWrite = false;
  // 表の銅のベタとレジストは厚み方向に 15 µm しか違わず、全体表示の深度の分解能（12 µm 前後）では
  // 銅が手前と判定されてレジストが消える。カメラ側へ寄せて描く（applyMaterial では触られないのでここで毎回入れる）
  overlayMat.polygonOffset = true;
  overlayMat.polygonOffsetFactor = -1;
  overlayMat.polygonOffsetUnits = -4;
  overlayMat.opacity = look.maskOpacity;
  const bg = BACKGROUNDS[look.background] ?? BACKGROUNDS[DEFAULT_LOOK.background];
  backgroundColor.set(bg.background);
  fog.color.set(bg.background); // Fog は色を複製して持つので、背景色とは別に更新する
  floorMat.color.set(bg.floor);
  document.body.dataset.theme = bg.dark ? 'dark' : 'light';

  ui.material.value = look.material;
  ui.color.value = look.color;
  ui.color.disabled = useStlColor;
  if (document.activeElement !== ui.colorHex) {
    ui.colorHex.value = look.color;
  }
  ui.colorHex.disabled = useStlColor;
  // ファイルの色で塗っているときは、ボタンの見本も「ファイルの色」と分かる斜線にする
  ui.swatch.style.background = useStlColor || fileMaterial
    ? 'repeating-linear-gradient(45deg, #999 0 3px, #ddd 3px 6px)'
    : look.color;
  ui.stlColor.checked = look.useStlColor;
  ui.stlColorWrap.hidden = !stlHasColors;
  // ファイルの色で塗っているときは、1 色のピッカーの代わりに色ごとの行を出す
  ui.colorRow.hidden = useStlColor;
  ui.stlColors.hidden = !useStlColor;
  syncStlColorRows();
  ui.background.value = look.background;
  for (const l of LIGHTS) {
    (document.getElementById(l.key) as HTMLInputElement).value = String(look[l.key]);
    (document.getElementById(`${l.key}Val`) as HTMLOutputElement).value = look[l.key].toFixed(2);
  }
  // 濃さのスライダーは重ねる層があるとき（KiCad 基板）だけ出す
  updateGhostUi(); // 読み込めたら「前の版」ボタンを押せるようにする
  ui.maskRow.hidden = !overlay.visible;
  (document.getElementById('maskOpacity') as HTMLInputElement).value = String(look.maskOpacity);
  (document.getElementById('maskOpacityVal') as HTMLOutputElement).value = look.maskOpacity.toFixed(2);
  requestRaster();
}

/**
 * glTF のメッシュの材質を決める。「ファイルの材質」なら読み込んだままの材質、プリセットならプリセットで描く。
 * プリセットで「ファイルの色を使う」なら、元の材質の色・テクスチャ・頂点色・透明度を引き継ぐ。
 * 凹凸（法線マップ）は形の一部なので、どちらでも引き継ぐ
 */
function applyGltfMaterials() {
  if (!gltfModel) {
    return;
  }
  const fileMaterial = look.material === FILE_MATERIAL;
  const fileColor = look.useStlColor;
  for (const mesh of gltfModel.meshes) {
    const file = mesh.userData.fileMaterial as THREE.Material | THREE.Material[];
    if (fileMaterial) {
      mesh.material = file;
      continue;
    }
    const toPreset = (orig: THREE.Material) => {
      let mat = presetMaterials.get(orig);
      if (!mat) {
        mat = new THREE.MeshPhysicalMaterial();
        presetMaterials.set(orig, mat);
      }
      const src = orig as THREE.MeshStandardMaterial;
      const before = `${!!mat.map}|${mat.vertexColors}|${mat.transparent}|${!!mat.normalMap}|${mat.alphaTest > 0}`;
      applyMaterial(mat, look.material, look.color, false);
      mat.side = orig.side;
      mat.normalMap = src.normalMap ?? null;
      if (src.normalScale) mat.normalScale.copy(src.normalScale);
      if (fileColor) {
        mat.color.copy(src.color ?? new THREE.Color(1, 1, 1));
        mat.sheenColor.copy(mat.color);
        mat.attenuationColor.copy(mat.color);
        mat.map = src.map ?? null;
        mat.vertexColors = orig.vertexColors;
        mat.transparent = orig.transparent;
        mat.opacity = orig.opacity;
        mat.alphaTest = orig.alphaTest;
        mat.depthWrite = orig.depthWrite;
      } else {
        mat.map = null;
        mat.transparent = false;
        mat.opacity = 1;
        mat.alphaTest = 0;
        mat.depthWrite = true;
      }
      // テクスチャ・頂点色・透明の有無でシェーダが変わるので、そのときだけ作り直させる（色の変更のたびには作り直さない）
      if (before !== `${!!mat.map}|${mat.vertexColors}|${mat.transparent}|${!!mat.normalMap}|${mat.alphaTest > 0}`) {
        mat.needsUpdate = true;
      }
      return mat;
    };
    mesh.material = Array.isArray(file) ? file.map(toPreset) : toPreset(file);
  }
}

function setLook(patch: Partial<Look>) {
  look = { ...look, ...patch };
  applyLook();
  vscode.postMessage({ type: 'look', look });
}

for (const [key, m] of Object.entries(MATERIALS)) {
  ui.material.add(new Option(m.label, key));
}
for (const [key, b] of Object.entries(BACKGROUNDS)) {
  ui.background.add(new Option(b.label, key));
}
ui.material.addEventListener('change', () => setLook({ material: ui.material.value }));
ui.color.addEventListener('input', () => setLook({ color: ui.color.value }));
ui.colorHex.addEventListener('input', () => {
  const v = ui.colorHex.value.trim();
  const hex = v.startsWith('#') ? v : `#${v}`;
  if (/^#[0-9a-fA-F]{6}$/.test(hex)) {
    setLook({ color: hex.toLowerCase() });
  }
});
ui.colorHex.addEventListener('blur', () => (ui.colorHex.value = look.color));
ui.stlColor.addEventListener('change', () => setLook({ useStlColor: ui.stlColor.checked }));
ui.background.addEventListener('change', () => setLook({ background: ui.background.value }));
ui.fit.addEventListener('click', fitView);
ui.rotateMode.addEventListener('click', toggleRotateMode);
function toggleRotateMode() {
  setLook({ rotateMode: look.rotateMode === 'trackball' ? 'turntable' : 'trackball' });
}
ui.rebuild.addEventListener('click', () => {
  // 描けているのに画面に出ないときは、タブを開き直すと直る。それと同じく webview ごと作り直してもらう
  saveViewNow(); // 作り直した側が state から視点と計測を戻す
  log('手動で作り直しを頼んだ');
  vscode.postMessage({ type: 'reinit', manual: true });
});
ui.copyColor.addEventListener('click', () => {
  // webview からはクリップボードに書けないことがあるので、拡張側に書かせる
  if (stlHasColors && look.useStlColor && palette) {
    const colors = palette.colors.map((from) => ({ from, to: look.colorMap[from] ?? from }));
    vscode.postMessage({ type: 'copyStlColors', colors });
  } else {
    vscode.postMessage({ type: 'copyColor', color: look.color });
  }
  ui.copyColor.textContent = 'コピーしました';
  setTimeout(() => (ui.copyColor.textContent = '色をコピー'), 1200);
});

/** パネル（色・ライト）は同時に 1 つだけ開く */
const popovers: [HTMLButtonElement, HTMLElement][] = [
  [ui.colorBtn, ui.colorPanel],
  [ui.lightsBtn, ui.lights],
  [ui.sectionBtn, ui.sectionPanel],
  [ui.layersBtn, ui.layers],
];
for (const [btn, pane] of popovers) {
  btn.addEventListener('click', () => {
    const open = pane.hidden;
    for (const [b, p] of popovers) {
      p.hidden = true;
      b.classList.remove('active');
    }
    pane.hidden = !open;
    btn.classList.toggle('active', open);
  });
}
for (const l of LIGHTS) {
  const input = document.getElementById(l.key) as HTMLInputElement;
  input.addEventListener('input', () => setLook({ [l.key]: Number(input.value) }));
}
(document.getElementById('maskOpacity') as HTMLInputElement).addEventListener('input', (e) =>
  setLook({ maskOpacity: Number((e.target as HTMLInputElement).value) }),
);
ui.layersAll.addEventListener('click', () => {
  setLook({ hiddenLayers: [] });
  syncLayerChecks(new Set());
  applyLayerVisibility();
});
ui.lightsReset.addEventListener('click', () =>
  setLook({
    keyLight: DEFAULT_LOOK.keyLight,
    fillLight: DEFAULT_LOOK.fillLight,
    envLight: DEFAULT_LOOK.envLight,
    camLight: DEFAULT_LOOK.camLight,
  }),
);
// ---- 断面（軸と範囲で切る。at より＋側と from より−側を切り落とし、間を残す）----
// 切るのはモデル（STL の model・重ねる層・glTF の材質）と面の塗りだけ。床・影受け・グリッド・印の線は切らない。
// three の切り取り平面（材質の clippingPlanes。ワールド座標）で切る。同じ平面を marks.setClip / measure.setClip にも渡す。
// 影は材質の clipShadows で切った後の形に追従させる。AO（GTAO の法線の描画）も clipGtao で同じように切る。
// 切り口は sectionCap.ts が面でふさぐ（前の版を重ねている間は作らず、中が空洞に見える）
const SECTION_STEP = 0.1;                         // 位置のスライダーの刻み（mm）
const SECTION_THUMB_PX = 14;                       // つまみの幅。webview.css の #sectionRange の --thumb と同じ値
const SECTION_AXIS_INDEX = { x: 0, y: 1, z: 2 } as const;
let section: Section | null = null;               // いま切っている断面（切っていなければ null）
let sectionAxis: Section['axis'] = 'z';           // パネルで選んでいる軸（切っていないときも覚える）
let clipPlanes: THREE.Plane[] = [];               // 現在のワールド座標の平面（空なら切らない）

/** 位置を刻みに丸める（小数の誤差を残さない） */
function roundAt(v: number): number {
  return Math.round(v * 1000) / 1000;
}

/** モデルの外接箱の、CAD の軸 axis の範囲（mm）。モデルが無ければ null */
function modelRangeCad(axis: Section['axis']): [number, number] | null {
  if (!hasModel) {
    return null;
  }
  const target = gltfModel ? gltfModel.root : model; // 面の塗り（marks.overlay）は含めない
  content.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(target);
  if (box.isEmpty()) {
    return null;
  }
  const inv = content.matrixWorld.clone().invert();
  const kind = isGltf ? 'gltf' : 'file';
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < 8; i++) {
    const p = new THREE.Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z);
    const c = toCad(p.applyMatrix4(inv).toArray(), kind, axesOrigin)[SECTION_AXIS_INDEX[axis]];
    lo = Math.min(lo, c);
    hi = Math.max(hi, c);
  }
  return [lo, hi];
}

/** 断面の画面（軸のボタン・スライダー・「断面」ボタンの押された見た目）を section に合わせる。読み込みのたびに範囲も取り直す */
function syncSectionUi() {
  const axis = section?.axis ?? sectionAxis;
  const range = modelRangeCad(axis);
  let lo = range ? Math.floor(range[0] / SECTION_STEP) * SECTION_STEP : 0;
  let hi = range ? Math.ceil(range[1] / SECTION_STEP) * SECTION_STEP : 1;
  // 復元した断面の位置が新しいモデルの範囲の外でも、スライダーが黙って丸めて断面が跳ばないよう、範囲を位置まで広げる
  for (const v of [section?.from, section?.at]) {
    if (typeof v === 'number') {
      lo = Math.min(lo, Math.floor(v / SECTION_STEP) * SECTION_STEP);
      hi = Math.max(hi, Math.ceil(v / SECTION_STEP) * SECTION_STEP);
    }
  }
  lo = roundAt(lo);
  hi = roundAt(hi);
  // 切っていない側のつまみは端に置く
  const from = section?.from ?? lo;
  const at = section?.at ?? hi;
  for (const [input, v] of [[ui.sectionFrom, from], [ui.sectionAt, at]] as const) {
    input.min = String(lo);
    input.max = String(hi);
    input.value = String(v);
  }
  const percent = (v: number) => (hi > lo ? ((v - lo) / (hi - lo)) * 100 : 0);
  ui.sectionRange.style.setProperty('--from', String(percent(from)));
  ui.sectionRange.style.setProperty('--at', String(percent(at)));
  ui.sectionVal.value = `${from.toFixed(1)} 〜 ${at.toFixed(1)} mm`;
  for (const b of ui.sectionAxes) {
    b.classList.toggle('on', b.dataset.axis === axis);
  }
  ui.sectionOff.disabled = !section;
  // 切っているときは「断面」ボタンを押された見た目にして、切っていることに気づけるようにする
  ui.sectionBtn.classList.toggle('sectionOn', !!section);
  ui.sectionBtn.title = section
    ? `断面で切っている（${section.axis.toUpperCase()} = ${ui.sectionVal.value} だけ表示）。押すと設定を開く${ui.sectionNote.hidden ? '' : `。${SECTION_NOTE}`}`
    : '軸と範囲を決めてモデルを切り、中を見る（範囲の外を切り落とす）';
}

/** glTF の表示中の三角形（切っている間だけ覚える。部品の表示を変えたら作り直す） */
let gltfTriangles: ReturnType<typeof collectTriangles> | null = null;
/** 基板で切り口を作る三角形の頂点番号（切っている間だけ覚える。層の表示を変えたら作り直す） */
let boardIndex: Uint32Array | null = null;
let capUsed = 0;                                  // 使っている切り口のメッシュの数（cap.children の先頭から）
let capMs = 0;                                    // 前回の切り口の計算にかかった時間
let capTimer: ReturnType<typeof setTimeout> | undefined;

/** 切り口の色。モデルに塗ってある色のどれからも離れているものを候補から選ぶ。except は使わない候補 */
function capColor(useFileColor: boolean, except?: string): string {
  let colors = [new THREE.Color(look.color)];
  if (useFileColor && gltfModel) {
    // テクスチャ・頂点色は見ない（材質の色だけで比べる）
    const materials = new Set(gltfModel.meshes.flatMap((m) => m.userData.fileMaterial as THREE.Material | THREE.Material[]));
    const found = [...materials].map((m) => (m as THREE.MeshStandardMaterial).color).filter((c) => c?.isColor);
    colors = found.length > 0 ? found : colors;
  } else if (useFileColor && palette) {
    colors = palette.colors.slice(0, CAP_COMPARE_COLORS).map((c) => new THREE.Color(look.colorMap?.[c] ?? c));
  }
  const distance = (hex: string) => {
    const c = new THREE.Color(hex);
    return Math.min(...colors.map((u) => Math.hypot(c.r - u.r, c.g - u.g, c.b - u.b)));
  };
  return CAP_COLORS.filter((c) => c !== except).reduce((best, c) => (distance(c) > distance(best) ? c : best));
}

/** 層を隠していない立体の三角形を集める。シルクは厚みがなく輪郭が閉じないので除く（レジストは本体に入っていない） */
function collectBoard(list: GlbLayer[], solids: NonNullable<GlbLayers['solids']>): Uint32Array {
  const shown = solids.layer.map((l) => !list[l].key.startsWith('silk') && !isLayerHidden(list[l].key));
  const { face } = solids;
  let n = 0;
  for (let t = 0; t < face.length; t++) if (shown[face[t]]) n += 3;
  const index = new Uint32Array(n);
  let o = 0;
  for (let t = 0; t < face.length; t++) {
    if (shown[face[t]]) {
      index[o++] = t * 3;
      index[o++] = t * 3 + 1;
      index[o++] = t * 3 + 2;
    }
  }
  return index;
}

/** 基板の切り口を、金属（銅・ビア・パッド）とそれ以外の 2 つのメッシュにまとめて置く */
function placeBoardCaps(built: Cap, list: GlbLayer[], solids: NonNullable<GlbLayers['solids']>, axis: number, normal: number) {
  const isMetal = (group: number) => /^(cu|holes)/.test(list[solids.layer[group]].key);
  [false, true].forEach((metal) => {
    const groups = built.groups.filter((g) => isMetal(g.group) === metal);
    const index = new Uint32Array(groups.reduce((sum, g) => sum + g.indexEnd - g.indexStart, 0));
    const positions = new Float32Array(groups.reduce((sum, g) => sum + g.vertexEnd - g.vertexStart, 0) * 3);
    let vo = 0;
    let io = 0;
    for (const g of groups) {
      positions.set(built.positions.subarray(g.vertexStart * 3, g.vertexEnd * 3), vo * 3);
      for (let i = g.indexStart; i < g.indexEnd; i++) index[io++] = built.index[i] - g.vertexStart + vo;
      vo += g.vertexEnd - g.vertexStart;
    }
    if (index.length > 0) {
      placeCap(undefined, positions, index, axis, normal, metal ? capMetalMat : capMat);
    }
  });
}

/** 空いている切り口のメッシュ（無ければ作る）に形を入れて出す。part は glTF の部品名 */
function placeCap(part: string | undefined, positions: Float32Array, index: Uint32Array, axis: number, normal: number, material = capMat) {
  const slot = capUsed++;
  while (cap.children.length <= slot) {
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), capMat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.visible = false;
    cap.add(mesh);
  }
  const mesh = cap.children[slot] as THREE.Mesh;
  const normals = new Float32Array(positions.length);
  for (let i = axis; i < normals.length; i += 3) normals[i] = normal;
  mesh.geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  mesh.geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  mesh.geometry.setIndex(new THREE.BufferAttribute(index, 1));
  mesh.material = material;
  mesh.userData.capPart = part;
  mesh.visible = true;
  cap.visible = true;
}

/** 作れたら 'cut'、平面がモデルの外で何も切り落とさないなら 'outside'、作らないファイル・状態なら 'none' */
type CapState = 'cut' | 'outside' | 'none';

/**
 * 切り口（ふた）を作り直し、平面ごとの結果を返す。localPlanes は content のローカル座標の平面（空なら消す）。
 * skip なら計算を省いて切り口なしで切る（重いモデルでスライダーを動かしている間）
 */
function updateCaps(localPlanes: THREE.Plane[], skip: boolean): CapState[] {
  cap.visible = false;
  capUsed = 0;
  for (const mesh of cap.children as THREE.Mesh[]) {
    mesh.geometry.dispose();
    mesh.geometry = new THREE.BufferGeometry();
    mesh.visible = false;
  }
  if (localPlanes.length === 0) {
    gltfTriangles = null;
    boardIndex = null;
  }
  ui.sectionNote.hidden = true;
  if (!hasModel || ghost || !(gltfModel || model.geometry.attributes.position) || skip) {
    return localPlanes.map(() => 'none');
  }
  const started = performance.now();
  const states = localPlanes.map(addCap);
  if (localPlanes.length > 0) {
    capMs = performance.now() - started;
  }
  return states;
}

/** 平面 1 枚ぶんの切り口を足す */
function addCap(localPlane: THREE.Plane): CapState {
  const position = model.geometry.attributes.position;
  const n = localPlane.normal.toArray();
  const axis = n.findIndex((c) => Math.abs(c) > 0.5) as 0 | 1 | 2;
  const keep = n[axis] > 0 ? 1 : -1;
  const solids = layers?.solids ?? null; // 基板だけが持つ
  const faces = solids?.face ?? layers?.face ?? null;
  const plane: Pick<CapInput, 'axis' | 'at' | 'keep' | 'size'> = {
    axis,
    at: -localPlane.constant * keep,
    keep,
    size: radius,
  };
  let built: Cap;
  try {
    let input: CapInput;
    if (gltfModel) {
      gltfTriangles ??= collectTriangles(gltfModel, content);
      input = { ...gltfTriangles, index: null, ...plane };
    } else if (layers && solids && solids.face.length * 3 === position.count) {
      boardIndex ??= collectBoard(layers.list, solids);
      input = { positions: position.array, index: boardIndex, groupOf: solids.face, ...plane };
    } else {
      input = {
        positions: position.array,
        index: model.geometry.index?.array ?? null,
        groupOf: faces && faces.length * 3 === position.count ? faces : null,
        ...plane,
      };
    }
    built = buildCap(input);
  } catch (err) {
    // 切り口は補助の表示。作れなくても、読み込みと断面そのものは続ける
    log(`断面の切り口を作れませんでした: ${err instanceof Error ? err.message : String(err)}`);
    return 'none';
  }
  if (!built.cuts) {
    return 'outside';
  }
  if (built.incomplete) {
    ui.sectionNote.hidden = false;
  }
  if (gltfModel) {
    const { parts } = gltfModel;
    for (const g of built.groups) {
      placeCap(
        parts.length >= 2 ? parts[g.group]?.label : undefined,
        built.positions.slice(g.vertexStart * 3, g.vertexEnd * 3),
        built.index.slice(g.indexStart, g.indexEnd).map((i) => i - g.vertexStart),
        axis,
        -keep,
      );
    }
  } else if (layers && solids) {
    placeBoardCaps(built, layers.list, solids, axis, -keep);
  } else if (built.index.length > 0) {
    placeCap(undefined, built.positions, built.index, axis, -keep);
  }
  return 'cut';
}

/** CAD の軸の断面 → ワールド座標の平面にして、材質・marks・measure に渡す。content の位置・モデルの置き方が変わるたびに呼ぶ */
function updateClipPlanes(skipCap = false) {
  content.updateMatrixWorld(true);
  const localPlanes: THREE.Plane[] = [];
  if (section) {
    const kind = isGltf ? 'gltf' : 'file';
    const i = SECTION_AXIS_INDEX[section.axis];
    // three は平面との符号つき距離が負の側を切るので、法線は残す側に向ける（at は −軸、from は ＋軸）
    for (const [value, dir] of [[section.at, -1], [section.from, 1]] as const) {
      if (value === null) {
        continue;
      }
      const normalCad: Vec3 = [0, 0, 0];
      normalCad[i] = dir;
      const pointCad: Vec3 = [0, 0, 0];
      pointCad[i] = value;
      const n = new THREE.Vector3(...dirFromCad(normalCad, kind)).normalize();
      const p = new THREE.Vector3(...fromCad(pointCad, kind, axesOrigin));
      localPlanes.push(new THREE.Plane().setFromNormalAndCoplanarPoint(n, p));
    }
  }
  const states = updateCaps(localPlanes, skipCap);
  // 平面とぴったり同じ高さの面は、切れる・残るが画素ごとにばらつく。描く平面は残す側へわずかにずらして切り口だけを見せ、
  // 何も切り落とさないときは逆へずらしてモデルの端の面を残す。当たり判定・印の平面は、切り口の上の点を残すよう外へずらす
  const nudge = radius * CLIP_NUDGE_RATIO;
  const shifted = (by: Record<CapState, number>) =>
    localPlanes.map((local, k) => {
      const plane = local.clone().applyMatrix4(content.matrixWorld);
      plane.constant += by[states[k]]; // 正なら残す範囲が広がる
      return plane;
    });
  clipPlanes = shifted({ cut: -nudge, outside: nudge, none: 0 });
  applyClipToMaterials();
  const pickPlanes = shifted({ cut: nudge, outside: nudge, none: 0 });
  marks.setClip(pickPlanes);
  measure.setClip(pickPlanes);
  requestRaster();
}

/** 切り取り平面をモデルの材質にだけ付ける。材質が作り直されても外れないよう、applyLook のたびにも呼ぶ */
function applyClipToMaterials() {
  const planes = clipPlanes.length > 0 ? clipPlanes : null;
  const set = (m: unknown) => {
    const mat = m as THREE.Material | null | undefined;
    if (mat && mat.isMaterial) {
      mat.clippingPlanes = planes;
      mat.clipShadows = true; // 影も切った後の形にする（切り落とした部分の影が残らない）
    }
  };
  set(modelMat);
  set(overlayMat);
  set(ghostPrevMat);
  set(ghostCurMat);
  // gtao.normalMaterial（AO の法線・深度の描画）は clipGtao が描くたびに付け外しする
  if (gltfModel) {
    for (const mesh of gltfModel.meshes) {
      for (const m of [mesh.material, mesh.userData.fileMaterial].flat()) {
        set(m);
      }
    }
  }
  for (const m of presetMaterials.values()) {
    set(m);
  }
}

/** 断面を切る・動かす・解除する（null）。画面の部品・ViewState・描き直しまでそろえる */
function setSection(next: Section | null, dragging = false) {
  clearTimeout(capTimer);
  const round = (v: number | null) => (v === null ? null : roundAt(v));
  section = next ? { axis: next.axis, at: round(next.at), from: round(next.from) } : null;
  if (section) {
    sectionAxis = section.axis;
  }
  updateClipPlanes(dragging && capMs > CAP_SLOW_MS);
  syncSectionUi(); // 切り口の警告もボタンに出すので、切り口を作った後に
  keepDrawing(); // 影・陰りの描き直しが落ち着くのを撮影が待つ
  scheduleViewSave();
}

/** 外から来た断面（命令・覚えておいた値）の検査。from が無いのは＋側だけ切る指定（前の版が覚えた値もこの形）。壊れていれば null */
function readSection(raw: { axis?: unknown; at?: unknown; from?: unknown }): Section | null {
  const { axis, at, from = null } = raw;
  const ok = (v: unknown): v is number | null => v === null || (typeof v === 'number' && Number.isFinite(v));
  if ((axis !== 'x' && axis !== 'y' && axis !== 'z') || !ok(at) || !ok(from)) {
    return null;
  }
  if ((at === null && from === null) || (at !== null && from !== null && from >= at)) {
    return null;
  }
  return { axis, at, from };
}

/** section の op。at が null で from が無ければ解除（axis は見ない） */
function applySectionOp(op: { axis?: unknown; at?: unknown; from?: unknown }) {
  if (op.at === null && (op.from ?? null) === null) {
    setSection(null);
    return;
  }
  const next = readSection(op);
  if (!next) {
    throw new Error("section: axis は 'x'・'y'・'z'、at と from は数（mm）か null で、from < at になるように指定してください");
  }
  setSection(next);
}

for (const b of ui.sectionAxes) {
  b.addEventListener('click', () => {
    const axis = b.dataset.axis as Section['axis'];
    if (section?.axis === axis) {
      return;
    }
    sectionAxis = axis; // 範囲を新しい軸のものに取り直してから、その真ん中で切り始める
    section = null;
    syncSectionUi();
    const mid = (Number(ui.sectionAt.min) + Number(ui.sectionAt.max)) / 2;
    setSection({ axis, at: mid, from: null });
  });
}

// 範囲のスライダーは、同じ大きさの input を 2 つ重ねたもの。押す前に、ポインタに近いつまみの方を上に出す
// （つまみのドラッグも、線を押して跳ばす操作も、標準の input のまま効く）
ui.sectionRange.addEventListener('pointermove', (e) => {
  if (e.buttons !== 0) {
    return; // ドラッグ中は持ち替えない
  }
  const rect = ui.sectionAt.getBoundingClientRect();
  const min = Number(ui.sectionAt.min);
  const max = Number(ui.sectionAt.max);
  const ratio = (e.clientX - rect.left - SECTION_THUMB_PX / 2) / (rect.width - SECTION_THUMB_PX);
  const mid = (Number(ui.sectionFrom.value) + Number(ui.sectionAt.value)) / 2;
  ui.sectionRange.classList.toggle('fromOnTop', min + ratio * (max - min) < mid);
});
for (const input of [ui.sectionFrom, ui.sectionAt]) {
  input.addEventListener('input', () => {
    const min = Number(input.min);
    const max = Number(input.max);
    // もう片方のつまみは追い越せない（1 刻みは残す）
    let from = Number(ui.sectionFrom.value);
    let at = Number(ui.sectionAt.value);
    if (input === ui.sectionFrom) {
      from = Math.min(from, at - SECTION_STEP);
    } else {
      at = Math.max(at, from + SECTION_STEP);
    }
    // 端まで戻した側は切らない。両方とも端なら解除
    const next: Section = { axis: sectionAxis, at: at >= max ? null : at, from: from <= min ? null : from };
    const cut = next.at !== null || next.from !== null ? next : null;
    setSection(cut, true);
    if (cut && capMs > CAP_SLOW_MS) {
      capTimer = setTimeout(() => setSection(cut), CAP_SETTLE_MS);
    }
  });
  // 離したらすぐ仕上げる（省いた切り口を作る）
  input.addEventListener('change', () => {
    if (section && capMs > CAP_SLOW_MS) {
      setSection(section);
    }
  });
}
ui.sectionOff.addEventListener('click', () => setSection(null));

// ---- 前の版（git の前の版を半透明の赤、今の版を半透明の緑で重ねる）----
// 前の版は今のファイルと同じ形式の読み込み（STL・3MF は parseModel、glTF は loadGltf）で形にし、今の版と同じ置き方
// （STL・3MF は axesOrigin ぶん動かす、glTF は root を axesOrigin に置く）で content の子のグループ（userData.ghost）に入れる。
// 今の版の model・gltfModel・palette・layers・ViewState・外接箱には触らない。当たり判定・計測・印は isPickable が外す。
// 前の版のメッシュは castShadow しない。全体表示・断面の範囲は model / g.root だけから測る。部品の一覧は今の版の物だけ（前の版には効かない）。
// 今の版の材質は重ねている間だけ緑に差し替える（applyGhostLook。applyLook のたびに当て直すので、プリセットを切り替えても破綻しない）

/** 重ねている間、今の版の材質を半透明の緑にする。重ねていなければ何もしない */
function applyGhostLook() {
  if (!ghost) {
    return;
  }
  const m = modelMat;
  const shaderChanges = m.vertexColors || !m.transparent || m.transmission > 0;
  m.vertexColors = false;
  m.color.set(GHOST_CUR_COLOR);
  m.sheenColor.set(GHOST_CUR_COLOR);
  m.attenuationColor.set(GHOST_CUR_COLOR);
  m.transmission = 0;
  m.transparent = true;
  m.opacity = GHOST_OPACITY;
  m.depthWrite = false;
  if (shaderChanges) {
    m.needsUpdate = true;
  }
  if (gltfModel) {
    for (const mesh of gltfModel.meshes) {
      mesh.material = ghostCurMat;
    }
  }
}

/** 「前の版」ボタンの見た目（押された・押せるか）を合わせる */
function updateGhostUi() {
  ui.ghostBtn.disabled = !hasModel;
  ui.ghostBtn.classList.toggle('active', ghost !== null || ghostRequesting);
  ui.ghostBtn.title = ghost
    ? `前の版（${ghost.ref}）を赤、今の版を緑で重ねている。押すと消す`
    : ghostRequesting
      ? '前の版を取っています。押すとやめる'
      : 'git の前の版（HEAD）を半透明の赤、今の版を半透明の緑で重ねて、変わった所を見る。もう一度押すと消す';
}

/** 前の版の理由の表示だけ消す（ほかのエラー表示は消さない） */
function clearGhostMessage() {
  if (ui.message.textContent?.startsWith(GHOST_ERROR_PREFIX)) {
    ui.message.textContent = '';
  }
}

/** 前の版を消して今の版の材質を戻す。取得中・解析中のものも捨てる。relook が false なら、呼び出し側が後で applyLook する */
function clearGhost(relook = true, keepRequest = false) {
  ghostSeq++;
  if (!keepRequest) {
    ghostRequesting = false; // keepRequest は showGhost が付け替えるとき（ボタンで頼んだ返事を待っている状態は残す）
  }
  const g = ghost;
  ghost = null;
  if (g) {
    g.group.removeFromParent();
    if (g.gltf) {
      disposeGltf(g.gltf);
    } else {
      g.group.traverse((o) => (o as THREE.Mesh).geometry?.dispose());
    }
    // 今の版の本体の材質。applyMaterial が戻さない項目（透明・不透明度・深度書き込み）を元に戻す
    modelMat.transparent = false;
    modelMat.opacity = 1;
    modelMat.depthWrite = true;
    modelMat.needsUpdate = true;
    if (relook) {
      applyLook(); // glTF のメッシュの材質もここで元に戻る（applyGltfMaterials）
      updateClipPlanes(); // 重ねている間は消していた断面の切り口を戻す
    }
    keepDrawing();
    requestRaster();
  }
  clearGhostMessage();
  updateGhostUi();
}

/**
 * 前のバイト列を形にして重ねる。重ね終えたら true。解析中に消された・読み込みが走った（追い越された）ときは false。
 * 読めないときは例外
 */
async function showGhost(data: Uint8Array, ref: string): Promise<boolean> {
  if (!hasModel) {
    throw new Error('モデルを読み込めていません');
  }
  if (cad) {
    throw new Error('STEP / IGES には前の版を重ねられません');
  }
  clearGhost(false, true);
  const seq = ++ghostSeq;
  const group = new THREE.Group();
  group.userData.ghost = true;
  let gltf: GltfModel | null = null;
  try {
    if (isGltf) {
      gltf = await loadGltf(data, undefined, renderer);
      if (seq !== ghostSeq) {
        disposeGltf(gltf);
        return false;
      }
      gltf.root.position.set(...axesOrigin); // 今の版と同じ置き方（loadGltfModel の g.root.position と同じ）
      for (const mesh of gltf.meshes) {
        mesh.material = ghostPrevMat;
        mesh.castShadow = false;
        mesh.receiveShadow = false;
      }
      group.add(gltf.root);
    } else {
      await nextFrame(); // 解析中の表示を出してから固まる
      if (seq !== ghostSeq) {
        return false;
      }
      const parsed = parseModel(data, config.creaseAngle);
      if (seq !== ghostSeq) {
        return false;
      }
      const geom = fromGeomData(parsed.geom);
      geom.translate(axesOrigin[0], axesOrigin[1], axesOrigin[2]); // 今の版と同じ動かし方（loadModel の shift）
      const mesh = new THREE.Mesh(geom, ghostPrevMat);
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      group.add(mesh);
    }
  } catch (err) {
    if (gltf) {
      disposeGltf(gltf);
    }
    throw err;
  }
  content.add(group);
  ghost = { group, gltf, ref };
  ghostRequesting = false;
  clearGhostMessage();
  applyLook(); // 今の版の材質を緑にする
  updateClipPlanes(); // 半透明で見比べる間は、断面の切り口を消す
  updateGhostUi();
  keepDrawing(); // 撮影が落ち着きを待つ
  requestRaster();
  log(`前の版を重ねた: ${ref}（${data.byteLength} バイト）`);
  return true;
}

/** 前の版を重ねられなかった理由を画面とログに出す */
function showGhostError(text: string) {
  ui.message.textContent = `${GHOST_ERROR_PREFIX}${text}`;
  log(ui.message.textContent);
}

ui.ghostBtn.addEventListener('click', () => {
  if (ghost || ghostRequesting) {
    clearGhost();
    return;
  }
  ghostSeq++;
  ghostToken++;
  ghostRequesting = true;
  clearGhostMessage();
  updateGhostUi();
  vscode.postMessage({ type: 'ghostRequest', ref: GHOST_REF });
});

/** 拡張から前の版のバイト列が届いた（ボタンで頼んだもの） */
async function onGhostData(msg: { ref?: unknown; ok?: unknown; data?: unknown; error?: unknown }) {
  if (!ghostRequesting || msg.ref !== GHOST_REF) {
    return; // 頼んでいない・やめた・古い返事
  }
  if (!msg.ok) {
    ghostRequesting = false;
    updateGhostUi();
    showGhostError(typeof msg.error === 'string' && msg.error ? msg.error : '前の版を取れませんでした');
    return;
  }
  const token = ghostToken; // 待つ間に押し直されたら、古い方の後始末で新しい頼みを巻き込まない
  try {
    await showGhost(toBytes(msg.data), GHOST_REF);
  } catch (err) {
    showGhostError(err instanceof Error ? err.message : String(err));
  } finally {
    if (token === ghostToken) {
      ghostRequesting = false;
      updateGhostUi();
    }
  }
}

ui.measureBtn.addEventListener('click', () => measure.setActive(!measure.active));
ui.measureClear.addEventListener('click', () => measure.clear());
ui.openKicad.addEventListener('click', () => vscode.postMessage({ type: 'openInKicad' }));
ui.kicadDownload.addEventListener('click', () => vscode.postMessage({ type: 'openKicadDownload' }));

// ---- 指示モード（道具の帯・一覧は pointUi.ts。ここは切り替えの規則・キー・回転との取り合い・保存・送信）----
/** 道具を選ぶ。同じ道具をもう一度なら見るモードに戻る。計測とは同時に使わない（計測の線は残る） */
function pickTool(tool: Tool) {
  if (marks.tool === tool) {
    marks.setTool('none');
    return;
  }
  if (measure.active) {
    measure.setActive(false);
  }
  marks.setTool(tool);
}

pointUi = createPointUi({
  marks,
  toolbar: ui.panel,
  buttonAfter: ui.measureClear,
  claudeMarks: () => claudeMarkList,
  getMemo: () => pointMemo,
  setMemo: (memo) => {
    pointMemo = memo;
    scheduleViewSave();
  },
  onPickTool: pickTool,
  onSend: () => void sendMarksToClaude(),
  onOpenChange: (open) => {
    if (!open) {
      marks.setTool('none'); // 帯を閉じたら見るモードへ（描いたものは残る）
    }
    scheduleViewSave();
  },
});

/** 入力欄に文字を打っているか（そのときはキーを横取りしない） */
function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLInputElement
    || target instanceof HTMLTextAreaElement
    || (target instanceof HTMLElement && target.isContentEditable);
}

window.addEventListener('keydown', (e) => {
  if (isTyping(e.target)) {
    return;
  }
  const mod = e.metaKey || e.ctrlKey;
  if (mod && !e.altKey && (e.key === 'z' || e.key === 'Z')) {
    // 取り消し・やり直し（指示を開いているときだけ。閉じているときは今までどおり何もしない）
    if (pointUi?.open) {
      e.preventDefault();
      if (e.shiftKey) {
        marks.redo();
      } else {
        marks.undo();
      }
    }
    return;
  }
  if (!IS_MAC && e.ctrlKey && !e.altKey && !e.shiftKey && (e.key === 'y' || e.key === 'Y')) {
    // Mac 以外ではやり直しは Ctrl+Y でも効く
    if (pointUi?.open) {
      e.preventDefault();
      marks.redo();
    }
    return;
  }
  if (e.key === 'f' || e.key === 'F') {
    fitView();
  } else if ((e.key === 'r' || e.key === 'R') && !mod && !e.altKey) {
    toggleRotateMode();
  } else if (e.key === 'm' || e.key === 'M') {
    measure.setActive(!measure.active);
  } else if ((e.key === 'd' || e.key === 'D') && !mod && !e.altKey) {
    // 押しっぱなしの繰り返し（repeat）では切り替えない。モデルが無い間は効かせない
    if (!e.repeat && hasModel) {
      pointUi?.setOpen(true);
      pickTool('pen');
    }
  } else if (e.key === 'Escape') {
    // 描きかけの線・入力中の文字をやめたらそこで終わり。道具を選んでいれば見るモードへ。
    // 描く道具を選んでいる間の Esc は、計測の線を消さない
    if (marks.cancel()) {
      return;
    }
    if (marks.tool !== 'none') {
      marks.setTool('none');
      return;
    }
    measure.cancel();
  }
});

// 回転との取り合い: 描くモード（ペン・消しゴム）の左ドラッグは描く操作に譲り、TrackballControls の回転を止める。
// Option を押している・左ボタン以外・描くモードでないときは回転のまま。右ドラッグ（パン）・ホイール（ズーム）は変えない。
// キャプチャの段で受けるので、controls のリスナーより先に効く（登録順に頼らない）。
// ドラッグの途中で切り替わると Trackball の内部の前回位置が古いまま動いて視点が飛ぶので、ボタンを押した時点の値をドラッグの間は変えず、
// 離したとき（押したポインタの pointerup / pointercancel）に必ず戻す＝回転が止まったままにならない。
// 別のポインタの up では戻さない（押した pointerId を覚える）
let noRotatePointer: number | null = null; // 回転を止めて始めたドラッグのポインタ（止めていなければ null）
let dragWasDrawing = false;                // 直近のドラッグが回転を止めて始めたものか（TrackballControls の end で保存を飛ばす）
canvas.addEventListener('pointerdown', (e) => {
  // 入力欄（全体への指示の欄など）にフォーカスが残っていると、描くモードでは Marks が preventDefault してフォーカスが移らず、
  // isTyping で ⌘Z・Esc・D が効かなくなる。3D の枠を押したら外す（Marks の文字の入力欄は blur で確定する設計なので、同じ流れで確定する）
  if (isTyping(document.activeElement)) {
    (document.activeElement as HTMLElement).blur();
  }
  const block = marks.drawing && !e.altKey && e.button === 0;
  setRotateBlocked(block);
  noRotatePointer = block ? e.pointerId : null;
  dragWasDrawing = block;
}, true);
/** 回転を止める・戻す（両方の方式に同じく掛ける。切り替えの途中でも食い違わない）*/
function setRotateBlocked(block: boolean) {
  trackball.noRotate = block;
  orbit.enableRotate = !block;
}
const restoreRotate = (e: PointerEvent) => {
  if (noRotatePointer !== null && e.pointerId !== noRotatePointer) {
    return;
  }
  setRotateBlocked(false);
  noRotatePointer = null;
};
window.addEventListener('pointerup', restoreRotate, true);
window.addEventListener('pointercancel', restoreRotate, true);

// ---- カメラ・部品の CAD への変換（「Claude に送る」と、後の波の get・camera の op で使う）----
/** ワールド座標の点 → ファイルの CAD の軸・mm。content にはモデルを浮かせる上下の移動（lift）が掛かっているので、ローカルに直してから */
function worldPointToCad(p: THREE.Vector3): Vec3 {
  content.updateMatrixWorld(true);
  return toCad(content.worldToLocal(p.clone()).toArray(), isGltf ? 'gltf' : 'file', axesOrigin);
}

/** ワールドの向き（点でなく方向）→ CAD の軸の向き。移動量 origin は掛けない。長さは 1 にそろえる */
function worldDirToCad(d: THREE.Vector3): Vec3 {
  content.updateMatrixWorld(true);
  const inv = content.matrixWorld.clone().invert();
  const local = d.clone().transformDirection(inv); // 平行移動を無視して正規化する
  return dirToCad(local.toArray(), isGltf ? 'gltf' : 'file');
}

/** いまの視点を CAD の軸で。up は画面の上向きの実際の向き（Trackball が回した camera.up ではなく、向きから出す） */
function cameraToCad(): { pos: Vec3; target: Vec3; up: Vec3 } {
  camera.updateMatrixWorld(true);
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.getWorldQuaternion(new THREE.Quaternion()));
  return {
    pos: worldPointToCad(camera.getWorldPosition(new THREE.Vector3())),
    target: worldPointToCad(controls.target),
    up: worldDirToCad(up),
  };
}

/** 部品パネルの部品の表示（部品パネルの無いファイルは空の配列）*/
function partStates(): { name: string; visible: boolean }[] {
  return (layerItems() ?? []).map((l) => ({ name: l.label, visible: !isLayerHidden(l.key) }));
}

// ---- 「Claude に送る」----
let sendingMarks = false;
let sendTimer: ReturnType<typeof setTimeout> | undefined;
let sendStartedAt = 0; // ボタンを押した時刻（performance.now。完了までの合計をログに出す）
let sendSeq = 0; // 送るたびに振る連番。拡張が返事にそのまま返し、最後に送ったものの返事だけ受ける

async function sendMarksToClaude() {
  if (sendingMarks) {
    return;
  }
  sendingMarks = true;
  sendStartedAt = performance.now();
  // 段階ごとの所要時間（遅いときに、どこで待ったかをログから見分けるため）
  const laps: string[] = [];
  let lapAt = sendStartedAt;
  const lap = (name: string) => {
    const now = performance.now();
    laps.push(`${name} ${Math.round(now - lapAt)}ms`);
    lapAt = now;
  };
  pointUi?.setSending(true);
  try {
    if (!hasModel) {
      throw new Error('モデルを読み込めていません');
    }
    if (contextLost || renderer.getContext().isContextLost()) {
      throw new Error('GPU の描画が途切れています');
    }
    const seq = ++sendSeq;
    await waitSettled();
    lap('描画の落ち着き待ち');
    // 離した直後の線（モデルの上の点に直している最中）が済むまで待つ。待つ間は進み具合をボタンに出す
    await marks.settle((done, total) => pointUi?.setSendProgress(done, total));
    pointUi?.setSending(true); // ボタンの字を進み具合から戻す
    lap('線の計算待ち');
    const work = marks.work;
    marks.draw(); // 撮影の絵と画面の印をそろえる
    // 値は撮る直前にそろえて取る（撮影を待つ間に視点や描き込みが変わっても、画像と食い違わない）
    const cam = cameraToCad();
    const parts = partStates();
    const userMarks = marks.getUserMarks(); // 描き込みが 1 つも無くても送れる（視点と画像だけ渡す使い方がある）
    const memo = pointMemo;
    const sec = section ? { ...section } : null;
    lap('値の取り出し');
    const png = await marks.capture(lap);
    // sentAt は拡張が受け渡しの時間を測るため（別プロセスなので performance.now でなく Date.now）
    vscode.postMessage({ type: 'sendMarks', seq, sentAt: Date.now(), png, camera: cam, parts, marks: userMarks, memo, section: sec });
    lap('postMessage');
    log(`「Claude に送る」の時間（画面側）: ${laps.join(' / ')} / 計 ${Math.round(lapAt - sendStartedAt)}ms（印 ${userMarks.length} 個・PNG ${Math.round(png.byteLength / 1024)} KB・直前の線の処理: 計算 ${Math.round(work.calcMs)}ms、画面に返した待ち ${Math.round(work.waitMs)}ms / ${work.yields} 回）`);
    // 返事（sendMarksResult）が来ないままなら、ボタンを押せるように戻す
    clearTimeout(sendTimer);
    sendTimer = setTimeout(() => finishSend(false, '返事がありません（拡張が応答しませんでした）'), SEND_RESULT_TIMEOUT_MS);
  } catch (err) {
    finishSend(false, err instanceof Error ? err.message : String(err));
  }
}

function finishSend(ok: boolean, text: string) {
  log(`「Claude に送る」${ok ? '成功' : '失敗'}（押してから ${Math.round(performance.now() - sendStartedAt)}ms）: ${text.replace(/\n/g, ' ')}`);
  clearTimeout(sendTimer);
  sendingMarks = false;
  pointUi?.setSending(false);
  pointUi?.showResult(ok, text);
}

// ---- 描画ループ（変化があったフレームだけ描く）----
let rasterDirty = true;
let measureDirty = true;

function requestRaster() {
  rasterDirty = true;
  measureDirty = true;
}

/** 定規だけ描き直す（3D の描き直しは要らないとき）*/
function requestMeasureDraw() {
  measureDirty = true;
}

function onCameraChange() {
  // 霧は注視点からの距離で掛ける（ズームしてもモデルが霞まないように）
  const d = camera.position.distanceTo(controls.target);
  fog.near = d + radius * FOG_NEAR;
  fog.far = d + radius * FOG_FAR;
  applyCamLight();
  requestRaster();
  scheduleViewSave();
}
trackball.addEventListener('change', onCameraChange);
orbit.addEventListener('change', onCameraChange);

/** 視点と計測を webview の state に覚える。ドラッグ中は毎フレーム呼ばれるので間引く */
function scheduleViewSave() {
  if (!hasModel) {
    return;
  }
  clearTimeout(viewSaveTimer);
  viewSaveTimer = setTimeout(saveViewNow, VIEW_SAVE_DELAY_MS);
}

function saveViewNow() {
  clearTimeout(viewSaveTimer);
  if (!hasModel) {
    return;
  }
  const state: ViewState = {
    camera: camera.position.toArray(),
    target: controls.target.toArray(),
    up: camera.up.toArray(),
    segments: measure.getSegments(),
    bytes: lastData?.byteLength ?? 0,
    marks: userMarksSnapshot,
    pointMemo,
    pointOpen: pointUi?.open ?? false,
    section,
  };
  vscode.setState(state);
  vscode.postMessage({ type: 'viewState', state }); // 拡張側にも控える（タブを開き直すと webview の state は消える）
}
// ドラッグを離したらすぐ覚える（直後にタブを切り替えても最後の視点が残るように）。
// 回転を止めて始めたドラッグ（描くモードの左ドラッグ）は視点が動いておらず、描き込みの保存は Marks の onChange が受け持つので飛ばす
const onControlsEnd = () => {
  const skip = dragWasDrawing;
  dragWasDrawing = false;
  if (!skip) {
    saveViewNow();
  }
};
trackball.addEventListener('end', onControlsEnd);
orbit.addEventListener('end', onControlsEnd);

/** 覚えておいた描き込み・全体への指示・帯の開閉に戻す。計測の線と違い、ファイルの長さが変わっていても捨てない */
function restorePointing(s: Partial<ViewState> | undefined) {
  if (!s) {
    return;
  }
  if (Array.isArray(s.marks) && s.marks.length > 0) {
    marks.setUserMarks(s.marks); // 形の検査は Marks 側（壊れた要素は捨てる）
    userMarksSnapshot = marks.getUserMarks(); // onChange が呼ばれるかに頼らず、覚える写しも取り直す
  }
  if (typeof s.pointMemo === 'string') {
    pointMemo = s.pointMemo;
  }
  if (s.pointOpen) {
    pointUi?.setOpen(true);
  }
  // 断面も描き込みと同じ扱いで戻す（ファイルの長さが変わっても捨てない）。壊れた値は無視する
  const sec = s.section && typeof s.section === 'object' ? readSection(s.section) : null;
  if (sec) {
    setSection(sec);
  }
  pointUi?.syncMemo();
}

/** 覚えておいた視点と計測に戻す。形が壊れていれば false（呼び出し側で全体表示にする）*/
function restoreView(s: Partial<ViewState> | undefined): boolean {
  const ok = (v: unknown): v is number[] => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
  if (!s || !ok(s.camera) || !ok(s.target) || !ok(s.up)) {
    return false;
  }
  camera.position.fromArray(s.camera);
  camera.up.fromArray(s.up);
  controls.target.fromArray(s.target);
  if (controls === orbit) {
    levelCamera(); // 自由回転で覚えた傾いた視点でも、ターンテーブルでは水平に直す
  }
  controls.update();
  const sameFile = s.bytes === lastData?.byteLength;
  measure.setSegments(sameFile && Array.isArray(s.segments) ? s.segments : []);
  onCameraChange();
  return true;
}

function resize() {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (w === 0 || h === 0) {
    return;
  }
  renderer.setSize(w, h, false);
  composer.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  trackball.handleResize(); // OrbitControls は画面の大きさを毎回測るので要らない
  onCameraChange();
  keepDrawing();
}
new ResizeObserver(resize).observe(canvas);

// ---- WebGL コンテキストの喪失と復帰 ----
// GPU のリセットやメモリ不足、WebGL コンテキスト数の上限（webview 全体で共有）で、3D の絵だけが消えることがある。
// three は preventDefault して復帰を待ち、戻ればバッファ・テクスチャを積み直す。焼いた環境マップだけは自前で焼き直す
canvas.addEventListener('webglcontextlost', (e) => {
  e.preventDefault();
  log('WebGL コンテキストを失った');
  contextLost = true;
  ui.message.textContent = CONTEXT_LOST_MESSAGE;
  clearTimeout(contextRestoreTimer);
  contextRestoreTimer = setTimeout(() => {
    if (contextLost) {
      // 戻らないときは webview ごと作り直してもらう（視点と計測は state から戻る）
      log(`${CONTEXT_RESTORE_WAIT_MS}ms 待っても戻らないので作り直しを頼む`);
      vscode.postMessage({ type: 'reinit' });
    }
  }, CONTEXT_RESTORE_WAIT_MS);
});
canvas.addEventListener('webglcontextrestored', () => {
  log('WebGL コンテキストが戻った');
  contextLost = false;
  clearTimeout(contextRestoreTimer);
  // 古い環境マップは失ったコンテキストのもの。dispose すると無効なオブジェクトを消そうとするので、捨てるだけにする
  envTarget = null;
  bakeEnvironment();
  if (ui.message.textContent === CONTEXT_LOST_MESSAGE) {
    ui.message.textContent = ''; // ほかのエラー表示は消さない
  }
  keepDrawing(); // 影・陰りの描画先が作り直されるので、撮影が待つ「落ち着いたか」の数え直し
  requestRaster();
});

function frame() {
  requestAnimationFrame(frame);
  const now = performance.now();
  if (now - lastFrameAt > RAF_GAP_LOG_MS && document.visibilityState === 'visible') {
    log(`描画ループが再開した（${Math.round(now - lastFrameAt)}ms 止まっていた）`);
  }
  lastFrameAt = now;
  controls.update();
  if (contextLost) {
    return; // 失っている間は描かない（汚れた印を残し、復帰後に描く）
  }
  if (!hasModel) {
    // canvas は不透明（alpha: false）なので、一度も描かないと黒く見える。読み込みを待つ間は背景色で塗っておく
    if (rasterDirty || now < keepDrawingUntil) {
      renderer.setRenderTarget(null);
      renderer.setClearColor(backgroundColor, 1);
      renderer.clear();
      rasterDirty = false;
    }
    return; // 汚れた印は読み込み後に loadModel が立て直す
  }
  measure.updateHover();
  if (rasterDirty || now < keepDrawingUntil) {
    const sinceLast = now - lastRasterAt;
    composer.render();
    lastRasterAt = now;
    rasterDirty = false;
    settledFrames++;
    if (probeReason) {
      const reason = probeReason;
      probeReason = null;
      probe(reason, sinceLast);
    }
  }
  if (measureDirty) {
    measure.draw();
    marks.draw();
    measureDirty = false;
  }
}

// ---- 描画の見張り（3D が白くなる不具合を追うため）----
// 変化があったときだけ描くので、canvas の中身が何かの拍子に捨てられると、白いまま描き直されない。
// 一定間隔（設定 periodicRedraw）と、表に戻ったとき・フォーカスを得たとき・コマンドで描き直す。
// あわせて描いた直後の画素を読み、「描いた結果が白い」のか「描いた結果は正しいのに画面が白い」のかをログで見分ける
const HEALTH_INTERVAL_MS = 10000;
const RAF_GAP_LOG_MS = 2000; // 表示中に描画ループがこれ以上止まっていたら書く
type ProbeReason = '定期' | '表示' | 'フォーカス' | '読み込み' | '手動';
let probeReason: ProbeReason | null = null;
let lastProbe = '';
let lastFrameAt = performance.now();
let lastRasterAt = performance.now();

// 表示・読み込み・フォーカス・大きさの変化のあと、しばらく毎フレーム描く。
// webview が表に出た直後は、最初の 1 枚が画面に合成されずに捨てられることがあり、
// 変化があったときだけ描く作りだとそのまま背景だけの画面が残るため
const KEEP_DRAWING_MS = 2000;
let keepDrawingUntil = 0;
let settledFrames = 0; // keepDrawing のあとに描画ループが描いた回数（撮影が「落ち着いたか」を見る。waitSettled）
function keepDrawing() {
  keepDrawingUntil = performance.now() + KEEP_DRAWING_MS;
  settledFrames = 0;
}

/**
 * 撮影の前に、読み込み・表示・大きさの変化の直後の描画が落ち着くのを待つ（試作で分かった F3）。
 * 開いた直後・表に出した直後は、影の深度（キーライトの影の描画先）と GTAO の描画先が作り直されたばかりで、
 * 最初の 1 枚は面に黒い模様が出ることがある。描画ループは keepDrawing の間は毎フレーム描き直すので、
 * その数フレームが済むのを待ってから撮る。表に出ていない webview は requestAnimationFrame が止まり数えが進まないので、
 * 時間切れ（SETTLE_MAX_WAIT_MS）でそのまま撮る（撮る直前の renderNow が続けて描く）
 */
async function waitSettled() {
  const limit = performance.now() + SETTLE_MAX_WAIT_MS;
  while (settledFrames < SETTLE_FRAMES && performance.now() < limit) {
    await new Promise((r) => setTimeout(r, 50));
  }
}

function requestProbe(reason: ProbeReason) {
  if (reason !== '定期') {
    keepDrawing();
  }
  if (!hasModel || contextLost) {
    if (reason === '手動') {
      log(`描画の確認: できない（${!hasModel ? 'モデルが無い' : 'コンテキスト喪失中'}）`);
    }
    return;
  }
  probeReason = reason;
  requestRaster();
}

/**
 * 描いた直後に画面（既定のフレームバッファ）の中央と左上の隅の色を読む。
 * 定期のときは結果が前回と変わったときだけ、それ以外（ユーザーが白い画面に気づいて触ったときなど）は必ず書く
 */
function probe(reason: ProbeReason, sinceLast: number) {
  const gl = renderer.getContext();
  renderer.setRenderTarget(null);
  const w = gl.drawingBufferWidth;
  const h = gl.drawingBufferHeight;
  const pixel = (x: number, y: number) => {
    const b = new Uint8Array(4);
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, b);
    return `${b[0]},${b[1]},${b[2]},${b[3]}`; // 4 つ目は alpha（255 でないと透けている）
  };
  const center = pixel(w >> 1, h >> 1);
  const corner = pixel(Math.min(4, w - 1), Math.max(0, h - 5)); // readPixels の y は下から
  const err = gl.getError();
  const cam = camera.position.toArray().map((v) => Number(v.toFixed(2))).join(',');
  const line = [
    `中央 ${center}`,
    `隅 ${corner}`,
    `バッファ ${w}x${h}`,
    `canvas ${canvas.clientWidth}x${canvas.clientHeight}`,
    `画素比 ${window.devicePixelRatio}`,
    `カメラ ${cam}`,
    `半径 ${Number(radius.toPrecision(4))}`,
    gl.isContextLost() ? 'コンテキスト喪失（イベントなし）' : '',
    err ? `glError ${err}` : '',
  ].filter(Boolean).join(' / ');
  if (reason !== '定期' || line !== lastProbe) {
    lastProbe = line;
    log(`描画の確認（${reason}・前回の描画から ${Math.round(sinceLast)}ms）: ${line}`);
  }
}

setInterval(() => {
  if (document.visibilityState !== 'visible') {
    return;
  }
  const gap = performance.now() - lastFrameAt;
  if (gap > RAF_GAP_LOG_MS) {
    log(`描画ループが ${Math.round(gap)}ms 止まっている`);
  }
  if (config.periodicRedraw) {
    requestProbe('定期');
  }
}, HEALTH_INTERVAL_MS);
document.addEventListener('visibilitychange', () => {
  log(`表示状態: ${document.visibilityState}`);
  if (document.visibilityState === 'visible') {
    requestProbe('表示');
  }
});
window.addEventListener('focus', () => requestProbe('フォーカス'));

// ディスプレイをまたいで画素比が変わったら、描画の解像度を合わせ直す
function watchPixelRatio() {
  const dpr = window.devicePixelRatio;
  matchMedia(`(resolution: ${dpr}dppx)`).addEventListener(
    'change',
    () => {
      log(`画素比が変わった: ${dpr} → ${window.devicePixelRatio}`);
      renderer.setPixelRatio(window.devicePixelRatio);
      resize();
      watchPixelRatio();
    },
    { once: true },
  );
}
watchPixelRatio();

// ---- 拡張ホストとのやり取り ----
/** postMessage の直列化で形が変わっても Uint8Array に戻す（Buffer の JSON 形・数値キーのオブジェクトにも対応）*/
function toBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  const obj = data as { type?: string; data?: number[] } & Record<string, number>;
  if (obj && obj.type === 'Buffer' && Array.isArray(obj.data)) {
    return Uint8Array.from(obj.data);
  }
  if (obj && typeof obj === 'object') {
    return Uint8Array.from(Object.values(obj));
  }
  throw new Error('ファイルのデータを受け取れませんでした');
}

// ---- 解析（Worker）----
// 解析は Worker（parseWorker.ts）で走らせ、画面を固めない。Worker を作れない（古い HTML の CSP など）ときはメインで解析する
let worker: Worker | null | undefined; // undefined は未作成、null は使えない
let pendingParse: { id: number; resolve: (m: ParsedModel | null) => void; reject: (e: Error) => void; data: Uint8Array } | null = null;
let parseSeq = 0; // 最後に頼んだ解析の番号。これより古い結果は捨てる
let workerUrl: string | undefined; // Worker の JS の blob。追い越しで作り直すたびに作らないよう使い回す

function createWorker(): Worker | null {
  try {
    workerUrl ??= URL.createObjectURL(new Blob([parseWorkerCode], { type: 'text/javascript' }));
    const w = new Worker(workerUrl);
    w.onmessage = (e: MessageEvent<{ id: number; model?: ParsedModel; error?: string }>) => {
      const p = pendingParse;
      if (!p || p.id !== e.data.id) {
        return;
      }
      pendingParse = null;
      if (e.data.model) {
        p.resolve(e.data.model);
      } else {
        p.reject(new Error(e.data.error ?? '不明なエラー'));
      }
    };
    w.onerror = (e) => {
      // 起動できなかった（CSP で止められた等）か、Worker の中で捕まえ損ねた。以後はメインで解析する
      e.preventDefault();
      if (worker !== w) {
        return; // 作り直す前の古い Worker のもの。今の Worker と解析中の頼みには関係ない
      }
      log(`解析の Worker が使えない: ${e.message || '起動できなかった'}。メインスレッドで解析する`);
      w.terminate();
      worker = null;
      const p = pendingParse;
      pendingParse = null;
      if (p) {
        parseOnMain(p.data).then(p.resolve, p.reject);
      }
    };
    return w;
  } catch (err) {
    log(`解析の Worker を作れない: ${err instanceof Error ? err.message : err}。メインスレッドで解析する`);
    return null;
  }
}

// ---- 解析（CAD 用 Worker）----
// STEP / IGES は OpenCascade（wasm）を積んだ専用の Worker で読む。メインスレッドでは読まない。
// 開いたときだけ作り、再読込では init 済みの Worker を使い回す
let cadWorker: Worker | undefined; // undefined は未作成（起こせなかったときも未作成のままで、次の読み込みで作り直しを試す）
let pendingCad: { id: number; resolve: (m: ParsedModel | null) => void; reject: (e: Error) => void } | null = null;
let cadWorkerUrl: string | undefined; // occt.js と Worker の JS をつないだ blob。作り直すたびに作らないよう使い回す
const CAD_WORKER_FAILED = 'STEP / IGES を読むための Worker を起動できませんでした';

function createCadWorker(): Worker | undefined {
  if (!occt) {
    return undefined;
  }
  let w: Worker | undefined;
  try {
    cadWorkerUrl ??= URL.createObjectURL(new Blob([occt.js, '\n;\n', cadWorkerCode], { type: 'text/javascript' }));
    const created = new Worker(cadWorkerUrl);
    w = created;
    created.onmessage = (e: MessageEvent<CadWorkerResponse>) => {
      const p = pendingCad;
      if (!p || p.id !== e.data.id) {
        return;
      }
      pendingCad = null;
      if (e.data.model) {
        p.resolve(e.data.model);
      } else {
        // occt（emscripten）は途中で抜けるとヒープが壊れていることがある。読めなかっただけでも Worker を作り直す
        if (cadWorker === created) {
          created.terminate();
          cadWorker = undefined;
        }
        p.reject(new Error(e.data.error ?? '不明なエラー'));
      }
    };
    created.onerror = (e) => {
      e.preventDefault();
      if (cadWorker !== created) {
        return; // 作り直す前の古い Worker のもの
      }
      log(`CAD の Worker が使えない: ${e.message || '起動できなかった'}`);
      created.terminate();
      cadWorker = undefined; // 次の読み込みで作り直す
      const p = pendingCad;
      pendingCad = null;
      p?.reject(new Error(CAD_WORKER_FAILED));
    };
    // wasm は作り直すたびに送るので、元は手放さず写しを手渡す
    const wasm = occt.wasm.slice();
    const init: CadWorkerRequest = { type: 'init', wasm };
    created.postMessage(init, [wasm.buffer]);
    return created;
  } catch (err) {
    log(`CAD の Worker を作れない: ${err instanceof Error ? err.message : err}`);
    w?.terminate();
    return undefined;
  }
}

/** STEP / IGES を解析する。もっと新しい解析を頼まれて捨てられたら null */
function parseCad(id: number, data: Uint8Array, kind: CadKind): Promise<ParsedModel | null> {
  if (!occt) {
    return Promise.reject(new Error('STEP / IGES を読むための部品（media/occt）が見つかりません'));
  }
  if (pendingCad) {
    // 前の解析はもう要らない。Worker ごと止めて作り直す（init からやり直し）
    pendingCad.resolve(null);
    pendingCad = null;
    cadWorker?.terminate();
    cadWorker = undefined;
  }
  if (!cadWorker) {
    cadWorker = createCadWorker();
  }
  const w = cadWorker;
  if (!w) {
    return Promise.reject(new Error(CAD_WORKER_FAILED));
  }
  return new Promise((resolve, reject) => {
    pendingCad = { id, resolve, reject };
    // lastData は設定の変更で解析し直すのに残すので、写しを手渡す
    const copy = data.slice();
    const req: CadWorkerRequest = { type: 'parse', id, data: copy, kind, quality: config.cadQuality };
    w.postMessage(req, [copy.buffer]);
  });
}

/** 一度描かせてから進む（重い処理の前に、読み込み中の表示を画面に出しておく） */
function nextFrame(): Promise<void> {
  return new Promise<void>((r) => {
    const t = setTimeout(r, 100); // 裏に回っていて rAF が来ないときも進める
    requestAnimationFrame(() => setTimeout(() => (clearTimeout(t), r()), 0));
  });
}

/** メインスレッドで解析する。先に一度描かせて、読み込み中の表示を出してから固まる */
async function parseOnMain(data: Uint8Array): Promise<ParsedModel> {
  await nextFrame();
  return parseModel(data, config.creaseAngle);
}

/** 解析する。もっと新しい解析を頼まれて捨てられたら null */
function parse(id: number, data: Uint8Array): Promise<ParsedModel | null> {
  if (worker === undefined) {
    worker = createWorker();
  }
  if (pendingParse) {
    // 前の解析はもう要らない。Worker ごと止めて作り直す（重い解析を最後まで待たない）
    pendingParse.resolve(null);
    pendingParse = null;
    worker?.terminate();
    worker = createWorker();
  }
  if (!worker) {
    return parseOnMain(data);
  }
  const w = worker;
  return new Promise((resolve, reject) => {
    pendingParse = { id, resolve, reject, data };
    // lastData は設定の変更で解析し直すのに残すので、写しを手渡す
    const copy = data.slice();
    const req: ParseRequest = { id, data: copy, creaseAngle: config.creaseAngle };
    w.postMessage(req, [copy.buffer]);
  });
}

/**
 * 解析して画面に置く。読めないファイルでも画面が止まらないよう、失敗は画面に出す。
 * 新しい読み込みに追い越されたら 'superseded'（画面は新しい方が更新する）
 */
async function tryLoad(data: Uint8Array, fit: boolean): Promise<'done' | 'failed' | 'superseded'> {
  const id = ++parseSeq;
  const parsingMessage = cad ? PARSING_CAD : PARSING;
  // モデルが無いときは中央に段階を出す。再読込はモデルを出したまま、時間がかかったときだけ下の帯に出す
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  if (hasModel) {
    slowTimer = setTimeout(() => setStatus(parsingMessage), RELOAD_STATUS_DELAY_MS);
  } else {
    setStatus(parsingMessage);
  }
  const started = performance.now();
  try {
    if (isGltf) {
      // glTF はテクスチャを扱うのでメインスレッドで読む。先に一度描かせて、読み込み中の表示を出しておく
      await nextFrame();
      if (id !== parseSeq) {
        return 'superseded';
      }
      const g = await loadGltf(data, lastResources, renderer);
      if (id !== parseSeq) {
        disposeGltf(g);
        return 'superseded';
      }
      loadGltfModel(g, fit);
      log(`glTF の読み込みと配置: ${Math.round(performance.now() - started)}ms・${g.meshes.length} メッシュ・${g.parts.length} 部品${g.textured ? '・テクスチャあり' : ''}`);
      return 'done';
    }
    if (cad) {
      const parsed = await parseCad(id, data, cad);
      if (parsed === null || id !== parseSeq) {
        return 'superseded';
      }
      loadModel(parsed, fit);
      log(`CAD の解析と配置（${cad}・${config.cadQuality}）: ${Math.round(performance.now() - started)}ms`);
      return 'done';
    }
    const parsed = await parse(id, data);
    if (parsed === null || id !== parseSeq) {
      return 'superseded';
    }
    loadModel(parsed, fit);
    log(`解析と配置: ${Math.round(performance.now() - started)}ms${worker ? '' : '（メインスレッド）'}`);
    return 'done';
  } catch (err) {
    if (id !== parseSeq) {
      return 'superseded';
    }
    ui.kicadNotice.hidden = true; // 赤字と案内カードが重ならないようにする
    ui.message.textContent = `モデルを解釈できませんでした: ${err instanceof Error ? err.message : err}`;
    log(ui.message.textContent);
    return 'failed';
  } finally {
    clearTimeout(slowTimer);
    if (id === parseSeq && (statusMessage === PARSING || statusMessage === PARSING_CAD)) {
      setStatus('');
    }
  }
}

// 読み込みの段階の文言
const RECEIVING = 'ファイルを受け取り中…';
const PARSING = '形を組み立て中…';
const PARSING_CAD = '曲面を分割しています…'; // STEP / IGES の解析中
const RELOAD_STATUS_DELAY_MS = 400; // 再読込がこれより長くかかったら下の帯に出す

// 状態表示。モデルがまだ無いときは画面の中央に（点 3 つ・段階・ファイル名）、あるときは下の帯に出す。
// expectedMs があれば経過秒数と、前回の時間を目安にした進み具合のバーを出す。
// kicad-cli は途中経過を出さないので、バーは見込み。前回の時間までに 9 割まで進め、超えたら 100% の手前でゆっくり近づける
let statusTimer: ReturnType<typeof setInterval> | undefined;
let statusMessage = '';
function setStatus(message: string, expectedMs?: number) {
  if (statusTimer !== undefined) {
    clearInterval(statusTimer);
    statusTimer = undefined;
  }
  statusMessage = message;
  ui.status.textContent = '';
  ui.progress.hidden = true;
  ui.loading.hidden = true;
  if (!message) {
    return;
  }
  const started = performance.now();
  const expected = expectedMs && expectedMs > 0 ? expectedMs : undefined;
  const tick = () => {
    const elapsed = performance.now() - started;
    const sec = Math.floor(elapsed / 1000);
    const time = expected ? `${sec} 秒 / 前回 ${Math.round(expected / 1000)} 秒` : `${sec} 秒`;
    const ratio = expected
      ? elapsed < expected ? 0.9 * (elapsed / expected) : 0.9 + 0.09 * (1 - Math.exp(-(elapsed - expected) / expected))
      : 0;
    const width = `${(ratio * 100).toFixed(1)}%`;
    const center = !hasModel;
    ui.loading.hidden = !center;
    ui.status.textContent = center ? '' : `${message} ${time}`;
    ui.progress.hidden = center || !expected;
    if (center) {
      ui.loadingText.textContent = message;
      ui.loadingName.textContent = ui.name.textContent ?? '';
      // すぐ終わる読み込みで「0 秒」がちらつかないよう、1 秒たってから出す
      ui.loadingTime.textContent = expected || sec >= 1 ? time : '';
      ui.loadingBar.hidden = !expected;
      ui.loadingBarFill.style.width = width;
    } else if (expected) {
      ui.progressBar.style.width = width;
    }
  };
  tick();
  statusTimer = setInterval(tick, 250);
}

// ---- Claude からの操作（point）----
// 約束: { type: 'point', id, ops, claudeMarks, deadline? } を受け、id があれば ops を順に実行して pointResult を 1 回返す。
// 読み込み（load / reload の解析）が 1 つでも続いている間と、最初の読み込みが終わるまでは溜める。
// 印（claudeMarks）の置き換えも、同じ順番待ちの中で行う（id が空の同期も）
interface PointMsg {
  id: string; ops: { op: string }[]; claudeMarks?: ClaudeMark[]; deadline?: number;
  ghost?: { ref: string; ok: boolean; data?: unknown; error?: string }; // ghost の op があるとき拡張が添える前の版
}
let firstLoadSettled = false; // 最初の読み込みが（成功・失敗とも）終わったか
let loadsInFlight = 0;        // 解析中の読み込みの数（追い越された読み込みも終わるまで数える）
let loggedSyncMarks = -1;     // 最後にログへ書いた同期の印の数（ready のたびに届くので同じ数は書かない）
const pointQueue: PointMsg[] = [];
let pointChain: Promise<void> = Promise.resolve();

/** 溜めた命令を、読み込みが落ち着いていれば届いた順に流す */
function flushPoints() {
  if (!firstLoadSettled || loadsInFlight > 0) {
    return;
  }
  for (const m of pointQueue.splice(0)) {
    runPoint(m);
  }
}

/** 形が来ない経路（error・kicadMissing・読み込み前の例外）。拡張へ loaded（ok:false）を送り、溜めた命令を流す */
function settleFirstLoad() {
  firstLoadSettled = true;
  vscode.postMessage({ type: 'loaded', ok: false, bytes: lastData?.byteLength ?? 0 });
  flushPoints();
}

function receivePoint(msg: PointMsg) {
  const names = (Array.isArray(msg.ops) ? msg.ops : []).map((o) => o?.op).join(',');
  const count = Array.isArray(msg.claudeMarks) ? msg.claudeMarks.length : 0;
  const waiting = !firstLoadSettled || loadsInFlight > 0;
  if (msg.id) {
    log(`point を受けた: ${msg.id}・ops ${names || '（なし）'}・印 ${count} 個${waiting ? '（読み込み待ち）' : ''}`);
  } else {
    if (count !== loggedSyncMarks) {
      log(`point を受けた: （同期）・印 ${count} 個${waiting ? '（読み込み待ち）' : ''}`);
    }
    loggedSyncMarks = count;
  }
  if (waiting) {
    pointQueue.push(msg);
  } else {
    runPoint(msg);
  }
}

/** 順番を守って実行する（撮影の await の間に次の point が割り込まないように）*/
function runPoint(msg: PointMsg) {
  pointChain = pointChain.then(() => execPoint(msg)).catch((err) => log(`point の実行で例外: ${err}`));
}

interface CameraOp { target: Vec3; dir: Vec3; up?: Vec3; dist?: number }
interface PartsOp { hide?: string[]; show?: string[]; only?: string[] }

/** camera の op。target・dir・up は CAD の軸。dist を省けば今のカメラ〜注視点の距離を保つ。視点の復元・全体表示と同じ手順で反映する */
function applyCameraOp(op: CameraOp) {
  if (!isVec3(op.target) || !isVec3(op.dir)) {
    throw new Error('camera: target と dir は数 3 つの配列で指定してください');
  }
  if (op.up !== undefined && !isVec3(op.up)) {
    throw new Error('camera: up は数 3 つの配列で指定してください');
  }
  if (op.dist !== undefined && !(typeof op.dist === 'number' && Number.isFinite(op.dist) && op.dist > 0)) {
    throw new Error('camera: dist は正の数で指定してください');
  }
  const kind = isGltf ? 'gltf' : 'file';
  content.updateMatrixWorld(true);
  const toWorldDir = (cad: Vec3) =>
    new THREE.Vector3(...dirFromCad(cad, kind)).transformDirection(content.matrixWorld); // 正規化つき
  const dir = new THREE.Vector3(...dirFromCad(op.dir, kind));
  if (dir.lengthSq() < 1e-12) {
    throw new Error('camera: dir の長さが 0 です');
  }
  const wdir = toWorldDir(op.dir);
  // up を省いたら CAD の +Z。dir が Z にほぼ平行なら +Y。指定した up が dir と平行でも同じく逃がす
  let upCad: Vec3 = op.up && Math.hypot(...op.up) > 1e-9 ? op.up : [0, 0, 1];
  let wup = toWorldDir(upCad);
  if (Math.abs(wup.dot(wdir)) > 0.999) {
    // 平行の判定は正規化した値で（長さが 1 でない up でも同じ判定になる）
    upCad = Math.abs(upCad[2]) / Math.hypot(...upCad) > 0.999 ? [0, 1, 0] : [0, 0, 1];
    wup = toWorldDir(upCad);
    if (Math.abs(wup.dot(wdir)) > 0.999) {
      wup = toWorldDir([1, 0, 0]);
    }
  }
  const target = content.localToWorld(new THREE.Vector3(...fromCad(op.target, kind, axesOrigin)));
  let dist = op.dist ?? camera.position.distanceTo(controls.target);
  // near/far の外では何も写らないので、モデルの外接球の半径に対する範囲に丸める（丸めたらログに書く）
  const lo = radius * CAMERA_DIST_MIN_RATIO;
  const hi = radius * CAMERA_DIST_MAX_RATIO;
  if (dist < lo || dist > hi) {
    const clamped = Math.min(Math.max(dist, lo), hi);
    log(`camera の dist を丸めた: ${Number(dist.toPrecision(5))} → ${Number(clamped.toPrecision(5))}（外接球の半径 ${Number(radius.toPrecision(4))} の ${CAMERA_DIST_MIN_RATIO}〜${CAMERA_DIST_MAX_RATIO} 倍）`);
    dist = clamped;
  }
  controls.target.copy(target);
  if (controls === orbit) {
    // ターンテーブルでは上方向は +Y のまま。up の向きは、真上・真下から見るときの画面の上向きにだけ効かせる
    camera.position.copy(target).addScaledVector(turntableDir(wdir, wup), dist);
    camera.up.copy(WORLD_UP);
  } else {
    camera.position.copy(target).addScaledVector(wdir, dist);
    camera.up.copy(wup);
  }
  controls.update();
  onCameraChange(); // 霧・カメラの光・視点の保存（fitView・restoreView と同じ）
  keepDrawing();    // 動かした後の絵が落ち着くのを撮影が待つ
}

/** parts の op。only → hide → show の順。名前は部品パネルの部品名と完全一致。パネルのチェックの見た目・look・影も手で切り替えたときと同じに追従する */
function applyPartsOp(op: PartsOp) {
  const items = layerItems();
  if (!items) {
    throw new Error('parts: このファイルには切り替えられる部品がありません（STL など。部品が 2 つ以上ある glTF・GLB、STEP、基板が対象です）');
  }
  const names = items.map((l) => l.label);
  const list = (v: unknown, field: string): string[] | undefined => {
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || !v.every((s) => typeof s === 'string')) {
      throw new Error(`parts: ${field} は部品名の配列で指定してください`);
    }
    return v;
  };
  const only = list(op.only, 'only');
  if (only && only.length === 0) {
    throw new Error('parts: only が空の配列です（全部の部品が隠れてしまいます）。表示したい部品名を入れてください');
  }
  const hide = list(op.hide, 'hide');
  const show = list(op.show, 'show');
  // 先に全部の名前を確かめる（途中まで当てて失敗、にしない）
  for (const name of [...(only ?? []), ...(hide ?? []), ...(show ?? [])]) {
    if (!names.includes(name)) {
      throw new Error(`parts: 部品「${name}」はありません。ある部品: ${names.join('、')}`);
    }
  }
  const hidden = new Set(look.hiddenLayers ?? []);
  const keysOf = (labels: string[]) => items.filter((l) => labels.includes(l.label)).map((l) => l.key);
  if (only) {
    const keep = new Set(keysOf(only));
    for (const l of items) {
      if (keep.has(l.key)) hidden.delete(l.key);
      else hidden.add(l.key);
    }
  }
  for (const k of keysOf(hide ?? [])) hidden.add(k);
  for (const k of keysOf(show ?? [])) hidden.delete(k);
  setLook({ hiddenLayers: [...hidden] });
  syncLayerChecks(hidden);
  applyLayerVisibility();
  // 隠した部品は ViewState ではなく look（setLook が拡張に送って覚える）に入るので、scheduleViewSave は要らない
  keepDrawing(); // 影・陰りの描き直しが落ち着くのを撮影が待つ
}

async function execPoint(msg: PointMsg) {
  // 印の置き換えは順番待ちの中で行う（前の命令の撮影に後の命令の印が写らないように）。期限には関係なく入れる
  // 壊れた要素（null など）は一覧・描画に渡さない
  claudeMarkList = Array.isArray(msg.claudeMarks) ? msg.claudeMarks.filter((m) => m && typeof m === 'object') : [];
  marks.setClaudeMarks(claudeMarkList);
  pointUi?.refresh(); // 一覧の「Claude の印」
  requestMeasureDraw();
  if (!msg.id) {
    return; // 印の同期だけ。返事は送らない
  }
  if (typeof msg.deadline === 'number' && Date.now() > msg.deadline) {
    log(`point を捨てた（期限切れ）: ${msg.id}`);
    return;
  }
  const result: {
    type: 'pointResult'; id: string; ok: boolean; error?: string; png?: Uint8Array;
    camera?: { pos: Vec3; target: Vec3; up: Vec3 }; parts?: { name: string; visible: boolean }[];
    marks?: UserMark[]; memo?: string; section?: Section | null;
  } = {
    type: 'pointResult', id: msg.id, ok: true,
  };
  try {
    if (!hasModel) {
      throw new Error('モデルを読み込めていません');
    }
    // 書いた順に実行し、失敗したらそこで止める（それまでの op は当てたまま）
    for (const op of Array.isArray(msg.ops) ? msg.ops : []) {
      switch (op.op) {
        case 'marks':
          break; // 拡張が畳み込み済み（claudeMarks に入っている）
        case 'camera':
          applyCameraOp(op as unknown as CameraOp);
          break;
        case 'fit':
          fitView();
          keepDrawing(); // 動かした後の絵が落ち着くのを撮影が待つ
          break;
        case 'parts':
          applyPartsOp(op as unknown as PartsOp);
          break;
        case 'get':
          await marks.settle(); // 離した直後の線がモデルの上の点に直るのを待つ
          result.camera = cameraToCad();
          result.parts = partStates();
          result.marks = marks.getUserMarks();
          result.memo = pointMemo;
          result.section = section ? { ...section } : null;
          break;
        case 'section':
          applySectionOp(op as unknown as { axis?: unknown; at?: unknown; from?: unknown });
          break;
        case 'ghost': {
          const ref = (op as unknown as { ref?: unknown }).ref;
          if (ref === null) {
            clearGhost(); // 解除（拡張は ghost を添えない）
            break;
          }
          if (typeof ref !== 'string' || !ref) {
            throw new Error('ghost: ref は版の名前（文字列）か null（解除）で指定してください');
          }
          const g = msg.ghost;
          if (!g || g.ref !== ref) {
            throw new Error('ghost: 前の版のデータが届いていません');
          }
          if (!g.ok) {
            throw new Error(`ghost: ${g.error ?? '前の版を取れませんでした'}`);
          }
          if (!(await showGhost(toBytes(g.data), ref))) {
            throw new Error('ghost: 重ねている間にファイルが読み直された（または消された）ので重ねられませんでした');
          }
          break;
        }
        case 'face':
          break; // 拡張が face の印にして claudeMarks に入れて届ける。上で当て直し済みなので、ここでは何もしない
        case 'screenshot':
          if (contextLost || renderer.getContext().isContextLost()) {
            throw new Error('GPU の描画が途切れています');
          }
          await waitSettled(); // 開いた直後・表に出した直後の描画が落ち着いてから撮る（F3）
          await marks.settle(); // 離した直後の線がモデルの上の点に直るのを待つ（撮影に線が写るように）
          marks.draw(); // 撮影の絵と画面の印をそろえる
          result.png = await marks.capture();
          break;
        default:
          throw new Error(`未対応の op: ${op.op}`);
      }
    }
  } catch (err) {
    result.ok = false;
    result.error = err instanceof Error ? err.message : String(err);
  }
  log(`point の結果: ${msg.id} ${result.ok ? 'ok' : `失敗（${result.error}）`}${result.png ? `・PNG ${result.png.byteLength} バイト` : ''}`);
  vscode.postMessage(result);
}

/** load / reload を受け取った。最初の load で、裏から戻ったときの視点と計測があれば戻す */
let pendingRestore: Partial<ViewState> | null = null;
async function handleLoad(msg: {
  type: 'load' | 'reload';
  name: string;
  data: unknown;
  resources?: Record<string, unknown>;
  missing?: string[];
}) {
  ui.name.textContent = msg.name;
  if (msg.type === 'reload' && !receivedLoad) {
    log('最初の load より前の reload を捨てた');
    return; // 最初の load より前に届いた再読込は捨てる（すぐ後に load が来る）
  }
  try {
    await handleLoadBody(msg);
  } catch (err) {
    // loadLastData に入る前の例外。溜めた命令を流し（モデルが無ければ ok:false で返る）、拡張へ失敗を知らせる
    log(`${msg.type} の処理で例外: ${err}`);
    loadedOwed = false;
    settleFirstLoad();
  }
}

async function handleLoadBody(msg: {
  type: 'load' | 'reload';
  data: unknown;
  resources?: Record<string, unknown>;
  missing?: string[];
}) {
  lastData = toBytes(msg.data);
  lastResources = msg.resources
    ? Object.fromEntries(Object.entries(msg.resources).map(([k, v]) => [k, toBytes(v)]))
    : undefined;
  lastMissing = Array.isArray(msg.missing) ? msg.missing : [];
  log(`${msg.type} を受け取った: ${lastData.byteLength} バイト${lastResources ? `・参照先 ${Object.keys(lastResources).length} 個` : ''}`);
  if (msg.type === 'load' && !receivedLoad) {
    receivedLoad = true;
    // 裏から戻って webview が作り直されたとき：前の視点と計測で再開する
    pendingRestore = (vscode.getState() as Partial<ViewState> | undefined) ?? null;
  }
  if (msg.type === 'load' && !pendingRestore) {
    measure.clear(); // 別のファイルの計測は意味が無い（再読込では形を直しながら測り直せるよう残す）
  }
  // 再読込では視点を保つ（形を直しながら同じ角度で見比べられるように）
  loadedOwed = true;
  await loadLastData(msg.type === 'load' || !hasModel);
}

/**
 * lastData を解析して画面に置き、最初の読み込みなら覚えておいた視点を戻して、描画を確かめる。
 * 設定の変更で解析し直すときもここを通す（最初の読み込みを追い越したときに、視点を戻す・全体表示する役を引き継ぐため）
 */
let loadedOwed = false; // load / reload の loaded をまだ送っていない（設定の変更の解析が追い越したときは、そちらが送る）
async function loadLastData(wantFit: boolean) {
  if (!lastData) {
    return;
  }
  const bytes = lastData.byteLength;
  loadsInFlight++;
  try {
    const result = await tryLoad(lastData, !pendingRestore && wantFit);
    if (result === 'superseded') {
      return; // 追い越した方が視点を戻し、描画を確かめ、loaded を送る
    }
    if (pendingRestore) {
      const saved = pendingRestore;
      pendingRestore = null;
      // 描き込み・全体への指示・帯の開閉は、読み込みが失敗してモデルが無くても 1 回だけ戻す
      // （戻さないと、あとの読み込みが成功したときの保存で描き込みが空で上書きされる）。視点と計測は今までどおりモデルがあるときだけ
      restorePointing(saved);
      const restored = hasModel && restoreView(saved);
      log(restored ? `視点を戻した: カメラ ${saved.camera?.join(',')} 注視点 ${saved.target?.join(',')}` : '視点を戻せず全体表示にした');
      if (hasModel && !restored) {
        fitView();
      }
    }
    if (result === 'done') {
      marks.modelChanged(); // 面の塗りを新しい形に拾い直す（復元した描き込み・届いている Claude の印も、この形で）
    }
    requestProbe('読み込み');
    if (loadedOwed) {
      loadedOwed = false;
      vscode.postMessage({ type: 'loaded', ok: result === 'done' && hasModel, bytes });
    }
  } finally {
    loadsInFlight--;
    firstLoadSettled = true;
    flushPoints();
  }
}

// 拡張は ready にすぐ hello を返す。返らなければ拡張とのつながりが切れている（拡張ホストの再起動など）。
// ふつうは拡張側がタブを開き直す（extension.ts の reopenOrphans）ので、これはそれが働かないときの案内
const HELLO_WAIT_MS = 8000;
let helloTimer: ReturnType<typeof setTimeout> | undefined;
const NO_HOST_MESSAGE = '拡張機能から返事がありません。タブを閉じて開き直してください';

window.addEventListener('message', (event) => {
  const msg = event.data;
  switch (msg.type) {
    case 'hello':
      clearTimeout(helloTimer);
      if (ui.message.textContent === NO_HOST_MESSAGE) {
        ui.message.textContent = ''; // 遅れて返事が来た
        setStatus(RECEIVING);
      }
      break;
    case 'init':
      if (msg.restore && !vscode.getState()) {
        vscode.setState(msg.restore); // 復旧で開き直したタブ。最初の load が state から視点・計測・描き込みを戻す
      }
      config = { ...DEFAULT_CONFIG, ...msg.config };
      look = { ...DEFAULT_LOOK, ...(msg.look ?? {}) };
      look.colorMap = { ...(look.colorMap ?? {}) };
      look.hiddenLayers = [...(look.hiddenLayers ?? [])];
      if (msg.name && !ui.name.textContent) {
        ui.name.textContent = msg.name; // 読み込み中の表示（setStatus が毎回読む）に、届く前からファイル名を出す
      }
      isGltf = !!msg.isGltf;
      cad = msg.cad === 'step' || msg.cad === 'iges' ? msg.cad : null;
      if (cad && msg.occt) {
        const wasm = toBytes(msg.occt.wasm);
        occt = { js: msg.occt.js, wasm };
      }
      if (cad) {
        // CAD のファイルでは STL 用の Worker は使わない（parse() は呼ばれない）。未作成に戻す
        worker?.terminate();
        worker = undefined;
        // ファイルが届くまでの間に wasm の初期化を済ませる
        if (occt && !cadWorker) {
          cadWorker = createCadWorker();
        }
      }
      // glTF だけ「ファイルの材質」を選べる。初めて開く glTF はファイルの材質で始める
      if (isGltf && !ui.material.querySelector(`option[value="${FILE_MATERIAL}"]`)) {
        ui.material.add(new Option('ファイルの材質', FILE_MATERIAL), 0);
      }
      if (isGltf && !msg.hasFileLook) {
        look.material = FILE_MATERIAL;
      }
      if (!MATERIALS[look.material] && !(isGltf && look.material === FILE_MATERIAL)) {
        look.material = DEFAULT_LOOK.material;
      }
      // 「KiCad で開く」は基板のときだけ。ツールバーは右端まで伸ばしてボタンを右に寄せる
      ui.openKicad.hidden = !msg.isPcb;
      ui.panel.classList.toggle('pcb', !!msg.isPcb);
      applyLook();
      break;
    case 'config': {
      // glTF はファイルの法線を使うので、陰影の角度が変わっても読み直さない
      // STEP / IGES は陰影の角度ではなく、曲面の分割の細かさで読み直す
      const creaseChanged = msg.config.creaseAngle !== config.creaseAngle && !isGltf && !cad;
      const cadQualityChanged = !!cad && (msg.config.cadQuality ?? DEFAULT_CONFIG.cadQuality) !== config.cadQuality;
      config = { ...DEFAULT_CONFIG, ...msg.config };
      if ((creaseChanged || cadQualityChanged) && lastData) {
        void loadLastData(!hasModel); // 最初の読み込みの途中で変わったときは、全体表示もこちらで行う
      } else if (hasModel) {
        layoutScene();
        onCameraChange();
      }
      break;
    }
    case 'load':
    case 'reload':
      void handleLoad(msg);
      break;
    case 'probe':
      requestProbe('手動');
      break;
    case 'point':
      receivePoint(msg);
      break;
    case 'ghostData':
      void onGhostData(msg);
      break;
    case 'sendMarksResult':
      // 約束: { seq?, ok, path?（<置き場>/latest/note.md）, error? }。seq が最後に送ったものと違う（遅れて届いた古い返事）なら捨てる
      if (typeof msg.seq === 'number' && msg.seq !== sendSeq) {
        log(`古い送信の返事を捨てた: seq ${msg.seq}（最後に送ったのは ${sendSeq}）`);
        break;
      }
      if (msg.ok && typeof msg.error === 'string' && msg.error) {
        finishSend(false, msg.error); // ファイルは書けたがコピーできなかった。貼り付けても前の中身になるので成功と出さない
      } else if (msg.ok) {
        finishSend(true, document.documentElement.dataset.host === 'mac' ? '画像と指示を用意しました。下のボタンでコピーできます。' : `コピーしました。Claude に貼り付けてください${typeof msg.path === 'string' ? `\n${msg.path}` : ''}`);
      } else {
        finishSend(false, typeof msg.error === 'string' && msg.error ? msg.error : '送れませんでした');
      }
      break;
    case 'error':
      ui.kicadNotice.hidden = true; // 赤字と案内カードが重ならないようにする
      if (!hasModel) {
        setStatus(''); // 読み込み中の表示と赤字が重ならないようにする
      }
      ui.message.textContent = msg.message;
      settleFirstLoad(); // 形は来ない。溜めた point は ok:false で返す
      break;
    case 'status':
      // 書き出しが済んだ合図（空）は、届いた GLB の解析中なら「形を組み立て中…」を消さない
      if (!msg.message && (statusMessage === PARSING || statusMessage === PARSING_CAD)) {
        break;
      }
      setStatus(msg.message, msg.expectedMs);
      break;
    case 'kicadMissing':
      // 案内カードと赤字が同時に出ると混乱するので、赤字は消す
      ui.message.textContent = '';
      setStatus(''); // 帯の「書き出し中…」を残さない
      ui.kicadNoticeText.textContent = msg.reason === 'tooOld'
        ? `KiCad ${msg.version ? `${msg.version} ` : ''}は GLB を書き出せません。KiCad 8 以降に更新してください`
        : 'KiCad が見つかりません。KiCad をインストールしてください';
      ui.kicadNotice.hidden = false;
      settleFirstLoad();
      break;
  }
});

{
  const gl = renderer.getContext();
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const gpu = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : '不明';
  const attrs = gl.getContextAttributes();
  log(
    `webview 起動: three r${THREE.REVISION} / ${gl.getParameter(gl.VERSION)} / GPU ${gpu} / 画素比 ${window.devicePixelRatio}` +
      ` / canvas ${canvas.clientWidth}x${canvas.clientHeight} / 属性 ${JSON.stringify(attrs)}`,
  );
}
resize();
frame();
setStatus(RECEIVING);
worker = createWorker(); // ファイルが届く前に起こしておき、最初の解析で起動を待たないようにする
vscode.postMessage({ type: 'ready' });
if (document.querySelector('script[data-host="vscode"]')) { // Mac アプリは hello を返さない
  helloTimer = setTimeout(() => {
    setStatus('');
    ui.message.textContent = NO_HOST_MESSAGE;
  }, HELLO_WAIT_MS);
}
