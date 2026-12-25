import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { externalUris } from './gltfResources';
import { NoteData, formatNote } from './pointNote';

// 指示モードの通り道（拡張側）。Claude とビューアは、ワークスペースの置き場（既定 _temp/pointing）のファイルでやり取りする。
//   命令: <置き場>/inbox/<id>.json（Claude が書く）→ 拡張が改名（inbox/.<id>.taken）で取って読み、宛先のパネルへ送る
//   結果: <置き場>/outbox/<id>.json（撮った画面は <id>.png）。新しい順に OUTBOX_KEEP 件だけ残す
// 宛先のパネルを決めて送る処理は extension.ts にあり、ここは「置き場の解決・見張り・検査・結果の書き出し・掃除」だけを持つ。

/** 命令の id と結果のファイル名に使える文字（パスの区切りや .. を入れさせないため） */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_DIR = '_temp/pointing';
// outbox に残す件数（json と png の組を 1 件と数える）
const OUTBOX_KEEP = 20;
// 書きかけの JSON を読んだときの読み直しまでの間隔（書く側は一時名→改名で書くが、念のため 1 回だけ待つ）
const REPARSE_DELAY_MS = 200;
// 置き場の中で拡張が作る・触る名前
const INBOX = 'inbox';
const OUTBOX = 'outbox';
const LATEST = 'latest';
// 「Claude に送る」で書くファイル名（latest/ と日時のフォルダの両方に同じ名前で置く）
const NOTE_NAME = 'note.md';
const VIEW_NAME = 'view.png';
// webview から届く画像の大きさの上限（長辺 1600 px の PNG なら数 MB。外からの入力なので上限を付ける）
const MAX_VIEW_BYTES = 30 * 1024 * 1024;
// 前の版（git show）の上限と時間切れ
const GIT_MAX_BYTES = 200 * 1024 * 1024;
const GIT_TIMEOUT_MS = 15000;
// これに満たない残り時間では git を呼ばない（呼んでも間に合わない）
const GIT_MIN_BUDGET_MS = 1000;
// 見張りを始めたとき inbox に残っていた命令のうち、この時間以内に書かれたものは実行し、より古いものは捨てる
const STALE_MS = 30000;
// 命令を取った印（inbox/.<id>.taken）。改名で取れたウィンドウだけが実行する
const TAKEN_EXT = '.taken';
const TAKEN_NAME = /^\..*\.taken$/;
// outbox の掃除の対象にする名前（拡張が書く id の形 ＋ .json / .png）
const OUTBOX_NAME = /^([A-Za-z0-9_-]{1,64})\.(json|png)$/;
// 命令の印・面の text の文字数の上限（webview の markStore の text・memo・part と同じ）
const MAX_TEXT = 1000;
// Claude の印の正本（workspaceState）の上限。1 ファイルの件数・覚えるファイルの数・全体の JSON の大きさ
export const MAX_CLAUDE_MARKS_PER_FILE = 200;
export const MAX_CLAUDE_MARK_FILES = 50;
export const MAX_CLAUDE_MARKS_BYTES = 1024 * 1024;

// 拡張がビューアで開ける拡張子（package.json の customEditors と同じ）
const SUPPORTED_EXT = /\.(stl|3mf|glb|gltf|step|stp|iges|igs|kicad_pcb)$/i;

// ===== 約束の型（実装計画-指示モード.md の「約束」と同じ） =====

export type Vec3 = [number, number, number];

export interface ClaudeMark {
  kind: 'point' | 'segment' | 'box' | 'face';
  at?: Vec3;
  to?: Vec3;
  min?: Vec3;
  max?: Vec3;
  normal?: Vec3;
  text?: string;
}

export type PointOp =
  | { op: 'marks'; set: ClaudeMark[]; replace?: boolean }
  | { op: 'camera'; target: Vec3; dir: Vec3; up?: Vec3; dist?: number }
  | { op: 'fit' }
  | { op: 'parts'; hide?: string[]; show?: string[]; only?: string[] }
  | { op: 'screenshot' }
  | { op: 'get' }
  | { op: 'face'; at: Vec3; normal?: Vec3; text?: string }
  | { op: 'section'; axis: 'x' | 'y' | 'z'; at: number | null; from?: number | null }
  | { op: 'ghost'; ref: string | null };

export interface PointCommand {
  id: string;
  file: string;
  ops: PointOp[];
}

export interface PointResult {
  id: string;
  ok: boolean;
  error?: string;
  file: string;
  panel: string;
  // 裏のタブ宛ての「印だけ」の命令。表に出たとき描く（いまは画面に出ていない）
  deferred?: boolean;
  screenshot?: string;
  camera?: { pos: Vec3; target: Vec3; up: Vec3 };
  parts?: { name: string; visible: boolean }[];
  marks?: unknown[];
  // get のとき: 全体への指示・断面（無ければ null）
  memo?: string;
  section?: { axis: 'x' | 'y' | 'z'; at: number | null; from?: number | null } | null;
}

/** 「Claude に送る」で writeNote に渡す内容（file・image・kind は writeNote が決める） */
export type NoteInput = Omit<NoteData, 'file' | 'image' | 'kind'>;

export interface NoteResult {
  ok: boolean;
  // latest/note.md のワークスペースフォルダからの相対パス
  path?: string;
  error?: string;
}

/** 宛先に届けた結果（extension.ts が返し、書き出しはここがする） */
export interface PointOutcome {
  ok: boolean;
  error?: string;
  panel?: string;
  deferred?: boolean;
  png?: Uint8Array;
  camera?: PointResult['camera'];
  parts?: PointResult['parts'];
  marks?: unknown[];
  memo?: string;
  section?: PointResult['section'];
}

// ===== VSCode に頼らない部分（検査・パスの解決） =====

export function isValidId(id: unknown): id is string {
  return typeof id === 'string' && ID_PATTERN.test(id);
}

