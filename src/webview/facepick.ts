// 面を拾う純関数（指示モードのフェーズ 5）。three には頼らず、型付き配列と数値だけで動く。
// 座標の単位・軸は呼び出し側のまま（ここでは何も変換しない）。
//
// 流れ: buildAdjacency（隣り合う三角形の表）→ pickFace（面を塗り広げて当てはめる）。
//   - 平面: クリックした三角形と法線がほぼ同じ（PLANE_DEG 以内）でつながる範囲。広がれば平面
//   - 円筒: 平面でなければ、なめらかにつながる範囲（SMOOTH_DEG）を塗り広げ、法線が 1 本の軸に垂直なら円筒
//   - その他: どちらでもなければ surface（重心・面積・外接の箱）
//
// 限界（既知。直していない）:
//   - 円筒が、接線でつながるフィレット（トーラス）を巻き込んで surface になる（回転体のパックの側面・入口に R のある穴の壁・縦の角 R4）。
//     呼び出し側は surface を「曲面（円筒を含むかもしれない）」と表示する
//   - 不規則に割られた狭い弧（25〜50°）の円筒は、直径が 0.04 mm ほどずれることがある
//   - 巻きが裏返ったメッシュでは hole が逆になる
//   - 抜き勾配のある穴（円錐）は surface になる
//   - 折れ角が SMOOTH_DEG（25°）を超える粗い分割（円を 14 分割以下にした筒）は曲面につながらず、クリックした 1 ファセットだけの plane になる
//   - 頂点の同一視は「格子」（幅 cell に丸めた座標が同じ頂点）で、許容差ではない。格子の境目をまたぐ 2 頂点は別の頂点になり、
//     T 字の接続（片側の辺が 2 つに割れている）では辺が合わず塗り広げがそこで止まる
//   - 三角形が MAX_TRIANGLES（1000 万）を超えるメッシュは buildAdjacency が止める

export interface MeshData {
  positions: Float32Array | ArrayLike<number>; // xyz の並び。座標の単位・軸は呼び出し側のまま
  index?: ArrayLike<number> | null; // 三角形の頂点番号。無ければ 3 頂点ずつが 1 枚（STL と同じ）
}

/** 隣り合う三角形の表。半辺 h = 3 * 三角形 + 辺の番号（0〜2）。辺 k は頂点 k → k+1 */
export interface Adjacency {
  triCount: number;
  /** 半辺 → 同じ辺を共有する次の半辺（循環。相手がいなければ自分自身。3 枚以上の共有も辿れる） */
  next: Int32Array;
  /** 三角形ごとの単位法線（巻きから。面積 0 の三角形は 0,0,0）。3 要素ずつ */
  normals: Float32Array;
  /** 三角形ごとの面積 */
  areas: Float32Array;
  /** pickFace の作業用（パッチの番号。全部 -1 で保つ）。buildAdjacency は作らず、最初の pickFace が確保して使い回す。外から作る Adjacency には要らない */
  work?: Int32Array;
}

export type Vec3 = [number, number, number];

export type FaceFit =
  | { kind: 'plane'; center: Vec3; normal: Vec3; area: number; min: Vec3; max: Vec3 }
  // hole は凹か凸か（法線が軸を向くか）だけ。全周か一部かは arc（軸まわりに面が覆っている角度・度。全周は 360）で分かる。
  // 全周の hole は「穴」、全周の hole: false は「軸（ボス）」、それ以外（入隅・凸のフィレットなど）は「R」と書き分けられる
  | { kind: 'cylinder'; center: Vec3; axis: Vec3; diameter: number; length: number; hole: boolean; arc: number; area: number; min: Vec3; max: Vec3 }
  // surface は平面でも円筒でもないもの。塗り広げを打ち切った（truncated: true）ときも、境界が欠けていて平面と言えないので surface
  | { kind: 'surface'; center: Vec3; area: number; min: Vec3; max: Vec3 };

