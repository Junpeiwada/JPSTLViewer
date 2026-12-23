// 断面の切り口（ふた）を作る。平面と三角形の交線をつないで輪郭にし、中を三角形で埋める。
// DOM に依存しない（Tools/Pointing/check.mjs から検査する）。
//
// - 平面は座標軸に垂直なものだけ（content のローカル座標の軸番号と位置）
// - 向きのついた輪郭のうち、外周は塗り、逆回りの輪（空洞・穴）はそれを囲むいちばん小さい外周から抜く。
//   重なった殻は両方塗る（同じ平面・同じ色なので見た目は 1 つになる）
// - 閉じていないメッシュは、小さな隙間だけつないで閉じる。閉じられない輪郭は incomplete で知らせ、塗りすぎない側に倒す
//   （外周なら塗らない。空洞なら両端をまっすぐ結んで抜く）
// - 平面とぴったり同じ高さにもとからある面（段の上面など）は、切った面と区別せず切り口に含める
import * as THREE from 'three';

// ===== 定数 ===========================================================
const ON_PLANE_RATIO = 1e-6; // モデルの大きさのこの割合より平面に近い頂点は、平面の上にあるとみなす
const JOIN_RATIO = 1e-3;     // モデルの大きさのこの割合までの隙間は、つないで閉じる
const MAX_OPEN_CHAINS = 2000; // 途切れた線がこれより多いときは、つなぐのをあきらめる（総当たりが重いため）
const INSIDE_SAMPLES = 7;    // 輪が別の輪の中にあるかを、この数の頂点の多数決で決める
// ======================================================================

export interface CapInput {
  positions: ArrayLike<number>;      // 頂点（x, y, z の並び）
  index: ArrayLike<number> | null;   // null なら 3 頂点ずつで 1 つの三角形
  /** 元の三角形（index を張る前の番号）ごとのまとまり（部品）の番号。輪郭はまとまりごとにつなぐ。null なら全部で 1 つ */
  groupOf: ArrayLike<number> | null;
  axis: 0 | 1 | 2;                   // 平面に垂直な軸
  at: number;                        // 平面の位置
  keep: 1 | -1;                      // 残す側（1 なら軸の値が at より大きい側）
  size: number;                      // モデルの大きさ（許容誤差の基準）
}

export interface Cap {
  positions: Float32Array;
  index: Uint32Array;      // 表（切り落とした側を向く面）が反時計回り
  /** まとまり（部品）ごとの、positions の頂点と index の範囲（end は含まない） */
  groups: { group: number; vertexStart: number; vertexEnd: number; indexStart: number; indexEnd: number }[];
  cuts: boolean;           // 切り落とす物があるか（平面がモデルの外なら false）
  incomplete: boolean;     // 閉じられない輪郭があり、切り口の一部が正しくないことがある
}

type Loop = { pts: THREE.Vector2[]; area: number; minX: number; minY: number; maxX: number; maxY: number };

/** 交点に番号を振る（座標がぴったり同じ点は同じ番号） */
class PointTable {
  readonly us: number[] = [];
  readonly vs: number[] = [];
  private readonly heads = new Map<number, number>();
  private readonly nexts: number[] = [];

  id(u: number, v: number): number {
    // ハッシュ用の適当な係数。衝突しても下の比較で見分ける
    const key = u * 73856.093 + v * 19349.663;
    const head = this.heads.get(key) ?? -1;
    for (let i = head; i >= 0; i = this.nexts[i]) {
      if (this.us[i] === u && this.vs[i] === v) {
        return i;
      }
    }
    const n = this.us.length;
    this.us.push(u);
    this.vs.push(v);
    this.nexts.push(head);
    this.heads.set(key, n);
    return n;
  }
}

