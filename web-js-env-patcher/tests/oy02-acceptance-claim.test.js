'use strict';
/**
 * TEST-OY02: 验收声明↔记录结构一致性（不改 validation.md 等级定义）
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const {
  checkClaimObject,
  parseCustomFormula,
  CLAIM_FIELD_TABLE,
  CUSTOM_FORMULA_KINDS,
  VERDICT,
} = require('../scripts/check_acceptance_claim.js');

function run(args) {
  const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'check_acceptance_claim.js'), ...args], {
    encoding: 'utf8',
    timeout: 15000,
  });
  return {
    code: r.status,
    out: r.stdout,
    err: r.stderr,
    data: r.stdout && args.includes('--json') ? JSON.parse(r.stdout) : null,
  };
}

function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oy02-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeLinkedFeedback(dir, consumptionId, sessionId, rel) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(
    abs,
    JSON.stringify({ accepted: true, consumptionId, sessionId }, null, 2)
  );
}


function baseL2Claim(overrides = {}) {
  const claim = {
    schemaVersion: 'acceptance-claim/v1',
    claimedLevel: 'L2',
    dimensions: {
      consumerAccepted: true,
      stability: true,
      authenticity: '未验证',
    },
    localEntryRef: 'result/run.mjs',
    resourceIdentityRef: 'notes/resource-manifest.json',
    artifactRefs: ['out/payload.bin'],
    formalPathVerified: true,
    customFormula: { kind: 'default-l2' },
    sessions: [
      { sessionId: 's1', fresh: true, refetchedResources: false, consumptionId: 'c1' },
      { sessionId: 's2', fresh: true, refetchedResources: true, consumptionId: 'c2' },
      { sessionId: 's3', fresh: true, refetchedResources: false, consumptionId: 'c3' },
    ],
    consumptions: [
      {
        id: 'c1',
        sessionId: 's1',
        artifactRef: 'out/payload.bin',
        feedback: { accepted: true, source: 'consumer', evidenceRef: 'notes/fb-c1.json' },
      },
      {
        id: 'c2',
        sessionId: 's2',
        artifactRef: 'out/payload.bin',
        feedback: { accepted: true, source: 'consumer', evidenceRef: 'notes/fb-c2.json' },
      },
      {
        id: 'c3',
        sessionId: 's3',
        artifactRef: 'out/payload.bin',
        feedback: { accepted: true, source: 'consumer', evidenceRef: 'notes/fb-c3.json' },
      },
    ],
  };
  return { ...claim, ...overrides, dimensions: { ...claim.dimensions, ...(overrides.dimensions || {}) } };
}

test('TEST-OY02 2.1: field table and formula whitelist are auditable', () => {
  assert.ok(CLAIM_FIELD_TABLE.schemaVersion);
  assert.ok(CLAIM_FIELD_TABLE.claimedLevel);
  assert.ok(CLAIM_FIELD_TABLE.dimensions);
  assert.ok(CLAIM_FIELD_TABLE.customFormula);
  assert.ok(CLAIM_FIELD_TABLE.l3Evidence);
  assert.deepEqual(Object.keys(CUSTOM_FORMULA_KINDS).sort(), ['default-l2', 'stability-threshold']);
  assert.equal(parseCustomFormula({ kind: 'default-l2' }).ok, true);
  assert.equal(parseCustomFormula('L2 if lucky').ok, false);
  assert.equal(parseCustomFormula({ kind: 'magic' }).verdict, VERDICT.UNKNOWN);
  // validation.md must remain the level authority — checker must not redefine it.
  const validation = fs.readFileSync(path.join(root, 'references', 'validation.md'), 'utf8');
  assert.match(validation, /默认完成标准为 L2/);
  assert.match(validation, /至少 \*\*3 个全新会话均被接受\*\*/);
});

