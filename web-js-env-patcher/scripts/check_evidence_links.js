#!/usr/bin/env node
'use strict';

/**
 * OY01 / R4: optional evidence-links sidecar — references only.
 * 「已核实 direct」requires B1+B2+B3 + both-end R4-C + R4-P.
 * claimed direct ≠ verified direct. No second identity truth.
 */

const fs = require('fs');
const path = require('path');

const SCHEMA_VERSION = 'evidence-links/v1';
const DIRECT_EVIDENCE_SCHEMA = 'direct-basis-evidence/v1';
const OBSERVATION_SCHEMA = 'relation-observation/v1';
const BINDING_SCHEMA = 'record-experiment-binding/v1';

const EVENT_KINDS = Object.freeze([
  'experiment',
  'env-read',
  'patch-hit',
  'artifact',
  'consumption',
  'feedback',
]);

const DIRECT_BASIS_TYPES = Object.freeze(['call', 'transfer', 'send-recv']);
const CANDIDATE_BASIS_TYPES = Object.freeze(['time-proximity', 'same-value']);
const LINK_STRENGTHS = Object.freeze(['direct', 'candidate', 'unknown']);
const ALIAS_KEYS = Object.freeze(['experimentId', 'experiment', 'expId']);

const SIDECAR_FIELD_TABLE = Object.freeze({
  schemaVersion: { required: true, value: SCHEMA_VERSION },
  experimentId: { required: true, meaning: 'single experiment scope for this sidecar' },
  completePathClaimed: {
    required: false,
    meaning: 'if true, chain must include feedback; never emit「完整链路已通过」slogan — use ok/verdict only',
  },
  events: {
    required: true,
    itemFields: {
      eventId: 'unique within this sidecar (experiment scope)',
      kind: `one of ${EVENT_KINDS.join(' | ')}`,
      experimentId: 'must equal top-level experimentId',
      truncated: 'if true → cannot complete-pass',
      staleNavigation: 'if true → unknown / not current',
      refs: {
        recordRef: 'path or path#fragment to an existing record (R4-F / R4-P)',
        bindingRef: 'optional record-experiment-binding/v1 (R4-C)',
        identityRefPaths: 'optional paths pointing at existing identity files',
      },
      link: {
        fromEventId: 'prior event in same sidecar (F)',
        strength: 'direct | candidate | unknown — claimed direct needs verified B1+B2+B3+R4-C',
        basis: {
          type: `${DIRECT_BASIS_TYPES.join(' | ')} (direct) / ${CANDIDATE_BASIS_TYPES.join(' | ')} (candidate only)`,
          evidenceRef: 'required for verified direct (direct-basis-evidence/v1)',
        },
        frames: 'for cross-frame: ≥2 identities {frameId, world?}; direct requires transfer/send-recv/call',
      },
    },
  },
  r4: {
    pathBoundary: 'R4-P: relative only; path.relative escape check; allow ..cache names',
    verifiedDirect: 'B1 bridge + B2 observation + B3 channel content + both-end same experiment',
    recordRef: 'R4-F: path#fragment; fragment records are distinct',
  },
});

const FORBIDDEN_IDENTITY_TRUTH_KEYS = Object.freeze([
  'sha256',
  'contentHash',
  'resourceHash',
  'runtimeVersion',
  'fixtureHash',
  'patchHash',
  'lifecycleIdentity',
  'navigationIdTruth',
]);

