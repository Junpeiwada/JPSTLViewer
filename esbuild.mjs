// webview 側（Three.js）を 1 本の JS に束ねる。
// 拡張を CDN に依存させず、オフラインでも動かすため。
import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';

const mac = process.argv.includes('--mac');
const media = mac ? 'out/JPSTLViewer.app/Contents/Resources' : 'media';
const watch = process.argv.includes('--watch');

/**
 * Worker（src/webview/ の entry）を別に束ね、その JS を文字列として main.ts に埋め込むプラグインを作る。
 * main.ts は `import code from '<name>'` で受け取り、blob から Worker を起動する。
 * 別ファイルで配ると webview から読むのに CSP の connect-src が要り、HTML と JS の版ずれにも弱いので、1 本にまとめる
 */
const workerCodePlugin = (name, entry) => ({
  name,
  setup(build) {
    const filter = new RegExp(`^${name}$`);
    build.onResolve({ filter }, (args) => ({ path: args.path, namespace: name }));
    build.onLoad({ filter: /.*/, namespace: name }, async () => {
      const result = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        format: 'iife',
        target: 'es2020',
        minify: !watch,
        write: false,
        metafile: true,
        logLevel: 'warning', // Worker 側の警告・エラーも出す
      });
      return {
        contents: `export default ${JSON.stringify(result.outputFiles[0].text)};`,
        loader: 'js',
        // Worker 側のファイルを直したときも watch で束ね直す
        watchFiles: Object.keys(result.metafile.inputs).map((f) => path.resolve(f)),
      };
    });
  },
});

const parseWorkerPlugin = workerCodePlugin('parse-worker-code', 'src/webview/parseWorker.ts');
const cadWorkerPlugin = workerCodePlugin('cad-worker-code', 'src/webview/cadWorker.ts');

/**
 * occt-import-js（STEP / IGES の読み込み）の本体・wasm・ライセンスを、そのまま media/occt/ に置く。
 * 拡張機能が同梱して配るため。ビルドのたびに（watch でも最初に 1 回）コピーする
 */
const occtFiles = ['occt-import-js.js', 'occt-import-js.wasm', 'license.occt-import-js.txt', 'license.occt.txt'];
fs.mkdirSync(path.join(media, 'occt'), { recursive: true });
for (const f of occtFiles) {
  try {
    fs.copyFileSync(path.join('node_modules/occt-import-js/dist', f), path.join(media, 'occt', f));
  } catch (err) {
    throw new Error(
      `occt-import-js が node_modules にありません。npm install を実行してください（${f}: ${err instanceof Error ? err.message : String(err)}）`,
    );
  }
}

/**
 * glTF の Draco 圧縮と KTX2（Basis）テクスチャのデコーダを、three から media/decoders/ にそのまま置く。
 * webview の DRACOLoader / KTX2Loader が最初に要ったときだけ fetch で読む（webview.js に埋め込むと、使わないパネルまで重くなる）
 */
const decoderFiles = [
  ['node_modules/three/examples/jsm/libs/draco/gltf', 'draco_wasm_wrapper.js'],
  ['node_modules/three/examples/jsm/libs/draco/gltf', 'draco_decoder.wasm'],
  ['node_modules/three/examples/jsm/libs/basis', 'basis_transcoder.js'],
  ['node_modules/three/examples/jsm/libs/basis', 'basis_transcoder.wasm'],
];
fs.mkdirSync(path.join(media, 'decoders'), { recursive: true });
for (const [dir, f] of decoderFiles) {
  fs.copyFileSync(path.join(dir, f), path.join(media, 'decoders', f));
}

const options = {
  entryPoints: ['src/webview/main.ts'],
  bundle: true,
  format: 'iife',
  target: 'es2020',
  minify: true,
  sourcemap: false,
  outfile: path.join(media, 'webview.js'),
  logLevel: 'info',
  plugins: [parseWorkerPlugin, cadWorkerPlugin],
  // three の DRACOLoader / KTX2Loader は読み込んだ時点で new URL('../libs/…', import.meta.url) を作る。
  // IIFE では import.meta が空になり、その new URL が例外を出して webview.js 全体が止まる（3D が何も出ない）。
  // デコーダの場所は setDecoderPath / setTranscoderPath で別に渡すので、ここは例外を出さない URL なら何でもよい
  define: { 'import.meta.url': 'document.baseURI' },
};

if (watch) {
  const ctx = await esbuild.context({ ...options, minify: false, sourcemap: 'inline' });
  await ctx.watch();
} else {
  await esbuild.build(options);
  if (mac) {
    await esbuild.build({ entryPoints: ['macos/bridge.ts'], bundle: true,
      target: 'es2020', outfile: path.join(media, 'bridge.js') });
  }
}
