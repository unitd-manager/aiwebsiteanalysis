import test from 'node:test';
import assert from 'node:assert/strict';
import { recheckNetworkFailures, waitForNetwork, isNetworkFailure } from '../server/scanAgent.js';

const noWait = { probe: async () => ({ status: 200 }), stepMs: 0 };

test('a short internet drop does not turn into broken images or links', async () => {
  // First pass: the connection dropped, so two images got no answer at all; one is a real 404.
  const results = new Map([
    ['https://site.test/a.svg', { status: 0, error: 'Domain does not resolve (DNS lookup failed)' }],
    ['https://site.test/b.svg', { status: 0, error: 'Connection reset by server' }],
    ['https://site.test/gone.webp', { status: 404 }],
    ['https://site.test/ok.png', { status: 200 }]
  ]);
  const retried = [];
  const test2 = async (u) => { retried.push(u); return u.endsWith('a.svg') ? { status: 200 } : { status: 0, error: 'Connection reset by server' }; };
  const n = await recheckNetworkFailures(results, test2, { siteUrl: 'https://site.test/', waitOpts: noWait, pauseMs: 0 });
  assert.equal(n, 2);
  assert.deepEqual([...new Set(retried)].sort(), ['https://site.test/a.svg', 'https://site.test/b.svg'], 'only network failures are retried, not 404s');
  assert.equal(results.get('https://site.test/a.svg').status, 200, 'loads on recheck, so it is not reported');
  assert.equal(isNetworkFailure(results.get('https://site.test/b.svg')), true, 'fails again, so it is still reported');
  assert.equal(results.get('https://site.test/gone.webp').status, 404, 'a real 404 is kept as it was');
});

test('nothing to recheck means no waiting', async () => {
  let probed = false;
  const n = await recheckNetworkFailures(new Map([['x', { status: 200 }]]), async () => ({}), { siteUrl: 'https://site.test/', waitOpts: { probe: async () => { probed = true; return { status: 200 }; } }, pauseMs: 0 });
  assert.equal(n, 0);
  assert.equal(probed, false);
});

test('waits until the internet is back before rechecking', async () => {
  let calls = 0, waits = 0;
  const probe = async () => { calls += 1; return calls <= 4 ? { status: 0 } : { status: 200 }; }; // 2 probes per round
  const back = await waitForNetwork('https://site.test/', { probe, stepMs: 0, onWait: () => { waits += 1; } });
  assert.equal(back, true);
  assert.equal(waits, 2);
});

test('gives up waiting after the limit, then rechecks anyway', async () => {
  const back = await waitForNetwork('https://site.test/', { probe: async () => ({ status: 0 }), stepMs: 0, maxWaitMs: 0 });
  assert.equal(back, false);
});

test('keeps rechecking when the internet drops again during the recheck', async () => {
  const results = new Map([['a', { status: 0 }], ['b', { status: 0 }], ['c', { status: 0 }]]);
  // "a" loads on the first recheck; "b" and "c" only on the second (the internet dropped again).
  const tries = {};
  const retest = async (u) => { tries[u] = (tries[u] || 0) + 1; return u === 'a' || tries[u] >= 2 ? { status: 200 } : { status: 0 }; };
  await recheckNetworkFailures(results, retest, { siteUrl: 'https://site.test/', waitOpts: noWait, pauseMs: 0 });
  assert.deepEqual([...results.values()].map((r) => r.status), [200, 200, 200], 'all three load in the end, so none are reported');
  assert.deepEqual(tries, { a: 1, b: 2, c: 2 });
});

test('stops rechecking when a round fixes nothing (really dead sites)', async () => {
  const results = new Map([['dead1', { status: 0 }], ['dead2', { status: 0 }]]);
  let calls = 0;
  await recheckNetworkFailures(results, async () => { calls += 1; return { status: 0 }; }, { siteUrl: 'https://site.test/', waitOpts: noWait, pauseMs: 0, rounds: 4 });
  assert.equal(calls, 2, 'only one round when nothing comes back');
  assert.equal(isNetworkFailure(results.get('dead1')), true);
});
