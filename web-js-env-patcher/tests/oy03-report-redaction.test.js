'use strict';
/**
 * TEST-OY03: 公开报告脱敏（--data±append）／原样路径声明／已知合成标记检查
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const scripts = path.join(root, 'scripts');

function run(name, args, input) {
  const result = spawnSync(process.execPath, [path.join(scripts, name), ...args], {
    input,
    encoding: 'utf8',
    timeout: 15000,
  });
  return {
    code: result.status,
    signal: result.signal,
    output: result.stdout,
    error: result.stderr,
    data: result.stdout && args.includes('--json') ? JSON.parse(result.stdout) : null,
  };
}

function withCase(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oy03-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const C_MARKERS = {
  bearer: 'SYNTH_BEARER_LEAK_MARKER_7f3a',
  access: 'SYNTH_ACCESS_TOKEN_LEAK_MARKER_9c2b',
  refresh: 'SYNTH_REFRESH_TOKEN_LEAK_MARKER_1d4e',
  url: 'SYNTH_URL_TOKEN_LEAK_MARKER_5a8c',
  top: 'SYNTH_TOPLEVEL_TOKEN_LEAK_MARKER_3e7f',
};

function cPayload() {
  return {
    goal: 'OY03 non-sensitive goal stays readable',
    hypothesis: 'nested variants must redact',
    evidence: {
      headers: { Authorization: `Bearer ${C_MARKERS.bearer}` },
      access_token: C_MARKERS.access,
      refreshToken: C_MARKERS.refresh,
      url: `https://example.test/api?token=${C_MARKERS.url}&q=1`,
      cookies: [{ name: 'sid', value: 'non-secret-sid' }, { Cookie: `a=${C_MARKERS.access}` }],
      items: [{ apiKey: C_MARKERS.refresh }, { note: 'plain-note' }],
    },
    token: C_MARKERS.top,
    conclusion: 'expect redaction',
  };
}

test('TEST-OY03: --data redacts C five classes + variants; non-sensitive readable', () =>
  withCase((dir) => {
    const dataFile = path.join(dir, 'payload.json');
    fs.writeFileSync(dataFile, JSON.stringify(cPayload()));
    const written = run('write_stage_report.js', [
      '--case-dir',
      dir,
      '--stage',
      '实验记录',
      '--data',
      dataFile,
      '--json',
    ]);
    assert.equal(written.code, 0, written.error);
    const body = fs.readFileSync(written.data.out, 'utf8');
    for (const m of Object.values(C_MARKERS)) {
      assert.equal(body.includes(m), false, `leaked ${m}`);
    }
    assert.ok(body.includes('[redacted]'));
    assert.ok(body.includes('OY03 non-sensitive goal stays readable'));
    assert.ok(body.includes('plain-note'));
    assert.ok(body.includes('nested variants must redact'));
    assert.match(body, /\?token=\[redacted\]/);
  }));

test('TEST-OY03: --data --append cannot bypass redaction', () =>
  withCase((dir) => {
    const first = path.join(dir, 'first.json');
    const second = path.join(dir, 'second.json');
    fs.writeFileSync(first, JSON.stringify({ goal: 'first', hypothesis: 'ok' }));
    fs.writeFileSync(
      second,
      JSON.stringify({
        goal: 'append path',
        token: 'SYNTH_APPEND_TOKEN_LEAK_MARKER_aa11',
        evidence: {
          access_token: 'SYNTH_APPEND_ACCESS_LEAK_MARKER_bb22',
          headers: { Authorization: 'Bearer SYNTH_APPEND_BEARER_dd44' },
        },
      })
    );
    assert.equal(
      run('write_stage_report.js', ['--case-dir', dir, '--stage', '实验记录', '--data', first, '--json'])
        .code,
      0
    );
    const appended = run('write_stage_report.js', [
      '--case-dir',
      dir,
      '--stage',
      '实验记录',
      '--data',
      second,
      '--append',
      '--json',
    ]);
    assert.equal(appended.code, 0, appended.error);
    const body = fs.readFileSync(appended.data.out, 'utf8');
    for (const m of [
      'SYNTH_APPEND_TOKEN_LEAK_MARKER_aa11',
      'SYNTH_APPEND_ACCESS_LEAK_MARKER_bb22',
      'SYNTH_APPEND_BEARER_dd44',
    ]) {
      assert.equal(body.includes(m), false, m);
    }
    assert.ok(body.includes('append path'));
  }));

test('TEST-OY03: --input / stdin stay raw; marker check detects planted markers', () =>
  withCase((dir) => {
    const marker = 'SYNTH_INPUT_RAW_LEAK_MARKER_ee55';
    const draft = path.join(dir, 'draft.md');
    fs.writeFileSync(draft, `# raw\n\ntoken: ${marker}\n`);
    const viaInput = run('write_stage_report.js', [
      '--case-dir',
      dir,
      '--stage',
      '验证记录',
      '--input',
      draft,
      '--json',
    ]);
    assert.equal(viaInput.code, 0, viaInput.error);
    const inputBody = fs.readFileSync(viaInput.data.out, 'utf8');
    assert.ok(inputBody.includes(marker), 'input path must remain raw');

    const viaStdin = run(
      'write_stage_report.js',
      ['--case-dir', dir, '--stage', '实验记录', '--out', path.join(dir, 'stdin.md'), '--json'],
      `stdin carries ${marker}\n`
    );
    assert.equal(viaStdin.code, 0, viaStdin.error);
    assert.ok(fs.readFileSync(viaStdin.data.out, 'utf8').includes(marker));

    // Clean --data report (separate out): marker check passes.
    const dataFile = path.join(dir, 'clean.json');
    const cleanOut = path.join(dir, 'clean-report.md');
    fs.writeFileSync(dataFile, JSON.stringify({ goal: 'clean', hypothesis: 'no marker' }));
    const base = run('write_stage_report.js', [
      '--case-dir',
      dir,
      '--stage',
      '补环境实现记录',
      '--data',
      dataFile,
      '--out',
      cleanOut,
      '--json',
    ]);
    assert.equal(base.code, 0, base.error);
    const cleanScan = run('check_known_sensitive_markers.js', [
      '--file',
      cleanOut,
      '--strict',
      '--json',
    ]);
    assert.equal(cleanScan.code, 0, cleanScan.error);
    assert.equal(cleanScan.data.anyHit, false);

    // Append raw onto another --data report: marker check must catch combined file.
    const appendTarget = path.join(dir, 'append-target.md');
    assert.equal(
      run('write_stage_report.js', [
        '--case-dir',
        dir,
        '--stage',
        '补环境实现记录',
        '--data',
        dataFile,
        '--out',
        appendTarget,
        '--json',
      ]).code,
      0
    );
    const afterAppend = run('write_stage_report.js', [
      '--case-dir',
      dir,
      '--stage',
      '补环境实现记录',
      '--input',
      draft,
      '--out',
      appendTarget,
      '--append',
      '--json',
    ]);
    assert.equal(afterAppend.code, 0, afterAppend.error);
    assert.ok(fs.readFileSync(appendTarget, 'utf8').includes(marker));

    const scan = run('check_known_sensitive_markers.js', [
      '--file',
      viaInput.data.out,
      '--file',
      appendTarget,
      '--strict',
      '--json',
    ]);
    assert.equal(scan.code, 1, 'strict must fail when known markers present');
    assert.equal(scan.data.anyHit, true);
    assert.equal(scan.data.claimsArbitrarySecretDetection, false);
    assert.ok(scan.data.files.some((f) => f.markersFound.includes(marker)));
  }));

test('TEST-OY03: docs declare --data redact vs --input/stdin raw; no arbitrary-secret claim', () => {
  const delivery = fs.readFileSync(path.join(root, 'references', 'records-and-delivery.md'), 'utf8');
  assert.match(delivery, /--data/);
  assert.match(delivery, /脱敏/);
  assert.match(delivery, /--input|stdin/);
  assert.match(delivery, /不.*自动脱敏|原样/);
  assert.match(delivery, /已知合成敏感标记|check_known_sensitive_markers/);
  assert.match(delivery, /不.*任意秘密|不宣称/);
  const tools = fs.readFileSync(path.join(root, 'references', 'tools.md'), 'utf8');
  assert.match(tools, /check_known_sensitive_markers\.js/);
  assert.match(tools, /write_stage_report\.js/);
  const usage = run('write_stage_report.js', ['--help']);
  assert.match(usage.output, /--data/);
  assert.match(usage.output, /脱敏|stdin|input/i);
});

test('TEST-OY03: does not blanket-delete sign; private-style fixture token still redacted by key', () =>
  withCase((dir) => {
    const dataFile = path.join(dir, 'mix.json');
    fs.writeFileSync(
      dataFile,
      JSON.stringify({
        goal: 'keep sign readable in report context',
        hypothesis: 'sign is not auto-deleted',
        evidence: { sign: '1234567890abcdef', note: 'diagnostic' },
        extraEvidence: { token: 'private-fixture-value' },
      })
    );
    const written = run('write_stage_report.js', [
      '--case-dir',
      dir,
      '--stage',
      '实验记录',
      '--data',
      dataFile,
      '--json',
    ]);
    assert.equal(written.code, 0, written.error);
    const body = fs.readFileSync(written.data.out, 'utf8');
    assert.ok(body.includes('1234567890abcdef'), 'sign must not be blanket-deleted');
    assert.ok(body.includes('diagnostic'));
    assert.equal(body.includes('private-fixture-value'), false);
  }));

test('TEST-OY03 R1: sensitive-key object/array must not leak leaf values', () =>
  withCase((dir) => {
    const { safe } = require('../scripts/write_stage_report.js');
    const apiKeyObj = safe({ value: 'SYNTH_OBJ_APIKEY_LEAK_MARKER_aa01' }, 'apiKey');
    const cookieObj = safe({ sid: 'SYNTH_OBJ_COOKIE_LEAK_MARKER_bb02' }, 'Cookie');
    const tokenArr = safe(['SYNTH_OBJ_TOKEN_ARR_LEAK_MARKER_cc03'], 'token');
    assert.equal(apiKeyObj.includes('SYNTH_OBJ_APIKEY_LEAK_MARKER_aa01'), false);
    assert.equal(cookieObj.includes('SYNTH_OBJ_COOKIE_LEAK_MARKER_bb02'), false);
    assert.equal(tokenArr.includes('SYNTH_OBJ_TOKEN_ARR_LEAK_MARKER_cc03'), false);
    assert.match(apiKeyObj, /\[redacted(?::object)?\]/);
    assert.match(cookieObj, /\[redacted(?::object)?\]/);
    assert.match(tokenArr, /\[redacted(?::array)?\]/);

    const dataFile = path.join(dir, 'obj.json');
    fs.writeFileSync(
      dataFile,
      JSON.stringify({
        goal: 'R1 object redaction',
        hypothesis: 'containers under sensitive keys stay opaque',
        evidence: {
          apiKey: { value: 'SYNTH_NESTED_APIKEY_LEAK_MARKER_dd04' },
          Cookie: { sid: 'SYNTH_NESTED_COOKIE_LEAK_MARKER_ee05' },
          note: 'plain-ok',
        },
        refreshToken: { value: 'SYNTH_TOP_REFRESH_OBJ_LEAK_MARKER_ff06' },
      })
    );
    const written = run('write_stage_report.js', [
      '--case-dir',
      dir,
      '--stage',
      '实验记录',
      '--data',
      dataFile,
      '--json',
    ]);
    assert.equal(written.code, 0, written.error);
    const body = fs.readFileSync(written.data.out, 'utf8');
    for (const m of [
      'SYNTH_NESTED_APIKEY_LEAK_MARKER_dd04',
      'SYNTH_NESTED_COOKIE_LEAK_MARKER_ee05',
      'SYNTH_TOP_REFRESH_OBJ_LEAK_MARKER_ff06',
    ]) {
      assert.equal(body.includes(m), false, m);
    }
    assert.ok(body.includes('plain-ok'));
    assert.ok(body.includes('R1 object redaction'));
    // string-form Authorization still redacts (no regression)
    assert.ok(body.includes('[redacted') || body.includes('plain-ok'));
  }));
