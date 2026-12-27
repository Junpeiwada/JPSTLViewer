// 画面に重ねる印（2D の canvas #marks）。Claude の印（紫の破線）と、ユーザーの描き込み（赤・青・緑の実線）。
// ユーザーの描き込み（ペン・文字。ピン・矢印・面は後の波）は CAD の座標で持ち、描くたびに画面へ直すので、視点を回しても形に付いてくる。
// 描く処理は「描画先の 2D コンテキストに描く」関数（paint）にして、画面用（draw）と撮影用（capture）で共有する。
import * as THREE from 'three';
import { dirFromCad, dirToCad, fromCad, toCad, type AxesKind, type Vec3 } from './axes';
import { buildAdjacency, nearestTriangles, pickFace, type Adjacency, type FaceFit, type MeshData, type NearestHit } from './facepick';
import { Picker } from './pick';
import {
  distToSegment, faceFitToCad, isDrawableClaudeMark, MarkStore, MAX_MARKS, PEN_MAX_POINTS, roundDir, roundVec, thin,
  type Item, type MarkColor, type UserMark,
} from './markStore';

export type { MarkColor, UserMark };

// ===== 見た目の定数 ===================================================
const CLAUDE_COLOR = '#7B3FE4';   // Claude の印の色（紫）
const HALO_COLOR = 'rgba(255, 255, 255, 0.9)'; // 線・文字の下に敷く縁取り（モデルの上でも読めるように）
const RING_R = 9;                 // 点の丸の半径（px）
const RING_DASH = [4, 3];         // 破線（紫の破線は Claude、実線はユーザー）
const RING_W = 2;                 // 丸の線の太さ（px）
const HALO_W = 4;                 // 縁取りの太さ（px）
const FONT = '12px -apple-system, "Segoe UI", sans-serif';
const FONT_BOLD = 'bold 12px -apple-system, "Segoe UI", sans-serif';
const LABEL_GAP = 4;              // 丸から番号・札までの間（px）
const NOTE_PAD = 4;               // 札の内側の余白（px）
const MAX_SHOT_PX = 1600;         // 撮影画像の長辺の上限
const SHOT_WAIT_MS = 5000;        // 撮影のとき、canvas の大きさが 0 の間待つ上限（隠れた webview 用）
const SHOT_POLL_MS = 100;         // 待つときの確かめ間隔

// ユーザーの描き込み
export const MARK_COLORS: Record<MarkColor, string> = { red: '#e5341d', blue: '#1f6feb', green: '#1a9e3e' };
const PEN_W = 3;                  // ペンの線の太さ（px）
const PEN_MAX_RAW = 4000;         // ドラッグ中に溜める点の上限（超えたらその場で半分に間引く）
const SLICE_MS = 12;              // 点ごとのレイを飛ばす処理を 1 回に続ける時間。超えたら一度画面に返す
const CLICK_PX = 4;               // 押してから離すまでにこれ以上動いたらドラッグとみなす（計測と同じ）
const ERASE_PX = 8;               // 消しゴムが線・文字に届く画面上の距離
const TEXT_FONT = 'bold 14px -apple-system, "Segoe UI", sans-serif';
const TEXT_DOT_R = 3;             // 文字の置き場所の点の半径（px）
const TEXT_GAP = 8;               // 点から文字までの間（px）
const TEXT_MAX_LEN = 200;         // 文字の入力欄に打てる文字数
const INPUT_W = 160;              // 文字の入力欄の幅（px）
const INPUT_H = 30;               // 文字の入力欄の高さの見込み（画面の端に収めるため）
const INPUT_MARGIN = 4;           // 入力欄と画面の端の間（px）
const PIN_R = 6;                  // ピンの丸の半径（px）
const PIN_NORMAL_PX = 16;         // ピンの法線の線の長さ（画面上、px）
const ARROW_W = 3;                // 矢印の線の太さ（px）
const ARROW_HEAD = 11;            // 矢じりの長さ（px）
const ARROW_MIN_MM = 0.001;       // これより短い矢印（始点と終点が同じ）は置かない
const FACE_OPACITY = 0.45;        // 面の塗りの不透明度
const FACE_OFFSET = -2;           // 面の塗りの polygonOffset（元の面とちらつかないよう手前へ寄せる）
// ======================================================================

/**
 * 重い処理の途中で画面に返す。setTimeout は、裏に回ったときなどにブラウザが 1 回 1 秒まで間引くことがあり、
 * 何十回も返すと待ちだけで数十秒になりうるので、間引かれない MessageChannel を使う
 */
