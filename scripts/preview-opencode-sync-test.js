'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const script = path.join(__dirname, 'preview-opencode-sync.js');
const ledger = '.agent-skills-sync.json';
const skill = 'skills/example/SKILL.md';
const command = 'commands/check.md';

function run(program, args, expectsSuccess = true) {
  const result = spawnSync(program, args, { encoding: 'utf8' });
  if (expectsSuccess) assert.equal(result.status, 0, result.stderr + result.stdout);
  else assert.notEqual(result.status, 0, result.stderr + result.stdout);
  return result;
}

function fixture(t, assetRoot = '.opencode') {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-sync-test-'));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  const source = path.join(temporary, 'source');
  const target = path.join(temporary, 'target');
  const git = (root, ...args) => run('git', ['-C', root, ...args]).stdout.trim();
  for (const root of [source, target]) {
    fs.mkdirSync(root);
    git(root, 'init', '-q');
    git(root, 'config', 'user.email', 'sync-test@example.invalid');
    git(root, 'config', 'user.name', 'Sync Test');
    git(root, 'config', 'core.autocrlf', 'false');
  }
  function write(root, file, content) {
    const destination = path.join(root, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, content);
  }
  function commit(root) {
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'Fixture changes');
    return git(root, 'rev-parse', 'HEAD');
  }
  function preview(...options) {
    const scratch = fs.mkdtempSync(path.join(temporary, 'preview-'));
    const result = run(process.execPath, [script, 'preview', target, scratch,
      '--source', source, '--asset-root', assetRoot, ...options]);
    return { scratch, ...JSON.parse(result.stdout) };
  }
  function prepare(plan, choices, success = true) {
    const decisions = path.join(temporary, 'review.json');
    fs.writeFileSync(decisions, JSON.stringify(choices));
    return run(process.execPath, [script, 'prepare', plan.scratch, decisions], success);
  }
  function apply(plan, choices) {
    const { patch, strip } = JSON.parse(prepare(plan, choices).stdout);
    if (patch) {
      const options = ['-c', 'apply.ignoreWhitespace=no', 'apply', `-p${strip}`, '--whitespace=nowarn'];
      git(target, ...options, '--check', '--', patch);
      git(target, ...options, '--', patch);
    }
  }
  return { temporary, source, target, git, write, commit, preview, prepare, apply,
    upstream: (file, content) => write(source, `adapters/opencode/${file}`, content),
    local: (file, content) => write(target, `${assetRoot}/${file}`, content),
    read: file => fs.readFileSync(path.join(target, assetRoot, file), 'utf8'),
    tracking: () => JSON.parse(fs.readFileSync(path.join(target, ledger), 'utf8')),
  };
}

test('adopts exact files, asks about an unknown difference, and previews and cancels without writes', t => {
  const f = fixture(t);
  f.upstream(skill, 'source skill\n');
  f.upstream(command, 'source command\n');
  f.upstream('agents/new.md', 'new agent\n');
  const revision = f.commit(f.source);
  f.local(skill, 'source skill\n');
  f.local(command, 'project command\n');
  f.local('commands/project.md', 'project only\n');
  f.commit(f.target);

  const first = f.preview();
  assert.equal(first.groups[`skills/example`][0].status, 'adopt');
  assert.equal(first.groups[command][0].status, 'review');
  assert.deepEqual(first.available, ['agents/new.md']);
  f.apply(first, { groups: [] });
  assert.equal(f.git(f.target, 'status', '--porcelain'), '');
  assert.equal(f.git(f.source, 'status', '--porcelain'), '');

  f.apply(first, { groups: ['skills/example'] });
  assert.deepEqual(f.tracking().files, { [skill]: revision });
  const repeat = f.preview();
  assert.equal(repeat.groups['skills/example'][0].status, 'unchanged');
  assert.equal(JSON.parse(f.prepare(repeat, { groups: ['skills/example'] }).stdout).patch, null);
  assert.equal(f.read('commands/project.md'), 'project only\n');
});