test('TEST-OY02: no feedback but claim L2 / consumerAccepted → not pass', () => {
  const r = checkClaimObject(
    baseL2Claim({
      consumptions: [],
      sessions: [],
    })
  );
  assert.notEqual(r.verdict, VERDICT.PASS);
  assert.ok(
    r.problems.includes('consumerAccepted-true-without-explicit-feedback') ||
      r.problems.some((p) => p.includes('stability-fresh'))
  );
  assert.equal(r.provesAuthenticity, false);
});

test('TEST-OY02: accepted:true without evidenceRef → must not pass', () => {
  const claim = baseL2Claim({
    consumptions: [
      { id: 'c1', sessionId: 's1', artifactRef: 'out/payload.bin', feedback: { accepted: true, source: 'consumer' } },
      { id: 'c2', sessionId: 's2', artifactRef: 'out/payload.bin', feedback: { accepted: true, source: 'consumer', evidenceRef: '' } },
      {
        id: 'c3',
        sessionId: 's3',
        artifactRef: 'out/payload.bin',
        feedback: { accepted: true, source: 'consumer', evidenceRef: '   ' },
      },
    ],
  });
  const r = checkClaimObject(claim);
  assert.notEqual(r.verdict, VERDICT.PASS);
  assert.ok(r.problems.some((p) => p.includes('accepted-without-evidenceRef')));
  // Three-session shape alone must not pass when every accept lacks evidenceRef.
  assert.equal(r.ok, false);
});

test('TEST-OY02: same session counted fresh twice → reject', () => {
  const claim = baseL2Claim({
    sessions: [
      { sessionId: 's1', fresh: true, refetchedResources: true, consumptionId: 'c1' },
      { sessionId: 's1', fresh: true, refetchedResources: false, consumptionId: 'c2' },
      { sessionId: 's3', fresh: true, refetchedResources: false, consumptionId: 'c3' },
    ],
  });
  const r = checkClaimObject(claim);
  assert.equal(r.verdict, VERDICT.FAIL);
  assert.ok(r.problems.includes('duplicate-fresh-session:s1'));
});

test('TEST-OY02: three fresh + one refetch with feedback refs → structural L2 support', () => {
  const r = checkClaimObject(baseL2Claim());
  assert.equal(r.verdict, VERDICT.PASS);
  assert.equal(r.ok, true);
  assert.equal(r.provesAuthenticity, false);
  assert.ok(r.notes.includes('does-not-prove-authenticity'));
});

test('TEST-OY02: HTTP 200 / non-empty only → must not accept', () => {
  const r = checkClaimObject(
    baseL2Claim({
      sessions: [{ sessionId: 's1', fresh: true, refetchedResources: true, consumptionId: 'c1' }],
      consumptions: [
        {
          id: 'c1',
          sessionId: 's1',
          artifactRef: 'out/payload.bin',
          httpStatus: 200,
          bodyNonEmpty: true,
          freeTextNote: 'looks fine',
        },
      ],
    })
  );
  assert.notEqual(r.verdict, VERDICT.PASS);
  assert.equal(r.autoAcceptFromHttpOrNonEmpty, false);
  assert.ok(r.problems.some((p) => p.includes('http-or-nonempty-without-explicit-feedback')));
});

test('TEST-OY02: mixed success without formalPathVerified → not formal complete', () => {
  const r = checkClaimObject(baseL2Claim({ formalPathVerified: false }));
  assert.equal(r.verdict, VERDICT.FAIL);
  assert.ok(r.problems.includes('formalPathVerified-not-true'));
});

test('TEST-OY02: unparseable custom formula → unknown (not pass)', () => {
  const r = checkClaimObject(baseL2Claim({ customFormula: 'accept if vibe good' }));
  assert.equal(r.verdict, VERDICT.UNKNOWN);
  assert.ok(r.problems.includes('unparseable-formula-string'));
});

