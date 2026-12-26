import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildClientBundle } from '../scripts/build-client.mjs'
import { composeRulesText } from '../scripts/compose-rules.mjs'
import { ROLE_TOOL_ALLOWLISTS } from '../plugin/role-delegation.js'
import {
  numericRuleFor,
  isActiveNumericDraft,
  isInvalidNumericDraft,
  listInvalidNumericDrafts,
} from '../client/numeric-drafts.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('client bundle registers the Plugins settings card and the session audit section with host + command RPC', async () => {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load(definition) { loaded.push(definition) } } }
  const bundleUrl = `${pathToFileURL(join(ROOT, 'client', 'bundle.js')).href}?t=${Date.now()}`
  await import(bundleUrl)

  assert.equal(loaded.length, 1)
  assert.equal(loaded[0].id, '@local/dsh-pure')
  assert.equal(typeof loaded[0].factory, 'function')

  const ReactStub = {
    createElement() { return null },
    useState(value) { return [typeof value === 'function' ? value() : value, () => {}] },
    useCallback(fn) { return fn },
    useMemo(fn) { return fn() },
    useEffect() {},
  }
  const exports = loaded[0].factory(name => {
    assert.equal(name, 'react')
    return ReactStub
  })
  assert.equal(exports.name, 'dsh-pure-client')
  assert.equal(typeof exports.apply, 'function')
  assert.deepEqual(exports.inject, ['slots', 'connection', 'remote', 'remote.commands'])
  assert.equal(exports.BUNDLE_ID, '@local/dsh-pure')
  assert.equal(exports.SETTINGS_RPC_CHANNEL, '/dsh-pure')
  assert.equal(
    exports.default,
    undefined,
    'client plugin must not export a bare default function that shadows named inject',
  )

  const calls = []
  const registrations = []
  const ctx = {
    slots: {
      inject(name, callback) {
        assert.ok(
          name === 'plugins.bundle.config' || name === 'conversation.session.panel.section',
          `unexpected slot ${name}`,
        )
        return callback()
      },
      register(definition, component) {
        registrations.push({ definition, component })
        assert.equal(typeof component, 'function')
        return () => {}
      },
    },
    connection: {
      rpc: {
        async call(channel, endpoint, payload) {
          calls.push({ kind: 'host', channel, endpoint, payload })
          return { ok: true, value: { channel, endpoint, payload } }
        },
      },
    },
    remote: {
      commands: {
        async execute(sessionId, line, attachments) {
          calls.push({ kind: 'command', sessionId, line, attachments })
          return {
            ok: true,
            value: {
              commandId: 'cmd-test',
              result: {
                kind: 'success',
                text: JSON.stringify({ schemaVersion: 1, ok: true, data: { line, sessionId } }),
              },
            },
          }
        },
      },
    },
  }
  exports.apply(ctx)

  const settingsRegistration = registrations.find(item => item.definition.name === 'plugins.bundle.config')
  const auditRegistration = registrations.find(item => item.definition.name === 'conversation.session.panel.section')
  assert.equal(settingsRegistration?.definition.key, '@local/dsh-pure')
  assert.equal(auditRegistration?.definition.id, 'dsh-pure')
  assert.equal(auditRegistration?.definition.label(), 'DSH-Pure 审计')

  // Global settings use the authenticated Host Connection channel, not session commands.
  const hostRpc = exports.createHostRpcClient(ctx)
  assert.equal(hostRpc.transport, 'connection-rpc')
  const cfg = await hostRpc.getConfig()
  assert.deepEqual(cfg, { channel: '/dsh-pure', endpoint: 'config/get', payload: {} })
  const saved = await hostRpc.saveConfig({ roles: {} })
  assert.deepEqual(saved, { channel: '/dsh-pure', endpoint: 'config/save', payload: { config: { roles: {} } } })
  const models = await hostRpc.listModels()
  assert.deepEqual(models, { channel: '/dsh-pure', endpoint: 'models/list', payload: {} })
  const refreshedModels = await hostRpc.listModels({ refresh: true })
  assert.deepEqual(refreshedModels, { channel: '/dsh-pure', endpoint: 'models/list', payload: { refresh: true } })
  assert.equal(calls.filter(item => item.kind === 'host').length, 4)
  assert.equal(calls.filter(item => item.kind === 'command').length, 0)

  const failingHost = {
    connection: {
      rpc: { async call() { return { ok: false, error: { code: 'dsh-pure/forbidden', message: 'owner only', details: {} } } } },
    },
  }
  await assert.rejects(() => exports.createHostRpcClient(failingHost).getConfig(), /owner only/)
  await assert.rejects(
    () => exports.createHostRpcClient({}).listModels(),
    /connection/,
  )

  // Session audit keeps the Command Remote with per-session envelopes.
  const rpc1 = exports.createCommandRpcClient(ctx, 'session-A')
  const audit = await rpc1.getAudit()
  assert.equal(audit.sessionId, 'session-A')
  assert.match(calls.find(item => item.kind === 'command').line, /^\/pure-audit \{/u)
  assert.deepEqual(calls.find(item => item.kind === 'command').attachments, [])
  const rpc2 = exports.createCommandRpcClient(ctx, 'session-B')
  const auditB = await rpc2.getAudit()
  assert.equal(auditB.sessionId, 'session-B')
  const commandCalls = calls.filter(item => item.kind === 'command')
  assert.equal(commandCalls.length, 2)
  assert.equal(commandCalls[0].sessionId, 'session-A')
  assert.equal(commandCalls[1].sessionId, 'session-B')

  // Remote errors surface as thrown errors.
  const failing = {
    remote: { commands: { async execute() { return { ok: false, error: { message: 'denied' } } } } },
  }
  await assert.rejects(() => exports.createCommandRpcClient(failing, 's').getAudit(), /denied/)

  // Subagent sessions refuse commands on the Host (`session/agent-busy`). The
  // client maps that single transport error to an actionable Chinese hint
  // pointing at the parent session, instead of leaking the raw English error.
  const subagentSession = 'pure-dev-1b2c3d4e'
  const assertSubagentHint = error => {
    assert.match(error.message, /子代理会话.*父会话/u)
    // The Host is not verified to raise this code only on subagent sessions,
    // so the hint must also cover a plain busy session.
    assert.match(error.message, /会话正忙/u)
    assert.ok(!error.message.includes('session/agent-busy'), 'the raw transport code must be replaced')
    return true
  }
  const subagentByCode = {
    remote: {
      commands: {
        async execute() {
          return {
            ok: false,
            error: {
              code: 'session/agent-busy',
              message: 'session/agent-busy: cannot execute command for a subagent session',
            },
          }
        },
      },
    },
  }
  await assert.rejects(() => exports.createCommandRpcClient(subagentByCode, subagentSession).getAudit(), assertSubagentHint)
  // Same mapping when only the message carries the code (no `error.code`).
  const subagentByMessage = {
    remote: {
      commands: {
        async execute() {
          return { ok: false, error: { message: 'session/agent-busy: busy' } }
        },
      },
    },
  }
  await assert.rejects(
    () => exports.createCommandRpcClient(subagentByMessage, subagentSession).getAudit(),
    assertSubagentHint,
  )
  // `error.code` may arrive as a list; the mapping must not depend on its shape.
  const subagentByCodeList = {
    remote: {
      commands: {
        async execute() {
          return { ok: false, error: { code: ['session/agent-busy'], message: 'cannot run' } }
        },
      },
    },
  }
  await assert.rejects(
    () => exports.createCommandRpcClient(subagentByCodeList, subagentSession).getAudit(),
    assertSubagentHint,
  )
  // `error.code` as a record (Object.values) and a bare `message` equal to the
  // code, or carrying it as a space-separated prefix, map the same way.
  const subagentByCodeRecord = {
    remote: {
      commands: {
        async execute() {
          return { ok: false, error: { code: { reason: 'session/agent-busy' }, message: 'cannot run' } }
        },
      },
    },
  }
  await assert.rejects(
    () => exports.createCommandRpcClient(subagentByCodeRecord, subagentSession).getAudit(),
    assertSubagentHint,
  )
  for (const message of ['session/agent-busy', 'session/agent-busy busy']) {
    const subagentByMessagePrefix = {
      remote: {
        commands: {
          async execute() {
            return { ok: false, error: { message } }
          },
        },
      },
    }
    await assert.rejects(
      () => exports.createCommandRpcClient(subagentByMessagePrefix, subagentSession).getAudit(),
      assertSubagentHint,
    )
  }
  // Only an exact code token / bounded message prefix counts: a code or message
  // that merely contains the text must keep its original wording (no substring
  // match leaking into the Chinese hint).
  const assertRawError = expected => error => {
    assert.match(error.message, expected)
    assert.ok(!error.message.includes('子代理会话'), 'a non-matching error must not be rewritten to the hint')
    return true
  }
  const codeSubstring = {
    remote: {
      commands: {
        async execute() {
          return { ok: false, error: { code: 'x/session/agent-busy', message: 'cannot run' } }
        },
      },
    },
  }
  await assert.rejects(
    () => exports.createCommandRpcClient(codeSubstring, subagentSession).getAudit(),
    assertRawError(/cannot run/u),
  )
  const wrappedMessage = {
    remote: {
      commands: {
        async execute() {
          return { ok: false, error: { message: 'wrapped session/agent-busy text' } }
        },
      },
    },
  }
  await assert.rejects(
    () => exports.createCommandRpcClient(wrappedMessage, subagentSession).getAudit(),
    assertRawError(/wrapped session\/agent-busy text/u),
  )
  // Unrelated command errors keep their original message.
  const unrelatedCode = {
    remote: {
      commands: {
        async execute() {
          return { ok: false, error: { code: 'session/not-found', message: 'session/not-found: gone' } }
        },
      },
    },
  }
  await assert.rejects(
    () => exports.createCommandRpcClient(unrelatedCode, 's').getAudit(),
    /session\/not-found: gone/u,
  )
})

