'use strict';
/**
 * TEST-OY01 R4: verified direct = B1+B2+B3+R4-C both ends+R4-P
 * Matrix T1–T13 / T11 path boundary / Q7 aggregation
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  checkSidecarObject,
  SCHEMA_VERSION,
  resolveInCase,
} = require('../scripts/check_evidence_links.js');

function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oy01-r4-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function write(dir, rel, body) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, typeof body === 'string' ? body : JSON.stringify(body, null, 2));
  return abs;
}

/** Build a minimal two-event verified-direct fixture for one relation type. */
function buildVerified(dir, opts = {}) {
  const expId = opts.expId || 'exp-1';
  const type = opts.type || 'call';
  const fRef = opts.fRef || 'notes/from.json';
  const eRef = opts.eRef || 'notes/to.json';
  const fBody = opts.fBody !== undefined ? opts.fBody : { experimentId: expId };
  const eBody = opts.eBody !== undefined ? opts.eBody : { experimentId: expId };
  const bindingRef = opts.bindingRef || null;
  const fIsBinary = opts.fIsBinary === true;
  const eIsBinary = opts.eIsBinary === true;

  if (fIsBinary) write(dir, fRef, 'bin-f');
  else write(dir, fRef.split('#')[0], fBody);
  if (eIsBinary) write(dir, eRef, 'bin-e');
  else write(dir, eRef.split('#')[0], eBody);

  const evidenceRel = opts.evidenceRel || 'notes/evidence-b1.json';
  const obsRel = opts.obsRel || 'notes/observation.json';
  const channel = {};

  if (type === 'call') {
    const calleeRel = 'notes/channel-callee.json';
    write(dir, calleeRel, {
      schemaVersion: 'observed-call/v1',
      experimentId: expId,
      caller: { eventId: 'e-from', recordRef: fRef },
      callee: { eventId: 'e-to', recordRef: eRef },
    });
    channel.calleeRef = calleeRel;
  } else if (type === 'transfer') {
    const payloadRel = 'notes/channel-payload.json';
    write(dir, payloadRel, {
      schemaVersion: 'observed-transfer/v1',
      experimentId: expId,
      direction: 'forward',
      from: { eventId: 'e-from', recordRef: fRef },
      to: { eventId: 'e-to', recordRef: eRef },
      payloadId: 'p1',
    });
    channel.payloadRef = payloadRel;
    channel.direction = 'forward';
  } else if (type === 'send-recv') {
    write(dir, 'notes/channel-send.json', {
      schemaVersion: 'observed-send/v1',
      experimentId: expId,
      sender: { eventId: 'e-from', recordRef: fRef },
      correlationId: 'corr-1',
    });
    write(dir, 'notes/channel-recv.json', {
      schemaVersion: 'observed-recv/v1',
      experimentId: expId,
      receiver: { eventId: 'e-to', recordRef: eRef },
      correlationId: 'corr-1',
    });
    channel.sendRef = 'notes/channel-send.json';
    channel.recvRef = 'notes/channel-recv.json';
  }

  write(dir, obsRel, {
    schemaVersion: 'relation-observation/v1',
    experimentId: expId,
    relationType: type,
    channel: type,
    fromEventId: 'e-from',
    toEventId: 'e-to',
    fromRecordRef: fRef,
    toRecordRef: eRef,
    ...channel,
  });

  write(dir, evidenceRel, {
    schemaVersion: 'direct-basis-evidence/v1',
    relationType: type,
    fromEventId: 'e-from',
    toEventId: 'e-to',
    fromRecordRef: fRef,
    toRecordRef: eRef,
    experimentId: expId,
    observationRef: obsRel,
  });

  if (bindingRef) {
    write(dir, bindingRef, opts.bindingDoc);
  }

  const fromRefs = { recordRef: fRef };
  const toRefs = { recordRef: eRef };
  if (bindingRef) {
    fromRefs.bindingRef = bindingRef;
    toRefs.bindingRef = bindingRef;
  }

  const doc = {
    schemaVersion: SCHEMA_VERSION,
    experimentId: expId,
    events: [
      {
        eventId: 'e-from',
        kind: 'env-read',
        experimentId: expId,
        refs: fromRefs,
      },
      {
        eventId: 'e-to',
        kind: 'artifact',
        experimentId: expId,
        refs: toRefs,
        link: {
          fromEventId: 'e-from',
          strength: 'direct',
          basis: { type, evidenceRef: evidenceRel },
          ...(opts.frames ? { frames: opts.frames } : {}),
          ...(opts.crossFrame ? { crossFrame: true } : {}),
        },
      },
    ],
  };
  return doc;
}

