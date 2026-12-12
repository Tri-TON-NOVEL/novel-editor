// 表現集（0.97）：思いついた表現をすかさずメモする。小説（作品）には結び付けず、すべての作品で使う。
// 画面に関係しない処理だけをここに置く（テストできるように）。
//
// 保存：端末の設定（prefs）に、次の2つの一覧として置く。どちらも「環境」としてバックアップに入り、
// 読み込むときは id ごとにまとめる（同じ表現は、あとで書き換えた方を使う）。
//   phrases          … [{ id, text, categoryId, note, createdAt, updatedAt, book?, meaning? }]（表現集は text＋note。語彙集は book: 'vocab' と text（単語）＋meaning（意味））
//   phraseCategories … [{ id, name, updatedAt }]
//   phraseDeleted    … { [消した表現・カテゴリーの id]: 消した日時 }（同期で、消したものが戻らないように）
// categoryId が空、または消したカテゴリーのものは「未分類」。

export const PHRASES_KEY = 'phrases';
export const PHRASE_CATEGORIES_KEY = 'phraseCategories';
export const UNCATEGORIZED = '#none'; // 絞り込みの「未分類」

const makeId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);

export function newPhrase({ text = '', categoryId = '', note = '' } = {}, now = new Date().toISOString()) {
  return { id: makeId(), text: String(text), categoryId: String(categoryId || ''), note: String(note || ''), createdAt: now, updatedAt: now };
}

export function newPhraseCategory(name, now = new Date().toISOString()) {
  return { id: makeId(), name: String(name || '').trim(), updatedAt: now };
}

// 読み込んだ一覧を整える（壊れたもの・空の表現は外す。知らない項目は残す）
export function normalizePhrases(list) {
  return (Array.isArray(list) ? list : [])
    .filter((p) => p && typeof p === 'object' && p.id && String(p.text ?? '').trim())
    .map((p) => ({ ...p, text: String(p.text), categoryId: String(p.categoryId || ''), note: String(p.note || '') }));
}

export function normalizePhraseCategories(list) {
  return (Array.isArray(list) ? list : []).filter((c) => c && typeof c === 'object' && c.id && String(c.name ?? '').trim());
}

// 分類が決まっていない（空・消したカテゴリー）か
export function isUncategorized(p, categories) {
  return !p.categoryId || !categories.some((c) => c.id === p.categoryId);
}