test('merges compatible edits and defers and retries a conflicting group in a curated asset root', t => {
  const f = fixture(t, 'catalog/assets');
  f.upstream(skill, 'intro\n\nbody\n\nlast\n');
  f.upstream(command, 'original command\n');
  const base = f.commit(f.source);
  f.local(skill, 'local intro\n\nbody\n\nlast\n');
  f.local(command, 'local command\n');
  f.local('skills/example/notes.md', 'local notes\n');
  f.commit(f.target);
  f.upstream(skill, 'intro\n\nbody\n\nnew last\n');
  f.upstream(command, 'new command\n');
  f.upstream('commands/extra.md', 'extra command\n');
  const incoming = f.commit(f.source);
  const selection = path.join(f.temporary, 'selection.json');
  fs.writeFileSync(selection, JSON.stringify(['skills/example', command]));

  const plan = f.preview('--base', base, '--selection', selection);
  assert.equal(plan.groups['skills/example'][0].status, 'merge');
  assert.equal(plan.groups[command][0].reason, 'overlapping-content');
  assert.deepEqual(plan.available, ['commands/extra.md']);
  assert.match(f.prepare(plan, { groups: [command] }, false).stderr, /resolution/i);
  f.apply(plan, { groups: ['skills/example'] });
  assert.equal(f.read(skill), 'local intro\n\nbody\n\nnew last\n');
  assert.equal(f.read('skills/example/notes.md'), 'local notes\n');
  assert.equal(f.read(command), 'local command\n');
  assert.deepEqual(f.tracking().files, { [skill]: incoming });

  const retry = f.preview('--base', base, '--selection', selection);
  f.write(retry.scratch, `resolved/${command}`, 'local and new command\n');
  f.apply(retry, { groups: [command], resolutions: { [command]: 'resolved' } });
  assert.equal(f.read(command), 'local and new command\n');
  assert.equal(f.tracking().files[command], incoming);
});

test('carries project-specific reference edits to a reviewed skill-local copy', t => {
  const f = fixture(t);
  const shared = 'references/checklist.md';
  const moved = 'skills/example/references/checklist.md';
  f.upstream(skill, '[Checklist](../../references/checklist.md)\n');
  f.upstream(shared, 'Stock checklist\n');
  const base = f.commit(f.source);
  f.local(skill, '[Checklist](../../references/checklist.md)\n');
  f.local(shared, 'Project checklist\n');
  f.commit(f.target);
  f.upstream(skill, '[Checklist](references/checklist.md)\n');
  f.upstream(moved, 'Stock checklist\n');
  f.commit(f.source);

  const plan = f.preview('--base', base);
  assert.equal(plan.groups['skills/example'].find(entry => entry.file === moved).status, 'create');
  f.write(plan.scratch, `resolved/${moved}`, 'Project checklist\n');
  f.apply(plan, { groups: ['skills/example', shared], resolutions: { [moved]: 'resolved' } });
  assert.equal(f.read(moved), 'Project checklist\n');
  assert.equal(f.read(shared), 'Project checklist\n');
  assert.equal(f.read(skill), '[Checklist](references/checklist.md)\n');
  assert.equal(f.preview().groups['skills/example'].find(entry => entry.file === moved).status, 'retain');
});

test('rejects stale inputs, symlinks, and external asset paths', t => {
  const f = fixture(t);
  f.upstream(skill, 'Old skill\n');
  const base = f.commit(f.source);
  f.local(skill, 'Old skill\n');
  f.commit(f.target);
  f.upstream(skill, 'New skill\n');
  f.commit(f.source);
  const plan = f.preview('--base', base);

  f.local(skill, 'Concurrent edit\n');
  assert.match(f.prepare(plan, { groups: ['skills/example'] }, false).stderr, /stale preview/i);
  assert.equal(f.read(skill), 'Concurrent edit\n');
  f.local(skill, 'Old skill\n');
  f.write(f.target, ledger, '{}\n');
  assert.match(f.prepare(plan, { groups: ['skills/example'] }, false).stderr, /stale preview/i);
  fs.unlinkSync(path.join(f.target, ledger));

  const scratch = fs.mkdtempSync(path.join(f.temporary, 'unsafe-'));
  const args = [script, 'preview', f.target, scratch, '--source', f.source];
  assert.match(run(process.execPath, [...args, '--asset-root', '../source'], false).stderr, /unsafe relative path/i);
  if (process.platform !== 'win32') {
    const destination = path.join(f.target, '.opencode', skill);
    fs.unlinkSync(destination);
    fs.symlinkSync(path.join(f.source, 'adapters/opencode', skill), destination);
    assert.match(f.prepare(plan, { groups: ['skills/example'] }, false).stderr, /symlink/i);
    assert.match(run(process.execPath, args, false).stderr, /symlink/i);
  }
  assert.equal(fs.existsSync(path.join(f.target, ledger)), false);
  assert.equal(f.git(f.source, 'status', '--porcelain'), '');
});

