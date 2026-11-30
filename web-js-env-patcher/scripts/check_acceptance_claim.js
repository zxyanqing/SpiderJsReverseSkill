#!/usr/bin/env node
'use strict';

/**
 * OY02: check structural consistency between an acceptance *claim* and recorded
 * consumption evidence. Does NOT rewrite validation.md L1/L2/L3 definitions.
 * Does NOT prove evidence authenticity. Does NOT auto-accept from HTTP/non-empty/free text.
 */

const fs = require('fs');
const path = require('path');

/** Optional claim field table (auditable; step 2.1). */
const CLAIM_FIELD_TABLE = Object.freeze({
  schemaVersion: { required: true, meaning: 'must be acceptance-claim/v1' },
  claimedLevel: { required: true, meaning: 'L1 | L2 | L3 (labels from validation.md; not redefined here)' },
  dimensions: {
    required: true,
    fields: {
      consumerAccepted: 'boolean claim; must match explicit accepts (true↔≥1 evidenceRef; false↔none); contradiction → fail (R3)',
      stability: 'boolean claim for multi-session stability',
      authenticity: '已验证 | 未验证 | 不适用 (independent; never inferred)',
    },
  },
  localEntryRef: { required: false, meaning: 'path/id of local entry used' },
  resourceIdentityRef: { required: false, meaning: 'path to resource identity / manifest' },
  artifactRefs: { required: false, meaning: 'artifact ids/paths referenced by consumptions' },
  sessions: {
    required: false,
    itemFields: {
      sessionId: 'stable session id',
      fresh: 'true only for a new session (not a repeat of the same id)',
      refetchedResources: 'true if this accepted session used then-refetched resources',
      consumptionId: 'links to consumptions[].id',
    },
  },
  consumptions: {
    required: false,
    itemFields: {
      id: 'consumption action id',
      sessionId: 'required non-empty string for L3 feedback content link (T1); must === feedback.sessionId; never filled from sessions[]',
      artifactRef: 'artifact consumed',
      feedback: {
        accepted: 'explicit boolean from consumer feedback record',
        source: 'feedback record kind/label',
        evidenceRef: 'required non-empty string when accepted===true (else not counted)',
      },
      httpStatus: 'diagnostic only — never auto-accepts',
      bodyNonEmpty: 'diagnostic only — never auto-accepts',
      freeTextNote: 'diagnostic only — never auto-accepts',
    },
  },
  formalPathVerified: { required: false, meaning: 'true only when formal (non-stub) path verified' },
  customFormula: {
    required: false,
    meaning: 'structured formula only; see CUSTOM_FORMULA_KINDS; else → unknown',
  },
  l3Evidence: {
    required: false,
    meaning:
      'required when claimedLevel=L3; kind sustained-window | resource-drift-retest; description-only insufficient; feedback files must content-link (S1/Q1/Q2)',
    kinds: {
      'sustained-window':
        'positive-duration window + sessionIds/consumptionIds/feedbackEvidenceRefs; each feedback JSON object accepted===true with matching consumptionId/sessionId in window scope; one file↔one consumption',
      'resource-drift-retest':
        'distinguishable before/after resource identity + retest consumption/feedback; retest feedback content must match retest consumption/session (S1)',
    },
  },
});

/** Structured custom-formula whitelist (unlisted / malformed → unknown). */
const CUSTOM_FORMULA_KINDS = Object.freeze({
  'default-l2': {
    fields: {},
    meaning: 'use validation.md default: ≥3 fresh accepted sessions + ≥1 refetch',
  },
  'stability-threshold': {
    fields: {
      minFreshSessionsAccepted: 'positive integer',
      minRefetchAccepted: 'non-negative integer',
    },
    meaning: 'custom counts; still require explicit feedback.accepted===true',
  },
});

const VERDICT = Object.freeze({
  PASS: 'pass',
  FAIL: 'fail',
  UNKNOWN: 'unknown',
  INSUFFICIENT: 'insufficient-evidence',
});

function parseArgs(argv) {
  const args = { claim: '', caseDir: '', strict: false, json: false, markdown: false, help: false };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--claim') args.claim = argv[++i] || '';
    else if (arg === '--case-dir' || arg === '--dir' || arg === '-d') args.caseDir = argv[++i] || '';
    else if (arg === '--strict') args.strict = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--markdown') args.markdown = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  if (!args.json && !args.markdown) args.markdown = true;
  return args;
}

