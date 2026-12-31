// ストーリー構成（0.97）のデータ。
// 地域ごとに流れを書き（areas）、区切った「出来事」（pieces）を年表の行（row：時期）に並べ、
// 章（chapters）にまとめて全体プロットの章へ写す。
//
// project.story = {
//   areas:    [{ id, name }],                          地域（並びは配列の順）
//   pieces:   [{ id, areaId, text, row, status? }],    出来事。同じ地域の中の順番は配列の順。row は年表の行（0から）。status は STATUSES の値（任意）
//   rows:     [ '行の名前', ... ],                       年表の行の名前（空でもよい）。長さは「いちばん下の出来事の行＋1」以上
//   chapters: [{ id, title, pieceIds: [], chapterId }], 章のまとまり。chapterId は写した先の全体プロットの章（なければ null）
// }
// 前の版のデータには story がない → 空のストーリー構成になる。前の版で開いても、項目が残るだけで壊れない
import { makeId } from './format.js';

export function newStory() {
  return { areas: [], pieces: [], rows: [], chapters: [] };
}

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const rowOf = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);

export function normalizeStory(s) {
  if (!s || typeof s !== 'object') return newStory();
  const areas = (Array.isArray(s.areas) ? s.areas : [])
    .filter((a) => a && typeof a === 'object')
    .map((a) => ({ ...a, id: str(a.id) || makeId(), name: str(a.name) }));
  const areaIds = new Set(areas.map((a) => a.id));
  const pieces = (Array.isArray(s.pieces) ? s.pieces : [])
    .filter((p) => p && typeof p === 'object' && areaIds.has(p.areaId))
    .map((p) => ({ ...p, id: str(p.id) || makeId(), text: str(p.text), row: rowOf(p.row) }));
  // 地域があるのに出来事がないときは、書き始められるよう空の出来事を1つ置く
  for (const a of areas) if (!pieces.some((p) => p.areaId === a.id)) pieces.push(newPiece(a.id, 0));
  const pieceIds = new Set(pieces.map((p) => p.id));
  const rows = (Array.isArray(s.rows) ? s.rows : []).map(str);
  fillRows({ pieces, rows });
  const chapters = (Array.isArray(s.chapters) ? s.chapters : [])
    .filter((c) => c && typeof c === 'object')
    .map((c) => ({
      ...c,
      id: str(c.id) || makeId(),
      title: str(c.title),
      pieceIds: [...new Set((Array.isArray(c.pieceIds) ? c.pieceIds : []).filter((id) => pieceIds.has(id)))],
      chapterId: c.chapterId ? str(c.chapterId) : null,
    }));
  return { ...s, areas, pieces, rows, chapters };
}

export function isEmptyStory(s) {
  return !s || (!(s.areas || []).length && !(s.chapters || []).length && !(s.rows || []).some(Boolean));
}

function newPiece(areaId, row, text = '') {
  return { id: makeId(), areaId, text, row };
}

// 項目の状態（0.97）。pieces[].status に値を入れる（未設定なら持たない＝前の版のデータのまま）。
// 知らない値（新しい版で増えた状態など）は消さずに残し、画面では「未設定」と同じに扱う
export const STATUSES = [
  { value: 'idea', label: '構想' },
  { value: 'plot', label: 'プロット済' },
  { value: 'draft', label: '下書き' },
  { value: 'revise', label: '推敲中' },
  { value: 'done', label: '完成' },
  { value: 'published', label: '公開' },
  { value: 'withdrawn', label: '取り下げ' },
  { value: 'hold', label: '保留' },
];
export const statusOf = (p) => STATUSES.find((x) => x.value === p?.status) || null;

export function setStatus(p, value) {
  if (!p) return;
  if (value) p.status = value; else delete p.status;
}

// 区切った・移した項目は、元の項目の状態を引き継ぐ
function withStatus(piece, from) {
  if (from?.status) piece.status = from.status;
  return piece;
}

// 行の名前の配列を、いちばん下の出来事の行まで伸ばす
function fillRows(s) {
  const max = s.pieces.reduce((m, p) => Math.max(m, p.row), -1);
  while (s.rows.length < max + 1) s.rows.push('');
}