test('uses verified installer provenance and remembers an approved upstream removal', t => {
  const f = fixture(t);
  f.upstream(skill, 'Old skill\n');
  f.upstream(command, 'Old command\n');
  f.upstream('agents/example.md', 'Agent\n');
  f.upstream('references/example.md', 'Reference\n');
  const installed = f.commit(f.source);
  run(process.execPath, [path.join(__dirname, 'install-opencode-assets.js'), f.target, '--source', f.source]);
  f.local(command, 'Project command\n');
  f.commit(f.target);
  f.upstream(skill, 'New skill\n');
  fs.unlinkSync(path.join(f.source, 'adapters/opencode', command));
  const incoming = f.commit(f.source);

  const first = f.preview();
  assert.equal(first.groups['skills/example'][0].status, 'update');
  assert.equal(first.groups[command][0].reason, 'upstream-removed');
  f.apply(first, { groups: ['skills/example', command], resolutions: { [command]: 'keep' } });
  assert.equal(f.read(command), 'Project command\n');
  assert.equal(f.tracking().files[command], incoming);
  assert.equal(f.preview('--base', installed).groups[command][0].status, 'retain');
  const manifest = JSON.parse(fs.readFileSync(path.join(f.target, '.opencode/agent-skills-manifest.json')));
  assert.equal(manifest.sourceRevision, installed);
});

test('requires a separate decision for an upstream deletion and applies it with its baseline', t => {
  const f = fixture(t);
  f.upstream(skill, 'Skill\n');
  f.upstream(command, 'Command\n');
  const base = f.commit(f.source);
  f.local(skill, 'Skill\n');
  f.local(command, 'Command\n');
  f.commit(f.target);
  fs.unlinkSync(path.join(f.source, 'adapters/opencode', command));
  const incoming = f.commit(f.source);

  const plan = f.preview('--base', base);
  assert.match(f.prepare(plan, { groups: [command] }, false).stderr, /resolution/i);
  assert.equal(f.read(command), 'Command\n');
  f.apply(plan, { groups: [command], resolutions: { [command]: 'delete' } });
  assert.equal(fs.existsSync(path.join(f.target, '.opencode', command)), false);
  assert.equal(f.tracking().files[command], incoming);
  assert.equal(JSON.parse(f.prepare(f.preview(), { groups: [command] }).stdout).patch, null);
});

test('prefers recorded and installer baselines over a fallback for unmanaged files', t => {
  const f = fixture(t);
  const unmanaged = 'commands/unmanaged.md';
  f.upstream(skill, 'Original skill\n');
  f.upstream(command, 'Command\n');
  f.upstream(unmanaged, 'Original unmanaged command\n');
  f.upstream('agents/example.md', 'Agent\n');
  f.upstream('references/example.md', 'Reference\n');
  const fallback = f.commit(f.source);
  f.upstream(skill, 'Installed skill\n');
  fs.unlinkSync(path.join(f.source, 'adapters/opencode', unmanaged));
  f.commit(f.source);
  run(process.execPath, [path.join(__dirname, 'install-opencode-assets.js'), f.target, '--source', f.source]);
  f.local(skill, 'Original skill\n');
  f.local(unmanaged, 'Original unmanaged command\n');
  f.commit(f.target);
  f.upstream(skill, 'Incoming skill\n');
  f.upstream(unmanaged, 'Incoming unmanaged command\n');
  const incoming = f.commit(f.source);

  const plan = f.preview('--base', fallback);
  assert.equal(plan.groups['skills/example'][0].reason, 'overlapping-content');
  assert.equal(plan.groups[unmanaged][0].status, 'update');
  assert.match(f.prepare(plan, { groups: ['skills/example'] }, false).stderr, /resolution/i);
  f.apply(plan, { groups: ['skills/example', unmanaged], resolutions: { [skill]: 'keep' } });
  assert.equal(f.read(skill), 'Original skill\n');
  assert.equal(f.read(unmanaged), 'Incoming unmanaged command\n');
  assert.equal(f.tracking().files[skill], incoming);
  assert.equal(f.preview('--base', fallback).groups['skills/example'][0].status, 'retain');

  const recorded = f.tracking();
  recorded.files[skill] = 'f'.repeat(incoming.length);
  f.write(f.target, ledger, JSON.stringify(recorded));
  assert.equal(f.preview('--base', fallback).groups['skills/example'][0].reason, 'unknown-baseline');
});

