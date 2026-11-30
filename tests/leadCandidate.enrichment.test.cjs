const assert = require('node:assert/strict');
const { beforeEach, test } = require('node:test');
const { ObjectId } = require('mongodb');
require('tsx/cjs');

// Exercise the real service/controller without loading database credentials or opening connections.
let stored;
let writes;
const missing = Symbol('missing');
const clone = (value) => structuredClone(value);
const candidateId = new ObjectId();

// Only the aggregation expressions used by this service are supported. All $set
// expressions read the same document snapshot, as they do in one MongoDB stage.
const evaluate = (expression, document) => {
  if (expression === '$$REMOVE') return missing;
  if (typeof expression === 'string' && expression.startsWith('$')) {
    return Object.hasOwn(document, expression.slice(1)) ? document[expression.slice(1)] : missing;
  }
  if (Array.isArray(expression)) return expression.map((item) => evaluate(item, document));
  if (!expression || typeof expression !== 'object' || expression instanceof Date) return expression;
  const [operator, args] = Object.entries(expression)[0] || [];
  switch (operator) {
    case '$cond': return evaluate(evaluate(args[0], document) ? args[1] : args[2], document);
    case '$and': return args.every((item) => evaluate(item, document));
    case '$eq': return evaluate(args[0], document) === evaluate(args[1], document);
    case '$lt': return evaluate(args[0], document) < evaluate(args[1], document);
    case '$ifNull': {
      const value = evaluate(args[0], document);
      return value === missing || value == null ? evaluate(args[1], document) : value;
    }
    case '$add': return args.reduce((sum, item) => sum + evaluate(item, document), 0);
    default:
      assert(!operator?.startsWith('$'), `Unsupported aggregation operator: ${operator}`);
      return Object.fromEntries(Object.entries(expression).map(([key, value]) => [key, evaluate(value, document)]));
  }
};

const collection = {
  async findOneAndUpdate(filter, pipeline, options) {
    writes++;
    assert.deepEqual(Object.keys(filter), ['_id']);
    assert.deepEqual(options, { returnDocument: 'after' });
    assert.equal(pipeline.length, 1);
    if (!stored || filter._id.toHexString() !== stored._id) return null;
    const before = clone(stored);
    for (const [field, expression] of Object.entries(pipeline[0].$set)) {
      const value = evaluate(expression, before);
      if (value === missing) delete stored[field];
      else stored[field] = clone(value);
    }
    return clone(stored);
  },
};
require.cache[require.resolve('../src/config/db.ts')] = {
  exports: { getDB: () => ({ collection: (name) => {
    assert.equal(name, 'leadCandidates');
    return collection;
  } }) },
};
const { saveLeadCandidateEnrichment: save } = require('../src/modules/leadCandidate/leadCandidate.service.ts');
const { saveEnrichment } = require('../src/modules/leadCandidate/leadCandidate.controller.ts');

beforeEach(() => {
  writes = 0;
  stored = {
    _id: candidateId.toHexString(), username: 'candidate',
    enrichmentStatus: 'pending', qualificationStatus: 'pending', enrichmentAttemptCount: 0,
    profile: { biography: 'original' }, geography: { countryCode: 'US', isTargetGeography: true },
    pugQualification: { isPugRelevant: true }, unrelatedMetadata: { preserve: true },
  };
});
const success = { enrichmentStatus: 'completed', qualificationStatus: 'qualified' };
const fail = { enrichmentStatus: 'failed' };
const protect = () => Object.assign(stored, success);

test('pending candidate becomes completed and qualified', async () => {
  const result = await save(stored._id, success);
  assert.equal(result.enrichmentStatus, 'completed');
  assert.equal(result.qualificationStatus, 'qualified');
  assert.equal(result.enrichmentAttemptCount, 1);
  assert(result.lastEnrichmentAttemptAt instanceof Date);
  assert(!Object.hasOwn(result, 'nextEnrichmentRetryAt'));
  assert.equal(writes, 1);
});

test('failure-only request preserves the entire completed-qualified record', async () => {
  protect();
  Object.assign(stored, { enrichmentAttemptCount: 2, lastEnrichmentAttemptAt: new Date(100),
    nextEnrichmentRetryAt: new Date(200), updatedAt: new Date(300) });
  const before = clone(stored);
  assert.deepEqual(await save(stored._id, fail), before);
  assert.deepEqual(stored, before);
  assert.equal(writes, 1);
});