// ===== しきい値 ======================================================
const PLANE_DEG = 1; // 平面の塗り広げ: クリックした三角形の法線とこの角度以内
const PLANE_FIT_DEG = 2.5; // 平面の当てはめ: 平均の法線とのずれの上限（塗り広げの 1° は基準が端なので最大 2° ずれる）
const SMOOTH_DEG = 25; // なめらかにつながる折れ角（16 分割の円筒の 22.5° も 1 周つながり、90° の角では止まる）
const MAX_TRIS_DEFAULT = 500000; // 塗り広げの暴走止め（1 つの面の三角形の数。超えたら truncated: true）
const MAX_TRIANGLES = 10_000_000; // buildAdjacency が受ける三角形の数の上限（約 1100 万で辺の Map が RangeError になるので手前で止める）
const QUANT_RATIO = 1e-5; // 頂点をまとめる格子の幅 = 外接の対角線 × この値（STL は float32 なので 1e-7 級の誤差は吸収）
const QUANT_BITS = 17; // 格子の座標 1 軸あたりのビット数（3 軸で 51 bit ＝ 数値のまま Map のキーにできる）
// 平面の判定（isPlanarPatch）。境界の辺ごとに「その辺の向こうの三角形（相手）の幅」と「パッチの奥行き」を比べる。
//   相手の幅 ≒ パッチの幅 … 曲面の 1 片（円筒の 1 ファセットの隣は同じ幅のファセット）。奥行きがずっと大きい … 平面からフィレットへの境目
const PLANE_DEEP_K = 4; // 辺からパッチの最遠の頂点までがこの倍率 × 相手の幅 を超えたら「奥行きがある」。円筒の 1 ファセットは 1 倍、
//   フィレット（R0.5〜1.5）の隣の天面・側面は 20 倍以上。検査（合成）は 1.2〜15 で通り、実物 6 つの STL は 3〜8 で同じ結果
//   （2.5 以下だと jp_volume_case の底板のリップの面取り［幅 0.4 の斜面］が plane の細片と surface に割れる。20 以上は角 R3 の穴の長い壁が割れる）。4 はその間
const PLANE_CURVED_RATIO = 0.05; // 奥行きのない（曲面の 1 片に続く）辺の長さが境界の全長のこの割合以上なら平面でない。検査も実物も 0.002〜0.1 で同じ結果
//   （0.3 以上で円錐の弧が plane になり、0.6 では円筒の 1 ファセットが plane になる）。平面の端に 1 ファセットぶんの辺が当たる程度は許す
const PLANE_FLAT_DEG = 0.25; // パッチの中の法線は先頭の三角形とこの角度以内でそろっていること（細かく割った曲面の帯を平面と言わない）。
//   0.01° では float32 の丸め（1e-6 rad 級）で本物の平面が割れ、0.05〜0.5° は実物・検査とも同じ、1° 以上では実物の面が変わる
const PLANE_FLAT_AREA = 0.02; // 上の角度を超える三角形の面積がパッチの面積のこの割合以下なら、そろっているとみなす（0〜0.1 で結果は同じ）
const PLANE_EXTREME_DIRS = 32; // 平面の判定: パッチの外形の代表点を求める面内の方向の数（最遠の頂点の距離は 1% 未満の誤差で拾える）
const CYL_MIN_POINTS = 4; // 円筒: 軸に垂直な面へ投影した異なる点の数の下限（2 枚の平面は 3 点だけで、円が誤差 0 で当てはまってしまう）
const CYL_AXIS_RATIO = 0.003; // 円筒: 法線の共分散の最小固有値 ≦ 次の固有値 × この比 + CYL_AXIS_ABS（法線が 1 本の軸に垂直なこと）。
//   絶対値でなく比にするのは、広がりの小さい弧は最小固有値も小さく、円錐の弧が絶対値のしきい値をすり抜けるため
//   （合成の円錐の弧［幅 0.4・40°］は残差が円筒並みに小さく、この比 0.01 以上で円筒になる。実物は 0.001〜0.003 で同じ）
const CYL_AXIS_ABS = 1e-6; // 円筒: 上の比の下駄（計算誤差ぶん。完全な円筒でも最小固有値は 1e-7 級になる）
const CYL_SPAN_EIG = 0.004; // 円筒: 次の固有値の下限（法線が 13° 以上の幅に広がっていること。狭いと軸が定まらない。実物は 0〜0.01 で同じ）
const CYL_RESID = 0.002; // 円筒: 円の当てはめの残差（二乗平均平方根）/ 半径 の上限。実物 6 つの STL の円筒 228 件の最大は 0.04%（面積のある円筒は 0.02%）、
//   合成の円でない弧（USB の口の角 R・楕円）は 1% 以上。0.2% は実物の最大の 5 倍
// ======================================================================

const COS_PLANE = Math.cos((PLANE_DEG * Math.PI) / 180);
const COS_PLANE_FIT = Math.cos((PLANE_FIT_DEG * Math.PI) / 180);
const COS_SMOOTH = Math.cos((SMOOTH_DEG * Math.PI) / 180);
const COS_PLANE_FLAT = Math.cos((PLANE_FLAT_DEG * Math.PI) / 180);

function triCountOf(mesh: MeshData): number {
  return mesh.index ? Math.floor(mesh.index.length / 3) : Math.floor(mesh.positions.length / 9);
}

/** 三角形 t の k 番目の頂点番号 */
function vtx(mesh: MeshData, t: number, k: number): number {
  return mesh.index ? mesh.index[3 * t + k] : 3 * t + k;
}

/**
 * 座標を格子（幅 cell）に丸めて、同じ格子点になった頂点を同じ頂点とみなし、辺を共有する三角形どうしを引けるようにする（STL は頂点を共有していないため）。
 * cell は引数 cellSize（mm など座標の単位）、省略すると 外接の対角線 × QUANT_RATIO。許容差ではないので、格子の境目をまたぐ 2 頂点は別になる。
 * 三角形が MAX_TRIANGLES を超えるときは Error を投げる。
 */