export const areaPieces = (s, areaId) => s.pieces.filter((p) => p.areaId === areaId);

export function addArea(s, name = '') {
  const area = { id: makeId(), name };
  s.areas.push(area);
  s.pieces.push(newPiece(area.id, 0));
  fillRows(s);
  return area;
}

// 地域を消す。その地域の出来事も消え、章のまとまりからも外れる
export function removeArea(s, areaId) {
  const gone = new Set(areaPieces(s, areaId).map((p) => p.id));
  s.areas = s.areas.filter((a) => a.id !== areaId);
  s.pieces = s.pieces.filter((p) => p.areaId !== areaId);
  for (const c of s.chapters) c.pieceIds = c.pieceIds.filter((id) => !gone.has(id));
}

export function moveArea(s, areaId, delta) {
  const i = s.areas.findIndex((a) => a.id === areaId);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= s.areas.length) return false;
  [s.areas[i], s.areas[j]] = [s.areas[j], s.areas[i]];
  return true;
}

// 出来事を at 文字目で2つに分ける。後ろの半分は次の行に置き、同じ章のまとまりにも続けて入れる
export function splitPiece(s, pieceId, at) {
  const i = s.pieces.findIndex((p) => p.id === pieceId);
  if (i < 0) return null;
  const p = s.pieces[i];
  const before = p.text.slice(0, at).replace(/\n+$/, '');
  const after = p.text.slice(at).replace(/^\n+/, '');
  p.text = before;
  const next = withStatus(newPiece(p.areaId, p.row + 1, after), p);
  s.pieces.splice(i + 1, 0, next);
  for (const c of s.chapters) {
    const k = c.pieceIds.indexOf(p.id);
    if (k >= 0) c.pieceIds.splice(k + 1, 0, next.id);
  }
  fillRows(s);
  return next;
}

// 同じ地域の次の出来事を、この出来事の後ろにつなげる（区切りを消す）
export function mergeWithNext(s, pieceId) {
  const p = s.pieces.find((x) => x.id === pieceId);
  if (!p) return false;
  const list = areaPieces(s, p.areaId);
  const next = list[list.indexOf(p) + 1];
  if (!next) return false;
  p.text = [p.text, next.text].filter(Boolean).join('\n');
  s.pieces.splice(s.pieces.indexOf(next), 1);
  for (const c of s.chapters) {
    const k = c.pieceIds.indexOf(next.id);
    if (k < 0) continue;
    if (c.pieceIds.includes(p.id)) c.pieceIds.splice(k, 1); else c.pieceIds[k] = p.id;
  }
  return true;
}

// 年表：出来事を上下の行へ動かす（いちばん下より下へ動かすと、行が1つ増える）
export function moveRow(s, pieceId, delta) {
  const p = s.pieces.find((x) => x.id === pieceId);
  if (!p || p.row + delta < 0) return false;
  p.row += delta;
  fillRows(s);
  return true;
}

// k 行目を、行の名前と出来事ごと、上（delta=-1）か下（delta=1）の行と入れ替える。戻り値：動いた後の行番号（動かせなければ -1）
export function swapRow(s, k, delta) {
  fillRows(s);
  const j = k + delta;
  if (k < 0 || j < 0 || k >= s.rows.length) return -1;
  while (s.rows.length <= j) s.rows.push('');
  [s.rows[k], s.rows[j]] = [s.rows[j], s.rows[k]];
  for (const p of s.pieces) {
    if (p.row === k) p.row = j;
    else if (p.row === j) p.row = k;
  }
  return j;
}

// k 行目の前に空の行を入れる（k 行目から下の出来事は1つずつ下がる）
export function insertRow(s, k) {
  s.rows.splice(k, 0, '');
  for (const p of s.pieces) if (p.row >= k) p.row += 1;
}

