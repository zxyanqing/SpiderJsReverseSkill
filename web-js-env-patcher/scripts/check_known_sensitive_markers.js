#!/usr/bin/env node
'use strict';

/**
 * Scan public report text for *known synthetic* sensitive markers only.
 * Proves marker detection in tests / planted fixtures — does NOT claim to
 * recognize arbitrary secrets, HAR dumps, or real credentials.
 */

const fs = require('fs');
const path = require('path');

/** Default markers used by TEST-OY03 / C OY03 synthetic repros. */
const DEFAULT_MARKER_RE =
  /SYNTH_[A-Z0-9_]*LEAK_MARKER_[A-Za-z0-9]+/g;

function parseArgs(argv) {
  const args = {
    files: [],
    markers: [],
    strict: false,
    json: false,
    markdown: false,
    help: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--file' || arg === '-f') args.files.push(argv[++i] || '');
    else if (arg === '--marker') args.markers.push(argv[++i] || '');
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
  node scripts/check_known_sensitive_markers.js --file report.md --json
  node scripts/check_known_sensitive_markers.js --file a.md --file b.md --marker SYNTH_CUSTOM --strict --json

只检查已知合成敏感标记（默认 SYNTH_*LEAK_MARKER_*，可用 --marker 追加）。
覆盖 --input／stdin 原样产物及 --append 后的公开报告。
不宣称识别任意秘密／HAR／真实凭证。`;
}

function findMarkers(text, extraMarkers) {
  const hits = new Set();
  const fromDefault = String(text).match(DEFAULT_MARKER_RE) || [];
  for (const m of fromDefault) hits.add(m);
  for (const raw of extraMarkers || []) {
    if (!raw) continue;
    if (String(text).includes(raw)) hits.add(raw);
  }
  return [...hits].sort();
}

function check(args) {
  if (!args.files.length) throw new Error('需要至少一个 --file');
  const files = [];
  let anyHit = false;
  for (const file of args.files) {
    const abs = path.resolve(file);
    if (!fs.existsSync(abs)) throw new Error(`文件不存在：${abs}`);
    const text = fs.readFileSync(abs, 'utf8');
    const markersFound = findMarkers(text, args.markers);
    if (markersFound.length) anyHit = true;
    files.push({
      file: abs,
      bytes: Buffer.byteLength(text, 'utf8'),
      markersFound,
      clean: markersFound.length === 0,
    });
  }
  return {
    schemaVersion: 'known-sensitive-markers/v1',
    ok: args.strict ? !anyHit : true,
    claimsArbitrarySecretDetection: false,
    scope: 'known-synthetic-markers-only',
    anyHit,
    files,
  };
}

if (require.main === module) {
  try {
    const args = parseArgs(process.argv);
    if (args.help) {
      console.log(usage());
    } else {
      const result = check(args);
      if (args.json) console.log(JSON.stringify(result, null, 2));
      if (args.markdown) {
        const status = result.anyHit ? '检出已知合成敏感标记' : '未检出已知合成敏感标记';
        process.stdout.write(`${status}（不宣称识别任意秘密）\n`);
        for (const f of result.files) {
          process.stdout.write(`- ${f.file}: ${f.clean ? 'clean' : f.markersFound.join(', ')}\n`);
        }
      }
      if (args.strict && result.anyHit) process.exitCode = 1;
    }
  } catch (err) {
    console.error(err.message || String(err));
    process.exitCode = 2;
  }
}

module.exports = { check, parseArgs, findMarkers, DEFAULT_MARKER_RE };
