// glTF（.glb / .gltf）の読み込み。three の GLTFLoader で読み、ファイルに書かれた材質・テクスチャのまま描く。
// STL / 3MF（parse.ts）と違い、テクスチャを扱うのでメインスレッドで読む（Worker では画像を扱いにくい）。
// - 単位: glTF の仕様どおりメートル・Y 上向きとみなし、×1000 で mm にする（three も Y 上向きなので回さない）
// - 部品: シーンの根のノード（1 つだけを包むノードは下へたどる）を部品とし、表示・非表示を切り替えられるようにする
// - 描画の回数を減らすため、部品ごとに同じ材質のメッシュを 1 つにまとめる（組立図はメッシュが数千個になる）
// - 圧縮は meshopt（webview.js に同梱）・Draco・KTX2（Basis）に対応。Draco / KTX2 のデコーダは media/decoders/ から fetch で読む
// - アニメーション・ライト・カメラは使わない（静止した姿で見せる）
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const MM_PER_M = 1000;

// meshopt の展開器は読み込んだ時点で WebAssembly を用意し始める。CSP で止められても（古い HTML など）
// 捕まえ損ねたエラーとして画面に出さない。meshopt 圧縮のファイルを開いたときだけ読み込みの失敗として出る
MeshoptDecoder.ready.catch(() => {});

// Draco / KTX2 のデコーダのフォルダ（末尾は /）。拡張が webview.js の script タグに data-decoders で付ける。
// document.currentScript は webview.js を実行している間しか取れないので、読み込んだ時点で覚えておく
const DECODERS = (document.currentScript as HTMLScriptElement | null)?.dataset.decoders ?? '';

// どちらも作るだけでは何も読まない。圧縮されたファイルを開いて初めてデコーダを fetch し、Worker を起こす。
// デコーダの読み込みと Worker は使い回したいので、一度作ったら捨てない
let dracoLoader: DRACOLoader | undefined;
let ktx2Loader: KTX2Loader | undefined;

function decoders(renderer: THREE.WebGLRenderer) {
  dracoLoader ??= new DRACOLoader().setDecoderPath(DECODERS);
  // KTX2 は GPU が扱える圧縮形式（ASTC・BC・ETC など）へ変換するので、renderer で対応を調べる
  ktx2Loader ??= new KTX2Loader().setTranscoderPath(DECODERS).detectSupport(renderer);
  return { draco: dracoLoader, ktx2: ktx2Loader };
}

/** CSP で new Function が許されているか（Worker は文書の CSP を引き継ぐので、ここで分かる） */
function evalAllowed(): boolean {
  try {
    new Function('');
    return true;
  } catch {
    return false;
  }
}

/** KTX2（Basis）テクスチャ（KHR_texture_basisu）を使っているか。GLB は JSON のチャンク、.gltf は全体を JSON として読む */
function usesBasisTexture(data: Uint8Array): boolean {
  try {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let text: string;
    if (data.byteLength >= 20 && view.getUint32(0, true) === 0x46546c67) {
      const len = view.getUint32(12, true);
      text = new TextDecoder().decode(data.subarray(20, Math.min(20 + len, data.byteLength)));
    } else {
      text = new TextDecoder().decode(data);
    }
    const used = (JSON.parse(text) as { extensionsUsed?: unknown }).extensionsUsed;
    return Array.isArray(used) && used.includes('KHR_texture_basisu');
  } catch {
    return false;
  }
}

export interface GltfPart {
  key: string;   // 隠した部品を覚えるときの名前（同じ名前があれば #2, #3 … を付ける）
  label: string;
  object: THREE.Object3D;
}

export interface GltfModel {
  root: THREE.Group;     // 呼び出し側で置く。scale は mm にしてある
  parts: GltfPart[];
  meshes: THREE.Mesh[];  // 材質を差し替える対象（userData.fileMaterial に元の材質）
  triangles: number;
  textured: boolean;     // テクスチャを使う材質があるか
}

/**
 * GLB / .gltf を読む。resources は .gltf（まれに .glb）が参照する外部ファイルで、キーは JSON に書かれた uri のまま
 */
