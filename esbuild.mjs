// webview 側（Three.js）を 1 本の JS に束ねる。
// 拡張を CDN に依存させず、オフラインでも動かすため。
import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';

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
fs.mkdirSync('media/occt', { recursive: true });
for (const f of occtFiles) {
  try {
    fs.copyFileSync(path.join('node_modules/occt-import-js/dist', f), path.join('media/occt', f));
  } catch (err) {
    throw new Error(
      `occt-import-js が node_modules にありません。npm install を実行してください（${f}: ${err instanceof Error ? err.message : String(err)}）`,
    );
  }
}

const options = {
  entryPoints: ['src/webview/main.ts'],
  bundle: true,
  format: 'iife',
  target: 'es2020',
  minify: true,
  sourcemap: false,
  outfile: 'media/webview.js',
  logLevel: 'info',
  plugins: [parseWorkerPlugin, cadWorkerPlugin],
};

if (watch) {
  const ctx = await esbuild.context({ ...options, minify: false, sourcemap: 'inline' });
  await ctx.watch();
} else {
  await esbuild.build(options);
}