// 絞り込み：categoryId（'' はすべて、UNCATEGORIZED は未分類）と、語（スペース区切りで、すべてを含むもの。表現とメモを探す）
// 並びは新しく足した順
export function filterPhrases(items, categories, { categoryId = '', query = '' } = {}) {
  const words = String(query).toLowerCase().split(/[\s　]+/).filter(Boolean);
  return items
    .filter((p) => !categoryId || (categoryId === UNCATEGORIZED ? isUncategorized(p, categories) : p.categoryId === categoryId))
    .filter((p) => {
      if (!words.length) return true;
      const hay = `${p.text}\n${p.meaning || ''}\n${p.note || ''}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    })
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

// カテゴリーごとの件数 { [categoryId]: n, [UNCATEGORIZED]: n }
export function phraseCounts(items, categories) {
  const out = { [UNCATEGORIZED]: 0 };
  for (const c of categories) out[c.id] = 0;
  for (const p of items) {
    if (isUncategorized(p, categories)) out[UNCATEGORIZED]++;
    else out[p.categoryId]++;
  }
  return out;
}

// バックアップから読み込むときのまとめ方：id ごと。同じ id は updatedAt が新しい方
export function mergePhrases(remote, mine) {
  const byId = new Map();
  for (const p of [...normalizePhrases(mine), ...normalizePhrases(remote)]) {
    const cur = byId.get(p.id);
    if (!cur || String(p.updatedAt || '') > String(cur.updatedAt || '')) byId.set(p.id, p);
  }
  return [...byId.values()];
}

// ---------- 同期（0.97） ----------
// 消した表現・カテゴリーの記録 phraseDeleted … { [id]: 消した日時 }。
// ほかの端末の記録とまとめるときに、消したものが戻ってこないようにする（消したあとで書き換えたものは残す）
export const PHRASE_DELETED_KEY = 'phraseDeleted';
const DELETED_KEEP_MS = 365 * 24 * 3600_000; // これより前に消した記録は捨てる

export function normalizePhraseDeleted(v) {
  const out = {};
  if (v && typeof v === 'object' && !Array.isArray(v)) for (const [id, at] of Object.entries(v)) if (id && typeof at === 'string' && at) out[id] = at;
  return out;
}

// 表現集ひとまとまり { items, categories, deleted }（バックアップ・同期のブロックの中身）
export function phraseBook(get) {
  return {
    items: normalizePhrases(get(PHRASES_KEY, [])),
    categories: normalizePhraseCategories(get(PHRASE_CATEGORIES_KEY, [])),
    deleted: normalizePhraseDeleted(get(PHRASE_DELETED_KEY, {})),
  };
}

export const phraseBookEmpty = (b) => !b || (!b.items?.length && !b.categories?.length && !Object.keys(b.deleted || {}).length);

// 中身の印（変わったかどうかを見る）
export const phraseBookSignature = (b) => JSON.stringify([b.items, b.categories, b.deleted]);

// 二つの表現集をまとめる。表現・カテゴリーは id ごとに、あとで書き換えた方。
// 消した記録は新しい方を残し、消したあとで書き換えていないものは外す
export function mergePhraseBook(mine, remote, now = Date.now()) {
  const deleted = { ...normalizePhraseDeleted(mine?.deleted) };
  for (const [id, at] of Object.entries(normalizePhraseDeleted(remote?.deleted))) if (!deleted[id] || at > deleted[id]) deleted[id] = at;
  const cutoff = new Date(now - DELETED_KEEP_MS).toISOString();
  for (const [id, at] of Object.entries(deleted)) if (at < cutoff) delete deleted[id];
  const alive = (x) => !deleted[x.id] || String(x.updatedAt || '') > deleted[x.id];
  const items = mergePhrases(remote?.items || [], mine?.items || []).filter(alive);
  const byId = new Map();
  for (const c of [...normalizePhraseCategories(mine?.categories), ...normalizePhraseCategories(remote?.categories)]) {
    const cur = byId.get(c.id);
    if (!cur || String(c.updatedAt || '') > String(cur.updatedAt || '')) byId.set(c.id, c);
  }
  const categories = [...byId.values()].filter(alive);
  return { items, categories, deleted };
}

// ---------- 語彙集（0.97） ----------
// 表現集と同じ一覧（phrases・phraseCategories・phraseDeleted）に入れ、book: 'vocab' の印で分ける。
// 印のないものは表現集（前の版のデータのまま）。同じ一覧なので、バックアップ・同期・消した記録はそのまま使える
// 0.97：表現集は「表現（文章）とメモ」、語彙集は「単語と意味」の2つを登録する（field：2つめを入れる項目の名前）
export const BOOKS = {
  phrase: {
    title: '表現集', item: '表現', input: '思いついた表現（文章）', field: 'note', fieldLabel: 'メモ',
    fieldHint: 'メモ（使いたい場面・出典など）',
    catExample: '例：笑い、表情、情景', search: '表現・メモを検索（スペースで区切ると、すべてを含むもの）',
    empty: 'まだ表現がありません。上の欄に表現とメモを書いて Enter で追加できます。',
  },
  vocab: {
    title: '語彙集', item: '単語', input: '覚えておきたい単語', field: 'meaning', fieldLabel: '意味',
    fieldHint: '意味',
    catExample: '例：動き、色、気持ち', search: '単語・意味を検索（スペースで区切ると、すべてを含むもの）',
    empty: 'まだ単語がありません。上の欄に単語と意味を書いて Enter で追加できます。',
  },
};
export const bookOf = (x) => (x?.book === 'vocab' ? 'vocab' : 'phrase');
export const inBook = (list, book) => (list || []).filter((x) => bookOf(x) === book);
// 新しく作る表現・語・カテゴリーに印を付ける（表現集は印を付けない＝前の版と同じ形）
export const withBook = (x, book) => (book === 'vocab' ? { ...x, book: 'vocab' } : x);