function linkOf(r, id = 'e-to') {
  return r.links.find((l) => l.eventId === id);
}

test('R4 T1: no --case-dir → unknown+unknown', () => {
  const doc = {
    schemaVersion: SCHEMA_VERSION,
    experimentId: 'exp-1',
    events: [
      { eventId: 'e-from', kind: 'env-read', experimentId: 'exp-1', refs: { recordRef: 'notes/a.json' } },
      {
        eventId: 'e-to',
        kind: 'artifact',
        experimentId: 'exp-1',
        refs: { recordRef: 'notes/b.json' },
        link: {
          fromEventId: 'e-from',
          strength: 'direct',
          basis: { type: 'call', evidenceRef: 'notes/ev.json' },
        },
      },
    ],
  };
  const r = checkSidecarObject(doc);
  assert.equal(linkOf(r).judged, 'unknown');
  assert.equal(r.verdict, 'unknown');
});

test('R4 T2a/T2c: missing B1 / prose → unknown', () =>
  withDir((dir) => {
    write(dir, 'notes/from.json', { experimentId: 'exp-1' });
    write(dir, 'notes/to.json', { experimentId: 'exp-1' });
    write(dir, 'notes/ev.json', 'not really evidence just prose');
    const doc = buildVerified(dir);
    doc.events[1].link.basis.evidenceRef = 'notes/ev.json';
    // overwrite evidence with prose
    write(dir, 'notes/ev.json', 'prose only');
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'unknown');
    assert.equal(r.verdict, 'unknown');
  }));

test('R4 T2b: relation field mismatch (exp still ok) → unknown', () =>
  withDir((dir) => {
    const doc = buildVerified(dir, { type: 'call' });
    // break B1 fromEventId
    const ev = JSON.parse(fs.readFileSync(path.join(dir, 'notes/evidence-b1.json'), 'utf8'));
    ev.fromEventId = 'wrong';
    write(dir, 'notes/evidence-b1.json', ev);
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'unknown');
    assert.equal(r.verdict, 'unknown');
  }));

test('R4 T9a: B1 match but no observation → unknown', () =>
  withDir((dir) => {
    const doc = buildVerified(dir);
    fs.unlinkSync(path.join(dir, 'notes/observation.json'));
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'unknown');
    assert.equal(r.verdict, 'unknown');
  }));

test('R4 T9b: observation repeats IDs but no channel refs → unknown', () =>
  withDir((dir) => {
    const doc = buildVerified(dir, { type: 'call' });
    write(dir, 'notes/observation.json', {
      schemaVersion: 'relation-observation/v1',
      experimentId: 'exp-1',
      relationType: 'call',
      channel: 'call',
      fromEventId: 'e-from',
      toEventId: 'e-to',
      fromRecordRef: 'notes/from.json',
      toRecordRef: 'notes/to.json',
      // no calleeRef / callSiteRef
    });
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'unknown');
    assert.equal(r.verdict, 'unknown');
  }));

test('R4 T9c: channel readable but B3 content mismatch → unknown', () =>
  withDir((dir) => {
    const doc = buildVerified(dir, { type: 'call' });
    write(dir, 'notes/channel-callee.json', {
      schemaVersion: 'observed-call/v1',
      experimentId: 'exp-1',
      caller: { eventId: 'other', recordRef: 'notes/from.json' },
      callee: { eventId: 'e-to', recordRef: 'notes/to.json' },
    });
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'unknown');
    assert.equal(r.verdict, 'unknown');
  }));