export function buildCap(input: CapInput): Cap {
  const { positions: pos, index, groupOf, axis, at, keep } = input;
  const eps = input.size * ON_PLANE_RATIO;
  const ua = (axis + 1) % 3;
  const va = (axis + 2) % 3;
  /** 平面からの距離（残す側が正）。ほぼ平面の上なら 0 */
  const dist = (v: number) => {
    const d = (pos[v * 3 + axis] - at) * keep;
    return Math.abs(d) <= eps ? 0 : d;
  };

  const groups = new Map<number, { table: PointTable; from: number[]; to: number[] }>();
  let cuts = false;
  const count = index ? index.length : Math.floor(pos.length / 3);
  const v = [0, 0, 0];
  const d = [0, 0, 0];
  for (let t = 0; t + 2 < count; t += 3) {
    for (let k = 0; k < 3; k++) {
      v[k] = index ? index[t + k] : t + k;
      d[k] = dist(v[k]);
      if (d[k] < 0) cuts = true;
    }
    // 平面の上の頂点は「切り落とす側」に数える（どの三角形でも同じ扱いなので、閉じたメッシュの輪郭は必ず閉じる）
    const inside = (d[0] > 0 ? 1 : 0) + (d[1] > 0 ? 1 : 0) + (d[2] > 0 ? 1 : 0);
    if (inside === 0 || inside === 3) {
      continue;
    }
    const g = groupOf ? groupOf[Math.floor(v[0] / 3)] : 0;
    let group = groups.get(g);
    if (!group) {
      group = { table: new PointTable(), from: [], to: [] };
      groups.set(g, group);
    }
    let from = -1;
    let to = -1;
    for (let k = 0; k < 3; k++) {
      const n = (k + 1) % 3;
      if (d[k] > 0 === d[n] > 0) {
        continue;
      }
      // 必ず切り落とす側の頂点から測る（隣の三角形と計算の順が同じになり、交点がぴったり一致する）
      const [o, i] = d[k] > 0 ? [n, k] : [k, n];
      const s = d[o] / (d[o] - d[i]);
      const u0 = pos[v[o] * 3 + ua];
      const v0 = pos[v[o] * 3 + va];
      const id = group.table.id(u0 + (pos[v[i] * 3 + ua] - u0) * s, v0 + (pos[v[i] * 3 + va] - v0) * s);
      if (d[k] > 0) {
        to = id;
      } else {
        from = id;
      }
    }
    if (from !== to) {
      group.from.push(from);
      group.to.push(to);
    }
  }

  const outPos: number[] = [];
  const outIndex: number[] = [];
  const outGroups: Cap['groups'] = [];
  let incomplete = false;
  for (const [group, g] of groups) {
    const vertexStart = outPos.length / 3;
    const indexStart = outIndex.length;
    const traced = traceLoops(g.table, g.from, g.to, input.size * JOIN_RATIO);
    incomplete ||= traced.incomplete;
    for (const { outer, holes } of nestLoops(traced.loops, traced.incomplete)) {
      const contour = outer.pts;
      const holePts = holes.map((h) => h.pts);
      const all = [contour, ...holePts].flat();
      const base = outPos.length / 3;
      for (const p of all) {
        const q = [0, 0, 0];
        q[axis] = at;
        q[ua] = p.x;
        q[va] = p.y;
        outPos.push(q[0], q[1], q[2]);
      }
      for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(contour, holePts)) {
        const area = cross(all[a], all[b], all[c]);
        if (area === 0) {
          continue;
        }
        // u × v は軸の＋向き。表は切り落とした側（残す側の反対）に向ける
        const flip = area > 0 === keep > 0;
        outIndex.push(base + a, base + (flip ? c : b), base + (flip ? b : c));
      }
    }
    if (outIndex.length > indexStart) {
      outGroups.push({ group, vertexStart, vertexEnd: outPos.length / 3, indexStart, indexEnd: outIndex.length });
    }
  }
  return { positions: new Float32Array(outPos), index: new Uint32Array(outIndex), groups: outGroups, cuts, incomplete };
}

function cross(a: THREE.Vector2, b: THREE.Vector2, c: THREE.Vector2): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

/** 向きのついた線分をつないで輪にする。同じ点を 2 度通る輪は、そこで分ける */
function traceLoops(table: PointTable, from: number[], to: number[], tolerance: number): { loops: Loop[]; incomplete: boolean } {
  const n = table.us.length;
  const head = new Int32Array(n).fill(-1); // 点から出る、まだ使っていない線分
  const next = new Int32Array(from.length).fill(-1);
  const balance = new Int32Array(n);       // 出る本数 − 入る本数。正なら途切れた線の始まり
  for (let s = 0; s < from.length; s++) {
    next[s] = head[from[s]];
    head[from[s]] = s;
    balance[from[s]]++;
    balance[to[s]]--;
  }
  const loops: number[][] = [];
  const open: number[][] = [];
  const onPath = new Int32Array(n).fill(-1);
  const walk = (start: number) => {
    const path = [start];
    onPath[start] = 0;
    for (let cur = start; head[cur] >= 0; ) {
      const s = head[cur];
      head[cur] = next[s];
      cur = to[s];
      const seen = onPath[cur];
      if (seen >= 0) {
        const loop = path.splice(seen + 1);
        for (const p of loop) onPath[p] = -1;
        loops.push([cur, ...loop]);
      } else {
        onPath[cur] = path.length;
        path.push(cur);
      }
    }
    for (const p of path) onPath[p] = -1;
    if (path.length > 1) {
      open.push(path);
    }
  };
  for (let p = 0; p < n; p++) {
    for (let k = balance[p]; k > 0 && head[p] >= 0; k--) walk(p);
  }
  for (let p = 0; p < n; p++) {
    while (head[p] >= 0) walk(p);
  }

  const joined = joinChains(table, open, tolerance);
  const toLoops = (list: number[][]) => list
    .map((ids) => (ids.length >= 3 ? makeLoop(ids.map((i) => new THREE.Vector2(table.us[i], table.vs[i]))) : null))
    .filter((l): l is Loop => l !== null);
  const closed = toLoops([...loops, ...joined.loops]);
  const broken = toLoops(joined.broken); // 両端をまっすぐ結んだもの
  // 全体の面積が負なら、面が裏返しのメッシュ。外周と穴の見分けを入れ替える。
  // 閉じられなかった線も数に入れる（外周だけが開いているとき、残った空洞を外周と取り違えない）
  if ([...closed, ...broken].reduce((sum, l) => sum + l.area, 0) < 0) {
    for (const l of [...closed, ...broken]) l.area = -l.area;
  }
  return { loops: [...closed, ...broken.filter((l) => l.area < 0)], incomplete: joined.incomplete };
}

