// モデルのローカル座標（content のローカル。計測 Measure が持つ座標と同じ）と、
// 「ファイルの CAD の軸・mm」の相互変換。three に頼らない純関数（数値の配列を受けて返す）。
//
// 画面に置くときの変換（main.ts の loadModel / loadGltfModel）:
//   STL / 3MF / STEP / 基板 GLB: ファイルの (x, y, z)（Z 上）を rotateX(-90°) で three の (x, z, -y) にし、
//                                 床に接地・中央寄せの移動量 origin を足す
//   glTF: ファイルは Y 上。three の座標は glTF そのまま（root.scale で mm にしてある）に root.position（= origin）を足す。
//         CAD の軸（Z 上）に戻すと (x, -z, y) で、STL と同じ式になる
// どちらも「local = origin + (x, z, -y)」の形なので、式は 1 つで足りる。
// kind は呼び出し側が意図を書き分けるためと、将来どちらかだけ式が変わっても呼び出しを直さずに済むように残している。
// origin は loadModel の shift / loadGltfModel の g.root.position（three のローカル座標・mm）。

export type Vec3 = [number, number, number];
export type AxesKind = 'file' | 'gltf';

/** モデルのローカル座標 → ファイルの CAD の軸・mm */
export function toCad(v: ArrayLike<number>, kind: AxesKind, origin: ArrayLike<number> = [0, 0, 0]): Vec3 {
  const x = v[0] - origin[0];
  const y = v[1] - origin[1];
  const z = v[2] - origin[2];
  switch (kind) {
    case 'file':
    case 'gltf':
      return [x, -z, y];
  }
}

/** ファイルの CAD の軸・mm → モデルのローカル座標 */
export function fromCad(v: ArrayLike<number>, kind: AxesKind, origin: ArrayLike<number> = [0, 0, 0]): Vec3 {
  switch (kind) {
    case 'file':
    case 'gltf':
      return [v[0] + origin[0], v[2] + origin[1], -v[1] + origin[2]];
  }
}

/** 向き（法線・視線の上・方向ベクトル）: モデルのローカル → CAD の軸。origin は足さない（toCad と同じ軸の入れ替え） */
export function dirToCad(v: ArrayLike<number>, kind: AxesKind): Vec3 {
  switch (kind) {
    case 'file':
    case 'gltf':
      return [v[0], -v[2], v[1]];
  }
}

/** 向き: CAD の軸 → モデルのローカル。origin は足さない（fromCad と同じ軸の入れ替え） */
export function dirFromCad(v: ArrayLike<number>, kind: AxesKind): Vec3 {
  switch (kind) {
    case 'file':
    case 'gltf':
      return [v[0], v[2], -v[1]];
  }
}