/** この拡張が開ける拡張子か */
export function isSupportedFile(file: string): boolean {
  return SUPPORTED_EXT.test(file);
}

/** root からの相対パス rel を解決する。root の外へ出る（絶対パス・..）ものは null */
export function resolveInside(root: string, rel: string): string | null {
  if (!rel || path.isAbsolute(rel) || rel.includes('\0')) {
    return null;
  }
  const abs = path.resolve(root, rel);
  return isInside(root, abs) ? abs : null;
}

/** abs が root の中（root 自身は除く）にあるか */
export function isInside(root: string, abs: string): boolean {
  const back = path.relative(root, abs);
  return !(back === '' || back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back));
}

/** 設定 pointingDir を、ワークスペースフォルダの中の絶対パスにする。空は既定。フォルダの外を指していたら null */
export function resolvePointingDir(folderPath: string, setting: string | undefined): string | null {
  const rel = setting && setting.trim() ? setting.trim() : DEFAULT_DIR;
  return resolveInside(folderPath, rel);
}

const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isVec3 = (v: unknown): v is Vec3 => Array.isArray(v) && v.length === 3 && v.every(isFiniteNum);
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const VEC3_HINT = '[x, y, z] の数値で書いてください';

/** inbox のファイル名から命令の id を取る。「.」で始まる名前（取った印・一時名）と .json 以外は undefined */
export function inboxNameId(base: string): string | undefined {
  return base.length > '.json'.length && !base.startsWith('.') && base.endsWith('.json') ? base.slice(0, -'.json'.length) : undefined;
}

/**
 * op 1 つの中身の検査（型は「約束」の PointOp）。正しければ undefined、違えば場所の分かる理由。
 * op が文字列のオブジェクトであることは呼び出し側が確かめてある
 */
export function validateOp(raw: object): string | undefined {
  const o = raw as Record<string, unknown>;
  const strings = (name: string): string | undefined =>
    o[name] === undefined || isStringArray(o[name]) ? undefined : `${name} は文字列の配列で書いてください`;
  switch (o.op) {
    case 'marks': {
      if (!Array.isArray(o.set)) return 'set は印の配列で書いてください';
      if (o.replace !== undefined && typeof o.replace !== 'boolean') return 'replace は true / false で書いてください';
      for (let i = 0; i < o.set.length; i++) {
        const m = o.set[i] as Record<string, unknown> | null;
        if (typeof m !== 'object' || m === null || Array.isArray(m)) return `set[${i}] は印のオブジェクトで書いてください`;
        const need =
          m.kind === 'point' || m.kind === 'face' ? ['at'] : m.kind === 'segment' ? ['at', 'to'] : m.kind === 'box' ? ['min', 'max'] : undefined;
        if (!need) return `set[${i}] の kind は point / segment / box / face のどれかで書いてください`;
        for (const f of need) {
          if (!isVec3(m[f])) return `set[${i}] の ${f} は ${VEC3_HINT}`;
        }
        if (m.kind === 'face' && m.normal !== undefined && !isVec3(m.normal)) return `set[${i}] の normal は ${VEC3_HINT}`;
        if (m.text !== undefined && typeof m.text !== 'string') return `set[${i}] の text は文字列で書いてください`;
        if (typeof m.text === 'string' && m.text.length > MAX_TEXT) return `set[${i}] の text は ${MAX_TEXT} 文字までです`;
      }
      return undefined;
    }
    case 'camera':
      if (!isVec3(o.target)) return `target は ${VEC3_HINT}`;
      if (!isVec3(o.dir)) return `dir は ${VEC3_HINT}`;
      if (o.up !== undefined && !isVec3(o.up)) return `up は ${VEC3_HINT}`;
      if (o.dist !== undefined && !isFiniteNum(o.dist)) return 'dist は数値で書いてください';
      return undefined;
    case 'fit':
    case 'screenshot':
    case 'get':
      return undefined;
    case 'parts':
      return strings('hide') ?? strings('show') ?? strings('only');
    case 'face':
      if (!isVec3(o.at)) return `at は ${VEC3_HINT}`;
      if (o.normal !== undefined && !isVec3(o.normal)) return `normal は ${VEC3_HINT}`;
      if (o.text !== undefined && typeof o.text !== 'string') return 'text は文字列で書いてください';
      if (typeof o.text === 'string' && o.text.length > MAX_TEXT) return `text は ${MAX_TEXT} 文字までです`;
      return undefined;
    case 'section':
      if (o.axis !== 'x' && o.axis !== 'y' && o.axis !== 'z') return "axis は 'x' / 'y' / 'z' のどれかで書いてください";
      if (o.at !== null && !isFiniteNum(o.at)) return 'at は数値か null（＋側を切らない。from も無ければ解除）で書いてください';
      if (o.from !== undefined && o.from !== null && !isFiniteNum(o.from)) return 'from は数値か null（−側を切らない）で書いてください';
      if (isFiniteNum(o.at) && isFiniteNum(o.from) && o.from >= o.at) return 'from は at より小さい値で書いてください';
      return undefined;
    case 'ghost':
      if (o.ref !== null && typeof o.ref !== 'string') return 'ref は文字列か null（解除）で書いてください';
      return undefined;
    default:
      return `op「${String(o.op)}」は知らない命令です（marks / camera / fit / parts / screenshot / get / face / section / ghost）`;
  }
}

/**
 * target の実体（リンクを解いたパス）が folderReal の中（folderReal 自身を含む）にあるか。
 * まだ無いパスは、ある所までの親の実体で判定する
 */
export function realInside(folderReal: string, target: string): boolean {
  let cur = path.resolve(target);
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur);
      return real === folderReal || isInside(folderReal, real);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) {
        return false;
      }
      cur = parent;
    }
  }
}

/** glTF（.glb / .gltf）か。ビューアの読み方・note の軸の扱いの分かれ目（extension.ts もこれを使う） */
export function isGltfPath(p: string): boolean {
  return /\.(glb|gltf)$/i.test(p);
}