/** 途切れた線を、近い端どうしからつないで閉じる。閉じられなかった線は broken に入れる */
function joinChains(
  table: PointTable, chains: number[][], tolerance: number,
): { loops: number[][]; broken: number[][]; incomplete: boolean } {
  if (chains.length === 0) {
    return { loops: [], broken: [], incomplete: false };
  }
  if (chains.length > MAX_OPEN_CHAINS) {
    return { loops: [], broken: [], incomplete: true };
  }
  const gap = (a: number, b: number) => Math.hypot(table.us[a] - table.us[b], table.vs[a] - table.vs[b]);
  const pairs: { i: number; j: number; d: number }[] = [];
  chains.forEach((a, i) => chains.forEach((b, j) => {
    const d = gap(a[a.length - 1], b[0]);
    if (d <= tolerance) pairs.push({ i, j, d });
  }));
  pairs.sort((a, b) => a.d - b.d);
  const follow = new Int32Array(chains.length).fill(-1);
  const taken = new Uint8Array(chains.length);
  for (const { i, j } of pairs) {
    if (follow[i] < 0 && !taken[j]) {
      follow[i] = j;
      taken[j] = 1;
    }
  }
  const loops: number[][] = [];
  const broken: number[][] = [];
  const done = new Uint8Array(chains.length);
  const collect = (start: number) => {
    const ids: number[] = [];
    let i = start;
    while (i >= 0 && !done[i]) {
      done[i] = 1;
      for (const p of chains[i]) ids.push(p); // push(...) は長い線で引数の数の上限に当たる
      i = follow[i];
    }
    if (i === start) {
      loops.push(ids);
    } else {
      broken.push(ids);
    }
  };
  chains.forEach((_, i) => { if (!taken[i]) collect(i); }); // つながる相手のいない端から
  chains.forEach((_, i) => { if (!done[i]) collect(i); });  // 残りは全部、輪になっている
  return { loops, broken, incomplete: broken.length > 0 };
}

function makeLoop(pts: THREE.Vector2[]): Loop | null {
  const area = THREE.ShapeUtils.area(pts);
  if (area === 0) {
    return null;
  }
  const box = new THREE.Box2().setFromPoints(pts);
  return { pts, area, minX: box.min.x, minY: box.min.y, maxX: box.max.x, maxY: box.max.y };
}

/**
 * 逆回りの輪を、それを囲むいちばん小さい外周の穴にする。囲む物が無ければ外周とみなす（殻だけ裏返しのメッシュ）。
 * ただし閉じられない輪郭があるときは、外周の欠けた空洞かもしれないので塗らない
 */
function nestLoops(loops: Loop[], incomplete: boolean): { outer: Loop; holes: Loop[] }[] {
  const outers = loops.filter((l) => l.area > 0).sort((a, b) => a.area - b.area).map((outer) => ({ outer, holes: [] as Loop[] }));
  const strays: { outer: Loop; holes: Loop[] }[] = [];
  for (const hole of loops) {
    if (hole.area > 0) {
      continue;
    }
    const parent = outers.find(({ outer }) => outer.area > -hole.area && contains(outer, hole));
    if (parent) {
      parent.holes.push(hole);
    } else if (!incomplete) {
      strays.push({ outer: hole, holes: [] });
    }
  }
  return [...outers, ...strays];
}

function contains(outer: Loop, inner: Loop): boolean {
  if (inner.minX < outer.minX || inner.minY < outer.minY || inner.maxX > outer.maxX || inner.maxY > outer.maxY) {
    return false;
  }
  const samples = Math.min(INSIDE_SAMPLES, inner.pts.length);
  let votes = 0;
  for (let i = 0; i < samples; i++) {
    votes += pointInside(outer.pts, inner.pts[Math.floor((i * inner.pts.length) / samples)]) ? 1 : -1;
  }
  return votes > 0;
}

function pointInside(poly: THREE.Vector2[], p: THREE.Vector2): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}
