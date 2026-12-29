import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { exportGlb, findKicadCli, openInKicad as launchKicad, KicadCli, KicadMissing } from './kicad';
import { GlbCache } from './glbCache';
import { externalUris, isCompleteGltf, uriToRelativePath, usesBasisTexture } from './gltfResources';
import {
  ClaudeMark,
  GhostResult,
  PointCommand,
  PointingChannel,
  PointOp,
  PointOutcome,
  isGltfPath,
  limitClaudeMarks,
  readPreviousVersion,
  realPathOf,
  restoreClaudeMarks,
} from './pointing';
import { sanitizeCamera, sanitizeMarks, sanitizeMemo, sanitizeParts, sanitizeSection } from './pointNote';

const VIEW_TYPE = 'jpstlviewer.preview';
const PCB_VIEW_TYPE = 'jpstlviewer.pcbPreview';
const KICAD_DOWNLOAD_URL = 'https://www.kicad.org/download/';
const STATE_KEY = 'jpstlviewer.look';
const FILES_KEY = 'jpstlviewer.files';
// 基板ごとの前回の書き出し時間（ms）。書き出し中の進み具合の見込みに使う
const EXPORT_MS_KEY = 'jpstlviewer.exportMs';
const MAX_EXPORT_MS = 100;
// ファイルごとの見た目を覚えておく件数の上限（古いものから捨てる）
const MAX_FILE_LOOKS = 500;
// glTF の「ファイルの材質」（材質のプリセットの代わりに、ファイルに書かれた材質・テクスチャで描く）。webview の looks.ts と同じ値
const FILE_MATERIAL = 'file';

// ファイルの書き込み途中に読むと壊れたファイルを渡してしまうので、変更通知から少し待つ
const RELOAD_DEBOUNCE_MS = 250;
// 読んだ内容が不完全だったときに読み直すまでの間隔と回数
const RETRY_INTERVAL_MS = 400;
const RETRY_COUNT = 5;
// GPU の描画が戻らないときの webview の作り直しは、この間隔に 1 回まで（失い続ける環境で作り直しを繰り返さない）
const REINIT_MIN_INTERVAL_MS = 10000;
// 指示モード: 命令を受けてから結果を返すまでの上限（超えたら ok:false を返す。送る側 send.mjs は 30 秒待つので先に返る）
const POINT_TIMEOUT_MS = 20000;
// 裏から戻ったパネルが「作り直された webview の ready」を送ってこないとき（破棄されずに戻った）に、生きているとみなすまでの待ち
const POINT_READY_GRACE_MS = 4000;
// 宛先のパネルを開いた直後、resolveCustomEditor が台帳に載せるまでの確認間隔
const POINT_POLL_MS = 100;
// Claude の印をファイルごとに覚える場所（workspaceState）。上限（件数・ファイル数・全体の大きさ）は pointing.ts の limitClaudeMarks
const CLAUDE_MARKS_KEY = 'jpstlviewer.claudeMarks';
// 前の版（git show）を取るとき、命令の期限までに残しておく時間（結果を書いて返すぶん）と、取得に使う時間の上限
const GHOST_RESERVE_MS = 2000;
const GHOST_MAX_MS = 15000;

/**
 * 見た目の設定。背景は全ファイル共通、材質・色・STL の色を使うか・STL の色の置き換え・基板の隠した層はファイルごとに覚える。
 * 初めて開くファイルは、最後に使った見た目で始める（STL の色の置き換えは引き継がない）
 */
interface Look {
  material: string;
  color: string;
  background: string;
  useStlColor: boolean;
  colorMap?: Record<string, string>;
  hiddenLayers?: string[];
}

type FileLook = Pick<Look, 'material' | 'color' | 'useStlColor' | 'colorMap' | 'hiddenLayers'>;

/** 指示モードの宛先の台帳の 1 件（パネル 1 枚ぶん） */
interface PanelEntry {
  uri: vscode.Uri;
  // uri の実体のパス（登録するとき 1 回だけ解く。ローカルのファイルでなければ空）
  real: string;
  // Claude の印の正本のキー（実体の uri）
  marksKey: string;
  panel: vscode.WebviewPanel;
  // ログの「ファイル名#パネル番号」。結果の panel に返す
  tag: string;
  // 最後に触った（表に出た・active になった）時刻。同じファイルのパネルが複数あるとき、表に出ているものの中で最新を選ぶ
  lastTouched: number;
  // webview が ready を送り、init を返してあるか（point を送ってよいか）。裏に回る・reinit で false に戻る
  alive: boolean;
  // 裏に回る前は alive だったか（破棄されずに戻った webview を見分けるため）
  wasAlive: boolean;
  // 今の webview から ready が届いているか。裏に回る・reinit で false に戻る（届いていれば alive の決め打ちはしない）
  readySeen: boolean;
  // 「破棄されずに戻った」とみなすまでの待ちのタイマー（待ち手が何人いても 1 つ）
  graceTimer: ReturnType<typeof setTimeout> | undefined;
  disposed: boolean;
  // webview の load / reload の解析が終わったか（loaded メッセージが届いたら true。load / reload を送るとき false に戻す）
  loaded: boolean;
  // 最後に webview へ送った load / reload のバイト数。届いた loaded の bytes と照合し、前の読み込みの loaded で新しい読み込みを済んだと見なさない
  sentBytes: number | undefined;
  // 再読込の予約中（デバウンス待ち）か、読み込みの送信が進行中の数
  reloadPending: boolean;
  sending: number;
  // 最後に webview へ送ったファイルの更新時刻（ms）と大きさ。ファイルが変わったのに再読込がまだのときを見つける
  sent: { mtime: number; size: number } | undefined;
  // 再読込を起こす（デバウンスつきの予約）
  requestReload: () => void;
  // loaded・再読込の状態が変わったときに呼ぶ待ち手
  stateWaiters: (() => void)[];
  // alive になる（true）か、閉じる・時間切れ（false）のときに呼ぶ待ち手
  waiters: ((ok: boolean) => void)[];
  // 送った point の結果待ち（命令の id → 結果）
  pending: Map<string, (outcome: PointOutcome) => void>;
}

/** webview から来た png を Uint8Array にそろえる（ArrayBuffer・番号つきの素のオブジェクトで来ることがある） */
function toBytes(v: unknown): Uint8Array | undefined {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (v && typeof v === 'object') return Uint8Array.from(Object.values(v as Record<string, number>));
  return undefined;
}

// 表に出ているタブが、これだけたっても resolveCustomEditor に来なければ、拡張ホストの再起動で取り残されたものとみなす
const ORPHAN_WAIT_MS = 1500;
// 同じタブを続けて開き直さない間隔（開き直しても受け渡されないときに繰り返さない）
const REOPEN_INTERVAL_MS = 30000;
// パネルごとの視点・計測・描き込みの控え（workspaceState）。開き直すタブに引き継ぐ
const VIEW_STATES_KEY = 'viewStates';

/** 控えの 1 件 */
interface SavedView {
  key: string; // reviveKey
  column: number | undefined;
  state: object;
}

export function activate(context: vscode.ExtensionContext) {
  // 出力パネルの「JP STL Viewer」。3D が白くなる・消えるといった、後から再現しにくい不具合を追うためのログ
  const log = vscode.window.createOutputChannel('JP STL Viewer', { log: true });
  const provider = new StlPreviewProvider(context, log);
  const pointing = new PointingChannel(log, (folder, command, fileUri) => provider.handleCommand(folder, command, fileUri));
  provider.bindPointing(pointing);
  pointing.watch();
  context.subscriptions.push(
    log,
    provider.watchOrphans(),
    // retainContextWhenHidden は使わない。裏のタブまで WebGL コンテキストと GPU メモリを持ち続けると、
    // webview 全体で共有するコンテキスト数の上限やメモリ不足で、表のタブの 3D が消えることがある。
    // 裏に回ると webview は破棄され、戻ると作り直される（視点と計測は webview の state から戻す）
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, provider, {
      supportsMultipleEditorsPerDocument: true,
    }),
    // .kicad_pcb 用。同じ provider で開き、resolveCustomEditor が拡張子で流れを分ける
    vscode.window.registerCustomEditorProvider(PCB_VIEW_TYPE, provider, {
      supportsMultipleEditorsPerDocument: true,
    }),
    // kicad-cli のパスの設定が変わったら、前に見つけたものを捨てて探し直す
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('jpstlviewer.kicadCliPath')) {
        provider.resetKicadCli();
      }
    }),
    vscode.commands.registerCommand('jpstlviewer.probe', () => provider.probeVisible()),
    // 指示モードの通り道。Claude が inbox に書いた命令を見張り、宛先のパネルへ届ける。使わなければ何も起きない（フォルダも作らない）
    pointing,
    vscode.commands.registerCommand('jpstlviewer.open', (uri?: vscode.Uri) => {
      const target = uri ?? vscode.window.activeTextEditor?.document.uri;
      if (!target) {
        vscode.window.showWarningMessage('開く STL / 3MF / glTF / STEP / IGES / KiCad 基板のファイルを選んでください');
        return;
      }
      vscode.commands.executeCommand('vscode.openWith', target, isPcbUri(target) ? PCB_VIEW_TYPE : VIEW_TYPE);
    }),
    vscode.commands.registerCommand('jpstlviewer.openInKicad', (uri?: vscode.Uri) => {
      const target = uri ?? activePcbUri();
      if (!target) {
        vscode.window.showWarningMessage('開く .kicad_pcb ファイルを選んでください');
        return;
      }
      return provider.openInKicad(target);
    }),
  );
}

