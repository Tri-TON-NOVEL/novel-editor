// ストーリー構成の画面（0.97）：「地域」で書く → 区切る → 「年表」で時期をそろえる → 「章」にまとめて全体プロットへ写す
import {
  normalizeStory, areaPieces, addArea, removeArea, moveArea, splitPiece, mergeWithNext, moveRow, insertRow, removeRow,
  timeline, rowName, pieceChapters, inTimelineOrder, addChapterGroup, chapterPlotText,
} from './story.js';
import { countChars } from './format.js';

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
function grow(t) {
  t.style.height = 'auto';
  t.style.height = `${t.scrollHeight + 2}px`;
}
const snippet = (text, n = 120) => {
  const t = text.trim().replace(/\s+/g, ' ');
  return t ? (t.length > n ? `${t.slice(0, n)}…` : t) : '（空）';
};
const areaColor = (i) => `hsl(${(i * 67 + 200) % 360} 55% 45%)`;

/**
 * opts:
 *   container, getProject(), changed(), ask(msg), askText(msg, value), toast(msg), prefs,
 *   addOutlineChapter(title) → 全体プロットの章（目次には出さない）, outlineChanged()：全体プロット・目次を描き直す,
 *   chapterName(ch)
 */
export function initStory(opts) {
  const { container, getProject, changed, ask, askText, toast, prefs } = opts;
  let tab = prefs.get('story.tab', 'areas');
  let areaId = null;
  let focus = null; // 地域で最後に触った出来事 { id, el }
  let jumpTo = null; // 地域を開いたときに出す出来事
  const selected = new Set(); // 年表で選んだ出来事

  const story = () => {
    const p = getProject();
    if (!p.story || !Array.isArray(p.story.areas)) p.story = normalizeStory(p.story);
    return p.story;
  };
  const edit = () => changed();
  const areaIndex = (s, id) => s.areas.findIndex((a) => a.id === id);
  const areaName = (a) => a?.name || '（無名の地域）';
  const colorOf = (s, id) => areaColor(Math.max(0, areaIndex(s, id)));

  function render() {
    const s = story();
    for (const id of [...selected]) if (!s.pieces.some((p) => p.id === id)) selected.delete(id);
    const tabs = h('div', { className: 'st-tabs' });
    tabs.setAttribute('role', 'tablist');
    for (const [key, label] of [['areas', '地域'], ['timeline', '年表'], ['chapters', '章']]) {
      const b = btn(label, () => { tab = key; prefs.set('story.tab', key); render(); }, 'st-tab');
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(tab === key));
      tabs.append(b);
    }
    const body = h('div', { className: 'st-body' });
    container.replaceChildren(tabs, body);
    if (tab === 'timeline') renderTimeline(s, body);
    else if (tab === 'chapters') renderChapters(s, body);
    else renderAreas(s, body);
  }

  // ---------- 地域：地域ごとに流れを書き、区切って出来事にする ----------
  function renderAreas(s, body) {
    if (!s.areas.some((a) => a.id === areaId)) areaId = s.areas[0]?.id || null;
    const chips = h('div', { className: 'st-area-bar' });
    s.areas.forEach((a, i) => {
      const b = btn(areaName(a), () => { areaId = a.id; render(); }, 'st-chip');
      b.style.setProperty('--ac', areaColor(i));
      b.setAttribute('aria-pressed', String(a.id === areaId));
      chips.append(b);
    });
    chips.append(btn('＋ 地域', async () => {
      const name = await askText('地域の名前（例：魔族界、ガルドリア国）', '');
      if (name === null) return;
      areaId = addArea(s, name.trim()).id;
      edit();
      render();
    }));
    body.append(chips);
    if (!areaId) {
      body.append(h('p', { className: 'hint', textContent: '「＋ 地域」で、物語の舞台になる地域（国・世界・陣営など）を足します。地域ごとに、時間の流れを気にせず書いていけます。' }));
      return;
    }
    const area = s.areas.find((a) => a.id === areaId);
    const pieces = areaPieces(s, areaId);
    const chars = pieces.reduce((n, p) => n + countChars(p.text).all, 0);
    const split = btn('ここで区切る', () => {
      const active = document.activeElement;
      const at = active?.classList?.contains('st-piece') ? { id: active.dataset.piece, el: active } : focus;
      if (!at || !s.pieces.some((p) => p.id === at.id)) { toast('区切りたい場所に、文章の中でカーソルを置いてください'); return; }
      const next = splitPiece(s, at.id, at.el.selectionStart);
      edit();
      jumpTo = next.id;
      render();
    }, 'tool', 'カーソルの位置で出来事を2つに分けます（後ろは年表の次の行へ）');
    split.addEventListener('pointerdown', (e) => e.preventDefault()); // 押しても文章のカーソルを動かさない
    body.append(h('div', { className: 'st-tools' },
      split,
      h('span', { className: 'spacer' }),
      h('span', { className: 'count', textContent: `${pieces.length}つの出来事・${chars.toLocaleString()}字` }),
      btn('名前を変える…', async () => {
        const name = await askText('地域の名前', area.name);
        if (name === null) return;
        area.name = name.trim();
        edit();
        render();
      }),
      btn('←', () => { if (moveArea(s, areaId, -1)) { edit(); render(); } }, 'tool', '地域を左へ（年表の列の順）'),
      btn('→', () => { if (moveArea(s, areaId, 1)) { edit(); render(); } }, 'tool', '地域を右へ（年表の列の順）'),
      btn('削除', async () => {
        if (!(await ask(`地域「${areaName(area)}」を削除しますか？\n書いた文章（${chars.toLocaleString()}字）と、${pieces.length}つの出来事も消えます。全体プロットへ写したプロットは残ります。`))) return;
        removeArea(s, areaId);
        areaId = null;
        edit();
        render();
      }, 'tool danger')));

    const list = h('div', { className: 'st-pieces' });
    list.style.setProperty('--ac', colorOf(s, areaId));
    const inChapter = pieceChapters(s);
    pieces.forEach((p, i) => {
      if (i > 0) {
        list.append(h('div', { className: 'st-cut' },
          h('span', { textContent: `区切り ・ ここから年表の ${rowName(s, p.row)}` }),
          btn('つなげる', () => { mergeWithNext(s, pieces[i - 1].id); edit(); render(); }, 'tool', '前の出来事とつなげて、区切りを消します')));
      }
      const t = h('textarea', { className: 'st-piece', value: p.text, spellcheck: false, placeholder: i === 0 ? `${areaName(area)}の流れを書きます。書いたあと、区切りたい場所にカーソルを置いて「ここで区切る」` : '' });
      t.setAttribute('aria-label', `${areaName(area)}の出来事 ${i + 1}`);
      t.dataset.piece = p.id;
      const chs = inChapter.get(p.id);
      if (chs) t.title = `章：${chs.map((c) => c.title || '（無題）').join('、')}`;
      t.addEventListener('input', () => { p.text = t.value; grow(t); edit(); });
      t.addEventListener('focus', () => { focus = { id: p.id, el: t }; });
      list.append(t);
      requestAnimationFrame(() => grow(t));
      if (jumpTo === p.id) requestAnimationFrame(() => { t.focus(); t.setSelectionRange(0, 0); t.scrollIntoView({ block: 'center' }); });
    });
    jumpTo = null;
    body.append(list);
  }

  // ---------- 年表：行（時期）× 地域。出来事を上下に動かして時期をそろえ、選んで章にする ----------
  function pieceCard(s, p, { showArea = false, inChapter }) {
    const card = h('div', { className: 'st-card' });
    card.style.setProperty('--ac', colorOf(s, p.areaId));
    const box = h('input', { type: 'checkbox', checked: selected.has(p.id) });
    box.setAttribute('aria-label', '章にまとめる出来事として選ぶ');
    box.addEventListener('change', () => { if (box.checked) selected.add(p.id); else selected.delete(p.id); render(); });
    const area = s.areas.find((a) => a.id === p.areaId);
    const text = h('button', { type: 'button', className: 'st-card-text', textContent: snippet(p.text), title: '地域の画面で書く' });
    text.addEventListener('click', () => { areaId = p.areaId; jumpTo = p.id; tab = 'areas'; prefs.set('story.tab', tab); render(); });
    const head = h('div', { className: 'st-card-head' }, h('label', {}, box),
      showArea ? h('span', { className: 'st-area-tag', textContent: areaName(area) }) : null,
      ...(inChapter.get(p.id) || []).map((c) => h('span', { className: 'st-ch-tag', textContent: c.title || '（無題の章）' })),
      h('span', { className: 'spacer' }),
      btn('↑', () => { if (moveRow(s, p.id, -1)) { edit(); render(); } }, 'tool', '前の行（時期）へ'),
      btn('↓', () => { moveRow(s, p.id, 1); edit(); render(); }, 'tool', '次の行（時期）へ'));
    card.append(head, text);
    return card;
  }

  function rowHead(s, r, empty) {
    const label = h('input', { type: 'text', className: 'st-row-label', value: s.rows[r] || '', placeholder: `${r + 1}`, autocomplete: 'off' });
    label.setAttribute('aria-label', `${r + 1}行目の名前（時期）`);
    label.addEventListener('input', () => { s.rows[r] = label.value; edit(); });
    return h('div', { className: 'st-row-head' }, label,
      h('div', { className: 'st-row-ops' },
        btn('＋', () => { insertRow(s, r); edit(); render(); }, 'tool', 'この行の上に空の行を入れる'),
        empty ? btn('×', () => { removeRow(s, r); edit(); render(); }, 'tool', '空の行を消す') : null));
  }

  function renderTimeline(s, body) {
    if (!s.areas.length) {
      body.append(h('p', { className: 'hint', textContent: 'まず「地域」で地域を足し、流れを書いて区切ってください。区切った出来事が、ここに地域ごとの列で並びます。' }));
      return;
    }
    const listMode = prefs.get('story.list', false);
    const groups = s.chapters;
    const addTo = h('select', { className: 'st-add-to' });
    addTo.setAttribute('aria-label', '選んだ出来事を加える章');
    addTo.append(new Option('章に加える…', ''));
    groups.forEach((c) => addTo.append(new Option(c.title || '（無題の章）', c.id)));
    addTo.disabled = !selected.size || !groups.length;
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
    body.append(h('div', { className: 'st-tools' },
      btn(listMode ? '表で見る' : '一覧で見る', () => { prefs.set('story.list', !listMode); render(); }, 'tool', listMode ? '行×地域の表で見ます' : '時期の順に1列で見ます（スマホ向け）'),
      h('span', { className: 'count', textContent: selected.size ? `${selected.size}つ選択中` : '出来事を選んで章にまとめます' }),
      h('span', { className: 'spacer' }),
      btn('選んだ出来事で章を作る', async () => {
        if (!selected.size) { toast('章にまとめる出来事を、チェックで選んでください'); return; }
        const title = await askText('章の名前', `第${s.chapters.length + 1}章`);
        if (title === null) return;
        addChapterGroup(s, title.trim(), [...selected]);
        selected.clear();
        edit();
        toast(`章「${title.trim() || '（無題の章）'}」を作りました（「章」で順番を整えて、全体プロットへ写せます）`);
        render();
      }),
      addTo,
      selected.size ? btn('選択を外す', () => { selected.clear(); render(); }) : null));

    const inChapter = pieceChapters(s);
    const rows = timeline(s);
    if (listMode) {
      const list = h('div', { className: 'st-tl-list' });
      for (const r of rows) {
        const cards = s.areas.flatMap((a) => r.cells[a.id]);
        list.append(rowHead(s, r.row, !cards.length), h('div', { className: 'st-tl-cards' }, cards.map((p) => pieceCard(s, p, { showArea: true, inChapter }))));
      }
      list.append(btn('＋ 行を足す', () => { s.rows.push(''); edit(); render(); }));
      body.append(list);
      return;
    }
    const grid = h('div', { className: 'st-grid' });
    grid.style.setProperty('--cols', String(s.areas.length));
    grid.append(h('div', { className: 'st-grid-corner', textContent: '時期' }));
    s.areas.forEach((a, i) => {
      const head = h('div', { className: 'st-grid-area', textContent: areaName(a) });
      head.style.setProperty('--ac', areaColor(i));
      grid.append(head);
    });
    for (const r of rows) {
      const empty = s.areas.every((a) => !r.cells[a.id].length);
      grid.append(rowHead(s, r.row, empty));
      for (const a of s.areas) grid.append(h('div', { className: 'st-cell' }, r.cells[a.id].map((p) => pieceCard(s, p, { inChapter }))));
    }
    body.append(h('div', { className: 'st-grid-wrap' }, grid), btn('＋ 行を足す', () => { s.rows.push(''); edit(); render(); }));
  }

  // ---------- 章：出来事のまとまり。順番を整えて、全体プロットの章へ写す ----------
  function outlineTarget(c) {
    return c.chapterId ? getProject().chapters.find((x) => x.id === c.chapterId) || null : null;
  }

  // 写す。戻り値：写したか
  function copyChapter(s, c) {
    const text = chapterPlotText(s, c);
    let target = outlineTarget(c);
    if (!target) {
      target = opts.addOutlineChapter(c.title);
      c.chapterId = target.id;
    }
    target.plot = text;
    if (!target.title) target.title = c.title;
    return true;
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
      body.append(h('p', { className: 'hint', textContent: '「年表」で出来事をチェックで選び、「選んだ出来事で章を作る」で章にまとめます。章は時間の順でなくてもよく、1つの地域だけでも、いくつかの地域を混ぜてもかまいません。' }));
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
          btn('↑', () => move(-1), 'tool', '章の中で前へ'),
          btn('↓', () => move(1), 'tool', '章の中で後ろへ'),
          btn('×', () => { c.pieceIds.splice(k, 1); edit(); render(); }, 'tool', '章から外す（出来事は消えません）'));
        li.style.setProperty('--ac', colorOf(s, p.areaId));
        items.append(li);
      });
      if (!c.pieceIds.length) items.append(h('li', { className: 'hint', textContent: '出来事がありません。「年表」で選んで「章に加える…」から加えます。' }));
      body.append(h('section', { className: 'st-ch' },
        h('div', { className: 'st-ch-bar' },
          title,
          btn('↑', () => moveCh(-1), 'tool', '章を前へ'),
          btn('↓', () => moveCh(1), 'tool', '章を後ろへ'),
          btn('全体プロットへ写す', () => copyChapters(s, [c]).catch(() => {}), 'tool'),
          btn('削除', async () => {
            if (!(await ask(`ストーリー構成の章「${c.title || '（無題の章）'}」を削除しますか？\n出来事と、全体プロットへ写したプロットは残ります。`))) return;
            s.chapters.splice(ci, 1);
            edit();
            render();
          }, 'tool danger')),
        h('div', { className: 'st-ch-link hint', textContent: target ? `写した先：全体プロットの「${opts.chapterName(target)}」` : 'まだ全体プロットへ写していません' }),
        items));
    });
  }

  return { render, reset: () => { areaId = null; focus = null; selected.clear(); } };
}
