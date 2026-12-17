// Claude が Bash から 1 行で、開いているビューアへ命令（印・カメラ・部品の表示・撮影）を送って結果を受け取る道具。
// 命令を <置き場>/inbox/<id>.json に書き、<置き場>/outbox/<id>.json（結果）を待って標準出力に 1 行で出す。
//
// 使い方:
//   node Tools/Pointing/send.mjs --workspace <ワークスペース> --file <相対パス> [--dir _temp/pointing] [--timeout 30] [短い書き方…] ['<ops の JSON 配列>']
//
// 短い書き方（複数回可。書いた順に ops になる）:
//   --mark x,y,z [文字]        印を 1 つ（続けて書いた --mark は 1 つの marks の op にまとめ、最初の --mark の位置に置く。
//                              --clear-marks をはさむと、そこから新しい marks の op になる）。
//                              `[` で始まる JSON の配列と読める文字は印の文字にできない（JSON の ops で書く）
//   --keep-marks               すべての --mark のまとまりを「今ある印に足す」にする（既定は置き換え。--mark が要る）
//   --clear-marks              Claude の印をすべて消す
//   --look x,y,z --from dx,dy,dz [--dist 数値]   注視点と、そこから見てカメラのある向き
//   --fit                      全体が収まる位置に戻す
//   --hide 名前 / --show 名前 / --only 名前       部品の表示切り替え（カンマ区切り可）
//   --shot                     画面を撮る（画像のパスを標準エラーに出す）
//   --get                      カメラ・部品・ユーザーの描き込みを取る
// 値を取る引数は `--timeout=3` の形でも書ける。-h / --help で使い方を出す。
// 位置引数の JSON の ops は、短い書き方の後ろに足す（書いた位置に関係なく最後）。
//
// 例:
//   node Tools/Pointing/send.mjs --workspace ../3DPrint --file wall_hook/stl/wall_hook.stl --mark 0,0,0 原点 --shot
//   node Tools/Pointing/send.mjs --file a.stl --look 0,0,0 --from 1,-1,1 --shot
//   node Tools/Pointing/send.mjs --file a.stl '[{"op":"fit"},{"op":"get"}]'
//
// 終了コード: 0＝成功（ok: true）／1＝ビューアが失敗を返した／2＝引数の誤り・時間切れ・置き場に書けない・中断
//
// 既定の --timeout が 30 秒なのは、拡張側の時間切れ（20 秒）より長くして、拡張が返す理由を受け取れるようにするため。
import { existsSync, mkdirSync, writeFileSync, renameSync, readFileSync, unlinkSync, statSync, realpathSync } from 'node:fs';
import { resolve, relative, join, isAbsolute, sep, dirname, basename } from 'node:path';

const USAGE = '使い方: node Tools/Pointing/send.mjs --workspace <ワークスペース> --file <相対パス> [--dir _temp/pointing] [--timeout 30] [--mark x,y,z 文字] [--keep-marks] [--clear-marks] [--look x,y,z --from dx,dy,dz [--dist 数値]] [--fit] [--hide 名前] [--show 名前] [--only 名前] [--shot] [--get] [\'<ops の JSON 配列>\']';

function fail(msg) {
  console.error(msg);
  console.error(USAGE);
  process.exit(2);
}

// USAGE を付けずに終了コード 2 で終わる（置き場の問題など、引数の書き方ではないとき）
function failPlain(msg) {
  console.error(msg);
  process.exit(2);
}

function vec3(s, name) {
  const parts = String(s ?? '').split(',').map((t) => t.trim());
  const v = parts.map((t) => (t === '' ? NaN : Number(t)));
  if (v.length !== 3 || v.some((n) => !Number.isFinite(n))) fail(`${name} は x,y,z の 3 つの数値で指定してください: ${s}`);
  return v;
}

function names(s) {
  return String(s).split(',').map((t) => t.trim()).filter(Boolean);
}

// 文字列が `[` で始まる JSON の配列として読めるか
function looksLikeJsonArray(s) {
  if (!s.startsWith('[')) return false;
  try { return Array.isArray(JSON.parse(s)); } catch { return false; }
}

// 存在する一番近い親の実名に、残りをつなげたパス（これから作るフォルダの実体の位置を見る）
function realOfPossible(p) {
  const rest = [];
  let cur = p;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    rest.unshift(basename(cur));
    cur = parent;
  }
  return join(realpathSync.native(cur), ...rest);
}

const isOutside = (rel) => rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel);

