import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(ROOT, 'guards', 'codebase-map.mjs')

function withTmpDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pure-map-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function runMap(root, ...args) {
  return spawnSync(process.execPath, [SCRIPT, String(root), ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 30_000,
  })
}

function writeFiles(root, files) {
  for (const [relpath, text] of Object.entries(files)) {
    const full = join(root, relpath)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, text, 'utf8')
  }
}

function git(cwd, args, input = undefined) {
  return execFileSync('git', args, {
    cwd,
    input,
    stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 30_000,
  })
}

test('lists exports and skips vendored and test files', () => withTmpDir(tmp => {
  writeFiles(tmp, {
    'app/models.py': 'class Article:\n    pass\n\ndef load_users():\n    pass\n',
    'app/text.py': 'def slugify(title):\n    return title\n',
    'app/tests/test_text.py': 'def test_slugify():\n    pass\n',
    'fixtures/sample.py': 'def fixture_only():\n    pass\n',
    'node_modules/pkg/index.js': 'export function vendored() {}\n',
    'web/src/App.tsx': 'export default function App() { return null; }\n',
  })
  git(tmp, ['init', '-q'])
  git(tmp, ['add', '-A'])

  const proc = runMap(tmp)
  assert.equal(proc.status, 0, proc.stderr)
  const appLine = proc.stdout.split('\n').find(line => line.startsWith('app/:'))
  assert.ok(appLine)
  const names = new Set(appLine.split(': ', 2)[1].split(', '))
  for (const expected of ['Article', 'load_users', 'slugify']) {
    assert.ok(names.has(expected), `missing ${expected}`)
  }
  assert.ok(proc.stdout.includes('web/src/: App'))
  assert.ok(!proc.stdout.includes('test_slugify'))
  assert.ok(!proc.stdout.includes('fixture_only'))
  assert.ok(!proc.stdout.includes('vendored'))
}))

test('respects budget and prefers shared directories', () => withTmpDir(tmp => {
  writeFiles(tmp, {
    'zzz/plain.py': 'def plain_helper():\n    pass\n',
    'lib/util.py': 'def shared_helper():\n    pass\n',
  })
  const proc = runMap(tmp, '--budget', '25')
  assert.equal(proc.status, 0, proc.stderr)
  assert.ok(proc.stdout.includes('lib/: shared_helper'))
  assert.ok(!proc.stdout.includes('zzz/'))
  assert.ok(proc.stdout.includes('1 个目录未列出'))
}))

test('includes untracked files but respects .gitignore', () => withTmpDir(tmp => {
  writeFiles(tmp, {
    'app/tracked.py': 'def tracked_fn():\n    pass\n',
    'app/new.py': 'def new_fn():\n    pass\n',
    '.gitignore': 'app/ignored.py\n',
    'app/ignored.py': 'def ignored_fn():\n    pass\n',
  })
  git(tmp, ['init', '-q'])
  git(tmp, ['add', 'app/tracked.py', '.gitignore'])

  const proc = runMap(tmp)
  assert.equal(proc.status, 0, proc.stderr)
  assert.ok(proc.stdout.includes('tracked_fn'))
  assert.ok(proc.stdout.includes('new_fn'))
  assert.ok(!proc.stdout.includes('ignored_fn'))
}))

test('walks non-git directory and extracts Go declarations', () => withTmpDir(tmp => {
  writeFiles(tmp, {
    'src/main.go': 'package main\n\nfunc Serve() {}\n\ntype Server struct{}\n',
  })
  const proc = runMap(tmp)
  assert.equal(proc.status, 0, proc.stderr)
  assert.ok(proc.stdout.includes('src/: Serve, Server'))
}))

test('walk and git modes include 4th level but exclude 5th level', () => withTmpDir(tmp => {
  writeFiles(tmp, {
    'a/b/c/d/deep.py': 'def deep_fn():\n    pass\n',
    'a/b/c/d/e/too_deep.py': 'def too_deep_fn():\n    pass\n',
  })
  const walkProc = runMap(tmp)
  assert.equal(walkProc.status, 0, walkProc.stderr)
  assert.ok(walkProc.stdout.includes('deep_fn'))
  assert.ok(!walkProc.stdout.includes('too_deep_fn'))

  git(tmp, ['init', '-q'])
  git(tmp, ['add', '-A'])
  const gitProc = runMap(tmp)
  assert.equal(gitProc.status, 0, gitProc.stderr)
  assert.ok(gitProc.stdout.includes('deep_fn'))
  assert.ok(!gitProc.stdout.includes('too_deep_fn'))
}))

test('shared directory wins past git 10k candidate limit', () => withTmpDir(tmp => {
  writeFiles(tmp, { 'zzz/lib/util.py': 'def shared_late():\n    pass\n' })
  git(tmp, ['init', '-q'])
  git(tmp, ['add', 'zzz/lib/util.py'])
  const blob = git(tmp, ['hash-object', '-w', '--stdin'], 'def unused():\n    pass\n').trim()
  let entries = ''
  for (let i = 0; i < 10050; i++) {
    entries += `100644 blob ${blob}\ta/${String(i).padStart(5, '0')}.py\n`
  }
  git(tmp, ['update-index', '--index-info'], entries)
  const listed = git(tmp, ['ls-files', '--cached', '--others']).split('\n')
  assert.ok(listed.indexOf('zzz/lib/util.py') > 10000)

  const proc = runMap(tmp)
  assert.equal(proc.status, 0, proc.stderr)
  assert.ok(proc.stdout.includes('shared_late'))
}))