// 出来事のない行を消す（下の出来事は1つずつ上がる）
export function removeRow(s, k) {
  if (s.pieces.some((p) => p.row === k)) return false;
  s.rows.splice(k, 1);
  for (const p of s.pieces) if (p.row > k) p.row -= 1;
  return true;
}

// 年表の表：[{ row, label, cells: { 地域id: [出来事] } }]。同じ地域・同じ行の出来事は、地域の中の順に並べる
export function timeline(s) {
  const n = Math.max(s.rows.length, s.pieces.reduce((m, p) => Math.max(m, p.row + 1), 0));
  const out = [];
  for (let r = 0; r < n; r++) {
    const cells = Object.fromEntries(s.areas.map((a) => [a.id, []]));
    out.push({ row: r, label: s.rows[r] || '', cells });
  }
  for (const p of s.pieces) out[p.row]?.cells[p.areaId]?.push(p);
  return out;
}

export const rowName = (s, r) => (s.rows[r] ? `「${s.rows[r]}」` : `${r + 1}行目`);

// 出来事 → 入っている章のまとまり
export function pieceChapters(s) {
  const m = new Map();
  for (const c of s.chapters) for (const id of c.pieceIds) m.set(id, [...(m.get(id) || []), c]);
  return m;
}

// 年表の順（行→地域の並び→地域の中の順）に並べる。章を作るときの最初の並び
export function inTimelineOrder(s, ids) {
  const want = new Set(ids);
  const areaPos = new Map(s.areas.map((a, i) => [a.id, i]));
  return s.pieces
    .map((p, i) => ({ p, i }))
    .filter(({ p }) => want.has(p.id))
    .sort((a, b) => a.p.row - b.p.row || areaPos.get(a.p.areaId) - areaPos.get(b.p.areaId) || a.i - b.i)
    .map(({ p }) => p.id);
}

export function addChapterGroup(s, title, pieceIds) {
  const c = { id: makeId(), title, pieceIds: inTimelineOrder(s, pieceIds), chapterId: null };
  s.chapters.push(c);
  return c;
}

// 全体プロットの章へ写す文章：出来事ごとに【地域・行】の見出しを付けて、空行で区切る
export function chapterPlotText(s, c) {
  const byId = new Map(s.pieces.map((p) => [p.id, p]));
  const areaName = new Map(s.areas.map((a) => [a.id, a.name || '（名前なし）']));
  return c.pieceIds.map((id) => byId.get(id)).filter(Boolean).map((p) => {
    const when = s.rows[p.row] ? `・${s.rows[p.row]}` : '';
    return `【${areaName.get(p.areaId)}${when}】\n${p.text.trim()}`;
  }).join('\n\n');
}

// ---------- 項目（出来事）の挿入・削除・移動（0.97 追加） ----------

// 項目を、その列（場面・人物・地域等）の中で行の順になる位置へ置き直す。before を渡すとその項目の前に置く
export function placePiece(s, pieceId, areaId, row, beforeId = null) {
  const p = s.pieces.find((x) => x.id === pieceId);
  if (!p || !s.areas.some((a) => a.id === areaId)) return false;
  const fromArea = p.areaId;
  s.pieces.splice(s.pieces.indexOf(p), 1);
  p.areaId = areaId;
  p.row = rowOf(row);
  let at = beforeId ? s.pieces.findIndex((x) => x.id === beforeId) : -1;
  if (at < 0) {
    const same = s.pieces.map((x, i) => ({ x, i })).filter(({ x }) => x.areaId === areaId);
    const later = same.find(({ x }) => x.row > p.row);
    at = later ? later.i : same.length ? same[same.length - 1].i + 1 : s.pieces.length;
  }
  s.pieces.splice(at, 0, p);
  keepOnePiece(s, fromArea);
  fillRows(s);
  return true;
}

// どの列にも、書き始められるよう項目を1つは残す
function keepOnePiece(s, areaId) {
  if (s.areas.some((a) => a.id === areaId) && !s.pieces.some((p) => p.areaId === areaId)) s.pieces.push(newPiece(areaId, 0));
}

