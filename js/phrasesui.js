// 表現集・語彙集の画面（0.97）。上のバーの「表現」（出している間は「執筆」）ボタンで切り替え、中の「表現集｜語彙集」で選ぶ。データの扱いは phrases.js
import {
  PHRASES_KEY, PHRASE_CATEGORIES_KEY, PHRASE_DELETED_KEY, UNCATEGORIZED, normalizePhraseDeleted, BOOKS, bookOf, inBook, withBook,
  newPhrase, newPhraseCategory, normalizePhrases, normalizePhraseCategories, filterPhrases, phraseCounts, isUncategorized,
} from './phrases.js';
import { keepScroll } from './tables.js';

const NEW_CAT = '#new'; // カテゴリーのプルダウンの「＋ 新しいカテゴリー…」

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
// 中身に合わせて高さを変える（表現は短いことが多いので、1〜数行）
function autoGrow(t) {
  keepScroll(t, () => {
    t.style.height = 'auto';
    t.style.height = `${t.scrollHeight + 2}px`;
  });
}

/**
 * @param root 表現集を描く要素
 * @param opts { prefs, toast, copy(text, label), ask(message, opts) → Promise<boolean>, askText(message, value, opts) → Promise<string|null>,
 *              onChange()：表現集を書き換えたとき（同期の印を付ける） }
 */
