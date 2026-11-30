'use strict';
/**
 * OY01 · 3.1 only: sidecar schema + min checks (exists / same experiment / eventId).
 * Direct vs candidate covered in later 3.2/3.3.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const {
  checkSidecarObject,
  SCHEMA_VERSION,
  SIDECAR_FIELD_TABLE,
  EVENT_KINDS,
} = require('../scripts/check_evidence_links.js');

function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oy01-31-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function validDoc(overrides = {}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    experimentId: 'exp-1',
    events: [
      {
        eventId: 'e0',
        kind: 'experiment',
        experimentId: 'exp-1',
        refs: { recordRef: 'notes/experiment.json' },
      },
      {
        eventId: 'e1',
        kind: 'env-read',
        experimentId: 'exp-1',
        refs: {
          recordRef: 'notes/env-read.json#r1',
          identityRefPaths: ['notes/resource-manifest.json'],
        },
      },
      {
        eventId: 'e2',
        kind: 'artifact',
        experimentId: 'exp-1',
        refs: { recordRef: 'out/payload.bin' },
        link: { fromEventId: 'e1', strength: 'direct', basis: { type: 'transfer' } },
      },
    ],
    ...overrides,
  };
}

test('OY01-3.1: field table and kinds are auditable; no second identity truth', () => {
  assert.equal(SIDECAR_FIELD_TABLE.schemaVersion.value, SCHEMA_VERSION);
  assert.ok(EVENT_KINDS.includes('env-read'));
  assert.ok(EVENT_KINDS.includes('feedback'));
  const r = checkSidecarObject(
    validDoc({
      events: [
        {
          eventId: 'bad',
          kind: 'artifact',
          experimentId: 'exp-1',
          refs: { recordRef: 'out/x.bin' },
          sha256: 'abc',
        },
      ],
    })
  );
  assert.equal(r.ok, false);
  assert.equal(r.createsSecondIdentityTruth, true);
  assert.ok(r.problems.some((p) => p.includes('forbidden-identity-truth-key')));
});

test('OY01-3.1: eventId conflict and cross-experiment fail', () => {
  const dup = validDoc();
  dup.events.push({
    eventId: 'e1',
    kind: 'feedback',
    experimentId: 'exp-1',
    refs: { recordRef: 'notes/fb.json' },
  });
  assert.ok(checkSidecarObject(dup).problems.includes('eventId-conflict:e1'));

  const cross = validDoc();
  cross.events[1].experimentId = 'exp-other';
  assert.ok(checkSidecarObject(cross).problems.some((p) => p.includes('cross-experiment')));
});

test('OY01-3.1: missing record target fails when case-dir given', () =>
  withDir((dir) => {
    fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'notes', 'experiment.json'), '{}');
    fs.writeFileSync(path.join(dir, 'notes', 'env-read.json'), '{}');
    fs.writeFileSync(path.join(dir, 'notes', 'resource-manifest.json'), '{"resources":[]}');
    // out/payload.bin intentionally missing
    const r = checkSidecarObject(validDoc(), { caseDir: dir });
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => p.includes('missing-recordRef-target:out/payload.bin')));

    fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'out', 'payload.bin'), 'x');
    const ok = checkSidecarObject(validDoc(), { caseDir: dir, minOnly: true });
    assert.equal(ok.ok, true, ok.problems.join(','));
    assert.equal(ok.phase, '3.1-min');
    assert.ok(ok.notes.some((n) => n.includes('deferred') || n.includes('identity-truth')));
    const full = checkSidecarObject(validDoc(), { caseDir: dir });
    // claimed direct without B1 evidence → unknown (R4)
    assert.equal(full.ok, false, full.problems.join(','));
    assert.equal(full.verdict, 'unknown');
    assert.equal(full.phase, '3.1+3.2+R4');
  }));

test('OY01-3.1: CLI + docs declare sidecar references only', () =>
  withDir((dir) => {
    fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'notes', 'experiment.json'), '{}');
    fs.writeFileSync(path.join(dir, 'notes', 'env-read.json'), '{}');
    fs.writeFileSync(path.join(dir, 'notes', 'resource-manifest.json'), '{"resources":[]}');
    fs.writeFileSync(path.join(dir, 'out', 'payload.bin'), 'x');
    const file = path.join(dir, 'notes', 'evidence-links.json');
    const doc = validDoc();
    // CLI structural pass: candidate link (claimed direct needs R4 evidence)
    doc.events[2].link = { fromEventId: 'e1', strength: 'candidate', basis: { type: 'time-proximity' } };
    fs.writeFileSync(file, JSON.stringify(doc));
    const r = spawnSync(
      process.execPath,
      [path.join(root, 'scripts', 'check_evidence_links.js'), '--file', file, '--case-dir', dir, '--strict', '--json'],
      { encoding: 'utf8' }
    );
    assert.equal(r.status, 0, r.stderr);
    const data = JSON.parse(r.stdout);
    assert.equal(data.ok, true);

    const delivery = fs.readFileSync(path.join(root, 'references', 'records-and-delivery.md'), 'utf8');
    assert.match(delivery, /evidence-links/);
    assert.match(delivery, /check_evidence_links/);
    const tools = fs.readFileSync(path.join(root, 'references', 'tools.md'), 'utf8');
    assert.match(tools, /check_evidence_links\.js/);
  }));
