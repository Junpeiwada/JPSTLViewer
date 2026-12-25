// 指示モードの純関数の検査（画面なし）。
// 使い方（リポジトリのルートから）: node Tools/Pointing/check.mjs
// 1 件ごとに OK / NG を出し、NG があれば終了コード 1。
// 検査の足し方: 「async function checkXxx(t)」を作り、一番下の main() の並びに足す。
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, realpathSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// リポジトリのルート（このスクリプトの 2 つ上）。どこから実行してもここを基準にする
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// ===== 共通の道具 ======================================================

// 'vscode' を空のモジュールに差し替える（拡張の外では import できない）。純関数だけ検査し、vscode を使うクラスは呼ばない
const stubVscodePlugin = {
  name: 'stub-vscode',
  setup(b) {
    b.onResolve({ filter: /^vscode$/ }, () => ({ path: 'vscode', namespace: 'stub-vscode' }));
    b.onLoad({ filter: /.*/, namespace: 'stub-vscode' }, () => ({ contents: 'export {}', loader: 'js' }));
  },
};

/** TS を束ねて import する（data: URL）。entry はルートからの相対パス。stubVscode: true なら 'vscode' の import を空にする */
async function bundleImport(entry, { stubVscode = false } = {}) {
  const out = await build({
    entryPoints: [join(root, entry)],
    absWorkingDir: root,
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
    plugins: stubVscode ? [stubVscodePlugin] : [],
  });
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'));
}

const t = {
  total: 0,
  failed: 0,
  ok(cond, name) {
    this.total++;
    if (!cond) this.failed++;
    console.log(`${cond ? 'OK' : 'NG'}  ${name}`);
  },
  near(a, b, eps, name) {
    const good = Math.abs(a - b) <= eps;
    this.ok(good, good ? name : `${name}（実際 ${a} / 期待 ${b} / 許容 ${eps}）`);
  },
};

// ===== facepick 用の合成メッシュ ========================================
// 三角形の並び（[[a, b, c], ...] 各点は [x, y, z]）で作り、index なし（STL 相当）／ index つきの MeshData にする

