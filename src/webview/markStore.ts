// ユーザーの描き込みの並び・取り消しとやり直しの履歴・id と label の振り方・保存した値の検査・間引き・点と線分の距離。
// DOM と three に依存しない（Tools/Pointing/check.mjs の checkMarks で検査する）。Marks（marks.ts）が使う。
import { dirToCad, toCad, type AxesKind, type Vec3 } from './axes';
import type { FaceFit } from './facepick';

// ===== 定数 ===========================================================
export const HISTORY_MAX = 200;    // 取り消しの履歴の上限
export const MAX_MARKS = 500;      // 描き込みの個数の上限
export const MAX_TEXT = 1000;      // text・memo・part の文字数の上限
export const MAX_NAME = 64;        // id・label の文字数の上限
export const PEN_MAX_POINTS = 200; // 1 本の線に持つ点の上限
const MAX_SEQ = 1e9;               // id・label の番号の上限（超える番号は形に合わないとして数えない。巨大な番号で ++ が進まなくなるのを防ぐ）
const DECIMALS = 1000;            // 座標は小数 3 桁に丸めて持つ（ViewState と note を小さくする）
// ======================================================================

export type MarkColor = 'red' | 'blue' | 'green';

export interface MarkBase { id: string; label: string; color: MarkColor; part?: string; memo?: string }
/** ユーザーの描き込み。座標はファイルの CAD の軸・mm（約束は docs/実装計画-指示モード-約束.md） */
export type UserMark =
  | (MarkBase & { kind: 'pen'; points: Vec3[] })
  | (MarkBase & { kind: 'text'; at: Vec3; text: string })
  | (MarkBase & { kind: 'pin'; at: Vec3; normal?: Vec3 })
  | (MarkBase & { kind: 'arrow'; from: Vec3; to: Vec3 })
  | (MarkBase & { kind: 'face'; at: Vec3; normal?: Vec3; fit: FaceFit; truncated?: boolean }); // normal はクリックした三角形の法線。truncated は面が大きすぎて途中で打ち切ったとき true

/** 取り消しの履歴の 1 件。items は「いつ・どこに」入れた／抜いた印か */
export interface Item { mark: UserMark; index: number }
export type Op =
  | { t: 'add' | 'remove'; items: Item[] }
  | { t: 'memo'; id: string; before: string | undefined; after: string | undefined };

interface Pt { x: number; y: number }

// ---- 純関数 ----------------------------------------------------------

export function isVec3(v: unknown): v is Vec3 {
  return Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === 'number' && Number.isFinite(x));
}

/** 小数 3 桁に丸める（-0 は 0 にする） */
export function round3(n: number): number {
  return Math.round(n * DECIMALS) / DECIMALS + 0;
}

export function roundVec(v: ArrayLike<number>): Vec3 {
  return [round3(v[0]), round3(v[1]), round3(v[2])];
}

/** 向きのベクトルを、長さ 1 にそろえてから小数 4 桁に丸める（3 桁だと長さが 1 から 0.001 近くずれる） */
export function roundDir(v: ArrayLike<number>): Vec3 {
  const l = Math.hypot(v[0], v[1], v[2]);
  const k = l > 1e-12 ? 1 / l : 1;
  const r = (x: number) => Math.round(x * k * 10000) / 10000 + 0;
  return [r(v[0]), r(v[1]), r(v[2])];
}

/**
 * 面の当てはめ（モデルのローカル・mm）を CAD の軸に直す。点は toCad、向きは dirToCad（origin は足さない）。
 * min・max は 2 つの角を直してから軸ごとに小さい順にそろえる。長さ・面積などは小数 3 桁、向きは roundDir
 */
export function faceFitToCad(fit: FaceFit, kind: AxesKind, origin: Vec3): FaceFit {
  const pt = (v: Vec3): Vec3 => roundVec(toCad(v, kind, origin));
  const box = (min: Vec3, max: Vec3) => {
    const a = toCad(min, kind, origin);
    const b = toCad(max, kind, origin);
    return {
      min: roundVec([Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])]),
      max: roundVec([Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])]),
    };
  };
  switch (fit.kind) {
    case 'plane':
      return { kind: 'plane', center: pt(fit.center), normal: roundDir(dirToCad(fit.normal, kind)), area: round3(fit.area), ...box(fit.min, fit.max) };
    case 'cylinder':
      return {
        kind: 'cylinder', center: pt(fit.center), axis: roundDir(dirToCad(fit.axis, kind)), diameter: round3(fit.diameter),
        length: round3(fit.length), hole: fit.hole, arc: round3(fit.arc), area: round3(fit.area), ...box(fit.min, fit.max),
      };
    default:
      return { kind: 'surface', center: pt(fit.center), area: round3(fit.area), ...box(fit.min, fit.max) };
  }
}

