const assert = require('node:assert/strict');
const { beforeEach, test } = require('node:test');
const { ObjectId } = require('mongodb');
require('tsx/cjs');

// Read-only mocks: the collections expose find() only, so any write attempt (e.g. an
// automatic pause) would throw. The tally runs in the real service code.
let seeds;
let candidates;
let finds;
const cursor = (rows, filter) => ({
  sort() { return this; },
  async toArray() {
    finds++;
    return rows.filter((row) => Object.entries(filter).every(([k, v]) => row[k] === v));
  },
});
const collections = {
  seedAccounts: { find: (filter) => cursor(seeds, filter) },
  leadCandidates: { find: (filter) => cursor(candidates, filter) },
};
require.cache[require.resolve('../src/config/db.ts')] = {
  exports: { getDB: () => ({ collection: (name) => collections[name] }) },
};
let currentUser;
require.cache[require.resolve('../src/modules/user/user.service.ts')] = {
  exports: { findUserByFirebaseUid: async () => currentUser },
};
const service = require('../src/modules/seedAccount/seedAccount.service.ts');
const controller = require('../src/modules/seedAccount/seedAccount.controller.ts');

const seed = (username, extra = {}) => ({ _id: new ObjectId(), username, status: 'verified', enabled: true, ...extra });
const cand = (ids, geography, enrichmentStatus = 'completed') => ({
  _id: new ObjectId(), sourceSeedAccountIds: ids, enrichmentStatus, ...(geography ? { geography } : {}),
});
const us = { countryCode: 'US', isTargetGeography: true };
const notUs = { countryCode: 'GB', isTargetGeography: false };
const many = (n, ids, geography) => Array.from({ length: n }, () => cand(ids, geography));
const byName = (result, name) => result.seeds.find((s) => s.username === name);

beforeEach(() => { seeds = []; candidates = []; finds = 0; });

test('US yield, rounding-free percent, and zero denominator', async () => {
  const a = seed('a'); const empty = seed('empty');
  seeds.push(a, empty);
  const id = a._id.toString();
  candidates.push(cand([id], us), cand([id], notUs), cand([id], us), cand([id], notUs));
  const result = await service.getSeedYield();
  assert.equal(result.basis, 'lifetime-current-state');
  assert.deepEqual({ ...byName(result, 'a') }, { seedAccountId: id, username: 'a', status: 'verified',
    enabled: true, checked: 4, us: 2, usPercent: 50, missingGeography: 0, verdict: 'Not enough data' });
  const zero = byName(result, 'empty');
  assert.deepEqual([zero.checked, zero.us, zero.usPercent, zero.missingGeography], [0, 0, null, 0]);
  assert.equal(zero.verdict, 'Not enough data');
  assert.equal(byName(result, 'a').usPercent, 50);
});

test('percent is not rounded', async () => {
  const a = seed('a'); seeds.push(a);
  const id = a._id.toString();
  candidates.push(cand([id], us), cand([id], notUs), cand([id], notUs));
  assert.equal(byName(await service.getSeedYield(), 'a').usPercent, (1 / 3) * 100);
});

test('multi-seed candidate counts once per seed; duplicate IDs count once', async () => {
  const a = seed('a'); const b = seed('b'); seeds.push(a, b);
  const [ia, ib] = [a._id.toString(), b._id.toString()];
  candidates.push(cand([ia, ib, ia], us), cand([ib], notUs));
  const r = await service.getSeedYield();
  assert.deepEqual([byName(r, 'a').checked, byName(r, 'a').us], [1, 1]);
  assert.deepEqual([byName(r, 'b').checked, byName(r, 'b').us], [2, 1]);
});

test('missing/unknown geography stays checked, counts as missing, not US', async () => {
  const a = seed('a'); seeds.push(a);
  const id = a._id.toString();
  candidates.push(
    cand([id]),                                  // no geography
    cand([id], {}),                              // empty geography
    cand([id], { countryCode: 'US' }),           // countryCode alone, no boolean
    cand([id], { isTargetGeography: 'yes' }),    // non-boolean
    cand([id], { isTargetGeography: false }),    // reliable negative: not missing
    cand([id], us),
  );
  const r = byName(await service.getSeedYield(), 'a');
  assert.deepEqual([r.checked, r.us, r.missingGeography], [6, 1, 4]);
});

