const assert = require('node:assert/strict');
const { beforeEach, test } = require('node:test');
const { ObjectId } = require('mongodb');
require('tsx/cjs');

// Mock collection: supports only the operators discoverLeadCandidates uses.
// It checks the update *shape* (atomic $addToSet, no $set of the ID array); it is
// NOT proof of real MongoDB concurrency behavior.
let docs;
let updates;
let failNextInsertWithDuplicate;
const clone = (value) => ({ ...structuredClone({ ...value, _id: undefined }), ...(value._id ? { _id: value._id } : {}) });

const collection = {
  async findOne(filter) {
    const found = docs.find((d) => Object.entries(filter).every(([k, v]) => d[k] === v));
    return found ? clone(found) : null;
  },
  async insertOne(doc) {
    if (failNextInsertWithDuplicate) {
      failNextInsertWithDuplicate = false;
      docs.push({ ...clone(doc), _id: new ObjectId(), sourceSeedAccountIds: ['raced-seed'] });
      throw Object.assign(new Error('E11000'), { code: 11000 });
    }
    const _id = new ObjectId();
    docs.push({ ...clone(doc), _id });
    return { insertedId: _id };
  },
  async updateOne(filter, update) {
    updates.push(structuredClone(update));
    const doc = docs.find((d) => d._id.equals(filter._id));
    Object.assign(doc, update.$set);
    for (const [field, spec] of Object.entries(update.$addToSet || {})) {
      if (doc[field] === undefined) doc[field] = [];
      for (const value of spec.$each) if (!doc[field].includes(value)) doc[field].push(value);
    }
    return { matchedCount: 1 };
  },
};
require.cache[require.resolve('../src/config/db.ts')] = {
  exports: { getDB: () => ({ collection: () => collection }) },
};
const { discoverLeadCandidates } = require('../src/modules/leadCandidate/leadCandidate.service.ts');

const seen = (ids, extra = {}) => ({ commenterUsername: 'Alice', sourceSeedAccountIds: ids, ...extra });

beforeEach(() => {
  docs = [];
  updates = [];
  failNextInsertWithDuplicate = false;
});

test('new candidate is inserted with its source IDs and no update is issued', async () => {
  const result = await discoverLeadCandidates([seen(['a', ' b ', 'a'])]);
  assert.equal(result.createdCount, 1);
  assert.deepEqual(docs[0].sourceSeedAccountIds, ['a', 'b']);
  assert.equal(updates.length, 0);
});

test('existing IDs are preserved and new IDs are unioned without duplicates', async () => {
  await discoverLeadCandidates([seen(['a'])]);
  await discoverLeadCandidates([seen(['b', 'a'])]);
  await discoverLeadCandidates([seen(['b'])]);
  assert.deepEqual(docs[0].sourceSeedAccountIds, ['a', 'b']);
  assert.equal(docs.length, 1);
});

test('updates use $addToSet and never $set the ID array', async () => {
  await discoverLeadCandidates([seen(['a'])]);
  await discoverLeadCandidates([seen(['b'])]);
  assert.equal(updates.length, 1);
  assert.equal(Object.hasOwn(updates[0].$set, 'sourceSeedAccountIds'), false);
  assert.deepEqual(updates[0].$addToSet, { sourceSeedAccountIds: { $each: ['b'] } });
});

test('legacy candidate without a source array is updated safely', async () => {
  docs.push({ _id: new ObjectId(), username: 'alice', enrichmentStatus: 'pending',
    qualificationStatus: 'pending', enrichmentAttemptCount: 0 });
  const result = await discoverLeadCandidates([seen(['a'])]);
  assert.equal(result.updatedCount, 1);
  assert.deepEqual(docs[0].sourceSeedAccountIds, ['a']);
  assert.equal(result.enrichmentNeededCount, 1);
});

test('empty source list on an existing candidate sends no $addToSet and keeps IDs', async () => {
  await discoverLeadCandidates([seen(['a'])]);
  await discoverLeadCandidates([seen([])]);
  assert.equal(Object.hasOwn(updates[0], '$addToSet'), false);
  assert.deepEqual(docs[0].sourceSeedAccountIds, ['a']);
});

test('statuses and enrichment fields are untouched by an attribution update', async () => {
  docs.push({ _id: new ObjectId(), username: 'alice', sourceSeedAccountIds: ['a'],
    enrichmentStatus: 'completed', qualificationStatus: 'qualified', enrichmentAttemptCount: 1 });
  const result = await discoverLeadCandidates([seen(['b'])]);
  assert.equal(docs[0].enrichmentStatus, 'completed');
  assert.equal(docs[0].qualificationStatus, 'qualified');
  assert.equal(docs[0].enrichmentAttemptCount, 1);
  assert.equal(result.enrichmentNeededCount, 0);
});

test('duplicate-key race on first insert falls back to the atomic update path', async () => {
  failNextInsertWithDuplicate = true;
  const result = await discoverLeadCandidates([seen(['a'])]);
  assert.equal(result.createdCount, 0);
  assert.equal(result.updatedCount, 1);
  assert.equal(docs.length, 1);
  assert.deepEqual(docs[0].sourceSeedAccountIds, ['raced-seed', 'a']);
});

test('overlapping batches keep every ID (mock only; not real-database proof)', async () => {
  await discoverLeadCandidates([seen(['seed0'])]);
  await Promise.all(['a', 'b', 'c', 'd'].map((id) => discoverLeadCandidates([seen([id])])));
  assert.deepEqual([...docs[0].sourceSeedAccountIds].sort(), ['a', 'b', 'c', 'd', 'seed0']);
});
