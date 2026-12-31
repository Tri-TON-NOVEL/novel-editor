import { db, prefs, versions, meta, saveEnvironment, restoreEnvironmentIfLost } from './db.js';
import {
  newProject, newEpisode, normalize, fromSingle, serialize, parse, fileName, countChars,
  draftOf, DRAFT_FIELDS, SITE_KEYS, LEGACY_SITES, newMemo, DEFAULT_MEMO_TITLE,
} from './format.js';
import { siteOrder, siteSupports } from './sites/index.js';
import kakuyomuSite from './sites/kakuyomu.js';
import * as format from './format.js';
import { categorizedTable, chapterList, keepScroll, CHARACTER_COLUMNS, WORLD_COLUMNS } from './tables.js';
import {
  requestPersistence,
  makeEpisodeFile, isEpisodeFile, parseEpisodeFile,
  packFileName, describePack, packSummary, materialsSignature, episodeSignature, environmentSignature,
  emptyCumulative, normalizeCumulative, addToCumulative, withCumulative, pruneCumulative, cumulativeCoveredFrom,
  // 前の版の .json バックアップ（全体・バックアップパック）を読むためのもの
  fileFormat, isBackup, isPack, parseBackup, restoreBackup, mergeSharedPrefs, environmentSummary, applyEnvironment, backupFileName,
  parseAnyBackup, parseBackupHead, packFromHead, restorePack, PACK_FORMAT,
  watchSettings, liveSettings,
} from './backup.js';
import {
  makeArchive, openArchive, restoreArchive, archiveSourceFromBlob, savePreRestoreArchive, isArchiveSource,
  readArchiveBlock, bufferedSource, mergeArchivePhrases, mergeArchiveSettings,
  archiveEnvironmentSummary, ARCHIVE_EXT, ARCHIVE_MIME,
} from './archive.js';
import * as sync from './sync.js';
import { initImport } from './importui.js';
import { initForeshadow } from './foreshadowui.js';
import { initStory } from './storyui.js';
import { isEmptyStory } from './story.js';
import { initCrossSearch } from './crosssearchui.js';
import { initPhrases } from './phrasesui.js';
import { phraseBook, phraseBookEmpty } from './phrases.js';
import { stampEpisodeNo } from './foreshadow.js';
import { decodeText } from './importer.js';
import { ask, askText, choose, inform } from './dialogs.js';
import {
  SITES, RUBY_LIMIT, SYMBOLS, ruby, dots, autoIndent, rubyCaretOffset, convert, convertText, countImages,
  miteminToTag, hasMiteminUrl, xLength, fillTemplate, DEFAULT_TEMPLATES, findImages,
  ownTemplateRefs, templateRefs, fillTemplateRefs, TEMPLATE_REF_LABEL,
  countAlphaNotation, countAlphaImages,
} from './notation.js';
import { localFile, WORK_TYPES, TEXT_TYPES, BACKUP_TYPES } from './localfile.js';
import { imageSlots, contextOf, suggestPairs, pairScore, applyImageMap, PAIR_WEAK } from './imagematch.js';
import { attachImageHighlight } from './bodyhighlight.js';
import { providers, activeProvider } from './providers/index.js';

const $ = (id) => document.getElementById(id);
const AUTOSAVE_MS = 2000;       // 入力が止まってから端末へ保存するまで
const AUTOSAVE_MAX_MS = 30_000; // 打ち続けていても、これより長くは待たない
const SAVE_RETRY_MS = 15_000;  // 0.80：端末への保存に失敗したとき、もう一度試すまで
// 更新したら上げる（設定の「表示」タブに出るので、どの版が動いているか確認できる）
const APP_VERSION = '2026.11.19-0.97';

const el = {
  novelTitle: $('novel-title'),
  site: $('site'),
  synopsis: $('synopsis'),
  projectMemo: $('project-memo'),
  epTitle: $('ep-title'),
  foreword: $('foreword'),
  body: $('body'),
  afterword: $('afterword'),
  plot: $('plot'),
  freeMemo: $('free-memo'),
  narouUrl: $('narou-url'),
  alphaUrl: $('alpha-url'),
  xText: $('x-text'),
  nrTitle: $('narou-report-title'),
  nrBody: $('narou-report-body'),
};

let project = null;     // 編集中の作品
let epIndex = 0;        // 編集中のエピソード
let view = 'episode';   // VIEWS のいずれか
// 活動報告はエピソードの画面の中（「活動報告」タブ）。6.0 より前は独立した画面だった
const VIEWS = ['episode', 'synopsis', 'outline', 'story', 'world', 'characters', 'project-memo', 'foreshadows', 'search'];
let fsUI = null;        // 伏線の画面（initForeshadow）
let csUI = null;        // 串刺し検索の画面（initCrossSearch。0.74）
let stUI = null;        // ストーリー構成の画面（initStory。0.97）
let bodyHL = null;      // 本文の画像の書き方に色を付ける（attachImageHighlight）
let fileHandle = null;  // 開いている／保存したローカルファイル（Chrome・Edge のみ）
let saveTimer = null;
let dirty = false;
let lastSavedAt = null;
let saveError = null;   // 端末への保存に失敗したときのメッセージ
let manualServerSaving = false;
let editSite = 'narou'; // 編集中の原稿（なろう用／アルファ用）。作品を開くとメイン投稿サイトになる

// 同じ作品を別のタブ・ウインドウで同時に編集していないかを見張る（後から保存した方で上書きされるため）
const TAB_ID = Math.random().toString(36).slice(2);
const tabChannel = 'BroadcastChannel' in window ? new BroadcastChannel('novel-editor') : null;
let otherTabEditing = false;

const episode = () => project.episodes[epIndex];
// 編集中のエピソードの、編集中サイトの原稿
const cur = () => episode().drafts[editSite];
// この作品で使う投稿サイト（メインが先頭。残りはなろう・カクヨム・アルファの順）
const siteList = () => siteOrder(project);
// 「コピー…」の初期値：メイン → 表示中のサイト（メインを表示中なら、次のサイト）
function copyPair() {
  const list = siteList();
  const from = project.site;
  const to = editSite !== from && list.includes(editSite) ? editSite : list.find((s) => s !== from);
  return { from, to };
}
// 「ほかのサイトの稿は変わりません」（1サイトだけの作品では空）
function otherSitesText(site) {
  const others = siteList().filter((s) => s !== site);
  return others.length ? `${others.map((s) => `${SITES[s].short}用`).join('・')}の稿は変わりません。` : '';
}
const episodeName = (ep) => format.episodeName(ep, project.site);
// メイン側の原稿（一覧・並べ替え・文字数の基準）
const mainDraft = (ep) => draftOf(ep, project.site);

// ---------- 共通 ----------

function fmtTime(iso) {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

let toastTimer = null;
function toast(msg, isError = false) {
  let t = $('toast');
  // 万一お知らせの欄がなくなっていても作り直す（お知らせを出せないせいで、処理全体がエラーにならないように）
  if (!t) {
    t = Object.assign(document.createElement('div'), { id: 'toast', className: 'toast' });
    t.setAttribute('role', 'status');
    t.setAttribute('aria-live', 'polite');
  }
  // 設定画面などの「最前面の画面（showModal）」が開いていると、その後ろに隠れて見えないので、いちばん上の画面の中に置く
  const host = [...document.querySelectorAll('dialog[open]')].filter((d) => d.matches(':modal')).pop() || document.body;
  if (t.parentNode !== host) host.append(t);
  t.textContent = msg;
  t.classList.toggle('error', isError);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), isError ? 5000 : 2500);
}

// 画面を閉じたとき、その中に置いていたお知らせは元に戻す（閉じた画面と一緒に消えないように）
document.addEventListener('close', (e) => {
  const t = $('toast');
  if (t && e.target instanceof HTMLDialogElement && e.target.contains(t)) document.body.append(t);
}, true);

function fail(e) {
  console.error(e);
  toast(e.message || String(e), true);
}

// ファイルやバックアップを実際に読み込んでいる間は、開始したことが分かる表示を最前面に出す。
// 入れ子の処理（クラウドから取得 → 復元など）でも、最後の処理が終わるまで閉じない。
let busyDepth = 0;
const BUSY_MIN_MS = 700;
// 処理中は画面が暗くならないようにする（iPhone で、大きいバックアップの保存中に画面が消えて通信が止まらないように）。使えない環境では何もしない
let busyWakeLock = null;
function keepScreenOn(on) {
  if (on && !busyWakeLock && navigator.wakeLock?.request) {
    busyWakeLock = navigator.wakeLock.request('screen').catch(() => null);
  } else if (!on && busyWakeLock) {
    const lock = busyWakeLock;
    busyWakeLock = null;
    lock.then((l) => l?.release()).catch(() => {});
  }
}
async function withBusy(message, work) {
  const dialog = $('busy-dialog');
  busyDepth++;
  $('busy-message').textContent = message || '読み込み中…';
  if (!dialog.open) dialog.showModal();
  keepScreenOn(true);
  // 表示が描かれてから始める。アプリが裏に回っていると描画が止まるので、少し待っても描かれなければそのまま始める
  await new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(resolve)); setTimeout(resolve, 150); });
  const started = Date.now();
  try {
    return await work();
  } finally {
    // すぐ終わる処理でも、表示が一瞬で消えて「動いたのか分からない」とならないよう、少しのあいだは出しておく
    if (busyDepth === 1) await new Promise((resolve) => setTimeout(resolve, Math.max(0, BUSY_MIN_MS - (Date.now() - started))));
    busyDepth = Math.max(0, busyDepth - 1);
    if (!busyDepth && dialog.open) dialog.close();
    if (!busyDepth) keepScreenOn(false);
  }
}

// 処理中の文言だけを変える（例：通信の結果が分からず、保存先を確かめ直しているとき）
function setBusyMessage(message) {
  if ($('busy-dialog').open) $('busy-message').textContent = message;
}

// ---------- 保存・読み込みの共通の流れ ----------
// アプリ全体で同じ動きにする：
//   1. 押したボタンだけを「処理中」の色にし、その画面のほかのボタンは押せなくする（二重に実行しない）
//   2. 処理中の文言を最前面に出す（処理が終わるまで出し続ける）
//   3. 成功：その画面を閉じ、完了の文言を出す（しばらくして消える）
//   4. 失敗：画面は閉じず、画面の中にエラーとやり直し方を出す
// work() が false を返したら「やめた」（キャンセル）として、何も知らせない。
const TASK_TEXT = {
  load: ['読み込み中…', '読み込みが完了しました'],
  save: ['保存中…', '保存が完了しました'],
  backup: ['バックアップ作成中…', 'バックアップを作成しました'],
  restore: ['復元中…', '復元が完了しました'],
};

function setTaskError(dialog, text) {
  if (!dialog) return;
  let el = dialog.querySelector('.task-error');
  if (!el && text) {
    el = Object.assign(document.createElement('p'), { className: 'task-error' });
    el.setAttribute('role', 'alert');
    const foot = dialog.querySelector('.dialog-foot');
    if (foot) foot.before(el); else dialog.querySelector('form, .dialog')?.append(el);
  }
  if (el) { el.textContent = text; el.hidden = !text; }
}

async function runTask(kind, work, { button = null, dialog = button?.closest('dialog') || null, busy, done, closeOnSuccess = true } = {}) {
  if (button?.classList.contains('task-running')) return null;
  const [busyText, doneText] = TASK_TEXT[kind] || TASK_TEXT.load;
  const controls = dialog ? [...dialog.querySelectorAll('button, input, select, textarea')] : (button ? [button] : []);
  const wasDisabled = controls.map((c) => c.disabled);
  controls.forEach((c) => { c.disabled = true; });
  button?.classList.add('task-running');
  setTaskError(dialog, '');
  try {
    // busy:false … 保存先を選ぶ画面などを先に出す処理。処理中の表示は work の中で必要なときだけ出す
    const result = busy === false ? await work() : await withBusy(busy || busyText, work);
    if (result === false) return false;
    if (dialog && closeOnSuccess && dialog.open) dialog.close();
    const text = typeof done === 'function' ? done(result) : (done || doneText);
    if (text) toast(text);
    return result;
  } catch (e) {
    console.error(e);
    const msg = e?.message || String(e);
    if (dialog?.open) setTaskError(dialog, `⚠ ${msg}\n内容を確かめて、もう一度ボタンを押すとやり直せます。`);
    toast(msg, true);
    return null;
  } finally {
    controls.forEach((c, i) => { c.disabled = wasDisabled[i]; });
    button?.classList.remove('task-running');
  }
}

function returnToEditor() {
  for (const id of ['backup-inspect-dialog', 'backup-manage-dialog', 'sync-restore-dialog', 'restore-dialog', 'settings-dialog']) {
    const dialog = $(id);
    if (dialog?.open) dialog.close();
  }
  if (project) {
    if (reportMode) setReportMode(false);
    setView('episode');
  }
}

function li(className, text) {
  return Object.assign(document.createElement('li'), { className, textContent: text });
}

function button(text, onClick, className = '') {
  const b = Object.assign(document.createElement('button'), { type: 'button', textContent: text, className });
  // その場で呼ぶ（Safari は、ファイル選択・共有メニューを押した直後でないと出せない）
  b.addEventListener('click', () => { try { Promise.resolve(onClick()).catch(fail); } catch (e) { fail(e); } });
  return b;
}

function listItem(title, meta, buttons, current = false) {
  const item = li(current ? 'current' : '', '');
  const main = document.createElement('div');
  main.className = 'item-main';
  main.innerHTML = '<div class="item-title"></div><div class="item-meta"></div>';
  main.firstChild.textContent = title;
  main.lastChild.textContent = meta;
  item.append(main, ...buttons);
  return item;
}

function isEmptyProject(p) {
  const r = p.reports || {};
  const e = p.episodes[0];
  const er = e.report || {};
  return !p.title && !p.synopsis && !p.projectMemo && !(p.memos || []).some((m) => m.body) && !(p.foreshadows || []).length && !r.x && !r.narouTitle && !r.narouBody
    && !p.chapters.some((c) => c.plot) && !p.outlineRest && isEmptyStory(p.story) && !p.world.items.length && !p.characters.items.length
    && p.episodes.length === 1 && !e.plot && !e.freeMemo && !er.x && !er.narouTitle && !er.narouBody
    && SITE_KEYS.every((s) => DRAFT_FIELDS.every((f) => !draftOf(e, s)[f]));
}

function totalChars(p) {
  return p.episodes.reduce((n, e) => n + countChars(draftOf(e, p.site).body).all, 0);
}

function updateStatus() {
  const parts = [];
  const localSaving = !!dirty;
  const serverSaving = manualServerSaving || sync.isRunning?.();
  if (!db.persistent) parts.push('⚠ この環境では端末に保存できません');
  else if (saveError) parts.push('⚠ 保存に失敗しました');
  else if (otherTabEditing) parts.push('⚠ 別のタブでも編集中');
  else if (serverSaving) parts.push('サーバへ保存中…');
  else if (localSaving) parts.push('端末に保存中…');
  else if (lastSavedAt) parts.push('端末に保存済み ' + fmtTime(lastSavedAt));
  parts.push('メイン: ' + SITES[project.site].short);
  const s = syncStatusShort();
  if (s) parts.push(s);
  $('status').textContent = parts.join(' ・ ');
  $('status').classList.toggle('saving', serverSaving || localSaving);
  $('status').classList.toggle('warn', parts.some((p) => p.startsWith('⚠')));
  renderSaveButton();
}

// 「編集エピソード保存」：まだサーバへのバックアップに入っていない変更があれば印を付ける
function renderSaveButton() {
  const b = $('sync-save-btn');
  // 0.97：印は、端末ごとの最新の記録にまだ入れていない変更（ボタンで上書きするのはそちら）
  const unsaved = sync.isLiveDirty();
  const saving = manualServerSaving || sync.isRunning?.();
  // 文字は .label に入れる（アイコン表示のときは隠して、アイコンと●だけにする。0.97）
  const label = Object.assign(document.createElement('span'), { className: 'label', textContent: saving ? '保存中…' : '編集エピソード保存' });
  b.replaceChildren(label, ...(unsaved && !saving ? [Object.assign(document.createElement('span'), { className: 'dot', textContent: '●' })] : []));
  b.setAttribute('aria-label', saving ? '保存中' : '編集エピソード保存');
  b.disabled = !!saving;
  b.classList.toggle('saving', !!saving);
  b.classList.toggle('unsaved', unsaved);
  const last = prefs.get('sync.liveSavedAt', null) || prefs.get('lastAutoBackupAt', null);
  b.title = (unsaved ? 'まだ保存していない変更があります。' : '')
    + `この端末の最新の記録をサーバに上書き保存（Ctrl+S／⌘S）${last ? `　最後の保存 ${fmtTime(last)}` : ''}`;
}

function setCount(id, text) {
  const { all, noSpace } = countChars(text);
  $('count-' + id).textContent = noSpace === all ? `${all.toLocaleString()}字` : `${all.toLocaleString()}字（空白・改行除く ${noSpace.toLocaleString()}字）`;
}

function setXCount() {
  const n = xLength(el.xText.value);
  const c = $('count-x');
  c.textContent = `${n}/280（全角換算 ${Math.ceil(n / 2)}/140字）`;
  c.classList.toggle('over', n > 280);
}

// 小説タイトルの欄の高さを、折り返した中身に合わせる（0.97）
function fitNovelTitle() {
  const t = el.novelTitle;
  if (!t.offsetParent) return; // 隠れているとき（スマートフォンの目次を閉じているとき）は、見えたときに合わせる
  keepScroll(t, () => {
    t.style.height = 'auto';
    t.style.height = `${t.scrollHeight + t.offsetHeight - t.clientHeight}px`;
  });
}

function updateCounts() {
  setCount('novel-title', el.novelTitle.value);
  fitNovelTitle();
  setCount('synopsis', el.synopsis.value);
  setCount('project-memo', el.projectMemo.value);
  setCount('ep-title', el.epTitle.value);
  setCount('foreword', el.foreword.value);
  setCount('body', el.body.value);
  $('image-count').textContent = String(findImages(el.body.value).length);
  bodyHL?.update(); // 画像の書き方に色を付ける
  setCount('afterword', el.afterword.value);
  setCount('plot', el.plot.value);
  setCount('free-memo', el.freeMemo.value);
  setCount('narou-report-title', el.nrTitle.value);
  setCount('narou-report-body', el.nrBody.value);
  setXCount();
  renderFoldInfo();
}

// ---------- 本文・プロット・フリーメモの折りたたみ（端末ごと：prefs 'fold.body' など） ----------
// 折りたたんでも中身は消えず、自動保存も続く。見出しに文字数（空なら「（空）」）を出す
const FOLDS = { body: () => el.body, plot: () => el.plot, memo: () => el.freeMemo };
// プロット・フリーメモはタブで切り替えるので、折りたたまない（前の版で折りたたんでいても開いて出す）
const isFolded = (key) => key === 'body' && prefs.get('fold.' + key, false) === true;

function setFolded(key, on) {
  prefs.set('fold.' + key, !!on);
  applyFolds();
}

function applyFolds() {
  for (const key of Object.keys(FOLDS)) {
    const box = document.querySelector(`.field[data-field="${key}"]`);
    const folded = isFolded(key);
    box?.classList.toggle('folded', folded);
    const b = document.querySelector(`[data-fold="${key}"]`);
    if (b) { b.textContent = folded ? '▸' : '▾'; b.setAttribute('aria-expanded', String(!folded)); }
  }
  renderFoldInfo();
  scheduleFitFields();
}

function renderFoldInfo() {
  for (const [key, input] of Object.entries(FOLDS)) {
    const info = $('fold-info-' + key);
    if (!info) continue;
    const n = countChars(input().value).all;
    info.textContent = isFolded(key) ? (n ? `（折りたたみ中・${n.toLocaleString()}字）` : '（折りたたみ中・空）') : '';
  }
}

// ---------- 全て選択（その欄の文字をすべて選ぶ） ----------
function selectAllIn(id) {
  const t = revealField(id);
  if (!t) return;
  t.focus();
  t.select();
  t.setSelectionRange(0, t.value.length);
}

// 欄が折りたたみ・閉じたタブの中にあれば開いて、その欄を返す
function revealField(id) {
  const t = $(id);
  if (!t) return null;
  if (id === 'foreword') $('foreword-box').open = true;
  if (id === 'afterword') $('afterword-box').open = true;
  const fold = { body: 'body', plot: 'plot', 'free-memo': 'memo' }[id];
  if (fold && isFolded(fold)) setFolded(fold, false);
  const pane = t.closest('[data-pane]');
  if (pane) selectTab(pane.dataset.pane);
  // プロット・フリーメモは、横のタブ（プロット／フリーメモ／伏線）でその欄を出す
  const side = { plot: 'plot', 'free-memo': 'memo' }[id];
  if (side && document.querySelector('.pane-side')?.dataset.sideTab !== side) {
    prefs.set('sideTab', side);
    applySideTab(side);
  }
  return t;
}

// ---------- 貼り付け（0.73。クリップボードの文字を、その欄のカーソル位置へ。選んでいる文字があれば置き換え） ----------
async function pasteInto(id) {
  const t = revealField(id);
  if (!t) return;
  let text;
  try {
    if (!navigator.clipboard?.readText) throw new Error('unsupported');
    text = await navigator.clipboard.readText();
  } catch {
    t.focus();
    toast('クリップボードを読めませんでした。欄を長押し（パソコンは Ctrl+V）で貼り付けてください', true);
    return;
  }
  if (!text) { t.focus(); toast('クリップボードに文字がありません', true); return; }
  // 欄が見えていない（表示の設定で隠しているなど）ときは、ほかの欄へ入らないよう貼り付けない
  t.focus({ preventScroll: true });
  if (document.activeElement !== t) { toast('この欄が表示されていないため、貼り付けできませんでした', true); return; }
  if (t.tagName === 'INPUT') text = text.replace(/\r\n|\r|\n/g, ' '); // 1行の欄は改行を空白に
  else text = text.replace(/\r\n?/g, '\n');
  if (narouPasteNeedsConversion(t, text)) pasteConvertedForNarou(t, text);
  else replaceSelection(t, text);
}

// ---------- 自動保存 ----------

async function flush() {
  if (!dirty || !project) return;
  clearTimeout(saveTimer);
  unsavedSince = 0;
  dirty = false;
  try {
    await db.put(project);
    lastSavedAt = project.updatedAt;
    saveError = null;
    tabChannel?.postMessage({ type: 'saved', id: project.id, updatedAt: project.updatedAt, tab: TAB_ID });
  } catch (e) {
    dirty = true;
    saveError = e.message || String(e);
    toast('端末への保存に失敗しました：' + saveError, true);
    console.error(e);
    // 0.80：次の入力を待たずに、しばらくしてからもう一度保存する（入力があれば、そちらの予定で保存する）
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, SAVE_RETRY_MS);
  }
  updateStatus();
}

// 端末への保存は、入力が止まって AUTOSAVE_MS たってから（打ち続けている間は待つ）。
// ただし、まだ保存していない変更が AUTOSAVE_MAX_MS を超えたら、入力中でも保存する
let unsavedSince = 0;
function scheduleFlush() {
  if (!unsavedSince) unsavedSince = Date.now();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, Math.max(0, Math.min(AUTOSAVE_MS, unsavedSince + AUTOSAVE_MAX_MS - Date.now())));
}

function changed() {
  project.updatedAt = new Date().toISOString();
  dirty = true;
  autoDirty = true;
  sync.markDirty();
  updateStatus();
  scheduleFlush();
}

// エピソードの中身を変えたときは、そのエピソードの更新日時も進める
function touchEpisode(ep = episode()) {
  ep.updatedAt = new Date().toISOString();
}

let listTimer = null;
// タイトル・前書き・本文・後書きは編集中サイトの原稿へ、プロット・フリーメモはエピソード共通へ
function editEpisode(field, value) {
  const wasEmpty = !cur().body && !cur().title;
  if (DRAFT_FIELDS.includes(field)) {
    cur()[field] = value;
    // サイトごとの稿の「最後に書いた時刻」
    episode().siteUpdatedAt = { ...(episode().siteUpdatedAt || {}), [editSite]: new Date().toISOString() };
  } else {
    episode()[field] = value;
  }
  touchEpisode();
  refreshCurrentVersionLabel();
  if (wasEmpty !== (!cur().body && !cur().title)) renderSiteTabs(); // 「（空）」の表示を更新
  // 目次の表示（タイトル・並び順・文字数）を少し待ってから更新する
  if (field === 'title' || epSort.key !== 'file') {
    clearTimeout(listTimer);
    listTimer = setTimeout(renderEpisodeList, field === 'title' ? 0 : 800);
  }
}

// 入力欄 → 作品データ
const bindings = [
  [el.novelTitle, (v) => { project.title = v; }],
  [el.synopsis, (v) => { project.synopsis = v; }],
  [el.projectMemo, (v) => setMemoBody(v)],
  [el.epTitle, (v) => editEpisode('title', v)],
  [el.foreword, (v) => editEpisode('foreword', v)],
  [el.body, (v) => editEpisode('body', v)],
  [el.afterword, (v) => editEpisode('afterword', v)],
  [el.plot, (v) => editEpisode('plot', v)],
  [el.freeMemo, (v) => editEpisode('freeMemo', v)],
  [el.xText, (v) => setReport('x', v)],
  [el.nrTitle, (v) => setReport('narouTitle', v)],
  [el.nrBody, (v) => setReport('narouBody', v)],
];

// ---------- 画面表示 ----------

// ---------- エピソードの並び順（目次の表示だけを並べ替える。データの順番＝目次順は変えない） ----------

const EP_SORTS = {
  file: { label: '目次順', value: (e, i) => i },
  updated: { label: '更新日時', value: (e) => e.updatedAt || '', meta: (e) => fmtTime(e.updatedAt) },
  created: { label: '作成日時', value: (e) => e.createdAt || '', meta: (e) => fmtTime(e.createdAt) },
  // タイトル順は章をまたいで全エピソードを並べる（flat）。補足に章名を出す
  title: {
    label: 'タイトル',
    value: (e) => episodeName(e),
  },
  chars: { label: '本文の文字数', value: (e) => countChars(mainDraft(e).body).all, meta: (e) => `${countChars(mainDraft(e).body).all.toLocaleString()}字` },
  plot: { label: 'プロットの有無', value: (e) => (e.plot.trim() ? 1 : 0), meta: (e) => (e.plot.trim() ? 'プロットあり' : 'プロットなし') },
};
let epSort = { key: 'file', dir: 'asc', grouped: true, ...prefs.get('epSort', {}) };
if (!EP_SORTS[epSort.key]) epSort.key = 'file';
if (typeof epSort.grouped !== 'boolean') epSort.grouped = true;
// 「第2話」と「第10話」を数字の大きさで並べる
const collator = new Intl.Collator('ja', { numeric: true, sensitivity: 'base' });

// 並べ替えは章の中で行う（indexes を省略すると全エピソード）
function sortedEpisodeIndexes(indexes = project.episodes.map((_, i) => i)) {
  const sort = EP_SORTS[epSort.key];
  const dir = epSort.dir === 'desc' ? -1 : 1;
  const idx = [...indexes];
  // 同じ値どうしは目次順のまま
  idx.sort((a, b) => {
    const va = sort.value(project.episodes[a], a);
    const vb = sort.value(project.episodes[b], b);
    const c = typeof va === 'string' ? collator.compare(va, vb) : va - vb;
    return dir * c || a - b;
  });
  return idx;
}


// ---------- 作業完了のチェック（0.97） ----------
// エピソードの ep.done（true のときだけ持つ。外したら消す＝前の版のデータと同じ形）。
// エピソードエリアのチェックで付け外しし、目次で「完了」「未完了」に絞り込む（全話の見直しで、どこまで済んだか分かるように）
let epDoneFilter = ''; // '' すべて ／ 'done' 完了だけ ／ 'todo' 未完了だけ（端末にも作品にも残さない）
const isDone = (ep) => !!ep?.done;
function doneFiltered(indexes) {
  if (!epDoneFilter) return indexes;
  const want = epDoneFilter === 'done';
  return indexes.filter((i) => isDone(project.episodes[i]) === want);
}

function renderDoneTools() {
  const total = project.episodes.length;
  const n = project.episodes.filter(isDone).length;
  $('ep-done-filter').value = epDoneFilter;
  $('ep-done-count').textContent = `完了 ${n}／${total}`;
  $('ep-done').checked = isDone(episode());
}

function setEpisodeDone(ep, on) {
  if (!ep || isDone(ep) === on) return;
  if (on) ep.done = true;
  else delete ep.done;
  changed();
  renderEpisodeList();
}

// 作品のすべての話に、完了を付ける・外す（外すのは、見直しを初めからやり直すとき）
async function setAllDone(on) {
  closeMenus();
  const total = project.episodes.length;
  const change = project.episodes.filter((e) => isDone(e) !== on).length;
  if (!total) { toast('エピソードがありません'); return; }
  if (!change) { toast(on ? 'すべての話が、もう完了です' : '完了の話はありません'); return; }
  const msg = on ? `この作品のすべての話（${total}話）を「完了」にしますか？` : `この作品のすべての話の「完了」を外しますか？（今は ${change}話が完了）`;
  if (!(await ask(msg, { ok: on ? '完了にする' : '外す' }))) return;
  for (const ep of project.episodes) {
    if (on) ep.done = true;
    else delete ep.done;
  }
  changed();
  renderEpisodeList();
  toast(on ? `${total}話を完了にしました` : `${change}話の完了を外しました`);
}
function renderSortControls() {
  $('ep-grouping').value = epSort.grouped ? 'chapters' : 'flat';
  $('ep-sort').value = epSort.key;
  const dir = $('ep-sort-dir');
  // 矢印のあとの文字は .label（アイコン表示のときは矢印だけにする。0.97）
  dir.replaceChildren(epSort.dir === 'asc' ? '↑' : '↓', Object.assign(document.createElement('span'), { className: 'label', textContent: epSort.dir === 'asc' ? ' 昇順' : ' 降順' }));
  dir.setAttribute('aria-label', epSort.dir === 'asc' ? '昇順' : '降順');
  dir.title = epSort.dir === 'asc' ? '昇順（クリックで降順に）' : '降順（クリックで昇順に）';
}

function setEpisodeSort(next) {
  epSort = { ...epSort, ...next };
  prefs.set('epSort', epSort);
  renderSortControls();
  renderEpisodeList();
}

// ---------- 章とエピソード（A方式：章は独立した配列、エピソードは chapterId で章を指す） ----------
// project.episodes の並び＝目次順（0.97 までの表示名は「ファイル順」）。常に「章の順 → 章の中の順 → 最後に未分類」に揃えておく。

const UNCAT = '__uncategorized__';
// 大見出し・小見出し（章の level 1・2）を使えるのは、カクヨムだけを使う作品（カクヨムの呼び名に合わせる：0.97）。
// ほかのサイトも使う作品では、すべて「章」として扱う（データの level はそのまま残し、カクヨムだけに戻すと元の区切りに戻る）
const usesHeadings = () => project.sites?.length === 1 && project.sites[0] === 'kakuyomu';
const levelOf = (ch) => (usesHeadings() && ch?.level === 1 ? 1 : 2);
const chapterKind = (ch) => (usesHeadings() ? (levelOf(ch) === 1 ? '大見出し' : '小見出し') : '章');
const chapterName = (ch) => ch?.title || `（無題の${chapterKind(ch)}）`;
// 一覧・プルダウンでの名前（大見出しには印を付ける）
const chapterLabel = (ch) => (levelOf(ch) === 1 ? `【大見出し】${chapterName(ch)}` : chapterName(ch));

// エピソードの並びを章の順に揃える（章の中の順番は保つ）。存在しない章を指していたら未分類にする
function normalizeOrder() {
  const curId = project.episodes[epIndex]?.id;
  const pos = new Map(project.chapters.map((c, i) => [c.id, i]));
  const keyed = project.episodes.map((e, i) => {
    if (e.chapterId && !pos.has(e.chapterId)) e.chapterId = null;
    return { e, i, k: e.chapterId ? pos.get(e.chapterId) : Infinity };
  });
  keyed.sort((a, b) => a.k - b.k || a.i - b.i);
  project.episodes = keyed.map((x) => x.e);
  if (curId) epIndex = Math.max(0, project.episodes.findIndex((e) => e.id === curId));
}

// [{ chapter（未分類は null）, indexes: [エピソードの位置] }]
function episodeGroups() {
  const groups = project.chapters.map((c) => ({ chapter: c, indexes: [] }));
  const byId = new Map(groups.map((g) => [g.chapter.id, g]));
  const uncategorized = { chapter: null, indexes: [] };
  project.episodes.forEach((e, i) => (byId.get(e.chapterId) || uncategorized).indexes.push(i));
  return [...groups, uncategorized];
}

const episodeCountIn = (ch) => project.episodes.filter((e) => e.chapterId === ch.id).length;

// 目次に出す章（0.97）：エピソードがある章と、「目次に表示」にチェックした章（ch.toc）。
// 全体プロットで足しただけの章は、エピソードを入れるかチェックするまで目次に出さない。
// 大見出しは、自分か、次の大見出しまでの小見出しのどれかが出るなら出す
function visibleChapterIds() {
  const used = new Set(project.episodes.map((e) => e.chapterId));
  const shown = new Set(project.chapters.filter((c) => c.toc || used.has(c.id)).map((c) => c.id));
  let part = null;
  for (const c of project.chapters) {
    if (levelOf(c) === 1) part = c;
    else if (part && shown.has(c.id)) shown.add(part.id);
  }
  return shown;
}

function collapsedSet() {
  return new Set(prefs.get('collapsed:' + project.id, []));
}

function toggleChapter(key) {
  const set = collapsedSet();
  if (set.has(key)) set.delete(key); else set.add(key);
  prefs.set('collapsed:' + project.id, [...set]);
  renderEpisodeList();
}

function chapterMenu(ch) {
  const menu = Object.assign(document.createElement('details'), { className: 'menu chapter-menu' });
  const summary = Object.assign(document.createElement('summary'), { className: 'tool', textContent: '⋯' });
  const kind = chapterKind(ch);
  summary.setAttribute('aria-label', `${kind}「${chapterName(ch)}」の操作`);
  const list = Object.assign(document.createElement('div'), { className: 'menu-list' });
  // 大見出し（level 1）と小見出し（level 2）は同じ操作。カクヨムだけの作品で「大見出しにする」「小見出しにする」で切り替える（0.97）
  const items = [
    ['add-ep', `＋ この${kind}にエピソードを追加`],
    ['rename', '名前を変える…'],
    ['copy-title', 'タイトルをコピー'],
    ['plot', `${kind}のプロットを開く`],
    ['up', `↑ ${kind}を上へ`],
    ['down', `↓ ${kind}を下へ`],
    ...(usesHeadings() ? [['level', levelOf(ch) === 1 ? '小見出しにする' : '大見出しにする']] : []),
    ...(ch.toc && !episodeCountIn(ch) ? [['hide', '目次に出さない']] : []),
    ['delete', `${kind}を削除…`],
  ];
  for (const [act, text] of items) {
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: text, className: act === 'delete' ? 'danger' : '' });
    b.dataset.chapterAct = act;
    b.dataset.chapterId = ch.id;
    list.append(b);
  }
  menu.append(summary, list);
  return menu;
}

function episodeRow(i, sort, flat = false) {
  const ep = project.episodes[i];
  const b = Object.assign(document.createElement('button'), { type: 'button', title: episodeName(ep) });
  const nameEl = Object.assign(document.createElement('span'), { className: 'ep-name' });
  if (isDone(ep)) nameEl.append(Object.assign(document.createElement('span'), { className: 'ep-done-mark', textContent: '✓', title: '完了' }));
  nameEl.append(episodeName(ep));
  b.append(nameEl);
  const meta = [];
  if (flat) meta.push(ep.chapterId ? chapterName(project.chapters.find((c) => c.id === ep.chapterId)) : '未分類');
  if (sort.meta) meta.push(sort.meta(ep));
  if (meta.length) b.append(Object.assign(document.createElement('small'), { className: 'ep-meta', textContent: meta.join('・') }));
  b.dataset.ep = i;
  if (view === 'episode' && i === epIndex) b.classList.add('active');
  const item = Object.assign(document.createElement('li'), { className: 'ep-row' + (flat ? ' flat' : '') });
  item.append(b);
  // 「⋯」（並べ替え・章の移動・削除）はいつも出す（0.90）。
  // 上へ・下へだけは、並び順が「目次順」で検索していないときに使える（他の並びでは見た目の上下と目次の順が合わないため）
  item.append(episodeMenu(i));
  return item;
}

// エピソードの「⋯」メニュー：上へ・下へ・章を移動（プルダウン）・削除
function episodeMenu(i) {
  const ep = project.episodes[i];
  const menu = Object.assign(document.createElement('details'), { className: 'menu chapter-menu ep-menu' });
  const summary = Object.assign(document.createElement('summary'), { className: 'tool', textContent: '⋯' });
  summary.setAttribute('aria-label', `「${episodeName(ep)}」の操作`);
  const list = Object.assign(document.createElement('div'), { className: 'menu-list' });
  const item = (text, act, className = '', disabled = false) => {
    const btn = Object.assign(document.createElement('button'), { type: 'button', textContent: text, className, disabled });
    Object.assign(btn.dataset, { epAct: act, epIndex: i });
    list.append(btn);
  };
  item('タイトルをコピー', 'copy-title');
  const canMove = epSort.key === 'file' && !epSearch;
  item('↑ 上へ', 'up', '', !canMove);
  item('↓ 下へ', 'down', '', !canMove);
  if (!canMove) for (const b of list.querySelectorAll('button[data-ep-act="up"], button[data-ep-act="down"]')) b.title = epSearch ? '検索中は使えません' : '並び順が「目次順」のときに使えます';
  // 章の移動：章の数が多くても場所を取らないよう、プルダウンで選ぶ（選んだらすぐ移す）
  const sel = Object.assign(document.createElement('select'), { className: 'menu-select-input' });
  sel.setAttribute('aria-label', `「${episodeName(ep)}」を移す章`);
  const current = ep.chapterId ? chapterLabel(project.chapters.find((c) => c.id === ep.chapterId)) : '未分類';
  sel.append(Object.assign(new Option(`今の章：${current}`, '__current__'), { disabled: true, selected: true }));
  for (const ch of project.chapters) if (ch.id !== ep.chapterId) sel.append(new Option(chapterLabel(ch), ch.id));
  if (ep.chapterId) sel.append(new Option('未分類', ''));
  sel.disabled = sel.options.length < 2;
  sel.addEventListener('change', () => episodeAction('chapter', i, sel.value));
  const label = Object.assign(document.createElement('label'), { className: 'menu-select' });
  label.append('章を移動', sel);
  list.append(label, document.createElement('hr'));
  item('削除…', 'delete', 'danger');
  menu.append(summary, list);
  return menu;
}

function episodeAction(act, index, to) {
  closeMenus();
  if (act === 'copy-title') { const ep = project.episodes[index]; copyTitle(ep && SITE_KEYS.some((s) => draftOf(ep, s).title) ? episodeName(ep) : '', 'エピソードのタイトル'); }
  else   if (act === 'up') moveEpisode(-1, index);
  else if (act === 'down') moveEpisode(1, index);
  else if (act === 'chapter') moveEpisodeToChapter(to, index);
  else if (act === 'delete') deleteEpisode(index).catch(fail);
}

// ---------- 目次の検索 ----------
// 開いている側（なろう用／アルファ用）の原稿のタイトル・前書き・本文・後書きと、プロット・フリーメモから探す。
// 一覧の話を押すと、その話の最初の場所を選択する。同じ話をもう一度押すと次の場所へ。
let epSearch = '';
let searchCursor = { id: null, n: -1 };
const SEARCH_FIELDS = [['title', 'タイトル'], ['foreword', '前書き'], ['body', '本文'], ['afterword', '後書き'], ['plot', 'プロット'], ['freeMemo', 'メモ']];

function searchText(ep, key) {
  return (key === 'plot' || key === 'freeMemo' ? ep[key] : draftOf(ep, editSite)[key]) || '';
}

function findHits(ep, q = epSearch) {
  const hits = [];
  const lq = q.toLowerCase();
  if (!lq) return hits;
  for (const [key, label] of SEARCH_FIELDS) {
    const t = searchText(ep, key).toLowerCase();
    for (let i = t.indexOf(lq); i >= 0; i = t.indexOf(lq, i + lq.length)) hits.push({ key, label, index: i });
  }
  return hits;
}

function renderSearchResults(list) {
  // 並べ方は目次と同じ並び順・昇順／降順（検索中も切り替えられる。章あり・なしは関係なく1列に並べる）
  const found = doneFiltered(sortedEpisodeIndexes()).map((i) => ({ i, hits: findHits(project.episodes[i]) })).filter((r) => r.hits.length);
  const total = found.reduce((n, r) => n + r.hits.length, 0);
  list.append(Object.assign(document.createElement('li'), {
    className: 'search-head',
    textContent: found.length ? `「${epSearch}」${found.length}話・${total}件（${SITES[editSite].short}用の原稿）` : `「${epSearch}」は見つかりません（${SITES[editSite].short}用の原稿）`,
  }));
  for (const { i, hits } of found) {
    const counts = new Map();
    for (const h of hits) counts.set(h.label, (counts.get(h.label) || 0) + 1);
    const meta = [...counts].map(([label, n]) => `${label} ${n}`).join('・');
    list.append(episodeRow(i, { meta: () => meta }, true));
  }
}

function setEpisodeSearch(q) {
  epSearch = q;
  searchCursor = { id: null, n: -1 };
  renderEpisodeList();
}

// 検索で見つけた場所を選択する（押すたびに次の場所へ）
function jumpToSearchHit(i) {
  const ep = project.episodes[i];
  const hits = findHits(ep);
  if (!hits.length) return;
  searchCursor = searchCursor.id === ep.id ? { id: ep.id, n: (searchCursor.n + 1) % hits.length } : { id: ep.id, n: 0 };
  const h = hits[searchCursor.n];
  const target = { title: el.epTitle, foreword: el.foreword, body: el.body, afterword: el.afterword, plot: el.plot, freeMemo: el.freeMemo }[h.key];
  if (h.key === 'foreword') $('foreword-box').open = true;
  if (h.key === 'afterword') $('afterword-box').open = true;
  if (!target || !target.offsetParent) { toast(`${h.label}にあります（${h.label}を表示にすると選択できます）`); return; }
  jumpToText(target, h.index, epSearch.length);
  toast(`${h.label}（${searchCursor.n + 1}／${hits.length}件目）${hits.length > 1 ? '　もう一度押すと次へ' : ''}`);
}

function renderEpisodeList() {
  const list = $('episode-list');
  list.replaceChildren();
  renderDoneTools();
  if (epSearch) { renderSearchResults(list); return; }
  const sort = EP_SORTS[epSort.key];
  // 「章なし」は章を抜きにして、全エピソードを選択した条件で並べる
  if (!epSort.grouped) {
    for (const i of doneFiltered(sortedEpisodeIndexes())) list.append(episodeRow(i, sort, true));
    return;
  }
  const collapsed = collapsedSet();
  const groups = episodeGroups();
  // 章あり＋降順では、章の中だけでなく章自体も逆順にする。未分類は常に最後に置く。
  const uncategorized = groups.find((g) => !g.chapter);
  const shown = visibleChapterIds();
  const chapterGroups = groups.filter((g) => g.chapter && shown.has(g.chapter.id));
  if (epSort.dir === 'desc') chapterGroups.reverse();
  // 大見出し（カクヨムだけの作品）：大見出しのあとの小見出しは字下げして出す。大見出しを折りたたむと、次の大見出しまでの小見出しも隠す（昇順のときだけ）
  const nested = epSort.dir !== 'desc' && project.chapters.some((c) => levelOf(c) === 1);
  let inPart = false;
  let partClosed = false;
  for (const g of [...chapterGroups, uncategorized].filter(Boolean)) {
    const key = g.chapter ? g.chapter.id : UNCAT;
    // 未分類は、中身があるときか、目次に出す章が1つもないときに出す
    if (!g.chapter && !g.indexes.length && chapterGroups.length) continue;
    if (epDoneFilter && !doneFiltered(g.indexes).length) continue; // 絞り込み中は、当てはまる話のない章を出さない
    const isPart = !!g.chapter && levelOf(g.chapter) === 1;
    if (isPart) { inPart = nested; partClosed = false; }
    if (!g.chapter) { inPart = false; partClosed = false; }
    if (partClosed && !isPart) continue;
    const isOpen = !collapsed.has(key);
    if (isPart && !isOpen && nested) partClosed = true;

    const head = Object.assign(document.createElement('li'), {
      className: 'chapter-row' + (g.chapter ? '' : ' uncategorized') + (isPart ? ' part-row' : inPart ? ' in-part' : ''),
    });
    const toggle = Object.assign(document.createElement('button'), { type: 'button', className: 'chapter-toggle' });
    toggle.dataset.toggleChapter = key;
    toggle.setAttribute('aria-expanded', String(isOpen));
    const name = g.chapter ? chapterName(g.chapter) : '未分類';
    toggle.title = name;
    toggle.append(
      Object.assign(document.createElement('span'), { className: 'caret', textContent: isOpen ? '▾' : '▸' }),
      Object.assign(document.createElement('span'), { className: 'chapter-name', textContent: name }),
      Object.assign(document.createElement('span'), { className: 'chapter-count', textContent: epDoneFilter ? `${doneFiltered(g.indexes).length}／${g.indexes.length}` : `${g.indexes.length}` }));
    head.append(toggle);
    if (g.chapter) head.append(chapterMenu(g.chapter));
    list.append(head);
    if (!isOpen) continue;

    for (const i of doneFiltered(sortedEpisodeIndexes(g.indexes))) {
      const row = episodeRow(i, sort);
      if (inPart && !isPart) row.classList.add('in-part');
      list.append(row);
    }
  }
}

// --- 章の操作（目次と全体プロットで共通） ---

// toc：目次から足した章は、エピソードがなくても目次に出す（全体プロットから足した章は出さない）
function addChapter(afterIndex = project.chapters.length - 1, title = '', { toc = false } = {}) {
  const ch = format.newChapter({ title, ...(toc ? { toc: true } : {}) });
  project.chapters.splice(afterIndex + 1, 0, ch);
  normalizeOrder();
  changed();
  renderEpisodeList();
  return ch;
}

// 目次の「＋章」：目次に出ている最後の章のすぐあとに足す（全体プロットだけにある先の章より前に置く）
async function addChapterFromList() {
  const shown = visibleChapterIds();
  const title = await askText('新しい章の名前', `第${shown.size + 1}章`);
  if (title === null) return;
  const last = project.chapters.findLastIndex((c) => shown.has(c.id));
  addChapter(last, title.trim(), { toc: true });
  toast(`章「${title.trim() || '（無題の章）'}」を追加しました`);
}

async function renameChapter(ch) {
  const title = await askText('章の名前', ch.title);
  if (title === null) return;
  ch.title = title.trim();
  changed();
  renderEpisodeList();
}

function moveChapter(ch, delta) {
  const i = project.chapters.indexOf(ch);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= project.chapters.length) return false;
  [project.chapters[i], project.chapters[j]] = [project.chapters[j], project.chapters[i]];
  normalizeOrder();
  changed();
  renderEpisodeList();
  return true;
}

// 章を指定の位置（並べ替えたあとの位置）へ移す（全体プロットの「移動」、目次の上へ・下へ）
function moveChapterTo(ch, to) {
  const i = project.chapters.indexOf(ch);
  if (i < 0 || to < 0 || to >= project.chapters.length || to === i) return false;
  project.chapters.splice(i, 1);
  project.chapters.splice(to, 0, ch);
  normalizeOrder();
  changed();
  renderEpisodeList();
  return true;
}

// 目次の上へ・下へ：目次に出ていない章は飛ばして、目次で見えている隣の章と入れ替わる位置へ
function moveChapterInList(ch, delta) {
  const shown = visibleChapterIds();
  const i = project.chapters.indexOf(ch);
  for (let j = i + delta; j >= 0 && j < project.chapters.length; j += delta) {
    if (shown.has(project.chapters[j].id)) {
      moveChapterTo(ch, j);
      if (view === 'outline') outline.render();
      return true;
    }
  }
  return false;
}

function setChapterToc(ch, on) {
  if (on) ch.toc = true; else delete ch.toc;
  changed();
  renderEpisodeList();
  if (view === 'outline') outline.render();
}

// 章を消しても、所属していたエピソードは消さずに未分類へ移す
async function removeChapter(ch) {
  const n = episodeCountIn(ch);
  const name = chapterName(ch);
  if (!(await ask(`章「${name}」を削除しますか？\n${n ? `所属している ${n}話は「未分類」に移ります（エピソードは消えません）。` : '所属しているエピソードはありません。'}`))) return false;
  if (ch.plot && !(await ask(`【最終確認】章「${name}」のプロット ${countChars(ch.plot).all.toLocaleString()}字は消えます。削除しますか？`))) return false;
  for (const e of project.episodes) if (e.chapterId === ch.id) e.chapterId = null;
  project.chapters.splice(project.chapters.indexOf(ch), 1);
  normalizeOrder();
  changed();
  renderEpisodeList();
  toast(`章「${name}」を削除しました${n ? `（${n}話を未分類へ）` : ''}`);
  return true;
}

function chapterAction(act, chapterId) {
  const ch = project.chapters.find((c) => c.id === chapterId);
  if (!ch) return;
  closeMenus();
  if (act === 'add-ep') addEpisode(ch.id);
  else if (act === 'rename') renameChapter(ch);
  else if (act === 'copy-title') copyTitle(ch.title, `${chapterKind(ch)}のタイトル`);
  else if (act === 'plot') { outline.select(ch.id); setView('outline'); }
  else if (act === 'up') moveChapterInList(ch, -1);
  else if (act === 'down') moveChapterInList(ch, 1);
  else if (act === 'hide') { setChapterToc(ch, false); toast(`「${chapterName(ch)}」を目次に出さないようにしました（全体プロットの「目次に表示」で戻せます）`); }
  else if (act === 'level' && usesHeadings()) setChapterLevel(ch, ch.level === 1 ? 2 : 1);
  else if (act === 'delete') removeChapter(ch);
}

// 大見出し ⇔ 小見出しを切り替える（カクヨムだけの作品）。並び・所属するエピソードは変わらない
function setChapterLevel(ch, level) {
  ch.level = level;
  changed();
  renderEpisodeList();
  if (view === 'outline') outline.render();
  toast(`「${chapterName(ch)}」を${level === 1 ? '大見出し' : '小見出し'}にしました`);
}

// エピソードを別の章（または未分類）へ移す。移した先の章の最後に並べる。開いているエピソードはそのまま
function moveEpisodeToChapter(chapterId, index = epIndex) {
  const ep = project.episodes[index];
  const to = chapterId || null;
  if (!ep || ep.chapterId === to) return;
  const current = episode();
  ep.chapterId = to;
  project.episodes.splice(index, 1);
  project.episodes.push(ep);
  epIndex = project.episodes.indexOf(current);
  normalizeOrder();
  changed();
  // 移した先の章が折りたたまれていたら開く
  const set = collapsedSet();
  if (set.delete(to || UNCAT)) prefs.set('collapsed:' + project.id, [...set]);
  renderEpisodeList();
  const dest = to ? chapterName(project.chapters.find((c) => c.id === to)) : '未分類';
  toast(`「${episodeName(ep)}」を「${dest}」へ移しました`);
}

function showEpisode() {
  const ep = episode();
  const d = cur();
  el.epTitle.value = d.title;
  $('ep-done').checked = isDone(ep);
  el.foreword.value = d.foreword;
  el.body.value = d.body;
  el.afterword.value = d.afterword;
  el.plot.value = ep.plot;
  el.freeMemo.value = ep.freeMemo;
  // このエピソードの活動報告
  const r = epReport(ep);
  el.xText.value = r.x;
  el.nrTitle.value = r.narouTitle;
  el.nrBody.value = r.narouBody;
  if (reportMode) renderReportView();
  // 前書き・後書きは中身があるときだけ開いておく
  $('foreword-box').open = !!d.foreword;
  $('afterword-box').open = !!d.afterword;
  updateCounts();
  renderSiteTabs();
  renderEpisodeVersions().catch(() => {});
  fsUI?.renderEpisode(); // 伏線タブ
}

// ---------- 活動報告（エピソードごと：ep.report = { x, narouTitle, narouBody, updatedAt }） ----------
// エピソードの画面の「活動報告」タブで開く（なろう用・アルファ用と同じ並び）。
let reportMode = false;

function epReport(ep = episode()) {
  return { x: '', narouTitle: '', narouBody: '', ...(ep.report || {}) };
}

function setReport(key, value) {
  const ep = episode();
  ep.report = { ...epReport(ep), [key]: value, updatedAt: new Date().toISOString() };
  touchEpisode(ep);
}

function setReportMode(on) {
  reportMode = !!on && uiPref('show.report');
  document.body.classList.toggle('report-mode', reportMode);
  $('report-pane').hidden = !reportMode;
  $('report-tab').setAttribute('aria-selected', String(reportMode));
  if (reportMode && maximized) restoreMaximized();
  renderSiteTabs();
  if (reportMode) renderReportView();
}

// 6.0 より前の、作品に1つだった活動報告を、エピソードの活動報告へ移す（移す先を選んでもらう。元の内容は作品にも残す）
let reportMigrationAsked = null;
async function migrateProjectReports() {
  const p = project;
  const r = p.reports || {};
  if (p.reportsMigrated || reportMigrationAsked === p.id) return;
  if (!(r.x || r.narouTitle || r.narouBody)) { p.reportsMigrated = true; quietSave(); return; }
  reportMigrationAsked = p.id; // 「あとで」を選んだら、作品を開き直すまで聞かない
  const last = p.episodes.length - 1;
  const ans = await choose('活動報告は、エピソードごとに保存するようになりました。\nこの作品の今までの活動報告（X の投稿文・なろう活動報告）を、どのエピソードの活動報告にしますか？',
    [{ value: 'move', label: 'このエピソードに移す', primary: true }],
    { cancel: 'あとで', select: { label: '移す先のエピソード', options: p.episodes.map((e, i) => ({ value: String(i), label: `${i + 1}. ${episodeName(e, p.site)}` })), value: String(last) } });
  if (!ans || project !== p) return;
  const ep = p.episodes[Number(ans.value)] || p.episodes[last];
  const now = epReport(ep);
  ep.report = { x: now.x || r.x || '', narouTitle: now.narouTitle || r.narouTitle || '', narouBody: now.narouBody || r.narouBody || '', updatedAt: new Date().toISOString() };
  p.reportsMigrated = true;
  changed();
  if (ep === episode()) showEpisode();
  toast(`今までの活動報告を「${episodeName(ep, p.site)}」の活動報告に移しました`);
}

// 編集中の原稿（なろう用／アルファ用）に合わせて、使える機能（ボタン・前書き・後書き）を切り替える
function applySite() {
  document.body.dataset.site = editSite;
  document.body.classList.toggle('short-story', !!project.shortStory);
  document.body.classList.toggle('single-site', project.sites.length < 2);
  el.body.placeholder = editSite === 'narou'
    ? '本文\n\nみてみんの画像URL（https://〜.mitemin.net/i〜/）を貼り付けると、挿絵タグに自動で変わります'
    : '本文';
}

// なろう用／アルファ用のタブ。メイン側に印を付ける
function renderSiteTabs() {
  // 使う投稿サイトだけを、メインを先頭に並べる（v4）
  const order = siteList();
  const tabs = $('report-tab').parentElement;
  for (const s of order) tabs.insertBefore(tabs.querySelector(`[data-edit-site="${s}"]`), $('report-tab'));
  document.querySelectorAll('[data-edit-site]').forEach((b) => {
    const s = b.dataset.editSite;
    b.hidden = !order.includes(s);
    const d = draftOf(episode(), s);
    const filled = d.body || d.title ? '' : '（空）';
    b.replaceChildren(document.createTextNode(`${SITES[s].short}用${filled}`));
    if (s === project.site) b.append(Object.assign(document.createElement('span'), { className: 'main-mark', textContent: 'メイン' }));
    b.classList.toggle('sub-site', s !== project.site);
    // 「設定」→「表示」で隠したサイトのタブ。メインと、編集中のタブは隠さない（戻れなくならないように）
    b.classList.toggle('ui-off', s !== project.site && s !== editSite && !uiPref(`other.site.${s}`));
    b.setAttribute('aria-selected', String(s === editSite && !reportMode));
  });
  // コピー（1サイトだけの作品では出さない）
  const copyBtn = $('copy-main-to-sub');
  const { from, to } = copyPair();
  copyBtn.hidden = !to;
  if (!to) return;
  copyBtn.replaceChildren(
    Object.assign(document.createElement('span'), { className: 'long', textContent: `${SITES[from].short}→${SITES[to].short}にコピー…` }),
    Object.assign(document.createElement('span'), { className: 'short', textContent: `${SITES[to].short}へコピー…` }));
  copyBtn.setAttribute('aria-label', `${SITES[from].short}から${SITES[to].short}へコピー`);
}

function setEditSite(site) {
  if (reportMode) setReportMode(false); // 活動報告から原稿へ戻る
  if (!project.sites.includes(site) || site === editSite) return;
  editSite = site;
  applySite();
  showEpisode();
}

function setView(next) {
  view = next;
  for (const v of VIEWS) $('view-' + v).hidden = v !== view;
  document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  if (view === 'outline') outline.render();
  if (view === 'story') stUI?.render();
  if (view === 'world') worldTable.render();
  if (view === 'characters') characterTable.render();
  if (view === 'foreshadows') fsUI?.renderList();
  if (view === 'search') csUI?.show();
  renderEpisodeList();
  document.body.classList.remove('drawer-open');
  navRecord();
}

// ---------- 画面の「←」「→」（0.97） ----------
// ブラウザーの戻る・進むと同じ考え方。覚えるのは、開いた画面（あらすじ・全体プロットなど）と、エピソードならどの話か。
// 作品を替えたら消す（ほかの作品の画面へは戻らない）。この端末のこの画面の間だけ（保存しない）
const NAV_MAX = 100;
let navStack = [];
let navPos = -1;
let navMoving = false;

function navHere() {
  return { view, epId: view === 'episode' ? project?.episodes[epIndex]?.id ?? null : null };
}

function navRecord() {
  if (navMoving || !project) return;
  const s = navHere();
  const cur = navStack[navPos];
  if (cur && cur.view === s.view && cur.epId === s.epId) return;
  navStack = navStack.slice(0, navPos + 1); // 戻ったところから別の画面へ行ったら、先の分は消す
  navStack.push(s);
  if (navStack.length > NAV_MAX) navStack.shift();
  navPos = navStack.length - 1;
  renderNavButtons();
}

function navReset() {
  navStack = [];
  navPos = -1;
  renderNavButtons();
}

function renderNavButtons() {
  const back = $('nav-back');
  const fwd = $('nav-forward');
  if (back) back.disabled = navPos <= 0;
  if (fwd) fwd.disabled = navPos >= navStack.length - 1;
}

function navGo(delta) {
  if (!project) return;
  let pos = navPos + delta;
  while (pos >= 0 && pos < navStack.length) {
    const s = navStack[pos];
    const i = s.epId ? project.episodes.findIndex((e) => e.id === s.epId) : -1;
    if (s.epId && i < 0) { // 削除した話は飛ばす
      navStack.splice(pos, 1);
      if (pos <= navPos) navPos--;
      if (delta < 0) pos--;
      continue;
    }
    navMoving = true;
    try {
      if (reportMode) setReportMode(false);
      if (s.epId) selectEpisode(i);
      else setView(s.view);
    } finally { navMoving = false; }
    navPos = pos;
    break;
  }
  renderNavButtons();
}

function selectEpisode(i) {
  epIndex = Math.max(0, Math.min(i, project.episodes.length - 1));
  prefs.set('ep:' + project.id, project.episodes[epIndex].id);
  showEpisode();
  setView('episode');
}

function showProject(p, handle = null) {
  if (project?.id !== p.id && epSearch) { epSearch = ''; $('ep-search').value = ''; } // 作品を替えたら検索を消す
  if (project?.id !== p.id) fsUI?.reset(); // 伏線の編集中の欄も消す
  if (project?.id !== p.id) csUI?.reset(); // 串刺し検索の結果も消す
  if (project?.id !== p.id) stUI?.reset(); // ストーリー構成で選んでいた地域・出来事も消す
  if (project?.id !== p.id) navReset(); // 画面の「←」「→」の履歴も消す
  // v3 までの作品を初めて開いたときは、移行する前の状態を作品全体のバックアップ版に残す（v4）
  if (p && !Array.isArray(p.sites) && p.id) savePreMigrationVersion(p).catch(() => {});
  project = normalize(p);
  fileHandle = handle;
  el.novelTitle.value = project.title;
  el.synopsis.value = project.synopsis;
  renderMemos();
  el.narouUrl.value = project.narouUrl;
  el.alphaUrl.value = project.alphaUrl;
  $('work-ncode').value = project.narouNcode || '';
  $('work-alpha-id').value = project.alphaWorkId || '';
  $('kakuyomu-url').value = project.kakuyomuUrl || '';
  $('work-kakuyomu-id').value = project.kakuyomuWorkId || '';
  $('kakuyomu-catchphrase').value = project.kakuyomu.catchphrase || '';
  renderSiteSettings();
  renderWorkCodes();
  // 前回開いていたエピソード（ID で覚える。旧版は位置で覚えていた）
  const last = prefs.get('ep:' + project.id, 0);
  epIndex = typeof last === 'string'
    ? Math.max(0, project.episodes.findIndex((e) => e.id === last))
    : Math.min(Number(last) || 0, project.episodes.length - 1);
  normalizeOrder();
  lastSavedAt = project.updatedAt;
  dirty = false;
  autoDirty = false;
  lastAutoVersionAt = Date.now();
  prefs.set('currentId', project.id);
  editSite = project.site;
  renderSiteSettings();
  applySite();
  showEpisode();
  setView('episode');
  updateStatus();
  // 以前の版の、作品に1つだった活動報告があれば、エピソードへ移す（画面が出そろってから聞く）
  setTimeout(() => migrateProjectReports().catch(fail), 800);
}

// ---------- 作品のメモ（複数。タブで切り替える） ----------
// 開いているメモは端末ごとに覚える（prefs 'memo:作品ID'）。中身は作品データ（memos）に入り、バックアップにも入る
let memoId = null;
function currentMemo() {
  if (!Array.isArray(project.memos) || !project.memos.length) project.memos = [newMemo({ body: project.projectMemo || '' })];
  return project.memos.find((m) => m.id === memoId) || project.memos[0];
}
// 前の版でも1つ目のメモが読めるよう、projectMemo に1つ目の本文を写しておく
const syncLegacyMemo = () => { project.projectMemo = project.memos[0]?.body || ''; };

function setMemoBody(v) {
  currentMemo().body = v;
  syncLegacyMemo();
}

function selectMemo(id) {
  memoId = id;
  prefs.set('memo:' + project.id, id);
  renderMemos();
}

function renderMemos() {
  const cur = currentMemo();
  memoId = cur.id;
  const box = $('memo-tabs');
  const tabs = project.memos.map((m) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: m.title || DEFAULT_MEMO_TITLE, title: m.title || DEFAULT_MEMO_TITLE });
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(m.id === cur.id));
    b.dataset.memoId = m.id;
    return b;
  });
  const add = Object.assign(document.createElement('button'), { type: 'button', className: 'memo-add', textContent: '＋ メモを追加', title: '新しいメモ（タブ）を追加' });
  add.dataset.memoAdd = '1';
  box.replaceChildren(...tabs, add);
  if (el.projectMemo.value !== cur.body) el.projectMemo.value = cur.body;
  if ($('memo-title').value !== cur.title) $('memo-title').value = cur.title;
  const i = project.memos.indexOf(cur);
  $('memo-move-left').disabled = i <= 0;
  $('memo-move-right').disabled = i >= project.memos.length - 1;
  setCount('project-memo', el.projectMemo.value);
}

function addMemo() {
  const used = new Set(project.memos.map((m) => m.title));
  let n = project.memos.length + 1;
  while (used.has(`${DEFAULT_MEMO_TITLE}${n}`)) n++;
  const m = newMemo({ title: `${DEFAULT_MEMO_TITLE}${n}` });
  project.memos.push(m);
  changed();
  selectMemo(m.id);
  $('memo-title').focus();
  $('memo-title').select();
}

async function deleteMemo() {
  const cur = currentMemo();
  const name = cur.title || DEFAULT_MEMO_TITLE;
  const only = project.memos.length === 1;
  if (cur.body || only) {
    const msg = only
      ? `メモ「${name}」の中身を消しますか？（メモが1つだけなので、タブは残して中身を空にし、タイトルを「${DEFAULT_MEMO_TITLE}」に戻します。元に戻せません）`
      : `メモ「${name}」を削除しますか？（${countChars(cur.body).all.toLocaleString()}字。元に戻せません）`;
    if (!(await ask(msg, { danger: true, ok: only ? '消す' : '削除する' }))) return;
    if (!project.memos.includes(cur)) return; // 確認しているあいだに消えていたら何もしない
  }
  if (only) {
    cur.title = DEFAULT_MEMO_TITLE;
    cur.body = '';
  } else {
    const i = project.memos.indexOf(cur);
    project.memos.splice(i, 1);
    memoId = project.memos[Math.min(i, project.memos.length - 1)].id;
    prefs.set('memo:' + project.id, memoId);
  }
  syncLegacyMemo();
  changed();
  renderMemos();
}

function moveMemo(delta) {
  const cur = currentMemo();
  const i = project.memos.indexOf(cur);
  const j = i + delta;
  if (j < 0 || j >= project.memos.length) return;
  project.memos.splice(i, 1);
  project.memos.splice(j, 0, cur);
  syncLegacyMemo();
  changed();
  renderMemos();
}

function bindMemos() {
  $('memo-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.memoAdd) addMemo();
    else if (b.dataset.memoId) selectMemo(b.dataset.memoId);
  });
  $('memo-title').addEventListener('input', (e) => {
    currentMemo().title = e.target.value;
    const tab = $('memo-tabs').querySelector(`[data-memo-id="${CSS.escape(memoId)}"]`);
    if (tab) { tab.textContent = e.target.value || DEFAULT_MEMO_TITLE; tab.title = tab.textContent; }
    changed();
  });
  $('memo-delete').addEventListener('click', () => deleteMemo().catch(fail));
  $('memo-move-left').addEventListener('click', () => moveMemo(-1));
  $('memo-move-right').addEventListener('click', () => moveMemo(1));
}

// ---------- エピソード編集：プロット・フリーメモ・伏線のタブ（端末ごとに覚える：prefs 'sideTab'） ----------
// タブ → 表示の設定で隠したときに body に付く印
const SIDE_TABS = { plot: 'hide-plot', memo: 'hide-memo', foreshadow: 'hide-foreshadow' };
// 0.66 の「回収」タブは 0.67 で「伏線」タブにまとめた（覚えていた 'payoff' は伏線タブとして開く）
const sideTabName = (t) => (t === 'payoff' ? 'foreshadow' : t);
function applySideTab(tab = prefs.get('sideTab', 'plot')) {
  tab = sideTabName(tab);
  // 表示の設定で隠しているタブは出さず、選んでいたタブが隠れていたら、出ている最初のタブにする
  const shown = Object.keys(SIDE_TABS).filter((k) => !document.body.classList.contains(SIDE_TABS[k]));
  const t = shown.includes(tab) ? tab : (shown[0] || 'plot');
  document.querySelector('.pane-side').dataset.sideTab = t;
  document.querySelectorAll('#side-tabs [data-side-tab]').forEach((b) => {
    b.hidden = !shown.includes(b.dataset.sideTab);
    b.setAttribute('aria-selected', String(b.dataset.sideTab === t));
  });
  $('side-tabs').hidden = shown.length < 2; // 1つだけなら、タブは出さない
  scheduleFitFields();
}

function bindSideTabs() {
  document.querySelectorAll('#side-tabs [data-side-tab]').forEach((b) => b.addEventListener('click', () => {
    const t = b.dataset.sideTab;
    prefs.set('sideTab', t);
    applySideTab(t);
    if (t === 'plot' || t === 'memo') (t === 'memo' ? el.freeMemo : el.plot).focus({ preventScroll: true });
    else fsUI?.renderEpisode(); // 話数・タイトルを今の並びで出し直す
  }));
  applySideTab();
}

// 伏線の一覧などから、そのエピソードを開いて指定のタブを出す
function openEpisodeAt(episodeId, sideTab) {
  const i = project.episodes.findIndex((e) => e.id === episodeId);
  if (i < 0) { toast('そのエピソードは削除されています'); return; }
  if (reportMode) setReportMode(false);
  selectEpisode(i);
  if (sideTab && !document.body.classList.contains('hide-side')) {
    prefs.set('sideTab', sideTab);
    applySideTab(sideTab);
    selectTab('side'); // 狭い画面では「プロット・メモ」の側を出す
  }
}

async function switchTo(p, handle = null) {
  await flush();
  await autoVersion(60_000);
  // 何も書いていない作品は一覧に残さない
  if (project && p.id !== project.id && isEmptyProject(project) && !Object.keys(project.links || {}).length) {
    await db.remove(project.id);
  }
  await db.put(p);
  showProject(p, handle);
}

// ---------- エピソード操作 ----------

// 追加先の章：指定がなければ、いま開いているエピソードと同じ章（その章の最後に入る）
function addEpisode(chapterId = episode()?.chapterId ?? null) {
  const ep = newEpisode({ chapterId });
  project.episodes.push(ep);
  normalizeOrder();
  changed();
  selectEpisode(project.episodes.indexOf(ep));
  el.epTitle.focus();
}

// ---------- 「ファイル」→「新しい章…」「新しいエピソード…」：名前・入れる章・入れる場所を選んで登録する ----------
let newItemKind = 'episode';

function fillNewItemPositions() {
  const form = $('new-item-form');
  const opts = [];
  if (newItemKind === 'chapter') {
    opts.push(['first', '最初（一番上）']);
    project.chapters.forEach((c, i) => opts.push([`after:${i}`, `「${chapterName(c)}」の後`]));
  } else {
    const chId = form.chapter.value || null;
    opts.push(['first', '最初（この章の一番上）']);
    project.episodes.forEach((e, i) => { if ((e.chapterId || null) === chId) opts.push([`after:${e.id}`, `${i + 1}. ${episodeName(e)} の後`]); });
  }
  form.position.replaceChildren(...opts.map(([v, t]) => new Option(t, v)));
  form.position.value = opts.at(-1)[0]; // 初期値は最後
}

function openNewItem(kind) {
  closeMenus();
  if (!project) return;
  newItemKind = kind;
  const form = $('new-item-form');
  const isCh = kind === 'chapter';
  $('new-item-heading').textContent = isCh ? '新しい章' : '新しいエピソード';
  $('new-item-name-label').textContent = isCh ? '章の名前' : 'エピソードのタイトル';
  form.title.value = isCh ? `第${project.chapters.length + 1}章` : '';
  $('new-item-chapter-row').hidden = isCh;
  if (!isCh) {
    form.chapter.replaceChildren(new Option('章なし（未分類）', ''), ...project.chapters.map((c) => new Option(chapterName(c), c.id)));
    form.chapter.value = episode()?.chapterId || '';
  }
  $('new-item-hint').textContent = '';
  fillNewItemPositions();
  $('new-item-dialog').showModal();
  form.title.focus();
}

function runNewItem() {
  const form = $('new-item-form');
  const title = form.title.value.trim();
  const pos = form.position.value;
  if (newItemKind === 'chapter') {
    const after = pos === 'first' ? -1 : Number(pos.slice(6));
    addChapter(after, title, { toc: true });
    toast(`章「${title || '（無題の章）'}」を登録しました`);
    return;
  }
  const chapterId = form.chapter.value || null;
  const ep = newEpisode({ chapterId });
  if (title) mainDraft(ep).title = title;
  // 同じ章の中の、選んだエピソードの後（「最初」は章の最初のエピソードの前）に入れる
  const same = project.episodes.map((e, i) => ((e.chapterId || null) === chapterId ? i : -1)).filter((i) => i >= 0);
  let at = pos === 'first' ? (same.length ? same[0] : project.episodes.length) : project.episodes.findIndex((e) => e.id === pos.slice(6)) + 1;
  if (at <= 0) at = project.episodes.length;
  project.episodes.splice(at, 0, ep);
  normalizeOrder();
  changed();
  // 入れた章が折りたたまれていたら開く
  const set = collapsedSet();
  if (set.delete(chapterId || UNCAT)) prefs.set('collapsed:' + project.id, [...set]);
  selectEpisode(project.episodes.indexOf(ep));
  renderEpisodeList();
  toast(`エピソード「${title || '（無題）'}」を登録しました`);
}

// 上へ・下へ：同じ章の中で前後と入れ替える。開いているエピソードはそのまま
function moveEpisode(delta, index = epIndex) {
  if (epSort.key !== 'file') {
    toast('並べ替えは、並び順が「目次順」のときに使えます');
    return;
  }
  if (epSort.dir === 'desc') delta = -delta; // 降順表示では見た目の上下に合わせる
  const group = episodeGroups().find((g) => g.indexes.includes(index)).indexes;
  const to = group[group.indexOf(index) + delta];
  if (to === undefined) {
    toast(delta < 0 ? 'この章の最初のエピソードです（別の章へは「⋯」→「章を移動」で移せます）' : 'この章の最後のエピソードです（別の章へは「⋯」→「章を移動」で移せます）');
    return;
  }
  const current = episode();
  const eps = project.episodes;
  [eps[index], eps[to]] = [eps[to], eps[index]];
  epIndex = eps.indexOf(current);
  changed();
  renderEpisodeList();
}

// 間違って消さないよう、2回確認する
async function deleteEpisode(index = epIndex) {
  const ep = project.episodes[index];
  const name = `「${episodeName(ep)}」`;
  const size = countChars(mainDraft(ep).body).all;
  if (!(await ask(project.episodes.length === 1 ? `${name}の内容を消しますか？` : `${name}を削除しますか？`))) return;
  if (!(await ask(`【最終確認】本当に${name}を削除しますか？\n本文 ${size.toLocaleString()}字が消え、元に戻せません。`))) return;
  // 確認している間に並びが変わっていても、同じエピソードを消す
  index = project.episodes.indexOf(ep);
  if (index < 0) return;
  stampEpisodeNo(project, ep.id, index + 1); // 伏線の記録に、消す話の話数を残す（一覧で「第N話（削除済み）」と出す）
  const last = project.episodes.length === 1;
  if (last) project.episodes[0] = newEpisode();
  else project.episodes.splice(index, 1);
  removeEpisodeVersions(ep.id).catch(() => {});
  changed();
  const next = index < epIndex ? epIndex - 1 : Math.min(epIndex, project.episodes.length - 1);
  if (view === 'episode') selectEpisode(next);
  else { epIndex = next; renderEpisodeList(); }
  toast(`${name}を削除しました`);
}

// メイン投稿サイトを変える。原稿はサイトごとに別々に持っているので、書き換えや変換はしない
function changeSite(site) {
  if (site === project.site || !project.sites.includes(site)) return;
  project.site = site;
  changed();
  editSite = site;
  renderSiteSettings();
  applySite();
  showEpisode();
  renderEpisodeList();
  const empty = project.episodes.every((e) => !draftOf(e, site).body);
  toast(`メイン投稿サイトを${SITES[site].label}にしました。`
    + (empty ? '　こちらの原稿はまだ空です（ほかのサイトの原稿は残っています）' : '　各サイトの原稿はそれぞれそのまま残っています'));
  updateStatus();
}

// ---------- 使う投稿サイト（v4。作品ごと） ----------
// 外したサイトの原稿は消さずに残す（もう一度チェックすると戻る）。メインは外せない
function renderSiteSettings() {
  const sel = el.site;
  sel.replaceChildren(...siteList().map((s) => new Option(SITES[s].label, s)));
  sel.value = project.site;
  // 1サイトだけの作品では、メインの選択は出さない
  sel.closest('label').hidden = project.sites.length < 2;
  document.querySelectorAll('[data-use-site]').forEach((c) => {
    c.checked = project.sites.includes(c.dataset.useSite);
    c.disabled = c.checked && (c.dataset.useSite === project.site || project.sites.length < 2);
    c.closest('label').title = c.dataset.useSite === project.site ? 'メインの投稿サイトは外せません（先にメインを変えてください）' : '';
  });
  // 使っていないサイトの作品情報の欄は出さない
  document.querySelectorAll('[data-site-field]').forEach((n) => { n.hidden = !project.sites.includes(n.dataset.siteField); });
  $('short-story').checked = !!project.shortStory;
}

async function setSiteUsed(site, on) {
  if (on === project.sites.includes(site)) return;
  const hadHeadings = usesHeadings();
  if (!on) {
    if (site === project.site) { toast('メインの投稿サイトは外せません。先にメインを変えてください', true); renderSiteSettings(); return; }
    const n = project.episodes.filter((e) => DRAFT_FIELDS.some((f) => draftOf(e, site)[f])).length;
    if (!(await ask(`${SITES[site].label}を、この作品で使う投稿サイトから外しますか？\n${SITES[site].short}用のタブ・ボタン・作品情報の欄が出なくなります。`
      + `\n${n ? `${SITES[site].short}用の原稿（${n}話分）は消さずに残ります。` : ''}もう一度チェックを入れると戻ります。`, { ok: '外す' }))) { renderSiteSettings(); return; }
    project.sites = project.sites.filter((s) => s !== site);
    if (editSite === site) editSite = project.site;
  } else {
    // 新しく使うサイトの原稿が空の話には、ほかのサイトの原稿からコピーできる
    const hasDraft = (e) => DRAFT_FIELDS.some((f) => draftOf(e, site)[f]);
    const empty = project.episodes.filter((e) => !hasDraft(e));
    const kept = project.episodes.filter(hasDraft);
    const sources = format.normalizeSites([...project.sites, site], project.site).filter((s) => s !== site && project.episodes.some((e) => draftOf(e, s).body));
    if (kept.length && sources.length) {
      // 0.97：前に外したときの原稿が残っている。残りを使う・メインからコピーし直す・白紙にするを選ぶ
      //   コピーし直す・白紙にするときも、残っていた原稿はひとつ前の稿として残す（稿の切り替えで戻せる）
      const src = sources.includes(project.site) ? project.site : sources[0];
      const pick = await choose(`${SITES[site].label}を使う投稿サイトに加えます。\n${SITES[site].short}用の原稿が残っている話が${kept.length}話あります。`
        + `\nコピーし直す・白紙にするときも、残っている原稿はひとつ前の稿として残ります。`,
      [{ value: 'keep', label: '残っている原稿を使う', primary: true }, { value: 'copy', label: `${SITES[src].short}用からコピーし直す` }, { value: 'blank', label: '白紙にする' }]);
      if (!pick) { renderSiteSettings(); return; }
      project.sites = format.normalizeSites([...project.sites, site], project.site);
      await reAddSite(site, pick, src, kept, empty);
    } else {
      project.sites = format.normalizeSites([...project.sites, site], project.site);
      const from = siteList().filter((s) => sources.includes(s));
      if (empty.length && from.length) {
        const pick = await choose(`${SITES[site].label}を使う投稿サイトに加えました。\n${SITES[site].short}用の原稿が空の話（${empty.length}話）に、ほかのサイトの原稿をコピーしますか？（書式は${SITES[site].short}用に変換します）`,
          [...from.map((s, i) => ({ value: s, label: `${SITES[s].short}用からコピー`, primary: i === 0 })), { value: 'none', label: '空のまま' }]);
        if (pick && pick !== 'none') await copyAllEpisodes(pick, site, empty);
      }
    }
  }
  // 大見出し・小見出しはカクヨムだけの作品で使う。区切り（level）は消さないので、戻せば元の形に戻る（0.97）
  if (hadHeadings !== usesHeadings() && project.chapters.some((c) => c.level === 1)) {
    toast(usesHeadings() ? 'カクヨムだけの作品になったので、大見出し・小見出しで表示します'
      : 'ほかのサイトも使うので、大見出し・小見出しはすべて章として表示します（区切りは残り、カクヨムだけに戻すと元に戻ります）');
  }
  if (view === 'outline') outline.render();
  changed();
  renderSiteSettings();
  renderWorkCodes();
  applySite();
  showEpisode();
  renderEpisodeList();
  updateStatus();
}

// 全話コピー（サイトを加えたとき）。コピー先の原稿が空の話だけ。書式は変換する
// 外していたサイトをもう一度使うとき、残っていた原稿をどうするか（0.97）
//   keep：残っている原稿はそのまま。空の話だけ src からコピーする
//   copy：全部の話を src からコピーし直す／blank：全部の話を白紙にする
//   copy・blank では、残っていた原稿をひとつ前の稿として残す（新しい稿を作ってから書き換える）
async function reAddSite(site, pick, src, kept, empty) {
  if (pick === 'keep') {
    if (empty.length) await copyAllEpisodes(src, site, empty);
    return;
  }
  const now = new Date().toISOString();
  for (const ep of kept) {
    await raiseEdition(ep, site);
    ep.drafts[site] = format.emptyDraft();
    ep.siteUpdatedAt = { ...(ep.siteUpdatedAt || {}), [site]: now };
    ep.updatedAt = now;
  }
  if (pick === 'copy') await copyAllEpisodes(src, site, project.episodes);
  else toast(`${SITES[site].short}用の原稿を白紙にしました（${kept.length}話。前の原稿はひとつ前の稿に残っています）`);
}

async function copyAllEpisodes(from, to, eps) {
  const warnings = [];
  const now = new Date().toISOString();
  for (const ep of eps) {
    for (const f of DRAFT_FIELDS) {
      if (!siteSupports(to, f)) continue;
      const src = draftOf(ep, from)[f];
      if (!src) continue;
      const conv = convertText(from, to, src);
      mergeWarnings(warnings, conv.warnings);
      ep.drafts[to] = { ...draftOf(ep, to), [f]: conv.text };
    }
    // 短編のなろう版は話のタイトルがないので、作品タイトルを入れる
    if (project.shortStory && !ep.drafts[to].title && siteSupports(to, 'title')) ep.drafts[to].title = project.title || '';
    ep.siteUpdatedAt = { ...(ep.siteUpdatedAt || {}), [to]: now };
    // 話の更新日時も進める（バックアップの「変更あり」・更新日時の並べ替えに出るように。0.97）
    if (DRAFT_FIELDS.some((f) => draftOf(ep, to)[f])) ep.updatedAt = now;
  }
  toast(`${SITES[from].short}用の原稿を、${SITES[to].short}用に${eps.length}話コピーしました`
    + warnings.map((w) => `\n⚠ ${w.message}（${w.count}か所）`).join(''));
}

// 短編（v4）：1話だけの作品。なろうの短編は話のタイトルを持たないので、なろう用ではエピソードタイトルの欄を出さない
async function setShortStory(on) {
  if (on && project.episodes.length > 1) {
    toast(`短編にできるのは1話だけの作品です（今 ${project.episodes.length}話）`, true);
    $('short-story').checked = false;
    return;
  }
  project.shortStory = on;
  changed();
  applySite();
  renderEpisodeList();
}

// v3 までの作品を v4 にする前の状態を残す（読み込んだ元のデータのまま）
async function savePreMigrationVersion(raw) {
  const list = await versions.list(raw.id).catch(() => null);
  if (Array.isArray(list) && list.some((v) => v.premigration)) return;
  await versions.put({
    id: newVersionId(), kind: 'project', projectId: raw.id, name: 'データ形式更新前（自動）',
    memo: '3サイト対応（データ形式 v4）にする前の状態', auto: false, premigration: true, createdAt: new Date().toISOString(),
    chars: (raw.episodes || []).reduce((n, e) => n + countChars(draftOf(e, raw.site || 'narou').body).all, 0),
    episodes: (raw.episodes || []).length,
    data: structuredClone(raw),
  });
}

// ---------- 作品一覧 ----------

async function allProjects() {
  return (await db.all()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

// 新しい作品：メインの投稿サイトを選ぶ。カクヨムのときだけ、小見出しを使うかを確かめる（0.97）。
// 小見出しを使う作品はカクヨムだけの作品（なろう・アルファは章が1段だけ）。それ以外は3サイトとも使う（要らないサイトは後で外せる）
async function createProject() {
  await flush();
  const site = await choose('メインの投稿サイトは？', SITE_KEYS.map((s) => ({ value: s, label: SITES[s].label, primary: s === project.site })));
  if (!site) return;
  let sites = [...SITE_KEYS];
  if (site === 'kakuyomu') {
    const sub = await choose('小見出しを使いますか？\n使うと、カクヨムだけの作品になります。',
      [{ value: 'yes', label: '使う' }, { value: 'no', label: '使わない', primary: true }]);
    if (!sub) return;
    if (sub === 'yes') sites = ['kakuyomu'];
  }
  // 何も書いていない今の作品は、switchTo が一覧から外す
  await switchTo(newProject({ site, sites }));
  el.novelTitle.focus();
  toast('新しい作品を作成しました');
}

async function renderLibrary() {
  const list = $('library-list');
  list.replaceChildren();
  const projects = await allProjects();
  if (!projects.length) { list.append(li('empty', '作品がありません')); return; }
  for (const p of projects) {
    const current = p.id === project.id;
    const buttons = [];
    if (!current) buttons.push(button('開く', async () => { $('library-dialog').close(); await switchTo(p); }));
    buttons.push(button('削除', async () => {
      if (!(await confirmProjectDelete(p))) return;
      await db.remove(p.id);
      await versions.removeProject(p.id);
      if (current) {
        dirty = false;
        const next = (await allProjects())[0] || newProject();
        await db.put(next);
        showProject(next);
      }
      renderLibrary();
    }, 'danger'));
    const codes = [p.narouNcode && `なろう ${p.narouNcode}`, p.kakuyomuWorkId && `カクヨム ${p.kakuyomuWorkId}`, p.alphaWorkId && `アルファ ${p.alphaWorkId}`].filter(Boolean);
    const meta = `${p.episodes.length}話 ・ 本文 ${totalChars(p).toLocaleString()}字 ・ ${fmtTime(p.updatedAt)}${codes.length ? ' ・ ' + codes.join('・') : ''}`;
    list.append(listItem(p.title || '（無題）', meta, buttons, current));
  }
}

// 作品の削除は3段階で確認する（最後は作品名の入力）
async function confirmProjectDelete(p) {
  const n = normalize(p);
  const name = n.title || '無題';
  const vcount = await versions.count(p.id);
  if (!(await ask(`作品「${name}」をこの端末から削除しますか？`))) return false;
  if (!(await ask(`【2回目の確認】\n「${name}」の ${n.episodes.length}話・本文 ${totalChars(n).toLocaleString()}字、`
    + `プロット・世界観・用語・登場人物、変更履歴${vcount}件がすべて消えます。\n`
    + '（「作品」→「保存…」で保存したものや、サーバのバックアップファイルは残ります）\n本当に削除しますか？'))) return false;
  const word = n.title || '削除';
  const typed = await askText(`【最終確認】削除するには、${n.title ? '作品名' : '「削除」'}を正確に入力してください。\n${word}`, '', { ok: '削除する', danger: true });
  if (typed === null) return false;
  if (typed.trim() !== word) { toast('入力が一致しなかったので、削除しませんでした'); return false; }
  return true;
}

async function openLibrary() {
  await flush();
  await renderLibrary();
  $('library-dialog').showModal();
}

// 読み込んだ内容を端末の作品に入れる。同じ作品（タイトルと作成日時が同じ）があればそれを更新する
async function importContent(content, links = {}) {
  const projects = await allProjects();
  // 同じ作品か：① workId が一致 ② クラウドの同じファイル ③ タイトルと作成日時が一致（workId のない旧データ）
  const same = (content.workId && projects.find((p) => p.workId === content.workId))
    || projects.find((p) => Object.entries(links).some(([k, v]) => p.links?.[k] === v))
    || projects.find((p) => p.createdAt === content.createdAt && p.title === content.title);
  if (same) {
    // 以前の版で保存したファイル：この端末のカクヨムの原稿・作品情報・部は残す（0.97）
    if (content.legacyRaw) content = format.mergeLegacyProject(content.legacyRaw, normalize(same));
    const localNewer = content.updatedAt && same.updatedAt > content.updatedAt;
    if (localNewer && serialize(same) !== serialize({ ...same, ...content })
      && !(await ask('この端末の内容の方が新しいようです。\n読み込んだ内容で上書きしますか？\n（「キャンセル」で端末の内容を開きます）'))) {
      return { ...same, links: { ...same.links, ...links } };
    }
    return normalize({ ...same, ...content, id: same.id, links: { ...same.links, ...links } });
  }
  if (isEmptyProject(project) && !Object.keys(project.links || {}).length) {
    return normalize({ ...content, id: project.id, links });
  }
  return normalize({ ...newProject(), ...content, links });
}

// ---------- ローカルファイル ----------

// ---------- 保存先の選択（クラウド／この端末・その他） ----------
// クラウドは「設定」→「クラウド」で選んだ1つ（Google ドライブか OneDrive）。
// 設定（端末ごと）：'ask' 毎回選ぶ（既定）／'cloud' クラウドを優先／'local' この端末・その他を優先
// クラウドを設定していない端末では、選ぶ画面を出さずに「この端末・その他」にする。
// （以前の版の 'gdrive' は 'cloud' として読む）
const DEST_KEY = 'file.destination';
const oldCloud = (v) => (v === 'gdrive' ? 'cloud' : v);

// 「ファイル」で使えるクラウド（選んだクラウドに ID を入れてあれば）
function driveProvider() {
  const p = activeProvider();
  return p?.isConfigured() && p.save ? p : null;
}
const cloudName = () => activeProvider()?.label || 'クラウド';
const cloudDestinationLabel = () => cloudName(); // 0.81：ボタン・選択肢は名前だけ（説明は付けない）

// 「ファイル」タブの設定が「だけを使う」なら選ぶ画面を出さず、そのまま返す（すぐにそれぞれの画面へ）
// force：設定にかかわらず選ぶ画面を出す（設定のほうを目立つボタンにする）
// only：選ぶ画面を出さず、その保存先だけを使う。0.78 から「ファイル」の開く・保存・インポート・エクスポートは only を付けず、この設定に従う
async function chooseDestination(kind, { force = false, only = '' } = {}) {
  if (only) return only;
  const p = driveProvider();
  const pref = oldCloud(prefs.get(DEST_KEY, 'ask'));
  if (!p) {
    // クラウドを使う設定なのに使えないときは、理由を伝えてから「この端末・その他」へ
    const sel = activeProvider();
    if (sel && pref !== 'local') toast(`${sel.label}の接続IDが未設定のため、この端末・その他を使います（「設定」→「クラウド」で設定できます）`);
    return 'local';
  }
  if (pref !== 'ask' && !force) return pref;
  const last = pref !== 'ask' ? pref : oldCloud(prefs.get('file.lastDestination', 'local'));
  const drive = { value: 'cloud', label: cloudDestinationLabel(), primary: last === 'cloud' };
  // 「この端末・その他」は、端末のファイル選択（保存）画面で、場所もファイルも自由に選べる
  const local = { value: 'local', label: 'この端末・その他', primary: last !== 'cloud' };
  // 前回使ったほうを右端（目立つボタン）に置く
  const r = await choose(kind === 'open' ? 'どこから開きますか？' : 'どこに保存しますか？', last === 'cloud' ? [local, drive] : [drive, local]);
  if (r) prefs.set('file.lastDestination', r);
  return r;
}

// ファイルの種類：json（AYATUZURI のファイル）／txt（プレーンテキスト）
const FILE_KINDS = {
  json: { ext: '.json', mime: 'application/json', types: WORK_TYPES },
  // バックアップ：開くときは前の版の .json も出す（中身は開いたあとに見分ける）
  backup: { ext: ARCHIVE_EXT, exts: [ARCHIVE_EXT, '.json'], mime: ARCHIVE_MIME, types: BACKUP_TYPES, deferred: true },
  txt: { ext: '.txt', mime: 'text/plain', types: TEXT_TYPES },
  // TXT インポート：TXT と ZIP を、文字にせずそのまま読む（文字コードはインポートの画面で判定する）
  import: { ext: '.txt', exts: ['.txt', '.zip'], bytes: true },
};

// ---------- クラウドの画面（エディター内のフォルダ選択。Google ドライブ・OneDrive 共通） ----------
// iPhone・iPad でも、クラウドのフォルダをたどって選び、その場で新しいフォルダを作れる。
// フォルダの読み方はサービスごと：Google ドライブは全部を一度に（folders）、OneDrive は開くたびに（childFolders）。
//
// mode: 'save'   … ファイル名を入れて、このフォルダに保存（一覧のファイルを押すと上書き）
//       'open'   … フォルダをたどって、ファイルを選ぶ
//       'folder' … フォルダを選ぶ（「クラウド」タブの保存先フォルダ・自動バックアップのフォルダ）
// 戻り値: save → { type: 'cloud', label, id, name }／'local'（この端末・その他を選び直した）／null
//         open → { id, name }／'local'／null
//         folder → { id, name }／null
let driveUi = null; // { p, mode, kind, text, workId, resolve, folders, byId, cur, lazy, loaded }

const hasExt = (name, kind) => (FILE_KINDS[kind].exts || [FILE_KINDS[kind].ext]).some((ext) => name.toLowerCase().endsWith(ext));
// 前回開いたフォルダ（サービスごと。Google ドライブは以前の版と同じ gdrive.lastFolder）
const lastFolderKey = (p) => `${p.id}.lastFolder`;

function driveBrowse({ p, mode, kind = 'json', title, name = '', text = '', workId = '' }) {
  return new Promise((resolve) => {
    driveUi = { p, mode, kind, text, workId, resolve, folders: null, byId: new Map(), cur: null, lazy: !p.folders, loaded: new Set() };
    $('drive-title').textContent = title;
    $('drive-name').value = name;
    $('drive-name-row').hidden = mode !== 'save';
    $('drive-ok').hidden = mode === 'open';
    $('drive-ok').textContent = mode === 'folder' ? 'このフォルダにする' : '保存';
    $('drive-local').hidden = mode === 'folder';
    $('drive-local').textContent = mode === 'open' ? 'この端末・その他から開く…' : 'この端末・その他に保存…';
    $('drive-dialog').showModal();
    withBusy('一覧を読み込み中…', loadDriveFolders).catch((e) => { finishDrive(null); fail(e); });
  });
}

// 開くたびに読むサービス：そのフォルダの中のフォルダを読んでおく（一番上は null）
async function ensureDriveChildren(ui, id) {
  if (!ui.lazy || ui.loaded.has(id ?? '')) return;
  const subs = await ui.p.childFolders(id);
  for (const f of subs) {
    if (!ui.byId.has(f.id)) { ui.folders.push(f); ui.byId.set(f.id, f); }
  }
  ui.loaded.add(id ?? '');
}

function finishDrive(result) {
  const ui = driveUi;
  driveUi = null;
  if ($('drive-dialog').open) $('drive-dialog').close();
  ui?.resolve(result);
}

// フォルダの一覧を読み、最初に開くフォルダを決める（前回のフォルダ → 保存先フォルダ → 一番上）
async function loadDriveFolders() {
  const ui = driveUi;
  const list = $('drive-list');
  $('drive-path').replaceChildren();
  // ログイン画面は、押したとき以外は出せない（iPhone・iPad）。ログインしていなければボタンを出す
  if (!ui.p.canSaveSilently()) {
    list.replaceChildren(listItem('フォルダを見るには、ログインが必要です', '', [
      button('ログインして続ける', async () => { await ui.p.signIn(); if (driveUi === ui) await withBusy('一覧を読み込み中…', loadDriveFolders); }),
    ]));
    $('drive-ok').disabled = true;
    return;
  }
  list.replaceChildren(li('empty', '読み込み中…'));
  const home = await ui.p.defaultFolderId().catch(() => null);
  const last = prefs.get(lastFolderKey(ui.p), null);
  if (ui.lazy) {
    // 前回のフォルダ → 保存先フォルダ → 一番上。そのフォルダまでの並びを読んでおく（消されていれば次の候補）
    ui.folders = [];
    ui.byId = new Map();
    let start = null;
    for (const id of [last, home]) {
      if (!id) continue;
      const path = await ui.p.folderPath(id).catch(() => null);
      if (driveUi !== ui) return;
      if (path?.length) {
        for (const f of path) if (!ui.byId.has(f.id)) { ui.folders.push(f); ui.byId.set(f.id, f); }
        start = id;
        break;
      }
    }
    await ensureDriveChildren(ui, null);
    if (start) await ensureDriveChildren(ui, start);
    if (driveUi !== ui) return;
    ui.cur = start;
    await renderDrive();
    return;
  }
  const folders = await ui.p.folders();
  if (driveUi !== ui) return;
  ui.folders = folders;
  ui.byId = new Map(folders.map((f) => [f.id, f]));
  ui.cur = [last, home].find((id) => id && ui.byId.has(id)) || null;
  await renderDrive();
}

// 見えるフォルダの中での親（親が見えないフォルダは一番上に並べる）
function driveParent(f) {
  return (f?.parents || []).find((id) => driveUi.byId.has(id)) || null;
}

function drivePath(id) {
  const path = [];
  for (let f = driveUi.byId.get(id); f; f = driveUi.byId.get(driveParent(f))) {
    path.unshift(f);
    if (path.length > 30) break;
  }
  return path;
}

function goDriveFolder(id) {
  const ui = driveUi;
  if (!ui) return;
  ui.cur = id;
  if (ui.lazy && !ui.loaded.has(id ?? '')) $('drive-list').replaceChildren(li('empty', '読み込み中…'));
  withBusy('一覧を読み込み中…', async () => {
    await ensureDriveChildren(ui, id);
    if (driveUi === ui) await renderDrive();
  }).catch(fail);
}

async function renderDrive() {
  const ui = driveUi;
  if (!ui) return;
  // 場所（パンくず）
  const path = $('drive-path');
  const crumbs = [{ id: null, name: ui.p.rootName || ui.p.label }, ...drivePath(ui.cur)];
  path.replaceChildren();
  crumbs.forEach((c, i) => {
    if (i) path.append(Object.assign(document.createElement('span'), { className: 'sep', textContent: '▸' }));
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: c.name, disabled: i === crumbs.length - 1 });
    b.addEventListener('click', () => goDriveFolder(c.id));
    path.append(b);
  });
  $('drive-up').disabled = !ui.cur;
  $('drive-ok').disabled = !ui.cur; // 一番上（マイドライブ直下の一覧）ではフォルダを選んでもらう

  const list = $('drive-list');
  list.replaceChildren();
  const subs = ui.folders.filter((f) => driveParent(f) === ui.cur).sort((a, b) => collator.compare(a.name, b.name));
  for (const f of subs) {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'drive-folder' });
    b.append('📁 ', Object.assign(document.createElement('span'), { textContent: f.name }), Object.assign(document.createElement('span'), { className: 'go', textContent: '▸' }));
    b.addEventListener('click', () => goDriveFolder(f.id));
    const item = document.createElement('li');
    item.append(b);
    list.append(item);
  }
  if (ui.mode !== 'folder' && ui.cur) {
    let files = [];
    try {
      files = (await ui.p.filesIn(ui.cur)).filter((f) => hasExt(f.name, ui.kind));
    } catch (e) {
      list.append(li('empty', 'ファイルを読み込めませんでした：' + e.message));
    }
    if (driveUi !== ui) return;
    for (const f of files) {
      // 最初から強調するボタンは置かない（押したボタンだけを処理中の色にする）
      const act = Object.assign(document.createElement('button'), { type: 'button', textContent: ui.mode === 'open' ? '開く' : '上書き', className: ui.mode === 'open' ? '' : 'danger' });
      act.addEventListener('click', () => (ui.mode === 'open'
        // 開く：読み込みが済んでから画面を閉じる（失敗したら画面に理由を出す）
        ? (FILE_KINDS[ui.kind].deferred
          ? Promise.resolve(finishDrive({ id: f.id, name: f.name, provider: ui.p }))
          : runTask('load', () => (FILE_KINDS[ui.kind].bytes ? ui.p.loadBytes(f.id) : ui.p.load(f.id)), { button: act, dialog: $('drive-dialog'), busy: 'ファイルを読み込み中…', done: null, closeOnSuccess: false })
          .then((data) => {
            if (typeof data === 'string') finishDrive({ id: f.id, name: f.name, text: data });
            else if (data instanceof ArrayBuffer) finishDrive({ id: f.id, name: f.name, bytes: data });
          }))
        : ask(`「${f.name}」を、今の内容で上書きしますか？\n（前の内容は ${ui.p.label} の版の履歴から戻せます）`, { ok: '上書きする' })
          .then((yes) => (yes ? runDriveSave(f.name, f.id, act) : null))).catch(fail));
      list.append(listItem(f.name, '更新 ' + fmtTime(f.modifiedTime), [act]));
    }
  }
  if (!list.children.length) {
    list.append(li('empty', ui.cur ? (ui.mode === 'open' ? 'このフォルダには開けるファイルがありません' : 'このフォルダは空です') : '見えるフォルダがありません。「＋ 新しいフォルダ」で作ってください'));
  }
}

async function newDriveFolder() {
  const ui = driveUi;
  if (!ui) return;
  const name = await askText(`新しいフォルダの名前（${ui.cur ? `「${ui.byId.get(ui.cur).name}」の中` : `${ui.p.rootName || ui.p.label}の直下`}に作ります）`, '小説');
  if (!name || !name.trim() || driveUi !== ui) return;
  // 同じ場所に同じ名前のフォルダがあれば、作らずにそれを開く（同じ名前のフォルダが並ばないように）
  const f = await ui.p.makeFolder(name.trim(), ui.cur);
  if (!ui.byId.has(f.id)) {
    // 開くたびに読むサービスでは、親が一番上でも一覧の上に並ぶよう、親を今のフォルダにそろえる
    const entry = ui.lazy ? { ...f, parents: ui.cur ? [ui.cur] : [] } : f;
    ui.folders.push(entry);
    ui.byId.set(f.id, entry);
  }
  goDriveFolder(f.id);
  toast(f.existed ? `同じ名前のフォルダ「${f.name}」が既にあるので、それを開きました` : `フォルダ「${f.name}」を作りました`);
}

// 「このフォルダに保存」「このフォルダにする」
async function driveOk() {
  const ui = driveUi;
  if (!ui?.cur) return;
  prefs.set(lastFolderKey(ui.p), ui.cur);
  if (ui.mode === 'folder') { const f = ui.byId.get(ui.cur); finishDrive({ id: f.id, name: f.name }); return; }
  if (ui.mode === 'save') await runDriveSave($('drive-name').value, null, $('drive-ok'));
}

// 通信が途中で切れたなどで結果が分からないとき、保存先に実際にファイルができたかを確かめる。
// できていれば成功とする（保存できているのに「失敗」と出さないため）
async function confirmCloudSaved(p, folderId, name, startedAt) {
  setBusyMessage('処理結果を確認しています…');
  try {
    const files = await p.filesIn(folderId);
    const hit = files.find((f) => f.name === name && (!f.modifiedTime || Date.parse(f.modifiedTime) >= startedAt - 120_000));
    return hit || null;
  } catch {
    return null;
  }
}

async function runDriveSave(name, fileId = null, btn = $('drive-ok')) {
  const ui = driveUi;
  if (!ui || !ui.cur) return;
  let finalName = name.trim() || 'untitled';
  if (!hasExt(finalName, ui.kind)) finalName += FILE_KINDS[ui.kind].ext;
  const saved = await runTask('save', async () => {
    const startedAt = Date.now();
    try {
      // 戻り値は ID（Google ドライブ）か { id, name }（OneDrive。同じ名前があって番号を付けたときは、その名前）
      return await ui.p.save(ui.text, finalName, fileId, { workId: ui.workId, mime: FILE_KINDS[ui.kind].mime, folderId: ui.cur });
    } catch (e) {
      if (e?.name === 'NeedLoginError') throw e;
      const hit = await confirmCloudSaved(ui.p, ui.cur, finalName, startedAt);
      if (hit) return { id: hit.id, name: hit.name };
      throw e;
    }
  }, { button: btn, dialog: $('drive-dialog'), busy: ui.busyText || '保存中…', done: null, closeOnSuccess: false });
  if (saved === null || saved === false) return; // 失敗：画面は開いたまま（理由は画面に出ている）
  prefs.set(lastFolderKey(ui.p), ui.cur);
  prefs.set('file.lastDestination', 'cloud');
  finishDrive({ type: 'cloud', label: ui.p.label, id: saved?.id ?? saved, name: saved?.name || finalName });
}

// 保存・開くで使う入口（前の版からの名前）。busyText：書き込む間に出す文言（「バックアップ作成中…」など）
async function openDriveSave({ p, title, name, text, workId = '', kind = 'json', busyText = '' }) {
  const r = driveBrowse({ p, mode: 'save', kind, title, name, text, workId });
  if (driveUi) driveUi.busyText = busyText;
  return r;
}

function pickDriveFile(p, title, kind = 'json') {
  return driveBrowse({ p, mode: 'open', kind, title });
}

/**
 * 保存先を選んで保存する（クラウド／この端末・その他）。設定の「ファイル」タブに従う。
 * title：クラウドの画面の見出し（「（全体：すべての作品）」など。前に「○○に保存」を付ける）
 * 戻り値: { type: 'cloud', label, id, name }／{ type: 'local', handle, how, name }／null（やめた）
 */
async function saveTextTo(text, name, { title, force = false, only = '', workId = '', kind = 'json', busyText = '保存中…' } = {}) {
  const dest = await chooseDestination('save', { force, only });
  let where = dest;
  if (dest === 'cloud') {
    const r = await openDriveSave({ p: driveProvider(), title, name, text, workId, kind, busyText });
    if (r !== 'local') return r;
    where = 'local';
  }
  if (where !== 'local') return null;
  // iPhone・iPad では共有メニューが出るので、「"ファイル"に保存」を選んでもらう
  if (localFile.saveMethod === 'share') toast('共有メニューが開きます。「"ファイル"に保存」を選ぶと、保存先（iCloud Drive・OneDrive など）を選べます');
  // 保存先を選んだあと、実際に書き込む間だけ処理中の文言を出す
  // iPhone では、大きいファイルを作っている間に「押した直後」の扱いが切れ、共有メニューを出せないことがある。
  // そのときは、もう一度押してもらってから共有メニューを出す
  const askTap = () => ask('保存するファイルの準備ができました。\n下のボタンを押すと共有メニューが開きます（「"ファイル"に保存」を選んでください）。', { ok: '共有メニューを開く' });
  const r = await localFile.saveAs(text, name, FILE_KINDS[kind].types, FILE_KINDS[kind].mime, (write) => withBusy(busyText, write), askTap);
  if (!r) return null;
  prefs.set('file.lastDestination', 'local');
  return typeof r === 'string' ? { type: 'local', handle: null, how: r, name } : { type: 'local', handle: r, how: 'picker', name: r.name };
}

// 保存が終わったときの知らせ。head：完了の文言（「保存が完了しました」「バックアップを作成しました」）
// ダウンロード・共有メニューは、ブラウザーの外で保存されるため「完了」とは言わず、確かめ方を伝える
function savedMessage(r, what, head = '保存が完了しました') {
  if (r.type === 'cloud') return `${head}\n${what}：${r.label} の「${r.name}」`;
  if (r.how === 'downloaded') return `${what}をダウンロードとして書き出しました（「ダウンロード」フォルダを確かめてください）`;
  if (r.how === 'shared') return `${what}を共有メニューに渡しました（選んだ保存先に保存されたか確かめてください）`;
  return `${head}\n${what}：「${r.name}」`;
}

/**
 * 保存先を選んで開く（「どこから開きますか？」。設定の「ファイル」タブに従う）。kind: 'json'／'txt'
 * 戻り値: { text, name, source: 'cloud'|'local', id?, handle?, file? }／null
 */
async function openFrom(title, { force = false, only = '', kind = 'json' } = {}) {
  const dest = await chooseDestination('open', { force, only });
  let where = dest;
  if (dest === 'cloud') {
    const p = driveProvider();
    const f = await pickDriveFile(p, title, kind);
    // クラウドの画面の「開く」で、読み込みが済んでから画面を閉じている（f.text）
    if (f && f !== 'local') {
      if (kind === 'backup') return { name: f.name, source: 'cloud', id: f.id, provider: p };
      return { text: f.text ?? await withBusy('ファイルを読み込み中…', () => p.load(f.id)), name: f.name, source: 'cloud', id: f.id };
    }
    if (f !== 'local') return null;
    where = 'local'; // 「この端末・その他から開く」を選び直した
  }
  if (where !== 'local') return null;
  const r = await localFile.open(kind, (file) => kind === 'backup' ? null : withBusy('ファイルを読み込み中…', () => file.text()));
  return r ? { ...r, source: 'local' } : null;
}

function archiveSource(src) {
  if (src?.file) return archiveSourceFromBlob(src.file);
  if (src?.provider && src.id) return { readRange: (start, end) => src.provider.loadRange(src.id, start, end) };
  if (src?.syncEntry) return syncSource(src.syncEntry);
  throw new Error('バックアップの読み込み元を開けません');
}

// 選んだバックアップを、新しい形式なら索引だけ、前の版の .json なら中身を読む。
// 戻り値：{ archive }（索引を開いたもの）／{ text }（前の版の .json）
async function openBackupSource(src) {
  const source = archiveSource(src);
  if (await withBusy('ファイルの種類を確認中…', () => isArchiveSource(source))) {
    return { archive: await withBusy('バックアップの索引を確認中…', () => openArchive(source)) };
  }
  const text = await withBusy('ファイルを読み込み中…', () => (src.file ? src.file.text()
    : src.provider ? src.provider.load(src.id)
      : sync.read(src.syncEntry)));
  return { text };
}

// ---------- 全体（すべての作品・ひな型・設定を1ファイルに） ----------
// 「ファイル」は、明示的に好きな場所・名前で保存する／開くときだけに使う（上書き保存は「保存」ボタン＝自動バックアップ）

async function allSaveAs({ force = false } = {}) {
  await flush();
  const made = await withBusy('バックアップを準備中…', () => makeArchive({ environment: true, scope: 'all', reason: 'manual-pack', appVersion: APP_VERSION, device: { prefix: sync.prefix(), id: sync.deviceId() } }));
  const name = packFileName(made.pack, { device: sync.prefix() }).replace(/\.json$/i, ARCHIVE_EXT);
  const r = await saveTextTo(made.blob, name, { title: `${cloudName()}に保存（全体：すべての作品）`, force, kind: 'backup' });
  if (!r) return;
  prefs.set('lastBackupAt', new Date().toISOString());
  toast(savedMessage(r, `全体（${made.pack.items.length}作品・環境設定）`));
}

// 新しい形式（.ayabackup）のほか、前の版の全体バックアップ・バックアップパック・「作品1つ」の .json も開ける
async function allOpen({ force = false } = {}) {
  const src = await openFrom('バックアップを開く', { force, kind: 'backup' });
  if (!src) return;
  const opened = await openBackupSource(src);
  if (opened.archive) { renderBackupInspection(opened.archive, src.name); return; }
  const { text } = opened;
  if (isEpisodeFile(text)) { toast('エピソードのファイルです。「作品」→ エピソードの「開く」で開いてください', true); return; }
  if (isBackup(text)) { openRestoreDialog(text, src.name); return; }
  if (isPack(text)) { await inspectBackupText(text, src.name); return; }
  await withBusy('読み込み中…', async () => switchTo(await importContent(parse(text, src.name))));
  returnToEditor();
  toast(`読み込みが完了しました\n「${src.name}」を作品として開きました`);
}

// ---------- 選択式バックアップパック ----------

let inspectedBackup = null; // { pack, name, acknowledge }。acknowledge は選択時点で一覧にあった最新バックアップ

function episodeDisplayName(p, ep, i) {
  return `${i + 1}. ${episodeName(ep, p.site)}（${countChars(draftOf(ep, p.site).body).all.toLocaleString()}字・${fmtTime(ep.updatedAt)}）`;
}

// ---------- 前に保存したときからの変更（バックアップパック・「ファイル」の保存の初期表示に使う） ----------
// prefs 'sync.savedState' = { env: 印, works: { [workId]: { mat: 作品情報の印, eps: { [エピソードの id]: updatedAt } } } }
// この端末で、バックアップパック・「ファイル」の保存・自動バックアップが保存できたときに記録する（端末ごとの記録）
function savedState() {
  const s = prefs.get('sync.savedState', null);
  return s && typeof s === 'object' ? { env: s.env || '', works: s.works || {} } : { env: '', works: {} };
}

// 保存できたパックの中身を「保存済み」として記録する。projects：今の作品（作品情報の印は今の内容から作る）
function recordSaved(pack, projects) {
  const s = savedState();
  if (pack.environment) s.env = environmentSignature();
  const byWork = new Map(projects.map((p) => [p.workId, p]));
  for (const item of pack.items || []) {
    const workId = item.project?.workId || item.project?.id;
    const p = byWork.get(workId);
    if (!p) continue;
    const w = s.works[workId] || (s.works[workId] = { mat: '', eps: {} });
    w.eps = w.eps || {};
    if (item.type === 'project' || item.type === 'materials') w.mat = materialsSignature(p);
    const eps = item.type === 'project' ? p.episodes : item.type === 'episode' ? p.episodes.filter((e) => e.id === item.episode?.id) : [];
    for (const ep of eps) w.eps[ep.id] = ep.updatedAt || '';
  }
  prefs.set('sync.savedState', s);
}

// 今の作品のうち、前に保存したときから変わったもの：{ env, works: Map(workId → { mat, eps: Set(id) }) }
function unsavedChanges(projects) {
  const s = savedState();
  const works = new Map();
  for (const p of projects) {
    const w = s.works[p.workId] || { mat: '', eps: {} };
    const mat = w.mat !== materialsSignature(p);
    const eps = new Set(p.episodes.filter((ep) => (w.eps || {})[ep.id] !== (ep.updatedAt || '')).map((ep) => ep.id));
    if (mat || eps.size) works.set(p.workId, { mat, eps });
  }
  return { env: s.env !== environmentSignature(), works };
}

// 「エピソードを選ぶ」の一覧：作品ごとに「作品情報も含む」とエピソード。変更のあったものに印を付ける
function renderPackEpisodes(projects, changes, { checkChanged = true } = {}) {
  const box = $('backup-pack-episodes');
  box.replaceChildren();
  const ordered = [...projects].sort((a, b) => (b.id === project.id) - (a.id === project.id));
  const tag = (on) => (on ? Object.assign(document.createElement('span'), { className: 'changed-tag', textContent: '変更あり' }) : '');
  for (const p of ordered) {
    const ch = changes.works.get(p.workId);
    const group = Object.assign(document.createElement('details'), { className: 'pack-work', open: p.id === project.id || !!ch });
    const summary = document.createElement('summary');
    summary.append(Object.assign(document.createElement('span'), { className: 'pack-work-title', textContent: p.title || '無題' }), tag(!!ch));
    group.append(summary);
    const check = (value, text, changed) => {
      const input = Object.assign(document.createElement('input'), { type: 'checkbox', value, checked: checkChanged && changed });
      input.dataset.changed = changed ? '1' : '';
      const label = document.createElement('label');
      label.append(input, document.createTextNode(text), tag(changed));
      return label;
    };
    const mat = check(`mat|${p.id}`, '作品情報も含む', !!ch?.mat);
    mat.classList.add('pack-materials');
    mat.title = 'あらすじ・全体プロット・章・世界観／用語・登場人物・メモ';
    group.append(mat);
    p.episodes.forEach((ep, i) => group.append(check(`ep|${p.id}|${ep.id}`, episodeDisplayName(p, ep, i), !!ch?.eps.has(ep.id))));
    box.append(group);
  }
}

// 「エピソードを選ぶ」で選んだもの → makePack の targets（作品ごと）
function packTargets() {
  const map = new Map();
  for (const input of $('backup-pack-episodes').querySelectorAll('input:checked')) {
    const [kind, projectId, episodeId] = input.value.split('|');
    if (!map.has(projectId)) map.set(projectId, { projectId, episodeIds: [], materials: false });
    if (kind === 'mat') map.get(projectId).materials = true;
    else map.get(projectId).episodeIds.push(episodeId);
  }
  return [...map.values()];
}


// バックアップパックの画面は二つの使い方で共通：
//   'pack' … 「バックアップパックを作成」。自動バックアップの保存先フォルダに、決まった名前で置く（ほかの端末に更新として知らせが出る）
//   'file' … 「ファイル」→「保存」。中身・形式は同じで、保存先と名前を自分で決める
let packFormProjects = [];
let packMode = 'pack';
let packNameEdited = false;
function packPreview() {
  const form = $('backup-pack-form');
  const scope = form.elements.scope.value;
  const includeNovel = form.elements.includeNovel.checked;
  const env = form.elements.environment.checked;
  const p = packFormProjects.find((x) => x.id === form.elements.project.value);
  const targets = scope === 'episodes' ? packTargets() : [];
  const items = !includeNovel ? [] : scope === 'all' ? packFormProjects.map((x) => ({ type: 'project', project: x }))
    : scope === 'project' ? (p ? [{ type: 'project', project: p }] : [])
      : targets.flatMap((t) => {
        const tp = packFormProjects.find((x) => x.id === t.projectId);
        if (!tp) return [];
        return [...(t.materials ? [{ type: 'materials', project: tp }] : []),
          ...tp.episodes.map((ep, order) => ({ type: 'episode', project: tp, order, episode: ep })).filter((x) => t.episodeIds.includes(x.episode.id))];
      });
  return { env, includeNovel, scope, items, targets };
}

function updatePackForm() {
  const form = $('backup-pack-form');
  const { env, includeNovel, scope, items } = packPreview();
  // 「小説を含める」を外したら、範囲の選択は見た目でも押せなくする（選んでいた範囲は残しておき、付け直すと元に戻る）
  $('backup-pack-novel-data').disabled = !includeNovel;
  $('backup-pack-project-row').hidden = scope !== 'project';
  $('backup-pack-custom').hidden = scope !== 'episodes';
  const hasNovel = includeNovel && items.length > 0;
  const has = env || hasNovel;
  $('backup-pack-save').disabled = !has;
  $('backup-pack-validation').textContent = has ? ''
    : !env && !includeNovel ? '「環境設定を含める」「小説を含める」のどちらかを選んでください。' : '保存するエピソードか「作品情報も含む」を一つ以上選んでください。';
  // ファイル名（パックは作成した時刻で決まる。ファイルの保存では、自分で変えられる）
  const name = has
    ? packFileName({ environment: env ? { prefs: { x: 1 } } : null, items, meta: { scope: items.length ? (scope === 'episodes' ? 'targets' : scope) : null }, reason: 'manual-pack', createdAt: new Date().toISOString() }, { device: sync.prefix() }).replace(/\.json$/i, ARCHIVE_EXT)
    : '';
  $('backup-pack-name').textContent = name || '—';
  if (packMode === 'file' && !packNameEdited) form.elements.fileName.value = name;
}

async function openPackDialog(mode = 'pack') {
  await flush();
  packMode = mode;
  packNameEdited = false;
  const form = $('backup-pack-form');
  const projects = await allProjects();
  packFormProjects = projects;
  const changes = unsavedChanges(projects);
  form.elements.project.replaceChildren(...projects.map((p) => new Option(p.title || '無題', p.id)));
  form.elements.project.value = project.id;
  // 初期表示：前に保存したときから変わったもの（環境設定・作品情報・エピソード）にチェックを付ける。
  // 小説に変更がなければ、今の作品の「作品全体」
  form.elements.environment.checked = changes.env;
  $('backup-pack-env-changed').textContent = changes.env ? '変更あり' : '';
  form.elements.includeNovel.checked = changes.works.size > 0 || !changes.env;
  form.elements.scope.value = changes.works.size ? 'episodes' : 'project';
  form.elements.autoTargets.checked = true;
  renderPackEpisodes(projects, changes);
  $('backup-pack-heading').textContent = mode === 'file' ? 'ファイルに保存' : 'バックアップパックを作成';
  $('backup-pack-lead').textContent = '';
  $('backup-pack-file-row').hidden = mode !== 'file';
  $('backup-pack-name-row').hidden = mode === 'file';
  // 0.79：「ファイル」→「保存」で保存先が「両方を使う」なら、押すと保存先を選ぶ画面が出るので「保存先を選ぶ」
  const askWhere = mode === 'file' && !!driveProvider() && oldCloud(prefs.get(DEST_KEY, 'ask')) === 'ask';
  $('backup-pack-save').textContent = askWhere ? '保存先を選ぶ' : '保存';
  setTaskError($('backup-pack-dialog'), '');
  updatePackForm();
  $('backup-pack-dialog').showModal();
}

function openBackupPackCreate() { return openPackDialog('pack'); }

// 「保存」：パックは自動バックアップの保存先へ、ファイルは保存先を選んで保存する。保存が終わるまで画面は閉じない
async function createBackupPack(btn = $('backup-pack-save')) {
  const form = $('backup-pack-form');
  const dialog = $('backup-pack-dialog');
  const mode = packMode;
  if (mode === 'pack' && sync.getState() !== 'on') {
    setTaskError(dialog, '自動バックアップの保存先が使えません。「設定」→「バックアップ」で保存先とフォルダを確かめてください（好きな場所に保存するときは「作品」→「保存…」）');
    return false;
  }
  const saved = await runTask('backup', async () => {
    for (const site of project.sites) {
      const state = await ensureEdition(episode(), site);
      await storeEdition(episode(), site, state.cur);
    }
    await flush();
    const { scope, includeNovel, targets } = packPreview();
    const plan = {
      environment: form.elements.environment.checked,
      scope: !includeNovel ? 'none' : scope === 'episodes' ? 'targets' : scope,
      projectId: form.elements.project.value,
      targets,
      reason: 'manual-pack', appVersion: APP_VERSION,
      device: { prefix: sync.prefix(), id: sync.deviceId() },
    };
    // 全作品などの大きいパックは、作るだけで時間がかかる（iPhone では数十秒のことも）。その間も処理中と分かるようにする
    const made = await withBusy('バックアップを準備中…（項目ごとに圧縮しています。ほかのアプリに切り替えないでください）', () => makeArchive(plan));
    let r;
    if (mode === 'pack') {
      // 自動バックアップと同じフォルダへ。ほかのバックアップが動いていれば、終わってから順に保存する
      const name = packFileName(made.pack, { device: sync.prefix() }).replace(/\.json$/i, ARCHIVE_EXT);
      const done = await withBusy('バックアップ作成中…', () => sync.savePack(name, made.blob));
      r = { type: 'pack', name: done.name, folder: done.folder };
    } else {
      let name = form.elements.fileName.value.trim() || packFileName(made.pack, { device: sync.prefix() }).replace(/\.json$/i, ARCHIVE_EXT);
      if (!name.toLowerCase().endsWith(ARCHIVE_EXT)) name += ARCHIVE_EXT;
      // 「ファイル」→「保存」：この端末・その他の好きな場所へ（クラウドはバックアップの画面で）
      r = await saveTextTo(made.blob, name, { title: `${cloudName()}に保存（あや綴りバックアップ）`, kind: 'backup', busyText: '保存中…' });
      if (!r) return false; // 保存先を選ぶ画面を閉じた（やめた）
    }
    recordSaved(made.pack, await allProjects());
    if (scope === 'episodes' && includeNovel && form.elements.autoTargets.checked) {
      const projects = await allProjects();
      prefs.set('sync.episodeTargets', targets.filter((t) => t.episodeIds.length)
        .map((t) => ({ workId: projects.find((p) => p.id === t.projectId)?.workId, episodeIds: t.episodeIds })).filter((t) => t.workId));
    }
    return { r, made };
  }, {
    button: btn, dialog, busy: false,
    done: ({ r, made }) => {
      const what = `${made.itemCount}項目${made.pack.environment ? '・環境設定' : ''}`;
      return r.type === 'pack' ? `バックアップを作成しました\n${r.folder ? `「${r.folder}」の` : ''}「${r.name}」（${what}）` : savedMessage(r, `ファイル（${what}）`);
    },
  });
  return saved;
}
// 新しい形式（.ayabackup）の項目は索引の見出しだけを持つ（本文などは読み込むときにその項目だけ展開する）
function archivedItemDetail(item) {
  if (item.type === 'project') {
    return [`作品全体：${item.project?.title || '無題'}`, `エピソード：${item.summary?.episodeCount || 0}話`, `稿：${item.summary?.versionCount || 0}件（作品全体の復元ポイントは含めません）`, `更新：${fmtTime(item.project?.updatedAt)}`].join('\n');
  }
  if (item.type === 'materials') return `作品資料：${item.project?.title || '無題'}\n中身は、読み込むときにこの項目だけを展開します。`;
  const ep = item.episode || {};
  return [`エピソード：${episodeName(ep)}`, `作品：${item.project?.title || '無題'}`, `所属章：${item.chapter?.title || '未分類'}`, `稿・履歴：${item.summary?.versionCount || 0}件`, '本文などは、読み込むときにこの項目だけを展開します。'].join('\n');
}

function itemDetail(item) {
  if (item.type === 'project') {
    const p = normalize(item.project);
    return [`作品全体：${p.title || '無題'}`, `エピソード：${p.episodes.length}話`, `本文：${totalChars(p).toLocaleString()}字`, `稿・履歴：${(item.versions || []).length}件`, `更新：${fmtTime(p.updatedAt)}`].join('\n');
  }
  if (item.type === 'materials') {
    const d = item.data || {};
    return [`作品資料：${item.project?.title || '無題'}`, `あらすじ：${d.synopsis ? 'あり' : 'なし'}`, `全体プロット：${(d.chapters || []).length}章${d.outlineRest ? '・以降あり' : ''}`, `世界観・用語：${d.world?.items?.length || 0}件`, `登場人物：${d.characters?.items?.length || 0}人`, `メモ：${(d.memos || []).some((m) => m.body) || d.projectMemo ? `あり（${(d.memos || []).length || 1}件）` : 'なし'}`].concat((d.foreshadows || []).length ? [`伏線：${d.foreshadows.length}件`] : []).join('\n');
  }
  const ep = item.episode || {};
  const sites = SITE_KEYS.filter((site) => LEGACY_SITES.includes(site) || (item.versions || []).some((v) => v.site === site) || draftOf(ep, site).body).map((site) => {
    const list = (item.versions || []).filter((v) => v.site === site);
    const d = draftOf(ep, site);
    return `${SITES[site].short}：${list.length}稿・本文 ${countChars(d.body).all.toLocaleString()}字`;
  });
  const preview = draftOf(ep, project?.site || 'narou').body.slice(0, 800);
  return [`エピソード：${episodeName(ep)}`, `作品：${item.project?.title || '無題'}`, `所属章：${item.chapter?.title || '未分類'}`, ...sites,
    `プロット：${ep.plot ? 'あり' : 'なし'}／フリーメモ：${ep.freeMemo ? 'あり' : 'なし'}／活動報告：${ep.report && Object.values(ep.report).some(Boolean) ? 'あり' : 'なし'}`,
    '', '本文の冒頭', preview || '（本文なし）'].join('\n');
}

// opened：新しい形式は openArchive の戻り値（{ pack, index, … }）、前の版の .json は { pack }（parseAnyBackup の結果）
function renderBackupInspection(opened, name = '', { acknowledge = null } = {}) {
  const pack = opened.pack;
  const archive = opened.index ? opened : null;
  inspectedBackup = { archive, pack, name, acknowledge };
  const s = packSummary(pack);
  const reason = { 'manual-pack': '手動バックアップパック', 'manual-episode': '上段の保存', 'auto-episode': 'サーバへの自動バックアップ', 'pre-restore': '復元前の保護' }[pack.reason] || pack.reason || '不明';
  const d = describePack(pack);
  $('backup-inspect-summary').textContent = `${name ? `ファイル：${name}\n` : ''}作成日時：${fmtTime(pack.createdAt)}\n作成方法：${reason}（${d.kind}）\n端末：${d.device}\n`
    + `環境：${d.environment}${pack.environment?.clientIdIncluded ? '（OAuth Client IDを含む）' : ''}・小説：${d.novel}・範囲：${d.scope}・作品：${d.project}・話：${d.episode}\n内容：${s.environment ? '環境設定・' : ''}${s.projects.length}作品・${s.episodes}選択エピソード`;
  $('backup-inspect-warning').textContent = pack.legacy ? '旧形式のバックアップです。内容を確認してから読み込んでください。' : '';
  const tree = $('backup-inspect-tree');
  tree.replaceChildren();
  const add = (key, label, detail, checked = true) => {
    const input = Object.assign(document.createElement('input'), { type: 'checkbox', value: key, checked });
    const row = document.createElement('label');
    row.append(input, document.createTextNode(label));
    row.addEventListener('click', () => { $('backup-inspect-detail').textContent = detail; });
    tree.append(row);
  };
  if (pack.environment) add('environment', '環境設定', (archive ? archiveEnvironmentSummary(pack) : environmentSummary(pack.environment)).join('\n') || '環境設定');
  // エピソードは、同じ作品の「作品全体」も入っているときだけ、最初はチェックを外す（作品全体にそのエピソードも入っているため）。
  // エピソードだけのパックで外していると、何も選ばれていない画面になり、「読み込む」を押しても何も起きないように見えていた
  const wholeWorks = new Set((pack.items || []).filter((x) => x.type === 'project').map((x) => x.project?.workId));
  for (const item of pack.items || []) {
    const label = item.type === 'project' ? `作品全体：${item.project?.title || '無題'}`
      : item.type === 'materials' ? `作品資料：${item.project?.title || '無題'}`
        : `エピソード：${item.project?.title || '無題'}／${episodeName(item.episode)}`;
    add(item.key, label, archive ? archivedItemDetail(item) : itemDetail(item), item.type !== 'episode' || !wholeWorks.has(item.project?.workId));
  }
  $('backup-inspect-detail').textContent = '項目を押すと詳細を表示します。チェックした項目だけを読み込めます。';
  $('backup-inspect-dialog').showModal();
}

// 前の版の .json（バックアップパック・全体バックアップ）
async function inspectBackupText(text, name = '', options = {}) {
  // 大きいファイルは中身を調べるのに時間がかかる（iPhone では止まったように見える）ので、処理中の表示を出す
  try { renderBackupInspection({ pack: await withBusy('バックアップの内容を確認中…', () => parseAnyBackup(text)) }, name, options); }
  catch (e) { await inform(`バックアップを確認できませんでした。\n${e.message}`); }
}

// 新しい形式（.ayabackup）も前の版の .json も、内容を確かめてから選んだものを読み込む
async function inspectBackupSource(src, options = {}) {
  let opened;
  try { opened = await openBackupSource(src); }
  catch (e) { await inform(`バックアップを確認できませんでした。\n${e.message}`); return; }
  if (opened.archive) renderBackupInspection(opened.archive, src.name, options);
  else await inspectBackupText(opened.text, src.name, options);
}

async function openBackupPackFile() {
  const src = await openFrom('バックアップパックを確認・読み込む', { kind: 'backup' });
  if (src) await inspectBackupSource(src);
}

// バックアップを読み込む前の備え（読み込みで変わる作品だけ）：
//   ・書きかけの原稿を今の稿にしまう（読み込んだあとも、この端末の稿として残るように）
//   ・作品ごとに復元ポイント「バックアップ読み込み前（自動）」を作る（自動では消えない）
//   ・端末全体の状態を「同期の前の状態」として残す（設定 → バックアップ の「同期の前の状態を書き出す」）
// light（0.97）：ほかの端末の最新の記録を取り込むとき。作品ごとの復元ポイントを「自動」として残し（古いものから自動で消える）、
// 端末全体の「同期の前の状態」は作らない（何度も取り込むので、そのたびに全作品をまとめると重い）
async function protectBeforeRestore(pack, selected, name = '', { light = false } = {}) {
  const keys = new Set(selected);
  const workIds = new Set((pack.items || []).filter((it) => keys.has(it.key))
    .map((it) => (it.type === 'project' ? it.project?.workId : it.project?.workId)).filter(Boolean));
  if (!workIds.size) return;
  const now = new Date();
  for (const p of await allProjects()) {
    if (!workIds.has(p.workId)) continue;
    for (const ep of p.episodes) {
      for (const site of SITE_KEYS) {
        const v = ep.editionIds?.[site] ? await versions.get(ep.editionIds[site]) : null;
        if (!v) continue;
        const data = editionData(draftOf(ep, site));
        if (JSON.stringify(editionData(v.data)) === JSON.stringify(data)) continue;
        await versions.put({ ...v, data, chars: countChars(data.body).all, updatedAt: ep.siteUpdatedAt?.[site] || now.toISOString() });
      }
    }
    await versions.put({
      id: newVersionId(), kind: 'project', projectId: p.id,
      name: light ? 'ほかの端末の更新を取り込む前（自動）' : 'バックアップ読み込み前（自動）',
      memo: `${now.toLocaleString('ja-JP')} に${name ? `「${name}」を` : 'バックアップを'}読み込む前の状態`,
      auto: light, createdAt: now.toISOString(), chars: totalChars(p), episodes: p.episodes.length,
      data: JSON.parse(serialize(p)).project,
    });
    if (light) await trimAutoVersions(p.id).catch(() => {});
  }
  if (light) return;
  await savePreRestoreArchive(name, { environment: true, scope: 'all', reason: 'pre-restore', appVersion: APP_VERSION, device: { prefix: sync.prefix(), id: sync.deviceId() } });
}

// 復元で作品が入ったときに、何も書いていない無題の作品を消す
async function removeEmptyProjects(restored) {
  const keepIds = new Set([...restored.addedList, ...restored.updatedList].map((x) => x.id));
  if (!keepIds.size) return;
  for (const p of await allProjects()) {
    if (keepIds.has(p.id) || !isEmptyProject(normalize(p)) || Object.keys(p.links || {}).length) continue;
    await db.remove(p.id); // 開いていた作品なら、このあと復元した作品を開く
  }
}

async function restoreInspected(asNew = false, btn = null) {
  if (!inspectedBackup) return;
  const selected = [...$('backup-inspect-tree').querySelectorAll('input:checked')].map((x) => x.value);
  if (!selected.length) {
    // iPhone では画面が縦に並び、下のほうに出した文言が見えないことがある。お知らせでも出し、文言の所まで動かす
    const msg = '読み込む内容を、一覧のチェックで一つ以上選んでください';
    setTaskError($('backup-inspect-dialog'), `⚠ ${msg}`);
    $('backup-inspect-dialog').querySelector('.task-error')?.scrollIntoView({ block: 'center' }); // 下のボタンの裏に隠れないよう、真ん中へ
    toast(msg, true);
    return;
  }
  const verb = asNew ? '既存の作品を変更せず、新しい作品として読み込みますか？'
    : '選択した内容をこの端末へ読み込みますか？同じ作品・エピソードは、バックアップの内容になります。\n'
      + '読み込む前の状態は、それぞれの作品の「変更履歴と復元ポイント」に「バックアップ読み込み前（自動）」として残します。\n'
      + '同じ作品・エピソードの稿（第N稿）は、バックアップの稿にそっくり入れ替わります（この端末にしかない稿は消えます。読み込む前の端末全体の状態は「同期の前の状態」として残し、「設定」→「バックアップ」から書き出せます）。';
  const envNote = selected.includes('environment') ? '\n\n環境設定（表示・投稿サイト・リンク・ひな型など）は、バックアップの内容にします。クライアントIDとログインは、この端末のままです。読み込んだあと、画面を読み直します。' : '';
  if (!(await ask(verb + envNote, { ok: '読み込む' }))) return;
  // 復元が済んでから画面を閉じる。失敗したら画面は開いたまま、理由を出す
  const result = await runTask('restore', async () => {
    await flush();
    const keep = await unsentSnapshot();
    if (!asNew) await protectBeforeRestore(inspectedBackup.pack, selected, inspectedBackup.name);
    // 環境（表示・投稿サイト・リンク・ひな型など）を選んだときは、バックアップの設定にする。
    // 「まとめる」では、この端末ですでに決まっている設定（表示など）が変わらなかった。クライアントIDとログインは変えない
    const restored = inspectedBackup.archive
      ? await restoreArchive(inspectedBackup.archive, { selected, asNew, environmentMode: 'replace' })
      : await restorePack(inspectedBackup.pack, { selected, asNew, environmentMode: 'replace' });
    if (restored?.phrasesChanged) refreshPhrasesView(); // 表現集（0.97）が入っていたバックアップ
    // 「読み込む」（新しい作品としてではない）とき：何も書いていない無題の作品（初めて開いたときにできるもの）は、
    // 復元した作品に置き換えて消す（何か書いてある作品は消さない）
    if (!asNew) await removeEmptyProjects(restored);
    await markRestoredAsSent(keep);
    if (inspectedBackup.name && sync.parseName(inspectedBackup.name)) sync.markLoaded(inspectedBackup.name);
    // 過去版を意図して選んだ場合、その時点ですでに一覧にあった新しい版は確認済みとする。
    // これ以降に作成されたバックアップだけを、次回から「他の端末の更新」として通知する。
    if (inspectedBackup.acknowledge) sync.markChecked(inspectedBackup.acknowledge);
    syncPending = null;
    const open = restored.updatedList[0] || restored.addedList[0];
    if (open) {
      const p = await db.get(open.id);
      if (p) showProject(p);
    }
    return restored;
  }, {
    button: btn || $('backup-restore'), dialog: $('backup-inspect-dialog'),
    done: (r) => `復元が完了しました（追加${r.addedList.length}・更新${r.updatedList.length}${selected.includes('environment') ? '・環境設定' : ''}）`,
  });
  if (!result) return;
  returnToEditor();
  if (result.environmentResult) {
    // 読み込んだ設定を画面に反映するため、読み直す（結果は読み直したあとで知らせる）
    prefs.set('restoredReport', `復元が完了しました（追加${result.addedList.length}・更新${result.updatedList.length}・環境設定）\n環境設定を、バックアップの内容にしました。${environmentFollowUp(result.environmentResult)}`);
    location.reload();
  }
}

// ---------- エピソード専用ファイル（今開いているエピソード） ----------

// 「ファイル」→「保存」：バックアップパックと同じ画面・同じ形式で、保存先と名前を自分で決める
function fileSaveAs() { return openPackDialog('file'); }

// 前の版の「名前を付けて保存」（今のエピソードだけのファイル）。今は「ファイル」メニューからは使わない
async function epSaveAs({ force = false } = {}) {
  await flush();
  const ep = episode();
  const label = mainDraft(ep).title || `第${epIndex + 1}話`;
  const r = await saveTextTo(makeEpisodeFile(ep, project.title), fileName(`${project.title || '無題'}_${label}`, '.json'), { title: `${cloudName()}に保存（このエピソード）`, force });
  if (r) toast(savedMessage(r, `エピソード「${label}」`));
}

// 「ファイル」→「開く」：「保存」と同じ形式（.ayabackup）を開き、内容を確かめて選んだものを読み込む。
// 前の版の .json（バックアップ・パック・エピソードのファイル）も開ける
async function epOpen({ force = false, only = '' } = {}) {
  const src = await openFrom('ファイルを開く', { force, only, kind: 'backup' });
  if (!src) return;
  const opened = await openBackupSource(src);
  if (opened.archive) { renderBackupInspection(opened.archive, src.name); return; }
  const { text } = opened;
  if (isBackup(text) || isPack(text)) {
    await inspectBackupText(text, src.name);
    return;
  }
  if (!isEpisodeFile(text)) {
    toast('あや綴りのバックアップ（.ayabackup）か、エピソードのファイルではありません', true);
    return;
  }
  const data = parseEpisodeFile(text);
  const ep = episode();
  const name = mainDraft(ep).title || `第${epIndex + 1}話`;
  if (!(await ask(`今のエピソード「${name}」を、「${src.name}」の内容で上書きしますか？\n（各サイトの原稿、プロット、フリーメモが入れ替わります。上書き前の原稿は、どのサイトも前の番号の稿に残ります）`, { ok: '上書きする' }))) return;
  await withBusy('読み込み中…', async () => {
    // 開く前の原稿は前の番号の稿に残し、どのサイトも新しい稿に開く（使っていないサイトでも、ファイルで入れ替わる原稿は残す）
    const replaced = data.episode.drafts ? Object.keys(data.episode.drafts) : [project.site];
    for (const site of SITE_KEYS.filter((s) => project.sites.includes(s) || replaced.includes(s))) await raiseEdition(ep, site);
    applyEpisodeSnapshot(ep, data.episode);
    touchEpisode(ep);
    changed();
    showEpisode();
    renderEpisodeList();
  });
  returnToEditor();
  toast(`読み込みが完了しました\n「${src.name}」を今のエピソードに開きました`);
}

// ---------- インポート・エクスポート（プレーンテキスト） ----------

// プレーンテキスト → 今のエピソードの本文（開いている側の原稿）
async function importText() {
  const src = await openFrom('プレーンテキストを開く', { kind: 'txt' });
  if (!src) return;
  const text = src.file
    ? await withBusy('ファイルを読み込み中…', async () => decodeText(await src.file.arrayBuffer()).text)
    : src.text;
  const body = text.replace(/\r\n?/g, '\n');
  const d = cur();
  if (d.body && !(await ask(`今のエピソードの本文（${SITES[editSite].short}用）を、「${src.name}」の内容で上書きしますか？\n（上書き前の内容は、前の番号の稿に残します）`, { ok: '上書きする' }))) return;
  await withBusy('読み込み中…', async () => {
    if (d.body) await raiseEdition(episode(), editSite); // 読み込む前の内容は前の番号の稿に残る
    d.body = body;
    episode().siteUpdatedAt = { ...(episode().siteUpdatedAt || {}), [editSite]: new Date().toISOString() };
    touchEpisode();
    changed();
    showEpisode();
    renderEpisodeList();
  });
  returnToEditor();
  toast(`読み込みが完了しました\n「${src.name}」を本文（${SITES[editSite].short}用）に読み込みました（${countChars(body).all.toLocaleString()}字）`);
}

// 書き出しは、いま編集している側（なろう用／アルファ用）の原稿
async function exportEpisode() {
  const d = cur();
  if (!d.body) { toast('本文は空です'); return; }
  const name = fileName(`${project.title || '無題'}_${d.title || epIndex + 1}`, '.txt');
  const r = await saveTextTo(convert(editSite, d.body), name, { title: `${cloudName()}に保存（このエピソードのテキスト）`, kind: 'txt' });
  if (r) toast(savedMessage(r, `「${d.title || '（無題）'}」のテキスト（${SITES[editSite].short}用）`));
}

async function exportAll() {
  const text = project.episodes
    .map((e) => draftOf(e, editSite))
    .map((d) => `${d.title}\n\n${convert(editSite, d.body)}`)
    .join('\n\n――――――――――\n\n');
  const head = project.title ? project.title + '\n\n' : '';
  const r = await saveTextTo(head + text, fileName(`${project.title || '無題'}_${SITES[editSite].short}`, '.txt'), { title: `${cloudName()}に保存（全エピソードのテキスト）`, kind: 'txt' });
  if (r) toast(savedMessage(r, `全${project.episodes.length}話のテキスト（${SITES[editSite].short}用）`));
}

// ---------- メイン → サブのコピー（明示的に押したときだけ。自動では同期しない） ----------

const COPY_FIELDS = [['title', 'タイトル'], ['body', '本文'], ['foreword', '前書き'], ['afterword', '後書き']];
// コピー先がその欄を持てるかは、サイトのモジュールが決める（カクヨム・アルファポリスには前書き・後書きの欄がない）

function mergeWarnings(into, list) {
  for (const w of list) {
    const x = into.find((y) => y.type === w.type);
    if (x) { x.count += w.count; x.samples.push(...w.samples.slice(0, Math.max(0, 3 - x.samples.length))); } else into.push({ ...w, samples: [...w.samples] });
  }
}

// メイン（の今の稿）→ サブへのコピー。対象は開いているエピソードだけ。
// mode：'new' サブ側に新しい稿を作ってコピー（今の稿は残る）／'overwrite' サブ側の今の稿に上書き
function buildCopyPlan() {
  const form = $('site-copy-form');
  const from = $('site-copy-from').value;
  const to = $('site-copy-to').value;
  const mode = form.elements.mode.value === 'overwrite' ? 'overwrite' : 'new';
  const fields = COPY_FIELDS.map(([f]) => f).filter((f) => form.elements['f-' + f]?.checked && siteSupports(to, f));
  const eps = [episode()];
  const changes = [];
  const warnings = [];
  for (const ep of eps) {
    for (const f of fields) {
      // 短編のなろう版は話のタイトルがないので、タイトルは作品タイトルにする
      const src = draftOf(ep, from)[f] || (f === 'title' && project.shortStory && from === 'narou' ? project.title : '');
      if (!src) continue; // 空でコピー先を消さない
      const conv = convertText(from, to, src);
      mergeWarnings(warnings, conv.warnings);
      const before = draftOf(ep, to)[f];
      if (conv.text !== before) changes.push({ ep, f, text: conv.text, before, src });
    }
  }
  return { from, to, mode, fields, eps, changes, warnings };
}

// 「コピー…」：コピー元・コピー先は、画面の上で選び直せる（v4。どのサイトからどのサイトへでも）
async function openSiteCopy() {
  const { from, to } = copyPair();
  if (!to) return;
  const fromSel = $('site-copy-from');
  fromSel.replaceChildren(...siteList().map((s) => new Option(`${SITES[s].short}用${s === project.site ? '（メイン）' : ''}`, s)));
  fromSel.value = from;
  fillCopyTo(to);
  $('site-copy-form').elements.mode.value = 'overwrite'; // 最初は「今の稿に上書き」（0.97）
  await prepareSiteCopy();
  $('site-copy-dialog').showModal();
}

// コピー先の選択肢（コピー元は除く）
function fillCopyTo(want) {
  const from = $('site-copy-from').value;
  const toSel = $('site-copy-to');
  const list = siteList().filter((s) => s !== from);
  toSel.replaceChildren(...list.map((s) => new Option(`${SITES[s].short}用${s === project.site ? '（メイン）' : ''}`, s)));
  toSel.value = list.includes(want) ? want : list[0];
}

async function prepareSiteCopy() {
  const from = $('site-copy-from').value;
  const to = $('site-copy-to').value;
  const ep = episode();
  const [src, dest] = [await ensureEdition(ep, from), await ensureEdition(ep, to)];
  const next = `第${nextEditionNo(dest.list)}稿`;
  // コピーするのは開いているエピソードだけ（題に話数を出して分かるようにする）
  $('site-copy-title').textContent = `第${project.episodes.indexOf(ep) + 1}話をコピー`;
  $('site-copy-desc').textContent = `${SITES[from].short}用の${src.cur.name} → ${SITES[to].short}用`;
  $('site-copy-mode-new').textContent = `新しい稿（${next}）として追加`;
  $('site-copy-mode-over').textContent = `今の稿（${dest.cur.name}）に上書き`;
  $('site-copy-form').dataset.overName = dest.cur.name;
  const box = $('site-copy-fields');
  box.querySelectorAll('label').forEach((n) => n.remove());
  for (const [f, label] of COPY_FIELDS) {
    const ok = siteSupports(to, f);
    const input = Object.assign(document.createElement('input'), { type: 'checkbox', name: 'f-' + f, checked: ok, disabled: !ok });
    const l = document.createElement('label');
    l.append(input, ` ${label}${ok ? '' : '（コピー先に欄がないため対象外）'}`);
    box.append(l);
  }
  updateSiteCopy();
}

function updateSiteCopy() {
  const plan = buildCopyPlan();
  const label = Object.fromEntries(COPY_FIELDS);
  // 上書きになるもの（「今の稿に上書き」のときだけ）
  const over = plan.mode === 'overwrite' ? plan.changes.filter((c) => c.before) : [];
  const ow = $('site-copy-overwrite');
  ow.hidden = !over.length;
  if (over.length) {
    const ul = document.createElement('ul');
    for (const c of over) {
      ul.append(Object.assign(document.createElement('li'), {
        textContent: `${label[c.f]}　今 ${countChars(c.before).all.toLocaleString()}字 → ${countChars(c.text).all.toLocaleString()}字`,
      }));
    }
    ow.replaceChildren(Object.assign(document.createElement('strong'), { textContent: `⚠ ${SITES[plan.to].short}用の今の稿（${$('site-copy-form').dataset.overName || ''}）の内容が上書きされます（${over.length}件。元に戻せません）` }), ul);
  }
  // 変換の警告
  const wb = $('site-copy-warnings');
  wb.hidden = !plan.warnings.length;
  if (plan.warnings.length) {
    const ul = document.createElement('ul');
    for (const w of plan.warnings) {
      const item = Object.assign(document.createElement('li'), { textContent: `${w.message}（${w.count}か所）` });
      if (w.samples.length) item.append(Object.assign(document.createElement('div'), { className: 'samples', textContent: '例：' + w.samples.join('　/　') }));
      ul.append(item);
    }
    wb.replaceChildren(Object.assign(document.createElement('strong'), { textContent: '変換についての注意' }), ul);
  }
  // プレビュー（開いているエピソードの本文。なければ最初の変更）
  const body = plan.changes.find((c) => c.f === 'body' && c.ep === episode()) || plan.changes.find((c) => c.f === 'body');
  $('site-copy-preview').value = body ? body.text : '（本文の変更はありません）';
  const ok = $('site-copy-ok');
  ok.disabled = !plan.changes.length;
  ok.textContent = !plan.changes.length ? 'コピーする内容がありません'
    : over.length ? `上書きしてコピー（${plan.changes.length}件）`
      : plan.mode === 'new' ? `新しい稿にコピー（${plan.changes.length}件）` : `コピーする（${plan.changes.length}件）`;
  ok.classList.toggle('danger-solid', !!over.length);
  ok.classList.toggle('primary', !over.length);
}

async function runSiteCopy() {
  const plan = buildCopyPlan();
  if (!plan.changes.length) return;
  const ep = plan.eps[0];
  const toName = SITES[plan.to].short;
  const over = plan.mode === 'overwrite' ? plan.changes.filter((c) => c.before) : [];
  const { cur: dest } = await ensureEdition(ep, plan.to);
  // 0.89：コピー先にすでに画像があるときは、画像の対応を確かめる。コピー先の画像タグはそのまま残し、文章だけを入れ替える
  // カクヨムには挿絵がないので確かめない（コピー先に残っていた画像も消える。0.97）
  const withImages = plan.to === 'kakuyomu' ? [] : plan.changes.filter((c) => imageSlots(c.before).length);
  if (withImages.length) {
    const maps = await imageMatchDialog(withImages.map((c) => ({ f: c.f, src: c.src, dest: c.before })), plan.from, plan.to);
    if (!maps) return;
    for (const c of withImages) c.text = applyImageMap(plan.from, plan.to, c.src, c.before, maps.get(c.f)).text;
  }
  if (over.length && !(await ask(`${toName}用の今の稿（${dest.name}）の内容を、${SITES[plan.from].short}用からのコピーで上書きします。\n上書きした内容は元に戻せません（残したいときは「新しい稿として追加」を選んでください）。よろしいですか？`, { ok: '上書きする', danger: true }))) return;
  // 新しい稿として追加：コピー先の今の稿はそのまま残し、次の番号の稿にコピーする
  let target = dest;
  if (plan.mode === 'new') target = (await raiseEdition(ep, plan.to)).to;
  for (const c of plan.changes) c.ep.drafts[plan.to][c.f] = c.text;
  ep.siteUpdatedAt = { ...(ep.siteUpdatedAt || {}), [plan.to]: new Date().toISOString() };
  touchEpisode(ep);
  changed();
  editSite = plan.to;
  applySite();
  showEpisode();
  renderEpisodeList();
  toast(plan.mode === 'new'
    ? `${toName}用の新しい稿（${target.name}）にコピーしました（${dest.name}はそのまま残っています）`
    : `${toName}用の今の稿（${dest.name}）に上書きしてコピーしました`);
}

// ---------- 画像の対応（メイン → サブにコピー、0.89） ----------
// 確認の画面：コピー元とコピー先の画像を、前後の文といっしょに並べる。「対応を直す…」で組み合わせを選び直せる。
// コピー先の画像タグはすべてそのまま残り、文章だけが入れ替わる。
// 戻り値：Map（項目 → コピー元の画像ごとのコピー先の番号）。キャンセルなら null
// opts（0.94。TXT インポートでも使う）：title 画面の見出し、src・dst 左右の見出し、srcNote 組まなかったコピー元の画像の扱い
function imageMatchDialog(items, from, to, opts = {}) {
  const dlg = $('image-match-dialog');
  const label = Object.fromEntries(COPY_FIELDS);
  const srcName = opts.src || `${SITES[from].short}（コピー元）`;
  const dstName = opts.dst || `${SITES[to].short}（コピー先）`;
  const srcNote = opts.srcNote || 'コピー元の画像を変換して入れます';
  dlg.querySelector('h2').textContent = opts.title || '画像の対応';
  const state = items.map((it) => {
    const sc = imageSlots(it.src).map((s) => contextOf(it.src, s));
    const dc = imageSlots(it.dest).map((d) => contextOf(it.dest, d));
    return { ...it, sc, dc, map: suggestPairs(sc, dc) };
  });
  let editing = false;
  const mk = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const ctxView = (c) => {
    const box = mk('div', 'imgm-ctx');
    box.append(mk('span', 'imgm-text', c.before ? ([...c.before].length >= 40 ? '…' : '') + c.before : '（前の文なし）'),
      mk('span', 'imgm-tag', c.tag),
      mk('span', 'imgm-text', c.after ? c.after + ([...c.after].length >= 40 ? '…' : '') : '（後の文なし）'));
    return box;
  };
  const render = () => {
    const body = $('imgm-body');
    body.replaceChildren();
    for (const st of state) {
      const sec = mk('section', 'imgm-field');
      if (state.length > 1 || st.f !== 'body') sec.append(mk('h3', '', label[st.f]));
      const differ = st.sc.length !== st.dc.length;
      const head = `${srcName} ${st.sc.length}枚　${dstName} ${st.dc.length}枚`;
      sec.append(mk('p', 'imgm-count' + (differ ? ' warn' : ''), differ ? `⚠ ${head}` : head));
      const grid = mk('div', 'imgm-grid');
      grid.append(mk('div', 'imgm-col', srcName), mk('div', 'imgm-col', dstName));
      st.sc.forEach((c, k) => {
        const j = st.map[k];
        const weak = j >= 0 && pairScore(c, st.dc[j]) < PAIR_WEAK;
        const left = mk('div', 'imgm-cell' + (weak ? ' weak' : ''));
        left.append(mk('div', 'imgm-no', `${k + 1}枚目${weak ? '　⚠ 前後の文が違います' : ''}`), ctxView(c));
        const right = mk('div', 'imgm-cell' + (weak ? ' weak' : ''));
        if (editing) {
          const sel = mk('select', 'imgm-pick');
          sel.append(new Option('対応なし', '-1'));
          st.dc.forEach((d, n) => sel.append(new Option(`${n + 1}枚目：${d.before ? '…' + [...d.before].slice(-14).join('') : '（前の文なし）'}`, String(n))));
          sel.value = String(j);
          sel.addEventListener('change', () => {
            const v = Number(sel.value);
            st.map = st.map.map((x, i) => (i === k ? v : x === v && v >= 0 ? -1 : x));
            render();
          });
          right.append(sel);
          if (j >= 0) right.append(ctxView(st.dc[j]), mk('div', 'imgm-note', 'このタグのまま入れます'));
        } else if (j >= 0) {
          right.append(mk('div', 'imgm-no', `${j + 1}枚目`), ctxView(st.dc[j]), mk('div', 'imgm-note', 'このタグのまま入れます'));
        } else {
          right.append(mk('div', 'imgm-no', '対応なし'), mk('div', 'imgm-note', srcNote));
        }
        grid.append(left, right);
      });
      // コピー先だけにある画像（タグはそのまま残す）
      const res = applyImageMap(from, to, st.src, st.dest, st.map);
      st.dc.forEach((d, n) => {
        if (st.map.includes(n)) return;
        const ok = res.placed.includes(n);
        const left = mk('div', 'imgm-cell');
        left.append(mk('div', 'imgm-no', '対応なし'));
        const right = mk('div', 'imgm-cell' + (ok ? '' : ' weak'));
        right.append(mk('div', 'imgm-no', `${n + 1}枚目`), ctxView(d),
          mk('div', 'imgm-note', ok ? 'このタグのまま、同じ前の行の次に入れます' : '⚠ 同じ前の行がないため、だいたい同じ位置に入れます'));
        grid.append(left, right);
      });
      sec.append(grid);
      body.append(sec);
    }
    $('imgm-edit').hidden = editing;
  };
  return new Promise((resolve) => {
    let result = null;
    const ac = new AbortController();
    const finish = (v) => { result = v; dlg.close(); };
    $('imgm-ok').addEventListener('click', () => finish(new Map(state.map((st) => [st.f, st.map]))), { signal: ac.signal });
    $('imgm-cancel').addEventListener('click', () => finish(null), { signal: ac.signal });
    $('imgm-edit').addEventListener('click', () => { editing = true; render(); }, { signal: ac.signal });
    dlg.addEventListener('close', () => { ac.abort(); resolve(result); }, { signal: ac.signal });
    render();
    dlg.showModal();
  });
}

// ---------- 稿と版 ----------
// どちらも versions ストアに入れ、kind で分ける。
//   エピソードの稿（kind: 'episode'、site: 'narou'|'alpha'）… なろう用・アルファ用で別々に持つ、エピソードの原稿の稿
//   以前の版（kind: 'episode-legacy'）… 6.0 より前の「両サイトの原稿＋プロット・フリーメモ」をまとめた版。稿に分けた元として残す
//   作品全体のバックアップ版（kind なし／'project'）… 設定の「バックアップ」タブ。自動でも残る

const newVersionId = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());
const isEpisodeVersion = (v) => v.kind === 'episode' || v.kind === 'episode-legacy';

// エピソードファイルの中身（両サイトの原稿・プロット・フリーメモ）をエピソードへ入れる（旧形式 { title, foreword, body, afterword, plot } にも対応）
function applyEpisodeSnapshot(ep, data, site = project.site) {
  if (data.drafts) {
    ep.drafts = { ...ep.drafts, ...structuredClone(data.drafts) };
  } else {
    ep.drafts[site] = { title: data.title ?? '', foreword: data.foreword ?? '', body: data.body ?? '', afterword: data.afterword ?? '' };
  }
  ep.plot = data.plot ?? ep.plot;
  if ('freeMemo' in data) ep.freeMemo = data.freeMemo;
}

// --- エピソードの稿（なろう用・アルファ用で別々） ---
// 稿に入るのは、そのサイトの原稿（タイトル・前書き・本文・後書き）だけ。プロット・フリーメモはエピソードに1つ（全稿・両サイト共通）。
// 編集している内容は、サイトごとに、いつもどれか1つの稿（ep.editionIds[site]）。書いた内容はその稿のもの。
// 別の稿を選ぶと、今の稿に今の内容をしまってから、選んだ稿の内容を出す（何も消えない）。もう一方のサイトは変わらない。
// 「稿を上げる」は、今の稿をしまって、同じ内容で次の番号の稿（第N+1稿）を作り、それを編集する。

const EDITION_FIELDS = ['title', 'foreword', 'body', 'afterword'];

function editionData(src) {
  return Object.fromEntries(EDITION_FIELDS.map((f) => [f, String(src?.[f] ?? '')]));
}

function editionSnapshot(ep, site) {
  return editionData(draftOf(ep, site));
}

function applyEdition(ep, site, data) {
  ep.drafts[site] = { ...format.emptyDraft(), ...editionData(data) };
}

// エピソードの稿・以前の版すべて（両サイト）
async function allEpisodeVersions(episodeId) {
  return (await versions.editions(project.id)).filter((v) => v.episodeId === episodeId);
}

async function saveEdition(ep, site, name, data = editionSnapshot(ep, site)) {
  const now = new Date().toISOString();
  const v = {
    id: newVersionId(), kind: 'episode', site, projectId: project.id, episodeId: ep.id,
    name, memo: '', createdAt: now, updatedAt: now, chars: countChars(data.body).all, data: editionData(data),
  };
  await versions.put(v);
  return v;
}

// 稿の割り当てだけを変えたとき：作品の更新日時は変えずに端末へ保存する
function quietSave() {
  dirty = true;
  scheduleFlush();
}

// 6.0 より前の版（両サイトの原稿＋プロット・フリーメモを1つに持つ）を、サイト別の稿に分ける。
// 元の版は 'episode-legacy' として残す（消さない）。編集していた版（ep.versionId）は、両サイトの今の稿になる。
const migratingEditions = new Map();
function migrateLegacyEditions(ep) {
  if (!migratingEditions.has(ep.id)) {
    migratingEditions.set(ep.id, (async () => {
      const legacy = (await allEpisodeVersions(ep.id)).filter((v) => v.kind === 'episode' && !v.site);
      if (!legacy.length) {
        if (ep.versionId) { delete ep.versionId; quietSave(); }
        return;
      }
      const made = new Map();
      for (const v of legacy) {
        const name = String(v.name || '').replace(/^第(\d+)版$/, '第$1稿');
        const ids = {};
        for (const site of LEGACY_SITES) {
          // 両サイトの原稿を持つ版と、さらに古い1サイトだけの版（メイン投稿サイトの原稿）
          const src = v.data?.drafts ? v.data.drafts[site] : (site === project.site ? v.data : null);
          const data = editionData(src);
          const e = { ...v, id: newVersionId(), kind: 'episode', site, name, chars: countChars(data.body).all, data, legacyId: v.id };
          await versions.put(e);
          ids[site] = e.id;
        }
        made.set(v.id, ids);
        await versions.put({ ...v, kind: 'episode-legacy' });
      }
      if (ep.versionId && made.has(ep.versionId)) ep.editionIds = { ...made.get(ep.versionId), ...(ep.editionIds || {}) };
      delete ep.versionId;
      quietSave();
    })().finally(() => migratingEditions.delete(ep.id)));
  }
  return migratingEditions.get(ep.id);
}

const editionNo = (v) => Number(/^第(\d+)[稿版]$/.exec(v?.name || '')?.[1] || 0);
const versionTime = (v) => v.updatedAt || v.createdAt;
const nextEditionNo = (list) => Math.max(0, ...list.map(editionNo)) + 1;
// 番号の大きい順（番号のないものは新しい順で後ろ）
const sortEditions = (list) => [...list].sort((a, b) => editionNo(b) - editionNo(a) || String(versionTime(b)).localeCompare(String(versionTime(a))));

// そのサイトの稿の一覧と、今の稿。今の稿がなければ（以前の版で作ったエピソードなど）、今の内容を次の番号の稿にする
const ensuringEdition = new Map();
function ensureEdition(ep, site = editSite) {
  const key = ep.id + '|' + site;
  if (!ensuringEdition.has(key)) {
    ensuringEdition.set(key, (async () => {
      await migrateLegacyEditions(ep);
      const list = (await allEpisodeVersions(ep.id)).filter((v) => v.kind === 'episode' && v.site === site);
      let cur = list.find((v) => v.id === ep.editionIds?.[site]);
      // 今の稿が見つからない（ほかの端末のバックアップを読み込んだが、その稿がファイルに入っていなかったなど）。
      // 今の内容と同じ稿があれば、それを今の稿にする（表示や読み込みのたびに新しい番号の稿を作っていた）
      if (!cur) {
        const now = JSON.stringify(editionSnapshot(ep, site));
        cur = sortEditions(list).find((v) => JSON.stringify(editionData(v.data)) === now) || null;
        if (cur) { ep.editionIds = { ...(ep.editionIds || {}), [site]: cur.id }; quietSave(); }
      }
      if (!cur) {
        cur = await saveEdition(ep, site, `第${nextEditionNo(list)}稿`);
        list.unshift(cur);
        ep.editionIds = { ...(ep.editionIds || {}), [site]: cur.id };
        quietSave();
      }
      return { list, cur };
    })().finally(() => ensuringEdition.delete(key)));
  }
  return ensuringEdition.get(key);
}

// 今の稿に、今の内容をしまう
async function storeEdition(ep, site, cur) {
  const data = editionSnapshot(ep, site);
  if (JSON.stringify(editionData(cur.data)) === JSON.stringify(data)) return cur;
  const v = { ...cur, data, chars: countChars(data.body).all, updatedAt: ep.siteUpdatedAt?.[site] || new Date().toISOString() };
  await versions.put(v);
  return v;
}


// インポート（0.70）：取り込む原稿を、そのエピソードのそのサイトの「新しい稿」にする。
// 今の稿は今の内容のまま残し、次の番号の稿に取り込んだ内容を入れて、それを今の稿にする（もう一方のサイトは変えない）。
// p は取り込み先の作品（今開いている作品とは限らない。保存はインポート側で switchTo する）、ep はその中のエピソード。
// 戻り値：新しい稿の名前（「第3稿」など）
async function importAsNewEdition(p, ep, site, draft) {
  if (p.id === project?.id) await migrateLegacyEditions(ep); // 6.0 より前の版が残っていれば先に分ける
  const list = (await versions.editions(p.id)).filter((v) => v.episodeId === ep.id && v.kind === 'episode' && v.site === site);
  const now = new Date().toISOString();
  const put = async (name, data) => {
    const v = { id: newVersionId(), kind: 'episode', site, projectId: p.id, episodeId: ep.id, name, memo: '', createdAt: now, updatedAt: now, chars: countChars(data.body).all, data: editionData(data) };
    await versions.put(v);
    list.push(v);
    return v;
  };
  // 今の内容を、今の稿にしまう（今の稿がなければ、今の内容で稿を作る）
  const before = editionSnapshot(ep, site);
  const cur = list.find((v) => v.id === ep.editionIds?.[site]);
  if (!cur) await put(`第${nextEditionNo(list)}稿`, before);
  else if (JSON.stringify(editionData(cur.data)) !== JSON.stringify(before)) {
    await versions.put({ ...cur, data: before, chars: countChars(before.body).all, updatedAt: ep.siteUpdatedAt?.[site] || now });
  }
  // 取り込んだ内容を新しい稿にする
  const d = ep.drafts[site];
  for (const f of EDITION_FIELDS) if (draft[f] !== undefined) d[f] = draft[f];
  const v = await put(`第${nextEditionNo(list)}稿`, editionSnapshot(ep, site));
  ep.editionIds = { ...(ep.editionIds || {}), [site]: v.id };
  ep.siteUpdatedAt = { ...(ep.siteUpdatedAt || {}), [site]: now };
  return v.name;
}
// 稿を上げる（前の稿は今の内容のまま残り、同じ内容の新しい番号の稿を編集する）。もう一方のサイトは変えない
async function raiseEdition(ep = episode(), site = editSite) {
  await flush();
  const { list, cur } = await ensureEdition(ep, site);
  await storeEdition(ep, site, cur);
  const v = await saveEdition(ep, site, `第${nextEditionNo(list)}稿`);
  ep.editionIds = { ...(ep.editionIds || {}), [site]: v.id };
  changed();
  return { from: cur, to: v };
}

const versionLabel = (name, time, chars) => `${name}　${fmtTime(time)}　${Number(chars || 0).toLocaleString()}字`;
// 一覧での稿の名前（最終稿には印を付ける）
const editionTitle = (v) => `${v.final ? '【最終稿】' : ''}${v.name}`;
// 今の稿の時刻：その稿を最後に書いた時刻
const editionNowTime = (ep, site, v) => [ep.siteUpdatedAt?.[site], versionTime(v)].filter(Boolean).sort().pop();

// 稿の一覧（「第○稿　時刻　文字数」）。編集中のサイトの稿だけを出し、編集している稿を選んだ状態にする
let versionRenderSeq = 0;
async function renderEpisodeVersions() {
  const sel = $('ep-version');
  const ep = episode();
  const site = editSite;
  const seq = ++versionRenderSeq;
  const { list, cur } = await ensureEdition(ep, site);
  if (seq !== versionRenderSeq || ep !== episode() || site !== editSite) return; // あとから呼ばれた描画を優先する
  sel.replaceChildren(...sortEditions(list).map((v) => (v.id === cur.id
    ? new Option(versionLabel(editionTitle(v), editionNowTime(ep, site, v), countChars(draftOf(ep, site).body).all), v.id)
    : new Option(versionLabel(editionTitle(v), versionTime(v), v.chars), v.id))));
  sel.value = cur.id;
  sel.setAttribute('aria-label', `${SITES[site].short}用の稿`);
}

// 書いているあいだ、編集している稿の「時刻・文字数」を新しくする
let versionLabelTimer = null;
function refreshCurrentVersionLabel() {
  clearTimeout(versionLabelTimer);
  versionLabelTimer = setTimeout(() => {
    const ep = episode();
    const opt = $('ep-version').selectedOptions[0];
    if (!opt || opt.value !== ep.editionIds?.[editSite]) return;
    opt.textContent = versionLabel(opt.textContent.split('　')[0], ep.siteUpdatedAt?.[editSite] || ep.updatedAt, countChars(draftOf(ep, editSite).body).all);
  }, 1000);
}

// 一覧で稿を選んだら、今の稿に今の内容をしまってから、その稿の内容に切り替える（編集中のサイトだけ）
async function switchEpisodeVersion(id) {
  const ep = episode();
  const site = editSite;
  const { list, cur } = await ensureEdition(ep, site);
  const v = list.find((x) => x.id === id);
  if (!v || v.id === cur.id) return;
  await storeEdition(ep, site, cur);
  applyEdition(ep, site, v.data);
  ep.editionIds = { ...(ep.editionIds || {}), [site]: v.id };
  ep.siteUpdatedAt = { ...(ep.siteUpdatedAt || {}), [site]: versionTime(v) }; // その稿を最後に書いた時刻
  changed();
  showEpisode();
  renderEpisodeList();
  toast(`${SITES[site].short}用を ${v.name} に切り替えました（${cur.name}は残っています）`);
}

// 「この稿を削除」：編集中のサイトの、今表示している稿を削除する。ほかのサイトの稿は変えない。
// 残っている稿があれば一番新しい稿を、なければ空の「第1稿」にし、共通のプロット・フリーメモも空にする
async function deleteEpisodeVersion() {
  const ep = episode();
  const site = editSite;
  const { list, cur } = await ensureEdition(ep, site);
  const rest = sortEditions(list.filter((v) => v.id !== cur.id));
  const chars = countChars(draftOf(ep, site).body).all;
  const after = rest.length
    ? `削除すると「${rest[0].name}」を表示します。`
    : `${SITES[site].short}用の稿はこれだけなので、削除すると空の「第1稿」になります（タイトル・前書き・本文・後書き・プロット・フリーメモが空になります）。`;
  if (!(await ask(`${SITES[site].label}用の「${cur.name}」（本文 ${chars.toLocaleString()}字）を削除しますか？\n${after}\n${otherSitesText(site)}削除した稿は元に戻せません。`, { ok: '削除する', danger: true }))) return;
  await versions.remove(cur.id);
  let next = rest[0];
  if (next) {
    applyEdition(ep, site, next.data);
  } else {
    applyEdition(ep, site, format.emptyDraft());
    ep.plot = '';
    ep.freeMemo = '';
    next = await saveEdition(ep, site, '第1稿');
  }
  ep.editionIds = { ...(ep.editionIds || {}), [site]: next.id };
  ep.siteUpdatedAt = { ...(ep.siteUpdatedAt || {}), [site]: versionTime(next) };
  changed();
  showEpisode();
  renderEpisodeList();
  toast(rest.length ? `「${cur.name}」を削除して、「${next.name}」を表示しました` : `「${cur.name}」を削除しました（${SITES[site].short}用は空の第1稿になりました）`);
}

// 「最終稿にする」：編集中のサイトの、今表示している稿を最終稿にする（一覧に【最終稿】と出る。最終稿はサイトごとに1つ）。
// ほかの稿を削除するかどうかを選んでもらう。ほかのサイトの稿・以前の版（6.0 より前）は変えない
async function finalizeEpisodeVersion() {
  await flush();
  const ep = episode();
  const site = editSite;
  const { list, cur } = await ensureEdition(ep, site);
  const rest = list.filter((v) => v.id !== cur.id);
  const chars = countChars(draftOf(ep, site).body).all;
  const head = `${SITES[site].label}用の「${cur.name}」（本文 ${chars.toLocaleString()}字）を最終稿にします。`;
  let removeRest = false;
  if (rest.length) {
    const how = await choose(`${head}\n\nほかの稿（${sortEditions(rest).map((v) => v.name).join('・')}、${rest.length}件）をどうしますか？\n`
      + '・すべて削除：今表示している稿だけを残します。削除した稿は元に戻せません。\n'
      + '・残す：ほかの稿はそのまま残し、今の稿に【最終稿】の印だけを付けます。\n'
      + otherSitesText(site),
    [{ value: 'delete', label: 'すべて削除', danger: true }, { value: 'keep', label: '残す', primary: true }]);
    if (!how) return;
    removeRest = how === 'delete';
  } else if (!(await ask(`${head}\n${otherSitesText(site)}`, { ok: '最終稿にする' }))) return;
  const stored = await storeEdition(ep, site, cur);
  await versions.put({ ...stored, final: true });
  for (const v of rest) {
    if (removeRest) await versions.remove(v.id);
    else if (v.final) await versions.put({ ...v, final: false });
  }
  quietSave();
  await renderEpisodeVersions();
  toast(removeRest
    ? `${SITES[site].short}用の「${cur.name}」を最終稿にして、ほかの稿（${rest.length}件）を削除しました`
    : `${SITES[site].short}用の「${cur.name}」を最終稿にしました`);
}

async function episodeVersionUp() {
  const ep = episode();
  const site = editSite;
  const { from, to } = await raiseEdition(ep, site);
  await renderEpisodeVersions();
  toast(`${SITES[site].short}用を ${to.name}にしました（${from.name}は今の内容のまま残っています）`);
}

// 「最新稿だけ残す」（0.97）：作品の全話で、選んだサイトの稿のうち番号のいちばん大きい稿だけを残し、ほかの稿を削除する。
// 残した稿は「第1稿」にする。古い稿を表示していた話は、残した稿の内容に切り替える。ほかのサイトの稿・以前の版は変えない
async function keepLatestEditions() {
  await flush();
  const sites = siteList();
  const all = (await versions.editions(project.id)).filter((v) => v.kind === 'episode');
  const listOf = (ep, site) => all.filter((v) => v.episodeId === ep.id && v.site === site);
  const plan = (site) => {
    let remove = 0; let older = 0; let eps = 0;
    for (const ep of project.episodes) {
      const list = listOf(ep, site);
      if (!list.length) continue;
      const keep = sortEditions(list)[0];
      if (list.length > 1 || keep.name !== '第1稿') eps++;
      remove += list.length - 1;
      if (ep.editionIds?.[site] && ep.editionIds[site] !== keep.id) older++;
    }
    return { remove, older, eps };
  };
  const plans = Object.fromEntries(sites.map((s) => [s, plan(s)]));
  const res = await choose('どのサイトの稿を整理しますか？\n全話で、番号のいちばん大きい稿だけを残し、ほかの稿を削除します。残した稿は「第1稿」になります。',
    [{ value: 'next', label: '次へ', primary: true }],
    { select: { label: '投稿サイト', options: sites.map((s) => ({ value: s, label: `${SITES[s].short}用（削除する稿 ${plans[s].remove}件）` })), value: sites.includes(editSite) ? editSite : project.site } });
  if (!res) return;
  const site = res.value;
  const p = plans[site];
  if (!p.eps) { toast(`${SITES[site].short}用は、もう最新稿だけです`); return; }
  const msg = `${SITES[site].short}用の稿を整理します。\n`
    + `${p.remove ? `全話で、最新稿のほかの稿（${p.remove}件）を削除します。` : ''}残した稿は「第1稿」になります。\n`
    + `${p.older ? `古い稿を表示している話（${p.older}話）は、最新稿の内容に変わります。\n` : ''}`
    + `${otherSitesText(site)}\n⚠ 削除した稿は元に戻せません。心配なときは、先に「作品」→「保存…」で保存してください。`;
  if (!(await ask(msg, { ok: p.remove ? '削除する' : '第1稿にする', danger: !!p.remove }))) return;
  const now = new Date().toISOString();
  let removed = 0;
  for (const ep of project.episodes) {
    if (!listOf(ep, site).length) continue;
    const { list, cur } = await ensureEdition(ep, site);
    const stored = await storeEdition(ep, site, cur); // 今の内容を今の稿にしまってから比べる
    const fresh = list.map((v) => (v.id === stored.id ? stored : v));
    const keep = sortEditions(fresh)[0];
    for (const v of fresh) if (v.id !== keep.id) { await versions.remove(v.id); removed++; }
    if (keep.name !== '第1稿') await versions.put({ ...keep, name: '第1稿' });
    if (keep.id !== stored.id) {
      applyEdition(ep, site, keep.data);
      ep.siteUpdatedAt = { ...(ep.siteUpdatedAt || {}), [site]: versionTime(keep) };
      ep.updatedAt = now;
    }
    ep.editionIds = { ...(ep.editionIds || {}), [site]: keep.id };
  }
  changed();
  showEpisode();
  renderEpisodeList();
  toast(`${SITES[site].short}用の稿を整理しました（削除 ${removed}件・残した稿は第1稿）`);
}

async function removeEpisodeVersions(episodeId) {
  for (const v of await allEpisodeVersions(episodeId)) await versions.remove(v.id);
}

// --- 作品全体のバックアップ版 ---

// 作品の中身だけを取り出したコピー（id・クラウド連携は含めない）
function snapshot() {
  return JSON.parse(serialize(project)).project;
}

async function projectVersions() {
  return versions.restorePoints(project.id); // 中身（data）は持たない一覧。開くときに読む
}

async function saveVersion(name, memo = '', auto = false) {
  await flush();
  const v = {
    id: newVersionId(),
    kind: 'project',
    projectId: project.id,
    name,
    memo,
    auto,
    createdAt: new Date().toISOString(),
    chars: totalChars(project),
    episodes: project.episodes.length,
    data: snapshot(),
  };
  await versions.put(v);
  return v;
}

// 自動で残す：書いている間は10分ごと、画面を閉じる・切り替えるときにも
const AUTO_VERSION_MS = 10 * 60_000;
const DEFAULT_AUTO_VERSION_KEEP = 30;
function autoVersionKeep() {
  return Math.min(500, Math.max(1, Number(prefs.get('projectVersionKeep', DEFAULT_AUTO_VERSION_KEEP)) || DEFAULT_AUTO_VERSION_KEEP));
}

async function trimAutoVersions(projectId = project.id) {
  const autos = (await versions.restorePoints(projectId)).filter((v) => v.auto);
  for (const old of autos.slice(autoVersionKeep())) await versions.remove(old.id);
}
let autoDirty = false;
let lastAutoVersionAt = Date.now();

async function autoVersion(minInterval = AUTO_VERSION_MS) {
  if (!autoDirty || !project || Date.now() - lastAutoVersionAt < minInterval) return;
  autoDirty = false;
  lastAutoVersionAt = Date.now();
  const time = new Date().toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  await saveVersion(`自動保存 ${time}`, '', true);
  await trimAutoVersions();
}

async function openVersionSave() {
  const n = (await projectVersions()).filter((v) => !v.auto).length + 1;
  const form = $('version-save-form');
  form.name.value = `バックアップ${n}`;
  form.memo.value = '';
  $('version-save-dialog').showModal();
  form.name.select();
}

// 設定の「バックアップ」タブの一覧
async function renderProjectVersions() {
  const list = $('project-versions');
  list.replaceChildren();
  const all = await projectVersions();
  if (!all.length) { list.append(li('empty', 'まだありません')); return; }
  for (const v of all) {
    const meta = `${new Date(v.createdAt).toLocaleString('ja-JP')} ・ ${v.episodes}話 ・ ${v.chars.toLocaleString()}字${v.auto ? ' ・ 自動' : ''}`;
    list.append(listItem(v.name, meta, [
      button('開く', () => openVersion(v.id)),
      button('削除', () => deleteVersion(v).catch(fail), 'danger'),
    ]));
  }
}

// --- 版の確認画面（共通） ---

let currentVersion = null;
async function openVersion(id) {
  const v = await versions.get(id);
  if (!v) { toast('この変更履歴・復元ポイントは見つかりませんでした', true); return; }
  currentVersion = v;
  const ep = isEpisodeVersion(v) ? project.episodes.find((e) => e.id === v.episodeId) : null;
  $('version-title').textContent = v.name;
  $('version-copy').hidden = isEpisodeVersion(v);
  const info = $('version-info');
  info.replaceChildren();
  const row = (label, value, cls = '') => {
    info.append(Object.assign(document.createElement('dt'), { textContent: label }),
      Object.assign(document.createElement('dd'), { textContent: value, className: cls }));
  };
  const now = isEpisodeVersion(v) ? countChars(ep ? mainDraft(ep).body : '').all : totalChars(project);
  const diff = v.chars - now;
  row('保存日時', new Date(v.createdAt).toLocaleString('ja-JP'));
  if (isEpisodeVersion(v)) {
    row('エピソード', v.data.drafts ? format.episodeName(v.data, project.site) : (v.data.title || '（無題）'));
    row('本文', `${v.chars.toLocaleString()}字`);
  } else {
    row('小説タイトル', v.data.title || '（無題）');
    row('エピソード', `${v.episodes}話（今は${project.episodes.length}話）`);
    row('本文の合計', `${v.chars.toLocaleString()}字`);
  }
  row('今との差', diff === 0 ? '同じ' : `今より ${Math.abs(diff).toLocaleString()}字 ${diff > 0 ? '多い' : '少ない'}`, diff > 0 ? 'plus' : diff < 0 ? 'minus' : '');
  if (v.memo) row('メモ', v.memo);
  $('version-dialog').showModal();
}

async function restoreVersion(v) {
  // エピソードの稿は、その稿に切り替えるだけ（今の稿は今の内容のまま残る）
  if (isEpisodeVersion(v)) {
    const index = project.episodes.findIndex((e) => e.id === v.episodeId);
    if (index < 0) { toast('このエピソードは削除されています', true); return; }
    if (!v.site) { toast('以前の形式の版です（両サイトの稿に分けてあります）', true); return; }
    selectEpisode(index);
    if (v.site !== editSite) setEditSite(v.site);
    await switchEpisodeVersion(v.id);
    return;
  }
  if (!(await ask(`「${v.name}」の内容に戻しますか？\n今の内容は「${v.name}に戻す前」として自動で残ります。`))) return;
  await saveVersion(`${v.name}に戻す前`, `${new Date().toLocaleString('ja-JP')} に「${v.name}」へ戻す前の状態`);
  const restored = normalize({ ...v.data, id: project.id, links: project.links, createdAt: project.createdAt });
  restored.updatedAt = new Date().toISOString();
  await db.put(restored);
  showProject(restored, fileHandle);
  $('settings-dialog').close();
  toast(`作品全体を「${v.name}」に戻しました`);
}

async function copyVersion(v) {
  const p = normalize({ ...newProject(), ...v.data, title: `${v.data.title || '無題'}（${v.name}）` });
  p.updatedAt = new Date().toISOString();
  await switchTo(p);
  $('settings-dialog').close();
  toast(`「${v.name}」を別の作品として開きました（作品一覧から元の作品に戻れます）`);
}

async function deleteVersion(v) {
  if (!(await ask(`変更履歴・復元ポイント「${v.name}」を削除しますか？`))) return;
  if (!(await ask(`【最終確認】「${v.name}」を削除すると元に戻せません。削除しますか？`))) return;
  await versions.remove(v.id);
  toast(`変更履歴・復元ポイント「${v.name}」を削除しました`);
  if (isEpisodeVersion(v)) renderEpisodeVersions();
  else renderProjectVersions();
}

const BACKUP_REMIND_DAYS = 7;

// ---------- 前の版の全体バックアップ（.json）の復元 ----------

let pendingBackup = null;
let pendingBackupName = '';
let pendingBackupAcknowledge = null;
function openRestoreDialog(text, name = '', { acknowledge = null } = {}) {
  pendingBackup = parseBackup(text);
  pendingBackupName = name;
  pendingBackupAcknowledge = acknowledge;
  const when = pendingBackup.createdAt ? new Date(pendingBackup.createdAt).toLocaleString('ja-JP') : '不明';
  const titles = pendingBackup.projects.map((p) => p.title || '（無題）');
  $('restore-info').textContent =
    `${name ? `「${name}」\n` : ''}作成日時：${when}\n作品：${titles.length}件（${titles.slice(0, 5).join('、')}${titles.length > 5 ? ' ほか' : ''}）\nひな型・設定も戻します。`;
  $('restore-dialog').showModal();
}

async function runRestore(mode) {
  if (!pendingBackup) return;
  if (mode === 'replace' && !(await ask('【最終確認】この端末の作品をすべて消して、バックアップの内容に入れ替えます。よろしいですか？'))) return;
  const backup = pendingBackup;
  const loadedName = pendingBackupName;
  const acknowledge = pendingBackupAcknowledge;
  let keep = null;
  const before = await withBusy('復元中…', async () => {
    await flush();
    keep = await unsentSnapshot();
    const current = new Set((await db.all()).map((p) => p.id));
    await restoreBackup(backup, mode);
    await markRestoredAsSent(keep);
    return current;
  });
  pendingBackup = null;
  pendingBackupName = '';
  pendingBackupAcknowledge = null;
  if (loadedName && sync.parseName(loadedName)) sync.markLoaded(loadedName);
  if (acknowledge) sync.markChecked(acknowledge);
  // 戻した内容は送り済みとして記録した（markRestoredAsSent）。このあと書き換えたときだけ自動バックアップする
  const items = (backup.projects || []).filter((p) => p?.id).map((p) => ({ id: p.id, title: p.title || '無題' }));
  if (mode === 'replace') {
    // 入れ替え：この端末の作品はすべてバックアップの内容になった
    reportAndReload(`この端末の作品をすべて、バックアップの内容（${items.length}作品）に入れ替えました。`, { updatedList: items.filter((x) => before.has(x.id)), addedList: items.filter((x) => !before.has(x.id)) });
  } else {
    reportAndReload(`バックアップの内容を、この端末の作品とまとめました（${items.length}作品）。`, { addedList: items.filter((x) => !before.has(x.id)), updatedList: items.filter((x) => before.has(x.id)) });
  }
}

async function remindBackup() {
  if (sync.getState() === 'on') return;
  const projects = await db.all();
  if (!projects.some((p) => !isEmptyProject(normalize(p)))) return;
  const last = prefs.get('lastBackupAt', null);
  const days = last ? Math.floor((Date.now() - new Date(last)) / 86400000) : null;
  if (days === null || days >= BACKUP_REMIND_DAYS) {
    toast(days === null
      ? 'まだ全体のバックアップがありません。「設定」→「バックアップ」で自動バックアップの保存先を選ぶか、「作品」→「保存…」で保存しておくと安心です'
      : `最後のバックアップから${days}日たっています。「作品」→「保存…」か、「設定」→「バックアップ」の自動バックアップをおすすめします`);
  }
}

// ---------- 自動バックアップ（同期） ----------
// 仕組みは sync.js。ここは画面（状態の表示・起動時の確認・設定）。

let syncPending = null; // 「あとで」と答えた、他の端末の新しいバックアップ

// 自動バックアップの「クラウド」方式で使うサービス（「設定」→「クラウド」で選んだもの）
function syncProvider() {
  const p = activeProvider();
  return p?.backups ? p : null;
}

function savedSyncTargets() {
  const value = prefs.get('sync.episodeTargets', []);
  return Array.isArray(value) ? value : [];
}

function currentSyncTarget() {
  return [{ workId: project.workId, episodeIds: [episode().id] }];
}

// ---------- 自動バックアップに入れるエピソード（0.91） ----------
// 前に自動バックアップへ送ったときの、エピソードごとの中身の印：prefs 'sync.cloudSent' = { [workId]: { [エピソードの id]: 印 } }
// 印は中身だけから作る（更新日時などは含めない）ので、空白を入れて消しただけなら変わらない
function cloudSent() {
  const s = prefs.get('sync.cloudSent', null);
  return s && typeof s === 'object' ? s : {};
}

// 前に送ったときから中身が変わったエピソードと作品資料：[{ p, episodeIds, materials, sigs }]
function cloudChanges(projects) {
  const sent = cloudSent();
  const matSent = prefs.get('sync.materialsSent', {}) || {};
  const lastAt = Date.parse(sync.lastBackup()?.at || '') || 0;
  let seeded = false;
  const out = [];
  for (const p of projects) {
    let rec = sent[p.workId];
    if (!rec) {
      // 0.90 までは記録がない：最後の自動バックアップより前に書き換えたエピソードは送り済みとみなす
      rec = sent[p.workId] = {};
      for (const ep of p.episodes) if ((Date.parse(ep.updatedAt || '') || 0) <= lastAt) rec[ep.id] = episodeSignature(ep);
      seeded = true;
    }
    const sigs = {};
    for (const ep of p.episodes) {
      const sig = episodeSignature(ep);
      if (rec[ep.id] !== sig) sigs[ep.id] = sig;
    }
    const materials = matSent[p.workId] !== materialsSignature(p);
    if (materials || Object.keys(sigs).length) out.push({ p, episodeIds: Object.keys(sigs), materials, sigs });
  }
  if (seeded) prefs.set('sync.cloudSent', sent);
  return out;
}

// 読み込み・復元の前に呼ぶ：まだ自動バックアップへ送っていない、この端末の変更を覚えておく（0.92）
async function unsentSnapshot() {
  const keep = new Map(); // workId → { eps: Map(エピソードの id → 印), mat: 作品資料の印 | null }
  for (const c of cloudChanges(await allProjects())) keep.set(c.p.workId, { eps: new Map(Object.entries(c.sigs)), mat: c.materials ? materialsSignature(c.p) : null });
  return keep;
}

// 読み込み・復元のあと：読み込んだ内容はバックアップにあるものなので、送り済みとして記録する（すぐに自動バックアップしない）。
// 読み込みで変わらなかった、この端末のまだ送っていない変更は、そのまま次の自動バックアップに入れる
// reset：false のとき（ほかの端末の最新の記録を取り込んだとき）は、累積をやり直さない（0.97）
async function markRestoredAsSent(keep, { reset = true } = {}) {
  const sent = cloudSent();
  const mat = { ...(prefs.get('sync.materialsSent', {}) || {}) };
  for (const p of await allProjects()) {
    const k = keep?.get(p.workId);
    const rec = sent[p.workId] || (sent[p.workId] = {});
    for (const ep of p.episodes) {
      const sig = episodeSignature(ep);
      if (k?.eps.get(ep.id) !== sig) rec[ep.id] = sig;
    }
    const ms = materialsSignature(p);
    if (!(k?.mat && k.mat === ms)) mat[p.workId] = ms;
  }
  prefs.set('sync.cloudSent', sent);
  prefs.set('sync.materialsSent', mat);
  // 累積バックアップの起点を、読み込んだ今にする（0.97）。読み込みで消えなかった、この端末のまだ送っていない変更は、
  // 次の保存で「前に送ったときから変わったもの」として、また累積に入る
  if (reset) prefs.set('sync.cumulative', emptyCumulative());
}

// 累積バックアップ（0.97）：起点から今までに変えたエピソードと作品資料。記録がなければ、今を起点にする
function cumulativeRecord() {
  const c = prefs.get('sync.cumulative', null);
  if (c && typeof c === 'object') return normalizeCumulative(c);
  const fresh = emptyCumulative();
  prefs.set('sync.cumulative', fresh);
  return fresh;
}

// 自動バックアップの前に呼ぶ：中身が本当に変わったか
async function cloudHasChanges() {
  await flush();
  const projects = await allProjects();
  const saved = savedSyncTargets();
  const changes = cloudChanges(projects);
  if (!saved.length) return changes.length > 0;
  // 対象のエピソードを選んでいるとき：対象の中身か、その作品の資料が変わったか
  return changes.some((c) => c.materials && saved.some((t) => t.workId === c.p.workId)
    || c.episodeIds.some((id) => saved.some((t) => t.workId === c.p.workId && (t.episodeIds || []).includes(id))));
}

// onlyChanged：自動バックアップ。変わったエピソードだけを入れ、何も変わっていなければ null（保存しない）
async function buildEpisodeBackup(reason = 'auto-episode', targets = null, { onlyChanged = false } = {}) {
  // 表示中の稿は編集中の内容を稿ストアへ確定してからパックする。
  await flush();
  for (const site of project.sites) {
    const state = await ensureEdition(episode(), site);
    await storeEdition(episode(), site, state.cur);
  }
  await flush();
  const projects = await allProjects();
  // 入れるエピソード：指定があればそれ、「対象のエピソード」を選んでいればそれ、なければ前に送ったときから中身が変わったもの
  // （0.90 までは開いているエピソードだった。変わったものがなく、自動でないとき（この端末の記録を最新にする）は開いているエピソード）
  const changes = cloudChanges(projects);
  let chosen = targets?.length ? targets : savedSyncTargets();
  if (!chosen.length) {
    chosen = changes.filter((c) => c.episodeIds.length || c.materials).map((c) => ({ workId: c.p.workId, episodeIds: c.episodeIds }));
    if (!chosen.length) {
      if (onlyChanged) return null;
      chosen = currentSyncTarget();
    }
  }
  // 累積（0.97）：起点から今までに変えたエピソード・作品資料も、毎回すべて入れる（いちばん新しいファイルだけで足りるように）
  const cum = addToCumulative(cumulativeRecord(), changes);
  prefs.set('sync.cumulative', cum);
  const merged = withCumulative(chosen.map((t) => ({ workId: t.workId || projects.find((x) => x.id === t.projectId)?.workId, episodeIds: t.episodeIds })), cum, projects);
  chosen = merged.targets;
  // 作品資料（章・あらすじ・全体プロット・世界観・登場人物・メモ）は、前に送ったときから変わっていれば、または起点から変えていれば一緒に入れる
  const sent = prefs.get('sync.materialsSent', {}) || {};
  const nowSigs = {};
  const epSigs = {}; // 入れたエピソードの、今の中身の印（保存できたら「送った」と記録する）
  const planTargets = chosen.map((t) => {
    const p = projects.find((x) => x.workId === t.workId || x.id === t.projectId);
    if (!p) return null;
    const sig = materialsSignature(p);
    const materials = (sent[p.workId] !== sig || merged.materials.has(p.workId)) && !(p.workId in nowSigs);
    if (materials) nowSigs[p.workId] = sig;
    const ids = (t.episodeIds || []).filter((id) => p.episodes.some((e) => e.id === id));
    for (const id of ids) (epSigs[p.workId] ||= {})[id] = episodeSignature(p.episodes.find((e) => e.id === id));
    return { projectId: p.id, episodeIds: ids, materials };
  }).filter((t) => t && (t.episodeIds.length || t.materials));
  if (!planTargets.length) return onlyChanged ? null : buildEpisodeBackup(reason, currentSyncTarget());
  // 表現集（0.97）もまるごと入れる
  const made = await makeArchive({ scope: 'targets', targets: planTargets, phrases: phrasesForBackup(), reason, appVersion: APP_VERSION, device: { prefix: sync.prefix(), id: sync.deviceId() } });
  // 保存できたときだけ「送った」と記録する（失敗したら次の保存でもう一度入れる）
  made.afterSave = () => {
    prefs.set('sync.materialsSent', { ...(prefs.get('sync.materialsSent', {}) || {}), ...nowSigs });
    const s = cloudSent();
    for (const [workId, sigs] of Object.entries(epSigs)) s[workId] = { ...(s[workId] || {}), ...sigs };
    prefs.set('sync.cloudSent', s);
    recordSaved(made.pack, projects); // バックアップパック・「ファイル」の保存の「変更あり」から外す
  };
  // 共有フォルダに置くので、どの端末のものか分かるよう端末名を付ける（例：小説話_作品名_第3話@Win_20261030-073000.json）
  made.name = packFileName(made.pack, { device: sync.prefix() }).replace(/\.json$/i, ARCHIVE_EXT);
  // 知らせに出す名前：小説・作品名・第3話（作品資料も入れたときは「・作品資料」）
  const d = describePack(made.pack);
  made.label = ['小説', d.project, d.episode !== '—' ? d.episode : '', made.pack.items.some((x) => x.type === 'materials') ? '作品資料' : ''].filter(Boolean).join('・');
  return made;
}

// ---------- 端末ごとの最新の記録（0.97） ----------
// 端末ごとに「同期_端末名ID.ayabackup」を1つ置き、書いたら入力が少し止まったときに上書きする。
// 中身は累積と同じ（起点から変えた話と資料。ほかの端末から取り込んだものも入れる）で、書式は今のバックアップと同じ。
// ほかの端末の記録は、起動したとき・画面に戻ったとき・開いている間・保存の前に確かめ、新しければ黙って取り込む。
// 両方の端末で同じ話（資料）を書き換えていたときだけ、どちらを使うか聞く。
// 端末に残す記録（設定 sync.*。バックアップには入らない）
//   sync.liveSeen  … { [端末ID]: 取り込んだ、その端末の記録の日時 }
//   sync.liveFiles … { [ファイル名]: 確かめたときの更新日時 }（変わっていなければ中身を読まない）
//   sync.liveKnown … { [workId]: { [エピソードの id | '#materials']: 最後に見た中身の印 } }
//   sync.liveMine  … { [workId]: { [同]: この端末で書き換えたのを見つけた時刻(ms) } }
const LIVE_KEEP_MS = 30 * 24 * 3600_000; // これより前に変えた分は、最新の記録から外す

function prefObj(key) {
  const v = prefs.get(key, null);
  return v && typeof v === 'object' ? v : {};
}

// この端末で書き換えた話・資料を見つけて、その時刻を覚える。
// 初めて見る作品（この版にしたとき・新しく作ったとき）は、今の中身を覚えるだけ
function observeMine(projects, now = Date.now()) {
  const known = prefObj('sync.liveKnown');
  const mine = prefObj('sync.liveMine');
  for (const p of projects) {
    const first = !known[p.workId];
    const k = known[p.workId] || (known[p.workId] = {});
    const note = (key, sig) => {
      if (k[key] === sig) return;
      if (!first) (mine[p.workId] ||= {})[key] = now;
      k[key] = sig;
    };
    for (const ep of p.episodes) note(ep.id, episodeSignature(ep));
    note('#materials', materialsSignature(p));
  }
  const cutoff = now - LIVE_KEEP_MS;
  for (const [w, m] of Object.entries(mine)) {
    for (const [key, at] of Object.entries(m)) if (!(at >= cutoff)) delete m[key];
    if (!Object.keys(m).length) delete mine[w];
  }
  prefs.set('sync.liveKnown', known);
  prefs.set('sync.liveMine', mine);
  return mine;
}

// 自分の最新の記録を作る。入れるものがなければ null
async function buildLiveBackup() {
  await flush();
  if (project && episode()) {
    for (const site of project.sites) {
      const state = await ensureEdition(episode(), site);
      await storeEdition(episode(), site, state.cur);
    }
    await flush();
  }
  const projects = await allProjects();
  observeMine(projects);
  let cum = addToCumulative(cumulativeRecord(), cloudChanges(projects));
  cum = pruneCumulative(cum, Date.now() - LIVE_KEEP_MS);
  prefs.set('sync.cumulative', cum);
  const merged = withCumulative([], cum, projects);
  const targets = merged.targets.map((t) => {
    const p = projects.find((x) => x.workId === t.workId);
    return p ? { projectId: p.id, episodeIds: t.episodeIds, materials: merged.materials.has(t.workId) } : null;
  }).filter((t) => t && (t.episodeIds.length || t.materials));
  const phrases = phrasesForBackup(); // 表現集（0.97）は毎回まるごと入れる（小さいので）
  const settings = liveSettings(); // 設定（0.97）：書き換えた日時のあるものを毎回まるごと入れる（小さいので）
  if (!targets.length && !phrases && !settings) return null;
  const made = await makeArchive({
    scope: 'targets', targets, phrases, settings, reason: 'live', appVersion: APP_VERSION,
    device: { prefix: sync.prefix(), id: sync.deviceId() },
    live: { coveredFrom: new Date(cumulativeCoveredFrom(cum)).toISOString(), seen: prefObj('sync.liveSeen') },
  });
  made.name = sync.liveName();
  return made;
}

// ほかの端末の最新の記録を確かめ、新しいものを古い順に取り込む
async function pullLiveRecords() {
  if (sync.getState() !== 'on') return false;
  const files = await sync.listLive();
  const myName = sync.liveName();
  const myId = sync.deviceId();
  const fileSeen = prefObj('sync.liveFiles');
  const seen = prefObj('sync.liveSeen');
  const found = [];
  for (const f of files) {
    if (f.name === myName) continue;
    const stamp = String(f.modifiedTime || '');
    if (stamp && fileSeen[f.name] === stamp) continue;
    let archive;
    try {
      archive = await openArchive({ size: f.size, readRange: (s, e) => sync.readRange(f, s, e) });
    } catch (e) {
      console.warn('最新の記録を読めませんでした', f.name, e);
      continue;
    }
    const dev = archive.index.device?.id;
    const at = Date.parse(archive.index.createdAt || '') || 0;
    if (!dev || dev === myId || !at || at <= (Date.parse(seen[dev] || '') || 0)) {
      if (stamp) fileSeen[f.name] = stamp;
      continue;
    }
    found.push({ f, stamp, archive, dev, at });
  }
  prefs.set('sync.liveFiles', fileSeen);
  found.sort((a, b) => a.at - b.at);
  let any = false;
  for (const x of found) any = (await importLive(x)) || any;
  return any;
}

// ほかの端末の最新の記録を1つ取り込む
async function importLive({ f, stamp, archive, dev, at }) {
  const myId = sync.deviceId();
  const index = archive.index;
  const who = String(index.device?.prefix || '').replace(/_+$/, '') || 'ほかの端末';
  // その端末が、この端末の記録を最後に取り込んだときの、この端末の記録の日時（この端末の時計）
  const theirSeenOfMe = Date.parse(index.live?.seen?.[myId] || '') || 0;
  const finish = () => {
    const seen = prefObj('sync.liveSeen');
    seen[dev] = index.createdAt;
    prefs.set('sync.liveSeen', seen);
    if (stamp) prefs.set('sync.liveFiles', { ...prefObj('sync.liveFiles'), [f.name]: stamp });
    // sync.liveSeen に入れた日時より前に、その端末が作った日時付きバックアップは、起動時に知らせない（sync.findNewer）
  };
  // 表現集（0.97）：聞かずにまとめる（id ごとに、あとで書き換えた方。消したものは戻さない）
  let phrasesChanged = false;
  try {
    phrasesChanged = await mergeArchivePhrases(archive);
  } catch (e) {
    console.warn('最新の記録の表現集を読めませんでした', e);
  }
  if (phrasesChanged) {
    refreshPhrasesView();
    sync.markDirty(); // まとめた表現集を、この端末の記録にも入れる（ほかの端末にも届くように）
  }
  // 設定（0.97）：その端末で、この端末より新しく書き換えた設定を使う（聞かない）
  let settingsChanged = [];
  try {
    settingsChanged = await mergeArchiveSettings(archive);
  } catch (e) {
    console.warn('最新の記録の設定を読めませんでした', e);
  }
  if (settingsChanged.length) {
    refreshAfterSettings();
    sync.markLiveDirty(); // 受け取った設定を、この端末の記録にも入れる（3台目にも届くように）
    toast(`${who} で変えた設定を取り込みました`);
  }
  await flush();
  const projects = await allProjects();
  const mine = observeMine(projects);
  // その端末が、この端末の記録をまだ取り込んだことがない（この版にしたばかりなど）：
  // 日時付きのバックアップに送っていない変更も、この端末で書き換えたものとみなす（黙って上書きしないように）
  const unsent = theirSeenOfMe ? null : new Map(cloudChanges(projects).map((c) => [c.p.workId, c]));
  const isMine = (workId, key) => {
    if ((mine[workId]?.[key] || 0) > theirSeenOfMe) return true;
    const u = unsent?.get(workId);
    return !!u && (key === '#materials' ? u.materials : u.episodeIds.includes(key));
  };
  const reader = { ...archive, source: bufferedSource(archive.source) };
  const blockOf = (item, kind) => (index.blocks || []).find((b) => (item.blockIds || []).includes(b.id) && b.kind === kind);
  const take = [];
  const conflicts = [];
  for (const item of index.items || []) {
    if (item.type !== 'episode' && item.type !== 'materials') continue;
    const workId = item.project?.workId;
    const local = projects.find((p) => p.workId === workId);
    const block = blockOf(item, item.type);
    if (!block) continue;
    const data = await readArchiveBlock(reader, block);
    if (item.type === 'episode') {
      const localEp = local?.episodes.find((e) => e.id === data.id);
      if (localEp && episodeSignature(localEp) === episodeSignature(data)) continue; // 同じ中身
      const entry = { item, workId, key: data.id };
      if (localEp && isMine(workId, data.id)) conflicts.push({ ...entry, label: `「${local.title || '無題'}」${format.episodeName(localEp, local.site)}` });
      else take.push(entry);
    } else {
      if (local && materialsSignature(local) === materialsSignature(normalize({ ...local, ...data, id: local.id, workId, episodes: local.episodes }))) continue;
      const entry = { item, workId, key: '#materials' };
      if (local && isMine(workId, '#materials')) conflicts.push({ ...entry, label: `「${local.title || '無題'}」の作品資料（章・あらすじ・全体プロット・世界観・登場人物・メモ・伏線）` });
      else take.push(entry);
    }
  }
  if (conflicts.length) {
    const names = conflicts.slice(0, 8).map((c) => `・${c.label}`).join('\n') + (conflicts.length > 8 ? `\n・ほか${conflicts.length - 8}件` : '');
    const r = await choose(`${who} とこの端末の両方で、同じところを書き換えています。\n\n${names}\n\nどちらの内容を使いますか？\n`
      + `・${who}：この端末の内容は「変更履歴と復元ポイント」に残します。\n`
      + `・この端末：この端末の内容を ${who} に届けます（${who} で次に確かめたとき）。\n`
      + '・あとで：今は取り込みません。',
    [{ value: 'theirs', label: who }, { value: 'mine', label: 'この端末', primary: true }], { cancel: 'あとで' });
    if (r === null) {
      // あとで：このファイルが次に書き換わるまで聞かない（日時付きバックアップの知らせからも読み込める）
      if (stamp) prefs.set('sync.liveFiles', { ...prefObj('sync.liveFiles'), [f.name]: stamp });
      return false;
    }
    if (r === 'theirs') take.push(...conflicts);
    else {
      // この端末の内容を届ける：累積に入れ、最新の記録を書き直す
      prefs.set('sync.cumulative', addToCumulative(cumulativeRecord(), conflicts.map((c) => ({ workId: c.workId, episodeIds: c.key === '#materials' ? [] : [c.key], materials: c.key === '#materials' }))));
      sync.markDirty();
    }
  }
  if (take.length) {
    const keys = take.map((t) => t.item.key);
    await flush();
    const keep = await unsentSnapshot();
    await protectBeforeRestore(archive.pack, keys, f.name, { light: true });
    const restored = await restoreArchive(archive, { selected: keys });
    await markRestoredAsSent(keep, { reset: false });
    // 取り込んだ話・資料は、この端末の累積にも入れる（ほかの端末にも届くように）。中身の印も合わせる（この端末で書いたことにしない）
    const after = await allProjects();
    const known = prefObj('sync.liveKnown');
    const mineNow = prefObj('sync.liveMine');
    const changes = [];
    for (const t of take) {
      const p = after.find((x) => x.workId === t.workId);
      if (!p) continue;
      const k = known[t.workId] || (known[t.workId] = {});
      if (t.key === '#materials') {
        k['#materials'] = materialsSignature(p);
        changes.push({ workId: t.workId, episodeIds: [], materials: true });
      } else {
        const ep = p.episodes.find((e) => e.id === t.key);
        if (!ep) continue;
        k[t.key] = episodeSignature(ep);
        changes.push({ workId: t.workId, episodeIds: [t.key], materials: false });
      }
      if (mineNow[t.workId]) delete mineNow[t.workId][t.key];
    }
    prefs.set('sync.liveKnown', known);
    prefs.set('sync.liveMine', mineNow);
    prefs.set('sync.cumulative', addToCumulative(cumulativeRecord(), changes));
    // 開いている作品が変わったら、画面を読み直す（古い中身が画面に残って、あとで上書きしないように）
    if (project && restored.updatedList.some((x) => x.id === project.id)) {
      const p = await db.get(project.id);
      if (p) showProject(p);
    }
    const labels = take.map((t) => {
      const p = after.find((x) => x.workId === t.workId);
      const ep = t.key === '#materials' ? null : p?.episodes.find((e) => e.id === t.key);
      return ep ? format.episodeName(ep, p.site) : '作品資料';
    });
    toast(`${who} で書いた内容を取り込みました：${labels.slice(0, 3).join('、')}${labels.length > 3 ? ` ほか${labels.length - 3}件` : ''}`);
  }
  finish();
  return take.length > 0 || phrasesChanged || settingsChanged.length > 0;
}

// 日時付きのバックアップ（ほかの端末）の中身が、もうこの端末に届いているか（0.97。sync.findNewer から呼ぶ）。
// 入っている話・作品資料ごとに、この端末の今の中身と同じか、そのバックアップのあとにこの端末で書き換えたものなら「届いている」。
// 1つでも違えば false（「他の端末で新しいバックアップがあります」と知らせる）
async function backupAlreadyHere(archive) {
  const index = archive.index;
  const items = (index.items || []).filter((x) => x.type === 'episode' || x.type === 'materials');
  if (!items.length) return false;
  const made = Date.parse(index.createdAt || '') || 0;
  await flush();
  const projects = await allProjects();
  const mine = observeMine(projects);
  const newerHere = (workId, key) => !!made && (mine[workId]?.[key] || 0) > made;
  const reader = { ...archive, source: bufferedSource(archive.source) };
  for (const item of items) {
    const workId = item.project?.workId;
    const local = projects.find((p) => p.workId === workId);
    if (!local) return false;
    const block = (index.blocks || []).find((b) => (item.blockIds || []).includes(b.id) && b.kind === item.type);
    if (!block) return false;
    const data = await readArchiveBlock(reader, block);
    if (item.type === 'episode') {
      const ep = local.episodes.find((e) => e.id === data.id);
      if (!ep) return false;
      if (episodeSignature(ep) !== episodeSignature(data) && !newerHere(workId, data.id)) return false;
    } else {
      const same = materialsSignature(local) === materialsSignature(normalize({ ...local, ...data, id: local.id, workId, episodes: local.episodes }));
      if (!same && !newerHere(workId, '#materials')) return false;
    }
  }
  return true;
}

// ほかの端末から受け取った設定を、画面に反映する（表示・作品メニューの順・ひな型・リンク・記号・表現集）
function refreshAfterSettings() {
  applyProjectNavOrder();
  applyPrefs();
  renderTemplateSelects();
  renderReportLinks();
  if ($('links-menu').open) buildLinksMenu();
  renderSymbolList();
  refreshPhrasesView();
}

async function openSyncTargets() {
  const chosen = new Map(savedSyncTargets().map((x) => [x.workId, new Set(x.episodeIds || [])]));
  const box = $('sync-target-list');
  box.replaceChildren();
  for (const p of await allProjects()) {
    box.append(Object.assign(document.createElement('div'), { className: 'target-project', textContent: p.title || '無題' }));
    p.episodes.forEach((ep, i) => {
      const input = Object.assign(document.createElement('input'), { type: 'checkbox', value: `${p.workId}|${ep.id}`, checked: chosen.get(p.workId)?.has(ep.id) || false });
      const label = document.createElement('label');
      label.append(input, document.createTextNode(episodeDisplayName(p, ep, i)));
      box.append(label);
    });
  }
  $('sync-target-dialog').showModal();
}

function saveSyncTargets() {
  const grouped = new Map();
  for (const input of $('sync-target-list').querySelectorAll('input:checked')) {
    const [workId, episodeId] = input.value.split('|');
    if (!grouped.has(workId)) grouped.set(workId, []);
    grouped.get(workId).push(episodeId);
  }
  prefs.set('sync.episodeTargets', [...grouped].map(([workId, episodeIds]) => ({ workId, episodeIds })));
  sync.markDirty();
  toast(`${[...grouped.values()].reduce((n, x) => n + x.length, 0)}エピソードを自動バックアップの対象にしました`);
}

let managedBackupFiles = [];
let managedBackupLatest = null;
async function loadBackupManager() {
  const box = $('backup-file-list');
  const gen = ++backupManagerGen;
  box.replaceChildren(Object.assign(document.createElement('p'), { className: 'hint', textContent: '一覧を読み込んでいます…' }));
  managedBackupLatest = null;
  // 前の一覧の行を残さない（一覧が空・読み込み失敗のときに、並び順を変えると前のファイルが出てしまうため）
  backupRows = [];
  managedBackupFiles = [];
  $('backup-filter-device').querySelectorAll('label').forEach((l) => l.remove());
  backupDeviceFilter = new Map();
  // 名前の形が違うファイル（「… (2).json」など）も出す。出ないと、ここから消せないため
  // 一覧を読み終わるまで、読み込み中の画面を出す（中身の情報は、そのあと一覧の中で少しずつ足す）
  try { managedBackupFiles = await withBusy('バックアップの一覧を読み込み中…', () => sync.listManaged()); }
  catch (e) { if (gen === backupManagerGen) box.textContent = `一覧を読み込めませんでした：${e.message}`; return; }
  if (gen !== backupManagerGen) return;
  managedBackupLatest = managedBackupFiles.find((f) => !f.nameless) || null;
  box.replaceChildren();
  if (!managedBackupFiles.length) { box.textContent = 'バックアップファイルはありません。'; return; }
  // まずファイル名と日時だけで一覧を出す（すぐに選べる・消せる）。
  // 中の管理情報は、あとから少しずつ読んで足す（全部を一度に読むと、ファイルが多いとき一覧が出てこないため）
  const progress = Object.assign(document.createElement('p'), { className: 'hint' });
  box.append(progress);
  const when = (f, info) => {
    const t = info?.desc?.createdAt ? Date.parse(info.desc.createdAt) : f.at;
    return t ? fmtTime(new Date(t).toISOString()) : '日時不明';
  };
  const fileMeta = (f, info) => `${f.name}\n${when(f, info)}・${info?.desc ? backupDescriptionLine(info.desc) : `端末：${f.prefix || '不明'}${info ? '' : '・内容を確認中…'}`}${info?.size ? `・${Math.ceil(info.size / 1024).toLocaleString()}KB` : ''}${info?.error ? `・⚠ ${info.error}` : ''}`;
  const rows = managedBackupFiles.map((f) => {
    const input = Object.assign(document.createElement('input'), { type: 'checkbox', value: f.id });
    const row = Object.assign(document.createElement('label'), { className: 'file-row' });
    const name = Object.assign(document.createElement('span'), { className: 'file-name', textContent: f.name.replace(/\.(ayabackup|json)$/i, '') });
    const metaEl = Object.assign(document.createElement('span'), { className: 'file-meta', textContent: fileMeta(f, null) });
    row.append(input, name, metaEl);
    box.append(row);
    return { f, row, name, metaEl, info: null, at: f.at || 0 };
  });
  backupRows = rows;
  backupDeviceFilter = new Map();
  $('backup-manage-order').value = prefs.get('backupList.order', 'desc') === 'asc' ? 'asc' : 'desc';
  renderBackupFilters();
  applyBackupView();
  const targets = rows.slice(0, 300);
  let done = 0;
  const showProgress = () => { progress.textContent = `内容を確認しています…（${done}／${targets.length}件）`; };
  showProgress();
  await Promise.all(targets.map(async (r) => {
    const info = await inspectBackupFile(r.f);
    if (gen !== backupManagerGen) return;
    r.info = info;
    if (info) {
      r.name.textContent = info.alias;
      r.metaEl.textContent = fileMeta(r.f, info);
      // 日時は中の作成日時を優先（ファイル名の日時と同じ）
      const t = info.desc?.createdAt ? Date.parse(info.desc.createdAt) : 0;
      if (t) r.at = t;
    }
    done++;
    showProgress();
    if (renderBackupFilters()) applyBackupView(); else applyBackupFilter(r);
  }));
  if (gen !== backupManagerGen) return;
  progress.remove();
  applyBackupView();
}

// ---------- バックアップファイルの管理：並び順と絞り込み ----------
// 内容（環境・作品全体・作品情報・エピソード）と端末で絞り込む。チェックを付けたものに当てはまるファイルだけを出す
// （どれにもチェックがなければ全部。内容と端末の両方にチェックがあれば、両方に当てはまるもの）。隠すだけで消しはしない
const BACKUP_KINDS = [['env', '環境'], ['project', '作品全体'], ['materials', '作品情報'], ['episode', 'エピソード'], ['unknown', '内容不明']];
let backupRows = [];
const backupKindFilter = new Set();
let backupDeviceFilter = new Map(); // 端末名 → チェックが付いているか

const rowDevice = (r) => {
  const d = r.info?.desc?.device;
  return (d && d !== '不明' ? d : r.f.prefix) || '不明';
};
// 中身を読み終えていないものは、どの内容のチェックでも出す
function rowKinds(r) {
  if (!r.info) return null;
  const k = r.info.kinds;
  if (!k) return ['unknown'];
  const out = BACKUP_KINDS.map(([x]) => x).filter((x) => k[x]);
  return out.length ? out : ['unknown'];
}
function applyBackupFilter(r) {
  const kinds = rowKinds(r);
  const kindOk = !backupKindFilter.size || !kinds || kinds.some((k) => backupKindFilter.has(k));
  const anyDevice = [...backupDeviceFilter.values()].some(Boolean);
  const deviceOk = !anyDevice || backupDeviceFilter.get(rowDevice(r)) === true;
  r.row.hidden = !(kindOk && deviceOk);
  if (r.row.hidden) r.row.querySelector('input').checked = false; // 隠したものは選択から外す（気づかずに消さないため）
}

// 端末のチェックボックスを、一覧にある端末の分だけ作る。増えたら true
function renderBackupFilters() {
  const kindBox = $('backup-filter-kind');
  if (!kindBox.querySelector('label')) {
    for (const [k, label] of BACKUP_KINDS) {
      const input = Object.assign(document.createElement('input'), { type: 'checkbox', checked: backupKindFilter.has(k) });
      input.addEventListener('change', () => { if (input.checked) backupKindFilter.add(k); else backupKindFilter.delete(k); applyBackupView(); });
      const l = document.createElement('label');
      l.append(input, label);
      kindBox.append(l);
    }
  }
  const devices = [...new Set(backupRows.map(rowDevice))].sort((a, b) => (a === '不明') - (b === '不明') || collator.compare(a, b));
  if (devices.length === backupDeviceFilter.size && devices.every((d) => backupDeviceFilter.has(d))) return false;
  const box = $('backup-filter-device');
  box.querySelectorAll('label').forEach((l) => l.remove());
  for (const d of devices) {
    if (!backupDeviceFilter.has(d)) backupDeviceFilter.set(d, false);
    const input = Object.assign(document.createElement('input'), { type: 'checkbox', checked: backupDeviceFilter.get(d) });
    input.addEventListener('change', () => { backupDeviceFilter.set(d, input.checked); applyBackupView(); });
    const l = document.createElement('label');
    l.append(input, d);
    box.append(l);
  }
  for (const d of [...backupDeviceFilter.keys()]) if (!devices.includes(d)) backupDeviceFilter.delete(d);
  return true;
}

// 保存日時の順に並べ、絞り込みを当てる。いちばん新しいものに「最新」を付ける
function applyBackupView() {
  const box = $('backup-file-list');
  const asc = $('backup-manage-order').value === 'asc';
  const sorted = [...backupRows].sort((a, b) => (asc ? a.at - b.at : b.at - a.at));
  // 「最新」は、中身を読めたバックアップのうち一番新しいもの
  const newest = backupRows.filter((r) => r.info && !r.info.error).reduce((m, r) => (!m || r.at > m.at ? r : m), null);
  for (const r of sorted) {
    applyBackupFilter(r);
    const alias = r.info?.alias || r.f.name.replace(/\.(ayabackup|json)$/i, '');
    r.name.textContent = r === newest ? `最新　${alias}` : alias;
    box.append(r.row);
  }
  managedBackupFiles = sorted.map((r) => r.f);
  const shown = sorted.filter((r) => !r.row.hidden).length;
  let note = box.querySelector('.backup-filter-note');
  if (!note) note = Object.assign(document.createElement('p'), { className: 'hint backup-filter-note' });
  note.textContent = shown === sorted.length ? '' : `絞り込みで ${sorted.length - shown}件を隠しています（${shown}／${sorted.length}件を表示）`;
  if (note.textContent) box.prepend(note); else note.remove();
}

// 保存先のファイルの中身を読むのは、同時に3件まで（一覧を開いたときに通信が詰まらないように）。
// iPhone・Android はメモリが少ないことがあるので1件ずつ（全作品のパックのような大きいファイルを同時に読むと、アプリが落ちることがある）
const BACKUP_READ_LIMIT = /iPhone|iPod|Android/.test(navigator.userAgent) ? 1 : 3;
// 前の版の .json は、一覧ではファイルの先頭のこれだけを読む（管理情報は先頭にある。本文・稿は読まない）
const BACKUP_HEAD_BYTES = 256 * 1024;
// 管理情報が先頭にない古い形のファイルは、これより大きければ iPhone・Android では一覧で中身を読まない（丸ごと読むと落ちることがあるため）
const BACKUP_FULL_READ_MAX = BACKUP_READ_LIMIT === 1 ? 2 * 1024 * 1024 : Infinity;
// 前の版（0.50 まで）のバックアップは .json。新しい形式は .ayabackup
const isLegacyBackupName = (name) => /\.json$/i.test(name || '');
// 自動バックアップの保存先にあるファイルを、新しい形式として部分的に読む元
const syncSource = (f) => ({ size: f.size, readRange: (start, end) => sync.readRange(f, start, end) });
let backupReading = 0;
let backupReadQueue = [];
let backupManagerGen = 0;
// read：読み方（既定は丸ごと）
function queuedBackupRead(f, read = (x) => sync.read(x)) {
  return new Promise((resolve, reject) => {
    backupReadQueue.push({ f, read, resolve, reject });
    pumpBackupReads();
  });
}
function pumpBackupReads() {
  while (backupReading < BACKUP_READ_LIMIT && backupReadQueue.length) {
    const { f, read, resolve, reject } = backupReadQueue.shift();
    backupReading++;
    Promise.resolve().then(() => read(f)).then(resolve, reject).finally(() => { backupReading--; pumpBackupReads(); });
  }
}

// 一覧用に、バックアップの中身の見出し（本文・稿を除いたもの）を読む。
// 新しい形式（.ayabackup）は索引だけを読む。
// 前の版の .json は、まず先頭だけを読み、管理情報から作る。作れない古い形のファイルだけ丸ごと読む。戻り値：{ pack, size } ／ { tooLarge, size }
async function readBackupSummary(f) {
  const retry = (read) => queuedBackupRead(f, read).catch((e) => (e?.name === 'AbortError' ? Promise.reject(e) : queuedBackupRead(f, read)));
  if (!isLegacyBackupName(f.name)) {
    const opened = await retry((x) => openArchive(syncSource(x)));
    return { pack: opened.pack, size: f.size };
  }
  const head = await retry((x) => sync.readStart(x, BACKUP_HEAD_BYTES));
  if (head.complete) return { pack: parseAnyBackup(head.text), size: f.size || new Blob([head.text]).size };
  const fromHead = packFromHead(parseBackupHead(head.text));
  if (fromHead) return { pack: fromHead, size: f.size };
  if ((f.size || Infinity) > BACKUP_FULL_READ_MAX) return { tooLarge: true, size: f.size };
  const text = await retry((x) => sync.read(x));
  return { pack: parseAnyBackup(text), size: f.size || new Blob([text]).size };
}
// 一覧の画面を閉じたら、まだ読んでいないものは読まない
function cancelQueuedBackupReads() {
  const waiting = backupReadQueue;
  backupReadQueue = [];
  for (const w of waiting) w.reject(Object.assign(new Error('取りやめました'), { name: 'AbortError' }));
}

// バックアップの中身を読んで、一覧用の別名・種類・管理情報にする（同じファイルは読み直さない）。
// 戻り値：{ alias, priority, desc, size, error? }／null（取りやめた）
const backupInspections = new Map();
function inspectBackupFile(f) {
  const key = `${f.id}|${f.name}`;
  if (!backupInspections.has(key)) {
    // 読めなかったときは一度だけ読み直す（iPhone で通信が一瞬切れたときなどに「不明」と出さないため）
    backupInspections.set(key, readBackupSummary(f).then(({ pack, size, tooLarge }) => {
      if (tooLarge) {
        return {
          alias: f.name.replace(/\.json$/i, ''), priority: 5, size,
          error: '前の版で作った大きいファイルのため、一覧では中身を読みません（「内容を確認」で読めます）',
          desc: { kind: '不明', environment: '不明', novel: '不明', scope: '不明', project: '不明', episode: '不明', device: f.prefix || '不明' },
        };
      }
      // ファイル名ではなく中の管理情報から、利用者向けの別名と種類を作る
      const summary = packSummary(pack);
      const episodeItems = pack.items.filter((x) => x.type === 'episode');
      const projectItems = pack.items.filter((x) => x.type === 'project');
      const materialItems = pack.items.filter((x) => x.type === 'materials');
      const priority = episodeItems.length ? 0 : projectItems.length ? 1 : materialItems.length ? 2 : 3;
      let alias;
      if (pack.reason === 'manual-episode' && episodeItems.length === 1) alias = `${episodeItems[0].project?.title || '無題'}／${episodeName(episodeItems[0].episode)}`;
      else if (episodeItems.length) alias = `エピソード ${episodeItems.length}件（${summary.projects.map((p) => p.title).join('、')}）`;
      else if (projectItems.length) alias = projectItems.length === 1 ? `作品全体「${projectItems[0].project?.title || '無題'}」` : `全小説 ${projectItems.length}作品`;
      else if (materialItems.length) alias = `作品資料「${materialItems[0].project?.title || '無題'}」`;
      else alias = '環境設定';
      const desc = describePack(pack);
      const kinds = { env: desc.environment === 'あり', project: projectItems.length > 0, materials: materialItems.length > 0, episode: episodeItems.length > 0 };
      return { alias, priority, kinds, desc, size };
    }).catch((e) => {
      if (e?.name === 'AbortError') { backupInspections.delete(key); return null; }
      return {
        alias: '内容を確認できないバックアップ', priority: 9, error: e?.message || String(e),
        desc: { kind: '不明', environment: '不明', novel: '不明', scope: '不明', project: '不明', episode: '不明', device: f.prefix || '不明' },
      };
    }));
  }
  return backupInspections.get(key);
}

async function openBackupManager() {
  const usable = sync.getState() === 'on';
  $('backup-manage-hint').textContent = usable
    ? ''
    : '保存先が利用できません。サーバへの自動バックアップで保存先を設定してください。';
  $('backup-files-delete').disabled = !usable;
  $('backup-file-inspect').disabled = !usable;
  $('backup-manage-dialog').showModal();
  if (usable) await loadBackupManager();
}

function selectedManagedFiles() {
  const ids = new Set([...$('backup-file-list').querySelectorAll('input:checked')].map((x) => x.value));
  return managedBackupFiles.filter((f) => ids.has(String(f.id)));
}

async function inspectManagedBackup() {
  const files = selectedManagedFiles();
  if (files.length !== 1) { toast('内容を確認するファイルを一つ選んでください', true); return; }
  const legacy = isLegacyBackupName(files[0].name);
  const opened = await runTask('load', () => (legacy ? sync.read(files[0]) : openArchive(syncSource(files[0]))), { button: $('backup-file-inspect'), dialog: $('backup-manage-dialog'), busy: legacy ? 'ファイルを読み込み中…' : 'バックアップの索引を読み込み中…', done: null, closeOnSuccess: false });
  if (!opened) return;
  $('backup-manage-dialog').close();
  toast('読み込みが完了しました\n戻す内容を選んでください');
  if (legacy) await inspectBackupText(opened, files[0].name, { acknowledge: managedBackupLatest });
  else renderBackupInspection(opened, files[0].name, { acknowledge: managedBackupLatest });
}

async function deleteManagedBackups() {
  const files = selectedManagedFiles();
  if (!files.length) { toast('削除するファイルを選んでください', true); return; }
  const names = files.slice(0, 8).map((f) => `・${f.name}`).join('\n') + (files.length > 8 ? `\nほか${files.length - 8}件` : '');
  const where = sync.mode() === 'cloud' ? `${syncProvider()?.label || 'クラウド'}の「${sync.folderName()}」` : `フォルダ「${sync.folderName()}」`;
  if (!(await ask(`${where}から、次の${files.length}件のファイルを完全に削除します。\n${names}\n\nごみ箱にも残さないため、削除したファイルは元に戻せません。削除してよろしいですか？`, { ok: `${files.length}件を完全に削除`, danger: true }))) return;
  let deleted = 0;
  let recycled = 0;
  const failed = [];
  await withBusy('削除中…', async () => {
    for (const f of files) {
      try {
        if ((await sync.removeForever(f)) === 'recycled') recycled++; else deleted++;
      } catch (e) {
        console.warn(e);
        failed.push(`・${f.name}：${e?.message || e}`);
      }
    }
  });
  backupInspections.clear();
  await loadBackupManager();
  const lines = [];
  if (deleted) lines.push(`${deleted}件のファイルを完全に削除しました`);
  // 個人用 OneDrive などは、完全削除をアプリに許していない。ごみ箱に移ったことを伝える
  if (recycled) lines.push(`${recycled}件は、このクラウドでは完全に削除できないため、ごみ箱に移しました（ごみ箱を空にすると完全に消えます）`);
  if (failed.length) lines.push(`${failed.length}件は削除できませんでした：\n${failed.slice(0, 3).join('\n')}`);
  if (failed.length || recycled) await inform(lines.join('\n'));
  else toast(lines.join('\n'));
}

function syncStatusShort() {
  const st = sync.getState();
  if (st === 'off' || st === 'unsupported') return '';
  if (st === 'need-folder') return '⚠ サーバへのバックアップ先が未設定';
  if (st === 'need-permission') return '⚠ サーバへの自動バックアップ停止中（許可切れ）';
  if (st === 'need-login') return '⚠ サーバへの自動バックアップ停止中（ログインが必要）';
  if (syncPending) return '⚠ 他の端末で更新あり（自動バックアップ停止中）';
  if (sync.getError()) return '⚠ サーバへの自動バックアップに失敗';
  if (!sync.isChecked()) return 'サーバへの自動バックアップ：確認中';
  const last = prefs.get('lastAutoBackupAt', null);
  return last ? 'サーバ保存 ' + fmtTime(last) : 'サーバへの自動バックアップ 有効';
}

function renderSyncState() {
  const st = sync.getState();
  const m = sync.mode();
  const cloud = syncProvider();
  const cloudLabel = cloud?.label || 'クラウド';
  const b = $('sync-attention');
  const attention = syncPending ? '⚠ 他の端末の更新を確認'
    : st === 'need-folder' ? '⚠ 自動バックアップのフォルダを選ぶ'
    : st === 'need-permission' ? '⚠ 自動バックアップを再開'
      : st === 'need-login' ? `⚠ ${cloudLabel}にログイン（自動バックアップ）`
        : '';
  b.textContent = attention;
  b.hidden = !attention;

  const sel = $('sync-mode');
  const cloudOpt = sel.querySelector('option[value="cloud"]');
  cloudOpt.textContent = cloudLabel;
  sel.value = m;
  sel.querySelector('option[value="folder"]').disabled = !sync.folderSupported && m !== 'folder';
  cloudOpt.disabled = !cloud?.isConfigured() && m !== 'cloud';

  // バックアップ先のフォルダ（フォルダ方式：端末のフォルダ／クラウド方式：クラウドのフォルダ）
  const backupInfo = m === 'cloud' ? cloud?.backupFolderInfo?.() : null;
  $('sync-folder-line').textContent = m === 'folder' ? `バックアップ先：${sync.folderName() || '（まだ選んでいません）'}`
    : m === 'cloud' ? `バックアップ先：${backupInfo ? `${cloudLabel}の「${backupInfo.name}」` : '（まだ選んでいません）'}` : '';
  $('sync-folder-line').hidden = !$('sync-folder-line').textContent;
  $('sync-choose').textContent = m === 'folder' ? (sync.folderName() ? 'フォルダを選び直す…' : 'フォルダを選ぶ…')
    : st === 'need-login' ? `${cloudLabel}にログイン` : (backupInfo ? 'フォルダを選び直す・作る…' : 'フォルダを選ぶ・作る…');
  $('sync-folder-row').hidden = !(m === 'folder' || m === 'cloud');

  const last = sync.lastBackup();
  const lastText = last ? `\n最後に同期したバックアップ：${last.name}（${fmtTime(last.at)}）` : '';
  const err = sync.getError() ? `\n⚠ 前回の保存に失敗しました：${sync.getError()}` : '';
  const text = st === 'off' ? '止まっています。保存先を選ぶと始まります。'
    : st === 'need-folder' ? '⚠ バックアップ先のフォルダを選んでください（「フォルダを選ぶ」）。選ぶまでは保存しません。'
    : st === 'unsupported' ? (m === 'folder' ? `このブラウザではフォルダを使えません。「${cloudLabel}」を選んでください。` : `${cloudLabel}を使うには、「クラウド」タブで接続IDを入れてください。`)
      : st === 'need-permission' ? `⚠ 「${sync.folderName()}」への書き込みの許可が切れています。上の「自動バックアップを再開」を押してください。`
        : st === 'need-login' ? `⚠ ${cloudLabel}へのログインが必要です。上のボタン（または下の「${cloudLabel}にログイン」）を押してください。`
          : syncPending ? '⚠ 他の端末で新しいバックアップが保存されています。上の「他の端末の更新を確認」を押してください（それまで自動バックアップは止まります）。'
            : `「${sync.folderName()}」に、画面を離れるときと、入力が${sync.intervalMin()}分止まったときに（中身が変わったときだけ）保存しています。この端末の分は最新${sync.keepCount()}件まで残します。`;
  $('sync-status').textContent = text + lastText + err;
  // 保存先が使えないときは一覧を出せない（ほかの場所のファイルは「ファイル」→「開く…」で開ける）
  $('sync-manage').disabled = st !== 'on';
  if (project) updateStatus();
}

// 起動したとき・保存先を変えたとき・「他の端末の更新を確認」：他の端末のほうが新しいバックアップを保存していないか調べる
async function runSyncCheck({ manual = false } = {}) {
  if (sync.getState() !== 'on') {
    if (manual) toast('自動バックアップの保存先が使えません（設定 → バックアップ）', true);
    return;
  }
  let r;
  try {
    // 押して確かめるときは、終わるまで読み込み中の画面を出す（起動時の確認は裏で行う）
    r = manual
      ? await withBusy('他の端末の更新を確認中…', () => sync.findNewer({ ignoreSeen: manual }))
      : await sync.findNewer({ ignoreSeen: manual });
  } catch (e) {
    renderSyncState();
    if (manual) fail(e);
    return;
  }
  if (!r) {
    syncPending = null;
    sync.markChecked();
    if (manual) toast('他の端末の新しいバックアップはありません');
    return;
  }
  // 新しいバックアップがある：お知らせとバックアップの一覧を、1つの画面で出す（どの OS・保存先でも同じ）
  await openSyncRestore('sync', { notice: r });
}

/**
 * 読み込み・復元のあと：どの作品が「新しい小説として増えた」「中身が置き換わった」「この端末のまま」かを知らせ、
 * 変わった作品を開いてから画面を読み直す（古い作品が表示されたままで、何が変わったか分からない、とならないように）。
 * 開く作品：今開いている作品が置き換わったならそのまま。そうでなければ、追加した作品 → 置き換えた作品の順で最初のもの。
 * res = { addedList, updatedList, keptList }（[{ id, title }]）
 */
function reportAndReload(head, { addedList = [], updatedList = [], keptList = [] }) {
  const names = (list) => list.slice(0, 10).map((x) => `「${x.title}」`).join('、') + (list.length > 10 ? ` ほか${list.length - 10}作品` : '');
  const lines = [head];
  if (addedList.length) lines.push(`・新しい小説として追加（${addedList.length}）：${names(addedList)}`);
  if (updatedList.length) lines.push(`・中身を置き換え（${updatedList.length}）：${names(updatedList)}`);
  if (keptList.length) lines.push(`・この端末のまま（${keptList.length}）：${names(keptList)}`);
  if (!addedList.length && !updatedList.length) lines.push('変わった作品はありません。');
  const current = prefs.get('currentId', null);
  let open = null;
  if (updatedList.some((x) => x.id === current)) open = { ...updatedList.find((x) => x.id === current), how: 'この小説は中身を置き換えました' };
  else if (addedList.length) open = { ...addedList[0], how: '追加した小説を開きました' };
  else if (updatedList.length) open = { ...updatedList[0], how: '中身を置き換えた小説を開きました' };
  if (open) {
    prefs.set('currentId', open.id);
    lines.push('', `いま開いているのは「${open.title}」です（${open.how}）。ほかの作品は「作品一覧」から開けます。`);
  }
  prefs.set('restoredReport', lines.join('\n'));
  location.reload();
}

// 環境を読み込んだあと、つなぎ直し・フォルダの選び直しが要るかを知らせる文
function environmentFollowUp(res) {
  if (!res) return '';
  const lines = [];
  if (res.providerChanged || res.idsChanged) lines.push('・使うクラウドかクライアントIDが変わりました。「設定」→「クラウド」でログインし直してください。');
  if (res.cloudChanged?.some((k) => /folder|backupFolder/i.test(k))) lines.push('・保存先フォルダの設定を読み込みました。この端末で使えないときは「設定」でフォルダを選び直してください。');
  if (res.cloudChanged?.includes('sync.mode')) lines.push('・自動バックアップの方式を読み込みました。「設定」→「バックアップ」で保存先が使えるか確かめてください（フォルダ方式は、この端末でフォルダを選び直す必要があります）。');
  return lines.length ? `\n\n${lines.join('\n')}` : '';
}

/**
 * バックアップから小説を1つ読み込む（「読み込む」「ファイルから選ぶ」のあと。どの OS・端末でも同じ）
 *   バックアップの中の小説を選び（今開いている小説と同じものがあれば、それが最初に選ばれている）、
 *   「上書き」… 今開いている小説を、選んだ小説の内容（タイトルから全部）で置き換える。置き換える前の内容は、作品のバックアップ版に残す
 *   「新小説」… 選んだ小説を、新しい小説として追加して開く
 *   「キャンセル」… 何もしない
 * newest：そのときいちばん新しいバックアップ。一覧にある過去版をあえて選んだときは、既存の最新までを確認済みにする
 * 戻り値：読み込んだら true（キャンセルは false）
 */
async function loadBackupAs(text, name, { newest = null } = {}) {
  const backup = parseBackup(text);
  const novels = (backup.projects || []).filter((p) => p?.id).map((p) => normalize(p));
  const env = environmentSummary(backup);
  if (!novels.length && !env.length) { toast('このバックアップには小説も環境も入っていません', true); return false; }
  const time = (p) => Date.parse(p.updatedAt || 0) || 0;
  novels.sort((a, b) => time(b) - time(a));
  const same = novels.find((p) => p.id === project.id);
  const label = (p) => `${p.title || '無題'}（${p.episodes.length}話・${fmtTime(p.updatedAt)} 更新）`;
  const cur = project.title || '無題';
  // 一覧の最後に「環境」（設定・ひな型・リンクなど）も入れる。選ぶと、環境だけを読み込む
  const options = novels.map((p) => ({ value: p.id, label: label(p) }));
  if (env.length) options.push({ value: ENV_CHOICE, label: '⚙ 環境設定' });
  const r = await choose(`「${name}」から読み込みます。\n\n`
    + `・上書き：いま開いている小説「${cur}」を、選んだ小説の内容（タイトルから全部）で置き換えます。置き換える前の内容は「作品のバックアップ版」に残します。\n`
    + '・新小説：選んだ小説を、新しい小説として追加して開きます（いま開いている小説はそのまま残ります）。'
    + (env.length ? '\n・一覧の最後の「⚙ 環境」を選ぶと、小説ではなく設定・ひな型・リンクなどを読み込みます（どちらのボタンでも、次に読み込み方を選べます）。' : ''),
  [{ value: 'overwrite', label: '上書き', danger: true }, { value: 'new', label: '新小説', primary: true }],
  { select: { label: 'バックアップの中の小説・環境', options, value: (same || novels[0])?.id ?? ENV_CHOICE } });
  if (!r) return false;
  if (r.value === ENV_CHOICE) return loadEnvironmentFrom(backup, name, env);
  const src = novels.find((p) => p.id === r.value);
  if (!src) { toast('読み込む小説を選んでください', true); return false; }
  await withBusy('復元中…', async () => {
    await flush();
    const keep = await unsentSnapshot();
    // ひな型・リンク・アカウントなどの設定も、この端末の設定を消さずにまとめる
    mergeSharedPrefs(backup.prefs);
    renderTemplateSelects();
    buildLinksMenu();
    const now = new Date().toISOString();
    // 選んだ小説の稿（第N稿）も一緒に読み込む（新しい id にして、エピソードの「今の稿」もそれに合わせる）
    const editions = (backup.versions || []).filter((v) => v?.projectId === src.id && isEpisodeVersion(v));
    const idMap = new Map(editions.map((v) => [v.id, newVersionId()]));
    const withEditions = (p) => {
      for (const ep of p.episodes) if (ep.editionIds) ep.editionIds = Object.fromEntries(Object.entries(ep.editionIds).map(([s, id]) => [s, idMap.get(id) || id]));
      return p;
    };
    const putEditions = async (projectId) => { for (const v of editions) await versions.put({ ...structuredClone(v), id: idMap.get(v.id), projectId }); };
    if (r.choice === 'overwrite') {
      await saveVersion(`「${name}」で上書きする前（自動）`, '', true);
      // 上書きでは稿もそっくり入れ替える。消す前の端末全体の状態は「同期の前の状態」として残す
      await savePreRestoreArchive(name, { environment: true, scope: 'all', reason: 'pre-restore', appVersion: APP_VERSION, device: { prefix: sync.prefix(), id: sync.deviceId() } });
      const p = withEditions(normalize({ ...structuredClone(src), id: project.id, workId: project.workId, links: project.links || {}, updatedAt: now }));
      await versions.removeEditions(p.id);
      await putEditions(p.id);
      await db.put(p);
      showProject(p);
    } else {
      const p = withEditions(normalize({ ...structuredClone(src), id: format.makeId(), workId: format.makeId(), links: {}, updatedAt: now }));
      await putEditions(p.id);
      await switchTo(p);
    }
    syncPending = null;
    await markRestoredAsSent(keep);
    sync.markLoaded(name);
    if (newest && newest.name !== name) sync.markChecked(newest);
  });
  if (r.choice === 'overwrite') {
    await inform(`復元が完了しました\n\nいま開いている小説を、「${name}」の「${src.title || '無題'}」の内容で上書きしました。\n（上書きする前の内容は「変更履歴と復元ポイント」に残しています。稿もバックアップのものに入れ替えました）`);
  } else {
    await inform(`復元が完了しました\n\n「${name}」の「${src.title || '無題'}」を、新しい小説として追加して開きました。\n（前に開いていた「${cur}」はそのまま残っています。「作品一覧」から開けます）`);
  }
  returnToEditor();
  return true;
}

const ENV_CHOICE = '__environment__';


// バックアップの「環境」（設定・ひな型・リンク・アカウントなど）を読み込む。小説は変えない。読み込んだら画面を読み直す
async function loadEnvironmentFrom(backup, name, env) {
  const list = env.map((l) => '・' + l).join('\n');
  const how = await choose(`「${name}」の環境を読み込みます。小説は変わりません。\n\n入っているもの：\n${list}\n\n`
    + '・まとめる：この端末の設定を残したまま、足りないものを足します（ひな型・リンク・TXT インポートの条件は足し合わせ、アカウントは空の欄だけ埋めます）。\n'
    + '・置き換える：バックアップの設定で上書きします（表示・ファイル・自動バックアップの間隔なども）。\n'
    + '端末の名前（プレフィックス）・ログイン・クライアントIDは、どちらでも変わりません（この端末のものをそのまま使います）。',
  [{ value: 'replace', label: '置き換える', danger: true }, { value: 'merge', label: 'まとめる', primary: true }]);
  if (!how) return false;
  await withBusy('復元中…', async () => {
    await flush();
    const res = applyEnvironment(backup, how);
    prefs.set('restoredReport', `復元が完了しました\n「${name}」の環境を${how === 'merge' ? 'まとめて' : '置き換えて'}読み込みました。\n${list}${environmentFollowUp(res)}`);
  });
  location.reload();
  return true;
}

// 一覧に出ないバックアップ（ほかの場所に置いたものなど）を、ファイルを選んで読み込む
async function syncFromFile(mode) {
  const src = await openFrom('バックアップのファイルを選ぶ', { kind: 'backup' });
  if (!src) return false;
  const opened = await openBackupSource(src);
  const newest = (await sync.listAll().catch(() => []))[0] || null;
  if (opened.archive) { renderBackupInspection(opened.archive, src.name, { acknowledge: newest }); return true; }
  // 前の版の .json
  const { text } = opened;
  const isNewPack = isPack(text);
  if (!isBackup(text) && !isNewPack) { toast('あや綴りのバックアップファイルではありません', true); return false; }
  if (isNewPack) { await inspectBackupText(text, src.name); return true; }
  if (mode === 'restore') { openRestoreDialog(text, src.name); return true; }
  return loadBackupAs(text, src.name, { newest });
}

// 開いている間は自動バックアップを一時停止する画面（設定と、バックアップの各画面）
const AUTO_BACKUP_PAUSE_DIALOGS = ['settings-dialog', 'backup-pack-dialog', 'backup-manage-dialog', 'backup-inspect-dialog', 'sync-restore-dialog', 'restore-dialog'];
let syncCheckDeferred = false;

// 許可・ログインが戻っていれば、起動時の確認をする
async function syncResumeIfReady() {
  // 設定・バックアップの画面を開いている間は確かめない（閉じたときに確かめる）
  if (sync.isPaused()) { syncCheckDeferred = true; return; }
  await sync.refresh();
  if (sync.getState() === 'on' && !sync.isChecked() && !syncPending) await runSyncCheck();
  // 画面に戻ってきたとき：ほかの端末の最新の記録を取り込む（0.97）
  else if (sync.getState() === 'on' && sync.isChecked()) await sync.pullLive();
}

async function resolveSyncAttention() {
  if (syncPending) { await runSyncCheck({ manual: true }); return; }
  if (sync.getState() === 'need-folder') { openSettings('backup'); return; }
  const ok = await sync.resume(); // Google ドライブ（ホーム画面のアプリ）では、ここでページごと Google へ移動する
  if (!ok) { toast(sync.mode() === 'folder' ? '書き込みが許可されませんでした' : 'ログインできませんでした', true); return; }
  toast('自動バックアップを再開しました');
  await runSyncCheck();
}

/**
 * 保存先のバックアップ（全端末：Win_・Mac_・iPhone_・iPad_・android_ など）の一覧から選ぶ。新しい順、先頭が「最新」。
 * mode 'sync'    …「他の端末の更新を確認」：選んだバックアップの内容を使う（普通は最新を選ぶ）
 * mode 'restore' …「バックアップから戻す」：選んだバックアップに戻す（次の画面で「まとめる／入れ替える」）
 * notice（sync のみ）… 新しいバックアップが見つかったとき（起動時・保存の前）の { entry, localChanged }。
 *   お知らせと一覧を同じ画面に出し、「この端末の記録を使う」「あとで（読み込まない）」も選べるようにする。どの OS・保存先でも同じ。
 */
async function openSyncRestore(mode = 'restore', { notice = null } = {}) {
  const isSync = mode === 'sync';
  const dialog = $('sync-restore-dialog');
  $('sync-restore-title').textContent = notice ? '他の端末で新しいバックアップがあります' : isSync ? '他の端末の記録を読み込む' : 'バックアップから戻す';
  const n = $('sync-restore-notice');
  n.hidden = !notice;
  if (notice) {
    const { entry, localChanged } = notice;
    const who = `${entry.prefix || '（プレフィックスなし）'}　${fmtTime(new Date(entry.at).toISOString())}`;
    n.textContent = `⚠ 他の端末（${who}）で、新しいバックアップが保存されています。`
      + (localChanged ? '\nこの端末にも、まだ保存していない変更があります。' : '')
      + '\n下の一覧から読み込むものを選んでください（先頭の「最新」が候補です）。'
      + (localChanged ? '\n他の端末の記録を使わないときは「この端末の記録を使う」を押すと、今の内容をすぐ保存して最新にします。' : '');
  }
  $('sync-restore-hint').textContent = '';
  // お知らせのときは「この端末の記録を使う」「あとで／読み込まない」、そうでなければ「閉じる」
  const keep = $('sync-keep-mine');
  const later = $('sync-later');
  const skip = $('sync-skip');
  keep.hidden = !(notice && notice.localChanged);
  // 「あとで」は、この端末にも保存していない変更があるときだけ（決めるまで自動バックアップを止めておく）。
  // 「読み込まない」は、お知らせのときはいつも出す（0.97。前は変更があるときに出なかった）
  later.hidden = !(notice && notice.localChanged);
  later.textContent = 'あとで';
  skip.hidden = !notice;
  $('sync-restore-close').hidden = !!notice;
  let decided = false;
  const decide = () => { decided = true; };
  const doLater = () => {
    if (!notice) return;
    if (notice.localChanged) {
      // あとで：決めるまで自動バックアップは止めておく（先に保存すると、他の端末の更新が隠れてしまうため）
      syncPending = notice.entry;
    } else {
      syncPending = null;
      sync.markChecked(notice.entry); // 読み込まない：次に起動したとき同じことは聞かない
    }
    renderSyncState();
  };
  keep.onclick = async () => {
    const ok = await runTask('backup', async () => {
      const ok = await sync.backupNow({ force: true, build: () => buildEpisodeBackup('auto-episode') });
      if (!ok) throw new Error('保存できませんでした：' + (sync.getError() || '原因不明'));
      return true;
    }, { button: keep, dialog, closeOnSuccess: false, done: 'バックアップを作成しました\nこの端末の記録が最新になります' });
    if (!ok) return;
    decide();
    dialog.close();
    syncPending = null;
    sync.markChecked(notice.entry);
  };
  later.onclick = () => { decide(); dialog.close(); doLater(); };
  // 読み込まない：このバックアップ（と、それより前のもの）を確認済みにして、自動バックアップを続ける。
  // この端末の保存していない変更は、次の自動バックアップで保存する
  skip.onclick = () => {
    decide();
    dialog.close();
    syncPending = null;
    sync.markChecked(notice.entry);
    renderSyncState();
    toast('読み込みませんでした');
  };
  // Esc などで閉じたときは「あとで／読み込まない」と同じ
  dialog.onclose = () => { if (notice && !decided) doLater(); };

  const list = $('sync-restore-list');
  const filter = $('sync-restore-filter');
  list.replaceChildren(li('empty', '読み込み中…'));
  filter.replaceChildren(new Option('すべての端末', ''));
  dialog.showModal();
  let files;
  // 一覧に出ないファイルも選べるように（押したその場でファイル選択を出す）
  $('sync-from-file').onclick = () => {
    try { syncFromFile(mode).then((done) => { if (done) { decide(); dialog.close(); } }).catch(fail); } catch (err) { fail(err); }
  };
  try {
    // 一覧を読み終わるまで、読み込み中の画面を出す（バックアップの保存のときと同じ）
    files = await withBusy('バックアップの一覧を読み込み中…', () => sync.listAll());
  } catch (e) {
    list.replaceChildren(li('empty', '一覧を読み込めませんでした：' + e.message + '（「ファイルから選ぶ」は使えます）'));
    return;
  }
  const keyOf = (f) => f.prefix || '__none__';
  const prefixes = [...new Set(files.map(keyOf))].sort((a, b) => collator.compare(a, b));
  for (const p of prefixes) filter.append(new Option(`${p === '__none__' ? '（プレフィックスなし）' : p}（${files.filter((f) => keyOf(f) === p).length}件）`, p));
  const last = sync.lastBackup()?.name;
  const render = () => {
    const shown = files.filter((f) => !filter.value || keyOf(f) === filter.value);
    list.replaceChildren();
    if (!shown.length) { list.append(li('empty', 'まだバックアップはありません')); return; }
    for (const f of shown.slice(0, 300)) {
      const tags = [fmtTime(new Date(f.at).toISOString())];
      if (f === files[0]) tags.push('最新');
      if (f.mine) tags.push('この端末');
      if (f.name === last) tags.push('前回同期したもの');
      // 最初はどのボタンも強調しない。押したボタンだけ「処理中」の色になる（runTask）
      const act = button(isSync ? '読み込む' : '選ぶ', async () => {
        if (!isLegacyBackupName(f.name)) {
          const opened = await runTask('load', () => openArchive(syncSource(f)), { button: act, dialog, busy: 'バックアップの索引を読み込み中…', done: null, closeOnSuccess: false });
          if (!opened) return;
          decide();
          dialog.close();
          toast('索引を読み込みました\n戻す内容を選んでください');
          renderBackupInspection(opened, f.name, { acknowledge: files[0] });
          return;
        }
        // 前の版の .json
        const read = await runTask('load', async () => {
          const text = await sync.read(f);
          // 種類は先頭だけで見分ける（丸ごと読むのは、このあと内容を確かめるときの1回だけにする）
          const format = fileFormat(text);
          if (format === null) throw new Error('ファイルの中身を読み取れませんでした（壊れているか、あや綴りのファイルではありません）');
          return { text, isPack: format === PACK_FORMAT };
        }, { button: act, dialog, busy: 'ファイルを読み込み中…', done: null, closeOnSuccess: false });
        if (!read) return;
        const { text, isPack: packFile } = read;
        if (packFile) {
          decide();
          dialog.close();
          toast('読み込みが完了しました\n戻す内容を選んでください');
          await inspectBackupText(text, f.name, { acknowledge: files[0] });
          return;
        }
        if (isSync) {
          // 一覧の画面は開いたまま、その上で「上書き／新小説／キャンセル」を聞く（キャンセルなら一覧に戻る）
          if (!(await loadBackupAs(text, f.name, { newest: files[0] }))) return;
          decide();
          dialog.close();
          return;
        }
        dialog.close();
        openRestoreDialog(text, f.name, { acknowledge: files[0] });
      });
      const item = listItem(f.name, tags.join('・'), [act]);
      list.append(item);
      // 中の管理情報（自動／手動・環境・範囲・作品・話・端末）は、あとから読んで足す
      const metaEl = item.querySelector('.item-meta');
      // 通信が多くなりすぎないよう、上から60件まで
      if (list.children.length <= 60) describeBackupFile(f).then((d) => { if (d && metaEl.isConnected) metaEl.textContent = `${tags.join('・')}\n${backupDescriptionLine(d)}`; });
    }
  };
  filter.onchange = render;
  render();
}

// 一覧に出す管理情報の1行。分からないところは「不明」
function backupDescriptionLine(d) {
  return `${d.kind}・環境：${d.environment}・小説：${d.novel}・範囲：${d.scope}・作品：${d.project}・話：${d.episode}・端末：${d.device}`;
}

// 保存先にあるバックアップの中身を読んで、一覧用の情報にする（同じファイルは読み直さない）
function describeBackupFile(f) {
  return inspectBackupFile(f).then((x) => x?.desc || null);
}

async function exportPreSync() {
  const saved = await meta.get('preSyncBackup');
  if (!saved) { toast('同期の前の状態はありません'); return; }
  const d = new Date(saved.createdAt);
  const p = (n) => String(n).padStart(2, '0');
  // 前の版（0.50 まで）で残したものは、全体バックアップの .json（text）
  const r = saved.blob
    ? await localFile.saveAs(saved.blob, saved.name || `同期の前_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${ARCHIVE_EXT}`, BACKUP_TYPES, ARCHIVE_MIME, (write) => withBusy('保存中…', write))
    : await localFile.saveAs(saved.text, backupFileName('同期の前', d), WORK_TYPES, 'application/json', (write) => withBusy('保存中…', write));
  if (r) toast('同期の前の状態を書き出しました（「設定」→「バックアップ」→「バックアップファイルの管理」から戻せます）');
}

// ---------- クラウド（設定の「クラウド」タブ） ----------

// 使うクラウド（Google ドライブ／OneDrive）を切り替える。つなぎ直すため、画面を読み直す
async function changeCloudProvider(id) {
  const current = activeProvider();
  const next = id === 'none' ? null : providers.find((p) => p.id === id);
  if (id !== 'none' && !next) return;
  if (next === current) return;
  const nextLabel = next?.label || 'なし';
  const currentLabel = current?.label || 'なし';
  const usingBackup = sync.mode() === 'cloud';
  if (!(await ask(`利用できるクラウドを「${nextLabel}」に切り替えますか？\n画面を読み直します。`
    + (usingBackup ? (next
      ? `\nサーバへの自動バックアップも「${nextLabel}」を利用します（${currentLabel}のバックアップは消えません）。`
      : '\nクラウド方式の自動バックアップは、別のクラウドを選ぶまで利用できなくなります。') : ''),
  { ok: '切り替える', danger: false }))) {
    $('cloud-provider').value = current?.id || 'none';
    return;
  }
  await flush();
  prefs.set('cloud.provider', next?.id || 'none');
  prefs.set('settingsTab', 'cloud');
  prefs.set('restoredMessage', `利用できるクラウドを「${nextLabel}」にしました`);
  location.reload();
}

function renderCloudActions() {
  const p = activeProvider();
  $('cloud-provider').value = p?.id || 'none';
  const login = $('cloud-login');
  const configured = !!p?.isConfigured?.();
  login.disabled = !configured;
  // 0.85：ログイン・ログアウトは1つのボタンで切り替える
  const signedIn = configured && !!p.isSignedIn?.();
  login.textContent = !p ? 'ログイン' : signedIn ? `${p.label}からログアウト` : `${p.label}にログイン`;
  $('cloud-login-state').textContent = !p ? '利用するクラウドを選んでください。'
    : !configured ? '先に接続IDを設定してください。'
      : signedIn ? 'ログイン中' : 'ログインしていません';
}

async function toggleCloudLogin() {
  const p = activeProvider();
  if (p?.isConfigured?.() && p.isSignedIn?.()) return logoutCloud(p);
  return loginCloud();
}

async function logoutCloud(p) {
  if (!(await ask(`${p.label}からログアウトしますか？\nサーバへの自動バックアップは、ログインし直すまで止まります。`, { ok: 'ログアウト' }))) return;
  await flush();
  p.signOut();
  renderCloudActions();
  await sync.refresh().catch(() => {});
  renderSyncState();
  toast(`${p.label}からログアウトしました`);
}

async function loginCloud() {
  const p = activeProvider();
  if (!p) { toast('利用するクラウドを選んでください', true); return; }
  if (!p.isConfigured?.()) { toast('先にドライブの接続IDを設定してください', true); return; }
  await flush();
  await p.signIn();
  renderCloudActions();
  renderSyncState();
  if (p.isSignedIn?.()) toast(`${p.label}にログインしました`);
}

// 保存先フォルダ（端末ごとの設定）
function renderCloudFolder(p) {
  const wrap = Object.assign(document.createElement('div'), { className: 'cloud-folder' });
  const f = p.folderInfo();
  wrap.append(Object.assign(document.createElement('div'), {
    className: 'cloud-folder-name',
    textContent: `保存先フォルダ：${f.name}${f.id && !f.isDefault ? `（ID：${f.id}）` : ''}`,
  }));
  const row = Object.assign(document.createElement('div'), { className: 'button-row' });
  const after = (folder) => {
    if (!folder) return;
    renderCloudActions();
    renderSyncState();
    toast(`「ファイル」の保存先を「${folder.name}」にしました（自動バックアップの場所は「バックアップ」タブで決めます）`);
  };
  // エディター内の画面で、クラウドのフォルダを選ぶ・作る（iPhone・iPad でも使える）
  const choose = button('フォルダを選ぶ・作る…', async () => {
    const folder = await driveBrowse({ p, mode: 'folder', title: '保存先のフォルダを選ぶ' });
    if (!folder) return;
    p.setFolder(folder);
    after(folder);
  });
  row.append(choose);
  if (!f.isDefault) {
    const top = p.rootName || p.label;
    row.append(button(`${top}の一番上に戻す`, async () => {
      if (!(await ask(`保存先を、${top}の一番上に戻しますか？（保存済みのファイルは移動しません）`))) return;
      p.resetFolder();
      renderCloudActions();
      renderSyncState();
    }));
  }
  wrap.append(row);
  return wrap;
}

// ---------- コピー・編集補助 ----------

const copySources = {
  'novel-title': () => ['小説タイトル', project.title],
  synopsis: () => ['あらすじ', project.synopsis],
  'project-memo': () => [`メモ「${currentMemo().title || DEFAULT_MEMO_TITLE}」`, currentMemo().body],
  'ep-title': () => ['エピソードタイトル', cur().title],
  foreword: () => ['前書き', convert(editSite, cur().foreword)],
  body: () => ['本文', convert(editSite, cur().body)],
  afterword: () => ['後書き', convert(editSite, cur().afterword)],
  'free-memo': () => ['フリーメモ', episode().freeMemo],
  plot: () => ['プロット', episode().plot],
  'x-text': () => ['X の投稿文', epReport().x],
  'narou-report-title': () => ['活動報告のタイトル', epReport().narouTitle],
  'narou-report-body': () => ['活動報告の本文', epReport().narouBody],
};

async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
    document.body.append(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

// 目次の「⋯」→「タイトルをコピー」（章・エピソード）
function copyTitle(text, label) {
  if (!text) { toast(`${label}は空です`); return; }
  writeClipboard(text).then((ok) => toast(ok ? `${label}「${text}」をコピーしました` : 'コピーできませんでした', !ok)).catch(fail);
}

async function copyText(text, label) {
  const ok = await writeClipboard(text);
  toast(ok ? `${label}をコピーしました` : 'コピーできませんでした', !ok);
}

// 全体プロット・設定・登場人物の画面
const sectionOpts = { onChange: () => changed(), toast, copy: (t, label) => copyText(t, label).catch(fail) };
const outline = chapterList($('chapters'), () => project.chapters, {
  ...sectionOpts,
  label: (ch) => chapterLabel(ch),
  name: (ch) => chapterName(ch),
  onChange: (what) => { changed(); if (what?.chapterTitle) renderEpisodeList(); },
  addChapter: (afterIndex) => addChapter(afterIndex),
  moveChapter: (ch, d) => moveChapter(ch, d),
  moveChapterTo: (ch, to) => moveChapterTo(ch, to),
  toc: { get: (ch) => !!ch.toc, set: (ch, on) => setChapterToc(ch, on), shown: (ch) => visibleChapterIds().has(ch.id) },
  removeChapter: (ch) => removeChapter(ch),
  episodeCount: (ch) => episodeCountIn(ch),
  find: (target, label) => openFind(target, label),
  replace: (t, extra) => openReplace(t, extra),
  // 「以降」：章に結び付けない、これから先のプロット（0.97）
  rest: { get: () => project.outlineRest || '', set: (v) => { project.outlineRest = v; } },
  // 章のプロットで選んだ文章を、エピソードのプロットの最後へ写す（0.97）。戻り値は履歴に付ける話のタイトル（できなければ null）
  episodes: () => project.episodes.map((ep, i) => ({ id: ep.id, chapterId: ep.chapterId || '', label: episodeName(ep) })), // 名前は目次と同じ
  sendToEpisode: (episodeId, text) => {
    const ep = project.episodes.find((e) => e.id === episodeId);
    if (!ep) { toast('そのエピソードは見つかりません', true); return null; }
    const cur = ep.plot || '';
    ep.plot = cur ? `${cur.replace(/\n+$/, '')}\n${text}` : text;
    touchEpisode(ep);
    if (ep === episode()) showEpisode(); // 開いている話なら、プロット欄にも出す
    return episodeName(ep, project.site);
  },
});
// 表現集（0.97）：すべての作品で使う。上のバーの「執筆｜表現集」で、小説の画面と入れ替える
const phrasesUI = initPhrases($('phrasebook'), {
  prefs, toast, ask, askText,
  copy: (t, label) => copyText(t, label).catch(fail),
  onChange: () => sync.markDirty(), // 最新の記録・自動バックアップに入れる
});

// ほかの端末・バックアップから表現集を取り込んだら、表示中の表現集を描き直す（書いている途中なら描き直さない）
function refreshPhrasesView() {
  if (!document.body.classList.contains('phrase-mode')) return;
  if ($('phrasebook').contains(document.activeElement) && document.activeElement !== document.body) return;
  phrasesUI.render();
}

// 自動バックアップ・最新の記録に入れる表現集（空なら null）
function phrasesForBackup() {
  const book = phraseBook((k, d) => prefs.get(k, d));
  return phraseBookEmpty(book) ? null : book;
}

// エピソードの入力欄で選んだ文字を、表現集に登録する（0.97）。
// 本文・前書き・後書きのほか、最後に触った入力欄（プロット・メモなど）で選んでいれば、そちらを使う
function addSelectionToPhrases() {
  const picked = (t) => (t && !t.closest('dialog') && typeof t.selectionStart === 'number' ? t.value.slice(t.selectionStart, t.selectionEnd) : '');
  const text = [lastEditable, target()].map(picked).find((s) => s.trim()) || '';
  if (!text.trim()) { toast('表現集・語彙集に登録する文字を選択してから押してください'); return; }
  return phrasesUI.addFromText(text.trim());
}

function setPhraseMode(on) {
  document.body.classList.toggle('phrase-mode', on);
  $('phrasebook').hidden = !on;
  // ボタンは、今出ていない方の画面の名前にする（押すとそちらへ）
  const b = $('mode-switch');
  b.textContent = on ? '執筆' : '表現';
  b.title = on ? '小説を書く画面に戻る' : '表現集・語彙集に切り替える（思いついた表現や語をメモする。すべての作品で共通）';
  b.setAttribute('aria-pressed', String(on));
  closeMenus();
  if (on) phrasesUI.render(true); // すかさず書けるよう、入力欄にカーソルを置く
}

// 設定・登場人物の「テキストに書き出す」→「ファイルに保存」
const tableOpts = {
  ...sectionOpts,
  fileBase: () => project.title || '作品',
  save: (text, name, what) => saveTextTo(text, name, { title: `${what}を保存`, kind: 'txt' })
    .then((r) => { if (r) toast(savedMessage(r, what)); }).catch(fail),
};
const worldTable = categorizedTable($('world-tables'), () => project.world, {
  ...tableOpts, columns: WORLD_COLUMNS, itemLabel: '項目', title: '世界観・用語', exportKey: 'world', memberSource: () => project.characters,
});
const characterTable = categorizedTable($('character-tables'), () => project.characters, {
  ...tableOpts, columns: CHARACTER_COLUMNS, itemLabel: '人物', title: '登場人物', exportKey: 'characters', orgSource: () => project.world,
});

// TXT インポート（確定するまで作品は変更しない）
const importScreen = initImport({
  db, versions, meta, prefs, toast, fail,
  getProject: () => project,
  flush: () => flush(),
  switchTo: (p) => switchTo(p),
  importAsNewEdition: (p, ep, site, draft) => importAsNewEdition(p, ep, site, draft),
  imageMatchDialog: (items, site, opts) => imageMatchDialog(items, site, site, opts), // 0.94：取り込む話の画像の対応
  closeSettings: () => $('settings-dialog').close(),
  withBusy,
  returnToEditor,
  // 0.84：インポートのファイルは端末から選ぶだけ（クラウドから読み取る画面は渡さない）
});

// 伏線（エピソードの「伏線」タブと、作品の「伏線一覧」）
fsUI = initForeshadow({
  prefs, ask, toast,
  getProject: () => project,
  getEpisode: () => episode(),
  changed: () => changed(),
  openEpisode: (id, tab) => openEpisodeAt(id, tab),
});

csUI = initCrossSearch({
  prefs,
  getProject: () => project,
  openHit: (ref, first) => openSearchHit(ref, first),
});

// ストーリー構成（0.97）：場面・人物・地域等ごとに書いた流れを年表に並べ、章にまとめて全体プロットへ写す
stUI = initStory({
  container: $('story'),
  prefs, ask, askText, choose, toast,
  find: (target, label) => openFind(target, label),
  replace: (t, extra) => openReplace(t, extra),
  copy: (text, label) => copyText(text, label).catch(fail),
  selectAll: (id) => selectAllIn(id),
  paste: (id) => pasteInto(id).catch(fail),
  selectText: (t, index, length) => jumpToText(t, index, length),
  getProject: () => project,
  changed: () => changed(),
  chapterName: (ch) => chapterName(ch),
  addOutlineChapter: (title) => addChapter(project.chapters.length - 1, title),
  outlineChanged: () => { renderEpisodeList(); if (view === 'outline') outline.render(); },
});

// 入力欄の中の文字を選んで見せる（1行の欄は、その欄までスクロールするだけ）
function selectInField(t, index, length) {
  if (!t) return;
  if (t.tagName === 'INPUT') {
    t.focus({ preventScroll: true });
    t.setSelectionRange(index, index + length);
    t.scrollIntoView({ block: 'center' });
  } else jumpToText(t, index, length);
}

// 串刺し検索の結果を押したとき：その内容を、対応する画面（あらすじ・全体プロット・表・メモ・伏線一覧・エピソード）で開く
function openSearchHit(ref, first) {
  if (!project) return;
  const { index, length } = first;
  switch (ref.kind) {
    case 'synopsis':
      setView('synopsis');
      selectInField(el.synopsis, index, length);
      break;
    case 'outline': {
      if (!project.chapters.some((c) => c.id === ref.chapterId)) { toast('その章は削除されています'); return; }
      outline.select(ref.chapterId);
      setView('outline');
      const box = $('chapters');
      if (index < ref.titleLen) selectInField(box.querySelector('.chapter-title'), index, length);
      else selectInField(box.querySelector('.chapter-plot'), index - ref.titleLen, length);
      break;
    }
    case 'outline-log': // 全体プロットの章の履歴（0.97）
      if (!project.chapters.some((c) => c.id === ref.chapterId)) { toast('その章は削除されています'); return; }
      outline.select(ref.chapterId);
      setView('outline');
      selectInField($('chapters').querySelector('.chapter-log'), index, length);
      break;
    case 'outline-rest': // 全体プロットの「以降」（0.97）
      outline.selectRest();
      setView('outline');
      selectInField($('chapters').querySelector('.rest-plot'), index, length);
      break;
    case 'story': // ストーリー構成の項目（0.97）：「場面・人物・地域等」でその項目を開き、当たった文字を選ぶ
      setView('story');
      if (!stUI.openPiece(ref.pieceId, index, length)) toast('その項目は削除されています');
      break;
    case 'story-row': // 年表の行の名前（0.97）：年表でその行を選び、名前の欄の文字を選ぶ
      setView('story');
      if (!stUI.openRow(ref.row, index, length)) toast('その行はもうありません');
      break;
    case 'world':
    case 'characters':
      if (!(ref.kind === 'world' ? project.world : project.characters)?.items?.some((x) => x.id === ref.itemId)) { toast('その項目は削除されています'); return; }
      setView(ref.kind);
      (ref.kind === 'world' ? worldTable : characterTable).showOnly(ref.itemId);
      break;
    case 'memo':
      if (!project.memos.some((m) => m.id === ref.memoId)) { toast('そのメモは削除されています'); return; }
      setView('project-memo');
      selectMemo(ref.memoId);
      if (ref.inTitle) selectInField($('memo-title'), index, length);
      else selectInField($('project-memo'), index, length);
      break;
    case 'foreshadow': {
      const fs = (project.foreshadows || []).find((f) => f.id === ref.fsId);
      if (!fs) { toast('その伏線は削除されています'); return; }
      // 伏線一覧を、その伏線の名前で絞り込んで出す（状態のチェックで隠れていれば、その状態も出す）
      const st = document.querySelector(`[data-fsl-status="${fs.status}"]`);
      if (st && !st.checked) { st.checked = true; st.dispatchEvent(new Event('change', { bubbles: true })); }
      $('fsl-field').value = fs.title ? 'title' : 'all';
      $('fsl-search').value = fs.title;
      $('fsl-from').value = '';
      $('fsl-to').value = '';
      setView('foreshadows');
      break;
    }
    case 'episode': {
      const i = project.episodes.findIndex((e) => e.id === ref.episodeId);
      if (i < 0) { toast('そのエピソードは削除されています'); return; }
      selectEpisode(i);
      const isReport = ['x-text', 'narou-report-title', 'narou-report-body'].includes(ref.field);
      if (isReport) {
        if (!uiPref('show.report')) { toast('活動報告は表示の設定で隠れています'); return; }
        setReportMode(true);
      } else {
        if (reportMode) setReportMode(false);
        if (ref.site && ref.site !== editSite) setEditSite(ref.site);
      }
      const t = revealField(ref.field);
      if (!t || !t.offsetParent) { toast('その欄は表示の設定で隠れています'); return; }
      selectInField(t, index, length);
      break;
    }
  }
}

async function copyField(key) {
  const [label, text] = copySources[key]();
  if (!text) { toast(label + 'は空です'); return; }
  const ok = await writeClipboard(text);
  if (!ok) { toast('コピーできませんでした', true); return; }
  let msg = `${label}をコピーしました（${countChars(text).all.toLocaleString()}字）`;
  if (key === 'body') {
    msg = `${label}を${SITES[editSite].short}用にコピーしました（${countChars(text).all.toLocaleString()}字）`;
    const images = countImages(cur().body);
    if (editSite === 'alpha' && images) msg += `　※挿絵${images}か所は【挿絵】の位置に手で入れてください`;
  }
  toast(msg);
}

// 選択範囲を text に置き換える（「元に戻す」が効くよう execCommand を優先）
function replaceSelection(target, text, start = target.selectionStart, end = target.selectionEnd) {
  target.focus();
  target.setSelectionRange(start, end);
  if (!document.execCommand('insertText', false, text)) {
    target.setRangeText(text, start, end, 'end');
    target.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

// 入力補助の対象：最後に触った 前書き／本文／後書き
let editTarget = null;
const target = () => editTarget || el.body;

function insertRuby() {
  const t = target();
  const { selectionStart: s, selectionEnd: e } = t;
  const sel = t.value.slice(s, e).replace(/\n/g, '');
  const limit = SITES[editSite].rubyBaseLimit;
  if (limit && [...sel].length > limit) {
    toast(`${SITES[editSite].short}のルビは${limit}文字までです（選択 ${[...sel].length}文字）`, true);
    return;
  }
  replaceSelection(t, ruby(editSite, sel, ''), s, e);
  const caret = s + (sel ? rubyCaretOffset(editSite, sel) : 1);
  t.setSelectionRange(caret, caret);
}

function insertDots() {
  const t = target();
  const { selectionStart: s, selectionEnd: e } = t;
  if (s === e) { toast('傍点を付ける文字を選択してから押してください'); return; }
  replaceSelection(t, dots(editSite, t.value.slice(s, e)), s, e);
}

// 「記号」に出す記号（0.97：設定の「ひな型」タブで登録できる。未設定なら最初からある記号）
const SYMBOLS_KEY = 'symbols';
function userSymbols() {
  const v = prefs.get(SYMBOLS_KEY, null);
  return Array.isArray(v) ? v.map(String).filter((s) => s.trim()) : [...SYMBOLS];
}
// 設定の欄（1行に1つ）→ 記号の一覧。空の行と、同じ記号の2つ目は外す
const parseSymbols = (text) => [...new Set(String(text).split('\n').map((s) => s.replace(/\r$/, '')).filter((s) => s.trim()))];

function renderSymbolList() {
  const list = userSymbols();
  $('symbol-list').replaceChildren(...(list.length ? list.map((s) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: s });
    b.dataset.symbol = s;
    return b;
  }) : [Object.assign(document.createElement('span'), { className: 'hint', textContent: '「設定」→「ひな型」で登録できます' })]));
}

function insertSymbol(sym) {
  const t = target();
  const { selectionStart: s, selectionEnd: e } = t;
  // 「」などの対の記号は、選択した文字を囲む
  const pair = sym.length === 2 && /^[「『（【〈《≪〔［｛“‘]/.test(sym); // 登録した括弧（0.97）も囲む
  const sel = t.value.slice(s, e);
  replaceSelection(t, pair ? sym[0] + sel + sym[1] : sym, s, e);
  if (pair && !sel) t.setSelectionRange(s + 1, s + 1);
}

async function runAutoIndent() {
  const t = el.body;
  if (autoIndent(t.value) === t.value) { toast('字下げが必要な段落はありません'); return; }
  if (!(await ask('段落の先頭を一字下げますか？\n（「 などで始まる行、すでに字下げしてある行は除きます）'))) return;
  const next = autoIndent(t.value);
  const lines = next.split('\n').filter((l, i) => l !== t.value.split('\n')[i]).length;
  replaceSelection(t, next, 0, t.value.length);
  t.setSelectionRange(0, 0);
  t.scrollTop = 0;
  toast(`${lines}か所を字下げしました（元に戻す：Ctrl+Z）`);
}

// ---------- 入力欄の検索 ----------

let findTarget = null;
let findCursor = -1;
const FIND_LABELS = {
  'novel-title': '小説タイトル', 'ep-title': 'エピソードタイトル', body: '本文', foreword: '前書き', afterword: '後書き',
  plot: 'プロット', 'free-memo': 'フリーメモ', synopsis: 'あらすじ', 'project-memo': '作品のメモ',
  'x-text': 'X 投稿文', 'narou-report-title': '活動報告のタイトル', 'narou-report-body': '活動報告の本文',
  'fs-scroll': 'この話の伏線（と、出している「これまでの伏線」）',
};

function openFind(targetOrId, label = '') {
  const target = typeof targetOrId === 'string' ? $(targetOrId) : targetOrId;
  const isField = target && 'value' in target;
  if (!target || (!isField && !target.hasAttribute('data-find-text'))) return;
  findTarget = target;
  findCursor = isField ? target.selectionStart ?? -1 : -1;
  const form = $('find-form');
  const selected = isField ? target.value.slice(target.selectionStart ?? 0, target.selectionEnd ?? 0) : String(getSelection() || '');
  if (selected && !selected.includes('\n')) form.query.value = selected;
  $('find-title').textContent = isField ? 'この入力欄を検索' : 'この欄を検索';
  $('find-field-name').textContent = label || FIND_LABELS[target.id] || target.getAttribute('aria-label') || '入力欄';
  $('find-result').textContent = '';
  const dialog = $('find-dialog');
  if (!dialog.open) dialog.show();
  form.query.focus();
  form.query.select();
}

// textarea は選択範囲を変えただけでは、長い文章の内部スクロールが検索位置まで動かないブラウザーがある。
// 同じ幅・書体の一時要素で検索位置の高さを測り、見つけた文字が入力欄の中央付近に来るようにする。
function revealTextPosition(target, index) {
  if (target instanceof HTMLTextAreaElement) {
    const style = getComputedStyle(target);
    const mirror = document.createElement('div');
    const props = ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'lineHeight',
      'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth'];
    for (const prop of props) mirror.style[prop] = style[prop];
    Object.assign(mirror.style, {
      position: 'fixed', left: '-100000px', top: '0', visibility: 'hidden', pointerEvents: 'none',
      boxSizing: style.boxSizing, width: `${target.clientWidth}px`, whiteSpace: 'pre-wrap', overflowWrap: 'break-word', wordBreak: style.wordBreak,
    });
    mirror.append(document.createTextNode(target.value.slice(0, index)));
    const marker = document.createElement('span');
    marker.textContent = target.value.slice(index, index + 1) || '\u200b';
    mirror.append(marker);
    document.body.append(mirror);
    target.scrollTop = Math.max(0, marker.offsetTop - target.clientHeight / 2);
    mirror.remove();
  }
  target.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

// 入力欄ではない、文字が並ぶ場所（data-find-text。エピソードの伏線タブ：0.97）。
// 見えている文字（ボタン・入力フォーム・見出しを除く）を1つの文字列にして探す。文字のかたまりの境目は改行（またがって当たらない）
function visibleText(root) {
  const nodes = [];
  let text = '';
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => {
      const p = n.parentElement;
      return !p || p.closest('button, label, form, h3, .fs-empty') || !p.getClientRects().length ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) { nodes.push({ n, at: text.length }); text += `${n.data}\n`; }
  return { text, nodes };
}

function clearFindHighlight() { if (globalThis.CSS?.highlights) CSS.highlights.delete('find-hit'); }

function findInText(direction, query, caseSensitive) {
  const { text, nodes } = visibleText(findTarget);
  const source = caseSensitive ? text : text.toLocaleLowerCase('ja');
  const needle = caseSensitive ? query : query.toLocaleLowerCase('ja');
  const hits = [];
  for (let at = source.indexOf(needle); at >= 0; at = source.indexOf(needle, at + needle.length)) hits.push(at);
  if (!hits.length) { clearFindHighlight(); $('find-result').textContent = '見つかりませんでした。'; return; }
  const index = direction > 0 ? hits.find((at) => at > findCursor) ?? hits[0] : [...hits].reverse().find((at) => at < findCursor) ?? hits[hits.length - 1];
  findCursor = index;
  const hit = nodes.findLast((x) => x.at <= index);
  const range = document.createRange();
  range.setStart(hit.n, index - hit.at);
  range.setEnd(hit.n, Math.min(hit.n.data.length, index - hit.at + query.length));
  if (globalThis.CSS?.highlights && globalThis.Highlight) CSS.highlights.set('find-hit', new Highlight(range));
  else { const s = getSelection(); s.removeAllRanges(); s.addRange(range); }
  hit.n.parentElement.scrollIntoView({ block: 'center', behavior: 'smooth' });
  $('find-result').textContent = `${hits.indexOf(index) + 1}／${hits.length}件目`;
}

function findInField(direction = 1) {
  if (!findTarget) return;
  const form = $('find-form');
  const query = form.query.value;
  if (!query) { $('find-result').textContent = '検索する文字を入力してください。'; form.query.focus(); return; }
  if (!('value' in findTarget)) { findInText(direction, query, form.caseSensitive.checked); return; }
  const source = form.caseSensitive.checked ? findTarget.value : findTarget.value.toLocaleLowerCase('ja');
  const needle = form.caseSensitive.checked ? query : query.toLocaleLowerCase('ja');
  const hits = [];
  for (let at = source.indexOf(needle); at >= 0; at = source.indexOf(needle, at + Math.max(needle.length, 1))) hits.push(at);
  if (!hits.length) { $('find-result').textContent = '見つかりませんでした。'; return; }
  let index;
  if (direction > 0) index = hits.find((at) => at > findCursor) ?? hits[0];
  else index = [...hits].reverse().find((at) => at < findCursor) ?? hits[hits.length - 1];
  findCursor = index;
  const fold = { body: 'body', plot: 'plot', 'free-memo': 'memo' }[findTarget.id];
  if (fold && isFolded(fold)) setFolded(fold, false);
  if (findTarget.id === 'foreword') $('foreword-box').open = true;
  if (findTarget.id === 'afterword') $('afterword-box').open = true;
  findTarget.focus({ preventScroll: true });
  findTarget.setSelectionRange(index, index + query.length);
  revealTextPosition(findTarget, index);
  $('find-result').textContent = `${hits.indexOf(index) + 1}／${hits.length}件目`;
}

// ---------- 一括置換 ----------

// 置換は、置換ボタンを押した入力欄（ふつうは本文）の中だけ。範囲は「全文」か「選択した範囲」。
// 呼び出し元が extra（{ label, count(from), run(from, to) }）を渡したときは、範囲に「extra.label」（例：この列の全項目）も出す
let replaceCtx = null; // { t, start, end, extra }：開いたときの入力欄と選択範囲

function replaceRange(scope) {
  const { t, start, end } = replaceCtx;
  return scope === 'selection' && end > start ? [start, end] : [0, t.value.length];
}

function countMatches(from, scope) {
  if (!from || !replaceCtx) return 0;
  if (scope === 'extra' && replaceCtx.extra) return replaceCtx.extra.count(from);
  const [s, e] = replaceRange(scope);
  return replaceCtx.t.value.slice(s, e).split(from).length - 1;
}

function updateReplacePreview() {
  const form = $('replace-form');
  const n = countMatches(form.from.value, form.scope.value);
  $('replace-preview').textContent = form.from.value ? `${n}か所見つかりました` : '';
}

function openReplace(t = target(), extra = null) {
  const form = $('replace-form');
  const start = t.selectionStart;
  const end = t.selectionEnd;
  replaceCtx = { t, start, end, extra };
  const sel = t.value.slice(start, end);
  // 1行だけの短い選択は「置換する文字列」に入れる。長い選択・複数行は「選択した範囲」の中を置換する
  const asRange = end > start && (sel.includes('\n') || [...sel].length > 40);
  form.from.value = end > start && !asRange ? sel : '';
  form.to.value = '';
  form.scope.querySelector('option[value="selection"]').disabled = end <= start;
  let ex = form.scope.querySelector('option[value="extra"]');
  if (extra) {
    if (!ex) { ex = new Option('', 'extra'); form.scope.append(ex); }
    ex.textContent = extra.label;
  } else ex?.remove();
  form.scope.value = asRange ? 'selection' : 'all';
  updateReplacePreview();
  $('replace-dialog').showModal();
  form.from.focus();
}

function runReplace() {
  const form = $('replace-form');
  const { value: from } = form.from;
  const to = form.to.value;
  const n = countMatches(from, form.scope.value);
  if (!n) { toast('置換する文字列が見つかりませんでした'); return; }
  if (form.scope.value === 'extra' && replaceCtx.extra) {
    replaceCtx.extra.run(from, to);
    toast(`「${from}」を「${to}」に${n}か所置換しました`);
    return;
  }
  const { t } = replaceCtx;
  const [s, e] = replaceRange(form.scope.value);
  // 入力欄の書き換えとして行う（「戻す」で元に戻せる）
  replaceSelection(t, t.value.slice(s, e).split(from).join(to), s, e);
  toast(`「${from}」を「${to}」に${n}か所置換しました`);
}

let imageCaret = [0, 0];
function openImageDialog() {
  if (editSite !== 'narou') return;
  imageCaret = [el.body.selectionStart, el.body.selectionEnd];
  const form = $('image-form');
  form.url.value = '';
  $('image-dialog').showModal();
  form.url.focus();
}

function insertImage(value) {
  const v = value.trim();
  const tag = /^<i\d+\|\d+>$/.test(v) ? v : (hasMiteminUrl(v) ? miteminToTag(v).trim() : null);
  if (!tag || !/^<i\d+\|\d+>$/.test(tag)) {
    toast('みてみんの画像ページURL（https://〜.mitemin.net/i〜/）を入れてください', true);
    return;
  }
  const [s, e] = imageCaret;
  replaceSelection(el.body, tag, s, e);
  toast(`挿絵タグ ${tag} を入れました`);
}

// みてみんの挿絵はなろうのみ
// ---------- 画像の一覧（本文の「画像」メニュー） ----------
// 本文の入力欄は文字しか扱えないので、画像へのリンクは一覧に出す。押すとみてみんの画像ページが開く。

const IMAGE_KIND = { narou: 'なろうの挿絵タグ', mitemin: 'みてみんの URL', alpha: 'アルファポリスの画像タグ' };

function buildImageMenu() {
  const list = $('image-list');
  const images = findImages(el.body.value);
  list.replaceChildren();
  if (!images.length) {
    list.append(Object.assign(document.createElement('div'), {
      className: 'menu-label',
      textContent: '本文に画像はありません（なろうの挿絵タグ <i…|…> や、みてみんの URL を探します）',
    }));
    return;
  }
  images.forEach((img, n) => {
    const item = Object.assign(document.createElement('div'), { className: 'image-item' });
    const source = Object.assign(document.createElement(img.url ? 'a' : 'div'), {
      className: 'image-sub',
      textContent: `${IMAGE_KIND[img.kind]}：${img.text}`,
    });
    if (img.url) {
      source.href = img.url;
      source.target = '_blank';
      source.rel = 'noopener noreferrer';
      source.title = img.url;
      // ホーム画面のアプリでも、アプリの外（Safari など）で開く
      source.addEventListener('click', (e) => { e.preventDefault(); openLink(img.url); });
    }
    item.append(
      Object.assign(document.createElement('div'), {
        className: 'image-head',
        textContent: `${n + 1}. ${img.kind === 'alpha' ? img.code : `i${img.code}`}${img.user ? `（みてみん ${img.user}）` : ''} ・ ${img.line}行目`,
      }),
      source);
    const actions = Object.assign(document.createElement('div'), { className: 'image-actions' });
    if (img.url) {
      const open = button('みてみんで開く', () => { closeMenus(); openLink(img.url); });
      open.title = img.url;
      actions.append(open);
    }
    actions.append(button('本文のこの位置へ', () => { closeMenus(); jumpToText(el.body, img.index, img.text.length); }));
    if (img.url) actions.append(button('URL をコピー', () => copyText(img.url, 'みてみんの URL')));
    item.append(actions);
    list.append(item);
  });
}

// 「↑」「↓」：入力欄の一番上・一番下へ移る（中のスクロールと、画面のスクロールの両方。カーソルもそこへ）
// 指で触る端末では、キーボードが出ないよう、カーソルは動かさずにスクロールだけにする
function jumpField(key, to) {
  const t = { body: el.body, plot: el.plot, 'free-memo': el.freeMemo }[key];
  if (!t) return;
  const top = to === 'top';
  t.scrollTop = top ? 0 : t.scrollHeight;
  if (!t.closest('.maximized')) t.scrollIntoView({ block: top ? 'start' : 'end', behavior: 'smooth' });
  if (!matchMedia('(pointer: coarse)').matches) {
    const pos = top ? 0 : t.value.length;
    t.focus({ preventScroll: true });
    t.setSelectionRange(pos, pos);
    t.scrollTop = top ? 0 : t.scrollHeight;
  }
}

// 入力欄の中で index の文字が、内容の上から何ピクセル目にあるか（同じ書式の見えない箱に並べて測る）
function textOffsetTop(t, index) {
  const cs = getComputedStyle(t);
  const m = document.createElement('div');
  for (const p of ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontFeatureSettings', 'letterSpacing', 'wordSpacing', 'lineHeight',
    'textIndent', 'tabSize', 'wordBreak', 'lineBreak', 'overflowWrap', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth']) m.style[p] = cs[p];
  Object.assign(m.style, {
    position: 'absolute', visibility: 'hidden', left: '-9999px', top: '0', boxSizing: 'border-box', borderStyle: 'solid',
    whiteSpace: 'pre-wrap', width: t.clientWidth + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.borderRightWidth) || 0) + 'px',
  });
  m.textContent = t.value.slice(0, index);
  const mark = document.createElement('span');
  mark.textContent = '\u200b';
  m.append(mark);
  document.body.append(m);
  const top = mark.offsetTop;
  m.remove();
  return top;
}

// 画面（またはスクロールする親）を動かして、入力欄の y の行が見える所へ
function scrollLineIntoView(t, y) {
  const lh = parseFloat(getComputedStyle(t).lineHeight) || 30;
  const lineTop = t.getBoundingClientRect().top + (y - t.scrollTop);
  let box = t.parentElement;
  while (box && box !== document.body) {
    const o = getComputedStyle(box).overflowY;
    if ((o === 'auto' || o === 'scroll') && box.scrollHeight > box.clientHeight + 1) break;
    box = box.parentElement;
  }
  const vv = window.visualViewport;
  const viewTop = vv ? vv.offsetTop : 0;
  const viewH = vv ? vv.height : window.innerHeight;
  const area = box && box !== document.body ? box.getBoundingClientRect() : { top: 0, bottom: window.innerHeight, left: 0, right: Infinity };
  const top = Math.max(area.top, viewTop);
  const bottom = Math.min(area.bottom, viewTop + viewH);
  if (lineTop >= top && lineTop + lh <= bottom) return; // もう見えている
  const delta = lineTop - (top + (bottom - top) / 3);
  if (box && box !== document.body) box.scrollTop += delta;
  else window.scrollBy(0, delta);
}

// 入力欄の中の位置を選んで、見える所までスクロールする（本文の検索・画像の一覧の「本文のこの位置へ」）
// focus と setSelectionRange だけでは、スマホ・タブレットや、画面ごとスクロールする狭い画面でその位置まで動かないことがあるので、
// 位置を測って、入力欄の中と画面の両方をスクロールする
function jumpToText(t, index, length) {
  const pane = t.closest('[data-pane]');
  if (pane) selectTab(pane.dataset.pane);
  t.focus({ preventScroll: true });
  t.setSelectionRange(index, index + length);
  const go = () => {
    const y = textOffsetTop(t, index);
    if (t.scrollHeight > t.clientHeight + 1) t.scrollTop = Math.max(0, y - t.clientHeight / 3);
    scrollLineIntoView(t, y);
  };
  go();
  requestAnimationFrame(go);
  // 指で触る端末では、キーボードが出て見える範囲が変わるので、出終わったころにもう一度合わせる
  if (matchMedia('(pointer: coarse)').matches) setTimeout(go, 450);
}

// なろう用の本文・前書き・後書きへの貼り付け
//   アルファポリスの書き方（ルビ #漢字__かんじ__#・傍点 《《傍点》》）→ なろうの書き方に変換する。画像タグはそのまま
//   みてみんの画像ページの URL → なろうの挿絵タグ
function onBodyPaste(e) {
  const text = e.clipboardData?.getData('text/plain');
  if (!text || !narouPasteNeedsConversion(e.currentTarget, text)) return;
  e.preventDefault();
  pasteConvertedForNarou(e.currentTarget, text);
}

// なろう用・カクヨム用の本文・前書き・後書きで、変換が必要な文字か（「貼り付け」ボタンでも使う）
// カクヨム用は、アルファポリスのルビ・傍点だけを変換する（v4）
function narouPasteNeedsConversion(t, text) {
  if (![el.body, el.foreword, el.afterword].includes(t)) return false;
  if (editSite === 'kakuyomu') return countAlphaNotation(text) > 0;
  return editSite === 'narou' && (countAlphaNotation(text) > 0 || hasMiteminUrl(text));
}

function pasteConvertedForNarou(t, text) {
  const alpha = countAlphaNotation(text);
  const mitemin = editSite === 'narou' && hasMiteminUrl(text);
  const conv = editSite === 'kakuyomu' ? convertText('alpha', 'kakuyomu', text, { keepImages: true }) : convertText('alpha', 'narou', text, { keepImages: true });
  replaceSelection(t, conv.text);
  const msg = [];
  if (alpha) msg.push(`アルファポリスのルビ・傍点（${alpha}件）を、${SITES[editSite].short}の書き方に変換して貼り付けました`);
  if (mitemin) msg.push('みてみんのURLを挿絵タグに変換しました');
  const images = countAlphaImages(text);
  if (images) msg.push(`アルファポリスの画像タグ（${images}件）はそのままです`);
  for (const w of conv.warnings) msg.push(`⚠ ${w.message}（${w.count}件）`);
  toast(msg.join('\n'));
}

function selectTab(name) {
  document.querySelectorAll('[data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
  document.querySelectorAll('[data-pane]').forEach((p) => p.classList.toggle('active', p.dataset.pane === name));
  scheduleFitFields();
}

// ---------- 活動報告・ひな型 ----------

const KIND_LABEL = { x: 'X', narou: '活動報告', foreword: '前書き', afterword: '後書き' };
const KINDS = Object.keys(KIND_LABEL);

function templates() {
  const stored = prefs.get('templates', null);
  if (!stored) return structuredClone(DEFAULT_TEMPLATES);
  // 後から増えた種類の初期ひな型を一度だけ足す
  for (const kind of KINDS) {
    if (prefs.get('seeded:' + kind, false)) continue;
    if (!stored.some((t) => t.kind === kind)) stored.push(...structuredClone(DEFAULT_TEMPLATES.filter((t) => t.kind === kind)));
    prefs.set('seeded:' + kind, true);
    prefs.quiet(() => prefs.set('templates', stored)); // 初期のひな型を足しただけ（ほかの端末の設定を上書きしない）
  }
  return stored;
}

function saveTemplates(list) {
  prefs.set('templates', list);
  sync.markDirty(); // ひな型も自動バックアップに入れる
  renderTemplateSelects();
}

function renderTemplateSelects() {
  for (const kind of KINDS) {
    const sel = $('tpl-' + kind);
    const keep = sel.value;
    sel.replaceChildren();
    const list = templates().filter((t) => t.kind === kind);
    if (!list.length) sel.append(new Option('（ひな型なし）', ''));
    for (const t of list) sel.append(new Option(t.name, t.id));
    if (list.some((t) => t.id === keep)) sel.value = keep;
  }
}

// 活動報告タブ：今のエピソードの活動報告（ひな型の話数・タイトル・URL も今のエピソード）
function renderReportView() {
  $('report-ep-name').textContent = `第${epIndex + 1}話「${episodeName(episode(), project.site)}」`;
  renderTemplateSelects();
  updateCounts();
}

// ---- 差し込み欄（％1％・％2％ …）：ひな型を使うときに入力欄を出し、入れた文字に置き換える ----
// ひな型の fields = { '1': { label: '欄の名前', value: 'いつもの内容' }, … }（なくてもよい。前の版のひな型もそのまま使える）
const SLOT_RE = /[%％]([0-9０-９]+)[%％]/g;
const slotNo = (s) => String(Number(s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))));
function templateSlots(...texts) {
  const set = new Set();
  for (const t of texts) for (const m of String(t || '').matchAll(SLOT_RE)) set.add(slotNo(m[1]));
  return [...set].sort((a, b) => a - b);
}
function fillSlots(text, values) {
  return String(text || '').replace(SLOT_RE, (m, n) => { const k = slotNo(n); return k in values ? values[k] : m; });
}

// ほかの種類のひな型の差し込み欄（％X1％・％活1％。0.97）の元：その種類で今選んでいるひな型（なければ最初のもの）
function templateRefSource(kind) {
  const list = templates();
  return list.find((x) => x.id === $('tpl-' + kind)?.value && x.kind === kind) || list.find((x) => x.kind === kind) || null;
}
// ひな型の文で、自分と同じ種類を指す ％X1％ などは ％1％ に直しておく
const withOwnRefs = (t) => ({ ...t, title: ownTemplateRefs(t.title, t.kind), body: ownTemplateRefs(t.body, t.kind) });
// 差し込み欄と自動の差し込み文字を入れる
const fillAll = (text, v, index) => fillTemplate(fillTemplateRefs(fillSlots(text, v), v), project, index);

// 差し込み欄に入れる文字を聞く。戻り値：{ '1': '…', 'x:1': '…', … }／null（やめた）
// refs：ほかの種類のひな型の差し込み欄（[{ kind, n, key }]）。最初の値はそのひな型の「いつもの内容」
let templateFill = null;
function askTemplateSlots(t, slots, refs = []) {
  return new Promise((resolve) => {
    const box = $('template-fill-fields');
    box.replaceChildren();
    const inputs = {};
    const addField = (key, caption, value) => {
      const area = Object.assign(document.createElement('textarea'), { rows: 2, value: value || '', spellcheck: false });
      const label = Object.assign(document.createElement('label'), { className: 'stack' });
      label.append(document.createTextNode(caption), area);
      box.append(label);
      inputs[key] = area;
    };
    for (const n of slots) {
      const f = t.fields?.[n] || {};
      addField(n, `％${n}％${f.label ? `（${f.label}）` : ''}`, f.value);
    }
    const sources = {};
    for (const r of refs) {
      const src = sources[r.kind] ||= templateRefSource(r.kind);
      const f = src?.fields?.[r.n] || {};
      const from = src ? `${KIND_LABEL[r.kind]}のひな型「${src.name}」の％${r.n}％` : `${KIND_LABEL[r.kind]}のひな型がありません`;
      addField(r.key, `％${TEMPLATE_REF_LABEL[r.kind]}${r.n}％（${from}${f.label ? `：${f.label}` : ''}）`, f.value);
    }
    const keys = Object.keys(inputs);
    const values = () => Object.fromEntries(keys.map((k) => [k, inputs[k].value]));
    const preview = () => {
      const v = values();
      const title = t.kind === 'narou' ? fillAll(t.title || '', v, epIndex) : '';
      $('template-fill-preview').textContent = `${title ? `${title}\n――――\n` : ''}${fillAll(t.body, v, epIndex)}`;
    };
    box.oninput = preview;
    preview();
    $('template-fill-heading').textContent = `ひな型「${t.name}」の差し込み欄`;
    $('template-fill-form').remember.checked = true;
    templateFill = { resolve, values, t, slots, refs, sources };
    const dlg = $('template-fill-dialog');
    dlg.addEventListener('close', () => { if (templateFill?.resolve === resolve) { templateFill = null; resolve(null); } }, { once: true });
    dlg.showModal();
    inputs[keys[0]]?.focus();
  });
}

function finishTemplateFill() {
  if (!templateFill) return;
  const { resolve, values, t, slots, refs = [], sources = {} } = templateFill;
  templateFill = null;
  const v = values();
  // 入れた文字を、次に使うときの「いつもの内容」として残す。
  // ％X1％ などは、元のひな型（X のひな型）の ％1％ の「いつもの内容」として残す（次に X のひな型を使うときにも入る）
  if ($('template-fill-form').remember.checked) {
    const list = templates();
    const put = (id, n, value) => {
      const i = list.findIndex((x) => x.id === id);
      if (i < 0) return;
      const fields = { ...(list[i].fields || {}) };
      fields[n] = { ...(fields[n] || {}), value };
      list[i] = { ...list[i], fields };
    };
    for (const n of slots) put(t.id, n, v[n]);
    for (const r of refs) if (sources[r.kind]) put(sources[r.kind].id, r.n, v[r.key]);
    saveTemplates(list);
  }
  resolve(v);
}

async function applyTemplate(kind) {
  const picked = templates().find((x) => x.id === $('tpl-' + kind).value);
  if (!picked) { toast('ひな型を選んでください'); return; }
  const t = withOwnRefs(picked);
  // ％1％ などがあれば、先に入れる文字を聞く（自動の差し込み文字 {エピソード名} などは、そのあとで入る）
  // ％X1％・％活1％ は、ほかの種類のひな型の差し込み欄（0.97）
  const slots = templateSlots(kind === 'narou' ? t.title : '', t.body);
  const refs = templateRefs(kind === 'narou' ? t.title : '', t.body);
  let v = {};
  if (slots.length || refs.length) {
    v = await askTemplateSlots(t, slots, refs);
    if (!v) return;
  }
  const fill = (text, index) => fillAll(text, v, index);
  if (kind === 'foreword' || kind === 'afterword') {
    const area = el[kind];
    if (area.value && !(await ask(`今の${KIND_LABEL[kind]}をひな型で置き換えますか？`))) return;
    $(kind + '-box').open = true;
    replaceSelection(area, fill(t.body, epIndex), 0, area.value.length);
    toast(`ひな型「${t.name}」を差し込みました`);
    return;
  }
  const index = epIndex; // 今のエピソード
  if (kind === 'x') {
    if (el.xText.value && !(await ask('今の投稿文をひな型で置き換えますか？'))) return;
    el.xText.value = fill(t.body, index);
    el.xText.dispatchEvent(new Event('input', { bubbles: true }));
  } else {
    if ((el.nrTitle.value || el.nrBody.value) && !(await ask('今の活動報告をひな型で置き換えますか？'))) return;
    el.nrTitle.value = fill(t.title || '', index);
    el.nrBody.value = fill(t.body, index);
    el.nrTitle.dispatchEvent(new Event('input', { bubbles: true }));
    el.nrBody.dispatchEvent(new Event('input', { bubbles: true }));
  }
  toast(`ひな型「${t.name}」を差し込みました`);
}

let editingTemplate = null;
function editTemplate(t) {
  editingTemplate = t;
  const form = $('template-edit-form');
  $('template-edit-heading').textContent = `${KIND_LABEL[t.kind]}のひな型`;
  $('template-edit-title').hidden = t.kind !== 'narou';
  form.name.value = t.name;
  form.title.value = t.title || '';
  form.body.value = t.body;
  templateFieldDraft = structuredClone(t.fields || {});
  templateLastText = form.body;
  renderTemplateFieldEditors();
  $('template-edit-dialog').showModal();
}

// ひな型の編集：タイトル・本文にある ％n％ ごとに「欄の名前」と「いつもの内容」を入れる
let templateFieldDraft = {};
let templateLastText = null; // 「＋ 差し込み欄を追加」で ％n％ を入れる先（最後に触ったタイトルか本文）
function renderTemplateFieldEditors() {
  const form = $('template-edit-form');
  const box = $('template-fields');
  const own = (s) => ownTemplateRefs(s, editingTemplate?.kind);
  const slots = templateSlots(editingTemplate?.kind === 'narou' ? own(form.title.value) : '', own(form.body.value));
  box.replaceChildren();
  if (!slots.length) {
    box.append(Object.assign(document.createElement('p'), { className: 'hint', textContent: '差し込み欄はありません。' }));
    return;
  }
  for (const n of slots) {
    const f = templateFieldDraft[n] || (templateFieldDraft[n] = { label: '', value: '' });
    const label = Object.assign(document.createElement('input'), { type: 'text', value: f.label || '', placeholder: '欄の名前（例：更新した話）', autocomplete: 'off' });
    const value = Object.assign(document.createElement('textarea'), { rows: 2, value: f.value || '', placeholder: 'いつもの内容（使うときに最初から入る文字）', spellcheck: false });
    label.addEventListener('input', () => { f.label = label.value; });
    value.addEventListener('input', () => { f.value = value.value; });
    const row = Object.assign(document.createElement('div'), { className: 'template-field-row' });
    row.append(Object.assign(document.createElement('strong'), { textContent: `％${n}％` }), label, value);
    box.append(row);
  }
}

function addTemplateField() {
  const form = $('template-edit-form');
  const used = templateSlots(form.title.value, form.body.value).map(Number);
  const n = used.length ? Math.max(...used) + 1 : 1;
  const t = templateLastText && !templateLastText.closest('[hidden]') ? templateLastText : form.body;
  replaceSelection(t, `％${n}％`);
  renderTemplateFieldEditors();
}

function saveEditedTemplate() {
  const form = $('template-edit-form');
  const t = { ...editingTemplate, name: form.name.value.trim() || '無題のひな型', title: form.title.value, body: form.body.value };
  // 差し込み欄は、タイトル・本文に残っている ％n％ の分だけ残す（空の欄は持たない）
  const slots = templateSlots(t.kind === 'narou' ? ownTemplateRefs(t.title, t.kind) : '', ownTemplateRefs(t.body, t.kind));
  const fields = Object.fromEntries(slots.map((n) => [n, templateFieldDraft[n] || {}]).filter(([, f]) => f.label || f.value));
  if (Object.keys(fields).length) t.fields = fields;
  else delete t.fields;
  const list = templates();
  if (t.id) list[list.findIndex((x) => x.id === t.id)] = t;
  else list.push({ ...t, id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) });
  saveTemplates(list);
  if ($('settings-dialog').open) renderTemplateList();
  toast(`ひな型「${t.name}」を保存しました`);
}

// 0.78：「ひな型」タブに、種類ごとのグループ（X・活動報告・前書き・後書き）を直接並べる
function renderTemplateList() {
  const box = $('template-groups');
  box.replaceChildren();
  const all = templates();
  for (const kind of KINDS) {
    const group = document.createElement('fieldset');
    const legend = document.createElement('legend');
    legend.textContent = `${KIND_LABEL[kind]}のひな型`;
    const list = document.createElement('ul');
    list.className = 'list';
    const add = button('＋ 追加', () => editTemplate({ id: null, kind, name: '', title: '', body: '' }));
    add.classList.add('tool');
    group.append(legend, list, add);
    box.append(group);
    for (const t of all.filter((x) => x.kind === kind)) {
      const edit = button('編集', () => editTemplate(t));
      const del = button('削除', async () => {
        if (!(await ask(`ひな型「${t.name}」を削除しますか？`))) return;
        saveTemplates(templates().filter((x) => x.id !== t.id));
        renderTemplateList();
      }, 'danger');
      list.append(listItem(t.name, (t.title ? t.title + ' / ' : '') + t.body.replace(/\n/g, ' ').slice(0, 60), [edit, del]));
    }
    list.hidden = !list.children.length;
  }
}

// ---------- リンク（よく使うサイト。全作品共通） ----------

const DEFAULT_LINKS = [
  { name: '小説家になろう', url: 'https://syosetu.com/' },
  { name: 'アルファポリス', url: 'https://www.alphapolis.co.jp/' },
  { name: 'みてみん', url: 'https://mitemin.net/' },
];

// 活動報告で開くリンク（role つき）。「リンク」の一覧に必ず入っていて、消せない（URL は空でもよい）
const REPORT_LINKS = {
  x: { name: 'X', url: 'https://x.com/home' },
  narou: { name: 'なろう活動報告', url: '' },
};

function links() {
  const saved = prefs.get('links', null);
  const list = (Array.isArray(saved) ? saved : DEFAULT_LINKS).map((l) => ({ ...l }));
  // 同じ用途のリンクは1つだけ。ないものは足す（5.8 の「活動報告のリンク」の設定があれば、その URL を使う）
  const old = prefs.get('reportLinks', {}) || {};
  const seen = new Set();
  const out = list.filter((l) => {
    if (!l.role) return true;
    if (!REPORT_LINKS[l.role] || seen.has(l.role)) return false;
    seen.add(l.role);
    return true;
  });
  for (const [role, d] of Object.entries(REPORT_LINKS)) {
    if (!seen.has(role)) out.push({ name: d.name, url: normalizeUrl(old[role]) || d.url, role });
  }
  return out;
}

function reportLink(role) {
  return links().find((l) => l.role === role)?.url || '';
}

// 活動報告の「X を開く」「なろう活動報告を開く」と見出し：「リンク」に入れた URL を開くだけ
function openReportLink(role) {
  const url = reportLink(role);
  if (url) openLink(url);
  else toast(`「設定」→「リンク」で「${REPORT_LINKS[role].name}」の URL を入れてください`);
}

function renderReportLinks() {
  for (const role of Object.keys(REPORT_LINKS)) {
    const a = $(`report-link-${role}`);
    const url = normalizeUrl(reportLink(role));
    if (url) {
      a.href = url;
      a.title = `${url}（別のウインドウで開く）`;
    } else {
      a.removeAttribute('href');
      a.title = `「設定」→「リンク」で「${REPORT_LINKS[role].name}」の URL を入れると、ここから開けます`;
    }
  }
}

function normalizeUrl(url) {
  const u = (url || '').trim();
  if (!u) return '';
  return /^https?:\/\//i.test(u) ? u : 'https://' + u;
}

// 別のウインドウで開く（iPad などウインドウを分けられない環境では新しいタブ）
// ホーム画面のアプリ（PWA）では、window.open が同じ画面の中で開いてしまい、「戻る」でしか戻れないことがある（とくに iPhone・iPad）。
// そのときは target="_blank" のリンクを押したことにする：アプリの外のページは、Safari（または閉じるボタン付きの別画面）で開く
// iPhone・iPad のホーム画面のアプリでは、さらに Safari のアプリそのものを立ち上げる（x-safari-https:// は iOS 17 から）。
// Safari に切り替わらなかった（古い iOS）ときは、少し待ってから target="_blank" で開く
const isStandaloneApp = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
const isAppleMobile = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function clickBlank(href) {
  const a = Object.assign(document.createElement('a'), { href, target: '_blank', rel: 'noopener noreferrer' });
  document.body.append(a);
  a.click();
  a.remove();
}
function openLink(url) {
  const href = normalizeUrl(url);
  if (isStandaloneApp()) {
    if (isAppleMobile() && /^https?:\/\//i.test(href)) {
      let left = false;
      const onHide = () => { if (document.hidden) left = true; };
      document.addEventListener('visibilitychange', onHide);
      location.href = 'x-safari-' + href;
      setTimeout(() => {
        document.removeEventListener('visibilitychange', onHide);
        if (!left && !document.hidden) clickBlank(href);
      }, 1500);
      return;
    }
    clickBlank(href);
    return;
  }
  window.open(href, '_blank', 'noopener,noreferrer,width=1200,height=900');
}

function buildLinksMenu() {
  const list = $('links-menu-list');
  list.replaceChildren();
  const all = links();
  if (!all.length) list.append(Object.assign(document.createElement('div'), { className: 'menu-label', textContent: 'リンクがありません' }));
  for (const l of all) {
    const b = l.url
      ? button(l.name, () => { closeMenus(); openLink(l.url); })
      : button(`${l.name}（URL 未設定）`, () => { closeMenus(); openSettings('links'); });
    b.title = l.url || '押すと「設定」→「リンク」を開きます';
    list.append(b);
  }
  list.append(document.createElement('hr'), button('リンクを編集…', () => {
    closeMenus();
    openSettings('links');
  }));
}

let editingLinks = [];
let selectedLink = null; // 上下に動かす行（行を押す・入力欄に入ると選ぶ）
function renderLinkEditor() {
  const list = $('link-list');
  list.replaceChildren();
  if (!editingLinks.includes(selectedLink)) selectedLink = null;
  editingLinks.forEach((l, i) => {
    const name = Object.assign(document.createElement('input'), { type: 'text', value: l.name, placeholder: l.role ? REPORT_LINKS[l.role].name : 'サイト名', autocomplete: 'off' });
    // type="url" だと「https://」なしの入力で保存できなくなるため text にする（保存時に補う）
    const url = Object.assign(document.createElement('input'), { type: 'text', inputMode: 'url', value: l.url, placeholder: 'https://', autocomplete: 'off', spellcheck: false });
    name.setAttribute('aria-label', 'サイト名');
    url.setAttribute('aria-label', 'URL');
    name.addEventListener('input', () => { l.name = name.value; commitLinks(); });
    url.addEventListener('input', () => { l.url = url.value; commitLinks(); });
    const item = document.createElement('li');
    item.append(name, url,
      button('開く', () => { if (l.url.trim()) openLink(l.url); else toast('URL を入れてください'); }, 'tool'),
      // 活動報告で使うリンクは消せない（URL を空にすれば使わない）
      l.role
        ? Object.assign(document.createElement('span'), { className: 'link-role', textContent: '活動報告用', title: '活動報告の画面のボタン・見出しから開くリンクです（削除はできません）' })
        : button('削除', async () => {
          if (!(await ask(`「${l.name || l.url || '（名前なし）'}」をリンクから外しますか？`, { danger: true }))) return;
          editingLinks.splice(i, 1);
          commitLinks();
          renderLinkEditor();
        }, 'tool danger'));
    if (l.role) item.classList.add('report-role');
    if (l === selectedLink) item.classList.add('selected');
    item.setAttribute('aria-selected', String(l === selectedLink));
    // 行のどこかを押す・入力欄に入ると、その行を選ぶ
    const pick = () => { if (selectedLink !== l) { selectedLink = l; markSelectedLink(); } };
    item.addEventListener('pointerdown', pick);
    item.addEventListener('focusin', pick);
    // 入力欄で Alt+↑／Alt+↓ でも動かせる
    item.addEventListener('keydown', (e) => {
      if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
      e.preventDefault();
      const field = [...item.querySelectorAll('input')].indexOf(e.target);
      selectedLink = l;
      if (moveSelectedLink(e.key === 'ArrowUp' ? -1 : 1) && field >= 0) $('link-list').children[editingLinks.indexOf(l)]?.querySelectorAll('input')[field]?.focus();
    });
    list.append(item);
  });
  markSelectedLink();
}

// 選んだ行の色と、↑↓ボタンを押せるか
function markSelectedLink() {
  const i = editingLinks.indexOf(selectedLink);
  [...$('link-list').children].forEach((li, j) => { li.classList.toggle('selected', j === i); li.setAttribute('aria-selected', String(j === i)); });
  $('link-up').disabled = i <= 0;
  $('link-down').disabled = i < 0 || i >= editingLinks.length - 1;
}

// 選んだ行を上（-1）・下（1）へ。動かしたら true
function moveSelectedLink(d) {
  const i = editingLinks.indexOf(selectedLink);
  const j = i + d;
  if (i < 0 || j < 0 || j >= editingLinks.length) return false;
  [editingLinks[i], editingLinks[j]] = [editingLinks[j], editingLinks[i]];
  commitLinks();
  renderLinkEditor();
  $('link-list').children[j]?.scrollIntoView({ block: 'nearest' });
  return true;
}

// ---------- 設定 ----------

// 投稿サイトのアカウント（全作品共通・端末ごと）：{ narou: { userId, userName, author }, kakuyomu: { ... }, alpha: { ... } }
function accounts() {
  return { narou: {}, kakuyomu: {}, alpha: {}, ...(prefs.get('accounts', {}) || {}) };
}

// ---------- この作品と投稿サイトの作品の対応（作品データ。作品ごと・入れなくてもよい） ----------
// Nコード・作品IDと作品URLは、片方を入れると、もう片方が空（または前に自動で入れたもの）なら自動で入れる
const WORK_CODES = {
  ncode: {
    key: 'narouNcode', input: 'work-ncode', pair: 'narouUrl',
    clean: (v) => v.toLowerCase(),
    toPair: (v) => (/^n\d{4}[a-z]{1,3}$/.test(v) ? `https://ncode.syosetu.com/${v}/` : ''),
  },
  narouUrl: {
    key: 'narouUrl', input: 'narou-url', pair: 'narouNcode',
    toPair: (v) => (/(?:ncode|novel18)\.syosetu\.com\/(n\d{4}[a-z]{1,3})(?![a-z])/i.exec(v)?.[1].toLowerCase() || ''),
  },
  alpha: {
    key: 'alphaWorkId', input: 'work-alpha-id', pair: 'alphaUrl',
    // アルファの作品URLにはユーザIDも要る（設定 → 投稿サイトのユーザID）
    toPair: (v) => { const user = accounts().alpha?.userId; return /^\d+$/.test(v) && user ? `https://www.alphapolis.co.jp/novel/${user}/${v}` : ''; },
  },
  alphaUrl: {
    key: 'alphaUrl', input: 'alpha-url', pair: 'alphaWorkId',
    toPair: (v) => /alphapolis\.co\.jp\/novel\/\d+\/(\d+)/.exec(v)?.[1] || '',
  },
  kakuyomu: {
    key: 'kakuyomuWorkId', input: 'work-kakuyomu-id', pair: 'kakuyomuUrl',
    toPair: (v) => kakuyomuSite.workUrl(v),
  },
  kakuyomuUrl: {
    key: 'kakuyomuUrl', input: 'kakuyomu-url', pair: 'kakuyomuWorkId',
    toPair: (v) => kakuyomuSite.workIdOf(v),
  },
};
const WORK_KEY_INPUT = Object.fromEntries(Object.values(WORK_CODES).map((c) => [c.key, c.input]));

function setWorkCode(kind, value) {
  const c = WORK_CODES[kind];
  const v = (c.clean || ((s) => s))(value.trim());
  const before = project[c.key] || '';
  project[c.key] = v;
  const pair = project[c.pair] || '';
  if (!pair || pair === c.toPair(before)) {
    project[c.pair] = c.toPair(v);
    $(WORK_KEY_INPUT[c.pair]).value = project[c.pair];
  }
  renderWorkCodes();
  changed();
}

function renderWorkCodes() {
  const parts = [];
  const used = project.sites;
  if (used.includes('narou') && (project.narouNcode || project.narouUrl)) parts.push(project.narouNcode || 'なろう');
  if (used.includes('kakuyomu') && (project.kakuyomuWorkId || project.kakuyomuUrl)) parts.push(project.kakuyomuWorkId ? `カクヨム ${project.kakuyomuWorkId}` : 'カクヨム');
  if (used.includes('alpha') && (project.alphaWorkId || project.alphaUrl)) parts.push(project.alphaWorkId ? `アルファ ${project.alphaWorkId}` : 'アルファ');
  $('work-codes-state').textContent = siteList().map((s) => SITES[s].short).join('・') + (parts.length ? `（${parts.join('・')}）` : '');
  $('work-codes-state').classList.toggle('unset', !parts.length);
  $('report-url-state').textContent = `今の作品URL：${siteList().map((s) => `${SITES[s].short} ${project[SITES[s].urlKey] || '（未設定）'}`).join('／')}`;
}

// 同じ Nコード・作品IDが別の作品にも入っていたら知らせる（1つの投稿作品は1つの作品に対応させるため）
async function warnSameWorkCode(kind) {
  const key = WORK_CODES[kind].key;
  const v = (project[key] || '').toLowerCase();
  if (!v) return;
  const others = (await allProjects()).filter((p) => p.id !== project.id && (p[key] || '').toLowerCase() === v);
  if (!others.length) return;
  const what = kind === 'ncode' ? 'Nコード' : `${kind === 'kakuyomu' ? 'カクヨムの' : ''}作品ID`;
  toast(`この${what}は「${others.map((p) => p.title || '（無題）').join('」「')}」にも入っています。別の作品なら見直してください`, true);
}

// 0.97：「小説」→「投稿サイト情報…」。左の一覧から、別の画面に移した
function openWorkCodes() {
  closeMenus();
  renderSiteSettings();
  renderWorkCodes();
  $('work-codes-dialog').showModal();
}

// ---------- ボタンのアイコン表示（0.97） ----------
// 「設定」→「表示」の「ボタンの表示」で「アイコン表示」にすると、よく使われる形のアイコンがあるボタンを、アイコンだけにする。
// 対象は文字で見分けて data-icon を付ける（あとから作るボタンも、MutationObserver で付ける）。ダイアログの下のボタンは対象外
// 戻す・やり直す・昇順／降順・編集エピソード保存は、文字を .label に入れてあり、アイコン表示のときは .label を隠す
const ICON_BUTTONS = { 検索: 'search', 置換: 'replace', コピー: 'copy', 貼り付け: 'paste', 全て選択: 'select-all', 字下げ: 'indent' };
function markIconButton(b) {
  if (b.dataset.icon || b.closest('.dialog-foot')) return;
  const text = b.textContent.trim();
  const name = ICON_BUTTONS[text];
  if (!name) return;
  b.dataset.icon = name;
  if (!b.getAttribute('aria-label')) b.setAttribute('aria-label', text);
  if (!b.title) b.title = text;
}
function watchIconButtons() {
  document.querySelectorAll('button').forEach(markIconButton);
  new MutationObserver((list) => {
    for (const m of list) {
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.matches('button')) markIconButton(n);
        n.querySelectorAll?.('button').forEach(markIconButton);
      }
    }
  }).observe(document.body, { childList: true, subtree: true });
}

function applyPrefs() {
  document.documentElement.dataset.buttons = uiValue('buttons', 'text') === 'icon' ? 'icon' : 'text';
  document.documentElement.dataset.font = uiValue('font', 'serif');
  document.documentElement.style.setProperty('--body-size', uiValue('fontSize', '18') + 'px');
  applyUiPrefs();
  scheduleFitFields();
}

// ---------- 表示（「簡易」「詳細」の2つを登録して切り替える。作品データには入れない） ----------
// prefs 'uiProfiles' = { simple: {…}, detail: {…} }、'uiActive' = 'simple' | 'detail'
// 各表示の中身：'show.foreword' などのチェックは false のときだけ隠す（未設定は表示）。font・fontSize は値。
// （7.7.5 で「ボタンの一覧」をやめたので、保存済みの episodes の値は読まない。残っていても害はない）
const UI_PROFILES = { simple: '簡易', detail: '詳細' };
// 「編集機能」で出し分ける本文の上のボタン（data-max-tool の名前）
const REPLACE_UI = ['foreword', 'afterword', 'plot', 'free-memo', 'report', 'synopsis', 'outline', 'story', 'project-memo'];
const EDIT_TOOLS = ['ruby', 'dots', 'image', 'symbols', 'phrase', 'indent', 'find', 'replace', 'image-list'];
// 章・エピソード（目次）の部品。以前の版の「リスト」は、これらをまとめて隠していた
const NAV_PARTS = ['nav.add-episode', 'nav.add-chapter', 'nav.grouping', 'nav.sort', 'nav.sort-dir', 'nav.search'];
// 「簡易」の初期値（最初に作るときだけ使う。あとは自由に変えられる）
const SIMPLE_PRESET = {
  'show.foreword': false, 'show.afterword': false,
  'copy.ep-title': false, 'copy.foreword': false, 'copy.afterword': false, 'copy.free-memo': false, 'copy.main-to-sub': false,
  'max.title': false, 'max.foreword': false, 'max.afterword': false,
  'editor.links': false,
  'show.report': false, 'novel.workcodes': false,
  'count.novel-title': false, 'count.ep-title': false, 'count.foreword': false, 'count.afterword': false, 'count.plot': false, 'count.free-memo': false,
  ...Object.fromEntries(NAV_PARTS.map((p) => [p, false])),
};
let uiEditing = null; // 設定画面で編集している表示

function uiProfiles() {
  let all = prefs.get('uiProfiles', null);
  if (!all || typeof all !== 'object') {
    // 以前の版の表示設定は「詳細」に引き継ぐ
    const detail = { ...(prefs.get('ui', {}) || {}), font: prefs.get('font', 'serif'), fontSize: prefs.get('fontSize', '18'), episodes: 'full' };
    all = { simple: { ...detail, ...SIMPLE_PRESET }, detail };
    prefs.quiet(() => prefs.set('uiProfiles', all)); // 初めて作るだけ（ほかの端末の設定を上書きしない）
  }
  const out = { simple: {}, detail: {}, ...all };
  // 6.0 より前の「目次の活動報告」を隠していた表示は、「活動報告タブ」も隠す
  for (const k of Object.keys(UI_PROFILES)) {
    if (out[k]['show.report'] === undefined && out[k]['novel.report'] === false) out[k] = { ...out[k], 'show.report': false };
    // 7.7.2 より前の「リスト」は、＋話・＋章・並べ替え・検索をまとめて隠していた。見た目を変えないよう、個別の設定にする
    if (out[k].episodes === 'list' && NAV_PARTS.every((p) => out[k][p] === undefined)) {
      out[k] = { ...out[k], ...Object.fromEntries(NAV_PARTS.map((p) => [p, false])) };
    }
  }
  return out;
}

function uiActive() {
  const a = prefs.get('uiActive', 'detail');
  return a in UI_PROFILES ? a : 'detail';
}

function uiPref(key, profile = uiActive()) {
  const p = uiProfiles()[profile];
  // 0.97：サイトごとの原稿タブ。まだ決めていなければ、0.96 までの「メイン以外の原稿タブ」に合わせる
  if (key.startsWith('other.site.') && p[key] === undefined) return p['other.sub-site'] !== false;
  return p[key] !== false;
}

function uiValue(key, fallback, profile = uiActive()) {
  return uiProfiles()[profile][key] ?? fallback;
}

function setUiPref(key, value, profile = uiEditing || uiActive()) {
  const all = uiProfiles();
  all[profile] = { ...all[profile], [key]: value };
  prefs.set('uiProfiles', all);
  if (profile === uiActive()) applyPrefs();
}

function setUiActive(profile) {
  prefs.set('uiActive', profile);
  applyPrefs();
  renderUiProfileEditor(profile); // 選んだ表示を、そのまま編集できるようにする
  toast(`表示を「${UI_PROFILES[profile]}」にしました`);
}

// 設定画面の「表示」タブ：編集している表示の値を入れる
function renderUiProfileEditor(profile = uiEditing || uiActive()) {
  uiEditing = profile;
  const active = uiActive();
  document.querySelectorAll('[name="ui-active"]').forEach((r) => { r.checked = r.value === active; });
  document.querySelectorAll('[data-ui]').forEach((c) => { c.checked = uiPref(c.dataset.ui, profile); });
  // 対象小説サイト：今の作品で使わないサイト（カクヨムだけの作品のなろう・アルファなど）のタブは出ないので、選べなくする（0.97）
  document.querySelectorAll('[data-ui^="other.site."]').forEach((c) => {
    const unused = !project.sites.includes(c.dataset.ui.slice('other.site.'.length));
    c.disabled = unused;
    c.closest('label').title = unused ? 'この作品では使っていない投稿サイトです' : '';
  });
  const defaults = { font: 'serif', fontSize: '18' };
  document.querySelectorAll('[data-uiv]').forEach((s) => { s.value = String(uiValue(s.dataset.uiv, defaults[s.dataset.uiv], profile)); });
  const buttons = uiValue('buttons', 'text', profile) === 'icon' ? 'icon' : 'text';
  document.querySelectorAll('[name="ui-buttons"]').forEach((r) => { r.checked = r.value === buttons; });
}

// 表示・非表示を切り替える部品（キー → 要素）
const UI_TARGETS = {
  'editor.file': () => $('work-menu'), // 「作品」メニュー（0.96 までの「ファイル」）
  'editor.novel': () => $('novel-menu'), // 「小説」メニュー（0.97）
  'editor.links': () => $('links-menu'),
  'editor.mode-switch': () => $('mode-switch'), // 「執筆｜表現集」（0.97）
  'editor.screen-nav': () => $('screen-nav'), // 画面の「←」「→」（0.97）
  // 上のバーのボタンは「設定」以外すべて隠せる（0.97）
  'editor.drawer': () => document.querySelector('.toolbar .drawer-toggle'), // 狭い画面の「☰ 目次」
  'editor.undo': () => document.querySelector('.toolbar [data-action="undo"]'),
  'editor.redo': () => document.querySelector('.toolbar [data-action="redo"]'),
  'editor.sync-attention': () => $('sync-attention'), // 「⚠ ○○にログイン（自動バックアップ）」など
  'novel.synopsis': () => document.querySelector('.nav-item[data-view="synopsis"]'),
  'novel.outline': () => document.querySelector('.nav-item[data-view="outline"]'),
  'novel.story': () => document.querySelector('.nav-item[data-view="story"]'),
  'novel.world': () => document.querySelector('.nav-item[data-view="world"]'),
  'novel.characters': () => document.querySelector('.nav-item[data-view="characters"]'),
  'novel.project-memo': () => document.querySelector('.nav-item[data-view="project-memo"]'),
  'novel.foreshadows': () => document.querySelector('.nav-item[data-view="foreshadows"]'),
  'novel.search': () => document.querySelector('.nav-item[data-view="search"]'),
  'novel.workcodes': () => $('novel-menu-workcodes'), // 「小説」→「投稿サイト情報…」（0.97。前は左の一覧）
  'show.report': () => $('report-tab'),
  'nav.add-episode': () => document.querySelector('.nav-add [data-action="add-episode"]'),
  'nav.add-chapter': () => document.querySelector('.nav-add [data-action="add-chapter"]'),
  'nav.grouping': () => $('ep-grouping'),
  'nav.sort': () => $('ep-sort'),
  'nav.sort-dir': () => $('ep-sort-dir'),
  'nav.search': () => document.querySelector('.ep-search'),
  // 0.86：稿の部品と「編集エピソード保存」
  'draft.select': () => $('ep-version'),
  'draft.up': () => document.querySelector('[data-action="ep-version-up"]'),
  'draft.final': () => document.querySelector('[data-action="ep-version-final"]'),
  'draft.delete': () => document.querySelector('[data-action="ep-version-delete"]'),
  'other.sync-save': () => $('sync-save-btn'),
  ...Object.fromEntries(['novel-title', 'ep-title', 'body', 'foreword', 'afterword', 'plot', 'free-memo', 'synopsis', 'project-memo', 'x', 'narou-report-title', 'narou-report-body']
    .map((k) => ['count.' + k, () => $('count-' + k)])),
  ...Object.fromEntries(['ep-title', 'body', 'foreword', 'afterword', 'plot', 'free-memo', 'project-memo', 'x-text', 'narou-report-title', 'narou-report-body']
    .map((k) => ['selall.' + k, () => document.querySelector(`[data-selall="${k}"]`)])),
  ...Object.fromEntries(['ep-title', 'body', 'foreword', 'afterword', 'plot', 'free-memo', 'project-memo', 'x-text', 'narou-report-title', 'narou-report-body']
    .map((k) => ['paste.' + k, () => document.querySelector(`[data-paste="${k}"]`)])),
};

function applyUiPrefs() {
  for (const [key, target] of Object.entries(UI_TARGETS)) target()?.classList.toggle('ui-off', !uiPref(key));
  // 隠した画面を開いていたら、エピソードの画面へ
  const viewKey = { synopsis: 'novel.synopsis', outline: 'novel.outline', world: 'novel.world', characters: 'novel.characters', 'project-memo': 'novel.project-memo', foreshadows: 'novel.foreshadows', search: 'novel.search' }[view];
  if (viewKey && project && !uiPref(viewKey)) setView('episode');
  if (reportMode && !uiPref('show.report')) setReportMode(false);
  // 左の一覧を開くボタンは「目次」と呼ぶ（0.97。上部バーの「作品」メニューと分けるため。7.7.7〜0.96 は「作品」）
  const drawerName = '目次';
  const drawerBtn = document.querySelector('.drawer-toggle');
  drawerBtn.textContent = `☰ ${drawerName}`;
  drawerBtn.setAttribute('aria-label', drawerName);
  const cls = document.body.classList;
  for (const f of ['foreword', 'afterword', 'plot', 'memo', 'foreshadow']) cls.toggle('hide-' + f, !uiPref('show.' + f));
  cls.toggle('hide-side', !uiPref('show.plot') && !uiPref('show.memo') && !uiPref('show.foreshadow'));
  if (document.querySelector('.pane-side')) applySideTab(); // 隠したほうのタブを開いていたら、出ているほうにする
  for (const k of ['novel-title', 'ep-title', 'body', 'foreword', 'afterword', 'plot', 'free-memo', 'synopsis', 'project-memo',
    'plot-from-other', 'free-memo-from-other', 'x-text', 'narou-report-title', 'narou-report-body', 'main-to-sub']) {
    cls.toggle('hide-copy-' + k, !uiPref('copy.' + k));
  }
  for (const k of ['title', 'body', 'foreword', 'afterword', 'plot', 'memo']) cls.toggle('hide-max-' + k, !uiPref('max.' + k));
  document.querySelectorAll('[data-max-tool]').forEach((tool) => {
    tool.classList.toggle('max-tool-off', !uiPref(`max.tool.${tool.dataset.maxTool}`));
    // 編集機能（最大化していないとき）：ルビ〜画像だけ。全て選択・コピーなどは別のグループで設定する
    // 本文の「↑」「↓」（最大化していないとき）は「↑↓ボタン」のグループで設定する（0.86）
    const name = tool.dataset.maxTool;
    tool.classList.toggle('edit-tool-off', (EDIT_TOOLS.includes(name) && !uiPref(`tool.${name}`))
      || ((name === 'jump-top' || name === 'jump-bottom') && !uiPref('jump.body')));
  });
  // プロット・フリーメモの「↑」「↓」は2つで1組（0.86）
  for (const k of ['plot', 'free-memo']) {
    document.querySelectorAll(`[data-jump="${k}"]`).forEach((b) => b.classList.toggle('ui-off', !uiPref('jump.' + k)));
  }
  // メインでない原稿タブ（サイトごと：0.97）。表示・非表示は renderSiteTabs で決める
  if (project && episode()) renderSiteTabs();
  cls.toggle('hide-nav-ep-menu', !uiPref('nav.ep-menu'));
  // 各欄の「置換」ボタン（0.97）。ストーリー構成・全体プロットは描き直すので body の class で隠す
  for (const k of REPLACE_UI) cls.toggle(`hide-replace-${k}`, !uiPref('replace.' + k));
  cls.toggle('hide-status', !uiPref('other.status'));
  // プロット・メモの欄が隠れている状態でそのタブを開いていたら本文へ
  if (cls.contains('hide-side') && document.querySelector('[data-tab="side"][aria-selected="true"]')) selectTab('body');
}

// 左の作品情報メニューは、利用者が決めた順番を環境設定として保存する。
const PROJECT_NAV_DEFAULT = ['synopsis', 'outline', 'story', 'world', 'characters', 'project-memo', 'foreshadows', 'search'];
function applyProjectNavOrder() {
  const box = $('project-nav');
  const saved = prefs.get('nav.projectOrder', []);
  const order = [...new Set([...(Array.isArray(saved) ? saved : []), ...PROJECT_NAV_DEFAULT])]
    .filter((key) => PROJECT_NAV_DEFAULT.includes(key));
  for (const key of order) {
    const item = box.querySelector(`[data-view="${key}"]`);
    if (item) box.append(item);
  }
}
function saveProjectNavOrder() {
  prefs.set('nav.projectOrder', [...$('project-nav').querySelectorAll('.nav-item')].map((item) => item.dataset.view));
}
function bindProjectNavOrder() {
  const box = $('project-nav');
  let moving = null;
  box.addEventListener('dragstart', (e) => {
    moving = e.target.closest('.nav-item');
    if (!moving) return;
    moving.classList.add('nav-dragging');
    e.dataTransfer.effectAllowed = 'move';
  });
  box.addEventListener('dragover', (e) => {
    if (!moving) return;
    e.preventDefault();
    const over = e.target.closest('.nav-item');
    if (!over || over === moving) return;
    const after = e.clientY > over.getBoundingClientRect().top + over.offsetHeight / 2;
    box.insertBefore(moving, after ? over.nextSibling : over);
  });
  box.addEventListener('dragend', () => {
    if (!moving) return;
    moving.classList.remove('nav-dragging');
    moving = null;
    saveProjectNavOrder();
  });
}

// ---------- 入力欄の最大化 ----------

const MAX_LABELS = { title: 'エピソードタイトル', body: '本文', foreword: '前書き', afterword: '後書き', plot: 'プロット', memo: 'フリーメモ' };
let maximized = null; // { box, input }

// iPhone・Android だけの設定：最大化したときの入力欄の高さ（キーボードの上の部分に隠れないように）
//   prefs 'iphone.maxHeight'／'android.maxHeight' = { mode: 'auto'（見えている範囲いっぱい）| 'half'（画面の縦の半分）| 'px', px }
//   Android の分はバックアップに入れない（入れると、環境を読み込んだ端末の設定を変えてしまう）
const isIPhone = () => /iPhone|iPod/.test(navigator.userAgent);
const isAndroid = () => /Android/.test(navigator.userAgent);
const maxHeightKey = () => (isAndroid() ? 'android.maxHeight' : 'iphone.maxHeight');
const IPHONE_MAX_DEFAULT = { mode: 'auto', px: 360 };

function iphoneMaxHeight() {
  if (!isIPhone() && !isAndroid()) return null;
  const s = { ...IPHONE_MAX_DEFAULT, ...prefs.get(maxHeightKey(), {}) };
  const screenH = window.innerHeight || document.documentElement.clientHeight;
  if (s.mode === 'half') return Math.round(screenH / 2);
  if (s.mode === 'px') return Math.min(screenH, Math.max(120, Number(s.px) || IPHONE_MAX_DEFAULT.px));
  return null;
}

function renderIphoneMaxSettings() {
  $('iphone-max').hidden = !isIPhone() && !isAndroid();
  if (isAndroid()) $('iphone-max').querySelector('legend').textContent = 'Android：最大化したときの入力欄の高さ';
  const s = { ...IPHONE_MAX_DEFAULT, ...prefs.get(maxHeightKey(), {}) };
  $('iphone-max-mode').value = s.mode;
  $('iphone-max-px').value = String(s.px);
  $('iphone-max-px-row').hidden = s.mode !== 'px';
}

function saveIphoneMaxSettings() {
  const px = Math.min(2000, Math.max(120, Number($('iphone-max-px').value) || IPHONE_MAX_DEFAULT.px));
  prefs.set(maxHeightKey(), { mode: $('iphone-max-mode').value, px });
  $('iphone-max-px-row').hidden = $('iphone-max-mode').value !== 'px';
  fitVisualViewport();
}

function fitVisualViewport() {
  const vv = window.visualViewport;
  // 最大化中の iPhone で高さを決めてあれば、キーボードが出ている間だけその高さにする（閉じたら画面いっぱいに戻す）
  const custom = maximized && keyboardOpen ? iphoneMaxHeight() : null;
  document.body.classList.toggle('max-custom-height', !!custom);
  const height = custom || vv?.height || window.innerHeight || document.documentElement.clientHeight;
  const width = vv?.width || window.innerWidth || document.documentElement.clientWidth;
  document.documentElement.style.setProperty('--vv-height', Math.round(height) + 'px');
  document.documentElement.style.setProperty('--vv-width', Math.round(width) + 'px');
  document.documentElement.style.setProperty('--vv-top', Math.round(vv?.offsetTop || 0) + 'px');
  document.documentElement.style.setProperty('--vv-left', Math.round(vv?.offsetLeft || 0) + 'px');
}

// ---------- 画面のキーボードと、入力欄の高さ合わせ ----------
// キーボードが出ているか：見えている範囲（visualViewport）が、入力中に画面より大きく縮んだとき。
//   ・拡大（ピンチ）は scale をかけて除く ・回転は画面の高さも一緒に変わるので差が出ない
//   ・iPad のフローティングキーボード・外付けキーボードは、ほとんど縮まないので「出ていない」として扱う
// 出たり消えたりの途中でちらつかないよう、出たと見なす幅と消えたと見なす幅に差を付け、動きが落ち着いてから決める
let keyboardOpen = false;
let keyboardTimer = null;
function isTextInput(node) {
  return !!node?.matches?.('textarea, input:not([type]), input[type="text"], input[type="search"], input[type="url"], input[type="number"], [contenteditable="true"]');
}
function checkKeyboard() {
  const vv = window.visualViewport;
  if (!vv) return;
  const full = window.innerHeight || document.documentElement.clientHeight;
  const covered = full - vv.height * (vv.scale || 1);
  const typing = isTextInput(document.activeElement);
  const open = typing && (keyboardOpen ? covered > 60 : covered > Math.max(120, full * 0.18));
  // 入力中の欄に印を付ける（キーボードの上に見えている高さに収める。:focus はアプリが裏に回ると外れるため使わない）
  document.querySelectorAll('.kb-target').forEach((x) => { if (!open || x !== document.activeElement) x.classList.remove('kb-target'); });
  if (open && document.activeElement?.tagName === 'TEXTAREA') document.activeElement.classList.add('kb-target');
  if (open === keyboardOpen) return;
  keyboardOpen = open;
  document.body.classList.toggle('keyboard-open', open);
  fitVisualViewport();
  scheduleFitFields();
  // 出たときは、入力中の欄がキーボードに隠れないよう見える位置へ
  if (open && !maximized) setTimeout(() => document.activeElement?.scrollIntoView?.({ block: 'nearest' }), 50);
}
function scheduleKeyboardCheck(delay = 120) {
  clearTimeout(keyboardTimer);
  keyboardTimer = setTimeout(checkKeyboard, delay);
}

// 狭い画面の「プロット・メモ」タブ：プロットとフリーメモで、見えている高さを分け合う（境目で決めた比率どおり）。
// 折りたたみ・表示の切り替え・画面の回転・大きさの変更・表示（簡易／詳細）の切り替え・最大化の解除のたびに計算し直す。
// キーボードが出ている間は計算し直さない（入力中に欄の大きさが動かないように）
let fitFrame = 0;
let fitTimer = null;
function scheduleFitFields() {
  // 描画の直前にまとめて1回だけ計算する（描画が止まっているときのために、少し待つ予備も置く）
  cancelAnimationFrame(fitFrame);
  clearTimeout(fitTimer);
  const run = () => { cancelAnimationFrame(fitFrame); clearTimeout(fitTimer); fitSideFields(); };
  fitFrame = requestAnimationFrame(run);
  fitTimer = setTimeout(run, 100);
}
function fitSideFields() {
  const pane = document.querySelector('.pane-side');
  const view = $('view-episode');
  if (!pane || !view) return;
  const narrow = window.matchMedia('(max-width: 899px)').matches;
  if (!narrow || view.hidden || !pane.classList.contains('active')) { pane.style.removeProperty('--side-avail'); pane.classList.remove('side-fit'); return; }
  if (keyboardOpen) return;
  // 狭い画面では上の欄（稿・タイトルなど）で画面の多くが埋まるので、編集エリアの1画面分を分け合う（スクロールすると全体が見える）
  const avail = Math.max(320, Math.floor(view.clientHeight - 8));
  pane.style.setProperty('--side-avail', avail + 'px');
  pane.classList.add('side-fit');
}
function maximizeField(field) {
  if (maximized) restoreMaximized();
  if (isFolded(field)) setFolded(field, false); // 折りたたんだ欄は開いてから最大化する
  let box = document.querySelector(`.mx[data-field="${field}"]`);
  if (!box) return;
  // 前書き・後書きは開いてから中身を最大化する
  if (box.tagName === 'DETAILS') {
    box.open = true;
    box = box.querySelector('.extra-body');
    box.dataset.maxLabel = MAX_LABELS[field];
  }
  // 狭い画面でタブに隠れている欄は、そのタブを開いておく
  const pane = box.closest('[data-pane]');
  if (pane) selectTab(pane.dataset.pane);
  const input = box.querySelector('textarea, input');
  const { selectionStart: s, selectionEnd: e, scrollTop } = input;
  box.classList.add('maximized');
  document.body.classList.add('maximizing');
  $('max-restore').hidden = false;
  maximized = { box, input };
  // Android などの「戻る」で元に戻せるよう、履歴を1つ積む
  history.pushState({ novelEditorMax: field }, '');
  input.focus({ preventScroll: true });
  input.setSelectionRange(s, e);
  input.scrollTop = scrollTop;
  // iPhone / Android はキーボードの表示途中にも表示領域が変わるため、段階的に再計測する
  fitVisualViewport();
  [50, 250, 600].forEach((ms) => setTimeout(() => {
    if (maximized?.input === input) fitVisualViewport();
  }, ms));
}

function restoreMaximized(fromHistory = false) {
  if (!maximized) return;
  const { box, input } = maximized;
  const { selectionStart: s, selectionEnd: e } = input;
  box.classList.remove('maximized');
  document.body.classList.remove('maximizing');
  $('max-restore').hidden = true;
  maximized = null;
  if (!fromHistory && history.state?.novelEditorMax) history.back();
  input.focus({ preventScroll: true });
  input.setSelectionRange(s, e);
  fitVisualViewport();
  scheduleFitFields();
}

function selectSettingsTab(name) {
  if (!document.querySelector(`[data-spanel="${name}"]`)) name = 'display';
  document.querySelectorAll('[data-stab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.stab === name)));
  document.querySelectorAll('[data-spanel]').forEach((p) => { p.hidden = p.dataset.spanel !== name; });
  // 狭い画面ではタブが横にスクロールするので、選んだタブを見える位置に
  document.querySelector(`[data-stab="${name}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  prefs.set('settingsTab', name);
  if (name === 'backup') {
    renderProjectVersions().catch(fail);
    renderSyncState();
    meta.get('preSyncBackup').then((v) => { $('sync-presync-row').hidden = !v; }).catch(() => {});
  }
  if (name === 'cloud') renderCloudActions();
  if (name === 'templates') renderTemplateList();
}

function openSettings(tab = prefs.get('settingsTab', 'display')) {
  const form = $('settings-form');
  renderUiProfileEditor(uiActive()); // 開いたときは、今使っている表示を編集する
  form.autoBackupInterval.value = String(sync.intervalMin());
  form.autoBackupKeep.value = String(sync.keepCount());
  form.projectVersionKeep.value = String(autoVersionKeep());
  renderFileDestination();
  renderIphoneMaxSettings();
  $('sync-prefix').value = prefs.get('sync.prefix', '') || '';
  $('sync-prefix').placeholder = `${sync.defaultPrefix()}（この端末の既定）`;
  // 投稿サイトのアカウント（端末ごと）
  const acc = accounts();
  form.querySelectorAll('[name^="acc."]').forEach((input) => {
    const [, site, key] = input.name.split('.');
    input.value = acc[site]?.[key] || '';
  });
  const box = $('provider-settings');
  box.querySelectorAll(':scope > :not(legend)').forEach((n) => n.remove());
  // 利用できるクラウドの接続IDだけ出す（もう一方の設定も消さずに残っている）
  const selectedCloud = activeProvider();
  box.querySelector('legend').textContent = selectedCloud ? `${selectedCloud.label}：ドライブの接続の設定` : 'ドライブの接続の設定';
  for (const p of selectedCloud ? [selectedCloud] : []) {
    for (const s of p.settings) {
      const label = document.createElement('label');
      label.textContent = s.label;
      const input = Object.assign(document.createElement('input'), {
        type: 'text', name: s.key, value: prefs.get(s.key, ''), placeholder: s.placeholder || '', autocomplete: 'off', spellcheck: false,
      });
      // 入れ終わった（欄を離れた・Enter）時点で反映する
      input.addEventListener('change', () => { commitProviderSetting(p, s.key, input.value); renderFileDestination(); });
      label.append(input);
      box.append(label);
      // 0.75：設定画面の説明文は出さない（s.hint は使わない）
    }
  }
  editingLinks = structuredClone(links());
  renderLinkEditor();
  $('symbol-edit').value = userSymbols().join('\n');
  selectSettingsTab(tab);
  $('settings-dialog').showModal();
}

// ---------- 設定はすべて、変えた時点で反映・保存する（設定画面は「閉じる」だけ） ----------

// 「ファイル」メニューの保存先：クラウドを設定していなければ「この端末・その他」だけ
function renderFileDestination() {
  const dest = $('file-destination');
  const hasDrive = !!driveProvider();
  const cloudOpt = dest.querySelector('option[value="cloud"]');
  cloudOpt.textContent = `${cloudDestinationLabel()}だけを使う`;
  dest.querySelector('option[value="ask"]').disabled = !hasDrive;
  cloudOpt.disabled = !hasDrive;
  dest.value = hasDrive ? oldCloud(prefs.get(DEST_KEY, 'ask')) : 'local';
  $('file-destination-hint').textContent = hasDrive ? `クラウド保存先：${cloudDestinationLabel()}です。`
    : `利用できるクラウドがないか、接続IDが未設定です（「クラウド」タブで設定できます）。今は「この端末・その他」を使います。`;
}

// リンク：入力中の行（URL が空のもの）は一覧に入れず、URL が入った行だけを残す
function commitLinks() {
  prefs.set('links', editingLinks
    .map((l) => ({ name: l.name.trim(), url: normalizeUrl(l.url), ...(l.role ? { role: l.role } : {}) }))
    .filter((l) => l.url || l.role)
    .map((l) => ({ ...l, name: l.name || (l.role ? REPORT_LINKS[l.role].name : l.url) })));
  renderReportLinks();
}

function commitAccounts() {
  const acc = { ...accounts(), narou: {}, kakuyomu: {}, alpha: {} };
  $('settings-form').querySelectorAll('[name^="acc."]').forEach((input) => {
    const [, site, key] = input.name.split('.');
    acc[site][key] = input.value.trim();
  });
  prefs.set('accounts', acc);
}

// クラウド接続（クライアントID・API キー）：変わったらログインし直しになる
function commitProviderSetting(p, key, value) {
  const v = value.trim();
  if (v === prefs.get(key, '')) return;
  prefs.set(key, v);
  p.signOut();
  p.preload();
  renderCloudActions();
  sync.refresh().then(renderSyncState).catch(() => {});
  toast(v ? '接続の設定を変えました（ログインし直してください）' : '接続の設定を消しました');
}

function bindSettingsInputs() {
  const form = $('settings-form');
  form.autoBackupInterval.addEventListener('change', () => {
    prefs.set('autoBackupInterval', Number(form.autoBackupInterval.value) || sync.DEFAULT_INTERVAL_MIN);
    renderSyncState();
  });
  form.autoBackupKeep.addEventListener('change', () => {
    const n = Math.min(2000, Math.max(10, Number(form.autoBackupKeep.value) || sync.DEFAULT_KEEP));
    form.autoBackupKeep.value = String(n);
    prefs.set('autoBackupKeep', n);
    renderSyncState();
  });
  form.projectVersionKeep.addEventListener('change', async () => {
    const n = Math.min(500, Math.max(1, Number(form.projectVersionKeep.value) || DEFAULT_AUTO_VERSION_KEEP));
    form.projectVersionKeep.value = String(n);
    prefs.set('projectVersionKeep', n);
    await trimAutoVersions();
    await renderProjectVersions();
    toast(`自動履歴を作品ごとに最新${n}件まで残します`);
  });
  $('sync-prefix').addEventListener('change', (e) => {
    const v = sync.cleanPrefix(e.target.value.trim());
    e.target.value = v;
    prefs.set('sync.prefix', v);
    renderSyncState();
  });
  // 使うクラウド（Google ドライブ／OneDrive）
  $('cloud-provider').addEventListener('change', (e) => changeCloudProvider(e.target.value).catch(fail));
  $('cloud-login').addEventListener('click', () => toggleCloudLogin().catch(fail));
  $('file-destination').addEventListener('change', (e) => { if (driveProvider()) prefs.set(DEST_KEY, e.target.value); });
  form.querySelectorAll('[name^="acc."]').forEach((input) => input.addEventListener('input', commitAccounts));
}

// ---------- イベント ----------

// メニューが、スクロールする枠（目次など）や画面の下からはみ出すなら、上向きに開く
function placeMenu(d) {
  const list = d.querySelector('.menu-list');
  if (!list) return;
  list.classList.remove('up');
  list.style.transform = '';
  let box = d.parentElement;
  while (box && box !== document.body && !/(auto|scroll)/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
  const limit = box && box !== document.body ? box.getBoundingClientRect() : { top: 0, bottom: window.innerHeight, left: 0, right: Infinity };
  const bottom = Math.min(limit.bottom, window.innerHeight);
  const top = Math.max(limit.top, 0);
  const r = list.getBoundingClientRect();
  const s = d.getBoundingClientRect();
  if (r.bottom > bottom && s.top - top > bottom - s.bottom) list.classList.add('up');
  // 枠や画面の左右からはみ出すなら、収まるように横へずらす（入りきらないときは左端に合わせる）
  const left = Math.max(limit.left, 0) + 4;
  const right = Math.min(limit.right, document.documentElement.clientWidth) - 4;
  let dx = 0;
  if (r.right > right) dx = right - r.right;
  if (r.left + dx < left) dx = left - r.left;
  if (Math.abs(dx) > 0.5) list.style.transform = `translateX(${dx}px)`;
}

function closeMenus(except) {
  document.querySelectorAll('details.menu[open]').forEach((d) => { if (d !== except) d.open = false; });
}

// Ctrl+S／⌘S：「保存」ボタンと同じ
function quickSave() {
  return saveNow();
}

/**
 * 「保存」ボタン：今の内容を、全端末で共有する保存先の、この端末の最新の記録に上書きする（0.97。ファイルは増やさない）。
 * ・保存先が決まっていない → 案内して「設定」→「自動バックアップ」を開く
 * ・Google ドライブのログイン切れ・フォルダの許可切れ → ログイン（許可）してから続ける
 * ・他の端末のほうが新しい → 保存せずに「どちらの記録を使うか」を聞く
 * ・変更がない → 保存しない（最後に保存した時刻を知らせる）
 * 書いた内容そのものは、これとは別に端末の中へ自動で保存されている。
 */
async function saveNow() {
  if (manualServerSaving) return; // 押し直し・Ctrl+S の連打で二重に保存しない
  manualServerSaving = true;
  const btn = $('sync-save-btn');
  btn?.classList.add('task-running');
  updateStatus();
  try {
  await flush();
  let st = sync.getState();
  if (st === 'off' || st === 'unsupported' || st === 'need-folder') {
    toast('保存先が決まっていません。「バックアップ」タブで、自動バックアップの保存先とフォルダを選んでください（書いた内容は端末の中に自動で保存されています）', true);
    openSettings('backup');
    return;
  }
  if (st === 'need-login' || st === 'need-permission') {
    const ok = await sync.resume(); // Google ドライブ（ホーム画面のアプリ）では、ここでページごと Google へ移動する
    if (!ok) { toast(st === 'need-login' ? 'ログインできませんでした' : '書き込みが許可されませんでした', true); return; }
    st = sync.getState();
  }
  // 他の端末の更新をまだ確かめていない・「あとで」と答えたまま → 先に確かめる
  if (syncPending || !sync.isChecked()) {
    await runSyncCheck({ manual: !!syncPending });
    if (syncPending || !sync.isChecked()) return;
  }
  // 0.97：端末ごとの最新の記録を上書きする（日時付きのバックアップは増やさない。そちらは自動で作る）。
  // 先に、ほかの端末の新しい記録を取り込む（両方で書き換えていれば、どちらを使うか聞く）
  const ok = await withBusy('保存中…', async () => {
    await sync.pullLive();
    return sync.saveLive({ manual: true });
  });
  if (ok) toast(`保存しました（最新の記録）→ ${sync.folderName()}`);
  else if (ok === null) toast('読み込んでから変えたところがないので、保存しませんでした');
  else if (sync.isChecked() && sync.getState() === 'on') toast('保存できませんでした：' + (sync.getError() || '保存先を確認してください') + '\nもう一度「編集エピソード保存」を押すとやり直せます', true);
  } finally {
    manualServerSaving = false;
    btn?.classList.remove('task-running');
    updateStatus();
  }
}

// ---------- 他のエピソードからプロット・フリーメモをコピー ----------

// コピー元：ほかのエピソード、または全体プロットの、この話の章（値は "chapter:章のID"。章にはフリーメモがない：0.97）
function episodeNotesSource(value) {
  if (!project || !value) return null;
  if (value.startsWith('chapter:')) {
    const ch = project.chapters.find((c) => c.id === value.slice(8));
    return ch ? { plot: ch.plot || '', freeMemo: '', chapter: true, name: `全体プロット「${chapterName(ch)}」` } : null;
  }
  const ep = project.episodes.find((e) => e.id === value);
  return ep ? { plot: ep.plot || '', freeMemo: ep.freeMemo || '', chapter: false, name: `「${episodeName(ep)}」` } : null;
}

function updateEpisodeNotesCopyPreview() {
  const source = episodeNotesSource($('episode-notes-copy-source').value);
  const plot = $('episode-notes-copy-plot');
  const memo = $('episode-notes-copy-memo');
  const preview = $('episode-notes-copy-preview');
  if (!source) {
    plot.disabled = memo.disabled = true;
    preview.textContent = 'コピーできるエピソードがありません。';
    return;
  }
  plot.disabled = !source.plot;
  memo.disabled = !source.freeMemo;
  if (plot.disabled) plot.checked = false;
  if (memo.disabled) memo.checked = false;
  preview.textContent = [
    `プロット：${source.plot ? `${countChars(source.plot).all.toLocaleString()}字` : '（空）'}`,
    `フリーメモ：${source.chapter ? '（章にはありません）' : source.freeMemo ? `${countChars(source.freeMemo).all.toLocaleString()}字` : '（空）'}`,
    '',
    source.plot ? `【プロット】\n${source.plot.slice(0, 500)}` : '',
    source.freeMemo ? `【フリーメモ】\n${source.freeMemo.slice(0, 500)}` : '',
  ].filter(Boolean).join('\n');
}

function openEpisodeNotesCopy() {
  const current = episode();
  const sources = project.episodes.filter((ep) => ep.id !== current.id && (ep.plot || ep.freeMemo));
  // この話の章に、全体プロットで書いたプロットがあれば、いちばん上に出す（0.97）
  const ch = current.chapterId ? project.chapters.find((c) => c.id === current.chapterId) : null;
  const chapterPlot = ch && ch.plot ? ch : null;
  if (!sources.length && !chapterPlot) {
    toast('プロットまたはフリーメモが入っている、ほかのエピソードや章がありません', true);
    return;
  }
  const select = $('episode-notes-copy-source');
  select.replaceChildren(
    ...(chapterPlot ? [new Option(`【全体プロット】${chapterName(chapterPlot)}（この話の章）`, `chapter:${chapterPlot.id}`)] : []),
    ...sources.map((ep) => {
      const i = project.episodes.indexOf(ep);
      const has = [ep.plot && 'プロット', ep.freeMemo && 'メモ'].filter(Boolean).join('・');
      return new Option(`${i + 1}. ${episodeName(ep)}（${has}あり）`, ep.id);
    }),
  );
  $('episode-notes-copy-plot').checked = true;
  $('episode-notes-copy-memo').checked = true;
  updateEpisodeNotesCopyPreview();
  $('episode-notes-copy-dialog').showModal();
}

async function copyEpisodeNotes() {
  const source = episodeNotesSource($('episode-notes-copy-source').value);
  const dest = episode();
  const copyPlot = $('episode-notes-copy-plot').checked && !$('episode-notes-copy-plot').disabled;
  const copyMemo = $('episode-notes-copy-memo').checked && !$('episode-notes-copy-memo').disabled;
  if (!source || (!copyPlot && !copyMemo)) {
    toast('コピーする内容を選んでください', true);
    return;
  }
  const overwritten = [copyPlot && dest.plot && 'プロット', copyMemo && dest.freeMemo && 'フリーメモ'].filter(Boolean);
  if (overwritten.length && !(await ask(`現在のエピソードの${overwritten.join('と')}を、\n${source.name}の内容で置き換えますか？`, { ok: '置き換えてコピー' }))) return;
  if (copyPlot) dest.plot = source.plot;
  if (copyMemo) dest.freeMemo = source.freeMemo;
  touchEpisode(dest);
  changed();
  showEpisode();
  toast(`${source.name}から${[copyPlot && 'プロット', copyMemo && 'フリーメモ'].filter(Boolean).join('と')}をコピーしました`);
}

const actions = {
  'toggle-drawer': () => document.body.classList.toggle('drawer-open'),
  'open-work-codes': openWorkCodes,
  library: openLibrary,
  'new-project': createProject,
  settings: () => openSettings(),
  'all-open': () => allOpen(),
  'all-save-as': () => allSaveAs(),
  'backup-pack-create': () => openBackupPackCreate().catch(fail),
  'backup-pack-open': () => openBackupPackFile().catch(fail),
  'sync-save': () => saveNow(),
  'mode-write': () => setPhraseMode(false),
  'mode-phrases': () => setPhraseMode(true),
  'mode-toggle': () => setPhraseMode(!document.body.classList.contains('phrase-mode')),
  'add-phrase': () => addSelectionToPhrases(),
  'nav-back': () => navGo(-1),
  'nav-forward': () => navGo(1),
  'copy-episode-notes': openEpisodeNotesCopy,
  'ep-open': () => epOpen(), // 「ファイル」→「開く」：設定の「ファイル」タブの保存先に従う（0.78）
  'ep-save-as': () => fileSaveAs().catch(fail),
  'new-chapter-at': () => openNewItem('chapter'),
  'new-episode-at': () => openNewItem('episode'),
  'import-text': importText,
  'export-episode': exportEpisode,
  'export-all': exportAll,
  'add-episode': () => addEpisode(),
  'add-chapter': addChapterFromList,
  'ep-version-up': episodeVersionUp,
  'ep-version-delete': deleteEpisodeVersion,
  'ep-version-final': finalizeEpisodeVersion,
  'keep-latest-editions': () => keepLatestEditions().catch(fail),
  'open-report': () => setReportMode(true),
  'max-restore': () => restoreMaximized(),
  'copy-main-to-sub': openSiteCopy,
  'open-import': () => importScreen.open(),
  'toggle-sort-dir': () => setEpisodeSort({ dir: epSort.dir === 'asc' ? 'desc' : 'asc' }),
  'project-version-save': openVersionSave,
  'open-x': () => openReportLink('x'),
  'open-narou-report': () => openReportLink('narou'),
  'auto-indent': runAutoIndent,
  replace: () => openReplace(),
  undo: () => undoRedo('undo'),
  redo: () => undoRedo('redo'),
  'sync-attention': resolveSyncAttention,
};

// 元に戻す／やり直す：最後に入力していた欄に対して、ブラウザ標準の取り消し履歴を使う
let lastEditable = null;
function undoRedo(cmd) {
  const t = lastEditable && document.contains(lastEditable) ? lastEditable : el.body;
  t.focus();
  const before = t.value;
  document.execCommand(cmd);
  if (t.value === before) toast(cmd === 'undo' ? 'これ以上戻せません' : 'やり直す操作がありません');
}

const inserts = { ruby: insertRuby, dots: insertDots, image: openImageDialog };

// フォーム内のキャンセルボタン（type="button" value="cancel"）でダイアログを閉じる
function bindDialog(id, onOk) {
  const dialog = $(id);
  dialog.addEventListener('click', (e) => {
    if (e.target.matches('button[value="cancel"]')) dialog.close('cancel');
  });
  // 決定ボタンで送信された時点で処理する（close イベントは描画のタイミングまで遅れることがあるため）
  if (onOk) {
    dialog.querySelector('form').addEventListener('submit', (e) => {
      if (['ok', 'save'].includes(e.submitter?.value)) Promise.resolve().then(onOk).catch(fail);
    });
  }
}

// 本文とプロットの境目をドラッグして幅を変える（比率は端末に記憶）
const SPLIT_DEFAULT = 2 / 3;
function applySplit(ratio) {
  const r = Math.min(0.85, Math.max(0.25, ratio));
  const panes = document.querySelector('.panes');
  panes.style.setProperty('--split-body', `${r}fr`);
  panes.style.setProperty('--split-plot', `${1 - r}fr`);
  return r;
}

function bindSplitter() {
  const splitter = $('splitter');
  const panes = document.querySelector('.panes');
  applySplit(prefs.get('split', SPLIT_DEFAULT));
  let ratio = null;
  splitter.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    splitter.setPointerCapture(e.pointerId);
    splitter.classList.add('dragging');
    document.body.classList.add('resizing');
    ratio = prefs.get('split', SPLIT_DEFAULT);
  });
  splitter.addEventListener('pointermove', (e) => {
    if (ratio === null) return;
    const rect = panes.getBoundingClientRect();
    ratio = applySplit((e.clientX - rect.left) / rect.width);
  });
  const end = () => {
    if (ratio === null) return;
    prefs.set('split', ratio);
    ratio = null;
    splitter.classList.remove('dragging');
    document.body.classList.remove('resizing');
  };
  splitter.addEventListener('pointerup', end);
  splitter.addEventListener('pointercancel', end);
  splitter.addEventListener('dblclick', () => { prefs.set('split', applySplit(SPLIT_DEFAULT)); });
  bindSidebarSplitter();
  bindPlotMemoSplitter();
  bindSideTabs();
  bindMemos();
}

// プロットとフリーメモの境目を上下にドラッグして、高さの比率を変える（端末ごとに記憶）
const PLOT_MEMO_DEFAULT = 0.5;
function applyPlotMemoSplit(value) {
  const ratio = Math.min(.85, Math.max(.15, Number(value) || PLOT_MEMO_DEFAULT));
  const pane = document.querySelector('.pane-side');
  pane.style.setProperty('--plot-share', String(ratio));
  pane.style.setProperty('--memo-share', String(1 - ratio));
  return ratio;
}

function bindPlotMemoSplitter() {
  const splitter = $('plot-memo-splitter');
  const pane = document.querySelector('.pane-side');
  applyPlotMemoSplit(prefs.get('plotMemoSplit', PLOT_MEMO_DEFAULT));
  let ratio = null;
  splitter.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    splitter.setPointerCapture(e.pointerId);
    splitter.classList.add('dragging');
    document.body.classList.add('resizing-y');
    ratio = prefs.get('plotMemoSplit', PLOT_MEMO_DEFAULT);
  });
  splitter.addEventListener('pointermove', (e) => {
    if (ratio === null) return;
    const rect = pane.getBoundingClientRect();
    ratio = applyPlotMemoSplit((e.clientY - rect.top) / Math.max(1, rect.height));
  });
  const end = () => {
    if (ratio === null) return;
    prefs.set('plotMemoSplit', ratio);
    ratio = null;
    splitter.classList.remove('dragging');
    document.body.classList.remove('resizing-y');
  };
  splitter.addEventListener('pointerup', end);
  splitter.addEventListener('pointercancel', end);
  splitter.addEventListener('dblclick', () => prefs.set('plotMemoSplit', applyPlotMemoSplit(PLOT_MEMO_DEFAULT)));
}

// 目次（左）とエディターの境目をドラッグして、目次の幅を変える（端末に記憶）
const SIDEBAR_DEFAULT = 280;
function applySidebarWidth(px) {
  // 狭すぎ・広すぎにならないように（エディターに 360px は残す）
  const max = Math.max(200, Math.min(640, window.innerWidth - 360));
  const w = Math.round(Math.min(max, Math.max(200, px)));
  document.querySelector('.workspace').style.setProperty('--sidebar-w', `${w}px`);
  return w;
}

function bindSidebarSplitter() {
  const splitter = $('sidebar-splitter');
  const workspace = document.querySelector('.workspace');
  applySidebarWidth(prefs.get('sidebarWidth', SIDEBAR_DEFAULT));
  let width = null;
  splitter.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    splitter.setPointerCapture(e.pointerId);
    splitter.classList.add('dragging');
    document.body.classList.add('resizing');
    width = prefs.get('sidebarWidth', SIDEBAR_DEFAULT);
  });
  splitter.addEventListener('pointermove', (e) => {
    if (width === null) return;
    width = applySidebarWidth(e.clientX - workspace.getBoundingClientRect().left);
  });
  const end = () => {
    if (width === null) return;
    prefs.set('sidebarWidth', width);
    width = null;
    splitter.classList.remove('dragging');
    document.body.classList.remove('resizing');
  };
  splitter.addEventListener('pointerup', end);
  splitter.addEventListener('pointercancel', end);
  splitter.addEventListener('dblclick', () => { prefs.set('sidebarWidth', applySidebarWidth(SIDEBAR_DEFAULT)); });
  // 画面の幅が変わったら、はみ出さないように合わせ直す
  window.addEventListener('resize', () => applySidebarWidth(prefs.get('sidebarWidth', SIDEBAR_DEFAULT)));
}

function bindEvents() {
  $('busy-dialog').addEventListener('cancel', (e) => e.preventDefault());
  bindProjectNavOrder();
  // 小説タイトルは折り返して見せるが、1行の題名なので改行は入れない（貼り付けた改行も除く）。0.97
  el.novelTitle.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) e.preventDefault();
  });
  el.novelTitle.addEventListener('input', () => {
    const t = el.novelTitle;
    if (!/[\r\n]/.test(t.value)) return;
    const pos = t.selectionStart - (t.value.slice(0, t.selectionStart).match(/[\r\n]/g) || []).length;
    t.value = t.value.replace(/[\r\n]+/g, '');
    t.setSelectionRange(pos, pos);
  });
  // 欄の幅が変わったら（画面の幅・目次の幅・スマートフォンの目次を開いたとき）、高さを合わせ直す
  if (window.ResizeObserver) new ResizeObserver(() => fitNovelTitle()).observe(el.novelTitle);
  for (const [input, apply] of bindings) {
    input.addEventListener('input', () => {
      apply(input.value);
      changed();
      updateCounts();
    });
  }
  el.site.addEventListener('change', () => changeSite(el.site.value));
  bodyHL = attachImageHighlight(el.body);
  bodyHL.update();
  for (const t of [el.body, el.foreword, el.afterword]) t.addEventListener('paste', onBodyPaste);
  for (const t of [el.foreword, el.body, el.afterword]) t.addEventListener('focus', () => { editTarget = t; });
  document.addEventListener('focusin', (e) => {
    if (e.target.matches('textarea, input[type="text"], input[type="url"]') && !e.target.closest('dialog')) lastEditable = e.target;
  });
  // 戻す／やり直すボタンを押しても入力欄からフォーカスが外れないようにする
  // 「表現」（0.97）も、押したときに入力欄の選択を外さない
  document.querySelectorAll('.history, [data-action="add-phrase"]').forEach((b) => b.addEventListener('pointerdown', (e) => e.preventDefault()));

  renderSymbolList();
  // 設定の「記号」（ひな型タブ）：書き換えたらすぐ保存して、記号のメニューを作り直す
  $('symbol-edit').addEventListener('input', () => {
    prefs.set(SYMBOLS_KEY, parseSymbols($('symbol-edit').value));
    renderSymbolList();
  });
  $('symbol-reset').addEventListener('click', async () => {
    if (!(await ask('記号を最初の状態に戻しますか？\n（登録した記号は消えます）', { ok: '戻す' }))) return;
    prefs.set(SYMBOLS_KEY, null);
    $('symbol-edit').value = userSymbols().join('\n');
    renderSymbolList();
  });

  document.addEventListener('click', (e) => {
    const b = e.target.closest('button, .drawer-backdrop');
    const d = b?.dataset || {};
    if (d.action) {
      closeMenus();
      if (!actions[d.action]) {
        toast(`このボタンの処理が見つかりません（${d.action}）。Ctrl+Shift+R で再読み込みしてください`, true);
      } else {
        // その場で呼ぶ：ファイルを選ぶ画面・保存・共有メニューは、Safari では押した直後でないと出せない
        // （1拍おくと出ないか、次に押したときにずれて出る）
        try { Promise.resolve(actions[d.action]()).catch(fail); } catch (err) { fail(err); }
      }
    } else if (d.copy) {
      copyField(d.copy).catch(fail);
    } else if (d.replace) { // 置換（エピソードのプロットなど、本文以外の入力欄。0.97）
      openReplace($(d.replace));
    } else if (d.find) {
      openFind(d.find);
    } else if (d.insert) {
      inserts[d.insert]();
    } else if (d.tab) {
      selectTab(d.tab);
    } else if (d.editSite) {
      setEditSite(d.editSite);
    } else if (d.view) {
      setView(d.view);
    } else if (d.ep !== undefined) {
      // 選んだエピソードが今と同じでも、本文の編集画面へ移る（狭い画面ではプロット・メモのタブから本文へ）
      if (reportMode) setReportMode(false);
      // サブの原稿（アルファ用など）を見ていても、目次から開いたときはメイン投稿サイトの原稿を出す（0.97）。
      // 目次で検索中は、開いている側の原稿で探した結果なので、その側のまま（当たった場所を選べるように）
      if (!epSearch && editSite !== project.site) { editSite = project.site; applySite(); }
      selectEpisode(Number(d.ep));
      selectTab('body');
      if (epSearch) jumpToSearchHit(Number(d.ep));
    } else if (d.epAct) {
      episodeAction(d.epAct, Number(d.epIndex), d.epTo);
    } else if (d.jump) {
      jumpField(d.jump, d.to);
    } else if (d.max) {
      maximizeField(d.max);
    } else if (d.toggleChapter) {
      toggleChapter(d.toggleChapter);
    } else if (d.chapterAct) {
      chapterAction(d.chapterAct, d.chapterId);
    } else if (d.symbol) {
      insertSymbol(d.symbol);
      closeMenus();
    } else if (d.tplApply) {
      applyTemplate(d.tplApply).catch(fail);
    }
    if (!e.target.closest('details.menu')) closeMenus();
  });
  // iPhone・iPad では、ボタンでない所をタップしても click が届かないことがあるので、触れた時点でもメニューを閉じる
  document.addEventListener('pointerdown', (e) => {
    if (e.target instanceof Element && !e.target.closest('details.menu')) closeMenus();
  });
  // 入力補助のボタンを押しても本文の選択範囲が外れないようにする
  document.querySelectorAll('[data-insert], [data-symbol], .editor-tools summary')
    .forEach((b) => b.addEventListener('pointerdown', (e) => e.preventDefault()));

  const rf = $('replace-form');
  for (const name of ['from', 'scope']) rf.elements[name].addEventListener('input', updateReplacePreview);
  bindDialog('find-dialog');
  $('find-form').addEventListener('submit', (e) => { e.preventDefault(); findInField(1); });
  $('find-next').addEventListener('click', () => findInField(1));
  $('find-dialog').addEventListener('close', clearFindHighlight); // 伏線タブの検索で付けた色を消す
  $('find-prev').addEventListener('click', () => findInField(-1));
  $('find-form').query.addEventListener('input', () => { findCursor = -1; $('find-result').textContent = ''; });

  // 目次の章・エピソードの「⋯」メニュー（あとから作る）：開いたら他のメニューを閉じ、下に入りきらなければ上向きに開く
  document.addEventListener('toggle', (e) => {
    const d = e.target;
    if (!(d instanceof HTMLDetailsElement) || !d.open || !d.classList.contains('chapter-menu')) return;
    closeMenus(d);
    placeMenu(d);
  }, true);

  document.querySelectorAll('details.menu').forEach((d) => d.addEventListener('toggle', () => {
    if (!d.open) return;
    closeMenus(d);
    if (d.id === 'links-menu') buildLinksMenu();
    if (d.id === 'image-menu') buildImageMenu();
    placeMenu(d);
  }));

  bindDialog('settings-dialog');
  bindSettingsInputs();
  // Google ドライブの画面：押したその場で保存を始める（ログイン画面を出すことがあるため）
  bindDialog('drive-dialog');
  $('drive-form').addEventListener('submit', (e) => {
    e.preventDefault();
    try { driveOk().catch(fail); } catch (err) { fail(err); }
  });
  $('drive-up').addEventListener('click', () => { if (driveUi?.cur) goDriveFolder(driveParent(driveUi.byId.get(driveUi.cur))); });
  $('drive-new-folder').addEventListener('click', () => newDriveFolder().catch(fail));
  // 「この端末・その他…」：押したその場で共有メニュー・保存画面・ファイル選択を出す
  $('drive-local').addEventListener('click', () => finishDrive('local'));
  $('drive-dialog').addEventListener('close', () => { if (driveUi) finishDrive(null); });
  bindDialog('sync-restore-dialog');
  // バックアップの一覧を閉じたら、まだ読んでいない中身は読まない
  $('sync-restore-dialog').addEventListener('close', cancelQueuedBackupReads);
  $('backup-manage-dialog').addEventListener('close', () => { backupManagerGen++; cancelQueuedBackupReads(); });
  bindDialog('backup-pack-dialog');
  $('backup-pack-form').addEventListener('submit', (e) => {
    if (e.submitter?.value !== 'save') return;
    e.preventDefault();
    try { createBackupPack(e.submitter).catch(fail); } catch (err) { fail(err); }
  });
  $('backup-pack-form').addEventListener('change', () => updatePackForm());
  $('backup-pack-form').elements.fileName.addEventListener('input', () => { packNameEdited = true; });
  const setPackChecks = (pick) => { $('backup-pack-episodes').querySelectorAll('input[type="checkbox"]').forEach((x) => { x.checked = pick(x); }); updatePackForm(); };
  $('backup-pack-all-episodes').addEventListener('click', () => setPackChecks(() => true));
  $('backup-pack-no-episodes').addEventListener('click', () => setPackChecks(() => false));
  $('backup-pack-changed').addEventListener('click', () => setPackChecks((x) => x.dataset.changed === '1'));
  bindDialog('backup-inspect-dialog');
  $('backup-inspect-form').addEventListener('submit', (e) => {
    if (!['restore', 'restore-new'].includes(e.submitter?.value)) return;
    e.preventDefault();
    restoreInspected(e.submitter.value === 'restore-new', e.submitter).catch(fail);
  });
  bindDialog('sync-target-dialog', saveSyncTargets);
  $('sync-target-all').addEventListener('click', () => $('sync-target-list').querySelectorAll('input').forEach((x) => { x.checked = true; }));
  $('sync-target-none').addEventListener('click', () => $('sync-target-list').querySelectorAll('input').forEach((x) => { x.checked = false; }));
  bindDialog('backup-manage-dialog');
  $('backup-manage-refresh').addEventListener('click', () => loadBackupManager().catch(fail));
  // 全て選択は、絞り込みで出ているものだけ
  $('backup-manage-all').addEventListener('click', () => $('backup-file-list').querySelectorAll('.file-row:not([hidden]) input').forEach((x) => { x.checked = true; }));
  $('backup-manage-order').addEventListener('change', (e) => { prefs.set('backupList.order', e.target.value); applyBackupView(); });
  $('backup-manage-none').addEventListener('click', () => $('backup-file-list').querySelectorAll('input').forEach((x) => { x.checked = false; }));
  $('backup-file-inspect').addEventListener('click', () => inspectManagedBackup().catch(fail));
  $('backup-files-delete').addEventListener('click', () => deleteManagedBackups().catch(fail));
  bindDialog('image-dialog', () => insertImage($('image-form').url.value));
  bindDialog('template-edit-dialog', saveEditedTemplate);
  bindDialog('template-fill-dialog', finishTemplateFill);
  $('template-add-field').addEventListener('click', addTemplateField);
  {
    const tf = $('template-edit-form');
    let fieldTimer = 0;
    for (const t of [tf.title, tf.body]) {
      t.addEventListener('focus', () => { templateLastText = t; });
      t.addEventListener('input', () => { clearTimeout(fieldTimer); fieldTimer = setTimeout(renderTemplateFieldEditors, 300); });
    }
  }
  bindDialog('replace-dialog', runReplace);
  bindDialog('restore-dialog');
  bindDialog('new-item-dialog', runNewItem);
  $('new-item-form').chapter.addEventListener('change', fillNewItemPositions);
  bindDialog('site-copy-dialog', runSiteCopy);
  bindDialog('episode-notes-copy-dialog', copyEpisodeNotes);
  $('episode-notes-copy-source').addEventListener('change', updateEpisodeNotesCopyPreview);
  $('site-copy-form').addEventListener('change', (e) => {
    if (e.target.id === 'site-copy-from') { fillCopyTo($('site-copy-to').value); prepareSiteCopy().catch(fail); return; }
    if (e.target.id === 'site-copy-to') { prepareSiteCopy().catch(fail); return; }
    updateSiteCopy();
  });
  bindDialog('version-save-dialog', async () => {
    const form = $('version-save-form');
    const v = await saveVersion(form.name.value.trim() || '名前なし', form.memo.value.trim());
    toast(`復元ポイント「${v.name}」を作成しました`);
    renderProjectVersions().catch(() => {});
  });
  $('ep-sort').addEventListener('change', (e) => setEpisodeSort({ key: e.target.value }));
  // 作業完了のチェック（0.97）
  $('ep-done').addEventListener('change', (e) => setEpisodeDone(episode(), e.target.checked));
  $('ep-done-filter').addEventListener('change', (e) => { epDoneFilter = e.target.value; renderEpisodeList(); });
  $('ep-done-all').addEventListener('click', () => setAllDone(true).catch(fail));
  $('ep-done-none').addEventListener('click', () => setAllDone(false).catch(fail));
  // 目次の検索：入力が止まったら探す。Esc で消す
  let searchTimer = null;
  $('ep-search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => setEpisodeSearch(e.target.value.trim()), 250);
  });
  $('ep-search').addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && e.target.value) { e.stopPropagation(); e.target.value = ''; setEpisodeSearch(''); }
    if (e.key === 'Enter') { clearTimeout(searchTimer); setEpisodeSearch(e.target.value.trim()); }
  });
  // 検索欄は role="search" のフォームに入れている（iPhone のキーボードに「検索」と出し、連絡先の自動入力と間違えられないように）。
  // 送信（キーボードの「検索」）ではページを移動せず、キーボードを閉じるだけ
  document.addEventListener('submit', (e) => {
    if (!e.target.matches?.('form.search-form')) return;
    e.preventDefault();
    e.target.querySelector('input')?.blur();
  });
  $('ep-grouping').addEventListener('change', (e) => setEpisodeSort({ grouped: e.target.value === 'chapters' }));
  for (const [kind, c] of Object.entries(WORK_CODES)) {
    $(c.input).addEventListener('input', (e) => setWorkCode(kind, e.target.value));
    if (kind === 'ncode' || kind === 'alpha' || kind === 'kakuyomu') $(c.input).addEventListener('change', () => warnSameWorkCode(kind).catch(fail));
  }
  // 使う投稿サイト・短編・カクヨムの作品情報（v4）
  document.querySelectorAll('[data-use-site]').forEach((c) => c.addEventListener('change', () => setSiteUsed(c.dataset.useSite, c.checked).catch(fail)));
  $('short-story').addEventListener('change', (e) => setShortStory(e.target.checked).catch(fail));
  $('kakuyomu-catchphrase').addEventListener('input', (e) => { project.kakuyomu = { ...project.kakuyomu, catchphrase: e.target.value }; changed(); });
  // カクヨムのタグは入力欄を出さない（管理しない。0.97）。前に入れたタグはデータに残す
  // 表示・ボタンの設定はチェックした時点で反映・保存する
  document.querySelectorAll('[data-ui]').forEach((c) => c.addEventListener('change', () => setUiPref(c.dataset.ui, c.checked)));
  document.querySelectorAll('[data-uiv]').forEach((s) => s.addEventListener('change', () => setUiPref(s.dataset.uiv, s.value)));
  document.querySelectorAll('[name="ui-buttons"]').forEach((r) => r.addEventListener('change', () => { if (r.checked) setUiPref('buttons', r.value); }));
  watchIconButtons();
  document.querySelectorAll('[name="ui-active"]').forEach((r) => r.addEventListener('change', () => { if (r.checked) setUiActive(r.value); }));
  // 全て選択（押してもフォーカスを奪わないよう、押した時点では何もしない）
  document.querySelectorAll('[data-selall]').forEach((b) => {
    b.addEventListener('pointerdown', (e) => e.preventDefault());
    b.addEventListener('click', () => selectAllIn(b.dataset.selall));
  });
  // 貼り付け（押してもカーソル位置が変わらないよう、押した時点ではフォーカスを動かさない）
  document.querySelectorAll('[data-paste]').forEach((b) => {
    b.addEventListener('pointerdown', (e) => e.preventDefault());
    b.addEventListener('click', () => pasteInto(b.dataset.paste).catch(fail));
  });
  // 本文・プロット・フリーメモの折りたたみ
  document.querySelectorAll('[data-fold]').forEach((b) => b.addEventListener('click', () => setFolded(b.dataset.fold, !isFolded(b.dataset.fold))));
  applyFolds();
  $('iphone-max-mode').addEventListener('change', saveIphoneMaxSettings);
  $('iphone-max-px').addEventListener('change', saveIphoneMaxSettings);
  // 別のタブで同じ作品が保存されたら知らせる
  if (tabChannel) {
    tabChannel.onmessage = (e) => {
      const m = e.data;
      if (m?.type !== 'saved' || m.tab === TAB_ID || !project || m.id !== project.id) return;
      if (!otherTabEditing) toast('この作品は別のタブ（ウインドウ）でも編集されています。内容が食い違わないよう、どちらか一方を閉じてから再読み込みしてください', true);
      otherTabEditing = true;
      updateStatus();
    };
  }
  // スマートフォン・タブレットでキーボードが出ているとき、最大化した欄を見えている範囲に合わせる
  if (window.visualViewport) {
    const vv = window.visualViewport;
    vv.addEventListener('resize', () => { fitVisualViewport(); scheduleKeyboardCheck(); });
    vv.addEventListener('scroll', () => { fitVisualViewport(); scheduleKeyboardCheck(); });
  }
  window.addEventListener('resize', () => { fitVisualViewport(); scheduleFitFields(); });
  window.addEventListener('orientationchange', () => setTimeout(() => { fitVisualViewport(); scheduleKeyboardCheck(0); scheduleFitFields(); }, 300));
  document.addEventListener('focusin', (e) => {
    scheduleKeyboardCheck(350);
    if (!maximized || e.target !== maximized.input) return;
    [0, 100, 350, 700].forEach((ms) => setTimeout(fitVisualViewport, ms));
  });
  // 入力欄から離れたとき：別の入力欄へ移っただけならキーボードは出たままなので、落ち着いてから決める
  document.addEventListener('focusout', () => scheduleKeyboardCheck(350));
  // 画面（編集エリア）の大きさが変わったら、プロット・フリーメモの高さを合わせ直す
  if ('ResizeObserver' in window) new ResizeObserver(scheduleFitFields).observe($('view-episode'));
  fitVisualViewport();
  scheduleFitFields();
  // 最大化中の「戻る」（Android の戻る操作・ブラウザの戻る）は、最大化を解除するだけにする
  window.addEventListener('popstate', () => { if (maximized) restoreMaximized(true); });
  // 最大化ボタンを押しても、入力欄のカーソル位置が変わらないようにする
  document.querySelectorAll('[data-max]').forEach((b) => b.addEventListener('pointerdown', (e) => e.preventDefault()));
  renderSortControls();
  $('ep-version').addEventListener('change', (e) => {
    const id = e.target.value;
    if (id) switchEpisodeVersion(id).catch(fail);
  });
  document.querySelectorAll('[data-stab]').forEach((b) => b.addEventListener('click', () => selectSettingsTab(b.dataset.stab)));
  bindDialog('version-dialog');
  $('version-form').addEventListener('submit', (e) => {
    const v = currentVersion;
    const act = { restore: restoreVersion, copy: copyVersion, delete: deleteVersion }[e.submitter?.value];
    if (v && act) Promise.resolve().then(() => act(v)).catch(fail);
  });
  // 活動報告の見出し（X・なろう活動報告）：「リンク」に入れた URL を開く
  document.querySelectorAll('[data-report-link]').forEach((a) => a.addEventListener('click', (e) => {
    e.preventDefault();
    openReportLink(a.dataset.reportLink);
  }));
  renderReportLinks();
  $('link-up').addEventListener('click', () => moveSelectedLink(-1));
  $('link-down').addEventListener('click', () => moveSelectedLink(1));
  $('add-link').addEventListener('click', () => {
    const added = { name: '', url: '' };
    editingLinks.push(added);
    selectedLink = added;
    renderLinkEditor();
    $('link-list').lastElementChild.querySelector('input').focus();
  });
  $('restore-form').addEventListener('submit', (e) => {
    const mode = e.submitter?.value;
    if (mode === 'merge' || mode === 'replace') runRestore(mode).catch(fail);
  });
  bindSplitter();

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      quickSave().catch(fail);
    } else if (e.key === 'Escape') {
      // ダイアログが開いているときは、ダイアログを閉じるだけにする
      if (maximized && !document.querySelector('dialog[open]')) { e.preventDefault(); restoreMaximized(); return; }
      closeMenus();
      document.body.classList.remove('drawer-open');
    }
  });

  // 画面を閉じる・別のアプリに切り替えるとき：端末に保存し、自動バージョンと自動バックアップも残す
  const onLeave = () => {
    saveEnvironment().catch(() => {}); // 環境設定の控え（小説とは別）
    flush().then(() => {
      autoVersion(60_000).catch(() => {});
      sync.flushNow();
    }).catch(() => {});
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') onLeave();
    else syncResumeIfReady().catch(() => {}); // 戻ってきたとき、許可・ログインが戻っていれば確認する
  });
  window.addEventListener('pagehide', onLeave);
  setInterval(() => autoVersion().catch(() => {}), 60_000);

  // 設定 → 自動バックアップ
  $('sync-mode').addEventListener('change', async (e) => {
    const m = e.target.value;
    if (m === 'off' && sync.mode() !== 'off') {
      if (!(await ask('自動バックアップを止めますか？（これまでのバックアップファイルは消えません）', { ok: '止める' }))) { renderSyncState(); return; }
      await sync.stop();
      syncPending = null;
      toast('自動バックアップを止めました');
      return;
    }
    await sync.setMode(m);
    syncPending = null;
    if (sync.getState() === 'need-folder') toast('「フォルダを選ぶ」を押して、バックアップ先のフォルダを選んでください（新しく作ることもできます）');
    else if (m === 'cloud' && sync.getState() === 'need-login') toast(`「${syncProvider()?.label || 'クラウド'}にログイン」を押してください`);
    await runSyncCheck();
  });
  $('sync-choose').addEventListener('click', () => {
    // クラウド方式でログイン済み：バックアップ先のフォルダを選ぶ（選んだフォルダに直接保存。中にフォルダは作らない）
    if (sync.mode() === 'cloud' && sync.getState() !== 'need-login') {
      const p = syncProvider();
      driveBrowse({ p, mode: 'folder', title: `自動バックアップのフォルダを選ぶ（${p.label}）` }).then(async (folder) => {
        if (!folder) return;
        p.setBackupFolder(folder);
        await sync.setMode('cloud'); // 選び直したので、確認からやり直す
        renderSyncState();
        toast(`自動バックアップを「${folder.name}」に保存します（このフォルダに直接）`);
        await runSyncCheck();
      }).catch(fail);
      return;
    }
    const run = sync.mode() === 'folder' ? sync.chooseFolder() : sync.resume();
    run.then(async (ok) => {
      if (!ok) return;
      toast(`「${sync.folderName()}」への自動バックアップを始めました`);
      await runSyncCheck();
    }).catch(fail);
  });
  $('sync-manage').addEventListener('click', () => openBackupManager().catch(fail));
  $('sync-presync').addEventListener('click', () => exportPreSync().catch(fail));
}

// 旧形式（1作品＝1原稿）のデータを作品＋エピソード形式へ移す
async function migrate() {
  const old = await db.oldWorks();
  if (old.length) {
    for (const w of old) await db.put({ ...fromSingle(w), id: w.id, links: w.links || {} });
    await db.clearOldWorks();
  }
  // データ形式 v3（サイト別原稿・章の所属）へ移す前の作品を、そのままの形で一度だけ退避しておく
  // （移行は読み込むたびにメモリ上で行い、編集して保存したときに初めて新形式で書き込まれる）
  const projects = await db.all();
  const needsV3 = projects.filter((p) => (p.episodes || []).some((e) => !e.drafts));
  if (needsV3.length && !(await meta.get('preV3Backup'))) {
    await meta.set('preV3Backup', { createdAt: new Date().toISOString(), projects: structuredClone(needsV3) });
  }
}


// 思わぬエラーは画面に出す（ボタンが「無反応」に見えないように）
window.addEventListener('error', (e) => toast('エラー：' + (e.message || '不明なエラー'), true));
window.addEventListener('unhandledrejection', (e) => toast('エラー：' + (e.reason?.message || String(e.reason)), true));

// 7.7.4 でクラウドの権限を変えたことの案内（前の版の鍵が残っていたときに一度だけ出す）
const SCOPE_NOTICE = {
  onedrive: 'この版から、OneDrive の権限を「あや綴り用のフォルダだけ」（Files.ReadWrite.AppFolder）にしました。\n\n'
    + '・OneDrive にログインし直してください（「設定」→「クラウド」、または上に出るボタン）。\n'
    + '・使えるのは、OneDrive の「アプリ」（Apps）の中にできる、あや綴りのフォルダの中だけです。フォルダの名前は、Microsoft Entra で登録したアプリの名前になります。\n'
    + '・今までのバックアップのフォルダがその外にあるときは、OneDrive（ブラウザやパソコン）で、フォルダごとその中へ移してください。移せば、選び直さなくてもそのまま使えます。\n'
    + '・フォルダを選ぶ画面の「一番上」は、そのアプリのフォルダになります。',
  gdrive: 'この版から、Google ドライブの権限を「あや綴りで作ったファイル・フォルダだけ」（drive.file）にしました。\n\n'
    + '・Google ドライブにログインし直してください（「設定」→「クラウド」、または上に出るボタン）。\n'
    + '・あや綴りで作ったフォルダ・保存したファイル・自動バックアップは、今までどおり使えます。\n'
    + '・ブラウザの Google ドライブなどで自分で作ったフォルダや、自分で置いたファイルは見えなくなります。そのフォルダを保存先にしていたときは、あや綴りの「＋ 新しいフォルダ」で作り直して選んでください。',
};

async function init() {
  // ブラウザーが設定（localStorage）だけを消していたら、自動保存していた環境を戻す（小説のデータとは別に控えている）
  const restoredEnvAt = await restoreEnvironmentIfLost().catch(() => null);
  if (restoredEnvAt !== null) prefs.set('restoredMessage', `この端末に自動保存していた環境設定を戻しました${restoredEnvAt ? `（${fmtTime(restoredEnvAt)} の状態）` : ''}`);
  $('app-version').textContent = `エディターの版：${APP_VERSION}`;
  applyProjectNavOrder();
  applyPrefs();
  bindEvents();
  selectTab('body');
  renderTemplateSelects();
  activeProvider()?.preload();
  await migrate();
  // 設定を書き換えたら、ほかの端末にも届ける（最新の記録に入れる。0.97）
  watchSettings(() => sync.markLiveDirty());

  let p = null;
  const id = prefs.get('currentId');
  if (id) p = await db.get(id);
  if (!p) p = (await allProjects())[0];
  if (!p) { p = newProject(); await db.put(p); }
  showProject(p);

  requestPersistence();

  // 自動バックアップ（同期）：準備して、他の端末の更新を確認する
  const drive = syncProvider();
  // ログインでページを離れる前に、書きかけを保存
  for (const cp of providers) cp.onBeforeRedirect = () => flush();
  // ログイン画面から戻ってきたとき：ログインの鍵を受け取り終わるのを待つ（OneDrive）
  await Promise.all(providers.map((cp) => cp.ready?.().catch(() => {})));
  sync.onChange(renderSyncState);
  // 自動バックアップしようとしたら他の端末のほうが新しかった：画面が見えていれば、その場で確認する
  sync.onNewer(() => {
    if (sync.isPaused()) { syncCheckDeferred = true; return; }
    if (document.visibilityState === 'visible') runSyncCheck().catch(fail);
  });
  // 設定・バックアップの画面を開いている間は、自動バックアップと他の端末の更新の確認を一時停止する
  // （iPhone で、バックアップパックを作っている途中などに裏で自動バックアップが動くと、メモリが足りなくなって落ちることがあった）。
  // 自分で押した保存・読み込みは止めない。閉じたら、見送った確認をする（自動バックアップは次の定期の確認で保存する）
  sync.setPauseCheck(() => AUTO_BACKUP_PAUSE_DIALOGS.some((id) => $(id)?.open));
  // 日時付きのバックアップの中身がもう届いているか（届いていれば「新しいバックアップがあります」を出さない。0.97）
  sync.setContentCheck(backupAlreadyHere);
  document.addEventListener('close', (e) => {
    if (!AUTO_BACKUP_PAUSE_DIALOGS.includes(e.target?.id) || sync.isPaused() || !syncCheckDeferred) return;
    syncCheckDeferred = false;
    syncResumeIfReady().catch(() => {});
  }, true);
  // 自動バックアップの結果は、画面の下に短く知らせる（作業は止めない）。手動の保存は、それぞれの画面で知らせる
  sync.onBackupResult((r) => {
    if (r.checking) { setBusyMessage('処理結果を確認しています…'); return; }
    if (!r.auto) return;
    const where = r.where === 'cloud' ? `クラウド（${sync.folderName()}）` : `この端末のフォルダ（${sync.folderName()}）`;
    if (r.ok) toast(`自動バックアップ完了：${r.label || 'バックアップ'}\n保存先：${where}`);
    else toast(`自動バックアップに失敗しました：${r.error || '原因不明'}\n保存先：${where}`, true);
  });
  await sync.init({
    provider: drive,
    makeAutoBackup: () => buildEpisodeBackup('auto-episode', null, { onlyChanged: true }),
    hasChanges: cloudHasChanges,
    makeLive: buildLiveBackup,
    pullLive: pullLiveRecords,
  }).catch((e) => console.warn('自動バックアップの準備に失敗', e));
  renderSyncState();
  let login = null;
  for (const cp of providers) {
    const r = cp.takeRedirectResult?.();
    if (r && !login) login = { ...r, label: cp.label };
  }
  const restored = prefs.get('restoredMessage', null);
  const report = prefs.get('restoredReport', null);
  if (login) toast(login.ok ? `${login.label}にログインしました` : login.message, !login.ok);
  else if (restored) toast(restored);
  if (restored) prefs.set('restoredMessage', null);
  if (report) prefs.set('restoredReport', null);
  if (!login && !restored && !report) setTimeout(() => remindBackup().catch(() => {}), 1500);
  // 読み込み・復元の結果を知らせてから、他の端末の更新を確認する（画面が重ならないように）
  if (report) await inform(report, { ok: 'OK' });
  // 7.7.4：クラウドの権限を狭くした。前の版の鍵が残っていた（＝初めてこの版を開いた）ときだけ、一度知らせる
  const narrowed = activeProvider();
  if (narrowed?.scopeChanged) await inform(SCOPE_NOTICE[narrowed.id] || '', { ok: 'OK' });
  runSyncCheck().catch((e) => console.warn('他の端末の更新の確認に失敗', e));

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    // PWA版でも古いキャッシュを長く保持しないよう、起動のたびにサーバー上の版を確認する。
    // 新しい Service Worker が有効になったら一度だけ画面を読み直し、HTML と JS の版を揃える。
    let reloadingForUpdate = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloadingForUpdate) return;
      reloadingForUpdate = true;
      location.reload();
    });
    navigator.serviceWorker.register(`sw.js?v=${encodeURIComponent(APP_VERSION)}`, { updateViaCache: 'none' })
      .then((registration) => registration.update())
      .catch((e) => console.warn('Service Worker 登録失敗', e));
  }
}

init().catch(fail);
