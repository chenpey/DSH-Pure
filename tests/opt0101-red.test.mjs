// Minimal red-first contract tests for the 2026-01-01 optimization plan (youhua0101.md).
// Written by the main agent before dev shards; excluded from every dev writeSet.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildAgyPermissionPolicy } from '../plugin/lib/agy-permission.js'
import { ROLE_TOOL_ALLOWLISTS } from '../plugin/lib/delegation-boundary.js'

function makeSandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-opt0101-'))
  const ws = join(root, 'ws')
  mkdirSync(join(ws, 'src'), { recursive: true })
  writeFileSync(join(ws, 'src', 'a.js'), 'export const a = 1\n')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, ws }
}

test('opt0101: web search tool calls (search without Path) are allowed for every role', t => {
  const { ws } = makeSandbox(t)
  const readonly = buildAgyPermissionPolicy({ cwd: ws, canWrite: false, canShell: false, commandCheck: () => undefined })
  const dev = buildAgyPermissionPolicy({ cwd: ws, canWrite: true, canShell: true, commandCheck: () => undefined })
  for (const policy of [readonly, dev]) {
    assert.equal(policy({ kind: 'search', rawInput: { query: 'ACP ToolKind' } }).action, 'allow')
    assert.equal(policy({ kind: 'search', rawInput: {} }).action, 'allow')
  }
  // search with a Path still follows workspace containment
  assert.equal(readonly({ kind: 'search', rawInput: { Path: 'src' } }).action, 'allow')
  assert.equal(readonly({ kind: 'search', rawInput: { Path: join(ws, '..') } }).action, 'deny')
})

test('opt0101: daemon (IsDaemon) execute requests are denied even when the command looks read-only', t => {
  const { ws } = makeSandbox(t)
  const policy = buildAgyPermissionPolicy({ cwd: ws, canWrite: true, canShell: true, commandCheck: () => undefined })
  assert.equal(policy({ kind: 'execute', rawInput: { CommandLine: 'ls', IsDaemon: true } }).action, 'deny')
  assert.equal(policy({ kind: 'execute', rawInput: { CommandLine: 'ls', IsDaemon: false } }).action, 'allow')
  // bypass keys keep the hard deny
  assert.equal(policy({ kind: 'execute', rawInput: { CommandLine: 'ls', IsDaemon: true, BypassSandbox: true } }).category, 'bypass_sandbox')
})

test('opt0101: web_search/web_fetch allowlist contract (design/dev/review open, scout local-only, review stays read-only)', () => {
  for (const role of ['design', 'dev', 'review', 'designReview', 'standaloneReview']) {
    assert.ok(ROLE_TOOL_ALLOWLISTS[role].includes('web_search'), `${role} must include web_search`)
  }
  assert.ok(ROLE_TOOL_ALLOWLISTS.design.includes('web_fetch'), 'design must include web_fetch')
  assert.ok(ROLE_TOOL_ALLOWLISTS.research.includes('web_search') && ROLE_TOOL_ALLOWLISTS.research.includes('web_fetch'))
  for (const role of ['review', 'designReview', 'standaloneReview']) {
    for (const forbidden of ['bash', 'write', 'edit', 'skill']) {
      assert.equal(ROLE_TOOL_ALLOWLISTS[role].includes(forbidden), false, `${role} must stay read-only (${forbidden})`)
    }
  }
  assert.equal(ROLE_TOOL_ALLOWLISTS.scout.includes('web_search'), false, 'scout stays local-only')
  for (const role of ['scout', 'design', 'dev', 'research']) {
    assert.equal(ROLE_TOOL_ALLOWLISTS[role].includes('easydev_git_read'), false, `${role} must not gain easydev_git_read`)
  }
})