test('client bundle is generated from the TSX single source and stays in sync', async () => {
  const bundle = readFileSync(join(ROOT, 'client', 'bundle.js'), 'utf8')
  const built = await buildClientBundle()
  assert.equal(bundle, built, 'run `npm run build:client` after editing client/*.tsx')
  assert.match(bundle, /Generated by scripts\/build-client\.mjs/u)
})

test('client source keeps per-session audit RPC, Plugins settings registration, and validated numeric drafts', () => {
  const bundle = readFileSync(join(ROOT, 'client', 'bundle.js'), 'utf8')
  const source = readFileSync(join(ROOT, 'client', 'index.tsx'), 'utf8')
  assert.match(source, /useMemo\(\(\) => createCommandRpcClient\(ctx, sessionId\), \[ctx, sessionId\]\)/u)
  assert.match(source, /key=\{`audit:\$\{sessionId \?\? 'none'\}`\}/u)
  assert.match(source, /slots\.inject\('plugins\.bundle\.config'/u)
  assert.match(source, /key: BUNDLE_ID/u)
  assert.match(bundle, /createCommandRpcClient\(ctx, sessionId\)/u)
  assert.match(bundle, /createHostRpcClient\(ctx\)/u)
  assert.match(bundle, /isValidNumericText/u)
  assert.match(bundle, /listInvalidNumericDrafts\(numericDrafts, config\)/u)
  // The audit panel's missing-child footnote is part of the single source and
  // therefore present in the generated bundle (previously drifted out of it).
  assert.match(bundle, /部分子会话当前不可读/u)

  const settings = readFileSync(join(ROOT, 'client', 'RoleModelSettings.tsx'), 'utf8')
  const roleCard = readFileSync(join(ROOT, 'client', 'RoleCard.tsx'), 'utf8')
  const modelHelpers = readFileSync(join(ROOT, 'client', 'dsh-model-helpers.ts'), 'utf8')
  const statusBanners = readFileSync(join(ROOT, 'client', 'SettingsStatusBanners.tsx'), 'utf8')
  const roleMetaSource = readFileSync(join(ROOT, 'client', 'role-meta.ts'), 'utf8')
  for (const [name, text] of [['RoleModelSettings.tsx', settings], ['RoleCard.tsx', roleCard]]) {
    assert.ok(!text.includes('Number(e.target.value)'), `${name} must not write 0/NaN on clear`)
  }
  assert.match(settings, /if \(patch\.runner !== undefined && patch\.runner !== 'pureagy'\)/u)
  // Role labels are shared by the settings page and the audit table, so they
  // live in client/role-meta.ts; the settings page must import them from there.
  assert.match(settings, /import \{ ROLE_META, type RoleMeta \} from '\.\/role-meta\.ts'/u)
  for (const [key, label] of [
    ['design', '设计'],
    ['designReview', '设计审查'],
    ['dev', '开发'],
    ['review', '开发审查'],
    ['standaloneReview', '独立审查'],
    ['scout', '侦察'],
    ['research', '调研'],
  ]) {
    assert.ok(
      roleMetaSource.includes(`key: '${key}', label: '${label}'`),
      `client/role-meta.ts must declare ${key} → ${label}`,
    )
    assert.ok(bundle.includes(label), `generated bundle must carry the ${label} role label`)
  }
  assert.ok(!settings.includes('Commands (Manual Refresh)'), 'the old session-panel settings chrome is gone')

  // DSH subagent model options mirror the official 子智能体 settings page:
  // Host catalog for display names + live subagentModelSelection authorization.
  assert.match(settings, /dshSelectionEnabled/u)
  assert.match(statusBanners, /dshSelectionEnabled/u)
  assert.match(settings, /dshCatalog/u)
  assert.match(roleCard, /<optgroup key=\{group\.provider\} label=\{group\.providerName\}>/u)
  assert.match(roleCard, /与父 Agent 相同（inherit，继承主代理）/u)
  assert.match(roleCard, /未授权/u)
  assert.match(modelHelpers, /export function dshReasoningOptions/u)
  assert.match(modelHelpers, /id\.toLowerCase\(\) !== 'off'/u)
  assert.match(roleCard, /effortForRouteOptions\(nextOptions, rc\.reasoningEffort\)/u)
  assert.match(roleCard, /const currentEffort = resolveDshEffort\(rc\.reasoningEffort\)/u)
  assert.ok(!settings.includes('DSH Provider') && !roleCard.includes('DSH Provider'), 'the free-text DSH Provider input is replaced by the official-style model select')
  assert.match(bundle, /dshSelectionEnabled/u)
  assert.match(bundle, /dshCatalog/u)
  assert.match(bundle, /与父 Agent 相同（inherit，继承主代理）/u)

  // Three core scenarios grouped as 设计 / 开发 / 独立审查; the circuit-breaker
  // budget section is gone and pureagy effort is pinned to inherit.
  assert.match(settings, /title: '设计', hint: '设计模型 \+ 对应的设计审查模型'/u)
  assert.match(settings, /title: '开发', hint: '开发模型 \+ 对应的开发审查模型'/u)
  assert.match(settings, /title: '独立审查'/u)
  assert.ok(!settings.includes('熔断预算'), 'budget section must be removed')
  assert.ok(!/config\?\.budgets|saved\.budgets|budgets\./u.test(settings), 'client must not read or write config.budgets')
  assert.ok(!settings.includes('modelTierConflict'), 'the tier conflict gate is gone with coupled agy model/effort')
  // `off` is retired (the Host migrates it to `high` before config/get) and
  // DSH roles start from the high default effort.
  assert.ok(
    !settings.includes("rc.reasoningEffort === 'off'") && !roleCard.includes("rc.reasoningEffort === 'off'"),
    'the client must not special-case the retired off effort',
  )
  const dshEffortsLine = modelHelpers.split('\n').find(line => line.startsWith('export const DSH_EFFORTS ='))
  assert.ok(dshEffortsLine && !dshEffortsLine.includes("'off'"), 'DSH_EFFORTS must not offer off')
  // Both DSH-effort fallbacks (switching in, and an unrecognized value) must be high.
  assert.match(
    settings,
    /patch\.reasoningEffort \?\? \(rememberedDsh \? rememberedDsh\.reasoningEffort : 'high'\)/u,
    'switching to dsh_subagent must start from the remembered or high default effort',
  )
  assert.match(
    settings,
    /DSH_EFFORTS\.includes\(rawEffort\) \? rawEffort : 'high'/u,
    'an unrecognized effort must fall back to high',
  )
  // The pureagy branch itself (not some unrelated default) must pin inherit.
  const pureagyBranch = settings.slice(
    settings.indexOf("if (nextRunner === 'pureagy') {"),
    settings.indexOf('} else {', settings.indexOf("if (nextRunner === 'pureagy') {")),
  )
  assert.ok(pureagyBranch.includes("reasoningEffort: 'inherit'"), 'switching a role to pureagy must pin reasoningEffort to inherit')
  assert.ok(!bundle.includes('熔断预算'), 'generated bundle must not contain the budget section')
  assert.ok(bundle.includes('独立审查'), 'generated bundle must carry the standalone review profile')

  // Context audit panel: breaker columns are gone, standaloneReview is labelled,
  // and the missing-session footnote covers tool calls too.
  const auditPanel = readFileSync(join(ROOT, 'client', 'ContextAuditPanel.tsx'), 'utf8')
  for (const [name, text] of [['ContextAuditPanel.tsx', auditPanel], ['bundle.js', bundle]]) {
    assert.ok(!text.includes('modelSteps'), `${name} must not reference modelSteps`)
    assert.ok(!text.includes('tripped'), `${name} must not reference tripped`)
  }
  assert.ok(!auditPanel.includes('<th>步数</th>'), 'audit table must not keep the 步数 column')
  assert.ok(!auditPanel.includes('<th>熔断</th>'), 'audit table must not keep the 熔断 column')
  assert.match(auditPanel, /import \{ roleLabel \} from '\.\/role-meta\.ts'/u)
  assert.match(roleMetaSource, /export function roleLabel\(role: string\): string/u)
  assert.match(roleMetaSource, /key: 'standaloneReview', label: '独立审查'/u)
  assert.ok(
    !/if \(role === 'standaloneReview'\) return/u.test(auditPanel),
    'the audit panel must not keep its own role-label ladder',
  )
  assert.match(auditPanel, /部分子会话当前不可读，对应工具调用、Token 与工具耗时未计入/u)
  assert.equal(numericRuleFor('budgets.design.maxToolCalls'), null)
  assert.equal(numericRuleFor('budgets.review.maxModelSteps'), null)
})

test('hidden non-pureagy timeout drafts no longer lock Save', () => {
  const config = {
    roles: {
      design: { runner: 'pureagy', totalTimeoutSec: 1200 },
      designReview: { runner: 'pureagy', totalTimeoutSec: 1200 },
      standaloneReview: { runner: 'pureagy', totalTimeoutSec: 1200 },
      review: { runner: 'dsh_subagent', provider: 'inherit', model: 'inherit' },
    },
  }
  const drafts = {
    'roles.design.totalTimeoutSec': '',
    'roles.designReview.totalTimeoutSec': '5',
    'roles.standaloneReview.totalTimeoutSec': 'abc',
    'roles.review.totalTimeoutSec': '',
  }
  assert.equal(isActiveNumericDraft('roles.review.totalTimeoutSec', config), false)
  assert.equal(isActiveNumericDraft('roles.design.totalTimeoutSec', config), true)
  assert.equal(isActiveNumericDraft('roles.designReview.totalTimeoutSec', config), true)
  assert.equal(isActiveNumericDraft('roles.standaloneReview.totalTimeoutSec', config), true)
  assert.deepEqual(
    listInvalidNumericDrafts(drafts, config),
    ['roles.design.totalTimeoutSec', 'roles.designReview.totalTimeoutSec', 'roles.standaloneReview.totalTimeoutSec'],
  )
  // Switching roles away from pureagy hides their timeout drafts.
  const switched = {
    roles: {
      ...config.roles,
      design: { runner: 'dsh_subagent' },
      designReview: { runner: 'dsh_subagent' },
      standaloneReview: { runner: 'dsh_subagent' },
    },
  }
  assert.deepEqual(listInvalidNumericDrafts(drafts, switched), [])
  // Retired budget keys have no numeric rule at all.
  assert.equal(numericRuleFor('budgets.design.maxToolCalls'), null)
})

test('the per-field invalid flag and the Save gate share one predicate', () => {
  const config = {
    roles: {
      design: { runner: 'pureagy', totalTimeoutSec: 1200 },
      review: { runner: 'dsh_subagent', provider: 'inherit', model: 'inherit' },
    },
  }
  const drafts = {
    'roles.design.totalTimeoutSec': '',
    'roles.review.totalTimeoutSec': '',
    'workflow.defaultDesignRounds': '0',
  }
  assert.equal(isInvalidNumericDraft(drafts, 'roles.design.totalTimeoutSec', config), true)
  // Hidden pureagy timeout draft: neither flagged nor blocking.
  assert.equal(isInvalidNumericDraft(drafts, 'roles.review.totalTimeoutSec', config), false)
  // In-range workflow rounds are valid; out-of-range is not.
  assert.equal(isInvalidNumericDraft(drafts, 'workflow.defaultDesignRounds', config), true)
  assert.equal(isInvalidNumericDraft({ 'workflow.defaultDesignRounds': '3' }, 'workflow.defaultDesignRounds', config), false)
  // A key with no draft, or no numeric rule at all, is never invalid.
  assert.equal(isInvalidNumericDraft({}, 'roles.design.totalTimeoutSec', config), false)
  assert.equal(isInvalidNumericDraft({ 'budgets.design.maxToolCalls': 'x' }, 'budgets.design.maxToolCalls', config), false)
  // The shard cap shares the 1..20 rule with the workflow rounds.
  assert.deepEqual(numericRuleFor('workflow.maxActiveShards'), { min: 1, max: 20 })
  assert.equal(isInvalidNumericDraft({ 'workflow.maxActiveShards': '0' }, 'workflow.maxActiveShards', config), true)
  assert.equal(isInvalidNumericDraft({ 'workflow.maxActiveShards': '21' }, 'workflow.maxActiveShards', config), true)
  assert.equal(isInvalidNumericDraft({ 'workflow.maxActiveShards': '8' }, 'workflow.maxActiveShards', config), false)
  assert.deepEqual(listInvalidNumericDrafts(drafts, config), [
    'roles.design.totalTimeoutSec',
    'workflow.defaultDesignRounds',
  ])
})

test('audit panel renders delegation records and the missing independent review warning', () => {
  const bundle = readFileSync(join(ROOT, 'client', 'bundle.js'), 'utf8')
  const auditPanel = readFileSync(join(ROOT, 'client', 'ContextAuditPanel.tsx'), 'utf8')
  const warning = '存在开发/设计委派但尚无已完成的独立审查记录（应使用 delegate_review(stage:"dev" / "design")）。'
  for (const [name, text] of [['ContextAuditPanel.tsx', auditPanel], ['bundle.js', bundle]]) {
    assert.ok(text.includes(warning), `${name} must carry the missing-review warning text`)
    assert.ok(text.includes('hasDevWithoutReview'), `${name} must read audit.hasDevWithoutReview`)
    assert.ok(text.includes('delegations'), `${name} must render audit.delegations`)
    assert.ok(text.includes('delegationsTruncated'), `${name} must honour audit.delegationsTruncated`)
    assert.ok(text.includes('暂无委派记录'), `${name} must render the empty-delegation placeholder`)
    assert.ok(text.includes('委派明细已截断以控制审计体积'), `${name} must render the truncation note`)
  }
  // The warning reuses the existing warn alert chrome and is announced.
  assert.match(auditPanel, /className="dsh-pure-alert dsh-pure-alert--warn" role="status"/u)
  assert.match(auditPanel, /audit\.hasDevWithoutReview === true/u)
  assert.match(auditPanel, /audit\.delegationsTruncated === true/u)
  // A trimmed-to-empty `delegations` list must not show the empty placeholder:
  // it only renders when nothing was truncated, otherwise just the truncation note.
  assert.match(auditPanel, /delegations\.length === 0 && audit\.delegationsTruncated !== true && \(/u)
  assert.ok(
    !/delegations\.length === 0 \?/u.test(auditPanel),
    'the empty placeholder must not be an unconditional ternary on an empty list',
  )
  assert.ok(
    auditPanel.indexOf('暂无委派记录') > auditPanel.indexOf('delegations.length === 0 && audit.delegationsTruncated !== true'),
    'the empty placeholder must sit under the non-truncated guard',
  )
  // Rows show the shared role label, the runner, `model || '—'` (null and empty
  // string both fall back) and the status.
  assert.match(auditPanel, /<td>\{roleLabel\(String\(item\?\.role \?\? ''\)\)\}<\/td>/u)
  assert.match(auditPanel, /<td>\{item\?\.runner \?\? '—'\}<\/td>/u)
  assert.match(auditPanel, /<td>\{item\?\.model \|\| '—'\}<\/td>/u)
  assert.match(auditPanel, /<td>\{item\?\.status \?\? '—'\}<\/td>/u)
  assert.match(auditPanel, /const delegations: any\[\] = Array\.isArray\(audit\.delegations\) \? audit\.delegations : \[\]/u)
  assert.match(bundle, /暂无委派记录/u)
})

test('persona, base rules and puredev skill require an independent review before delivery', () => {
  const yaml = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.match(yaml, /`delegate_review` with stage: "dev" is REQUIRED before reporting completion/u)
  assert.match(yaml, /design work is reviewed with stage: "design"/u)
  assert.match(yaml, /pasted by the user or an external source are reference only and never replace `delegate_review`/u)
  assert.match(yaml, /`nextRequiredStep`/u)
  assert.match(yaml, /`PUREAGY_WAIT_ERROR`, retry the same `runId` instead of starting a new run/u)
  // The new bullets must keep the persona `prefix: |-` block indentation intact
  // and must not close the block early (`complete: true` stays after them).
  const lines = yaml.split('\n')
  const prefixStart = lines.findIndex(line => line.trimEnd() === '              prefix: |-')
  assert.ok(prefixStart >= 0, 'persona prefix block scalar must exist')
  const prefixEnd = lines.findIndex((line, index) => index > prefixStart && line.trim() === 'complete: true')
  assert.ok(prefixEnd > prefixStart, 'persona prefix block must stay closed by complete: true')
  for (const line of lines.slice(prefixStart + 1, prefixEnd)) {
    if (line.trim() === '') continue
    assert.match(line, /^ {16}/u, `persona prefix line must stay inside the 16-space block: ${line}`)
  }
  const triageBullet = lines.find(line => line.startsWith('                - Follow puredev triage'))
  assert.ok(triageBullet && triageBullet.includes('`delegate_review`'), 'the triage bullet must sit at top-level indent')

  // The tool-agnostic floor rule lives in rules/base.md and reaches AGENTS.md
  // through `npm run compose-rules`.
  const base = readFileSync(join(ROOT, 'rules', 'base.md'), 'utf8')
  const composed = readFileSync(join(ROOT, 'rules', 'AGENTS.md'), 'utf8')
  const floorRule = '改动前按需求难易与风险走正常分派/分流流程（跨模块、共享契约或高风险走加强档）；跨模块、共享契约或高风险改动在交付前必须有独立审查，外部或用户转贴的复核、审计只作参考、不能替代独立审查。'
  assert.ok(base.includes(floorRule), 'rules/base.md must carry the review floor rule')
  assert.ok(base.includes('「自查（非独立）」'), 'rules/base.md must keep the self-check marking rule')
  assert.ok(composed.includes(floorRule), 'rules/AGENTS.md must be regenerated with `npm run compose-rules`')
  assert.equal(composed, composeRulesText(), 'rules/AGENTS.md must match the composed rules')
  for (const toolName of ['delegate_review', 'delegate_dev', 'delegate_design']) {
    assert.ok(!base.includes(toolName), `rules/base.md must stay tool-agnostic (found ${toolName})`)
  }

  const skill = readFileSync(join(ROOT, 'skills', 'puredev', 'SKILL.md'), 'utf8')
  assert.ok(
    skill.includes('外部或用户转贴的复核、审计只作参考，不能替代独立审查（`delegate_review`）。'),
    'skills/puredev/SKILL.md must state that pasted reviews never replace delegate_review',
  )
})

test('persona, rules, puredev references and allowlists enforce research-before-design and web tool containment', () => {
  const yaml = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.match(yaml, /Research-before-design & proactive web lookup/u)
  assert.match(yaml, /proactively dispatch `delegate_research` first \(do not wait for 3 failed fix attempts\)/u)

  // Main session policy allowlist must keep web tools off the main agent.
  const allowStart = yaml.indexOf('              allow:\n')
  assert.ok(allowStart >= 0, 'tool-policy allowlist must exist in cordis.patch.yml')
  const allowBlock = yaml.slice(allowStart, yaml.indexOf('\n\n', allowStart))
  assert.doesNotMatch(allowBlock, /^\s*-\s*web_(?:search|fetch)\s*$/mu, 'main session allowlist must not expose web tools')

  // Only the dedicated research role may hold web_search / web_fetch.
  for (const [role, tools] of Object.entries(ROLE_TOOL_ALLOWLISTS)) {
    const hasWeb = tools.includes('web_search') || tools.includes('web_fetch')
    if (role === 'research') {
      assert.ok(tools.includes('web_search') && tools.includes('web_fetch'), 'research role must retain web_search and web_fetch')
      assert.ok(!tools.includes('write') && !tools.includes('edit') && !tools.includes('bash'), 'research role must stay read-only')
    } else {
      assert.equal(hasWeb, false, `role ${role} must not expose web tools`)
    }
  }

  // Base rules stay tool-agnostic and propagate into rules/AGENTS.md.
  const base = readFileSync(join(ROOT, 'rules', 'base.md'), 'utf8')
  const composed = readFileSync(join(ROOT, 'rules', 'AGENTS.md'), 'utf8')
  assert.ok(base.includes('主动先委派只读联网调研查一手依据，不必等到连续修复 3 次失败才触发'))
  assert.ok(composed.includes('主动先委派只读联网调研查一手依据，不必等到连续修复 3 次失败才触发'))
  assert.ok(!base.includes('delegate_research'), 'rules/base.md must stay tool-agnostic')

  const designRef = readFileSync(join(ROOT, 'skills', 'puredev', 'references', 'design.md'), 'utf8')
  assert.ok(designRef.includes('## 设计前外部调研（先查再设计）'))
  assert.ok(designRef.includes('delegate_research'))

  const debugRef = readFileSync(join(ROOT, 'skills', 'puredev', 'references', 'debug.md'), 'utf8')
  assert.ok(debugRef.includes('不必等到累计修复 3 次失败才触发'))
  assert.ok(debugRef.includes('delegate_research'))
})

test('client service lookups and role labels are single-sourced helpers', () => {
  const index = readFileSync(join(ROOT, 'client', 'index.tsx'), 'utf8')
  const ctxHelper = readFileSync(join(ROOT, 'client', 'ctx-helper.ts'), 'utf8')
  const roleMetaSource = readFileSync(join(ROOT, 'client', 'role-meta.ts'), 'utf8')
  const bundle = readFileSync(join(ROOT, 'client', 'bundle.js'), 'utf8')

  // One context-shape probe, three call sites.
  assert.match(ctxHelper, /export function getClientService\(ctx: any, name: string\): any/u)
  assert.match(ctxHelper, /typeof ctx\?\.get === 'function' \? ctx\.get\(name\) : ctx\?\.\[name\]/u)
  assert.match(index, /import \{ getClientService \} from '\.\/ctx-helper\.ts'/u)
  assert.equal(
    index.split('typeof ctx?.get').length - 1,
    0,
    'client/index.tsx must not re-inline the context-shape probe',
  )
  for (const service of ['connection', 'remote', 'slots']) {
    assert.ok(index.includes(`getClientService(ctx, '${service}')`), `index.tsx must resolve ${service} via getClientService`)
  }
  assert.match(bundle, /getClientService/u)

  // 7 roles, one table.
  for (const key of ['design', 'designReview', 'dev', 'review', 'standaloneReview', 'scout', 'research']) {
    assert.ok(roleMetaSource.includes(`key: '${key}'`), `role-meta.ts must declare ${key}`)
  }
  assert.ok(
    !readFileSync(join(ROOT, 'client', 'ContextAuditPanel.tsx'), 'utf8').includes('function roleLabel'),
    'roleLabel must live only in role-meta.ts',
  )
})

test('puredev full.md documents spec-out-of-form freeze gate and evidence/doc calibration rules', () => {
  const full = readFileSync(join(ROOT, 'skills', 'puredev', 'references', 'full.md'), 'utf8')
  for (const phrase of [
    '规格外形态冻结闸',
    'out-of-spec',
    '退回规格简单实现',
    '同一函数连续 2 轮',
    '改前失败用例名/报错摘要 → 改后通过',
    '仅事后补测',
    'git diff --stat',
    '最后一次文档编辑之后新增的行为/规则变化',
  ]) {
    assert.ok(full.includes(phrase), `full.md must include "${phrase}"`)
  }
})

test('review prompting tells the reviewer to mark specScope so out-of-spec findings are machine-visible', () => {
  const reviewPrompt = readFileSync(join(ROOT, 'skills', 'pureagy', 'assets', 'review-prompt.md'), 'utf8')
  const roleReview = readFileSync(join(ROOT, 'skills', 'puredev', 'references', 'review-bar.md'), 'utf8')
  for (const phrase of ['specScope', 'out-of-spec', 'in-spec']) {
    assert.ok(reviewPrompt.includes(phrase), `review-prompt.md must mention ${phrase}`)
    assert.ok(roleReview.includes(phrase), `review-bar.md must mention ${phrase}`)
  }
  assert.ok(roleReview.includes('不要求扩写实现分支'), 'review-bar.md must keep the no-widening rule')
})

test('client model helpers are unit-tested directly', async () => {
  const helpers = await import('../client/dsh-model-helpers.ts')
  assert.deepEqual(helpers.decodeDshRoute(helpers.encodeDshRoute('prov', 'm"odel')), { provider: 'prov', model: 'm"odel' })
  assert.equal(helpers.decodeDshRoute('inherit')?.provider, 'inherit')
  assert.equal(helpers.decodeDshRoute('not-json'), null)
  const { authorizedKeys, groups } = helpers.buildDshModelGroups(
    [{ provider: 'p', model: 'm1', reasoningEfforts: [{ id: 'high' }, { id: 'off' }] }],
    [{ provider: '', model: 'no-prov' }, { provider: 'p', model: 'm1' }],
  )
  assert.equal(authorizedKeys.size, 2)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].models.length, 1)

  // P1-5: equivalent numeric drafts ("1200"/"01200") are cleaned up without
  // leaving phantom unsaved changes, while invalid or differing drafts stay.
  const numericCfg = {
    roles: { design: { runner: 'pureagy', model: 'gemini-pro-high', totalTimeoutSec: 1200 } },
    workflow: { defaultDesignRounds: 2, defaultReviewRounds: 2, maxActiveShards: 6 },
  }
  assert.deepEqual(helpers.filterEquivalentDrafts({ 'roles.design.totalTimeoutSec': '01200' }, numericCfg), {})
  assert.deepEqual(helpers.filterEquivalentDrafts({ 'workflow.defaultDesignRounds': '2' }, numericCfg), {})
  assert.deepEqual(helpers.filterEquivalentDrafts({ 'workflow.maxActiveShards': '6' }, numericCfg), {})
  assert.deepEqual(
    helpers.filterEquivalentDrafts({ 'workflow.maxActiveShards': '8' }, numericCfg),
    { 'workflow.maxActiveShards': '8' },
  )
  assert.deepEqual(
    helpers.filterEquivalentDrafts({
      'roles.design.totalTimeoutSec': '',
      'workflow.defaultDesignRounds': '3',
    }, numericCfg),
    { 'roles.design.totalTimeoutSec': '', 'workflow.defaultDesignRounds': '3' },
  )
  assert.deepEqual(helpers.filterEquivalentDrafts({ 'roles.design.totalTimeoutSec': '1200' }, numericCfg), {})

  // Runner memory and effort fallbacks.
  const memory = helpers.collectRunnerMemory({
    roles: {
      design: { runner: 'pureagy', model: 'gemini-pro-high', totalTimeoutSec: 1800 },
      review: { runner: 'dsh_subagent', provider: 'p', model: 'm', reasoningEffort: '' },
    },
  })
  assert.deepEqual(memory.pureagy, { design: { model: 'gemini-pro-high', totalTimeoutSec: 1800 } })
  assert.deepEqual(memory.dsh, { review: { provider: 'p', model: 'm', reasoningEffort: 'high' } })
  assert.equal(helpers.resolveDshEffort(''), 'high')
  assert.equal(helpers.resolveDshEffort(null), 'high')
  assert.equal(helpers.resolveDshEffort('medium'), 'medium')
  assert.equal(helpers.effortForRouteOptions(['inherit', 'low', 'medium'], ''), 'inherit')
  assert.equal(helpers.effortForRouteOptions(['inherit', 'low', 'high'], 'medium'), 'high')
  assert.equal(helpers.effortForRouteOptions(['inherit', 'low', 'high'], 'low'), 'low')

  // Source contracts: loadConfig resets both runner refs and numeric draft edits clear stale banners.
  const settings = readFileSync(join(ROOT, 'client', 'RoleModelSettings.tsx'), 'utf8')
  const loadSlice = settings.slice(settings.indexOf('const loadConfig ='), settings.indexOf('const loadModels ='))
  assert.match(loadSlice, /lastPureagyRef\.current = memory\.pureagy/u)
  assert.match(loadSlice, /lastDshRef\.current = memory\.dsh/u)
  const draftFnSlice = settings.slice(settings.indexOf('const updateNumericDraft ='), settings.indexOf('const handleSave ='))
  assert.match(draftFnSlice, /setError\(null\)/u)
})