function usage() {
  return `用法：
  node scripts/check_acceptance_claim.js --claim acceptance-claim.json --json
  node scripts/check_acceptance_claim.js --claim acceptance-claim.json --case-dir case --strict --json

核对验收*声明*与消费记录的结构一致性（OY02）。
- 接受只认 consumptions[].feedback.accepted===true 且 evidenceRef 非空字符串
- HTTP 状态／非空字段／自由文本不得自动判接受
- 不证明材料真实；无法判定 → 未知／证据不足（不得默认通过）
- L3 须结构化 l3Evidence＋可核关联引用；反馈内容关联须消费自带非空 sessionId 且与反馈精确相等（禁 session 表补齐）；空 {}／共 ref 不足
- 维度与反馈明确矛盾（如 consumerAccepted:false 却有明确接受）→ fail；L1 维度须与是否有明确接受一致
- 不修改 validation.md 的 L1／L2／L3 定义`;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function parseCustomFormula(formula) {
  if (formula == null || formula === '') {
    return { ok: true, formula: { kind: 'default-l2' }, inferredDefault: true };
  }
  if (typeof formula === 'string') {
    return { ok: false, reason: 'unparseable-formula-string', verdict: VERDICT.UNKNOWN };
  }
  if (!isPlainObject(formula) || typeof formula.kind !== 'string') {
    return { ok: false, reason: 'unparseable-formula-shape', verdict: VERDICT.UNKNOWN };
  }
  const spec = CUSTOM_FORMULA_KINDS[formula.kind];
  if (!spec) {
    return { ok: false, reason: 'unknown-formula-kind', verdict: VERDICT.UNKNOWN };
  }
  if (formula.kind === 'default-l2') {
    return { ok: true, formula: { kind: 'default-l2' } };
  }
  if (formula.kind === 'stability-threshold') {
    const minFresh = formula.minFreshSessionsAccepted;
    const minRefetch = formula.minRefetchAccepted;
    if (!Number.isInteger(minFresh) || minFresh < 1) {
      return { ok: false, reason: 'invalid-minFreshSessionsAccepted', verdict: VERDICT.UNKNOWN };
    }
    if (!Number.isInteger(minRefetch) || minRefetch < 0) {
      return { ok: false, reason: 'invalid-minRefetchAccepted', verdict: VERDICT.UNKNOWN };
    }
    return {
      ok: true,
      formula: {
        kind: 'stability-threshold',
        minFreshSessionsAccepted: minFresh,
        minRefetchAccepted: minRefetch,
      },
    };
  }
  return { ok: false, reason: 'unparseable-formula', verdict: VERDICT.UNKNOWN };
}

function hasEvidenceRef(fb) {
  return isPlainObject(fb) && typeof fb.evidenceRef === 'string' && fb.evidenceRef.trim() !== '';
}

/** Explicit accept = accepted===true AND non-empty evidenceRef (A/C: feedback alone is not enough). */
function explicitAcceptedConsumptions(consumptions) {
  const out = [];
  for (const c of consumptions || []) {
    if (!isPlainObject(c)) continue;
    const fb = c.feedback;
    if (isPlainObject(fb) && fb.accepted === true && hasEvidenceRef(fb)) {
      out.push(c);
    }
  }
  return out;
}

function acceptedWithoutEvidenceRef(consumptions) {
  const out = [];
  for (const c of consumptions || []) {
    if (!isPlainObject(c)) continue;
    const fb = c.feedback;
    if (isPlainObject(fb) && fb.accepted === true && !hasEvidenceRef(fb)) out.push(c);
  }
  return out;
}

function hasOnlyHttpOrNonEmptySignals(consumption) {
  if (!isPlainObject(consumption)) return false;
  const fb = consumption.feedback;
  const hasExplicit = isPlainObject(fb) && typeof fb.accepted === 'boolean';
  if (hasExplicit) return false;
  return (
    consumption.httpStatus != null ||
    consumption.bodyNonEmpty === true ||
    (typeof consumption.freeTextNote === 'string' && consumption.freeTextNote.length > 0)
  );
}

function resolveRef(caseDir, ref) {
  if (!caseDir || ref == null || ref === '') return { checked: false };
  const abs = path.isAbsolute(ref) ? ref : path.join(caseDir, ref);
  return { checked: true, abs, exists: fs.existsSync(abs) };
}

function parseTimeMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return t;
  }
  return null;
}