/** folderPath（ワークスペースフォルダ）の実体の中に target の実体があるか。書く前・消す前の判定（リンクで外へ出ていれば false） */
export function isInsideFolder(folderPath: string, target: string): boolean {
  return realInside(realPathOf(folderPath), target);
}

/** 日時のフォルダの名前（YYYYMMDD-HHMMSS。n が 2 以上なら末尾に -n）。ローカル時刻 */
export function stampDirName(d: Date, n = 1): string {
  const p2 = (v: number) => String(v).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  return n <= 1 ? stamp : `${stamp}-${n}`;
}

/**
 * root の中に、まだ無い日時のフォルダを「作って」そのパスを返す。作るのは recursive なしの mkdir なので、
 * 同じ名前を同時に取り合っても EEXIST になった側が次の番号へ進む（確かめてから作る方式だと奪い合う）。root は作ってあること
 */
export async function createStampDir(root: string, d: Date, mkdir: (p: string) => Promise<unknown> = (p) => fs.promises.mkdir(p)): Promise<string> {
  for (let n = 1; n < 100; n++) {
    const p = path.join(root, stampDirName(d, n));
    try {
      await mkdir(p);
      return p;
    } catch (err) {
      if ((err as { code?: string }).code !== 'EEXIST') {
        throw err;
      }
    }
  }
  const p = path.join(root, `${stampDirName(d)}-${Date.now()}`);
  await mkdir(p);
  return p;
}

/**
 * target を一時名（<target>.tmp）に書いてから改名する。一時名は先に消してから open(wx) で作るので、
 * 一時名にシンボリックリンクが置かれていても辿らない。改名は target がリンクでも、リンクごと置き換える（外へ書かない）
 */
export async function writeFileAtomic(target: string, data: Uint8Array): Promise<void> {
  const tmp = `${target}.tmp`;
  await fs.promises.rm(tmp, { force: true });
  const handle = await fs.promises.open(tmp, 'wx');
  try {
    await handle.writeFile(data);
  } finally {
    await handle.close();
  }
  await fs.promises.rename(tmp, target);
}

type ClaudeMarkMap = Map<string, ClaudeMark[]>;

/**
 * Claude の印の正本を上限に収める（map を書き換える。挿入順＝最近使った順で、古い方＝先頭から捨てる）。
 * 1 ファイルは新しい MAX_CLAUDE_MARKS_PER_FILE 件、ファイルは MAX_CLAUDE_MARK_FILES 個、全体の JSON は MAX_CLAUDE_MARKS_BYTES まで
 */
export function limitClaudeMarks(
  map: ClaudeMarkMap,
  limits = { perFile: MAX_CLAUDE_MARKS_PER_FILE, files: MAX_CLAUDE_MARK_FILES, bytes: MAX_CLAUDE_MARKS_BYTES },
): void {
  for (const [key, list] of [...map]) {
    if (list.length === 0) map.delete(key);
    else if (list.length > limits.perFile) map.set(key, list.slice(-limits.perFile));
  }
  const dropOldest = () => map.delete(map.keys().next().value as string);
  while (map.size > limits.files) dropOldest();
  while (map.size > 0 && JSON.stringify(Object.fromEntries(map)).length > limits.bytes) dropOldest();
}

/** workspaceState から読み戻した値を Claude の印の正本にする。印は 1 つずつ validateOp で検査し、壊れたものは捨てる */
export function restoreClaudeMarks(saved: unknown): ClaudeMarkMap {
  const map: ClaudeMarkMap = new Map();
  if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) return map;
  for (const [key, list] of Object.entries(saved)) {
    if (!Array.isArray(list)) continue;
    const marks = list.filter(
      (m): m is ClaudeMark => typeof m === 'object' && m !== null && !Array.isArray(m) && validateOp({ op: 'marks', set: [m] }) === undefined,
    );
    if (marks.length > 0) map.set(key, marks);
  }
  limitClaudeMarks(map);
  return map;
}

export type Validation =
  | { ok: true; command: PointCommand; filePath: string }
  // id は結果を書く名前（ファイル名の id）。書けないとき（ファイル名が id の形でない）は undefined
  | { ok: false; id: string | undefined; error: string };

/**
 * 命令の検査。ファイルの存在・実体（シンボリックリンク）の確認はここでは見ない（呼び出し側）。
 * @param nameId inbox のファイル名から取った id（結果はこの名前で書く）
 */
export function validateCommand(raw: unknown, folderPath: string, nameId: string): Validation {
  const outId = isValidId(nameId) ? nameId : undefined;
  const fail = (error: string): Validation => ({ ok: false, id: outId, error });
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return fail('命令は JSON のオブジェクトで書いてください');
  }
  const r = raw as Record<string, unknown>;
  if (!isValidId(r.id)) {
    return fail('id は英数字・「_」・「-」の 1〜64 文字で書いてください');
  }
  if (r.id !== nameId) {
    return fail(`id「${r.id}」がファイル名「${nameId}.json」と一致しません`);
  }
  if (typeof r.file !== 'string' || !r.file) {
    return fail('file（ワークスペースフォルダからの相対パス）を文字列で書いてください');
  }
  const filePath = resolveInside(folderPath, r.file);
  if (!filePath) {
    return fail(`file「${r.file}」はワークスペースフォルダの中の相対パスにしてください（絶対パス・.. は使えません）`);
  }
  if (!isSupportedFile(filePath)) {
    return fail(`file「${r.file}」はビューアで開けない拡張子です（STL / 3MF / glTF / STEP / IGES / KiCad 基板）`);
  }
  if (!Array.isArray(r.ops)) {
    return fail('ops は配列で書いてください');
  }
  for (let i = 0; i < r.ops.length; i++) {
    const op = r.ops[i] as { op?: unknown } | null;
    if (typeof op !== 'object' || op === null || typeof op.op !== 'string') {
      return fail(`ops[${i}] は op（文字列）を持つオブジェクトにしてください`);
    }
    const problem = validateOp(op);
    if (problem) {
      return fail(`ops[${i}] の ${op.op}: ${problem}`);
    }
  }
  // 前の版のバイト列は point メッセージに 1 つしか添えられないので、ghost は 1 命令に 1 つまで
  const ghosts = r.ops.filter((o) => (o as { op?: unknown }).op === 'ghost').length;
  if (ghosts > 1) {
    return fail('ghost の op は 1 命令に 1 つまでです（前の版は 1 つしか重ねられません）');
  }
  return { ok: true, command: { id: r.id, file: r.file, ops: r.ops as PointOp[] }, filePath };
}

