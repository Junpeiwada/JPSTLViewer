// STEP / IGES の読み込みを画面なしで確かめる確認用スクリプト。
// 使い方（リポジトリのルートから）: node Tools/CheckCad/check.mjs [--quality coarse|normal|fine] <ファイル…>
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join, basename, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// リポジトリのルート（このスクリプトの 2 つ上）。どこから実行してもここを基準にする
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const USAGE = '使い方: node Tools/CheckCad/check.mjs [--quality coarse|normal|fine] <ファイル.step|.stp|.iges|.igs …>';

// 引数の解釈
const args = process.argv.slice(2);
let quality = 'normal';
const files = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--quality') {
    quality = args[++i];
  } else if (args[i].startsWith('--quality=')) {
    quality = args[i].slice('--quality='.length);
  } else if (args[i].startsWith('-')) {
    console.error(`知らない引数です: ${args[i]}`);
    console.error(USAGE);
    process.exit(2);
  } else {
    files.push(args[i]);
  }
}
if (files.length === 0 || !['coarse', 'normal', 'fine'].includes(quality)) {
  console.error(USAGE);
  process.exit(2);
}

// cad.ts をその場で束ね、data: URL（base64）で読み込む
const out = await build({
  entryPoints: [join(root, 'src/webview/cad.ts')],
  absWorkingDir: root,
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  logLevel: 'silent',
});
const code = out.outputFiles[0].text;
const dataUrl = 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');

let failed = false;
{
  const { occtParams, occtToParsed } = await import(dataUrl);
  const require = createRequire(join(root, 'package.json'));
  const occt = await require('occt-import-js')();
  const params = occtParams(quality);

  for (const file of files) {
    const name = basename(file);
    const ext = extname(file).toLowerCase();
    try {
      let result;
      if (ext === '.step' || ext === '.stp') {
        result = occt.ReadStepFile(readFileSync(file), params);
      } else if (ext === '.iges' || ext === '.igs') {
        result = occt.ReadIgesFile(readFileSync(file), params);
      } else {
        console.warn(`${name}: 警告: 対応していない拡張子のため飛ばしました`);
        continue;
      }
      if (!result || !result.success) throw new Error('読み込みに失敗（success が false）');

      const parsed = occtToParsed(result);
      const pos = parsed.geom.attrs.find((a) => a.name === 'position');
      if (!pos) throw new Error('position 属性がありません');
      const arr = pos.array;
      const tris = arr.length / 9;
      // 外接箱。geom は three の Y 上向きなので main.ts と同じ「x × z × y」の順で出す
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < arr.length; i += 3) {
        for (let k = 0; k < 3; k++) {
          const v = arr[i + k];
          if (v < min[k]) min[k] = v;
          if (v > max[k]) max[k] = v;
        }
      }
      const sx = max[0] - min[0];
      const sy = max[1] - min[1];
      const sz = max[2] - min[2];
      const colorCount = parsed.colors ? parsed.colors.colors.length : 0;
      const partCount = parsed.layers ? parsed.layers.list.length : 1;
      const colorList = parsed.colors ? parsed.colors.colors.slice(0, 8).join(',') + (colorCount > 8 ? ',…' : '') : '';
      console.log(`${name}: ${tris} 三角形 ・ ${sx.toFixed(2)} × ${sz.toFixed(2)} × ${sy.toFixed(2)} mm ・ 色 ${colorCount} ・ 部品 ${partCount}${colorList ? ` ・ ${colorList}` : ''}`);
    } catch (e) {
      failed = true;
      console.log(`${name}: 失敗: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
process.exit(failed ? 1 : 0);