test('TEST-OY02: historical missing fields → insufficient-evidence (not auto logic-fail)', () => {
  const r = checkClaimObject({ goal: 'old note only' });
  assert.equal(r.verdict, VERDICT.INSUFFICIENT);
  assert.notEqual(r.verdict, VERDICT.FAIL);
});

test('TEST-OY02: CLI --strict + docs mention independent checker', () =>
  withDir((dir) => {
    const good = path.join(dir, 'good.json');
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(good, JSON.stringify(baseL2Claim()));
    fs.writeFileSync(
      bad,
      JSON.stringify(
        baseL2Claim({
          consumptions: [{ id: 'c1', httpStatus: 200, bodyNonEmpty: true }],
          sessions: [{ sessionId: 's1', fresh: true, refetchedResources: true, consumptionId: 'c1' }],
        })
      )
    );
    const ok = run(['--claim', good, '--strict', '--json']);
    assert.equal(ok.code, 0, ok.err);
    assert.equal(ok.data.verdict, VERDICT.PASS);
    const no = run(['--claim', bad, '--strict', '--json']);
    assert.equal(no.code, 1);
    assert.notEqual(no.data.verdict, VERDICT.PASS);

    const delivery = fs.readFileSync(path.join(root, 'references', 'records-and-delivery.md'), 'utf8');
    assert.match(delivery, /check_acceptance_claim/);
    assert.match(delivery, /l3Evidence|L3/);
    const tools = fs.readFileSync(path.join(root, 'references', 'tools.md'), 'utf8');
    assert.match(tools, /check_acceptance_claim\.js/);
    // Must not have rewritten validation level definitions in this change set via checker claims.
    assert.equal(ok.data.notes.includes('validation.md-L1-L2-L3-definitions-unchanged'), true);
  }));

test('TEST-OY02 R2: L3 with only L2 shape → not pass', () => {
  const r = checkClaimObject(baseL2Claim({ claimedLevel: 'L3' }));
  assert.notEqual(r.verdict, VERDICT.PASS);
  assert.ok(r.problems.includes('L3-missing-l3Evidence'));
});

test('TEST-OY02 R2: L3 window non-positive / unparseable → not pass', () => {
  const r = checkClaimObject(
    baseL2Claim({
      claimedLevel: 'L3',
      l3Evidence: {
        kind: 'sustained-window',
        windowStart: '2026-01-10T00:00:00Z',
        windowEnd: '2026-01-01T00:00:00Z',
        sessionIds: ['s1', 's2', 's3'],
        consumptionIds: ['c1', 'c2', 'c3'],
        feedbackEvidenceRefs: ['notes/fb-c1.json', 'notes/fb-c2.json', 'notes/fb-c3.json'],
      },
    })
  );
  assert.notEqual(r.verdict, VERDICT.PASS);
  assert.ok(r.problems.includes('L3-sustained-window-non-positive-or-unparseable'));
});

test('TEST-OY02 R2: L3 drift with same identity → not pass', () =>
  withDir((dir) => {
    fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'notes', 'res-a.json'), JSON.stringify({ sha256: 'same-hash' }));
    fs.writeFileSync(path.join(dir, 'notes', 'res-b.json'), JSON.stringify({ sha256: 'same-hash' }));
    for (const f of ['fb-c1.json', 'fb-c2.json', 'fb-c3.json']) {
      fs.writeFileSync(path.join(dir, 'notes', f), '{}');
    }
    const r = checkClaimObject(
      baseL2Claim({
        claimedLevel: 'L3',
        l3Evidence: {
          kind: 'resource-drift-retest',
          beforeResourceRef: 'notes/res-a.json',
          afterResourceRef: 'notes/res-b.json',
          retestConsumptionId: 'c2',
          retestFeedbackEvidenceRef: 'notes/fb-c2.json',
        },
      }),
      { caseDir: dir }
    );
    assert.notEqual(r.verdict, VERDICT.PASS);
    assert.ok(r.problems.includes('L3-drift-identities-not-distinguishable'));
  }));

