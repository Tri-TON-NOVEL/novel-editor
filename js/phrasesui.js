// 表現集の画面（0.97）。上のバーの「表現集」（表現集を出している間は「執筆」）ボタンで切り替える。データの扱いは phrases.js
import {
  PHRASES_KEY, PHRASE_CATEGORIES_KEY, PHRASE_DELETED_KEY, UNCATEGORIZED, normalizePhraseDeleted,
  newPhrase, newPhraseCategory, normalizePhrases, normalizePhraseCategories, filterPhrases, phraseCounts, isUncategorized,
} from './phrases.js';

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
  t.style.height = 'auto';
  t.style.height = `${t.scrollHeight + 2}px`;
}

/**
 * @param root 表現集を描く要素
 * @param opts { prefs, toast, copy(text, label), ask(message, opts) → Promise<boolean>, askText(message, value, opts) → Promise<string|null>,
 *              onChange()：表現集を書き換えたとき（同期の印を付ける） }
 */
export function initPhrases(root, { prefs, toast, copy, ask, askText, onChange = () => {} }) {
  let filterCat = ''; // '' すべて／UNCATEGORIZED／カテゴリーの id
  let query = '';
  let addCat = ''; // 「追加」で付けるカテゴリー（いま絞り込んでいるカテゴリーに合わせる）

  const items = () => normalizePhrases(prefs.get(PHRASES_KEY, []));
  const cats = () => normalizePhraseCategories(prefs.get(PHRASE_CATEGORIES_KEY, []));
  const saveItems = (list) => { prefs.set(PHRASES_KEY, list); onChange(); };
  const saveCats = (list) => { prefs.set(PHRASE_CATEGORIES_KEY, list); onChange(); };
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

  // 名前を聞いてカテゴリーを作る。作ったカテゴリー（やめた・同じ名前があるときは null）
  async function createCategory() {
    const name = (await askText('カテゴリーの名前（例：笑い、表情、情景）', '', { ok: '追加' }))?.trim();
    if (!name) return null;
    const list = cats();
    if (list.some((c) => c.name === name)) { toast(`「${name}」はもうあります`); return null; }
    const c = newPhraseCategory(name);
    saveCats([...list, c]);
    return c;
  }

  async function addCategory() {
    const c = await createCategory();
    if (!c) return;
    filterCat = c.id;
    addCat = c.id;
    render();
  }

  async function renameCategory(c) {
    const name = (await askText('カテゴリーの名前', c.name, { ok: '変える' }))?.trim();
    if (!name || name === c.name) return;
    saveCats(cats().map((x) => (x.id === c.id ? { ...x, name, updatedAt: new Date().toISOString() } : x)));
    render();
  }

  async function deleteCategory(c) {
    const n = items().filter((p) => p.categoryId === c.id).length;
    if (!(await ask(`カテゴリー「${c.name}」を削除しますか？${n ? `\n中の${n}件の表現は消えずに「未分類」になります。` : ''}`, { ok: '削除', danger: true }))) return;
    markDeleted(c.id);
    saveCats(cats().filter((x) => x.id !== c.id));
    // 表現の categoryId はそのまま（消したカテゴリーのものは未分類として出す。ほかの端末のバックアップとまとめても崩れない）
    if (filterCat === c.id) filterCat = '';
    if (addCat === c.id) addCat = '';
    render();
  }

  async function removePhrase(p) {
    const head = p.text.length > 30 ? `${p.text.slice(0, 30)}…` : p.text;
    if (!(await ask(`この表現を削除しますか？\n「${head}」`, { ok: '削除', danger: true }))) return;
    markDeleted(p.id);
    saveItems(items().filter((x) => x.id !== p.id));
    render();
  }

  function catOptions(list, value, { withNone = true } = {}) {
    const sel = h('select');
    if (withNone) sel.append(new Option('未分類', ''));
    for (const c of list) sel.append(new Option(c.name, c.id));
    sel.value = list.some((c) => c.id === value) ? value : '';
    return sel;
  }

  // すかさずメモする欄（いちばん上）
  function quickAdd(list) {
    const input = h('textarea', { className: 'phrase-input', rows: 1, spellcheck: false,
      placeholder: '思いついた表現（Enter で追加）', title: 'Enter で追加。改行は Shift+Enter' });
    input.setAttribute('aria-label', '新しい表現');
    const sel = catOptions(list, addCat);
    sel.setAttribute('aria-label', '追加する表現のカテゴリー');
    sel.addEventListener('change', () => { addCat = sel.value; });
    const add = () => {
      const text = input.value.replace(/\s+$/, '');
      if (!text.trim()) { input.focus(); return; }
      saveItems([...items(), newPhrase({ text, categoryId: sel.value })]);
      addCat = sel.value;
      input.value = '';
      render(true);
      toast('表現を追加しました');
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); add(); }
    });
    input.addEventListener('input', () => autoGrow(input));
    return { el: h('div', { className: 'phrase-add' }, input, sel, btn('追加', add, 'primary')), input };
  }

  // カテゴリーの切り替え（すべて・各カテゴリー・未分類）と、カテゴリーの追加・名前・削除
  // （0.97：ボタンを並べていたのを、場所を取らないようプルダウンにした）
  function catBar(list, counts, total) {
    const sel = h('select', { className: 'phrase-cat-select' });
    sel.setAttribute('aria-label', '表示するカテゴリー');
    sel.append(new Option(`すべて（${total}）`, ''));
    for (const c of list) sel.append(new Option(`${c.name}（${counts[c.id] || 0}）`, c.id));
    if (counts[UNCATEGORIZED] || filterCat === UNCATEGORIZED) sel.append(new Option(`未分類（${counts[UNCATEGORIZED] || 0}）`, UNCATEGORIZED));
    sel.value = filterCat;
    sel.addEventListener('change', () => { filterCat = sel.value; if (filterCat !== UNCATEGORIZED) addCat = filterCat; render(); });
    const cur = list.find((c) => c.id === filterCat);
    return h('div', { className: 'phrase-cats' },
      sel,
      btn('カテゴリー追加', addCategory, 'tool phrase-cat-add'),
      cur ? btn('名前を変える…', () => renameCategory(cur), 'tool') : null,
      cur ? btn('カテゴリーを削除', () => deleteCategory(cur), 'tool danger') : null);
  }

  function card(p, list) {
    const text = h('textarea', { className: 'phrase-text', value: p.text, rows: 1, spellcheck: false });
    text.setAttribute('aria-label', '表現');
    text.addEventListener('input', () => { autoGrow(text); if (text.value.trim()) updateItem(p.id, { text: text.value }); });
    text.addEventListener('change', () => { if (!text.value.trim()) { text.value = p.text; toast('表現を空にはできません（消すときは「削除」）'); } });
    const note = h('input', { type: 'text', className: 'phrase-note', value: p.note || '', placeholder: 'メモ（使いたい場面・出典など）', autocomplete: 'off' });
    note.setAttribute('aria-label', 'メモ');
    note.addEventListener('input', () => updateItem(p.id, { note: note.value }));
    const sel = catOptions(list, isUncategorized(p, list) ? '' : p.categoryId);
    sel.setAttribute('aria-label', 'カテゴリー');
    sel.addEventListener('change', () => { updateItem(p.id, { categoryId: sel.value }); render(); });
    const date = new Date(p.createdAt);
    const li = h('li', { className: 'phrase-card' },
      text,
      h('div', { className: 'phrase-foot' },
        sel,
        note,
        h('span', { className: 'phrase-date', textContent: Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('ja-JP') }),
        btn('コピー', () => copy(text.value, 'この表現'), 'copy'),
        btn('削除', () => removePhrase(p), 'tool danger')));
    requestAnimationFrame(() => autoGrow(text));
    return li;
  }

  function render(focusInput = false) {
    const all = items();
    const list = cats();
    if (filterCat && filterCat !== UNCATEGORIZED && !list.some((c) => c.id === filterCat)) filterCat = '';
    const counts = phraseCounts(all, list);
    const add = quickAdd(list);
    const search = h('input', { type: 'search', className: 'phrase-search', value: query, placeholder: '表現・メモを検索（スペースで区切ると、すべてを含むもの）' });
    search.setAttribute('aria-label', '表現集を検索');
    const listEl = h('ul', { className: 'phrase-list' });
    const fill = () => {
      const rows = filterPhrases(items(), cats(), { categoryId: filterCat, query });
      listEl.replaceChildren(...(rows.length ? rows.map((p) => card(p, list))
        : [h('li', { className: 'phrase-empty', textContent: all.length ? '条件に合う表現はありません。' : 'まだ表現がありません。上の欄に書いて Enter で追加できます。' })]));
      countEl.textContent = `${rows.length}件` + (rows.length !== all.length ? `（全${all.length}件）` : '');
    };
    const countEl = h('span', { className: 'phrase-count' });
    search.addEventListener('input', () => { query = search.value; fill(); });
    root.replaceChildren(
      h('h1', { className: 'view-title', textContent: '表現集' }),
      add.el,
      catBar(list, counts, all.length),
      h('div', { className: 'phrase-search-row' }, search, countEl),
      listEl);
    fill();
    if (focusInput) add.input.focus();
  }

  /**
   * エピソードの入力欄で選んだ文字を、表現集に登録する画面（0.97）。
   * カテゴリーを選んで（その場で追加もできる）「登録」。登録したら true、やめたら false
   */
  function addFromText(selected) {
    return new Promise((resolve) => {
      const dlg = h('dialog', { className: 'ask-dialog phrase-add-dialog' });
      const text = h('textarea', { className: 'phrase-text', value: selected, rows: 2, spellcheck: false });
      text.setAttribute('aria-label', '登録する表現');
      text.addEventListener('input', () => autoGrow(text));
      const list = cats();
      const sel = catOptions(list, addCat);
      sel.setAttribute('aria-label', 'カテゴリー');
      const addBtn = btn('カテゴリー追加', async () => {
        const c = await createCategory();
        if (!c) return;
        sel.append(new Option(c.name, c.id));
        sel.value = c.id;
      }, 'tool');
      const note = h('input', { type: 'text', className: 'phrase-note', placeholder: 'メモ（使いたい場面・出典など）', autocomplete: 'off' });
      note.setAttribute('aria-label', 'メモ');
      const cancel = h('button', { type: 'button', textContent: 'キャンセル' });
      const ok = h('button', { type: 'submit', textContent: '登録', className: 'primary' });
      const form = h('form', { method: 'dialog', className: 'dialog' },
        h('p', { className: 'ask-message', textContent: '表現集に登録' }),
        text,
        h('div', { className: 'phrase-add-cat' }, sel, addBtn),
        note,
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
        saveItems([...items(), newPhrase({ text: value, categoryId: sel.value, note: note.value.trim() })]);
        addCat = sel.value; // 次に登録するときも、同じカテゴリーを最初に選んでおく
        const name = list.concat(cats()).find((c) => c.id === sel.value)?.name || '未分類';
        toast(`表現集（${name}）に登録しました`);
        if (!root.hidden) render();
        finish(true);
      });
      cancel.addEventListener('click', () => finish(false));
      dlg.addEventListener('cancel', (e) => { e.preventDefault(); finish(false); });
      dlg.showModal();
      autoGrow(text);
      sel.focus();
    });
  }

  return { render, addFromText, focusInput: () => root.querySelector('.phrase-input')?.focus() };
}
