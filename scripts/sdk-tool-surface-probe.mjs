/**
 * Test-only DSH Loader plugin used by `scripts/sdk-smoke.mjs`.
 *
 * It observes `agent/created` inside the isolated SDK profile and writes:
 *   - the exact model-facing tool surface of the main agent,
 *   - the composed preset id,
 *   - the result of creating a descriptor-bearing managed subagent with no
 *     role record, which must fail closed during serial `agent/created`.
 *
 * No model call is made; this exercises live preset composition, tool
 * registration, agent/created policy, and the descriptor truth table.
 */
import { writeFileSync } from 'node:fs'

export const name = 'easydev-sdk-tool-surface-probe'
export const inject = ['tools', 'agents']

export function apply(ctx, config = {}) {
  const outFile = config?.outFile
  const presetId = config?.presetId ?? 'easydev'
  if (typeof outFile !== 'string' || outFile.length === 0) return

  let started = false
  const writeReport = payload => {
    try { writeFileSync(outFile, JSON.stringify(payload, null, 2)) } catch {}
  }

  const runOrphanChildProbe = async mainAgent => {
    const agents = ctx.get('agents')
    const presets = ctx.get('agentPresets')
    try {
      await agents.create({
        sessionId: 'phase0-orphan-child',
        meta: {
          ...(mainAgent.session?.header?.cwd ? { cwd: mainAgent.session.header.cwd } : {}),
          origin: 'subagent',
          parentSession: mainAgent.session?.id ?? mainAgent.id,
          delegationDepth: 1,
        },
        ...(mainAgent.options ? { agentOptions: mainAgent.options } : {}),
        setup: async (agentCtx, child) => {
          await presets.mount(agentCtx, presetId)
          child.session.append('subagent/descriptor', {
            version: 3,
            mode: 'continuable',
            provider: 'spawn',
            label: 'phase0 orphan probe',
          })
        },
      })
      return { rejected: false, message: null }
    } catch (error) {
      return { rejected: true, message: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * DSH rc.5 fork boundary:
   *  - a seeded managed subagent keeps header.origin === "subagent"; even with
   *    inheritedEventCount > 0 it must stay managed (missing role record ->
   *    fail closed), never become a user fork root;
   *  - an ordinary user fork (isSeeded, no origin, inheritedEventCount > 0)
   *    is an independent root and must be allowed.
   */
  const runForkBoundaryProbe = async mainAgent => {
    const agents = ctx.get('agents')
    const presets = ctx.get('agentPresets')
    const cwd = mainAgent.session?.header?.cwd
    const mainId = mainAgent.session?.id ?? mainAgent.id
    const cwdMeta = cwd ? { cwd } : {}
    let sourceHandle = null
    try {
      sourceHandle = await agents.create({
        sessionId: 'phase0-fork-source',
        meta: cwdMeta,
        setup: async (_agentCtx, child) => {
          child.session.append('subagent/descriptor', {
            version: 3,
            mode: 'continuable',
            provider: 'spawn',
            label: 'phase0 fork boundary probe',
          })
        },
      })
      const sourceData = sourceHandle.agent.session.readonlyView()
      const forkAt = 0

      let seededManaged
      try {
        const childData = await sourceData.fork('phase0-seeded-managed', {
          at: forkAt,
          meta: {
            ...cwdMeta,
            origin: 'subagent',
            parentSession: mainId,
            delegationDepth: 1,
          },
        })
        const handle = await agents.createFromData(childData, {
          mode: 'create',
          setup: async agentCtx => { await presets.mount(agentCtx, presetId) },
        })
        await handle.dispose()
        seededManaged = { rejected: false, message: null }
      } catch (error) {
        seededManaged = { rejected: true, message: error instanceof Error ? error.message : String(error) }
      }

      let userFork
      try {
        const childData = await sourceData.fork('phase0-user-fork', {
          at: forkAt,
          meta: cwdMeta,
        })
        const handle = await agents.createFromData(childData, {
          mode: 'create',
          setup: async agentCtx => { await presets.mount(agentCtx, presetId) },
        })
        userFork = {
          allowed: true,
          inheritedEventCount: handle.agent.session?.inheritedEventCount ?? null,
          origin: handle.agent.session?.header?.origin ?? null,
        }
        await handle.dispose()
      } catch (error) {
        userFork = { allowed: false, message: error instanceof Error ? error.message : String(error) }
      }

      return {
        ok: seededManaged.rejected === true
          && /no role record found|fail-closed/u.test(String(seededManaged.message))
          && userFork.allowed === true
          && typeof userFork.inheritedEventCount === 'number'
          && userFork.inheritedEventCount > 0,
        forkAt,
        seededManaged,
        userFork,
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    } finally {
      if (sourceHandle) await sourceHandle.dispose().catch(() => {})
    }
  }

  const runCommandProbe = async agent => {
    const commands = ctx.get('commands')
    if (!commands || typeof commands.execute !== 'function') {
      return { ok: false, error: 'commands service unavailable' }
    }
    const names = typeof commands.list === 'function'
      ? commands.list(agent).map(item => item.name).filter(name => name.startsWith('easydev-')).sort()
      : []
    const runs = [
      ['easydev-config', '/easydev-config {"schemaVersion":1,"op":"get"}'],
      ['easydev-models', '/easydev-models {"schemaVersion":1,"op":"list"}'],
      ['easydev-audit', '/easydev-audit {"schemaVersion":1,"op":"audit"}'],
    ]
    const commandsOut = {}
    for (const [name, line] of runs) {
      const execution = await commands.execute(agent, line, [], new AbortController().signal)
      const text = execution?.result?.text ?? ''
      let parsed = null
      try { parsed = JSON.parse(text) } catch { parsed = null }
      commandsOut[name] = {
        kind: execution?.result?.kind ?? null,
        bytes: Buffer.byteLength(text, 'utf8'),
        schemaVersion: parsed?.schemaVersion ?? null,
        ok: parsed?.ok ?? null,
        error: parsed?.error ?? null,
        dataBytes: parsed?.data === undefined ? null : Buffer.byteLength(JSON.stringify(parsed.data), 'utf8'),
      }
    }
    // Probe config persistence through DSH's ConfigEditor as well.
    let configSave = null
    const configExecution = await commands.execute(agent, '/easydev-config {"schemaVersion":1,"op":"get"}', [], new AbortController().signal)
    let currentConfig = null
    try { currentConfig = JSON.parse(configExecution?.result?.text ?? '').data } catch {}
    let configProbe = null
    if (currentConfig) {
      const review = currentConfig.roles?.review
      configProbe = {
        provider: review?.provider ?? null,
        reviewEffort: review?.reasoningEffort ?? null,
        reviewTotalTimeoutSec: review?.totalTimeoutSec ?? null,
      }
      const saveExec = await commands.execute(agent, '/easydev-config ' + JSON.stringify({ schemaVersion: 1, op: 'save', config: currentConfig }), [], new AbortController().signal)
      let parsedSave = null
      try { parsedSave = JSON.parse(saveExec?.result?.text ?? '') } catch {}
      configSave = { kind: saveExec?.result?.kind ?? null, ok: parsedSave?.ok ?? null, persisted: parsedSave?.data?.persisted ?? null, error: parsedSave?.error ?? null }
    }

    const events = agent.session?.snapshotEvents?.() ?? []
    const runEvents = events.filter(event => event.type === 'command/run').slice(-(runs.length + 2))
    const doneEvents = events.filter(event => event.type === 'command/done').slice(-(runs.length + 2))
    return {
      ok: true,
      names,
      commands: commandsOut,
      configSave,
      configProbe,
      recordInputFalse: runEvents.length === runs.length + 2 && runEvents.every(event => !Object.hasOwn(event.data ?? {}, 'args')),
      doneTextPersisted: doneEvents.length === runs.length + 2 && doneEvents.every(event => typeof event.data?.text === 'string'),
      maxDoneBytes: Math.max(0, ...doneEvents.map(event => Buffer.byteLength(event.data?.text ?? '', 'utf8'))),
    }
  }

  const runSkillProbe = async agent => {
    const skills = ctx.get('skills')
    if (!skills || typeof skills.list !== 'function' || typeof skills.get !== 'function') {
      return { ok: false, error: 'skills service unavailable' }
    }
    const lookupOptions = {
      scope: agent,
      ...(agent.session?.header?.cwd ? { cwd: agent.session.header.cwd } : {}),
    }
    const snapshot = typeof skills.snapshot === 'function'
      ? await skills.snapshot(lookupOptions)
      : { skills: await skills.list(lookupOptions), complete: true }
    const entries = Array.isArray(snapshot?.skills) ? snapshot.skills : []
    const names = entries.map(item => item.name).sort()
    const loaded = {}
    for (const skillName of ['easydev', 'easyresearch']) {
      try {
        const def = await skills.get(skillName, lookupOptions)
        loaded[skillName] = def
          ? {
              found: true,
              provider: def.provider ?? null,
              source: def.source ?? null,
              resourceBasePath: def.resourceBase?.path ?? null,
              contentLength: typeof def.content === 'string' ? def.content.length : 0,
            }
          : { found: false }
      } catch (error) {
        loaded[skillName] = { found: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
    return {
      ok: true,
      complete: snapshot?.complete ?? null,
      names,
      loaded,
    }
  }

  ctx.on('agent/created', ({ agent }) => {
    if (started || !agent || typeof agent !== 'object') return
    started = true
    // Run after the serial creation listeners (including easydev policy and
    // role-delegation restrictions) have settled.
    setTimeout(async () => {
      try {
        const tools = ctx.get('tools')?.getAll(agent)?.map(tool => tool.name)?.sort() ?? []
        const presets = ctx.get('agentPresets')
        const composedPreset = presets && typeof presets.composedPreset === 'function'
          ? presets.composedPreset(agent.ctx)
          : null
        const orphanProbe = await runOrphanChildProbe(agent)
        const forkProbe = await runForkBoundaryProbe(agent)
        const commandProbe = await runCommandProbe(agent)
        const skillProbe = await runSkillProbe(agent)
        writeReport({
          ok: true,
          presetId,
          sessionId: agent.session?.id ?? agent.id ?? null,
          composedPreset,
          tools,
          header: agent.session?.header ?? null,
          orphanProbe,
          forkProbe,
          commandProbe,
          skillProbe,
        })
      } catch (error) {
        writeReport({ ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    }, 25)
  })
}
