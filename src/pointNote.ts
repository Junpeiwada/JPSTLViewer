// 指示モードの note.md を作る純関数と、webview から届いた入力の検査（vscode に依存しない。Tools/Pointing/check.mjs が束ねて検査する）。
// 型は実装計画-指示モード-約束.md の「波 2 で足した約束」と同じ。座標はすべてファイルの CAD の軸・mm。

export type Vec3 = [number, number, number];
export type MarkColor = 'red' | 'blue' | 'green';

/** 面の当てはめ（webview/facepick.ts の FaceFit を CAD の軸に直したもの） */
export type FaceFit =
  | { kind: 'plane'; center: Vec3; normal: Vec3; area: number; min: Vec3; max: Vec3 }
  // arc は軸まわりに面が覆っている角度（度。全周は 360）。hole は凹か凸かだけ
  | { kind: 'cylinder'; center: Vec3; axis: Vec3; diameter: number; length: number; hole: boolean; arc: number; area: number; min: Vec3; max: Vec3 }
  | { kind: 'surface'; center: Vec3; area: number; min: Vec3; max: Vec3 };

export interface MarkBase {
  id: string;
  label: string;
  color: MarkColor;
  part?: string;
  memo?: string;
}

export type UserMark =
  | (MarkBase & { kind: 'pen'; points: Vec3[] })
  | (MarkBase & { kind: 'text'; at: Vec3; text: string })
  | (MarkBase & { kind: 'pin'; at: Vec3; normal?: Vec3 })
  | (MarkBase & { kind: 'arrow'; from: Vec3; to: Vec3 })
  // normal はクリックした三角形の法線。truncated は面が大きすぎて途中で打ち切ったとき
  | (MarkBase & { kind: 'face'; at: Vec3; normal?: Vec3; fit: FaceFit; truncated?: boolean });

export interface CameraCad {
  pos: Vec3;
  target: Vec3;
  up: Vec3;
}

export interface PartState {
  name: string;
  visible: boolean;
}

/** at より＋側と from より−側を切り落とす（null・無しの側は切らない） */
export type SectionState = { axis: 'x' | 'y' | 'z'; at: number | null; from?: number | null } | null;

export interface NoteData {
  file: string;
  image: string;
  kind: 'file' | 'gltf';
  camera: CameraCad;
  parts: PartState[];
  marks: UserMark[];
  memo: string;
  section?: SectionState;
}

// ===== 上限・丸め =====
/** note に出すペンの点の数（これを超えたら等間隔に間引く。始点と終点は残す） */
export const NOTE_PEN_POINTS = 24;
// 入力の上限（外からの入力なので、大きすぎるものは切る）
const MAX_MARKS = 500;
const MAX_PEN_POINTS = 200;
const MAX_PARTS = 1000;
// id・label は 64 文字まで。text・memo・part（部品名）は 1000 文字まで（webview の markStore と同じ）
const MAX_NAME = 64;
const MAX_TEXT = 1000;
const MAX_MEMO = 4000;
// 円筒の面がこの角度以上を覆っていれば全周（穴・軸）、未満は一部（R凹・R凸）
const FULL_ARC_DEG = 359.5;

const COLOR_NAME: Record<MarkColor, string> = { red: '赤', blue: '青', green: '緑' };

// ===== 数値・文字列の整形 =====

/** 小数 2 桁に丸めた文字列（-0 は 0。整数は小数点なし） */
function num(n: number): string {
  const s = n.toFixed(2).replace(/\.?0+$/, '');
  return s === '-0' || s === '' ? '0' : s;
}

function vec(v: Vec3): string {
  return `[${v.map(num).join(', ')}]`;
}

/** 1 行に潰す。改行・制御文字は空白にし、連続する空白を 1 つにする（note の行が壊れないように） */
function oneLine(s: string, max: number): string {
  // 行区切り文字（U+2028・U+2029）はソースに生で書けないので \u{...} 形式（u フラグ）で書く
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/[\u0000-\u001f\u007f\u{2028}\u{2029}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** 複数行の文章。改行は残し、改行以外の制御文字は消す */
function multiLine(s: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/\r\n?|\u{2028}|\u{2029}/gu, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** 点列を最大 max 点に等間隔で間引く（始点と終点は必ず残す） */
export function decimate<T>(list: T[], max: number): T[] {
  if (list.length <= max || max < 2) {
    return max < 2 ? list.slice(0, max) : list.slice();
  }
  const out: T[] = [];
  for (let i = 0; i < max; i++) {
    out.push(list[Math.round((i * (list.length - 1)) / (max - 1))]);
  }
  return out;
}

function bbox(points: Vec3[]): { min: Vec3; max: Vec3 } {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const p of points) {
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], p[k]);
      max[k] = Math.max(max[k], p[k]);
    }
  }
  return { min, max };
}

// ===== note.md =====