export function buildAdjacency(mesh: MeshData, cellSize?: number): Adjacency {
  const T = triCountOf(mesh);
  if (T > MAX_TRIANGLES) throw new Error(`三角形が多すぎます（${T} 枚。上限 ${MAX_TRIANGLES} 枚）`);
  const pos = mesh.positions;
  const nP = Math.floor(pos.length / 3);

  // 外接箱 → 量子化の幅
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < nP; i++) {
    const x = pos[3 * i], y = pos[3 * i + 1], z = pos[3 * i + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const diag = nP > 0 ? Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) : 0;
  const range = 2 ** QUANT_BITS - 2;
  // 幅が細かすぎると座標がビット数に収まらないので、diag / range を下限にする
  const cell = Math.max(cellSize && cellSize > 0 ? cellSize : diag * QUANT_RATIO, diag / range, 1e-12);

  // 位置が同じ頂点に同じ番号（代表）を振る
  const stride = 2 ** QUANT_BITS;
  const vOf = new Int32Array(nP);
  const seen = new Map<number, number>();
  for (let i = 0; i < nP; i++) {
    const ix = Math.round((pos[3 * i] - minX) / cell);
    const iy = Math.round((pos[3 * i + 1] - minY) / cell);
    const iz = Math.round((pos[3 * i + 2] - minZ) / cell);
    const key = (ix * stride + iy) * stride + iz;
    const r = seen.get(key);
    if (r === undefined) {
      seen.set(key, i);
      vOf[i] = i;
    } else {
      vOf[i] = r;
    }
  }

  // 法線・面積
  const normals = new Float32Array(3 * T);
  const areas = new Float32Array(T);
  for (let t = 0; t < T; t++) {
    const a = vtx(mesh, t, 0), b = vtx(mesh, t, 1), c = vtx(mesh, t, 2);
    const ux = pos[3 * b] - pos[3 * a], uy = pos[3 * b + 1] - pos[3 * a + 1], uz = pos[3 * b + 2] - pos[3 * a + 2];
    const vx = pos[3 * c] - pos[3 * a], vy = pos[3 * c + 1] - pos[3 * a + 1], vz = pos[3 * c + 2] - pos[3 * a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len > 0 && Number.isFinite(len)) {
      normals[3 * t] = nx / len;
      normals[3 * t + 1] = ny / len;
      normals[3 * t + 2] = nz / len;
      areas[t] = len / 2;
    }
  }

  // 辺 → 半辺の循環リスト。辺のキーは 小さい頂点番号 × 頂点数 + 大きい頂点番号（3 百万頂点でも 2^53 に収まる）
  const next = new Int32Array(3 * T);
  for (let h = 0; h < 3 * T; h++) next[h] = h;
  const edges = new Map<number, number>();
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < 3; k++) {
      const a = vOf[vtx(mesh, t, k)], b = vOf[vtx(mesh, t, (k + 1) % 3)];
      if (a === b) continue; // 辺が潰れている（退化）
      const key = a < b ? a * nP + b : b * nP + a;
      const h = 3 * t + k;
      const f = edges.get(key);
      if (f === undefined) {
        edges.set(key, h);
      } else {
        next[h] = next[f];
        next[f] = h;
      }
    }
  }
  return { triCount: T, next, normals, areas };
}

function dotN(adj: Adjacency, a: number, b: number): number {
  const n = adj.normals;
  return n[3 * a] * n[3 * b] + n[3 * a + 1] * n[3 * b + 1] + n[3 * a + 2] * n[3 * b + 2];
}

/** seed と同じ向き（PLANE_DEG 以内）でつながる三角形（「パッチ」）を塗る。patchId が -1 の三角形だけを取り込む。maxTris を超えたら cut: true で打ち切る */
function growPatch(adj: Adjacency, seed: number, id: number, patchId: Int32Array, maxTris: number): { tris: Uint32Array; cut: boolean } {
  const n = adj.normals;
  const sx = n[3 * seed], sy = n[3 * seed + 1], sz = n[3 * seed + 2];
  const queue: number[] = [seed];
  patchId[seed] = id;
  for (let qi = 0; qi < queue.length; qi++) {
    const t = queue[qi];
    for (let k = 0; k < 3; k++) {
      const h = 3 * t + k;
      for (let h2 = adj.next[h]; h2 !== h; h2 = adj.next[h2]) {
        const t2 = (h2 / 3) | 0;
        if (patchId[t2] !== -1 || adj.areas[t2] <= 0) continue;
        if (n[3 * t2] * sx + n[3 * t2 + 1] * sy + n[3 * t2 + 2] * sz < COS_PLANE) continue;
        if (queue.length >= maxTris) return { tris: Uint32Array.from(queue), cut: true };
        patchId[t2] = id;
        queue.push(t2);
      }
    }
  }
  return { tris: Uint32Array.from(queue), cut: false };
}

/**
 * パッチが「大きな平面の一部」か。次の 2 つを両方満たせば平面。
 *  ① パッチの中の法線がそろっている（先頭の三角形と PLANE_FLAT_DEG 以内。細かく割った曲面の帯を平面と言わない）
 *  ② 境界の辺のうち、なめらかな相手（折れ角 SMOOTH_DEG 以内）へ続く辺を、相手の幅（相手の三角形のその辺に対する高さ）と
 *     パッチの奥行き（辺からパッチの最遠の頂点まで）で分ける。奥行きが 相手の幅 × PLANE_DEEP_K を超える辺は「平面からフィレットへの境目」、
 *     超えない辺は「曲面の 1 片が隣の 1 片へ続く辺」（円筒の 1 ファセットは長い辺の両側がそう）。後者の長さが境界の全長の
 *     PLANE_CURVED_RATIO 以上なら平面でない。割合でなく幅と奥行きで見るので、フィレットで囲まれた平面（辺のほとんどがなめらかに続く）も平面になる。
 * 閉じていない辺（相手がいない）と鋭い折れは、全長に数えるだけで曲面の辺には数えない。
 */
