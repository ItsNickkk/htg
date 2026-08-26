'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { app, seed } = require('../server');

let server;
let base;

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

beforeEach(() => seed());

const get = (id) => fetch(`${base}/api/tasks/${id}`).then((r) => r.json());

async function put(id, body) {
  const res = await fetch(`${base}/api/tasks/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('a write based on the current version succeeds and bumps the version', async () => {
  const before = await get('t1');
  const { status, body } = await put('t1', {
    title: 'Replace pump seal (urgent)',
    description: before.description,
    priority: before.priority,
    baseVersion: before.version,
    updatedBy: 'rep-a',
  });

  assert.equal(status, 200);
  assert.equal(body.version, before.version + 1);
  assert.equal(body.title, 'Replace pump seal (urgent)');
  assert.equal(body.updatedBy, 'rep-a');
  assert.notEqual(body.updatedAt, before.updatedAt);
});

test('a write based on a stale version is rejected with 409 and does NOT overwrite', async () => {
  const original = await get('t1');

  // Rep A syncs first, from v1.
  const a = await put('t1', {
    title: 'A: pump seal replaced',
    description: original.description,
    priority: original.priority,
    baseVersion: original.version,
    updatedBy: 'rep-a',
  });
  assert.equal(a.status, 200);

  // Rep B was offline and is still working from v1.
  const b = await put('t1', {
    title: 'B: pump seal needs a new gasket',
    description: original.description,
    priority: original.priority,
    baseVersion: original.version,
    updatedBy: 'rep-b',
  });

  assert.equal(b.status, 409);
  assert.equal(b.body.error, 'VERSION_CONFLICT');
  assert.equal(b.body.yours.title, 'B: pump seal needs a new gasket');
  assert.equal(b.body.theirs.title, 'A: pump seal replaced');
  assert.equal(b.body.theirs.version, a.body.version);
  assert.equal(b.body.base.title, original.title);
  assert.deepEqual(b.body.conflictingFields, ['title']);

  // The actual regression guard: A's data survived untouched.
  const stored = await get('t1');
  assert.equal(stored.title, 'A: pump seal replaced');
  assert.equal(stored.version, a.body.version);
});

test('"keep mine" resolves the conflict by rebasing onto the server version', async () => {
  const original = await get('t1');

  await put('t1', {
    title: 'A: pump seal replaced',
    description: original.description,
    priority: original.priority,
    baseVersion: original.version,
    updatedBy: 'rep-a',
  });
  const conflict = await put('t1', {
    title: 'B: pump seal needs a new gasket',
    description: original.description,
    priority: original.priority,
    baseVersion: original.version,
    updatedBy: 'rep-b',
  });
  assert.equal(conflict.status, 409);

  const retry = await put('t1', {
    title: conflict.body.yours.title,
    description: conflict.body.yours.description,
    priority: conflict.body.yours.priority,
    baseVersion: conflict.body.theirs.version,
    updatedBy: 'rep-b',
  });

  assert.equal(retry.status, 200);
  assert.equal(retry.body.title, 'B: pump seal needs a new gasket');
  assert.equal(retry.body.version, conflict.body.theirs.version + 1);
});

test('a field only one side changed is not reported as conflicting', async () => {
  const original = await get('t1');

  // A changes only the title.
  await put('t1', {
    title: 'A: new title',
    description: original.description,
    priority: original.priority,
    baseVersion: original.version,
    updatedBy: 'rep-a',
  });
  // B changes only the description, from the same base.
  const b = await put('t1', {
    title: original.title,
    description: 'B: new description',
    priority: original.priority,
    baseVersion: original.version,
    updatedBy: 'rep-b',
  });

  assert.equal(b.status, 409); // still a conflict — B must not clobber A's title
  assert.deepEqual(b.body.conflictingFields, []); // ...but nothing actually collides
  assert.equal(b.body.suggestedMerge.title, 'A: new title');
  assert.equal(b.body.suggestedMerge.description, 'B: new description');
});

test('two clients changing priority to different values from the same base is a real conflict', async () => {
  const original = await get('t1');

  // A drops priority to medium (t1 seeds as 'high').
  const a = await put('t1', {
    title: original.title,
    description: original.description,
    priority: 'medium',
    baseVersion: original.version,
    updatedBy: 'rep-a',
  });
  assert.equal(a.status, 200);

  // B, still on the old base, drops priority to low.
  const b = await put('t1', {
    title: original.title,
    description: original.description,
    priority: 'low',
    baseVersion: original.version,
    updatedBy: 'rep-b',
  });

  assert.equal(b.status, 409);
  assert.equal(b.body.error, 'VERSION_CONFLICT');
  assert.deepEqual(b.body.conflictingFields, ['priority']);
  assert.equal(b.body.yours.priority, 'low');
  assert.equal(b.body.theirs.priority, 'medium');
  assert.equal(b.body.base.priority, original.priority);

  // The actual regression guard: A's priority survived untouched.
  const stored = await get('t1');
  assert.equal(stored.priority, 'medium');
});

test('priority changed by only one side merges automatically alongside an unrelated title change', async () => {
  const original = await get('t1');

  // A changes only the title.
  await put('t1', {
    title: 'A: new title',
    description: original.description,
    priority: original.priority,
    baseVersion: original.version,
    updatedBy: 'rep-a',
  });
  // B changes only the priority, from the same base.
  const b = await put('t1', {
    title: original.title,
    description: original.description,
    priority: 'low',
    baseVersion: original.version,
    updatedBy: 'rep-b',
  });

  assert.equal(b.status, 409); // still a conflict overall — B must not clobber A's title
  assert.ok(!b.body.conflictingFields.includes('priority')); // but priority itself didn't collide
  assert.equal(b.body.suggestedMerge.title, 'A: new title');
  assert.equal(b.body.suggestedMerge.priority, 'low');
});

test('editing a task that was deleted while you were offline is a conflict, not a resurrection', async () => {
  const original = await get('t1');

  const del = await fetch(
    `${base}/api/tasks/t1?baseVersion=${original.version}&updatedBy=rep-a`,
    { method: 'DELETE' }
  );
  assert.equal(del.status, 200);
  const deleted = await del.json();
  assert.ok(deleted.deletedAt);

  // Rep B, offline through the delete, pushes an edit based on the current version.
  const b = await put('t1', {
    title: 'B: still working on this',
    description: original.description,
    priority: original.priority,
    baseVersion: deleted.version,
    updatedBy: 'rep-b',
  });

  assert.equal(b.status, 409);
  assert.equal(b.body.error, 'DELETED_CONFLICT');
  assert.ok(b.body.theirs.deletedAt);

  const stored = await get('t1');
  assert.ok(stored.deletedAt, 'the task must stay deleted');
  assert.notEqual(stored.title, 'B: still working on this');
});
