// 伏線の画面：エピソードの「伏線」タブ（登録と回収の記録）と、作品の「伏線一覧」
import {
  FS_STATUS, FS_STATUS_KEYS, PAYOFF_KIND, newForeshadow, newPayoff, applyAutoStatus,
  episodeNumbers, episodeRef, episodeLabel, foreshadowRows, byOrigin, matchesQuery, inRange, payoffCandidates,
} from './foreshadow.js';

const $ = (id) => document.getElementById(id);

// 小さな要素づくり（textContent だけを入れるので、利用者の文字は HTML として解釈されない）
function h(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(e.dataset, v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) e.append(c);
  return e;
}
const statusBadge = (s) => h('span', { class: `fs-badge fs-st-${s}`, text: FS_STATUS[s] || s });

/**
 * opts:
 *   getProject(), getEpisode(), changed(), ask(msg, opts), toast(msg), prefs,
 *   openEpisode(episodeId, sideTab)：そのエピソードを開き、指定のタブを出す
 */
export function initForeshadow(opts) {
  const { getProject, getEpisode, changed, ask, toast, prefs } = opts;
  let editingId = ''; // 「伏線」タブで編集中の伏線
  let draft = null; // 開いている回収の記録欄 { fsId, eventId, kind, body }
  let pastFor = ''; // 「これまでの伏線」を出しているエピソードの id（ほかの話を開くと、また隠れる）

  const list = () => {
    const p = getProject();
    if (!Array.isArray(p.foreshadows)) p.foreshadows = [];
    return p.foreshadows;
  };
  const touch = (fs) => { fs.updatedAt = new Date().toISOString(); };
  const currentRef = () => {
    const p = getProject();
    const ep = getEpisode();
    return { ep, ref: episodeRef(p, ep.id, null) };
  };
  const refText = (ref) => (ref.deleted ? episodeLabel(ref) : `${episodeLabel(ref)}「${ref.title}」`);

  // ---------- 「伏線」タブ（0.67 で「伏線」「回収」を1つにした） ----------
  //   ＋伏線を追加（押すと登録欄が開く）
  //   この話で張った伏線：編集・削除・この話での回収の記録
  //   これまでの伏線（回収候補）：前の話までに張ったもの。状態で絞り込み、この話での回収を記録
  const form = $('fs-form');
  const addBtn = $('fs-add');

  function showForm(open) {
    form.hidden = !open;
    addBtn.hidden = open;
  }

  function resetForm() {
    editingId = '';
    form.reset();
    $('fs-form-head').textContent = '伏線を登録';
    $('fs-form-submit').textContent = '登録';
    showForm(false);
  }

  function startEdit(fs) {
    editingId = fs.id;
    form.elements.title.value = fs.title;
    form.elements.body.value = fs.body;
    $('fs-form-head').textContent = `「${fs.title || '名前なし'}」を編集`;
    $('fs-form-submit').textContent = '更新';
    showForm(true);
    form.scrollIntoView({ block: 'nearest' });
    form.elements.title.focus({ preventScroll: true });
  }

  async function removeForeshadow(fs) {
    const n = fs.events.length;
    const msg = `伏線「${fs.title || '名前なし'}」を削除しますか？` + (n ? `\n回収の記録（${n}件）も一緒に消えます。` : '') + '\n元に戻せません。';
    if (!(await ask(msg, { danger: true, ok: '削除する' }))) return false;
    const all = list();
    const i = all.indexOf(fs);
    if (i < 0) return false;
    all.splice(i, 1);
    if (editingId === fs.id) resetForm();
    if (draft?.fsId === fs.id) draft = null;
    changed();
    toast(`伏線「${fs.title || '名前なし'}」を削除しました`);
    return true;
  }

  addBtn.addEventListener('click', () => {
    resetForm();
    showForm(true);
    form.elements.title.focus();
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const title = form.elements.title.value.trim();
    const body = form.elements.body.value.trim();
    if (!title) { form.elements.title.focus(); return; }
    const { ep, ref } = currentRef();
    if (editingId) {
      const fs = list().find((f) => f.id === editingId);
      if (fs) { fs.title = title; fs.body = body; touch(fs); toast(`伏線「${title}」を更新しました`); }
    } else {
      list().push(newForeshadow({ title, body, episodeId: ep.id, recordedNo: ref.no }));
      toast(`伏線「${title}」を${episodeLabel(ref)}に登録しました`);
    }
    changed();
    resetForm();
    renderEpisode();
  });
  $('fs-form-cancel').addEventListener('click', () => { resetForm(); renderEpisode(); });

  // 回収候補の絞り込み（端末ごとに覚える：prefs 'payoff.filter'。0.66 の「回収」タブと同じ設定）
  const PAYOFF_DEFAULT = ['open', 'partial'];
  const payoffStatuses = () => {
    const saved = prefs.get('payoff.filter', PAYOFF_DEFAULT);
    return Array.isArray(saved) ? saved.filter((s) => FS_STATUS_KEYS.includes(s)) : PAYOFF_DEFAULT;
  };
  // 条件は常に出しておき、「検索」で結果を並べる（0.72）。一度検索したあとは、条件を変えるとそのまま並べ直す
  const pastShown = () => pastFor === getEpisode()?.id;
  document.querySelectorAll('[data-payoff-status]').forEach((c) => {
    c.addEventListener('change', () => {
      prefs.set('payoff.filter', [...document.querySelectorAll('[data-payoff-status]:checked')].map((x) => x.dataset.payoffStatus));
      if (pastShown()) renderEpisode();
    });
  });
  $('payoff-search').addEventListener('input', () => { if (pastShown()) renderEpisode(); });
  $('payoff-filter').addEventListener('submit', (e) => {
    e.preventDefault();
    pastFor = getEpisode().id;
    renderEpisode();
  });

  function payoffForm(fs) {
    const kindName = `payoff-kind-${fs.id}`;
    const ta = h('textarea', { rows: '3', spellcheck: 'false', placeholder: 'どのように回収したか', 'aria-label': '回収内容' });
    ta.value = draft.body;
    ta.addEventListener('input', () => { draft.body = ta.value; });
    const radio = (kind) => {
      const r = h('input', { type: 'radio', name: kindName, value: kind });
      r.checked = draft.kind === kind;
      r.addEventListener('change', () => { draft.kind = kind; });
      return h('label', {}, r, ` ${PAYOFF_KIND[kind]}`);
    };
    const save = () => {
      const { ep, ref } = currentRef();
      const target = list().find((f) => f.id === draft.fsId);
      if (!target) { draft = null; renderEpisode(); return; }
      if (draft.eventId) {
        const ev = target.events.find((x) => x.id === draft.eventId);
        if (ev) { ev.kind = draft.kind; ev.body = draft.body.trim(); }
      } else {
        target.events.push(newPayoff({ kind: draft.kind, body: draft.body.trim(), episodeId: ep.id, recordedNo: ref.no }));
      }
      applyAutoStatus(target);
      touch(target);
      changed();
      toast(`「${target.title || '名前なし'}」の${PAYOFF_KIND[draft.kind]}を${episodeLabel(ref)}に記録しました`);
      draft = null;
      renderEpisode();
    };
    setTimeout(() => ta.focus(), 0);
    return h('div', { class: 'fs-payoff-form' },
      h('div', { class: 'fs-radios' }, radio('partial'), radio('resolved')),
      ta,
      h('div', { class: 'fs-form-foot' },
        h('button', { type: 'button', text: 'やめる', onclick: () => { draft = null; renderEpisode(); } }),
        h('button', { type: 'button', class: 'primary', text: draft.eventId ? '更新' : 'この話で記録', onclick: save })));
  }

  async function removeEvent(fs, ev) {
    if (!(await ask(`「${fs.title || '名前なし'}」の${PAYOFF_KIND[ev.kind]}の記録を削除しますか？`, { danger: true, ok: '削除する' }))) return;
    const i = fs.events.indexOf(ev);
    if (i < 0) return;
    fs.events.splice(i, 1);
    applyAutoStatus(fs);
    touch(fs);
    changed();
    renderEpisode();
  }

  // 伏線1件のカード。mine＝この話で張ったもの（伏線そのものの編集・削除を出す）
  function card({ fs, origin, payoffs }, ep, ref, mine) {
    const open = draft?.fsId === fs.id;
    return h('li', { class: 'fs-card' + (fs.id === editingId ? ' editing' : '') },
      h('div', { class: 'fs-card-head' },
        mine ? null : h('button', { type: 'button', class: 'fs-ep-link', text: episodeLabel(origin), title: origin.title || '', disabled: origin.deleted || undefined,
          onclick: () => opts.openEpisode(fs.episodeId, 'foreshadow') }),
        h('strong', { class: 'fs-name', text: fs.title || '（名前なし）' }),
        statusBadge(fs.status)),
      fs.body ? h('p', { class: 'fs-body', text: fs.body }) : null,
      payoffs.length ? h('ul', { class: 'fs-events' }, payoffs.map(({ ev, ref: r }) => {
        const here = ev.episodeId === ep.id;
        return h('li', { class: here ? 'here' : '' },
          h('span', { class: `fs-kind fs-kind-${ev.kind}`, text: `${episodeLabel(r)} ${PAYOFF_KIND[ev.kind]}` }),
          ev.body ? h('span', { class: 'fs-event-body', text: ev.body }) : null,
          here ? h('span', { class: 'fs-event-tools' },
            h('button', { type: 'button', class: 'tool', text: '編集', onclick: () => { draft = { fsId: fs.id, eventId: ev.id, kind: ev.kind, body: ev.body }; renderEpisode(); } }),
            h('button', { type: 'button', class: 'tool danger', text: '削除', onclick: () => removeEvent(fs, ev) })) : null);
      })) : null,
      open ? payoffForm(fs) : h('div', { class: 'fs-card-foot' },
        h('button', { type: 'button', class: 'tool', text: `この話（${episodeLabel(ref)}）で回収を記録`,
          onclick: () => { draft = { fsId: fs.id, eventId: '', kind: 'partial', body: '' }; renderEpisode(); } }),
        mine ? h('button', { type: 'button', class: 'tool', text: '編集', onclick: () => { startEdit(fs); renderEpisode(); } }) : null,
        mine ? h('button', { type: 'button', class: 'tool danger', text: '削除', onclick: () => removeForeshadow(fs).then((ok) => ok && renderEpisode()) }) : null));
  }

  function renderEpisode() {
    const project = getProject();
    if (!project) return;
    const { ep, ref } = currentRef();
    $('fs-epno').textContent = refText(ref);

    // この話で張った伏線（状態に関係なく全部）
    const rows = foreshadowRows(project);
    const mine = rows.filter((r) => r.fs.episodeId === ep.id);
    if (editingId && !mine.some((r) => r.fs.id === editingId)) resetForm();
    $('fs-here').replaceChildren(...(mine.length ? mine.map((r) => card(r, ep, ref, true))
      : [h('li', { class: 'fs-empty', text: 'この話で張った伏線はまだありません。「＋伏線を追加」から登録できます。' })]));

    // これまでの伏線（前の話までに張ったもの）。条件は常に出し、「検索」を押したときだけ並べる
    const statuses = payoffStatuses();
    document.querySelectorAll('[data-payoff-status]').forEach((c) => { c.checked = statuses.includes(c.dataset.payoffStatus); });
    const showPast = pastFor === ep.id;
    $('payoff-list').hidden = !showPast;
    $('payoff-count').textContent = '';
    if (!showPast) {
      $('payoff-list').replaceChildren();
      if (draft && !mine.some((r) => r.fs.id === draft.fsId)) draft = null;
      return;
    }
    const q = $('payoff-search').value;
    const past = payoffCandidates(project, ep.id, statuses).filter((r) => r.fs.episodeId !== ep.id && matchesQuery(r, q, 'all'));
    if (draft && !past.some((r) => r.fs.id === draft.fsId) && !mine.some((r) => r.fs.id === draft.fsId)) draft = null;
    const pastAll = rows.filter((r) => r.fs.episodeId !== ep.id && r.origin.no != null && r.origin.no < (ref.no ?? Infinity)).length;
    const anyPast = pastAll > 0;
    // 出している件数（伏線一覧と同じ書き方：条件で減っていれば、前の話までの全件も）（0.97）
    $('payoff-count').textContent = `${past.length}件` + (past.length !== pastAll ? `（全${pastAll}件）` : '');
    $('payoff-list').replaceChildren(...(past.length ? past.map((r) => card(r, ep, ref, false))
      : [h('li', { class: 'fs-empty', text: anyPast ? '前の話までに張った伏線で、条件に合うものはありません（上のチェックで「回収済み」なども出せます）。'
        : '前の話までに張った伏線はありません。' })]));
  }

  // ---------- 伏線一覧 ----------
  const STATUS_ORDER = { open: 0, partial: 1, resolved: 2, dropped: 3 };
  const listStatuses = () => [...document.querySelectorAll('[data-fsl-status]:checked')].map((c) => c.dataset.fslStatus);
  {
    const saved = prefs.get('fsl.filter', null);
    if (Array.isArray(saved)) document.querySelectorAll('[data-fsl-status]').forEach((c) => { c.checked = saved.includes(c.dataset.fslStatus); });
    const sort = prefs.get('fsl.sort', 'origin');
    if ([...$('fsl-sort').options].some((o) => o.value === sort)) $('fsl-sort').value = sort;
  }
  document.querySelectorAll('[data-fsl-status]').forEach((c) => c.addEventListener('change', () => { prefs.set('fsl.filter', listStatuses()); renderList(); }));
  $('fsl-sort').addEventListener('change', () => { prefs.set('fsl.sort', $('fsl-sort').value); renderList(); });
  for (const id of ['fsl-search', 'fsl-from', 'fsl-to']) $(id).addEventListener('input', () => renderList());
  $('fsl-field').addEventListener('change', () => renderList());

  const lastNo = (r) => (r.payoffs.length ? r.payoffs.at(-1).ref.no ?? 0 : -1);
  const SORTS = {
    origin: byOrigin,
    status: (a, b) => STATUS_ORDER[a.fs.status] - STATUS_ORDER[b.fs.status] || byOrigin(a, b),
    last: (a, b) => lastNo(b) - lastNo(a) || byOrigin(a, b),
    title: (a, b) => a.fs.title.localeCompare(b.fs.title, 'ja') || byOrigin(a, b),
  };

  function statusSelect(fs) {
    const s = h('select', { 'aria-label': `「${fs.title}」の状態` }, FS_STATUS_KEYS.map((k) => h('option', { value: k, text: FS_STATUS[k] })));
    s.value = fs.status;
    s.className = `fs-status-select fs-st-${fs.status}`;
    s.addEventListener('change', () => {
      fs.status = s.value;
      touch(fs);
      changed();
      renderList();
    });
    return s;
  }

  function renderList() {
    const project = getProject();
    if (!project) return;
    const num = (id) => { const v = parseInt($(id).value, 10); return v > 0 ? v : null; };
    const statuses = listStatuses();
    const all = foreshadowRows(project);
    const rows = all
      .filter((r) => statuses.includes(r.fs.status) && matchesQuery(r, $('fsl-search').value, $('fsl-field').value) && inRange(r, num('fsl-from'), num('fsl-to')))
      .sort(SORTS[$('fsl-sort').value] || byOrigin);
    $('fsl-count').textContent = `${rows.length}件` + (rows.length !== all.length ? `（全${all.length}件）` : '');
    const empty = $('fsl-empty');
    empty.hidden = rows.length > 0;
    empty.textContent = all.length ? '条件に合う伏線はありません。' : 'まだ伏線がありません。エピソードの「伏線」タブで登録します。';
    $('fsl-table').hidden = !rows.length;
    // past：回収の話数から移るときは、そこで回収した伏線が見えるよう「これまでの伏線」も出す
    const epLink = (ref, episodeId, tab, past = false) => h('button', { type: 'button', class: 'fs-ep-link', text: episodeLabel(ref), disabled: ref.deleted || undefined,
      onclick: () => { if (past) pastFor = episodeId; opts.openEpisode(episodeId, tab); } });
    $('fsl-body').replaceChildren(...rows.map(({ fs, origin, payoffs }) => h('tr', {},
      h('td', { 'data-label': '状態' }, statusSelect(fs)),
      h('td', { 'data-label': '発生', class: 'fs-origin' }, epLink(origin, fs.episodeId, 'foreshadow'), origin.title ? h('span', { class: 'fs-ep-title', text: origin.title }) : null),
      h('td', { 'data-label': '名前', class: 'fs-name' }, fs.title || '（名前なし）'),
      h('td', { 'data-label': '内容', class: 'fs-body' }, fs.body),
      h('td', { 'data-label': '回収・部分回収' }, payoffs.length ? h('ul', { class: 'fs-events' }, payoffs.map(({ ev, ref }) => h('li', {},
        epLink(ref, ev.episodeId, 'foreshadow', true),
        h('span', { class: `fs-kind fs-kind-${ev.kind}`, text: PAYOFF_KIND[ev.kind] }),
        ev.body ? h('span', { class: 'fs-event-body', text: ev.body }) : null))) : h('span', { class: 'fs-none', text: '—' })),
      h('td', { class: 'fs-actions' }, h('button', { type: 'button', class: 'tool', text: '編集', onclick: () => openEditDialog(fs) })),
    )));
  }

  // ---------- 編集ダイアログ（一覧から。削除した話の伏線もここで直せる） ----------
  const dlg = $('fs-edit-dialog');
  const dform = $('fs-edit-form');
  dform.elements.status.replaceChildren(...FS_STATUS_KEYS.map((k) => h('option', { value: k, text: FS_STATUS[k] })));
  let editing = null; // { fs, events（作業用の写し）, statusTouched }

  function renderDialogEvents() {
    const project = getProject();
    const nums = episodeNumbers(project);
    const box = $('fs-edit-events');
    if (!editing.events.length) { box.replaceChildren(h('p', { class: 'hint', text: '回収の記録はまだありません（エピソードの「伏線」タブで記録します）。' })); return; }
    box.replaceChildren(h('div', { class: 'fs-edit-events-head', text: '回収の記録' }), ...editing.events.map((ev) => {
      const ref = episodeRef(project, ev.episodeId, ev.recordedNo, nums);
      const kind = h('select', { 'aria-label': '種類' }, Object.entries(PAYOFF_KIND).map(([k, v]) => h('option', { value: k, text: v })));
      kind.value = ev.kind;
      kind.addEventListener('change', () => { ev.kind = kind.value; syncDialogStatus(); });
      const body = h('textarea', { rows: '2', spellcheck: 'false', 'aria-label': '回収内容' });
      body.value = ev.body;
      body.addEventListener('input', () => { ev.body = body.value; });
      return h('div', { class: 'fs-edit-event' },
        h('div', { class: 'fs-edit-event-head' },
          h('span', { class: 'fs-ep-label', text: refText(ref) }), kind,
          h('button', { type: 'button', class: 'tool danger', text: '削除', onclick: () => {
            editing.events = editing.events.filter((x) => x !== ev);
            syncDialogStatus();
            renderDialogEvents();
          } })),
        body);
    }));
  }

  // 状態を自分で選んでいなければ、回収の記録に合わせる
  function syncDialogStatus() {
    if (editing.statusTouched) return;
    const tmp = applyAutoStatus({ status: editing.fs.status, events: editing.events });
    dform.elements.status.value = tmp.status;
  }

  function openEditDialog(fs) {
    const project = getProject();
    editing = { fs, events: fs.events.map((e) => ({ ...e })), statusTouched: false };
    dform.elements.title.value = fs.title;
    dform.elements.body.value = fs.body;
    dform.elements.status.value = fs.status;
    $('fs-edit-origin').textContent = `発生：${refText(episodeRef(project, fs.episodeId, fs.recordedNo))}`;
    renderDialogEvents();
    dlg.showModal();
  }

  dform.elements.status.addEventListener('change', () => { if (editing) editing.statusTouched = true; });
  $('fs-edit-cancel').addEventListener('click', () => dlg.close());
  $('fs-edit-delete').addEventListener('click', async () => {
    if (!editing) return;
    dlg.close();
    if (await removeForeshadow(editing.fs)) { editing = null; renderList(); renderEpisode(); }
    else openEditDialog(editing.fs);
  });
  dform.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!editing) return;
    const title = dform.elements.title.value.trim();
    if (!title) { dform.elements.title.focus(); return; }
    const { fs } = editing;
    if (!list().includes(fs)) { dlg.close(); return; }
    fs.title = title;
    fs.body = dform.elements.body.value.trim();
    fs.events = editing.events.map((ev) => ({ ...ev, body: ev.body.trim() }));
    fs.status = dform.elements.status.value;
    touch(fs);
    changed();
    editing = null;
    dlg.close();
    toast(`伏線「${title}」を保存しました`);
    renderList();
    renderEpisode();
  });

  return {
    renderEpisode,
    renderList,
    // 作品を替えたときなど：編集中の状態を消す
    reset() { resetForm(); draft = null; pastFor = ''; },
  };
}