function yieldToScreen(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

export type Tool = 'none' | 'pen' | 'eraser' | 'text' | 'pin' | 'arrow' | 'face';

export interface CameraCad { pos: Vec3; target: Vec3; up: Vec3 }
export interface PartState { name: string; visible: boolean }

/** 拡張から届く Claude の印。座標はファイルの CAD の軸・mm（約束は計画書「約束」のとおり） */
export interface ClaudeMark {
  kind: 'point' | 'segment' | 'box' | 'face';
  at?: Vec3;
  to?: Vec3;
  min?: Vec3;
  max?: Vec3;
  normal?: Vec3;  // face のとき、面を拾い直すときの向きの手がかり（あれば）
  text?: string;
}

/** 座標の枠（どの形式で読んだか・モデルのローカルへの移動量）。読み込みのたびに変わるので描くたびに尋ねる */
export interface AxesFrame {
  kind: AxesKind;
  origin: Vec3;
}

export interface MarksOptions {
  pickable: (o: THREE.Object3D) => boolean;           // レイを当てる対象か（計測と同じ絞り込み）
  partOf: (o: THREE.Object3D) => string | undefined;  // 当たった物の部品名（部品の無い STL は undefined）
  onChange: () => void;                               // 描き込み・道具・色・取り消しの可否が変わった
  // 面の塗り（three のメッシュ）が増減したとき、WebGL を描き直す。省けば renderNow（撮影用の描き直し）で代える
  requestRender?: () => void;
}

interface Px { x: number; y: number } // canvas 上の CSS px

// 面ごとのメッシュの写し（content のローカル・mm）。隣り合いの表は初めて面を拾うときに 1 回だけ作る
interface PickedFace { tris: Uint32Array; fit: FaceFit; truncated: boolean }
interface MeshEntry { geometry: THREE.BufferGeometry; index: THREE.BufferAttribute | null; rel: THREE.Matrix4; data: MeshData; adj: Adjacency | null; adjFailed: boolean }
// 面の塗り 1 つ。mesh が無いのは、面が見つからなかった（点とラベルだけ出す）もの。source は塗った面を持つメッシュ（部品の表示に合わせる）
// data は塗りを作ったときのメッシュの写し（形・index・content からの行列が変わると entryOf が別の物を返すので、違えば作り直す）
interface Paint { sig: string; source?: THREE.Mesh; mesh?: THREE.Mesh; data?: MeshData }
// 拾った三角形の覚え。三角形の番号は geometry と index（層の切り替えで張り替わる）に対するものなので、両方が同じときだけ使う
interface Known { mesh: THREE.Mesh; tris: Uint32Array; sig: string; geometry: THREE.BufferGeometry; index: THREE.BufferAttribute | null }
// 塗りたい面 1 つ（ユーザーの face の印か Claude の face の印）
interface FaceWant { key: string; sig: string; at: Vec3; normal?: Vec3; part?: string; color: string }

// 描き終えた線をモデル上の点に直す仕事。離した瞬間のカメラの複製を持つ（直す間に視点が動いてもずれないように）
interface PenJob { pts: Px[]; color: MarkColor; cam: THREE.PerspectiveCamera; rect: DOMRect; gen: number; done: number }

export class Marks {
  // Claude の印は CAD の座標のまま持つ。再読込で形の中心が動くと origin も変わるので、描くたびに変換する
  private claude: ClaudeMark[] = [];
  private readonly store = new MarkStore(); // 描き込みの並び・取り消しの履歴・id と label（markStore.ts）
  private gen = 0; // setUserMarks のたびに増やす。古い仕事の結果を捨てるため
  private _tool: Tool = 'none';
  private _color: MarkColor = 'red';
  private _notice = ''; // 最後の知らせ（notice）

  private stroke: { pointerId: number; pts: Px[]; rect: DOMRect } | null = null; // ドラッグ中の線（画面の点だけ）
  private jobs: PenJob[] = [];                                                   // 3D の点に直している最中の線
  private running = false;
  private settlers: (() => void)[] = [];                                           // settle() で待っている人
  private onProgress: ((done: number, total: number) => void) | null = null;       // settle() で待つ間の進み具合の知らせ先
  /** 線を 3D に直す処理の内訳（最後の一続きの分）。遅いとき、計算と画面に返した待ちのどちらかをログから見分けるため */
  readonly work = { calcMs: 0, waitMs: 0, yields: 0 };
  private settledPts = 0;                                                         // 待ち始めてから済んだ線の点の数（線が複数でも進み具合を戻さない）
  private erasing: { pointerId: number; items: Item[] } | null = null;
  private down: { x: number; y: number; pointerId: number } | null = null;       // クリックで置く道具の押した位置
  private textBox: { input: HTMLInputElement; at: Vec3; part?: string; color: MarkColor } | null = null;
  private arrowFirst: { from: Vec3; part?: string; color: MarkColor } | null = null; // 矢印の 1 回目のクリック（始点）
  private hover: Px | null = null;                                                    // 矢印の仮の線のためのポインタ（canvas 上の px）

  // 面の塗り（three のメッシュ）。main.ts が content に足す。モデルを入れ替えても残す（中身は modelChanged で作り直す）
  readonly overlay = new THREE.Group();
  private readonly paints = new Map<string, Paint>();                   // key（ユーザーの印は id・Claude の印は claude<番号>）→ 塗り
  private entries = new WeakMap<THREE.Mesh, MeshEntry>();
  private readonly known = new Map<string, Known>(); // 拾った三角形（取り消し→やり直し・部品の表示の切り替えで同じ塗りを戻す。sig が違えば使わない）
  private claudeFaces: FaceWant[] = [];
  private clip: THREE.Plane[] = [];                                      // 断面の平面（ワールド座標）

  private readonly cv: HTMLCanvasElement;
  private readonly picker: Picker;
  private drawn = false; // 画面の canvas に何か描いてある（印が無くなったら 1 回だけ消す）

  constructor(
    private readonly canvas: HTMLCanvasElement, // WebGL の canvas
    private readonly camera: THREE.PerspectiveCamera,
    private readonly model: THREE.Object3D,     // content。座標はこのローカル（計測 Measure と同じ）
    private readonly frame: () => AxesFrame,
    // 撮影の直前に WebGL を 1 フレーム描かせる
    private readonly renderNow: () => void,
    private readonly opts: MarksOptions,
  ) {
    this.cv = document.createElement('canvas');
    this.cv.id = 'marks';
    this.cv.hidden = true; // 描くものも道具も無い間は出さない（updateVisible）
    canvas.after(this.cv);
    this.picker = new Picker(canvas, camera, model, opts.pickable);
    this.overlay.name = 'marks-overlay';
    this.overlay.userData.overlay = true;

    // 描くモードで左ドラッグを取るときだけ preventDefault / stopPropagation をかける（右ドラッグ・ホイール・Alt は通す）
    canvas.addEventListener('pointerdown', (e) => this.onDown(e));
    canvas.addEventListener('pointermove', (e) => this.onMove(e));
    canvas.addEventListener('pointerup', (e) => this.onUp(e));
    canvas.addEventListener('pointercancel', (e) => this.onCancel(e));
    canvas.addEventListener('lostpointercapture', (e) => this.onCancel(e));
    // 矢印の 1 回目のあと、ポインタが canvas の外に出たら仮の線を消す（最後の位置に張り付かせない）
    canvas.addEventListener('pointerleave', () => {
      if (this.arrowFirst && this.hover) {
        this.hover = null;
        this.draw();
      }
    });
  }

  // ---- 最後の知らせ -------------------------------------------------

  /**
   * 最後の知らせ（文字列。無ければ ''）。いまは印の個数の上限で足せなかったときの文だけ。
   * onChange で main 側が読んで帯か一覧に出す。個数が上限を下回る・setUserMarks・clearNotice で消える
   */
  get notice(): string {
    return this._notice !== '' && this.store.list.length >= MAX_MARKS ? this._notice : '';
  }

  clearNotice() {
    this._notice = '';
  }

  /** 印の個数が上限なら知らせを出して true（足す側はこれが true なら足さない） */
  private full(): boolean {
    if (this.store.list.length < MAX_MARKS) {
      return false;
    }
    this._notice = `印が多すぎます（${MAX_MARKS} 個まで）`;
    this.opts.onChange();
    return true;
  }

  /** 足す。上限なら知らせを出して false */
  private addMark(mark: UserMark): boolean {
    if (this.full()) {
      return false;
    }
    return this.store.add(mark);
  }

  /** なぞり消しの途中で抜いた分を先に履歴へ流す（なぞりは続ける）。store を変える入口の前で呼ぶ（並びの入れ替わりを防ぐ） */
  private flushErase() {
    const er = this.erasing;
    if (er && er.items.length > 0) {
      this.store.commitRemoved(er.items);
      er.items = [];
    }
  }

  // ---- 道具・色 ----------------------------------------------------

  get tool(): Tool {
    return this._tool;
  }

  /** 道具を替える。描きかけの線・入力中の文字・矢印の 1 回目はやめる */
  setTool(t: Tool) {
    if (t === this._tool) {
      return;
    }
    this.cancel();
    this.commitErase();
    this._tool = t;
    this.updateVisible();
    this.opts.onChange();
  }

  /** 左ドラッグを取る道具（ペン・消しゴム）を選んでいるか */
  get drawing(): boolean {
    return this._tool === 'pen' || this._tool === 'eraser';
  }

  get color(): MarkColor {
    return this._color;
  }

  setColor(c: MarkColor) {
    if (c !== 'red' && c !== 'blue' && c !== 'green') {
      return;
    }
    if (c !== this._color) {
      this._color = c;
      this.opts.onChange();
    }
  }

  // ---- 描き込みの出し入れ・取り消し ---------------------------------------

  get canUndo(): boolean {
    return this.arrowFirst !== null || this.jobs.length > 0 || this.store.canUndo; // 矢印の 1 回目・3D に直している最中の線も取り消せる
  }

  get canRedo(): boolean {
    return this.store.canRedo;
  }

  undo() {
    this.commitErase(); // なぞりの途中の消去も 1 件にまとめてから（同じ id の印を 2 つ作らない）
    if (this.arrowFirst) {
      this.arrowFirst = null; // ⌘Z はまず矢印の 1 回目をやめる
      this.hover = null;
    } else if (this.jobs.length > 0) {
      this.jobs.pop(); // 3D に直している最中の線は、その線を取り消したことにする
    } else if (!this.store.undo()) {
      return;
    }
    this.draw();
    this.opts.onChange();
  }

  redo() {
    this.commitErase();
    if (this.store.redo()) {
      this.draw();
      this.opts.onChange();
    }
  }

  /** ユーザーの描き込みだけ消す（取り消せる）。Claude の印は消さない。3D に直している最中の線も捨てる */
  clearUser() {
    this.commitErase();
    const pending = this.jobs.length > 0 || this.arrowFirst !== null;
    this.jobs = [];
    this.arrowFirst = null; // 矢印の 1 回目もやめる
    this.hover = null;
    if (this.store.clear() || pending) {
      this.draw();
      this.opts.onChange();
    }
  }

  removeUser(id: string) {
    this.flushErase();
    if (this.store.remove(id)) {
      this.refreshFaces();
      this.opts.onChange();
    }
  }

  setMemo(id: string, memo: string) {
    this.flushErase();
    if (this.store.setMemo(id, memo)) {
      this.opts.onChange();
    }
  }

  /** ユーザーの描き込みの写し。ViewState・一覧・送る・get に使う */
  getUserMarks(): UserMark[] {
    return this.store.snapshot();
  }

  /** getUserMarks で保存した描き込みを戻す。形を検査し、壊れた要素は捨てる。取り消しの履歴は空にする */
  setUserMarks(list: unknown) {
    this.gen++;
    this.discardInput();
    this.stroke = null;
    this.erasing = null;
    this.arrowFirst = null;
    this.hover = null;
    this._notice = '';
    this.jobs = [];
    this.known.clear(); // 新しい印の id は振り直されるので、古い id の覚えを持ち越さない
    this.store.load(list);
    this.refreshFaces();
    this.opts.onChange();
  }

  /** 読み込み・再読込・部品の表示の切り替えのあとに main.ts が呼ぶ。面の塗りを作り直す（at・normal から拾い直す） */
  modelChanged() {
    // 形（geometry・index）と content からの行列が変わっていないメッシュの塗り・拾った三角形は使い回す
    // （部品の表示は visible の getter が追う）。変わった・外れたメッシュの分だけ捨てて、draw の refreshFaces で作り直す
    this.model.updateMatrixWorld(true);
    for (const [key, p] of this.paints) {
      const keep = p.source && p.data && this.inModel(p.source) && this.entryOf(p.source)?.data === p.data;
      if (!keep) {
        this.disposePaint(p);
        this.paints.delete(key);
      }
    }
    for (const [key, k] of this.known) {
      if (!this.inModel(k.mesh) || k.mesh.geometry !== k.geometry || k.mesh.geometry.index !== k.index) {
        this.known.delete(key);
      }
    }
    this.draw();
  }

  /** 断面の平面（ワールド座標。空の配列で解除）。当たり判定と面の塗りに当てる */
  setClip(planes: THREE.Plane[]) {
    this.clip = [...planes];
    this.picker.setClip(this.clip);
    for (const p of this.paints.values()) {
      if (p.mesh) {
        (p.mesh.material as THREE.MeshBasicMaterial).clippingPlanes = this.clipForMaterial();
      }
    }
    this.requestRender();
  }

  /**
   * 離した線をモデルの上の点に直す処理が全部終わるまで待つ（空ならすぐ解決。処理が失敗しても解決する）。
   * onProgress には、線の点のうち済んだ数と全体の数を、画面に返すたびに知らせる
   */
  settle(onProgress?: (done: number, total: number) => void): Promise<void> {
    if (!this.running && this.jobs.length === 0) {
      return Promise.resolve();
    }
    const done = new Promise<void>((resolve) => this.settlers.push(resolve));
    if (onProgress) {
      this.onProgress = onProgress;
      this.settledPts = 0;
      this.reportProgress();
    }
    if (!this.running) {
      void this.runJobs(); // 走っていないのに仕事が残っているなら起こす（止まったままにしない）
    }
    return done;
  }

  private reportProgress() {
    const n = this.settledPts;
    this.onProgress?.(this.jobs.reduce((s, j) => s + j.done, n), this.jobs.reduce((s, j) => s + j.pts.length, n));
  }

  /** 描きかけの線・入力中の文字をやめたら true。無ければ false（もう一度の Esc でモードを出る） */
  cancel(): boolean {
    let did = false;
    if (this.stroke) {
      this.stroke = null; // キャプチャは外さない（TrackballControls のものまで外れる）
      did = true;
    }
    if (this.textBox) {
      this.discardInput();
      did = true;
    }
    if (this.arrowFirst) {
      this.arrowFirst = null;
      this.hover = null;
      did = true;
    }
    this.down = null;
    if (did) {
      this.opts.onChange();
      this.draw();
    }
    return did;
  }

  // ---- Claude の印・描画 ------------------------------------------------

  /** 表示する Claude の印の全部。受け取るたびに丸ごと置き換える */
  setClaudeMarks(list: ClaudeMark[]) {
    this.claude = Array.isArray(list) ? list.filter((m) => m && typeof m === 'object') : [];
    // 面の印は塗りの元になる。番号は並びの添字 + 1（描くときの番号と同じ）。塗りは次の draw で作り替える
    this.claudeFaces = [];
    this.claude.forEach((m, i) => {
      if (m.kind === 'face' && isDrawableClaudeMark(m)) {
        const at = m.at as Vec3;
        this.claudeFaces.push({ key: `claude${i + 1}`, sig: `${at}|${m.normal ?? ''}|claude`, at, normal: m.normal, color: CLAUDE_COLOR });
      }
    });
  }

  /** 画面に出す印が 1 つでもあるか（無ければ描画の負荷も今と同じにする）。ユーザーの描き込み・描きかけも含む */
  get hasMarks(): boolean {
    return (
      this.store.list.length > 0 ||
      this.stroke !== null ||
      this.jobs.length > 0 ||
      this.arrowFirst !== null ||
      this.claude.some((m) => isDrawableClaudeMark(m))
    );
  }

  /** 描くものがある・道具を選んでいる間だけ #marks を出す（空の透明 canvas を WebGL の上に重ねたままにしない。docs/development.md） */
  private updateVisible() {
    this.cv.hidden = !this.hasMarks && this._tool === 'none';
  }

  /** 画面の canvas に描き直す。カメラ・モデル・大きさが変わるたびに描画ループから呼ぶ */
  draw() {
    this.refreshFaces(); // 印の一覧と面の塗りを必ず一致させる（取り消し・やり直し・消去・復元のどこから来ても、ここで揃う）
    this.updateVisible();
    if (!this.hasMarks) {
      if (this.drawn) {
        this.cv.getContext('2d')?.clearRect(0, 0, this.cv.width, this.cv.height);
        this.drawn = false;
      }
      return;
    }
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    if (w === 0 || h === 0) {
      return;
    }
    const dpr = window.devicePixelRatio || 1;
    const bw = Math.round(w * dpr);
    const bh = Math.round(h * dpr);
    if (this.cv.width !== bw || this.cv.height !== bh) {
      this.cv.width = bw; // 大きさを変えると中身も消える
      this.cv.height = bh;
    }
    const ctx = this.cv.getContext('2d');
    if (!ctx) {
      return;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    this.paint(ctx, w, h, true);
    this.drawn = true;
  }

  /**
   * WebGL の絵に印を重ねた PNG。長辺は 1600 px まで。描きかけの線・入力欄は写さない。
   * 表に出ていない（大きさ 0）ときは 5 秒まで待ち、それでも 0 なら例外。
   * 隠れた webview では requestAnimationFrame が止まるので setTimeout で待つ。
   * lap を渡すと、段階が終わるたびに名前を付けて呼ぶ（所要時間のログ用）
   */
  async capture(lap?: (name: string) => void): Promise<Uint8Array> {
    const hidden = () =>
      this.canvas.clientWidth === 0 || this.canvas.clientHeight === 0 || this.canvas.width === 0 || this.canvas.height === 0;
    const deadline = Date.now() + SHOT_WAIT_MS;
    while (hidden() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, SHOT_POLL_MS));
    }
    if (hidden()) {
      throw new Error('VSCode のウィンドウが隠れているため撮れません（前面に出してください）');
    }
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    lap?.('表示待ち');
    this.renderNow();
    lap?.('描き直し');
    const shrink = Math.min(1, MAX_SHOT_PX / Math.max(this.canvas.width, this.canvas.height));
    const out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(this.canvas.width * shrink));
    out.height = Math.max(1, Math.round(this.canvas.height * shrink));
    const ctx = out.getContext('2d');
    if (!ctx) {
      throw new Error('撮影用の canvas を作れません');
    }
    ctx.imageSmoothingQuality = 'high'; // 縮小の荒れを抑える
    ctx.drawImage(this.canvas, 0, 0, out.width, out.height);
    // 画面と同じ描画の関数で、CSS px の座標系のまま出力の大きさに拡大して描く（描きかけは写さない）
    ctx.setTransform(out.width / w, 0, 0, out.height / h, 0, 0);
    this.paint(ctx, w, h, false);
    lap?.('縮小と印');
    const blob = await new Promise<Blob | null>((resolve) => out.toBlob(resolve, 'image/png'));
    if (!blob) {
      throw new Error('PNG に書き出せませんでした');
    }
    const png = new Uint8Array(await blob.arrayBuffer());
    lap?.('PNG 化');
    return png;
  }

  /** 印の一覧を、座標系が CSS px（左上が原点・幅 w・高さ h）の 2D コンテキストに描く。画面用と撮影用で共有。live は描きかけも描く */
  private paint(ctx: CanvasRenderingContext2D, w: number, h: number, live: boolean) {
    this.model.updateMatrixWorld(true);
    const f = this.frame();
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.textBaseline = 'middle';
    for (const m of this.store.list) {
      if (m.kind === 'pen') {
        const pts = m.points.map((p) => this.toScreen(fromCad(p, f.kind, f.origin), w, h));
        drawPen(ctx, pts, MARK_COLORS[m.color], m.label);
      } else if (m.kind === 'text') {
        const s = this.toScreen(fromCad(m.at, f.kind, f.origin), w, h);
        if (s) {
          drawText(ctx, s.x, s.y, m.text, MARK_COLORS[m.color]);
        }
      } else if (m.kind === 'pin') {
        const s = this.toScreen(fromCad(m.at, f.kind, f.origin), w, h);
        if (s) {
          let dir: Px | null = null; // 法線の画面上の向き（単位ベクトル）
          if (m.normal) {
            const base = fromCad(m.at, f.kind, f.origin);
            const nl = dirFromCad(m.normal, f.kind); // 法線はモデルのローカルの向きへ（origin は足さない）
            const tip = this.toScreen([base[0] + nl[0], base[1] + nl[1], base[2] + nl[2]], w, h);
            const len = tip ? Math.hypot(tip.x - s.x, tip.y - s.y) : 0;
            if (tip && len > 1e-6) {
              dir = { x: (tip.x - s.x) / len, y: (tip.y - s.y) / len };
            }
          }
          drawPin(ctx, s.x, s.y, dir, MARK_COLORS[m.color], m.label);
        }
      } else if (m.kind === 'arrow') {
        const sg = this.segmentToScreen(fromCad(m.from, f.kind, f.origin), fromCad(m.to, f.kind, f.origin), w, h);
        if (sg) {
          drawArrow(ctx, sg.a, sg.b, MARK_COLORS[m.color], m.label, !sg.bClipped);
        }
      }
      if (m.kind === 'face' && this.paintShown(this.paints.get(m.id))) {
        // 塗りは three のメッシュ（overlay）。ここには面の点と label だけ描く（部品を隠したら出さない）
        const s = this.toScreen(fromCad(m.at, f.kind, f.origin), w, h);
        if (s) {
          drawPin(ctx, s.x, s.y, null, MARK_COLORS[m.color], m.label);
        }
      }
    }
    if (live) {
      const af = this.arrowFirst;
      if (af && this.hover) {
        const a = this.toScreen(fromCad(af.from, f.kind, f.origin), w, h);
        if (a) {
          drawArrow(ctx, a, this.hover, MARK_COLORS[af.color], ''); // 仮の線（ポインタまで）
        }
      }
      for (const j of this.jobs) {
        drawPen(ctx, j.pts, MARK_COLORS[j.color], '');
      }
      if (this.stroke) {
        drawPen(ctx, this.stroke.pts, MARK_COLORS[this._color], '');
      }
    }
    let n = 0;
    for (const m of this.claude) {
      n++; // 番号は claudeMarks の並び順（壊れた印を飛ばしても振り直さない）
      if (!isDrawableClaudeMark(m)) {
        continue;
      }
      const text = typeof m.text === 'string' && m.text !== '' ? m.text : undefined;
      if (m.kind === 'point') {
        const s = this.toScreen(fromCad(m.at as Vec3, f.kind, f.origin), w, h);
        if (s) {
          drawClaudePoint(ctx, s.x, s.y, n, text);
        }
      } else if (m.kind === 'segment') {
        const sg = this.segmentToScreen(fromCad(m.at as Vec3, f.kind, f.origin), fromCad(m.to as Vec3, f.kind, f.origin), w, h);
        if (sg) {
          drawClaudeSegment(ctx, sg.a, sg.b, n, text, !sg.bClipped);
        }
      } else if (m.kind === 'box') {
        const lo = m.min as Vec3;
        const hi = m.max as Vec3;
        const corner = (i: number) => fromCad([i & 1 ? hi[0] : lo[0], i & 2 ? hi[1] : lo[1], i & 4 ? hi[2] : lo[2]], f.kind, f.origin);
        const segs: [Px, Px][] = [];
        for (let i = 0; i < 8; i++) {
          for (const bit of [1, 2, 4]) {
            if (!(i & bit)) {
              const sg = this.segmentToScreen(corner(i), corner(i | bit), w, h); // 辺ごとに near 面で切る
              if (sg) {
                segs.push([sg.a, sg.b]);
              }
            }
          }
        }
        drawClaudeBox(ctx, segs, n, text);
      } else if (m.kind === 'face' && this.paintShown(this.paints.get(`claude${n}`))) {
        const s = this.toScreen(fromCad(m.at as Vec3, f.kind, f.origin), w, h);
        if (s) {
          drawClaudePoint(ctx, s.x, s.y, n, text);
        }
      }
    }
    ctx.restore();
  }

  // ---- 面の塗り ---------------------------------------------------------

  /** 塗りを印の一覧に合わせる。変わったら WebGL を描き直す */
  private refreshFaces() {
    if (this.syncFaces()) {
      this.requestRender();
    }
  }

  private requestRender() {
    if (this.opts.requestRender) {
      this.opts.requestRender();
    } else {
      this.renderNow();
    }
  }

  private clipForMaterial(): THREE.Plane[] | null {
    return this.clip.length > 0 ? [...this.clip] : null;
  }

  /** 自分と祖先（content まで）がすべて表示か。Raycaster・描画は visible の連鎖を見ないものがあるのでここで見る */
  private isShown(o: THREE.Object3D): boolean {
    for (let p: THREE.Object3D | null = o; p; p = p.parent) {
      if (!p.visible) {
        return false;
      }
      if (p === this.model) {
        return true;
      }
    }
    return false; // model に着かない（読み込み直しで外れた古いメッシュ）
  }

  /** 塗り（の札）を出してよいか。面の見つからなかった（点だけの）ものは常に出す。部品を隠したら出さない */
  private paintShown(p: Paint | undefined): boolean {
    return !p || !p.source || this.isShown(p.source);
  }

  /** 印の一覧（ユーザーの face・Claude の face）と塗りを一致させる。増減があれば true */
  private syncFaces(): boolean {
    const want = new Map<string, FaceWant>();
    for (const m of this.store.list) {
      if (m.kind === 'face') {
        want.set(m.id, {
          key: m.id, sig: `${m.at}|${m.normal ?? ''}|${m.color}`, at: m.at, normal: m.normal, part: m.part, color: MARK_COLORS[m.color],
        });
      }
    }
    for (const c of this.claudeFaces) {
      want.set(c.key, c);
    }
    let changed = false;
    for (const [key, p] of this.paints) {
      const w = want.get(key);
      if (!w || w.sig !== p.sig) {
        this.disposePaint(p);
        this.paints.delete(key);
        changed = true;
      }
    }
    const fresh = [...want.values()].filter((w) => !this.paints.has(w.key));
    if (fresh.length > 0) {
      this.buildPaints(fresh);
      changed = true;
    }
    return changed;
  }

  /** content の下にまだ付いているメッシュか（読み込み直して外れた古いメッシュを使わない） */
  private inModel(o: THREE.Object3D): boolean {
    for (let p: THREE.Object3D | null = o; p; p = p.parent) {
      if (p === this.model) {
        return true;
      }
    }
    return false;
  }

  private disposePaint(p: Paint) {
    if (p.mesh) {
      this.overlay.remove(p.mesh);
      p.mesh.geometry.dispose();
      (p.mesh.material as THREE.Material).dispose();
    }
  }

  private disposeAllPaints() {
    for (const p of this.paints.values()) {
      this.disposePaint(p);
    }
    this.paints.clear();
  }

  /** 塗りたい面を作る。置いたときに覚えた三角形があればそれを、無ければ at・normal にいちばん近い三角形から拾い直す */
  private buildPaints(fresh: FaceWant[]) {
    this.model.updateMatrixWorld(true);
    const rest: FaceWant[] = [];
    for (const w of fresh) {
      const k = this.known.get(w.key);
      if (
        k && k.sig === w.sig && this.inModel(k.mesh) && k.mesh.geometry === k.geometry
        && k.mesh.geometry.index === k.index && this.entryOf(k.mesh)
      ) {
        this.addPaint(w, k.mesh, k.tris);
      } else {
        rest.push(w);
      }
    }
    if (rest.length === 0) {
      return;
    }
    const meshes = this.collectMeshes();
    // 写し（entryOf）は絞り込んだ候補にだけ作る（全部のメッシュ分は作らない）
    const entries = meshes.map((m) => ({ mesh: m, part: this.opts.partOf(m) }));
    const parts = new Set(entries.map((e) => e.part));
    const f = this.frame();
    const best: ({ mesh: THREE.Mesh; hit: NearestHit } | null)[] = rest.map(() => null);
    for (const e of entries) {
      // 印に部品名があり、その部品がいまのモデルにあるなら、その部品のメッシュだけを探す
      const idx = rest.map((_, i) => i).filter((i) => !rest[i].part || !parts.has(rest[i].part) || e.part === rest[i].part);
      if (idx.length === 0) {
        continue;
      }
      const entry = this.entryOf(e.mesh); // 候補は今の index に含まれる三角形だけ（写しは今の index で作る）
      if (!entry) {
        continue;
      }
      const hits = nearestTriangles(
        entry.data,
        idx.map((i) => {
          const w = rest[i];
          return { at: fromCad(w.at, f.kind, f.origin), ...(w.normal ? { normal: dirFromCad(w.normal, f.kind) } : {}) };
        }),
      );
      hits.forEach((hit, j) => {
        const cur = best[idx[j]];
        if (hit && (!cur || (hit.aligned && !cur.hit.aligned) || (hit.aligned === cur.hit.aligned && hit.dist < cur.hit.dist))) {
          best[idx[j]] = { mesh: e.mesh, hit };
        }
      });
    }
    rest.forEach((w, i) => {
      const b = best[i];
      const picked = b ? this.pickTris(b.mesh, b.hit.tri) : null;
      if (b && picked) {
        this.known.set(w.key, { mesh: b.mesh, tris: picked.tris, sig: w.sig, geometry: b.mesh.geometry, index: b.mesh.geometry.index });
        this.addPaint(w, b.mesh, picked.tris);
      } else {
        this.paints.set(w.key, { sig: w.sig }); // 面が無い（形が変わった）。点とラベルだけ出す
      }
    });
  }

  /** メッシュの三角形 tri から面を拾う。隣り合いの表が作れない（三角形が多すぎる）ときは null */
  private pickTris(mesh: THREE.Mesh, tri: number): PickedFace | null {
    const entry = this.entryOf(mesh);
    if (!entry) {
      return null;
    }
    if (!entry.adj && !entry.adjFailed) {
      try {
        entry.adj = buildAdjacency(entry.data);
      } catch (err) {
        entry.adjFailed = true;
        console.warn('面を拾えません（隣り合う三角形の表を作れませんでした）', err);
      }
    }
    if (!entry.adj) {
      return null;
    }
    const res = pickFace(entry.data, entry.adj, tri);
    return res.tris.length > 0 ? res : null;
  }

  /** 三角形の一覧から塗りのメッシュを作って overlay に入れる */
  private addPaint(w: FaceWant, source: THREE.Mesh, tris: Uint32Array) {
    const entry = this.entryOf(source);
    if (!entry) {
      this.paints.set(w.key, { sig: w.sig });
      return;
    }
    const { positions } = entry.data;
    const index = entry.data.index;
    const out = new Float32Array(tris.length * 9);
    for (let i = 0; i < tris.length; i++) {
      for (let k = 0; k < 3; k++) {
        const v = (index ? index[3 * tris[i] + k] : 3 * tris[i] + k) * 3;
        out[i * 9 + k * 3] = positions[v];
        out[i * 9 + k * 3 + 1] = positions[v + 1];
        out[i * 9 + k * 3 + 2] = positions[v + 2];
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(out, 3));
    const mat = new THREE.MeshBasicMaterial({
      color: w.color, transparent: true, opacity: FACE_OPACITY, depthWrite: false, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: FACE_OFFSET, polygonOffsetUnits: FACE_OFFSET, toneMapped: false,
    });
    mat.clippingPlanes = this.clipForMaterial();
    const mesh = new THREE.Mesh(geo, mat);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.renderOrder = 1;
    mesh.raycast = () => {}; // 当たり判定には入れない（元の面に当てる）
    // 部品を隠したら塗りも隠す。visible を元のメッシュの表示（祖先を含む）に連動させ、切り替えのたびの作り直しを要らなくする
    Object.defineProperty(mesh, 'visible', { get: () => this.isShown(source), set: () => {}, configurable: true });
    this.overlay.add(mesh);
    this.paints.set(w.key, { sig: w.sig, source, mesh, data: entry.data });
  }

  /** 当てる対象のメッシュ（重ねる層・面の塗り自身は除く） */
  private collectMeshes(): THREE.Mesh[] {
    const out: THREE.Mesh[] = [];
    const walk = (o: THREE.Object3D) => {
      if (o.userData.overlay) {
        return;
      }
      const m = o as THREE.Mesh;
      if (m.isMesh && m.geometry?.attributes.position && this.opts.pickable(o)) {
        out.push(m);
      }
      for (const c of o.children) {
        walk(c);
      }
    };
    walk(this.model);
    return out;
  }

  /**
   * メッシュの頂点を content のローカル（mm）に直した写しと、隣り合いの表（あとで 1 回だけ作る）。メッシュごとに覚える。
   * 形（geometry）か content からの相対の行列が変わっていたら作り直す。鏡像の行列は巻きが裏返るので頂点の順を直す
   */
  private entryOf(mesh: THREE.Mesh): MeshEntry | null {
    const pos = mesh.geometry?.attributes.position;
    if (!pos) {
      return null;
    }
    // model.updateMatrixWorld(true) は呼ぶ側で 1 回だけ（ここで毎回呼ぶとメッシュ数の 2 乗）。自分と祖先だけ更新する
    mesh.updateWorldMatrix(true, false);
    const rel = new THREE.Matrix4().copy(this.model.matrixWorld).invert().multiply(mesh.matrixWorld);
    const cur = this.entries.get(mesh);
    // index（STL の層の切り替えで張り替わる）も照合する。Raycaster の faceIndex は今の index に対する番号なので、写しも今の index で作る
    if (cur && cur.geometry === mesh.geometry && cur.index === mesh.geometry.index && cur.rel.equals(rel)) {
      return cur;
    }
    const e = rel.elements;
    const n = pos.count;
    const positions = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      const z = pos.getZ(i);
      positions[3 * i] = e[0] * x + e[4] * y + e[8] * z + e[12];
      positions[3 * i + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
      positions[3 * i + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
    }
    let index: ArrayLike<number> | null = mesh.geometry.index ? mesh.geometry.index.array : null;
    if (rel.determinant() < 0) {
      const count = index ? index.length : n;
      const swapped = new Uint32Array(count);
      for (let t = 0; t + 2 < count; t += 3) {
        swapped[t] = index ? index[t] : t;
        swapped[t + 1] = index ? index[t + 2] : t + 2;
        swapped[t + 2] = index ? index[t + 1] : t + 1;
      }
      index = swapped;
    }
    const entry: MeshEntry = { geometry: mesh.geometry, index: mesh.geometry.index, rel, data: { positions, index }, adj: null, adjFailed: false };
    this.entries.set(mesh, entry);
    return entry;
  }

  /** クリックで面を拾って印を置く。何にも当たらない・隣り合いの表を作れないときは置かない（落ちない） */
  private placeFace(clientX: number, clientY: number) {
    if (this.full()) {
      return;
    }
    this.model.updateMatrixWorld(true);
    const hit = this.picker.pick(clientX, clientY, true);
    if (!hit || hit.faceIndex === undefined || !(hit.object as THREE.Mesh).isMesh) {
      return;
    }
    const mesh = hit.object as THREE.Mesh;
    let res: PickedFace;
    try {
      const r = this.pickTris(mesh, hit.faceIndex);
      if (!r) {
        return;
      }
      res = r;
    } catch (err) {
      console.warn('面を拾えませんでした', err);
      return;
    }
    const f = this.frame();
    const at = roundVec(toCad(hit.point.toArray(), f.kind, f.origin));
    const part = this.opts.partOf(hit.object);
    let normal: Vec3 | undefined;
    if (hit.normal) {
      const n = dirToCad(hit.normal.toArray(), f.kind);
      if (Math.hypot(n[0], n[1], n[2]) > 1e-9) {
        normal = roundDir(n);
      }
    }
    const id = this.store.newId();
    const color = this._color;
    const sig = `${at}|${normal ?? ''}|${color}`;
    this.known.set(id, { mesh, tris: res.tris, sig, geometry: mesh.geometry, index: mesh.geometry.index });
    this.addMark({
      id, label: this.store.newLabel('face'), color, kind: 'face', at,
      ...(normal ? { normal } : {}),
      fit: faceFitToCad(res.fit, f.kind, f.origin),
      ...(res.truncated ? { truncated: true as const } : {}),
      ...(part ? { part } : {}),
    });
    this.draw();
    this.opts.onChange();
  }

  /** ワールドの点が、断面で切り落とした側（平面の裏側）にあるか（Picker と同じ判定） */
  private cutOff(world: THREE.Vector3): boolean {
    return this.clip.some((pl) => pl.distanceToPoint(world) < 0);
  }

  /** モデルのローカル座標を CSS px に。カメラの後ろ・断面で切り落とした側なら null */
  private toScreen(local: Vec3, w: number, h: number): THREE.Vector2 | null {
    const world = new THREE.Vector3(local[0], local[1], local[2]).applyMatrix4(this.model.matrixWorld);
    if (this.cutOff(world)) {
      return null; // 断面で切り落とした側の点は描かない（浮かせない）
    }
    const p = world.project(this.camera);
    if (p.z < -1 || p.z > 1) {
      return null;
    }
    return new THREE.Vector2(((p.x + 1) / 2) * w, ((1 - p.y) / 2) * h);
  }

  /**
   * モデルのローカル座標の線分を、カメラの near 面で切ってから CSS px に直す（端がカメラの後ろに回っても、見える部分は残す）。
   * 両端が near 面の後ろなら null。bClipped は b 側を切ったか（矢じりを付けない判断に使う）
   */
  private segmentToScreen(a: Vec3, b: Vec3, w: number, h: number): { a: Px; b: Px; bClipped: boolean } | null {
    const near = this.camera.near;
    const toView = (v: Vec3) =>
      new THREE.Vector3(v[0], v[1], v[2]).applyMatrix4(this.model.matrixWorld).applyMatrix4(this.camera.matrixWorldInverse);
    if (this.clip.length > 0) {
      const wa = new THREE.Vector3(a[0], a[1], a[2]).applyMatrix4(this.model.matrixWorld);
      const wb = new THREE.Vector3(b[0], b[1], b[2]).applyMatrix4(this.model.matrixWorld);
      if (this.cutOff(wa) || this.cutOff(wb)) {
        return null; // 端が断面の裏側の線は飛ばす
      }
    }
    const pa = toView(a);
    const pb = toView(b);
    const inA = pa.z < -near; // カメラは -z を向く。-near より奥なら near 面の前
    const inB = pb.z < -near;
    if (!inA && !inB) {
      return null;
    }
    let bClipped = false;
    if (!inA || !inB) {
      const t = (-near - pa.z) / (pb.z - pa.z);
      const c = pa.clone().lerp(pb, t);
      c.z = -near;
      if (inA) {
        pb.copy(c);
        bClipped = true;
      } else {
        pa.copy(c);
      }
    }
    const px = (v: THREE.Vector3): Px => {
      const p = v.applyMatrix4(this.camera.projectionMatrix);
      return { x: ((p.x + 1) / 2) * w, y: ((1 - p.y) / 2) * h };
    };
    return { a: px(pa), b: px(pb), bClipped };
  }

  // ---- ポインタ ---------------------------------------------------------

  private onDown(e: PointerEvent) {
    if (this._tool === 'none' || e.button !== 0) {
      return;
    }
    if (this.stroke || this.erasing) {
      return; // 線・消去の進行中は 2 本目を取らない（進行中のものは pointerup / pointercancel / キャプチャを失ったときに終わる）
    }
    if (this.drawing) {
      if (e.altKey) {
        return; // Alt＋ドラッグは回転（main.ts が回す）
      }
      // 描くモードの左ボタンは、既定の動作（テキスト選択・フォーカス移動）を止める。
      // stopPropagation は、これより後ろに付いたこの canvas 以外のリスナー（祖先・window のバブリング）に届かなくするだけ。
      // 同じ canvas に付いた TrackballControls・計測には効かない（回転を止めているのは main.ts の noRotate）
      e.preventDefault();
      e.stopPropagation();
      this.canvas.setPointerCapture(e.pointerId);
      if (this._tool === 'pen') {
        const rect = this.canvas.getBoundingClientRect();
        this.stroke = { pointerId: e.pointerId, pts: [{ x: e.clientX - rect.left, y: e.clientY - rect.top }], rect };
        this.draw();
      } else {
        this.erasing = { pointerId: e.pointerId, items: [] };
        this.eraseAt(e.clientX, e.clientY);
      }
      return;
    }
    if (this._tool === 'text' || this._tool === 'pin' || this._tool === 'arrow' || this._tool === 'face') {
      this.down = { x: e.clientX, y: e.clientY, pointerId: e.pointerId };
    }
  }

  private onMove(e: PointerEvent) {
    const s = this.stroke;
    const er = this.erasing;
    // 保険: 左ボタンが離れているのに進行中なら、pointerup を取りこぼしたとみなして終わらせる（消しゴムがホバーで消し続けない）
    if (((s && e.pointerId === s.pointerId) || (er && e.pointerId === er.pointerId)) && (e.buttons & 1) === 0) {
      // 右がまだ押されている（buttons !== 0）道ではキャプチャを外さない（TrackballControls のキャプチャまで外れる。cancel() と同じ方針）
      this.finishPointer(e, e.buttons === 0);
      return;
    }
    if (s && e.pointerId === s.pointerId) {
      // 速い往復では通知の前後だけ見ると動いていないように見える。まとめて届いた途中の点も拾う。
      let changed = false;
      for (const sample of e.getCoalescedEvents?.() ?? []) {
        if (this.appendPenPoint(s, sample)) changed = true;
      }
      if (this.appendPenPoint(s, e) || changed) {
        this.draw(); // ドラッグ中は 2D だけ。レイは離したときにまとめて飛ばす
      }
      return;
    }
    if (er && e.pointerId === er.pointerId) {
      this.eraseAt(e.clientX, e.clientY);
      return;
    }
    if (this._tool === 'arrow' && this.arrowFirst) {
      const rect = this.canvas.getBoundingClientRect();
      this.hover = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      this.draw(); // 仮の線をポインタに付ける
    }
  }

  private onUp(e: PointerEvent) {
    // pointerup は押していたボタンが全部離れたとき 1 回だけ来て、button は最後に離したボタン。
    // 左ドラッグ中に右を押して 左 → 右 の順に離すと button は 2 になるので、進行中の線・消去は button を見ずに pointerId だけで終わらせる
    if (this.finishPointer(e)) {
      return;
    }
    const d = this.down;
    this.down = null;
    if (e.button !== 0) {
      return; // クリックで置く道具は左ボタンのときだけ
    }
    if (!d || d.pointerId !== e.pointerId || Math.hypot(e.clientX - d.x, e.clientY - d.y) >= CLICK_PX) {
      return; // ドラッグ（回転）はクリックとして扱わない
    }
    if (this._tool === 'text') {
      this.openInput(e.clientX, e.clientY);
    } else if (this._tool === 'pin') {
      this.placePin(e.clientX, e.clientY);
    } else if (this._tool === 'arrow') {
      this.placeArrowPoint(e.clientX, e.clientY);
    } else if (this._tool === 'face') {
      this.placeFace(e.clientX, e.clientY);
    }
  }

  // ---- ピン・矢印 -------------------------------------------------------

  /** クリックした画面の点 → モデルの表面の点（CAD）・法線（CAD の向き）・部品名。当たらなければ null（計測と同じ吸着） */
  private surfaceAt(clientX: number, clientY: number): { at: Vec3; normal?: Vec3; part?: string } | null {
    this.model.updateMatrixWorld(true);
    const hit = this.picker.pick(clientX, clientY, false);
    if (!hit) {
      return null;
    }
    const f = this.frame();
    const at = roundVec(toCad(hit.point.toArray(), f.kind, f.origin)); // hit.point はモデルのローカル
    let normal: Vec3 | undefined;
    if (hit.normal) {
      const n = dirToCad(hit.normal.toArray(), f.kind);
      const len = Math.hypot(n[0], n[1], n[2]);
      if (len > 1e-9) {
        normal = roundVec([n[0] / len, n[1] / len, n[2] / len]);
      }
    }
    return { at, ...(normal ? { normal } : {}), part: this.opts.partOf(hit.object) };
  }

  private placePin(clientX: number, clientY: number) {
    const s = this.surfaceAt(clientX, clientY);
    if (!s || this.full()) {
      return; // 何にも当たらないクリックでは置かない
    }
    this.addMark({
      id: this.store.newId(), label: this.store.newLabel('pin'), color: this._color, kind: 'pin', at: s.at,
      ...(s.normal ? { normal: s.normal } : {}),
      ...(s.part ? { part: s.part } : {}),
    });
    this.draw();
    this.opts.onChange();
  }

  /** 1 回目のクリックは始点、2 回目は終点で矢印を置く。当たらないクリックは無視 */
  private placeArrowPoint(clientX: number, clientY: number) {
    const s = this.surfaceAt(clientX, clientY);
    if (!s) {
      return;
    }
    const first = this.arrowFirst;
    if (!first) {
      if (this.full()) {
        return; // 上限では 1 回目も置かない
      }
      this.arrowFirst = { from: s.at, part: s.part, color: this._color };
      const rect = this.canvas.getBoundingClientRect();
      this.hover = { x: clientX - rect.left, y: clientY - rect.top };
      this.draw();
      this.opts.onChange();
      return;
    }
    const len = Math.hypot(s.at[0] - first.from[0], s.at[1] - first.from[1], s.at[2] - first.from[2]);
    if (len < ARROW_MIN_MM) {
      return; // 始点と同じ点。1 回目は残す
    }
    this.arrowFirst = null;
    this.hover = null;
    // 個数の上限のときは知らせを出し、1 回目も捨てる（詰まらせない）
    this.addMark({
      id: this.store.newId(), label: this.store.newLabel('arrow'), color: first.color, kind: 'arrow', from: first.from, to: s.at,
      ...(first.part ? { part: first.part } : {}),
    });
    this.draw();
    this.opts.onChange();
  }

  /** 進行中の線・消去を、同じ pointerId なら終わらせる。終わらせたら true */
  private finishPointer(e: PointerEvent, release = true): boolean {
    const s = this.stroke;
    if (s && e.pointerId === s.pointerId) {
      this.stroke = null;
      // 速い線では最後の移動が pointermove に届かない。取りこぼし後のホバー位置は使わない。
      if (e.type === 'pointerup' && e.button === 0) {
        this.appendPenPoint(s, e);
      }
      if (release) {
        this.releaseCapture(e.pointerId);
      }
      // 動かずに入力が中断された場合はクリックと区別する。
      if (s.pts.length === 1 && e.type !== 'pointerup') {
        this.draw();
        this.opts.onChange();
      } else {
        this.finishStroke(s);
      }
      return true;
    }
    const er = this.erasing;
    if (er && e.pointerId === er.pointerId) {
      if (release) {
        this.releaseCapture(e.pointerId);
      }
      this.commitErase();
      return true;
    }
    return false;
  }

  private onCancel(e: PointerEvent) {
    // 入力の中断では描けた所まで確定する。Esc による明示的な取り消しは cancel()。
    this.finishPointer(e, false);
    this.down = null;
  }

  private releaseCapture(id: number) {
    try {
      this.canvas.releasePointerCapture(id);
    } catch {
      // すでに離れている
    }
  }

  // ---- ペン ------------------------------------------------------------

  private appendPenPoint(s: { pts: Px[]; rect: DOMRect }, e: PointerEvent): boolean {
    const p = { x: e.clientX - s.rect.left, y: e.clientY - s.rect.top };
    const last = s.pts[s.pts.length - 1];
    if (p.x === last.x && p.y === last.y) {
      return false;
    }
    if (s.pts.length >= PEN_MAX_RAW) {
      s.pts = thin(s.pts, PEN_MAX_RAW / 2);
    }
    s.pts.push(p);
    return true;
  }

  /** ドラッグが終わった線を、間引いて仕事の列に入れる。レイは時間を区切って飛ばす（重いメッシュでも固めない） */
  private finishStroke(s: { pts: Px[]; rect: DOMRect }) {
    // 離した時点のカメラの複製（レイを飛ばす間に視点が動いても、描いた絵のとおりに当てる）
    // clone(false) は子（ライト・影の部品）まで複製しない。行列・投影は Camera.copy が写す
    this.camera.updateMatrixWorld(true);
    const cam = new THREE.PerspectiveCamera().copy(this.camera, false);
    this.jobs.push({ pts: thin(s.pts, PEN_MAX_POINTS), color: this._color, cam, rect: s.rect, gen: this.gen, done: 0 });
    void this.runJobs();
    this.opts.onChange();
  }

  private async runJobs() {
    if (this.running) {
      return;
    }
    this.running = true;
    Object.assign(this.work, { calcMs: 0, waitMs: 0, yields: 0 });
    try {
      while (this.jobs.length > 0) {
        const job = this.jobs[0];
        let mark: UserMark | null = null;
        try {
          mark = await this.projectJob(job);
        } catch (err) {
          console.error('線を 3D の点に直せませんでした（この線は捨てます）', err); // 失敗した線で後ろの線を止めない
        }
        if (this.jobs[0] !== job) {
          continue; // 取り消し・すべて消す・setUserMarks で捨てられた
        }
        this.jobs.shift();
        this.settledPts += job.pts.length;
        try {
          if (mark && job.gen === this.gen) {
            this.flushErase(); // なぞり消しの途中の分を先に履歴へ（取り消し・やり直しで並びが入れ替わらないように）
            this.addMark(mark);
          }
          this.draw();
          this.opts.onChange();
        } catch (err) {
          console.error('線を置いたあとの描き直しで失敗しました（続けます）', err); // 例外で jobs を残して settle() を止めない
        }
      }
    } finally {
      this.running = false;
      this.onProgress = null;
      const waiting = this.settlers;
      this.settlers = [];
      for (const resolve of waiting) {
        resolve();
      }
    }
  }

  /**
   * 画面の点列 → モデル上の点列（CAD の座標）。当たった点は、当たった時点で CAD に直して持つ（途中で再読込が入って座標の枠が変わってもずれない）。
   * 当たらない点は、直前に当たった点を通りカメラを向く平面に置く（その平面のためのワールドの anchor は別に持つ）
   */
  private async projectJob(job: PenJob): Promise<UserMark | null> {
    const picker = new Picker(this.canvas, job.cam, this.model, this.opts.pickable);
    picker.setClip(this.clip); // 断面で切った側には描かない
    const cads: (Vec3 | null)[] = [];                 // 当たった点（CAD）。当たらなければ null
    const anchors: (THREE.Vector3 | null)[] = [];     // 当たった点（ワールド）。平面の anchor 用
    let part: string | undefined;
    let first = true;
    let t0 = performance.now();
    this.model.updateMatrixWorld(true);
    for (const p of job.pts) {
      const hit = picker.pick(job.rect.left + p.x, job.rect.top + p.y, true);
      if (hit) {
        const f = this.frame();
        cads.push(roundVec(toCad(hit.point.toArray(), f.kind, f.origin))); // hit.point はモデルのローカル
        anchors.push(this.model.localToWorld(hit.point.clone()));
        if (first) {
          part = this.opts.partOf(hit.object);
          first = false;
        }
      } else {
        cads.push(null);
        anchors.push(null);
      }
      job.done++;
      if (performance.now() - t0 > SLICE_MS) {
        this.reportProgress();
        const y0 = performance.now();
        this.work.calcMs += y0 - t0;
        await yieldToScreen();
        t0 = performance.now();
        this.work.waitMs += t0 - y0;
        this.work.yields++;
        if (job.gen !== this.gen || !this.jobs.includes(job)) {
          return null;
        }
        this.model.updateMatrixWorld(true);
      }
    }
    this.work.calcMs += performance.now() - t0;
    if (job.gen !== this.gen || !this.jobs.includes(job)) {
      return null;
    }
    this.model.updateMatrixWorld(true);
    // 1 点も当たらなければ、モデルの外接球の中心（注視点の代わり）を通る平面
    const sphere = this.modelSphere();
    let anchor = anchors.find((a) => a) ?? sphere.center;
    const fallback = planeFallbackDist(job.cam, sphere);
    const f = this.frame();
    const points: Vec3[] = [];
    for (let i = 0; i < cads.length; i++) {
      let c = cads[i];
      if (c) {
        anchor = anchors[i] ?? anchor;
      } else {
        const w = planePoint(job.cam, job.rect, job.pts[i], anchor, fallback);
        c = w ? roundVec(toCad(this.model.worldToLocal(w).toArray(), f.kind, f.origin)) : null;
      }
      if (c) {
        const prev = points[points.length - 1];
        if (!prev || prev[0] !== c[0] || prev[1] !== c[1] || prev[2] !== c[2]) {
          points.push(c);
        }
      }
    }
    if (points.length === 0) {
      return null;
    }
    return {
      id: this.store.newId(), label: this.store.newLabel('pen'), color: job.color, kind: 'pen', points,
      ...(part ? { part } : {}),
    };
  }

  /** モデルの外接球（ワールド）。注視点が Marks から見えないので、その中心を代わりに使う */
  private modelSphere(): THREE.Sphere {
    this.model.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(this.model);
    return box.isEmpty()
      ? new THREE.Sphere(this.model.getWorldPosition(new THREE.Vector3()), 1)
      : box.getBoundingSphere(new THREE.Sphere());
  }

  // ---- 消しゴム ---------------------------------------------------------

  /** 画面の点に届く線・文字のうち、いちばん上（最後に描いた）の 1 つを消す。1 回のなぞりは履歴の 1 件にまとめる */
  private eraseAt(clientX: number, clientY: number) {
    const er = this.erasing;
    if (!er) {
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    this.model.updateMatrixWorld(true);
    const f = this.frame();
    const list = this.store.list;
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      let hit = false;
      if (m.kind === 'pen') {
        const pts = m.points.map((p) => this.toScreen(fromCad(p, f.kind, f.origin), w, h));
        if (pts.length === 1 && pts[0]) {
          hit = Math.hypot(x - pts[0].x, y - pts[0].y) <= ERASE_PX;
        }
        for (let k = 1; k < pts.length && !hit; k++) {
          const a = pts[k - 1];
          const b = pts[k];
          hit = !!a && !!b && distToSegment(x, y, a, b) <= ERASE_PX;
        }
      } else if (m.kind === 'text') {
        const s = this.toScreen(fromCad(m.at, f.kind, f.origin), w, h);
        if (s) {
          const tw = this.textWidth(m.text);
          hit = x >= s.x - ERASE_PX && x <= s.x + TEXT_GAP + tw + ERASE_PX && Math.abs(y - s.y) <= 10 + ERASE_PX / 2;
        }
      } else if (m.kind === 'pin') {
        const s = this.toScreen(fromCad(m.at, f.kind, f.origin), w, h);
        hit = !!s && Math.hypot(x - s.x, y - s.y) <= PIN_R + ERASE_PX;
      } else if (m.kind === 'arrow') {
        const sg = this.segmentToScreen(fromCad(m.from, f.kind, f.origin), fromCad(m.to, f.kind, f.origin), w, h);
        hit = !!sg && distToSegment(x, y, sg.a, sg.b) <= ERASE_PX;
      } else if (m.kind === 'face') {
        // 当たりは面の点と札のまわり（塗りの全域ではない）
        const s = this.toScreen(fromCad(m.at, f.kind, f.origin), w, h);
        hit = !!s && this.paintShown(this.paints.get(m.id)) && x >= s.x - PIN_R - ERASE_PX
          && x <= s.x + PIN_R + LABEL_GAP + this.labelWidth(m.label) + ERASE_PX && Math.abs(y - s.y) <= PIN_R + ERASE_PX;
      }
      if (hit) {
        const item = this.store.takeAt(i);
        if (item) {
          er.items.push(item);
        }
        this.draw();
        this.opts.onChange();
        return;
      }
    }
  }

  private commitErase() {
    const er = this.erasing;
    this.erasing = null;
    if (er && er.items.length > 0) {
      this.store.commitRemoved(er.items);
      this.opts.onChange();
    }
  }

  private labelWidth(s: string): number {
    const ctx = this.cv.getContext('2d');
    if (!ctx) {
      return s.length * 8;
    }
    ctx.save();
    ctx.font = FONT_BOLD;
    const w = ctx.measureText(s).width;
    ctx.restore();
    return w;
  }

  private textWidth(s: string): number {
    const ctx = this.cv.getContext('2d');
    if (!ctx) {
      return s.length * 8;
    }
    ctx.save();
    ctx.font = TEXT_FONT;
    const w = ctx.measureText(s).width;
    ctx.restore();
    return w;
  }

  // ---- 文字 ------------------------------------------------------------

  /** クリックした所に入力欄を出す。Enter（IME の変換中は除く）か欄の外を押して確定、Esc でやめる */
  private openInput(clientX: number, clientY: number) {
    this.closeInput(true);
    this.model.updateMatrixWorld(true);
    // モデルに当たらない所なら、モデルの外接球の中心を通りカメラを向く平面に置く
    let at: THREE.Vector3 | null = null;
    let part: string | undefined;
    const hit = this.picker.pick(clientX, clientY, true);
    if (hit) {
      at = this.model.localToWorld(hit.point.clone());
      part = this.opts.partOf(hit.object);
    } else {
      const rect = this.canvas.getBoundingClientRect();
      const sphere = this.modelSphere();
      at = planePoint(
        this.camera, rect, { x: clientX - rect.left, y: clientY - rect.top }, sphere.center, planeFallbackDist(this.camera, sphere),
      );
    }
    if (!at) {
      return;
    }
    const f = this.frame();
    const cad = roundVec(toCad(this.model.worldToLocal(at).toArray(), f.kind, f.origin));

    const color = this._color;
    const input = document.createElement('input');
    input.type = 'text';
    input.setAttribute('aria-label', '指示の文字');
    input.maxLength = TEXT_MAX_LEN;
    Object.assign(input.style, {
      position: 'fixed',
      // 画面の端ではみ出さないように収める
      left: `${Math.max(INPUT_MARGIN, Math.min(clientX + 6, window.innerWidth - INPUT_W - INPUT_MARGIN))}px`,
      top: `${Math.max(INPUT_MARGIN, Math.min(clientY - 14, window.innerHeight - INPUT_H - INPUT_MARGIN))}px`,
      width: `${INPUT_W}px`,
      zIndex: '30',
      font: TEXT_FONT,
      padding: '2px 6px',
      border: `2px solid ${MARK_COLORS[color]}`,
      borderRadius: '4px',
      background: '#ffffff',
      color: MARK_COLORS[color],
      outline: 'none',
      boxSizing: 'border-box',
    });
    // 入力欄のキーはビューアのショートカット（window の keydown）に伝えない
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.isComposing || e.keyCode === 229) {
        return; // 変換中の Enter・Esc は変換の操作
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        this.closeInput(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.closeInput(false);
      }
    });
    input.addEventListener('keyup', (e) => e.stopPropagation());
    input.addEventListener('keypress', (e) => e.stopPropagation());
    input.addEventListener('blur', () => this.closeInput(true));
    this.textBox = { input, at: cad, part, color };
    document.body.append(input);
    input.focus();
    this.opts.onChange();
  }

  /** 入力欄を閉じる。commit で空でなければ文字を置く */
  private closeInput(commit: boolean) {
    const box = this.textBox;
    if (!box) {
      return;
    }
    this.textBox = null; // 先に外す（remove で blur が呼ばれても二重に確定しない）
    const text = box.input.value.trim();
    box.input.remove();
    if (commit && text) {
      this.addMark({
        id: this.store.newId(), label: this.store.newLabel('text'), color: box.color, kind: 'text', at: box.at, text,
        ...(box.part ? { part: box.part } : {}),
      });
      this.draw();
    }
    this.opts.onChange();
  }

  private discardInput() {
    this.closeInput(false);
  }

}

