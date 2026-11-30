'use strict';
/**
 * TEST-OY01: 跨记录关联（直接／候选／跨 Frame／引用失败／未知）
 * R4: claimed direct without B1+B2+B3 → unknown (not verified direct)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  checkSidecarObject,
  SCHEMA_VERSION,
  DIRECT_BASIS_TYPES,
  CANDIDATE_BASIS_TYPES,
} = require('../scripts/check_evidence_links.js');

function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oy01-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function seed(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof body === 'string' ? body : JSON.stringify(body));
  }
}

function chain(extraEvents = [], top = {}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    experimentId: 'exp-1',
    completePathClaimed: true,
    events: [
      {
        eventId: 'e-exp',
        kind: 'experiment',
        experimentId: 'exp-1',
        refs: { recordRef: 'notes/experiment.json' },
      },
      {
        eventId: 'e-env',
        kind: 'env-read',
        experimentId: 'exp-1',
        refs: { recordRef: 'notes/env.json', identityRefPaths: ['notes/resource-manifest.json'] },
      },
      {
        eventId: 'e-art',
        kind: 'artifact',
        experimentId: 'exp-1',
        refs: { recordRef: 'out/payload.bin' },
        link: {
          fromEventId: 'e-env',
          strength: 'direct',
          basis: { type: 'transfer', detail: 'env output → artifact bytes' },
        },
      },
      {
        eventId: 'e-con',
        kind: 'consumption',
        experimentId: 'exp-1',
        refs: { recordRef: 'notes/consumption.json' },
        link: {
          fromEventId: 'e-art',
          strength: 'direct',
          basis: { type: 'call', detail: 'consumer.fetch(artifact)' },
        },
      },
      {
        eventId: 'e-fb',
        kind: 'feedback',
        experimentId: 'exp-1',
        refs: { recordRef: 'notes/feedback.json' },
        link: {
          fromEventId: 'e-con',
          strength: 'direct',
          basis: { type: 'transfer', detail: 'response bound to consumption' },
        },
      },
      ...extraEvents,
    ],
    ...top,
  };
}

const FILES = {
  'notes/experiment.json': { experimentId: 'exp-1' },
  'notes/env.json': { experimentId: 'exp-1' },
  'notes/resource-manifest.json': { resources: [] },
  'out/payload.bin': 'x',
  'notes/consumption.json': { experimentId: 'exp-1' },
  'notes/feedback.json': { experimentId: 'exp-1' },
};

test('TEST-OY01: claimed direct without B1 evidence → unknown (not verified)', () =>
  withDir((dir) => {
    seed(dir, FILES);
    assert.deepEqual(DIRECT_BASIS_TYPES.slice().sort(), ['call', 'send-recv', 'transfer']);
    const r = checkSidecarObject(chain(), { caseDir: dir });
    assert.equal(r.verdict, 'unknown', r.problems.join(','));
    assert.equal(r.completePathPassed, false);
    assert.ok(r.links.some((l) => l.judged === 'unknown'));
    assert.ok(r.notes.some((n) => /verified-direct|B1|B2|B3/.test(n)));
  }));

test('TEST-OY01: time-proximity / same-value cannot be direct; candidate ok', () =>
  withDir((dir) => {
    seed(dir, FILES);
    assert.ok(CANDIDATE_BASIS_TYPES.includes('same-value'));
    const badDirect = chain([
      {
        eventId: 'e-other',
        kind: 'artifact',
        experimentId: 'exp-1',
        refs: { recordRef: 'out/payload.bin' },
        link: {
          fromEventId: 'e-env',
          strength: 'direct',
          basis: { type: 'same-value' },
          causal: true,
        },
      },
    ]);
    const fail = checkSidecarObject(badDirect, { caseDir: dir });
    assert.equal(fail.verdict, 'fail');
    assert.ok(fail.problems.some((p) => p.includes('direct-requires-call-transfer-or-send-recv')));

    const candidate = chain([], { completePathClaimed: false });
    candidate.events[2].link = {
      fromEventId: 'e-env',
      strength: 'candidate',
      basis: { type: 'time-proximity' },
    };
    candidate.events = candidate.events.slice(0, 3);
    const okCand = checkSidecarObject(candidate, { caseDir: dir });
    assert.equal(okCand.verdict, 'pass', okCand.problems.join(','));
    assert.ok(okCand.links.some((l) => l.judged === 'candidate'));
  }));

test('TEST-OY01: cross-frame claimed direct without evidence → unknown; bad frames after verify still fail path covered in R4', () =>
  withDir((dir) => {
    seed(dir, FILES);
    const good = chain();
    good.events[2].link = {
      fromEventId: 'e-env',
      strength: 'direct',
      basis: { type: 'send-recv', detail: 'postMessage' },
      frames: [
        { frameId: 'main', world: 'main' },
        { frameId: 'iframe-0', world: 'main' },
      ],
    };
    const pass = checkSidecarObject(good, { caseDir: dir });
    // no B1 → cannot verify direct
    assert.equal(pass.verdict, 'unknown');
    const link = pass.links.find((l) => l.eventId === 'e-art');
    assert.equal(link.judged, 'unknown');

    const bad = chain();
    bad.events[2].link = {
      fromEventId: 'e-env',
      strength: 'direct',
      basis: { type: 'send-recv' },
      crossFrame: true,
      frames: [{ frameId: 'main' }],
    };
    const fail = checkSidecarObject(bad, { caseDir: dir });
    // still unknown without evidence (frame fail only after B1–B3+R4C)
    assert.equal(fail.verdict, 'unknown');
  }));

test('TEST-OY01: missing ref → unknown; cross-experiment / eventId conflict → fail', () =>
  withDir((dir) => {
    seed(dir, FILES);
    const missing = chain();
    missing.events[1].refs.recordRef = 'notes/nope.json';
    // drop direct claims to isolate missing-target
    for (const e of missing.events) {
      if (e.link) e.link.strength = 'candidate';
      if (e.link) e.link.basis = { type: 'time-proximity' };
    }
    assert.equal(checkSidecarObject(missing, { caseDir: dir }).verdict, 'unknown');

    const cross = chain();
    cross.events[1].experimentId = 'exp-other';
    assert.ok(checkSidecarObject(cross, { caseDir: dir }).problems.some((p) => p.includes('cross-experiment')));

    const dup = chain();
    dup.events.push({
      eventId: 'e-env',
      kind: 'feedback',
      experimentId: 'exp-1',
      refs: { recordRef: 'notes/feedback.json' },
    });
    assert.ok(checkSidecarObject(dup, { caseDir: dir }).problems.includes('eventId-conflict:e-env'));
  }));

test('TEST-OY01: stale nav / truncated / missing feedback on completePathClaimed → unknown (not complete pass)', () =>
  withDir((dir) => {
    seed(dir, FILES);
    const stale = chain();
    for (const e of stale.events) {
      if (e.link) {
        e.link.strength = 'candidate';
        e.link.basis = { type: 'time-proximity' };
      }
    }
    stale.events[1].staleNavigation = true;
    const s = checkSidecarObject(stale, { caseDir: dir });
    assert.equal(s.verdict, 'unknown');
    assert.equal(s.completePathPassed, false);

    const trunc = chain();
    for (const e of trunc.events) {
      if (e.link) {
        e.link.strength = 'candidate';
        e.link.basis = { type: 'time-proximity' };
      }
    }
    trunc.events[2].truncated = true;
    assert.equal(checkSidecarObject(trunc, { caseDir: dir }).verdict, 'unknown');

    const noFb = chain();
    for (const e of noFb.events) {
      if (e.link) {
        e.link.strength = 'candidate';
        e.link.basis = { type: 'time-proximity' };
      }
    }
    noFb.events = noFb.events.filter((e) => e.kind !== 'feedback');
    const u = checkSidecarObject(noFb, { caseDir: dir });
    assert.equal(u.verdict, 'unknown');
    assert.ok(u.problems.includes('completePathClaimed-without-feedback'));
  }));

test('TEST-OY01: docs mention direct/candidate rules', () => {
  const root = path.resolve(__dirname, '..');
  const delivery = fs.readFileSync(path.join(root, 'references', 'records-and-delivery.md'), 'utf8');
  assert.match(delivery, /evidence-links/);
  assert.match(delivery, /直接|候选|call|transfer|send-recv|同值|时间/);
});