test('TEST-OY02 R2: L3 refs non-empty but untied / missing → not pass', () =>
  withDir((dir) => {
    fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
    const untied = checkClaimObject(
      baseL2Claim({
        claimedLevel: 'L3',
        l3Evidence: {
          kind: 'sustained-window',
          windowDuration: 86400000,
          sessionIds: ['s1', 's2', 's3'],
          consumptionIds: ['c1', 'c2', 'c3'],
          feedbackEvidenceRefs: ['notes/fb-c1.json', 'notes/unrelated.json', 'notes/fb-c3.json'],
        },
      }),
      { caseDir: dir }
    );
    assert.notEqual(untied.verdict, VERDICT.PASS);
    assert.ok(untied.problems.some((p) => p.includes('L3-window-feedbackRef-not-tied')));

    // tied refs but files missing on disk
    const missing = checkClaimObject(
      baseL2Claim({
        claimedLevel: 'L3',
        l3Evidence: {
          kind: 'sustained-window',
          windowDuration: 86400000,
          sessionIds: ['s1', 's2', 's3'],
          consumptionIds: ['c1', 'c2', 'c3'],
          feedbackEvidenceRefs: ['notes/fb-c1.json', 'notes/fb-c2.json', 'notes/fb-c3.json'],
        },
      }),
      { caseDir: dir }
    );
    assert.notEqual(missing.verdict, VERDICT.PASS);
    assert.ok(missing.problems.some((p) => p.includes('L3-window-feedbackRef-missing') || p.includes('missing-feedback-evidenceRef')));
  }));

test('TEST-OY02 R2: L3 verifiable sustained-window with case-dir → structural pass', () =>
  withDir((dir) => {
    fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'result'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'result', 'run.mjs'), 'export {}\n');
    fs.writeFileSync(path.join(dir, 'notes', 'resource-manifest.json'), '{"resources":[]}');
    writeLinkedFeedback(dir, 'c1', 's1', 'notes/fb-c1.json');
    writeLinkedFeedback(dir, 'c2', 's2', 'notes/fb-c2.json');
    writeLinkedFeedback(dir, 'c3', 's3', 'notes/fb-c3.json');
    const claim = baseL2Claim({
      claimedLevel: 'L3',
      l3Evidence: {
        kind: 'sustained-window',
        windowStart: '2026-01-01T00:00:00Z',
        windowEnd: '2026-01-08T00:00:00Z',
        sessionIds: ['s1', 's2', 's3'],
        consumptionIds: ['c1', 'c2', 'c3'],
        feedbackEvidenceRefs: ['notes/fb-c1.json', 'notes/fb-c2.json', 'notes/fb-c3.json'],
      },
    });
    const noDir = checkClaimObject(claim);
    assert.notEqual(noDir.verdict, VERDICT.PASS);
    assert.ok(noDir.problems.includes('L3-requires-case-dir-to-verify-refs'));

    const r = checkClaimObject(claim, { caseDir: dir });
    assert.equal(r.verdict, VERDICT.PASS, r.problems.join(','));
    assert.equal(r.ok, true);
    assert.equal(r.provesAuthenticity, false);
    assert.ok(r.notes.includes('L3-sustained-window-checked'));
    assert.ok(r.notes.includes('L3-feedback-content-linked'));
  }));