/** 点列を、最初と最後を残して n 点以下に等間隔で間引く（n は 2 以上） */
export function thin<T>(pts: T[], n: number): T[] {
  if (pts.length <= n) {
    return pts;
  }
  const out: T[] = [];
  for (let i = 0; i < n; i++) {
    out.push(pts[Math.round((i * (pts.length - 1)) / (n - 1))]);
  }
  return out;
}

/**
 * Claude の印が描ける形か（kind ごとの必須の項目がそろっているか）。壊れた印は描かずに飛ばす。
 * point は at、segment は at と to、box は min と max、face は at（normal はあれば）が有限の数 3 つ
 */
export function isDrawableClaudeMark(m: unknown): boolean {
  if (!m || typeof m !== 'object') {
    return false;
  }
  const o = m as Record<string, unknown>;
  switch (o.kind) {
    case 'point':
      return isVec3(o.at);
    case 'segment':
      return isVec3(o.at) && isVec3(o.to);
    case 'box':
      return isVec3(o.min) && isVec3(o.max);
    case 'face':
      return isVec3(o.at) && (o.normal === undefined || isVec3(o.normal));
    default:
      return false;
  }
}

/** 点 (x, y) と線分 a-b の距離 */
export function distToSegment(x: number, y: number, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / len2)) : 0;
  return Math.hypot(x - (a.x + t * dx), y - (a.y + t * dy));
}

function clip(s: string): string {
  return s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) : s;
}

/** 保存された 1 要素の形を検査する。壊れていれば null。座標は丸め、文字は上限で切り、200 点を超える線は間引く */
export function sanitize(r: unknown): UserMark | null {
  if (!r || typeof r !== 'object') {
    return null;
  }
  const o = r as Record<string, unknown>;
  const color: MarkColor = o.color === 'blue' || o.color === 'green' ? o.color : 'red';
  const base = {
    id: typeof o.id === 'string' ? o.id : '',
    label: typeof o.label === 'string' ? o.label : '',
    color,
    ...(typeof o.part === 'string' ? { part: clip(o.part) } : {}),
    ...(typeof o.memo === 'string' && o.memo !== '' ? { memo: clip(o.memo) } : {}),
  };
  switch (o.kind) {
    case 'pen': {
      if (!Array.isArray(o.points)) {
        return null;
      }
      const points = thin(o.points.filter(isVec3), PEN_MAX_POINTS).map(roundVec);
      // クリックは元から 1 点。壊れた線の一部を点として復元しない。
      return points.length >= 2 || (o.points.length === 1 && points.length === 1)
        ? { ...base, kind: 'pen', points } : null;
    }
    case 'text':
      return isVec3(o.at) && typeof o.text === 'string' && o.text !== ''
        ? { ...base, kind: 'text', at: roundVec(o.at), text: clip(o.text) }
        : null;
    case 'pin':
      return isVec3(o.at)
        ? { ...base, kind: 'pin', at: roundVec(o.at), ...(isVec3(o.normal) ? { normal: [...o.normal] as Vec3 } : {}) }
        : null;
    case 'arrow':
      return isVec3(o.from) && isVec3(o.to) ? { ...base, kind: 'arrow', from: roundVec(o.from), to: roundVec(o.to) } : null;
    case 'face':
      return isVec3(o.at) && o.fit && typeof o.fit === 'object'
        ? {
          ...base, kind: 'face', at: roundVec(o.at),
          ...(isVec3(o.normal) ? { normal: [...o.normal] as Vec3 } : {}),
          fit: JSON.parse(JSON.stringify(o.fit)) as FaceFit,
          ...(o.truncated === true ? { truncated: true } : {}),
        }
        : null;
    default:
      return null;
  }
}

/** ピンの label（A, B, … Z, AA, …）。n は 1 から */
function pinLabel(n: number): string {
  let s = '';
  for (let k = n; k > 0; k = Math.floor((k - 1) / 26)) {
    s = String.fromCharCode(65 + ((k - 1) % 26)) + s;
  }
  return s;
}

/** pinLabel の逆。A, B, … の形でなければ 0 */
function pinNumber(label: string): number {
  if (!/^[A-Z]+$/.test(label) || label.length > 6) {
    return 0;
  }
  let n = 0;
  for (const c of label) {
    n = n * 26 + (c.charCodeAt(0) - 64);
  }
  return n;
}