function parseArgs(argv) {
  const args = {
    file: '',
    caseDir: '',
    minOnly: false,
    strict: false,
    json: false,
    markdown: false,
    help: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--file' || arg === '-f') args.file = argv[++i] || '';
    else if (arg === '--case-dir' || arg === '--dir' || arg === '-d') args.caseDir = argv[++i] || '';
    else if (arg === '--min-only') args.minOnly = true;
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
  node scripts/check_evidence_links.js --file notes/evidence-links.json --case-dir case --json

OY01 sidecar（R4）：
- 仅引用；禁止第二身份真源
- 「已核实 direct」＝ B1＋B2＋B3＋两端同实验＋R4-P；声称 direct／仅结构／路径可读 ≠ 已核实
- 无 --case-dir → unknown（不得 direct／pass）
- 明确跨实验／别名冲突 → fail；缺证据／不可核 → unknown
- 候选＝time-proximity／same-value；跨 Frame 直接须双方 frameId
--min-only 只跑 schema／存在性（不做已核实 direct）`;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function collectForbiddenKeys(value, found, prefix = '') {
  if (Array.isArray(value)) {
    value.forEach((item, i) => collectForbiddenKeys(item, found, `${prefix}[${i}]`));
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [k, v] of Object.entries(value)) {
    const pathKey = prefix ? `${prefix}.${k}` : k;
    if (FORBIDDEN_IDENTITY_TRUTH_KEYS.includes(k)) found.push(pathKey);
    if (k === 'identityRefPaths' || k === 'recordRef' || k === 'bindingRef' || k === 'evidenceRef') continue;
    collectForbiddenKeys(v, found, pathKey);
  }
}

function splitRecordRef(ref) {
  const s = String(ref);
  const hash = s.indexOf('#');
  if (hash === -1) return { filePath: s, fragment: '', hasHash: false, valid: s.trim() !== '' };
  const filePath = s.slice(0, hash);
  const fragment = s.slice(hash + 1);
  return {
    filePath,
    fragment,
    hasHash: true,
    valid: filePath.trim() !== '' && fragment.trim() !== '',
  };
}

function normalizePath(p) {
  if (typeof p !== 'string' || !p) return '';
  const n = path.normalize(p);
  return n.split(path.sep).join('/');
}

function canonRecordRef(ref) {
  const parts = splitRecordRef(ref);
  if (!parts.valid) return null;
  const norm = normalizePath(parts.filePath);
  return parts.fragment ? `${norm}#${parts.fragment}` : norm;
}

/** R4-P: reject absolute / drive / rooted paths; escape via path.relative only. */
function isRejectedRelativeForm(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') return true;
  if (path.isAbsolute(filePath)) return true;
  if (filePath.startsWith('/') || filePath.startsWith('\\')) return true;
  if (/^[A-Za-z]:[\\/]/.test(filePath)) return true;
  return false;
}

function isOutsideCase(caseRoot, targetAbs) {
  const rel = path.relative(caseRoot, targetAbs);
  if (rel === '') return false;
  if (path.isAbsolute(rel)) return true;
  if (rel === '..') return true;
  if (rel.startsWith(`..${path.sep}`)) return true;
  return false;
}

function resolveInCase(caseRoot, filePath) {
  if (!caseRoot) return { ok: false, reason: 'no-case-dir' };
  if (isRejectedRelativeForm(filePath)) return { ok: false, reason: 'absolute-or-invalid-path' };
  const target = path.resolve(caseRoot, filePath);
  if (isOutsideCase(caseRoot, target)) return { ok: false, reason: 'out-of-case' };
  try {
    if (fs.existsSync(target)) {
      const realRoot = fs.realpathSync(caseRoot);
      const realTarget = fs.realpathSync(target);
      if (isOutsideCase(realRoot, realTarget)) return { ok: false, reason: 'symlink-out-of-case' };
      return { ok: true, abs: target, real: realTarget, exists: true };
    }
  } catch {
    return { ok: false, reason: 'realpath-failed' };
  }
  return { ok: true, abs: target, exists: false };
}

function readJsonFile(abs) {
  try {
    const raw = fs.readFileSync(abs, 'utf8');
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

function locateRecordObject(doc, fragment) {
  if (fragment === '') {
    return isPlainObject(doc) ? doc : null;
  }
  if (isPlainObject(doc) && Object.prototype.hasOwnProperty.call(doc, fragment) && isPlainObject(doc[fragment])) {
    return doc[fragment];
  }
  if (isPlainObject(doc) && Array.isArray(doc.records)) {
    for (const rec of doc.records) {
      if (!isPlainObject(rec)) continue;
      if (rec.id === fragment || rec.recordId === fragment) {
        return isPlainObject(rec) ? rec : null;
      }
    }
  }
  return null;
}

function aliasStatus(obj, expectedExpId) {
  if (!isPlainObject(obj)) return { status: 'unknown', reason: 'not-object' };
  const present = [];
  for (const k of ALIAS_KEYS) {
    if (Object.prototype.hasOwnProperty.call(obj, k)) present.push({ key: k, value: obj[k] });
  }
  if (present.length === 0) return { status: 'none' };
  const vals = [];
  for (const p of present) {
    if (typeof p.value !== 'string' || p.value.trim() === '') {
      return { status: 'unknown', reason: 'invalid-alias-value' };
    }
    vals.push(p.value);
  }
  const uniq = [...new Set(vals)];
  if (uniq.length !== 1) return { status: 'fail', reason: 'alias-conflict' };
  if (uniq[0] !== expectedExpId) return { status: 'fail', reason: 'cross-experiment' };
  return { status: 'ok' };
}

function basisType(basis) {
  if (typeof basis === 'string') return basis;
  if (isPlainObject(basis) && typeof basis.type === 'string') return basis.type;
  return null;
}

function hasFrameIdentity(frame) {
  return isPlainObject(frame) && typeof frame.frameId === 'string' && frame.frameId.trim() !== '';
}

function nonEmptyString(v) {
  return typeof v === 'string' && v.trim() !== '';
}

function sameNormalizedPath(a, b) {
  return normalizePath(a) === normalizePath(b);
}

function loadBindingDoc(caseRoot, bindingRef) {
  if (!nonEmptyString(bindingRef)) return { ok: false, reason: 'missing-bindingRef' };
  const resolved = resolveInCase(caseRoot, bindingRef);
  if (!resolved.ok) return { ok: false, reason: resolved.reason };
  if (!resolved.exists) return { ok: false, reason: 'binding-missing' };
  const j = readJsonFile(resolved.abs);
  if (!j.ok || !isPlainObject(j.value)) return { ok: false, reason: 'binding-unreadable' };
  if (j.value.schemaVersion !== BINDING_SCHEMA) return { ok: false, reason: 'binding-bad-schema' };
  if (!Array.isArray(j.value.bindings)) return { ok: false, reason: 'binding-no-array' };
  return { ok: true, doc: j.value, abs: resolved.abs };
}

function matchBinding(bindingDoc, recordRef, eventId, expectedExpId) {
  const want = canonRecordRef(recordRef);
  if (!want || !nonEmptyString(eventId)) return { status: 'unknown' };
  let matched = null;
  for (const b of bindingDoc.bindings || []) {
    if (!isPlainObject(b)) continue;
    const br = canonRecordRef(b.recordRef);
    if (br === want && b.eventId === eventId) {
      matched = b;
      break;
    }
  }
  if (!matched) return { status: 'unknown', reason: 'no-binding-entry' };
  if (!nonEmptyString(matched.experimentId)) return { status: 'unknown', reason: 'binding-exp-missing' };
  if (matched.experimentId !== expectedExpId) return { status: 'fail', reason: 'binding-cross-experiment' };
  return { status: 'ok' };
}

/**
 * R4-C for one endpoint (F or E).
 * @returns {'ok'|'fail'|'unknown'}
 */
function checkEndpointSameExperiment(event, caseRoot, expectedExpId, bindingCache) {
  if (!isPlainObject(event) || !isPlainObject(event.refs) || !nonEmptyString(event.refs.recordRef)) {
    return 'unknown';
  }
  const parts = splitRecordRef(event.refs.recordRef);
  if (!parts.valid) return 'unknown';
  const resolved = resolveInCase(caseRoot, parts.filePath);
  if (!resolved.ok) return 'unknown';
  if (!resolved.exists) return 'unknown';

  let located = null;
  let usedJson = false;
  const parsed = readJsonFile(resolved.abs);
  if (parsed.ok) {
    usedJson = true;
    located = locateRecordObject(parsed.value, parts.fragment);
    if (parts.fragment && !located) {
      // Must not fall back to root aliases when fragment present.
      const bind = ensureBinding(event, caseRoot, bindingCache);
      if (!bind.ok) return 'unknown';
      return matchBinding(bind.doc, event.refs.recordRef, event.eventId, expectedExpId).status;
    }
    if (!parts.fragment && !located) return 'unknown';
  }

  if (usedJson && located) {
    const st = aliasStatus(located, expectedExpId);
    if (st.status === 'ok') return 'ok';
    if (st.status === 'fail') return 'fail';
    if (st.status === 'unknown') return 'unknown'; // invalid alias — no binding override
    // none → binding
    const bind = ensureBinding(event, caseRoot, bindingCache);
    if (!bind.ok) return 'unknown';
    return matchBinding(bind.doc, event.refs.recordRef, event.eventId, expectedExpId).status;
  }

  // binary / non-JSON → binding only
  const bind = ensureBinding(event, caseRoot, bindingCache);
  if (!bind.ok) return 'unknown';
  return matchBinding(bind.doc, event.refs.recordRef, event.eventId, expectedExpId).status;
}

function ensureBinding(event, caseRoot, bindingCache) {
  const ref = event.refs && event.refs.bindingRef;
  if (!nonEmptyString(ref)) return { ok: false, reason: 'missing-bindingRef' };
  if (bindingCache.has(ref)) return bindingCache.get(ref);
  const loaded = loadBindingDoc(caseRoot, ref);
  bindingCache.set(ref, loaded);
  return loaded;
}

function checkExperimentIdField(value, expected, tag, out) {
  if (value == null || value === '') {
    out.soft.push(`${tag}:experimentId-missing`);
    return 'unknown';
  }
  if (typeof value !== 'string') {
    out.soft.push(`${tag}:experimentId-not-string`);
    return 'unknown';
  }
  if (value !== expected) {
    out.hard.push(`${tag}:cross-experiment:${value}`);
    return 'fail';
  }
  return 'ok';
}

function mergeStatus(a, b) {
  if (a === 'fail' || b === 'fail') return 'fail';
  if (a === 'unknown' || b === 'unknown') return 'unknown';
  return 'ok';
}

function verifyChannelCall(obs, b1, caseRoot, expectedExpId, out, eventTag) {
  const refs = [];
  if (nonEmptyString(obs.calleeRef)) refs.push(['calleeRef', obs.calleeRef]);
  if (nonEmptyString(obs.callSiteRef)) refs.push(['callSiteRef', obs.callSiteRef]);
  if (!refs.length) {
    out.soft.push(`${eventTag}:B3-call-missing-channel-ref`);
    return 'unknown';
  }
  let st = 'ok';
  for (const [name, ref] of refs) {
    const resolved = resolveInCase(caseRoot, ref);
    if (!resolved.ok || !resolved.exists) {
      out.soft.push(`${eventTag}:B3-${name}-path`);
      st = mergeStatus(st, 'unknown');
      continue;
    }
    const j = readJsonFile(resolved.abs);
    if (!j.ok || !isPlainObject(j.value)) {
      out.soft.push(`${eventTag}:B3-${name}-unreadable`);
      st = mergeStatus(st, 'unknown');
      continue;
    }
    const doc = j.value;
    if (doc.schemaVersion !== 'observed-call/v1') {
      out.soft.push(`${eventTag}:B3-${name}-bad-schema`);
      st = mergeStatus(st, 'unknown');
      continue;
    }
    const exp = checkExperimentIdField(doc.experimentId, expectedExpId, `${eventTag}:B3-${name}`, out);
    if (exp === 'fail') return 'fail';
    if (exp === 'unknown') {
      st = mergeStatus(st, 'unknown');
      continue;
    }
    if (
      !isPlainObject(doc.caller) ||
      !isPlainObject(doc.callee) ||
      doc.caller.eventId !== b1.fromEventId ||
      canonRecordRef(doc.caller.recordRef) !== canonRecordRef(b1.fromRecordRef) ||
      doc.callee.eventId !== b1.toEventId ||
      canonRecordRef(doc.callee.recordRef) !== canonRecordRef(b1.toRecordRef)
    ) {
      out.soft.push(`${eventTag}:B3-${name}-content-mismatch`);
      st = mergeStatus(st, 'unknown');
    }
  }
  return st;
}

function verifyChannelTransfer(obs, b1, caseRoot, expectedExpId, out, eventTag) {
  if (!nonEmptyString(obs.payloadRef) || (obs.direction !== 'forward' && obs.direction !== 'backward')) {
    out.soft.push(`${eventTag}:B3-transfer-missing-fields`);
    return 'unknown';
  }
  const resolved = resolveInCase(caseRoot, obs.payloadRef);
  if (!resolved.ok || !resolved.exists) {
    out.soft.push(`${eventTag}:B3-payloadRef-path`);
    return 'unknown';
  }
  const j = readJsonFile(resolved.abs);
  if (!j.ok || !isPlainObject(j.value) || j.value.schemaVersion !== 'observed-transfer/v1') {
    out.soft.push(`${eventTag}:B3-transfer-bad`);
    return 'unknown';
  }
  const doc = j.value;
  const exp = checkExperimentIdField(doc.experimentId, expectedExpId, `${eventTag}:B3-transfer`, out);
  if (exp === 'fail') return 'fail';
  if (exp === 'unknown') return 'unknown';
  if (doc.direction !== obs.direction) {
    out.soft.push(`${eventTag}:B3-transfer-direction-mismatch`);
    return 'unknown';
  }
  if (
    !isPlainObject(doc.from) ||
    !isPlainObject(doc.to) ||
    doc.from.eventId !== b1.fromEventId ||
    canonRecordRef(doc.from.recordRef) !== canonRecordRef(b1.fromRecordRef) ||
    doc.to.eventId !== b1.toEventId ||
    canonRecordRef(doc.to.recordRef) !== canonRecordRef(b1.toRecordRef) ||
    !nonEmptyString(doc.payloadId)
  ) {
    out.soft.push(`${eventTag}:B3-transfer-content-mismatch`);
    return 'unknown';
  }
  return 'ok';
}

function verifyChannelSendRecv(obs, b1, caseRoot, expectedExpId, out, eventTag) {
  if (!nonEmptyString(obs.sendRef) || !nonEmptyString(obs.recvRef)) {
    out.soft.push(`${eventTag}:B3-send-recv-missing-refs`);
    return 'unknown';
  }
  const sendR = resolveInCase(caseRoot, obs.sendRef);
  const recvR = resolveInCase(caseRoot, obs.recvRef);
  if (!sendR.ok || !recvR.ok) {
    out.soft.push(`${eventTag}:B3-send-recv-path`);
    return 'unknown';
  }
  if (sameNormalizedPath(obs.sendRef, obs.recvRef)) {
    out.soft.push(`${eventTag}:B3-send-recv-paths-not-distinct`);
    return 'unknown';
  }
  if (!sendR.exists || !recvR.exists) {
    out.soft.push(`${eventTag}:B3-send-recv-missing-file`);
    return 'unknown';
  }
  const sendJ = readJsonFile(sendR.abs);
  const recvJ = readJsonFile(recvR.abs);
  if (!sendJ.ok || !recvJ.ok || !isPlainObject(sendJ.value) || !isPlainObject(recvJ.value)) {
    out.soft.push(`${eventTag}:B3-send-recv-unreadable`);
    return 'unknown';
  }
  if (sendJ.value.schemaVersion !== 'observed-send/v1' || recvJ.value.schemaVersion !== 'observed-recv/v1') {
    out.soft.push(`${eventTag}:B3-send-recv-bad-schema`);
    return 'unknown';
  }
  const expS = checkExperimentIdField(sendJ.value.experimentId, expectedExpId, `${eventTag}:B3-send`, out);
  if (expS === 'fail') return 'fail';
  const expR = checkExperimentIdField(recvJ.value.experimentId, expectedExpId, `${eventTag}:B3-recv`, out);
  if (expR === 'fail') return 'fail';
  if (expS === 'unknown' || expR === 'unknown') return 'unknown';
  const send = sendJ.value;
  const recv = recvJ.value;
  if (
    !isPlainObject(send.sender) ||
    !isPlainObject(recv.receiver) ||
    send.sender.eventId !== b1.fromEventId ||
    canonRecordRef(send.sender.recordRef) !== canonRecordRef(b1.fromRecordRef) ||
    recv.receiver.eventId !== b1.toEventId ||
    canonRecordRef(recv.receiver.recordRef) !== canonRecordRef(b1.toRecordRef) ||
    !nonEmptyString(send.correlationId) ||
    send.correlationId !== recv.correlationId
  ) {
    out.soft.push(`${eventTag}:B3-send-recv-content-mismatch`);
    return 'unknown';
  }
  return 'ok';
}

/**
 * R4-A verified-direct gate for one claimed direct link.
 * @returns {'direct'|'unknown'|'fail'}
 */
function verifyVerifiedDirect(ev, eventsById, doc, caseRoot, sidecarAbs, problems, notes) {
  const tag = `event-${ev.eventId}`;
  const out = { soft: [], hard: [] };
  const link = ev.link;
  const type = basisType(link.basis);
  const expectedExpId = doc.experimentId;

  const finish = (status) => {
    for (const p of out.hard) problems.push(p);
    for (const p of out.soft) problems.push(p);
    return status;
  };

  // 1: case-dir
  if (!caseRoot) {
    out.soft.push(`${tag}:verified-direct-requires-case-dir`);
    notes.push('without --case-dir claimed direct → unknown (not verified)');
    return finish('unknown');
  }

  // 2: evidenceRef + R4-P
  const basis = isPlainObject(link.basis) ? link.basis : {};
  if (!nonEmptyString(basis.evidenceRef)) {
    out.soft.push(`${tag}:missing-evidenceRef`);
    return finish('unknown');
  }
  const evRes = resolveInCase(caseRoot, basis.evidenceRef);
  if (!evRes.ok) {
    out.soft.push(`${tag}:evidenceRef-${evRes.reason}`);
    return finish('unknown');
  }

  // 3: readable JSON
  if (!evRes.exists) {
    out.soft.push(`${tag}:evidenceRef-missing`);
    return finish('unknown');
  }
  const evJson = readJsonFile(evRes.abs);
  if (!evJson.ok || !isPlainObject(evJson.value)) {
    out.soft.push(`${tag}:evidenceRef-unreadable`);
    return finish('unknown');
  }
  const b1 = evJson.value;

  // 4 first: experimentId on B1 if present as non-empty mismatch → fail
  // (also checked below with missing → unknown)

  // B1 field table
  if (b1.schemaVersion !== DIRECT_EVIDENCE_SCHEMA) {
    out.soft.push(`${tag}:B1-bad-schema`);
    return finish('unknown');
  }

  const expB1 = checkExperimentIdField(b1.experimentId, expectedExpId, `${tag}:B1`, out);
  if (expB1 === 'fail') return finish('fail');
  if (expB1 === 'unknown') return finish('unknown');

  if (!DIRECT_BASIS_TYPES.includes(b1.relationType) || b1.relationType !== type) {
    out.soft.push(`${tag}:B1-relationType-mismatch`);
    return finish('unknown');
  }
  if (!nonEmptyString(link.fromEventId) || b1.fromEventId !== link.fromEventId) {
    out.soft.push(`${tag}:B1-fromEventId-mismatch`);
    return finish('unknown');
  }
  const F = eventsById.get(link.fromEventId);
  if (!F) {
    out.soft.push(`${tag}:F-missing`);
    return finish('unknown');
  }
  if (b1.toEventId !== ev.eventId) {
    out.soft.push(`${tag}:B1-toEventId-mismatch`);
    return finish('unknown');
  }
  if (!isPlainObject(F.refs) || !nonEmptyString(F.refs.recordRef) || !isPlainObject(ev.refs) || !nonEmptyString(ev.refs.recordRef)) {
    out.soft.push(`${tag}:F-or-E-missing-recordRef`);
    return finish('unknown');
  }
  if (canonRecordRef(b1.fromRecordRef) !== canonRecordRef(F.refs.recordRef)) {
    out.soft.push(`${tag}:B1-fromRecordRef-mismatch`);
    return finish('unknown');
  }
  if (canonRecordRef(b1.toRecordRef) !== canonRecordRef(ev.refs.recordRef)) {
    out.soft.push(`${tag}:B1-toRecordRef-mismatch`);
    return finish('unknown');
  }
  if (!nonEmptyString(b1.observationRef)) {
    out.soft.push(`${tag}:B1-missing-observationRef`);
    return finish('unknown');
  }
  const obsRes = resolveInCase(caseRoot, b1.observationRef);
  if (!obsRes.ok) {
    out.soft.push(`${tag}:observationRef-${obsRes.reason}`);
    return finish('unknown');
  }
  // observation ≠ evidence ≠ sidecar
  if (sameNormalizedPath(b1.observationRef, basis.evidenceRef)) {
    out.soft.push(`${tag}:observationRef-equals-evidence`);
    return finish('unknown');
  }
  if (sidecarAbs) {
    try {
      const sideNorm = normalizePath(path.relative(caseRoot, path.resolve(sidecarAbs)));
      if (sideNorm && !sideNorm.startsWith(`..`) && sameNormalizedPath(b1.observationRef, sideNorm)) {
        out.soft.push(`${tag}:observationRef-equals-sidecar`);
        return finish('unknown');
      }
    } catch {
      /* ignore */
    }
  }

  // optional frames set equality
  if (Array.isArray(link.frames) && link.frames.length) {
    if (!Array.isArray(b1.frames)) {
      out.soft.push(`${tag}:B1-frames-missing`);
      return finish('unknown');
    }
    const a = new Set(link.frames.filter(hasFrameIdentity).map((f) => f.frameId));
    const b = new Set(b1.frames.filter(hasFrameIdentity).map((f) => f.frameId));
    if (a.size === 0 || a.size !== b.size || [...a].some((id) => !b.has(id))) {
      out.soft.push(`${tag}:B1-frames-mismatch`);
      return finish('unknown');
    }
  }

  // B2 observation shell
  if (!obsRes.exists) {
    out.soft.push(`${tag}:observation-missing`);
    return finish('unknown');
  }
  const obsJson = readJsonFile(obsRes.abs);
  if (!obsJson.ok || !isPlainObject(obsJson.value)) {
    out.soft.push(`${tag}:observation-unreadable`);
    return finish('unknown');
  }
  const obs = obsJson.value;
  if (obs.schemaVersion !== OBSERVATION_SCHEMA) {
    out.soft.push(`${tag}:B2-bad-schema`);
    return finish('unknown');
  }
  const expObs = checkExperimentIdField(obs.experimentId, expectedExpId, `${tag}:B2`, out);
  if (expObs === 'fail') return finish('fail');
  if (expObs === 'unknown') return finish('unknown');
  if (obs.relationType !== b1.relationType || obs.relationType !== type) {
    out.soft.push(`${tag}:B2-relationType-mismatch`);
    return finish('unknown');
  }
  if (obs.channel !== obs.relationType) {
    out.soft.push(`${tag}:B2-channel-mismatch`);
    return finish('unknown');
  }
  if (
    obs.fromEventId !== b1.fromEventId ||
    obs.toEventId !== b1.toEventId ||
    canonRecordRef(obs.fromRecordRef) !== canonRecordRef(b1.fromRecordRef) ||
    canonRecordRef(obs.toRecordRef) !== canonRecordRef(b1.toRecordRef)
  ) {
    out.soft.push(`${tag}:B2-endpoint-mismatch`);
    return finish('unknown');
  }

  // channel refs must not equal evidence/sidecar/observation
  const channelRefs = [];
  if (type === 'call') {
    if (nonEmptyString(obs.calleeRef)) channelRefs.push(obs.calleeRef);
    if (nonEmptyString(obs.callSiteRef)) channelRefs.push(obs.callSiteRef);
    if (!channelRefs.length) {
      out.soft.push(`${tag}:B2-call-no-channel-ref`);
      return finish('unknown');
    }
  } else if (type === 'transfer') {
    if (!nonEmptyString(obs.payloadRef)) {
      out.soft.push(`${tag}:B2-transfer-no-payloadRef`);
      return finish('unknown');
    }
    channelRefs.push(obs.payloadRef);
  } else if (type === 'send-recv') {
    if (!nonEmptyString(obs.sendRef) || !nonEmptyString(obs.recvRef)) {
      out.soft.push(`${tag}:B2-send-recv-incomplete`);
      return finish('unknown');
    }
    channelRefs.push(obs.sendRef, obs.recvRef);
  }

  for (const cref of channelRefs) {
    const cr = resolveInCase(caseRoot, cref);
    if (!cr.ok) {
      out.soft.push(`${tag}:channel-ref-${cr.reason}`);
      return finish('unknown');
    }
    if (
      sameNormalizedPath(cref, basis.evidenceRef) ||
      sameNormalizedPath(cref, b1.observationRef)
    ) {
      out.soft.push(`${tag}:channel-ref-collides-evidence-or-obs`);
      return finish('unknown');
    }
  }

  // B3
  let b3 = 'unknown';
  if (type === 'call') b3 = verifyChannelCall(obs, b1, caseRoot, expectedExpId, out, tag);
  else if (type === 'transfer') b3 = verifyChannelTransfer(obs, b1, caseRoot, expectedExpId, out, tag);
  else if (type === 'send-recv') b3 = verifyChannelSendRecv(obs, b1, caseRoot, expectedExpId, out, tag);
  if (b3 === 'fail') return finish('fail');
  if (b3 !== 'ok') return finish('unknown');

  // R4-C both ends
  const bindingCache = new Map();
  const stF = checkEndpointSameExperiment(F, caseRoot, expectedExpId, bindingCache);
  const stE = checkEndpointSameExperiment(ev, caseRoot, expectedExpId, bindingCache);
  if (stF === 'fail' || stE === 'fail') {
    out.hard.push(`${tag}:R4-C-cross-experiment`);
    return finish('fail');
  }
  if (stF !== 'ok' || stE !== 'ok') {
    out.soft.push(`${tag}:R4-C-not-established`);
    return finish('unknown');
  }

  // cross-frame identities (retained from 3.2)
  const frames = Array.isArray(link.frames) ? link.frames : [];
  const crossFrame = link.crossFrame === true || frames.length >= 2;
  if (crossFrame) {
    const okFrames = frames.filter(hasFrameIdentity);
    if (okFrames.length < 2) {
      out.hard.push(`${tag}:cross-frame-direct-needs-both-identities`);
      return finish('fail');
    }
  }

  notes.push(`${tag}:verified-direct`);
  return finish('direct');
}

function evaluateLinks(doc, events, problems, notes, linkReport, opts = {}) {
  let hasUnknown = false;
  let hasFail = false;
  const caseRoot = opts.caseDir ? path.resolve(opts.caseDir) : '';
  const sidecarAbs = opts.sidecarPath ? path.resolve(opts.sidecarPath) : '';
  const eventsById = new Map();
  for (const ev of events) {
    if (isPlainObject(ev) && nonEmptyString(ev.eventId)) eventsById.set(ev.eventId, ev);
  }

  for (const ev of events) {
    if (!isPlainObject(ev)) continue;
    if (ev.truncated === true) {
      problems.push(`event-${ev.eventId}:truncated`);
      hasUnknown = true;
      notes.push('truncated event cannot complete-pass');
    }
    if (ev.staleNavigation === true) {
      problems.push(`event-${ev.eventId}:stale-navigation`);
      hasUnknown = true;
      notes.push('stale navigation → unknown / not current');
    }

    const link = ev.link;
    if (!link) continue;
    if (!isPlainObject(link)) {
      problems.push(`event-${ev.eventId}:link-not-object`);
      hasFail = true;
      continue;
    }

    const strength = link.strength;
    const type = basisType(link.basis);
    const entry = {
      eventId: ev.eventId,
      strength: strength || null,
      basisType: type,
      judged: null,
    };

    if (strength != null && !LINK_STRENGTHS.includes(strength)) {
      problems.push(`event-${ev.eventId}:invalid-strength`);
      hasFail = true;
      entry.judged = 'fail';
      linkReport.push(entry);
      continue;
    }

    if (strength == null && type == null) {
      linkReport.push(entry);
      continue;
    }

    if (strength === 'unknown' || type == null || type === 'unknown') {
      problems.push(`event-${ev.eventId}:link-unknown`);
      hasUnknown = true;
      entry.judged = 'unknown';
      linkReport.push(entry);
      continue;
    }

    const isDirectBasis = DIRECT_BASIS_TYPES.includes(type);
    const isCandidateBasis = CANDIDATE_BASIS_TYPES.includes(type);

    if (!isDirectBasis && !isCandidateBasis) {
      problems.push(`event-${ev.eventId}:unrecognized-basis:${type}`);
      hasUnknown = true;
      entry.judged = 'unknown';
      linkReport.push(entry);
      continue;
    }

    if (strength === 'direct') {
      if (!isDirectBasis) {
        problems.push(`event-${ev.eventId}:direct-requires-call-transfer-or-send-recv`);
        hasFail = true;
        entry.judged = 'fail';
      } else {
        const judged = verifyVerifiedDirect(ev, eventsById, doc, caseRoot, sidecarAbs, problems, notes);
        entry.judged = judged;
        if (judged === 'fail') hasFail = true;
        else if (judged === 'unknown') hasUnknown = true;
        if (judged === 'direct') {
          const frames = Array.isArray(link.frames) ? link.frames : [];
          const okFrames = frames.filter(hasFrameIdentity);
          if (okFrames.length >= 2) {
            entry.frames = okFrames.map((f) => ({ frameId: f.frameId, world: f.world ?? null }));
          }
        }
      }
    } else if (strength === 'candidate') {
      entry.judged = 'candidate';
      notes.push('candidate must not be treated as causal/direct');
    } else {
      entry.judged = strength;
    }

    if (link.causal === true && entry.judged !== 'direct') {
      problems.push(`event-${ev.eventId}:causal-flag-without-direct`);
      hasFail = true;
      entry.judged = 'fail';
    }
    if (link.causal === true && strength === 'candidate') {
      problems.push(`event-${ev.eventId}:candidate-cannot-claim-causal`);
      hasFail = true;
      entry.judged = 'fail';
    }

    linkReport.push(entry);
  }

  if (doc.completePathClaimed === true) {
    const hasFeedback = events.some((e) => isPlainObject(e) && e.kind === 'feedback');
    if (!hasFeedback) {
      problems.push('completePathClaimed-without-feedback');
      hasUnknown = true;
      notes.push('missing feedback → unknown/insufficient; not complete-pass');
    }
    const anyTrunc = events.some((e) => isPlainObject(e) && e.truncated === true);
    const anyStale = events.some((e) => isPlainObject(e) && e.staleNavigation === true);
    if (anyTrunc || anyStale) {
      problems.push('completePathClaimed-with-truncated-or-stale');
      hasUnknown = true;
    }
  }

  notes.push('never-emit-complete-chain-passed-slogan');
  notes.push('verified-direct-requires-B1-B2-B3-R4C-R4P');
  return { hasUnknown, hasFail };
}

function isSoftUnknownProblem(p) {
  return /truncated|stale-navigation|link-unknown|completePathClaimed|unrecognized-basis|verified-direct-requires-case-dir|missing-evidenceRef|evidenceRef-|B1-|B2-|B3-|R4-C-not-established|observation|channel-ref|F-missing|F-or-E-missing|out-of-case|absolute-or-invalid|symlink-out-of-case|realpath-failed|binding-|no-binding|invalid-alias|R4-P|missing-recordRef-target|missing-identityRefPath/.test(
    p
  );
}

function checkSidecarObject(doc, opts = {}) {
  const problems = [];
  const notes = [];
  const linkReport = [];
  const caseDir = opts.caseDir ? path.resolve(opts.caseDir) : '';
  const checkLinks = opts.checkLinks !== false && opts.minOnly !== true;
  const sidecarPath = opts.sidecarPath || '';

  if (!isPlainObject(doc)) {
    return {
      schemaVersion: 'evidence-links-check/v1',
      ok: false,
      verdict: 'fail',
      phase: '3.1-min',
      problems: ['sidecar-not-object'],
      notes: [],
      links: [],
      fieldTable: SIDECAR_FIELD_TABLE,
      eventKinds: EVENT_KINDS.slice(),
      createsSecondIdentityTruth: false,
      completePathPassed: false,
    };
  }

  if (doc.schemaVersion !== SCHEMA_VERSION) {
    problems.push('missing-or-unknown-schemaVersion');
  }
  if (typeof doc.experimentId !== 'string' || doc.experimentId.trim() === '') {
    problems.push('missing-experimentId');
  }
  if (!Array.isArray(doc.events)) {
    problems.push('events-not-array');
  }

  const forbidden = [];
  collectForbiddenKeys(doc, forbidden);
  if (forbidden.length) {
    problems.push(...forbidden.map((k) => `forbidden-identity-truth-key:${k}`));
    notes.push('sidecar must reference existing identity files; must not embed a second truth');
  }

  const eventIds = new Set();
  const events = Array.isArray(doc.events) ? doc.events : [];
  let pathUnknown = false;
  for (const ev of events) {
    if (!isPlainObject(ev)) {
      problems.push('event-not-object');
      continue;
    }
    if (typeof ev.eventId !== 'string' || ev.eventId.trim() === '') {
      problems.push('event-missing-eventId');
      continue;
    }
    if (eventIds.has(ev.eventId)) {
      problems.push(`eventId-conflict:${ev.eventId}`);
    }
    eventIds.add(ev.eventId);

    if (!EVENT_KINDS.includes(ev.kind)) {
      problems.push(`event-${ev.eventId}:invalid-kind`);
    }

    if (ev.experimentId == null || ev.experimentId === '') {
      problems.push(`event-${ev.eventId}:missing-experimentId`);
    } else if (doc.experimentId && ev.experimentId !== doc.experimentId) {
      problems.push(`event-${ev.eventId}:cross-experiment`);
    }

    const refs = ev.refs;
    if (ev.kind !== 'experiment') {
      if (!isPlainObject(refs) || typeof refs.recordRef !== 'string' || refs.recordRef.trim() === '') {
        problems.push(`event-${ev.eventId}:missing-recordRef`);
      }
    }

    if (isPlainObject(refs)) {
      if (caseDir && typeof refs.recordRef === 'string' && refs.recordRef.trim()) {
        const parts = splitRecordRef(refs.recordRef);
        if (!parts.valid) {
          problems.push(`event-${ev.eventId}:invalid-recordRef-format`);
          pathUnknown = true;
        } else {
          const resolved = resolveInCase(caseDir, parts.filePath);
          if (!resolved.ok) {
            problems.push(`event-${ev.eventId}:recordRef-${resolved.reason}:${parts.filePath}`);
            pathUnknown = true;
          } else if (!resolved.exists) {
            problems.push(`event-${ev.eventId}:missing-recordRef-target:${parts.filePath}`);
          }
        }
      }
      if (Array.isArray(refs.identityRefPaths)) {
        for (const p of refs.identityRefPaths) {
          if (typeof p !== 'string' || !p.trim()) {
            problems.push(`event-${ev.eventId}:empty-identityRefPath`);
            continue;
          }
          if (caseDir) {
            const resolved = resolveInCase(caseDir, p);
            if (!resolved.ok) {
              problems.push(`event-${ev.eventId}:identityRefPath-${resolved.reason}:${p}`);
              pathUnknown = true;
            } else if (!resolved.exists) {
              problems.push(`event-${ev.eventId}:missing-identityRefPath:${p}`);
            }
          }
        }
      }
      if (caseDir && nonEmptyString(refs.bindingRef)) {
        const resolved = resolveInCase(caseDir, refs.bindingRef);
        if (!resolved.ok) {
          problems.push(`event-${ev.eventId}:bindingRef-${resolved.reason}`);
          pathUnknown = true;
        }
      }
    }
  }

  for (const ev of events) {
    if (!isPlainObject(ev) || !ev.link || !isPlainObject(ev.link)) continue;
    if (ev.link.fromEventId == null || ev.link.fromEventId === '') continue;
    if (!eventIds.has(ev.link.fromEventId)) {
      problems.push(`event-${ev.eventId}:fromEventId-missing:${ev.link.fromEventId}`);
    }
  }

  notes.push('identity-truth-remains-manifest-and-lifecycle');

  let linkFlags = { hasUnknown: false, hasFail: false };
  if (checkLinks) {
    linkFlags = evaluateLinks(doc, events, problems, notes, linkReport, {
      caseDir,
      sidecarPath,
    });
  } else {
    notes.push('direct-vs-candidate-deferred (--min-only)');
  }

  // Q7 / R4 aggregation: fail > unknown > pass; link judged participates.
  let verdict = 'pass';
  if (linkFlags.hasFail || linkReport.some((l) => l.judged === 'fail')) {
    verdict = 'fail';
  } else if (problems.some((p) => !isSoftUnknownProblem(p))) {
    verdict = 'fail';
  } else if (
    linkFlags.hasUnknown ||
    pathUnknown ||
    linkReport.some((l) => l.judged === 'unknown') ||
    problems.length > 0
  ) {
    verdict = 'unknown';
  } else {
    verdict = 'pass';
  }

  return {
    schemaVersion: 'evidence-links-check/v1',
    ok: verdict === 'pass',
    verdict,
    phase: checkLinks ? '3.1+3.2+R4' : '3.1-min',
    experimentId: doc.experimentId || null,
    eventCount: events.length,
    problems,
    notes,
    links: linkReport,
    fieldTable: SIDECAR_FIELD_TABLE,
    eventKinds: EVENT_KINDS.slice(),
    directBasisTypes: DIRECT_BASIS_TYPES.slice(),
    candidateBasisTypes: CANDIDATE_BASIS_TYPES.slice(),
    createsSecondIdentityTruth: forbidden.length > 0,
    completePathPassed: false,
  };
}

function check(args) {
  if (!args.file) throw new Error('需要 --file');
  const file = path.resolve(args.file);
  if (!fs.existsSync(file)) throw new Error(`文件不存在：${file}`);
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return {
      schemaVersion: 'evidence-links-check/v1',
      ok: false,
      verdict: 'fail',
      phase: '3.1-min',
      problems: [`json-parse-failed:${err.message}`],
      notes: [],
      links: [],
      fieldTable: SIDECAR_FIELD_TABLE,
      eventKinds: EVENT_KINDS.slice(),
      createsSecondIdentityTruth: false,
      completePathPassed: false,
    };
  }
  return checkSidecarObject(doc, {
    caseDir: args.caseDir || '',
    minOnly: args.minOnly === true,
    sidecarPath: file,
  });
}

if (require.main === module) {
  try {
    const args = parseArgs(process.argv);
    if (args.help) console.log(usage());
    else {
      const result = check(args);
      if (args.json) console.log(JSON.stringify(result, null, 2));
      if (args.markdown) {
        process.stdout.write(`# evidence-links 检查\n\n- verdict：${result.verdict}\n- ok：${result.ok}\n`);
        for (const p of result.problems || []) process.stdout.write(`- ${p}\n`);
        for (const l of result.links || []) {
          process.stdout.write(`- link ${l.eventId}: judged=${l.judged}\n`);
        }
      }
      if (args.strict && !result.ok) process.exitCode = 1;
    }
  } catch (err) {
    console.error(err.message || String(err));
    process.exitCode = 2;
  }
}

module.exports = {
  check,
  checkSidecarObject,
  parseArgs,
  evaluateLinks,
  splitRecordRef,
  canonRecordRef,
  resolveInCase,
  locateRecordObject,
  aliasStatus,
  SCHEMA_VERSION,
  EVENT_KINDS,
  SIDECAR_FIELD_TABLE,
  FORBIDDEN_IDENTITY_TRUTH_KEYS,
  DIRECT_BASIS_TYPES,
  CANDIDATE_BASIS_TYPES,
  LINK_STRENGTHS,
  DIRECT_EVIDENCE_SCHEMA,
  OBSERVATION_SCHEMA,
  BINDING_SCHEMA,
  ALIAS_KEYS,
};