/** 押し出し: 外周 outer（反時計回り）と、原点まわりの穴 hole（反時計回り）を z0〜z1 に。天面・底面は穴の中心から角度順に帯でつなぐ */
function extrude(outer0, hole, z0, z1) {
  const tris = [];
  // 帯の三角形がどれも表向きになるよう、外周の辺に「穴の各点の方向」との交点を足して角度をそろえる
  const outer = [];
  for (let k = 0; k < outer0.length; k++) {
    const a = outer0[k], b = outer0[(k + 1) % outer0.length];
    const e = [b[0] - a[0], b[1] - a[1]];
    outer.push(a);
    const hits = [];
    for (const p of hole) {
      const l = Math.hypot(p[0], p[1]);
      const d = [p[0] / l, p[1] / l];
      const cr = e[0] * d[1] - e[1] * d[0];
      if (Math.abs(cr) < 1e-12) continue;
      const s = -(a[0] * d[1] - a[1] * d[0]) / cr;
      const q = [a[0] + s * e[0], a[1] + s * e[1]];
      if (s > 1e-9 && s < 1 - 1e-9 && q[0] * d[0] + q[1] * d[1] > 0) hits.push([s, q]);
    }
    hits.sort((x, y) => x[0] - y[0]);
    for (const h of hits) outer.push(h[1]);
  }
  const ang = (p) => Math.atan2(p[1], p[0]);
  // 穴の最初の点の角度から一周する並びに回す
  const th0 = ang(hole[0]);
  const rel = (p) => (((ang(p) - th0) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  let s = 0;
  for (let i = 1; i < outer.length; i++) if (rel(outer[i]) < rel(outer[s])) s = i;
  const Q = outer.map((_, i) => outer[(s + i) % outer.length]);
  const P = hole;
  const aP = P.map((_, i) => th0 + (i === 0 ? 0 : rel(P[i])));
  const aQ = Q.map((p) => th0 + rel(p));
  const n = P.length, m = Q.length;
  const top = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    const nextP = i + 1 < n ? aP[i + 1] : aP[0] + 2 * Math.PI;
    const nextQ = j + 1 < m ? aQ[j + 1] : aQ[0] + 2 * Math.PI;
    const advP = i < n && (j >= m || nextP <= nextQ + 1e-9);
    if (advP) {
      top.push([P[i % n], Q[j % m], P[(i + 1) % n]]);
      i++;
    } else {
      top.push([P[i % n], Q[j % m], Q[(j + 1) % m]]);
      j++;
    }
  }
  const at = (p, z) => [p[0], p[1], z];
  for (const [a, b, c] of top) {
    tris.push([at(a, z1), at(b, z1), at(c, z1)]);
    tris.push([at(a, z0), at(c, z0), at(b, z0)]); // 底面は裏向き
  }
  for (let k = 0; k < m; k++) {
    const a = outer[k], b = outer[(k + 1) % m];
    tris.push([at(a, z0), at(b, z0), at(b, z1)]);
    tris.push([at(a, z0), at(b, z1), at(a, z1)]);
  }
  for (let k = 0; k < n; k++) {
    const a = hole[k], b = hole[(k + 1) % n];
    tris.push([at(a, z0), at(b, z1), at(b, z0)]); // 穴の壁は中心向き
    tris.push([at(a, z0), at(a, z1), at(b, z1)]);
  }
  return tris;
}

/** 円の点列（反時計回り） */
function circlePts(cx, cy, r, n, off = 0.05) {
  return Array.from({ length: n }, (_, k) => [cx + r * Math.cos(off + (2 * Math.PI * k) / n), cy + r * Math.sin(off + (2 * Math.PI * k) / n)]);
}

/** 箱 40 × 30 × 10（中央に Ø6 の貫通穴）。fillet=true で (+20, +15) の縦の角を R2（8 分割）にする */
function makeBox(holeN, fillet) {
  const outer = [[-20, -15], [20, -15]];
  if (fillet) {
    for (let k = 0; k <= 8; k++) outer.push([18 + 2 * Math.cos((Math.PI / 2) * (k / 8)), 13 + 2 * Math.sin((Math.PI / 2) * (k / 8))]);
  } else {
    outer.push([20, 15]);
  }
  outer.push([-20, 15]);
  return extrude(outer, circlePts(0, 0, 3, holeN), 0, 10);
}

/** 円柱（ボス）Ø8 × 高さ 6。側面・天面・底面 */
function makeBoss(n) {
  const r = 4, h = 6;
  const pts = circlePts(0, 0, r, n);
  const tris = [];
  for (let k = 0; k < n; k++) {
    const a = pts[k], b = pts[(k + 1) % n];
    tris.push([[a[0], a[1], 0], [b[0], b[1], 0], [b[0], b[1], h]]);
    tris.push([[a[0], a[1], 0], [b[0], b[1], h], [a[0], a[1], h]]);
    tris.push([[0, 0, h], [a[0], a[1], h], [b[0], b[1], h]]);
    tris.push([[0, 0, 0], [b[0], b[1], 0], [a[0], a[1], 0]]);
  }
  return tris;
}

/** 緯度経度の球（極はファン）。外向き */
function makeSphere(r, nLat, nLon) {
  const pt = (i, j) => {
    const th = (Math.PI * i) / nLat, ph = (2 * Math.PI * (j % nLon)) / nLon;
    return [r * Math.sin(th) * Math.cos(ph), r * Math.sin(th) * Math.sin(ph), r * Math.cos(th)];
  };
  const tris = [];
  for (let i = 0; i < nLat; i++) {
    for (let j = 0; j < nLon; j++) {
      if (i > 0) tris.push([pt(i, j), pt(i + 1, j), pt(i, j + 1)]);
      if (i < nLat - 1) tris.push([pt(i, j + 1), pt(i + 1, j), pt(i + 1, j + 1)]);
    }
  }
  return tris;
}

/** 回転（軸 axis まわりに ang）の行列。Rodrigues */
function rotMatrix(axis, ang) {
  const l = Math.hypot(...axis);
  const [x, y, z] = axis.map((v) => v / l);
  const c = Math.cos(ang), s = Math.sin(ang), k = 1 - c;
  return [
    [c + x * x * k, x * y * k - z * s, x * z * k + y * s],
    [y * x * k + z * s, c + y * y * k, y * z * k - x * s],
    [z * x * k - y * s, z * y * k + x * s, c + z * z * k],
  ];
}
const mulV = (R, v) => [0, 1, 2].map((i) => R[i][0] * v[0] + R[i][1] * v[1] + R[i][2] * v[2]);
const IDENT = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

/** 三角形の並び → MeshData。indexed=true なら同じ座標の頂点を共有した index つき。R で回してから off だけ平行移動する */
function toMesh(tris, indexed, R = IDENT, off = [0, 0, 0]) {
  const place = (p) => mulV(R, p).map((v, i) => v + off[i]);
  if (!indexed) {
    const positions = new Float32Array(tris.length * 9);
    tris.forEach((tri, i) => tri.forEach((p, k) => positions.set(place(p), i * 9 + k * 3)));
    return { positions };
  }
  const map = new Map();
  const pts = [];
  const index = new Uint32Array(tris.length * 3);
  tris.forEach((tri, i) =>
    tri.forEach((p, k) => {
      const key = p.join(',');
      let id = map.get(key);
      if (id === undefined) {
        id = pts.length / 3;
        map.set(key, id);
        pts.push(...place(p));
      }
      index[i * 3 + k] = id;
    }),
  );
  return { positions: new Float32Array(pts), index };
}

/** 条件に合う最初の三角形（元の座標で探す。番号は回しても同じ） */
function findTri(tris, pred) {
  const idx = tris.findIndex((tri) => {
    const c = [0, 1, 2].map((d) => (tri[0][d] + tri[1][d] + tri[2][d]) / 3);
    const u = [0, 1, 2].map((d) => tri[1][d] - tri[0][d]);
    const v = [0, 1, 2].map((d) => tri[2][d] - tri[0][d]);
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const l = Math.hypot(...n);
    return l > 0 && pred(c, n.map((x) => x / l));
  });
  if (idx < 0) throw new Error('検査用の三角形が見つかりません');
  return idx;
}

const polyArea = (n, r) => 0.5 * n * r * r * Math.sin((2 * Math.PI) / n); // 外接円の半径 r の正 n 角形の面積
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const absDot = (a, b) => Math.abs(dot(a, b));

/** 円弧の点列（2 次元）。中心 (ca, cb)・半径 r・角度 a0〜a1（度）を n 分割した n + 1 点 */
function arcPts(ca, cb, r, a0, a1, n) {
  return Array.from({ length: n + 1 }, (_, k) => {
    const a = ((a0 + ((a1 - a0) * k) / n) * Math.PI) / 180;
    return [ca + r * Math.cos(a), cb + r * Math.sin(a)];
  });
}

/** 回転体。断面 profile は (半径, 高さ) の反時計回りの輪で、半径 0 は軸上。Z 軸まわりに nLon 分割。法線は外向き。closed=false なら輪を閉じない（開いた帯） */
function revolve(profile, nLon, closed = true) {
  const tris = [];
  const m = profile.length;
  const P = (p, j) => {
    const a = (2 * Math.PI * (j % nLon)) / nLon;
    return [p[0] * Math.cos(a), p[0] * Math.sin(a), p[1]];
  };
  const segs = closed ? m : m - 1;
  for (let s = 0; s < segs; s++) {
    const a = profile[s], b = profile[(s + 1) % m];
    for (let j = 0; j < nLon; j++) {
      const aj = P(a, j), aj1 = P(a, j + 1), bj = P(b, j), bj1 = P(b, j + 1);
      if (a[0] > 0) tris.push([aj, aj1, bj1]);
      if (b[0] > 0) tris.push([aj, bj1, bj]);
    }
  }
  return tris;
}

/** 凸多角形 poly（XZ 平面で反時計回り）を Y 方向に y0〜y1 押し出す。端面は扇。法線は外向き */
function prismY(poly, y0, y1) {
  const tris = [];
  const n = poly.length;
  const at = (p, y) => [p[0], y, p[1]];
  for (let k = 0; k < n; k++) {
    const a = poly[k], b = poly[(k + 1) % n];
    tris.push([at(a, y0), at(b, y1), at(b, y0)]);
    tris.push([at(a, y0), at(a, y1), at(b, y1)]);
  }
  for (let k = 1; k < n - 1; k++) {
    tris.push([at(poly[0], y1), at(poly[k + 1], y1), at(poly[k], y1)]);
    tris.push([at(poly[0], y0), at(poly[k], y0), at(poly[k + 1], y0)]);
  }
  return tris;
}

/** 角丸の長方形（幅 w・高さ h・角 R r・角ごとに n 分割）の点列。原点中心・反時計回り */
function roundRectPts(w, h, r, n) {
  const cx = w / 2 - r, cy = h / 2 - r;
  return [[cx, cy, 0], [-cx, cy, 90], [-cx, -cy, 180], [cx, -cy, 270]].flatMap(([x, y, a]) => arcPts(x, y, r, a, a + 90, n));
}

/** 長穴（半径 r の半円 2 つを中心 ±half に置き、直線でつないだもの。半円は n 分割）の点列。原点中心・反時計回り */
function slotPts(r, half, n) {
  return [...arcPts(half, 0, r, -90, 90, n), ...arcPts(-half, 0, r, 90, 270, n)];
}

/** 楕円（半軸 a, b）の点列。反時計回り */
function ellipsePts(a, b, n) {
  return Array.from({ length: n }, (_, k) => [a * Math.cos((2 * Math.PI * k) / n), b * Math.sin((2 * Math.PI * k) / n)]);
}

/** 40 × 30 の板（厚さ thick）に、原点まわりの穴 hole を開けたもの */
function makePlate(hole, thick) {
  return extrude([[-20, -15], [20, -15], [20, 15], [-20, 15]], hole, 0, thick);
}

/** 45° の円錐の帯（外側の面取りのような、外上向きの斜面）。半径 r0 から外へ h・高さ h。角度 0〜sweep 度の分だけの開いた面 */
function makeConeBand(r0, h, sweepDeg, nLon) {
  return revolve([[r0 + h, 0], [r0, h]], nLon, false).filter((tri) => {
    const cx = (tri[0][0] + tri[1][0] + tri[2][0]) / 3, cy = (tri[0][1] + tri[1][1] + tri[2][1]) / 3;
    return (((Math.atan2(cy, cx) * 180) / Math.PI + 360) % 360) < sweepDeg;
  });
}

// ----- 期待値との比較 -----------------------------------------------------

const nearVec = (t, a, b, eps, name) =>
  t.ok(a.every((v, i) => Math.abs(v - b[i]) <= eps), `${name}（実際 [${a.map((v) => v.toFixed(4))}] / 期待 [${b.map((v) => v.toFixed(4))}] / 許容 ${eps}）`);

/** 元の座標の点 pts を w で動かした外接の箱 { lo, hi } */
function boxOf(pts, w) {
  const q = pts.map(w);
  return {
    lo: [0, 1, 2].map((d) => Math.min(...q.map((p) => p[d]))),
    hi: [0, 1, 2].map((d) => Math.max(...q.map((p) => p[d]))),
  };
}

/** 種類によらない位置と面積の検査。e: { area, center, centerEps?, pts（面をつくる頂点）} */
function expectCommon(t, name, f, w, e) {
  t.near(f.area, e.area, e.area * 1e-3, `${name}の面積`);
  nearVec(t, f.center, w(e.center), e.centerEps ?? 2e-3, `${name}の center`);
  const b = boxOf(e.pts, w);
  nearVec(t, f.min, b.lo, 2e-3, `${name}の min`);
  nearVec(t, f.max, b.hi, 2e-3, `${name}の max`);
}

function expectPlane(t, name, r, w, wn, e) {
  const f = r.fit;
  t.ok(f.kind === 'plane', f.kind === 'plane' ? `${name}は plane` : `${name}は plane（実際 ${f.kind}・${r.tris.length} 枚・面積 ${f.area.toFixed(1)}）`);
  if (f.kind !== 'plane') return;
  expectCommon(t, name, f, w, e);
  t.ok(dot(f.normal, wn(e.normal)) > 0.9999, `${name}の法線`);
}

/** e: { d, length, hole, arc, axis, center, pts, area, dEps? } */
function expectCyl(t, name, r, w, wn, e) {
  const f = r.fit;
  t.ok(f.kind === 'cylinder', f.kind === 'cylinder' ? `${name}は cylinder` : `${name}は cylinder（実際 ${f.kind}・${r.tris.length} 枚・面積 ${f.area.toFixed(1)}）`);
  if (f.kind !== 'cylinder') return;
  t.near(f.diameter, e.d, e.dEps ?? 0.005, `${name}の直径`);
  t.near(f.length, e.length, 1e-3, `${name}の長さ`);
  t.ok(f.hole === e.hole, `${name}は hole: ${e.hole}`);
  t.near(f.arc, e.arc, 0.5, `${name}の arc（軸まわりに覆う角度）`);
  t.ok(absDot(f.axis, wn(e.axis)) > 0.99999, `${name}の軸`);
  expectCommon(t, name, f, w, e);
}

/** 円筒と言ってはいけない面（円錐・楕円・ごく狭い弧など）。surface であること */
function expectSurface(t, name, r) {
  const f = r.fit;
  const extra = f.kind === 'cylinder' ? `・Ø${f.diameter.toFixed(3)} 軸 [${f.axis.map((v) => v.toFixed(2))}]` : '';
  t.ok(f.kind === 'surface', f.kind === 'surface' ? `${name}は surface` : `${name}は surface（実際 ${f.kind}${extra}・${r.tris.length} 枚）`);
}

/** 本物の円筒かもしれない面。円筒と言うなら真の直径に近いこと（嘘の直径を返さない）。平面や surface は許す */
function expectNoFalseDiameter(t, name, r, trueD) {
  const f = r.fit;
  const good = f.kind !== 'cylinder' || Math.abs(f.diameter - trueD) <= 0.01 * trueD;
  t.ok(good, good ? `${name}は嘘の直径を返さない（${f.kind}）` : `${name}は嘘の直径を返さない（実際 cylinder Ø${f.diameter.toFixed(3)} / 真は Ø${trueD}）`);
}

/**
 * 実物のケースにある形（外周をフィレットで囲んだ平面・板厚より弦の長い小さな穴・長穴・皿穴・USB の口・円錐の面取り）の検査。
 * run(三角形の並び, 三角形の番号, オプション) が pickFace の結果を返す。w は元の座標 → メッシュの座標、wn は方向の変換
 */
function facepickShapes(t, tag, run, w, wn) {
  const pick = (tris, pred) => run(tris, findTri(tris, pred));
  const ring = (n, r, z) => circlePts(0, 0, r, n, 0).map((p) => [p[0], p[1], z]); // revolve の頂点と同じ並び
  const wallPts = (pts2, z0, z1) => pts2.flatMap((p) => [[p[0], p[1], z0], [p[0], p[1], z1]]);
  const Zv = [0, 0, 1];

  // --- 周りをフィレットで囲まれた平面（外装の天面・底面・側面）は plane。フィレットへ漏れず、全体が 1 つの surface にもならない
  for (const nArc of [6, 24]) {
    const nLon = 64;
    // 回転体のパック Ø42・高さ 10・上の外周 R1.5・下の外周 R0.5
    const puck = revolve([[0, 0], ...arcPts(20.5, 0.5, 0.5, -90, 0, nArc), ...arcPts(19.5, 8.5, 1.5, 0, 90, nArc), [0, 10]], nLon);
    const pt = `[${tag}] パック Ø42（フィレット ${nArc} 分割）`;
    // 平面の三角形だけを選ぶ（法線が +Z からほぼ 0° ＝ 0.99999。細かいフィレットの最初の帯は 0.99 を超えるので 0.99 では帯をクリックしてしまう）
    expectPlane(t, `${pt}の天面`, pick(puck, (c, n) => n[2] > 0.99999 && c[2] > 9.99 && Math.hypot(c[0], c[1]) > 5), w, wn, {
      area: polyArea(nLon, 19.5), center: [0, 0, 10], pts: ring(nLon, 19.5, 10), normal: Zv,
    });
    expectPlane(t, `${pt}の底面`, pick(puck, (c, n) => n[2] < -0.99999 && c[2] < 0.01 && Math.hypot(c[0], c[1]) > 5), w, wn, {
      area: polyArea(nLon, 20.5), center: [0, 0, 0], pts: ring(nLon, 20.5, 0), normal: [0, 0, -1],
    });

    // 幅 20 × 奥行 60 のレール。上面の長辺 2 本が R1.5（短辺は鋭い）
    const rail = prismY([[-10, 0], [10, 0], ...arcPts(8.5, 8.5, 1.5, 0, 90, nArc), ...arcPts(-8.5, 8.5, 1.5, 90, 180, nArc)], 0, 60);
    const rt = `[${tag}] レール（フィレット ${nArc} 分割）`;
    expectPlane(t, `${rt}の上面`, pick(rail, (c, n) => n[2] > 0.99999 && c[2] > 9.99), w, wn, {
      area: 17 * 60, center: [0, 30, 10], pts: [[-8.5, 0, 10], [8.5, 0, 10], [8.5, 60, 10], [-8.5, 60, 10]], normal: Zv,
    });
    expectPlane(t, `${rt}の側面`, pick(rail, (c, n) => n[0] > 0.99999 && c[0] > 9.99), w, wn, {
      area: 8.5 * 60, center: [10, 30, 4.25], pts: [[10, 0, 0], [10, 60, 0], [10, 0, 8.5], [10, 60, 8.5]], normal: [1, 0, 0],
    });
  }

  // --- 軸の長さが 1 ファセットの弦より短い円筒（薄い板の穴・薄い円板の外周・浅い止まり穴）は cylinder。1 ファセットだけの plane にしない
  const plate = (r, n, thick) => revolve([[r, 0], [40, 0], [40, thick], [r, thick]], n); // 貫通穴の板
  const blind = (r, n, depth) => revolve([[0, 0], [15, 0], [15, 3], [r, 3], [r, 3 - depth], [0, 3 - depth]], n); // 厚さ 3 の板の止まり穴（上から）
  {
    const nm = `[${tag}] 板厚 2 の Ø30 の穴（32 分割）`;
    expectCyl(t, `${nm}の壁`, pick(plate(15, 32, 2), (c) => Math.hypot(c[0], c[1]) < 15.5 && c[2] > 0.1 && c[2] < 1.9), w, wn, {
      d: 30, length: 2, hole: true, arc: 360, axis: Zv, center: [0, 0, 1],
      pts: [...ring(32, 15, 0), ...ring(32, 15, 2)], area: 32 * 2 * 15 * Math.sin(Math.PI / 32) * 2,
    });
  }
  {
    const nm = `[${tag}] 厚さ 1.6 の Ø42 の円板の外周（48 分割）`;
    expectCyl(t, `${nm}`, pick(revolve([[0, 0], [21, 0], [21, 1.6], [0, 1.6]], 48), (c) => Math.hypot(c[0], c[1]) > 20 && c[2] > 0.1 && c[2] < 1.5), w, wn, {
      d: 42, length: 1.6, hole: false, arc: 360, axis: Zv, center: [0, 0, 0.8],
      pts: [...ring(48, 21, 0), ...ring(48, 21, 1.6)], area: 48 * 2 * 21 * Math.sin(Math.PI / 48) * 1.6,
    });
  }
  for (const [d, n, depth] of [[3.4, 32, 0.3], [4, 16, 0.7]]) {
    const r = d / 2;
    const z0 = 3 - depth;
    const mesh = blind(r, n, depth);
    const nm = `[${tag}] Ø${d} 深さ ${depth} の止まり穴（${n} 分割）`;
    expectCyl(t, `${nm}の壁`, pick(mesh, (c) => Math.hypot(c[0], c[1]) < r + 0.1 && c[2] > z0 + 0.05 && c[2] < 3 - 0.01), w, wn, {
      d, length: depth, hole: true, arc: 360, axis: Zv, center: [0, 0, z0 + depth / 2],
      pts: [...ring(n, r, z0), ...ring(n, r, 3)], area: n * 2 * r * Math.sin(Math.PI / n) * depth,
    });
    expectPlane(t, `${nm}の底`, pick(mesh, (c, nn) => nn[2] > 0.99 && Math.abs(c[2] - z0) < 1e-9), w, wn, {
      area: polyArea(n, r), center: [0, 0, z0], pts: ring(n, r, z0), normal: Zv,
    });
  }

  // --- 皿穴: 穴の壁は円筒（円錐へ漏れない）、皿の円錐は円筒と言わない
  {
    const csk = revolve([[1.5, 0], [30, 0], [30, 4], [3.3, 4], [1.5, 2.2]], 48);
    const nm = `[${tag}] 皿穴（Ø3・皿 Ø6.6・45°）`;
    expectCyl(t, `${nm}の穴の壁`, pick(csk, (c) => Math.hypot(c[0], c[1]) < 1.6 && c[2] > 0.1 && c[2] < 2.1), w, wn, {
      d: 3, length: 2.2, hole: true, arc: 360, axis: Zv, center: [0, 0, 1.1],
      pts: [...ring(48, 1.5, 0), ...ring(48, 1.5, 2.2)], area: 48 * 2 * 1.5 * Math.sin(Math.PI / 48) * 2.2,
    });
    expectSurface(t, `${nm}の円錐`, pick(csk, (c, n) => n[2] > 0.5 && Math.hypot(c[0], c[1]) < 3.4 && c[2] > 2.3 && c[2] < 3.9));
  }

  // --- 長穴（幅 6・中心間 14・厚さ 2）: 平らな壁は plane、半円は直径 6 の cylinder（180°）
  {
    const slot = makePlate(slotPts(3, 7, 16), 2);
    const nm = `[${tag}] 長穴`;
    expectPlane(t, `${nm}の平らな壁`, pick(slot, (c, n) => n[1] < -0.99 && Math.abs(c[1] - 3) < 1e-9 && Math.abs(c[0]) < 6.5 && c[2] > 0.1 && c[2] < 1.9), w, wn, {
      area: 14 * 2, center: [0, 3, 1], pts: [[-7, 3, 0], [7, 3, 0], [-7, 3, 2], [7, 3, 2]], normal: [0, -1, 0],
    });
    expectCyl(t, `${nm}の半円`, pick(slot, (c) => c[0] > 7.2 && c[0] < 11 && c[2] > 0.1 && c[2] < 1.9), w, wn, {
      d: 6, length: 2, hole: true, arc: 180, axis: Zv, center: [7, 0, 1],
      pts: wallPts(arcPts(7, 0, 3, -90, 90, 16), 0, 2), area: 16 * 2 * 3 * Math.sin(Math.PI / 32) * 2,
    });
  }

  // --- 入隅の R（角丸の穴の角）は 90° の cylinder。続く長い平らな壁は plane
  {
    const pocket = makePlate(roundRectPts(20, 14, 3, 6), 4);
    const nm = `[${tag}] 角 R3 の穴（20 × 14）`;
    expectCyl(t, `${nm}の角`, pick(pocket, (c) => c[0] > 7.1 && c[1] > 4.1 && Math.hypot(c[0] - 7, c[1] - 4) < 3.2 && c[2] > 0.1 && c[2] < 3.9), w, wn, {
      d: 6, length: 4, hole: true, arc: 90, axis: Zv, center: [7, 4, 2],
      pts: wallPts(arcPts(7, 4, 3, 0, 90, 6), 0, 4), area: 6 * 2 * 3 * Math.sin(Math.PI / 24) * 4,
    });
    expectPlane(t, `${nm}の長い壁`, pick(pocket, (c, n) => n[1] < -0.99 && Math.abs(c[1] - 7) < 1e-9 && Math.abs(c[0]) < 6 && c[2] > 0.1 && c[2] < 3.9), w, wn, {
      area: 14 * 4, center: [0, 7, 2], pts: [[-7, 7, 0], [7, 7, 0], [-7, 7, 4], [7, 7, 4]], normal: [0, -1, 0],
    });
  }

  // --- 円筒と言ってはいけない形
  {
    // USB の口 9 × 3.5・角 R1.5・壁 2.5 の角: 直線の壁が 0.5 しかなく、円弧は 90° のまま。円筒と言うなら真の Ø3.0 に近いこと
    const usb = makePlate(roundRectPts(9, 3.5, 1.5, 4), 2.5);
    expectNoFalseDiameter(t, `[${tag}] USB の口の角の R`, pick(usb, (c) => c[0] > 3.05 && c[1] > 0.3 && Math.hypot(c[0] - 3, c[1] - 0.25) < 1.6 && c[2] > 0.1 && c[2] < 2.4), 3.0);
    // 楕円の穴（5 × 3）の壁
    const ell = makePlate(ellipsePts(5, 3, 32), 2);
    expectSurface(t, `[${tag}] 楕円の穴（5 × 3）の壁`, pick(ell, (c) => Math.hypot(c[0] / 5, c[1] / 3) < 1.05 && c[2] > 0.1 && c[2] < 1.9));
    // 浅い弧（R20・12°・3° 刻みの 4 ファセット）: 両側の平面につながり、法線の広がりが小さくて軸が定まらない。円筒と言わない
    const R20 = 20, x12 = R20 * Math.sin(Math.PI / 15), z12 = 5 - R20 + R20 * Math.cos(Math.PI / 15);
    const shallow = prismY([
      [-30, -10], [30, -10], [30, z12 - (30 - x12) * Math.tan(Math.PI / 15)],
      ...Array.from({ length: 5 }, (_, k) => {
        const f = (Math.PI / 15) * (1 - k / 4);
        return [R20 * Math.sin(f), 5 - R20 + R20 * Math.cos(f)];
      }),
      [-30, 5],
    ], 0, 20);
    expectSurface(t, `[${tag}] 浅い弧（R20・12°）`, pick(shallow, (c, n) => c[0] > 0.5 && c[0] < 4 && c[2] > 4 && n[2] < 0.9999 && n[2] > 0.97));
    // 細かく割った曲面の帯（R60・20°・0.25° 刻みの 80 ファセット）。平面パッチ（先頭から 1° 以内）が何枚も入っても、法線がそろっていないので平面と言わない
    {
      const Rf = 60, half = (10 * Math.PI) / 180;
      const zAt = (f) => Rf * Math.cos(f) - Rf * Math.cos(half) + 5;
      const arc = Array.from({ length: 81 }, (_, k) => {
        const f = half * (1 - (2 * k) / 80);
        return [Rf * Math.sin(f), zAt(f)];
      });
      const fine = prismY([[-Rf * Math.sin(half), -5], [Rf * Math.sin(half), -5], ...arc], 0, 20);
      expectCyl(t, `[${tag}] 細かく割った曲面の帯（R60・20°）`, pick(fine, (c, n) => Math.abs(c[0]) < 0.3 && c[2] > 4 && n[2] > 0.99), w, wn, {
        d: 120, length: 20, hole: false, arc: 20, axis: [0, 1, 0], center: [0, 10, 5 - Rf * Math.cos(half)],
        pts: arc.flatMap((p) => [[p[0], 0, p[1]], [p[0], 20, p[1]]]), area: 80 * 2 * Rf * Math.sin(Math.PI / 1440) * 20, dEps: 0.02,
      });
    }
    // 半径 25・幅 0.4 の 45° の円錐の面取りの、40° だけの弧（リップの面取り）
    const cone = makeConeBand(25, 0.4, 40, 90);
    expectSurface(t, `[${tag}] 狭い円錐の弧（Ø50・幅 0.4・40°）`, pick(cone, (c) => {
      const a = (((Math.atan2(c[1], c[0]) * 180) / Math.PI) + 360) % 360;
      return a > 18 && a < 22;
    }));
  }
}

// ===== facepick ========================================================

async function checkFacepick(t) {
  const { buildAdjacency, pickFace, fitFace } = await bundleImport('src/webview/facepick.ts');
  const R = rotMatrix([1, 2, 3], 0.7);
  const Z = [0, 0, 1];
  const OFF = [200, 150, 100]; // 原点から離した位置（座標が大きくても同じ答え［直径・中心］になること）
  const variants = [
    ['回転なし', IDENT, [0, 0, 0]],
    ['回転', R, [0, 0, 0]],
    ['平行移動', IDENT, OFF],
    ['回転＋平行移動', R, OFF],
  ];

  for (const indexed of [false, true]) {
    for (const [vname, M, off] of variants) {
      const tag = `${indexed ? 'index あり' : 'index なし'}・${vname}`;
      const zAxis = mulV(M, Z);
      const w = (p) => mulV(M, p).map((v, i) => v + off[i]); // 元の座標 → メッシュの座標
      const wn = (v) => mulV(M, v); // 方向だけ（平行移動は効かない）
      const run = (tris, tri, opts) => {
        const mesh = toMesh(tris, indexed, M, off);
        return pickFace(mesh, buildAdjacency(mesh), tri, opts);
      };

      // 1・2・6: 穴あきの箱（穴 48 分割と 16 分割）
      for (const holeN of [48, 16]) {
        const tris = makeBox(holeN, false);
        const hole = circlePts(0, 0, 3, holeN);
        const top = run(tris, findTri(tris, (c, n) => Math.abs(c[2] - 10) < 1e-9 && n[2] > 0.99 && c[0] > 5));
        t.ok(top.fit.kind === 'plane', `[${tag}] 箱の天面（穴 ${holeN} 分割）は plane`);
        t.ok(top.truncated === false, `[${tag}] 天面は打ち切られていない（truncated: false）`);
        if (top.fit.kind === 'plane') {
          t.ok(dot(top.fit.normal, zAxis) > 0.99999, `[${tag}] 天面の法線が +Z（外向き）`);
        }
        expectPlane(t, `[${tag}] 箱の天面（穴 ${holeN} 分割）`, top, w, wn, {
          area: 1200 - polyArea(holeN, 3),
          center: [0, 0, 10],
          pts: [[-20, -15, 10], [20, -15, 10], [20, 15, 10], [-20, 15, 10]],
          normal: Z,
        });
        const wall = run(tris, findTri(tris, (c) => c[2] > 0.1 && c[2] < 9.9 && Math.hypot(c[0], c[1]) < 3.05));
        t.ok(wall.fit.kind === 'cylinder', `[${tag}] 穴の壁（${holeN} 分割）は cylinder`);
        if (wall.fit.kind === 'cylinder') {
          const f = wall.fit;
          t.ok(f.hole, `[${tag}] 穴（${holeN} 分割）は hole: true`);
          t.ok(absDot(f.axis, zAxis) > 0.9999, `[${tag}] 穴（${holeN} 分割）の軸が ±Z`);
          t.near(f.diameter, 6, 0.06, `[${tag}] 穴（${holeN} 分割）の直径`);
          t.near(f.length, 10, 0.1, `[${tag}] 穴（${holeN} 分割）の長さ`);
          t.near(wall.tris.length, holeN * 2, 0, `[${tag}] 穴（${holeN} 分割）の壁を全周拾う`);
        }
        expectCyl(t, `[${tag}] 穴の壁（${holeN} 分割）`, wall, w, wn, {
          d: 6,
          length: 10,
          hole: true,
          arc: 360,
          axis: Z,
          center: [0, 0, 5],
          pts: hole.flatMap((p) => [[p[0], p[1], 0], [p[0], p[1], 10]]),
          area: holeN * 2 * 3 * Math.sin(Math.PI / holeN) * 10,
        });
      }

      // 3: ボス Ø8
      const boss = makeBoss(32);
      const b = run(boss, findTri(boss, (c) => c[2] > 0.1 && c[2] < 5.9 && Math.hypot(c[0], c[1]) > 3.5));
      t.ok(b.fit.kind === 'cylinder' && !b.fit.hole, `[${tag}] ボスの側面は cylinder・hole: false`);
      if (b.fit.kind === 'cylinder') t.near(b.fit.diameter, 8, 0.08, `[${tag}] ボスの直径`);
      expectCyl(t, `[${tag}] ボスの側面`, b, w, wn, {
        d: 8,
        length: 6,
        hole: false,
        arc: 360,
        axis: Z,
        center: [0, 0, 3],
        pts: circlePts(0, 0, 4, 32).flatMap((p) => [[p[0], p[1], 0], [p[0], p[1], 6]]),
        area: 32 * 2 * 4 * Math.sin(Math.PI / 32) * 6,
      });

      // 4: 角のフィレット R2
      const fb = makeBox(48, true);
      const side = run(fb, findTri(fb, (c, n) => Math.abs(c[0] - 20) < 1e-9 && n[0] > 0.99 && Math.abs(c[2] - 5) < 4));
      t.ok(side.fit.kind === 'plane', `[${tag}] フィレットの隣の側面は plane のまま`);
      if (side.fit.kind === 'plane') t.near(side.fit.area, 280, 2.8, `[${tag}] 隣の側面の面積がフィレットぶん増えない`);
      expectPlane(t, `[${tag}] フィレットの隣の側面`, side, w, wn, {
        area: 280,
        center: [20, -1, 5],
        pts: [[20, -15, 0], [20, 13, 0], [20, -15, 10], [20, 13, 10]],
        normal: [1, 0, 0],
      });
      const ftop = run(fb, findTri(fb, (c, n) => Math.abs(c[2] - 10) < 1e-9 && n[2] > 0.99 && c[0] > 5));
      t.ok(ftop.fit.kind === 'plane', `[${tag}] フィレット付きの箱の天面は plane`);
      // 角の R2 を 8 分割した扇形の多角形の面積 16·sin(π/16) が、2 × 2 の角から削れる
      const cut = 4 - 16 * Math.sin(Math.PI / 16);
      expectPlane(t, `[${tag}] フィレット付きの箱の天面（角が削れたぶん）`, ftop, w, wn, {
        area: 1200 - cut - polyArea(48, 3),
        center: [0, 0, 10],
        centerEps: 0.03, // 角が削れて重心が (+0.014, +0.010) ずれる
        pts: [[-20, -15, 10], [20, -15, 10], ...arcPts(18, 13, 2, 0, 90, 8).map((p) => [p[0], p[1], 10]), [-20, 15, 10]],
        normal: Z,
      });
      const fil = run(fb, findTri(fb, (c) => c[2] > 0.1 && c[2] < 9.9 && c[0] > 18.3 && c[1] > 13.3));
      t.ok(fil.fit.kind === 'cylinder', `[${tag}] フィレットは cylinder`);
      if (fil.fit.kind === 'cylinder') {
        t.near(fil.fit.diameter, 4, 0.04, `[${tag}] フィレットの直径`);
        t.ok(!fil.fit.hole, `[${tag}] フィレットは hole: false`);
        t.near(fil.fit.length, 10, 0.1, `[${tag}] フィレットの長さ`);
      }
      // 凸のフィレット（1/4 の円弧）: 軸まわりに 90° しか覆わない（全周ではない）
      expectCyl(t, `[${tag}] 縦の角のフィレット`, fil, w, wn, {
        d: 4,
        length: 10,
        hole: false,
        arc: 90,
        axis: Z,
        center: [18, 13, 5],
        pts: arcPts(18, 13, 2, 0, 90, 8).flatMap((p) => [[p[0], p[1], 0], [p[0], p[1], 10]]),
        area: 8 * 4 * Math.sin(Math.PI / 32) * 10,
      });

      // 5: 球（赤道あたりの三角形をクリック）
      const sph = makeSphere(5, 16, 32);
      const sp = run(sph, findTri(sph, (c) => Math.abs(c[2]) < 0.5));
      t.ok(sp.fit.kind === 'surface', `[${tag}] 球は surface`);
      t.ok(sp.truncated === false, `[${tag}] 球は打ち切られていない`);

      // 9: 打ち切り（上限を小さくする）。上限に当たったら truncated: true
      const capBox = makeBox(16, false);
      const capTop = run(capBox, findTri(capBox, (c, n) => Math.abs(c[2] - 10) < 1e-9 && n[2] > 0.99 && c[0] > 5), { maxTris: 3 });
      t.ok(capTop.truncated === true && capTop.tris.length <= 3, `[${tag}] 平面が上限に当たったら truncated: true（${capTop.tris.length} 枚）`);
      const capSph = run(sph, findTri(sph, (c) => Math.abs(c[2]) < 0.5), { maxTris: 50 });
      t.ok(capSph.truncated === true && capSph.tris.length <= 50, `[${tag}] 曲面が上限に当たったら truncated: true・上限を超えない（${capSph.tris.length} 枚）`);

      facepickShapes(t, tag, run, w, wn);
    }
  }

  // 三角形の数の上限（先頭で分かる文のエラーで止める。中身には触らないので index の長さだけ偽装する）
  {
    let msg = '';
    try {
      buildAdjacency({ positions: new Float32Array(9), index: { length: 3 * 10_000_001 } });
    } catch (e) {
      msg = String(e);
    }
    t.ok(/三角形/.test(msg) && !/RangeError/.test(msg), `1000 万枚を超える三角形は分かる文のエラーで止める（${msg}）`);
  }

  // 7: 退化三角形・3 枚共有の辺があっても落ちない
  {
    const tris = makeBox(16, false);
    const top = findTri(tris, (c, n) => Math.abs(c[2] - 10) < 1e-9 && n[2] > 0.99 && c[0] > 5);
    const q = tris[top];
    const extra = [
      [q[0], q[0], q[0]], // 3 点が同じ
      [q[0], q[1], [(q[0][0] + q[1][0]) / 2, (q[0][1] + q[1][1]) / 2, 10]], // 一直線
      [q[0], q[1], [q[0][0], q[0][1], 14]], // 3 枚目の共有（ひれ）
      [[0, 0, 0], [0, 0, 0], [1, 1, 1]],
    ];
    for (const indexed of [false, true]) {
      let ok = true;
      let kind = '';
      try {
        const mesh = toMesh([...tris, ...extra], indexed);
        const adj = buildAdjacency(mesh);
        kind = pickFace(mesh, adj, top).fit.kind;
        for (let i = tris.length; i < tris.length + extra.length; i++) pickFace(mesh, adj, i); // 退化をクリックしても落ちない
        fitFace(mesh, []);
      } catch (e) {
        ok = false;
        console.log(String(e));
      }
      t.ok(ok && kind === 'plane', `退化・3 枚共有を混ぜても落ちず、天面は plane（${indexed ? 'index あり' : 'index なし'}）`);
    }
  }

  // 8: 約 20 万三角形で buildAdjacency の時間
  {
    const tris = makeSphere(50, 316, 316);
    const mesh = toMesh(tris, false);
    const t0 = performance.now();
    const adj = buildAdjacency(mesh);
    const ms = performance.now() - t0;
    const t1 = performance.now();
    const p = pickFace(mesh, adj, 1000);
    const ms2 = performance.now() - t1;
    console.log(`    ${tris.length} 三角形: buildAdjacency ${ms.toFixed(0)} ms / pickFace ${ms2.toFixed(0)} ms（${p.fit.kind}, ${p.tris.length} 枚）`);
    t.ok(ms < 5000, `20 万三角形の buildAdjacency が 5 秒以内（${ms.toFixed(0)} ms）`);
  }

  // 9: 浅い角度（10°・20°）で隣り合う平面どうしは plane（円筒・surface にならない）。2 枚の平面は軸に垂直に投影すると 3 点で、円が誤差 0 で当てはまる
  {
    const sh = (deg) => Math.tan((deg * Math.PI) / 180);
    // 断面（XZ・反時計回り）: 幅 wa の水平面（Z=10）＋幅 wb の斜面（deg°）。Y 方向に 50 押し出す
    const shallow = (wa, wb, deg) => prismY([[0, 0], [wa + wb, 0], [wa + wb, 10 - wb * sh(deg)], [wa, 10], [0, 10]], 0, 50);
    for (const [name, wa, wb, deg] of [
      ['幅 30 の水平面＋幅 30 の 10° の斜面', 30, 30, 10],
      ['幅 40 の水平面＋幅 10 の 20° の斜面', 40, 10, 20],
      ['幅 3 の水平の帯＋幅 40 の 10° の斜面', 3, 40, 10],
    ]) {
      const tris = shallow(wa, wb, deg);
      const mesh = toMesh(tris, false);
      const r = pickFace(mesh, buildAdjacency(mesh), findTri(tris, (c, n) => c[2] > 9.999 && c[0] < wa - 0.5 && c[1] > 1 && c[1] < 49 && n[2] > 0.99));
      t.ok(r.fit.kind === 'plane', `${name}の水平面は plane（${r.fit.kind}）`);
      t.ok(r.fit.kind !== 'plane' || (r.fit.normal[2] > 0.9999 && Math.abs(r.fit.area - wa * 50) < wa * 50 * 1e-3), `${name}の水平面は面積 ${wa * 50}・法線 +Z`);
    }
  }

  // 10: 打ち切った曲面（最初のパッチが上限に当たった）は plane と言わず surface。truncated: true は付いたまま
  {
    const sph = makeSphere(5, 16, 32);
    const mesh = toMesh(sph, false);
    const r = pickFace(mesh, buildAdjacency(mesh), findTri(sph, (c) => Math.abs(c[2]) < 0.5), { maxTris: 1 });
    t.ok(r.truncated === true && r.fit.kind === 'surface', `最初のパッチを打ち切ると surface（truncated: ${r.truncated}・${r.fit.kind}）`);
  }

  // 11: 作業用の配列を使い回しても、続けて拾った答えが変わらない・触った三角形が -1 に戻る
  {
    const tris = makeBox(16, false);
    const mesh = toMesh(tris, false);
    const adj = buildAdjacency(mesh);
    const wallTri = findTri(tris, (c) => c[2] > 0.1 && c[2] < 9.9 && Math.hypot(c[0], c[1]) < 3.05);
    const topTri = findTri(tris, (c, n) => Math.abs(c[2] - 10) < 1e-9 && n[2] > 0.99 && c[0] > 5);
    const a1 = pickFace(mesh, adj, wallTri), b1 = pickFace(mesh, adj, topTri), a2 = pickFace(mesh, adj, wallTri), b2 = pickFace(mesh, adj, topTri);
    t.ok(JSON.stringify([a1.fit, b1.fit]) === JSON.stringify([a2.fit, b2.fit]) && a1.tris.length === a2.tris.length && b1.tris.length === b2.tris.length, '同じ Adjacency で続けて拾っても答えが同じ');
    t.ok(!adj.work || adj.work.every((v) => v === -1), '拾い終わったあと作業用の配列は全部 -1');
  }

  // 12: 軸方向に細かく割った円筒の壁（周 64 × 軸 2000 ＝ 25.6 万三角形）で pickFace が 1 秒以内・直径は 20
  {
    const N = 64, M = 2000, Rr = 10, L = 100;
    const P = (i, j) => [Rr * Math.cos((2 * Math.PI * i) / N), Rr * Math.sin((2 * Math.PI * i) / N), (L * j) / M];
    const tris = [];
    for (let i = 0; i < N; i++) for (let j = 0; j < M; j++) {
      const a = P(i, j), b = P(i + 1, j), c = P(i + 1, j + 1), d = P(i, j + 1);
      tris.push([a, b, c], [a, c, d]);
    }
    const mesh = toMesh(tris, false);
    const adj = buildAdjacency(mesh);
    const t0 = performance.now();
    const r = pickFace(mesh, adj, 7);
    const ms = performance.now() - t0;
    t.ok(ms < 1000, `${tris.length} 三角形の円筒の壁で pickFace が 1 秒以内（${ms.toFixed(0)} ms）`);
    t.ok(r.fit.kind === 'cylinder' && Math.abs(r.fit.diameter - 20) < 0.05, `細かく割った円筒の壁は cylinder d=20（${r.fit.kind} ${r.fit.diameter?.toFixed(3)}）`);
  }
}

// ===== axes（CAD の軸 ⇔ モデルのローカル座標） ===========================

async function checkAxes(t) {
  const { toCad, fromCad, dirToCad, dirFromCad } = await bundleImport('src/webview/axes.ts');
  const eq = (a, b) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 1e-12);
  const origins = [[0, 0, 0], [10, -20, 30], [-1.5, 0.25, 7]];
  const samples = [[0, 0, 0], [1, 2, 3], [-4.5, 6, -7.25], [100, 0, -100]];

  // 既知の値: ローカル = origin + (x, z, -y)
  t.ok(eq(fromCad([1, 2, 3], 'file'), [1, 3, -2]), 'fromCad: CAD (1,2,3) → ローカル (1,3,-2)');
  t.ok(eq(toCad([1, 3, -2], 'file'), [1, 2, 3]), 'toCad: ローカル (1,3,-2) → CAD (1,2,3)');
  t.ok(eq(fromCad([1, 2, 3], 'gltf', [10, 20, 30]), [11, 23, 28]), 'fromCad: origin (10,20,30) を足す');
  t.ok(eq(toCad([11, 23, 28], 'gltf', [10, 20, 30]), [1, 2, 3]), 'toCad: origin を引く');
  t.ok(eq(fromCad([0, 0, 1], 'file'), [0, 1, 0]), 'CAD の +Z（上）はローカルの +Y（three の上）');

  // 互いに逆（どちらから往復しても元に戻る）
  for (const kind of ['file', 'gltf']) {
    let good = true;
    for (const o of origins) {
      for (const v of samples) {
        good &&= eq(toCad(fromCad(v, kind, o), kind, o), v) && eq(fromCad(toCad(v, kind, o), kind, o), v);
      }
    }
    t.ok(good, `[${kind}] toCad と fromCad は互いに逆（origin 3 通り × 点 4 つ）`);
  }
  t.ok(eq(toCad([1, 2, 3], 'file'), toCad([1, 2, 3], 'file', [0, 0, 0])), 'origin を省くと (0,0,0)');

  // 向き（dirToCad・dirFromCad）: origin を足さない・長さを保つ・往復が元に戻る
  t.ok(eq(dirToCad([0, 1, 0], 'file'), [0, 0, 1]), 'dirToCad: ローカルの +Y（three の上）は CAD の +Z');
  t.ok(eq(dirToCad([0, 0, 1], 'file'), [0, -1, 0]), 'dirToCad: ローカルの +Z は CAD の −Y');
  t.ok(eq(dirFromCad([0, 0, 1], 'gltf'), [0, 1, 0]) && eq(dirFromCad([0, 1, 0], 'gltf'), [0, 0, -1]), 'dirFromCad: CAD の +Z はローカルの +Y・CAD の +Y は −Z');
  for (const kind of ['file', 'gltf']) {
    let good = true;
    let keep = true;
    for (const v of samples) {
      good &&= eq(dirToCad(dirFromCad(v, kind), kind), v) && eq(dirFromCad(dirToCad(v, kind), kind), v);
      keep &&= Math.abs(Math.hypot(...dirToCad(v, kind)) - Math.hypot(...v)) < 1e-12;
    }
    t.ok(good, `[${kind}] dirToCad と dirFromCad は互いに逆`);
    t.ok(keep, `[${kind}] dirToCad は長さを保つ`);
  }
  t.ok(eq(dirToCad([1, 2, 3], 'file'), toCad([1, 2, 3], 'file')) && eq(dirFromCad([1, 2, 3], 'file'), fromCad([1, 2, 3], 'file')), '向きの変換は origin 0 の点の変換と同じ軸の入れ替え');
  t.ok(eq(dirToCad([0, 0, 0], 'file'), [0, 0, 0]), 'dirToCad: origin を足さない（零ベクトルは零のまま）');
}

