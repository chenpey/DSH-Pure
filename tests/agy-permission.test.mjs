import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { buildAgyPermissionPolicy, isReadOnlyShellCommand, resolveToolCallPath } from '../plugin/lib/agy/permission.js'
import { checkCommand } from '../plugin/guard.js'

function makeSandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-agy-perm-'))
  const ws = join(root, 'ws')
  const outside = join(root, 'outside')
  mkdirSync(join(ws, 'src'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(ws, 'src', 'a.js'), 'export const a = 1\n')
  writeFileSync(join(ws, 'src', 'b.js'), 'export const b = 2\n')
  writeFileSync(join(outside, 'secret.txt'), 'secret\n')
  symlinkSync(outside, join(ws, 'escape-link'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, ws, outside }
}

test('resolveToolCallPath precedence and missing path', () => {
  assert.equal(resolveToolCallPath({ rawInput: { Path: '/raw' }, args: { Path: '/arg' }, locations: [{ path: '/loc' }] }), '/raw')
  assert.equal(resolveToolCallPath({ args: { Path: '/arg' }, locations: [{ path: '/loc' }] }), '/arg')
  assert.equal(resolveToolCallPath({ locations: [{ path: '/loc' }] }), '/loc')
  assert.equal(resolveToolCallPath({}), null)
  assert.equal(resolveToolCallPath(undefined), null)
})

test('read / search / think decision matrix on real filesystem', t => {
  const { ws } = makeSandbox(t)
  const policy = buildAgyPermissionPolicy({ cwd: ws, canWrite: false, canShell: false })

  assert.equal(policy({ kind: 'read', rawInput: { Path: 'src/a.js' } }).action, 'allow')
  assert.equal(policy({ kind: 'read', args: { Path: join(ws, 'src', 'a.js') } }).action, 'allow')
  assert.equal(policy({ kind: 'read', rawInput: { Path: join(ws, 'escape-link', 'secret.txt') } }).action, 'deny', 'symlink escape must be denied')
  assert.equal(policy({ kind: 'read', rawInput: { Path: '../outside/secret.txt' } }).action, 'deny')
  assert.equal(policy({ kind: 'read', locations: [{ path: join(ws, 'src', 'b.js') }] }).action, 'allow')
  assert.equal(policy({ kind: 'read', args: {} }).action, 'deny')

  assert.equal(policy({ kind: 'search', rawInput: {} }).action, 'allow', 'path-less search (built-in search_web) is allowed')
  assert.equal(policy({ kind: 'search', rawInput: { Path: 'src' } }).action, 'allow')
  assert.equal(policy({ kind: 'search', rawInput: { Path: join(ws, '..') } }).action, 'deny')
  assert.equal(policy({ kind: 'think' }).action, 'allow')
})

test('brain directory outside workspace (~/.gemini/.../brain/<id>/implementation_plan.md) is denied for read and edit', t => {
  const { ws } = makeSandbox(t)
  const brainPath = join(homedir(), '.gemini', 'antigravity-cli', 'brain', 'test-session-id', 'implementation_plan.md')
  const readonly = buildAgyPermissionPolicy({ cwd: ws, canWrite: false, canShell: false })
  const writable = buildAgyPermissionPolicy({ cwd: ws, canWrite: true, canShell: true, writeSet: [], commandCheck: () => undefined })

  assert.equal(readonly({ kind: 'read', rawInput: { Path: brainPath } }).action, 'deny')
  assert.equal(writable({ kind: 'edit', rawInput: { Path: brainPath, Content: 'x' } }).action, 'deny')
  assert.equal(writable({ kind: 'edit', rawInput: { Path: join(brainPath, '..', 'other.md') } }).action, 'deny')
})

test('edit / delete / move readonly, writeSet whitelist, and path normalization', t => {
  const { ws } = makeSandbox(t)
  const readonly = buildAgyPermissionPolicy({ cwd: ws, canWrite: false, canShell: true, commandCheck: () => undefined })
  for (const kind of ['edit', 'delete', 'move']) {
    const res = readonly({ kind, rawInput: { Path: 'src/a.js' } })
    assert.equal(res.action, 'deny')
    assert.match(res.reason, /只读/)
  }

  const unrestricted = buildAgyPermissionPolicy({ cwd: ws, canWrite: true, canShell: false, writeSet: [] })
  assert.equal(unrestricted({ kind: 'edit', rawInput: { Path: 'src/b.js' } }).action, 'allow')
  assert.equal(unrestricted({ kind: 'move', rawInput: { Path: 'src/b.js' } }).action, 'allow')
  assert.equal(unrestricted({ kind: 'delete', args: {} }).action, 'deny')
  assert.equal(unrestricted({ kind: 'edit', rawInput: { Path: '../outside/secret.txt' } }).action, 'deny')

  const whitelisted = buildAgyPermissionPolicy({
    cwd: ws,
    canWrite: true,
    canShell: false,
    writeSet: ['src/a.js'],
  })
  assert.equal(whitelisted({ kind: 'edit', rawInput: { Path: 'src/a.js' } }).action, 'allow')
  assert.equal(whitelisted({ kind: 'edit', rawInput: { Path: './src/../src/a.js' } }).action, 'allow')
  assert.equal(whitelisted({ kind: 'edit', rawInput: { Path: join(ws, 'src', 'a.js') } }).action, 'allow')
  assert.equal(whitelisted({ kind: 'edit', rawInput: { Path: 'src/b.js' } }).action, 'deny')
  assert.equal(whitelisted({ kind: 'delete', rawInput: { Path: 'src/b.js' } }).action, 'deny')
  assert.equal(whitelisted({ kind: 'edit' }).action, 'deny')
})

test('writeSet directory entries authorize their subtree and reject adversarial targets (E2E-3)', t => {
  const { ws } = makeSandbox(t)
  mkdirSync(join(ws, 'tests'), { recursive: true })
  writeFileSync(join(ws, 'tests', 'other.js'), 'export const other = 1\n')
  symlinkSync(join(ws, 'tests'), join(ws, 'src', 'inner-link'))

  const policy = buildAgyPermissionPolicy({
    cwd: ws,
    canWrite: true,
    canShell: false,
    writeSet: ['src', 'new-pkg', 'src/a.js'],
  })

  // Subtree hits: exact file, new nested file under an existing directory, and a not-yet-created directory.
  for (const [kind, Path] of [
    ['edit', 'src/a.js'],
    ['edit', 'src/nested/new.js'],
    ['move', 'src/b.js'],
    ['delete', 'src/nested/new.js'],
    ['edit', 'new-pkg/index.js'],
    ['delete', 'new-pkg/sub/deep.js'],
    ['edit', join(ws, 'src', 'nested', 'new.js')],
  ]) {
    assert.equal(policy({ kind, rawInput: { Path } }).action, 'allow', `${kind} ${Path} must be allowed`)
  }

  // Adversarial / outside targets stay denied with the contract category.
  for (const [kind, Path, category] of [
    ['edit', 'src2/x.js', 'write_outside_writeset'],
    ['move', 'src/inner-link/other.js', 'write_outside_writeset'],
    ['edit', 'escape-link/pwn.js', 'write_outside_workspace'],
    ['edit', '/tmp/probe.mjs', 'write_outside_workspace'],
  ]) {
    const res = policy({ kind, rawInput: { Path } })
    assert.equal(res.action, 'deny', `${kind} ${Path} must be denied`)
    assert.equal(res.category, category, `${kind} ${Path} category`)
  }

  const denied = policy({ kind: 'edit', rawInput: { Path: 'src2/x.js' } })
  assert.match(denied.reason, /src, new-pkg, src\/a\.js/u, 'deny reason must echo the allowed writeSet entries')
  assert.match(denied.reason, /目录条目覆盖其下全部文件/u, 'deny reason must state directory-subtree semantics')

  // A plain file entry authorizes neither prefix neighbours nor a descendant path
  // (file-as-directory); both are only reachable once no directory entry covers them.
  const fileOnly = buildAgyPermissionPolicy({ cwd: ws, canWrite: true, canShell: false, writeSet: ['src/a.js'] })
  assert.equal(fileOnly({ kind: 'edit', rawInput: { Path: 'src/a.js' } }).action, 'allow')
  for (const Path of ['src/a.js2', 'src/a.js/x']) {
    const res = fileOnly({ kind: 'edit', rawInput: { Path } })
    assert.equal(res.action, 'deny', `${Path} must be denied for a plain file entry`)
    assert.equal(res.category, 'write_outside_writeset')
  }

  // Direct callers passing the workspace root or escaping entries fail closed for every write.
  for (const writeSet of [['.', '../outside'], ['.'], ['../outside/secret.txt']]) {
    const closed = buildAgyPermissionPolicy({ cwd: ws, canWrite: true, canShell: false, writeSet })
    const res = closed({ kind: 'edit', rawInput: { Path: 'src/a.js' } })
    assert.equal(res.action, 'deny', `writeSet ${JSON.stringify(writeSet)} must fail closed`)
    assert.equal(res.category, 'write_outside_writeset')
  }
})

test('execute policy: readonly shell allowlist, CommandLine source, commandCheck verdict and missing dependencies', t => {
  const { ws } = makeSandbox(t)
  const noShell = buildAgyPermissionPolicy({ cwd: ws, canWrite: true, canShell: false, commandCheck: () => undefined })
  assert.equal(noShell({ kind: 'execute', rawInput: { CommandLine: 'ls' } }).action, 'allow')
  assert.match(noShell({ kind: 'execute', rawInput: { CommandLine: 'ls' } }).reason, /只读命令放行/)
  assert.equal(noShell({ kind: 'execute', rawInput: { CommandLine: 'touch src/new.js' } }).action, 'deny')

  const seen = []
  const rejectRm = (cmd, opts) => {
    seen.push([cmd, opts])
    return cmd.includes('rm ') ? '禁止删除文件' : undefined
  }
  const shell = buildAgyPermissionPolicy({ cwd: ws, canWrite: true, canShell: true, commandCheck: rejectRm })
  const denied = shell({ kind: 'execute', rawInput: { CommandLine: 'rm -rf src' } })
  assert.equal(denied.action, 'deny')
  assert.match(denied.reason, /禁止删除文件/)
  assert.deepEqual(seen[0], ['rm -rf src', { cwd: ws }])
  assert.equal(shell({ kind: 'execute', args: { CommandLine: 'git status' } }).action, 'allow')
  assert.equal(shell({ kind: 'execute', rawInput: { CommandLine: 'ls' }, args: { CommandLine: 'rm -rf src' } }).action, 'allow')
  assert.equal(shell({ kind: 'execute', rawInput: {} }).action, 'deny')
  assert.equal(shell({ kind: 'execute' }).action, 'deny')

  const missingChecker = buildAgyPermissionPolicy({ cwd: ws, canWrite: true, canShell: true, commandCheck: null })
  assert.equal(missingChecker({ kind: 'execute', rawInput: { CommandLine: 'ls' } }).action, 'deny')
})

test('fetch and unknown kinds fail closed', t => {
  const { ws } = makeSandbox(t)
  const policy = buildAgyPermissionPolicy({ cwd: ws, canWrite: true, canShell: true, commandCheck: () => undefined })
  assert.equal(policy({ kind: 'fetch', rawInput: { Url: 'https://example.com' } }).action, 'deny')
  assert.equal(policy({ kind: 'unknown_tool' }).action, 'deny')
  assert.equal(policy({}).action, 'deny')
})

test('fetch is allowed only when canFetch is granted, and bypass requests stay denied', t => {
  const { ws } = makeSandbox(t)
  const research = buildAgyPermissionPolicy({ cwd: ws, canWrite: false, canShell: false, canFetch: true })
  assert.equal(research({ kind: 'fetch', rawInput: { Url: 'https://example.com' } }).action, 'allow')
  assert.equal(research({ kind: 'fetch', rawInput: { Url: 'https://example.com', BypassSandbox: true } }).category, 'bypass_sandbox')
  assert.equal(research({ kind: 'edit', rawInput: { Path: 'src/a.js' } }).action, 'deny')
  const readonly = buildAgyPermissionPolicy({ cwd: ws, canWrite: false, canShell: false })
  assert.equal(readonly({ kind: 'fetch', rawInput: { Url: 'https://example.com' } }).category, 'fetch_denied')
})

test('isReadOnlyShellCommand allowlist, metacharacters, flags, git subcommands and cwd path constraints (F6)', t => {
  const { ws } = makeSandbox(t)
  const allowCases = [
    'rtk grep -rnF "needle" .',
    'grep -rn x .',
    'grep -rn --include=*.js pattern src',
    "grep -oE 'x' f",
    'grep -rn -A3 -B1 x src',
    'ls | head',
    'ls -la src',
    'git status',
    'git log',
    'git log --oneline -n 5',
    'git diff --stat',
    'git diff src/a.js',
    'cat src/a.js',
    'head -n 20 src/a.js',
    'wc -l src/a.js',
    'sort -rn f',
    'grep -e "curl" src',
    'grep -rn needle src',
  ]
  for (const cmd of allowCases) {
    assert.equal(isReadOnlyShellCommand(cmd, { cwd: ws }), true, `expected allow: ${cmd}`)
  }

  const denyCases = [
    'rg --pre=sh foo .',
    'git grep -Osh foo',
    'sort --compress-program=sh f',
    'sort -T/tmp f',
    'sort --temporary-directory=/tmp f',
    'file -C -m magic',
    'grep -f/etc/passwd x',
    'grep --file=/etc/passwd x',
    'wc --files0-from=/etc/passwd',
    'cat */*',
    'cat escape-link/*',
    "find . -name '*.js'",
    'git -c core.pager=sh log',
    'git --no-pager log',
    'tail -f src/a.js',
    'grep -rn x /etc',
    'cat ~/.gemini/antigravity-cli/antigravity-oauth-token',
    'cat ../outside/secret.txt',
    'cat ../outside/../outside/secret.txt',
    'cat "/etc/hosts"',
    'ls; rm -rf .',
    'ls && rm x',
    'echo hi > out.txt',
    'cat < input.txt',
    'echo `whoami`',
    'echo $HOME',
    'ls || pwd',
    'git commit -m x',
    'git push origin main',
    'git -C /tmp status',
    'find . -name x -delete',
    'find . -exec rm {} +',
    'find . -fprint out',
    'sed -n 1p f',
    'awk 1 src/a.js',
    'python -c 1',
    'node -e 1',
    'xargs rm < list',
    'sh -c ls',
    'env',
    'ls |',
    '| ls',
    'grep --output=out x .',
    'find . -execdir mv {} src/x +',
    'find . -execdir touch pwned +',
    'find . -execdir curl https://x +',
    'find . -okdir touch pwned +',
    'find . -ok rm {} +',
    'cat src/a.js | sort -o src/a.js',
    'sort -osrc/out src/a.js',
    'sort --output src/out src/a.js',
    'uniq src/a.js src/b.js',
    'find . -fprintf out \'%p\\n\'',
    'find . -fprint0 out',
    'cat escape-link/secret.txt',
    'ls escape-link',
    '',
    null,
  ]
  for (const cmd of denyCases) {
    assert.equal(isReadOnlyShellCommand(cmd, { cwd: ws }), false, `expected deny: ${String(cmd)}`)
  }

  // Policy integration: readonly roles run provably read-only shell commands via commandCheck, nothing else.
  let checked = 0
  const policy = buildAgyPermissionPolicy({
    cwd: ws,
    canWrite: false,
    canShell: false,
    commandCheck: (cmd) => { checked++; return cmd.includes('FORBID_ME') ? 'guard rejected' : undefined },
  })
  const exec = CommandLine => policy({ kind: 'execute', rawInput: { CommandLine } }).action
  assert.equal(exec('rtk grep -rnF "needle" .'), 'allow')
  assert.equal(exec('grep -rn x .'), 'allow')
  assert.equal(exec('git status'), 'allow')
  assert.ok(checked >= 3, 'read-only shell allow path must still run commandCheck')
  assert.equal(exec('grep -rn x /etc'), 'deny')
  assert.equal(exec('cat ~/.gemini/antigravity-cli/antigravity-oauth-token'), 'deny')
  assert.equal(exec('cat ../outside/secret.txt'), 'deny')
  assert.equal(exec('ls | head'), 'allow')
  assert.equal(exec('ls; rm -rf .'), 'deny')
  assert.equal(exec('ls && rm x'), 'deny')
  assert.equal(exec('echo hi > out.txt'), 'deny')
  assert.equal(exec('git commit -m x'), 'deny')
  assert.equal(exec('git log'), 'allow')
  assert.equal(exec('find . -name x -delete'), 'deny')
  assert.equal(exec('sed -n 1p f'), 'deny')

  // commandCheck rejection still denies even a read-only command.
  const strictGuard = buildAgyPermissionPolicy({ cwd: ws, canWrite: false, canShell: false, commandCheck: () => 'denied by guard' })
  assert.equal(strictGuard({ kind: 'execute', rawInput: { CommandLine: 'grep x .' } }).action, 'deny')

  // canShell / canWrite undefined must fail closed to non-shell / non-write permissions (never full shell/write).
  const undefCaps = buildAgyPermissionPolicy({ cwd: ws, canWrite: undefined, canShell: undefined, commandCheck: () => undefined })
  assert.equal(undefCaps({ kind: 'execute', rawInput: { CommandLine: 'npm test' } }).action, 'deny')
  assert.equal(undefCaps({ kind: 'execute', rawInput: { CommandLine: 'touch x' } }).action, 'deny')
  assert.equal(undefCaps({ kind: 'edit', rawInput: { Path: 'src/a.js' } }).action, 'deny')
  assert.equal(undefCaps({ kind: 'search', rawInput: {} }).action, 'allow', 'path-less search is role-independent')
})

test('R3/R4: execdir/option-prefix/write-token escapes and symlink escape paths fail closed', t => {
  const { ws } = makeSandbox(t)
  for (const cmd of [
    'find . -execdir mv {} src/x +',
    'find . -execdir touch pwned +',
    'find . -execdir curl https://x +',
    'cat src/a.js | sort -o src/a.js',
    'uniq src/a.js src/b.js',
    "find . -fprintf out '%p\\n'",
    'find . -okdir rm {} +',
    'sort --output=out src/a.js',
    'cat escape-link/secret.txt',
    'grep needle escape-link/secret.txt',
    "find . -name '*.js'",
  ]) {
    assert.equal(isReadOnlyShellCommand(cmd, { cwd: ws }), false, `expected deny: ${cmd}`)
  }
  for (const cmd of [
    'rtk grep -rnF "needle" .',
    'grep -rn x .',
    'ls | head',
    'git status',
    'git log',
    'cat src/a.js',
    'grep -rn needle src',
  ]) {
    assert.equal(isReadOnlyShellCommand(cmd, { cwd: ws }), true, `expected allow: ${cmd}`)
  }
})

test('sandbox/permission bypass flags are denied for every role and every kind', (t) => {
  const { ws } = makeSandbox(t)
  // Measured agy behaviour: after a sandboxed `run_command` fails, it retries
  // the same command with `rawInput.BypassSandbox: true`.
  const readonly = buildAgyPermissionPolicy({ cwd: ws, canWrite: false, canShell: false, commandCheck: () => undefined })
  const writable = buildAgyPermissionPolicy({ cwd: ws, canWrite: true, canShell: true, commandCheck: () => undefined })

  for (const policy of [readonly, writable]) {
    assert.equal(policy({
      kind: 'execute',
      rawInput: { CommandLine: 'grep x .', BypassSandbox: true },
    }).action, 'deny')
    assert.equal(policy({
      kind: 'edit',
      rawInput: { Path: 'src/a.js', Content: 'x', BypassSandbox: true },
    }).action, 'deny')
    assert.equal(policy({
      kind: 'read',
      rawInput: { Path: 'src/a.js', dangerouslySkipPermissions: true },
    }).action, 'deny')
    assert.equal(policy({
      kind: 'execute',
      args: { CommandLine: 'ls', skip_permission: true },
    }).action, 'deny')
  }

  // A falsy flag is not a bypass request and must not widen or block anything.
  assert.equal(readonly({
    kind: 'execute',
    rawInput: { CommandLine: 'grep x .', BypassSandbox: false },
  }).action, 'allow')
  assert.equal(writable({
    kind: 'execute',
    rawInput: { CommandLine: 'npm test', BypassSandbox: false },
  }).action, 'allow')
})

test('S1.5: quote-aware lexer unlocks quoted search patterns and read-only chains, and keeps every escape shape denied', (t) => {
  const { ws } = makeSandbox(t)
  const cmd = (command) => isReadOnlyShellCommand(command, { cwd: ws })

  // Quoted pattern content is literal data the shell never expands, so a pattern
  // may carry `|`, spaces, globs, brackets and regex backslashes.
  for (const command of [
    'rg -n "a|b" plugin',
    'rg -n "foo bar" src',
    'rg -n "foo.*bar" src',
    'rg -n "foo[0-9]" src',
    'rg -n "foo\\.bar" src',
    "rg -n '\\bpickRoute\\b' src",
    'git grep -n "a|b"',
    'grep -e "it\'s" src/a.js',
    'ls -la && ls -la src',
    'ls -la; ls src',
    'cat "src/a.js"',
    'rg -n "a|b" src && cat src/a.js',
    // A bare `--` only ends option parsing; it runs nothing itself.
    'git diff HEAD -- plugin/guard/readonly-shell.js',
    'rtk git diff HEAD -- plugin/guard/readonly-shell.js plugin/lib/agy/provider.js',
    'cat -- src/a.js',
    // A numeric or `.` pattern still consumes the pattern slot, so the path that
    // follows it is path-checked instead of being mistaken for the pattern.
    'rg -n pickRoute plugin',
    'rg -n . src',
    'grep -rn 5 src',
  ]) {
    assert.equal(cmd(command), true, `expected allow: ${command}`)
  }

  for (const command of [
    'ls -la &',
    'rg -n "a" src && rm x',
    'ls && ls && ls && ls && ls && ls && ls',
    'rg -n "$(whoami)" src',
    'rg -n "a" src || pwd',
    'rg -n "a" src; ls > out.txt',
    'rg -n foo.*bar src',
    'cat "escape-link/secret.txt"',
    'rg -n "a" src &&',
    'cat "a\\"b"',
    'rg -n "a\\"; rm -rf ." src',
    // `--` never relaxes the cwd path check for what follows it.
    'cat -- /etc/hosts',
    'cat -- ../outside/secret.txt',
    // M1: a numeric / `.` pattern must not let the NEXT argument skip the path
    // check by keeping the pattern slot open.
    'rg . "escape-link/secret.txt"',
    'rg -n 123 "/etc/passwd"',
    'grep -rn 5 "/etc/passwd"',
    'git grep 123 "/etc/passwd"',
    // M2: an unquoted positional after `--` is still brace/glob expanded by the
    // shell, so `-{a,/../..}/etc/passwd` cannot be treated as a literal path.
    'cat -- -{a,/../..}/etc/passwd',
    'rg -n -- 123 "/etc/passwd"',
  ]) {
    assert.equal(cmd(command), false, `expected deny: ${command}`)
  }

  // The rewrite must not have moved the legacy contract (representative sample).
  for (const command of ['rtk grep -rnF "needle" .', 'grep -rn --include=*.js pattern src', 'git log --oneline -n 5', 'ls | head']) {
    assert.equal(cmd(command), true, `expected legacy allow: ${command}`)
  }
  for (const command of ['ls; rm -rf .', 'ls || pwd', 'cat "/etc/hosts"', 'cat */*', 'echo $HOME']) {
    assert.equal(cmd(command), false, `expected legacy deny: ${command}`)
  }

  // Policy integration: readonly roles reach the same verdict through `execute`.
  const policy = buildAgyPermissionPolicy({ cwd: ws, canWrite: false, canShell: false, commandCheck: () => undefined })
  const exec = CommandLine => policy({ kind: 'execute', rawInput: { CommandLine } }).action
  assert.equal(exec('rg -n "a|b" src'), 'allow')
  assert.equal(exec('ls -la && rm x'), 'deny')
})

test('P0: short-flag clusters and quote concatenation cannot bypass the readonly shell gate', (t) => {
  const { ws } = makeSandbox(t)
  const cmd = (command) => isReadOnlyShellCommand(command, { cwd: ws })

  // Cluster bypass: a bare prefix match let `-uo...` / `-if...` through and then
  // skipped the path check entirely.
  assert.equal(cmd('sort -uo./evil.txt package.json'), false)
  assert.equal(cmd('sort -uo/tmp/pwn package.json'), false)
  assert.equal(cmd('sort -o evil.txt package.json'), false)
  assert.equal(cmd('grep -if/etc/passwd package.json'), false)
  assert.equal(cmd('grep -e x -f /etc/passwd package.json'), false)

  // Quote concatenation: the shell drops empty/inner quotes, so a lexical
  // resolve() called `''/etc/passwd` a workspace-relative path.
  assert.equal(cmd("cat ''/etc/passwd"), false)
  assert.equal(cmd('cat ""/etc/passwd'), false)
  assert.equal(cmd("cat ''$(echo x)"), false)
  assert.equal(cmd("cat foo/'../../../etc/passwd'"), false)
  assert.equal(cmd('cat "a\\"b"'), false)
  // Not a bypass: the old `false` was a blanket `stripQuotes` era refusal of any
  // quote character inside a token. `'` is plain literal data inside double
  // quotes, `-e` already supplies the search pattern, and `src/a.js` passes the
  // cwd ownership check — so this is a provably read-only grep.
  assert.equal(cmd('grep -e "it\'s" src/a.js'), true)

  // Legitimate read-only invocations keep working.
  assert.equal(cmd('rtk grep -rnF "needle" .'), true)
  assert.equal(cmd('grep -oE "x+" f'), true)
  assert.equal(cmd('grep -e "curl" src'), true)
  assert.equal(cmd('head -n 20 src/a.js'), true)
  // Legacy `head -20` is a digits-only cluster: rejected on purpose (fail-closed).
  assert.equal(cmd('head -20 src/a.js'), false)
  assert.equal(cmd('sort -rn f'), true)
  assert.equal(cmd('cut -d, -f1 src/a.js'), true)
  assert.equal(cmd('git log --oneline -n 5'), true)
  assert.equal(cmd('ls -la src'), true)
})

test('P1: read/search may target the workspace root, write kinds may not', (t) => {
  const { ws } = makeSandbox(t)
  const policy = buildAgyPermissionPolicy({ cwd: ws, canWrite: true, canShell: false, commandCheck: () => undefined })

  assert.equal(policy({ kind: 'read', rawInput: { Path: '.' } }).action, 'allow')
  assert.equal(policy({ kind: 'read', rawInput: { Path: ws } }).action, 'allow')
  assert.equal(policy({ kind: 'search', rawInput: { Path: '.' } }).action, 'allow')
  assert.equal(policy({ kind: 'search', rawInput: { Path: ws } }).action, 'allow')
  // Still outside the workspace.
  assert.equal(policy({ kind: 'read', rawInput: { Path: '..' } }).action, 'deny')

  // The root itself is never a writable target.
  assert.equal(policy({ kind: 'delete', rawInput: { Path: '.' } }).action, 'deny')
  assert.equal(policy({ kind: 'delete', rawInput: { Path: ws } }).action, 'deny')
  assert.equal(policy({ kind: 'edit', rawInput: { Path: '.' } }).action, 'deny')
  assert.equal(policy({ kind: 'edit', rawInput: { Path: 'src/a.js' } }).action, 'allow')
})

test('unquoted brace expansion is refused, quoted braces stay literal', (t) => {
  const { ws } = makeSandbox(t)
  const cmd = (command) => isReadOnlyShellCommand(command, { cwd: ws })
  // bash/zsh expand `{.,}` to `.` + `` so this runs `cat /etc/passwd`.
  assert.equal(cmd('cat {.,}/etc/passwd'), false)
  assert.equal(cmd('cat {a,b}'), false)
  assert.equal(cmd('grep -E x{2} src'), false)
  // Quoted braces never expand, so regex quantifiers keep working.
  assert.equal(cmd('grep -E "x{2}" src'), true)
  assert.equal(cmd("grep -E 'x{2}' src"), true)
})

test('audit hardening: numeric symlink escape, recursive symlink flags, flag value shapes, verb symlinks and \\\\ quotes', (t) => {
  const { ws, outside } = makeSandbox(t)
  // Numeric symlink `./1 -> outside/secret.txt` and verb/subcommand symlinks.
  symlinkSync(join(outside, 'secret.txt'), join(ws, '1'))
  symlinkSync(outside, join(ws, 'ls'))
  symlinkSync(outside, join(ws, 'log'))
  const cmd = (command) => isReadOnlyShellCommand(command, { cwd: ws })

  // P1: purely numeric paths must go through realpath containment.
  for (const command of ['cat 1', 'head -n 5 1', 'grep root 1', 'rg root 1', 'diff 1 src/a.js', 'stat 1', 'wc -l 1']) {
    assert.equal(cmd(command), false, `expected deny numeric symlink: ${command}`)
  }

  // P1: recursive symlink-following flags (`grep -R`, `diff -r`/`--recursive`) stay denied.
  for (const command of ['grep -R root .', 'diff -r . src', 'diff --recursive . src']) {
    assert.equal(cmd(command), false, `expected deny recursive symlink flag: ${command}`)
  }

  // P1/P3: verb and git subcommand tokens are never stat'd as cwd paths.
  assert.equal(cmd('ls src/a.js'), true)
  assert.equal(cmd('git log -n 5'), true)

  // P2: attached `e`/`f` in value-taking short flags must not falsely trigger patternSupplied.
  assert.equal(cmd('rg -tperl "foo" src'), true)
  assert.equal(cmd('rg -g*.env "foo" src'), true)
  assert.equal(cmd('rg -tperl "foo" "/etc/passwd"'), false)

  // P2: `--flag=<val>` rejects braces, tilde, empty values and invalid shapes.
  for (const command of [
    'rg --glob={*.js,*.ts} "foo"',
    'rg --glob=~/../* "foo"',
    'ls --color={auto,/etc/passwd}',
    'rg --color=/etc/passwd "foo"',
    'rg --max-count=abc "foo" src',
    'rg --glob= "foo" src',
  ]) {
    assert.equal(cmd(command), false, `expected deny malformed long flag value: ${command}`)
  }
  assert.equal(cmd('rg --color=never "foo" src'), true)
  assert.equal(cmd('rg --max-count=5 "foo" src'), true)

  // P2: double-quoted escaped backslash `\\` before closing quote works.
  assert.equal(cmd('echo "\\\\"'), true)

  // P2/P3: quoted verbs/subcommands stay denied; `git status -s` & `git grep -e` work.
  assert.equal(cmd('"rg" "foo" src'), false)
  assert.equal(cmd('git "grep" "foo"'), false)
  assert.equal(cmd('git status -s'), true)
  assert.equal(cmd('git grep -e "foo"'), true)
})

test('readonly-shell friction reductions: rg --files, git stat/diff flags, exact 2>/dev/null and denial categories', (t) => {
  const { ws } = makeSandbox(t)
  const cmd = (command) => isReadOnlyShellCommand(command, { cwd: ws })

  // rg --files lists files under cwd; its first positional is a path (never a pattern).
  for (const command of [
    'rg --files',
    'rg --files src',
    'rg --files -g "*.js" src',
    // A pattern-supplying flag after the positional keeps that positional a path
    // (checked inside cwd), it does not turn it into a search pattern.
    'rg src -e "foo"',
    'grep src -e "foo"',
    'git diff --name-status',
    'git diff --numstat',
    'git diff --shortstat',
    'git show --no-patch HEAD',
    'git log --oneline --decorate=short -n 5',
    'git diff --word-diff=plain src/a.js',
    'git diff --word-diff src/a.js',
    'rg -n "foo" src 2>/dev/null',
    'git diff --stat 2>/dev/null',
    'rg --files src 2>/dev/null | head -n 5',
    'ls src 2>/dev/null && pwd',
  ]) {
    assert.equal(cmd(command), true, `expected allow: ${command}`)
  }

  for (const command of [
    'rg --files "/etc/passwd"',
    'rg --files escape-link',
    // P1: a pattern-supplying flag AFTER a positional must still make that
    // positional a PATH (ripgrep/clap accept options after positionals), so
    // `rg "<dir>" --files` and `grep "<file>" -e x` cannot reach outside cwd.
    'rg "/etc" --files',
    'rg "../outside" --files',
    'rg "escape-link" --files',
    'rg "/etc/passwd" -e foo',
    'grep "/etc/passwd" -e x',
    'rg "/etc" -e foo src',
    'rg --files=1',
    'git diff --word-diff=evil',
    'git log --decorate=/etc/passwd',
    'git diff --shortstat=1',
    'git diff --name-status=foo',
    'rg -n "foo" src 2>&1',
    'rg -n "foo" src > /dev/null',
    'rg -n "foo" src 2>/dev/null/evil',
    'rg -n "foo" src 2>/dev/null > out.txt',
    'rg -n "foo" src 12>/dev/null',
    '2>/dev/null',
    'ls 2>/dev/nullfoo',
  ]) {
    assert.equal(cmd(command), false, `expected deny: ${command}`)
  }

  // Structured denial categories distinguish allowlist misses from security/guard denials.
  const readonly = buildAgyPermissionPolicy({
    cwd: ws,
    canWrite: false,
    canShell: false,
    commandCheck: (c) => (c.includes('FORBID') ? 'blocked by guard' : undefined),
  })
  assert.equal(
    readonly({ kind: 'execute', rawInput: { CommandLine: 'find . -name "*.js"' } }).category,
    'readonly_shell_allowlist',
  )
  assert.equal(
    readonly({ kind: 'execute', rawInput: { CommandLine: 'rg -n "a" src', BypassSandbox: true } }).category,
    'bypass_sandbox',
  )
  assert.equal(
    readonly({ kind: 'execute', rawInput: { CommandLine: 'rg -n "FORBID" src' } }).category,
    'command_guard_rejected',
  )
  assert.equal(
    readonly({ kind: 'edit', rawInput: { Path: 'src/a.js' } }).category,
    'write_denied',
  )
  assert.equal(
    readonly({ kind: 'read', rawInput: { Path: '../outside/secret.txt' } }).category,
    'path_outside_workspace',
  )
  assert.equal(
    readonly({ kind: 'fetch', rawInput: { Url: 'https://example.com' } }).category,
    'fetch_denied',
  )
})

test('expanded readonly git flags and readOnlySandbox OS-sandbox policy mode', (t) => {
  const { ws } = makeSandbox(t)
  const cmd = (command) => isReadOnlyShellCommand(command, { cwd: ws })

  for (const command of [
    'git ls-files --others --exclude-standard',
    'git ls-files --modified --deleted',
    'git status --porcelain --branch',
    'git status --short --untracked-files=all',
    'git rev-parse --show-toplevel',
    'git rev-parse --abbrev-ref HEAD',
    'git log --graph --all --no-merges --first-parent -n 5',
    'git diff --ignore-all-space --check --summary',
    'git grep --files-with-matches --fixed-strings "a"',
  ]) {
    assert.equal(cmd(command), true, `expected allow: ${command}`)
  }

  for (const command of [
    'git -c core.pager=sh ls-files --others',
    'git -C /tmp status --porcelain',
    'git diff --output=out.patch',
    'git grep -Osh needle',
  ]) {
    assert.equal(cmd(command), false, `expected deny: ${command}`)
  }

  // P1-6: OS-level read-only sandbox is defense-in-depth only; non-allowlisted shell commands
  // must still be denied by isReadOnlyShellCommand while commandCheck, BypassSandbox, write/read/fetch guards remain active.
  let checkedCount = 0
  const sandboxed = buildAgyPermissionPolicy({
    cwd: ws,
    canWrite: false,
    canShell: false,
    readOnlySandbox: true,
    commandCheck: (c) => { checkedCount++; return c.includes('DANGEROUS') ? 'blocked by guard' : undefined },
  })
  assert.equal(sandboxed({ kind: 'execute', rawInput: { CommandLine: 'find . -name "*.js"' } }).category, 'readonly_shell_allowlist')
  assert.equal(sandboxed({ kind: 'execute', rawInput: { CommandLine: 'node --version' } }).category, 'readonly_shell_allowlist')
  assert.equal(sandboxed({ kind: 'execute', rawInput: { CommandLine: 'curl -m 10 https://example.com' } }).category, 'readonly_shell_allowlist')
  assert.equal(sandboxed({ kind: 'execute', rawInput: { CommandLine: 'rg -n "a" src' } }).action, 'allow')
  assert.equal(sandboxed({ kind: 'execute', rawInput: { CommandLine: 'git status' } }).action, 'allow')
  assert.equal(checkedCount, 2, 'commandCheck must still run for allowlisted commands under readOnlySandbox')
  assert.equal(
    sandboxed({ kind: 'execute', rawInput: { CommandLine: 'rg -n "DANGEROUS" src' } }).category,
    'command_guard_rejected',
  )
  assert.equal(
    sandboxed({ kind: 'execute', rawInput: { CommandLine: 'rg -n "a" src', BypassSandbox: true } }).category,
    'bypass_sandbox',
  )
  assert.equal(
    sandboxed({ kind: 'edit', rawInput: { Path: 'src/a.js' } }).category,
    'write_denied',
  )
  assert.equal(
    sandboxed({ kind: 'read', rawInput: { Path: '../outside/secret.txt' } }).category,
    'path_outside_workspace',
  )
  assert.equal(
    sandboxed({ kind: 'fetch', rawInput: { Url: 'https://example.com' } }).category,
    'fetch_denied',
  )
})

test('S-A: extraReadRoots allows read/search inside whitelisted external roots while denying write kinds', (t) => {
  const { root, ws, outside } = makeSandbox(t)
  const extraDocs = join(root, 'bundled-skills')
  mkdirSync(join(extraDocs, 'references'), { recursive: true })
  writeFileSync(join(extraDocs, 'references', 'review-bar.md'), '# bar\n')

  const policy = buildAgyPermissionPolicy({
    cwd: ws,
    canWrite: true,
    canShell: false,
    extraReadRoots: [extraDocs],
    commandCheck: () => undefined,
  })
  assert.equal(policy({ kind: 'read', rawInput: { Path: join(extraDocs, 'references', 'review-bar.md') } }).action, 'allow')
  assert.equal(policy({ kind: 'search', rawInput: { Path: extraDocs } }).action, 'allow')
  assert.equal(policy({ kind: 'read', rawInput: { Path: join(outside, 'secret.txt') } }).action, 'deny')
  // Writes must never be allowed in extraReadRoots even when canWrite is true.
  for (const kind of ['edit', 'delete', 'move']) {
    assert.equal(policy({ kind, rawInput: { Path: join(extraDocs, 'references', 'review-bar.md') } }).action, 'deny')
  }
})

test('P1-3: symlink followed by .. cannot escape workspace containment in readonly-shell or permission policy', (t) => {
  const { ws, outside } = makeSandbox(t)
  const deepOutside = join(outside, 'nested')
  mkdirSync(deepOutside, { recursive: true })
  mkdirSync(join(ws, 'sub'), { recursive: true })
  symlinkSync(deepOutside, join(ws, 'sub', 'escape-link'))

  // Lexically `sub/escape-link/../secret.txt` collapses to `sub/secret.txt` inside ws,
  // but the kernel resolves `sub/escape-link` -> `outside/nested`, then `..` -> `outside/secret.txt`.
  assert.equal(isReadOnlyShellCommand('cat sub/escape-link/../secret.txt', { cwd: ws }), false)
  const policy = buildAgyPermissionPolicy({ cwd: ws, canWrite: true, canShell: false, commandCheck: () => undefined })
  assert.equal(policy({ kind: 'read', rawInput: { Path: 'sub/escape-link/../secret.txt' } }).action, 'deny')
  assert.equal(policy({ kind: 'edit', rawInput: { Path: 'sub/escape-link/../secret.txt' } }).action, 'deny')
})

test('git -C <dir> allows cwd-contained sub-repos and denies escapes, chaining, or non-readonly subcommands', (t) => {
  const { ws, outside } = makeSandbox(t)
  mkdirSync(join(ws, 'easysuite', 'easydsh', 'src'), { recursive: true })
  mkdirSync(join(ws, 'sub'), { recursive: true })
  symlinkSync(outside, join(ws, 'sub', 'escape-link'))
  const cmd = (command) => isReadOnlyShellCommand(command, { cwd: ws })

  for (const command of [
    'git -C . status --short',
    'git -C easysuite status --short',
    'rtk git -C easysuite status --short',
    'git -C "easysuite" diff -- easydsh/src',
    'git -C easysuite status --short && git -C easysuite diff -- easydsh/src easydsh/test easydsh/README.md easydsh/docs',
    'git -C easysuite diff -- ../src/a.js',
  ]) {
    assert.equal(cmd(command), true, `expected allow: ${command}`)
  }

  for (const command of [
    'git -C /tmp status',
    'git -C ../outside status',
    'git -C ~/repo status',
    'git -C escape-link status',
    'git -C sub/escape-link/.. status',
    'git -C easysuite diff -- ../../outside/secret.txt',
    'git -C easysuite commit -m x',
    'git -C easysuite -c core.pager=sh status',
    'git -C easysuite -C src status',
    'git -C',
    'git -C easysuite',
    'git "-C" easysuite status',
    'git -Ceasysuite status',
    'git -C * status',
  ]) {
    assert.equal(cmd(command), false, `expected deny: ${command}`)
  }

  // .git symlink or gitdir pointer escaping cwd must be denied; in-cwd .git / submodule pointer allowed.
  mkdirSync(join(ws, 'normal-sub', '.git'), { recursive: true })
  mkdirSync(join(ws, 'normal-sub', 'nested'), { recursive: true })
  mkdirSync(join(ws, '.git', 'modules', 'in-cwd-sub'), { recursive: true })
  mkdirSync(join(ws, 'in-cwd-sub'), { recursive: true })
  writeFileSync(join(ws, 'in-cwd-sub', '.git'), 'gitdir: ../.git/modules/in-cwd-sub\n')
  mkdirSync(join(ws, 'symlink-git-sub', 'nested'), { recursive: true })
  symlinkSync(outside, join(ws, 'symlink-git-sub', '.git'))
  mkdirSync(join(ws, 'external-gitdir-sub', 'nested'), { recursive: true })
  writeFileSync(join(ws, 'external-gitdir-sub', '.git'), `gitdir: ${outside}\n`)
  // `commondir` pointer inside the effective gitdir: escaping cwd denied, in-cwd allowed.
  mkdirSync(join(ws, 'commondir-escape', '.git'), { recursive: true })
  writeFileSync(join(ws, 'commondir-escape', '.git', 'commondir'), '../../../outside\n')
  mkdirSync(join(ws, 'commondir-ok', '.git'), { recursive: true })
  writeFileSync(join(ws, 'commondir-ok', '.git', 'commondir'), '../.git/modules/in-cwd-sub\n')

  assert.equal(cmd('git -C normal-sub status'), true)
  assert.equal(cmd('git -C in-cwd-sub status'), true)
  assert.equal(cmd('git -C symlink-git-sub status'), false)
  assert.equal(cmd('git -C external-gitdir-sub status'), false)
  // Repository discovery walks upwards from `-C`: nested dirs must reach the
  // same verdict as the sub-repo root, and `commondir` must stay in cwd.
  assert.equal(cmd('git -C normal-sub/nested status'), true)
  assert.equal(cmd('git -C commondir-ok status'), true)
  assert.equal(cmd('git -C symlink-git-sub/nested status'), false)
  assert.equal(cmd('git -C external-gitdir-sub/nested status'), false)
  assert.equal(cmd('git -C commondir-escape status'), false)
})

test('T2: path-less search allows, escaping search denies with path_outside_workspace', t => {
  const { ws } = makeSandbox(t)
  const policies = [
    buildAgyPermissionPolicy({ cwd: ws, canWrite: false, canShell: false }),
    buildAgyPermissionPolicy({ cwd: ws, canWrite: true, canShell: true, commandCheck: () => undefined }),
  ]
  for (const policy of policies) {
    const bare = policy({ kind: 'search', rawInput: { query: 'ACP ToolKind' } })
    assert.equal(bare.action, 'allow')
    assert.equal(bare.category, undefined)
    const escaped = policy({ kind: 'search', rawInput: { Path: join(ws, '..') } })
    assert.equal(escaped.action, 'deny')
    assert.equal(escaped.category, 'path_outside_workspace')
  }
})

test('T2: execute IsDaemon truthy values deny as daemon_denied for both canShell modes; falsy values keep command audit', t => {
  const { ws } = makeSandbox(t)
  for (const canShell of [true, false]) {
    const policy = buildAgyPermissionPolicy({ cwd: ws, canWrite: canShell, canShell, commandCheck: () => undefined })
    for (const [bagName, key] of [['rawInput', 'IsDaemon'], ['args', 'IsDaemon'], ['rawInput', 'is-daemon'], ['args', 'IS_DAEMON']]) {
      for (const value of [true, 'true', 1]) {
        const res = policy({ kind: 'execute', rawInput: { CommandLine: 'ls' }, args: { CommandLine: 'ls' }, [bagName]: { CommandLine: 'ls', [key]: value } })
        assert.equal(res.action, 'deny', `canShell=${canShell} ${bagName}.${key}=${JSON.stringify(value)}`)
        assert.equal(res.category, 'daemon_denied')
      }
      for (const value of [false, 0, '', null, undefined]) {
        const res = policy({ kind: 'execute', [bagName]: { CommandLine: 'ls', [key]: value } })
        assert.equal(res.action, 'allow', `canShell=${canShell} ${bagName}.${key}=${JSON.stringify(value)} must fall through to command audit`)
      }
    }
  }
  const readonly = buildAgyPermissionPolicy({ cwd: ws, canWrite: false, canShell: false, commandCheck: () => undefined })
  const daemon = readonly({ kind: 'execute', rawInput: { CommandLine: 'ls', IsDaemon: true } })
  assert.equal(daemon.category, 'daemon_denied')
  assert.notEqual(daemon.category, 'readonly_shell_allowlist')
  // Bypass flags take precedence over daemon denials.
  const writable = buildAgyPermissionPolicy({ cwd: ws, canWrite: true, canShell: true, commandCheck: () => undefined })
  for (const policy of [readonly, writable]) {
    const bypassDaemon = policy({ kind: 'execute', rawInput: { CommandLine: 'ls', IsDaemon: true, BypassSandbox: true } })
    assert.equal(bypassDaemon.action, 'deny')
    assert.equal(bypassDaemon.category, 'bypass_sandbox')
  }
})

test('T2: switch_mode and other/unknown kinds fail closed with unknown_kind', t => {
  const { ws } = makeSandbox(t)
  const policy = buildAgyPermissionPolicy({ cwd: ws, canWrite: true, canShell: true, commandCheck: () => undefined })
  for (const kind of ['switch_mode', 'other', 'bogus_kind', undefined]) {
    const res = policy({ kind, rawInput: {} })
    assert.equal(res.action, 'deny')
    assert.equal(res.category, 'unknown_kind')
  }
  assert.equal(policy({ kind: 'fetch', rawInput: { Url: 'https://example.com' } }).category, 'fetch_denied')
})

test('T2: symlinked extraReadRoots and in-workspace symlinks into extraReadRoots allow read/search but deny edits', t => {
  const { root, ws } = makeSandbox(t)
  const realSkills = join(root, 'skills-real')
  mkdirSync(join(realSkills, 'references'), { recursive: true })
  writeFileSync(join(realSkills, 'references', 'review-bar.md'), '# bar\n')
  // Relative symlink stored inside the workspace: only resolved against cwd
  // when the policy passes `baseDir: cwdReal`.
  symlinkSync(realSkills, join(ws, 'skills-link'))
  // Absolute symlink inside the workspace pointing at the extra root.
  symlinkSync(realSkills, join(ws, 'skills-abs-link'))

  const policy = buildAgyPermissionPolicy({
    cwd: ws,
    canWrite: true,
    canShell: false,
    extraReadRoots: ['skills-link'],
    commandCheck: () => undefined,
  })
  assert.equal(policy({ kind: 'read', rawInput: { Path: join(realSkills, 'references', 'review-bar.md') } }).action, 'allow')
  assert.equal(policy({ kind: 'search', rawInput: { Path: join(realSkills, 'references') } }).action, 'allow')
  assert.equal(policy({ kind: 'read', rawInput: { Path: 'skills-abs-link/references/review-bar.md' } }).action, 'allow')
  for (const kind of ['edit', 'delete', 'move']) {
    assert.equal(policy({ kind, rawInput: { Path: 'skills-abs-link/references/review-bar.md' } }).action, 'deny')
  }
})

test('Step 2 G-Git: buildAgyPermissionPolicy with gitReadOnly forwards gitReadOnly to commandCheck for agy dev', t => {
  const { ws } = makeSandbox(t)
  const policy = buildAgyPermissionPolicy({
    cwd: ws,
    canWrite: true,
    canShell: true,
    gitReadOnly: true,
    commandCheck: checkCommand,
  })
  assert.equal(policy({ kind: 'execute', rawInput: { CommandLine: 'git status' } }).action, 'allow')
  assert.equal(policy({ kind: 'execute', rawInput: { CommandLine: 'git diff --stat' } }).action, 'allow')
  for (const cmd of ['git commit -m x', 'git diff --output=/tmp/x', 'git symbolic-ref HEAD']) {
    const res = policy({ kind: 'execute', rawInput: { CommandLine: cmd } })
    assert.equal(res.action, 'deny', `agy dev must deny: ${cmd}`)
    assert.equal(res.category, 'command_guard_rejected')
  }
})

test('Stage 1 E1: buildAgyPermissionPolicy enforces isSensitivePath and checkWritePayload', t => {
  const { ws } = makeSandbox(t)
  writeFileSync(join(ws, '.env'), 'SECRET=1\n')
  writeFileSync(join(ws, '.env.example'), 'SECRET=example\n')
  writeFileSync(join(ws, '.env.sample'), 'SECRET=sample\n')
  writeFileSync(join(ws, '.env.template'), 'SECRET=template\n')
  writeFileSync(join(ws, '.env.dist'), 'SECRET=dist\n')
  mkdirSync(join(ws, '.git'), { recursive: true })
  writeFileSync(join(ws, '.git', 'config'), '[core]\n')

  const reader = buildAgyPermissionPolicy({ cwd: ws, canWrite: false, canShell: false })
  const envRead = reader({ kind: 'read', rawInput: { Path: '.env' } })
  assert.equal(envRead.action, 'deny')
  assert.equal(envRead.category, 'sensitive_path')
  for (const safeEnv of ['.env.example', '.env.sample', '.env.template', '.env.dist']) {
    assert.equal(reader({ kind: 'read', rawInput: { Path: safeEnv } }).action, 'allow', `expected allow read ${safeEnv}`)
  }

  const writer = buildAgyPermissionPolicy({
    cwd: ws,
    canWrite: true,
    canShell: false,
    writeSet: ['.env', '.git/config', 'src/a.js'],
  })
  const envEdit = writer({ kind: 'edit', rawInput: { Path: '.env', Content: 'FOO=1\n' } })
  assert.equal(envEdit.action, 'deny')
  assert.equal(envEdit.category, 'sensitive_path')
  const gitConfigEdit = writer({ kind: 'edit', rawInput: { Path: '.git/config', Content: '[core]\n' } })
  assert.equal(gitConfigEdit.action, 'deny')
  assert.equal(gitConfigEdit.category, 'sensitive_path')

  const redactedMarker = '[' + 'REDACTED:' + 'GitHub Token]'
  const writeBack = writer({ kind: 'edit', rawInput: { Path: 'src/a.js', Content: `export const t = '${redactedMarker}'\n` } })
  assert.equal(writeBack.action, 'deny')
  assert.equal(writeBack.category, 'write_guard_rejected')

  const fakeGhSecret = 'ghp_' + 'x'.repeat(36)
  const newTextSecret = writer({ kind: 'edit', rawInput: { Path: 'src/a.js', NewText: `const t = '${fakeGhSecret}'\n` } })
  assert.equal(newTextSecret.action, 'deny')
  assert.equal(newTextSecret.category, 'write_guard_rejected')

  const editsSecret = writer({ kind: 'edit', rawInput: { Path: 'src/a.js', Edits: [{ Replacement: `const t = '${fakeGhSecret}'\n` }] } })
  assert.equal(editsSecret.action, 'deny')
  assert.equal(editsSecret.category, 'write_guard_rejected')

  const fakeGatewayPlaceholder = '{{' + 'API_KEY_' + 'abcdefgh' + '}}'
  const placeholderEdit = writer({ kind: 'edit', rawInput: { Path: 'src/a.js', NewText: `const k = '${fakeGatewayPlaceholder}'\n` } })
  assert.equal(placeholderEdit.action, 'deny')
  assert.equal(placeholderEdit.category, 'write_guard_rejected')

  assert.equal(writer({ kind: 'edit', rawInput: { Path: 'src/a.js', NewText: 'export const a = 2\n' } }).action, 'allow')
})

test('Stage 1 P2-1/E6: isReadOnlyShellCommand rejects bare/rtk/-C git when root .git escapes cwd', t => {
  const { root, ws, outside } = makeSandbox(t)
  const extGit = join(root, 'ext-git')
  mkdirSync(extGit, { recursive: true })
  const dotGitPath = join(ws, '.git')

  // Case 1: gitdir pointer file pointing outside cwd
  writeFileSync(dotGitPath, `gitdir: ${extGit}\n`, 'utf8')
  for (const cmd of ['git log -n 1', 'rtk git status', 'git -C . log -n 1']) {
    assert.equal(isReadOnlyShellCommand(cmd, { cwd: ws }), false, `gitdir pointer must deny: ${cmd}`)
  }

  // Case 2: symlink .git pointing outside cwd
  rmSync(dotGitPath, { force: true })
  symlinkSync(outside, dotGitPath)
  for (const cmd of ['git log -n 1', 'rtk git status', 'git -C . log -n 1']) {
    assert.equal(isReadOnlyShellCommand(cmd, { cwd: ws }), false, `symlink .git must deny: ${cmd}`)
  }

  // Case 3: normal in-repo .git directory stays allowed
  rmSync(dotGitPath, { force: true })
  mkdirSync(dotGitPath, { recursive: true })
  for (const cmd of ['git log -n 1', 'rtk git status', 'git -C . log -n 1']) {
    assert.equal(isReadOnlyShellCommand(cmd, { cwd: ws }), true, `normal .git must allow: ${cmd}`)
  }
})

test('F5: rulePackLoader fail-closed covers read/search/WRITE_KINDS and checkWritePayload catch', t => {
  const { ws } = makeSandbox(t)
  writeFileSync(join(ws, '.env'), 'SECRET=1\n')
  const brokenLoader = buildAgyPermissionPolicy({
    cwd: ws,
    canWrite: true,
    canShell: false,
    writeSet: ['src/a.js'],
    rulePackLoader: () => { throw new Error('pack-broken') },
  })
  for (const call of [
    { kind: 'read', rawInput: { Path: 'src/a.js' } },
    { kind: 'search', rawInput: { Path: 'src' } },
    { kind: 'edit', rawInput: { Path: 'src/a.js', Content: 'export const a = 1\n' } },
    { kind: 'delete', rawInput: { Path: 'src/a.js' } },
    { kind: 'move', rawInput: { Path: 'src/a.js' } },
  ]) {
    const res = brokenLoader(call)
    assert.equal(res.action, 'deny', `${call.kind} must fail-closed when rulePackLoader throws`)
    assert.equal(res.category, 'sensitive_path', `${call.kind} category`)
    assert.match(res.reason, /敏感路径守卫不可用/u)
  }

  // Third fail-closed catch: pass a minimal path-guard-valid pack with malformed
  // `fixed: 42` so `isSensitivePath` succeeds and `checkWritePayload` throws.
  const malformedPack = buildAgyPermissionPolicy({
    cwd: ws,
    canWrite: true,
    canShell: false,
    writeSet: ['src/a.js'],
    rulePackLoader: () => ({
      envFile: { regex: /(?!)/u },
      homeOnlyCredentialDirNames: new Set(),
      credentialDirNames: new Set(),
      credentialSubpaths: [],
      fixed: 42,
    }),
  })
  const malformedRes = malformedPack({ kind: 'edit', rawInput: { Path: 'src/a.js', Content: 'export const a = 2\n' } })
  assert.equal(malformedRes.action, 'deny')
  assert.equal(malformedRes.category, 'write_guard_rejected')
  assert.match(malformedRes.reason, /写入载荷守卫不可用/u)

  // Default (omitted rulePackLoader) keeps existing behavior.
  const defaultPolicy = buildAgyPermissionPolicy({
    cwd: ws,
    canWrite: true,
    canShell: false,
    writeSet: ['src/a.js'],
  })
  assert.equal(defaultPolicy({ kind: 'read', rawInput: { Path: 'src/a.js' } }).action, 'allow')
  assert.equal(defaultPolicy({ kind: 'read', rawInput: { Path: '.env' } }).category, 'sensitive_path')
  assert.equal(defaultPolicy({ kind: 'edit', rawInput: { Path: 'src/a.js', Content: 'export const a = 2\n' } }).action, 'allow')
})

test('F5: extended write payload keys, incremental redacted marker denial, rawInput===args dedup, and .env search/delete/move', t => {
  const { ws } = makeSandbox(t)
  writeFileSync(join(ws, '.env'), 'SECRET=1\n')
  const writer = buildAgyPermissionPolicy({
    cwd: ws,
    canWrite: true,
    canShell: false,
    writeSet: ['src/a.js', 'src/missing.js', '.env'],
  })

  // .env must be denied as sensitive_path for search, delete, and move.
  for (const kind of ['search', 'delete', 'move']) {
    const res = writer({ kind, rawInput: { Path: '.env' } })
    assert.equal(res.action, 'deny', `${kind} .env must be denied`)
    assert.equal(res.category, 'sensitive_path')
  }

  // Full extended write payload key matrix carrying a synthetic fixed-prefix secret
  // or gateway placeholder must deny with write_guard_rejected.
  const fakeSecret = 'ghp_' + 'x'.repeat(36)
  const fakePlaceholder = '{{' + 'API_KEY_' + 'abcdefgh' + '}}'
  for (const [kindLabel, value] of [['secret', fakeSecret], ['placeholder', fakePlaceholder]]) {
    const line = `const t = '${value}'\n`
    for (const [keyLabel, payload] of [
      ['rawInput.text', { rawInput: { Path: 'src/a.js', text: line } }],
      ['args.replacement', { args: { Path: 'src/a.js', replacement: line } }],
      ['rawInput.replacementContent', { rawInput: { Path: 'src/a.js', replacementContent: line } }],
      ['rawInput.CodeContent', { rawInput: { Path: 'src/a.js', CodeContent: line } }],
      ['rawInput.codeContent', { rawInput: { Path: 'src/a.js', codeContent: line } }],
      ['rawInput.ReplacementChunks', { rawInput: { Path: 'src/a.js', ReplacementChunks: [{ ReplacementContent: line }] } }],
      ['rawInput.replacementChunks', { rawInput: { Path: 'src/a.js', replacementChunks: [{ replacementContent: line }] } }],
    ]) {
      const res = writer({ kind: 'edit', ...payload })
      assert.equal(res.action, 'deny', `${keyLabel} (${kindLabel}) must be denied`)
      assert.equal(res.category, 'write_guard_rejected', `${keyLabel} (${kindLabel}) category`)
    }
  }

  // Incremental edit introducing a known redaction marker must deny with write_guard_rejected.
  const marker = '[' + 'REDACTED:' + 'GitHub Token]'
  const incAdd = writer({
    kind: 'edit',
    rawInput: { Path: 'src/a.js', target: 'export const a = 1', replacement: `export const a = 1 // ${marker}` },
  })
  assert.equal(incAdd.action, 'deny')
  assert.equal(incAdd.category, 'write_guard_rejected')

  // Paired net-increase check runs even when the target file does not exist on disk.
  const missingAdd = writer({
    kind: 'edit',
    rawInput: { Path: 'src/missing.js', target: 'const x = 1', replacement: `const x = 1 // ${marker}` },
  })
  assert.equal(missingAdd.action, 'deny')
  assert.equal(missingAdd.category, 'write_guard_rejected')

  // Unknown rule markers are allowed in incremental edits.
  const unknownMarker = '[' + 'REDACTED:' + 'Unknown Example Rule]'
  assert.equal(writer({
    kind: 'edit',
    rawInput: { Path: 'src/a.js', target: 'export const a = 1', replacement: `export const a = 1 // ${unknownMarker}` },
  }).action, 'allow')

  // Existing marker on disk: introducing another copy on a different line still denies via paired net-increase (new 1 > old 0, even though new 1 <= disk 1).
  writeFileSync(join(ws, 'src', 'a.js'), `export const a = 1 // ${marker}\nexport const b = 2\n`)
  const dupElsewhere = writer({
    kind: 'edit',
    rawInput: { Path: 'src/a.js', target: 'export const b = 2', replacement: `export const b = 2 // ${marker}` },
  })
  assert.equal(dupElsewhere.action, 'deny')
  assert.equal(dupElsewhere.category, 'write_guard_rejected')

  // Preserving an existing marker (new <= old and new <= disk) is allowed.
  assert.equal(writer({
    kind: 'edit',
    rawInput: { Path: 'src/a.js', target: `a = 1 // ${marker}`, replacement: `a = 2 // ${marker}` },
  }).action, 'allow')

  // When rawInput === args (same object reference), preserving an existing marker must not double-count into a false deny.
  const shared = { Path: 'src/a.js', target: `a = 1 // ${marker}`, replacement: `a = 2 // ${marker}` }
  assert.equal(writer({ kind: 'edit', rawInput: shared, args: shared }).action, 'allow')
})
