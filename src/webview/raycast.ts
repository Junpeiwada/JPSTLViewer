// メッシュへのレイを三角形の索引（BVH）で速くする。
// three の標準は三角形を端から全部調べるので、三角形の多いモデルに描いた線（最大 200 点）を 3D に直すと数十秒かかることがあった。
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';

// ===== 定数 ===========================================================
const MIN_TRIANGLES = 200; // これより少ないメッシュは索引を作らず、そのまま全部調べる
// ======================================================================

/** 索引と、作ったときの形。頂点か index が差し替わった・書き換わったら作り直す */
interface Entry {
  bvh: MeshBVH | null; // null は作れなかった形（標準の方法で調べる）
  position: unknown;
  positionVersion: number;
  index: THREE.BufferAttribute | null;
  indexVersion: number;
}

const entries = new WeakMap<THREE.BufferGeometry, Entry>();
const sphere = new THREE.Sphere();

function versionOf(a: THREE.BufferAttribute | THREE.InterleavedBufferAttribute): number {
  return (a as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute
    ? (a as THREE.InterleavedBufferAttribute).data.version
    : (a as THREE.BufferAttribute).version;
}

function bvhOf(g: THREE.BufferGeometry): MeshBVH | null {
  const position = g.attributes.position as THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
  const index = g.index;
  const cur = entries.get(g);
  if (cur && cur.position === position && cur.positionVersion === versionOf(position)
    && cur.index === index && cur.indexVersion === (index?.version ?? 0)) {
    return cur.bvh;
  }
  let bvh: MeshBVH | null = null;
  try {
    // indirect: 形の index を並べ替えない。面の番号（faceIndex）を面の塗り（marks.ts）が使うので、変えてはいけない
    bvh = new MeshBVH(g, { indirect: true });
  } catch (err) {
    console.warn('当たり判定の索引を作れませんでした（全部の三角形を調べます）', err);
  }
  entries.set(g, { bvh, position, positionVersion: versionOf(position), index, indexVersion: index?.version ?? 0 });
  return bvh;
}

/** 索引で調べてよいメッシュか。変形するもの・複数を 1 つで描くもの・raycast を差し替えたもの・描く範囲を絞ったものは標準に任せる */
function canAccelerate(m: THREE.Mesh): boolean {
  const g = m.geometry;
  const position = g?.attributes.position;
  if (!position || m.raycast !== THREE.Mesh.prototype.raycast || Array.isArray(m.material)
    || g.morphAttributes.position || g.drawRange.start !== 0 || g.drawRange.count !== Infinity) {
    return false;
  }
  return (g.index ? g.index.count : position.count) / 3 >= MIN_TRIANGLES;
}

/**
 * root 以下のうち use が true の物に当て、結果を近い順で返す（raycaster.intersectObject と同じ形）。
 * use で外した物は、三角形を調べる前に飛ばす（子はたどる）
 */
export function intersectModel(raycaster: THREE.Raycaster, root: THREE.Object3D, use: (o: THREE.Object3D) => boolean): THREE.Intersection[] {
  const hits: THREE.Intersection[] = [];
  root.traverse((o) => {
    // 面に当てるためのものなので、線や点は調べない
    const m = o as THREE.Mesh;
    if (!m.isMesh || !o.layers.test(raycaster.layers) || !use(o)) {
      return;
    }
    if (canAccelerate(m)) {
      // 外接球に当たらないメッシュは索引も作らない
      const g = m.geometry;
      if (!g.boundingSphere) g.computeBoundingSphere();
      if (g.boundingSphere && !raycaster.ray.intersectsSphere(sphere.copy(g.boundingSphere).applyMatrix4(m.matrixWorld))) {
        return;
      }
      const bvh = m.material ? bvhOf(g) : null;
      if (bvh) {
        bvh.raycastObject3D(m, raycaster, hits);
        return;
      }
    }
    m.raycast(raycaster, hits);
  });
  return hits.sort((a, b) => a.distance - b.distance);
}