// 空の項目を入れる。after を渡すとそのすぐ後ろ（同じ列）、渡さなければ行の順の位置
export function insertPiece(s, areaId, row, afterId = null) {
  const p = newPiece(areaId, rowOf(row));
  const i = afterId ? s.pieces.findIndex((x) => x.id === afterId) : -1;
  if (i >= 0) s.pieces.splice(i + 1, 0, p);
  else { s.pieces.push(p); placePiece(s, p.id, areaId, p.row); }
  fillRows(s);
  return p;
}

// 項目のすぐ前に、同じ列・同じ行で空の項目を入れる
export function insertPieceBefore(s, beforeId) {
  const b = s.pieces.find((x) => x.id === beforeId);
  if (!b) return null;
  const p = newPiece(b.areaId, b.row);
  s.pieces.splice(s.pieces.indexOf(b), 0, p);
  return p;
}

// 項目を消す（章のまとまりからも外す）
export function removePiece(s, pieceId) {
  const p = s.pieces.find((x) => x.id === pieceId);
  if (!p) return false;
  s.pieces.splice(s.pieces.indexOf(p), 1);
  for (const c of s.chapters) c.pieceIds = c.pieceIds.filter((id) => id !== pieceId);
  keepOnePiece(s, p.areaId);
  return true;
}

// 年表のいちばん上の行・いちばん下の行（出来事のある最後の行）へ
export function moveRowTo(s, pieceId, where) {
  const p = s.pieces.find((x) => x.id === pieceId);
  if (!p) return false;
  const last = Math.max(0, s.rows.length - 1, ...s.pieces.map((x) => x.row));
  const row = where === 'top' ? 0 : last;
  if (p.row === row) return false;
  return placePiece(s, pieceId, p.areaId, row);
}

// 項目の文字の start〜end を切り取り、別の列（または同じ列）の row 行目へ新しい項目として移す。
// 全部を選んでいたときは、項目ごと移す（章のまとまりもそのまま）。戻り値：移した先の項目
export function moveTextTo(s, pieceId, start, end, toAreaId, row) {
  const p = s.pieces.find((x) => x.id === pieceId);
  if (!p || start >= end || !s.areas.some((a) => a.id === toAreaId)) return null;
  const cut = p.text.slice(start, end);
  const rest = (p.text.slice(0, start).replace(/\n+$/, '') + '\n' + p.text.slice(end).replace(/^\n+/, '')).replace(/^\n|\n$/g, '');
  if (!rest.trim()) {
    p.text = cut.replace(/^\n+|\n+$/g, '');
    placePiece(s, p.id, toAreaId, row);
    return p;
  }
  p.text = rest;
  const moved = withStatus(newPiece(toAreaId, rowOf(row), cut.replace(/^\n+|\n+$/g, '')), p);
  s.pieces.push(moved);
  placePiece(s, moved.id, toAreaId, moved.row);
  return moved;
}

// 章のまとまりの中で、いちばん前・いちばん後ろへ
export function moveInChapter(c, pieceId, where) {
  const k = c.pieceIds.indexOf(pieceId);
  if (k < 0) return false;
  c.pieceIds.splice(k, 1);
  if (where === 'top') c.pieceIds.unshift(pieceId); else c.pieceIds.push(pieceId);
  return true;
}