test('TEST-OY02 R2: L3 verifiable resource-drift-retest → structural pass', () =>
  withDir((dir) => {
    fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'result'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'result', 'run.mjs'), 'export {}\n');
    fs.writeFileSync(path.join(dir, 'notes', 'resource-manifest.json'), '{"resources":[]}');
    fs.writeFileSync(path.join(dir, 'notes', 'res-before.json'), JSON.stringify({ sha256: 'hash-before' }));
    fs.writeFileSync(path.join(dir, 'notes', 'res-after.json'), JSON.stringify({ sha256: 'hash-after' }));
    writeLinkedFeedback(dir, 'c1', 's1', 'notes/fb-c1.json');
    writeLinkedFeedback(dir, 'c2', 's2', 'notes/fb-c2.json');
    writeLinkedFeedback(dir, 'c3', 's3', 'notes/fb-c3.json');
    const r = checkClaimObject(
      baseL2Claim({
        claimedLevel: 'L3',
        l3Evidence: {
          kind: 'resource-drift-retest',
          beforeResourceRef: 'notes/res-before.json',
          afterResourceRef: 'notes/res-after.json',
          retestConsumptionId: 'c2',
          retestFeedbackEvidenceRef: 'notes/fb-c2.json',
        },
      }),
      { caseDir: dir }
    );
    assert.equal(r.verdict, VERDICT.PASS, r.problems.join(','));
    assert.equal(r.provesAuthenticity, false);
    assert.ok(r.notes.includes('L3-feedback-content-linked'));
  }));

function baseL1Claim(overrides = {}) {
  const claim = {
    schemaVersion: 'acceptance-claim/v1',
    claimedLevel: 'L1',
    dimensions: {
      consumerAccepted: true,
      stability: false,
      authenticity: '未验证',
    },
    localEntryRef: 'result/run.mjs',
    consumptions: [
      {
        id: 'c1',
        sessionId: 's1',
        artifactRef: 'out/payload.bin',
        feedback: { accepted: true, source: 'consumer', evidenceRef: 'notes/fb-c1.json' },
      },
    ],
  };
  return { ...claim, ...overrides, dimensions: { ...claim.dimensions, ...(overrides.dimensions || {}) } };
}

test('TEST-OY02 R3: L1 + consumerAccepted:false + explicit accept → fail', () => {
  const r = checkClaimObject(
    baseL1Claim({
      dimensions: { consumerAccepted: false, stability: false, authenticity: '未验证' },
    })
  );
  assert.equal(r.verdict, VERDICT.FAIL);
  assert.notEqual(r.verdict, VERDICT.PASS);
  assert.notEqual(r.verdict, VERDICT.INSUFFICIENT);
  assert.ok(r.problems.includes('consumerAccepted-false-but-explicit-accepts-present'));
  assert.ok(r.problems.includes('L1-consumerAccepted-inconsistent-with-accept-records'));
});

test('TEST-OY02 R3: consumerAccepted:false + explicit accepts (any level) → fail', () => {
  const r = checkClaimObject(
    baseL2Claim({
      dimensions: { consumerAccepted: false, stability: true, authenticity: '未验证' },
    })
  );
  assert.equal(r.verdict, VERDICT.FAIL);
  assert.ok(r.problems.includes('consumerAccepted-false-but-explicit-accepts-present'));
});

test('TEST-OY02 R3: L1 + consumerAccepted:true + one explicit accept → structural pass', () => {
  const r = checkClaimObject(baseL1Claim());
  assert.equal(r.verdict, VERDICT.PASS, r.problems.join(','));
  assert.equal(r.provesAuthenticity, false);
});

test('TEST-OY02 R3: L1 + consumerAccepted:false + no accepts → consistent (not contradiction-fail)', () => {
  const r = checkClaimObject(
    baseL1Claim({
      dimensions: { consumerAccepted: false, stability: false, authenticity: '未验证' },
      consumptions: [],
      sessions: [],
    })
  );
  assert.notEqual(r.verdict, VERDICT.PASS); // may be insufficient for other L1 delivery reasons
  assert.ok(!r.problems.includes('consumerAccepted-false-but-explicit-accepts-present'));
  assert.ok(!r.problems.includes('L1-consumerAccepted-inconsistent-with-accept-records'));
});