function suffix(m: UserMark): string {
  const part = m.part ? ` part=${oneLine(m.part, MAX_TEXT)}` : '';
  const memo = m.memo ? `  # ${oneLine(m.memo, MAX_TEXT)}` : '';
  return `${part}${memo}`;
}

/** 面の当てはめの 1 行ぶん（約束の「note.md の面の行」。truncated は面の数値の後ろ・at= の前に付ける側が足す） */
function fitBody(f: FaceFit): string {
  const range = `bbox=${vec(f.min)}〜${vec(f.max)}`;
  if (f.kind === 'plane') {
    return `plane normal=${vec(f.normal)} area=${num(f.area)} center=${vec(f.center)} ${range}`;
  }
  if (f.kind === 'cylinder') {
    const word = f.arc >= FULL_ARC_DEG ? (f.hole ? '穴' : '軸') : f.hole ? 'R凹' : 'R凸';
    return `cylinder ${word} arc=${num(f.arc)} axis=${vec(f.axis)} diameter=${num(f.diameter)} length=${num(f.length)} center=${vec(f.center)} area=${num(f.area)}`;
  }
  return `surface area=${num(f.area)} center=${vec(f.center)} ${range}`;
}

function markLine(m: UserMark): string {
  const label = oneLine(m.label, MAX_NAME);
  const color = COLOR_NAME[m.color] ?? m.color;
  switch (m.kind) {
    case 'pen': {
      const box = bbox(m.points);
      const pts = decimate(m.points, NOTE_PEN_POINTS);
      const body = m.points.length ? ` bbox=${vec(box.min)}〜${vec(box.max)} points=[${pts.map(vec).join(', ')}]` : '';
      // 間引きの注記はメモの「  # …」と区別するため括弧にする。points の後ろ・メモの前に置く
      const count = m.points.length > pts.length ? ` (全 ${m.points.length} 点から ${pts.length} 点)` : '';
      const head = `- ${label}（${color}）:${m.part ? ` part=${oneLine(m.part, MAX_TEXT)}` : ''}${body}`;
      return `${head}${count}${m.memo ? `  # ${oneLine(m.memo, MAX_TEXT)}` : ''}`;
    }
    case 'text':
      return `- ${label}（${color}）: 「${oneLine(m.text, MAX_TEXT)}」 at=${vec(m.at)}${suffix(m)}`;
    case 'pin':
      return `- ${label}（ピン）: point=${vec(m.at)}${m.normal ? ` normal=${vec(m.normal)}` : ''}${suffix(m)}`;
    case 'arrow': {
      const diff: Vec3 = [m.to[0] - m.from[0], m.to[1] - m.from[1], m.to[2] - m.from[2]];
      return `- ${label}（矢印）: from=${vec(m.from)} to=${vec(m.to)} diff=${vec(diff)} length=${num(Math.hypot(...diff))}${suffix(m)}`;
    }
    case 'face': {
      const truncated = m.truncated ? ' truncated=true' : '';
      const normal = m.normal ? ` normal=${vec(m.normal)}` : '';
      return `- ${label}（面）: ${fitBody(m.fit)}${truncated} at=${vec(m.at)}${normal}${suffix(m)}`;
    }
  }
}

/** note.md の本文を作る（約束の形） */
export function formatNote(data: NoteData): string {
  const lines: string[] = [
    '# 指示（JP STL Viewer）',
    `file: ${oneLine(data.file, 500)}`,
    `image: ${oneLine(data.image, 200)}`,
    `axes: ファイルの CAD の軸・mm${data.kind === 'gltf' ? '（glTF は Y 上を Z 上に戻した値）' : ''}`,
    `camera: pos=${vec(data.camera.pos)} target=${vec(data.camera.target)} up=${vec(data.camera.up)}`,
  ];
  const hidden = data.parts.filter((p) => !p.visible).map((p) => oneLine(p.name, MAX_TEXT));
  if (hidden.length > 0) {
    lines.push(`hidden: ${hidden.join(', ')}`);
  }
  if (data.section) {
    const { axis, at } = data.section;
    const from = data.section.from ?? null;
    // at を先に書く（3DPrint の pointing_kit.py が「axis=… at=…」の並びで読む）
    const values = `${at === null ? '' : ` at=${num(at)}`}${from === null ? '' : ` from=${num(from)}`}`;
    const kept = from === null ? 'at より＋側を切り落として' : at === null ? 'from より−側を切り落として' : 'from〜at の間だけを残して';
    lines.push(`section: axis=${axis}${values}（${kept}見ている）`);
  }
  lines.push('', '## 印');
  if (data.marks.length === 0) {
    lines.push('（なし）');
  }
  for (const m of data.marks) {
    lines.push(markLine(m));
  }
  const memo = multiLine(data.memo, MAX_MEMO);
  if (memo) {
    lines.push('', '## 全体への指示', memo);
  }
  return `${lines.join('\n')}\n`;
}

// ===== webview から届いた入力の検査（壊れた要素は捨てる） =====

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function asVec(v: unknown): Vec3 | undefined {
  return Array.isArray(v) && v.length === 3 && v.every(isNum) ? [v[0], v[1], v[2]] : undefined;
}

