// STEP / IGES を読んだ occt-import-js の結果を、STL / 3MF と同じ ParsedModel にする。
// DOM も three も使わない計算だけなので、Worker でそのまま動かせる（three は型でも import しない）。
import type { ParsedModel, GeomData } from './parse';

export type CadKind = 'step' | 'iges';
export type CadQuality = 'coarse' | 'normal' | 'fine';

export interface OcctParams {
  linearUnit: 'millimeter';
  linearDeflectionType: 'bounding_box_ratio';
  linearDeflection: number;
  angularDeflection: number;
}

/** occt-import-js の三角形分割の細かさ。モデルの大きさに対する比で指定する */
export function occtParams(quality: CadQuality): OcctParams {
  const table: Record<CadQuality, [number, number]> = {
    coarse: [0.003, 0.8],
    normal: [0.001, 0.5],
    fine: [0.0003, 0.25],
  };
  const [linearDeflection, angularDeflection] = table[quality];
  return { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio', linearDeflection, angularDeflection };
}

export interface OcctNode { name: string; meshes: number[]; children: OcctNode[]; }
export interface OcctFace { first: number; last: number; color: [number, number, number] | null; }
export interface OcctMesh {
  name: string;
  color?: [number, number, number];
  brep_faces: OcctFace[];
  attributes: { position: { array: ArrayLike<number> }; normal?: { array: ArrayLike<number> } };
  index: { array: ArrayLike<number> };
}
export interface OcctResult { success: boolean; root: OcctNode; meshes: OcctMesh[]; }

const NO_COLOR = '#9a9a9a'; // 色の付いていない面（3MF の一部の面にだけ色があるときと同じ灰色）
const OTHER_LABEL = 'その他';
// 「その他」の key は、実在の部品名「その他」（key は part:その他）とぶつからない値にする
const OTHER_KEY = 'part-other:';

// occt-import-js は OCCT の Quantity_Color の値（線形 RGB）をそのまま返すので、16 進にする前に sRGB へ戻す
function toHex(c: [number, number, number]): string {
  const srgb = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);
  const h = (v: number) => Math.max(0, Math.min(255, Math.round(srgb(v) * 255))).toString(16).padStart(2, '0');
  return `#${h(c[0])}${h(c[1])}${h(c[2])}`;
}

/**
 * 二重に UTF-8 にされた名前を戻す。OCCT（build123d・FreeCAD など）は日本語の名前を、UTF-8 のバイトを 1 文字ずつ
 * さらに UTF-8 にして STEP に書くことがあり、そのままだと「ãã¼ã¹」のように化ける。
 * 全部の文字が 0xFF 以下で、そのバイト列が正しい UTF-8 として読めるときだけ読み直す（「é」だけの名前などは UTF-8 にならないので触らない）
 */
function fixDoubleUtf8(name: string): string {
  if (!/[\u0080-\u00ff]/.test(name) || /[^\u0000-\u00ff]/.test(name)) {
    return name;
  }
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(name, (c) => c.charCodeAt(0)));
  } catch {
    return name;
  }
  // 読み直した ASCII 以外の文字が全部 U+0800 以上（かな・漢字など 3 バイトの文字）のときだけ採る。
  // 本物のラテン 1 の名前（「Ø½」など）もたまたま UTF-8 として読めるが、U+0800 未満の文字（ؽ）になるので弾ける
  return /[\u0080-\u07ff]/.test(decoded) ? name : decoded;
}

/** 部品の一覧（label と、その下のメッシュ番号）。glTF の findParts と同じきまりで選ぶ */
function findParts(root: OcctNode): { label: string; nodes: OcctNode[] }[] {
  let node = root;
  while (node.children.length === 1 && node.meshes.length === 0) {
    node = node.children[0];
  }
  const nodes = node.children.length >= 2 && node.meshes.length === 0 ? node.children : [node];
  const seen = new Map<string, number>();
  return nodes.map((n, i) => {
    const base = fixDoubleUtf8(n.name) || `名前なし ${i + 1}`;
    const k = (seen.get(base) ?? 0) + 1;
    seen.set(base, k);
    return { label: k === 1 ? base : `${base} #${k}`, nodes: [n] };
  });
}

/** 節の下（自身を含む）のメッシュ番号を集める */
function collectMeshes(node: OcctNode, out: number[]) {
  for (const m of node.meshes) out.push(m);
  for (const c of node.children) collectMeshes(c, out);
}

/**
 * occt の結果を ParsedModel にする。
 * 非インデックスに展開し、CAD の Z 上向きを three の Y 上向きに直す（(x, y, z) → (x, z, -y)。法線も同じ）
 */