// ===== note（formatNote と入力の検査） ====================================

async function checkNote(t) {
  const { formatNote, decimate, sanitizeMarks, sanitizeMemo, sanitizeParts, sanitizeCamera, sanitizeSection } = await bundleImport('src/pointNote.ts');
  const camera = { pos: [100.126, -200, 50], target: [0, 0, 0], up: [0, 0, 1] };
  const base = { file: 'jp_x/assembly/assembly.glb', image: 'view.png', kind: 'gltf', camera, parts: [], marks: [], memo: '' };
  const mk = (kind, extra) => ({ id: `${kind}-1`, label: `${kind}1`, color: 'red', ...extra, kind });
  const line = (note, label) => note.split('\n').find((l) => l.startsWith(`- ${label}`));

  // 先頭の部分（約束の形）
  const head = formatNote({ ...base, parts: [{ name: '上箱', visible: true }, { name: '底板', visible: false }, { name: '基板', visible: false }], section: { axis: 'z', at: 12.345 } });
  t.ok(head.startsWith('# 指示（JP STL Viewer）\nfile: jp_x/assembly/assembly.glb\nimage: view.png\n'), 'note の先頭が約束の形');
  t.ok(head.includes('axes: ファイルの CAD の軸・mm（glTF は Y 上を Z 上に戻した値）'), 'glTF の axes の説明');
  t.ok(head.includes('camera: pos=[100.13, -200, 50] target=[0, 0, 0] up=[0, 0, 1]'), 'camera の数値を小数 2 桁に丸める');
  t.ok(head.includes('\nhidden: 底板, 基板\n'), 'hidden は見えていない部品名だけ');
  t.ok(head.includes('\nsection: axis=z at=12.35'), 'section があれば 1 行（2 桁に丸める）');
  t.ok(formatNote({ ...base, section: { axis: 'x', at: 20, from: 5 } }).includes('\nsection: axis=x at=20 from=5（from〜at'), 'section: 両側から切ったら from と at');
  t.ok(formatNote({ ...base, section: { axis: 'x', at: null, from: 5 } }).includes('\nsection: axis=x from=5（from より−側'), 'section: −側だけ切ったら from だけ');
  t.ok(head.includes('## 印\n（なし）'), '印が無いときは（なし）');
  t.ok(!head.includes('## 全体への指示'), '全体への指示が空なら節を出さない');
  const plain = formatNote({ ...base, kind: 'file' });
  t.ok(!/\nhidden:/.test(plain) && !/\nsection:/.test(plain), 'hidden・section が無ければ行を出さない');
  t.ok(plain.includes('axes: ファイルの CAD の軸・mm\n'), 'file の axes に glTF の注記が付かない');

  // pen: 間引きと bbox
  const pts = Array.from({ length: 100 }, (_, i) => [i, i * 0.5, Math.sin(i / 10)]);
  const penNote = formatNote({ ...base, marks: [mk('pen', { points: pts, part: '上箱', memo: '丸く' })] });
  const penLine = line(penNote, 'pen1（赤）');
  t.ok(!!penLine, 'pen の行がある（ラベル・色）');
  const penPts = JSON.parse(/points=(\[\[.*\]\])/.exec(penLine)[1]);
  t.near(penPts.length, 24, 0, 'pen の points は 24 点に間引く');
  t.ok(penPts[0][0] === 0 && penPts[23][0] === 99, '間引いても始点と終点は残る');
  t.ok(penLine.includes('bbox=[0, 0, -1]〜[99, 49.5, 1]'), 'pen の bbox（全点から。2 桁に丸める）');
  t.ok(penLine.includes('part=上箱') && penLine.includes('# 丸く'), 'pen の part とメモ');
  t.ok(penLine.includes(' (全 100 点から 24 点)  # 丸く'), '間引いたことを括弧で注記する（メモの「  # 」と区別。points の後ろ・メモの前）');
  t.ok(penLine.split('#').length === 2, 'pen の行の # はメモだけ（間引きの注記は # で始めない）');
  const few = formatNote({ ...base, marks: [mk('pen', { points: [[0, 0, 0], [1.005, 2, 3]] })] });
  t.ok(line(few, 'pen1').includes('points=[[0, 0, 0], [1, 2, 3]]') || line(few, 'pen1').includes('points=[[0, 0, 0], [1.01, 2, 3]]'), '24 点以下は間引かない');
  t.ok(!line(few, 'pen1').includes('全 '), '間引かなければ注記しない');
  t.ok(decimate([1, 2, 3], 24).length === 3 && decimate(Array.from({ length: 25 }, (_, i) => i), 24).length === 24, 'decimate の境目（24 点・25 点）');

  // text・pin・arrow・face
  const marks = [
    mk('text', { text: 'ここを丸く', at: [1.234, 5, -0.001], part: '上箱' }),
    { id: 'pin-1', label: 'A', color: 'red', kind: 'pin', at: [1, 2, 3], normal: [0, 0, 1], part: '上箱', memo: '穴を広げる' },
    { id: 'pin-2', label: 'B', color: 'blue', kind: 'pin', at: [1, 2, 3] },
    mk('arrow', { from: [0, 0, 0], to: [3, 4, 0], memo: '5 mm 動かす' }),
    mk('face', { at: [1, 1, 10], fit: { kind: 'plane', center: [1, 1, 10], normal: [0, 0, 1], area: 1190.7167, min: [-20, -15, 10], max: [20, 15, 10] } }),
    { id: 'face-2', label: 'face2', color: 'green', kind: 'face', at: [0, 0, 5], normal: [0, 1, 0], fit: { kind: 'cylinder', center: [0, 0, 5], axis: [0, 0, 1], diameter: 6.004, length: 10, hole: true, arc: 360, area: 188.4, min: [-3, -3, 0], max: [3, 3, 10] } },
    { id: 'face-3', label: 'face3', color: 'green', kind: 'face', at: [0, 0, 5], fit: { kind: 'cylinder', center: [0, 0, 3], axis: [1, 0, 0], diameter: 8, length: 6, hole: false, arc: 359.6, area: 150, min: [-4, -4, 0], max: [4, 4, 6] } },
    { id: 'face-4', label: 'face4', color: 'red', kind: 'face', at: [0, 0, 0], fit: { kind: 'surface', center: [0, 0, 0], area: 314.2, min: [-5, -5, -5], max: [5, 5, 5] } },
    { id: 'face-5', label: 'face5', color: 'red', kind: 'face', at: [1, 2, 3], truncated: true, memo: '角の R', part: '上箱', fit: { kind: 'cylinder', center: [0, 0, 1], axis: [0, 0, 1], diameter: 4, length: 5, hole: true, arc: 90, area: 20, min: [0, 0, 0], max: [2, 2, 5] } },
    { id: 'face-6', label: 'face6', color: 'red', kind: 'face', at: [1, 2, 3], fit: { kind: 'cylinder', center: [0, 0, 1], axis: [0, 0, 1], diameter: 4, length: 5, hole: false, arc: 90, area: 20, min: [0, 0, 0], max: [2, 2, 5] } },
  ];
  const all = formatNote({ ...base, marks, memo: '全体として\n角を丸く' });
  t.ok(line(all, 'text1（赤）').includes('「ここを丸く」 at=[1.23, 5, 0] part=上箱'), 'text: 文字・座標（-0.001 は 0）・部品');
  t.ok(line(all, 'A（ピン）') === '- A（ピン）: point=[1, 2, 3] normal=[0, 0, 1] part=上箱  # 穴を広げる', 'pin: 点・法線・部品・メモ（約束の形）');
  t.ok(line(all, 'B（ピン）') === '- B（ピン）: point=[1, 2, 3]', 'pin: 法線・部品・メモが無ければ出さない');
  t.ok(line(all, 'arrow1（矢印）').includes('from=[0, 0, 0] to=[3, 4, 0] diff=[3, 4, 0] length=5') && line(all, 'arrow1').endsWith('# 5 mm 動かす'), 'arrow: 始点・終点・差・長さ・メモ');
  t.ok(line(all, 'face1（面）').includes('plane normal=[0, 0, 1] area=1190.72 center=[1, 1, 10]'), 'face(plane): 法線と面積');
  t.ok(line(all, 'face2（面）').includes('cylinder 穴 arc=360 axis=[0, 0, 1] diameter=6 length=10'), 'face(cylinder): 穴・arc=360・軸・直径・長さ');
  t.ok(line(all, 'face3（面）').includes('cylinder 軸 arc=359.6 axis=[1, 0, 0] diameter=8 length=6'), 'face(cylinder): 軸（hole: false・arc 359.5 以上は全周）');
  t.ok(line(all, 'face4（面）').includes('surface area=314.2'), 'face(surface)');
  t.ok(line(all, 'face5（面）').includes('cylinder R凹 arc=90 axis='), 'face(cylinder): arc が 359.5 未満で hole なら R凹');
  t.ok(line(all, 'face6（面）').includes('cylinder R凸 arc=90 axis='), 'face(cylinder): arc が 359.5 未満で hole: false なら R凸');
  t.ok(line(all, 'face2（面）').endsWith('at=[0, 0, 5] normal=[0, 1, 0]'), 'face: at= の後ろにクリックした三角形の法線');
  t.ok(!line(all, 'face3（面）').includes('normal=[') || !line(all, 'face3（面）').split('at=')[1].includes('normal='), 'face: 印に normal が無ければ at= の後ろに normal= を出さない');
  t.ok(/ area=20 truncated=true at=\[1, 2, 3\] part=上箱  # 角の R$/.test(line(all, 'face5（面）')), 'face: truncated=true は面の数値の後ろ・at= の前。そのあとに part・メモ');
  t.ok(!line(all, 'face2（面）').includes('truncated'), 'face: 打ち切っていなければ truncated を出さない');
  t.ok(line(all, 'face1（面）').split('bbox=')[1].startsWith('[-20, -15, 10]〜[20, 15, 10] at='), 'face(plane): 約束の並び（bbox の後ろに at=）');
  t.ok(all.endsWith('## 全体への指示\n全体として\n角を丸く\n'), '全体への指示は最後の節に複数行のまま出す');

  // 行が壊れない（改行・制御文字を潰す）
  const evil = formatNote({
    ...base,
    parts: [{ name: '悪い\n## 印\n- fake', visible: false }],
    marks: [mk('text', { text: '1 行目\r\n## 全体への指示\n- fake（赤）: x', at: [0, 0, 0], part: 'a\nb', memo: 'm\nn\u0000o' })],
  });
  t.ok(evil.split('\n').filter((l) => l.startsWith('## ')).length === 1, '文字に改行があっても節の見出しが増えない（## 印 だけ）');
  t.ok(!evil.split('\n').some((l) => l.startsWith('- fake')), '部品名・文字の改行で偽の印の行ができない');
  t.ok(line(evil, 'text1').includes('「1 行目 ## 全体への指示 - fake（赤）: x」') && line(evil, 'text1').includes('part=a b') && line(evil, 'text1').includes('# m n o'), '改行・制御文字は空白 1 つにして 1 行に収める');

  // 入力の検査（壊れた要素を捨てる）
  const good = { id: 'p1', label: 'pen1', color: 'red', kind: 'pen', points: [[0, 0, 0], [1, 1, 1]] };
  const dot = sanitizeMarks([{ ...good, points: [[1, 2, 3]] }]);
  t.ok(formatNote({ ...base, marks: dot }).includes('points=[[1, 2, 3]]'), 'ペン: 指示に点の座標を出す');
  const cleaned = sanitizeMarks([
    good,
    null,
    42,
    'x',
    { ...good, id: '' },
    { ...good, color: 'pink' },
    { ...good, points: [[0, 0]] },
    { ...good, points: [[0, 0, NaN]] },
    { ...good, points: 'abc' },
    { id: 't', label: 'text1', color: 'blue', kind: 'text', at: [1, 2, 3] },
    { id: 't', label: 'text1', color: 'blue', kind: 'text', at: [1, 2], text: 'x' },
    { id: 'a', label: 'arrow1', color: 'red', kind: 'arrow', from: [0, 0, 0] },
    { id: 'f', label: 'face1', color: 'red', kind: 'face', at: [0, 0, 0], fit: { kind: 'plane' } },
    { id: 'f', label: 'face1', color: 'red', kind: 'face', at: [0, 0, 0], fit: { kind: 'torus', center: [0, 0, 0], area: 1, min: [0, 0, 0], max: [1, 1, 1] } },
    { id: 'z', label: 'z', color: 'red', kind: 'laser', at: [0, 0, 0] },
    { id: 'tx', label: 'text2', color: 'green', kind: 'text', at: [1, 2, 3], text: 'a\nb', part: 5, memo: {} },
  ]);
  t.ok(cleaned.length === 2 && cleaned[0].id === 'p1' && cleaned[1].kind === 'text', '壊れた印（形・色・座標・種類・空の id）は捨て、正しい 2 つだけ残る');
  t.ok(cleaned[1].text === 'a b' && cleaned[1].part === undefined && cleaned[1].memo === undefined, '文字は 1 行に潰し、型の違う part・memo は落とす');
  t.ok(sanitizeMarks(undefined).length === 0 && sanitizeMarks({}).length === 0 && sanitizeMarks('x').length === 0, '配列でなければ空');
  const longPen = sanitizeMarks([{ ...good, points: Array.from({ length: 500 }, (_, i) => [i, 0, 0]) }]);
  t.ok(longPen[0].points.length === 200, 'ペンの点は 200 までで切る');
  t.ok(sanitizeMarks(Array.from({ length: 800 }, () => good)).length === 500, '印は 500 個までで切る');
  // 文字の上限は 1000（text・memo・part）、id・label は 64
  const wide = sanitizeMarks([{ id: 'x'.repeat(80), label: 'y'.repeat(80), color: 'red', kind: 'text', at: [0, 0, 0], text: 'あ'.repeat(1500), memo: 'm'.repeat(1500), part: 'p'.repeat(1500) }])[0];
  t.ok(wide.text.length === 1001 && wide.memo.length === 1001 && wide.part.length === 1001, 'text・memo・part は 1000 文字で切る（末尾に … を 1 文字足す）');
  t.ok(wide.id.length === 65 && wide.label.length === 65, 'id・label は 64 文字で切る（末尾に … を 1 文字足す）');
  t.ok(formatNote({ ...base, marks: [{ ...wide, text: 'a'.repeat(1000) }] }).includes(`「${'a'.repeat(1000)}」`), 'note の文字は 1000 文字まで切らずに出す');
  // face の normal・truncated・arc を通す
  const cylFit = { kind: 'cylinder', center: [0, 0, 0], axis: [0, 0, 1], diameter: 2, length: 3, hole: true, arc: 90, area: 4, min: [0, 0, 0], max: [1, 1, 3] };
  const fm = sanitizeMarks([
    { id: 'f1', label: 'face1', color: 'red', kind: 'face', at: [0, 0, 0], normal: [0, 0, 1], truncated: true, fit: cylFit },
    { id: 'f2', label: 'face2', color: 'red', kind: 'face', at: [0, 0, 0], normal: [0, 0], truncated: 'yes', fit: cylFit },
    { id: 'f3', label: 'face3', color: 'red', kind: 'face', at: [0, 0, 0], fit: { ...cylFit, arc: undefined } },
  ]);
  t.ok(fm.length === 2 && fm[0].normal.join() === '0,0,1' && fm[0].truncated === true && fm[0].fit.arc === 90, 'sanitizeMarks: face の normal・truncated・fit.arc を通す');
  t.ok(fm[1].normal === undefined && fm[1].truncated === undefined, 'sanitizeMarks: 壊れた normal・truncated は落とす');
  t.ok(!fm.some((m) => m.id === 'f3'), 'sanitizeMarks: arc の無い cylinder の fit は捨てる');
  t.ok(sanitizeMemo(42) === '' && sanitizeMemo('a\r\nb\u0001') === 'a\nb', '全体への指示: 文字列以外は空・改行を正規化して制御文字を消す');
  t.ok(sanitizeParts([{ name: 'a', visible: true }, { name: 1, visible: true }, { name: 'b' }, null]).length === 1, '部品の表示状態: 壊れた要素を捨てる');
  t.ok(sanitizeCamera({ pos: [1, 2, 3], target: [0, 0, 0], up: [0, 0, 1] })?.pos[0] === 1 && sanitizeCamera({ pos: [1, 2], target: [0, 0, 0], up: [0, 0, 1] }) === undefined && sanitizeCamera(null) === undefined, '視点: 壊れていたら undefined');
  t.ok(sanitizeSection({ axis: 'y', at: 3 })?.axis === 'y' && sanitizeSection({ axis: 'w', at: 3 }) === null && sanitizeSection(undefined) === null && sanitizeSection({ axis: 'x', at: NaN }) === null, '断面: 壊れていたら null');
  t.ok(sanitizeSection({ axis: 'y', at: null, from: 3 })?.from === 3 && sanitizeSection({ axis: 'y', at: 9, from: 3 })?.at === 9 && sanitizeSection({ axis: 'y', at: null, from: null }) === null && sanitizeSection({ axis: 'y', at: 9, from: 'a' }) === null, '断面: from（下側）も受け、どちらも無ければ null');
}

// ===== pointing.ts の純関数（vscode は空に差し替えて束ねる） =================

async function checkPointing(t) {
  const {
    isValidId, resolveInside, isInside, validateCommand, validateOp, inboxNameId, realInside, guessId, isSafeRef, readPreviousVersion, resolvePointingDir,
    isGltfPath, isInsideFolder, stampDirName, createStampDir, writeFileAtomic, limitClaudeMarks, restoreClaudeMarks, isLfsPointer,
  } = await bundleImport('src/pointing.ts', { stubVscode: true });
  const ws = join(tmpdir(), 'ws-root');

  t.ok(isValidId('a1_B-2') && isValidId('a'.repeat(64)), 'isValidId: 英数字・_・- の 1〜64 文字');
  t.ok(!isValidId('') && !isValidId('a'.repeat(65)) && !isValidId('a/b') && !isValidId('..') && !isValidId('a.json') && !isValidId(5) && !isValidId(undefined), 'isValidId: 空・長すぎ・区切り・ドット・型違いを拒む');

  t.ok(resolveInside(ws, 'a/b.stl') === join(ws, 'a', 'b.stl'), 'resolveInside: 中の相対パスは絶対パスにする');
  t.ok(resolveInside(ws, '../x.stl') === null && resolveInside(ws, 'a/../../x.stl') === null, 'resolveInside: .. で外へ出るものは null');
  t.ok(resolveInside(ws, '/etc/passwd') === null && resolveInside(ws, '') === null && resolveInside(ws, 'a\0b') === null, 'resolveInside: 絶対パス・空・NUL は null');
  t.ok(resolveInside(ws, 'a/../b.stl') === join(ws, 'b.stl'), 'resolveInside: 中に収まる .. はよい');
  t.ok(isInside(ws, join(ws, 'a')) && !isInside(ws, ws) && !isInside(ws, join(ws, '..', 'ws-root2')) && !isInside(ws, join(ws, '..')), 'isInside: 中・自身（除く）・兄弟・親');
  t.ok(resolvePointingDir(ws, '') === join(ws, '_temp/pointing') && resolvePointingDir(ws, 'x/y') === join(ws, 'x', 'y') && resolvePointingDir(ws, '../out') === null, 'resolvePointingDir: 既定・指定・外を指すものは null');

  const okCmd = { id: 'c1', file: 'wall/x.stl', ops: [{ op: 'screenshot' }] };
  const v = validateCommand(okCmd, ws, 'c1');
  t.ok(v.ok && v.filePath === join(ws, 'wall', 'x.stl') && v.command.ops.length === 1, 'validateCommand: 正しい命令');
  const bad = (raw, name = 'c1') => validateCommand(raw, ws, name);
  t.ok(!bad(null).ok && !bad([]).ok && !bad('x').ok, 'validateCommand: オブジェクト以外');
  t.ok(!bad({ ...okCmd, id: 'zz' }).ok && bad({ ...okCmd, id: 'zz' }).id === 'c1', 'validateCommand: id がファイル名と違う（結果はファイル名の id で書く）');
  t.ok(!bad({ ...okCmd, id: 'a/b' }).ok, 'validateCommand: id の形が不正');
  t.ok(bad(okCmd, 'bad name').id === undefined, 'validateCommand: ファイル名が id の形でなければ結果の id は undefined');
  t.ok(!bad({ ...okCmd, file: '../x.stl' }).ok && !bad({ ...okCmd, file: '/abs/x.stl' }).ok && !bad({ ...okCmd, file: '' }).ok && !bad({ ...okCmd, file: 5 }).ok, 'validateCommand: file が外・絶対・空・型違い');
  t.ok(!bad({ ...okCmd, file: 'a.txt' }).ok, 'validateCommand: 開けない拡張子');
  t.ok(bad({ ...okCmd, file: 'a/B.GLB' }).ok && bad({ ...okCmd, file: 'a.kicad_pcb' }).ok, 'validateCommand: 拡張子は大文字小文字を問わず・基板も可');
  t.ok(!bad({ ...okCmd, ops: 'x' }).ok && !bad({ ...okCmd, ops: [1] }).ok && !bad({ ...okCmd, ops: [{}] }).ok && !bad({ ...okCmd, ops: [null] }).ok, 'validateCommand: ops が配列でない・op の無い要素');
  t.ok(bad({ ...okCmd, ops: [] }).ok, 'validateCommand: ops が空でもよい');

  // op の中身の検査（約束の PointOp の形どおり）
  const goodOps = [
    { op: 'marks', set: [{ kind: 'point', at: [1, 2, 3], text: 'a' }, { kind: 'segment', at: [0, 0, 0], to: [1, 1, 1] }, { kind: 'box', min: [0, 0, 0], max: [1, 1, 1] }] },
    { op: 'marks', set: [], replace: false },
    { op: 'camera', target: [0, 0, 0], dir: [1, 1, 1] },
    { op: 'camera', target: [0, 0, 0], dir: [1, 1, 1], up: [0, 0, 1], dist: 120 },
    { op: 'fit' },
    { op: 'screenshot' },
    { op: 'get' },
    { op: 'parts', hide: ['底板'], show: [], only: ['上箱'] },
    { op: 'parts' },
    { op: 'face', at: [1, 2, 3] },
    { op: 'face', at: [1, 2, 3], normal: [0, 0, 1], text: 'ここ' },
    { op: 'section', axis: 'z', at: 5 },
    { op: 'section', axis: 'x', at: null },
    { op: 'section', axis: 'x', at: 5, from: 1 },
    { op: 'section', axis: 'x', at: null, from: 1 },
    { op: 'section', axis: 'x', at: 5, from: null },
    { op: 'ghost', ref: 'HEAD' },
    { op: 'ghost', ref: null },
    { op: 'marks', set: [{ kind: 'face', at: [1, 2, 3] }, { kind: 'face', at: [1, 2, 3], normal: [0, 0, 1], text: 'あ'.repeat(1000) }] },
    { op: 'face', at: [1, 2, 3], text: 'a'.repeat(1000) },
  ];
  t.ok(goodOps.every((o) => validateOp(o) === undefined), 'validateOp: 約束どおりの op はすべて通る');
  const badOps = [
    [{ op: 'marks', set: [{ kind: 'point', at: [1, 2] }] }, 'set[0] の at は [x, y, z] の数値で書いてください'],
    [{ op: 'marks', set: [{ kind: 'point', at: [1, 2, NaN] }] }, 'set[0] の at'],
    [{ op: 'marks', set: [{ kind: 'point', at: ['1', 2, 3] }] }, 'set[0] の at'],
    [{ op: 'marks', set: [{ kind: 'segment', at: [0, 0, 0] }] }, 'set[0] の to'],
    [{ op: 'marks', set: [{ kind: 'box', min: [0, 0, 0] }] }, 'set[0] の max'],
    [{ op: 'marks', set: [{ kind: 'point', at: [0, 0, 0] }, { kind: 'ring' }] }, 'set[1] の kind'],
    [{ op: 'marks', set: [{ kind: 'point', at: [0, 0, 0], text: 5 }] }, 'set[0] の text'],
    [{ op: 'marks', set: 'x' }, 'set は'],
    [{ op: 'marks' }, 'set は'],
    [{ op: 'marks', set: [], replace: 'no' }, 'replace'],
    [{ op: 'camera', target: [0, 0, 0] }, 'dir'],
    [{ op: 'camera', dir: [0, 0, 1] }, 'target'],
    [{ op: 'camera', target: [0, 0, 0], dir: [1, 1, 1], up: [0, 1] }, 'up'],
    [{ op: 'camera', target: [0, 0, 0], dir: [1, 1, 1], dist: '5' }, 'dist'],
    [{ op: 'parts', hide: 'a' }, 'hide'],
    [{ op: 'parts', only: [1] }, 'only'],
    [{ op: 'face', at: [1, 2] }, 'at'],
    [{ op: 'face', at: [1, 2, 3], normal: 'z' }, 'normal'],
    [{ op: 'face', at: [1, 2, 3], text: 3 }, 'text'],
    [{ op: 'section', axis: 'w', at: 1 }, 'axis'],
    [{ op: 'section', axis: 'x' }, 'at'],
    [{ op: 'section', axis: 'x', at: Infinity }, 'at'],
    [{ op: 'section', axis: 'x', at: 5, from: '1' }, 'from'],
    [{ op: 'section', axis: 'x', at: 5, from: 5 }, 'from'],
    [{ op: 'ghost' }, 'ref'],
    [{ op: 'ghost', ref: 5 }, 'ref'],
    [{ op: 'explode' }, '知らない命令'],
    [{ op: 'marks', set: [{ kind: 'face', at: [1, 2] }] }, 'set[0] の at'],
    [{ op: 'marks', set: [{ kind: 'face', at: [1, 2, 3], normal: [0, 1] }] }, 'set[0] の normal'],
    [{ op: 'marks', set: [{ kind: 'point', at: [1, 2, 3], text: 'a'.repeat(1001) }] }, '1000 文字'],
    [{ op: 'face', at: [1, 2, 3], text: 'a'.repeat(1001) }, '1000 文字'],
  ];
  for (const [op, want] of badOps) {
    const msg = validateOp(op);
    t.ok(typeof msg === 'string' && msg.includes(want), `validateOp: 落とす ${JSON.stringify(op)} → ${msg}`);
  }
  const located = bad({ ...okCmd, ops: [{ op: 'fit' }, { op: 'get' }, { op: 'marks', set: [{ kind: 'point', at: [1, 2] }] }] });
  t.ok(!located.ok && located.error === 'ops[2] の marks: set[0] の at は [x, y, z] の数値で書いてください', `validateCommand: 理由に場所が入る（${located.error}）`);
  t.ok(!bad({ ...okCmd, ops: [{ op: 'explode' }] }).ok, 'validateCommand: 知らない op は拒む');
  const twoGhost = bad({ ...okCmd, ops: [{ op: 'ghost', ref: 'HEAD' }, { op: 'ghost', ref: 'HEAD~1' }] });
  t.ok(!twoGhost.ok && twoGhost.error.includes('ghost'), `validateCommand: ghost が 2 つ以上は断る（${twoGhost.error}）`);
  t.ok(!bad({ ...okCmd, ops: [{ op: 'ghost', ref: 'HEAD' }, { op: 'fit' }, { op: 'ghost', ref: null }] }).ok, 'validateCommand: 解除（null）も含めて ghost は 1 つまで');
  t.ok(bad({ ...okCmd, ops: [{ op: 'ghost', ref: 'HEAD' }, { op: 'screenshot' }] }).ok, 'validateCommand: ghost 1 つ＋ほかの op はよい');

  // glTF の判定（extension.ts もこれを使う）
  t.ok(isGltfPath('a/b.GLB') && isGltfPath('x.gltf') && !isGltfPath('x.stl') && !isGltfPath('x.glb.bak') && !isGltfPath('glb'), 'isGltfPath: 拡張子が glb / gltf（大文字小文字を問わず）');

  // 日時のフォルダの名前
  {
    const d = new Date(2026, 11, 7, 3, 4, 5);
    t.ok(stampDirName(d) === '20261207-030405' && stampDirName(d, 1) === '20261207-030405', 'stampDirName: YYYYMMDD-HHMMSS（ゼロ埋め）');
    t.ok(stampDirName(d, 2) === '20261207-030405-2' && stampDirName(d, 17) === '20261207-030405-17', 'stampDirName: 2 回目以降は -n');
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'pointing-stamp-')));
    try {
      // 同じ秒に 5 つ同時に取り合っても、全部ちがうフォルダになる（EEXIST で次の番号へ進む）
      const got = await Promise.all(Array.from({ length: 5 }, () => createStampDir(base, d)));
      t.ok(new Set(got).size === 5 && got.includes(join(base, '20261207-030405')) && got.includes(join(base, '20261207-030405-5')), `createStampDir: 同じ秒の 5 つの取り合いが別々のフォルダになる（${got.map((p) => p.slice(base.length + 1)).join(' ')}）`);
      // EEXIST 以外のエラーは投げ直す
      let thrown = false;
      try {
        await createStampDir(join(base, 'nothing', 'here'), d);
      } catch {
        thrown = true;
      }
      t.ok(thrown, 'createStampDir: 親が無い（ENOENT）などは投げる');
      // 99 個埋まったら Date.now の番号へ
      const full = [];
      const fakeMkdir = async (p) => {
        full.push(p);
        if (full.length <= 99) throw Object.assign(new Error('x'), { code: 'EEXIST' });
      };
      const last = await createStampDir(base, d, fakeMkdir);
      t.ok(full.length === 100 && /20261207-030405-\d{10,}$/.test(last), 'createStampDir: 99 個とも埋まっていたら時刻の番号で作る');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }

  // guard の判定（isInsideFolder）と、一時名・リンクを辿って外へ書かない書き込み
  {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'pointing-guard-')));
    try {
      const wsReal = join(base, 'ws');
      const outside = join(base, 'outside');
      mkdirSync(join(wsReal, 'pt'), { recursive: true });
      mkdirSync(outside);
      symlinkSync(outside, join(wsReal, 'escape'));
      t.ok(isInsideFolder(wsReal, join(wsReal, 'pt')) && isInsideFolder(wsReal, join(wsReal, 'pt', 'new', 'x')), 'isInsideFolder: 中のフォルダ・まだ無い所は中');
      t.ok(!isInsideFolder(wsReal, join(wsReal, 'escape')) && !isInsideFolder(wsReal, outside), 'isInsideFolder: リンクで外へ出るもの・外は外');
      // ワークスペースフォルダ自身がリンクで指されていても、実体で判定する
      symlinkSync(wsReal, join(base, 'wslink'));
      t.ok(isInsideFolder(join(base, 'wslink'), join(wsReal, 'pt')), 'isInsideFolder: ワークスペースフォルダの綴りがリンクでも実体で判定する');

      const target = join(wsReal, 'pt', 'view.png');
      await writeFileAtomic(target, new Uint8Array([1, 2, 3]));
      t.ok(readFileSync(target).equals(Buffer.from([1, 2, 3])) && !existsSync(`${target}.tmp`), 'writeFileAtomic: 書けて、一時名は残らない');
      await writeFileAtomic(target, new Uint8Array([9]));
      t.ok(readFileSync(target).equals(Buffer.from([9])), 'writeFileAtomic: 上書きできる');
      // 一時名が外を指すリンクでも、外には書かない
      const victim = join(outside, 'victim.txt');
      writeFileSync(victim, 'original');
      symlinkSync(victim, `${target}.tmp`);
      await writeFileAtomic(target, new Uint8Array([7, 7]));
      t.ok(readFileSync(victim, 'utf8') === 'original' && readFileSync(target).equals(Buffer.from([7, 7])), 'writeFileAtomic: 一時名のリンクを辿らず、外のファイルを書き換えない');
      // 書き先自身が外を指すリンクでも、リンクを置き換えるだけで外は書き換わらない
      const victim2 = join(outside, 'victim2.txt');
      writeFileSync(victim2, 'original2');
      const linked = join(wsReal, 'pt', 'note.md');
      symlinkSync(victim2, linked);
      await writeFileAtomic(linked, new Uint8Array(Buffer.from('new')));
      t.ok(readFileSync(victim2, 'utf8') === 'original2' && readFileSync(linked, 'utf8') === 'new', 'writeFileAtomic: 書き先がリンクでもリンクごと置き換え、外を書き換えない');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }

  // Git LFS のポインタ
  t.ok(isLfsPointer(new TextEncoder().encode('version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 3\n')) && !isLfsPointer(new Uint8Array([1, 2, 3])) && !isLfsPointer(new TextEncoder().encode('solid x')), 'isLfsPointer: 先頭が version https://git-lfs のときだけ');

  // Claude の印の正本の上限と読み戻し
  {
    const mk = (i) => ({ kind: 'point', at: [i, 0, 0], text: `t${i}` });
    const m = new Map([['a', Array.from({ length: 250 }, (_, i) => mk(i))]]);
    limitClaudeMarks(m);
    t.ok(m.get('a').length === 200 && m.get('a')[0].at[0] === 50 && m.get('a')[199].at[0] === 249, 'limitClaudeMarks: 1 ファイル 200 件まで（古い先頭から捨てる）');
    const files = new Map(Array.from({ length: 60 }, (_, i) => [`f${i}`, [mk(i)]]));
    limitClaudeMarks(files);
    t.ok(files.size === 50 && !files.has('f9') && files.has('f10') && files.has('f59'), 'limitClaudeMarks: ファイルは 50 個まで（挿入順で古いものから捨てる）');
    const bulky = new Map(Array.from({ length: 10 }, (_, i) => [`k${i}`, [{ kind: 'point', at: [0, 0, 0], text: 'x'.repeat(1000) + i }]]));
    limitClaudeMarks(bulky, { perFile: 200, files: 50, bytes: 3500 });
    t.ok(bulky.size === 3 && bulky.has('k9') && bulky.has('k7') && !bulky.has('k6'), `limitClaudeMarks: 全体の JSON が上限を超えたら古いファイルから捨てる（残り ${[...bulky.keys()].join()}）`);
    t.ok(JSON.stringify(Object.fromEntries(bulky)).length <= 3500, 'limitClaudeMarks: 上限に収まる');
    const empty = new Map([['e', []], ['f', [mk(1)]]]);
    limitClaudeMarks(empty);
    t.ok(!empty.has('e') && empty.has('f'), 'limitClaudeMarks: 空の一覧は消す');
    const restored = restoreClaudeMarks({
      ok: [mk(1), { kind: 'face', at: [1, 2, 3], normal: [0, 0, 1], text: 'x' }, { kind: 'box', min: [0, 0, 0], max: [1, 1, 1] }, { kind: 'segment', at: [0, 0, 0], to: [1, 1, 1] }],
      broken: [null, 5, 'x', [], { kind: 'point' }, { kind: 'point', at: [1, 2] }, { kind: 'laser', at: [0, 0, 0] }, { kind: 'point', at: [0, 0, 0], text: 5 }, { kind: 'point', at: [0, 0, 0], text: 'a'.repeat(1001) }, { kind: 'face', at: [0, 0, 0], normal: 'z' }],
      notList: 'abc',
    });
    t.ok(restored.get('ok').length === 4 && !restored.has('broken') && !restored.has('notList'), 'restoreClaudeMarks: 正しい印（face も）は残し、壊れた印だけの項目・配列でない項目は落とす');
    t.ok(restoreClaudeMarks(null).size === 0 && restoreClaudeMarks([1]).size === 0 && restoreClaudeMarks('x').size === 0 && restoreClaudeMarks(undefined).size === 0, 'restoreClaudeMarks: オブジェクトでなければ空');
    const mixed = restoreClaudeMarks({ k: [mk(1), { kind: 'point', at: [1] }, mk(2)] });
    t.ok(mixed.get('k').length === 2, 'restoreClaudeMarks: 1 件ずつ検査して壊れた要素だけ捨てる');
    const huge = restoreClaudeMarks({ k: Array.from({ length: 500 }, (_, i) => mk(i)) });
    t.ok(huge.get('k').length === 200, 'restoreClaudeMarks: 読み戻しにも 1 ファイルの上限を掛ける');
  }

  // inbox の名前: 取った印・一時名・「.」始まりは命令として拾わない
  t.ok(inboxNameId('c1.json') === 'c1' && inboxNameId('a b.json') === 'a b', 'inboxNameId: .json は id を取る');
  t.ok(inboxNameId('.c1.taken') === undefined && inboxNameId('.c1.json') === undefined && inboxNameId('c1.json.tmp') === undefined && inboxNameId('.json') === undefined && inboxNameId('c1.txt') === undefined, 'inboxNameId: 「.」始まり・.taken・.tmp・.json だけの名前は拾わない');

  // 置き場の実体がワークスペースフォルダの中か（シンボリックリンクで外へ出ていないか）
  {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'pointing-real-')));
    try {
      const wsReal = join(base, 'ws');
      const outside = join(base, 'outside');
      mkdirSync(join(wsReal, 'inside'), { recursive: true });
      mkdirSync(outside);
      symlinkSync(outside, join(wsReal, 'escape'));
      t.ok(realInside(wsReal, join(wsReal, 'inside')) && realInside(wsReal, join(wsReal, 'inside', 'a', 'b')), 'realInside: 中のフォルダ・まだ無い所は親で判定して中');
      t.ok(realInside(wsReal, wsReal) && realInside(wsReal, join(wsReal, '_temp', 'pointing')), 'realInside: ワークスペースフォルダ自身・無い置き場は中');
      t.ok(!realInside(wsReal, join(wsReal, 'escape')) && !realInside(wsReal, join(wsReal, 'escape', 'new', 'dir')), 'realInside: リンクで外へ出ているものは、まだ無い所でも外');
      t.ok(!realInside(wsReal, outside) && !realInside(wsReal, join(base, 'ws2')), 'realInside: 外・兄弟は外');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }

  t.ok(guessId('{"id": "abc-1", "file": ') === 'abc-1' && guessId('壊れ') === undefined && guessId('{"id":"a/b"}') === undefined, 'guessId: 壊れた JSON からも id を拾う');

  // ref の検査
  const safe = ['HEAD', 'HEAD~1', 'HEAD^', 'main', 'origin/main', 'v1.0', 'abc1234', 'HEAD@{1}'];
  const unsafe = ['', '-x', '--output=/tmp/x', 'a:b', 'HEAD:path', 'a b', 'a\tb', 'a\nb', 'a\u0000b', 'a\u007fb', 'a\\b', 'a*', 'a?', 'a[0]', 'a'.repeat(201), 5, null, undefined];
  t.ok(safe.every((r) => isSafeRef(r)), `isSafeRef: ふつうの ref を通す（${safe.join(' ')}）`);
  t.ok(unsafe.every((r) => !isSafeRef(r)), 'isSafeRef: 「-」始まり・コロン・空白・制御文字・長すぎ・型違いを拒む');

  // 前の版（一時リポジトリで git show を確かめる。git が無ければ飛ばす）
  const refusal = await readPreviousVersion(join(ws, 'a.stl'), '-x');
  t.ok(!refusal.ok && refusal.error.includes('ref'), 'readPreviousVersion: 危ない ref は git を呼ぶ前に拒む');
  const unsupported = await readPreviousVersion(join(ws, 'a.step'), 'HEAD');
  t.ok(!unsupported.ok && unsupported.error.includes('.stl / .3mf / .glb'), 'readPreviousVersion: .step などは理由を返す');
  const noTime = await readPreviousVersion(join(ws, 'a.stl'), 'HEAD', 500);
  t.ok(!noTime.ok && noTime.error.includes('残り時間'), 'readPreviousVersion: 残り時間が 1 秒に満たなければ git を呼ばず理由を返す');
  const negTime = await readPreviousVersion(join(ws, 'a.stl'), 'HEAD', -3000);
  t.ok(!negTime.ok && negTime.error.includes('残り時間'), 'readPreviousVersion: 残り時間が負でも理由を返す');
  const tmp = mkdtempSync(join(tmpdir(), 'pointing-git-'));
  try {
    const git = (...args) => execFileSync('git', ['-C', tmp, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
    let haveGit = true;
    try {
      git('init', '-q');
    } catch {
      haveGit = false;
      console.log('    git が使えないので readPreviousVersion の git の検査は飛ばす');
    }
    if (haveGit) {
      mkdirSync(join(tmp, 'sub'));
      writeFileSync(join(tmp, 'sub', 'a.stl'), Buffer.from([1, 2, 3, 250, 0, 7]));
      writeFileSync(join(tmp, 'sub', 'ext.gltf'), JSON.stringify({ asset: { version: '2.0' }, buffers: [{ uri: 'ext.bin', byteLength: 1 }] }));
      writeFileSync(join(tmp, 'sub', 'emb.gltf'), JSON.stringify({ asset: { version: '2.0' }, buffers: [{ uri: 'data:application/octet-stream;base64,AAAA', byteLength: 3 }] }));
      writeFileSync(join(tmp, 'sub', 'lfs.stl'), 'version https://git-lfs.github.com/spec/v1\noid sha256:0123\nsize 5\n');
      git('add', '.');
      git('commit', '-q', '-m', 'first');
      writeFileSync(join(tmp, 'sub', 'a.stl'), Buffer.from([9, 9, 9]));
      writeFileSync(join(tmp, 'sub', 'new.stl'), Buffer.from([1]));
      git('add', 'sub/a.stl');
      git('commit', '-q', '-m', 'second');

      const head = await readPreviousVersion(join(tmp, 'sub', 'a.stl'), 'HEAD');
      t.ok(head.ok && Buffer.from(head.data).equals(Buffer.from([9, 9, 9])), 'readPreviousVersion: HEAD の版のバイト列（バイナリのまま）');
      const prev = await readPreviousVersion(join(tmp, 'sub', 'a.stl'), 'HEAD~1');
      t.ok(prev.ok && Buffer.from(prev.data).equals(Buffer.from([1, 2, 3, 250, 0, 7])), 'readPreviousVersion: HEAD~1 の版（サブフォルダのファイル）');
      const lfs = await readPreviousVersion(join(tmp, 'sub', 'lfs.stl'), 'HEAD');
      t.ok(!lfs.ok && lfs.error === 'LFS のファイルは前の版を重ねられません', `readPreviousVersion: LFS のポインタは理由を返す（${lfs.error}）`);
      const withBudget = await readPreviousVersion(join(tmp, 'sub', 'a.stl'), 'HEAD', 5000);
      t.ok(withBudget.ok, 'readPreviousVersion: 残り時間が足りていれば取れる');
      const absent = await readPreviousVersion(join(tmp, 'sub', 'new.stl'), 'HEAD');
      t.ok(!absent.ok && absent.error.includes('new.stl'), `readPreviousVersion: その版に無い（git に入っていない）ファイルは理由を返す（${absent.error}）`);
      const noRef = await readPreviousVersion(join(tmp, 'sub', 'a.stl'), 'no-such-ref');
      t.ok(!noRef.ok && noRef.error.includes('no-such-ref'), `readPreviousVersion: 無い ref は理由を返す（${noRef.error}）`);
      const outside = join(tmpdir(), `pointing-nogit-${process.pid}`);
      mkdirSync(outside, { recursive: true });
      try {
        writeFileSync(join(outside, 'a.stl'), 'x');
        const nogit = await readPreviousVersion(join(outside, 'a.stl'), 'HEAD');
        // tmpdir が git の中にあることはまず無いが、あれば「版に無い」の理由になる。どちらでも ok: false
        t.ok(!nogit.ok, `readPreviousVersion: git の管理外は理由を返す（${nogit.error}）`);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
      const ext = await readPreviousVersion(join(tmp, 'sub', 'ext.gltf'), 'HEAD');
      t.ok(!ext.ok && ext.error.includes('.glb'), 'readPreviousVersion: 外部の .bin を参照する .gltf は理由を返す');
      const emb = await readPreviousVersion(join(tmp, 'sub', 'emb.gltf'), 'HEAD');
      t.ok(emb.ok, 'readPreviousVersion: 外部の参照が無い .gltf は渡せる');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ===== markStore（描き込みの並び・履歴・検査・間引き） =====================

async function checkMarks(t) {
  const { MarkStore, HISTORY_MAX, MAX_MARKS, thin, distToSegment, roundVec } = await bundleImport('src/webview/markStore.ts');
  const pen = (id, n = 2) => ({ id, label: `pen${id.slice(1)}`, color: 'red', kind: 'pen', points: Array.from({ length: n }, (_, i) => [i, i * 2, 0]) });
  const text = (id, s = '穴') => ({ id, label: `text${id.slice(1)}`, color: 'blue', kind: 'text', at: [1, 2, 3], text: s });
  const ids = (s) => s.list.map((m) => m.id).join(',');
  const fresh = (...marks) => {
    const s = new MarkStore();
    s.load(marks);
    return s;
  };

  // 足す → 取り消す → やり直す
  const s = new MarkStore();
  const a = { ...pen(s.newId()), label: s.newLabel('pen') };
  const b = { ...text(s.newId()), label: s.newLabel('text') };
  t.ok(a.id === 'u1' && a.label === 'pen1' && b.id === 'u2' && b.label === 'text1', 'id と label の振り方: u1・pen1・u2・text1');
  s.add(a);
  s.add(b);
  t.ok(ids(s) === 'u1,u2' && s.canUndo && !s.canRedo, '足す: 並びは足した順、取り消せてやり直しは無い');
  t.ok(s.undo() && ids(s) === 'u1' && s.canRedo, '取り消す: 最後に足した印が消える');
  t.ok(s.redo() && ids(s) === 'u1,u2' && !s.canRedo, 'やり直す: 同じ id が同じ位置に戻る');
  t.ok(s.undo() && s.undo() && ids(s) === '' && !s.canUndo, '全部取り消すと空で、取り消すものが無い');
  t.ok(!s.undo() && !new MarkStore().redo(), '履歴が空の取り消し・やり直しは false');

  // 消しゴム相当: 真ん中を抜く → 取り消しで元の位置に戻る
  const e = fresh(pen('u1'), text('u2'), pen('u3'));
  const item = e.takeAt(1);
  t.ok(item && item.index === 1 && ids(e) === 'u1,u3', '消しゴム: takeAt で真ん中の印が抜ける（履歴にはまだ載らない）');
  t.ok(!e.canUndo, '消しゴム: なぞり終わりまでは履歴に載せない');
  e.commitRemoved([item]);
  t.ok(e.undo() && ids(e) === 'u1,u2,u3', '消しゴム: 取り消すと元の位置に戻る');
  t.ok(e.redo() && ids(e) === 'u1,u3', '消しゴム: やり直すとまた消える');
  // 1 回のなぞりで 2 つ消す → 取り消しは 1 回で両方戻る
  const e2 = fresh(pen('u1'), text('u2'), pen('u3'), text('u4'));
  const gone = [e2.takeAt(2), e2.takeAt(0)];
  e2.commitRemoved(gone);
  t.ok(ids(e2) === 'u2,u4' && e2.undo() && ids(e2) === 'u1,u2,u3,u4', '消しゴム: 1 回のなぞりで消した複数は 1 回の取り消しで元の並びに戻る');
  t.ok(e2.takeAt(9) === null && e2.takeAt(-1) === null, 'takeAt: 範囲外は null');
  const e3 = fresh(pen('u1'));
  e3.commitRemoved([]);
  t.ok(!e3.canUndo, 'commitRemoved: 空の配列は履歴に載せない');

  // なぞりの途中（takeAt のあと commitRemoved の前）に add・remove を挟んでも、取り消し・やり直しの並びが元どおり
  const mid = fresh(pen('u1'), text('u2'), pen('u3'));
  const taken = mid.takeAt(1);
  const extra = { ...pen('u4'), label: 'pen4' };
  mid.add(extra);
  mid.remove('u1');
  mid.commitRemoved([taken]);
  t.ok(ids(mid) === 'u3,u4', 'なぞりの途中に add・remove を挟んでも、確定したあとの並びは取った分だけ減る');
  t.ok(mid.undo() && ids(mid).split(',').sort().join() === 'u2,u3,u4', 'なぞりの途中を挟んだ往復: 取り消しで確定した消去が戻る');
  t.ok(mid.undo() && ids(mid).split(',').sort().join() === 'u1,u2,u3,u4', 'なぞりの途中を挟んだ往復: さらに取り消すと remove が戻る');
  t.ok(mid.undo() && ids(mid) === 'u1,u2,u3', 'なぞりの途中を挟んだ往復: さらに取り消すと add が消える');
  t.ok(mid.redo() && mid.redo() && mid.redo() && ids(mid) === 'u3,u4', 'なぞりの途中を挟んだ往復: 3 回やり直すと確定後の並びに戻る');
  // takeAt → commitRemoved の単純な往復で undo・redo の並びが元どおり
  const tc = fresh(pen('u1'), text('u2'), pen('u3'));
  const tk = tc.takeAt(0);
  tc.commitRemoved([tk]);
  t.ok(tc.undo() && ids(tc) === 'u1,u2,u3' && tc.redo() && ids(tc) === 'u2,u3' && tc.undo() && ids(tc) === 'u1,u2,u3', 'takeAt → commitRemoved: undo・redo の並びが元どおり');

  // id 指定で消す
  const r = fresh(pen('u1'), text('u2'));
  t.ok(r.remove('u1') && ids(r) === 'u2' && !r.remove('zzz'), 'remove: id で消す・無い id は false');
  t.ok(r.undo() && ids(r) === 'u1,u2', 'remove の取り消し: 元の位置');

  // すべて消す → 取り消し
  const c = fresh(pen('u1'), text('u2'), pen('u3'));
  t.ok(c.clear() && ids(c) === '' && !fresh().clear(), 'clear: 全部消える・空なら false');
  t.ok(c.undo() && ids(c) === 'u1,u2,u3', 'clear の取り消し: 元の並びに戻る');
  t.ok(c.redo() && ids(c) === '', 'clear のやり直し: また空');

  // 消した後に同じ id を足し直す取り消し（同じ id の印が 2 つできない）
  const d = fresh(pen('u1'));
  const it = d.takeAt(0);
  d.commitRemoved([it]);
  d.insertItems([it]);
  d.insertItems([it]);
  t.ok(ids(d) === 'u1', 'insertItems: すでにある id は飛ばす');

  // メモの変更の取り消し
  const m = fresh(pen('u1'));
  t.ok(m.setMemo('u1', '丸く') && m.list[0].memo === '丸く', 'メモ: 付く');
  t.ok(!m.setMemo('u1', '丸く') && !m.setMemo('nothing', 'x'), 'メモ: 同じ値・無い id は false');
  t.ok(m.undo() && m.list[0].memo === undefined && !('memo' in m.list[0]), 'メモの取り消し: メモなしに戻る（キーも消える）');
  t.ok(m.redo() && m.list[0].memo === '丸く', 'メモのやり直し');
  // 取り消し・やり直しのあとも、直前の履歴が同じ id のメモなら続けて書き換えはまとめられる。別の操作を挟んで確かめる
  m.add({ ...pen('u2'), label: 'pen2' });
  t.ok(m.setMemo('u1', '') && m.list[0].memo === undefined, 'メモ: 空文字はメモなし');
  t.ok(m.undo() && m.list[0].memo === '丸く', 'メモを消した取り消し: 前のメモに戻る');

  // 同じ id のメモの書き換えが続く間は履歴 1 件にまとめる
  const mm = fresh(pen('u1'), pen('u2'));
  const h0 = mm.historyLength;
  mm.setMemo('u1', 'a');
  mm.setMemo('u1', 'ab');
  mm.setMemo('u1', 'abc');
  t.ok(mm.historyLength === h0 + 1, 'メモのまとめ: 同じ id で 3 回続けても履歴は 1 件だけ増える');
  t.ok(mm.undo() && mm.list[0].memo === undefined, 'メモのまとめ: 取り消し 1 回で最初の before（メモなし）に戻る');
  t.ok(mm.redo() && mm.list[0].memo === 'abc', 'メモのまとめ: やり直しで最後の after');
  const mm2 = fresh(pen('u1'), pen('u2'));
  const g0 = mm2.historyLength;
  mm2.setMemo('u1', 'a');
  mm2.add({ ...pen('u3'), label: 'pen3' });
  mm2.setMemo('u1', 'ab');
  t.ok(mm2.historyLength === g0 + 3, 'メモのまとめ: 間に add を挟むと新しく積む');
  t.ok(mm2.undo() && mm2.list.find((x) => x.id === 'u1').memo === 'a', 'メモのまとめ: 挟んだあとの取り消しは直前の after に戻る');
  const mm3 = fresh(pen('u1'), pen('u2'));
  mm3.setMemo('u1', 'a');
  mm3.setMemo('u2', 'b');
  mm3.setMemo('u1', 'c');
  t.ok(mm3.historyLength === 3, 'メモのまとめ: 違う id のメモを挟んだら新しく積む');

  // 履歴の上限
  const big = new MarkStore();
  for (let i = 0; i < HISTORY_MAX + 1; i++) {
    big.add({ ...text(big.newId()), label: big.newLabel('text') });
  }
  t.ok(big.historyLength === HISTORY_MAX && big.list.length === HISTORY_MAX + 1, `履歴は ${HISTORY_MAX} 件まで（印は ${HISTORY_MAX + 1} 個ある）`);
  let n = 0;
  while (big.undo()) n++;
  t.ok(n === HISTORY_MAX && big.list.length === 1 && big.list[0].id === 'u1', '201 件目で最古の履歴（u1 の追加）が落ち、取り消しても u1 は残る');

  // 印の個数の上限は足す側で止める
  const cap = new MarkStore();
  let added = 0;
  for (let i = 0; i < MAX_MARKS; i++) {
    if (cap.add({ ...text(cap.newId()), label: cap.newLabel('text') })) added++;
  }
  t.ok(added === MAX_MARKS && cap.list.length === MAX_MARKS, `add: ${MAX_MARKS} 個まで足せる`);
  const histBefore = cap.historyLength;
  t.ok(cap.add({ ...text('u9999'), label: 'text9999' }) === false && cap.list.length === MAX_MARKS && cap.historyLength === histBefore, `add: ${MAX_MARKS} 個のあとは false を返し、長さも履歴も増えない`);
  t.ok(cap.remove('u1') && cap.add({ ...text('u9999'), label: 'text9999' }) === true, 'add: 1 つ消せばまた足せる');

  // やり直しの履歴を捨てる条件
  const q = new MarkStore();
  q.add(pen('u1'));
  q.add(pen('u2'));
  q.undo();
  t.ok(q.canRedo, 'やり直しの履歴: 取り消した直後はある');
  q.add({ ...pen('u3') });
  t.ok(!q.canRedo, 'やり直しの履歴: 新しく足すと捨てる');
  q.undo();
  q.setMemo('u1', 'x');
  t.ok(!q.canRedo, 'やり直しの履歴: メモを変えると捨てる');
  q.undo();
  q.remove('u1');
  t.ok(!q.canRedo, 'やり直しの履歴: 消すと捨てる');
  q.undo();
  t.ok(q.canRedo, 'やり直しの履歴: 取り消しだけでは捨てない');
  q.load([pen('u1'), pen('u2')]);
  t.ok(!q.canRedo && !q.canUndo, 'load: 取り消しもやり直しの履歴も空にする');

  // load の検査: 壊れた要素
  const broken = [
    null, 5, 'x', [], {}, { kind: 'pen' }, { kind: 'pen', points: [] }, { kind: 'pen', points: 'abc' },
    { kind: 'pen', points: [[0, 0, 0], [NaN, 0, 0]] }, { kind: 'pen', points: [[0, 0, 0], [Infinity, 0, 0], [1, 1]] },
    { kind: 'text', at: [0, 0, 0], text: '' }, { kind: 'text', at: [0, 0], text: 'x' }, { kind: 'text', at: [0, 0, NaN], text: 'x' },
    { kind: 'text', at: [0, 0, 0] }, { kind: 'pin', at: 'a' }, { kind: 'arrow', from: [0, 0, 0] }, { kind: 'face', at: [0, 0, 0] },
    { kind: 'unknown', at: [0, 0, 0] },
  ];
  const ok = pen('u9');
  const l = fresh(...broken, ok);
  t.ok(l.list.length === 1 && l.list[0].id === 'u9', `load: 壊れた要素 ${broken.length} 個を捨てて 1 個だけ残る`);
  const l2 = new MarkStore();
  l2.load('not an array');
  t.ok(l2.list.length === 0, 'load: 配列でない入力は空');

  // pin・arrow・face は捨てない
  const others = fresh(
    { id: 'p', label: 'A', color: 'green', kind: 'pin', at: [1, 2, 3], normal: [0, 0, 1] },
    { id: 'ar', label: 'arrow1', color: 'blue', kind: 'arrow', from: [0, 0, 0], to: [1, 1, 1] },
    { id: 'f', label: 'face1', color: 'red', kind: 'face', at: [1, 1, 1], fit: { kind: 'plane', area: 2 } },
  );
  t.ok(others.list.length === 3 && others.list.map((x) => x.kind).join() === 'pin,arrow,face', 'load: pin・arrow・face を捨てない');
  t.ok(others.list[0].normal.join() === '0,0,1' && others.list[2].fit.kind === 'plane', 'load: pin の法線・face の fit を保つ');
  t.ok(others.newLabel('pin') === 'B' && others.newLabel('arrow') === 'arrow2' && others.newLabel('face') === 'face2', 'label の続き: ピンは A の次が B、arrow・face は番号の続き');

  // id と label の振り直し
  const dup = fresh(
    { ...pen('u1'), label: 'pen1' },
    { ...pen('u1'), label: 'pen1' },
    { ...pen(''), label: '' },
    { ...pen('u7'), label: 'pen5' },
  );
  const dids = dup.list.map((x) => x.id);
  t.ok(new Set(dids).size === 4 && dids[0] === 'u1', 'id: 同じ id・空の id は振り直し、重複しない');
  const dl = dup.list.map((x) => x.label);
  t.ok(new Set(dl).size === 4 && dl[0] === 'pen1' && dl[3] === 'pen5', 'label: 空・重複は振り直し、重複しない');
  t.ok(dl[1] === 'pen6' && dl[2] === 'pen7', 'label: 振り直しの番号は既存の最大（pen5）の続き');
  t.ok(!dids.slice(1).includes('u1') && dids.includes('u7'), 'id: 先に出た u1 を残し、後のものを振り直す');
  const nextId = Number(dup.newId().slice(1));
  t.ok(nextId > 7, 'id の番号の続き: 既存の最大（u7）より大きい');

  // id の番号は安全な整数のときだけ採る。最大の番号（u9007199254740991・text9007199254740991）と id の空の要素を混ぜても固まらない
  const huge = fresh({ ...pen('u99999999999999999999'), label: 'pen1' }, pen(''));
  t.ok(Number.isSafeInteger(Number(huge.newId().slice(1))), 'id: 安全でない整数（u9999…）の番号は採らない');
  const t0 = performance.now();
  const maxed = fresh(
    { ...pen('u9007199254740991'), label: 'pen9007199254740991' },
    { ...text('u9007199254740991'), label: 'text9007199254740991' },
    { ...pen(''), label: '' },
    { ...text(''), label: '' },
    { ...pen('u9007199254740991'), label: 'pen9007199254740991' },
  );
  t.ok(performance.now() - t0 < 2000, 'load: 最大の番号を含んでも固まらずに返る');
  const mids = maxed.list.map((x) => x.id);
  t.ok(new Set(mids).size === maxed.list.length && mids.every((v) => v.length > 0), `load: 最大の番号と空の id を混ぜても id が重複せず空でない（${mids.join(' ')}）`);
  t.ok(maxed.list.some((x) => x.id === 'u1'), 'load: 振り直した id は u1 から始まる（安全でない番号は数えない）');
  t.ok(new Set(maxed.list.map((x) => x.label)).size === maxed.list.length && maxed.list.every((x) => x.label !== ''), 'load: label も重複せず空でない');
  const longName = fresh({ ...pen('x'.repeat(65)), label: 'y'.repeat(65) });
  t.ok(longName.list[0].id.length <= 64 && longName.list[0].label.length <= 64 && /^u\d+$/.test(longName.list[0].id), 'id・label: 65 文字は振り直す（64 文字まで）');
  const ok64 = fresh({ ...pen('x'.repeat(64)), label: 'y'.repeat(64) });
  t.ok(ok64.list[0].id.length === 64 && ok64.list[0].label.length === 64, 'id・label: 64 文字はそのまま');

  // 上限
  const many = [];
  for (let i = 0; i < 520; i++) many.push(pen(`u${i + 1}`));
  t.ok(fresh(...many).list.length === 500, '個数は 500 個まで');
  const longText = fresh({ ...text('u1', 'あ'.repeat(1500)), memo: 'm'.repeat(1200), part: 'p'.repeat(1200) });
  const lt = longText.list[0];
  t.ok(lt.text.length === 1000 && lt.memo.length === 1000 && lt.part.length === 1000, 'text・memo・part は 1000 文字まで');
  t.ok(longText.setMemo('u1', 'z'.repeat(1500)) && longText.list[0].memo.length === 1000, 'setMemo も 1000 文字まで');

  // 200 点を超える線は先頭で切らず間引く
  const longPen = { id: 'u1', label: 'pen1', color: 'red', kind: 'pen', points: Array.from({ length: 1000 }, (_, i) => [i, 0, 0]) };
  const lp = fresh(longPen).list[0];
  t.ok(lp.points.length === 200, '200 点を超える線は 200 点に間引く');
  t.ok(lp.points[0][0] === 0 && lp.points[199][0] === 999, '間引きは先頭で切らず、始点と終点を残す');
  const spread = lp.points.map((p) => p[0]);
  t.ok(spread.every((v, i) => i === 0 || v > spread[i - 1]), '間引いた点は元の並びのまま増える');

  // 座標は小数 3 桁
  const rd = fresh({ id: 'u1', label: 'text1', color: 'red', kind: 'text', at: [1.23456, -0.0004, 2.9996], text: 'x' }).list[0];
  t.ok(rd.at.join() === '1.235,0,3', '座標は小数 3 桁に丸める（-0 は 0）');
  t.ok(roundVec([0.0005, 1.0004, -2.0006]).join() === '0.001,1,-2.001', 'roundVec: 小数 3 桁');
  const rp = fresh({ id: 'u1', label: 'pen1', color: 'red', kind: 'pen', points: [[0.12345, 0, 0], [1, 1.00049, 0]] }).list[0];
  t.ok(rp.points[0][0] === 0.123 && rp.points[1][1] === 1, '線の点も丸める');

  // 色・不要なキー
  const col = fresh({ id: 'u1', label: 'pen1', color: 'purple', kind: 'pen', points: [[0, 0, 0], [1, 0, 0]], junk: 1 }).list[0];
  t.ok(col.color === 'red' && !('junk' in col), '色が不正なら赤。余計なキーは持たない');

  // snapshot は写し
  const snap = fresh(pen('u1'));
  const copy = snap.snapshot();
  copy[0].points.push([9, 9, 9]);
  t.ok(snap.list[0].points.length === 2, 'snapshot: 写しを変えても元は変わらない');

  // 乱数の操作列: n 回取り消して n 回やり直すと元の並び（と中身）に戻る
  {
    let seed = 12345;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    let allGood = true;
    for (let round = 0; round < 30 && allGood; round++) {
      const st = new MarkStore();
      const steps = 5 + Math.floor(rnd() * 25);
      for (let i = 0; i < steps; i++) {
        const x = rnd();
        if (x < 0.4 || st.list.length === 0) {
          st.add({ ...pen(st.newId()), label: st.newLabel('pen') });
        } else if (x < 0.55) {
          st.remove(st.list[Math.floor(rnd() * st.list.length)].id);
        } else if (x < 0.7) {
          st.setMemo(st.list[Math.floor(rnd() * st.list.length)].id, `m${Math.floor(rnd() * 3)}`);
        } else if (x < 0.8) {
          const idx = Math.floor(rnd() * st.list.length);
          const taken = st.takeAt(idx);
          if (taken) st.commitRemoved([taken]);
        } else if (x < 0.85) {
          st.clear();
        } else if (x < 0.95) {
          st.undo();
        } else {
          st.redo();
        }
      }
      const finalState = JSON.stringify(st.list);
      let undone = 0;
      while (st.undo()) undone++;
      for (let i = 0; i < undone; i++) st.redo();
      if (JSON.stringify(st.list) !== finalState) allGood = false;
    }
    t.ok(allGood, '乱数の操作列 30 通り: n 回取り消して n 回やり直すと元の並びと中身に戻る');
  }

  // thin
  const arr = Array.from({ length: 101 }, (_, i) => i);
  const th = thin(arr, 11);
  t.ok(th.length === 11 && th[0] === 0 && th[10] === 100, 'thin: 始点と終点を残して n 点にする');
  t.ok(thin([1, 2, 3], 10).length === 3 && thin([1, 2, 3], 10)[2] === 3, 'thin: n 点以下ならそのまま');
  const t2 = thin(Array.from({ length: 4001 }, (_, i) => i), 2000);
  t.ok(t2.length === 2000 && t2[0] === 0 && t2[1999] === 4000, 'thin: 4001 点 → 2000 点でも始点と終点を残す');
  t.ok(thin([5, 6, 7, 8], 2).join() === '5,8', 'thin: n=2 なら始点と終点だけ');

  // distToSegment
  const A = { x: 0, y: 0 };
  const B = { x: 10, y: 0 };
  t.near(distToSegment(5, 3, A, B), 3, 1e-12, 'distToSegment: 線分の真上 3 離れた点は 3');
  t.near(distToSegment(-3, 4, A, B), 5, 1e-12, 'distToSegment: 始点の外側は始点までの距離（3-4-5）');
  t.near(distToSegment(13, 4, A, B), 5, 1e-12, 'distToSegment: 終点の外側は終点までの距離');
  t.near(distToSegment(4, 0, A, B), 0, 1e-12, 'distToSegment: 線分の上は 0');
  t.near(distToSegment(3, 4, { x: 1, y: 1 }, { x: 1, y: 1 }), Math.hypot(2, 3), 1e-12, 'distToSegment: 長さ 0 の線分は点との距離');
  t.near(distToSegment(0, 2, { x: 0, y: 0 }, { x: 10, y: 10 }), Math.SQRT2, 1e-12, 'distToSegment: 斜めの線分への垂線の足');
}

// ===== facepick の拾い直し・Claude の印・面の当てはめの CAD 変換 ============

async function checkNearest(t) {
  const { nearestTriangles } = await bundleImport('src/webview/facepick.ts');
  const { faceFitToCad, isDrawableClaudeMark, sanitize, roundDir } = await bundleImport('src/webview/markStore.ts');
  // 2 枚の三角形: 床（z=0, 法線 +z）と、その 0.1 上の逆向きの三角形（法線 -z）
  const mesh = { positions: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 0.1, 0, 10, 0.1, 10, 0, 0.1]) };
  const [a, b, c, d] = nearestTriangles(mesh, [
    { at: [2, 2, 0.04] }, // 法線なし: 近い方（床・距離 0.04）
    { at: [2, 2, 0.04], normal: [0, 0, -1] }, // 下向きを指定: 上の三角形（0.06）が向きが合う
    { at: [2, 2, 5] }, // 遠すぎる: null
    { at: [2, 2, 0.04], normal: [1, 0, 0] }, // 向きの合うものが無い: 近い方を aligned:false で
  ]);
  t.ok(a && a.tri === 0 && a.aligned && Math.abs(a.dist - 0.04) < 1e-6, 'nearest: 近い三角形');
  t.ok(b && b.tri === 1 && b.aligned, 'nearest: 向きの合う方を優先');
  t.ok(c === null, 'nearest: 遠すぎれば null');
  t.ok(d && d.tri === 0 && d.aligned === false, 'nearest: 向きが合わなければ aligned:false');
  const deg = { positions: new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0]) };
  t.ok(nearestTriangles(deg, [{ at: [0, 0, 0] }])[0] === null, 'nearest: 退化は飛ばす');
  // 面積 0 の三角形（一直線に並ぶ 3 点）が近くにあっても飛ばし、面積のある三角形を返す
  const line3 = { positions: new Float32Array([0, 0, 0.01, 5, 0, 0.01, 10, 0, 0.01, 0, 0, 0, 10, 0, 0, 0, 10, 0]) };
  const lr = nearestTriangles(line3, [{ at: [5, 0, 0.02] }])[0];
  t.ok(lr && lr.tri === 1, 'nearest: 面積 0 の三角形が近くにあっても飛ばして、面積のある三角形を返す');
  // maxDist ちょうど（距離 0.5）は見つける・わずかに超えたら null
  const flat = { positions: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]) };
  t.ok(nearestTriangles(flat, [{ at: [2, 2, 0.5] }])[0]?.tri === 0, 'nearest: maxDist（0.5）ちょうどは見つける');
  t.ok(nearestTriangles(flat, [{ at: [2, 2, 0.5001] }])[0] === null, 'nearest: maxDist をわずかに超えたら null');
  t.ok(nearestTriangles(flat, [{ at: [2, 2, 0.3] }], { maxDist: 0.3 })[0]?.tri === 0 && nearestTriangles(flat, [{ at: [2, 2, 0.31] }], { maxDist: 0.3 })[0] === null, 'nearest: maxDist を指定できる（指定値ちょうどは見つける）');
  // 向きの合う面が遠く（maxDist の外）、合わない面が近いとき: 合わない近い方を aligned:false で返す
  const far = { positions: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 0.4, 0, 10, 0.4, 10, 0, 0.4, 0, 0, 3, 10, 0, 3, 0, 10, 3]) };
  const fr = nearestTriangles(far, [{ at: [2, 2, 0.1], normal: [0, 0, -1] }, { at: [2, 2, 2.9], normal: [0, 0, -1] }], { maxDist: 0.5 });
  t.ok(fr[0] && fr[0].tri === 1 && fr[0].aligned, 'nearest: 向きの合う面が maxDist 以内ならそちらを優先（床が近くても）');
  t.ok(fr[1] && fr[1].tri === 2 && fr[1].aligned === false, 'nearest: 向きの合う面が遠く、合わない面が近いときは近い方を aligned:false で');
  // faceFitToCad: 'file' の枠。ローカル (x, z, -y) → CAD (x, y, z)。min/max は小さい順
  const fit = faceFitToCad({ kind: 'plane', center: [1, 3, -2], normal: [0, 1, 0], area: 12.34567, min: [0, 3, -5], max: [4, 3, 0] }, 'file', [0, 0, 0]);
  t.ok(JSON.stringify(fit.center) === '[1,2,3]' && JSON.stringify(fit.normal) === '[0,0,1]', 'faceFitToCad: 点と向き');
  t.ok(JSON.stringify(fit.min) === '[0,0,3]' && JSON.stringify(fit.max) === '[4,5,3]' && fit.area === 12.346, 'faceFitToCad: min/max と丸め');
  // glTF の枠でも min と max が小さい順にそろう（軸の入れ替えで大小が逆になる軸がある）。origin を引く
  const gfit = faceFitToCad({ kind: 'plane', center: [11, 23, 28], normal: [0, 1, 0], area: 5, min: [10, 23, 25], max: [14, 23, 30] }, 'gltf', [10, 20, 30]);
  t.ok(gfit.min.every((v, i) => v <= gfit.max[i]), `faceFitToCad: glTF でも min ≦ max（min ${gfit.min} max ${gfit.max}）`);
  t.ok(JSON.stringify(gfit.min) === '[0,0,3]' && JSON.stringify(gfit.max) === '[4,5,3]', `faceFitToCad: glTF の min・max の値（origin を引いて軸を入れ替える。min ${gfit.min} max ${gfit.max}）`);
  t.ok(JSON.stringify(gfit.center) === '[1,2,3]' && JSON.stringify(gfit.normal) === '[0,0,1]', 'faceFitToCad: glTF の点と向き（向きは origin を引かない）');
  const gcyl = faceFitToCad({ kind: 'cylinder', center: [0, 0, 0], axis: [0, 0, 1], diameter: 2.00049, length: 3, hole: true, arc: 90.0004, area: 4, min: [-1, 0, -1], max: [1, 3, 1] }, 'gltf', [0, 0, 0]);
  t.ok(gcyl.kind === 'cylinder' && gcyl.arc === 90 && gcyl.hole === true && gcyl.diameter === 2 && JSON.stringify(gcyl.axis) === '[0,-1,0]', 'faceFitToCad: cylinder は arc・hole を保ち、軸を CAD に直す');
  t.ok(gcyl.min.every((v, i) => v <= gcyl.max[i]), 'faceFitToCad: cylinder の min ≦ max');
  const dir = roundDir([1, 1, 1]);
  t.ok(Math.abs(Math.hypot(...dir) - 1) < 2e-4, 'roundDir: 長さがほぼ 1');
  let zeroOk = true;
  let zero;
  try {
    zero = roundDir([0, 0, 0]);
  } catch {
    zeroOk = false;
  }
  t.ok(zeroOk && zero.every((v) => Number.isFinite(v) && v === 0), 'roundDir: 0 ベクトルでも落ちず、有限の 0 を返す（NaN にしない）');
  t.ok(isDrawableClaudeMark({ kind: 'face', at: [1, 2, 3] }) && isDrawableClaudeMark({ kind: 'face', at: [1, 2, 3], normal: [0, 0, 1] }), 'face は描ける');
  t.ok(!isDrawableClaudeMark({ kind: 'face', at: [1, 2] }) && !isDrawableClaudeMark({ kind: 'face', at: [1, 2, 3], normal: 'z' }), '壊れた face は描かない');
  const s = sanitize({ id: 'u1', label: 'face1', color: 'red', kind: 'face', at: [1, 2, 3.00049], normal: [0, 0, 1], truncated: true, fit: { kind: 'surface', center: [0, 0, 0], area: 1, min: [0, 0, 0], max: [1, 1, 1] } });
  t.ok(s && s.truncated === true && JSON.stringify(s.normal) === '[0,0,1]' && s.at[2] === 3, 'sanitize: normal・truncated を通す');

  // Claude の印（point・segment・box）の描ける形
  t.ok(isDrawableClaudeMark({ kind: 'point', at: [1, 2, 3] }) && !isDrawableClaudeMark({ kind: 'point' }) && !isDrawableClaudeMark({ kind: 'point', at: [1, 2] }) && !isDrawableClaudeMark({ kind: 'point', at: [1, 2, NaN] }), 'isDrawableClaudeMark: point は at が有限の 3 つ');
  t.ok(isDrawableClaudeMark({ kind: 'segment', at: [0, 0, 0], to: [1, 1, 1], text: 'x' }) && !isDrawableClaudeMark({ kind: 'segment', at: [0, 0, 0] }), 'isDrawableClaudeMark: segment は at と to');
  t.ok(isDrawableClaudeMark({ kind: 'box', min: [0, 0, 0], max: [1, 2, 3] }) && !isDrawableClaudeMark({ kind: 'box', min: [0, 0, 0] }) && !isDrawableClaudeMark({ kind: 'box', min: [0, 0, 0], max: 'a' }), 'isDrawableClaudeMark: box は min と max');
  t.ok(!isDrawableClaudeMark(null) && !isDrawableClaudeMark('x') && !isDrawableClaudeMark(undefined) && !isDrawableClaudeMark({ kind: 'laser', at: [0, 0, 0] }), 'isDrawableClaudeMark: null・文字列・undefined・知らない kind は false');
}