/** 当たらない点を置く平面が、カメラの後ろに回ったときに使う距離。カメラから外接球の中心までの距離（0 に近ければ外接球の半径） */
function planeFallbackDist(cam: THREE.PerspectiveCamera, sphere: THREE.Sphere): number {
  const d = Math.abs(sphere.center.distanceTo(cam.getWorldPosition(new THREE.Vector3())));
  return d > 1e-6 ? d : sphere.radius > 0 ? sphere.radius : 1;
}

/**
 * 画面の点（canvas 上の px）から出るレイが、anchor（ワールド）を通りカメラを向く平面と交わる点。
 * 平面がカメラの後ろ（交わらない）なら、カメラの前 fallbackDist の平面に落とす（線が何も言わずに消えない）
 */
function planePoint(cam: THREE.PerspectiveCamera, rect: DOMRect, p: Px, anchor: THREE.Vector3, fallbackDist: number): THREE.Vector3 | null {
  const ndc = new THREE.Vector2((p.x / rect.width) * 2 - 1, -(p.y / rect.height) * 2 + 1);
  const ray = new THREE.Raycaster();
  ray.setFromCamera(ndc, cam);
  const dir = cam.getWorldDirection(new THREE.Vector3());
  const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(dir, anchor);
  const hit = ray.ray.intersectPlane(plane, new THREE.Vector3());
  if (hit) {
    return hit;
  }
  const front = cam.getWorldPosition(new THREE.Vector3()).addScaledVector(dir, fallbackDist);
  return ray.ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(dir, front), new THREE.Vector3());
}