function isPlanarPatch(mesh: MeshData, adj: Adjacency, tris: Uint32Array, id: number, patchId: Int32Array): boolean {
  const pos = mesh.positions;

  // ① 法線のそろい
  {
    const s = tris[0];
    let all = 0, off = 0;
    for (let i = 0; i < tris.length; i++) {
      const t = tris[i];
      all += adj.areas[t];
      if (dotN(adj, t, s) < COS_PLANE_FLAT) off += adj.areas[t];
    }
    if (off > PLANE_FLAT_AREA * all) return false;
  }

  // ② 境界の辺。なめらかな相手のある辺は cand に（頂点 a, b・辺の長さ・相手の幅）
  let total = 0;
  const cand: number[] = [];
  for (let i = 0; i < tris.length; i++) {
    const t = tris[i];
    for (let k = 0; k < 3; k++) {
      const h = 3 * t + k;
      let best = -2;
      let bestT = -1;
      let inner = false;
      for (let h2 = adj.next[h]; h2 !== h; h2 = adj.next[h2]) {
        const t2 = (h2 / 3) | 0;
        if (patchId[t2] === id) {
          inner = true; // 同じパッチの内側の辺
          break;
        }
        if (adj.areas[t2] <= 0) continue;
        const d = dotN(adj, t, t2);
        if (d > best) {
          best = d;
          bestT = t2;
        }
      }
      if (inner) continue;
      const a = vtx(mesh, t, k), b = vtx(mesh, t, (k + 1) % 3);
      const len = Math.hypot(pos[3 * b] - pos[3 * a], pos[3 * b + 1] - pos[3 * a + 1], pos[3 * b + 2] - pos[3 * a + 2]);
      if (!(len > 0)) continue;
      total += len;
      if (bestT >= 0 && best >= COS_SMOOTH) cand.push(a, b, len, (2 * adj.areas[bestT]) / len);
    }
  }
  if (total === 0) return true;

  if (cand.length === 0) return true;

  // ①を通ったパッチはほぼ平面なので、パッチの面内の PLANE_EXTREME_DIRS 方向それぞれで最も遠い頂点（外形の代表点）を一度だけ求める。
  // 辺の直線からの距離は凸関数なので、最遠の頂点は外形の角にある。各辺はこの代表点だけ調べれば足りる（O(辺 × 代表点)）
  const s0 = tris[0];
  const nx0 = adj.normals[3 * s0], ny0 = adj.normals[3 * s0 + 1], nz0 = adj.normals[3 * s0 + 2];
  const hlp: Vec3 = Math.abs(nx0) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const bu = normalize([ny0 * hlp[2] - nz0 * hlp[1], nz0 * hlp[0] - nx0 * hlp[2], nx0 * hlp[1] - ny0 * hlp[0]]);
  const bw: Vec3 = [ny0 * bu[2] - nz0 * bu[1], nz0 * bu[0] - nx0 * bu[2], nx0 * bu[1] - ny0 * bu[0]];
  const K = PLANE_EXTREME_DIRS;
  const dirU = new Float64Array(K), dirW = new Float64Array(K);
  for (let j = 0; j < K; j++) {
    dirU[j] = Math.cos((2 * Math.PI * j) / K);
    dirW[j] = Math.sin((2 * Math.PI * j) / K);
  }
  const bestV = new Int32Array(K).fill(-1);
  const bestS = new Float64Array(K).fill(-Infinity);
  for (let i = 0; i < tris.length; i++) {
    for (let k = 0; k < 3; k++) {
      const v = vtx(mesh, tris[i], k);
      const x = pos[3 * v] * bu[0] + pos[3 * v + 1] * bu[1] + pos[3 * v + 2] * bu[2];
      const y = pos[3 * v] * bw[0] + pos[3 * v + 1] * bw[1] + pos[3 * v + 2] * bw[2];
      for (let j = 0; j < K; j++) {
        const s = x * dirU[j] + y * dirW[j];
        if (s > bestS[j]) {
          bestS[j] = s;
          bestV[j] = v;
        }
      }
    }
  }

  let curved = 0;
  for (let c = 0; c < cand.length; c += 4) {
    const a = cand[c], b = cand[c + 1], len = cand[c + 2];
    const lim = PLANE_DEEP_K * cand[c + 3];
    const ax = pos[3 * a], ay = pos[3 * a + 1], az = pos[3 * a + 2];
    const ex = (pos[3 * b] - ax) / len, ey = (pos[3 * b + 1] - ay) / len, ez = (pos[3 * b + 2] - az) / len;
    // 代表点のどれかが、辺の直線から lim を超えて離れていれば奥行きがある
    let deep = false;
    for (let j = 0; j < K; j++) {
      const v = bestV[j];
      const px = pos[3 * v] - ax, py = pos[3 * v + 1] - ay, pz = pos[3 * v + 2] - az;
      const cx = py * ez - pz * ey, cy = pz * ex - px * ez, cz = px * ey - py * ex;
      if (Math.hypot(cx, cy, cz) > lim) {
        deep = true;
        break;
      }
    }
    if (!deep) {
      curved += len;
      if (curved >= PLANE_CURVED_RATIO * total) return false;
    }
  }
  return true;
}

/**
 * クリックした三角形から、面を拾って当てはめるまでをまとめたもの（画面側はこれを呼ぶ）。
 * 1 つの面が maxTris（既定 MAX_TRIS_DEFAULT）枚を超えたら、そこで打ち切って truncated: true を返す（tris・fit は打ち切った分だけ＝欠けている）
 */
export function pickFace(
  mesh: MeshData,
  adj: Adjacency,
  tri: number,
  opts?: { maxTris?: number },
): { tris: Uint32Array; fit: FaceFit; truncated: boolean } {
  const T = adj.triCount;
  const maxTris = opts?.maxTris ?? MAX_TRIS_DEFAULT;
  if (tri < 0 || tri >= T || adj.areas[tri] <= 0) {
    // 範囲外・退化した三角形をクリックしたときは、その 1 枚だけ（範囲外は空）
    const tris = tri >= 0 && tri < T ? Uint32Array.of(tri) : new Uint32Array(0);
    return { tris, fit: fitFace(mesh, tris), truncated: false };
  }
  // 作業用の配列は Adjacency に持たせて使い回す（クリックのたびに三角形数ぶん確保しない）。触った三角形だけ最後に -1 へ戻す
  if (!adj.work || adj.work.length !== T) adj.work = new Int32Array(T).fill(-1);
  const patchId = adj.work;
  const patches: Uint32Array[] = [];
  try {
    return pickFaceWith(mesh, adj, tri, maxTris, patchId, patches);
  } finally {
    for (const p of patches) for (let i = 0; i < p.length; i++) patchId[p[i]] = -1;
  }
}