// ---- 引数の解釈 ----
const args = process.argv.slice(2);
const VALUE_ARGS = new Set(['--workspace', '--file', '--dir', '--timeout', '--mark', '--look', '--from', '--dist', '--hide', '--show', '--only']);
let workspace = process.cwd();
let file = null;
let dir = '_temp/pointing';
let timeout = 30;
let json = null;
const ops = [];
const marksOps = [];      // --mark をまとめた marks の op（--clear-marks のたびに新しくなる）
let marksOp = null;       // 今まとめている marks の op（最初の --mark の位置に置く）
let keepMarks = false;
let partsOp = null;       // 直前が parts の op なら、そこへまとめる
let look = null;          // 直前の --look の camera の op（--from 待ち）

const pushParts = (key, value) => {
  if (!(partsOp && ops[ops.length - 1] === partsOp)) {
    partsOp = { op: 'parts' };
    ops.push(partsOp);
  }
  partsOp[key] = [...(partsOp[key] ?? []), ...names(value)];
};

for (let i = 0; i < args.length; i++) {
  let a = args[i];
  let inline = null;
  const m = /^(--[^=]+)=([\s\S]*)$/.exec(a);
  if (m && VALUE_ARGS.has(m[1])) {
    a = m[1];
    inline = m[2];
  }
  // 値を取る引数の値（`--` で始まるものは別の引数の取り違えとしてエラー）
  const val = () => {
    let v;
    if (inline !== null) v = inline;
    else {
      if (i + 1 >= args.length) fail(`${a} に値がありません`);
      v = args[++i];
    }
    if (v.startsWith('--')) fail(`${a} の値が別の引数に見えます: ${v}`);
    return v;
  };

  if (a === '-h' || a === '--help') {
    console.log(USAGE);
    process.exit(0);
  } else if (a === '--workspace') workspace = val();
  else if (a === '--file') file = val();
  else if (a === '--dir') dir = val();
  else if (a === '--timeout') {
    const v = val();
    timeout = v.trim() === '' ? NaN : Number(v);
    if (!Number.isFinite(timeout) || !(timeout > 0)) fail(`--timeout は正の数で指定してください: ${v}`);
  } else if (a === '--mark') {
    const at = vec3(val(), '--mark');
    let text;
    // 次が `--` で始まらず、JSON の配列でもなければ印の文字
    if (i + 1 < args.length && !args[i + 1].startsWith('--') && !looksLikeJsonArray(args[i + 1])) text = args[++i];
    if (!marksOp) {
      marksOp = { op: 'marks', set: [], replace: true };
      marksOps.push(marksOp);
      ops.push(marksOp);
    }
    marksOp.set.push(text === undefined ? { kind: 'point', at } : { kind: 'point', at, text });
  } else if (a === '--keep-marks') keepMarks = true;
  else if (a === '--clear-marks') {
    marksOp = null;
    ops.push({ op: 'marks', set: [], replace: true });
  } else if (a === '--look') {
    look = { op: 'camera', target: vec3(val(), '--look'), dir: null };
    ops.push(look);
  } else if (a === '--from') {
    if (!look) fail('--from は --look とセットで使います');
    const dv = vec3(val(), '--from');
    if (dv.every((n) => n === 0)) fail('--from は長さ 0 の向きにできません: 0,0,0');
    look.dir = dv;
  } else if (a === '--dist') {
    if (!look) fail('--dist は --look とセットで使います');
    const v = val();
    const dd = v.trim() === '' ? NaN : Number(v);
    if (!(dd > 0) || !Number.isFinite(dd)) fail(`--dist は正の数で指定してください: ${v}`);
    look.dist = dd;
  } else if (a === '--fit') ops.push({ op: 'fit' });
  else if (a === '--hide') pushParts('hide', val());
  else if (a === '--show') pushParts('show', val());
  else if (a === '--only') pushParts('only', val());
  else if (a === '--shot') ops.push({ op: 'screenshot' });
  else if (a === '--get') ops.push({ op: 'get' });
  else if (!a.startsWith('[')) fail(`知らない引数です: ${a}`);
  else if (json === null) json = a;
  else fail(`位置引数は ops の JSON 配列 1 つだけです: ${a}`);
}

if (!file) fail('--file は必須です');
if (keepMarks && marksOps.length === 0) fail('--keep-marks には --mark が要ります');
if (keepMarks) for (const op of marksOps) op.replace = false;
for (const op of ops) if (op.op === 'camera' && !op.dir) fail('--look には --from dx,dy,dz が必要です');
if (json !== null) {
  let extra;
  try { extra = JSON.parse(json); } catch (e) { fail(`ops の JSON を解析できません: ${e.message}`); }
  if (!Array.isArray(extra)) fail('ops の JSON は配列で指定してください');
  ops.push(...extra);
}
if (ops.length === 0) fail('命令がありません');