function readResourceIdentity(caseDir, ref) {
  const r = resolveRef(caseDir, ref);
  if (!r.checked || !r.exists) return { ok: false, reason: 'missing' };
  try {
    const raw = fs.readFileSync(r.abs, 'utf8');
    const j = JSON.parse(raw);
    const id =
      (typeof j.sha256 === 'string' && j.sha256) ||
      (typeof j.contentIdentity === 'string' && j.contentIdentity) ||
      (typeof j.identity === 'string' && j.identity) ||
      (isPlainObject(j.identity) && typeof j.identity.sha256 === 'string' && j.identity.sha256) ||
      null;
    if (!id) return { ok: false, reason: 'no-identity-field' };
    return { ok: true, identity: id };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}

function readFeedbackObject(caseDir, ref) {
  const r = resolveRef(caseDir, ref);
  if (!r.checked || !r.exists) return { ok: false, reason: 'missing' };
  try {
    const raw = fs.readFileSync(r.abs, 'utf8');
    const j = JSON.parse(raw);
    if (!isPlainObject(j)) return { ok: false, reason: 'not-object' };
    return { ok: true, value: j };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}

/**
 * S1/Q1 + T1/08: feedback binds to one consumption; consumption.sessionId must be non-empty and === feedback.sessionId.
 * Never fill consumption sessionId from sessions[]. Does not prove authenticity.
 */
function verifyL3FeedbackContent(fb, consumption, sessionScope, tag, problems, setVerdict) {
  if (!isPlainObject(fb)) {
    problems.push(`${tag}:feedback-not-object`);
    setVerdict(VERDICT.INSUFFICIENT);
    return false;
  }
  if (fb.accepted !== true) {
    problems.push(`${tag}:accepted-not-true`);
    setVerdict(VERDICT.INSUFFICIENT);
    return false;
  }
  if (typeof fb.consumptionId !== 'string' || fb.consumptionId.trim() === '') {
    problems.push(`${tag}:missing-or-empty-consumptionId`);
    setVerdict(VERDICT.INSUFFICIENT);
    return false;
  }
  if (typeof fb.sessionId !== 'string' || fb.sessionId.trim() === '') {
    problems.push(`${tag}:missing-or-empty-sessionId`);
    setVerdict(VERDICT.INSUFFICIENT);
    return false;
  }
  if (fb.consumptionId !== consumption.id) {
    problems.push(`${tag}:consumptionId-mismatch:${fb.consumptionId}`);
    setVerdict(VERDICT.INSUFFICIENT);
    return false;
  }
  // T1/08: consumption must carry its own non-empty sessionId — never skip, never fill from sessions[].
  if (typeof consumption.sessionId !== 'string' || consumption.sessionId.trim() === '') {
    problems.push(`${tag}:consumption-sessionId-missing-or-empty`);
    setVerdict(VERDICT.INSUFFICIENT);
    return false;
  }
  if (fb.sessionId !== consumption.sessionId) {
    problems.push(`${tag}:sessionId-mismatch-consumption:${fb.sessionId}`);
    setVerdict(VERDICT.INSUFFICIENT);
    return false;
  }
  if (!sessionScope.has(fb.sessionId)) {
    problems.push(`${tag}:sessionId-not-in-L3-scope:${fb.sessionId}`);
    setVerdict(VERDICT.INSUFFICIENT);
    return false;
  }
  return true;
}

/**
 * Group consumptions by evidenceRef; shared ref with single-value consumptionId cannot cover all (S1/Q2).
 */
function findSharedEvidenceRefs(consumptions) {
  const byRef = new Map();
  for (const c of consumptions) {
    if (!c || !c.feedback || typeof c.feedback.evidenceRef !== 'string') continue;
    const ref = c.feedback.evidenceRef;
    if (!byRef.has(ref)) byRef.set(ref, []);
    byRef.get(ref).push(c);
  }
  const shared = [];
  for (const [ref, list] of byRef) {
    if (list.length > 1) shared.push({ ref, consumptions: list });
  }
  return shared;
}

/**
 * R2 + S1: L3 needs structured sustained-window or resource-drift-retest evidence,
 * with refs associated to claimed sessions/consumptions AND feedback file content linked (Q1/Q2).
 * Description-only / empty {} / existence-only is insufficient.
 * Without --case-dir, cannot verify on-disk refs → unknown/insufficient (never pass).
 */
function evaluateL3Evidence(claim, accepted, sessions, caseDir, problems, setVerdict, notes) {
  const ev = claim.l3Evidence;
  if (ev == null) {
    problems.push('L3-missing-l3Evidence');
    setVerdict(VERDICT.INSUFFICIENT);
    notes.push('L3 requires structured l3Evidence beyond L2 session counts');
    return;
  }
  if (typeof ev === 'string' || !isPlainObject(ev)) {
    problems.push('L3-l3Evidence-not-structured');
    setVerdict(VERDICT.UNKNOWN);
    notes.push('description-only l3Evidence is not evidence');
    return;
  }

  const acceptedIds = new Set(accepted.map((c) => c.id));
  const sessionById = new Map(
    (sessions || []).filter((s) => s && s.sessionId != null).map((s) => [s.sessionId, s])
  );
  const acceptedEvidenceRefs = new Set(
    accepted.map((c) => c.feedback && c.feedback.evidenceRef).filter((x) => typeof x === 'string' && x.trim())
  );

  const requireCaseDir = () => {
    if (!caseDir) {
      problems.push('L3-requires-case-dir-to-verify-refs');
      setVerdict(VERDICT.UNKNOWN);
      notes.push('without --case-dir L3 refs cannot be verified → unknown');
      return false;
    }
    return true;
  };

  const associateIds = (ids, kind) => {
    if (!Array.isArray(ids) || ids.length === 0) {
      problems.push(`L3-${kind}-missing-associated-ids`);
      setVerdict(VERDICT.INSUFFICIENT);
      return false;
    }
    return true;
  };

  if (ev.kind === 'sustained-window') {
    let durationOk = false;
    const start = parseTimeMs(ev.windowStart);
    const end = parseTimeMs(ev.windowEnd);
    if (start != null && end != null && end > start) durationOk = true;
    if (typeof ev.windowDuration === 'number' && Number.isFinite(ev.windowDuration) && ev.windowDuration > 0) {
      durationOk = true;
    }
    if (!durationOk) {
      problems.push('L3-sustained-window-non-positive-or-unparseable');
      setVerdict(VERDICT.INSUFFICIENT);
      return;
    }

    if (!associateIds(ev.sessionIds, 'window-sessionIds')) return;
    if (!associateIds(ev.consumptionIds, 'window-consumptionIds')) return;
    if (!associateIds(ev.feedbackEvidenceRefs, 'window-feedbackEvidenceRefs')) return;

    for (const sid of ev.sessionIds) {
      const s = sessionById.get(sid);
      if (!s || s.fresh !== true || !acceptedIds.has(s.consumptionId)) {
        problems.push(`L3-window-session-not-tied:${sid}`);
        setVerdict(VERDICT.INSUFFICIENT);
      }
    }
    for (const cid of ev.consumptionIds) {
      if (!acceptedIds.has(cid)) {
        problems.push(`L3-window-consumption-not-accepted:${cid}`);
        setVerdict(VERDICT.INSUFFICIENT);
      }
    }
    for (const ref of ev.feedbackEvidenceRefs) {
      if (typeof ref !== 'string' || !ref.trim() || !acceptedEvidenceRefs.has(ref)) {
        problems.push(`L3-window-feedbackRef-not-tied:${ref}`);
        setVerdict(VERDICT.INSUFFICIENT);
      }
    }

    if (!requireCaseDir()) return;

    const windowConsumptions = accepted.filter((c) => ev.consumptionIds.includes(c.id));
    const shared = findSharedEvidenceRefs(windowConsumptions);
    for (const s of shared) {
      problems.push(`L3-feedback-shared-ref-cannot-cover:${s.ref}`);
      setVerdict(VERDICT.INSUFFICIENT);
      notes.push('Q2: single-value consumptionId cannot cover multiple consumptions sharing one evidenceRef');
    }

    const sessionScope = new Set(ev.sessionIds);
    const covered = new Set();

    for (const ref of ev.feedbackEvidenceRefs) {
      const r = resolveRef(caseDir, ref);
      if (!r.exists) {
        problems.push(`L3-window-feedbackRef-missing:${ref}`);
        setVerdict(VERDICT.INSUFFICIENT);
        continue;
      }
      const owners = windowConsumptions.filter(
        (c) => c.feedback && c.feedback.evidenceRef === ref
      );
      if (owners.length > 1) {
        // already flagged by shared; skip content bind
        continue;
      }
      if (owners.length === 0) {
        problems.push(`L3-window-feedbackRef-no-owner-in-window:${ref}`);
        setVerdict(VERDICT.INSUFFICIENT);
        continue;
      }
      const target = owners[0];
      const parsed = readFeedbackObject(caseDir, ref);
      if (!parsed.ok) {
        problems.push(`L3-window-feedback-unreadable:${ref}:${parsed.reason}`);
        setVerdict(VERDICT.INSUFFICIENT);
        continue;
      }
      const tag = `L3-window-feedback:${ref}`;
      if (verifyL3FeedbackContent(parsed.value, target, sessionScope, tag, problems, setVerdict)) {
        covered.add(target.id);
      }
    }

    for (const cid of ev.consumptionIds) {
      if (!covered.has(cid)) {
        problems.push(`L3-window-consumption-feedback-content-unverified:${cid}`);
        setVerdict(VERDICT.INSUFFICIENT);
      }
    }

    notes.push('L3-sustained-window-checked');
    notes.push('L3-feedback-content-linked');
    return;
  }

  if (ev.kind === 'resource-drift-retest') {
    const beforeRef = ev.beforeResourceRef;
    const afterRef = ev.afterResourceRef;
    if (typeof beforeRef !== 'string' || !beforeRef.trim() || typeof afterRef !== 'string' || !afterRef.trim()) {
      problems.push('L3-drift-missing-resource-refs');
      setVerdict(VERDICT.INSUFFICIENT);
      return;
    }

    let beforeId = typeof ev.beforeIdentity === 'string' ? ev.beforeIdentity.trim() : '';
    let afterId = typeof ev.afterIdentity === 'string' ? ev.afterIdentity.trim() : '';

    if (!requireCaseDir()) return;

    const before = readResourceIdentity(caseDir, beforeRef);
    const after = readResourceIdentity(caseDir, afterRef);
    if (!before.ok) {
      problems.push(`L3-drift-before-unresolvable:${before.reason}`);
      setVerdict(VERDICT.INSUFFICIENT);
      return;
    }
    if (!after.ok) {
      problems.push(`L3-drift-after-unresolvable:${after.reason}`);
      setVerdict(VERDICT.INSUFFICIENT);
      return;
    }
    if (!beforeId) beforeId = before.identity;
    if (!afterId) afterId = after.identity;
    if (!beforeId || !afterId || beforeId === afterId) {
      problems.push('L3-drift-identities-not-distinguishable');
      setVerdict(VERDICT.INSUFFICIENT);
      return;
    }
    if (beforeId !== before.identity || afterId !== after.identity) {
      // explicit identities must match files when both present
      if (ev.beforeIdentity && beforeId !== before.identity) {
        problems.push('L3-drift-beforeIdentity-mismatch-file');
        setVerdict(VERDICT.INSUFFICIENT);
      }
      if (ev.afterIdentity && afterId !== after.identity) {
        problems.push('L3-drift-afterIdentity-mismatch-file');
        setVerdict(VERDICT.INSUFFICIENT);
      }
    }

    const retestCid = ev.retestConsumptionId;
    const retestFb = ev.retestFeedbackEvidenceRef;
    if (!retestCid || !acceptedIds.has(retestCid)) {
      problems.push(`L3-drift-retest-consumption-not-accepted:${retestCid}`);
      setVerdict(VERDICT.INSUFFICIENT);
      return;
    }
    if (typeof retestFb !== 'string' || !retestFb.trim() || !acceptedEvidenceRefs.has(retestFb)) {
      problems.push(`L3-drift-retest-feedback-not-tied:${retestFb}`);
      setVerdict(VERDICT.INSUFFICIENT);
      return;
    }
    const fbFile = resolveRef(caseDir, retestFb);
    if (!fbFile.exists) {
      problems.push(`L3-drift-retest-feedback-missing:${retestFb}`);
      setVerdict(VERDICT.INSUFFICIENT);
      return;
    }

    const retestConsumption = accepted.find((c) => c.id === retestCid);
    if (!retestConsumption) {
      problems.push(`L3-drift-retest-consumption-missing:${retestCid}`);
      setVerdict(VERDICT.INSUFFICIENT);
      return;
    }
    // Q2: any other accepted consumption sharing this retest feedback ref → cannot cover
    const shareRetest = accepted.filter(
      (c) => c.id !== retestCid && c.feedback && c.feedback.evidenceRef === retestFb
    );
    if (shareRetest.length) {
      problems.push(`L3-feedback-shared-ref-cannot-cover:${retestFb}`);
      setVerdict(VERDICT.INSUFFICIENT);
      notes.push('Q2: retest feedback ref shared with other consumptions');
      return;
    }

    const parsed = readFeedbackObject(caseDir, retestFb);
    if (!parsed.ok) {
      problems.push(`L3-drift-retest-feedback-unreadable:${parsed.reason}`);
      setVerdict(VERDICT.INSUFFICIENT);
      return;
    }
    // T1: sessionScope from consumption.sessionId only — do NOT fill from sessions[].
    const sessionScope = new Set();
    if (typeof retestConsumption.sessionId === 'string' && retestConsumption.sessionId.trim() !== '') {
      sessionScope.add(retestConsumption.sessionId);
    }
    if (
      !verifyL3FeedbackContent(
        parsed.value,
        retestConsumption,
        sessionScope,
        `L3-drift-retest-feedback:${retestFb}`,
        problems,
        setVerdict
      )
    ) {
      return;
    }

    notes.push('L3-resource-drift-retest-checked');
    notes.push('L3-feedback-content-linked');
    return;
  }

  problems.push(`L3-unknown-l3Evidence-kind:${ev.kind}`);
  setVerdict(VERDICT.UNKNOWN);
  notes.push('l3Evidence.kind must be sustained-window or resource-drift-retest');
}

function checkClaimObject(claim, opts = {}) {
  const problems = [];
  const notes = [];
  let verdict = VERDICT.PASS;

  const setVerdict = (next) => {
    const rank = {
      [VERDICT.PASS]: 0,
      [VERDICT.INSUFFICIENT]: 1,
      [VERDICT.UNKNOWN]: 2,
      [VERDICT.FAIL]: 3,
    };
    if (rank[next] > rank[verdict]) verdict = next;
  };

  if (!isPlainObject(claim)) {
    return {
      schemaVersion: 'acceptance-claim-check/v1',
      ok: false,
      verdict: VERDICT.INSUFFICIENT,
      provesAuthenticity: false,
      autoAcceptFromHttpOrNonEmpty: false,
      problems: ['claim-not-object'],
      notes: [],
      fieldTable: CLAIM_FIELD_TABLE,
      formulaKinds: Object.keys(CUSTOM_FORMULA_KINDS),
    };
  }

  if (claim.schemaVersion !== 'acceptance-claim/v1') {
    problems.push('missing-or-unknown-schemaVersion');
    setVerdict(VERDICT.INSUFFICIENT);
  }

  const level = claim.claimedLevel;
  if (level !== 'L1' && level !== 'L2' && level !== 'L3') {
    problems.push('missing-or-invalid-claimedLevel');
    setVerdict(VERDICT.INSUFFICIENT);
  }

  const dims = claim.dimensions;
  if (!isPlainObject(dims)) {
    problems.push('missing-dimensions');
    setVerdict(VERDICT.INSUFFICIENT);
  } else {
    if (typeof dims.consumerAccepted !== 'boolean') {
      problems.push('dimensions.consumerAccepted-not-boolean');
      setVerdict(VERDICT.INSUFFICIENT);
    }
    if (typeof dims.stability !== 'boolean') {
      problems.push('dimensions.stability-not-boolean');
      setVerdict(VERDICT.INSUFFICIENT);
    }
    if (!['已验证', '未验证', '不适用'].includes(dims.authenticity)) {
      problems.push('dimensions.authenticity-invalid');
      setVerdict(VERDICT.INSUFFICIENT);
    }
  }

  const formulaParse = parseCustomFormula(claim.customFormula);
  if (!formulaParse.ok) {
    problems.push(formulaParse.reason);
    setVerdict(VERDICT.UNKNOWN);
    notes.push('custom formula unparseable → unknown (must not default-pass)');
  }

  const consumptions = Array.isArray(claim.consumptions) ? claim.consumptions : [];
  const sessions = Array.isArray(claim.sessions) ? claim.sessions : [];
  const accepted = explicitAcceptedConsumptions(consumptions);
  const acceptedById = new Map(accepted.map((c) => [c.id, c]));
  const missingEvidence = acceptedWithoutEvidenceRef(consumptions);

  // accepted:true without evidenceRef must not count (and blocks pass when claim asserts accept).
  for (const c of missingEvidence) {
    problems.push(`consumption-${c.id}:accepted-without-evidenceRef`);
    if (dims && dims.consumerAccepted === true) setVerdict(VERDICT.FAIL);
    else setVerdict(VERDICT.INSUFFICIENT);
    notes.push('feedback.accepted requires non-empty evidenceRef');
  }

  // HTTP / non-empty / free text alone never count as acceptance.
  for (const c of consumptions) {
    if (hasOnlyHttpOrNonEmptySignals(c)) {
      problems.push(`consumption-${c && c.id}:http-or-nonempty-without-explicit-feedback`);
      if (dims && dims.consumerAccepted === true) setVerdict(VERDICT.FAIL);
      else setVerdict(VERDICT.UNKNOWN);
      notes.push('HTTP/non-empty/freeText cannot auto-accept');
    }
  }

  const claimsAcceptance =
    (dims && dims.consumerAccepted === true) || level === 'L1' || level === 'L2' || level === 'L3';

  // R3: clear dimension↔feedback contradictions → fail (not insufficient/unknown).
  if (dims && typeof dims.consumerAccepted === 'boolean') {
    if (dims.consumerAccepted === false && accepted.length > 0) {
      problems.push('consumerAccepted-false-but-explicit-accepts-present');
      setVerdict(VERDICT.FAIL);
      notes.push('explicit contradiction between dimensions and feedback → fail');
    }
    if (dims.consumerAccepted === true && accepted.length === 0) {
      problems.push('consumerAccepted-true-without-explicit-feedback');
      setVerdict(VERDICT.FAIL);
    }
    // L1: consumerAccepted must match "≥1 explicit accept".
    if (level === 'L1' && dims.consumerAccepted !== (accepted.length > 0)) {
      problems.push('L1-consumerAccepted-inconsistent-with-accept-records');
      setVerdict(VERDICT.FAIL);
    }
  }

  if ((level === 'L2' || level === 'L3') && dims && dims.consumerAccepted !== true) {
    problems.push('L2/L3-requires-dimensions.consumerAccepted-true');
    setVerdict(VERDICT.FAIL);
  }

  // Fresh session uniqueness: same sessionId marked fresh more than once → reject.
  const freshIds = sessions.filter((s) => s && s.fresh === true).map((s) => s.sessionId);
  const freshSet = new Set();
  for (const id of freshIds) {
    if (id == null || id === '') {
      problems.push('fresh-session-missing-id');
      setVerdict(VERDICT.FAIL);
      continue;
    }
    if (freshSet.has(id)) {
      problems.push(`duplicate-fresh-session:${id}`);
      setVerdict(VERDICT.FAIL);
    }
    freshSet.add(id);
  }

  // Link session → consumption feedback; mismatch → fail.
  for (const s of sessions) {
    if (!s || s.fresh !== true) continue;
    const c = acceptedById.get(s.consumptionId);
    if (!c) {
      if (claimsAcceptance && (level === 'L2' || level === 'L3' || (dims && dims.stability === true))) {
        problems.push(`fresh-session-${s.sessionId}:missing-accepted-consumption`);
        setVerdict(VERDICT.FAIL);
      } else {
        problems.push(`fresh-session-${s.sessionId}:missing-accepted-consumption`);
        setVerdict(VERDICT.INSUFFICIENT);
      }
      continue;
    }
    if (c.sessionId != null && s.sessionId != null && c.sessionId !== s.sessionId) {
      problems.push(`session-consumption-mismatch:${s.sessionId}`);
      setVerdict(VERDICT.FAIL);
    }
    if (c.artifactRef && Array.isArray(claim.artifactRefs) && claim.artifactRefs.length) {
      if (!claim.artifactRefs.includes(c.artifactRef)) {
        problems.push(`consumption-${c.id}:artifactRef-not-in-claim.artifactRefs`);
        setVerdict(VERDICT.FAIL);
      }
    }
  }

  // Stability structure vs validation.md default (counts only; labels not redefined).
  const needStability =
    (dims && dims.stability === true) || level === 'L2' || level === 'L3';
  if (needStability && formulaParse.ok) {
    const minFresh =
      formulaParse.formula.kind === 'stability-threshold'
        ? formulaParse.formula.minFreshSessionsAccepted
        : 3;
    const minRefetch =
      formulaParse.formula.kind === 'stability-threshold'
        ? formulaParse.formula.minRefetchAccepted
        : 1;
    const freshAccepted = sessions.filter(
      (s) => s && s.fresh === true && acceptedById.has(s.consumptionId)
    );
    const refetchAccepted = freshAccepted.filter((s) => s.refetchedResources === true);
    if (freshAccepted.length < minFresh) {
      problems.push(`stability-fresh-accepted-${freshAccepted.length}-lt-${minFresh}`);
      setVerdict(sessions.length === 0 ? VERDICT.INSUFFICIENT : VERDICT.FAIL);
    }
    if (refetchAccepted.length < minRefetch) {
      problems.push(`stability-refetch-accepted-${refetchAccepted.length}-lt-${minRefetch}`);
      setVerdict(sessions.length === 0 ? VERDICT.INSUFFICIENT : VERDICT.FAIL);
    }
  }

  // Formal path: mix/stub success without formalPathVerified cannot be formal complete.
  if ((level === 'L2' || level === 'L3') && claim.formalPathVerified !== true) {
    problems.push('formalPathVerified-not-true');
    setVerdict(VERDICT.FAIL);
    notes.push('mixed/stub success without formal path must not count as formal completion');
  }

  // Optional on-disk ref existence when --case-dir given.
  const caseDir = opts.caseDir ? path.resolve(opts.caseDir) : '';
  if (caseDir) {
    for (const ref of [claim.localEntryRef, claim.resourceIdentityRef]) {
      const r = resolveRef(caseDir, ref);
      if (r.checked && !r.exists) {
        problems.push(`missing-ref:${ref}`);
        setVerdict(VERDICT.INSUFFICIENT);
      }
    }
    for (const c of accepted) {
      if (c.feedback && c.feedback.evidenceRef) {
        const r = resolveRef(caseDir, c.feedback.evidenceRef);
        if (r.checked && !r.exists) {
          problems.push(`missing-feedback-evidenceRef:${c.feedback.evidenceRef}`);
          setVerdict(VERDICT.INSUFFICIENT);
        }
      }
    }
  } else if (!sessions.length && !consumptions.length && claimsAcceptance) {
    notes.push('no sessions/consumptions in claim → insufficient-evidence for acceptance structure');
    if (verdict === VERDICT.PASS) setVerdict(VERDICT.INSUFFICIENT);
  }

  // R2: L3 cannot pass on L2 counts alone.
  if (level === 'L3') {
    evaluateL3Evidence(claim, accepted, sessions, caseDir, problems, setVerdict, notes);
  }

  notes.push('does-not-prove-authenticity');
  notes.push('validation.md-L1-L2-L3-definitions-unchanged');

  return {
    schemaVersion: 'acceptance-claim-check/v1',
    ok: verdict === VERDICT.PASS,
    verdict,
    provesAuthenticity: false,
    autoAcceptFromHttpOrNonEmpty: false,
    claimedLevel: level || null,
    formula: formulaParse.ok ? formulaParse.formula : null,
    problems,
    notes,
    fieldTable: CLAIM_FIELD_TABLE,
    formulaKinds: Object.keys(CUSTOM_FORMULA_KINDS),
  };
}

function check(args) {
  if (!args.claim) throw new Error('需要 --claim');
  const claimPath = path.resolve(args.claim);
  if (!fs.existsSync(claimPath)) throw new Error(`claim 不存在：${claimPath}`);
  let claim;
  try {
    claim = JSON.parse(fs.readFileSync(claimPath, 'utf8'));
  } catch {
    return {
      schemaVersion: 'acceptance-claim-check/v1',
      ok: false,
      verdict: VERDICT.INSUFFICIENT,
      provesAuthenticity: false,
      autoAcceptFromHttpOrNonEmpty: false,
      problems: ['claim-json-parse-failed'],
      notes: ['historical or malformed claim → insufficient-evidence (not auto-failed as logic reject)'],
      fieldTable: CLAIM_FIELD_TABLE,
      formulaKinds: Object.keys(CUSTOM_FORMULA_KINDS),
    };
  }
  return checkClaimObject(claim, { caseDir: args.caseDir || '' });
}

if (require.main === module) {
  try {
    const args = parseArgs(process.argv);
    if (args.help) console.log(usage());
    else {
      const result = check(args);
      if (args.json) console.log(JSON.stringify(result, null, 2));
      if (args.markdown) {
        process.stdout.write(
          `# 验收声明检查\n\n- verdict：${result.verdict}\n- ok：${result.ok}\n- provesAuthenticity：false\n`
        );
        for (const p of result.problems || []) process.stdout.write(`- problem：${p}\n`);
      }
      if (args.strict && result.verdict !== VERDICT.PASS) process.exitCode = 1;
    }
  } catch (err) {
    console.error(err.message || String(err));
    process.exitCode = 2;
  }
}

module.exports = {
  check,
  checkClaimObject,
  parseCustomFormula,
  explicitAcceptedConsumptions,
  hasEvidenceRef,
  parseArgs,
  readFeedbackObject,
  verifyL3FeedbackContent,
  findSharedEvidenceRefs,
  CLAIM_FIELD_TABLE,
  CUSTOM_FORMULA_KINDS,
  VERDICT,
};