function pickFaceWith(
  mesh: MeshData,
  adj: Adjacency,
  tri: number,
  maxTris: number,
  patchId: Int32Array,
  patches: Uint32Array[],
): { tris: Uint32Array; fit: FaceFit; truncated: boolean } {
  let truncated = false;
  const makePatch = (seed: number): number => {
    const id = patches.length;
    const p = growPatch(adj, seed, id, patchId, maxTris);
    patches.push(p.tris);
    if (p.cut) truncated = true;
    return id;
  };

  // ① 平面として成り立つなら、そこで止める（接線でつながるフィレットへは漏れない）。打ち切ったパッチは境界が欠けているので判定しない。
  //    打ち切ったときは曲面かもしれないので plane とは言わず surface にする
  const id0 = makePatch(tri);
  if (truncated) {
    const tris = patches[id0];
    const f = fitFace(mesh, tris);
    return { tris, fit: f.kind === 'plane' ? { kind: 'surface', center: f.center, area: f.area, min: f.min, max: f.max } : f, truncated };
  }
  if (isPlanarPatch(mesh, adj, patches[id0], id0, patchId)) {
    const tris = patches[id0];
    return { tris, fit: fitFace(mesh, tris), truncated };
  }

  // ② 曲面: なめらかにつながるパッチを広げる。平面のパッチ（隣の平面）には入らない。合計は maxTris を超えない
  const out: number[] = Array.from(patches[id0]);
  const queue: number[] = [id0];
  search: for (let qi = 0; qi < queue.length; qi++) {
    const p = patches[queue[qi]];
    for (let i = 0; i < p.length; i++) {
      const t = p[i];
      for (let k = 0; k < 3; k++) {
        const h = 3 * t + k;
        for (let h2 = adj.next[h]; h2 !== h; h2 = adj.next[h2]) {
          const t2 = (h2 / 3) | 0;
          if (patchId[t2] !== -1 || adj.areas[t2] <= 0) continue;
          if (dotN(adj, t, t2) < COS_SMOOTH) continue;
          const id = makePatch(t2);
          if (truncated) {
            // 1 つのパッチが上限に当たった。入るぶんだけ入れて終わり
            for (const x of patches[id]) if (out.length < maxTris) out.push(x);
            break search;
          }
          if (isPlanarPatch(mesh, adj, patches[id], id, patchId)) continue; // 平面のパッチは採用しない（再訪もしない）
          if (out.length + patches[id].length > maxTris) {
            for (const x of patches[id]) if (out.length < maxTris) out.push(x);
            truncated = true;
            break search;
          }
          for (const x of patches[id]) out.push(x);
          queue.push(id);
        }
      }
    }
  }
  // 採用したパッチが 1〜2 枚（打ち切りなし）なら、曲面でなく「小さい平面どうしが浅い角度で隣り合う」形（水平面＋10° の斜面など）。
  // 2 枚の平面は円が誤差 0 で当てはまってしまうので、クリックしたパッチを平面として返す
  if (!truncated && queue.length <= 2) {
    const first = patches[id0];
    const f = fitFace(mesh, first);
    if (f.kind === 'plane') return { tris: first, fit: f, truncated };
  }
  const tris = Uint32Array.from(out);
  let fit = fitFace(mesh, tris);
  // 1 ファセットしか拾えなかった曲面が「平面」に見えても、平面とは言わない
  if (fit.kind === 'plane') fit = { kind: 'surface', center: fit.center, area: fit.area, min: fit.min, max: fit.max };
  return { tris, fit, truncated };
}

// ----- 当てはめ ------------------------------------------------------

/** 対称 3x3 行列の固有値分解（Jacobi 法）。固有値の昇順で返す */
function eigen3(m: number[][]): { values: number[]; vectors: Vec3[] } {
  const a = m.map((r) => r.slice());
  const v = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  for (let iter = 0; iter < 50; iter++) {
    let p = 0, q = 1, big = Math.abs(a[0][1]);
    if (Math.abs(a[0][2]) > big) { p = 0; q = 2; big = Math.abs(a[0][2]); }
    if (Math.abs(a[1][2]) > big) { p = 1; q = 2; big = Math.abs(a[1][2]); }
    if (big < 1e-15) break;
    const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
    const tt = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
    const c = 1 / Math.sqrt(tt * tt + 1), s = tt * c;
    for (let k = 0; k < 3; k++) {
      const akp = a[k][p], akq = a[k][q];
      a[k][p] = c * akp - s * akq;
      a[k][q] = s * akp + c * akq;
    }
    for (let k = 0; k < 3; k++) {
      const apk = a[p][k], aqk = a[q][k];
      a[p][k] = c * apk - s * aqk;
      a[q][k] = s * apk + c * aqk;
    }
    for (let k = 0; k < 3; k++) {
      const vkp = v[k][p], vkq = v[k][q];
      v[k][p] = c * vkp - s * vkq;
      v[k][q] = s * vkp + c * vkq;
    }
  }
  const order = [0, 1, 2].sort((i, j) => a[i][i] - a[j][j]);
  return {
    values: order.map((i) => a[i][i]),
    vectors: order.map((i) => [v[0][i], v[1][i], v[2][i]] as Vec3),
  };
}

function normalize(v: Vec3): Vec3 {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

/** 3x3 の連立方程式を解く（ガウスの消去法。特異なら null） */
function solve3(m: number[][], b: number[]): Vec3 | null {
  const a = m.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < 3; c++) {
    let piv = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(a[r][c]) > Math.abs(a[piv][c])) piv = r;
    if (Math.abs(a[piv][c]) < 1e-12) return null;
    [a[c], a[piv]] = [a[piv], a[c]];
    for (let r = 0; r < 3; r++) {
      if (r === c) continue;
      const f = a[r][c] / a[c][c];
      for (let k = c; k < 4; k++) a[r][k] -= f * a[c][k];
    }
  }
  return [a[0][3] / a[0][0], a[1][3] / a[1][1], a[2][3] / a[2][2]];
}

