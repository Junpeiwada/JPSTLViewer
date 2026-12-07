// STEP / IGES の読み込みを画面の裏（Worker）で走らせる。
// main.ts が blob に「occt-import-js の出力 → この Worker の JS」の順で連結して起動するので、
// 実行時にはグローバルに occtimportjs 関数がある（document・require・importScripts には頼らない）
import { occtParams, occtToParsed } from './cad';
import type { CadKind, CadQuality, OcctParams, OcctResult } from './cad';
import type { GeomData, ParsedModel } from './parse';

export type CadWorkerRequest =
  | { type: 'init'; wasm: Uint8Array }
  | { type: 'parse'; id: number; data: Uint8Array; kind: CadKind; quality: CadQuality };

export interface CadWorkerResponse {
  id: number;
  model?: ParsedModel;
  error?: string;
}

interface Occt {
  ReadStepFile(content: Uint8Array, params: OcctParams | null): OcctResult;
  ReadIgesFile(content: Uint8Array, params: OcctParams | null): OcctResult;
}

declare const occtimportjs: (module?: { wasmBinary?: ArrayBuffer | Uint8Array }) => Promise<Occt>;

const ctx = self as unknown as {
  onmessage: ((e: MessageEvent<CadWorkerRequest>) => void) | null;
  postMessage(msg: unknown, transfer?: Transferable[]): void;
};

/** init で始めた初期化。parse はこれを待つ */
let occtPromise: Promise<Occt> | null = null;

/** 写さずに手渡しできる配列の中身（同じバッファは 1 度だけ）。parse.ts の値を import すると three が入るので自前で集める */
function collectBuffers(p: ParsedModel): ArrayBuffer[] {
  const set = new Set<ArrayBuffer>();
  const add = (v: ArrayBufferView | null | undefined) => {
    if (v && v.buffer instanceof ArrayBuffer) {
      set.add(v.buffer);
    }
  };
  const addGeom = (d: GeomData) => {
    d.attrs.forEach((a) => add(a.array));
    add(d.index);
  };
  addGeom(p.geom);
  add(p.colors?.faceColor);
  if (p.overlay) {
    addGeom(p.overlay.geom);
    add(p.overlay.faceColor);
  }
  add(p.layers?.face);
  add(p.layers?.overlayFace);
  return [...set];
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

ctx.onmessage = async (e) => {
  const req = e.data;
  if (req.type === 'init') {
    try {
      occtPromise = occtimportjs({ wasmBinary: req.wasm });
    } catch (err) {
      // その場で投げられた例外も、parse のときに本当の原因として返す
      occtPromise = Promise.reject(err);
    }
    // 失敗は parse のときに返すので、ここでは未処理の拒否にならないよう握っておく
    occtPromise.catch(() => undefined);
    return;
  }
  const { id, data, kind, quality } = req;
  if (!occtPromise) {
    ctx.postMessage({ id, error: 'occt の初期化に失敗しました: 初期化が始まっていません' } satisfies CadWorkerResponse);
    return;
  }
  let occt: Occt;
  try {
    occt = await occtPromise;
  } catch (err) {
    ctx.postMessage({ id, error: `occt の初期化に失敗しました: ${messageOf(err)}` } satisfies CadWorkerResponse);
    return;
  }
  try {
    const params = occtParams(quality);
    const result = kind === 'iges' ? occt.ReadIgesFile(data, params) : occt.ReadStepFile(data, params);
    if (!result.success) {
      ctx.postMessage({
        id,
        error: kind === 'iges' ? 'IGES として読めませんでした' : 'STEP として読めませんでした',
      } satisfies CadWorkerResponse);
      return;
    }
    const model = occtToParsed(result);
    ctx.postMessage({ id, model } satisfies CadWorkerResponse, collectBuffers(model));
  } catch (err) {
    ctx.postMessage({ id, error: messageOf(err) } satisfies CadWorkerResponse);
  }
};