export function occtToParsed(result: OcctResult): ParsedModel {
  const meshes = result.meshes;
  // 1 回目の走査: 三角形の数を数える
  const start: number[] = [];
  let total = 0;
  for (const m of meshes) {
    start.push(total);
    total += Math.floor(m.index.array.length / 3);
  }
  if (total === 0) {
    throw new Error('表示できる面がありません');
  }

  // 部品: メッシュ番号 → 部品の番号
  const allParts = findParts(result.root);
  const meshPart = new Int32Array(meshes.length).fill(-1);
  const partTris = new Array<number>(allParts.length).fill(0);
  allParts.forEach((p, pi) => {
    const ids: number[] = [];
    p.nodes.forEach((n) => collectMeshes(n, ids));
    for (const id of ids) {
      if (id >= 0 && id < meshes.length && meshPart[id] < 0) {
        meshPart[id] = pi;
        partTris[pi] += Math.floor(meshes[id].index.array.length / 3);
      }
    }
  });
  // 三角形が 0 の部品は一覧から外し、番号を詰める
  const partNo = new Int32Array(allParts.length).fill(-1);
  const parts: { label: string; nodes: OcctNode[] }[] = [];
  allParts.forEach((p, pi) => {
    if (partTris[pi] > 0) {
      partNo[pi] = parts.length;
      parts.push(p);
    }
  });
  let hasOther = false;
  for (let i = 0; i < meshes.length; i++) {
    if (meshes[i].index.array.length >= 3 && meshPart[i] < 0) hasOther = true;
  }
  const partCount = parts.length + (hasOther ? 1 : 0);
  const otherIndex = parts.length;
  const face = new Uint16Array(total);

  // 色: 面の色 → メッシュの色 → 既定の灰色
  let anyColor = false;
  for (const m of meshes) {
    if (m.color) anyColor = true;
    for (const f of m.brep_faces) if (f.color) anyColor = true;
  }
  const colorIndex = new Map<string, number>();
  const colorList: string[] = [];
  const faceColor = anyColor ? new Uint16Array(total) : null;
  const numberOf = (hex: string) => {
    let k = colorIndex.get(hex);
    if (k === undefined) {
      k = colorList.length;
      colorIndex.set(hex, k);
      colorList.push(hex);
    }
    return k;
  };

  // 2 回目の走査: 確保して埋める
  const position = new Float32Array(total * 9);
  const normal = new Float32Array(total * 9);
  for (let mi = 0; mi < meshes.length; mi++) {
    const m = meshes[mi];
    const idx = m.index.array;
    const pos = m.attributes.position.array;
    const nor = m.attributes.normal?.array;
    const tris = Math.floor(idx.length / 3);
    const base = start[mi];
    const part = meshPart[mi] >= 0 ? partNo[meshPart[mi]] : otherIndex;
    const vertexCount = Math.floor(pos.length / 3);
    if (nor && nor.length < vertexCount * 3) throw new Error('メッシュの法線の数が頂点と合いません');
    for (let t = 0; t < tris; t++) {
      const o = (base + t) * 9;
      for (let v = 0; v < 3; v++) {
        const vi = idx[t * 3 + v];
        if ((vi >>> 0) !== vi || vi >= vertexCount) throw new Error('メッシュの頂点番号が範囲外です');
        const s = vi * 3;
        position[o + v * 3] = pos[s];
        position[o + v * 3 + 1] = pos[s + 2];
        position[o + v * 3 + 2] = -pos[s + 1];
        if (nor) {
          normal[o + v * 3] = nor[s];
          normal[o + v * 3 + 1] = nor[s + 2];
          normal[o + v * 3 + 2] = -nor[s + 1];
        }
      }
      if (!nor) {
        // 法線が無いときは三角形の面法線（変換後の座標で外積）で埋める
        const ax = position[o + 3] - position[o], ay = position[o + 4] - position[o + 1], az = position[o + 5] - position[o + 2];
        const bx = position[o + 6] - position[o], by = position[o + 7] - position[o + 1], bz = position[o + 8] - position[o + 2];
        let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
        const len = Math.hypot(nx, ny, nz);
        if (len > 0) {
          nx /= len; ny /= len; nz /= len;
        } else {
          // 面積ゼロの三角形は上向きにしておく
          nx = 0; ny = 1; nz = 0;
        }
        for (let v = 0; v < 3; v++) {
          normal[o + v * 3] = nx;
          normal[o + v * 3 + 1] = ny;
          normal[o + v * 3 + 2] = nz;
        }
      }
      face[base + t] = part;
    }
    if (faceColor) {
      // 三角形ごとの色を先に決め、実際に使った色だけに番号を振る（-1 はメッシュの色）
      const local = new Int32Array(tris).fill(-1);
      for (const f of m.brep_faces) {
        if (!f.color) continue;
        const first = Math.max(f.first, 0);
        const last = Math.min(f.last, tris - 1);
        if (first > last) continue;
        const no = numberOf(toHex(f.color));
        for (let t = first; t <= last; t++) local[t] = no;
      }
      let meshNo = -1;
      for (let t = 0; t < tris; t++) {
        let no = local[t];
        if (no < 0) {
          if (meshNo < 0) meshNo = numberOf(m.color ? toHex(m.color) : NO_COLOR);
          no = meshNo;
        }
        faceColor[base + t] = no;
      }
    }
  }

  const geom: GeomData = {
    attrs: [
      { name: 'position', array: position, itemSize: 3, normalized: false },
      { name: 'normal', array: normal, itemSize: 3, normalized: false },
    ],
    index: null,
  };
  // 番号は Uint16 なので、部品や色が 65536 以上あるときはパネルを出さない（番号があふれて別のものとして描かれないように）
  const layers: ParsedModel['layers'] = partCount >= 2 && partCount <= 0xffff
    ? {
        list: [...parts.map((p) => p.label), ...(hasOther ? [OTHER_LABEL] : [])].map((label, i) => ({ key: i < parts.length ? `part:${label}` : OTHER_KEY, label })),
        face,
        overlayFace: null,
      }
    : null;
  return {
    geom,
    // 既定の灰色しか使われていないときは色パネルを出さない
    colors: faceColor && colorList.length <= 0xffff && colorList.some((c) => c !== NO_COLOR) ? { colors: colorList, faceColor } : null,
    overlay: null,
    layers,
  };
}