/** label の番号の部分。種類に合わない形なら 0（pen1 → 1、ピンは A → 1） */
function labelNumber(kind: UserMark['kind'], label: string): number {
  if (kind === 'pin') {
    return pinNumber(label);
  }
  const m = new RegExp(`^${kind}(\\d+)$`).exec(label);
  if (!m) {
    return 0;
  }
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n <= MAX_SEQ ? n : 0;
}

// ---- 並びと履歴 --------------------------------------------------------

export class MarkStore {
  private user: UserMark[] = [];
  private undoStack: Op[] = [];
  private redoStack: Op[] = [];
  private counters: Record<string, number> = {};
  private idSeq = 0;
  private pending: Item[] = []; // takeAt で抜いたまま、まだ履歴に載せていない分

  /** 並び（読むだけ。変えるときは下の関数を通す） */
  get list(): readonly UserMark[] {
    return this.user;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** 履歴の長さ（検査用） */
  get historyLength(): number {
    return this.undoStack.length;
  }

  /** 写し（ViewState・一覧・送る・get に使う） */
  snapshot(): UserMark[] {
    return JSON.parse(JSON.stringify(this.user)) as UserMark[];
  }

  newId(): string {
    return `u${++this.idSeq}`;
  }

  newLabel(kind: UserMark['kind']): string {
    this.counters[kind] = (this.counters[kind] ?? 0) + 1;
    return kind === 'pin' ? pinLabel(this.counters[kind]) : `${kind}${this.counters[kind]}`;
  }

  /** 末尾に足して履歴に載せる。上限（MAX_MARKS）に達していれば足さずに false */
  add(mark: UserMark): boolean {
    if (this.user.length >= MAX_MARKS) {
      return false;
    }
    // 抜いたままの分も、取り消しで戻ったあとは並びに入っている。その分も数えた位置を履歴に残す
    const index = this.user.length + this.pending.length;
    this.user.push(mark);
    this.pushOp({ t: 'add', items: [{ mark, index }] });
    return true;
  }

  /** 履歴に載せずに 1 つ抜く（消しゴムのなぞりの途中。なぞり終わりに commitRemoved で 1 件にまとめる）。範囲外は null */
  takeAt(index: number): Item | null {
    if (index < 0 || index >= this.user.length) {
      return null;
    }
    const [mark] = this.user.splice(index, 1);
    const item = { mark, index };
    this.pending.push(item); // 抜いたがまだ履歴に載せていない分を覚える（間に足す・消すが入ったら index を直す）
    return item;
  }

  /** takeAt で抜いたものを、履歴の 1 件として載せる */
  commitRemoved(items: Item[]) {
    this.pending = this.pending.filter((p) => !items.includes(p));
    if (items.length > 0) {
      this.pushOp({ t: 'remove', items });
    }
  }

  /** 抜いたまま履歴に載せていない分を、先に 1 件として載せる（すべて消す・取り消し・やり直しの前） */
  private flushPending() {
    if (this.pending.length > 0) {
      const items = this.pending;
      this.pending = [];
      this.pushOp({ t: 'remove', items });
    }
  }

  /** id の印を抜いて履歴に載せる。無ければ false */
  remove(id: string): boolean {
    const index = this.user.findIndex((m) => m.id === id);
    if (index < 0) {
      return false;
    }
    const [mark] = this.user.splice(index, 1);
    const full = index + this.pending.filter((p) => p.index <= index).length; // 抜いたままの分も数えた位置
    for (const p of this.pending) {
      if (index < p.index) {
        p.index--; // 抜いたままの分より前の印を消したので、その分の位置が 1 つ前へ
      }
    }
    this.pushOp({ t: 'remove', items: [{ mark, index: full }] });
    return true;
  }

  /** 全部抜いて履歴に載せる（1 件）。空なら false */
  clear(): boolean {
    this.flushPending();
    if (this.user.length === 0) {
      return false;
    }
    const items: Item[] = [];
    for (let i = this.user.length - 1; i >= 0; i--) {
      items.push({ mark: this.user[i], index: i });
    }
    this.user = [];
    this.pushOp({ t: 'remove', items });
    return true;
  }

  /** メモを替えて履歴に載せる。印が無い・同じなら false。空文字はメモなし */
  setMemo(id: string, memo: string): boolean {
    const m = this.user.find((u) => u.id === id);
    const after = memo === '' ? undefined : clip(memo);
    if (!m || m.memo === after) {
      return false;
    }
    const before = m.memo;
    this.applyMemo(id, after);
    // 同じ id のメモの書き換えが続く間は、直前の 1 件にまとめる（1 文字ごとに積んで線の履歴を押し出さない）
    const top = this.undoStack[this.undoStack.length - 1];
    if (top && top.t === 'memo' && top.id === id) {
      top.after = after;
      this.redoStack = [];
    } else {
      this.pushOp({ t: 'memo', id, before, after });
    }
    return true;
  }

  undo(): boolean {
    this.flushPending();
    const op = this.undoStack.pop();
    if (!op) {
      return false;
    }
    if (op.t === 'add') {
      this.removeItems(op.items);
    } else if (op.t === 'remove') {
      this.insertItems([...op.items].reverse());
    } else if (op.t === 'memo') {
      this.applyMemo(op.id, op.before);
    }
    this.redoStack.push(op);
    return true;
  }

  redo(): boolean {
    this.flushPending();
    const op = this.redoStack.pop();
    if (!op) {
      return false;
    }
    if (op.t === 'add') {
      this.insertItems(op.items);
    } else if (op.t === 'remove') {
      this.removeItems(op.items);
    } else if (op.t === 'memo') {
      this.applyMemo(op.id, op.after);
    }
    this.undoStack.push(op);
    return true;
  }

  /** 履歴に載せる。上限（200 件）を超えたら最古を捨てる。やり直しの履歴は捨てる */
  pushOp(op: Op) {
    this.undoStack.push(op);
    if (this.undoStack.length > HISTORY_MAX) {
      this.undoStack.shift();
    }
    this.redoStack = [];
  }

  /** 位置を指定して入れ直す。すでにある id は飛ばす（同じ id の印を 2 つ作らない） */
  insertItems(items: Item[]) {
    for (const it of items) {
      if (this.user.some((m) => m.id === it.mark.id)) {
        continue;
      }
      this.user.splice(Math.min(it.index, this.user.length), 0, it.mark);
    }
  }

  removeItems(items: Item[]) {
    const ids = new Set(items.map((i) => i.mark.id));
    this.user = this.user.filter((m) => !ids.has(m.id));
  }

  private applyMemo(id: string, memo: string | undefined) {
    const m = this.user.find((u) => u.id === id);
    if (m) {
      if (memo === undefined) {
        delete m.memo;
      } else {
        m.memo = memo;
      }
    }
  }

  /**
   * 保存した描き込みを入れ直す。形を検査して壊れた要素は捨て、500 個で切る。
   * id が空・長すぎ・重複なら振り直す。label も空・長すぎ・重複なら振り直す（番号は既存の最大の続き）。履歴は空にする
   */
  load(list: unknown) {
    const raw = Array.isArray(list) ? list : [];
    const out: UserMark[] = [];
    for (const r of raw) {
      if (out.length >= MAX_MARKS) {
        break;
      }
      const m = sanitize(r);
      if (m) {
        out.push(m);
      }
    }
    this.counters = {};
    this.idSeq = 0;
    const ids = new Set<string>();
    const labels = new Set<string>();
    const needId: UserMark[] = [];
    const needLabel: UserMark[] = [];
    for (const m of out) {
      // 番号の続きは、使わずに振り直す id・label からも数える（あとで同じ番号を振らない）
      const num = /^u(\d+)$/.exec(m.id);
      if (num && Number.isSafeInteger(Number(num[1])) && Number(num[1]) <= MAX_SEQ) {
        this.idSeq = Math.max(this.idSeq, Number(num[1]));
      }
      const ln = labelNumber(m.kind, m.label);
      if (ln > 0) {
        this.counters[m.kind] = Math.max(this.counters[m.kind] ?? 0, ln);
      }
      if (m.id === '' || m.id.length > MAX_NAME || ids.has(m.id)) {
        needId.push(m);
      } else {
        ids.add(m.id);
      }
      if (m.label === '' || m.label.length > MAX_NAME || labels.has(m.label)) {
        needLabel.push(m);
      } else {
        labels.add(m.label);
      }
    }
    for (const m of needId) {
      do {
        m.id = this.newId();
      } while (ids.has(m.id));
      ids.add(m.id);
    }
    for (const m of needLabel) {
      do {
        m.label = this.newLabel(m.kind);
      } while (labels.has(m.label));
      labels.add(m.label);
    }
    this.user = out;
    this.pending = [];
    this.undoStack = [];
    this.redoStack = [];
  }
}