/** 壊れた JSON のテキストからでも id らしい値を拾う（結果をその id で書くため） */
export function guessId(text: string): string | undefined {
  const m = /"id"\s*:\s*"([A-Za-z0-9_-]{1,64})"/.exec(text);
  return m?.[1];
}

/**
 * パスの実体（大文字小文字・シンボリックリンクを解いた名前）。パネルの uri との照合に使う。
 * 解決できなければ（存在しない等）元のパスを返す
 */
export function realPathOf(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

// ===== 前の版（git show。VSCode に頼らない） =====

/**
 * git の ref として渡してよい文字列か。外からの入力なので、オプションに化ける「-」始まり、
 * 「ref:パス」の区切りになるコロン、空白・制御文字、git が ref に使えない・紛らわしい文字を拒む
 */
export function isSafeRef(ref: unknown): ref is string {
  // eslint-disable-next-line no-control-regex
  return typeof ref === 'string' && ref.length > 0 && ref.length <= 200 && !ref.startsWith('-') && !/[\s:\\*?[\u0000-\u001f\u007f]/.test(ref);
}

export type GhostResult = { ok: true; data: Uint8Array } | { ok: false; error: string };

/** 前の版を重ねられる拡張子（.gltf は外部の参照が無いときだけ。読んだあとで確かめる） */
const GHOST_EXT = /\.(stl|3mf|glb|gltf)$/i;
export const GHOST_UNSUPPORTED = '前の版を重ねられるのは .stl / .3mf / .glb です（.gltf は外部の .bin・画像を参照しないものだけ）';

/** Git LFS のポインタファイル（先頭が `version https://git-lfs`）か */
export function isLfsPointer(data: Uint8Array): boolean {
  const head = 'version https://git-lfs';
  if (data.byteLength < head.length) return false;
  for (let i = 0; i < head.length; i++) {
    if (data[i] !== head.charCodeAt(i)) return false;
  }
  return true;
}

/** execFile の失敗を、画面に出す理由にする（stderr の文言で git の管理外・版に無い・ref が無いを見分ける） */
function gitError(err: { code?: unknown; killed?: boolean; message: string; stderr?: Buffer | string }, ref: string, name: string, timeoutMs: number): string {
  if (err.code === 'ENOENT') return 'git が見つかりません（git を入れて PATH に通してください）';
  if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return `前の版のファイルが大きすぎます（上限 ${GIT_MAX_BYTES / 1024 / 1024} MB）`;
  if (err.killed) return `git show が時間切れになりました（${Math.round(timeoutMs / 100) / 10} 秒）`;
  const stderr = (err.stderr ? err.stderr.toString() : '').trim();
  if (/not a git repository/i.test(stderr)) return `このファイルは git の管理外です（${name}）`;
  if (/exists on disk, but not in|does not exist in/i.test(stderr)) {
    return `「${ref}」の版に ${name} がありません（まだ git に入っていない・名前を変えた・別の場所にあった）`;
  }
  if (/unknown revision|bad revision|invalid object name|ambiguous argument|bad object/i.test(stderr)) {
    return `ref「${ref}」が git に見つかりません`;
  }
  return `git show に失敗しました: ${stderr.split('\n')[0] || err.message}`;
}

/**
 * absPath の「ref の版」のバイト列を git show で取る。ref は外からの入力なので isSafeRef で検査し、
 * シェルを通さず execFile で呼ぶ。パスはファイルのフォルダを cwd にした相対（./ファイル名）なので、リポジトリの根を探さずに済む。
 * budgetMs は使える時間（ms）。命令の残り時間の中で取るために、GIT_TIMEOUT_MS より小さい値を渡す。1 秒に満たなければ git を呼ばずに理由を返す
 */
export async function readPreviousVersion(absPath: string, ref: unknown, budgetMs: number = GIT_TIMEOUT_MS): Promise<GhostResult> {
  const name = path.basename(absPath);
  if (!isSafeRef(ref)) {
    return { ok: false, error: `ref の形が正しくありません（「-」で始まる・コロンや空白を含む・長すぎるものは使えません）` };
  }
  if (!GHOST_EXT.test(name)) {
    return { ok: false, error: GHOST_UNSUPPORTED };
  }
  const timeoutMs = Math.min(GIT_TIMEOUT_MS, budgetMs);
  if (!(timeoutMs >= GIT_MIN_BUDGET_MS)) {
    return { ok: false, error: '命令の残り時間が足りず、前の版を取れませんでした（もう一度送ってください）' };
  }
  const data = await new Promise<GhostResult>((resolve) => {
    execFile(
      'git',
      ['-C', path.dirname(absPath), 'show', `${ref}:./${name}`],
      { encoding: 'buffer', maxBuffer: GIT_MAX_BYTES, timeout: timeoutMs, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, error: gitError(Object.assign(err, { stderr }), ref, name, timeoutMs) });
          return;
        }
        resolve({ ok: true, data: new Uint8Array(stdout) });
      },
    );
  });
  if (data.ok && isLfsPointer(data.data)) {
    // git show が返すのは本体でなくポインタのテキスト（LFS を取っていない・フィルターが無い）。3D として読めない
    return { ok: false, error: 'LFS のファイルは前の版を重ねられません' };
  }
  if (data.ok && /\.gltf$/i.test(name) && externalUris(data.data).length > 0) {
    // 外部の参照（.bin・画像）は webview に渡す形（ghost は 1 つのバイト列）に載らない
    return { ok: false, error: GHOST_UNSUPPORTED };
  }
  return data;
}