test('workflow.maxActiveShards is rendered and bound on the settings page', () => {
  const settings = readFileSync(join(ROOT, 'client', 'RoleModelSettings.tsx'), 'utf8')
  assert.match(settings, /aria-invalid=\{numericInvalid\('workflow\.maxActiveShards'\)\}/u)
  assert.match(settings, /numericDrafts\['workflow\.maxActiveShards'\] \?\? String\(workflow\.maxActiveShards \?\? 6\)/u)
  assert.match(settings, /updateNumericDraft\('workflow\.maxActiveShards', e\.target\.value, value => updateWorkflowField\('maxActiveShards', value\)\)/u)
  const bundle = readFileSync(join(ROOT, 'client', 'bundle.js'), 'utf8')
  assert.ok(bundle.includes('workflow.maxActiveShards'), 'the built bundle must carry the new numeric field')
  assert.ok(bundle.includes('单会话并发分片上限'), 'the built bundle must render the shard-cap label')
})

test('RoleCard gates unauthorized-model warning on modelsReady', () => {
  const roleCard = readFileSync(join(ROOT, 'client', 'RoleCard.tsx'), 'utf8')
  assert.match(roleCard, /!isDshInherit && modelsReady && !dshCurrentRouteAuthorized/u)
})

test('RoleCard lists the whole PureAGY catalog in a select and falls back to free text when empty', () => {
  const roleCard = readFileSync(join(ROOT, 'client', 'RoleCard.tsx'), 'utf8')
  const bundle = readFileSync(join(ROOT, 'client', 'bundle.js'), 'utf8')
  // A datalist filters options by the current value in Chromium, hiding the catalog.
  assert.equal(roleCard.includes('<datalist'), false, 'the agy model field must not use a value-filtered datalist')
  assert.equal(bundle.includes('<datalist'), false, 'the built bundle must not ship a datalist for the agy model field')
  assert.match(roleCard, /<option value="">留空使用 agy 默认模型<\/option>/u)
  // A configured value outside the catalog keeps its own option instead of
  // silently rendering the first entry (the pre-select datalist-era bug).
  assert.match(roleCard, /rc\.model && !agyModels\.includes\(rc\.model\)[\s\S]*?不在当前模型目录/u)
  assert.match(roleCard, /agyModels\.length > 0 \? \([\s\S]*?<select[\s\S]*?\) : \([\s\S]*?<input/u)
  assert.ok(bundle.includes('不在当前模型目录'), 'the built bundle must carry the out-of-catalog option')
  assert.ok(bundle.includes('未读取到 agy 模型目录'), 'the built bundle must explain the empty-catalog fallback')
})

test('handleSave updates baseline to saved config even when editedDuringSave is true', () => {
  const settings = readFileSync(join(ROOT, 'client', 'RoleModelSettings.tsx'), 'utf8')
  const saveSlice = settings.slice(settings.indexOf('const handleSave ='), settings.indexOf('const dshAuthorized ='))
  const ifIdx = saveSlice.indexOf('if (!editedDuringSave)')
  const baselineIdx = saveSlice.indexOf('setBaseline(snapshotConfig(savedBaseline))')
  assert.ok(ifIdx >= 0, 'handleSave must branch on editedDuringSave')
  assert.ok(baselineIdx !== -1 && baselineIdx < ifIdx, 'savedBaseline must be set before branching on editedDuringSave')
  assert.equal(saveSlice.slice(ifIdx).includes('setBaseline('), false, 'branch bodies must not overwrite baseline inconsistently')
})

test('catalog_fallback is a preview: its routes are never authorized and banners do not double up', async () => {
  const helpers = await import('../client/dsh-model-helpers.ts')
  // What the settings page passes when the Host reports `catalog_fallback`: the
  // preview entries are not an allowlist, so every option stays unauthorized.
  const preview = helpers.buildDshModelGroups(
    [{ provider: 'p', model: 'm1', modelName: 'Model 1' }],
    [],
  )
  assert.equal(preview.authorizedKeys.size, 0)
  assert.equal(preview.groups[0].models[0].authorized, false)

  const settings = readFileSync(join(ROOT, 'client', 'RoleModelSettings.tsx'), 'utf8')
  assert.match(settings, /dshAuthorizedSource === 'catalog_fallback' \? \[\] : dshAuthorized/u)
  assert.match(settings, /buildDshModelGroups\(dshCatalog, dshAuthorizedSelectable\)/u)
  assert.match(settings, /dshAuthorizedCount=\{dshAuthorizedSelectable\.length\}/u)

  const banners = readFileSync(join(ROOT, 'client', 'SettingsStatusBanners.tsx'), 'utf8')
  assert.match(banners, /dshAuthorizedSource !== 'catalog_fallback' && dshAuthorizedCount === 0/u, 'the no-allowlist banner must not double up with the catalog_fallback banner')
})
