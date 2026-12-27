// 指示モードの画面（「指示」ボタン・道具の帯・印の一覧のパネル・描くモードの縁取りと札）の DOM。
// 組み立てと更新だけをここに書く。道具の切り替えの規則（計測との排他など）・キー・保存・送信は main.ts が持ち、
// ここは marks の状態を読んで見た目に映し、ボタンが押されたら options の関数を呼ぶだけにする。
// 「指示」を押すまでは DOM を作らない（ボタン 1 つだけ。使っていないときの負荷を今と同じにする）。
import { MARK_COLORS, type MarkColor, type Marks, type Tool, type UserMark } from './marks';
import type { FaceFit } from './facepick';

// ===== 見た目・並びの定数 =============================================
// 道具の帯に並べる「選んで使う」道具（ボタンは配列から作る）。並びは ペン・文字・ピン・矢印・面・穴・消しゴム
const macHost = document.documentElement.dataset.host === 'mac';
const recipient = macHost ? 'ChatGPT' : 'Claude';
const shareLabel = macHost ? 'ChatGPT 用にコピー' : 'Claude に送る';

const TOOLS: { tool: Tool; label: string; title: string }[] = [
  { tool: 'pen', label: 'ペン', title: 'クリックで点、ドラッグで線を描く（D）。もう一度押す・D・Esc で見るモードに戻る' },
  { tool: 'text', label: '文字', title: 'クリックした所に文字を置く（Enter で確定・Esc でやめる）' },
  { tool: 'pin', label: 'ピン', title: `クリックでピンを置く（A, B…。点の座標と面の向きを ${recipient} に渡す）` },
  { tool: 'arrow', label: '矢印', title: `始点 → 終点の順にクリック（Esc で始点をやめる）。差 [dx, dy, dz] を ${recipient} に渡す` },
  { tool: 'face', label: '面・穴', title: 'クリックした面・穴を拾う（平面は法線と面積、穴は直径と軸）。もう一度押す・Esc で見るモードに戻る' },
  { tool: 'eraser', label: '消しゴム', title: 'なぞった線・クリックした文字や印を 1 つずつ消す' },
];
const COLORS: { color: MarkColor; label: string }[] = [
  { color: 'red', label: '赤' },
  { color: 'blue', label: '青' },
  { color: 'green', label: '緑' },
];
const KIND_LABEL: Record<UserMark['kind'], string> = {
  pen: 'ペン', text: '文字', pin: 'ピン', arrow: '矢印', face: '面・穴',
};
/** Mac か（キーの名前・やり直しのキーの出し分け。main.ts も使う） */
export const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const BADGE_TEXT = `描くモード（Esc で戻る・${IS_MAC ? 'Option' : 'Alt'}＋ドラッグで回転）`;
const MEMO_PLACEHOLDER = '全体への指示（例: A を広げたぶん底板も追従させる）';
const NARROW_PX = 560;   // これより狭いと一覧を帯の下へ回す（webview.css の max-width: 559px と同じ境）
const LAYOUT_GAP_PX = 8; // ツールバー・帯・一覧・札の間のすき間
const POPOVER_GAP_PX = 6; // 帯を閉じているとき、ツールバーとポップオーバーの間のすき間（1 行なら css の既定 56px と同じ）
// ======================================================================

/** 一覧の「Claude の印」に出す最小限の形（ClaudeMark の一部） */
export interface ClaudeMarkRow {
  kind: string;
  text?: string;
  at?: unknown;
  to?: unknown;
  min?: unknown;
  max?: unknown;
}

const CLAUDE_KIND_LABEL: Record<string, string> = { point: '点', segment: '矢印', box: '枠', face: '面' };

/** Claude の印の種類の名前（toString など継承したキーは引かない。lib が ES2020 なので Object.hasOwn は使えない） */
function claudeKindLabel(kind: unknown): string {
  const k = String(kind);
  return Object.prototype.hasOwnProperty.call(CLAUDE_KIND_LABEL, k) ? CLAUDE_KIND_LABEL[k] : k;
}

/** 座標 1 つを「[x, y, z]」に（壊れた値は空文字）。小数 1 桁（法線などは digits で増やす） */
function fmtVec(v: unknown, digits = 1): string {
  if (!Array.isArray(v) || v.length !== 3 || !v.every((n) => typeof n === 'number' && Number.isFinite(n))) return '';
  return `[${v.map((n: number) => Number(n.toFixed(digits))).join(', ')}]`;
}

/** 長さ・面積などの数を小数 1 桁に（壊れた値は「?」） */
function fmtNum(n: unknown): string {
  return typeof n === 'number' && Number.isFinite(n) ? String(Number(n.toFixed(1))) : '?';
}

