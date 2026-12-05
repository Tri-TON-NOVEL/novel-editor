// ストーリー構成の画面（0.97）：「場面・人物・地域等」で書く → 区切る → 「年表」で時期をそろえる → 「章」にまとめて全体プロットへ写す
// データの中では、列（場面・人物・地域等）を areas、項目を pieces と呼ぶ（形は story.js）
import {
  normalizeStory, areaPieces, addArea, removeArea, splitPiece, mergeWithNext, moveRow, insertRow, removeRow,
  timeline, rowName, pieceChapters, inTimelineOrder, addChapterGroup, chapterPlotText,
  placePiece, insertPiece, removePiece, moveRowTo, moveTextTo, moveInChapter, splitOutTo,
} from './story.js';
import { countChars } from './format.js';

export const COLUMN_WORD = '場面・人物・地域等';

// 小さな要素づくり（textContent だけを入れるので、利用者の文字は HTML として解釈されない）
function h(tag, props = {}, ...children) {
  const n = Object.assign(document.createElement(tag), props);
  for (const c of children.flat()) if (c != null && c !== false) n.append(c);
  return n;
}
function btn(text, onClick, className = 'tool', title = '') {
  const b = h('button', { type: 'button', textContent: text, className, title });
  b.addEventListener('click', onClick);
  return b;
}
// 押しても入力欄のカーソル・選択を動かさないボタン
function keepFocus(b) {
  b.addEventListener('pointerdown', (e) => e.preventDefault());
  return b;
}
// 一番上へ・一番下へ（棒付きの矢印。本文の「一番上へ」と同じ見た目）
function jumpBtn(to, onClick, title) {
  const b = btn(to === 'top' ? '⤒' : '⤓', onClick, 'tool jump-btn', title);
  b.dataset.to = to;
  b.setAttribute('aria-label', title);
  return b;
}
function grow(t) {
  t.style.height = 'auto';
  t.style.height = `${t.scrollHeight + 2}px`;
}
const snippet = (text, n = 120) => {
  const t = text.trim().replace(/\s+/g, ' ');
  return t ? (t.length > n ? `${t.slice(0, n)}…` : t) : '（空）';
};
const areaColor = (i) => `hsl(${(i * 67 + 200) % 360} 55% 45%)`;

// OK・キャンセルの画面に、好きな中身を入れる（dialogs.js の画面と同じ見た目）
function formDialog(title, body, okLabel = 'OK', className = '') {
  return new Promise((resolve) => {
    const dlg = h('dialog', { className: 'ask-dialog' + (className ? ` ${className}` : '') });
    const form = h('form', { method: 'dialog', className: 'dialog' });
    const cancel = h('button', { type: 'button', textContent: 'キャンセル' });
    const ok = h('button', { type: 'submit', textContent: okLabel, className: 'primary' });
    form.append(h('p', { className: 'ask-message', textContent: title }), ...body, h('div', { className: 'dialog-foot' }, cancel, ok));
    dlg.append(form);
    document.body.append(dlg);
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      if (dlg.open) dlg.close();
      for (const t of dlg.querySelectorAll('#toast')) document.body.append(t);
      dlg.remove();
      resolve(v);
    };
    form.addEventListener('submit', (e) => { e.preventDefault(); finish(true); });
    cancel.addEventListener('click', () => finish(false));
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); finish(false); });
    dlg.addEventListener('close', () => finish(false));
    dlg.showModal();
    ok.focus();
  });
}

/**
 * opts:
 *   container, getProject(), changed(), ask(msg), askText(msg, value), choose(msg, choices), toast(msg), prefs,
 *   addOutlineChapter(title) → 全体プロットの章（目次には出さない）, outlineChanged()：全体プロット・目次を描き直す,
 *   chapterName(ch), find(textarea, label), copy(text, label), selectAll(id), paste(id)
 */