test('TEST-OY02 S1-a: sustained-window feedback {} / missing fields → not pass', () =>
  withDir((dir) => {
    fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'result'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'result', 'run.mjs'), 'export {}\n');
    fs.writeFileSync(path.join(dir, 'notes', 'resource-manifest.json'), '{"resources":[]}');
    for (const f of ['fb-c1.json', 'fb-c2.json', 'fb-c3.json']) {
      fs.writeFileSync(path.join(dir, 'notes', f), '{}');
    }
    const r = checkClaimObject(
      baseL2Claim({
        claimedLevel: 'L3',
        l3Evidence: {
          kind: 'sustained-window',
          windowDuration: 86400000,
          sessionIds: ['s1', 's2', 's3'],
          consumptionIds: ['c1', 'c2', 'c3'],
          feedbackEvidenceRefs: ['notes/fb-c1.json', 'notes/fb-c2.json', 'notes/fb-c3.json'],
        },
      }),
      { caseDir: dir }
    );
    assert.notEqual(r.verdict, VERDICT.PASS);
    assert.ok(r.problems.some((p) => /accepted-not-true|missing-or-empty-consumptionId/.test(p)));
  }));

test('TEST-OY02 S1-b: sustained-window feedback content mismatched → not pass', () =>
  withDir((dir) => {
    fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'result'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'result', 'run.mjs'), 'export {}\n');
    fs.writeFileSync(path.join(dir, 'notes', 'resource-manifest.json'), '{"resources":[]}');
    writeLinkedFeedback(dir, 'c1', 's1', 'notes/fb-c1.json');
    writeLinkedFeedback(dir, 'c9', 's9', 'notes/fb-c2.json'); // wrong ids
    writeLinkedFeedback(dir, 'c3', 's3', 'notes/fb-c3.json');
    const r = checkClaimObject(
      baseL2Claim({
        claimedLevel: 'L3',
        l3Evidence: {
          kind: 'sustained-window',
          windowDuration: 86400000,
          sessionIds: ['s1', 's2', 's3'],
          consumptionIds: ['c1', 'c2', 'c3'],
          feedbackEvidenceRefs: ['notes/fb-c1.json', 'notes/fb-c2.json', 'notes/fb-c3.json'],
        },
      }),
      { caseDir: dir }
    );
    assert.notEqual(r.verdict, VERDICT.PASS);
    assert.ok(r.problems.some((p) => p.includes('consumptionId-mismatch') || p.includes('sessionId')));
  }));

test('TEST-OY02 S1-c: drift retest feedback empty / unlinked → not pass', () =>
  withDir((dir) => {
    fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'result'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'result', 'run.mjs'), 'export {}\n');
    fs.writeFileSync(path.join(dir, 'notes', 'resource-manifest.json'), '{"resources":[]}');
    fs.writeFileSync(path.join(dir, 'notes', 'res-before.json'), JSON.stringify({ sha256: 'hash-before' }));
    fs.writeFileSync(path.join(dir, 'notes', 'res-after.json'), JSON.stringify({ sha256: 'hash-after' }));
    writeLinkedFeedback(dir, 'c1', 's1', 'notes/fb-c1.json');
    fs.writeFileSync(path.join(dir, 'notes', 'fb-c2.json'), '{}');
    writeLinkedFeedback(dir, 'c3', 's3', 'notes/fb-c3.json');
    const r = checkClaimObject(
      baseL2Claim({
        claimedLevel: 'L3',
        l3Evidence: {
          kind: 'resource-drift-retest',
          beforeResourceRef: 'notes/res-before.json',
          afterResourceRef: 'notes/res-after.json',
          retestConsumptionId: 'c2',
          retestFeedbackEvidenceRef: 'notes/fb-c2.json',
        },
      }),
      { caseDir: dir }
    );
    assert.notEqual(r.verdict, VERDICT.PASS);
    assert.ok(r.problems.some((p) => /L3-drift-retest-feedback:.*accepted-not-true|missing-or-empty/.test(p)));
  }));