export function deactivate() {}

function reviveKey(uri: vscode.Uri, viewType: string): string {
  return `${viewType} ${uri.toString()}`;
}

function isPcbUri(uri: vscode.Uri): boolean {
  return uri.path.toLowerCase().endsWith('.kicad_pcb');
}

/** .glb / .gltf は three の GLTFLoader で読む（.kicad_pcb の書き出しの GLB は従来の読み方のまま） */
function isGltfUri(uri: vscode.Uri): boolean {
  return isGltfPath(uri.path);
}

/** STEP / IGES は webview の occt-import-js（WASM）で読む。拡張子で種類を決める */
function cadKindOf(uri: vscode.Uri): 'step' | 'iges' | null {
  if (/\.(step|stp)$/i.test(uri.path)) return 'step';
  if (/\.(iges|igs)$/i.test(uri.path)) return 'iges';
  return null;
}

/** CAD の分割の細かさ。不正な値は normal にする */
function cadQualityOf(value: string): 'coarse' | 'normal' | 'fine' {
  return value === 'coarse' || value === 'fine' ? value : 'normal';
}

/** アクティブなタブが KiCad 基板のプレビューか .kicad_pcb のテキストなら、その uri */
function activePcbUri(): vscode.Uri | undefined {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (input instanceof vscode.TabInputCustom && input.viewType === PCB_VIEW_TYPE) {
    return input.uri;
  }
  const doc = vscode.window.activeTextEditor?.document.uri;
  return doc && isPcbUri(doc) ? doc : undefined;
}

/** kicad-cli の stderr から、画面に出す要点（末尾の数行）を取る。全文は出力パネルに出す */
function summarizeStderr(message: string): string {
  const lines = message.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const tail = lines.slice(-3).join(' / ');
  return tail.length > 300 ? `${tail.slice(0, 300)}…` : tail;
}

/**
 * バイナリ STL はヘッダの三角形数とファイル長が一致するかで「書き込み完了」を判定できる。
 * ASCII STL は末尾の endsolid の有無で判定する。3MF（ZIP）は ZIP の終端で判定する。
 */
function isCompleteFile(data: Uint8Array): boolean {
  if (isZip(data)) {
    return isCompleteZip(data);
  }
  if (data.byteLength < 84) {
    return false;
  }
  const head = new TextDecoder().decode(data.subarray(0, 5)).toLowerCase();
  const tail = new TextDecoder().decode(data.subarray(Math.max(0, data.byteLength - 256))).toLowerCase();
  if (head === 'solid' && tail.includes('endsolid')) {
    return true;
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const triangles = view.getUint32(80, true);
  return 84 + triangles * 50 === data.byteLength;
}

/** 末尾の空白・改行・NUL・0x1A（DOS の EOF）を除いた終端の位置を返す */
function trimmedEnd(data: Uint8Array): number {
  let end = data.byteLength;
  while (end > 0) {
    const c = data[end - 1];
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x00 || c === 0x1a) {
      end--;
    } else {
      break;
    }
  }
  return end;
}

/** STEP は末尾に ISO-10303-21 の終端 END-ISO-10303-21; が書かれて終わる。無ければ書き込み途中 */
function isCompleteStep(data: Uint8Array): boolean {
  const end = trimmedEnd(data);
  // 第 3 版の署名の節が終端の後ろに来ることがあるので、窓は広めに取る
  const tail = new TextDecoder().decode(data.subarray(Math.max(0, end - 4096), end));
  return /END-ISO-10303-21\s*;/.test(tail);
}

/**
 * IGES は固定長 80 桁のレコードで、最後のレコード（終了セクション）の 73 桁目（添字 72）が T。無ければ書き込み途中。
 * 改行のない固定長のファイルもあるので、改行が無ければ末尾から 80 文字ぶんを最後のレコードとする
 */
function isCompleteIges(data: Uint8Array): boolean {
  const end = trimmedEnd(data);
  const tail = new TextDecoder().decode(data.subarray(Math.max(0, end - 256), end));
  const lines = tail.split(/\r\n|\r|\n/);
  const last = lines.length > 1 ? lines[lines.length - 1] : tail.slice(-80);
  return last.length > 72 && last[72] === 'T';
}

/** 3MF（ZIP）の判定。webview 側（threemf.ts の isZip）にも同じ判定がある */
function isZip(data: Uint8Array): boolean {
  return data.byteLength >= 4 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04;
}

/**
 * 3MF は ZIP。ZIP は末尾に中央ディレクトリ終端（"PK\x05\x06"＋固定 18 バイト＋コメント）を書いて終わるので、
 * それが末尾にそろっていれば書き込み完了とみなす
 */
function isCompleteZip(data: Uint8Array): boolean {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  // コメントは最大 65535 バイト
  for (let i = data.byteLength - 22; i >= Math.max(0, data.byteLength - 22 - 65535); i--) {
    if (view.getUint32(i, true) === 0x06054b50 && i + 22 + view.getUint16(i + 20, true) === data.byteLength) {
      return true;
    }
  }
  return false;
}

class StlPreviewProvider implements vscode.CustomReadonlyEditorProvider {
  private panelCount = 0;
  // 開いているパネル（コマンド「描画の状態をログに出す」で、表に出ているものに確認を頼むため）
  private readonly panels = new Set<vscode.WebviewPanel>();
  // 指示モードの宛先の台帳（開いているパネル 1 枚ごとの記録）
  private readonly entries = new Set<PanelEntry>();
  // Claude の印の正本（ファイルの実体の uri ごと）。webview が作り直されるたびに送り直す。
  // 挿入順＝最近使った順。workspaceState にも書き、拡張の再起動のあとも残す（constructor で読み戻す）
  private readonly claudeMarks = new Map<string, ClaudeMark[]>();
  // 「Claude に送る」の書き出し先（activate が bindPointing で渡す）
  private pointing: PointingChannel | undefined;
  // 見つかった kicad-cli。書き出しのたびに探さないための控え。
  // 見つからなかった結果は控えない（KiCad をあとから入れても、開き直さずに拾えるように）
  private kicadCli: KicadCli | undefined;

  // 探索中の Promise。複数のパネルが同時に書き出しを始めても、探索を 1 回にまとめて共有する
  private findingCli: Promise<KicadCli | KicadMissing> | undefined;
  // 設定の変更で進める。探索中に変わったら、古い設定で見つけた結果を控えに書き戻さない
  private kicadCliEpoch = 0;

  resetKicadCli() {
    this.kicadCli = undefined;
    this.findingCli = undefined;
    this.kicadCliEpoch++;
  }

  private findCli(): Promise<KicadCli | KicadMissing> {
    if (this.kicadCli) {
      return Promise.resolve(this.kicadCli);
    }
    if (this.findingCli) {
      return this.findingCli;
    }
    const epoch = this.kicadCliEpoch;
    const configured = vscode.workspace.getConfiguration('jpstlviewer').get<string>('kicadCliPath', '');
    const finding = (async () => {
      try {
        const found = await findKicadCli(configured);
        // 見つからなかった結果は控えない（KiCad をあとから入れた場合に備える）
        if (epoch === this.kicadCliEpoch && 'path' in found) {
          this.kicadCli = found;
        }
        return found;
      } finally {
        if (epoch === this.kicadCliEpoch) {
          this.findingCli = undefined;
        }
      }
    })();
    this.findingCli = finding;
    return finding;
  }

  /** KiCad で開く。kicad-cli が見つからなくても、OS の既定のアプリで開く */
  async openInKicad(uri: vscode.Uri) {
    if (uri.scheme !== 'file') {
      vscode.window.showWarningMessage('KiCad で開けるのはローカルのファイルだけです');
      return;
    }
    try {
      const cli = await this.findCli();
      await launchKicad('path' in cli ? cli.path : undefined, uri.fsPath);
    } catch (err) {
      this.log.error(`KiCad で開けなかった: ${err}`);
      vscode.window.showErrorMessage(`KiCad で開けませんでした: ${err}`);
    }
  }

  /** 表に出ているパネルに、描き直して画面の色をログに出すよう頼む */
  probeVisible() {
    const visible = [...this.panels].filter((p) => p.visible);
    if (visible.length === 0) {
      this.log.info('描画の確認: 表に出ている JP STL Viewer がない');
    }
    for (const p of visible) {
      p.webview.postMessage({ type: 'probe' });
    }
    this.log.show(true);
  }

  private readonly glbCache: GlbCache;

  // media/occt の js と wasm。STEP / IGES を開くときに一度だけ読み、Promise を覚えて使い回す
  private occtLoading: Promise<{ js: string; wasm: Uint8Array } | undefined> | undefined;