test('only completed enrichment is checked', async () => {
  const a = seed('a'); seeds.push(a);
  const id = a._id.toString();
  candidates.push(cand([id], us, 'pending'), cand([id], us, 'failed'), cand([id], us));
  const r = byName(await service.getSeedYield(), 'a');
  assert.deepEqual([r.checked, r.us], [1, 1]);
});

test('disabled, paused, archived and candidate seeds are included', async () => {
  seeds.push(seed('v'), seed('p', { status: 'paused', enabled: false }),
    seed('r', { status: 'archived', enabled: false }), seed('c', { status: 'candidate', enabled: false }));
  const r = await service.getSeedYield();
  assert.deepEqual(r.seeds.map((s) => s.username).sort(), ['c', 'p', 'r', 'v']);
  assert.equal(byName(r, 'p').enabled, false);
});

test('orphan attribution IDs are returned separately with counts; bad entries ignored', async () => {
  const a = seed('a'); seeds.push(a);
  candidates.push(cand(['ghost', a._id.toString()], us), cand(['ghost'], notUs),
    cand([null, '', 7, undefined], us), { _id: new ObjectId(), enrichmentStatus: 'completed' },
    { _id: new ObjectId(), enrichmentStatus: 'completed', sourceSeedAccountIds: null });
  const r = await service.getSeedYield();
  assert.equal(r.seeds.length, 1);
  assert.deepEqual(r.orphanAttributions, [{ seedAccountId: 'ghost', checked: 2, us: 1, usPercent: 50, missingGeography: 0 }]);
});

test('verdict thresholds, boundaries and precedence of the data minimum', () => {
  const v = service.getSeedYieldVerdict;
  assert.equal(v(49, 100), 'Not enough data');
  assert.equal(v(0, null), 'Not enough data');
  assert.equal(v(50, 15), 'Good');
  assert.equal(v(50, 14.999), 'Watch');
  assert.equal(v(50, 10), 'Watch');
  assert.equal(v(50, 9.999), 'Review seed');
  assert.equal(v(50, 0), 'Review seed');
});

test('verdict is computed from unrounded percent end to end', async () => {
  const a = seed('a'); seeds.push(a);
  const id = a._id.toString();
  // 15 / 101 = 14.85% displays as 15% when rounded but must be Watch.
  candidates.push(...many(15, [id], us), ...many(86, [id], notUs));
  const r = byName(await service.getSeedYield(), 'a');
  assert.equal(r.verdict, 'Watch');
});

test('uses a fixed number of queries regardless of seed count and performs no writes', async () => {
  for (let i = 0; i < 20; i++) seeds.push(seed(`s${i}`));
  candidates.push(cand([seeds[0]._id.toString()], us));
  const before = JSON.stringify([seeds, candidates]);
  await service.getSeedYield();
  assert.equal(finds, 2);
  assert.equal(JSON.stringify([seeds, candidates]), before);
  assert(!seeds.some((s) => s.status === 'paused' || s.enabled === false));
});

const call = (handler) => new Promise((resolve, reject) => {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(body) { resolve({ status: this.code, body }); return this; } };
  handler({ user: { uid: 'u' } }, res, reject);
});

test('controller allows admins only', async () => {
  currentUser = { status: 'approved', role: 'admin' };
  assert.equal((await call(controller.getSeedYield)).status, 200);
  currentUser = { status: 'approved', role: 'worker' };
  assert.equal((await call(controller.getSeedYield)).status, 403);
  currentUser = { status: 'pending', role: 'admin' };
  assert.equal((await call(controller.getSeedYield)).status, 403);
  currentUser = null;
  assert.equal((await call(controller.getSeedYield)).status, 403);
});

test('route is authenticated, and registered before /:id', () => {
  const { default: router } = require('../src/modules/seedAccount/seedAccount.route.ts');
  const layers = router.stack.filter((l) => l.route).map((l) => ({ path: l.route.path, methods: l.route.methods,
    handlers: l.route.stack.length }));
  const yieldIdx = layers.findIndex((l) => l.path === '/yield');
  const idIdx = layers.findIndex((l) => l.path === '/:id' && l.methods.get);
  assert(yieldIdx >= 0 && yieldIdx < idIdx);
  assert.equal(layers[yieldIdx].handlers, 2); // verifyFirebaseToken + handler
});
