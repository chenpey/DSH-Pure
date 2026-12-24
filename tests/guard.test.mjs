import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  apply as applyGuard,
  isDirectAgyRunnerBashCommand,
  isSensitivePath,
  loadRulePack,
  redactText,
} from '../plugin/guard.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('bundled redaction-rules.json passes sha256 verification and golden redaction samples', () => {
  const pack = loadRulePack()
  assert.equal(pack.version, '1')
  assert.ok(pack.local.length > 0)

  const golden = JSON.parse(readFileSync(join(ROOT, 'guards', 'redaction-golden.json'), 'utf8'))
  for (const sample of golden.shouldRedact ?? []) {
    const out = redactText(sample.input ?? sample, pack.local)
    assert.ok(out.includes('[REDACTED:'), `expected redaction for golden sample: ${JSON.stringify(sample)}`)
  }
})

test('bash pre-execute guardrail rejects direct agy_run.py invocations in all forms', async () => {
  const blockedCommands = [
    'python3 skills/easyagy/scripts/agy_run.py --mode review --brief "hi"',
    'python3 "/Users/chenpey/workspace/DSH-Pure/skills/easyagy/scripts/agy_run.py" start --run-dir /tmp/r',
    './agy_run.py --help',
    'python3 agy\\_run.py --mode design',
    'cd /tmp && python3 /opt/easyagy/scripts/agy_run.py wait --run-dir /tmp/x',
  ]
  for (const cmd of blockedCommands) {
    assert.equal(isDirectAgyRunnerBashCommand(cmd), true, `should block: ${cmd}`)
  }

  const allowedCommands = [
    'git status',
    'python3 -m pytest tests/',
    'ls -la skills/easyagy',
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
    { name: 'bash', arguments: { command: 'python3 skills/easyagy/scripts/agy_run.py --mode review' } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /delegate_design/)
})

test('sensitive path guard blocks .env and private SSH keys', () => {
  const pack = loadRulePack()
  assert.equal(isSensitivePath('/tmp/project/.env', '/tmp/project', pack), true)
  assert.equal(isSensitivePath('/Users/test/.ssh/id_rsa', '/tmp', pack), true)
  assert.equal(isSensitivePath('/tmp/project/src/index.js', '/tmp/project', pack), false)
})