export async function loadGltf(
  data: Uint8Array,
  resources: Record<string, Uint8Array> | undefined,
  renderer: THREE.WebGLRenderer,
): Promise<GltfModel> {
  const urls = new Map<string, string>();
  for (const [uri, bytes] of Object.entries(resources ?? {})) {
    urls.set(uri, URL.createObjectURL(new Blob([bytes as BlobPart])));
  }
  const manager = new THREE.LoadingManager();
  // GLTFLoader は uri をそのまま（path は空）読みに行くので、拡張から届いた中身の blob に差し替える
  manager.setURLModifier((url) => urls.get(url) ?? urls.get(safeDecode(url)) ?? url);
  // Basis のトランスコーダ（embind）は Worker の中で new Function を使う。CSP で禁じられていると Worker の中で黙って止まり、
  // 読み込みがいつまでも返らない。eval を許すのは KTX2 を使うファイルのパネルだけ（拡張が判断）なので、ここで先に断る
  if (usesBasisTexture(data) && !evalAllowed()) {
    throw new Error('KTX2（Basis）テクスチャを展開できません: このパネルでは展開に要るスクリプトの実行が許されていません。タブを開き直してください');
  }
  const { draco, ktx2 } = decoders(renderer);
  const loader = new GLTFLoader(manager).setMeshoptDecoder(MeshoptDecoder).setDRACOLoader(draco).setKTX2Loader(ktx2);
  const buffer = (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
    ? data.buffer
    : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)) as ArrayBuffer;
  let gltf;
  try {
    gltf = await loader.parseAsync(buffer, '');
  } catch (err) {
    throw new Error(explain(err));
  } finally {
    for (const u of urls.values()) URL.revokeObjectURL(u);
  }

  const scene = gltf.scene;
  // ファイルのライト・カメラは使わない（照明はビューアのものでそろえる）
  const drop: THREE.Object3D[] = [];
  scene.traverse((o) => {
    if ((o as THREE.Light).isLight || (o as THREE.Camera).isCamera) drop.push(o);
  });
  for (const o of drop) o.removeFromParent();

  const root = new THREE.Group();
  root.add(scene);
  root.scale.setScalar(MM_PER_M);
  root.updateMatrixWorld(true);

  const parts = findParts(scene);
  for (const p of parts) mergeByMaterial(p.object);
  root.updateMatrixWorld(true);

  const meshes: THREE.Mesh[] = [];
  let triangles = 0;
  let textured = false;
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.userData.fileMaterial = mesh.material;
    meshes.push(mesh);
    const g = mesh.geometry;
    const count = g.index ? g.index.count : (g.attributes.position?.count ?? 0);
    triangles += Math.floor(count / 3) * ((mesh as THREE.InstancedMesh).isInstancedMesh ? (mesh as THREE.InstancedMesh).count : 1);
    for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      if ((m as THREE.MeshStandardMaterial).map) textured = true;
    }
  });
  if (meshes.length === 0) throw new Error('glTF に表示できるメッシュがありません');
  return { root, parts, meshes, triangles, textured };
}

/** 部品の一覧。1 つだけを包むノードは下へたどり、子が 2 つ以上になったところの子を部品とする */
function findParts(scene: THREE.Object3D): GltfPart[] {
  let node = scene;
  while (node.children.length === 1 && !(node as THREE.Mesh).isMesh) {
    node = node.children[0];
  }
  const objects = node.children.length >= 2 && !(node as THREE.Mesh).isMesh ? node.children.slice() : [node];
  const seen = new Map<string, number>();
  return objects.map((object, i) => {
    const base = object.name || `名前なし ${i + 1}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const label = n === 1 ? base : `${base} #${n}`;
    return { key: `part:${label}`, label, object };
  });
}

/**
 * part の下の葉のメッシュを、材質と頂点属性の組が同じものどうし 1 つにまとめる（変換は焼き込む）。
 * スキン・モーフ・インスタンス・材質の配列・裏返しの変換（面の向きが反転する）のメッシュはそのまま残す
 */
function mergeByMaterial(part: THREE.Object3D) {
  const inv = part.matrixWorld.clone().invert();
  const groups = new Map<string, THREE.Mesh[]>();
  part.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (o === part || !mesh.isMesh || mesh.children.length > 0) return;
    if ((mesh as THREE.SkinnedMesh).isSkinnedMesh || (mesh as THREE.InstancedMesh).isInstancedMesh) return;
    if (Array.isArray(mesh.material)) return;
    const g = mesh.geometry;
    if (Object.keys(g.morphAttributes).length > 0 || g.groups.length > 0) return;
    if (mesh.matrixWorld.determinant() <= 0) return;
    const attrs = Object.keys(g.attributes).sort().map((k) => `${k}${g.attributes[k].itemSize}`).join(',');
    const key = `${mesh.material.uuid}|${attrs}|${g.index ? 'i' : 'n'}`;
    let list = groups.get(key);
    if (!list) groups.set(key, (list = []));
    list.push(mesh);
  });
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const geoms = list.map((mesh) => {
      const src = mesh.geometry;
      const g = new THREE.BufferGeometry();
      for (const [name, attr] of Object.entries(src.attributes)) {
        g.setAttribute(name, toFloat(attr as THREE.BufferAttribute | THREE.InterleavedBufferAttribute));
      }
      if (src.index) g.setIndex(src.index.clone());
      g.applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, mesh.matrixWorld));
      return g;
    });
    const merged = mergeGeometries(geoms, false);
    if (!merged) continue; // まとめられなかった（属性の組が合わない等）ときは元のまま
    const mesh = new THREE.Mesh(merged, list[0].material);
    mesh.name = list[0].name;
    part.add(mesh);
    for (const m of list) m.removeFromParent();
  }
}