// ===== 通り道（VSCode のファイルの見張りと書き出し） =====

/**
 * 検査を通った命令を宛先に届ける。fileUri は実体のパス（realpath）の uri。
 * 結果の書き出しは PointingChannel がするので、ここは PointOutcome を返すだけ
 */
export type CommandHandler = (
  folder: vscode.WorkspaceFolder,
  command: PointCommand,
  fileUri: vscode.Uri,
) => Promise<PointOutcome>;

export class PointingChannel implements vscode.Disposable {
  private watchers: vscode.FileSystemWatcher[] = [];
  private readonly subscriptions: vscode.Disposable[] = [];
  // 処理中の命令（フォルダ＋id）。変更通知が続けて来ても 2 重に実行しない
  private readonly running = new Set<string>();
  // 処理中に同じ名前がもう一度書かれた命令（終わったらもう一度処理する）
  private readonly again = new Set<string>();
  // 古い命令の破棄をしたフォルダ＋置き場（見張りの張り直しでは繰り返さない）
  private readonly scanned = new Set<string>();
  // 命令を取る処理は届いた順に 1 つずつ（取り終えた順＝実行の順になる）
  private intakeTail: Promise<unknown> = Promise.resolve();
  // 宛先のファイル（実体）ごとの実行の鎖
  private readonly fileTails = new Map<string, Promise<unknown>>();
  // 「Claude に送る」の書き出しの列（latest と日時のフォルダを同時に書き換えない）
  private noteTail: Promise<unknown> = Promise.resolve();
  private disposed = false;

  constructor(
    private readonly log: vscode.LogOutputChannel,
    private readonly handler: CommandHandler,
  ) {}