// 選んだ文字だけを別の列へ移し、元の項目を「上・中・下」に分ける（0.97）。
//   上：選んだところより前（元の行に残る）／中：選んだ文字（新しい行の、移す先の列へ）／下：後ろ（さらに新しい行の、元の列へ）
//   2つに分けるときは「上・下」：先頭から選んだら上（選んだ文字）が新しい行・下が元の行、文末まで選んだら上が元の行・下（選んだ文字）が新しい行。
//   全部を選んだときは分けずに、同じ行のまま移す先の列へ。戻り値：移した（中の）項目
export function splitOutTo(s, pieceId, start, end, toAreaId) {
  const p = s.pieces.find((x) => x.id === pieceId);
  if (!p || start >= end || !s.areas.some((a) => a.id === toAreaId)) return null;
  const up = p.text.slice(0, start).replace(/\n+$/, '');
  const mid = p.text.slice(start, end).replace(/^\n+|\n+$/g, '');
  const down = p.text.slice(end).replace(/^\n+/, '');
  const hasUp = !!up.trim();
  const hasDown = !!down.trim();
  const r = p.row;
  if (!hasUp && !hasDown) {
    p.text = mid;
    placePiece(s, p.id, toAreaId, r);
    return p;
  }
  const addToChapters = (piece, beforeSelf) => {
    for (const c of s.chapters) {
      const k = c.pieceIds.indexOf(p.id);
      if (k >= 0) c.pieceIds.splice(beforeSelf ? k : k + 1, 0, piece.id);
    }
  };
  let m;
  if (!hasUp) {
    // 先頭から：中を新しい行（元の行の上）へ、元の項目は下として残る
    insertRow(s, r);
    p.text = down;
    m = withStatus(newPiece(toAreaId, r, mid), p);
    addToChapters(m, true);
  } else {
    insertRow(s, r + 1);
    if (hasDown) insertRow(s, r + 1);
    p.text = up;
    m = withStatus(newPiece(toAreaId, r + 1, mid), p);
    if (hasDown) {
      const d = withStatus(newPiece(p.areaId, r + 2, down), p);
      s.pieces.splice(s.pieces.indexOf(p) + 1, 0, d);
      addToChapters(d, false);
    }
    addToChapters(m, false);
  }
  s.pieces.push(m);
  placePiece(s, m.id, toAreaId, m.row);
  fillRows(s);
  return m;
}

// ---------- 話の連番（第〇話） ----------
// 行の先頭にある「第3話」だけを見出しとして扱う。「第3話で〜」のように文章が続くものは、文中の記述なので番号を変えない
//   見出し：第3話／第3話　題名／第3話「題名」／■第3話：題名／【第3話】題名
const KAN = '〇一二三四五六七八九';
const NO = '[0-9]+|[０-９]+|[〇零一二三四五六七八九十百千]+';
const EP_HEAD = new RegExp(
  `^([ \\t　]*[■□◆◇●○◎★☆▼▽▲△・＃#＊*]*[ \\t　]*(?:([【〔〈《])|[「『（(])?[ \\t　]*第)(${NO})(?=話(?:([】〕〉》])|[」』）)]?(?:$|[ \\t　「『【〔〈《（(：:｜|―—─–－-])))`);