test('R4 T3-call: full verified → direct+pass', () =>
  withDir((dir) => {
    const doc = buildVerified(dir, { type: 'call' });
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'direct', r.problems.join(','));
    assert.equal(r.verdict, 'pass', r.problems.join(','));
  }));

test('R4 T3-transfer: full verified → direct+pass', () =>
  withDir((dir) => {
    const doc = buildVerified(dir, { type: 'transfer' });
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'direct', r.problems.join(','));
    assert.equal(r.verdict, 'pass', r.problems.join(','));
  }));

test('R4 T3-send-recv: full verified → direct+pass', () =>
  withDir((dir) => {
    const doc = buildVerified(dir, { type: 'send-recv' });
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'direct', r.problems.join(','));
    assert.equal(r.verdict, 'pass', r.problems.join(','));
  }));

test('R4 T12: both ends valid aliases → direct+pass', () =>
  withDir((dir) => {
    const doc = buildVerified(dir, {
      type: 'call',
      fBody: { experimentId: 'exp-1', experiment: 'exp-1' },
      eBody: { expId: 'exp-1' },
    });
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'direct', r.problems.join(','));
    assert.equal(r.verdict, 'pass');
  }));

test('R4 T8b: no alias keys; binding matches full refs → direct+pass', () =>
  withDir((dir) => {
    const binding = {
      schemaVersion: 'record-experiment-binding/v1',
      bindings: [
        { recordRef: 'notes/from.json', eventId: 'e-from', experimentId: 'exp-1' },
        { recordRef: 'notes/to.json', eventId: 'e-to', experimentId: 'exp-1' },
      ],
    };
    const doc = buildVerified(dir, {
      type: 'call',
      fBody: { note: 'no-alias' },
      eBody: { note: 'no-alias' },
      bindingRef: 'notes/binding.json',
      bindingDoc: binding,
    });
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'direct', r.problems.join(','));
    assert.equal(r.verdict, 'pass');
  }));

test('R4 T4b: invalid alias value; binding must NOT override → unknown', () =>
  withDir((dir) => {
    const binding = {
      schemaVersion: 'record-experiment-binding/v1',
      bindings: [
        { recordRef: 'notes/from.json', eventId: 'e-from', experimentId: 'exp-1' },
        { recordRef: 'notes/to.json', eventId: 'e-to', experimentId: 'exp-1' },
      ],
    };
    const doc = buildVerified(dir, {
      type: 'call',
      fBody: { experimentId: '' },
      eBody: { experimentId: 'exp-1' },
      bindingRef: 'notes/binding.json',
      bindingDoc: binding,
    });
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'unknown');
    assert.equal(r.verdict, 'unknown');
  }));

test('R4 T4: unreadable / locate fail without binding → unknown', () =>
  withDir((dir) => {
    const doc = buildVerified(dir, { type: 'call' });
    write(dir, 'notes/from.json', 'not-json');
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'unknown');
    assert.equal(r.verdict, 'unknown');
  }));

test('R4 T5a: B1 cross-experiment → fail', () =>
  withDir((dir) => {
    const doc = buildVerified(dir, { type: 'call' });
    const ev = JSON.parse(fs.readFileSync(path.join(dir, 'notes/evidence-b1.json'), 'utf8'));
    ev.experimentId = 'exp-other';
    write(dir, 'notes/evidence-b1.json', ev);
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'fail');
    assert.equal(r.verdict, 'fail');
  }));

test('R4 T5e/T5f: only F or only E cross-experiment alias → fail', () =>
  withDir((dir) => {
    const onlyF = buildVerified(dir, {
      type: 'call',
      fBody: { experimentId: 'exp-other' },
      eBody: { experimentId: 'exp-1' },
    });
    let r = checkSidecarObject(onlyF, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'fail');
    assert.equal(r.verdict, 'fail');

    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'oy01-r4e-'));
    try {
      const onlyE = buildVerified(dir2, {
        type: 'call',
        fBody: { experimentId: 'exp-1' },
        eBody: { experimentId: 'exp-other' },
      });
      r = checkSidecarObject(onlyE, { caseDir: dir2 });
      assert.equal(linkOf(r).judged, 'fail');
      assert.equal(r.verdict, 'fail');
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  }));

