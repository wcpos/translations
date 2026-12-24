#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const script = path.resolve(__dirname, '../scripts/translate-local.sh');
const source = fs.readFileSync(script, 'utf8');
const syntax = spawnSync('/bin/bash', ['-n', script], { encoding: 'utf8' });
assert.equal(syntax.status, 0, syntax.stderr);
for (const forbidden of ['--force', 'push origin main', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'gpt-5.6', 'gpt-6-sol']) {
  assert.ok(!source.includes(forbidden), forbidden);
}
for (const required of ['gpt-6-luna', '--review-model', 'TRANSLATE_REVIEW_MODEL']) {
  assert.ok(source.includes(required), required);
}
assert.match(source, /^#!\/bin\/bash\nset -euo pipefail/);
assert.ok(source.includes('git add translations source'));
assert.ok(fs.statSync(script).mode & 0o111);
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'translate-local-')));
const bin = path.join(root, 'bin');
const wt = path.join(root, '.claude/worktrees/auto-translate');
const copy = path.join(root, 'translate-local.sh');
const callsFile = path.join(root, 'calls.jsonl');
const env = { ...process.env, PATH: bin + ':' + process.env.PATH, TMPDIR: root, TRANSLATE_REPO_ROOT: root };
for (const key of ['TRANSLATE_LOCAL_REEXEC', 'TRANSLATE_TRANSLATOR', 'TRANSLATE_MODEL', 'TRANSLATE_REVIEW_MODEL', 'TRANSLATE_EFFORT']) delete env[key];
const readCalls = () => fs.readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const isCall = (call, tool, ...args) => call.tool === tool && args.every(arg => call.args.includes(arg));
function run(config = {}, args = [], overrides = {}) {
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));
  fs.writeFileSync(callsFile, '');
  const result = spawnSync('/bin/bash', [copy, ...args], { env: { ...env, ...overrides }, encoding: 'utf8', timeout: 120000 });
  assert.ifError(result.error);
  return { ...result, calls: readCalls() };
}
try {
  for (const dir of [bin, path.join(wt, 'scripts')]) fs.mkdirSync(dir, { recursive: true });
  for (const script of ['translate-chunks.js', 'plural-rules.js', 'recover-results.js']) fs.copyFileSync(path.resolve(__dirname, '../scripts', script), path.join(wt, 'scripts', script));
  fs.writeFileSync(path.join(wt, 'scripts/source-hashes.js'), '');
  fs.writeFileSync(path.join(wt, 'scripts/translate-prompt.md'), 'TRANSLATE\n');
  fs.writeFileSync(path.join(wt, 'scripts/review-prompt.md'), 'REVIEW\n');
  // Only shorten the timeout in this isolated copy.
  fs.writeFileSync(copy, source.replace('CALL_TIMEOUT=1800', 'CALL_TIMEOUT=10'));
  const stub = String.raw`#!@NODE@
const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process');
const root = path.dirname(__dirname), tool = path.basename(process.argv[1]), args = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json')));
const wt = path.join(root, '.claude/worktrees/auto-translate');
fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify({ tool, args, cwd: process.cwd() }) + '\n');
if (tool === 'git') {
  if (args.includes('show')) {
    if (!config.reexec) process.exit(1);
    process.stdout.write(fs.readFileSync(path.join(root, 'translate-local.sh'), 'utf8') + '\n# updated\n');
  }
  if (args.includes('list')) console.log('worktree ' + wt);
  if (args.includes('status') && fs.existsSync('.translate/accepted')) console.log(' M translations/js/bb/app.json');
  if (args.includes('merge') && !args.includes('--abort') && config.conflict) process.exit(1);
  if (args.includes('diff') && args.includes('--diff-filter=U') && Array.isArray(config.conflictFiles)) process.stdout.write(config.conflictFiles.map(file => file + '\n').join(''));
  if (args.includes('for-each-ref') && config.stale) process.stdout.write(config.stale.map(([name, tree]) => name + '\t' + (tree || '') + '\n').join(''));
} else if (tool === 'gh') {
  if (args[0] === 'pr' && args[1] === 'view') console.log(config.prState || 'OPEN');
  if (args[1] === 'list' && config.pr) console.log(JSON.stringify(config.pr));
  if (args[1] === 'create' && args[0] === 'pr') console.log('https://example.test/pr/1');
} else if (tool === 'node') {
  if (args[0] === '-e' || args[0].endsWith('translate-chunks.js') || args[0].endsWith('recover-results.js')) {
    const r = cp.spawnSync(process.execPath, args, { stdio: 'inherit' }); process.exit(r.status ?? 1);
  } else if (args[0].endsWith('source-hashes.js')) {
    console.log('{"seeded":0,"changed":0,"removed":0,"keys":[]}');
  } else if (args[0].endsWith('translation-worklist.js')) {
    const counter = '.translate/worklist-count';
    const call = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) + 1 : 1;
    const counts = (call === 1 ? config.counts || [2, 1] : config.remainingCounts || []), locales = {};
    const out = args[args.lastIndexOf('--out') + 1];
    fs.mkdirSync(out, { recursive: true });
    for (const file of fs.readdirSync(out)) if (file.endsWith('.json')) fs.unlinkSync(path.join(out, file));
    fs.writeFileSync(counter, String(call));
    counts.forEach((n, i) => {
      if (!n) return;
      const locale = ['aa', 'bb'][i]; locales[locale] = { js: n, php: 0 };
      const js = { 'app/x.json': Object.fromEntries(Array.from({ length: n }, (_, k) => ['k' + (k + 1), { source: 's' + (k + 1) }])) };
      fs.writeFileSync(path.join(out, locale + '.json'), JSON.stringify({ locale, counts: locales[locale], source: config.packetSource || 'original', js, php: {} }));
    });
    console.log(JSON.stringify({ total: counts.reduce((a, b) => a + b, 0), locales }));
  } else if (args[0].endsWith('seed-from-lane.js')) {
    const seeded = config.seeded || 0, out = args[args.indexOf('--out') + 1];
    if (seeded) for (const dir of ['work', 'results']) {
      fs.mkdirSync(path.join(out, dir), { recursive: true });
      fs.writeFileSync(path.join(out, dir, 'aa.json'), JSON.stringify({ locale: 'aa', js: {}, php: {} }));
    }
    console.log(JSON.stringify({ seeded, locales: {} }));
  } else if (args[0].endsWith('apply-translations.js')) {
    const results = args.includes('--results') ? args[args.indexOf('--results') + 1] : '.translate/results';
    const work = args.includes('--work') ? args[args.indexOf('--work') + 1] : '.translate/work';
    const reportFile = args.includes('--report') ? args[args.indexOf('--report') + 1] : '.translate/report.json';
    if (work === '.translate/promote/work' && results === '.translate/promote/results') {
      fs.writeFileSync(reportFile, JSON.stringify({ applied: config.seeded, files_written: ['translations/js/aa/app/x.json'] }));
      fs.writeFileSync('.translate/accepted', '');
      process.exit(0);
    }
    const locales = [...new Set(fs.readdirSync(results).filter(f => f.endsWith('.json')).map(f => f.replace(/(\.part\d+)?\.json$/, '')))];
    const report = { applied: locales.length, files_written: locales.map(l => 'translations/js/' + l + '/app.json') };
    fs.writeFileSync(reportFile, JSON.stringify(report));
    fs.writeFileSync('.translate/report.md', 'REPORT\n');
    if (locales.length) fs.writeFileSync('.translate/accepted', '');
    console.log(JSON.stringify({ applied: locales.length, rejected: 0, warnings: 0, files: locales.length }));
  } else if (args[0].endsWith('validate-translations.js')) process.exit(config.invalid ? 1 : 0);
  else if (args[0].endsWith('check-translation-quality.js')) console.log('QUALITY');
  else if (args[0].endsWith('check-completeness.js')) console.log('Details\nErrors:   0\nWarnings: 2');
  else if (args[0].endsWith('cleanup-stale-keys.js')) console.log('Removed 0 stale keys from 0 files.');
  else if (args[0].endsWith('generate-mo-files.js')) console.log('generate-mo: wrote 1 .mo files');
  else process.exit(99);
} else if (tool === 'codex' || tool === 'claude') {
  const prompt = fs.readFileSync(0, 'utf8');
  fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify({ tool: 'prompt', prompt }) + '\n');
  if (config.fail && /\/aa(?:\.part\d+)?\.json/.test(prompt)) process.exit(1);
  if (config.failReview && prompt.startsWith('REVIEW') && (config.failReview === true || prompt.includes(config.failReview))) process.exit(1);
  if (config.hang) {
    const child = cp.spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    fs.writeFileSync(path.join(root, 'child.pid'), String(child.pid));
    setInterval(() => {}, 1000);
  } else {
    // printOnly: the translate pass prints its results (codex also as its -o last message) instead of writing them.
    const printOnly = config.printOnly && prompt.startsWith('TRANSLATE');
    let last;
    for (const match of prompt.matchAll(/- (\S+) -> (\.translate\/results\/([\w.]+)\.json)/g)) {
      const packet = JSON.parse(fs.readFileSync(match[1], 'utf8'));
      const js = Object.fromEntries(Object.entries(packet.js).map(([file, entries]) => [file,
        Object.fromEntries(Object.keys(entries).map(key => [key, 'translated ' + key]))]));
      last = JSON.stringify({ locale: match[3].split('.')[0], js });
      if (printOnly) console.log(last); else fs.writeFileSync(match[2], last);
    }
    if (printOnly && tool === 'codex' && last) fs.writeFileSync(args[args.indexOf('-o') + 1], last);
  }
}
`.replace('@NODE@', process.execPath);
  for (const tool of ['git', 'gh', 'pnpm', 'node', 'codex', 'claude']) fs.writeFileSync(path.join(bin, tool), stub, { mode: 0o755 });
  let result = run({ counts: [] });
  assert.ok(!result.calls.some(c => c.args[0]?.endsWith('cleanup-stale-keys.js')));
  assert.ok(result.calls.some(c => isCall(c, 'gh', 'pr', 'list')), 'caller PATH gh wins over Homebrew');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /nothing to translate/);
  assert.ok(!result.calls.some(c => ['codex', 'claude'].includes(c.tool)));
  result = run({ counts: [], stale: [['auto-translate/20260924-074243', ''], ['auto-translate/next/20261005-162857', ''], ['auto-translate/next/20261005-165429', wt]] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.filter(c => isCall(c, 'git', 'for-each-ref')).length, 1);
  assert.ok(result.calls.some(c => isCall(c, 'git', 'for-each-ref', '--merged', 'origin/main', 'refs/heads/auto-translate/')));
  const pruned = result.calls.filter(c => isCall(c, 'git', 'branch', '-D'));
  assert.deepEqual(pruned.map(c => c.args[c.args.length - 1]), ['auto-translate/20260924-074243', 'auto-translate/next/20261005-162857']);
  assert.ok(pruned.every(c => c.cwd === wt));
  assert.ok(result.calls.findIndex(c => isCall(c, 'git', 'checkout')) < result.calls.indexOf(pruned[0]));
  assert.ok(result.calls.indexOf(pruned[0]) < result.calls.findIndex(c => c.tool === 'pnpm'));
  assert.match(result.stdout, /pruned 2 merged local branches/);
  result = run({ counts: [], stale: [['auto-translate/next/20261005-162857', '']] }, ['--base', 'next']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some(c => isCall(c, 'git', 'for-each-ref', 'origin/next')));
  assert.equal(result.calls.filter(c => isCall(c, 'git', 'branch', '-D')).length, 1);
  result = run({ stale: [['auto-translate/20260924-074243', '']] }, ['--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.calls.some(c => isCall(c, 'git', 'for-each-ref') || isCall(c, 'git', 'branch')));
  assert.doesNotMatch(result.stdout, /pruned/);
  result = run({ counts: [] });
  assert.ok(!result.calls.some(c => isCall(c, 'git', 'branch')));
  assert.doesNotMatch(result.stdout, /pruned/);
  result = run({ reexec: true }, ['--dry-run', '--base', 'stack', '--locale', 'bb']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).total, 3);
  assert.equal(result.calls.filter(c => isCall(c, 'git', 'show')).length, 1);
  assert.equal(result.calls.filter(c => isCall(c, 'git', 'fetch')).length, 2);
  assert.ok(result.calls.some(c => isCall(c, 'git', 'checkout', 'origin/stack')));
  assert.ok(result.calls.some(c => isCall(c, 'git', 'checkout') && c.args.some(arg => /^auto-translate\/stack\/\d{8}-\d{6}$/.test(arg))));
  assert.ok(result.calls.some(c => isCall(c, 'node', '--locale', 'bb')));
  assert.ok(!result.calls.some(c => ['codex', 'claude'].includes(c.tool)));
  result = run({ fail: true }, ['--max-per-call', '1', '--base', 'stack', '--translator', 'codex', '--model', 'chosen', '--review-model', 'chosen-review', '--effort', 'high'], { TRANSLATE_TRANSLATOR: 'claude', TRANSLATE_MODEL: 'env-model', TRANSLATE_REVIEW_MODEL: 'env-review', TRANSLATE_EFFORT: 'low' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.filter(c => c.tool === 'codex').length, 4);
  assert.ok(result.calls.filter(c => c.tool === 'codex').every(c => c.cwd === wt && c.args.includes('model_reasoning_effort="high"')));
  assert.deepEqual(result.calls.filter(c => c.tool === 'codex').map(c => c.args[c.args.indexOf('-m') + 1]), ['chosen', 'chosen', 'chosen', 'chosen-review']);
  assert.deepEqual(result.calls.filter(c => c.tool === 'prompt' && c.prompt.startsWith('TRANSLATE')).map(c =>
    [...c.prompt.matchAll(/^- (\S+) ->/gm)].map(m => m[1])), [
    ['.translate/parts/aa.part1.json'], ['.translate/parts/aa.part2.json'], ['.translate/work/bb.json'],
  ]);
  assert.match(fs.readFileSync(path.join(wt, '.translate/pr-body.md'), 'utf8'), /Applied 1 strings for 1 locales \(bb\); translator: codex \(chosen\); review: chosen-review\.[\s\S]*REPORT[\s\S]*QUALITY[\s\S]*Errors:   0[\s\S]*Warnings: 2[\s\S]*Generated by scripts\/translate-local.sh/);
  assert.ok(result.calls.some(c => isCall(c, 'gh', 'pr', 'create', '--base', 'stack')));
  assert.ok(result.calls.some(c => isCall(c, 'gh', 'pr', 'create') && c.args[c.args.indexOf('--title') + 1].endsWith(' (stack)')));
  assert.ok(result.calls.some(c => isCall(c, 'git', 'push', '--quiet', '-u', 'origin')));
  assert.ok(result.calls.filter(c => isCall(c, 'git', 'reset') || isCall(c, 'git', 'clean') || isCall(c, 'git', 'checkout')).every(c => c.cwd === wt));
  assert.match(result.stdout, /chunk 1 returned no results for aa\.part1/);
  assert.match(result.stdout, /chunk 2 returned no results for aa\.part2/);
  assert.doesNotMatch(result.stdout, /no results for bb/);
  for (const log of ['chunk-1.log', 'review-3.log']) assert.ok(fs.existsSync(path.join(root, '.claude/translate-logs/stack', log)), log);
  result = run({ counts: [2] }, ['--max-per-call', '1', '--no-review']);
  assert.equal(result.status, 0, result.stderr);
  for (const n of [1, 2]) assert.ok(fs.existsSync(path.join(wt, `.translate/results/aa.part${n}.json`)));
  assert.ok(!fs.existsSync(path.join(wt, '.translate/results/aa.json')));
  const apply = result.calls.find(c => c.tool === 'node' && c.args[0].endsWith('apply-translations.js'));
  assert.equal(apply.args[apply.args.indexOf('--parts') + 1], '.translate/parts');
  assert.equal(result.calls.filter(c => c.tool === 'prompt').length, 2);
  assert.ok(result.calls.filter(c => c.tool === 'prompt').every(c => [...c.prompt.matchAll(/^- \S+ ->/gm)].length === 1));
  result = run({ counts: [2] }, ['--max-per-call', '1']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.filter(c => c.tool === 'prompt' && c.prompt.startsWith('REVIEW')).map(c =>
    [...c.prompt.matchAll(/^- (.+)$/gm)].map(m => m[1])), [
    ['.translate/parts/aa.part1.json -> .translate/results/aa.part1.json'],
    ['.translate/parts/aa.part2.json -> .translate/results/aa.part2.json'],
  ]);
  const pr = { number: 42, headRefName: 'auto-translate/existing', url: 'https://example.test/pr/42' };
  result = run({ pr, failReview: true }, ['--translator', 'claude']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.filter(c => c.tool === 'claude').every(c => c.args.includes('sonnet')));
  assert.ok(result.calls.some(c => isCall(c, 'gh', 'comment', '42')));
  assert.ok(result.calls.some(c => isCall(c, 'gh', 'pr', 'view', '42')));
  assert.ok(result.calls.some(c => isCall(c, 'git', 'push')));
  assert.ok(result.calls.some(c => isCall(c, 'git', 'merge', 'origin/main')));
  assert.match(result.stdout, /review 1 failed/);
  assert.match(fs.readFileSync(path.join(wt, '.translate/pr-body.md'), 'utf8'), /translator: claude \(\S+\); review: skipped \(sonnet failed on 1 chunks\)\./);
  for (const prState of ['MERGED', 'CLOSED']) {
    result = run({ pr, prState, counts: [1], remainingCounts: [1] }, ['--no-review']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`PR 42 is ${prState}; dropping this pass`));
    assert.ok(!result.calls.some(c => isCall(c, 'git', 'commit')));
    assert.ok(!result.calls.some(c => isCall(c, 'git', 'push')));
    assert.ok(!result.calls.some(c => isCall(c, 'gh', 'comment', '42')));
    assert.ok(!fs.existsSync(path.join(root, '.claude/auto-translate.state')));
  }
  result = run({ counts: [1] }, ['--no-review']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.calls.some(c => isCall(c, 'gh', 'pr', 'view')));
  result = run({ counts: [2], failReview: 'part2' }, ['--max-per-call', '1']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(fs.readFileSync(path.join(wt, '.translate/pr-body.md'), 'utf8'), /review: gpt-6-luna on 1 of 2 chunks \(1 failed\)\./);
  result = run();
  assert.equal(result.status, 0, result.stderr);
  const sourceHashIndex = result.calls.findIndex(c => isCall(c, 'node', 'scripts/source-hashes.js'));
  const worklistIndex = result.calls.findIndex(c => isCall(c, 'node', 'scripts/translation-worklist.js'));
  assert.ok(sourceHashIndex !== -1 && sourceHashIndex < worklistIndex);
  assert.ok(result.calls.some(c => isCall(c, 'node', 'scripts/seed-from-lane.js', '--ref', 'origin/next', '--base', 'origin/main')));
  const cleanupIndex = result.calls.findIndex(c => c.tool === 'node' && c.args[0] === 'scripts/cleanup-stale-keys.js');
  assert.ok(cleanupIndex !== -1);
  assert.ok(cleanupIndex > result.calls.findIndex(c => isCall(c, 'node', 'scripts/apply-translations.js')));
  assert.ok(cleanupIndex < result.calls.findIndex(c => isCall(c, 'git', 'commit')));
  assert.match(result.stdout, /Removed 0 stale keys from 0 files\./);
  assert.deepEqual(result.calls.filter(c => c.tool === 'codex').map(c => c.args[c.args.indexOf('-m') + 1]), ['gpt-6-luna', 'gpt-6-luna']);
  assert.match(fs.readFileSync(path.join(wt, '.translate/pr-body.md'), 'utf8'), /translator: codex \(gpt-6-luna\); review: gpt-6-luna\./);
  assert.ok(fs.existsSync(path.join(root, '.claude/translate-logs/main/chunk-1.log')));
  assert.ok(!fs.existsSync(path.join(root, '.claude/translate-logs/main/chunk-2.log')));
  for (const translator of ['codex', 'claude']) {
    result = run({}, ['--translator', translator], { TRANSLATE_MODEL: 'env-model', TRANSLATE_REVIEW_MODEL: 'env-review' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls.filter(c => c.tool === translator).map(c => c.args[c.args.indexOf(translator === 'codex' ? '-m' : '--model') + 1]), ['env-model', 'env-review']);
  }
  // Results printed but not written are recovered: codex from its -o last message, claude from the chunk log.
  for (const translator of ['codex', 'claude']) {
    result = run({ counts: [1], printOnly: true }, translator === 'codex' ? [] : ['--translator', 'claude']);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(fs.existsSync(path.join(wt, '.translate/results/aa.json')));
    assert.match(result.stdout, /recovered aa from the translator's last message/);
    assert.doesNotMatch(result.stdout, /returned no results for aa/);
    assert.ok(result.calls.some(c => c.tool === 'prompt' && c.prompt.startsWith('REVIEW') && c.prompt.includes('.translate/work/aa.json')));
    const [translate, review] = result.calls.filter(c => c.tool === translator);
    if (translator === 'codex') {
      assert.equal(translate.args[translate.args.indexOf('-o') + 1], path.join(wt, '.translate/last-message'));
      assert.ok(!review.args.includes('-o'));
    } else {
      assert.match(fs.readFileSync(path.join(wt, '.translate/logs/chunk-1.log'), 'utf8'), /"locale":"aa"/);
    }
  }
  result = run({ invalid: true }, ['--no-review']);
  assert.equal(result.status, 1);
  assert.ok(!result.calls.some(c => isCall(c, 'git', 'commit') || isCall(c, 'git', 'push')));
  assert.equal(result.calls.filter(c => c.tool === 'codex').length, 1);
  result = run({ pr, conflict: true });
  assert.equal(result.status, 1);
  assert.ok(result.calls.some(c => isCall(c, 'git', 'merge', '--abort')));
  assert.ok(!result.calls.some(c => c.tool === 'pnpm'));
  result = run({ pr, conflict: true, conflictFiles: ['translations/php/aa/x-aa.mo'], counts: [] });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some(c => isCall(c, 'git', 'checkout', '--theirs', '--', 'translations/php/aa/x-aa.mo')));
  assert.ok(result.calls.some(c => isCall(c, 'node', 'scripts/generate-mo-files.js')));
  assert.ok(result.calls.some(c => isCall(c, 'git', 'add', '--', 'translations/php/*.mo')));
  assert.ok(result.calls.some(c => isCall(c, 'git', 'commit', '--no-edit')));
  assert.ok(result.calls.some(c => isCall(c, 'git', 'push', 'origin', 'auto-translate/existing')));
  assert.ok(result.calls.findIndex(c => isCall(c, 'node', 'scripts/generate-mo-files.js')) < result.calls.findIndex(c => c.tool === 'pnpm'));
  assert.ok(!result.calls.some(c => isCall(c, 'git', 'merge', '--abort')));
  assert.match(result.stdout, /rebuilt 1 conflicted \.mo files/);
  assert.match(result.stdout, /nothing to translate/);
  result = run({ pr, conflict: true, conflictFiles: ['translations/php/aa/x-aa.mo', 'translations/php/aa/x-aa.po'] });
  assert.equal(result.status, 1);
  assert.ok(result.calls.some(c => isCall(c, 'git', 'merge', '--abort')));
  assert.ok(!result.calls.some(c => isCall(c, 'node', 'scripts/generate-mo-files.js')));
  assert.ok(!result.calls.some(c => isCall(c, 'git', 'push')));
  assert.match(result.stdout, /merge failed for PR 42/);
  result = run({ pr, conflict: true, conflictFiles: ['translations/php/aa/x-aa.mo'], counts: [] }, ['--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some(c => isCall(c, 'git', 'commit')));
  assert.ok(!result.calls.some(c => isCall(c, 'git', 'push')));
  result = run({ pr: { ...pr, headRefName: 'main' }, conflict: true, conflictFiles: ['translations/php/aa/x-aa.mo'], counts: [] });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /refusing to push to main/);
  assert.ok(!result.calls.some(c => isCall(c, 'git', 'push')));
  for (const branch of ['main', 'stack']) {
    result = run({ pr: { ...pr, headRefName: branch } }, ['--base', 'stack', '--no-review']);
    assert.equal(result.status, 1);
    assert.ok(!result.calls.some(c => isCall(c, 'git', 'push')));
    assert.match(fs.readFileSync(path.join(wt, '.translate/pr-body.md'), 'utf8'), /translator: codex \(gpt-6-luna\); review: skipped\./);
  }
  result = run({ counts: [1], hang: true });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /chunk 1 failed or timed out/);
  assert.match(result.stdout, /no translations accepted/);
  assert.throws(() => process.kill(Number(fs.readFileSync(path.join(root, 'child.pid'))), 0), { code: 'ESRCH' });
  fs.writeFileSync(callsFile, '');
  const locked = spawnSync('/bin/bash', ['-c', 'exec 9>"$1"; /usr/bin/lockf -s -t 0 9; /bin/bash "$2" 9>&-', 'test', path.join(root, '.claude/auto-translate.lock'), copy], { env, encoding: 'utf8', timeout: 60000 });
  assert.equal(locked.status, 0, locked.stderr);
  assert.match(locked.stdout, /already running/);
  assert.ok(!readCalls().some(c => isCall(c, 'git', 'reset')));
  assert.ok(!readCalls().some(c => isCall(c, 'git', 'for-each-ref')));
  assert.ok(fs.existsSync(path.join(root, '.claude/auto-translate.lock')));
  result = run({ counts: [101] }, ['--no-review']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.filter(c => c.tool === 'prompt' && c.prompt.startsWith('TRANSLATE')).map(c =>
    [...c.prompt.matchAll(/^- (\S+) ->/gm)].map(m => m[1])), [['.translate/parts/aa.part1.json'], ['.translate/parts/aa.part2.json']]);
  const state = path.join(root, '.claude/auto-translate.state');
  const started = Math.floor(Date.now() / 1000);
  result = run({ counts: [1], remainingCounts: [1], fail: true }, ['--no-review', '--locale', 'aa']);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /no translations accepted/);
  const recorded = fs.readFileSync(state, 'utf8');
  const lines = recorded.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.ok(Number(lines[0]) >= started && Number(lines[0]) <= Math.floor(Date.now() / 1000));
  for (const dir of ['work', 'remaining']) {
    const folder = path.join(wt, '.translate', dir);
    const content = fs.readdirSync(folder).filter(f => f.endsWith('.json')).sort().map(f => fs.readFileSync(path.join(folder, f), 'utf8')).join('');
    assert.equal(lines[1], createHash('sha256').update(content).digest('hex'));
  }
  assert.ok(result.calls.some(c => isCall(c, 'node', 'scripts/translation-worklist.js', '--out', '.translate/remaining', '--locale', 'aa')));
  for (const translator of ['codex', 'claude']) {
    result = run({ counts: [1] }, ['--translator', translator]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /same work as an unsuccessful run at .*Z; skipping the model until .*Z \(pass --retry to override\)/);
    assert.ok(!result.calls.some(c => ['codex', 'claude'].includes(c.tool)));
    assert.equal(fs.readFileSync(state, 'utf8'), recorded);
  }
  assert.ok(fs.existsSync(path.join(root, '.claude/translate-logs/main/chunk-1.log')));
  result = run({ counts: [1], remainingCounts: [1] }, ['--base', 'next']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some(c => c.tool === 'codex'));
  assert.ok(fs.existsSync(path.join(root, '.claude/auto-translate.next.state')));
  assert.equal(fs.readFileSync(state, 'utf8'), recorded);
  result = run({ counts: [1] }, ['--base', 'next']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /skipping the model/);
  assert.ok(!result.calls.some(c => ['codex', 'claude'].includes(c.tool)));
  result = run({ counts: [1], remainingCounts: [1] }, ['--retry']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some(c => c.tool === 'codex'));
  result = run({ counts: [1], remainingCounts: [1], packetSource: 'changed' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some(c => c.tool === 'codex'));
  const changed = fs.readFileSync(state, 'utf8').trim().split('\n');
  assert.notEqual(changed[1], lines[1]);
  changed[0] = String(Math.floor(Date.now() / 1000) - 86401);
  fs.writeFileSync(state, changed.join('\n') + '\n');
  result = run({ counts: [1], remainingCounts: [1], packetSource: 'changed' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some(c => c.tool === 'codex'));
  result = run({ counts: [2, 1], remainingCounts: [1], invalid: true }, ['--no-review']);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /validation failed/);
  assert.ok(!fs.existsSync(state));
  result = run({ counts: [1], remainingCounts: [1] });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some(c => c.tool === 'codex'));
  assert.equal(fs.readFileSync(state, 'utf8').trim().split('\n').length, 2);
  result = run({ counts: [1] });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /skipping the model/);
  assert.ok(!result.calls.some(c => ['codex', 'claude'].includes(c.tool)));
  result = run({ counts: [1], remainingCounts: [] }, ['--retry']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some(c => c.tool === 'codex'));
  assert.ok(!fs.existsSync(state));
  result = run({ counts: [2], seeded: 2, remainingCounts: [] });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.calls.some(c => ['codex', 'claude'].includes(c.tool)));
  assert.ok(!result.calls.some(c => isCall(c, 'node', 'scripts/translate-chunks.js', 'plan')));
  assert.ok(result.calls.some(c => isCall(c, 'git', 'commit') && c.args.some(arg => arg.includes('translate 2 strings'))));
  assert.ok(result.calls.some(c => isCall(c, 'gh', 'pr', 'create')));
  assert.match(fs.readFileSync(path.join(wt, '.translate/pr-body.md'), 'utf8'), /Promoted 2 strings from next \(identical English source\)\.\n\nApplied 2 strings for 1 locales \(aa\); translator: codex \(gpt-6-luna\); review: skipped\./);
  result = run({ counts: [2, 1], seeded: 2, remainingCounts: [0, 1] });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some(c => c.tool === 'codex'));
  const prompts = result.calls.filter(c => c.tool === 'prompt');
  assert.ok(prompts.length > 0);
  for (const { prompt } of prompts) {
    assert.match(prompt, /\/bb\.json/);
    assert.doesNotMatch(prompt, /\/aa\.json/);
  }
  assert.match(fs.readFileSync(path.join(wt, '.translate/pr-body.md'), 'utf8'), /Promoted 2 strings from next \(identical English source\)\.\n\nApplied 3 strings for 2 locales \(aa, bb\)/);
  for (const args of [['--base', 'next'], ['--dry-run']]) {
    result = run({ seeded: 2 }, args);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.calls.some(c => isCall(c, 'node', 'scripts/seed-from-lane.js')));
  }
  const postPromotion = JSON.stringify({
    locale: 'bb', counts: { js: 1, php: 0 }, source: 'original',
    js: { 'app/x.json': { k1: { source: 's1' } } }, php: {},
  });
  const promotedState = `${Math.floor(Date.now() / 1000)}\n${createHash('sha256').update(postPromotion).digest('hex')}\n`;
  fs.writeFileSync(state, promotedState);
  const keptLog = path.join(root, '.claude/translate-logs/main/chunk-1.log');
  assert.ok(fs.existsSync(keptLog), 'kept log before promote-only skip');
  result = run({ counts: [2, 1], seeded: 2, remainingCounts: [0, 1] });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /skipping the model/);
  assert.ok(fs.existsSync(keptLog), 'kept log survives promote-only skip');
  assert.ok(!result.calls.some(c => ['codex', 'claude'].includes(c.tool)));
  assert.ok(result.calls.some(c => isCall(c, 'git', 'commit')));
  assert.ok(result.calls.some(c => isCall(c, 'gh', 'pr', 'create')));
  assert.equal(fs.readFileSync(state, 'utf8'), promotedState);
  console.log('translate-local checks passed');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
