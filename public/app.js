'use strict';


const FIELDS = ['title', 'description', 'priority'];
const PRIORITIES = ['low', 'medium', 'high'];

const api = {
  async list() {
    const res = await fetch('/api/tasks');
    return res.json();
  },
  async get(id) {
    const res = await fetch(`/api/tasks/${id}`);
    if (!res.ok) throw new Error(`GET failed: ${res.status}`);
    return res.json();
  },
  /** Resolves to { status, body } — a 409 is an expected outcome, not an error. */
  async put(id, payload) {
    const res = await fetch(`/api/tasks/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return { status: res.status, body: await res.json() };
  },
  async reset() {
    await fetch('/api/reset', { method: 'POST' });
  },
};

const fmtTime = (iso) => (iso ? new Date(iso).toLocaleTimeString() : '—');

/* ------------------------------------------------------------------ *
 * Server state pane (row 1)
 * ------------------------------------------------------------------ */

const serverRows = document.getElementById('server-rows');
let lastVersions = new Map();
let knownTaskIds = '';

async function refreshServer() {
  let list;
  try {
    list = await api.list();
  } catch {
    return; // transient; the next tick will retry
  }

  serverRows.innerHTML = '';
  for (const t of list) {
    const tr = document.createElement('tr');
    if (t.deletedAt) tr.classList.add('deleted');
    if (lastVersions.has(t.id) && lastVersions.get(t.id) !== t.version) {
      tr.classList.add('bumped');
      setTimeout(() => tr.classList.remove('bumped'), 1200);
    }
    lastVersions.set(t.id, t.version);

    tr.innerHTML = `
      <td>${esc(t.id)}</td>
      <td>${esc(t.title)}</td>
      <td class="desc">${esc(t.description)}</td>
      <td>${esc(t.priority)}</td>
      <td class="version">v${t.version}</td>
      <td>${esc(t.updatedBy)}</td>
      <td>${fmtTime(t.updatedAt)}</td>`;
    serverRows.appendChild(tr);
  }

  // Only rebuild the pickers when the set of tasks actually changes, so a
  // poll never yanks a selection out from under someone mid-edit.
  const ids = list.map((t) => t.id).join(',');
  if (ids !== knownTaskIds) {
    knownTaskIds = ids;
    for (const pane of panes) pane.setTaskOptions(list);
  }
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])
  );
}

/* ------------------------------------------------------------------ *
 * Client pane
 * ------------------------------------------------------------------ */

function ClientPane(slot) {
  const clientId = slot.dataset.clientId;
  const node = document.getElementById('client-template').content.firstElementChild.cloneNode(true);
  slot.appendChild(node);

  const $ = (sel) => node.querySelector(sel);
  const els = {
    panel: node,
    label: $('.client-label'),
    offline: $('.offline'),
    select: $('.task-select'),
    pull: $('.pull'),
    editor: $('.editor'),
    title: $('.title'),
    description: $('.description'),
    priority: $('.priority'),
    localMeta: $('.local-meta'),
    sync: $('.sync'),
    status: $('.status'),
    conflict: $('.conflict'),
    conflictMsg: $('.conflict-msg'),
    diffRows: $('.diff-rows'),
    keepMine: $('.keep-mine'),
    keepTheirs: $('.keep-theirs'),
    toggleMerge: $('.toggle-merge'),
    merge: $('.merge'),
    mergeFields: $('.merge-fields'),
    submitMerge: $('.submit-merge'),
  };

  els.label.textContent = slot.dataset.clientLabel;

  // --- private state; nothing outside this closure touches it ---
  const state = {
    taskId: null,
    base: null,      // { title, description, version } as pulled
    draft: null,     // { title, description } local edits
    offline: false,
    pending: false,  // an unsynced local change is queued
    conflict: null,  // the 409 body, when there is one
  };

  function dirty() {
    if (!state.base || !state.draft) return false;
    return FIELDS.some((f) => state.draft[f] !== state.base[f]);
  }

  function setStatus(text, kind) {
    els.status.textContent = text;
    els.status.className = `status ${kind}`;
    els.status.hidden = !text;
  }

  function render() {
    els.panel.classList.toggle('is-offline', state.offline);
    els.editor.hidden = !state.base;
    els.pull.disabled = state.offline;

    if (state.base) {
      els.title.value = state.draft.title;
      els.description.value = state.draft.description;
      els.priority.value = state.draft.priority;

      const bits = [`base v${state.base.version}`];
      if (state.pending) bits.push('1 change queued');
      else if (dirty()) bits.push('unsaved edits');
      els.localMeta.textContent = bits.join(' · ');
      els.sync.disabled = !dirty() && !state.pending;
    }

    els.conflict.hidden = !state.conflict;
    if (state.conflict) renderConflict();
  }

  /* --- actions --- */

  async function pull() {
    if (state.offline) return;
    const id = els.select.value;
    if (!id) return;
    try {
      const task = await api.get(id);
      state.taskId = id;
      state.base = {
        title: task.title,
        description: task.description,
        priority: task.priority,
        version: task.version,
      };
      state.draft = { title: task.title, description: task.description, priority: task.priority };
      state.pending = false;
      state.conflict = null;
      setStatus(`Pulled ${id} at v${task.version}.`, 'ok');
    } catch (err) {
      setStatus(String(err.message), 'error');
    }
    render();
  }

  /** The one place a write leaves this client. */
  async function push(values, baseVersion) {
    const { status, body } = await api.put(state.taskId, {
      ...values,
      baseVersion,
      updatedBy: clientId,
    });

    if (status === 200) {
      state.base = {
        title: body.title,
        description: body.description,
        priority: body.priority,
        version: body.version,
      };
      state.draft = { title: body.title, description: body.description, priority: body.priority };
      state.pending = false;
      state.conflict = null;
      setStatus(`✓ Synced — server is now v${body.version}.`, 'ok');
    } else if (status === 409) {
      state.conflict = body;
      state.pending = true; // still unsynced; the user has to decide
      setStatus(`⚠ ${status} ${body.error} — your change was NOT written.`, 'error');
    } else {
      setStatus(`Unexpected ${status}: ${body.message || body.error || 'error'}`, 'error');
    }
    render();
    refreshServer();
  }

  async function sync() {
    if (!state.base) return;
    if (state.offline) {
      state.pending = true;
      setStatus('Offline — change queued locally. It will sync when you reconnect.', 'pending');
      render();
      return;
    }
    await push(
      { title: state.draft.title, description: state.draft.description, priority: state.draft.priority },
      state.base.version
    );
  }

  async function keepMine() {
    await push(
      {
        title: state.conflict.yours.title,
        description: state.conflict.yours.description,
        priority: state.conflict.yours.priority,
      },
      state.conflict.theirs.version
    );
  }

  function keepTheirs() {
    const theirs = state.conflict.theirs;
    state.base = {
      title: theirs.title,
      description: theirs.description,
      priority: theirs.priority,
      version: theirs.version,
    };
    state.draft = { title: theirs.title, description: theirs.description, priority: theirs.priority };
    state.pending = false;
    state.conflict = null;
    setStatus(`Discarded local changes — now on the server's v${theirs.version}.`, 'ok');
    render();
  }

  async function submitMerge() {
    const values = {};
    for (const f of FIELDS) values[f] = els.mergeFields.querySelector(`[data-value="${f}"]`).value;
    await push(values, state.conflict.theirs.version);
  }

  /* --- conflict rendering --- */

  function renderConflict() {
    const c = state.conflict;
    els.conflictMsg.textContent = c.message;

    els.diffRows.innerHTML = '';
    for (const f of FIELDS) {
      const tr = document.createElement('tr');
      if (c.conflictingFields.includes(f)) tr.classList.add('conflicting');
      const baseVal = c.base ? c.base[f] : null;
      tr.innerHTML = `
        <td class="field">${f}</td>
        <td>${baseVal === null ? '<span class="empty">unknown</span>' : esc(baseVal)}</td>
        <td>${esc(c.yours[f])}</td>
        <td>${esc(c.theirs[f])}</td>`;
      els.diffRows.appendChild(tr);
    }

    // Bonus merge UI, pre-filled with the server's three-way suggestion:
    // fields only one side touched are already resolved.
    els.mergeFields.innerHTML = '';
    for (const f of FIELDS) {
      const wrap = document.createElement('div');
      wrap.className = 'merge-field';
      wrap.innerHTML = `
        <div class="field-name">${f}${c.conflictingFields.includes(f) ? ' ⚠ both sides changed this' : ''}</div>
        <div class="choices">
          <label><input type="radio" name="${clientId}-${f}" value="mine"> mine</label>
          <label><input type="radio" name="${clientId}-${f}" value="theirs"> theirs</label>
        </div>
        ${f === 'priority'
          ? `<select data-value="${f}">${PRIORITIES.map((p) => `<option value="${p}">${p}</option>`).join('')}</select>`
          : `<input type="text" data-value="${f}">`}`;
      els.mergeFields.appendChild(wrap);

      const input = wrap.querySelector(`[data-value="${f}"]`);
      input.value = c.suggestedMerge[f];
      for (const radio of wrap.querySelectorAll('input[type="radio"]')) {
        if (c.suggestedMerge[f] === c.yours[f] && radio.value === 'mine') radio.checked = true;
        if (c.suggestedMerge[f] === c.theirs[f] && radio.value === 'theirs') radio.checked = true;
        radio.addEventListener('change', () => {
          input.value = radio.value === 'mine' ? c.yours[f] : c.theirs[f];
        });
      }
    }
  }

  /* --- wiring --- */

  els.pull.addEventListener('click', pull);
  els.sync.addEventListener('click', sync);
  els.keepMine.addEventListener('click', keepMine);
  els.keepTheirs.addEventListener('click', keepTheirs);
  els.submitMerge.addEventListener('click', submitMerge);
  els.toggleMerge.addEventListener('click', () => {
    els.merge.hidden = !els.merge.hidden;
  });

  for (const f of FIELDS) {
    els[f].addEventListener('input', () => {
      state.draft[f] = els[f].value;
      els.localMeta.textContent = `base v${state.base.version} · unsaved edits`;
      els.sync.disabled = false;
    });
  }

  els.offline.addEventListener('change', async () => {
    state.offline = els.offline.checked;
    if (state.offline) {
      setStatus('Offline. Edits stay on this device until you reconnect.', 'pending');
      render();
      return;
    }
    render();
    if (state.pending) {
      setStatus('Back online — flushing queued change…', 'pending');
      await sync(); // this is where the conflict surfaces, as it would in the field
    } else {
      setStatus('Back online.', 'ok');
    }
  });

  return {
    setTaskOptions(list) {
      const current = els.select.value;
      els.select.innerHTML = '';
      for (const t of list) {
        const opt = document.createElement('option');
        opt.value = t.id;
        opt.textContent = `${t.id} — ${t.title}`;
        els.select.appendChild(opt);
      }
      if (current) els.select.value = current;
    },
    reset() {
      state.taskId = null;
      state.base = null;
      state.draft = null;
      state.pending = false;
      state.conflict = null;
      els.offline.checked = false;
      state.offline = false;
      setStatus('', '');
      render();
    },
  };
}

/* ------------------------------------------------------------------ */

const panes = [...document.querySelectorAll('.client-slot')].map(ClientPane);

document.getElementById('reset').addEventListener('click', async () => {
  await api.reset();
  lastVersions = new Map();
  knownTaskIds = '';
  for (const pane of panes) pane.reset();
  refreshServer();
});

refreshServer();
setInterval(refreshServer, 2000);