// DOM の入力だけを模擬し、線の確定と 3D 座標への変換は実装を通す。
async function checkPen(t) {
  const { Marks } = await bundleImport('src/webview/marks.ts');
  const THREE = await import('three');
  const listeners = {};
  const canvas = {
    after() {}, setPointerCapture() {}, releasePointerCapture() {},
    addEventListener(type, fn) { listeners[type] = fn; },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 400 }),
    clientWidth: 0, clientHeight: 0, // 画面への描画は省く
  };
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
  camera.position.z = 10;
  const model = new THREE.Group();
  model.add(new THREE.Mesh(new THREE.BoxGeometry(6, 6, 6)));
  const previous = globalThis.document;
  let marks;
  try {
    globalThis.document = { createElement: () => ({}) };
    marks = new Marks(canvas, camera, model, () => ({ kind: 'file', origin: [0, 0, 0] }),
      () => {}, { pickable: () => true, partOf: () => undefined, onChange() {}, requestRender() {} });
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
  marks.setTool('pen');
  const fire = (type, x, samples) => listeners[type]({
    getCoalescedEvents: samples && (() => samples.map(clientX => ({ clientX, clientY: 200 }))),
    type, pointerId: 1, button: 0, buttons: type === 'pointermove' ? 1 : 0,
    clientX: x, clientY: 200, preventDefault() {}, stopPropagation() {},
  });
  async function stroke(move, end, up, samples) {
    const before = marks.getUserMarks().length;
    fire('pointerdown', 200);
    if (move) fire('pointermove', move, samples);
    fire(end, up);
    fire('lostpointercapture', 0);
    await marks.settle();
    return marks.getUserMarks().slice(before);
  }
  const normal = await stroke(240, 'pointerup', 240);
  t.ok(normal.length === 1, 'ペン: 通常の線は一度だけ確定');
  for (const move of [null, 203]) {
    const fast = await stroke(move, 'pointerup', 240);
    t.ok(fast.length === 1 && fast[0].points.at(-1)[0] === normal[0]?.points.at(-1)[0],
      'ペン: 移動通知が少なくても離した位置まで残す move=' + move);
  }
  for (const end of ['lostpointercapture', 'pointercancel']) {
    const interrupted = await stroke(240, end, 0);
    t.ok(interrupted.length === 1 && JSON.stringify(interrupted[0].points) === JSON.stringify(normal[0]?.points),
      'ペン: 中断時は最後に描いた位置まで残す ' + end);
  }
  t.ok((await stroke(null, 'pointerup', 201)).length === 1, 'ペン: 1px の線も残す');
  t.ok((await stroke(201, 'pointercancel', 0)).length === 1, 'ペン: 中断した短い線も残す');
  const loop = await stroke(200, 'pointerup', 200, [220, 240, 200]);
  t.ok(loop[0]?.points.length === 4, 'ペン: 速く往復して始点に戻っても途中の座標を残す');
  marks.setUserMarks([]);
  t.ok((await stroke(null, 'pointercancel', 0)).length === 0, 'ペン: 押しただけで中断されたら点は置かない');
  const dots = await stroke(null, 'pointerup', 200);
  t.ok(dots.length === 1 && dots[0].points.length === 1, 'ペン: クリックだけで点を置く');
  marks.undo();
  t.ok(marks.getUserMarks().length === 0, 'ペン: 点を取り消す');
  marks.redo();
  marks.setUserMarks(marks.getUserMarks());
  t.ok(marks.getUserMarks().length === 1 && JSON.stringify(marks.getUserMarks()) === JSON.stringify(dots),
    'ペン: 点をやり直して保存・復元できる');
  const circles = [];
  marks.paint({
    save() {}, restore() {}, setLineDash() {}, beginPath() {}, fill() {}, strokeText() {}, fillText() {},
    arc(x, y, r) { circles.push({ x, y, r }); },
  }, 400, 400, false);
  t.ok(circles.length === 2 && circles.every(c => c.x === 200 && c.y === 200 && c.r > 0),
    'ペン: 送信画像のクリック位置に縁取りと点を描く');
  marks.setTool('eraser');
  canvas.clientWidth = canvas.clientHeight = 400;
  fire('pointerdown', 200);
  fire('pointerup', 200);
  canvas.clientWidth = canvas.clientHeight = 0;
  t.ok(marks.getUserMarks().length === 0, 'ペン: 消しゴムで点を消せる');
  marks.undo();
  t.ok(marks.getUserMarks().length === 1, 'ペン: 消した点を戻せる');
}