/** ユーザーのペンの線。白い縁取りを敷いてから色の実線。点が null（カメラの後ろ）の所で線を切る。label があれば始点に添える */
function drawPen(ctx: CanvasRenderingContext2D, pts: (Px | null)[], color: string, label: string) {
  ctx.setLineDash([]);
  for (const [style, width] of [[HALO_COLOR, PEN_W + HALO_W], [color, PEN_W]] as const) {
    if (pts.length === 1 && pts[0]) {
      ctx.fillStyle = style;
      ctx.beginPath();
      ctx.arc(pts[0].x, pts[0].y, width / 2, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    ctx.strokeStyle = style;
    ctx.lineWidth = width;
    ctx.beginPath();
    let open = false;
    for (const p of pts) {
      if (!p) {
        open = false;
      } else if (open) {
        ctx.lineTo(p.x, p.y);
      } else {
        ctx.moveTo(p.x, p.y);
        open = true;
      }
    }
    ctx.stroke();
  }
  const start = pts.find((p) => p);
  if (label && start) {
    ctx.font = FONT_BOLD;
    ctx.textAlign = 'left';
    ctx.lineWidth = HALO_W;
    ctx.strokeStyle = HALO_COLOR;
    ctx.strokeText(label, start.x + 6, start.y - 10);
    ctx.fillStyle = color;
    ctx.fillText(label, start.x + 6, start.y - 10);
  }
}

/** ユーザーの文字。置いた点の丸と、縁取りつきの文字 */
function drawText(ctx: CanvasRenderingContext2D, x: number, y: number, text: string, color: string) {
  ctx.setLineDash([]);
  ctx.fillStyle = color;
  ctx.strokeStyle = HALO_COLOR;
  ctx.lineWidth = HALO_W;
  ctx.beginPath();
  ctx.arc(x, y, TEXT_DOT_R, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fill();
  ctx.font = TEXT_FONT;
  ctx.textAlign = 'left';
  ctx.strokeText(text, x + TEXT_GAP, y);
  ctx.fillText(text, x + TEXT_GAP, y);
}

/** 紫の破線の丸＋「◆番号」＋（あれば）白地の札。モデルの裏でも隠さない */
function drawClaudePoint(ctx: CanvasRenderingContext2D, x: number, y: number, n: number, text?: string) {
  ctx.setLineDash([]);
  ctx.strokeStyle = HALO_COLOR;
  ctx.lineWidth = RING_W + HALO_W;
  ctx.beginPath();
  ctx.arc(x, y, RING_R, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash(RING_DASH);
  ctx.strokeStyle = CLAUDE_COLOR;
  ctx.lineWidth = RING_W;
  ctx.beginPath();
  ctx.arc(x, y, RING_R, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);
  drawClaudeLabel(ctx, x + RING_R + LABEL_GAP, y, n, text);
}

/** 紫の破線の矢印（at → to。矢じりは to 側）＋始点の近くに番号と札 */
function drawClaudeSegment(ctx: CanvasRenderingContext2D, a: Px, b: Px, n: number, text?: string, withHead = true) {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  const ux = len > 1e-6 ? (b.x - a.x) / len : 1;
  const uy = len > 1e-6 ? (b.y - a.y) / len : 0;
  const head = Math.min(ARROW_HEAD, len);
  const bx = b.x - ux * head;
  const by = b.y - uy * head;
  const wing = (s: number): Px => ({ x: bx - uy * s * head * 0.45, y: by + ux * s * head * 0.45 });
  // 終点が near 面で切れているときは矢じりを付けない（切り口は本当の先ではない）
  for (const [style, width, dash] of [[HALO_COLOR, RING_W + HALO_W, []], [CLAUDE_COLOR, RING_W, RING_DASH]] as const) {
    ctx.strokeStyle = style;
    ctx.lineWidth = width;
    ctx.setLineDash([...dash]);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    ctx.setLineDash([]); // 矢じり（先の開いた V 字）は破線にすると崩れるので実線で
    if (withHead) {
      ctx.beginPath();
      ctx.moveTo(wing(1).x, wing(1).y);
      ctx.lineTo(b.x, b.y);
      ctx.lineTo(wing(-1).x, wing(-1).y);
      ctx.stroke();
    }
  }
  ctx.setLineDash([]);
  drawClaudeLabel(ctx, a.x + LABEL_GAP, a.y - RING_R, n, text);
}

/** 紫の破線の直方体（12 辺）＋いちばん上の角の近くに番号と札。corners は i の bit0=x・bit1=y・bit2=z が max 側 */
function drawClaudeBox(ctx: CanvasRenderingContext2D, segs: [Px, Px][], n: number, text?: string) {
  for (const [style, width, dash] of [[HALO_COLOR, RING_W + HALO_W, []], [CLAUDE_COLOR, RING_W, RING_DASH]] as const) {
    ctx.strokeStyle = style;
    ctx.lineWidth = width;
    ctx.setLineDash([...dash]);
    ctx.beginPath();
    for (const [p, q] of segs) {
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(q.x, q.y);
    }
    ctx.stroke();
  }
  ctx.setLineDash([]);
  let top: Px | null = null;
  for (const c of segs.flat()) {
    if (!top || c.y < top.y) {
      top = c;
    }
  }
  if (top) {
    drawClaudeLabel(ctx, top.x + LABEL_GAP, top.y - RING_R, n, text);
  }
}

/** ユーザーのピン。点の丸（色）＋ラベル（A, B…）＋法線の向きの短い線（dir は画面上の単位ベクトル） */
function drawPin(ctx: CanvasRenderingContext2D, x: number, y: number, dir: Px | null, color: string, label: string) {
  ctx.setLineDash([]);
  if (dir) {
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + dir.x * PIN_NORMAL_PX, y + dir.y * PIN_NORMAL_PX);
    for (const [style, width] of [[HALO_COLOR, PEN_W + HALO_W], [color, PEN_W]] as const) {
      ctx.strokeStyle = style;
      ctx.lineWidth = width;
      ctx.stroke();
    }
  }
  ctx.fillStyle = color;
  ctx.strokeStyle = HALO_COLOR;
  ctx.lineWidth = HALO_W;
  ctx.beginPath();
  ctx.arc(x, y, PIN_R, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fill();
  ctx.font = FONT_BOLD;
  ctx.textAlign = 'left';
  ctx.strokeText(label, x + PIN_R + LABEL_GAP, y - PIN_R);
  ctx.fillText(label, x + PIN_R + LABEL_GAP, y - PIN_R);
}

/** ユーザーの矢印（a → b。矢じりは b 側のぬりつぶし）。縁取りを敷いてから色の実線。label があれば中点の近くに添える */
function drawArrow(ctx: CanvasRenderingContext2D, a: Px, b: Px, color: string, label: string, withHead = true) {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  if (len < 1e-6) {
    return;
  }
  const ux = (b.x - a.x) / len;
  const uy = (b.y - a.y) / len;
  const head = withHead ? Math.min(ARROW_HEAD, len) : 0; // 終点が near 面で切れているときは矢じりなし
  const bx = b.x - ux * head;
  const by = b.y - uy * head;
  const hw = head * 0.45;
  ctx.setLineDash([]);
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(bx, by);
  for (const [style, width] of [[HALO_COLOR, ARROW_W + HALO_W], [color, ARROW_W]] as const) {
    ctx.strokeStyle = style;
    ctx.lineWidth = width;
    ctx.stroke();
  }
  if (withHead) {
    ctx.beginPath();
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(bx - uy * hw, by + ux * hw);
    ctx.lineTo(bx + uy * hw, by - ux * hw);
    ctx.closePath();
    ctx.strokeStyle = HALO_COLOR;
    ctx.lineWidth = HALO_W;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.fill();
  }
  if (label) {
    const mx = (a.x + b.x) / 2 + 6;
    const my = (a.y + b.y) / 2 - 10;
    ctx.font = FONT_BOLD;
    ctx.textAlign = 'left';
    ctx.lineWidth = HALO_W;
    ctx.strokeStyle = HALO_COLOR;
    ctx.strokeText(label, mx, my);
    ctx.fillStyle = color;
    ctx.fillText(label, mx, my);
  }
}

/** Claude の印の番号（◆n）と、あれば白地の札。(tx, y) は番号の左端・中心の高さ */
function drawClaudeLabel(ctx: CanvasRenderingContext2D, tx: number, y: number, n: number, text?: string) {
  // 番号。縁取りを敷いてから紫で
  ctx.font = FONT_BOLD;
  ctx.textAlign = 'left';
  const num = `◆${n}`;
  ctx.lineWidth = HALO_W;
  ctx.strokeStyle = HALO_COLOR;
  ctx.strokeText(num, tx, y);
  ctx.fillStyle = CLAUDE_COLOR;
  ctx.fillText(num, tx, y);

  if (text) {
    // 札は番号の右隣。白地に紫の細い枠
    const numW = ctx.measureText(num).width;
    ctx.font = FONT;
    const nx = tx + numW + LABEL_GAP;
    const tw = ctx.measureText(text).width;
    const bh = 12 + NOTE_PAD * 2;
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = CLAUDE_COLOR;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.rect(nx, y - bh / 2, tw + NOTE_PAD * 2, bh);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#222222';
    ctx.fillText(text, nx + NOTE_PAD, y);
  }
}
