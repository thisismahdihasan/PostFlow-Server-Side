const assert = require('node:assert/strict');
const { beforeEach, afterEach, test } = require('node:test');
require('tsx/cjs');

const { env } = require('../src/config/env.ts');
const svc = require('../src/modules/apifyResource/apifyResource.service.ts');

const realFetch = global.fetch;
const good = {
  resources: [
    { resourceId: 'a', enabled: true, monthlyLimitUsd: 10, usedUsd: 2, remainingUsd: 8, status: 'AVAILABLE', availableConcurrentSlots: 5, lastCheckedAt: '2026-12-03T11:57:50.726Z', lastError: null, secret: 'x' },
    { resourceId: 'b', enabled: true, monthlyLimitUsd: 10, usedUsd: 10, remainingUsd: 0, status: 'BUDGET_EXHAUSTED' },
    { resourceId: 'c', enabled: true, monthlyLimitUsd: null, usedUsd: null, remainingUsd: null, status: 'INSUFFICIENT_CREDIT', lastError: 'Bearer abc.def-123 failed apify_api_ABCDEF123 at https://x.io/?t=1' },
    { resourceId: 'd', enabled: false, monthlyLimitUsd: 10, usedUsd: 1, remainingUsd: 9, status: 'AVAILABLE' },
    { resourceId: 'e', enabled: 'yes', status: 'AUTHENTICATION_ERROR' },
    { nope: 1 },
  ],
  fetchedAt: '2026-12-04T00:13:36.773+06:00',
};
const mockFetch = (res) => { global.fetch = async () => res; };
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

beforeEach(() => {
  env.N8N_APIFY_MONITOR_WEBHOOK_URL = 'https://n8n.example/webhook/x';
  env.N8N_APIFY_MONITOR_WEBHOOK_KEY = 'k';
  env.N8N_APIFY_MONITOR_REFRESH_WEBHOOK_URL = 'https://n8n.example/webhook/refresh';
});
afterEach(() => { global.fetch = realFetch; });

test('missing config -> 503', async () => {
  env.N8N_APIFY_MONITOR_WEBHOOK_KEY = '';
  await assert.rejects(svc.getApifyResources(), { statusCode: 503 });
});

test('upstream 403/500/network/invalid -> 502, never 401/403', async () => {
  for (const r of [json({}, 403), json({}, 401), json({}, 500)]) {
    mockFetch(r);
    await assert.rejects(svc.getApifyResources(), { statusCode: 502 });
  }
  global.fetch = async () => { throw new Error('boom'); };
  await assert.rejects(svc.getApifyResources(), { statusCode: 502 });
  mockFetch(json({ foo: 1 }));
  await assert.rejects(svc.getApifyResources(), { statusCode: 502 });
  mockFetch({ ok: true, json: async () => { throw new Error('x'); } });
  await assert.rejects(svc.getApifyResources(), { statusCode: 502 });
});

test('timeout -> 504', async () => {
  global.fetch = async () => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; };
  await assert.rejects(svc.getApifyResources(), { statusCode: 504 });
});

test('empty list is valid', async () => {
  mockFetch(json({ resources: [] }));
  const out = await svc.getApifyResources();
  assert.equal(out.summary.totalAccounts, 0);
});

test('sends key header, allow-lists fields, keeps nulls, sanitizes errors', async () => {
  let seen;
  global.fetch = async (url, init) => { seen = init; return json(good); };
  const out = await svc.getApifyResources();
  assert.equal(seen.headers['x-postflow-monitor-key'], 'k');
  assert.equal(out.resources.length, 5);
  assert.equal('secret' in out.resources[0], false);
  const c = out.resources[2];
  assert.equal(c.monthlyLimitUsd, null);
  assert.equal(c.usedUsd, null);
  assert.ok(!/abc\.def|ABCDEF|x\.io/.test(c.lastError), c.lastError);
  assert.equal(out.resources[4].enabled, null);
  assert.equal(out.fetchedAt, good.fetchedAt);
});

test('summary math and incomplete flags', async () => {
  mockFetch(json(good));
  const { summary: s } = await svc.getApifyResources();
  assert.equal(s.totalAccounts, 5);
  assert.equal(s.availableAccounts, 1);
  assert.equal(s.exhaustedAccounts, 1);
  assert.equal(s.insufficientCreditAccounts, 1);
  assert.equal(s.issueAccounts, 1);
  assert.equal(s.disabledAccounts, 1);
  assert.equal(s.unknownStateAccounts, 1);
  assert.equal(s.monthlyLimit.totalUsd, 30);
  assert.equal(s.monthlyLimit.knownCount, 3);
  assert.equal(s.remaining.totalUsd, 17);
  assert.equal(s.availableRemaining.totalUsd, 8);
  assert.equal(s.budgetComplete, false);
});

test('refresh: POSTs to refresh URL with key, 30s signal, normalized result', async () => {
  let call;
  global.fetch = async (url, init) => { call = { url, init }; return json(good); };
  const out = await svc.refreshApifyResources();
  assert.equal(call.url, 'https://n8n.example/webhook/refresh');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers['x-postflow-monitor-key'], 'k');
  assert.ok(call.init.signal);
  assert.equal(out.summary.totalAccounts, 5);
  assert.equal('secret' in out.resources[0], false);
});

test('refresh: missing refresh URL -> 503; upstream 403 -> 502', async () => {
  env.N8N_APIFY_MONITOR_REFRESH_WEBHOOK_URL = '';
  await assert.rejects(svc.refreshApifyResources(), { statusCode: 503 });
  env.N8N_APIFY_MONITOR_REFRESH_WEBHOOK_URL = 'https://n8n.example/webhook/refresh';
  mockFetch(json({}, 403));
  await assert.rejects(svc.refreshApifyResources(), { statusCode: 502 });
});

test('refresh: concurrent calls share one upstream request; later call runs again', async () => {
  let n = 0;
  global.fetch = async () => { n++; await new Promise((r) => setTimeout(r, 20)); return json(good); };
  await Promise.all([svc.refreshApifyResources(), svc.refreshApifyResources()]);
  assert.equal(n, 1);
  await svc.refreshApifyResources();
  assert.equal(n, 2);
});