test('R4 T6: alias conflict on one end → fail', () =>
  withDir((dir) => {
    const doc = buildVerified(dir, {
      type: 'call',
      fBody: { experimentId: 'exp-1', experiment: 'exp-other' },
      eBody: { experimentId: 'exp-1' },
    });
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'fail');
    assert.equal(r.verdict, 'fail');
  }));

test('R4 T7/T7b: need binding but missing / only one end → unknown', () =>
  withDir((dir) => {
    const noBind = buildVerified(dir, {
      type: 'call',
      fBody: { note: 'x' },
      eBody: { note: 'y' },
    });
    let r = checkSidecarObject(noBind, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'unknown');

    const binding = {
      schemaVersion: 'record-experiment-binding/v1',
      bindings: [{ recordRef: 'notes/to.json', eventId: 'e-to', experimentId: 'exp-1' }],
    };
    const half = buildVerified(dir, {
      type: 'call',
      fBody: { note: 'x' },
      eBody: { note: 'y' },
      bindingRef: 'notes/binding.json',
      bindingDoc: binding,
    });
    // rebuild overwrites — ensure binding only has E
    write(dir, 'notes/from.json', { note: 'x' });
    write(dir, 'notes/to.json', { note: 'y' });
    write(dir, 'notes/binding.json', binding);
    r = checkSidecarObject(half, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'unknown');
    assert.equal(r.verdict, 'unknown');
  }));

test('R4 T8: both ends binary with binding → direct+pass', () =>
  withDir((dir) => {
    const binding = {
      schemaVersion: 'record-experiment-binding/v1',
      bindings: [
        { recordRef: 'out/from.bin', eventId: 'e-from', experimentId: 'exp-1' },
        { recordRef: 'out/to.bin', eventId: 'e-to', experimentId: 'exp-1' },
      ],
    };
    const doc = buildVerified(dir, {
      type: 'transfer',
      fRef: 'out/from.bin',
      eRef: 'out/to.bin',
      fIsBinary: true,
      eIsBinary: true,
      bindingRef: 'notes/binding.json',
      bindingDoc: binding,
    });
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'direct', r.problems.join(','));
    assert.equal(r.verdict, 'pass', r.problems.join(','));
  }));

test('R4 T13a: two fragments different experiments → fail', () =>
  withDir((dir) => {
    write(dir, 'notes/shared.json', {
      records: [
        { id: 'r1', experimentId: 'exp-other' },
        { id: 'r2', experimentId: 'exp-1' },
      ],
    });
    const doc = buildVerified(dir, {
      type: 'call',
      fRef: 'notes/shared.json#r1',
      eRef: 'notes/shared.json#r2',
      fBody: {
        records: [
          { id: 'r1', experimentId: 'exp-other' },
          { id: 'r2', experimentId: 'exp-1' },
        ],
      },
      eBody: undefined,
    });
    // buildVerified writes eRef file separately — force shared file only
    write(dir, 'notes/shared.json', {
      records: [
        { id: 'r1', experimentId: 'exp-other' },
        { id: 'r2', experimentId: 'exp-1' },
      ],
    });
    // fix B1/B2/B3 refs already set by buildVerified to shared#r1/#r2
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'fail', r.problems.join(','));
    assert.equal(r.verdict, 'fail');
  }));