// ===== 断面の切り口（sectionCap）=======================================

async function checkSectionCap(t) {
  const { buildCap } = await bundleImport('src/webview/sectionCap.ts');
  /** 直方体の三角形（外向き）。invert で裏返し（空洞の壁） */
  const box = ([x0, y0, z0], [x1, y1, z1], invert = false) => {
    const p = (i) => [i & 1 ? x1 : x0, i & 2 ? y1 : y0, i & 4 ? z1 : z0];
    const quads = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]];
    const tris = quads.flatMap(([a, b, c, d]) => [[p(a), p(b), p(c)], [p(a), p(c), p(d)]]);
    return invert ? tris.map(([a, b, c]) => [a, c, b]) : tris;
  };
  const run = (tris, opts = {}) =>
    buildCap({ positions: new Float32Array(tris.flat(2)), index: null, groupOf: null, axis: 2, at: 5, keep: -1, size: 10, ...opts });
  /** 面積の合計と、法線（軸の向き）がそろっているか */
  const measure = (cap, axis = 2) => {
    let area = 0;
    let up = 0;
    let down = 0;
    for (let i = 0; i < cap.index.length; i += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => Array.from(cap.positions.slice(cap.index[i + k] * 3, cap.index[i + k] * 3 + 3)));
      const [u, v] = [(axis + 1) % 3, (axis + 2) % 3];
      const s = ((b[u] - a[u]) * (c[v] - a[v]) - (b[v] - a[v]) * (c[u] - a[u])) / 2;
      area += Math.abs(s);
      if (s > 0) up++; else down++;
    }
    return { area, up, down };
  };

  const cube = box([0, 0, 0], [10, 10, 10]);
  for (const axis of [0, 1, 2]) {
    for (const keep of [1, -1]) {
      const cap = run(cube, { axis, keep });
      const m = measure(cap, axis);
      t.near(m.area, 100, 1e-3, `切り口: 立方体の面積（軸 ${axis}・残す側 ${keep}）`);
      t.ok((keep > 0 ? m.up : m.down) === 0 && !cap.incomplete, `切り口: 表が切り落とした側を向く（軸 ${axis}・残す側 ${keep}）`);
    }
  }
  const hollow = [...cube, ...box([2, 2, 2], [8, 8, 8], true)];
  t.near(measure(run(hollow)).area, 64, 1e-3, '切り口: 空洞は抜ける');
  t.near(measure(run([...hollow, ...box([4, 4, 4], [6, 6, 6])])).area, 68, 1e-3, '切り口: 空洞の中の島は塗る');
  t.near(measure(run(hollow.map(([a, b, c]) => [a, c, b]))).area, 64, 1e-3, '切り口: 全体が裏返しのメッシュでも同じ');
  t.near(measure(run([...cube, ...box([20, 0, 0], [30, 10, 10])])).area, 200, 1e-3, '切り口: 離れた 2 つの立体');
  t.near(measure(run([...cube, ...box([10, 0, 0], [20, 10, 10])])).area, 200, 1e-3, '切り口: 面で接する 2 つの立体');
  t.near(measure(run(hollow, { at: 8 })).area, 64, 1e-3, '切り口: 空洞の天井とぴったり同じ高さ');
  t.ok(!run(cube, { at: 10 }).cuts && run(cube, { at: 10 - 1e-3 }).cuts, '切り口: モデルの端では何も切らない');
  t.ok(run(cube, { at: 12 }).index.length === 0, '切り口: モデルの外では空');

  const grouped = run([...cube, ...box([10, 0, 0], [20, 10, 10])], { groupOf: new Uint16Array(24).fill(1, 12) });
  t.near(measure(grouped).area, 200, 1e-3, '切り口: 部品ごとに分けて作る');
  t.ok(grouped.groups.length === 2 && grouped.groups.at(-1).indexEnd === grouped.index.length && grouped.groups.every((g) => {
    const used = grouped.index.slice(g.indexStart, g.indexEnd);
    return used.length > 0 && used.every((i) => i >= g.vertexStart && i < g.vertexEnd);
  }), '切り口: 部品ごとの頂点と三角形の範囲');
  const index = Uint32Array.from({ length: 36 }, (_, i) => i + 36);
  t.near(measure(run([...cube, ...box([20, 0, 0], [25, 10, 10])], { index })).area, 50, 1e-3, '切り口: 隠した部品（index に無い三角形）は塗らない');

  t.ok(run(cube.filter((_, i) => i !== 4 && i !== 5)).incomplete, '切り口: 壁の無いメッシュは閉じられないと知らせる');
  const noWall = (tris) => tris.filter((_, i) => i !== 4 && i !== 5);
  const cavity = box([2, 2, 2], [8, 8, 8], true);
  const openOuter = run([...noWall(cube), ...cavity]);
  t.ok(openOuter.incomplete && openOuter.index.length === 0, '切り口: 外周が閉じないとき、残った空洞を塗らない');
  const openCavity = run([...cube, ...noWall(cavity)]);
  t.ok(openCavity.incomplete, '切り口: 空洞が閉じないときも知らせる');
  t.near(measure(openCavity).area, 64, 1e-3, '切り口: 空洞が閉じないときも空洞は抜く');
  const grid = [];
  for (let i = 0; i < 400; i++) grid.push(...box([(i % 20) * 3 + 1, Math.floor(i / 20) * 3 + 1, -1], [(i % 20) * 3 + 2, Math.floor(i / 20) * 3 + 2, 11], true));
  const started = performance.now();
  t.near(measure(run([...box([0, 0, 0], [61, 61, 10]), ...grid], { size: 45 })).area, 61 * 61 - 400, 0.05, '切り口: 穴 400 個の板');
  t.ok(performance.now() - started < 3000, '切り口: 穴 400 個の板が 3 秒以内');

  const gap = cube.map((tri, i) => (i === 4 || i === 5 ? tri.map(([x, y, z]) => [x, y + 0.003, z]) : tri));
  const joined = run(gap);
  t.ok(!joined.incomplete && Math.abs(measure(joined).area - 100) < 0.1, '切り口: 小さな隙間はつないで閉じる');
}

