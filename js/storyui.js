// ストーリー構成の画面（0.97）：「場面・人物・地域等」で書く → 区切る → 「年表」で時期をそろえる → 「章」にまとめて全体プロットへ写す
// データの中では、列（場面・人物・地域等）を areas、項目を pieces と呼ぶ（形は story.js）
import {
  normalizeStory, areaPieces, addArea, removeArea, splitPiece, mergeWithNext, moveRow, insertRow, removeRow, swapRow,
  timeline, rowName, pieceChapters, inTimelineOrder, addChapterGroup, chapterPlotText,
  STATUSES, statusOf, setStatus, placePiece, insertPiece, insertPieceBefore, removePiece, moveRowTo, moveTextTo, moveInChapter, splitOutTo,
  episodeHeads, episodeMark, insertEpisodeNo, setEpisodeNo, parseEpisodeNo,
} from './story.js';
import { countChars } from './format.js';
import { keepScroll } from './tables.js';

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
function keepFocus(b, data) {
  b.addEventListener('pointerdown', (e) => e.preventDefault());
  if (data) Object.assign(b.dataset, data);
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
  let shownArea = null; // いま描いている列（列を替えたら、項目の一覧は一番上から）
  let colId = null; // 年表で「←」「→」で動かす列（列の見出しを押して選ぶ）
  let revealCol = false; // 列を動かした直後は、その列が見えるように横へスクロールする
  let moveId = null; // 年表で矢印で動かす項目（項目を押して選ぶ）
  let moveRowNo = null; // 年表で「↑」「↓」で動かす行（行の見出しを押して選ぶ。項目と同時には選ばない）
  let revealPiece = false; // 項目を動かした直後は、その項目が見えるようにスクロールする
  const selected = new Set(); // 年表で選んだ項目
  const EDITOR = 'st-editor'; // 書いている項目の入力欄の id（全て選択・貼り付けで使う）
  const numbered = []; // 話の番号を入れた記録（「戻す」「やり直す」で、繰り上げたほかの項目もそろえる）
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
      wrapTop: container.querySelector('.st-grid-wrap, .st-tl-list')?.scrollTop || 0,
      left: container.querySelector('.st-grid-wrap')?.scrollLeft || 0,
      list: container.querySelector('.st-pieces')?.scrollTop || 0,
      area: shownArea,
    } : null;
    const tabs = h('div', { className: 'st-tabs' });
    tabs.setAttribute('role', 'tablist');
    for (const [key, label] of [['areas', COLUMN_WORD], ['timeline', '年表'], ['chapters', '章']]) {
      const b = btn(label, () => {
        // 「場面・人物・地域等」から年表へ：書いていた項目を選んで見せる（年表に出ていなければ左上）
        if (tab === 'areas' && key === 'timeline') {
          const p = s.pieces.find((x) => x.id === activeId);
          const shownHere = p && p.text.trim() && !s.areas.find((a) => a.id === p.areaId)?.hidden;
          moveId = shownHere ? p.id : null;
          moveRowNo = null;
          colId = null;
          revealPiece = shownHere ? 'center' : false;
        }
        tab = key;
        prefs.set('story.tab', key);
        render();
      }, 'st-tab');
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
    const sameArea = keep?.area === areaId;
    shownArea = areaId;
    const wrap = body.querySelector('.st-grid-wrap');
    const tlList = body.querySelector('.st-tl-list'); // 一覧で見るときは、この中だけがスクロールする
    if (keep && !jumpTo) {
      body.scrollTop = keep.top;
      if (wrap) { wrap.scrollTop = keep.wrapTop; wrap.scrollLeft = keep.left; }
      if (tlList) tlList.scrollTop = keep.wrapTop;
      const list = body.querySelector('.st-pieces');
      if (list && sameArea) list.scrollTop = keep.list;
    }
    // 選んだもの（列・行・項目）が見えるようにスクロールする。表は行・列の見出しが止まっているので、その分よける
    const reveal = (el, center, sideOnly = false) => {
      const box = wrap || tlList || body;
      const b = box.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      const topIn = wrap ? body.querySelector('.st-grid-area')?.offsetHeight || 0 : tlList ? 0 : body.querySelector('.st-move-bar')?.offsetHeight || 0;
      const leftIn = wrap ? body.querySelector('.st-grid-corner')?.offsetWidth || 0 : 0;
      if (center) {
        // 年表へ移ったとき：その項目を、項目の部分の左上（行・列の見出しのすぐ内側）に合わせる
        box.scrollTop += r.top - (b.top + topIn + 6);
        if (wrap && !el.classList.contains('st-row-head')) wrap.scrollLeft += r.left - (b.left + leftIn + 6);
        return;
      }
      if (sideOnly) { /* 列の見出しは止まっているので、横だけ合わせる */ }
      else if (r.top < b.top + topIn) box.scrollTop -= b.top + topIn - r.top + 6;
      else if (r.bottom > b.top + box.clientHeight) box.scrollTop += r.bottom - (b.top + box.clientHeight) + 6;
      if (wrap && !el.classList.contains('st-row-head')) {
        if (r.left < b.left + leftIn) wrap.scrollLeft -= b.left + leftIn - r.left + 6;
        else if (r.right > b.left + wrap.clientWidth) wrap.scrollLeft += r.right - (b.left + wrap.clientWidth) + 6;
      }
    };
    if (revealCol) { const head = body.querySelector('.st-grid-area.sel'); if (head) reveal(head, false, true); }
    if (revealPiece) {
      const el = body.querySelector('.st-card.sel, .st-row-head.sel');
      if (el) {
        const center = revealPiece === 'center';
        reveal(el, center);
        if (center) el.classList.add('st-flash'); // どれを選んだか分かるよう、少し光らせる
        // 画面の大きさが後から決まる環境（スマホ・読み込み直後など）でも合うよう、描き終わった後にもう一度確かめる
        if (center) {
          const again = () => {
            if (!el.isConnected) return;
            const box = (wrap || tlList || body).getBoundingClientRect();
            const r = el.getBoundingClientRect();
            if (r.top < box.top || r.bottom > box.bottom || r.left < box.left || r.right > box.right) reveal(el, true);
          };
          requestAnimationFrame(again);
          setTimeout(again, 300);
        }
      }
    }
    revealCol = false;
    revealPiece = false;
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
    revealCol = true;
    edit();
    render();
  }

  // 列を一番左（end=-1）か一番右（end=1）へ
  function moveColumnTo(s, id, end) {
    const i = areaIndex(s, id);
    if (i < 0) return;
    const [a] = s.areas.splice(i, 1);
    if (end < 0) s.areas.unshift(a); else s.areas.push(a);
    revealCol = true;
    edit();
    render();
  }

  async function renameColumn(s, area) {
    const name = await askText(`${COLUMN_WORD}の名前`, area.name);
    if (name === null) return;
    area.name = name.trim();
    edit();
    render();
  }

  async function deleteColumn(s, area) {
    const pieces = areaPieces(s, area.id);
    const chars = pieces.reduce((n, p) => n + countChars(p.text).all, 0);
    if (!(await ask(`「${areaName(area)}」を削除しますか？\n書いた文章（${chars.toLocaleString()}字）と、${pieces.length}つの項目も消えます。全体プロットへ写したプロットは残ります。`))) return;
    removeArea(s, area.id);
    if (areaId === area.id) areaId = null;
    if (colId === area.id) colId = null;
    edit();
    render();
  }

  // 行を一番上（end=-1）か一番下（end=1）へ（行の名前と項目ごと）。戻り値：動いた後の行番号
  function moveRowToEnd(s, k, end, last) {
    let r = k;
    while (end < 0 ? r > 0 : r < last) r = swapRow(s, r, end);
    return r;
  }

  // ---------- 場面・人物・地域等：列ごとに流れを書き、区切って項目にする ----------
  function renderAreas(s, body) {
    if (!s.areas.some((a) => a.id === areaId)) areaId = s.areas[0]?.id || null;
    body.classList.add('st-areas');
    // 列の切り替えはプルダウン（数が増えても場所を取らない）。順番は年表の列の見出しで変える
    const pick = h('select', { className: 'st-area-pick' });
    pick.setAttribute('aria-label', `${COLUMN_WORD}を選ぶ`);
    s.areas.forEach((a) => pick.append(new Option(areaName(a) + (a.hidden ? '（年表では非表示）' : ''), a.id)));
    if (areaId) pick.value = areaId;
    pick.addEventListener('change', () => { areaId = pick.value; activeId = null; openId = null; render(); });
    const bar = h('div', { className: 'st-tools st-area-bar' }, s.areas.length ? pick : null,
      btn('＋ 追加', () => addColumn(s).catch(() => {}), 'tool', `${COLUMN_WORD}を足す`));
    body.append(bar);
    if (!areaId) {
      body.append(h('p', { className: 'hint', textContent: `「＋ 追加」で、${COLUMN_WORD}（国・世界・陣営・人物・場面など）を足します。それぞれ、時間の流れを気にせず書いていけます。` }));
      return;
    }
    const area = s.areas.find((a) => a.id === areaId);
    pick.style.setProperty('--ac', colorOf(s, areaId));
    let pieces = areaPieces(s, areaId);
    if (!pieces.length) { insertPiece(s, areaId, 0); pieces = areaPieces(s, areaId); } // 項目が1つもなければ、空の項目を1つ置く
    if (!pieces.some((p) => p.id === activeId)) activeId = pieces[0].id;
    const active = () => s.pieces.find((p) => p.id === activeId);
    const editor = () => document.getElementById(EDITOR);
    const chars = pieces.reduce((n, p) => n + countChars(p.text).all, 0);
    const expandAll = prefs.get('story.expand', false);

    bar.append(
      btn('名前を変える…', () => renameColumn(s, area).catch(() => {})),
      btn('削除', () => deleteColumn(s, area).catch(() => {}), 'tool danger'),
      h('span', { className: 'spacer' }),
      h('span', { className: 'count', textContent: `${pieces.length}項目・${chars.toLocaleString()}字` }));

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
    // 話の番号：カーソルの行に「第〇話」を入れる。startNo があればその番号から（カーソルが見出しの行にあれば、その番号を変える）
    const addEpNo = (t, startNo = null) => {
      const v = t.value;
      const at = t.selectionStart;
      const from = v.slice(0, at).lastIndexOf('\n') + 1;
      const to = v.indexOf('\n', at) < 0 ? v.length : v.indexOf('\n', at);
      const line = v.slice(from, to);
      const head = episodeHeads(line)[0];
      if (head && startNo !== null) { applyEpNo(t, (texts, i) => setEpisodeNo(texts, i, from + head.at, startNo), true); return; }
      const put = (a, b, lead, tail, back = 0) => applyEpNo(t, (texts, i) => {
        const r = insertEpisodeNo(texts, i, a, b, lead, tail, startNo);
        return { ...r, caret: r.caret - back };
      });
      // カーソルが行の先頭（空の行も）ならそこへ。そこがもう話の見出しならその前の行に、行の途中なら文を切らずに次の行に入れる
      if (!line.trim()) put(from, to, '第', '話');
      else if (at === from && head) put(from, from, '第', '話\n', 1);
      else if (at === from) put(from, from, '第', '話　');
      else put(to, to, '\n第', '話');
    };
    const epTarget = () => {
      const t = editor();
      if (t && document.activeElement === t) return t;
      toast('「第〇話」を入れたい場所に、文章の中でカーソルを置いてください');
      return null;
    };
    const askEpNo = async () => {
      const t = epTarget();
      if (!t) return;
      const [a, b] = [t.selectionStart, t.selectionEnd];
      const from = t.value.slice(0, a).lastIndexOf('\n') + 1;
      const head = episodeHeads(t.value.slice(from).split('\n', 1)[0])[0];
      const text = await askText(head ? 'この話の番号（後ろの話番号も、続きになるようにずらします）' : '開始番号（ここに「第〇話」を入れ、後ろの話番号はその続きになります）', String(head?.no ?? 1));
      if (text === null || !t.isConnected) return;
      const no = parseEpisodeNo(text);
      t.focus({ preventScroll: true });
      t.setSelectionRange(a, b);
      if (no === null) { toast('番号は 0〜99999 の数字で入れてください', true); return; }
      addEpNo(t, no);
    };
    const epNo = keepFocus(btn('話番号を入れる', () => {
      if (held) { held = false; return; } // 長押しで画面を出したあとに指を離したとき
      const t = epTarget();
      if (t) addEpNo(t);
    }, 'tool ep-no-btn', 'カーソルの行に「第〇話」を入れます。番号は前の話の次になり、この列の後ろの話番号は1つずつ繰り上がります。右クリック（スマホ・タブレットは長押し）で、開始番号を入力できます'));
    // 右クリック・長押しで開始番号を聞く（iPhone・iPad は長押しで contextmenu が起きないので、自分で時間を計る）
    let held = false;
    let holdTimer = null;
    let holdAt = null;
    const endHold = () => clearTimeout(holdTimer);
    epNo.addEventListener('pointerdown', (e) => {
      held = false;
      endHold();
      if (e.pointerType === 'mouse') return;
      holdAt = [e.clientX, e.clientY];
      holdTimer = setTimeout(() => { held = true; askEpNo().catch(() => {}); }, 550);
    });
    epNo.addEventListener('pointermove', (e) => { if (holdAt && Math.hypot(e.clientX - holdAt[0], e.clientY - holdAt[1]) > 12) endHold(); });
    for (const type of ['pointerup', 'pointercancel', 'pointerleave']) epNo.addEventListener(type, endHold);
    epNo.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (held) return; // 長押しの計時で、もう出している
      endHold();
      held = e.pointerType === 'touch' || e.pointerType === 'pen';
      askEpNo().catch(() => {});
    });
    // 項目へ飛ぶ・入れる（飛んだ・入れた項目は一覧の一番上に出て、書ける状態になる）
    const goTo = (p, changedData = false) => {
      activeId = p.id;
      openId = p.id;
      jumpTo = p.id;
      if (changedData) edit();
      render();
    };
    const head = h('div', { className: 'st-tools st-edit-tools' },
      split, send, epNo,
      btn('一番上へ', () => goTo(pieces[0]), 'tool', '一番上の項目へ飛びます'),
      btn('一番下へ', () => goTo(pieces[pieces.length - 1]), 'tool', '一番下の項目へ飛びます'),
      btn('上へ挿入', () => goTo(insertPieceBefore(s, activeId), true), 'tool', '書いている項目のすぐ上に、空の項目を入れます'),
      btn('下へ挿入', () => { const p = active(); goTo(insertPiece(s, areaId, p.row + 1, p.id), true); }, 'tool', '書いている項目のすぐ下に、空の項目を入れます（年表では次の行）'),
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
      // 置換：書いている項目の中（全文・選択した範囲）か、この列の全項目をまとめて
      keepFocus(btn('置換', () => {
        const t = editor();
        if (!t) return;
        const all = () => areaPieces(story(), areaId);
        opts.replace(t, {
          label: `この列（${areaName(area)}）の全項目`,
          count: (from) => all().reduce((n, p) => n + p.text.split(from).length - 1, 0),
          run: (from, to) => {
            for (const p of all()) if (p.text.includes(from)) p.text = p.text.split(from).join(to);
            edit();
            render();
          },
        });
      }, 'tool', '書いている項目、またはこの列の全項目の文字を置き換えます'), { replaceUi: 'story' }),
      btn(expandAll ? '折りたたむ' : '全文表示', () => { prefs.set('story.expand', !expandAll); openId = null; render(); }, 'tool',
        expandAll ? 'すべての項目を3行だけ出します（押した項目は広がります）' : 'すべての項目を、行数分の高さで全文を出します'),
      keepFocus(btn('全て選択', () => opts.selectAll(EDITOR))),
      btn('コピー', () => { const p = active(); if (p.text) opts.copy(p.text, 'この項目'); else toast('項目は空です'); }, 'copy'),
      keepFocus(btn('貼り付け', () => opts.paste(EDITOR), 'tool', 'クリップボードの文字を、カーソルの位置へ貼り付けます')),
      keepFocus(jumpBtn('top', () => jumpText('top'), '書いている項目の文章の一番上へ')),
      keepFocus(jumpBtn('bottom', () => jumpText('bottom'), '書いている項目の文章の一番下へ')));
    body.append(head);

    const list = h('div', { className: 'st-pieces' + (expandAll ? ' expand' : '') });
    list.style.setProperty('--ac', colorOf(s, areaId));
    const inChapter = pieceChapters(s);
    // 高さ：押した（open）項目は広い入力欄。ほかは「全文表示」なら行数分、「折りたたむ」なら3行（CSS）
    const fit = (ta) => {
      if (expandAll || ta.classList.contains('open')) grow(ta);
      else ta.style.height = '';
    };
    // 項目を「書いている項目」にして、入力欄を広げる
    const openPiece = (t) => {
      const id = t.dataset.piece;
      if (openId === id && t.classList.contains('open')) return;
      activeId = id;
      openId = id;
      // 押した欄が画面の同じ位置に留まるようにする（上の欄が縮んでも、押した欄がずれない）
      const before = t.getBoundingClientRect().top;
      for (const ta of list.querySelectorAll('.st-piece')) {
        const me = ta === t;
        ta.classList.toggle('active', me);
        ta.classList.toggle('open', me);
        if (me) ta.id = EDITOR; else ta.removeAttribute('id');
        fit(ta);
      }
      list.scrollTop += t.getBoundingClientRect().top - before;
    };
    // 書いている項目の文章の一番上・一番下へ（本文の「↑」「↓」と同じ。カーソルもそこへ）
    // 指で触る端末では、キーボードが出ないよう、カーソルは動かさずにスクロールだけにする
    const jumpText = (to) => {
      const t = editor();
      if (!t) return;
      const top = to === 'top';
      openPiece(t); // 3行に折りたたまれているときは、広げてから移る
      if (!matchMedia('(pointer: coarse)').matches) {
        const pos = top ? 0 : t.value.length;
        t.focus({ preventScroll: true });
        t.setSelectionRange(pos, pos);
      }
      // 入力欄は文章の長さまで伸びているので、一覧の方をスクロールする
      list.scrollTo({ top: top ? t.offsetTop - 6 : t.offsetTop + t.offsetHeight - list.clientHeight + 6, behavior: 'smooth' });
    };
    // 項目の文章を変えて、出ている入力欄にも写す
    const setPiece = (p, text) => {
      p.text = text;
      const ta = [...list.querySelectorAll('.st-piece')].find((x) => x.dataset.piece === p.id);
      if (ta && ta.value !== text) { ta.value = text; keepScroll(ta, () => fit(ta)); }
    };
    // 話の番号を入れる・変える（make：この列の全項目の文章と、t の項目が何番目かを受け取り、変えた後の文章を返す）
    const applyEpNo = (t, make, changedNo = false) => {
      const all = areaPieces(s, areaId);
      const i = all.findIndex((p) => p.id === t.dataset.piece);
      if (i < 0) return;
      const old = all.map((p) => p.text);
      const r = make(old, i);
      if (r.texts.every((x, k) => x === old[k])) return;
      const now = r.texts[i];
      // 書いている項目は、変わる部分だけを打ち込んだことにする（ブラウザの「元に戻す」がそのまま効く）
      let a = 0;
      while (a < old[i].length && old[i][a] === now[a]) a++;
      let z = 0;
      while (z < Math.min(old[i].length, now.length) - a && old[i].at(-1 - z) === now.at(-1 - z)) z++;
      const others = all.map((p, k) => ({ id: p.id, before: old[k], after: r.texts[k] })).filter((x, k) => k !== i && x.before !== x.after);
      numbered.push({ id: all[i].id, before: old[i], after: now, others });
      if (numbered.length > 50) numbered.shift();
      t.setSelectionRange(a, old[i].length - z);
      if (!document.execCommand('insertText', false, now.slice(a, now.length - z)) || t.value !== now) {
        t.value = now;
        t.dispatchEvent(new Event('input', { bubbles: true }));
      }
      t.setSelectionRange(r.caret, r.caret);
      for (const x of others) setPiece(all.find((p) => p.id === x.id), x.after);
      edit();
      toast((changedNo ? `第${r.no}話に変えました` : `第${r.no}話を入れました`) + (r.shifted ? `（後ろの${r.shifted}か所の話番号も続きに直しました。「戻す」で元に戻せます）` : ''));
    };
    // 「戻す」「やり直す」で番号を入れる前・後の文章になったら、繰り上げたほかの項目も合わせる
    const followHistory = (t, undo) => {
      const [from, to] = undo ? ['after', 'before'] : ['before', 'after'];
      const n = numbered.findLast((x) => x.id === t.dataset.piece && x[to] === t.value && !!x.undone !== undo);
      if (!n) return;
      n.undone = undo;
      let left = 0;
      for (const x of n.others) {
        const p = s.pieces.find((q) => q.id === x.id);
        if (p?.text === x[from]) setPiece(p, x[to]); else left++;
      }
      if (left) toast(`あとから書き換えた項目が${left}つあり、そこの話番号はそのままです`, true);
    };
    // 行の先頭で「第＊＊話」と書いたら、番号に替える
    const checkMark = (t) => {
      const m = t.selectionStart === t.selectionEnd && episodeMark(t.value, t.selectionStart);
      if (m) { applyEpNo(t, (texts, i) => insertEpisodeNo(texts, i, ...m)); t.setSelectionRange(t.selectionStart + 1, t.selectionStart + 1); }
    };
    let jumpEl = null; // 一覧の一番上に出す項目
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
      t.addEventListener('input', (e) => {
        p.text = t.value;
        keepScroll(t, () => fit(t));
        edit();
        if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') followHistory(t, e.inputType === 'historyUndo');
        else if (e.inputType?.startsWith('insert') && !e.isComposing) checkMark(t);
      });
      t.addEventListener('compositionend', () => setTimeout(() => { if (t.isConnected) checkMark(t); })); // 変換を確定し終わってから
      // 押した項目が「書いている項目」になり（道具はその項目に効く）、入力欄が広がる。ほかの項目は元の高さに戻る
      t.addEventListener('focus', () => openPiece(t));
      list.append(h('div', { className: 'st-piece-head' }, statusPick(p, `${areaName(area)}の項目 ${i + 1}の状態`)), t);
      // 区切った・足した・年表から開いた項目は、一覧の一番上に出す
      if (jumpTo === p.id) jumpEl = t;
    });
    body.append(list);
    for (const ta of list.querySelectorAll('.st-piece')) fit(ta); // 画面に出してから、すぐ高さを合わせる
    if (jumpEl) { list.scrollTop = jumpEl.offsetTop - 6; jumpEl.focus({ preventScroll: true }); }
    // 幅が変わったら（スクロールバーが出る・画面を回すなど）、全文が見える高さに合わせ直す
    regrow?.disconnect();
    let lastW = 0;
    regrow = new ResizeObserver(() => {
      if (list.clientWidth === lastW) return;
      lastW = list.clientWidth;
      keepScroll(list, () => { for (const ta of list.querySelectorAll('.st-piece')) fit(ta); });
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
        // 3つに分けるときだけ「中」。2つのときは「上・下」（選んだ部分が上か下になる）
        const three = up && down;
        const sendLabel = `${three ? '中' : up ? '下' : '上'}（移す）：「${nameOf(to.value)}」の新しい行へ`;
        plan.replaceChildren(
          up ? part(`上（残る）：${nameOf(src.areaId)}・${rowName(s, src.row)}のまま`, up) : null,
          part(sendLabel, text.trim(), 'here'),
          down ? part(`下（残る）：${nameOf(src.areaId)}・${up ? 'その次の新しい行' : `${rowName(s, src.row)}（1行下がる）`}`, down) : null);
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
    // 選ぶだけでは描き直さない（画面がその場に留まる）。数と「章に入れる」だけ更新する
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
      statusTag(p));
    card.append(head, text);
    // 項目の余白・見出しを押すと、上の「↑」「↓」で動かす項目になる（項目ごとには矢印を付けない）
    if (moveId === p.id) card.classList.add('sel');
    card.title = '押すと、上の矢印（←→↑↓）でこの項目を動かせます';
    card.addEventListener('click', (e) => {
      if (e.target.closest('button, input, label, .st-grip') || moveId === p.id) return;
      moveId = p.id;
      colId = null;
      moveRowNo = null;
      render();
    });
    return card;
  }

  // 項目の状態（構想・下書き・公開など）を選ぶ欄。選ぶとすぐ保存する（after：選んだ後に描き直すとき）
  function statusPick(p, label, after = null) {
    const sel = h('select', { className: 'st-status-pick' });
    sel.setAttribute('aria-label', label);
    sel.title = '項目の状態';
    sel.append(new Option('状態：未設定', ''));
    for (const st of STATUSES) sel.append(new Option(st.label, st.value));
    const cur = statusOf(p);
    sel.value = cur ? cur.value : '';
    sel.dataset.status = sel.value;
    sel.addEventListener('change', () => {
      setStatus(p, sel.value);
      sel.dataset.status = sel.value;
      edit();
      after?.();
    });
    return sel;
  }

  // 状態の印（年表のカード・章の一覧）。未設定なら出さない
  function statusTag(p) {
    const st = statusOf(p);
    if (!st) return null;
    const tag = h('span', { className: 'st-status', textContent: st.label });
    tag.dataset.status = st.value;
    return tag;
  }

  // 選んだ項目を消す（上の段の「削除」。文字があるときは確かめる）
  async function deletePiece(s, p) {
    if (p.text.trim() && !(await ask(`この項目（${countChars(p.text).all.toLocaleString()}字）を削除しますか？`))) return;
    removePiece(s, p.id);
    moveId = null;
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
    // 行の見出し（名前の欄を含む）を押すと、その行が選ばれ、上の段の「↑」「↓」「＋上」「＋下」「×」が行に効く
    const choose = () => {
      if (moveRowNo === r) return;
      moveRowNo = r;
      colId = null;
      moveId = null;
      const typing = document.activeElement === label;
      render();
      if (typing) container.querySelector(`.st-row-head[data-row="${r}"] .st-row-label`)?.focus({ preventScroll: true });
    };
    label.addEventListener('focus', choose);
    const head = h('div', { className: `st-row-head${moveRowNo === r ? ' sel' : ''}`, title: '押すと、上の「↑」「↓」でこの行を丸ごと動かせます' }, label,
      empty ? h('span', { className: 'st-row-empty', textContent: '空の行' }) : null);
    head.dataset.row = String(r);
    head.addEventListener('click', (e) => { if (!e.target.closest('input, button')) choose(); });
    return head;
  }

  // 選んだ数・「章に入れる」だけを描き直す（画面全体は描き直さない）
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
    // 章に入れる：ストーリー構成の章／作品の章（全体プロット。まだつないでいない章）／新しい章（0.97）
    const addTo = h('select', { className: 'st-add-to' });
    addTo.setAttribute('aria-label', '選んだ項目を入れる章');
    addTo.append(new Option('章に入れる…', ''));
    if (groups.length) {
      const og = h('optgroup', { label: 'ストーリー構成の章' });
      groups.forEach((c) => og.append(new Option(c.title || '（無題の章）', `g:${c.id}`)));
      addTo.append(og);
    }
    const linked = new Set(groups.map((c) => c.chapterId).filter(Boolean));
    const outlineFree = (getProject().chapters || []).filter((ch) => !linked.has(ch.id));
    if (outlineFree.length) {
      const og = h('optgroup', { label: '作品の章（全体プロット）' });
      outlineFree.forEach((ch) => og.append(new Option(opts.chapterName(ch), `o:${ch.id}`)));
      addTo.append(og);
    }
    addTo.append(new Option('＋ 新しい章…', 'new'));
    addTo.addEventListener('change', async () => {
      const v = addTo.value;
      addTo.value = '';
      if (!v || !selected.size) return;
      let c = null;
      let made = false;
      if (v === 'new') {
        const title = await askText('章の名前', `第${s.chapters.length + 1}章`);
        if (title === null) return;
        c = addChapterGroup(s, title.trim(), []);
        made = true;
      } else if (v.startsWith('o:')) {
        const ch = getProject().chapters.find((x) => x.id === v.slice(2));
        if (!ch) return;
        c = addChapterGroup(s, ch.title || opts.chapterName(ch), []);
        c.chapterId = ch.id; // 「全体プロットへ写す」で、この章へ写す
        made = true;
      } else {
        c = groups.find((x) => `g:${x.id}` === v);
        if (!c) return;
      }
      const add = inTimelineOrder(s, [...selected]).filter((id) => !c.pieceIds.includes(id));
      c.pieceIds.push(...add);
      const name = c.title || '（無題の章）';
      toast(made ? `章「${name}」を作り、${add.length}つ入れました（「章」で順番を整えて、全体プロットへ写せます）` : `「${name}」に${add.length}つ加えました`);
      selected.clear();
      edit();
      render();
    });
    // チェックした項目に、まとめて状態を入れる（未設定に戻すこともできる）
    const setTo = h('select', { className: 'st-add-to st-set-status' });
    setTo.setAttribute('aria-label', 'チェックした項目に入れる状態');
    setTo.append(new Option('状態を入れる…', ''));
    for (const st of STATUSES) setTo.append(new Option(st.label, st.value));
    setTo.append(new Option('未設定に戻す', '-'));
    setTo.addEventListener('change', () => {
      const v = setTo.value;
      if (!v) return;
      const value = v === '-' ? '' : v;
      let n = 0;
      for (const id of selected) { const p = s.pieces.find((x) => x.id === id); if (p) { setStatus(p, value); n++; } }
      toast(`${n}つの項目を「${value ? statusOf({ status: value }).label : '未設定'}」にしました`);
      edit();
      render(); // チェックはそのまま（続けて章に加えたりできる）
    });
    const count = h('span', { className: 'count' });
    const clear = btn('選択を外す', () => { selected.clear(); render(); });
    updateSelection = () => {
      count.textContent = selected.size ? `${selected.size}つ選択中` : 'チェックした項目を章・状態にまとめて設定';
      setTo.disabled = !selected.size;
      addTo.disabled = !selected.size;
      clear.hidden = !selected.size;
    };
    updateSelection();
    body.append(h('div', { className: 'st-tools' },
      btn(listMode ? '表で見る' : '一覧で見る', () => { prefs.set('story.list', !listMode); render(); }, 'tool', listMode ? '行×列の表で見ます' : '時期の順に1列で見ます（スマホ向け）'),
      btn(hiddenCount ? `列の表示…（${hiddenCount}つ隠し中）` : '列の表示…', () => columnsDialog(s).catch(() => {}), 'tool', '年表に出す列（場面・人物・地域等）を選びます'),
      count,
      h('span', { className: 'spacer' }),
      addTo,
      setTo,
      clear));
    if (!shown.length) {
      body.append(h('p', { className: 'hint', textContent: 'すべての列を隠しています。「列の表示…」で出す列を選んでください。' }));
      return;
    }

    const inChapter = pieceChapters(s);
    const rows = timeline(s);
    // 空の項目（文字のない項目）は年表に出さない
    for (const r of rows) for (const id of Object.keys(r.cells)) r.cells[id] = r.cells[id].filter((p) => p.text.trim());
    const addRow = btn('＋ 行を足す', () => { s.rows.push(''); edit(); render(); }, 'tool st-add-row');
    // 動かす段（上に止まる）：項目・行の見出し・列の見出しのどれかを押して選び、「←」「→」「↑」「↓」で動かす。
    // 項目なら項目だけ（←→で隣の列、↑↓で前後の行）、行なら行全体（↑↓）、列なら列全体（←→）
    const mp = s.pieces.find((p) => p.id === moveId && p.text.trim() && shown.some((a) => a.id === p.areaId)) || null;
    if (!mp) moveId = null;
    if (mp || !(moveRowNo >= 0 && moveRowNo < rows.length)) moveRowNo = null;
    const mr = moveRowNo;
    if (mp || mr !== null || listMode || !shown.some((a) => a.id === colId)) colId = null;
    const mc = colId;
    const ci = shown.findIndex((a) => a.id === (mp ? mp.areaId : mc));
    const rowEmpty = mr !== null && !s.pieces.some((p) => p.row === mr && p.text.trim());
    const go = (d) => {
      if (mp) { if (!moveRow(s, mp.id, d)) return; }
      else if (mr !== null) { const to = swapRow(s, mr, d); if (to < 0) return; moveRowNo = to; }
      else return;
      revealPiece = true;
      edit();
      render();
    };
    const side = (d) => {
      if (mp) {
        const to = shown[ci + d];
        if (!to || !placePiece(s, mp.id, to.id, mp.row)) return;
        revealPiece = true;
        edit();
        render();
      } else if (mc) moveColumn(s, mc, d);
    };
    const left = btn('←', () => side(-1), 'tool st-arrow', mp ? '選んだ項目を左の列へ（同じ行）' : '選んだ列を丸ごと左へ');
    const right = btn('→', () => side(1), 'tool st-arrow', mp ? '選んだ項目を右の列へ（同じ行）' : '選んだ列を丸ごと右へ');
    const up = btn('↑', () => go(-1), 'tool st-arrow', mp ? '選んだ項目を前の行（時期）へ' : '選んだ行を丸ごと上へ');
    const down = btn('↓', () => go(1), 'tool st-arrow', mp ? '選んだ項目を次の行（時期）へ' : '選んだ行を丸ごと下へ');
    left.disabled = !(mp || mc) || ci <= 0;
    right.disabled = !(mp || mc) || ci < 0 || ci >= shown.length - 1;
    up.disabled = mp ? mp.row <= 0 : mr === null || mr <= 0;
    down.disabled = mp ? false : mr === null || mr >= rows.length - 1;
    let what;
    if (mp) {
      what = h('span', { className: 'st-move-name', textContent: `項目：${snippet(mp.text, 14) || '（空の項目）'}（${rowName(s, mp.row)}）` });
      what.style.setProperty('--ac', colorOf(s, mp.areaId));
    } else if (mr !== null) what = h('span', { className: 'st-move-name', textContent: `行：${rowName(s, mr)}` });
    else if (mc) {
      what = h('span', { className: 'st-move-name', textContent: `列：${areaName(s.areas.find((a) => a.id === mc))}` });
      what.style.setProperty('--ac', colorOf(s, mc));
    } else what = h('span', { className: 'count', textContent: listMode ? '項目か行の見出しを押して選ぶ' : '項目・行・列の見出しを押して選ぶ' });
    // 選んだものごとのボタン（並びは同じ：矢印 → 端へ → 足す → 名前・隠す → 削除 → 選ばない）
    const last = rows.length - 1;
    const done = () => { revealPiece = true; edit(); render(); };
    const off = (b, cond) => { b.disabled = cond; return b; };
    let ops = [];
    if (mp) {
      ops = [
        off(btn('一番上へ', () => { if (moveRowTo(s, mp.id, 'top')) done(); }, 'tool', '選んだ項目を一番上の行へ'), mp.row <= 0),
        off(btn('一番下へ', () => { if (moveRowTo(s, mp.id, 'bottom')) done(); }, 'tool', '選んだ項目を一番下の行へ'), mp.row >= last),
        statusPick(mp, '選んだ項目の状態', () => render()),
        btn('削除', () => deletePiece(s, mp).catch(() => {}), 'tool danger', '選んだ項目を消す'),
      ];
    } else if (mr !== null) {
      const del = off(btn('削除', () => { for (const p of s.pieces.filter((x) => x.row === mr)) removePiece(s, p.id); removeRow(s, mr); moveRowNo = null; edit(); render(); }, 'tool danger', rowEmpty ? '選んだ空の行を消す' : '項目のある行は消せません（先に項目を動かすか消してください）'), !rowEmpty);
      ops = [
        off(btn('一番上へ', () => { moveRowNo = moveRowToEnd(s, mr, -1, last); done(); }, 'tool', '選んだ行を丸ごと一番上へ'), mr <= 0),
        off(btn('一番下へ', () => { moveRowNo = moveRowToEnd(s, mr, 1, last); done(); }, 'tool', '選んだ行を丸ごと一番下へ'), mr >= last),
        btn('＋上', () => { insertRow(s, mr); moveRowNo = mr + 1; edit(); render(); }, 'tool', '選んだ行の上に、空の行を1行入れる'),
        btn('＋下', () => { insertRow(s, mr + 1); edit(); render(); }, 'tool', '選んだ行の下に、空の行を1行入れる'),
        del,
      ];
    } else if (mc) {
      const area = s.areas.find((a) => a.id === mc);
      ops = [
        off(btn('一番左へ', () => moveColumnTo(s, mc, -1), 'tool', '選んだ列を丸ごと一番左へ'), ci <= 0),
        off(btn('一番右へ', () => moveColumnTo(s, mc, 1), 'tool', '選んだ列を丸ごと一番右へ'), ci >= shown.length - 1),
        btn('名前を変える…', () => renameColumn(s, area).catch(() => {}), 'tool', '選んだ列の名前を変える'),
        off(btn('隠す', () => { area.hidden = true; colId = null; edit(); render(); }, 'tool', '選んだ列を年表に出さない（項目は消えません。「列の表示…」で戻せます）'), shown.length <= 1),
        btn('削除', () => deleteColumn(s, area).catch(() => {}), 'tool danger', '選んだ列を、書いた文章ごと消す'),
      ];
    }
    const clearSel = btn('選ばない', () => { moveId = null; moveRowNo = null; colId = null; render(); }, 'tool', '選ぶのをやめる');
    clearSel.hidden = !(mp || mr !== null || mc);
    body.append(h('div', { className: 'st-tools st-move-bar' }, what, left, right, up, down, ...ops, clearSel));
    if (listMode) {
      const list = h('div', { className: 'st-tl-list' });
      for (const r of rows) {
        const cards = shown.flatMap((a) => r.cells[a.id]);
        const box = h('div', { className: 'st-tl-cards' }, cards.map((p) => pieceCard(s, p, { showArea: true, inChapter })));
        box.dataset.row = String(r.row);
        list.append(rowHead(s, r.row, s.areas.every((a) => !r.cells[a.id].length)), box);
      }
      list.append(addRow);
      body.classList.add('st-tl', 'st-tl-l');
      body.append(list);
      return;
    }
    const grid = h('div', { className: 'st-grid' });
    grid.style.setProperty('--cols', String(shown.length));
    grid.append(h('div', { className: 'st-grid-corner', textContent: '時期' }));
    shown.forEach((a) => {
      const head = h('div', { className: `st-grid-area${a.id === mc ? ' sel' : ''}`, title: '押すと、上の「←」「→」でこの列を丸ごと動かせます' },
        h('span', { className: 'st-col-name', textContent: areaName(a) }));
      head.style.setProperty('--ac', colorOf(s, a.id));
      head.addEventListener('click', () => { if (colId !== a.id) { colId = a.id; moveId = null; moveRowNo = null; render(); } });
      grid.append(head);
    });
    for (const r of rows) {
      grid.append(rowHead(s, r.row, s.areas.every((a) => !r.cells[a.id].length)));
      for (const a of shown) {
        const cell = h('div', { className: 'st-cell' }, r.cells[a.id].map((p) => pieceCard(s, p, { inChapter })),
          btn('＋', () => { const p = insertPiece(s, a.id, r.row); areaId = a.id; activeId = p.id; openId = p.id; jumpTo = p.id; tab = 'areas'; prefs.set('story.tab', tab); edit(); render(); }, 'tool st-cell-add', 'ここに項目を足して書く（「場面・人物・地域等」で開きます）'));
        Object.assign(cell.dataset, { area: a.id, row: String(r.row) });
        grid.append(cell);
      }
    }
    body.classList.add('st-tl');
    body.append(h('div', { className: 'st-grid-wrap' }, grid, addRow));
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
      body.append(h('p', { className: 'hint', textContent: `「年表」で項目をチェックで選び、「章に入れる…」で章にまとめます（作品の章を選ぶか、新しい章を作れます）。章は時間の順でなくてもよく、1つの列だけでも、いくつかの列（${COLUMN_WORD}）を混ぜてもかまいません。` }));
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
          statusTag(p),
          h('span', { className: 'st-ch-text', textContent: snippet(p.text, 80), title: p.text }),
          jumpBtn('top', () => { if (moveInChapter(c, id, 'top')) { edit(); render(); } }, '章の中で一番前へ'),
          btn('↑', () => move(-1), 'tool', '章の中で前へ'),
          btn('↓', () => move(1), 'tool', '章の中で後ろへ'),
          jumpBtn('bottom', () => { if (moveInChapter(c, id, 'bottom')) { edit(); render(); } }, '章の中で一番後ろへ'),
          btn('×', () => { c.pieceIds.splice(k, 1); edit(); render(); }, 'tool', '章から外す（項目は消えません）'));
        li.style.setProperty('--ac', colorOf(s, p.areaId));
        items.append(li);
      });
      if (!c.pieceIds.length) items.append(h('li', { className: 'hint', textContent: '項目がありません。「年表」で選んで「章に入れる…」から加えます。' }));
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

  // 串刺し検索から：その項目を「場面・人物・地域等」で開き、当たった文字を選ぶ。戻り値：開けたか
  function openPiece(pieceId, index = 0, length = 0) {
    const p = story().pieces.find((x) => x.id === pieceId);
    if (!p) return false;
    areaId = p.areaId;
    activeId = p.id;
    openId = p.id;
    jumpTo = p.id;
    tab = 'areas';
    prefs.set('story.tab', tab);
    render();
    const t = document.getElementById(EDITOR);
    if (t) opts.selectText ? opts.selectText(t, index, length) : t.setSelectionRange(index, index + length);
    return true;
  }

  // 串刺し検索から：年表でその行を選び、行の名前の欄の文字を選ぶ
  function openRow(r, index = 0, length = 0) {
    const s = story();
    if (!(r >= 0 && r < s.rows.length)) return false;
    moveRowNo = r;
    moveId = null;
    colId = null;
    revealPiece = 'center';
    tab = 'timeline';
    prefs.set('story.tab', tab);
    render();
    const label = container.querySelector(`.st-row-head[data-row="${r}"] .st-row-label`);
    if (label) { label.focus({ preventScroll: true }); label.setSelectionRange(index, index + length); }
    return true;
  }

  return { render, openPiece, openRow, reset: () => { areaId = null; activeId = null; selected.clear(); } };
}