test('R4 T13b: fragment ends + binding full path#fragment → direct', () =>
  withDir((dir) => {
    write(dir, 'notes/shared.json', {
      records: [
        { id: 'r1', note: 'no-alias' },
        { id: 'r2', note: 'no-alias' },
      ],
    });
    const binding = {
      schemaVersion: 'record-experiment-binding/v1',
      bindings: [
        { recordRef: 'notes/shared.json#r1', eventId: 'e-from', experimentId: 'exp-1' },
        { recordRef: 'notes/shared.json#r2', eventId: 'e-to', experimentId: 'exp-1' },
      ],
    };
    const doc = buildVerified(dir, {
      type: 'call',
      fRef: 'notes/shared.json#r1',
      eRef: 'notes/shared.json#r2',
      fBody: {
        records: [
          { id: 'r1', note: 'no-alias' },
          { id: 'r2', note: 'no-alias' },
        ],
      },
      bindingRef: 'notes/binding.json',
      bindingDoc: binding,
    });
    write(dir, 'notes/shared.json', {
      records: [
        { id: 'r1', note: 'no-alias' },
        { id: 'r2', note: 'no-alias' },
      ],
    });
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'direct', r.problems.join(','));
    assert.equal(r.verdict, 'pass');
  }));

test('R4 T13c: binding path without #fragment while ends have fragment → unknown', () =>
  withDir((dir) => {
    write(dir, 'notes/shared.json', {
      records: [
        { id: 'r1', note: 'x' },
        { id: 'r2', note: 'y' },
      ],
    });
    const binding = {
      schemaVersion: 'record-experiment-binding/v1',
      bindings: [
        { recordRef: 'notes/shared.json', eventId: 'e-from', experimentId: 'exp-1' },
        { recordRef: 'notes/shared.json', eventId: 'e-to', experimentId: 'exp-1' },
      ],
    };
    const doc = buildVerified(dir, {
      type: 'call',
      fRef: 'notes/shared.json#r1',
      eRef: 'notes/shared.json#r2',
      fBody: {
        records: [
          { id: 'r1', note: 'x' },
          { id: 'r2', note: 'y' },
        ],
      },
      bindingRef: 'notes/binding.json',
      bindingDoc: binding,
    });
    write(dir, 'notes/shared.json', {
      records: [
        { id: 'r1', note: 'x' },
        { id: 'r2', note: 'y' },
      ],
    });
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'unknown');
    assert.equal(r.verdict, 'unknown');
  }));

test('R4 T13d: fragment present; no locate + no binding → must not use root alias → unknown', () =>
  withDir((dir) => {
    write(dir, 'notes/shared.json', {
      experimentId: 'exp-1',
      records: [{ id: 'other', experimentId: 'exp-1' }],
    });
    const doc = buildVerified(dir, {
      type: 'call',
      fRef: 'notes/shared.json#missing',
      eRef: 'notes/to.json',
      fBody: { experimentId: 'exp-1', records: [{ id: 'other', experimentId: 'exp-1' }] },
      eBody: { experimentId: 'exp-1' },
    });
    write(dir, 'notes/shared.json', {
      experimentId: 'exp-1',
      records: [{ id: 'other', experimentId: 'exp-1' }],
    });
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'unknown');
    assert.equal(r.verdict, 'unknown');
  }));

test('R4 T10a/T10b: multi-link aggregation unknown vs fail', () =>
  withDir((dir) => {
    const doc = buildVerified(dir, { type: 'call' });
    // add second claimed-direct without evidence → unknown aggregate
    doc.events.push({
      eventId: 'e-other',
      kind: 'consumption',
      experimentId: 'exp-1',
      refs: { recordRef: 'notes/to.json' },
      link: {
        fromEventId: 'e-from',
        strength: 'direct',
        basis: { type: 'call' },
      },
    });
    let r = checkSidecarObject(doc, { caseDir: dir });
    assert.ok(r.links.some((l) => l.judged === 'direct'));
    assert.ok(r.links.some((l) => l.judged === 'unknown'));
    assert.equal(r.verdict, 'unknown');

    // fail aggregate: cross-exp on second path via B1
    const doc2 = buildVerified(dir, { type: 'call' });
    write(dir, 'notes/evidence-bad.json', {
      schemaVersion: 'direct-basis-evidence/v1',
      relationType: 'call',
      fromEventId: 'e-from',
      toEventId: 'e-to',
      fromRecordRef: 'notes/from.json',
      toRecordRef: 'notes/to.json',
      experimentId: 'exp-other',
      observationRef: 'notes/observation.json',
    });
    doc2.events[1].link.basis.evidenceRef = 'notes/evidence-bad.json';
    r = checkSidecarObject(doc2, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'fail');
    assert.equal(r.verdict, 'fail');
  }));