export function initStory(opts) {
  const { container, getProject, changed, ask, askText, toast, prefs } = opts;
  let tab = prefs.get('story.tab', 'areas');
  let areaId = null;
  let activeId = null; // 書いている項目（場面・人物・地域等の画面）
  let jumpTo = null; // 開いたときに見せる項目
  let openId = null; // 押して入力欄を広げている項目（「全文表示」「折りたたむ」を押すと閉じる）
  let shownTab = null; // いま描いているタブ（描き直しでスクロール位置を保つため）
  const selected = new Set(); // 年表で選んだ項目
  const EDITOR = 'st-editor'; // 書いている項目の入力欄の id（全て選択・貼り付けで使う）
  let regrow = null; // 書く欄の幅を見張る（ResizeObserver）

  const story = () => {
    const p = getProject();
    if (!p.story || !Array.isArray(p.story.areas)) p.story = normalizeStory(p.story);
    return p.story;
  };
  const edit = () => changed();
  const areaIndex = (s, id) => s.areas.findIndex((a) => a.id === id);
  const areaName = (a) => a?.name || '（名前なし）';
  const colorOf = (s, id) => areaColor(Math.max(0, areaIndex(s, id)));
  const visibleAreas = (s) => s.areas.filter((a) => !a.hidden);

  function render() {
    const s = story();
    for (const id of [...selected]) if (!s.pieces.some((p) => p.id === id)) selected.delete(id);
    // 描き直しても、同じタブなら縦・横のスクロール位置をそのままにする（チェックしても左上へ飛ばない）
    const keep = shownTab === tab ? {
      top: container.querySelector('.st-body')?.scrollTop || 0,
      left: container.querySelector('.st-grid-wrap')?.scrollLeft || 0,
    } : null;
    const tabs = h('div', { className: 'st-tabs' });
    tabs.setAttribute('role', 'tablist');
    for (const [key, label] of [['areas', COLUMN_WORD], ['timeline', '年表'], ['chapters', '章']]) {
      const b = btn(label, () => { tab = key; prefs.set('story.tab', key); render(); }, 'st-tab');
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(tab === key));
      tabs.append(b);
    }
    const body = h('div', { className: 'st-body' });
    container.replaceChildren(tabs, body);
    shownTab = tab;
    if (tab === 'timeline') renderTimeline(s, body);
    else if (tab === 'chapters') renderChapters(s, body);
    else renderAreas(s, body);
    if (keep && !jumpTo) {
      body.scrollTop = keep.top;
      const wrap = body.querySelector('.st-grid-wrap');
      if (wrap) wrap.scrollLeft = keep.left;
    }
    jumpTo = null;
  }

  async function addColumn(s) {
    const name = await askText(`${COLUMN_WORD}の名前（例：魔族界、主人公、王城の場面）`, '');
    if (name === null) return;
    areaId = addArea(s, name.trim()).id;
    activeId = null;
    edit();
    render();
  }

  // 列の順番を変える（隠している列は飛ばして、見えている隣の列と入れ替わる）
  function moveColumn(s, id, d) {
    const shown = s.areas.filter((a) => !a.hidden || a.id === id);
    const i = shown.findIndex((a) => a.id === id);
    const other = shown[i + d];
    if (!other) return;
    const a = s.areas[areaIndex(s, id)];
    s.areas.splice(areaIndex(s, id), 1);
    const j = areaIndex(s, other.id);
    s.areas.splice(d > 0 ? j + 1 : j, 0, a);
    edit();
    render();
  }

  // ---------- 場面・人物・地域等：列ごとに流れを書き、区切って項目にする ----------
  function renderAreas(s, body) {
    if (!s.areas.some((a) => a.id === areaId)) areaId = s.areas[0]?.id || null;
    const chips = h('div', { className: 'st-area-bar' });
    s.areas.forEach((a, i) => {
      const b = btn(areaName(a), () => { areaId = a.id; activeId = null; render(); }, 'st-chip' + (a.hidden ? ' st-hidden' : ''), a.hidden ? '年表では隠しています' : '');
      b.style.setProperty('--ac', areaColor(i));
      b.setAttribute('aria-pressed', String(a.id === areaId));
      chips.append(b);
    });
    chips.append(btn('＋ 追加', () => addColumn(s).catch(() => {}), 'tool', `${COLUMN_WORD}を足す`));
    body.append(chips);
    if (!areaId) {
      body.append(h('p', { className: 'hint', textContent: `「＋ 追加」で、${COLUMN_WORD}（国・世界・陣営・人物・場面など）を足します。それぞれ、時間の流れを気にせず書いていけます。` }));
      return;
    }
    const area = s.areas.find((a) => a.id === areaId);
    const pieces = areaPieces(s, areaId);
    if (!pieces.some((p) => p.id === activeId)) activeId = pieces[0].id;
    const active = () => s.pieces.find((p) => p.id === activeId);
    const editor = () => document.getElementById(EDITOR);
    const chars = pieces.reduce((n, p) => n + countChars(p.text).all, 0);
    const expandAll = prefs.get('story.expand', false);

    body.append(h('div', { className: 'st-tools' },
      h('span', { className: 'count', textContent: `${pieces.length}項目・${chars.toLocaleString()}字` }),
      h('span', { className: 'spacer' }),
      btn('名前を変える…', async () => {
        const name = await askText(`${COLUMN_WORD}の名前`, area.name);
        if (name === null) return;
        area.name = name.trim();
        edit();
        render();
      }),
      btn('←', () => moveColumn(s, areaId, -1), 'tool st-arrow', '左へ（年表の列の順）'),
      btn('→', () => moveColumn(s, areaId, 1), 'tool st-arrow', '右へ（年表の列の順）'),
      btn('削除', async () => {
        if (!(await ask(`「${areaName(area)}」を削除しますか？\n書いた文章（${chars.toLocaleString()}字）と、${pieces.length}つの項目も消えます。全体プロットへ写したプロットは残ります。`))) return;
        removeArea(s, areaId);
        areaId = null;
        edit();
        render();
      }, 'tool danger')));

    // 書く欄の道具（エピソードのプロット・メモと同じ並び）
    const split = keepFocus(btn('ここで区切る', () => {
      const t = editor();
      if (!t || document.activeElement !== t) { toast('区切りたい場所に、文章の中でカーソルを置いてください'); return; }
      const next = splitPiece(s, activeId, t.selectionStart);
      edit();
      activeId = next.id;
      openId = next.id;
      jumpTo = next.id;
      render();
    }, 'tool', 'カーソルの位置で項目を2つに分けます（後ろは年表の次の行へ）'));
    const send = keepFocus(btn('選択部分を移す…', () => sendSelection(s).catch(() => {}), 'tool', '選んだ文字を、ほかの列（場面・人物・地域等）の好きな時期へ移します'));
    const head = h('div', { className: 'st-tools st-edit-tools' },
      split, send,
      btn('＋ 項目', () => {
        const p = active();
        const next = insertPiece(s, areaId, p.row + 1, p.id);
        activeId = next.id;
        openId = next.id;
        jumpTo = next.id;
        edit();
        render();
      }, 'tool', '書いている項目のすぐ後ろに、空の項目を入れます'),
      btn('項目を削除', async () => {
        const p = active();
        if (p.text.trim() && !(await ask(`この項目（${countChars(p.text).all.toLocaleString()}字）を削除しますか？`))) return;
        removePiece(s, p.id);
        activeId = null;
        edit();
        render();
      }, 'tool danger'),
      h('span', { className: 'spacer' }),
      btn('検索', () => { const t = editor(); if (t) opts.find(t, `「${areaName(area)}」の項目`); }),
      btn(expandAll ? '折りたたむ' : '全文表示', () => { prefs.set('story.expand', !expandAll); openId = null; render(); }, 'tool',
        expandAll ? 'すべての項目を3行だけ出します（押した項目は広がります）' : 'すべての項目を、行数分の高さで全文を出します'),
      keepFocus(btn('全て選択', () => opts.selectAll(EDITOR))),
      btn('コピー', () => { const p = active(); if (p.text) opts.copy(p.text, 'この項目'); else toast('項目は空です'); }, 'copy'),
      keepFocus(btn('貼り付け', () => opts.paste(EDITOR), 'tool', 'クリップボードの文字を、カーソルの位置へ貼り付けます')));
    body.append(head);

    const list = h('div', { className: 'st-pieces' + (expandAll ? ' expand' : '') });
    list.style.setProperty('--ac', colorOf(s, areaId));
    const inChapter = pieceChapters(s);
    // 高さ：押した（open）項目は広い入力欄。ほかは「全文表示」なら行数分、「折りたたむ」なら3行（CSS）
    const fit = (ta) => {
      if (expandAll || ta.classList.contains('open')) grow(ta);
      else ta.style.height = '';
    };
    pieces.forEach((p, i) => {
      if (i > 0) {
        list.append(h('div', { className: 'st-cut' },
          h('span', { textContent: `区切り ・ ここから年表の ${rowName(s, p.row)}` }),
          btn('つなげる', () => { mergeWithNext(s, pieces[i - 1].id); edit(); render(); }, 'tool', '前の項目とつなげて、区切りを消します')));
      }
      const isActive = p.id === activeId;
      const t = h('textarea', { className: 'st-piece' + (isActive ? ' active' : '') + (p.id === openId ? ' open' : ''), value: p.text, spellcheck: false, placeholder: i === 0 ? `${areaName(area)}の流れを書きます。書いたあと、区切りたい場所にカーソルを置いて「ここで区切る」` : '' });
      t.setAttribute('aria-label', `${areaName(area)}の項目 ${i + 1}`);
      t.dataset.piece = p.id;
      if (isActive) t.id = EDITOR;
      const chs = inChapter.get(p.id);
      if (chs) t.title = `章：${chs.map((c) => c.title || '（無題）').join('、')}`;
      t.addEventListener('input', () => { p.text = t.value; fit(t); edit(); });
      // 押した項目が「書いている項目」になり（道具はその項目に効く）、入力欄が広がる。ほかの項目は元の高さに戻る
      t.addEventListener('focus', () => {
        activeId = p.id;
        openId = p.id;
        for (const ta of list.querySelectorAll('.st-piece')) {
          const me = ta === t;
          ta.classList.toggle('active', me);
          ta.classList.toggle('open', me);
          if (me) ta.id = EDITOR; else ta.removeAttribute('id');
          fit(ta);
        }
      });
      list.append(t);

      if (jumpTo === p.id) requestAnimationFrame(() => { t.scrollIntoView({ block: 'nearest' }); t.focus({ preventScroll: true }); });
    });
    body.append(list);
    for (const ta of list.querySelectorAll('.st-piece')) fit(ta); // 画面に出してから、すぐ高さを合わせる
    // 幅が変わったら（スクロールバーが出る・画面を回すなど）、全文が見える高さに合わせ直す
    regrow?.disconnect();
    let lastW = 0;
    regrow = new ResizeObserver(() => {
      if (list.clientWidth === lastW) return;
      lastW = list.clientWidth;
      for (const ta of list.querySelectorAll('.st-piece')) fit(ta);
    });
    regrow.observe(list);
  }

  // 選んだ文字を、ほかの列の好きな時期へ移す
  async function sendSelection(s) {
    const t = document.getElementById(EDITOR);
    if (!t || t.selectionStart === t.selectionEnd) { toast('移したい文字を、書いている項目の中で選んでください'); return; }
    const [start, end] = [t.selectionStart, t.selectionEnd];
    const src = s.pieces.find((p) => p.id === activeId);
    const to = h('select');
    s.areas.forEach((a) => to.append(new Option(areaName(a) + (a.id === src.areaId ? '（今の列）' : ''), a.id)));
    to.value = s.areas.find((a) => a.id !== src.areaId)?.id || src.areaId;
    // 時期：「列だけ選ぶ」（この項目を上・中・下に分けて、選んだ部分を新しい行へ）か、年表の行を選ぶ
    const SPLIT = 'split';
    const when = h('select');
    when.append(new Option('指定しない（この項目を分けて新しい行へ）', SPLIT));
    const n = Math.max(s.rows.length, src.row + 1);
    for (let r = 0; r < n; r++) when.append(new Option(rowName(s, r), String(r)));
    when.append(new Option('新しい行（いちばん下）', String(n)));
    when.value = SPLIT;
    const text = t.value.slice(start, end);
    const up = t.value.slice(0, start).trim();
    const down = t.value.slice(end).trim();
    const whole = !up && !down; // 全部を選んだときは項目ごと移す
    const nameOf = (id) => areaName(s.areas.find((a) => a.id === id));
    const plan = h('div', { className: 'st-send-plan' });
    const view = h('div', { className: 'st-send-view' });
    const update = () => {
      const split = when.value === SPLIT;
      // 分け方（上・中・下）
      plan.hidden = !split || whole;
      if (split && !whole) {
        const part = (label, body, cls = '') => h('div', { className: `st-send-item ${cls}` },
          h('span', { className: 'st-area-tag', textContent: label }),
          h('div', { className: 'st-send-text', textContent: body }));
        plan.replaceChildren(
          up ? part(`上：${nameOf(src.areaId)}・${rowName(s, src.row)}のまま`, up) : null,
          part(`中：「${nameOf(to.value)}」の新しい行へ移す`, text.trim(), 'here'),
          down ? part(`下：${nameOf(src.areaId)}・${up ? 'その次の新しい行' : `${rowName(s, src.row)}（1行下がる）`}`, down) : null);
        plan.style.setProperty('--ac', colorOf(s, src.areaId));
      }
      // 移す先の列の項目を並べ、新しい項目が入る場所に印を付ける
      const r = split ? src.row : Number(when.value);
      const list = areaPieces(s, to.value).filter((p) => !(whole && p.id === src.id));
      const newRow = split && !whole;
      let at = list.findIndex((p) => (newRow && !up ? p.row >= r : p.row > r));
      if (at < 0) at = list.length;
      const item = (p) => h('div', { className: 'st-send-item' + (p.id === src.id ? ' src' : '') },
        h('span', { className: 'st-area-tag', textContent: rowName(s, p.row) + (p.id === src.id ? '・移す元' : '') }),
        h('div', { className: 'st-send-text', textContent: p.text.trim() || '（空の項目）' }));
      const here = h('div', { className: 'st-send-item here' },
        h('span', { className: 'st-area-tag', textContent: newRow || r >= n ? '新しい行' : rowName(s, r) }),
        h('div', { className: 'st-send-text', textContent: `▶ ここに入ります\n${text.trim()}` }));
      const rows = list.map(item);
      rows.splice(at, 0, here);
      view.replaceChildren(...rows);
      view.style.setProperty('--ac', colorOf(s, to.value));
      requestAnimationFrame(() => here.scrollIntoView({ block: 'nearest' }));
    };
    to.addEventListener('change', update);
    when.addEventListener('change', update);
    update();
    const ok = await formDialog(`選んだ文字（${countChars(text).all.toLocaleString()}字）を移します。`, [
      h('label', { className: 'ask-select' }, '移す先（場面・人物・地域等）', to),
      h('label', { className: 'ask-select' }, '時期（年表の行）', when),
      plan,
      h('div', { className: 'st-send-head', textContent: '移す先の項目（▶ が入る場所）' }),
      view,
    ], '移す', 'st-send-dialog');
    if (!ok) return;
    let moved;
    if (when.value === SPLIT) moved = splitOutTo(s, src.id, start, end, to.value);
    else {
      if (when.value === String(n)) s.rows.push('');
      moved = moveTextTo(s, src.id, start, end, to.value, Number(when.value));
    }
    if (!moved) return;
    if (!s.pieces.some((p) => p.id === activeId)) activeId = null;
    edit();
    toast(`「${nameOf(to.value)}」の${rowName(s, moved.row)}へ移しました`);
    render();
  }

  // ---------- 年表：行（時期）× 列。項目を動かして時期をそろえ、選んで章にする ----------
  function pieceCard(s, p, { showArea = false, inChapter }) {
    const card = h('div', { className: 'st-card' });
    card.dataset.piece = p.id;
    card.style.setProperty('--ac', colorOf(s, p.areaId));
    const box = h('input', { type: 'checkbox', checked: selected.has(p.id) });
    box.setAttribute('aria-label', '章にまとめる項目として選ぶ');
    // 選ぶだけでは描き直さない（画面がその場に留まる）。数と「章に加える」だけ更新する
    box.addEventListener('change', () => { if (box.checked) selected.add(p.id); else selected.delete(p.id); updateSelection(); });
    const area = s.areas.find((a) => a.id === p.areaId);
    const text = h('button', { type: 'button', className: 'st-card-text', textContent: snippet(p.text), title: '押すと、この項目を書く画面を開きます' });
    text.addEventListener('click', () => { areaId = p.areaId; activeId = p.id; openId = p.id; jumpTo = p.id; tab = 'areas'; prefs.set('story.tab', tab); render(); });
    const grip = h('span', { className: 'st-grip', textContent: '⠿', title: 'ドラッグで移動（ほかの行・列へ、または項目の前へ）' });
    grip.setAttribute('aria-hidden', 'true');
    grip.addEventListener('pointerdown', (e) => startDrag(e, s, p, card));
    const head = h('div', { className: 'st-card-head' }, grip, h('label', {}, box),
      showArea ? h('span', { className: 'st-area-tag', textContent: areaName(area) }) : null,
      ...(inChapter.get(p.id) || []).map((c) => h('span', { className: 'st-ch-tag', textContent: c.title || '（無題の章）' })),
      h('span', { className: 'spacer' }),
      btn('↑', () => { if (moveRow(s, p.id, -1)) { edit(); render(); } }, 'tool', '前の行（時期）へ'),
      btn('↓', () => { moveRow(s, p.id, 1); edit(); render(); }, 'tool', '次の行（時期）へ'),
      btn('⋯', () => cardMenu(s, p).catch(() => {}), 'tool', 'この項目の操作'));
    card.append(head, text);
    return card;
  }

  async function cardMenu(s, p) {
    const act = await opts.choose(`項目「${snippet(p.text, 30)}」`, [
      { value: 'top', label: '一番上の行へ' },
      { value: 'bottom', label: '一番下の行へ' },
      { value: 'insert', label: '後ろに空の項目' },
      { value: 'delete', label: '削除', danger: true },
    ]);
    if (act === 'top' || act === 'bottom') { if (!moveRowTo(s, p.id, act)) toast(act === 'top' ? 'すでに一番上の行です' : 'すでに一番下の行です'); }
    else if (act === 'insert') insertPiece(s, p.areaId, p.row, p.id);
    else if (act === 'delete') {
      if (p.text.trim() && !(await ask(`この項目（${countChars(p.text).all.toLocaleString()}字）を削除しますか？`))) return;
      removePiece(s, p.id);
    } else return;
    edit();
    render();
  }

  // ドラッグで移動・挿入（マウスでも指でも。つまみ ⠿ から動かす）
  function startDrag(e, s, p, card) {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    const body = container.querySelector('.st-body');
    const wrap = container.querySelector('.st-grid-wrap');
    const rect = card.getBoundingClientRect();
    const dx = e.clientX - rect.left;
    const dy = e.clientY - rect.top;
    const ghost = card.cloneNode(true);
    ghost.classList.add('st-ghost');
    ghost.style.width = `${rect.width}px`;
    document.body.append(ghost);
    card.classList.add('st-dragging');
    let target = null;
    const mark = (el) => {
      if (target === el) return;
      target?.classList.remove('st-drop');
      target = el;
      target?.classList.add('st-drop');
    };
    const place = (ev) => {
      ghost.style.left = `${ev.clientX - dx}px`;
      ghost.style.top = `${ev.clientY - dy}px`;
      const el = document.elementFromPoint(ev.clientX, ev.clientY);
      const overCard = el?.closest('.st-card');
      mark(overCard && overCard !== card && container.contains(overCard) ? overCard : el?.closest('.st-cell, .st-tl-cards') || null);
      // 端に来たら、そちらへスクロールする
      const b = body.getBoundingClientRect();
      if (ev.clientY < b.top + 40) body.scrollTop -= 14; else if (ev.clientY > b.bottom - 40) body.scrollTop += 14;
      if (wrap) {
        const w = wrap.getBoundingClientRect();
        if (ev.clientX < w.left + 40) wrap.scrollLeft -= 14; else if (ev.clientX > w.right - 40) wrap.scrollLeft += 14;
      }
    };
    const end = (ev) => {
      window.removeEventListener('pointermove', place);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      ghost.remove();
      card.classList.remove('st-dragging');
      const t = target;
      mark(null);
      if (!t || ev.type === 'pointercancel') return;
      let moved;
      if (t.classList.contains('st-card')) {
        const q = s.pieces.find((x) => x.id === t.dataset.piece);
        moved = q && placePiece(s, p.id, q.areaId, q.row, q.id);
      } else {
        moved = placePiece(s, p.id, t.dataset.area || p.areaId, Number(t.dataset.row));
      }
      if (moved) { edit(); render(); }
    };
    place(e);
    window.addEventListener('pointermove', place);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  }

  function rowHead(s, r, empty) {
    const label = h('input', { type: 'text', className: 'st-row-label', value: s.rows[r] || '', placeholder: `${r + 1}`, autocomplete: 'off' });
    label.setAttribute('aria-label', `${r + 1}行目の名前（時期）`);
    label.addEventListener('input', () => { s.rows[r] = label.value; edit(); });
    return h('div', { className: 'st-row-head' }, label,
      h('div', { className: 'st-row-ops' },
        btn('＋上', () => { insertRow(s, r); edit(); render(); }, 'tool', 'この行の上に、空の行を1行入れる'),
        btn('＋下', () => { insertRow(s, r + 1); edit(); render(); }, 'tool', 'この行の下に、空の行を1行入れる'),
        empty ? btn('×', () => { removeRow(s, r); edit(); render(); }, 'tool', '空の行を消す') : null));
  }

  // 選んだ数・「章に加える」だけを描き直す（画面全体は描き直さない）
  let updateSelection = () => {};

  async function columnsDialog(s) {
    const boxes = s.areas.map((a, i) => {
      const box = h('input', { type: 'checkbox', checked: !a.hidden });
      const label = h('label', { className: 'check st-col-check' }, box, areaName(a));
      label.style.setProperty('--ac', areaColor(i));
      return { a, box, label };
    });
    const ok = await formDialog('年表に出す列を選びます（隠した列の項目は消えません）', [h('div', { className: 'st-col-list' }, boxes.map((b) => b.label))]);
    if (!ok) return;
    for (const { a, box } of boxes) { if (box.checked) delete a.hidden; else a.hidden = true; }
    edit();
    render();
  }

  function renderTimeline(s, body) {
    if (!s.areas.length) {
      body.append(h('p', { className: 'hint', textContent: `まず「${COLUMN_WORD}」で列を足し、流れを書いて区切ってください。区切った項目が、ここに列ごとに並びます。` }));
      return;
    }
    const shown = visibleAreas(s);
    const hiddenCount = s.areas.length - shown.length;
    const listMode = prefs.get('story.list', false);
    const groups = s.chapters;
    const addTo = h('select', { className: 'st-add-to' });
    addTo.setAttribute('aria-label', '選んだ項目を加える章');
    addTo.append(new Option('章に加える…', ''));
    groups.forEach((c) => addTo.append(new Option(c.title || '（無題の章）', c.id)));
    addTo.addEventListener('change', () => {
      const c = groups.find((x) => x.id === addTo.value);
      if (!c) return;
      const add = inTimelineOrder(s, [...selected]).filter((id) => !c.pieceIds.includes(id));
      c.pieceIds.push(...add);
      toast(`「${c.title || '（無題の章）'}」に${add.length}つ加えました`);
      selected.clear();
      edit();
      render();
    });
    const count = h('span', { className: 'count' });
    const clear = btn('選択を外す', () => { selected.clear(); render(); });
    updateSelection = () => {
      count.textContent = selected.size ? `${selected.size}つ選択中` : '項目を選んで章にまとめます';
      addTo.disabled = !selected.size || !groups.length;
      clear.hidden = !selected.size;
    };
    updateSelection();
    body.append(h('div', { className: 'st-tools' },
      btn(listMode ? '表で見る' : '一覧で見る', () => { prefs.set('story.list', !listMode); render(); }, 'tool', listMode ? '行×列の表で見ます' : '時期の順に1列で見ます（スマホ向け）'),
      btn(hiddenCount ? `列の表示…（${hiddenCount}つ隠し中）` : '列の表示…', () => columnsDialog(s).catch(() => {}), 'tool', '年表に出す列（場面・人物・地域等）を選びます'),
      count,
      h('span', { className: 'spacer' }),
      btn('選んだ項目で章を作る', async () => {
        if (!selected.size) { toast('章にまとめる項目を、チェックで選んでください'); return; }
        const title = await askText('章の名前', `第${s.chapters.length + 1}章`);
        if (title === null) return;
        addChapterGroup(s, title.trim(), [...selected]);
        selected.clear();
        edit();
        toast(`章「${title.trim() || '（無題の章）'}」を作りました（「章」で順番を整えて、全体プロットへ写せます）`);
        render();
      }),
      addTo,
      clear));
    if (!shown.length) {
      body.append(h('p', { className: 'hint', textContent: 'すべての列を隠しています。「列の表示…」で出す列を選んでください。' }));
      return;
    }

    const inChapter = pieceChapters(s);
    const rows = timeline(s);
    const addRow = btn('＋ 行を足す', () => { s.rows.push(''); edit(); render(); }, 'tool st-add-row');
    if (listMode) {
      const list = h('div', { className: 'st-tl-list' });
      for (const r of rows) {
        const cards = shown.flatMap((a) => r.cells[a.id]);
        const box = h('div', { className: 'st-tl-cards' }, cards.map((p) => pieceCard(s, p, { showArea: true, inChapter })));
        box.dataset.row = String(r.row);
        list.append(rowHead(s, r.row, s.areas.every((a) => !r.cells[a.id].length)), box);
      }
      list.append(addRow);
      body.append(list);
      return;
    }
    const grid = h('div', { className: 'st-grid' });
    grid.style.setProperty('--cols', String(shown.length));
    grid.append(h('div', { className: 'st-grid-corner', textContent: '時期' }));
    shown.forEach((a, i) => {
      const head = h('div', { className: 'st-grid-area' },
        h('span', { className: 'st-col-name', textContent: areaName(a) }),
        i > 0 ? btn('←', () => moveColumn(s, a.id, -1), 'tool st-arrow', '列を左へ') : null,
        i < shown.length - 1 ? btn('→', () => moveColumn(s, a.id, 1), 'tool st-arrow', '列を右へ') : null);
      head.style.setProperty('--ac', colorOf(s, a.id));
      grid.append(head);
    });
    for (const r of rows) {
      grid.append(rowHead(s, r.row, s.areas.every((a) => !r.cells[a.id].length)));
      for (const a of shown) {
        const cell = h('div', { className: 'st-cell' }, r.cells[a.id].map((p) => pieceCard(s, p, { inChapter })),
          btn('＋', () => { insertPiece(s, a.id, r.row); edit(); render(); }, 'tool st-cell-add', 'ここに空の項目を入れる'));
        Object.assign(cell.dataset, { area: a.id, row: String(r.row) });
        grid.append(cell);
      }
    }
    body.append(h('div', { className: 'st-grid-wrap' }, grid), addRow);
  }

  // ---------- 章：項目のまとまり。順番を整えて、全体プロットの章へ写す ----------
  function outlineTarget(c) {
    return c.chapterId ? getProject().chapters.find((x) => x.id === c.chapterId) || null : null;
  }

  function copyChapter(s, c) {
    const text = chapterPlotText(s, c);
    let target = outlineTarget(c);
    if (!target) {
      target = opts.addOutlineChapter(c.title);
      c.chapterId = target.id;
    }
    target.plot = text;
    if (!target.title) target.title = c.title;
  }

  async function copyChapters(s, list) {
    const overwrite = list.filter((c) => { const t = outlineTarget(c); return t && t.plot && t.plot !== chapterPlotText(s, c); });
    if (overwrite.length && !(await ask(`全体プロットの章のプロットを、ストーリー構成の内容で置き換えます。\n${overwrite.map((c) => `・${opts.chapterName(outlineTarget(c))}（${countChars(outlineTarget(c).plot).all.toLocaleString()}字）`).join('\n')}\n全体プロットで書き足した文章は消えます。置き換えますか？`))) return;
    const created = list.filter((c) => !outlineTarget(c)).length;
    for (const c of list) copyChapter(s, c);
    edit();
    opts.outlineChanged();
    toast(`全体プロットへ写しました（${list.length}章${created ? `・新しい章 ${created}` : ''}）。新しい章は、エピソードを入れるか「目次に表示」にチェックするまで目次に出ません`);
    render();
  }

  function renderChapters(s, body) {
    body.append(h('div', { className: 'st-tools' },
      btn('＋ 空の章', async () => {
        const title = await askText('章の名前', `第${s.chapters.length + 1}章`);
        if (title === null) return;
        addChapterGroup(s, title.trim(), []);
        edit();
        render();
      }),
      h('span', { className: 'count', textContent: `${s.chapters.length}章` }),
      h('span', { className: 'spacer' }),
      s.chapters.length ? btn('全部を全体プロットへ写す', () => copyChapters(s, s.chapters).catch(() => {})) : null));
    if (!s.chapters.length) {
      body.append(h('p', { className: 'hint', textContent: `「年表」で項目をチェックで選び、「選んだ項目で章を作る」で章にまとめます。章は時間の順でなくてもよく、1つの列だけでも、いくつかの列（${COLUMN_WORD}）を混ぜてもかまいません。` }));
      return;
    }
    const byId = new Map(s.pieces.map((p) => [p.id, p]));
    s.chapters.forEach((c, ci) => {
      const target = outlineTarget(c);
      const title = h('input', { type: 'text', className: 'st-ch-title', value: c.title, placeholder: '章の名前', autocomplete: 'off' });
      title.setAttribute('aria-label', '章の名前');
      title.addEventListener('input', () => { c.title = title.value; edit(); });
      const moveCh = (d) => {
        const j = ci + d;
        if (j < 0 || j >= s.chapters.length) return;
        [s.chapters[ci], s.chapters[j]] = [s.chapters[j], s.chapters[ci]];
        edit();
        render();
      };
      const items = h('ol', { className: 'st-ch-items' });
      c.pieceIds.forEach((id, k) => {
        const p = byId.get(id);
        if (!p) return;
        const area = s.areas.find((a) => a.id === p.areaId);
        const move = (d) => {
          const j = k + d;
          if (j < 0 || j >= c.pieceIds.length) return;
          [c.pieceIds[k], c.pieceIds[j]] = [c.pieceIds[j], c.pieceIds[k]];
          edit();
          render();
        };
        const li = h('li', { className: 'st-ch-item' },
          h('span', { className: 'st-area-tag', textContent: `${areaName(area)}・${rowName(s, p.row)}` }),
          h('span', { className: 'st-ch-text', textContent: snippet(p.text, 80), title: p.text }),
          jumpBtn('top', () => { if (moveInChapter(c, id, 'top')) { edit(); render(); } }, '章の中で一番前へ'),
          btn('↑', () => move(-1), 'tool', '章の中で前へ'),
          btn('↓', () => move(1), 'tool', '章の中で後ろへ'),
          jumpBtn('bottom', () => { if (moveInChapter(c, id, 'bottom')) { edit(); render(); } }, '章の中で一番後ろへ'),
          btn('×', () => { c.pieceIds.splice(k, 1); edit(); render(); }, 'tool', '章から外す（項目は消えません）'));
        li.style.setProperty('--ac', colorOf(s, p.areaId));
        items.append(li);
      });
      if (!c.pieceIds.length) items.append(h('li', { className: 'hint', textContent: '項目がありません。「年表」で選んで「章に加える…」から加えます。' }));
      body.append(h('section', { className: 'st-ch' },
        h('div', { className: 'st-ch-bar' },
          title,
          btn('↑', () => moveCh(-1), 'tool', '章を前へ'),
          btn('↓', () => moveCh(1), 'tool', '章を後ろへ'),
          btn('全体プロットへ写す', () => copyChapters(s, [c]).catch(() => {}), 'tool'),
          btn('削除', async () => {
            if (!(await ask(`ストーリー構成の章「${c.title || '（無題の章）'}」を削除しますか？\n項目と、全体プロットへ写したプロットは残ります。`))) return;
            s.chapters.splice(ci, 1);
            edit();
            render();
          }, 'tool danger')),
        h('div', { className: 'st-ch-link hint', textContent: target ? `写した先：全体プロットの「${opts.chapterName(target)}」` : 'まだ全体プロットへ写していません' }),
        items));
    });
  }

  return { render, reset: () => { areaId = null; activeId = null; selected.clear(); } };
}