  private loadOcct(): Promise<{ js: string; wasm: Uint8Array } | undefined> {
    this.occtLoading ??= (async () => {
      try {
        const dir = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'occt');
        const [js, wasm] = await Promise.all([
          vscode.workspace.fs.readFile(vscode.Uri.joinPath(dir, 'occt-import-js.js')),
          vscode.workspace.fs.readFile(vscode.Uri.joinPath(dir, 'occt-import-js.wasm')),
        ]);
        // readFile は Buffer を返すので、素の Uint8Array に写してから送る
        return { js: new TextDecoder().decode(js), wasm: new Uint8Array(wasm) };
      } catch (err) {
        this.log.error(`media/occt を読めなかった（STEP / IGES は表示できない）: ${err}`);
        // 読めなかった結果は覚えない（ビルドし直した後に開き直せば拾えるように）
        this.occtLoading = undefined;
        return undefined;
      }
    })();
    return this.occtLoading;
  }

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: vscode.LogOutputChannel,
  ) {
    this.glbCache = new GlbCache(vscode.Uri.joinPath(context.globalStorageUri, 'glb').fsPath);
    this.loadClaudeMarks();
  }

  bindPointing(channel: PointingChannel) {
    this.pointing = channel;
  }

  private marksKey(uri: vscode.Uri): string {
    return vscode.Uri.file(realPathOf(uri.fsPath)).toString();
  }

  /** workspaceState に覚えておいた Claude の印を読み戻す（印は 1 つずつ検査し、壊れたものは捨てる。上限も掛ける） */
  private loadClaudeMarks() {
    for (const [key, marks] of restoreClaudeMarks(this.context.workspaceState.get<unknown>(CLAUDE_MARKS_KEY))) {
      this.claudeMarks.set(key, marks);
    }
  }

  /** 1 ファイルぶんの Claude の印を入れ替える。最近使った順に並べ直し、件数・ファイル数・全体の大きさの上限を超えた古いものを捨て、workspaceState に書く */
  private storeClaudeMarks(key: string, marks: ClaudeMark[]) {
    this.claudeMarks.delete(key);
    if (marks.length > 0) {
      this.claudeMarks.set(key, marks);
    }
    limitClaudeMarks(this.claudeMarks);
    void this.context.workspaceState.update(CLAUDE_MARKS_KEY, Object.fromEntries(this.claudeMarks));
  }

  /**
   * marks の op と face の op を Claude の印の一覧に畳み込む（marks の replace の既定は置き換え。false なら追記）。
   * face の op は { kind: 'face', at, normal?, text? } の印として今ある印に足す（replace: false の marks と同じ）
   */
  private foldMarks(key: string, ops: PointOp[]) {
    for (const op of ops) {
      if (op.op === 'marks') {
        const set = Array.isArray(op.set) ? op.set : [];
        this.storeClaudeMarks(key, op.replace === false ? [...(this.claudeMarks.get(key) ?? []), ...set] : [...set]);
      } else if (op.op === 'face') {
        const mark: ClaudeMark = {
          kind: 'face',
          at: op.at,
          ...(op.normal ? { normal: op.normal } : {}),
          ...(op.text !== undefined ? { text: op.text } : {}),
        };
        this.storeClaudeMarks(key, [...(this.claudeMarks.get(key) ?? []), mark]);
      }
    }
  }

  /** ref の版のファイルを取る（git show）。失敗は理由つきで返し、ログに残す。budgetMs は使える時間（省くと既定の上限） */
  private async readGhost(uri: vscode.Uri, ref: string, tagForLog: string, budgetMs?: number): Promise<GhostResult> {
    if (uri.scheme !== 'file') {
      return { ok: false, error: 'ローカルのファイルだけ前の版を取れます' };
    }
    const result = await readPreviousVersion(realPathOf(uri.fsPath), ref, budgetMs);
    this.log.info(`[${tagForLog}] 指示: 前の版 ${JSON.stringify(ref)}: ${result.ok ? `${result.data.byteLength} バイト` : `失敗（${result.error}）`}`);
    return result;
  }

  /** 実体のパスが同じファイルを表示しているパネル（綴りの大文字小文字・シンボリックリンクの違いは実体で吸収する） */
  private findEntries(real: string): PanelEntry[] {
    return [...this.entries].filter((e) => !e.disposed && e.real !== '' && e.real === real);
  }

  /** パネルを「生きている（point を受けられる）」に切り替え、待っている全員を起こす */
  private setAlive(e: PanelEntry) {
    clearTimeout(e.graceTimer);
    e.graceTimer = undefined;
    e.alive = true;
    e.wasAlive = false;
    for (const w of e.waiters.splice(0)) w(true);
  }

  /** 待っている命令をその場で理由つきの ok:false にする（20 秒待たせない） */
  private failPending(e: PanelEntry, reason: string) {
    for (const [id, resolvePending] of [...e.pending]) {
      e.pending.delete(id);
      resolvePending({ ok: false, error: reason, panel: e.tag });
    }
  }

  /** loaded・再読込の状態が変わったことを待ち手に知らせる */
  private wakeState(e: PanelEntry) {
    for (const w of e.stateWaiters.splice(0)) w();
  }

  /** 時間切れの理由。閉じられた・読み込みが終わっていない場合は、それを理由にする */
  private timeoutError(e: PanelEntry, fallback: string): string {
    if (e.disposed) return 'ビューアが閉じられました';
    if (!e.loaded) return `読み込みが終わりませんでした（${POINT_TIMEOUT_MS / 1000} 秒）。もう一度送ってください`;
    return fallback;
  }

  /** パネルが point を受けられる（ready 済み）ようになるのを待つ。deadline（ms の時刻）までに間に合わなければ false */
  private waitAlive(e: PanelEntry, deadline: number): Promise<boolean> {
    if (e.alive) return Promise.resolve(true);
    const remain = deadline - Date.now();
    if (e.disposed || remain <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        const i = e.waiters.indexOf(finish);
        if (i >= 0) e.waiters.splice(i, 1);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), remain);
      e.waiters.push(finish);
      // 裏に回ったあと破棄されずに戻った webview は ready を送り直さない。ready が来ていないまましばらく待ったら生きているとみなす
      // （ready が来ているなら、その処理が終わって alive にするのを待つ）。タイマーは待ち手が何人いても 1 つで、alive にすると全員を起こす
      if (e.wasAlive && !e.readySeen && !e.graceTimer) {
        e.graceTimer = setTimeout(() => {
          e.graceTimer = undefined;
          if (e.panel.visible && !e.alive && !e.readySeen) this.setAlive(e);
        }, POINT_READY_GRACE_MS);
      }
    });
  }

  /** 読み込みが終わり、再読込の予約も進行も無い状態になるのを待つ。deadline までに間に合わなければ false */
  private async waitLoaded(e: PanelEntry, deadline: number): Promise<boolean> {
    while (!(e.loaded && !e.reloadPending && e.sending === 0)) {
      const remain = deadline - Date.now();
      if (e.disposed || remain <= 0) return false;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, remain);
        e.stateWaiters.push(done);
      });
    }
    return true;
  }

  /** ファイルの更新時刻・大きさが最後に webview へ送ったときと違えば、再読込を起こす（まだ予約も進行も無いとき） */
  private async refreshIfStale(e: PanelEntry) {
    if (e.uri.scheme !== 'file' || !e.sent || e.reloadPending || e.sending > 0) return;
    try {
      const st = await vscode.workspace.fs.stat(e.uri);
      if ((st.mtime !== e.sent.mtime || st.size !== e.sent.size) && !e.reloadPending && e.sending === 0) {
        this.log.info(`[${e.tag}] 指示: ファイルが送った後に変わっているので再読込を起こす`);
        e.requestReload();
      }
    } catch (err) {
      this.log.warn(`[${e.tag}] 指示: ファイルの更新を確かめられなかった: ${err}`);
    }
  }

  /**
   * 検査を通った命令を宛先のパネルへ届けて結果を返す（PointingChannel の handler）。
   * 宛先: file の実体を表示しているパネル。無ければ開く。複数なら表に出ているものの中で最後に触ったもの。
   * 裏のパネルは、印だけの命令なら表に出さず覚えるだけ（deferred）、それ以外は reveal して撮る
   */
  async handleCommand(_folder: vscode.WorkspaceFolder, command: PointCommand, fileUri: vscode.Uri): Promise<PointOutcome> {
    const deadline = Date.now() + POINT_TIMEOUT_MS;
    const real = fileUri.fsPath;
    const key = this.marksKey(fileUri);
    const marksOnly = command.ops.every((o) => o.op === 'marks');
    // 先に印の正本へ畳み込む（webview が後から作り直されても ready で送り直せる）。
    // 開けない・パネルが現れないで失敗したときは、畳み込む前の値に戻す
    const before = this.claudeMarks.get(key);
    const rollback = () => {
      if (command.ops.some((o) => o.op === 'marks' || o.op === 'face')) this.storeClaudeMarks(key, before ? [...before] : []);
    };
    this.foldMarks(key, command.ops);

    let candidates = this.findEntries(real);
    if (candidates.length === 0) {
      this.log.info(`指示: ${command.file} は開いていないので開く`);
      try {
        await vscode.commands.executeCommand('vscode.openWith', fileUri, isPcbUri(fileUri) ? PCB_VIEW_TYPE : VIEW_TYPE, {
          preview: false,
          preserveFocus: true,
        });
      } catch (err) {
        rollback();
        return { ok: false, error: `ビューアで開けませんでした: ${err}` };
      }
      // resolveCustomEditor が台帳に載せるのを待つ
      while (candidates.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, POINT_POLL_MS));
        candidates = this.findEntries(real);
      }
      if (candidates.length === 0) {
        rollback();
        return { ok: false, error: 'ビューアを開いたが、パネルが現れませんでした（時間切れ）' };
      }
    }
    // 表に出ているものを優先し、その中で最後に触ったもの
    const entry = [...candidates].sort((a, b) => Number(b.panel.visible) - Number(a.panel.visible) || b.lastTouched - a.lastTouched)[0];

    if (marksOnly) {
      // 印だけの命令は webview の返事を待たない（正本へは畳み込み済み）。裏なら表に出たとき描くので deferred
      if (!entry.panel.visible) {
        this.log.info(`[${entry.tag}] 指示: 裏のタブなので印だけ覚える（表に出たとき描く）`);
        return { ok: true, deferred: true, panel: entry.tag };
      }
      if (!(await this.waitAlive(entry, deadline))) {
        return { ok: false, error: this.timeoutAliveError(entry), panel: entry.tag };
      }
      // id が空の point は印の同期だけで、webview は返事をしない
      entry.panel.webview
        .postMessage({ type: 'point', id: '', ops: [], claudeMarks: this.claudeMarks.get(key) ?? [] })
        .then(
          (ok) => ok || this.log.warn(`[${entry.tag}] 指示: 印の同期が届かず`),
          (e) => this.log.error(`[${entry.tag}] 指示: 印の同期の送信で例外: ${e}`),
        );
      return { ok: true, panel: entry.tag };
    }
    if (!entry.panel.visible) {
      this.log.info(`[${entry.tag}] 指示: 裏のタブを表に出す（reveal）`);
      entry.panel.reveal(entry.panel.viewColumn, true);
    }
    if (!(await this.waitAlive(entry, deadline))) {
      return { ok: false, error: this.timeoutAliveError(entry), panel: entry.tag };
    }
    // 書き出してすぐ撮っても古い形を撮らない: ファイルが送った後に変わっていれば再読込を起こし、再読込が済むまで待つ
    await this.refreshIfStale(entry);
    if (!(await this.waitLoaded(entry, deadline))) {
      return { ok: false, error: this.timeoutError(entry, `ビューアの読み込みが終わりませんでした（${POINT_TIMEOUT_MS / 1000} 秒）`), panel: entry.tag };
    }

    // ghost の op（ref が文字列）があれば、前の版を取って point に添える。ref が null（解除）のときは添えない
    let ghost: { ref: string; ok: boolean; data?: Uint8Array; error?: string } | undefined;
    const ghostOp = [...command.ops].reverse().find((o): o is Extract<PointOp, { op: 'ghost' }> => o.op === 'ghost' && typeof o.ref === 'string');
    if (ghostOp && typeof ghostOp.ref === 'string') {
      // 命令の残り時間（期限 − いま − 予備）と上限の小さい方で取る。足りなければ理由が返る
      const r = await this.readGhost(entry.uri, ghostOp.ref, entry.tag, Math.min(GHOST_MAX_MS, deadline - Date.now() - GHOST_RESERVE_MS));
      ghost = r.ok ? { ref: ghostOp.ref, ok: true, data: r.data } : { ref: ghostOp.ref, ok: false, error: r.error };
    }

    return new Promise<PointOutcome>((resolve) => {
      const timer = setTimeout(() => {
        entry.pending.delete(command.id);
        this.log.warn(`[${entry.tag}] 指示: ${command.id} は結果が返らず時間切れ`);
        resolve({
          ok: false,
          error: this.timeoutError(entry, `ビューアから結果が返りませんでした（時間切れ ${POINT_TIMEOUT_MS / 1000} 秒）`),
          panel: entry.tag,
        });
      }, Math.max(0, deadline - Date.now()));
      entry.pending.set(command.id, (outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      });
      // 届かなかったときは、この命令だけをその場で失敗にする
      const undelivered = (reason: string) => {
        const r = entry.pending.get(command.id);
        if (r) {
          entry.pending.delete(command.id);
          r({ ok: false, error: reason, panel: entry.tag });
        }
      };
      entry.panel.webview
        // deadline は拡張の時間切れの時刻。webview は期限を過ぎた命令を実行せず捨てる
        .postMessage({ type: 'point', id: command.id, ops: command.ops, claudeMarks: this.claudeMarks.get(key) ?? [], deadline, ...(ghost ? { ghost } : {}) })
        .then(
          (ok) => {
            if (!ok) {
              this.log.warn(`[${entry.tag}] 指示: point が届かず`);
              undelivered('ビューアに命令を届けられませんでした');
            }
          },
          (e) => {
            this.log.error(`[${entry.tag}] 指示: point の送信で例外: ${e}`);
            undelivered(`ビューアに命令を届けられませんでした（${e}）`);
          },
        );
    });
  }

  /** 準備（ready）が間に合わなかったときの理由。閉じられていればそう書く */
  private timeoutAliveError(e: PanelEntry): string {
    return e.disposed ? 'ビューアが閉じられました' : `ビューアの準備が間に合いませんでした（${POINT_TIMEOUT_MS / 1000} 秒）`;
  }

  // ---- 拡張ホストの再起動からの復旧 ----
  // 拡張ホストだけが再起動する（拡張の更新・有効化の変更・異常終了）と、VSCode は開いていたカスタムエディタを
  // 新しい拡張ホストに渡し直さない。画面は残るが postMessage はどこにも届かず、裏から戻ると「受け取り中」のまま止まる。
  // 表に出ているタブは正常なら必ず resolveCustomEditor に来るので、来ないものを見つけて閉じて開き直す。
  // まだ表に出ていないタブは、ウィンドウの復元で受け渡しを待っているだけのことがあるので触らない（表に出たときに確かめる）
  private orphanTimer: ReturnType<typeof setTimeout> | undefined;
  private reopening = false;
  private readonly reopenedAt = new Map<string, number>();
  // 開き直すタブに渡す控え（reviveKey → state）
  private readonly restores = new Map<string, object>();

  watchOrphans(): vscode.Disposable {
    this.pruneViewStates();
    const schedule = () => {
      clearTimeout(this.orphanTimer);
      this.orphanTimer = setTimeout(() => void this.reopenOrphans(), ORPHAN_WAIT_MS);
    };
    schedule();
    const tabs = vscode.window.tabGroups.onDidChangeTabs(schedule);
    const groups = vscode.window.tabGroups.onDidChangeTabGroups(schedule);
    return new vscode.Disposable(() => {
      clearTimeout(this.orphanTimer);
      tabs.dispose();
      groups.dispose();
    });
  }

  /** タブがこの拡張のプレビューで、今の拡張ホストにつながっていなければ、その uri と viewType を返す（裏のタブは復元待ちのこともある） */
  private unresolved(tab: vscode.Tab | undefined, column: number): { uri: vscode.Uri; viewType: string } | undefined {
    if (!(tab?.input instanceof vscode.TabInputCustom)) {
      return undefined;
    }
    const { uri, viewType } = tab.input;
    if (viewType !== VIEW_TYPE && viewType !== PCB_VIEW_TYPE) {
      return undefined;
    }
    const known = [...this.entries].some(
      (e) => e.panel.viewType === viewType && e.uri.toString() === uri.toString() && e.panel.viewColumn === column,
    );
    return known ? undefined : { uri, viewType };
  }

  private async reopenOrphans(): Promise<void> {
    if (this.reopening) {
      return; // 進行中のループが、増えた分も見る
    }
    this.reopening = true;
    try {
      // 開き直すとタブと列の情報が作り直されるので、1 ファイルごとに取り直す
      for (;;) {
        const orphan = vscode.window.tabGroups.all
          .map((g) => this.unresolved(g.activeTab, g.viewColumn))
          .find((o) => o && Date.now() - (this.reopenedAt.get(reviveKey(o.uri, o.viewType)) ?? -Infinity) > REOPEN_INTERVAL_MS);
        if (!orphan) {
          return;
        }
        this.reopenedAt.set(reviveKey(orphan.uri, orphan.viewType), Date.now());
        await this.reopenFile(orphan.uri, orphan.viewType);
      }
    } catch (err) {
      this.log.error(`復旧に失敗: ${err}`);
    } finally {
      this.reopening = false;
    }
  }

  /**
   * 取り残されたファイルのタブを開き直す。VSCode は同じファイルのタブで文書を共有し、1 枚でも残っていると
   * 前の拡張ホストの文書を使い回して開けない（An error occurred while loading view）ので、ほかの列の分も全部閉じてから開く
   */
  private async reopenFile(uri: vscode.Uri, viewType: string): Promise<void> {
    const groups = vscode.window.tabGroups;
    const key = reviveKey(uri, viewType);
    const targets = groups.all.flatMap((group) =>
      group.tabs.flatMap((tab, index) => {
        const o = this.unresolved(tab, group.viewColumn);
        return o && reviveKey(o.uri, o.viewType) === key
          ? [{ tab, index, viewColumn: group.viewColumn, inActiveGroup: group.isActive, isPinned: tab.isPinned, isPreview: tab.isPreview, only: group.tabs.length === 1 }]
          : [];
      }),
    );
    this.log.info(`復旧: 拡張ホストの再起動で取り残されたタブを開き直す: ${uri.fsPath}（${targets.length} 枚）`);
    const saved = targets.map((t) => this.takeViewState(key, t.viewColumn));
    // 列に 1 枚だけのタブを閉じると列ごと消えて並びが崩れるので、開き直すまで仮のタブで列を保つ
    const holders =
      groups.all.length > 1
        ? targets
            .filter((t) => t.only)
            .map((t) => vscode.window.createWebviewPanel('jpstlviewer.holder', '開き直しています…', { viewColumn: t.viewColumn, preserveFocus: true }))
        : [];
    try {
      await groups.close(targets.map((t) => t.tab), true);
      for (const [i, t] of targets.entries()) {
        const state = saved[i];
        if (state) {
          this.restores.set(key, state);
        } else {
          this.restores.delete(key);
        }
        await vscode.commands.executeCommand('vscode.openWith', uri, viewType, { viewColumn: t.viewColumn, preserveFocus: true, preview: t.isPreview });
        // 位置とピン留めはアクティブな列でしか戻せない（コマンドがアクティブなエディタに効くため）
        const now = groups.activeTabGroup.activeTab?.input;
        if (t.inActiveGroup && now instanceof vscode.TabInputCustom && now.uri.toString() === uri.toString()) {
          await vscode.commands.executeCommand('moveActiveEditor', { to: 'position', by: 'tab', value: t.index + 1 });
          if (t.isPinned) {
            await vscode.commands.executeCommand('workbench.action.pinEditor');
          }
        }
      }
    } finally {
      this.restores.delete(key);
      for (const h of holders) {
        h.dispose();
      }
    }
  }

  private viewStates(): Record<string, SavedView> {
    return { ...this.context.workspaceState.get<Record<string, SavedView>>(VIEW_STATES_KEY) };
  }

  /** パネルの控えを置き換える（undefined で消す） */
  private saveViewState(panelId: string, view: SavedView | undefined): void {
    const all = this.viewStates();
    if (view) {
      all[panelId] = view;
    } else if (panelId in all) {
      delete all[panelId];
    } else {
      return;
    }
    void this.context.workspaceState.update(VIEW_STATES_KEY, all);
  }

  /** 控えを取り出す。同じファイルを並べて開いていたら、同じ列のものを優先する */
  private takeViewState(key: string, column: number): object | undefined {
    const found = Object.entries(this.viewStates()).filter(([, v]) => v.key === key);
    const hit = found.find(([, v]) => v.column === column) ?? found[0];
    if (!hit) {
      return undefined;
    }
    this.saveViewState(hit[0], undefined);
    return hit[1].state;
  }

  /** もうタブの無いファイルの控えを捨てる */
  private pruneViewStates(): void {
    const open = new Set(
      vscode.window.tabGroups.all.flatMap((g) =>
        g.tabs.flatMap((t) => (t.input instanceof vscode.TabInputCustom ? [reviveKey(t.input.uri, t.input.viewType)] : [])),
      ),
    );
    const all = Object.entries(this.viewStates());
    const kept = all.filter(([, v]) => open.has(v.key));
    if (kept.length !== all.length) {
      void this.context.workspaceState.update(VIEW_STATES_KEY, Object.fromEntries(kept));
    }
  }

  openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
    return { uri, dispose: () => {} };
  }

  async resolveCustomEditor(document: vscode.CustomDocument, panel: vscode.WebviewPanel): Promise<void> {
    const mediaRoot = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    panel.webview.options = { enableScripts: true, localResourceRoots: [mediaRoot] };
    const uri = document.uri;
    const panelId = randomUUID();
    // 復旧で開き直したタブなら、前の画面の状態を最初の init で渡す
    const restore = this.restores.get(reviveKey(uri, panel.viewType));
    const isPcb = isPcbUri(uri);
    const isGltf = isGltfUri(uri);
    const cad = cadKindOf(uri);
    // CSP で eval を許すか。STEP / IGES は最初から。glTF は KTX2 テクスチャを使うと読んで分かったときに許し、HTML を入れ直す（sendFile）
    let allowEval = cad !== null;
    panel.webview.html = this.buildHtml(panel.webview, mediaRoot, allowEval);
    // 実行中の KiCad 書き出し。新しい書き出しの開始・裏に回る・閉じるで中断する
    let exporting: AbortController | undefined;
    const abortExport = () => {
      exporting?.abort();
      exporting = undefined;
    };
    let disposed = false;
    let ready = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastReinit = 0;
    // webview が作り直される（隠れる・reinit・ready）たびに進める。前の webview 向けに走っていた読み込みを、
    // 新しい webview に届けない（届くと、戻したばかりの視点と計測を消してしまう）
    let generation = 0;
    let changedWhileHidden = false;
    // webview の個体の番号。ready と reinit のときだけ進める（裏に回るたびに進む generation とは別）。
    // 裏に回っても破棄されずに戻った webview は同じ番号のままなので、表示済みかどうかの判定に使える
    let webviewId = 0;
    // 基板の最初の load を届けた webview の番号。webview は最初の load の前の reload を捨てるので、
    // まだ届けていない個体では reload を load に読み替える（書き出しの中断・失敗・kicad-cli 不在の後の保存に備える）。
    // 表示済みの個体に load を送ると視点と計測が消えるので、届けた個体には必ず reload で送る
    let loadedWebview = -1;
    // ログの行頭に付ける「ファイル名#パネル番号」（同じファイルを複数開いても見分けられるように）
    const tag = `${uri.path.split('/').pop()}#${++this.panelCount}`;
    const log = (message: string) => this.log.info(`[${tag}] ${message}`);
    log(`開いた: ${uri.fsPath}`);
    this.panels.add(panel);
    // 指示モードの台帳に載せる（閉じたら外す）
    const entry: PanelEntry = {
      uri,
      real: uri.scheme === 'file' ? realPathOf(uri.fsPath) : '',
      marksKey: this.marksKey(uri),
      panel,
      tag,
      lastTouched: Date.now(),
      alive: false,
      wasAlive: false,
      readySeen: false,
      graceTimer: undefined,
      disposed: false,
      loaded: false,
      sentBytes: undefined,
      reloadPending: false,
      sending: 0,
      sent: undefined,
      requestReload: () => {},
      stateWaiters: [],
      waiters: [],
      pending: new Map(),
    };
    this.entries.add(entry);
    const markAlive = () => this.setAlive(entry);

    // .kicad_pcb は kicad-cli で GLB に書き出して送る。書き出しは 10 秒ほどかかることがある
    const sendPcb = async (kind: 'load' | 'reload') => {
      const gen = generation;
      const target = webviewId;
      if (uri.scheme !== 'file') {
        panel.webview.postMessage({ type: 'error', message: 'KiCad 基板のプレビューはローカルのファイルだけ対応しています' });
        return;
      }
      // 新しい保存が来たら、書き出し中の古いものは捨てる
      abortExport();
      const ac = new AbortController();
      exporting = ac;
      const stale = () => disposed || gen !== generation || ac.signal.aborted;
      const clearStatus = () => {
        if (!stale()) {
          panel.webview.postMessage({ type: 'status', message: '' });
        }
      };
      try {
        // 書き出しの前のファイルの更新時刻・大きさ（送ったあとにファイルが変わったかを見分けるため）
        let stamp: { mtime: number; size: number } | undefined;
        try {
          const st = await vscode.workspace.fs.stat(uri);
          stamp = { mtime: st.mtime, size: st.size };
        } catch {
          // 取れなければ記録しない（変わったかの確認ができないだけ）
        }
        const cli = await this.findCli();
        if (stale()) {
          log(`${kind} を中断（KiCad を探している間に替わった）`);
          return;
        }
        if ('missing' in cli) {
          log(`kicad-cli が使えない: ${cli.missing}${cli.version ? `（${cli.version}）` : ''}`);
          // 書き出し中の表示が残らないよう、案内を出す前に消す
          clearStatus();
          panel.webview.postMessage({ type: 'kicadMissing', reason: cli.missing, version: cli.version });
          return;
        }
        // GLB を webview に届ける。note はログに添える由来（キャッシュ・書き出し）
        const deliver = async (data: Uint8Array, note: string) => {
          // 作り直し中の新しい webview には ready より先に送らない（新しい側は ready → load で読み直すので失われない）
          if (target !== webviewId || !ready) {
            log(`${kind} を送らず（webview が替わった・まだ ready でない: 個体 ${target} → ${webviewId}）`);
            return;
          }
          // 種類は送る直前に決める（最初の load の送信待ちの間に始まった reload も、届いた後なら reload にする）
          const sendKind = loadedWebview === target ? 'reload' : 'load';
          const prevLoaded = entry.loaded;
          const prevBytes = entry.sentBytes;
          entry.loaded = false;
          entry.sentBytes = data.byteLength;
          const delivered = await panel.webview
            .postMessage({ type: sendKind, name: uri.path.split('/').pop(), data })
            .then(
              (ok) => ok,
              (e) => {
                log(`${sendKind} の送信で例外: ${e}`);
                return false;
              },
            );
          if (delivered) {
            loadedWebview = target;
            entry.sent = stamp;
          } else {
            // 届かなかった読み込みの loaded は来ない。前の値に戻し、待っている命令を起こす
            entry.loaded = prevLoaded;
            entry.sentBytes = prevBytes;
            this.wakeState(entry);
          }
          log(`${sendKind} を送った: ${note}・${data.byteLength} バイト・世代 ${gen}${delivered ? '' : '・届かず'}`);
          clearStatus();
        };
        // 基板が前回の書き出しから変わっていなければ、残しておいた GLB を使う（書き出しは数十秒かかる）
        const cacheKey = await this.glbCache.key(uri.fsPath, cli.path, cli.version);
        if (stale()) {
          return;
        }
        const cached = cacheKey ? await this.glbCache.get(cacheKey) : undefined;
        if (stale()) {
          log(`${kind} を中断（キャッシュを読んでいる間に替わった）`);
          return;
        }
        if (cached) {
          await deliver(cached, 'キャッシュ');
          return;
        }
        // 前回この基板にかかった時間を添えて、webview に進み具合の見込みを出させる（kicad-cli は途中経過を出さない）
        const expectedMs = this.context.globalState.get<Record<string, number>>(EXPORT_MS_KEY)?.[uri.fsPath];
        panel.webview.postMessage({ type: 'status', message: 'KiCad で書き出し中…', expectedMs });
        for (let attempt = 0; attempt < 2; attempt++) {
          const started = Date.now();
          try {
            const data = await exportGlb(cli.path, uri.fsPath, ac.signal);
            const elapsed = Date.now() - started;
            // 中断されずに書き出せたものは、表示に使わなくても残す（すぐ開き直したときに使える）
            this.saveExportMs(uri.fsPath, elapsed);
            if (cacheKey) {
              void this.glbCache.put(cacheKey, data);
            }
            if (stale()) {
              log(`${kind} を破棄（書き出している間に替わった: 世代 ${gen} → ${generation}）`);
              return;
            }
            await deliver(data, `書き出し ${elapsed} ms・${attempt + 1} 回目`);
            return;
          } catch (err) {
            if ((err as Error)?.name === 'AbortError' || stale()) {
              log(`${kind} の書き出しを中断`);
              return;
            }
            const message = err instanceof Error ? err.message : String(err);
            log(`書き出しに失敗（${attempt + 1} 回目・${Date.now() - started} ms）: ${message}`);
            if (attempt === 0) {
              // 保存の途中のファイルを読んだ可能性があるので、少し置いて 1 回だけやり直す
              await new Promise((r) => setTimeout(r, RETRY_INTERVAL_MS));
              if (stale()) {
                log(`${kind} を中断（やり直しを待っている間に替わった）`);
                return;
              }
              continue;
            }
            this.log.error(`[${tag}] KiCad での書き出しに失敗しました:\n${message}`);
            this.log.show(true);
            clearStatus();
            panel.webview.postMessage({ type: 'error', message: `KiCad での書き出しに失敗しました: ${summarizeStderr(message)}` });
          }
        }
      } catch (err) {
        // findCli などが投げた場合。握りつぶすと未処理の拒否になり、画面も「書き出し中」のまま残る
        if (!stale()) {
          const message = err instanceof Error ? err.message : String(err);
          this.log.error(`[${tag}] ${kind} で想定外のエラー: ${message}`);
          clearStatus();
          panel.webview.postMessage({ type: 'error', message: `KiCad 基板を読み込めませんでした: ${message}` });
        }
      } finally {
        if (exporting === ac) {
          exporting = undefined;
        }
      }
    };

    // 読み込みの送信が進行中の間は entry.sending を数える（命令を配る前に、再読込が済むのを待てるように）
    const send = async (kind: 'load' | 'reload') => {
      entry.sending++;
      try {
        await (isPcb ? sendPcb(kind) : sendFile(kind));
      } finally {
        entry.sending--;
        this.wakeState(entry);
      }
    };

    // glTF が参照している外部ファイル（.bin・画像）の監視。読むたびに参照先に合わせて張り直す
    const resourceWatchers = new Map<string, vscode.FileSystemWatcher>();
    const watchResources = (targets: vscode.Uri[]) => {
      const keep = new Set(targets.map((t) => t.toString()));
      for (const [key, w] of resourceWatchers) {
        if (!keep.has(key)) {
          w.dispose();
          resourceWatchers.delete(key);
        }
      }
      for (const t of targets) {
        const key = t.toString();
        if (resourceWatchers.has(key)) continue;
        const w = vscode.workspace.createFileSystemWatcher(
          new vscode.RelativePattern(vscode.Uri.joinPath(t, '..'), t.path.split('/').pop() ?? ''),
        );
        w.onDidChange(scheduleReload);
        w.onDidCreate(scheduleReload);
        resourceWatchers.set(key, w);
      }
    };

    /** glTF の参照先を読む。キーは JSON に書かれた uri のまま（webview の GLTFLoader がその文字列で引く） */
    const readGltfResources = async (data: Uint8Array) => {
      const resources: Record<string, Uint8Array> = {};
      const missing: string[] = [];
      const dir = vscode.Uri.joinPath(uri, '..');
      const targets: vscode.Uri[] = [];
      for (const ref of externalUris(data)) {
        const target = vscode.Uri.joinPath(dir, uriToRelativePath(ref));
        targets.push(target);
        try {
          resources[ref] = new Uint8Array(await vscode.workspace.fs.readFile(target));
        } catch {
          missing.push(ref);
        }
      }
      if (missing.length) {
        log(`参照先が見つからない: ${missing.join(', ')}`);
      }
      if (!disposed) {
        watchResources(targets);
      }
      return { resources, missing };
    };

    const sendFile = async (kind: 'load' | 'reload') => {
      const gen = generation;
      for (let attempt = 0; attempt <= RETRY_COUNT; attempt++) {
        if (disposed || gen !== generation) {
          log(`${kind} を中断（webview が替わった: 世代 ${gen} → ${generation}）`);
          return;
        }
        try {
          // 読む前の更新時刻・大きさ（読んでいる間に変わっていれば、次に確かめたとき違いが出て再読込になる）
          const st = await vscode.workspace.fs.stat(uri);
          const data = await vscode.workspace.fs.readFile(uri);
          if (gen !== generation) {
            log(`${kind} を破棄（読んでいる間に webview が替わった: 世代 ${gen} → ${generation}）`);
            return;
          }
          const complete = isGltf
            ? isCompleteGltf(data)
            : cad === 'step'
              ? isCompleteStep(data)
              : cad === 'iges'
                ? isCompleteIges(data)
                : isCompleteFile(data);
          if (complete || attempt === RETRY_COUNT) {
            // KTX2 テクスチャの展開には eval が要る。許していない webview なら許した HTML で作り直し、その ready から読み直させる
            if (isGltf && !allowEval && usesBasisTexture(data)) {
              allowEval = true;
              rebuildWebview('KTX2 テクスチャを使うので、eval を許した webview に作り直す');
              return;
            }
            // glTF が参照する .bin や画像も読んで添える（webview はファイルを読めない）
            const { resources, missing } = isGltf ? await readGltfResources(data) : { resources: undefined, missing: [] };
            if (gen !== generation) {
              log(`${kind} を破棄（参照先を読んでいる間に webview が替わった: 世代 ${gen} → ${generation}）`);
              return;
            }
            // readFile は Node の Buffer を返す。Buffer は toJSON を持つので、そのまま送ると
            // {type:'Buffer', data:[…]} に化ける。素の Uint8Array に写してから送る
            // 送信の失敗は読み直しで取り戻さない（catch に落ちると同じものを二度送ってしまう）
            const prevLoaded = entry.loaded;
            const prevBytes = entry.sentBytes;
            entry.loaded = false;
            entry.sentBytes = data.byteLength;
            const delivered = await panel.webview
              .postMessage({ type: kind, name: uri.path.split('/').pop(), data: new Uint8Array(data), resources, missing })
              .then(
                (ok) => ok,
                (e) => {
                  log(`${kind} の送信で例外: ${e}`);
                  return false;
                },
              );
            if (delivered) {
              entry.sent = { mtime: st.mtime, size: st.size };
            } else {
              // 届かなかった読み込みの loaded は来ない。前の値に戻し、待っている命令を起こす
              entry.loaded = prevLoaded;
              entry.sentBytes = prevBytes;
              this.wakeState(entry);
            }
            const extra = resources ? `・参照先 ${Object.keys(resources).length} 個${missing.length ? `（見つからない ${missing.length} 個）` : ''}` : '';
            log(`${kind} を送った: ${data.byteLength} バイト${extra}・${attempt + 1} 回目${complete ? '' : '（不完全なまま）'}・世代 ${gen}${delivered ? '' : '・届かず'}`);
            return;
          }
        } catch (err) {
          if (gen !== generation) {
            return;
          }
          if (attempt === RETRY_COUNT) {
            log(`読み込みに失敗: ${err}`);
            panel.webview.postMessage({ type: 'error', message: `読み込みに失敗しました: ${err}` });
            return;
          }
        }
        await new Promise((r) => setTimeout(r, RETRY_INTERVAL_MS));
      }
    };

    const scheduleReload = () => {
      if (!ready) {
        return;
      }
      if (!panel.visible) {
        // 隠れている間は読まず、表に戻ったときにまとめて読み直す
        changedWhileHidden = true;
        return;
      }
      clearTimeout(timer);
      entry.reloadPending = true;
      timer = setTimeout(() => {
        timer = undefined;
        entry.reloadPending = false;
        // send は sending を同期で増やすので、予約中 → 進行中の間に「何も無い」瞬間は無い
        void send('reload');
        this.wakeState(entry);
      }, RELOAD_DEBOUNCE_MS);
    };
    entry.requestReload = scheduleReload;
    // デバウンスの予約を取り消す（ready・reinit・裏に回るとき）。待っている命令を起こす
    const cancelReloadTimer = () => {
      clearTimeout(timer);
      timer = undefined;
      entry.reloadPending = false;
      this.wakeState(entry);
    };

    // ワークスペース外のファイルも監視できるよう、親フォルダ＋ファイル名の相対パターンで張る
    const dir = vscode.Uri.joinPath(uri, '..');
    const name = uri.path.split('/').pop() ?? '';
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(dir, name));
    watcher.onDidChange(scheduleReload);
    watcher.onDidCreate(scheduleReload);

    const configListener = vscode.workspace.onDidChangeConfiguration((e) => {
      if (isPcb && e.affectsConfiguration('jpstlviewer.kicadCliPath')) {
        // 探し直しの捨ては activate 側の listener がする（先に登録されており、こちらの再読込は 250ms 後なので必ず後になる）。
        // 案内を出していた画面は書き出し直す。STL / 3MF のパネルは読み直さない
        scheduleReload();
      }
      if (e.affectsConfiguration('jpstlviewer')) {
        panel.webview.postMessage({ type: 'config', config: this.readConfig() });
      }
    });

    panel.webview.onDidReceiveMessage(async (msg) => {
      switch (msg.type) {
        case 'log':
          log(`webview: ${msg.message}`);
          break;
        case 'ready': {
          // 拡張とつながっていることをすぐ返す（init は occt の読み込みで遅れることがある）
          void panel.webview.postMessage({ type: 'hello' });
          ready = true;
          // ready が来た印（alive にするのは init を送り終えてから。grace の決め打ちは ready が来ていないときだけ）
          entry.readySeen = true;
          // 作り直された webview は何も読んでいない
          entry.loaded = false;
          entry.sentBytes = undefined;
          entry.sent = undefined;
          generation++;
          webviewId++;
          const id = webviewId;
          log(`ready（世代 ${generation}・個体 ${webviewId}）`);
          changedWhileHidden = false;
          cancelReloadTimer();
          // STEP / IGES のときだけ occt を載せる（読めなければ載せず、webview が案内を出す）。
          // 待つ間に保存で reload が先に届いても、webview は最初の load より前の reload を捨てるので害は無い
          const occt = cad ? await this.loadOcct() : undefined;
          if (disposed || !ready || id !== webviewId) {
            log(`init を破棄（occt を読んでいる間に閉じた、または webview が替わった: 個体 ${id} → ${webviewId}）`);
            break;
          }
          panel.webview.postMessage({
            type: 'init',
            restore,
            config: this.readConfig(),
            isPcb,
            isGltf,
            cad,
            occt,
            // 初めて開くファイルか。glTF は初めてなら、最後に使った材質ではなく「ファイルの材質」で始める
            hasFileLook: uri.toString() in this.fileLooks(),
            name: uri.path.split('/').pop(), // 読み込み中の表示に、データが届く前からファイル名を出す
            look: { ...this.context.globalState.get<Look>(STATE_KEY), ...this.fileLooks()[uri.toString()] },
          }).then(
            (ok) => ok || log('init が届かず'),
            (e) => log(`init の送信で例外: ${e}`),
          );
          // 指示モード: init の後に、この uri の Claude の印を送り直す（裏から戻って作り直された webview に印を戻す）。
          // id が空の point は印の同期だけで、webview は返事をしない。待っていた命令はこの後に送る
          const syncMarks = this.claudeMarks.get(this.marksKey(uri));
          if (syncMarks && syncMarks.length > 0) {
            panel.webview.postMessage({ type: 'point', id: '', ops: [], claudeMarks: syncMarks });
          }
          markAlive();
          send('load');
          break;
        }
        case 'openKicadDownload':
          vscode.env.openExternal(vscode.Uri.parse(KICAD_DOWNLOAD_URL));
          break;
        case 'openInKicad':
          this.openInKicad(uri);
          break;
        case 'viewState':
          if (msg.state && typeof msg.state === 'object') {
            this.saveViewState(panelId, { key: reviveKey(uri, panel.viewType), column: panel.viewColumn, state: msg.state });
          }
          break;
        case 'look':
          this.saveLook(uri, msg.look as Look);
          break;
        case 'copyColor':
          this.copyColor(uri, msg.color as string);
          break;
        case 'copyStlColors':
          this.copyStlColors(uri, msg.colors as { from: string; to: string }[]);
          break;
        case 'loaded':
          // load / reload の解析が終わった（ok が false なら読めなかった。待っている命令は止めず、そのまま実行して結果で分かるようにする）
          log(`指示: webview が読み込みを終えた（${msg.ok ? 'ok' : '失敗'}・${typeof msg.bytes === 'number' ? msg.bytes : '?'} バイト）`);
          // 送ったバイト数と違う loaded は前の読み込みのもの。新しい読み込みを済んだと見なさない。
          // 失敗（ok:false）は読み込みの経路を通らない（error・kicadMissing）ことがあり、バイト数が合わないので、止めずに受ける
          if (msg.ok && msg.bytes !== entry.sentBytes) {
            log(`指示: 送ったバイト数（${entry.sentBytes ?? 'なし'}）と違う loaded なので読み込み済みにしない`);
            break;
          }
          entry.loaded = true;
          this.wakeState(entry);
          break;
        case 'pointResult': {
          const resolveResult = entry.pending.get(msg.id);
          if (!resolveResult) {
            log(`指示: 待っていない結果を捨てた（id ${msg.id}・時間切れの後かもしれない）`);
            break;
          }
          entry.pending.delete(msg.id);
          resolveResult({
            ok: !!msg.ok,
            error: typeof msg.error === 'string' ? msg.error : undefined,
            panel: tag,
            png: toBytes(msg.png),
            camera: msg.camera,
            parts: msg.parts,
            marks: msg.marks,
            memo: typeof msg.memo === 'string' ? sanitizeMemo(msg.memo) : undefined,
            section: msg.section === undefined ? undefined : sanitizeSection(msg.section),
          });
          break;
        }
        case 'sendMarks': {
          // 「Claude に送る」。webview からの入力なので形を検査し、壊れた要素は捨ててから note.md にする
          const receivedAt = Date.now(); // 所要時間のログ用
          // 返事は必ず返す（返さないと webview が「送っています…」のまま残る）。seq は webview が振った連番をそのまま返す
          const reply = (r: { ok: boolean; path?: string; error?: string }) =>
            panel.webview.postMessage({ type: 'sendMarksResult', seq: msg.seq, ok: r.ok, path: r.path, error: r.error }).then(
              (ok) => ok || log('指示: sendMarksResult が届かず'),
              (e) => log(`指示: sendMarksResult の送信で例外: ${e}`),
            );
          try {
            const camera = sanitizeCamera(msg.camera);
            if (!this.pointing) {
              reply({ ok: false, error: '指示の通り道が起動していません' });
              break;
            }
            if (!camera) {
              reply({ ok: false, error: '視点の情報が壊れていたので送れませんでした' });
              break;
            }
            const result = await this.pointing.writeNote(
              uri,
              {
                camera,
                parts: sanitizeParts(msg.parts),
                marks: sanitizeMarks(msg.marks),
                memo: sanitizeMemo(msg.memo),
                section: sanitizeSection(msg.section),
              },
              toBytes(msg.png),
            );
            const wroteAt = Date.now();
            if (result.ok && result.path) {
              // コピーだけ失敗してもファイルは書けているので、ok のまま理由を添える
              let copyError: string | undefined;
              try {
                await vscode.env.clipboard.writeText(`指示: ${result.path}`);
                vscode.window.setStatusBarMessage(`Claude に送りました: ${result.path}（「指示: …」をクリップボードにコピー済み）`, 5000);
              } catch (err) {
                log(`指示: クリップボードにコピーできなかった: ${err}`);
                copyError = `ファイルは書けましたが、クリップボードにコピーできませんでした（${result.path}）`;
                vscode.window.setStatusBarMessage(`Claude に送りました: ${result.path}（クリップボードへのコピーは失敗）`, 5000);
              }
              const handoff = typeof msg.sentAt === 'number' ? `${receivedAt - msg.sentAt}ms` : '不明';
              log(`「Claude に送る」の時間（拡張側）: 画面からの受け渡し ${handoff} / 書き込み ${wroteAt - receivedAt}ms / クリップボード ${Date.now() - wroteAt}ms`);
              reply({ ...result, ...(copyError ? { error: copyError } : {}) });
            } else {
              vscode.window.setStatusBarMessage(`Claude に送れませんでした: ${result.error ?? ''}`, 5000);
              reply(result);
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            log(`指示: 「Claude に送る」で例外: ${message}`);
            reply({ ok: false, error: `送れませんでした: ${message}` });
          }
          break;
        }
        case 'ghostRequest': {
          // 「前の版」ボタン。ref は外からの入力（readPreviousVersion が検査する）
          const ref = typeof msg.ref === 'string' ? msg.ref : '';
          const r = await this.readGhost(uri, ref, tag);
          panel.webview.postMessage(r.ok ? { type: 'ghostData', ref, ok: true, data: r.data } : { type: 'ghostData', ref, ok: false, error: r.error });
          break;
        }
        case 'reinit':
          // GPU の描画が戻らない。HTML を入れ直して webview を作り直す（作り直した側がまた ready を送ってくる）
          // 間隔の制限は自動の作り直しが繰り返すのを止めるためのもの。ボタンから頼まれたときは制限しない
          if (!msg.manual && Date.now() - lastReinit < REINIT_MIN_INTERVAL_MS) {
            log('reinit を断った（前回から間がない）');
            panel.webview.postMessage({ type: 'error', message: 'GPU の描画が戻りません。タブを閉じて開き直してください' });
            break;
          }
          lastReinit = Date.now();
          rebuildWebview(`reinit: webview を作り直す${msg.manual ? '（ボタンから）' : ''}`);
          break;
      }
    });

    /** HTML を入れ直して webview を作り直す（作り直した側がまた ready を送ってくる）。sendFile からも呼ぶ */
    const rebuildWebview = (reason: string) => {
      log(reason);
      ready = false;
      entry.alive = false;
      entry.wasAlive = false;
      entry.readySeen = false;
      entry.loaded = false;
      entry.sentBytes = undefined;
      entry.sent = undefined;
      // 待っている命令は作り直しで消えるので、その場で失敗にする
      this.failPending(entry, 'ビューアを作り直したため中断しました');
      generation++;
      webviewId++;
      abortExport();
      cancelReloadTimer();
      // buildHtml は毎回ちがう nonce を入れるので HTML が変わり、webview が読み込み直される
      panel.webview.html = this.buildHtml(panel.webview, mediaRoot, allowEval);
    };

    // 裏に回ると webview はふつう破棄され、戻ると作り直されて ready → load で読み直す。
    // 破棄されなかった場合に備え、隠れている間の変更は表に戻ったときに読み直す
    let wasVisible = panel.visible;
    panel.onDidChangeViewState(() => {
      // 指示モード: 最後に触った時刻（表に出た・active になった）を覚える
      const becameVisible = panel.visible && !wasVisible;
      if (panel.visible !== wasVisible) {
        wasVisible = panel.visible;
        log(panel.visible ? '表に出た' : '裏に回った');
      }
      if (becameVisible || (panel.visible && panel.active)) {
        entry.lastTouched = Date.now();
      }
      if (becameVisible) {
        // 破棄されずに表へ戻った webview に、裏の間に覚えた印を送る（破棄されていれば届かないだけで、ready でもう一度送られる）
        void panel.webview
          .postMessage({ type: 'point', id: '', ops: [], claudeMarks: this.claudeMarks.get(entry.marksKey) ?? [] })
          .then(undefined, (e) => log(`指示: 印の同期の送信で例外: ${e}`));
      }
      // 裏に回ったら webview は無いものとして扱う
      if (!panel.visible && entry.alive) {
        entry.alive = false;
        entry.wasAlive = true;
        entry.readySeen = false;
      }
      if (!panel.visible) {
        // 待っている命令は裏に回った webview から返らないので、その場で失敗にする
        this.failPending(entry, 'ビューアが裏に回ったため中断しました');
        // 保存の debounce 待ちや書き出し中だったなら、表に戻ったときにやり直す
        if (exporting || timer) {
          changedWhileHidden = true;
        }
        cancelReloadTimer();
        generation++;
        abortExport();
      } else if (changedWhileHidden) {
        changedWhileHidden = false;
        scheduleReload();
      }
    });

    panel.onDidDispose(() => {
      log('閉じた');
      this.saveViewState(panelId, undefined);
      this.panels.delete(panel);
      this.entries.delete(entry);
      entry.disposed = true;
      clearTimeout(entry.graceTimer);
      entry.graceTimer = undefined;
      for (const w of entry.waiters.splice(0)) w(false);
      this.failPending(entry, 'ビューアが閉じられました');
      this.wakeState(entry);
      disposed = true;
      abortExport();
      clearTimeout(timer);
      watcher.dispose();
      for (const w of resourceWatchers.values()) {
        w.dispose();
      }
      resourceWatchers.clear();
      configListener.dispose();
    });
  }

  /** AI に「このパーツをこの色に」と頼めるよう、ファイルの場所と色を 1 行にしてコピーする */
  private async copyColor(uri: vscode.Uri, color: string) {
    const hex = color.toLowerCase();
    const n = parseInt(hex.slice(1), 16);
    const rgb = `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
    const path = vscode.workspace.asRelativePath(uri, false);
    await vscode.env.clipboard.writeText(`${path} の色: ${hex}（RGB ${rgb}）`);
    vscode.window.setStatusBarMessage(`色をコピーしました: ${hex}`, 3000);
  }

  /** STL の色ごとの置き換えをコピーする。変えた色があれば「元 → 新」、無ければ STL の色の一覧 */
  private async copyStlColors(uri: vscode.Uri, colors: { from: string; to: string }[]) {
    const rgb = (hex: string) => {
      const n = parseInt(hex.slice(1), 16);
      return `RGB ${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
    };
    const path = vscode.workspace.asRelativePath(uri, false);
    const changed = colors.filter((c) => c.from !== c.to);
    const text = changed.length
      ? [`${path} の色の変更:`, ...changed.map((c) => `${c.from} → ${c.to}（${rgb(c.to)}）`)].join('\n')
      : [`${path} の色:`, ...colors.map((c) => `${c.from}（${rgb(c.from)}）`)].join('\n');
    await vscode.env.clipboard.writeText(text);
    vscode.window.setStatusBarMessage(changed.length ? `色の変更をコピーしました（${changed.length} 色）` : '色の一覧をコピーしました', 3000);
  }

  private saveExportMs(pcb: string, ms: number) {
    const all = { ...this.context.globalState.get<Record<string, number>>(EXPORT_MS_KEY) };
    // 消してから入れ直して、挿入順＝最近使った順にする
    delete all[pcb];
    all[pcb] = ms;
    const keys = Object.keys(all);
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_EXPORT_MS))) {
      delete all[old];
    }
    this.context.globalState.update(EXPORT_MS_KEY, all);
  }

  private fileLooks(): Record<string, FileLook> {
    return this.context.globalState.get<Record<string, FileLook>>(FILES_KEY) ?? {};
  }

  private saveLook(uri: vscode.Uri, look: Look) {
    // STL の色の置き換えと基板の隠した層はそのファイルだけのもの。ほかのファイルに引き継がないよう共通の見た目には入れない
    const { colorMap, hiddenLayers, ...shared } = look;
    // 「ファイルの材質」は glTF にしか無いので、ほかのファイルの既定には引き継がない（前の材質を残す）
    if (shared.material === FILE_MATERIAL) {
      shared.material = this.context.globalState.get<Look>(STATE_KEY)?.material ?? shared.material;
    }
    this.context.globalState.update(STATE_KEY, shared);
    const files = this.fileLooks();
    const key = uri.toString();
    // 消してから入れ直して、挿入順＝最近使った順にする
    delete files[key];
    files[key] = { material: look.material, color: look.color, useStlColor: look.useStlColor, colorMap: colorMap ?? {}, hiddenLayers: hiddenLayers ?? [] };
    const keys = Object.keys(files);
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_FILE_LOOKS))) {
      delete files[old];
    }
    this.context.globalState.update(FILES_KEY, files);
  }

  private readConfig() {
    const c = vscode.workspace.getConfiguration('jpstlviewer');
    return {
      creaseAngle: c.get<number>('creaseAngle', 30),
      floatRatio: c.get<number>('floatRatio', 0.05),
      periodicRedraw: c.get<boolean>('periodicRedraw', true),
      cadQuality: cadQualityOf(c.get<string>('cadQuality', 'normal')),
    };
  }

  /** allowEval: STEP / IGES と、KTX2 テクスチャを使う glTF のパネルだけ true。occt・Basis のトランスコーダ（emscripten の embind）が関数を new Function で作るため */
  private buildHtml(webview: vscode.Webview, mediaRoot: vscode.Uri, allowEval: boolean): string {
    const nonce = [...Array(32)].map(() => Math.floor(Math.random() * 36).toString(36)).join('');
    const script = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'webview.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'webview.css'));
    const decoders = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'decoders'));
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} blob: data:`,
      `style-src ${webview.cspSource}`,
      // wasm-unsafe-eval は WebAssembly のコンパイルだけを許す（JS の eval は許さない）。glTF の meshopt 圧縮の展開に使う
      // STEP / IGES と KTX2 テクスチャを使う glTF のパネルだけ unsafe-eval も許す。occt-import-js・Basis の embind が呼び出しの関数を new Function で作り、
      // blob の Worker は文書の CSP を引き継ぐので Worker だけ緩めることはできない。ほかのパネル（STL・KTX2 を使わない glTF・基板）は厳しいまま残す。
      // メインスレッドにも効くので、ファイル由来の文字列（部品名など）は textContent / テキストノードだけで扱い、innerHTML・eval 系に渡さないこと
      `script-src 'nonce-${nonce}' 'wasm-unsafe-eval'${allowEval ? " 'unsafe-eval'" : ''}`,
      // 解析の Worker は webview.js に埋め込んだ JS を blob から起動する
      'worker-src blob:',
      // glTF の埋め込みバッファ・テクスチャは GLTFLoader が blob: / data: から fetch で読む。
      // Draco / KTX2 のデコーダ（media/decoders/）は DRACOLoader / KTX2Loader が webview の URI から fetch で読む
      `connect-src ${webview.cspSource} blob: data:`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${style}">
</head>
<body>
<!-- 画面の部品は webview.js 側で組み立てる（HTML と JS の版ずれで壊れないように） -->
<script nonce="${nonce}" src="${script}" data-decoders="${decoders}/" data-host="vscode"></script>
</body>
</html>`;
  }
}