export function initPhrases(root, { prefs, toast, copy, ask, askText, onChange = () => {} }) {
  // 0.97：表現集と語彙集を、上の「表現集｜語彙集」で切り替える。どちらを出しているかは端末ごと（同期しない）
  let book = prefs.get('phrase.tab', 'phrase') === 'vocab' ? 'vocab' : 'phrase';
  const L = () => BOOKS[book];
  // 絞り込み・追加のカテゴリーは、表現集と語彙集で別々に覚える
  const state = { phrase: { filterCat: '', query: '', addCat: '', editing: null }, vocab: { filterCat: '', query: '', addCat: '', editing: null } };
  const st = () => state[book];

  // 表現集・語彙集は同じ一覧に入っている（book の印で分ける）。書き込むときは、もう一方の分をそのまま残す
  const allItems = () => normalizePhrases(prefs.get(PHRASES_KEY, []));
  const allCats = () => normalizePhraseCategories(prefs.get(PHRASE_CATEGORIES_KEY, []));
  const items = (b = book) => inBook(allItems(), b);
  const cats = (b = book) => inBook(allCats(), b);
  const saveItems = (list, b = book) => { prefs.set(PHRASES_KEY, [...allItems().filter((x) => bookOf(x) !== b), ...list]); onChange(); };
  const saveCats = (list, b = book) => { prefs.set(PHRASE_CATEGORIES_KEY, [...allCats().filter((x) => bookOf(x) !== b), ...list]); onChange(); };
  // 消した記録（ほかの端末の記録とまとめたときに、消したものが戻らないように）
  const markDeleted = (id) => prefs.set(PHRASE_DELETED_KEY, { ...normalizePhraseDeleted(prefs.get(PHRASE_DELETED_KEY, {})), [id]: new Date().toISOString() });
  const touch = (p) => { p.updatedAt = new Date().toISOString(); };

  function updateItem(id, patch) {
    const list = items();
    const p = list.find((x) => x.id === id);
    if (!p) return;
    Object.assign(p, patch);
    touch(p);
    saveItems(list);
  }


  // 名前を聞いてカテゴリーを作る。作ったカテゴリー（やめた・同じ名前があるときは null）。b：表現集・語彙集のどちらに作るか
  async function createCategory(b = book) {
    const name = (await askText(`カテゴリーの名前（${BOOKS[b].catExample}）`, '', { ok: '追加' }))?.trim();
    if (!name) return null;
    const list = cats(b);
    if (list.some((c) => c.name === name)) { toast(`「${name}」はもうあります`); return null; }
    const c = withBook(newPhraseCategory(name), b);
    saveCats([...list, c], b);
    return c;
  }

  async function renameCategory(c) {
    const name = (await askText('カテゴリーの名前', c.name, { ok: '変える' }))?.trim();
    if (!name || name === c.name) return;
    saveCats(cats().map((x) => (x.id === c.id ? { ...x, name, updatedAt: new Date().toISOString() } : x)));
    render();
  }

  async function deleteCategory(c) {
    const n = items().filter((p) => p.categoryId === c.id).length;
    if (!(await ask(`カテゴリー「${c.name}」を削除しますか？${n ? `\n中の${n}件の${L().item}は消えずに「未分類」になります。` : ''}`, { ok: '削除', danger: true }))) return;
    markDeleted(c.id);
    saveCats(cats().filter((x) => x.id !== c.id));
    // 表現の categoryId はそのまま（消したカテゴリーのものは未分類として出す。ほかの端末のバックアップとまとめても崩れない）
    if (st().filterCat === c.id) st().filterCat = '';
    if (st().addCat === c.id) st().addCat = '';
    render();
  }

  async function removePhrase(p) {
    const head = p.text.length > 30 ? `${p.text.slice(0, 30)}…` : p.text;
    if (!(await ask(`この${L().item}を削除しますか？\n「${head}」`, { ok: '削除', danger: true }))) return;
    markDeleted(p.id);
    saveItems(items().filter((x) => x.id !== p.id));
    render();
  }

  // カテゴリーのプルダウン。withNew：最後に「＋ 新しいカテゴリー…」を出し、選ぶとその場で作って選ぶ（b：どちらの集に作るか）
  function catOptions(list, value, { withNone = true, withNew = false, b = book, onNew = null } = {}) {
    const sel = h('select');
    if (withNone) sel.append(new Option('未分類', ''));
    for (const c of list) sel.append(new Option(c.name, c.id));
    if (withNew) sel.append(new Option('＋ 新しいカテゴリー…', NEW_CAT));
    sel.value = list.some((c) => c.id === value) ? value : '';
    let prev = sel.value;
    if (withNew) {
      sel.addEventListener('change', async (e) => {
        if (sel.value !== NEW_CAT) { prev = sel.value; return; }
        e.stopImmediatePropagation(); // あとで足した「変えたとき」の処理は動かさない（作り終えたら onNew で知らせる）
        sel.value = prev; // 作るのをやめたときは、前の選択に戻す
        const c = await createCategory(b);
        if (!c) return;
        sel.insertBefore(new Option(c.name, c.id), sel.querySelector(`option[value="${NEW_CAT}"]`));
        sel.value = c.id;
        prev = c.id;
        onNew?.(c);
      });
    }
    return sel;
  }

  // すかさずメモする欄（いちばん上）。表現集は「表現とメモ」、語彙集は「単語と意味」の2つと、カテゴリーを入れて追加する。
  // 1つめで Enter を押すと2つめの欄へ、2つめで Enter を押すと追加（改行は Shift+Enter）
  function quickAdd(list) {
    const input = h('textarea', { className: 'phrase-input', rows: 1, spellcheck: false,
      placeholder: L().input, title: `Enter で${L().fieldLabel}の欄へ。改行は Shift+Enter` });
    input.setAttribute('aria-label', `新しい${L().item}`);
    const second = h('textarea', { className: 'phrase-input phrase-second-input', rows: 1, spellcheck: false,
      placeholder: `${L().fieldHint}（Enter で追加）`, title: 'Enter で追加。改行は Shift+Enter' });
    second.setAttribute('aria-label', `新しい${L().item}の${L().fieldLabel}`);
    second.addEventListener('input', () => autoGrow(second));
    const sel = catOptions(list, st().addCat, { withNew: true, onNew: (c) => { st().addCat = c.id; } });
    sel.setAttribute('aria-label', `追加する${L().item}のカテゴリー`);
    sel.addEventListener('change', () => { st().addCat = sel.value; });
    const add = () => {
      const text = input.value.replace(/\s+$/, '');
      if (!text.trim()) { input.focus(); return; }
      const item = withBook(newPhrase({ text, categoryId: sel.value }), book);
      item[L().field] = second.value.replace(/\s+$/, '');
      saveItems([...items(), item]);
      st().addCat = item.categoryId;
      input.value = '';
      second.value = '';
      render(true);
      toast(`${L().item}を追加しました`);
    };
    const onEnter = (next) => (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); next(); }
    };
    input.addEventListener('keydown', onEnter(() => (input.value.trim() ? second.focus() : input.focus())));
    second.addEventListener('keydown', onEnter(add));
    input.addEventListener('input', () => autoGrow(input));
    return { el: h('div', { className: 'phrase-add with-second' }, input, second, sel, btn('追加', add, 'primary')), input };
  }

  // 見るための段：カテゴリーの絞り込み（すべて・各カテゴリー・未分類）と、選んだカテゴリーの「⋯」（名前を変える・削除）。
  // 0.97：カテゴリーを作るのは登録の段（カテゴリーのプルダウンの「＋ 新しいカテゴリー…」）に一本化した
  function catFilter(list, counts, total) {
    const sel = h('select', { className: 'phrase-cat-select' });
    sel.setAttribute('aria-label', '表示するカテゴリー');
    sel.append(new Option(`すべて（${total}）`, ''));
    for (const c of list) sel.append(new Option(`${c.name}（${counts[c.id] || 0}）`, c.id));
    if (counts[UNCATEGORIZED] || st().filterCat === UNCATEGORIZED) sel.append(new Option(`未分類（${counts[UNCATEGORIZED] || 0}）`, UNCATEGORIZED));
    sel.value = st().filterCat;
    sel.addEventListener('change', () => { st().filterCat = sel.value; if (st().filterCat !== UNCATEGORIZED) st().addCat = st().filterCat; render(); });
    const cur = list.find((c) => c.id === st().filterCat);
    if (!cur) return [sel];
    const menu = h('details', { className: 'menu phrase-cat-menu' });
    const summary = h('summary', { className: 'tool', textContent: '⋯', title: `カテゴリー「${cur.name}」の操作` });
    summary.setAttribute('aria-label', `カテゴリー「${cur.name}」の操作`);
    const close = (fn) => () => { menu.open = false; fn(); };
    menu.append(summary, h('div', { className: 'menu-list' },
      btn('名前を変える…', close(() => renameCategory(cur)), ''),
      btn('カテゴリーを削除…', close(() => deleteCategory(cur)), 'danger')));
    return [sel, menu];
  }

  // 1件。ふだんは読むだけの表示で、「編集」を押すとその1件だけ書き直せる（0.97）。
  // 編集中は、表現（単語）・メモ（意味）・カテゴリーを変えて「登録」で保存、「キャンセル」で元のまま
  function card(p, list) {
    const key = L().field;
    const cat = list.find((c) => c.id === p.categoryId);
    const date = new Date(p.createdAt);
    const dateEl = h('span', { className: 'phrase-date', textContent: Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('ja-JP') });
    if (st().editing !== p.id) {
      const second = String(p[key] || '');
      return h('li', { className: 'phrase-card' },
        h('div', { className: 'phrase-view-text', textContent: p.text }),
        second.trim() ? h('div', { className: 'phrase-view-second', textContent: second }) : null,
        h('div', { className: 'phrase-foot' },
          h('span', { className: 'phrase-cat-name', textContent: cat ? cat.name : '未分類' }),
          dateEl,
          h('span', { className: 'spacer' }),
          btn('編集', () => { st().editing = p.id; render(); root.querySelector('.phrase-card.editing .phrase-text')?.focus(); }, 'tool'),
          btn('コピー', () => copy(p.text, `この${L().item}`), 'copy'),
          btn('削除', () => removePhrase(p), 'tool danger')));
    }
    const text = h('textarea', { className: 'phrase-text', value: p.text, rows: 1, spellcheck: false });
    text.setAttribute('aria-label', L().item);
    const second = h('textarea', { className: 'phrase-second', value: p[key] || '', rows: 1, spellcheck: false, placeholder: L().fieldHint });
    second.setAttribute('aria-label', L().fieldLabel);
    for (const t of [text, second]) t.addEventListener('input', () => autoGrow(t));
    const sel = catOptions(list, isUncategorized(p, list) ? '' : p.categoryId, { withNew: true });
    sel.setAttribute('aria-label', 'カテゴリー');
    const cancel = () => { st().editing = null; render(); };
    const save = () => {
      if (!text.value.trim()) { toast(`${L().item}を空にはできません（消すときは「削除」）`); text.focus(); return; }
      updateItem(p.id, { text: text.value.replace(/\s+$/, ''), [key]: second.value.replace(/\s+$/, ''), categoryId: sel.value });
      st().editing = null;
      render();
      toast(`${L().item}を書き直しました`);
    };
    // Esc でキャンセル、Ctrl+Enter（⌘+Enter）で登録
    const li = h('li', { className: 'phrase-card editing' },
      text,
      second,
      h('div', { className: 'phrase-foot' },
        sel,
        dateEl,
        h('span', { className: 'spacer' }),
        btn('キャンセル', cancel, 'tool'),
        btn('登録', save, 'primary')));
    li.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Escape') { e.preventDefault(); cancel(); }
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
    });
    // 画面に出てから高さを合わせる（出る前は高さが測れない）
    requestAnimationFrame(() => { autoGrow(text); autoGrow(second); });
    return li;
  }

  // 「表現集｜語彙集」の切り替え（0.97）
  function bookTabs() {
    const bar = h('div', { className: 'phrase-books', role: 'tablist' });
    bar.setAttribute('aria-label', '表現集と語彙集の切り替え');
    for (const b of ['phrase', 'vocab']) {
      const t = btn(BOOKS[b].title, () => setBook(b, true), 'tool phrase-book-tab');
      t.setAttribute('role', 'tab');
      t.setAttribute('aria-selected', String(b === book));
      if (b === book) t.classList.add('selected');
      bar.append(t);
    }
    return bar;
  }

  function setBook(b, focusInput = false) {
    book = b === 'vocab' ? 'vocab' : 'phrase';
    prefs.set('phrase.tab', book);
    render(focusInput);
  }

  function render(focusInput = false) {
    const all = items();
    const list = cats();
    if (st().filterCat && st().filterCat !== UNCATEGORIZED && !list.some((c) => c.id === st().filterCat)) st().filterCat = '';
    const counts = phraseCounts(all, list);
    const add = quickAdd(list);
    const search = h('input', { type: 'search', className: 'phrase-search', value: st().query, placeholder: L().search });
    search.setAttribute('aria-label', `${L().title}を検索`);
    const listEl = h('ul', { className: 'phrase-list' });
    const fill = () => {
      const rows = filterPhrases(items(), cats(), { categoryId: st().filterCat, query: st().query });
      listEl.replaceChildren(...(rows.length ? rows.map((p) => card(p, list))
        : [h('li', { className: 'phrase-empty', textContent: all.length ? `条件に合う${L().item}はありません。` : L().empty })]));
      countEl.textContent = `${rows.length}件` + (rows.length !== all.length ? `（全${all.length}件）` : '');
    };
    const countEl = h('span', { className: 'phrase-count' });
    search.addEventListener('input', () => { st().query = search.value; fill(); });
    root.replaceChildren(
      bookTabs(),
      add.el,
      h('div', { className: 'phrase-search-row' }, ...catFilter(list, counts, all.length), search, countEl),
      listEl);
    fill();
    if (focusInput) add.input.focus();
  }

  /**
   * エピソードの入力欄で選んだ文字を、表現集か語彙集に登録する画面（0.97）。
   * 登録先（表現集・語彙集）とカテゴリーを選んで（その場で追加もできる）「登録」。登録したら true、やめたら false
   */
  function addFromText(selected) {
    return new Promise((resolve) => {
      let dest = book; // 最初は、いま表現の画面で選んでいる方
      const dlg = h('dialog', { className: 'ask-dialog phrase-add-dialog' });
      const text = h('textarea', { className: 'phrase-text', value: selected, rows: 2, spellcheck: false });
      text.setAttribute('aria-label', '登録する文字');
      text.addEventListener('input', () => autoGrow(text));
      const destSel = h('select', { className: 'phrase-dest' });
      destSel.setAttribute('aria-label', '登録先');
      for (const b of ['phrase', 'vocab']) destSel.append(new Option(BOOKS[b].title, b));
      destSel.value = dest;
      // 2つめ：表現集はメモ、語彙集は意味
      const second = h('textarea', { className: 'phrase-second', rows: 2, spellcheck: false });
      second.addEventListener('input', () => autoGrow(second));
      const catBox = h('span', { className: 'phrase-add-cat-sel' });
      let sel = null;
      const fill = () => {
        sel = catOptions(cats(dest), state[dest].addCat, { withNew: true, b: dest });
        sel.setAttribute('aria-label', 'カテゴリー');
        catBox.replaceChildren(sel);
        second.placeholder = BOOKS[dest].fieldHint;
        second.setAttribute('aria-label', BOOKS[dest].fieldLabel);
      };
      fill();
      destSel.addEventListener('change', () => { dest = destSel.value === 'vocab' ? 'vocab' : 'phrase'; fill(); });
      const cancel = h('button', { type: 'button', textContent: 'キャンセル' });
      const ok = h('button', { type: 'submit', textContent: '登録', className: 'primary' });
      const form = h('form', { method: 'dialog', className: 'dialog' },
        h('p', { className: 'ask-message' }, destSel, ' に登録'),
        text,
        second,
        h('div', { className: 'phrase-add-cat' }, catBox),
        h('div', { className: 'dialog-foot' }, cancel, ok));
      dlg.append(form);
      document.body.append(dlg);
      let done = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        if (dlg.open) dlg.close();
        for (const t of dlg.querySelectorAll('#toast')) document.body.append(t); // お知らせを外へ戻してから消す（dialogs.js と同じ）
        dlg.remove();
        resolve(result);
      };
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const value = text.value.replace(/\s+$/, '');
        if (!value.trim()) { text.focus(); return; }
        const item = withBook(newPhrase({ text: value, categoryId: sel.value }), dest);
        item[BOOKS[dest].field] = second.value.replace(/\s+$/, '');
        saveItems([...items(dest), item], dest);
        state[dest].addCat = sel.value; // 次に登録するときも、同じカテゴリーを最初に選んでおく
        const name = cats(dest).find((c) => c.id === sel.value)?.name || '未分類';
        toast(`${BOOKS[dest].title}（${name}）に登録しました`);
        if (!root.hidden) render();
        finish(true);
      });
      cancel.addEventListener('click', () => finish(false));
      dlg.addEventListener('cancel', (e) => { e.preventDefault(); finish(false); });
      dlg.showModal();
      autoGrow(text);
      second.focus(); // すぐメモ（意味）を書けるように
    });
  }

  return { render, addFromText, setBook, focusInput: () => root.querySelector('.phrase-input')?.focus() };
}
