// glTF（.gltf の JSON・.glb のバイナリ）の拡張側の下ごしらえ。
// webview は拡張のファイルを直接読めないので、.gltf が参照する .bin や画像を拡張側で読んで一緒に送る。
// ここでは「書き込みが済んでいるか」の判定と、参照している外部ファイルの uri の列挙だけを行う（vscode に依存しない）

const GLB_MAGIC = 0x46546c67; // "glTF"（リトルエンディアン）
const CHUNK_JSON = 0x4e4f534a; // "JSON"

export function isGlbData(data: Uint8Array): boolean {
  return data.byteLength >= 12 && new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0, true) === GLB_MAGIC;
}

/** GLB はヘッダの全長、.gltf は JSON として読めるかで、書き込みが済んでいるかを判定する */
export function isCompleteGltf(data: Uint8Array): boolean {
  if (isGlbData(data)) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    return view.getUint32(8, true) === data.byteLength;
  }
  return readJson(data) !== null;
}

interface GltfJson {
  buffers?: { uri?: unknown }[];
  images?: { uri?: unknown }[];
  extensionsUsed?: unknown;
}

/**
 * KTX2（Basis）テクスチャ（KHR_texture_basisu）を使っているか。
 * Basis のトランスコーダ（emscripten の embind）は new Function を使うので、使うファイルのパネルだけ CSP で eval を許す
 */
export function usesBasisTexture(data: Uint8Array): boolean {
  const used = readJson(data)?.extensionsUsed;
  return Array.isArray(used) && used.includes('KHR_texture_basisu');
}

function readJson(data: Uint8Array): GltfJson | null {
  try {
    let text: string;
    if (isGlbData(data)) {
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      if (data.byteLength < 20 || view.getUint32(16, true) !== CHUNK_JSON) {
        return null;
      }
      const len = view.getUint32(12, true);
      if (20 + len > data.byteLength) {
        return null;
      }
      text = new TextDecoder().decode(data.subarray(20, 20 + len));
    } else {
      text = new TextDecoder().decode(data);
    }
    const json = JSON.parse(text) as unknown;
    return json && typeof json === 'object' ? (json as GltfJson) : null;
  } catch {
    return null;
  }
}

/**
 * 参照している外部ファイル（buffers と images の uri）を、JSON に書かれたままの文字列で返す。
 * data: / blob: は埋め込みなので除く。http(s) や絶対パスなど、ファイルの隣から読めないものも除く
 */
export function externalUris(data: Uint8Array): string[] {
  const json = readJson(data);
  if (!json) {
    return [];
  }
  const out = new Set<string>();
  for (const item of [...(json.buffers ?? []), ...(json.images ?? [])]) {
    const uri = item?.uri;
    if (typeof uri !== 'string' || uri === '') continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(uri) || uri.startsWith('/') || uri.startsWith('\\')) continue;
    out.add(uri);
  }
  return [...out];
}

/** JSON の uri（%xx の符号化あり）を、ファイルの隣からの相対パスに直す。直せなければ書かれたまま */
export function uriToRelativePath(uri: string): string {
  try {
    return decodeURIComponent(uri);
  } catch {
    return uri;
  }
}