test('TEST-OY02 S1-d: window + drift content one-to-one → structural pass', () =>
  withDir((dir) => {
    fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'result'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'result', 'run.mjs'), 'export {}\n');
    fs.writeFileSync(path.join(dir, 'notes', 'resource-manifest.json'), '{"resources":[]}');
    writeLinkedFeedback(dir, 'c1', 's1', 'notes/fb-c1.json');
    writeLinkedFeedback(dir, 'c2', 's2', 'notes/fb-c2.json');
    writeLinkedFeedback(dir, 'c3', 's3', 'notes/fb-c3.json');
    fs.writeFileSync(path.join(dir, 'notes', 'res-before.json'), JSON.stringify({ sha256: 'hash-before' }));
    fs.writeFileSync(path.join(dir, 'notes', 'res-after.json'), JSON.stringify({ sha256: 'hash-after' }));

    const win = checkClaimObject(
      baseL2Claim({
        claimedLevel: 'L3',
        l3Evidence: {
          kind: 'sustained-window',
          windowDuration: 604800000,
          sessionIds: ['s1', 's2', 's3'],
          consumptionIds: ['c1', 'c2', 'c3'],
          feedbackEvidenceRefs: ['notes/fb-c1.json', 'notes/fb-c2.json', 'notes/fb-c3.json'],
        },
      }),
      { caseDir: dir }
    );
    assert.equal(win.verdict, VERDICT.PASS, win.problems.join(','));
    assert.equal(win.provesAuthenticity, false);

    const drift = checkClaimObject(
      baseL2Claim({
        claimedLevel: 'L3',
        l3Evidence: {
          kind: 'resource-drift-retest',
          beforeResourceRef: 'notes/res-before.json',
          afterResourceRef: 'notes/res-after.json',
          retestConsumptionId: 'c2',
          retestFeedbackEvidenceRef: 'notes/fb-c2.json',
        },
      }),
      { caseDir: dir }
    );
    assert.equal(drift.verdict, VERDICT.PASS, drift.problems.join(','));
    assert.equal(drift.provesAuthenticity, false);
  }));

test('TEST-OY02 S1-e: two consumptions share one evidenceRef → not pass (Q2)', () =>
  withDir((dir) => {
    fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'result'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'result', 'run.mjs'), 'export {}\n');
    fs.writeFileSync(path.join(dir, 'notes', 'resource-manifest.json'), '{"resources":[]}');
    // c1 and c2 share notes/fb-shared.json
    writeLinkedFeedback(dir, 'c1', 's1', 'notes/fb-shared.json');
    writeLinkedFeedback(dir, 'c3', 's3', 'notes/fb-c3.json');
    const claim = baseL2Claim({
      claimedLevel: 'L3',
      consumptions: [
        {
          id: 'c1',
          sessionId: 's1',
          artifactRef: 'out/payload.bin',
          feedback: { accepted: true, source: 'consumer', evidenceRef: 'notes/fb-shared.json' },
        },
        {
          id: 'c2',
          sessionId: 's2',
          artifactRef: 'out/payload.bin',
          feedback: { accepted: true, source: 'consumer', evidenceRef: 'notes/fb-shared.json' },
        },
        {
          id: 'c3',
          sessionId: 's3',
          artifactRef: 'out/payload.bin',
          feedback: { accepted: true, source: 'consumer', evidenceRef: 'notes/fb-c3.json' },
        },
      ],
      l3Evidence: {
        kind: 'sustained-window',
        windowDuration: 86400000,
        sessionIds: ['s1', 's2', 's3'],
        consumptionIds: ['c1', 'c2', 'c3'],
        feedbackEvidenceRefs: ['notes/fb-shared.json', 'notes/fb-c3.json'],
      },
    });
    const r = checkClaimObject(claim, { caseDir: dir });
    assert.notEqual(r.verdict, VERDICT.PASS);
    assert.ok(r.problems.some((p) => p.includes('L3-feedback-shared-ref-cannot-cover')));
  }));


