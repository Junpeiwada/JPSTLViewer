// 画面の点 → モデル上の点。計測（measure.ts）と印（marks.ts）で共有する。
// 当たった三角形の頂点が近ければそこへ吸着する。隠した部品・当てない物（重ねる層など）は除く。
import * as THREE from 'three';
import { intersectModel } from './raycast';

// ===== 定数 ===========================================================
const SNAP_PX = 10; // クリック位置から画面上でこの距離以内の頂点に吸着する
// ======================================================================

export interface Pick {
  point: THREE.Vector3;   // モデル（content）のローカル座標（mm）
  snapped: boolean;       // 頂点に吸着したか
  object: THREE.Object3D; // 当たったメッシュ
  normal?: THREE.Vector3; // 当たった面の外向きの法線（モデルのローカル）
  faceIndex?: number;     // 当たった三角形の番号
}

export class Picker {
  private readonly raycaster = new THREE.Raycaster();
  private clip: THREE.Plane[] = []; // 断面の平面（ワールド座標）

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly camera: THREE.PerspectiveCamera,
    // モデル全体を入れたグループ。STL は 1 つのメッシュ、glTF は部品ごとのメッシュが入る
    private readonly model: THREE.Object3D,
    // 当てない物（半透明の重ねる層など）を除く
    private readonly pickable: (o: THREE.Object3D) => boolean,
  ) {}

  /** 断面の平面（ワールド座標）。平面の裏側（distanceToPoint < 0）の当たりは飛ばして、その奥の当たりを返す。空の配列で解除 */
  setClip(planes: THREE.Plane[]) {
    this.clip = [...planes];
  }

  /** 画面（クライアント座標 x, y）の下にあるモデル上の点。noSnap なら頂点に吸着しない */
  pick(x: number, y: number, noSnap: boolean): Pick | null {
    const rect = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((x - rect.left) / rect.width) * 2 - 1, -((y - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    // 隠した部品（親が非表示のものも）は調べる前に除く。断面で切った側の当たりは飛ばす
    const hit = intersectModel(this.raycaster, this.model, (o) => this.shown(o)).find((h) => h.face && !this.clipped(h.point));
    if (!hit || !hit.face) {
      return null;
    }
    const local = this.model.worldToLocal(hit.point.clone());
    // 法線は逆転置行列（getNormalMatrix）で直す。非一様の拡縮・鏡像のあるノードでも面に垂直なまま。メッシュ → ワールド → モデルのローカル
    const normal = hit.face.normal
      .clone()
      .applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(hit.object.matrixWorld))
      .applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(this.model.matrixWorld).invert())
      .normalize();
    const base = { object: hit.object, normal, faceIndex: hit.faceIndex ?? undefined };
    if (noSnap) {
      return { point: local, snapped: false, ...base };
    }
    const obj = hit.object as THREE.Mesh;
    const pos = obj.geometry.attributes.position;
    let best: THREE.Vector3 | null = null;
    let bestPx = SNAP_PX;
    for (const i of [hit.face.a, hit.face.b, hit.face.c]) {
      // 当たったメッシュのローカル → ワールド → モデルのローカル
      const v = this.model.worldToLocal(new THREE.Vector3().fromBufferAttribute(pos, i).applyMatrix4(obj.matrixWorld));
      const s = this.toScreen(v);
      if (s) {
        const px = Math.hypot(s.x - (x - rect.left), s.y - (y - rect.top));
        if (px < bestPx) {
          bestPx = px;
          best = v;
        }
      }
    }
    return best ? { point: best, snapped: true, ...base } : { point: local, snapped: false, ...base };
  }

  /** ワールドの点が、どれかの断面の平面の裏側（切り落とされた側）か */
  private clipped(p: THREE.Vector3): boolean {
    return this.clip.some((pl) => pl.distanceToPoint(p) < 0);
  }

  /** 表示されていて、当ててよい物か（自分と親がすべて visible） */
  private shown(o: THREE.Object3D): boolean {
    if (!this.pickable(o)) {
      return false;
    }
    for (let p: THREE.Object3D | null = o; p; p = p.parent) {
      if (!p.visible) return false;
      if (p === this.model) return true;
    }
    return true;
  }

  /** モデルのローカル座標を canvas 上の px に。カメラの後ろなら null */
  private toScreen(local: THREE.Vector3): THREE.Vector2 | null {
    const p = local.clone().applyMatrix4(this.model.matrixWorld).project(this.camera);
    if (p.z < -1 || p.z > 1) {
      return null;
    }
    return new THREE.Vector2(((p.x + 1) / 2) * this.canvas.clientWidth, ((1 - p.y) / 2) * this.canvas.clientHeight);
  }
}