test('protected failure cannot change optional fields or create absent metadata', async () => {
  protect();
  const staleInput = { ...fail, qualificationStatus: 'rejected',
    profile: { biography: 'stale' }, geography: { countryCode: 'GB' },
    pugQualification: { isPugRelevant: false } };
  const populated = clone(stored);
  assert.deepEqual(await save(stored._id, staleInput), populated);
  assert.deepEqual(stored, populated);
  delete stored.profile;
  delete stored.geography;
  delete stored.pugQualification;
  delete stored.enrichmentAttemptCount;
  const before = clone(stored);
  const result = await save(stored._id, staleInput);
  assert.deepEqual(result, before);
  assert.deepEqual(stored, before);
});

test('overlapping requests preserve success in both atomic write orders', async () => {
  for (const inputs of [[success, fail], [fail, success]]) {
    stored.enrichmentStatus = 'pending';
    stored.qualificationStatus = 'pending';
    stored.enrichmentAttemptCount = 0;
    await Promise.all(inputs.map((input) => save(stored._id, input)));
    assert.equal(stored.enrichmentStatus, 'completed');
    assert.equal(stored.qualificationStatus, 'qualified');
    assert.equal(stored.enrichmentAttemptCount, inputs[0] === success ? 1 : 2);
    assert(!Object.hasOwn(stored, 'nextEnrichmentRetryAt'));
  }
});

test('ordinary failures retain attempt limits and 24-hour cooldown', async () => {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const result = await save(stored._id, fail);
    assert.equal(result.enrichmentStatus, 'failed');
    assert.equal(result.qualificationStatus, 'pending');
    assert.equal(result.enrichmentAttemptCount, attempt);
    if (attempt < 3) assert.equal(result.nextEnrichmentRetryAt - result.lastEnrichmentAttemptAt, 24 * 60 * 60 * 1000);
    else assert(!Object.hasOwn(result, 'nextEnrichmentRetryAt'));
  }
});

test('failure still applies when only one protected status matches', async () => {
  for (const statuses of [
    { enrichmentStatus: 'completed', qualificationStatus: 'rejected' },
    { enrichmentStatus: 'failed', qualificationStatus: 'qualified' },
  ]) {
    Object.assign(stored, statuses);
    const before = stored.enrichmentAttemptCount;
    const result = await save(stored._id, fail);
    assert.equal(result.enrichmentStatus, 'failed');
    assert.equal(result.enrichmentAttemptCount, before + 1);
  }
});

test('successful updates remain allowed on already qualified candidates', async () => {
  protect();
  stored.nextEnrichmentRetryAt = new Date();
  const result = await save(stored._id, { enrichmentStatus: 'completed', qualificationStatus: 'rejected',
    profile: { biography: 'updated' }, geography: { countryCode: 'GB' } });
  assert.equal(result.qualificationStatus, 'rejected');
  assert.deepEqual(result.profile, { biography: 'updated' });
  assert.deepEqual(result.geography, { countryCode: 'GB' });
  assert.equal(result.enrichmentAttemptCount, 1);
  assert(!Object.hasOwn(result, 'nextEnrichmentRetryAt'));
});

test('invalid and nonexistent IDs keep null results and query behavior', async () => {
  assert.equal(await save('invalid-id', fail), null);
  assert.equal(writes, 0);
  assert.equal(await save(new ObjectId().toHexString(), fail), null);
  assert.equal(writes, 1);
});

const request = (id, body) => new Promise((resolve, reject) => {
  const response = { code: 200, status(code) { this.code = code; return this; },
    json(value) { resolve({ status: this.code, body: value }); return this; } };
  saveEnrichment({ params: { id }, body }, response, reject);
});

test('controller returns 200 with existing candidate for protected no-op; missing stays 404', async () => {
  protect();
  const before = clone(stored);
  assert.deepEqual(await request(stored._id, fail), { status: 200, body: before });
  for (const id of ['invalid-id', new ObjectId().toHexString()]) {
    assert.deepEqual(await request(id, fail), { status: 404, body: { message: 'Lead candidate not found' } });
  }
});