for (const checkoutPolicy of ['core.autocrlf', '.gitattributes']) {
  test(`updates and merges a CRLF checkout configured by ${checkoutPolicy} without repeat patches`, t => {
    const f = fixture(t);
    if (checkoutPolicy === 'core.autocrlf') {
      f.git(f.target, 'config', 'core.autocrlf', 'true');
    } else {
      f.write(f.target, '.gitattributes', '*.md text eol=crlf\n');
    }
    const crlf = text => text.replace(/\n/g, '\r\n');
    const stockSkill = 'Original skill\n';
    const stockCommand = 'intro\n\nbody\n\nlast\n';
    f.upstream(skill, stockSkill);
    f.upstream(command, stockCommand);
    const base = f.commit(f.source);
    f.local(skill, stockSkill);
    f.local(command, stockCommand);
    f.commit(f.target);
    fs.unlinkSync(path.join(f.target, '.opencode', skill));
    fs.unlinkSync(path.join(f.target, '.opencode', command));
    f.git(f.target, 'checkout-index', '--', `.opencode/${skill}`, `.opencode/${command}`);
    assert.equal(f.read(skill), crlf(stockSkill));
    assert.equal(f.read(command), crlf(stockCommand));
    f.local(command, crlf('local intro\n\nbody\n\nlast\n'));
    f.upstream(skill, 'Updated skill\n');
    f.upstream(command, 'intro\n\nbody\n\nnew last\n');
    const incoming = f.commit(f.source);

    const plan = f.preview('--base', base);
    assert.equal(plan.groups['skills/example'][0].status, 'update');
    assert.equal(plan.groups[command][0].status, 'merge');
    const choices = { groups: ['skills/example', command] };
    f.local(skill, stockSkill);
    assert.match(f.prepare(plan, choices, false).stderr, /stale preview/i);
    f.local(skill, crlf(stockSkill));
    f.apply(plan, choices);
    assert.equal(f.read(skill), crlf('Updated skill\n'));
    assert.equal(f.read(command), crlf('local intro\n\nbody\n\nnew last\n'));
    assert.deepEqual(f.tracking().files, { [command]: incoming, [skill]: incoming });
    if (checkoutPolicy === 'core.autocrlf') {
      assert.match(fs.readFileSync(path.join(f.target, ledger), 'utf8'), /\r\n/);
    }
    assert.equal(JSON.parse(f.prepare(f.preview(), choices).stdout).patch, null);
  });
}

test('preserves byte differences for opt-outs, mixed line endings, and non-text content', t => {
  const f = fixture(t);
  f.git(f.target, 'config', 'core.autocrlf', 'true');
  f.write(f.target, '.gitattributes', `.opencode/${skill} -text\n`);
  const files = [
    [skill, 'Stock skill\n', 'Stock skill\r\n'],
    [command, 'first\nsecond\n', 'first\r\nsecond\n'],
    ['references/binary.bin', Buffer.from([0, 10]), Buffer.from([0, 13, 10])],
    ['references/invalid-utf8.md', Buffer.from([255, 10]), Buffer.from([255, 13, 10])],
  ];
  for (const [file, incoming, local] of files) {
    f.upstream(file, incoming);
    f.local(file, local);
  }
  f.commit(f.source);
  f.commit(f.target);
  const entries = Object.values(f.preview().groups).flat();
  for (const [file] of files) {
    assert.equal(entries.find(entry => entry.file === file)?.reason, 'unknown-baseline', file);
  }
});