// 番号を入れる印（行の先頭の「第＊＊話」。＊は半角でも、いくつでもよい）
const EP_MARK = /(?:^|\n)[ \t　]*[■□◆◇●○◎★☆▼▽▲△・＃#]*[ \t　]*[【〔〈《「『（(]?第([＊*]+)話$/;

function readNo(t) {
  if (/^[0-9０-９]+$/.test(t)) return Number(t.normalize('NFKC'));
  if (!/[十百千]/.test(t)) return Number([...t].map((c) => (c === '零' ? 0 : KAN.indexOf(c))).join(''));
  let sum = 0;
  let d = 0;
  for (const c of t) {
    const unit = { 十: 10, 百: 100, 千: 1000 }[c];
    if (unit) { sum += (d || 1) * unit; d = 0; } else d = c === '零' ? 0 : KAN.indexOf(c);
  }
  return sum + d;
}

// like（近くの番号）と同じ書き方（半角・全角・漢数字、01 のような桁そろえ）で n を書く
function writeNo(n, like = '1') {
  const width = /^[0０]/.test(like) ? like.length : 0;
  if (/^[0-9]/.test(like)) return String(n).padStart(width, '0');
  if (/^[０-９]/.test(like)) return String(n).padStart(width, '0').replace(/\d/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
  if ((like.length > 1 && !/[十百千]/.test(like)) || n > 9999) return [...String(n)].map((c) => KAN[c]).join(''); // 一二・二〇
  let out = '';
  for (const [unit, c] of [[1000, '千'], [100, '百'], [10, '十'], [1, '']]) {
    const d = Math.floor(n / unit) % 10;
    if (d) out += (d === 1 && c ? '' : KAN[d]) + c;
  }
  return out || '〇';
}

// 文章の中の話の見出し：[{ at: 番号の位置, raw: 書かれている番号, no }]
export function episodeHeads(text) {
  const out = [];
  let pos = 0;
  for (const line of text.split('\n')) {
    const m = EP_HEAD.exec(line);
    // 【第3話】のような囲みは、始まりの括弧があるときだけ、すぐ後ろに題名が続いてよい
    if (m && (!m[4] || m[2] || /^話.(?:$|[ \t　])/.test(line.slice(m[0].length)))) out.push({ at: pos + m[1].length, raw: m[3], no: readNo(m[3]) });
    pos += line.length + 1;
  }
  return out;
}

// カーソルのすぐ前に「第＊＊話」があれば、＊＊の範囲 [start, end]
export function episodeMark(text, caret) {
  const m = EP_MARK.exec(text.slice(0, caret));
  return m ? [caret - 1 - m[1].length, caret - 1] : null;
}

// 見出しの番号を by だけずらした文章（後ろから直すので、前の位置はずれない）
function moveHeads(texts, heads, by) {
  const out = [...texts];
  for (const h of [...heads].reverse()) out[h.k] = out[h.k].slice(0, h.at) + writeNo(h.no + by, h.raw) + out[h.k].slice(h.at + h.raw.length);
  return out;
}

// 入力された開始番号（半角・全角・漢数字。「第10話」でもよい）。読めなければ null
export function parseEpisodeNo(text) {
  const m = new RegExp(`^第?(${NO})話?$`).exec(text.trim());
  const n = m ? readNo(m[1]) : NaN;
  return n >= 0 && n <= 99999 ? n : null;
}

// texts の i 番目の、at の位置にある見出しの番号を no に変え、それより後ろの見出しも同じだけずらす
export function setEpisodeNo(texts, i, at, no) {
  const heads = texts.flatMap((text, k) => episodeHeads(text).map((h) => ({ ...h, k })));
  const here = heads.findIndex((h) => h.k === i && h.at === at);
  const from = heads[here];
  const by = no - from.no;
  const rest = by ? heads.slice(here + 1).filter((h) => h.no >= from.no) : [];
  return { texts: moveHeads(texts, by ? [from, ...rest] : [], by), no, caret: at + writeNo(no, from.raw).length + 1, shifted: rest.length };
}

/**
 * texts（同じ列の項目の文章。並びの順）の i 番目の start〜end を話の番号に置き換え、後ろの見出しを1つずつ繰り上げる。
 * 番号はすぐ前の見出しの次。前になければ、すぐ後ろの見出しの番号（それもなければ1）。
 * 同じ番号が後ろになければ（欠番に入れたときは）、後ろは変えない。
 * lead・tail：番号の前後に足す文字（「第」「話」や改行）
 * startNo：番号を指定するとき。後ろの見出しは、その次の番号から続くようにずらす
 * 戻り値：{ texts, no, caret（入れた後のカーソル）, shifted（繰り上げた見出しの数） }
 */
export function insertEpisodeNo(texts, i, start, end, lead = '', tail = '', startNo = null) {
  const before = [];
  const after = [];
  texts.forEach((text, k) => {
    for (const h of episodeHeads(text)) (k < i || (k === i && h.at < start) ? before : after).push({ ...h, k });
  });
  const prev = before.at(-1);
  const next = after[0];
  const no = startNo ?? (prev ? prev.no + 1 : next ? next.no : 1);
  const num = writeNo(no, (prev || next)?.raw);
  let shift = [];
  let by = 1;
  if (startNo !== null) {
    by = next ? no + 1 - next.no : 0;
    if (by) shift = after.filter((h) => h.no >= next.no);
  } else if (after.some((h) => h.no === no)) shift = after.filter((h) => h.no >= no);
  const out = moveHeads(texts, shift, by);
  out[i] = out[i].slice(0, start) + lead + num + tail + out[i].slice(end);
  return { texts: out, no, caret: start + lead.length + num.length + tail.length, shifted: shift.length };
}