// ---- ワークスペースとファイル（実名・実体で判定する） ----
const ws = resolve(workspace);
if (!existsSync(ws) || !statSync(ws).isDirectory()) fail(`ワークスペースが見つかりません: ${ws}`);
const wsReal = realpathSync.native(ws);
const abs = resolve(ws, file);
if (!existsSync(abs)) fail(`ファイルが見つかりません: ${abs}`);
const absReal = realpathSync.native(abs);
const rel = relative(wsReal, absReal);
if (rel === '' || isOutside(rel)) fail(`ファイルがワークスペースの外です: ${abs}`);
if (!statSync(absReal).isFile()) fail(`ファイルではありません: ${abs}`);
const relPosix = rel.split(sep).join('/');

// ---- 置き場と命令の書き出し ----
const base = resolve(ws, dir);
{
  let baseRel;
  try { baseRel = relative(wsReal, realOfPossible(base)); } catch (e) { failPlain(`置き場に書けません: ${base}（${e.message}）`); }
  if (isOutside(baseRel)) failPlain(`置き場がワークスペースの外です: ${base}`);
}
const inbox = join(base, 'inbox');
const outbox = join(base, 'outbox');

const pad = (n, w = 2) => String(n).padStart(w, '0');
const d = new Date();
const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
let rnd = '';
for (let i = 0; i < 4; i++) rnd += chars[Math.floor(Math.random() * chars.length)];
const id = `p${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${rnd}`;

const tmp = join(inbox, `.${id}.tmp`);
const cmdPath = join(inbox, `${id}.json`);
const resPath = join(outbox, `${id}.json`);

// 中断（Ctrl-C・kill）されたら、inbox に残した自分の命令を消す（あとで VSCode を開いたときに古い命令が走らないように）
const cleanup = () => {
  for (const p of [cmdPath, tmp]) {
    try { unlinkSync(p); } catch { /* 無い・既に読まれた */ }
  }
};
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    cleanup();
    console.error('中断しました。送った命令は取り消しました');
    process.exit(2);
  });
}

try {
  const baseIsNew = !existsSync(base);
  mkdirSync(inbox, { recursive: true });
  mkdirSync(outbox, { recursive: true });
  if (baseIsNew && !existsSync(join(base, '.gitignore'))) writeFileSync(join(base, '.gitignore'), '*\n');
  writeFileSync(tmp, JSON.stringify({ id, file: relPosix, ops }));
  renameSync(tmp, cmdPath);
} catch (e) {
  cleanup();
  failPlain(`置き場に書けません: ${base}（${e.message}）`);
}

// ---- 結果を待つ ----
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 結果を読む。まだ無い・書きかけなら null。解析できたがオブジェクトでないときは終了コード 2
function readResult() {
  if (!existsSync(resPath)) return null;
  let value;
  try {
    value = JSON.parse(readFileSync(resPath, 'utf8'));
  } catch {
    return null; // 書きかけ。次の周でもう一度
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) failPlain(`結果を読めません: ${resPath}`);
  return value;
}

const deadline = Date.now() + timeout * 1000;
let result = null;
while (Date.now() < deadline) {
  result = readResult();
  if (result) break;
  await sleep(100);
}
if (!result) result = readResult(); // 期限ぎりぎりに出た結果を拾う

if (!result) {
  const unclaimed = existsSync(cmdPath);
  if (unclaimed) {
    try { unlinkSync(cmdPath); } catch { /* 既に読まれた */ }
    console.error('ビューアが命令を受け取りません。VSCode でこのワークスペースを開いているか、JP STL Viewer が入っているか、置き場（設定 jpstlviewer.pointingDir）が --dir と同じか確かめてください');
  } else {
    console.error('命令は拡張が受け取りましたが、時間内に結果が返りませんでした（実行されている可能性があります。同じ命令を送り直す前に画面を確かめてください）');
  }
  process.exitCode = 2;
} else {
  // process.exit() は標準出力がパイプのとき大きな結果を途中で切るので、自然に終わらせる
  console.log(JSON.stringify(result));
  if (result.screenshot) console.error(`画像: ${resolve(base, result.screenshot)}`);
  if (result.ok === true) process.exitCode = 0;
  else {
    console.error(`失敗: ${result.error ?? '理由は不明です'}`);
    process.exitCode = 1;
  }
}