/** 量子化（整数・正規化）やインターリーブの属性を、変換を焼き込める素の float の属性にする */
function toFloat(attr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute): THREE.BufferAttribute {
  const n = attr.count;
  const size = attr.itemSize;
  const out = new Float32Array(n * size);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < size; c++) out[i * size + c] = attr.getComponent(i, c);
  }
  return new THREE.BufferAttribute(out, size);
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** GLTFLoader の英語のエラーを、分かる範囲で言い換える */
function explain(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/draco_|basis_transcoder/.test(msg)) return `Draco / KTX2 のデコーダ（media/decoders）を読めません: ${msg}`;
  if (/WebAssembly|wasm/i.test(msg)) return `meshopt 圧縮の展開に失敗しました: ${msg}`;
  if (/KTX2Loader/.test(msg)) return `KTX2（Basis）テクスチャを展開できません: ${msg}`;
  if (/Failed to load buffer/.test(msg)) return `参照しているバッファ（.bin）を読めません: ${msg}`;
  if (/Unexpected token|JSON/.test(msg)) return `glTF の JSON が壊れています: ${msg}`;
  if (/asset\.version|Unsupported asset/.test(msg)) return `対応していない glTF の版です（glTF 2.0 だけ読めます）: ${msg}`;
  return msg;
}

/**
 * 断面の切り口を計算するための、表示中の三角形の一覧（space のローカル座標。3 頂点ずつ）と、三角形ごとの部品の番号。
 * 1 つの立体が材質ごとに別のメッシュに分かれていても輪郭が閉じるよう、メッシュではなく部品でまとめる。
 * スキン・モーフは変形前の形で数える
 */
export function collectTriangles(model: GltfModel, space: THREE.Object3D): { positions: Float32Array; groupOf: Uint32Array } {
  space.updateMatrixWorld(true);
  const toSpace = space.matrixWorld.clone().invert();
  const partIndex = new Map(model.parts.map((p, i) => [p.object, i]));
  const jobs: { mesh: THREE.Mesh; matrix: THREE.Matrix4; part: number; corners: number }[] = [];
  let triangles = 0;
  for (const mesh of model.meshes) {
    let part = 0;
    let shown = true;
    for (let o: THREE.Object3D | null = mesh; o && o !== space; o = o.parent) {
      shown &&= o.visible;
      part = partIndex.get(o) ?? part;
    }
    const pos = mesh.geometry.attributes.position;
    if (!shown || !pos) continue;
    const corners = Math.floor((mesh.geometry.index?.count ?? pos.count) / 3) * 3;
    const matrix = new THREE.Matrix4().multiplyMatrices(toSpace, mesh.matrixWorld);
    const instanced = mesh as THREE.InstancedMesh;
    const copies = instanced.isInstancedMesh ? instanced.count : 1;
    for (let i = 0; i < copies; i++) {
      const m = matrix.clone();
      if (instanced.isInstancedMesh) {
        const local = new THREE.Matrix4();
        instanced.getMatrixAt(i, local);
        m.multiply(local);
      }
      jobs.push({ mesh, matrix: m, part, corners });
      triangles += corners / 3;
    }
  }
  const positions = new Float32Array(triangles * 9);
  const groupOf = new Uint32Array(triangles);
  const v = new THREE.Vector3();
  let t = 0;
  for (const { mesh, matrix, part, corners } of jobs) {
    const pos = mesh.geometry.attributes.position;
    const index = mesh.geometry.index;
    const mirrored = matrix.determinant() < 0; // 鏡像の変換は面の向きが裏返るので、頂点の順を直す
    for (let c = 0; c < corners; c += 3, t++) {
      groupOf[t] = part;
      for (let k = 0; k < 3; k++) {
        const corner = c + (mirrored ? 2 - k : k);
        v.fromBufferAttribute(pos, index ? index.getX(corner) : corner).applyMatrix4(matrix).toArray(positions, t * 9 + k * 3);
      }
    }
  }
  return { positions, groupOf };
}

/** 読み込んだ glTF のジオメトリ・材質・テクスチャを捨てる */
export function disposeGltf(model: GltfModel) {
  const mats = new Set<THREE.Material>();
  model.root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry.dispose();
    const file = mesh.userData.fileMaterial as THREE.Material | THREE.Material[] | undefined;
    for (const m of [mesh.material, file].flat()) if (m) mats.add(m);
  });
  for (const m of mats) {
    for (const v of Object.values(m)) {
      if (v && (v as THREE.Texture).isTexture) (v as THREE.Texture).dispose();
    }
    m.dispose();
  }
  model.root.removeFromParent();
}