/** 拾った三角形の集まりに、平面 → 円筒 → その他 の順で当てはめる */
export function fitFace(mesh: MeshData, tris: ArrayLike<number>): FaceFit {
  const pos = mesh.positions;
  const n = tris.length;
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  // 三角形ごとの 面積・単位法線・重心 と、頂点（円筒の当てはめ用）
  const area = new Float64Array(n);
  const nrm = new Float64Array(3 * n);
  const cen = new Float64Array(3 * n);
  const verts = new Float64Array(9 * n);
  let A = 0;
  let sumN: Vec3 = [0, 0, 0];
  let center: Vec3 = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const t = tris[i];
    const p: number[] = [];
    for (let k = 0; k < 3; k++) {
      const v = vtx(mesh, t, k);
      for (let d = 0; d < 3; d++) {
        const x = pos[3 * v + d];
        p.push(x);
        verts[9 * i + 3 * k + d] = x;
        if (x < min[d]) min[d] = x;
        if (x > max[d]) max[d] = x;
      }
    }
    const ux = p[3] - p[0], uy = p[4] - p[1], uz = p[5] - p[2];
    const vx = p[6] - p[0], vy = p[7] - p[1], vz = p[8] - p[2];
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
    const len = Math.hypot(cx, cy, cz);
    const a = len / 2;
    area[i] = a;
    for (let d = 0; d < 3; d++) cen[3 * i + d] = (p[d] + p[3 + d] + p[6 + d]) / 3;
    if (a > 0) {
      nrm[3 * i] = cx / len;
      nrm[3 * i + 1] = cy / len;
      nrm[3 * i + 2] = cz / len;
      A += a;
      sumN = [sumN[0] + cx / 2, sumN[1] + cy / 2, sumN[2] + cz / 2];
      center = [center[0] + a * cen[3 * i], center[1] + a * cen[3 * i + 1], center[2] + a * cen[3 * i + 2]];
    }
  }
  if (n === 0 || !(A > 0)) {
    const z: Vec3 = [0, 0, 0];
    return { kind: 'surface', center: z, area: 0, min: n === 0 ? z : min, max: n === 0 ? z : max };
  }
  center = [center[0] / A, center[1] / A, center[2] / A];

  // 平面: どの三角形の法線も平均の法線に近い
  const avg = normalize(sumN);
  let planar = true;
  for (let i = 0; i < n && planar; i++) {
    if (area[i] <= 0) continue;
    if (nrm[3 * i] * avg[0] + nrm[3 * i + 1] * avg[1] + nrm[3 * i + 2] * avg[2] < COS_PLANE_FIT) planar = false;
  }
  if (planar) return { kind: 'plane', center, normal: avg, area: A, min, max };

  const surface: FaceFit = { kind: 'surface', center, area: A, min, max };

  // 円筒: 法線の共分散（面積で重み付け）の最小固有ベクトルが軸。法線が軸に垂直で、かつ軸のまわりに広がっていること
  const cov = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let i = 0; i < n; i++) {
    if (area[i] <= 0) continue;
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) cov[r][c] += (area[i] * nrm[3 * i + r] * nrm[3 * i + c]) / A;
  }
  const eig = eigen3(cov);
  if (eig.values[0] > CYL_AXIS_RATIO * eig.values[1] + CYL_AXIS_ABS || eig.values[1] < CYL_SPAN_EIG) return surface;
  let axis = normalize(eig.vectors[0]);
  // 軸に垂直な 2 本（u, w）
  const helper: Vec3 = Math.abs(axis[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const u = normalize([
    axis[1] * helper[2] - axis[2] * helper[1],
    axis[2] * helper[0] - axis[0] * helper[2],
    axis[0] * helper[1] - axis[1] * helper[0],
  ]);
  const w: Vec3 = [
    axis[1] * u[2] - axis[2] * u[1],
    axis[2] * u[0] - axis[0] * u[2],
    axis[0] * u[1] - axis[1] * u[0],
  ];

  // 頂点（円の上にある）を軸に垂直な面へ投影し、Kåsa 法で円を当てはめる。内接多角形ぶん小さくならない
  const nv = 3 * n;
  let mx = 0, my = 0, mz = 0;
  for (let i = 0; i < nv; i++) {
    mx += verts[3 * i];
    my += verts[3 * i + 1];
    mz += verts[3 * i + 2];
  }
  mx /= nv; my /= nv; mz /= nv;
  const xs = new Float64Array(nv), ys = new Float64Array(nv);
  let sMin = Infinity, sMax = -Infinity;
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sxz = 0, syz = 0, sz = 0;
  for (let i = 0; i < nv; i++) {
    const dx = verts[3 * i] - mx, dy = verts[3 * i + 1] - my, dz = verts[3 * i + 2] - mz;
    const x = dx * u[0] + dy * u[1] + dz * u[2];
    const y = dx * w[0] + dy * w[1] + dz * w[2];
    const s = dx * axis[0] + dy * axis[1] + dz * axis[2];
    xs[i] = x; ys[i] = y;
    if (s < sMin) sMin = s;
    if (s > sMax) sMax = s;
    const z2 = x * x + y * y;
    sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
    sxz += x * z2; syz += y * z2; sz += z2;
  }
  const sol = solve3(
    [
      [sxx, sxy, sx],
      [sxy, syy, sy],
      [sx, sy, nv],
    ],
    [-sxz, -syz, -sz],
  );
  if (!sol) return surface;
  {
    // 異なる投影点の数（大きさに対する 1e-4 の格子で数える）。2 枚の平面（折れ線）だと 3 点で、円が残差 0 で当てはまるため円筒にしない
    let ext = 0;
    for (let i = 0; i < nv; i++) ext = Math.max(ext, Math.abs(xs[i]), Math.abs(ys[i]));
    const q = ext * 1e-4 || 1;
    const pts = new Set<string>();
    for (let i = 0; i < nv && pts.size < CYL_MIN_POINTS; i++) pts.add(`${Math.round(xs[i] / q)},${Math.round(ys[i] / q)}`);
    if (pts.size < CYL_MIN_POINTS) return surface;
  }
  const ccx = -sol[0] / 2, ccy = -sol[1] / 2;
  const r2 = ccx * ccx + ccy * ccy - sol[2];
  if (!(r2 > 0)) return surface;
  const r = Math.sqrt(r2);
  let res = 0;
  for (let i = 0; i < nv; i++) {
    const d = Math.hypot(xs[i] - ccx, ys[i] - ccy) - r;
    res += d * d;
  }
  if (Math.sqrt(res / nv) / r > CYL_RESID) return surface;
  // 円の中心（3D）と軸方向の中点
  const sMid = (sMin + sMax) / 2;
  const c3: Vec3 = [
    mx + u[0] * ccx + w[0] * ccy + axis[0] * sMid,
    my + u[1] * ccx + w[1] * ccy + axis[1] * sMid,
    mz + u[2] * ccx + w[2] * ccy + axis[2] * sMid,
  ];

  // 穴か軸か: 法線が軸（中心）に向かっていれば穴（法線は巻きから＝外向き）
  let inward = 0;
  for (let i = 0; i < n; i++) {
    if (area[i] <= 0) continue;
    const rx = cen[3 * i] - c3[0], ry = cen[3 * i + 1] - c3[1], rz = cen[3 * i + 2] - c3[2];
    const ax = rx * axis[0] + ry * axis[1] + rz * axis[2];
    const px = rx - ax * axis[0], py = ry - ax * axis[1], pz = rz - ax * axis[2];
    inward += area[i] * (nrm[3 * i] * px + nrm[3 * i + 1] * py + nrm[3 * i + 2] * pz);
  }

  // 軸の向きは成分の絶対値が最大のものが正になるようにそろえる（符号は任意なので表示が安定するように）
  const big = Math.abs(axis[0]) >= Math.abs(axis[1]) && Math.abs(axis[0]) >= Math.abs(axis[2]) ? 0 : Math.abs(axis[1]) >= Math.abs(axis[2]) ? 1 : 2;
  if (axis[big] < 0) axis = [-axis[0], -axis[1], -axis[2]];

  const arc = coveredArcDeg(xs, ys, ccx, ccy, area);

  return { kind: 'cylinder', center: c3, axis, diameter: 2 * r, length: sMax - sMin, hole: inward < 0, arc, area: A, min, max };
}

/**
 * 円筒の面が軸まわりに覆っている角度（度）。三角形ごとに、頂点の（円の中心から見た）角度を含む最小の弧を取り、その和集合の長さを返す。
 * xs, ys は三角形 i の頂点 3i〜3i+2 を軸に垂直な面へ投影した座標、(cx, cy) は円の中心。全周なら 360
 */
function coveredArcDeg(xs: Float64Array, ys: Float64Array, cx: number, cy: number, area: Float64Array): number {
  const TWO = 2 * Math.PI;
  const GAP = 1e-4; // これ以下の隙間（頂点の同一視の丸めぶん）は埋める（rad）
  const spans: number[][] = [];
  for (let i = 0; i < area.length; i++) {
    if (area[i] <= 0) continue;
    const a = [0, 1, 2].map((k) => (((Math.atan2(ys[3 * i + k] - cy, xs[3 * i + k] - cx) % TWO) + TWO) % TWO)).sort((p, q) => p - q);
    // 3 つの角度を含む最小の弧は、いちばん大きい隙間の反対側
    const g0 = a[1] - a[0], g1 = a[2] - a[1], g2 = TWO - (a[2] - a[0]);
    let start = a[0], len = a[2] - a[0];
    if (g0 >= g1 && g0 >= g2) {
      start = a[1];
      len = TWO - g0;
    } else if (g1 >= g0 && g1 >= g2) {
      start = a[2];
      len = TWO - g1;
    }
    if (start + len > TWO) {
      spans.push([start, TWO], [0, start + len - TWO]);
    } else {
      spans.push([start, start + len]);
    }
  }
  spans.sort((p, q) => p[0] - q[0]);
  let covered = 0;
  let curS = -1, curE = -1;
  for (const [s, e] of spans) {
    if (curE < 0 || s > curE + GAP) {
      if (curE >= 0) covered += curE - curS;
      curS = s;
      curE = e;
    } else if (e > curE) {
      curE = e;
    }
  }
  if (curE >= 0) covered += curE - curS;
  return Math.min(360, (covered * 180) / Math.PI);
}

// ----- 点と法線にいちばん近い三角形（復元・再読込・Claude の face の印で面を拾い直す） ----------

/** 拾い直しの問い。at は点、normal はあれば向き（どちらもメッシュと同じ座標系。normal は長さ 1 でなくてよい） */
export interface NearestQuery { at: Vec3; normal?: Vec3 }
/** 見つかった三角形。aligned は「向きが合うもの（normal が無い問いは常に true）から選べたか」 */
export interface NearestHit { tri: number; dist: number; aligned: boolean }

export const NEAREST_MAX_DIST = 0.5; // この距離（座標の単位。mm）を超えて遠い三角形は「面が無くなった」とみなして見つけない
export const NEAREST_NORMAL_DEG = 30; // normal があるとき、三角形の法線がこの角度以内なら「向きが合う」

/** 点 p と三角形 abc の距離の 2 乗（Ericson「Real-Time Collision Detection」の最近接点） */
function distSqPointTri(
  px: number, py: number, pz: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
): number {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  let qx: number, qy: number, qz: number;
  if (d1 <= 0 && d2 <= 0) {
    qx = ax; qy = ay; qz = az;
  } else {
    const bpx = px - bx, bpy = py - by, bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) {
      qx = bx; qy = by; qz = bz;
    } else {
      const vc = d1 * d4 - d3 * d2;
      if (vc <= 0 && d1 >= 0 && d3 <= 0) {
        const v = d1 / (d1 - d3);
        qx = ax + v * abx; qy = ay + v * aby; qz = az + v * abz;
      } else {
        const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
        const d5 = abx * cpx + aby * cpy + abz * cpz;
        const d6 = acx * cpx + acy * cpy + acz * cpz;
        if (d6 >= 0 && d5 <= d6) {
          qx = cx; qy = cy; qz = cz;
        } else {
          const vb = d5 * d2 - d1 * d6;
          if (vb <= 0 && d2 >= 0 && d6 <= 0) {
            const w = d2 / (d2 - d6);
            qx = ax + w * acx; qy = ay + w * acy; qz = az + w * acz;
          } else {
            const va = d3 * d6 - d5 * d4;
            if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
              const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
              qx = bx + w * (cx - bx); qy = by + w * (cy - by); qz = bz + w * (cz - bz);
            } else {
              const denom = 1 / (va + vb + vc);
              const v = vb * denom;
              const w = vc * denom;
              qx = ax + abx * v + acx * w; qy = ay + aby * v + acy * w; qz = az + abz * v + acz * w;
            }
          }
        }
      }
    }
  }
  const dx = px - qx, dy = py - qy, dz = pz - qz;
  return dx * dx + dy * dy + dz * dz;
}