/** 基板の GLB: 層を分ける番号とは別に、切り口を作る立体の番号が付き、板もビアも閉じる */
async function checkBoardCap(t) {
  const { buildCap } = await bundleImport('src/webview/sectionCap.ts');
  const { parseGlb } = await bundleImport('src/webview/glb.ts');
  /** CAD の mm・Z 上の直方体を、GLB の m・Y 上の三角形にする */
  const box = ([x0, y0, z0], [x1, y1, z1]) => {
    const p = (i) => [(i & 1 ? x1 : x0) / 1000, (i & 4 ? z1 : z0) / 1000, -(i & 2 ? y1 : y0) / 1000];
    const quads = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]];
    return quads.flatMap(([a, b, c, d]) => [p(a), p(b), p(c), p(a), p(c), p(d)]).flat();
  };
  const nodes = [
    { name: '=>board', material: 0, tris: box([0, 0, 0], [10, 10, 1.5]) },
    { name: '=>track', material: 1, tris: [...box([1, 1, 1.5], [3, 9, 1.535]), ...box([1, 1, -0.035], [3, 9, 0])] },
    { name: '=>via', material: 1, tris: box([5, 1, -0.035], [6, 9, 1.535]) },
    { name: 'R1', material: 0, tris: box([7, 1, 1.6], [9, 9, 3]) },
  ];
  const bin = Buffer.from(new Float32Array(nodes.flatMap((n) => n.tris)).buffer);
  let offset = 0;
  const bufferViews = nodes.map((n) => {
    const view = { buffer: 0, byteOffset: offset, byteLength: n.tris.length * 4 };
    offset += view.byteLength;
    return view;
  });
  const pbr = (baseColorFactor, metallicFactor) => ({ pbrMetallicRoughness: { baseColorFactor, metallicFactor } });
  const json = JSON.stringify({
    asset: { version: '2.0' },
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes: nodes.map((n, i) => ({ name: n.name, mesh: i })),
    meshes: nodes.map((n, i) => ({ primitives: [{ attributes: { POSITION: i }, material: n.material }] })),
    materials: [pbr([0.1, 0.3, 0.1, 1], 0), pbr([0.7, 0.6, 0, 1], 1)],
    accessors: nodes.map((n, i) => ({ bufferView: i, componentType: 5126, count: n.tris.length / 3, type: 'VEC3' })),
    bufferViews,
    buffers: [{ byteLength: bin.length }],
  });
  const text = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4));
  const u32 = (...v) => Buffer.from(new Uint32Array(v).buffer);
  const glb = Buffer.concat([
    u32(0x46546c67, 2, 28 + text.length + bin.length, text.length, 0x4e4f534a), text, u32(bin.length, 0x004e4942), bin,
  ]);
  const { positions, layers } = parseGlb(new Uint8Array(glb));
  const { solids } = layers;
  const keys = solids.layer.map((l) => layers.list[l].key);
  t.ok(JSON.stringify([...keys].sort()) === JSON.stringify(['board', 'cuB', 'cuF', 'holes', 'parts']), `基板の切り口: 立体の分け方（${keys}）`);
  const viaLayers = new Set(layers.face.subarray(36, 48));
  t.ok(viaLayers.size > 1 && new Set(solids.face.subarray(36, 48)).size === 1, '基板の切り口: 層が分かれるビアも 1 つの立体');
  const cap = buildCap({ positions, index: null, groupOf: solids.face, axis: 1, at: 5, keep: -1, size: 10 });
  t.ok(!cap.incomplete && cap.groups.length === 5, '基板の切り口: 板・銅・ビア・部品がどれも閉じる');
  const area = (key) => {
    const g = cap.groups.find((x) => keys[x.group] === key);
    let sum = 0;
    for (let i = g.indexStart; i < g.indexEnd; i += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => cap.positions.subarray(cap.index[i + k] * 3, cap.index[i + k] * 3 + 3));
      sum += Math.abs((b[0] - a[0]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[0] - a[0])) / 2;
    }
    return sum;
  };
  t.near(area('board'), 15, 1e-3, '基板の切り口: 板の面積');
  t.near(area('cuF'), 0.07, 1e-4, '基板の切り口: 表の銅の面積');
  t.near(area('holes'), 1.57, 1e-3, '基板の切り口: ビアの面積');
}

// ===== 実行 ============================================================

async function main() {
  await checkFacepick(t);
  await checkAxes(t);
  await checkMarks(t);
  await checkPen(t);
  await checkNearest(t);
  await checkNote(t);
  await checkPointing(t);
  await checkSectionCap(t);
  await checkBoardCap(t);
  console.log(t.failed === 0 ? `全 ${t.total} 件 OK` : `${t.failed} 件 NG（全 ${t.total} 件）`);
  process.exit(t.failed === 0 ? 0 : 1);
}

await main();