  /** 見張りを始める。フォルダの増減・設定の変更で張り直す。起動時にフォルダは作らない */
  watch() {
    this.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.rewatch()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('jpstlviewer.pointingDir')) {
          this.rewatch();
        }
      }),
    );
    this.rewatch();
  }

  dispose() {
    this.disposed = true;
    this.unwatch();
    for (const s of this.subscriptions) {
      s.dispose();
    }
    this.subscriptions.length = 0;
  }

  private unwatch() {
    for (const w of this.watchers) {
      w.dispose();
    }
    this.watchers = [];
  }

  private rewatch() {
    this.unwatch();
    if (this.disposed) {
      return;
    }
    const setting = vscode.workspace.getConfiguration('jpstlviewer').get<string>('pointingDir', DEFAULT_DIR);
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      if (folder.uri.scheme !== 'file') {
        this.log.info(`指示: ${folder.name} はローカルのフォルダではないので、見張りを張らない`);
        continue;
      }
      const dir = resolvePointingDir(folder.uri.fsPath, setting);
      if (!dir) {
        this.log.warn(`pointingDir「${setting}」は ${folder.name} の中を指していないので、指示の見張りを張らない`);
        continue;
      }
      // 見張りを始めたとき残っていた命令の扱い（30 秒以内は実行・古いものは捨てる）は最初の 1 回だけ。張り直しでは繰り返さない
      const scanKey = `${folder.uri.toString()}|${dir}`;
      if (!this.scanned.has(scanKey)) {
        this.scanned.add(scanKey);
        void this.discardStale(folder, dir);
      }
      const rel = path.relative(folder.uri.fsPath, dir).split(path.sep).join('/');
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, `${rel}/${INBOX}/*.json`));
      const onFile = (uri: vscode.Uri) => void this.handleFile(folder, dir, uri);
      watcher.onDidCreate(onFile);
      watcher.onDidChange(onFile);
      this.watchers.push(watcher);
    }
  }

  /** 置き場の実体がワークスペースフォルダの中か。外なら理由をログに出して false（書く前・消す前に呼ぶ） */
  private guard(folder: vscode.WorkspaceFolder, target: string): boolean {
    if (isInsideFolder(folder.uri.fsPath, target)) {
      return true;
    }
    this.log.warn(`指示: ${target} の実体がワークスペースフォルダ（${folder.name}）の外にあるので、何もしない`);
    return false;
  }

  /** 見張りを始めたとき inbox に残っていた命令。30 秒以内のものは実行に回し、古いものは ok:false を書いて消す */
  private async discardStale(folder: vscode.WorkspaceFolder, dir: string) {
    const inboxPath = path.join(dir, INBOX);
    if (!this.guard(folder, inboxPath)) {
      return;
    }
    const inbox = vscode.Uri.file(inboxPath);
    let entries: [string, vscode.FileType][];
    try {
      entries = await vscode.workspace.fs.readDirectory(inbox);
    } catch {
      return; // inbox がまだ無い（普通の状態）
    }
    for (const [name, type] of entries) {
      if (!(type & vscode.FileType.File)) {
        continue;
      }
      const uri = vscode.Uri.joinPath(inbox, name);
      let age: number;
      try {
        age = Date.now() - (await vscode.workspace.fs.stat(uri)).mtime;
      } catch {
        continue;
      }
      if (TAKEN_NAME.test(name)) {
        // 取ったまま終わらなかった印（落ちたウィンドウの残り）
        if (age > STALE_MS) {
          await this.remove(uri);
        }
        continue;
      }
      const nameId = inboxNameId(name);
      if (!nameId) {
        continue;
      }
      if (age <= STALE_MS) {
        void this.handleFile(folder, dir, uri);
        continue;
      }
      const taken = await this.take(dir, nameId);
      if (!taken) {
        continue; // 他のウィンドウが取った
      }
      this.log.info(`指示: 古い命令を捨てた: ${folder.name}/${name}`);
      if (isValidId(nameId)) {
        await this.clearOldResult(folder, dir, nameId);
        await this.writeResult(folder, dir, { id: nameId, ok: false, error: '古い命令なので実行しませんでした', file: '', panel: '' });
      }
      await this.remove(taken);
    }
  }

  /** 命令を改名（inbox/.<id>.taken）で取る。取れたら新しい名前、他のウィンドウが先に取った・処理済みなら undefined */
  private async take(dir: string, nameId: string): Promise<vscode.Uri | undefined> {
    const inbox = vscode.Uri.file(path.join(dir, INBOX));
    const taken = vscode.Uri.joinPath(inbox, `.${nameId}${TAKEN_EXT}`);
    try {
      await vscode.workspace.fs.rename(vscode.Uri.joinPath(inbox, `${nameId}.json`), taken, { overwrite: false });
      return taken;
    } catch (err) {
      if ((err as { code?: string }).code !== 'FileNotFound') {
        this.log.warn(`指示: 命令を取れなかった（${nameId}.json）: ${err}`);
      }
      return undefined;
    }
  }

  /** outbox の同じ id の古い結果（json・png）を消す（新しい結果が来るまで古いものを読ませない） */
  private async clearOldResult(folder: vscode.WorkspaceFolder, dir: string, id: string) {
    const outbox = path.join(dir, OUTBOX);
    if (!this.guard(folder, outbox)) {
      return;
    }
    for (const ext of ['json', 'png']) {
      const target = path.join(outbox, `${id}.${ext}`);
      if (!this.guard(folder, target)) {
        continue;
      }
      try {
        await vscode.workspace.fs.delete(vscode.Uri.file(target));
      } catch (err) {
        if ((err as { code?: string }).code !== 'FileNotFound') {
          this.log.warn(`指示: outbox の古い結果を消せなかった（${id}.${ext}）: ${err}`);
        }
      }
    }
  }

  private async handleFile(folder: vscode.WorkspaceFolder, dir: string, uri: vscode.Uri) {
    const base = path.basename(uri.fsPath);
    const nameId = inboxNameId(base);
    if (!nameId) {
      return;
    }
    const key = `${folder.uri.toString()}|${nameId}`;
    if (this.running.has(key)) {
      // 処理中に同じ名前がもう一度書かれた（変更通知の重なりのこともあるが、その場合は取れずに終わる）
      this.again.add(key);
      return;
    }
    this.running.add(key);
    try {
      do {
        this.again.delete(key);
        try {
          await this.process(folder, dir, nameId);
        } catch (err) {
          this.log.error(`指示: 命令の処理で想定外のエラー（${base}）: ${err}`);
        }
      } while (this.again.has(key));
    } finally {
      this.running.delete(key);
    }
  }

  /** 命令を取る処理を届いた順に 1 つずつ行う */
  private inIntake<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.intakeTail.then(fn, fn);
    this.intakeTail = next.catch(() => undefined);
    return next;
  }

  /** 宛先のファイルごとに、届いた順に 1 つずつ実行する */
  private inOrder<T>(fileKey: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.fileTails.get(fileKey) ?? Promise.resolve()).then(fn, fn);
    const tail = next.catch(() => undefined);
    this.fileTails.set(fileKey, tail);
    void tail.then(() => {
      if (this.fileTails.get(fileKey) === tail) {
        this.fileTails.delete(fileKey);
      }
    });
    return next;
  }

  private async process(folder: vscode.WorkspaceFolder, dir: string, nameId: string) {
    if (!this.guard(folder, path.join(dir, INBOX))) {
      return;
    }
    const ctx: { taken?: vscode.Uri } = {};
    try {
      const job = await this.inIntake(async () => {
        const taken = await this.take(dir, nameId);
        if (!taken) {
          return undefined; // 他のウィンドウが取った・処理済みの命令への通知
        }
        ctx.taken = taken;
        return this.intake(folder, dir, taken, nameId);
      });
      if (job) {
        await job.done;
      }
    } finally {
      if (ctx.taken) {
        await this.remove(ctx.taken);
      }
    }
  }

  /**
   * 取った命令を読んで検査し、通れば宛先のファイルの鎖に載せる（載せた順＝取った順）。
   * 失敗は結果を書いて undefined を返す。done は実行と結果の書き出しが終わると解ける
   */
  private async intake(folder: vscode.WorkspaceFolder, dir: string, uri: vscode.Uri, nameId: string): Promise<{ done: Promise<void> } | undefined> {
    // 古い結果を先に消す（新しい結果が書かれるまで、前の結果を読まれないように）
    if (isValidId(nameId)) {
      await this.clearOldResult(folder, dir, nameId);
    }
    // 読む。書きかけで解析に失敗したら 200 ms 後に 1 回だけ読み直す
    let text = await this.readText(uri);
    if (text === undefined) {
      return undefined;
    }
    let raw: unknown;
    let parsed = false;
    for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
      try {
        raw = JSON.parse(text);
        parsed = true;
      } catch {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, REPARSE_DELAY_MS));
          const again = await this.readText(uri);
          if (again === undefined) {
            return undefined;
          }
          text = again;
        }
      }
    }

    if (!parsed) {
      const id = (isValidId(nameId) ? nameId : undefined) ?? guessId(text);
      const error = 'JSON として読めませんでした';
      this.log.error(`指示: ${nameId}.json: ${error}`);
      await this.fail(folder, dir, id, '', error);
      return undefined;
    }

    const v = validateCommand(raw, folder.uri.fsPath, nameId);
    if (!v.ok) {
      this.log.error(`指示: ${nameId}.json: ${v.error}`);
      const file = typeof (raw as { file?: unknown } | null)?.file === 'string' ? (raw as { file: string }).file : '';
      await this.fail(folder, dir, v.id, file, v.error);
      return undefined;
    }

    // 実体に直す（大文字小文字・シンボリックリンクを解く）。存在しなければ失敗、実体がフォルダの外ならシンボリックリンクで出ているので拒否
    const folderReal = realPathOf(folder.uri.fsPath);
    let fileReal: string;
    let isFile: boolean;
    try {
      await vscode.workspace.fs.stat(vscode.Uri.file(v.filePath));
      fileReal = fs.realpathSync.native(v.filePath);
      isFile = fs.statSync(fileReal).isFile();
    } catch {
      const error = `file「${v.command.file}」が見つかりません`;
      this.log.error(`指示: ${nameId}.json: ${error}`);
      await this.fail(folder, dir, v.command.id, v.command.file, error);
      return undefined;
    }
    if (!isInside(folderReal, fileReal)) {
      const error = `file「${v.command.file}」の実体がワークスペースフォルダの外にあります`;
      this.log.error(`指示: ${nameId}.json: ${error}`);
      await this.fail(folder, dir, v.command.id, v.command.file, error);
      return undefined;
    }
    if (!isFile) {
      const error = `file「${v.command.file}」はファイルではありません`;
      this.log.error(`指示: ${nameId}.json: ${error}`);
      await this.fail(folder, dir, v.command.id, v.command.file, error);
      return undefined;
    }
    const fileUri = vscode.Uri.file(fileReal);
    // 宛先のファイルの鎖に載せる（実行は同じファイル宛ての命令どうしで届いた順）。載せるのは取り終えた順
    return { done: this.inOrder(fileReal, () => this.execute(folder, dir, v.command, fileUri)) };
  }

  /** 検査を通った命令を handler で実行し、結果を書く */
  private async execute(folder: vscode.WorkspaceFolder, dir: string, command: PointCommand, fileUri: vscode.Uri) {
    this.log.info(`指示: 命令を受けた: ${command.id}（${command.file}・${command.ops.map((o) => o.op).join(', ') || 'ops なし'}）`);
    let outcome: PointOutcome;
    try {
      outcome = await this.handler(folder, command, fileUri);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log.error(`指示: ${command.id} の実行で例外: ${message}`);
      outcome = { ok: false, error: `実行中に例外: ${message}` };
    }
    const { png, ...rest } = outcome;
    await this.writeResult(folder, dir, { id: command.id, file: command.file, panel: '', ...rest }, png);
  }

  private async readText(uri: vscode.Uri): Promise<string | undefined> {
    try {
      return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
    } catch (err) {
      if ((err as { code?: string }).code !== 'FileNotFound') {
        this.log.warn(`指示: 命令を読めなかった（${path.basename(uri.fsPath)}）: ${err}`);
      }
      return undefined;
    }
  }

  private async remove(uri: vscode.Uri) {
    try {
      await vscode.workspace.fs.delete(uri);
    } catch (err) {
      if ((err as { code?: string }).code !== 'FileNotFound') {
        this.log.warn(`指示: inbox の命令を消せなかった: ${err}`);
      }
    }
  }

  /** 検査や解析の失敗を ok: false の結果にして書く。結果を書く名前（id）が決まらなければログだけ */
  private async fail(folder: vscode.WorkspaceFolder, dir: string, id: string | undefined, file: string, error: string) {
    if (!id) {
      this.log.error('指示: 結果を書く名前（id）が決まらないので、結果は書かない');
      return;
    }
    await this.writeResult(folder, dir, { id, ok: false, error, file, panel: '' });
  }

  /**
   * 結果（と撮った画面）を outbox に書き、古いものを掃除する。png を先に書くので、json が見えたら png はそろっている。
   * json は一時名で書いて改名する（待っている側が書きかけを読まないように）
   */
  async writeResult(folder: vscode.WorkspaceFolder, dir: string, result: PointResult, png?: Uint8Array) {
    const outboxPath = path.join(dir, OUTBOX);
    if (!this.guard(folder, dir) || !this.guard(folder, outboxPath)) {
      this.log.error(`指示: 結果を書かなかった（${result.id}）: 置き場の実体がワークスペースフォルダの外です`);
      return;
    }
    const outbox = vscode.Uri.file(outboxPath);
    try {
      await this.ensureDir(dir);
      await vscode.workspace.fs.createDirectory(outbox);
      const full: PointResult = { ...result };
      const pngPath = path.join(outboxPath, `${result.id}.png`);
      const jsonPath = path.join(outboxPath, `${result.id}.json`);
      if (!this.guard(folder, pngPath) || !this.guard(folder, jsonPath)) {
        return;
      }
      if (png && png.byteLength > 0) {
        await writeFileAtomic(pngPath, png);
        full.screenshot = `${OUTBOX}/${result.id}.png`;
      }
      await writeFileAtomic(jsonPath, new TextEncoder().encode(`${JSON.stringify(full, null, 2)}\n`));
      this.log.info(`指示: 結果を書いた: ${folder.name}/${path.relative(folder.uri.fsPath, dir)}/${OUTBOX}/${result.id}.json（ok=${result.ok}${full.screenshot ? '・画面あり' : ''}）`);
    } catch (err) {
      this.log.error(`指示: 結果を書けなかった（${result.id}）: ${err}`);
      return;
    }
    // 掃除の失敗は結果の書き出しの失敗にしない
    try {
      await this.cleanOutbox(outbox, result.id);
    } catch (err) {
      this.log.warn(`指示: outbox の掃除に失敗（${result.id}）: ${err}`);
    }
  }

  /**
   * 「Claude に送る」: note.md と view.png を <置き場>/latest/ と <置き場>/<YYYYMMDD-HHMMSS>/ の両方に書く。
   * ワークスペースの外のファイルでは書かず、理由を返す。path は latest/note.md のワークスペースフォルダからの相対パス
   */
  writeNote(uri: vscode.Uri, input: NoteInput, png: Uint8Array | undefined): Promise<NoteResult> {
    // 同じ秒に 2 回送っても、latest の view.png と note.md が別の回のものにならないよう、書き出しは 1 本の列につなぐ（前が失敗しても止めない）
    const run = () => this.writeNoteNow(uri, input, png);
    const next = this.noteTail.then(run, run);
    this.noteTail = next.catch(() => undefined);
    return next;
  }

  private async writeNoteNow(uri: vscode.Uri, input: NoteInput, png: Uint8Array | undefined): Promise<NoteResult> {
    if (uri.scheme !== 'file') {
      return { ok: false, error: 'ローカルのファイルだけ「Claude に送る」を使えます' };
    }
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) {
      return { ok: false, error: 'ワークスペースの外のファイルでは「Claude に送る」を使えません（ワークスペースフォルダの中のファイルを開いてください）' };
    }
    const setting = vscode.workspace.getConfiguration('jpstlviewer').get<string>('pointingDir', DEFAULT_DIR);
    const dir = resolvePointingDir(folder.uri.fsPath, setting);
    if (!dir) {
      return { ok: false, error: `設定 jpstlviewer.pointingDir「${setting}」がワークスペースフォルダの中を指していません` };
    }
    const fileReal = realPathOf(uri.fsPath);
    const folderReal = realPathOf(folder.uri.fsPath);
    if (!isInside(folderReal, fileReal)) {
      return { ok: false, error: 'ファイルの実体がワークスペースフォルダの外にあります（シンボリックリンク）' };
    }
    if (!png || png.byteLength === 0) {
      return { ok: false, error: '画面の画像が空でした' };
    }
    if (png.byteLength > MAX_VIEW_BYTES) {
      return { ok: false, error: `画面の画像が大きすぎます（上限 ${MAX_VIEW_BYTES / 1024 / 1024} MB）` };
    }
    const toPosix = (p: string) => p.split(path.sep).join('/');
    const note = formatNote({
      ...input,
      file: toPosix(path.relative(folderReal, fileReal)),
      image: VIEW_NAME,
      kind: isGltfPath(uri.path) ? 'gltf' : 'file',
    });
    // 置き場・latest の実体がワークスペースフォルダの中にあることを、書く前に確かめる（日時のフォルダは決まった後で確かめる）
    if (!this.guard(folder, dir) || !this.guard(folder, path.join(dir, LATEST))) {
      return { ok: false, error: '置き場の実体がワークスペースフォルダの外にあるので書けません（シンボリックリンク）' };
    }
    try {
      await this.ensureDir(dir);
      const latest = path.join(dir, LATEST);
      // 日時のフォルダは recursive なしの mkdir で作る（EEXIST なら次の番号。同じ秒の取り合いを避ける）
      const stamp = await createStampDir(dir, new Date());
      if (!this.guard(folder, stamp)) {
        return { ok: false, error: '日時のフォルダの実体がワークスペースフォルダの外にあるので書けません' };
      }
      await fs.promises.mkdir(latest, { recursive: true });
      for (const target of [latest, stamp]) {
        // png を先に書く（note.md が見えたら画像はそろっている）。どちらも一時名に書いて改名する
        await writeFileAtomic(path.join(target, VIEW_NAME), png);
        await writeFileAtomic(path.join(target, NOTE_NAME), new TextEncoder().encode(note));
      }
      const rel = toPosix(path.relative(folder.uri.fsPath, path.join(latest, NOTE_NAME)));
      this.log.info(`指示: 送った: ${folder.name}/${rel}（印 ${input.marks.length} 個・${path.basename(stamp)}/ にも保存）`);
      return { ok: true, path: rel };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log.error(`指示: 「Claude に送る」で書けなかった: ${message}`);
      return { ok: false, error: `ファイルを書けませんでした: ${message}` };
    }
  }

  /** 置き場を作り、中が inbox / outbox だけのときは .gitignore（*）を置く。既にあれば触らない */
  private async ensureDir(dir: string) {
    const uri = vscode.Uri.file(dir);
    let entries: [string, vscode.FileType][] = [];
    try {
      entries = await vscode.workspace.fs.readDirectory(uri);
    } catch {
      await vscode.workspace.fs.createDirectory(uri);
    }
    if (entries.some(([name]) => name === '.gitignore')) {
      return;
    }
    // 既存のフォルダを pointingDir に指定された場合に、中身を git から隠してしまわないよう、置き場専用のときだけ置く
    if (entries.every(([name]) => name === INBOX || name === OUTBOX)) {
      // open(wx) は何かがある名前（リンクを含む）では EEXIST で失敗する。外を指すリンクを辿って書かないため
      try {
        const handle = await fs.promises.open(path.join(dir, '.gitignore'), 'wx');
        try {
          await handle.writeFile('*\n');
        } finally {
          await handle.close();
        }
      } catch (err) {
        if ((err as { code?: string }).code !== 'EEXIST') {
          throw err;
        }
      }
    }
  }

  /** 新しい順に OUTBOX_KEEP 件（json と png の組）だけ残す。いま書いた id は必ず残す */
  private async cleanOutbox(outbox: vscode.Uri, keepId: string) {
    const entries = await vscode.workspace.fs.readDirectory(outbox);
    const groups = new Map<string, { names: string[]; mtime: number }>();
    for (const [name, type] of entries) {
      const m = OUTBOX_NAME.exec(name);
      if (type !== vscode.FileType.File || !m) {
        continue;
      }
      const stat = await vscode.workspace.fs.stat(vscode.Uri.joinPath(outbox, name));
      const g = groups.get(m[1]) ?? { names: [], mtime: 0 };
      g.names.push(name);
      g.mtime = Math.max(g.mtime, stat.mtime);
      groups.set(m[1], g);
    }
    const ids = [...groups.keys()].sort((a, b) => (a === keepId ? -1 : b === keepId ? 1 : groups.get(b)!.mtime - groups.get(a)!.mtime));
    for (const id of ids.slice(OUTBOX_KEEP)) {
      for (const name of groups.get(id)!.names) {
        try {
          await vscode.workspace.fs.delete(vscode.Uri.joinPath(outbox, name));
        } catch (err) {
          this.log.warn(`指示: outbox の古いファイルを消せなかった（${name}）: ${err}`);
        }
      }
    }
  }
}