function asFit(v: unknown): FaceFit | undefined {
  if (!isObj(v)) return undefined;
  const center = asVec(v.center);
  const min = asVec(v.min);
  const max = asVec(v.max);
  if (!center || !min || !max || !isNum(v.area)) return undefined;
  if (v.kind === 'plane') {
    const normal = asVec(v.normal);
    return normal ? { kind: 'plane', center, normal, area: v.area, min, max } : undefined;
  }
  if (v.kind === 'cylinder') {
    const axis = asVec(v.axis);
    if (!axis || !isNum(v.diameter) || !isNum(v.length) || typeof v.hole !== 'boolean' || !isNum(v.arc)) return undefined;
    return { kind: 'cylinder', center, axis, diameter: v.diameter, length: v.length, hole: v.hole, arc: v.arc, area: v.area, min, max };
  }
  if (v.kind === 'surface') {
    return { kind: 'surface', center, area: v.area, min, max };
  }
  return undefined;
}

/** 1 つの印を検査して作り直す。壊れていたら undefined */
function asMark(v: unknown): UserMark | undefined {
  if (!isObj(v)) return undefined;
  const { id, label, color } = v;
  if (typeof id !== 'string' || !id || typeof label !== 'string' || !label) return undefined;
  if (color !== 'red' && color !== 'blue' && color !== 'green') return undefined;
  const base: MarkBase = { id: oneLine(id, MAX_NAME), label: oneLine(label, MAX_NAME), color };
  if (typeof v.part === 'string' && v.part) base.part = oneLine(v.part, MAX_TEXT);
  if (typeof v.memo === 'string' && v.memo) base.memo = oneLine(v.memo, MAX_TEXT);
  switch (v.kind) {
    case 'pen': {
      if (!Array.isArray(v.points)) return undefined;
      const points = v.points.slice(0, MAX_PEN_POINTS).map(asVec).filter((p): p is Vec3 => p !== undefined);
      return points.length > 0 ? { ...base, kind: 'pen', points } : undefined;
    }
    case 'text': {
      const at = asVec(v.at);
      return at && typeof v.text === 'string' ? { ...base, kind: 'text', at, text: oneLine(v.text, MAX_TEXT) } : undefined;
    }
    case 'pin': {
      const at = asVec(v.at);
      if (!at) return undefined;
      const normal = asVec(v.normal);
      return normal ? { ...base, kind: 'pin', at, normal } : { ...base, kind: 'pin', at };
    }
    case 'arrow': {
      const from = asVec(v.from);
      const to = asVec(v.to);
      return from && to ? { ...base, kind: 'arrow', from, to } : undefined;
    }
    case 'face': {
      const at = asVec(v.at);
      const fit = asFit(v.fit);
      if (!at || !fit) return undefined;
      const normal = asVec(v.normal);
      return { ...base, kind: 'face', at, ...(normal ? { normal } : {}), fit, ...(v.truncated === true ? { truncated: true } : {}) };
    }
  }
  return undefined;
}

/** 印の一覧を検査する。配列でなければ空。壊れた要素は捨て、文字列は 1 行に潰して長さを切る */
export function sanitizeMarks(raw: unknown): UserMark[] {
  if (!Array.isArray(raw)) return [];
  const out: UserMark[] = [];
  for (const v of raw.slice(0, MAX_MARKS)) {
    const m = asMark(v);
    if (m) out.push(m);
  }
  return out;
}

/** 全体への指示。文字列でなければ空 */
export function sanitizeMemo(raw: unknown): string {
  return typeof raw === 'string' ? multiLine(raw, MAX_MEMO) : '';
}

/** 部品の表示状態。壊れた要素は捨てる */
export function sanitizeParts(raw: unknown): PartState[] {
  if (!Array.isArray(raw)) return [];
  const out: PartState[] = [];
  for (const v of raw.slice(0, MAX_PARTS)) {
    if (isObj(v) && typeof v.name === 'string' && typeof v.visible === 'boolean') {
      out.push({ name: oneLine(v.name, MAX_TEXT), visible: v.visible });
    }
  }
  return out;
}

/** 視点。壊れていたら undefined */
export function sanitizeCamera(raw: unknown): CameraCad | undefined {
  if (!isObj(raw)) return undefined;
  const pos = asVec(raw.pos);
  const target = asVec(raw.target);
  const up = asVec(raw.up);
  return pos && target && up ? { pos, target, up } : undefined;
}

/** 断面。無い・壊れていたら null */
export function sanitizeSection(raw: unknown): SectionState {
  if (!isObj(raw)) return null;
  const at = raw.at ?? null;
  const from = raw.from ?? null;
  if ((at !== null && !isNum(at)) || (from !== null && !isNum(from)) || (at === null && from === null)) return null;
  return raw.axis === 'x' || raw.axis === 'y' || raw.axis === 'z' ? { axis: raw.axis, at, from } : null;
}