/**
 * 問いごとに、点にいちばん近い三角形を探す（まとめて 1 回走査するので、問いが多くても三角形の数ぶんしか回らない）。
 * maxDist より遠いものは見つけない（null）。normal がある問いは、向きの合う三角形（NEAREST_NORMAL_DEG 以内）を優先し、
 * 向きの合うものが maxDist 以内に無いときだけ、向きを問わず最も近いものを返す（aligned: false）。面積 0 の三角形は飛ばす
 */
export function nearestTriangles(
  mesh: MeshData,
  queries: NearestQuery[],
  opts?: { maxDist?: number; normalDeg?: number },
): (NearestHit | null)[] {
  const maxDist = opts?.maxDist ?? NEAREST_MAX_DIST;
  const cosN = Math.cos(((opts?.normalDeg ?? NEAREST_NORMAL_DEG) * Math.PI) / 180);
  const maxSq = maxDist * maxDist;
  const Q = queries.length;
  const qn: (Vec3 | null)[] = queries.map((q) => {
    if (!q.normal) return null;
    const l = Math.hypot(q.normal[0], q.normal[1], q.normal[2]);
    return l > 1e-12 ? [q.normal[0] / l, q.normal[1] / l, q.normal[2] / l] : null;
  });
  const bestAny = new Float64Array(Q).fill(Infinity); // 距離の 2 乗
  const bestAnyTri = new Int32Array(Q).fill(-1);
  const bestAl = new Float64Array(Q).fill(Infinity);
  const bestAlTri = new Int32Array(Q).fill(-1);
  const pos = mesh.positions;
  const T = triCountOf(mesh);
  for (let t = 0; t < T; t++) {
    const i0 = vtx(mesh, t, 0) * 3, i1 = vtx(mesh, t, 1) * 3, i2 = vtx(mesh, t, 2) * 3;
    const ax = pos[i0], ay = pos[i0 + 1], az = pos[i0 + 2];
    const bx = pos[i1], by = pos[i1 + 1], bz = pos[i1 + 2];
    const cx = pos[i2], cy = pos[i2 + 1], cz = pos[i2 + 2];
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const nl = Math.hypot(nx, ny, nz);
    if (!(nl > 0)) continue; // 面積 0（NaN も）
    nx /= nl; ny /= nl; nz /= nl;
    // 三角形を包む球（問いごとの早い足切り用）
    const mx = (ax + bx + cx) / 3, my = (ay + by + cy) / 3, mz = (az + bz + cz) / 3;
    const r = Math.sqrt(Math.max(
      (ax - mx) ** 2 + (ay - my) ** 2 + (az - mz) ** 2,
      (bx - mx) ** 2 + (by - my) ** 2 + (bz - mz) ** 2,
      (cx - mx) ** 2 + (cy - my) ** 2 + (cz - mz) ** 2,
    ));
    for (let q = 0; q < Q; q++) {
      const p = queries[q].at;
      const lb = Math.hypot(p[0] - mx, p[1] - my, p[2] - mz) - r;
      if (lb > maxDist) continue;
      const d2 = distSqPointTri(p[0], p[1], p[2], ax, ay, az, bx, by, bz, cx, cy, cz);
      if (d2 > maxSq) continue;
      if (d2 < bestAny[q]) {
        bestAny[q] = d2;
        bestAnyTri[q] = t;
      }
      const n = qn[q];
      if (n && nx * n[0] + ny * n[1] + nz * n[2] >= cosN && d2 < bestAl[q]) {
        bestAl[q] = d2;
        bestAlTri[q] = t;
      }
    }
  }
  return queries.map((_, q) => {
    if (!qn[q]) return bestAnyTri[q] >= 0 ? { tri: bestAnyTri[q], dist: Math.sqrt(bestAny[q]), aligned: true } : null;
    if (bestAlTri[q] >= 0) return { tri: bestAlTri[q], dist: Math.sqrt(bestAl[q]), aligned: true };
    return bestAnyTri[q] >= 0 ? { tri: bestAnyTri[q], dist: Math.sqrt(bestAny[q]), aligned: false } : null;
  });
}
