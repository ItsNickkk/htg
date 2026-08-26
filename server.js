'use strict';

const path = require('path');
const express = require('express');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

/* ------------------------------------------------------------------ *
 * In-memory store
 *
 * Reset on every process start. `revisions` keeps a snapshot of each
 * version so that a conflict can be reported as a real three-way diff
 * (base / yours / theirs) rather than just "these two strings differ".
 * ------------------------------------------------------------------ */

/** @type {Map<string, object>} */
let tasks = new Map();

const WRITABLE_FIELDS = ['title', 'description', 'priority'];
const PRIORITIES = ['low', 'medium', 'high'];

function snapshot(task) {
  return {
    title: task.title,
    description: task.description,
    priority: task.priority,
    deletedAt: task.deletedAt,
  };
}

function createTask(id, title, description, priority) {
  const now = new Date().toISOString();
  const task = {
    id,
    title,
    description,
    priority,
    version: 1,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    updatedBy: 'seed',
    revisions: new Map(),
  };
  task.revisions.set(1, snapshot(task));
  return task;
}

function seed() {
  tasks = new Map();
  for (const t of [
    ['t1', 'Replace pump seal', 'Warehouse 3, bay 12. Bring the 40mm kit.', 'high'],
    ['t2', 'Quarterly inventory count', 'Aisles A through D. Photograph any discrepancies.', 'medium'],
    ['t3', 'Client site walkthrough', 'Meet the site foreman at the north gate at 09:00.', 'low'],
  ]) {
    tasks.set(t[0], createTask(t[0], t[1], t[2], t[3]));
  }
}
seed();

/** Strip internals before sending a task over the wire. */
function toWire(task) {
  const { revisions, ...wire } = task;
  return wire;
}

/* ------------------------------------------------------------------ *
 * The single write path.
 *
 * Every mutation in this API — edit and delete alike — goes through
 * here, so there is exactly one place where the version is checked.
 * "Keep mine" on the client is just a resubmit with baseVersion set to
 * the server's current version, i.e. a rebase.
 * ------------------------------------------------------------------ */

/**
 * @returns {{ok: true, task: object} | {ok: false, status: number, body: object}}
 */
function applyWrite(task, changes, baseVersion, updatedBy) {
  if (!Number.isInteger(baseVersion)) {
    return {
      ok: false,
      status: 400,
      body: {
        error: 'MISSING_BASE_VERSION',
        message:
          'baseVersion is required and must be an integer. It is the version this edit was based on.',
      },
    };
  }

  if (baseVersion !== task.version) {
    return { ok: false, status: 409, body: conflictBody(task, changes, baseVersion, updatedBy) };
  }

  // Editing a task that was soft-deleted at the *current* version is still a
  // conflict: the client is working from a world where the task exists.
  if (task.deletedAt && changes.deletedAt === undefined) {
    return {
      ok: false,
      status: 409,
      body: {
        ...conflictBody(task, changes, baseVersion, updatedBy),
        error: 'DELETED_CONFLICT',
        message: 'This task was deleted on the server. Restore it or discard your changes.',
      },
    };
  }

  Object.assign(task, changes);
  task.version += 1;
  task.updatedAt = new Date().toISOString();
  task.updatedBy = updatedBy || 'unknown';
  task.revisions.set(task.version, snapshot(task));

  return { ok: true, task };
}

function conflictBody(task, changes, baseVersion, updatedBy) {
  const base = task.revisions.get(baseVersion) || null;
  const theirs = toWire(task);

  const yours = {};
  for (const f of WRITABLE_FIELDS) {
    yours[f] = changes[f] !== undefined ? changes[f] : base ? base[f] : theirs[f];
  }
  yours.updatedBy = updatedBy || 'unknown';
  yours.baseVersion = baseVersion;

  // A field truly conflicts only when *both* sides moved it away from the
  // base, to different values. Anything else can be merged without asking.
  const conflictingFields = [];
  const suggestedMerge = {};
  for (const f of WRITABLE_FIELDS) {
    const mine = yours[f];
    const other = theirs[f];
    const original = base ? base[f] : undefined;

    if (mine === other) {
      suggestedMerge[f] = mine;
    } else if (base && mine === original) {
      suggestedMerge[f] = other; // only they changed it
    } else if (base && other === original) {
      suggestedMerge[f] = mine; // only I changed it
    } else {
      conflictingFields.push(f); // both changed it, or base unknown
      suggestedMerge[f] = mine; // default to mine; the UI must let you pick
    }
  }

  return {
    error: 'VERSION_CONFLICT',
    message: `This task changed on the server (you edited v${baseVersion}, server is now v${task.version}). Nothing was overwritten.`,
    base: base
      ? { version: baseVersion, title: base.title, description: base.description, priority: base.priority }
      : null,
    yours,
    theirs,
    conflictingFields,
    suggestedMerge,
  };
}

/* ------------------------------------------------------------------ *
 * Routes
 * ------------------------------------------------------------------ */

app.get('/api/tasks', (req, res) => {
  const includeDeleted = req.query.includeDeleted === '1';
  const list = [...tasks.values()]
    .filter((t) => includeDeleted || !t.deletedAt)
    .map(toWire);
  res.json(list);
});

app.get('/api/tasks/:id', (req, res) => {
  const task = tasks.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'NOT_FOUND' });
  res.json(toWire(task));
});

app.put('/api/tasks/:id', (req, res) => {
  const task = tasks.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'NOT_FOUND' });

  const { title, description, priority, baseVersion, updatedBy } = req.body || {};
  if (typeof title !== 'string' || typeof description !== 'string') {
    return res
      .status(400)
      .json({ error: 'INVALID_BODY', message: 'title and description must be strings.' });
  }
  if (!PRIORITIES.includes(priority)) {
    return res.status(400).json({
      error: 'INVALID_BODY',
      message: `priority must be one of: ${PRIORITIES.join(', ')}.`,
    });
  }

  const result = applyWrite(task, { title, description, priority }, baseVersion, updatedBy);
  if (!result.ok) return res.status(result.status).json(result.body);
  res.json(toWire(result.task));
});

// Soft delete — versioned exactly like an edit, so a delete can also lose a
// race and be reported as a conflict instead of silently winning.
app.delete('/api/tasks/:id', (req, res) => {
  const task = tasks.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'NOT_FOUND' });

  const baseVersion = Number(req.query.baseVersion);
  const result = applyWrite(
    task,
    { deletedAt: new Date().toISOString() },
    Number.isInteger(baseVersion) ? baseVersion : undefined,
    req.query.updatedBy
  );
  if (!result.ok) return res.status(result.status).json(result.body);
  res.json(toWire(result.task));
});

app.post('/api/reset', (req, res) => {
  seed();
  res.json({ ok: true, tasks: [...tasks.values()].map(toWire) });
});

/* ------------------------------------------------------------------ */

if (require.main === module) {
  const port = process.env.PORT || 3000;
  app.listen(port, () => {
    console.log(`TaskFlow PoC running at http://localhost:${port}`);
  });
}

module.exports = { app, seed };
