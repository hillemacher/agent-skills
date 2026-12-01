#!/usr/bin/env node

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { isUtf8 } = require('node:buffer');

const PACK = 'adapters/opencode';
const LEDGER = '.agent-skills-sync.json';
const KINDS = ['agents', 'commands', 'references', 'skills'];
const HELP = [
  'Usage:',
  '  node scripts/preview-opencode-sync.js preview <target> <empty-scratch>',
  '    [--source <checkout>] [--ref <ref>] [--base <verified-ref>]',
  '    [--asset-root <relative-path>] [--selection <json-file>]',
  '  node scripts/preview-opencode-sync.js prepare <scratch> <decisions.json>',
  '',
  'Both commands write only to scratch. Selection is an array of resource paths,',
  'such as ["skills/example", "commands/check.md"]. Decisions contain a groups',
  'array and optional path-keyed resolutions: keep, incoming, resolved, or delete.',
].join('\n');

function git(cwd, args, statuses = [0], input) {
  const result = spawnSync('git', args, {
    cwd, input, maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  if (result.error) throw result.error;
  if (!statuses.includes(result.status)) {
    throw new Error(result.stderr.toString().trim() || `git ${args[0]} failed (${result.status})`);
  }
  return result;
}

function relative(value) {
  if (typeof value !== 'string' || value.split('/').some(part =>
    !part || part === '.' || /[. ]$/.test(part) || /^\.git$/i.test(part) ||
    /[\\:\x00-\x1f<>|?*"]/.test(part) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error(`Unsafe relative path: ${value}`);
  }
  return value;
}

function group(file) {
  const [type, name, ...tail] = relative(file).split('/');
  if (!KINDS.includes(type) || !name || (type === 'skills' && !tail.length)) {
    throw new Error(`Invalid asset path: ${file}`);
  }
  return type === 'skills' ? `${type}/${name}` : file;
}

function checkGroup(value) {
  const parts = relative(value).split('/');
  if (parts[0] === 'skills' ? parts.length !== 2 : group(value) !== value) {
    throw new Error(`Invalid resource selection: ${value}`);
  }
  return value;
}

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return !rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

function disjoint(...roots) {
  for (const [index, root] of roots.entries()) {
    if (roots.slice(index + 1).some(other => inside(root, other) || inside(other, root))) {
      throw new Error('Source, target, and scratch directories must be disjoint');
    }
  }
}

function lstat(file) {
  try { return fs.lstatSync(file); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function checked(root, file, directory = false) {
  let current = root;
  const parts = relative(file).split('/');
  for (const [index, name] of parts.entries()) {
    current = path.join(current, name);
    const stat = lstat(current);
    if (!stat) return null;
    if (stat.isSymbolicLink()) throw new Error(`Symlink at ${current}`);
    if (!(directory || index < parts.length - 1 ? stat.isDirectory() : stat.isFile())) {
      throw new Error(`Incompatible filesystem type at ${current}`);
    }
    if (!fs.readdirSync(path.dirname(current)).includes(name)) {
      throw new Error(`Path spelling mismatch at ${current}`);
    }
  }
  return current;
}

function repository(location) {
  const root = fs.realpathSync(location);
  const top = fs.realpathSync(git(root, ['rev-parse', '--show-toplevel']).stdout.toString().trimEnd());
  if (root !== top) throw new Error(`Pass the root of the Git worktree: ${location}`);
  return root;
}

function revision(source, ref) {
  return git(source, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).stdout.toString().trim();
}

function isCommitId(value) {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function fileData(bytes, executable = false) {
  return { bytes, sha256: digest(bytes), executable: process.platform !== 'win32' && executable };
}

function fingerprint(file) {
  return file && { sha256: file.sha256, executable: file.executable };
}

function same(left, right) {
  if (!left || !right) return left === right;
  return left.sha256 === right.sha256 && left.executable === right.executable;
}

function textConversion(target, files) {
  const autocrlf = git(target, ['config', '--type=bool-or-str', '--get', '--default', 'false',
    'core.autocrlf']).stdout.toString().trim().toLowerCase();
  const auto = autocrlf === 'true' || autocrlf === 'input';
  const input = files.map(file => file + '\0').join('');
  const { stdout } = git(target, ['check-attr', '-z', '--stdin', 'text', 'eol'], [0], input);
  const attributes = stdout.toString().split('\0');
  const converted = new Set();
  // Git returns one NUL-delimited path, attribute, and value triple per attribute.
  for (let index = 0; index + 5 < attributes.length; index += 6) {
    const [file, , text, , , eol] = attributes.slice(index, index + 6);
    if (text !== 'unset' && (auto || text === 'set' || text === 'auto' || eol === 'lf' || eol === 'crlf')) {
      converted.add(file);
    }
  }
  return converted;
}

function normalizeText(files) {
  if (!files.some(data => data?.bytes.includes(13))) return files;
  const normalized = files.map(data => {
    if (!data) return data;
    if (data.bytes.includes(0) || !isUtf8(data.bytes)) return undefined;
    const text = data.bytes.toString();
    if (!text.includes('\r')) return data;
    if (/(^|[^\r])\n|\r(?!\n)/.test(text)) return undefined;
    return fileData(Buffer.from(text.replace(/\r\n/g, '\n')), data.executable);
  });
  return normalized.includes(undefined) ? files : normalized;
}

function withCrlf(data) {
  const text = data.bytes.toString().replace(/\n/g, '\r\n');
  return fileData(Buffer.from(text), data.executable);
}

function read(root, file) {
  const destination = checked(root, file);
  if (!destination) return null;
  return fileData(fs.readFileSync(destination), Boolean(fs.statSync(destination).mode & 0o100));
}

function write(root, file, data) {
  if (!data) return;
  const destination = path.join(root, relative(file));
  checked(root, file);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const mode = data.executable ? 0o755 : 0o644;
  fs.writeFileSync(destination, data.bytes, { flag: 'wx', mode });
  fs.chmodSync(destination, mode);
}

function json(data) {
  return fileData(Buffer.from(JSON.stringify(data, null, 2) + '\n'));
}

function upstream(source) {
  const trees = new Map();
  const blobs = new Map();
  return {
    tree(commit) {
      if (!trees.has(commit)) {
        const { stdout } = git(source, ['ls-tree', '-rz', commit, '--', PACK]);
        if (!isUtf8(stdout)) throw new Error('Source asset paths must be UTF-8');
        const entries = new Map();
        for (const entry of stdout.toString().split('\0').filter(Boolean)) {
          const tab = entry.indexOf('\t');
          const full = entry.slice(tab + 1);
          const file = full.slice(PACK.length + 1);
          if (!file && full === PACK) throw new Error(`Expected source directory ${PACK}`);
          if (!KINDS.includes(file.split('/')[0])) continue;
          group(file);
          const [mode, type, oid] = entry.slice(0, tab).split(' ');
          if (type !== 'blob' || !['100644', '100755'].includes(mode)) {
            throw new Error(`Source asset must be a regular file: ${file}`);
          }
          entries.set(file, { oid, executable: mode === '100755' });
        }
        if (!entries.size) throw new Error(`No OpenCode assets at ${commit}`);
        for (const file of entries.keys()) {
          if (file.startsWith('skills/') && !entries.has(`${group(file)}/SKILL.md`)) {
            throw new Error(`Source skill lacks SKILL.md: ${group(file)}`);
          }
        }
        trees.set(commit, entries);
      }
      return trees.get(commit);
    },
    file(entry) {
      if (!entry) return null;
      if (!blobs.has(entry.oid)) {
        blobs.set(entry.oid, git(source, ['cat-file', 'blob', entry.oid]).stdout);
      }
      return fileData(blobs.get(entry.oid), entry.executable);
    },
  };
}

function localAssets(root, assetRoot) {
  const files = [];
  function walk(directory) {
    const location = checked(root, directory, true);
    if (!location) return;
    for (const entry of fs.readdirSync(location, { withFileTypes: true })) {
      const file = `${directory}/${entry.name}`;
      relative(file);
      if (entry.isDirectory()) walk(file);
      else {
        checked(root, file);
        files.push(file.slice(assetRoot.length + 1));
      }
    }
  }
  for (const type of KINDS) walk(`${assetRoot}/${type}`);
  return files;
}

function loadLedger(file, assetRoot) {
  if (!file) return {};
  const data = JSON.parse(file.bytes);
  if (data.schemaVersion !== 1 || data.pack !== PACK || data.assetRoot !== assetRoot ||
      !data.files || typeof data.files !== 'object' || Array.isArray(data.files)) {
    throw new Error(`Incompatible ${LEDGER} for ${assetRoot}`);
  }
  for (const [key, commit] of Object.entries(data.files)) {
    group(key);
    if (!isCommitId(commit)) throw new Error(`Invalid source revision for ${key}`);
  }
  return data.files;
}

function installedBases(target, assetRoot, source, history) {
  const bases = new Map();
  if (assetRoot !== '.opencode') return bases;
  try {
    const manifest = read(target, '.opencode/agent-skills-manifest.json');
    if (!manifest) return bases;
    const data = JSON.parse(manifest.bytes);
    if (data.schemaVersion === 1 && data.pack === 'agent-skills-opencode' &&
        isCommitId(data.sourceRevision) && revision(source, data.sourceRevision) === data.sourceRevision &&
        data.files && typeof data.files === 'object' && !Array.isArray(data.files)) {
      for (const [file, entry] of history.tree(data.sourceRevision)) {
        const record = data.files[`${assetRoot}/${file}`];
        if (record && history.file(entry).sha256 === record.sha256) bases.set(file, data.sourceRevision);
      }
    }
  } catch {
    // Missing or unverifiable installer data supplies no historical evidence.
    bases.clear();
  }
  return bases;
}

function merge(scratch, file, local, base, incoming) {
  let bytes;
  if (local.sha256 === base.sha256) bytes = incoming.bytes;
  else if (incoming.sha256 === base.sha256 || local.sha256 === incoming.sha256) bytes = local.bytes;
  else {
    if ([local, base, incoming].some(data => data.bytes.includes(0) || !isUtf8(data.bytes))) {
      return { reason: 'incompatible-content' };
    }
    const inputs = Object.entries({ local, base, incoming }).map(([label, data]) => {
      const location = `merge-inputs/${label}/${file}`;
      write(scratch, location, data);
      return location;
    });
    const result = git(scratch, ['merge-file', '-p', '--diff3', '-L', 'project', '-L', 'base',
      '-L', 'incoming', ...inputs],
    Array.from({ length: 128 }, (_, code) => code));
    if (result.status > 0) {
      write(scratch, `conflicts/${file}`, fileData(result.stdout));
      return { reason: 'overlapping-content' };
    }
    bytes = result.stdout;
  }
  const executable = local.executable === base.executable ? incoming.executable : local.executable;
  return { candidate: fileData(bytes, executable) };
}

function compare(scratch, file, local, incoming, base, known) {
  if (same(local, incoming)) return { status: incoming ? 'adopt' : 'retired' };
  if (!known) return { status: 'review', reason: 'unknown-baseline' };
  if (same(incoming, base)) return { status: 'retain' };
  if (!incoming) return { status: 'review', reason: 'upstream-removed' };
  if (same(local, base)) return { status: local ? 'update' : 'create', candidate: incoming };
  if (!base || !local) return { status: 'review', reason: base ? 'locally-deleted' : 'addition-collision' };
  const { candidate, reason } = merge(scratch, file, local, base, incoming);
  if (reason) return { status: 'review', reason };
  if (same(candidate, local)) return { status: 'retain' };
  return { status: 'merge', candidate };
}

function preview(targetDir, scratchDir, args) {
  const options = { '--source': path.join(__dirname, '..'), '--ref': 'HEAD', '--asset-root': '.opencode' };
  const allowed = new Set([...Object.keys(options), '--base', '--selection']);
  for (let index = 0; index < args.length; index += 2) {
    const [option, value] = args.slice(index, index + 2);
    if (!allowed.has(option) || !value || value.startsWith('--')) throw new Error(`Invalid option: ${option}`);
    options[option] = value;
  }
  const source = repository(options['--source']);
  const target = repository(targetDir);
  const scratch = fs.realpathSync(scratchDir);
  disjoint(source, target, scratch);
  if (fs.readdirSync(scratch).length) throw new Error('Scratch directory must be empty');
  const assetRoot = relative(options['--asset-root']);
  checked(target, assetRoot, true);
  const incomingRevision = revision(source, options['--ref']);
  const baseRevision = options['--base'] ? revision(source, options['--base']) : null;
  const history = upstream(source);
  const current = history.tree(incomingRevision);
  const starting = baseRevision ? history.tree(baseRevision) : new Map();
  const ledger = read(target, LEDGER);
  const tracked = loadLedger(ledger, assetRoot);
  const installed = installedBases(target, assetRoot, source, history);
  const locals = localAssets(target, assetRoot);
  const localResources = locals.filter(file => !/^skills\/[^/]+$/.test(file));
  const selection = options['--selection']
    ? JSON.parse(fs.readFileSync(options['--selection'], 'utf8'))
    : [...localResources, ...Object.keys(tracked), ...installed.keys()].map(group);
  if (!Array.isArray(selection)) throw new Error('Selection must be an array of resource paths');
  const selected = new Set(selection.map(checkGroup));
  const available = [...new Set([...current.keys()].map(group))].filter(key => !selected.has(key)).sort();
  const groups = Object.create(null);
  const paths = new Set([...current.keys(), ...starting.keys(), ...Object.keys(tracked), ...installed.keys()]);
  const knownRevisions = new Set([incomingRevision, baseRevision, ...installed.values()]);
  const selectedFiles = [...paths].filter(file => selected.has(group(file))).sort();
  const converted = textConversion(target, selectedFiles.map(file => `${assetRoot}/${file}`));

  for (const file of selectedFiles) {
    const key = group(file);
    const destination = `${assetRoot}/${file}`;
    const local = read(target, destination);
    const incoming = history.file(current.get(file));
    const prior = tracked[file] ?? installed.get(file) ?? baseRevision;
    let base = null;
    let known = false;
    if (prior) {
      if (!knownRevisions.has(prior)) {
        const lookup = git(source, ['cat-file', '-t', prior], [0, 128]);
        if (lookup.status === 0 && lookup.stdout.toString().trim() === 'commit') knownRevisions.add(prior);
      }
      if (knownRevisions.has(prior)) {
        base = history.file(history.tree(prior).get(file));
        known = true;
      }
    }

    for (const [directory, data] of Object.entries({ local, incoming, base })) {
      write(scratch, `${directory}/${file}`, data);
    }
    const snapshots = [local, incoming, base];
    const [mergeLocal, mergeIncoming, mergeBase] = converted.has(destination) ? normalizeText(snapshots) : snapshots;
    const { candidate, ...decision } = compare(scratch, file, mergeLocal, mergeIncoming, mergeBase, known);
    const checkoutCandidate = candidate && mergeLocal !== local ? withCrlf(candidate) : candidate;
    write(scratch, `candidate/${file}`, checkoutCandidate);
    const baseline = known && same(base, incoming) ? prior : incomingRevision;
    if (decision.status === 'adopt' && tracked[file] === baseline) decision.status = 'unchanged';
    (groups[key] ??= []).push({
      file, ...decision, baseline, local: fingerprint(local), incoming: fingerprint(incoming),
      candidate: fingerprint(checkoutCandidate ?? null),
    });
  }

  const plan = {
    schemaVersion: 1, source, target, assetRoot, revision: incomingRevision, base: baseRevision,
    sourceHasWorktreeChanges: options['--ref'] === 'HEAD' &&
      Boolean(git(source, ['status', '--porcelain', '--', PACK]).stdout.length),
    ledger: fingerprint(ledger), groups, available,
    targetOnly: locals.filter(file => !paths.has(file)).sort(),
  };
  write(scratch, 'plan.json', json(plan));
  return plan;
}

function prepare(scratchDir, decisionsPath) {
  const scratch = fs.realpathSync(scratchDir);
  const plan = JSON.parse(read(scratch, 'plan.json').bytes);
  const target = repository(plan.target);
  const source = repository(plan.source);
  disjoint(source, target, scratch);
  if (plan.schemaVersion !== 1 || !isCommitId(plan.revision)) throw new Error('Invalid preview');
  const assetRoot = relative(plan.assetRoot);
  const ledger = read(target, LEDGER);
  if (!same(ledger, plan.ledger)) throw new Error(`Stale preview: ${LEDGER} changed`);
  const tracked = loadLedger(ledger, assetRoot);
  const { groups, resolutions = {} } = JSON.parse(fs.readFileSync(decisionsPath, 'utf8'));
  if (!Array.isArray(groups) || new Set(groups).size !== groups.length ||
      !resolutions || typeof resolutions !== 'object' || Array.isArray(resolutions)) {
    throw new Error('Invalid review decisions');
  }
  const used = new Set();
  const edits = new Map();
  for (const key of groups) {
    checkGroup(key);
    if (!Object.hasOwn(plan.groups, key)) throw new Error(`Unknown preview group: ${key}`);
    for (const entry of plan.groups[key]) {
      const { file, local, incoming, candidate, status, baseline } = entry;
      if (group(file) !== key || !isCommitId(baseline)) throw new Error('Invalid preview entry');
      const destination = `${assetRoot}/${file}`;
      const original = read(target, destination);
      if (!same(original, local)) throw new Error(`Stale preview: ${destination} changed`);
      let result = original;
      const decided = Object.hasOwn(resolutions, file);
      if (status === 'review' && !decided) throw new Error(`A resolution is required for ${file}`);
      if (decided) {
        used.add(file);
        switch (resolutions[file]) {
          case 'keep': break;
          case 'incoming':
            if (!incoming) throw new Error(`Use an explicit delete decision for ${file}`);
            result = read(scratch, `incoming/${file}`);
            if (!same(result, incoming)) throw new Error(`Incoming snapshot changed: ${file}`);
            break;
          case 'resolved':
            if (!incoming) throw new Error(`Use keep or delete for a retired file: ${file}`);
            result = read(scratch, `resolved/${file}`);
            if (!result) throw new Error(`Missing resolved file: ${file}`);
            break;
          case 'delete':
            if (status !== 'review' || incoming || !original) {
              throw new Error(`Delete is only for a file pending removal: ${file}`);
            }
            result = null;
            break;
          default: throw new Error(`Unknown resolution for ${file}`);
        }
      } else if (candidate) {
        result = read(scratch, `candidate/${file}`);
        if (!same(result, candidate)) throw new Error(`Candidate changed: ${file}`);
      }
      if (!same(original, result)) edits.set(destination, { original, result });
      tracked[file] = baseline;
    }
  }
  if (Object.keys(resolutions).some(file => !used.has(file))) throw new Error('Unused file resolution');
  const files = Object.fromEntries(Object.entries(tracked).sort(([left], [right]) => left.localeCompare(right)));
  if (groups.length && (ledger || Object.keys(files).length)) {
    const result = json({ schemaVersion: 1, pack: PACK, assetRoot, files });
    let existing = ledger;
    if (ledger?.bytes.includes(13) && textConversion(target, [LEDGER]).has(LEDGER)) {
      [existing] = normalizeText([ledger, result]);
    }
    if (!same(existing, result)) {
      edits.set(LEDGER, { original: ledger, result: existing !== ledger ? withCrlf(result) : result });
    }
  }
  if (!edits.size) return { patch: null };

  const patchDirectory = fs.mkdtempSync(path.join(scratch, 'review-'));
  for (const directory of ['before', 'after']) fs.mkdirSync(path.join(patchDirectory, directory));
  for (const [destination, { original, result }] of edits) {
    write(patchDirectory, `before/${destination}`, original);
    write(patchDirectory, `after/${destination}`, result);
  }
  // Full context guards the reviewed preimage. -p2 strips a/b and before/after.
  const { stdout } = git(patchDirectory, ['-c', 'core.quotePath=true', 'diff', '--no-index', '--binary',
    '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--full-index',
    '--unified=1000000', '--src-prefix=a/', '--dst-prefix=b/', '--', 'before', 'after'], [1]);
  write(patchDirectory, 'reviewed.patch', fileData(stdout));
  return { patch: path.join(patchDirectory, 'reviewed.patch'), strip: 2, changed: [...edits.keys()] };
}

try {
  const [command, first, second, ...args] = process.argv.slice(2);
  if (command === '--help' || command === '-h') console.log(HELP);
  else if (command === 'preview' && first && second) console.log(JSON.stringify(preview(first, second, args)));
  else if (command === 'prepare' && first && second && !args.length) console.log(JSON.stringify(prepare(first, second)));
  else throw new Error(HELP);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