test('R4 T11a: absolute path → unknown', () =>
  withDir((dir) => {
    const doc = buildVerified(dir, { type: 'call' });
    doc.events[1].link.basis.evidenceRef = path.join(dir, 'notes/evidence-b1.json');
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'unknown');
    assert.equal(r.verdict, 'unknown');
  }));

test('R4 T11b: ../case-secret adjacent dir → unknown', () =>
  withDir((dir) => {
    const secret = path.join(path.dirname(dir), `case-secret-${path.basename(dir)}`);
    fs.mkdirSync(secret, { recursive: true });
    try {
      fs.writeFileSync(path.join(secret, 'file.json'), JSON.stringify({ experimentId: 'exp-1' }));
      const doc = buildVerified(dir, { type: 'call' });
      // point evidence outside
      write(dir, 'notes/evidence-b1.json', {
        schemaVersion: 'direct-basis-evidence/v1',
        relationType: 'call',
        fromEventId: 'e-from',
        toEventId: 'e-to',
        fromRecordRef: 'notes/from.json',
        toRecordRef: 'notes/to.json',
        experimentId: 'exp-1',
        observationRef: 'notes/observation.json',
      });
      doc.events[1].link.basis.evidenceRef = '../' + path.basename(secret) + '/file.json';
      const r = checkSidecarObject(doc, { caseDir: dir });
      assert.equal(linkOf(r).judged, 'unknown');
      assert.equal(r.verdict, 'unknown');
      // unit: resolveInCase rejects
      const rej = resolveInCase(dir, '../' + path.basename(secret) + '/file.json');
      assert.equal(rej.ok, false);
    } finally {
      fs.rmSync(secret, { recursive: true, force: true });
    }
  }));

test('R4 T11c: symlink out of case → unknown', () =>
  withDir((dir) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'oy01-out-'));
    try {
      fs.writeFileSync(path.join(outside, 'leak.json'), JSON.stringify({
        schemaVersion: 'direct-basis-evidence/v1',
        relationType: 'call',
        fromEventId: 'e-from',
        toEventId: 'e-to',
        fromRecordRef: 'notes/from.json',
        toRecordRef: 'notes/to.json',
        experimentId: 'exp-1',
        observationRef: 'notes/observation.json',
      }));
      const doc = buildVerified(dir, { type: 'call' });
      const linkPath = path.join(dir, 'notes', 'evil-link.json');
      fs.symlinkSync(path.join(outside, 'leak.json'), linkPath);
      doc.events[1].link.basis.evidenceRef = 'notes/evil-link.json';
      const r = checkSidecarObject(doc, { caseDir: dir });
      assert.equal(linkOf(r).judged, 'unknown');
      assert.equal(r.verdict, 'unknown');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }));

test('R4 T11d: case-local ..cache/file.json must NOT be rejected by .. prefix alone', () =>
  withDir((dir) => {
    const doc = buildVerified(dir, {
      type: 'call',
      fRef: '..cache/from.json',
      eRef: '..cache/to.json',
      fBody: { experimentId: 'exp-1' },
      eBody: { experimentId: 'exp-1' },
    });
    // also put B1/B2/B3 under normal notes — already done; endpoints under ..cache
    const okPath = resolveInCase(dir, '..cache/from.json');
    assert.equal(okPath.ok, true, '‥cache must be allowed');
    const r = checkSidecarObject(doc, { caseDir: dir });
    assert.equal(linkOf(r).judged, 'direct', r.problems.join(','));
    assert.equal(r.verdict, 'pass', r.problems.join(','));
  }));