/** 拾った面・穴の内容（FaceFit の種類ごと）。cylinder は arc が 359.5 以上なら全周＝穴か軸、それ未満は R（凹・凸） */
function faceDetail(fit: FaceFit | undefined, truncated: boolean | undefined): string {
  let text = '';
  if (fit && typeof fit === 'object') {
    switch (fit.kind) {
      case 'plane':
        text = `平面 法線 ${fmtVec(fit.normal, 2)} 面積 ${fmtNum(fit.area)} mm²`;
        break;
      case 'cylinder':
        if (fit.arc >= 359.5) {
          text = `${fit.hole ? '穴' : '軸'} Ø${fmtNum(fit.diameter)} 長さ ${fmtNum(fit.length)}`;
        } else {
          text = `${fit.hole ? 'R凹' : 'R凸'} R${fmtNum(fit.diameter / 2)}（arc ${fmtNum(fit.arc)}°）`;
        }
        break;
      case 'surface':
        text = `曲面 面積 ${fmtNum(fit.area)} mm²`;
        break;
    }
  }
  return truncated ? `${text}（大きすぎて途中で打ち切り）` : text;
}

/** Claude の印の座標の文字列（点は at、矢印は at → to、枠は min〜max） */
function claudeCoords(m: ClaudeMarkRow): string {
  if (m.kind === 'point') return fmtVec(m.at);
  if (m.kind === 'segment') {
    const a = fmtVec(m.at);
    const b = fmtVec(m.to);
    return a && b ? `${a} → ${b}` : '';
  }
  if (m.kind === 'box') {
    const a = fmtVec(m.min);
    const b = fmtVec(m.max);
    return a && b ? `${a}〜${b}` : '';
  }
  if (m.kind === 'face') return fmtVec(m.at);
  return '';
}

/** ユーザーの印の内容（種類ごと）。一覧の本文と、作り直しの要否を見る鍵に使う */
function userDetail(m: UserMark): string {
  switch (m.kind) {
    case 'pen':
      return `${m.points.length} 点`;
    case 'text':
      return m.text;
    case 'pin':
      return `点 ${fmtVec(m.at)}${m.part ? ` ${m.part}` : ''}`;
    case 'arrow': {
      const d = [m.to[0] - m.from[0], m.to[1] - m.from[1], m.to[2] - m.from[2]];
      const len = Math.hypot(d[0], d[1], d[2]);
      return `差 ${fmtVec(d)} 長さ ${Number(len.toFixed(1))} mm`;
    }
    case 'face': {
      // truncated は markStore.ts の型にまだ無いことがある（約束では UserMark の face に任意で付く）ので、形を絞って読む
      const truncated = (m as { truncated?: boolean }).truncated;
      return `${faceDetail(m.fit, truncated)}${m.part ? ` ${m.part}` : ''}`;
    }
    default:
      return '';
  }
}

export interface PointUiOptions {
  marks: Marks;
  /** ツールバー（#panel）。「指示」ボタンをこの中に、帯・一覧をこの後ろに差し込む */
  toolbar: HTMLElement;
  /** 「指示」ボタンを置く位置の直前の要素（計測を消すボタン） */
  buttonAfter: HTMLElement;
  /** 一覧の「Claude の印」に出す印（届いている分。壊れた要素が混じっていても落ちない） */
  claudeMarks: () => readonly ClaudeMarkRow[];
  getMemo: () => string;
  setMemo: (memo: string) => void;
  /** 道具のボタンが押された（同じ道具なら見るモードに戻す判断は呼び出し側） */
  onPickTool: (tool: Tool) => void;
  onSend: () => void;
  /** 開閉が変わった */
  onOpenChange: (open: boolean) => void;
}