function l3CaseScaffold(dir) {
  fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'result'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'result', 'run.mjs'), 'export {}\n');
  fs.writeFileSync(path.join(dir, 'notes', 'resource-manifest.json'), '{"resources":[]}');
  writeLinkedFeedback(dir, 'c1', 's1', 'notes/fb-c1.json');
  writeLinkedFeedback(dir, 'c2', 's2', 'notes/fb-c2.json');
  writeLinkedFeedback(dir, 'c3', 's3', 'notes/fb-c3.json');
  fs.writeFileSync(path.join(dir, 'notes', 'res-before.json'), JSON.stringify({ sha256: 'hash-before' }));
  fs.writeFileSync(path.join(dir, 'notes', 'res-after.json'), JSON.stringify({ sha256: 'hash-after' }));
}

function claimWithConsumptionSessionPatch(patchC2Session) {
  const claim = baseL2Claim({
    claimedLevel: 'L3',
    l3Evidence: {
      kind: 'sustained-window',
      windowDuration: 86400000,
      sessionIds: ['s1', 's2', 's3'],
      consumptionIds: ['c1', 'c2', 'c3'],
      feedbackEvidenceRefs: ['notes/fb-c1.json', 'notes/fb-c2.json', 'notes/fb-c3.json'],
    },
  });
  const c2 = claim.consumptions.find((c) => c.id === 'c2');
  if (patchC2Session === 'delete') delete c2.sessionId;
  else c2.sessionId = patchC2Session;
  return claim;
}

function driftClaimWithConsumptionSessionPatch(patchC2Session) {
  const claim = baseL2Claim({
    claimedLevel: 'L3',
    l3Evidence: {
      kind: 'resource-drift-retest',
      beforeResourceRef: 'notes/res-before.json',
      afterResourceRef: 'notes/res-after.json',
      retestConsumptionId: 'c2',
      retestFeedbackEvidenceRef: 'notes/fb-c2.json',
    },
  });
  const c2 = claim.consumptions.find((c) => c.id === 'c2');
  if (patchC2Session === 'delete') delete c2.sessionId;
  else c2.sessionId = patchC2Session;
  return claim;
}

test('TEST-OY02 T1-a: window consumption missing sessionId → not pass (table/feedback still have s2)', () =>
  withDir((dir) => {
    l3CaseScaffold(dir);
    const r = checkClaimObject(claimWithConsumptionSessionPatch('delete'), { caseDir: dir });
    assert.notEqual(r.verdict, VERDICT.PASS);
    assert.ok(r.problems.some((p) => p.includes('consumption-sessionId-missing-or-empty')));
  }));

test('TEST-OY02 T1-b: window consumption sessionId:null → not pass', () =>
  withDir((dir) => {
    l3CaseScaffold(dir);
    const r = checkClaimObject(claimWithConsumptionSessionPatch(null), { caseDir: dir });
    assert.notEqual(r.verdict, VERDICT.PASS);
    assert.ok(r.problems.some((p) => p.includes('consumption-sessionId-missing-or-empty')));
  }));

test('TEST-OY02 T1-c: drift consumption missing sessionId → not pass', () =>
  withDir((dir) => {
    l3CaseScaffold(dir);
    const r = checkClaimObject(driftClaimWithConsumptionSessionPatch('delete'), { caseDir: dir });
    assert.notEqual(r.verdict, VERDICT.PASS);
    assert.ok(r.problems.some((p) => p.includes('consumption-sessionId-missing-or-empty')));
  }));

test('TEST-OY02 T1-d: drift consumption sessionId:null → not pass', () =>
  withDir((dir) => {
    l3CaseScaffold(dir);
    const r = checkClaimObject(driftClaimWithConsumptionSessionPatch(null), { caseDir: dir });
    assert.notEqual(r.verdict, VERDICT.PASS);
    assert.ok(r.problems.some((p) => p.includes('consumption-sessionId-missing-or-empty')));
  }));
