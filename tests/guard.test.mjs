import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  apply as applyGuard,
  buildCheckerPayload,
  isDirectAgyRunnerBashCommand,
  isSensitivePath,
  loadRulePack,
  redactText,
} from '../plugin/guard.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('bundled redaction-rules.json passes sha256 verification and all golden redaction cases', () => {
  const pack = loadRulePack()
  assert.equal(pack.version, '1')
  assert.ok(pack.local.length > 0)

  const golden = JSON.parse(readFileSync(join(ROOT, 'guards', 'redaction-golden.json'), 'utf8'))
  assert.ok(Array.isArray(golden.cases) && golden.cases.length > 0, 'golden.cases must be a non-empty array')

  for (const sample of golden.cases) {
    const localOut = redactText(sample.input, pack.local)
    const webOut = redactText(sample.input, pack.web)
    assert.equal(
      localOut.includes('[REDACTED:'),
      Boolean(sample.local),
      `local redaction mismatch for golden case "${sample.name}"`,
    )
    assert.equal(
      webOut.includes('[REDACTED:'),
      Boolean(sample.web),
      `web redaction mismatch for golden case "${sample.name}"`,
    )
  }
})

test('bash pre-execute guardrail rejects direct agy_run.py invocations including bypass variants', async () => {
  const blockedCommands = [
    'python3 skills/easyagy/scripts/agy_run.py --mode review --brief "hi"',
    'python3 "/Users/chenpey/workspace/DSH-Pure/skills/easyagy/scripts/agy_run.py" start --run-dir /tmp/r',
    './agy_run.py --help',
    'python3 agy\\_run.py --mode design',
    'cd /tmp && python3 /opt/easyagy/scripts/agy_run.py wait --run-dir /tmp/x',
    'python3 agy_run.py</dev/null',
    'F=agy_run.py; python3 "$F"',
    'python3 agy""_run.py --mode review',
    "python3 agy''_run.py --mode design",
    'python3 -m agy_run --help',
    'python3 skills/easyagy/scripts/agy_*.py --mode review',
    'python3 agy_run*.py --mode review',
    'python3 agy_run.p? --help',
  ]
  for (const cmd of blockedCommands) {
    assert.equal(isDirectAgyRunnerBashCommand(cmd), true, `should block: ${cmd}`)
  }

  const allowedCommands = [
    'git status',
    'python3 -m pytest tests/',
    'ls -la skills/easyagy',
    'cat agy_run_notes.py',
    'ls agy_run_backup.py',
  ]
  for (const cmd of allowedCommands) {
    assert.equal(isDirectAgyRunnerBashCommand(cmd), false, `should allow: ${cmd}`)
  }

  // Verify live pre-execute hook denies bash agy_run.py even when enableChecker is false
  const preHooks = []
  const ctx = {
    on(event, fn) { if (event === 'tools/pre-execute') preHooks.push(fn) },
    logger: { warn() {} },
  }
  applyGuard(ctx, { enableChecker: false })
  const agyHook = preHooks[0]
  const decision = await agyHook(
    { name: 'bash', arguments: { command: 'python3 agy_run.py</dev/null' } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /delegate_design/)
})

test('enableChecker=true fails closed on bash/write/edit when checker cannot initialize', async () => {
  const preHooks = []
  const ctx = {
    on(event, fn) { if (event === 'tools/pre-execute') preHooks.push(fn) },
    logger: { warn() {} },
  }
  applyGuard(ctx, { enableChecker: true, checkerPath: '/nonexistent/dsh-pure-missing-checker.py' })
  const checkerHook = preHooks.at(-1)
  const bashDecision = await checkerHook({ name: 'bash', arguments: { command: 'echo hi' } }, async () => ({ kind: 'allow' }))
  assert.equal(bashDecision.kind, 'deny')
  assert.match(bashDecision.reason, /fail-closed/)

  const readDecision = await checkerHook({ name: 'read', arguments: { file_path: '/tmp/a.txt' } }, async () => ({ kind: 'allow' }))
  assert.equal(readDecision.kind, 'allow')
})

test('sensitive path guard blocks .env and private SSH keys', () => {
  const pack = loadRulePack()
  assert.equal(isSensitivePath('/tmp/project/.env', '/tmp/project', pack), true)
  assert.equal(isSensitivePath('/Users/test/.ssh/id_rsa', '/tmp', pack), true)
  assert.equal(isSensitivePath('/tmp/project/src/index.js', '/tmp/project', pack), false)
})


test('bash guardrail blocks new bypass variants and exempts simple read-only inspections', () => {
  const blocked = [
    'python3 -magy_run --help',
    'python3 -um agy_run --help',
    'python3 -Bm agy_run --help',
    'python3 agy_\\\nrun.py --mode review',
    'python3 skills/easyagy/scripts/agy*.py --mode review',
    'python3 skills/easyagy/scripts/*.py --mode review',
    'python3 ./agy_r?n.py --help',
    'git diff -- skills/easyagy/scripts/agy_run.py | sh',
  ]
  for (const cmd of blocked) {
    assert.equal(isDirectAgyRunnerBashCommand(cmd), true, `should block: ${JSON.stringify(cmd)}`)
  }
  const allowed = [
    'git diff -- skills/easyagy/scripts/agy_run.py',
    'git log -p skills/easyagy/scripts/agy_run.py',
    'grep -n timeout skills/easyagy/scripts/agy_run.py',
    'cat agy_run_notes.py',
    'ls agy_run_backup.py',
  ]
  for (const cmd of allowed) {
    assert.equal(isDirectAgyRunnerBashCommand(cmd), false, `should allow: ${JSON.stringify(cmd)}`)
  }
})

test('buildCheckerPayload preserves raw edit payload when new_string is missing or non-string', () => {
  const missing = buildCheckerPayload({ name: 'edit', arguments: { file_path: '/tmp/a.txt' } })
  assert.equal(missing.input.file_path, '/tmp/a.txt')
  assert.equal(Object.hasOwn(missing.input, 'content'), false, 'missing new_string must not be coerced to empty content')

  const nonString = buildCheckerPayload({ name: 'edit', arguments: { file_path: '/tmp/a.txt', new_string: 123, edits: [{ new_string: 'x' }] } })
  assert.equal(Object.hasOwn(nonString.input, 'content'), false)
  assert.ok(Array.isArray(nonString.input.edits), 'alternative edit fields must be preserved for checker scanning')

  const normal = buildCheckerPayload({ name: 'edit', arguments: { file_path: '/tmp/a.txt', new_string: 'hello' } })
  assert.equal(normal.input.content, 'hello')
  assert.equal(normal.input.file_path, '/tmp/a.txt')
})

test('loadRulePack accepts uppercase sha256 hex digest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pure-hash-'))
  try {
    const packFile = join(dir, 'pack.json')
    const hashFile = join(dir, 'pack.sha256')
    writeFileSync(packFile, readFileSync(join(ROOT, 'guards', 'redaction-rules.json')))
    writeFileSync(hashFile, readFileSync(join(ROOT, 'guards', 'redaction-rules.sha256'), 'utf8').trim().split(/\s+/u)[0].toUpperCase() + '  pack.json\n')
    const pack = loadRulePack({ packFile, hashFile })
    assert.equal(pack.version, '1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bash guardrail blocks cwd + glob and module-import agy_run bypasses', () => {
  const blocked = [
    'cd skills/easyagy/scripts && python3 *.py start --mode review',
    'cd skills/easyagy/scripts && python3 a*.py --mode design',
    'PYTHONPATH=skills/easyagy/scripts python3 -c "import agy_run; print(1)"',
    'python3 -c "import agy_run"',
    '/usr/bin/python3 -c "import agy_run"',
    'cd skills/easyagy/scripts && ./a*.py --mode review',
  ]
  for (const cmd of blocked) {
    assert.equal(isDirectAgyRunnerBashCommand(cmd), true, `should block: ${JSON.stringify(cmd)}`)
  }
  const allowed = [
    'python3 -m pytest tests/*.py',
    'python3 -m pytest tests/',
    'ls -la skills/easyagy/scripts',
  ]
  for (const cmd of allowed) {
    assert.equal(isDirectAgyRunnerBashCommand(cmd), false, `should allow: ${JSON.stringify(cmd)}`)
  }
})