export interface PointUi {
  readonly open: boolean;
  setOpen(on: boolean): void;
  /** marks の状態（道具・色・取り消しの可否・印）を画面に映す。users は呼び出し側が取った getUserMarks() の写し（省けば取る） */
  refresh(users?: readonly UserMark[]): void;
  /** 全体への指示の欄を getMemo の値に合わせる（復元のとき） */
  syncMemo(): void;
  /** 「指示」ボタンを押せるか（モデルが無い間は押せない） */
  setEnabled(on: boolean): void;
  setSending(busy: boolean): void;
  /** 送る前の線の計算を待つ間、済んだ点の数をボタンに出す */
  setSendProgress(done: number, total: number): void;
  showResult(ok: boolean, text: string): void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function createPointUi(opts: PointUiOptions): PointUi {
  const { marks } = opts;
  let open = false;
  let built = false;
  let sending = false;

  // 印の色の持ち主は marks.ts の MARK_COLORS。css は変数だけを使う
  for (const c of COLORS) {
    document.body.style.setProperty(`--point-${c.color}`, MARK_COLORS[c.color]);
  }

  const button = el('button', undefined, '指示');
  button.id = 'pointBtn';
  button.title = macHost ? 'ChatGPT 用の画像と指示を作る（D でペン）' : 'ビューアの上に線や文字を描いて、Claude に画像と座標を送る（D でペン）';
  button.disabled = true; // モデルを読み込むまで押せない（main.ts が setEnabled で戻す）
  opts.buttonAfter.after(button);

  // 帯・一覧・縁取り・札は、最初に開いたときに作る
  let band: HTMLElement;
  let list: HTMLElement;
  let frame: HTMLElement;
  let badge: HTMLElement;
  let toolButtons: Map<Tool, HTMLButtonElement>;
  let colorButtons: Map<MarkColor, HTMLButtonElement>;
  let undoBtn: HTMLButtonElement;
  let redoBtn: HTMLButtonElement;
  let clearBtn: HTMLButtonElement;
  let sendBtn: HTMLButtonElement;
  let userBox: HTMLElement;
  let claudeBox: HTMLElement;
  let memoBox: HTMLTextAreaElement;
  let resultBox: HTMLElement;
  let listKey = '';
  let composing = false;        // メモ欄で IME の変換中か（変換中は一覧を作り直さない）
  let rebuildPending = false;   // 変換中に作り直しを後回しにした
  const memoInputs = new Map<string, HTMLInputElement>(); // 印の id → メモ欄（作り直さないとき値だけ合わせる）

  function build() {
    built = true;
    // ---- 道具の帯 ----
    band = el('div');
    band.id = 'pointBand';
    toolButtons = new Map();
    for (const t of TOOLS) {
      const b = el('button', 'pointToolBtn', t.label); // body のクラス pointTool（道具を選んでいる）と区別する
      b.title = t.title;
      b.addEventListener('click', () => opts.onPickTool(t.tool));
      toolButtons.set(t.tool, b);
      band.append(b);
    }
    const colors = el('span', 'pointColors');
    colorButtons = new Map();
    for (const c of COLORS) {
      const b = el('button', `pointColor c-${c.color}`);
      b.title = `${c.label}で描く`;
      b.setAttribute('aria-label', c.label);
      b.addEventListener('click', () => marks.setColor(c.color));
      colorButtons.set(c.color, b);
      colors.append(b);
    }
    band.append(colors);
    undoBtn = el('button', undefined, '取り消し');
    undoBtn.title = `直前の描き込みを戻す（${IS_MAC ? '⌘Z' : 'Ctrl+Z'}）`;
    undoBtn.addEventListener('click', () => marks.undo());
    redoBtn = el('button', undefined, 'やり直し');
    redoBtn.title = IS_MAC ? '取り消したものを戻す（⇧⌘Z）' : '取り消したものを戻す（Ctrl+Shift+Z / Ctrl+Y）';
    redoBtn.addEventListener('click', () => marks.redo());
    clearBtn = el('button', undefined, 'すべて消す');
    clearBtn.title = macHost ? '描き込みをすべて消す（取り消せる）' : 'ユーザーの描き込みをすべて消す（取り消せる。Claude の印は消えない）';
    clearBtn.addEventListener('click', () => marks.clearUser());
    sendBtn = el('button', 'pointSend', shareLabel);
    sendBtn.title = macHost ? '画像と座標付きの指示を用意します。自動送信はしません' : '画面の絵・視点・描き込みの座標を Claude に渡す（描き込みが無くても送れる）';
    sendBtn.addEventListener('click', () => {
      if (!sending) opts.onSend();
    });
    band.append(undoBtn, redoBtn, clearBtn, sendBtn);

    // ---- 印の一覧 ----
    list = el('div');
    list.id = 'pointList';
    userBox = el('div', 'pointItems');
    claudeBox = el('div', 'pointItems');
    memoBox = el('textarea');
    memoBox.id = 'pointMemo';
    memoBox.placeholder = MEMO_PLACEHOLDER;
    memoBox.rows = 4;
    memoBox.spellcheck = false;
    memoBox.value = opts.getMemo();
    memoBox.addEventListener('input', () => opts.setMemo(memoBox.value));
    resultBox = el('div');
    resultBox.id = 'pointResult';
    list.append(
      el('div', 'pointHead', '印の一覧'),
      userBox,
      ...(macHost ? [] : [el('div', 'pointHead', 'Claude の印'), claudeBox]),
      el('div', 'pointHead', '全体への指示'),
      memoBox,
      resultBox,
    );

    // ---- 描くモードの縁取りと札（3D の上。マウス操作は通す）----
    frame = el('div');
    frame.id = 'pointFrame';
    badge = el('div', undefined, BADGE_TEXT);
    badge.id = 'pointBadge';

    opts.toolbar.before(frame);
    opts.toolbar.after(band, list, badge);

    // 帯・一覧・札の位置はツールバーの実際の高さに合わせる（狭くて 2 行に折り返しても重ならない）。
    // ツールバー自身の見張りは createPointUi の最後で始めている（帯を開く前でもポップオーバーの位置が要るため）
    const ro = new ResizeObserver(layout);
    ro.observe(band);
    ro.observe(list);
  }

  /**
   * 帯・一覧・札の top と、ポップオーバーの top を CSS 変数に入れる。
   * 帯はツールバーの下、札は帯の下（幅が狭いときは一覧の下）、ポップオーバーは帯を開いていれば帯の下（帯に透けて重ならない）。
   * 帯を閉じているときは、ツールバーが 2 行に折り返しても重ならないようツールバーの下（1 行なら既存の 56px と同じ）
   */
  function layout() {
    const style = document.body.style;
    const set = (name: string, px: number) => {
      const v = `${Math.round(px)}px`;
      if (style.getPropertyValue(name) !== v) style.setProperty(name, v);
    };
    if (!built || !open) {
      const bottom = opts.toolbar.getBoundingClientRect().bottom;
      if (bottom > 0) {
        set('--popover-top', bottom + POPOVER_GAP_PX);
      } else {
        style.removeProperty('--popover-top'); // 隠れていて測れない。css の既定（56px）に任せる
      }
      return;
    }
    const narrow = window.innerWidth < NARROW_PX;
    const bandTop = opts.toolbar.getBoundingClientRect().bottom + LAYOUT_GAP_PX;
    set('--point-band-top', bandTop);
    const bandBottom = band.getBoundingClientRect().bottom + LAYOUT_GAP_PX; // top を入れた後の実際の位置
    set('--point-list-top', narrow ? bandBottom : bandTop);
    set('--point-badge-top', narrow ? list.getBoundingClientRect().bottom + LAYOUT_GAP_PX : bandBottom);
    set('--popover-top', bandBottom);
  }

  function renderList(users: readonly UserMark[]) {
    // 変換中の欄が消えた・フォーカスが外れたときは compositionend が来ないことがあるので、変換中の扱いをやめる
    if (composing && ![...memoInputs.values()].some((i) => i === document.activeElement)) {
      composing = false;
    }
    if (composing) {
      rebuildPending = true; // 変換中の文字を壊さない。compositionend のあとに作り直す
      return;
    }
    // 壊れた要素（null など）は拡張から届いた値に混じりうるので、ここで落とす
    const claude = opts.claudeMarks().filter((m) => m && typeof m === 'object');
    // 変わっていなければ作り直さない（描いている間は何度も呼ばれる）
    // メモは鍵に入れない（打っている途中で一覧が作り直され、フォーカスと IME の変換中の文字が飛ぶのを避ける）
    const key = JSON.stringify([
      users.map((m) => [m.id, m.label, m.color, m.part ?? '', userDetail(m)]),
      claude.map((m) => [String(m.kind), typeof m.text === 'string' ? m.text : '', claudeCoords(m)]),
    ]);
    if (key === listKey) {
      // 作り直さずに、打っていないメモ欄だけ値を合わせる（取り消し・復元でメモが変わったとき）
      for (const m of users) {
        const input = memoInputs.get(m.id);
        if (input && document.activeElement !== input && input.value !== (m.memo ?? '')) input.value = m.memo ?? '';
      }
      return;
    }
    listKey = key;
    // 作り直す前に、フォーカスのあるメモ欄の印の id と選択範囲を覚える（作り直したあと同じ id の欄に戻す）
    let focusId: string | null = null;
    let selStart: number | null = null;
    let selEnd: number | null = null;
    let selDir: 'forward' | 'backward' | 'none' | null = null;
    for (const [id, input] of memoInputs) {
      if (document.activeElement === input) {
        focusId = id;
        selStart = input.selectionStart;
        selEnd = input.selectionEnd;
        selDir = input.selectionDirection;
        break;
      }
    }
    memoInputs.clear();

    userBox.replaceChildren();
    if (users.length === 0) {
      userBox.append(el('div', 'pointEmpty', '（まだ描き込みがありません）'));
    }
    for (const m of users) {
      const card = el('div', `pointCard c-${m.color}`);
      const head = el('div', 'pointCardHead');
      head.append(el('b', undefined, `${m.label} ${KIND_LABEL[m.kind]}${m.part ? `（${m.part}）` : ''}`));
      const del = el('button', 'pointDel', '×');
      del.title = 'この印だけ消す';
      del.addEventListener('click', () => marks.removeUser(m.id));
      head.append(del);
      card.append(head);
      const detail = userDetail(m);
      if (detail) card.append(el('div', 'pointCardBody', detail));
      const memo = el('input', 'pointMemoInput');
      memo.type = 'text';
      memo.placeholder = 'メモ（この印への説明）';
      memo.spellcheck = false;
      memo.value = m.memo ?? '';
      memo.addEventListener('input', () => marks.setMemo(m.id, memo.value));
      memo.addEventListener('compositionstart', () => {
        composing = true;
      });
      memo.addEventListener('compositionend', () => {
        composing = false;
        if (rebuildPending) {
          rebuildPending = false;
          refresh(); // 変換中に溜まった変更を、確定のあとで反映する
        }
      });
      memoInputs.set(m.id, memo);
      card.append(memo);
      userBox.append(card);
    }

    claudeBox.replaceChildren();
    if (claude.length === 0) {
      claudeBox.append(el('div', 'pointEmpty', '（なし）'));
    }
    claude.forEach((m, i) => {
      const card = el('div', 'pointCard claude');
      card.append(el('div', 'pointCardHead', `◆${i + 1} ${claudeKindLabel(m.kind)}`));
      if (typeof m.text === 'string' && m.text) card.append(el('div', 'pointCardBody', m.text));
      const coords = claudeCoords(m);
      if (coords) card.append(el('div', 'pointCardCoords', coords));
      claudeBox.append(card);
    });

    // 同じ id の欄が残っていれば、フォーカスと選択範囲を戻す
    const again = focusId !== null ? memoInputs.get(focusId) : undefined;
    if (again) {
      again.focus();
      if (selStart !== null && selEnd !== null) {
        again.setSelectionRange(selStart, selEnd, selDir ?? undefined);
      }
    }
  }

  function refresh(given?: readonly UserMark[]) {
    button.classList.toggle('active', open);
    const drawing = open && marks.drawing;
    document.body.classList.toggle('pointDrawing', drawing);
    document.body.classList.toggle('pointTool', open && marks.tool !== 'none');
    document.body.dataset.pointColor = marks.color;
    if (!built) return;
    band.hidden = !open;
    list.hidden = !open;
    frame.hidden = !drawing;
    badge.hidden = !drawing;
    if (!open) {
      layout(); // ポップオーバーの位置を元に戻す
      return;
    }
    for (const [tool, b] of toolButtons) b.classList.toggle('active', marks.tool === tool);
    for (const [color, b] of colorButtons) b.classList.toggle('active', marks.color === color);
    undoBtn.disabled = !marks.canUndo;
    redoBtn.disabled = !marks.canRedo;
    const users = given ?? marks.getUserMarks();
    clearBtn.disabled = users.length === 0;
    renderList(users);
    layout();
  }

  function setOpen(on: boolean) {
    if (on === open) return;
    open = on;
    if (on && !built) build();
    refresh();
    opts.onOpenChange(open);
  }

  button.addEventListener('click', () => setOpen(!open));

  // ツールバーの高さの変化（ボタンが増えて折り返した・幅が変わった）に、ポップオーバー・帯・一覧の位置を追従させる
  new ResizeObserver(layout).observe(opts.toolbar);
  window.addEventListener('resize', layout);

  return {
    get open() {
      return open;
    },
    setOpen,
    refresh,
    syncMemo() {
      if (built) memoBox.value = opts.getMemo();
    },
    setEnabled(on) {
      button.disabled = !on;
    },
    setSending(busy) {
      sending = busy;
      if (!built) return;
      sendBtn.disabled = busy;
      sendBtn.textContent = busy ? (macHost ? '準備中…' : '送っています…') : shareLabel;
      if (busy) {
        resultBox.textContent = '';
        resultBox.className = '';
      }
    },
    setSendProgress(done, total) {
      if (!built || !sending) return;
      sendBtn.textContent = `線を計算中 ${done}/${total}`;
    },
    showResult(ok, text) {
      if (!built) return;
      resultBox.textContent = text;
      resultBox.className = ok ? 'ok' : 'error';
    },
  };
}