test('recognizes Kotlin, Swift, Java, C#, PHP, and Python declarations', () => withTmpDir(tmp => {
  writeFiles(tmp, {
    'kt/Models.kt': 'data class User(val id: Int)\n\nobject Registry\n\nsuspend fun loadUser(): User? = null\n',
    'kt/Util.kt': 'fun String.slugify(): String = this\n',
    'swift/App.swift': 'struct Session {}\n\npublic func fetchUser() -> Session { Session() }\n\nclass func singleton() {}\n',
    'java/Account.java': 'public final class Account {}\n',
    'cs/Program.cs': 'public class Foo {}\n',
    'php/Service.php': '<?php\n\nclass Service {\n    public function bar() {}\n}\n',
    'app/mod.py': 'class Record:\n    pass\n\nasync def fetch():\n    pass\n\ndef save():\n    pass\n',
  })
  const proc = runMap(tmp)
  assert.equal(proc.status, 0, proc.stderr)
  for (const name of [
    'loadUser', 'User', 'Registry', 'slugify', 'fetchUser', 'Session', 'singleton',
    'Account', 'Foo', 'Service', 'bar', 'Record', 'fetch', 'save',
  ]) {
    assert.ok(proc.stdout.includes(name), `missing ${name}`)
  }
}))

test('does not follow symlinks out of root', () => withTmpDir(tmp => {
  const outside = join(dirname(tmp), `outside_${Date.now()}.py`)
  writeFileSync(outside, 'def leaked_fn():\n    pass\n', 'utf8')
  try {
    writeFiles(tmp, { 'app/models.py': 'class Article:\n    pass\n' })
    symlinkSync(outside, join(tmp, 'app', 'leak.py'))

    const proc = runMap(tmp)
    assert.equal(proc.status, 0, proc.stderr)
    assert.ok(proc.stdout.includes('Article'))
    assert.ok(!proc.stdout.includes('leaked_fn'))
  } finally {
    rmSync(outside, { force: true })
  }
}))

test('keeps non-ASCII paths, spaced paths, subdirectory .gitignore, and all-ignored subdir', () => withTmpDir(tmp => {
  writeFiles(tmp, {
    '.gitignore': 'packages/web/app/ignored.py\npackages/ignored_only/app/*.py\n',
    'packages/web/app/中文模块.py': 'def cn_fn():\n    pass\n',
    'packages/web/app/my module.py': 'def spaced_fn():\n    pass\n',
    'packages/web/app/ignored.py': 'def ignored_fn():\n    pass\n',
    'packages/ignored_only/app/only.py': 'def only_ignored():\n    pass\n',
    'packages/api/app/other.py': 'def other_fn():\n    pass\n',
  })
  git(tmp, ['init', '-q'])
  git(tmp, ['add', '.gitignore', 'packages/web/app/中文模块.py', 'packages/web/app/my module.py', 'packages/api/app/other.py'])

  const subProc = runMap(join(tmp, 'packages', 'web'))
  assert.equal(subProc.status, 0, subProc.stderr)
  assert.ok(subProc.stdout.includes('cn_fn'))
  assert.ok(subProc.stdout.includes('spaced_fn'))
  assert.ok(!subProc.stdout.includes('ignored_fn'))
  assert.ok(!subProc.stdout.includes('other_fn'))

  const ignoredSub = runMap(join(tmp, 'packages', 'ignored_only'))
  assert.equal(ignoredSub.status, 1)
  assert.ok(!ignoredSub.stdout.includes('only_ignored'))
}))

test('trailing slash matches, unknown language reports empty, and dot dirs / uppercase ext handled', () => withTmpDir(tmp => {
  writeFiles(tmp, {
    '.hidden/secret.py': 'def hidden_fn():\n    pass\n',
    'app/MOD.PY': 'def upper_ext_fn():\n    pass\n',
    'app/foo_test.PY': 'def upper_test_fn():\n    pass\n',
    'app/bundle.MIN.JS': 'export function upperMinFn() {}\n',
  })
  git(tmp, ['init', '-q'])
  git(tmp, ['add', '-A'])

  const p1 = runMap(tmp)
  const p2 = runMap(`${tmp}/`)
  assert.equal(p1.status, 0, p1.stderr)
  assert.equal(p1.stdout, p2.stdout)
  assert.ok(p1.stdout.includes('upper_ext_fn'))
  assert.ok(!p1.stdout.includes('hidden_fn'))
  assert.ok(!p1.stdout.includes('upper_test_fn'))
  assert.ok(!p1.stdout.includes('upperMinFn'))

  withTmpDir(emptyTmp => {
    writeFiles(emptyTmp, { 'README.md': '# empty\n' })
    const emptyProc = runMap(emptyTmp)
    assert.equal(emptyProc.status, 1)
    assert.ok(emptyProc.stderr.includes('未识别到源文件导出'))
  })
}))
