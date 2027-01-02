import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { loadPlaywright, startHarness } from './harness.mjs'

const { chromium } = await loadPlaywright()
let sharedBrowser

before(async () => {
  sharedBrowser = await chromium.launch({ channel: 'chrome', headless: true })
})

after(async () => {
  await sharedBrowser?.close()
})

async function withPage(harness, options, fn) {
  const context = await sharedBrowser.newContext({ viewport: options?.viewport ?? { width: 1280, height: 800 } })
  const page = await context.newPage()
  const errors = []
  const failedResponses = []
  page.on('pageerror', err => errors.push(`pageerror: ${err.message}`))
  page.on('console', msg => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`)
  })
  page.on('response', res => {
    if (res.status() >= 400) failedResponses.push(`http ${res.status()}: ${res.url()}`)
  })
  try {
    await fn(page)
    const details = [...errors, ...failedResponses]
    assert.deepEqual(details, [], `unexpected browser errors:\n${details.join('\n')}`)
  } finally {
    await context.close()
  }
}

// The agy session panel carries `.easydev-audit-toolbar` and must keep the base
// 32px button height and wrapping hint text.
async function assertSharedToolbarUntouched(page, label) {
  const bar = await page.evaluate(() => {
    const el = document.querySelector('.easydev-audit-toolbar')
    const btn = el?.querySelector('.easydev-btn')
    const hint = el?.querySelector('.easydev-section-hint')
    if (!el || !btn || !hint) return null
    return {
      btnHeight: btn.getBoundingClientRect().height,
      hintWhiteSpace: getComputedStyle(hint).whiteSpace,
    }
  })
  assert.ok(bar, `${label} should render .easydev-audit-toolbar`)
  assert.equal(bar.btnHeight, 32, `${label} button must keep the base 32px height`)
  assert.notEqual(bar.hintWhiteSpace, 'nowrap', `${label} hint must still wrap instead of ellipsizing`)
}

test('settings page: load, edit, save via real Settings RPC, and persist across reload', async () => {
  const harness = await startHarness()
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=settings`)
      const designRounds = page.getByLabel('默认设计审查轮次')
      await designRounds.waitFor()
      assert.equal(await designRounds.inputValue(), '2')

      await designRounds.fill('4')
      const saveBtn = page.getByRole('button', { name: '保存更改' })
      await saveBtn.click()
      await page.getByText('配置已保存，已应用到当前 Host').first().waitFor()
      assert.equal(harness.getConfig().workflow.defaultDesignRounds, 4)

      await page.reload()
      await designRounds.waitFor()
      assert.equal(await designRounds.inputValue(), '4')
    })
  } finally {
    await harness.close()
  }
})

test('settings page: per-model compaction thresholds recommend from the window, persist overrides and sync the preset', async () => {
  const harness = await startHarness()
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=settings`)
      const core = page.locator('[data-compaction-scope="core"]')
      await core.waitFor()
      const flash200k = core.getByLabel('上下文压缩阈值 deepseek-account/deepseek-flash')
      const flash1m = core.getByLabel('上下文压缩阈值 magpie/opendesign/deepseek-v4.1-flash-1214')
      const kimi105m = core.getByLabel('上下文压缩阈值 magpie/opendesign/kimi-k3.2-flash')
      await flash200k.waitFor()

      // Recommended values are the default effective thresholds, derived from
      // each model's context window (200K → 68%, 1M → 40%, 1.05M → 38%).
      assert.equal(await flash200k.inputValue(), '68')
      assert.equal(await flash1m.inputValue(), '40')
      assert.equal(await kimi105m.inputValue(), '38')
      const coreText = await core.innerText()
      assert.ok(coreText.includes('推荐 68%'), '200K model keeps the 68% fallback recommendation')
      assert.ok(coreText.includes('推荐 40%'), '1M model recommends 40%')
      assert.ok(coreText.includes('推荐 38%'), '1.05M model recommends 38%')
      assert.ok(coreText.includes('≈ 136K tokens'), '200K trigger point')
      assert.ok(coreText.includes('≈ 400K tokens'), '1M trigger point')
      assert.ok(coreText.includes('≈ 399K tokens'), '1.05M trigger point')
      for (const window of ['窗口 200K', '窗口 1M', '窗口 1.05M']) {
        assert.ok(coreText.includes(window), `row must show ${window}`)
      }
      assert.ok(coreText.includes('DeepSeek V4.1 Flash 1214 · magpie/opendesign/deepseek-v4.1-flash-1214'))

      // The former duplicate aux compaction block (with its shared-model fold)
      // is gone: only the single 核心场景自动压缩阈值 table renders.
      assert.equal(await page.locator('[data-compaction-scope="aux"]').count(), 0, 'the duplicate aux compaction block must not render')
      assert.equal(await page.locator('details.easydev-compaction-shared').count(), 0, 'the shared-model fold block must not render')
      assert.equal(await page.locator('.easydev-compaction').count(), 1, 'exactly one compaction table renders')

      // Vertical order: 核心场景 cards → 辅助角色 cards → 核心场景自动压缩阈值 table.
      const layout = await page.evaluate(() => {
        const top = selector => {
          const el = document.querySelector(selector)
          return el ? Math.round(el.getBoundingClientRect().top + window.scrollY) : null
        }
        const titleTop = text => {
          const el = [...document.querySelectorAll('.easydev-section-title')].find(node => node.textContent === text)
          return el ? Math.round(el.getBoundingClientRect().top + window.scrollY) : null
        }
        return {
          design: top('[data-scenario="design"]'),
          auxTitle: titleTop('辅助角色'),
          auxCard: top('.easydev-card[data-role="scout"]'),
          coreTitle: titleTop('核心场景自动压缩阈值'),
          coreTable: top('[data-compaction-scope="core"]'),
        }
      })
      for (const [key, value] of Object.entries(layout)) {
        assert.ok(typeof value === 'number', `layout probe must find ${key}`)
      }
      assert.ok(layout.design < layout.auxTitle, '辅助角色 must come after the 核心场景 cards')
      assert.ok(layout.auxTitle < layout.auxCard, 'the aux role cards sit inside the 辅助角色 module')
      assert.ok(layout.auxCard < layout.coreTitle, '核心场景自动压缩阈值 must come after the 辅助角色 cards')
      assert.ok(layout.coreTitle < layout.coreTable, 'the core table follows its heading')

      // RoleCard read-only readout at the card bottom (default roles inherit).
      const designCard = page.locator('.easydev-card[data-role="design"]')
      await designCard.waitFor()
      assert.equal(await designCard.locator('.easydev-card-compaction').innerText(), '自动压缩：跟随主会话模型')

      // Edit the 1M model to 55% and save.
      await flash1m.fill('55')
      await page.getByRole('button', { name: '保存更改' }).click()
      await page.getByText('压缩阈值已同步至预设（2 条').first().waitFor()

      // Only the explicit override persists in easydev-config…
      assert.deepEqual(
        harness.getConfig().compaction.modelPolicies.map(policy => ({ ...policy })),
        [{ provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.55 }],
      )
      // …while the preset declaration carries every effective threshold:
      // 1M override 55%, 1.05M recommendation 38%, 200K fallback omitted.
      assert.deepEqual(harness.getPresetModelPolicies(), [
        { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.55 },
        { provider: 'magpie', model: 'opendesign/kimi-k3.2-flash', thresholdRatio: 0.38 },
      ])
      // Siblings inside the compaction group survive the rewrite untouched.
      const compactionGroup = harness.getPresetDeclaration().plugins.find(entry => entry.id === 'compaction')
      assert.deepEqual(compactionGroup.config.map(entry => entry.id), ['compaction-basic', 'command-compact', 'tool-result-pruner'])
      assert.equal(compactionGroup.config[0].config.thresholdRatio, 0.68)
      assert.equal(harness.getPresetEdits().length, 1)

      // Reload: the override is still 55% while the recommendation stays 40%.
      await page.reload()
      await core.getByLabel('上下文压缩阈值 magpie/opendesign/deepseek-v4.1-flash-1214').waitFor()
      assert.equal(await flash1m.inputValue(), '55')
      const reloadedText = await core.innerText()
      assert.ok(reloadedText.includes('已自定义'), 'an overridden row is marked 已自定义')
      assert.ok(reloadedText.includes('推荐 40%'))
      assert.equal(await page.locator('.easydev-compaction').count(), 1, 'the reloaded page still renders one compaction table')

      // 「恢复推荐」 drops the override and the draft: back to 40% and empty policies.
      const row1m = core.locator('[data-compaction-row="magpie/opendesign/deepseek-v4.1-flash-1214"]')
      await row1m.getByRole('button', { name: '恢复推荐' }).click()
      assert.equal(await flash1m.inputValue(), '40')
      assert.ok(!(await core.innerText()).includes('已自定义'))
      await page.getByRole('button', { name: '保存更改' }).click()
      await page.getByText('压缩阈值已同步至预设（2 条').first().waitFor()
      assert.deepEqual(harness.getConfig().compaction.modelPolicies, [])
      assert.deepEqual(harness.getPresetModelPolicies(), [
        { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.4 },
        { provider: 'magpie', model: 'opendesign/kimi-k3.2-flash', thresholdRatio: 0.38 },
      ])
      assert.equal(harness.getPresetEdits().length, 2)

      // Invalid (10 / empty) input blocks Save and flags the field.
      await flash1m.fill('10')
      assert.equal(await flash1m.getAttribute('aria-invalid'), 'true')
      assert.equal(await page.getByRole('button', { name: '保存更改' }).isDisabled(), true)
      await flash1m.fill('')
      assert.equal(await page.getByRole('button', { name: '保存更改' }).isDisabled(), true)
      await flash1m.fill('40')
      assert.equal(await flash1m.getAttribute('aria-invalid'), 'false')

      // Narrow viewport: the compaction table stacks instead of overflowing.
      await page.setViewportSize({ width: 480, height: 900 })
      await core.waitFor()
      const narrow = await page.evaluate(() => {
        const section = document.querySelector('[data-compaction-scope="core"]')
        const sectionRect = section.getBoundingClientRect()
        const rows = [...section.querySelectorAll('.easydev-compaction-row')]
        const docs = document.scrollingElement
        return {
          documentOverflow: docs.scrollWidth - docs.clientWidth,
          sectionOverflow: Math.round(sectionRect.right - docs.clientWidth),
          escapedRows: rows.filter(row => {
            const rect = row.getBoundingClientRect()
            return rect.right > sectionRect.right + 1 || rect.left < sectionRect.left - 1
          }).length,
        }
      })
      assert.ok(narrow.documentOverflow <= 1, `page must not scroll horizontally (overflow ${narrow.documentOverflow}px)`)
      assert.ok(narrow.sectionOverflow <= 1, `core compaction table must stay in the viewport (right delta ${narrow.sectionOverflow}px)`)
      assert.equal(narrow.escapedRows, 0, 'no compaction row may escape its section at 480px width')
    })
  } finally {
    await harness.close()
  }
})

test('settings page: an out-of-catalog compaction override is read-only and removable', async () => {
  const harness = await startHarness({
    initialConfig: {
      compaction: { modelPolicies: [{ provider: 'offline', model: 'ghost', thresholdRatio: 0.5 }] },
    },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=settings`)
      const core = page.locator('[data-compaction-scope="core"]')
      await core.waitFor()
      await core.getByLabel('上下文压缩阈值 deepseek-account/deepseek-flash').waitFor()

      const row = core.locator('[data-compaction-row="offline/ghost"]')
      await row.waitFor()
      const rowText = await row.innerText()
      assert.ok(rowText.includes('50%'), 'the out-of-catalog override shows its stored value')
      assert.ok(rowText.includes('不在当前模型目录（恢复上线后按此阈值生效）'))
      assert.ok(!rowText.includes('沿用预设默认 68%'), 'an out-of-catalog override is materialized, not a 68% fallback')
      assert.equal(await row.locator('input').count(), 0, 'a read-only row carries no percentage input')
      assert.deepEqual(harness.getPresetModelPolicies(), [], 'nothing reached the preset before the first save')

      // 「移除覆盖」 drops the stored policy; the row disappears and Save re-syncs.
      await row.getByRole('button', { name: '移除覆盖' }).click()
      await core.locator('[data-compaction-row="offline/ghost"]').waitFor({ state: 'detached' })
      await page.getByRole('button', { name: '保存更改' }).click()
      await page.getByText('压缩阈值已同步至预设（2 条').first().waitFor()
      assert.deepEqual(harness.getConfig().compaction.modelPolicies, [])
      assert.deepEqual(harness.getPresetModelPolicies(), [
        { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', thresholdRatio: 0.4 },
        { provider: 'magpie', model: 'opendesign/kimi-k3.2-flash', thresholdRatio: 0.38 },
      ])
    })
  } finally {
    await harness.close()
  }
})

test('model routing: renaming a route keeps input focus and preserves picker state', async () => {
  const harness = await startHarness({
    initialConfig: {
      models: {
        'route-alpha': { entries: [{ provider: 'deepseek-account', model: 'deepseek-flash' }] },
      },
    },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=settings`)
      const routingSection = page.locator('[data-scenario="modelRouting"]')
      await routingSection.waitFor()

      // Pick a provider + model in 「添加条目」 before renaming.
      const providerSelect = routingSection.getByLabel('供应商', { exact: true })
      const modelSelect = routingSection.getByLabel('模型', { exact: true })
      await providerSelect.selectOption('magpie')
      await modelSelect.selectOption('opendesign/kimi-k3.2-flash')

      // Rename the route via Enter and verify focus stays on the name input
      // while the picker keeps the chosen provider/model (no card remount).
      const nameInput = routingSection.getByLabel('路由名')
      await nameInput.click()
      await nameInput.fill('route-beta')
      await nameInput.press('Enter')

      assert.equal(await nameInput.evaluate(el => document.activeElement === el), true, 'route name input must keep focus')
      assert.equal(await nameInput.inputValue(), 'route-beta')
      assert.equal(await providerSelect.inputValue(), 'magpie', 'provider pick must survive route rename')
      assert.equal(await modelSelect.inputValue(), 'opendesign/kimi-k3.2-flash', 'model pick must survive route rename')
    })
  } finally {
    await harness.close()
  }
})

test('model routing: saving with a staged pick folds it into rules and persists', async () => {
  const harness = await startHarness({
    initialConfig: {
      models: {
        'route-main': { entries: [{ provider: 'deepseek-account', model: 'deepseek-flash' }] },
      },
    },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=settings`)
      const routingSection = page.locator('[data-scenario="modelRouting"]')
      await routingSection.waitFor()

      await routingSection.getByLabel('供应商', { exact: true }).selectOption('magpie')
      await routingSection.getByLabel('模型', { exact: true }).selectOption('opendesign/kimi-k3.2-flash')

      // Do NOT click 「+ 添加条目」 — click 「保存更改」 directly.
      const saveBtn = page.getByRole('button', { name: '保存更改' })
      assert.equal(await saveBtn.isDisabled(), false, 'staged pick must enable Save')
      await saveBtn.click()
      await page.getByText('已把「添加条目」的选择写入路由规则').first().waitFor()

      const savedEntries = harness.getConfig().models['route-main'].entries
      assert.ok(
        savedEntries.some(e => e.provider === 'magpie' && e.model === 'opendesign/kimi-k3.2-flash'),
        'staged pick must be persisted into config.models',
      )
    })
  } finally {
    await harness.close()
  }
})

test('settings page: 0.33.0 sticky footer stays pinned in viewport while scrolling', async () => {
  const harness = await startHarness()
  try {
    await withPage(harness, { viewport: { width: 1024, height: 520 } }, async page => {
      await page.goto(`${harness.url}/?panel=settings`)
      const toolbar = page.locator('.easydev-toolbar')
      await toolbar.waitFor()

      const pos = await toolbar.evaluate(el => getComputedStyle(el).position)
      assert.equal(pos, 'sticky', 'toolbar must use position: sticky')

      const beforeBox = await toolbar.boundingBox()
      assert.ok(beforeBox && beforeBox.y + beforeBox.height <= 525, 'toolbar must sit inside viewport before scroll')

      await page.evaluate(() => window.scrollTo(0, 600))
      const afterBox = await toolbar.boundingBox()
      assert.ok(afterBox && afterBox.y >= 0 && afterBox.y + afterBox.height <= 525, 'toolbar must stay pinned in viewport after scroll')

      // Dirty chip appears inside the sticky bar when a field changes.
      await page.getByLabel('默认设计审查轮次').fill('5')
      await toolbar.getByText('有未保存的更改').waitFor()
    })
  } finally {
    await harness.close()
  }
})

test('settings page: card notes stay out of the field grid and sibling cards line up', async () => {
  const routeEntry = { provider: 'agy', model: 'gemini-2.5-pro-high' }
  const harness = await startHarness({
    initialConfig: {
      roles: {
        design: { provider: 'agy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 1200 },
        designReview: { provider: 'auto', model: 'kimi-k3.2-flash', reasoningEffort: 'high' },
        dev: { provider: 'auto', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
        review: { provider: 'agy', model: '', reasoningEffort: 'inherit', totalTimeoutSec: 1200 },
        // Not in the harness's authorized route list, so this card renders the
        // DSH authorization warning note.
        scout: { provider: 'magpie', model: 'ghost-model', reasoningEffort: 'inherit' },
      },
      models: {
        'kimi-k3.2-flash': { entries: [routeEntry] },
        'deepseek-v4.1-flash': { entries: [routeEntry] },
      },
    },
  })
  try {
    // 700px is the narrow two-column width where a note wraps to several lines.
    await withPage(harness, { viewport: { width: 700, height: 900 } }, async page => {
      await page.goto(`${harness.url}/?panel=settings`)
      // Wait for the loaded cards and the model catalog, not for 核心场景 (also
      // rendered by the loading skeleton), so config/get vs models/list order
      // cannot make the geometry snapshot run against a half-loaded page.
      await page.locator('.easydev-card[data-role="scout"]').waitFor()
      await page.getByText('正在加载模型目录…').waitFor({ state: 'hidden' })

      const { groups, notes } = await page.evaluate(() => {
        const round = n => Math.round(n * 100) / 100
        const top = el => round(el.getBoundingClientRect().top)
        const cards = [...document.querySelectorAll('.easydev-card[data-role]')]
        return {
          groups: [...document.querySelectorAll('.easydev-grid')]
            .map(grid => [...grid.querySelectorAll(':scope > .easydev-card[data-role]')]
              .map(card => ({
                role: card.dataset.role,
                bottom: round(card.getBoundingClientRect().bottom),
                fieldTops: [...card.querySelectorAll('.easydev-field')].map(top),
              })))
            .filter(group => group.length > 1),
          notes: cards
            .map(card => {
              const note = card.querySelector('.easydev-inline-note')
              if (!note) return null
              const cardRect = card.getBoundingClientRect()
              const noteRect = note.getBoundingClientRect()
              const control = card.querySelector('.easydev-field > :not(.easydev-label)')
              return {
                role: card.dataset.role,
                inField: Boolean(note.closest('.easydev-field')),
                insideCard: noteRect.bottom <= cardRect.bottom && noteRect.left >= cardRect.left,
                leftDelta: round(noteRect.left - control.getBoundingClientRect().left),
              }
            })
            .filter(Boolean),
        }
      })

      const noteRoles = notes.map(note => note.role)
      for (const role of ['designReview', 'dev', 'scout']) {
        assert.ok(noteRoles.includes(role), `${role}: card note must render (got ${noteRoles.join(', ')})`)
      }
      for (const note of notes) {
        // Inside a field grid the note would stretch that field's row (shifting
        // the card's later rows) and leak into the control's accessible name.
        assert.equal(note.inField, false, `${note.role}: note must sit outside the field grid`)
        assert.equal(note.insideCard, true, `${note.role}: note must stay inside its card`)
        assert.ok(Math.abs(note.leftDelta) <= 1, `${note.role}: note must start at the control column (delta ${note.leftDelta})`)
      }

      // design, dev and the auxiliary roles all render two cards per row.
      assert.equal(groups.length, 3, `expected 3 two-card rows (got ${groups.length})`)
      for (const [left, right] of groups) {
        assert.ok(Math.abs(left.bottom - right.bottom) <= 1,
          `sibling cards must share a height (${left.role} bottom ${left.bottom} vs ${right.role} bottom ${right.bottom})`)
        const sharedRows = Math.min(left.fieldTops.length, right.fieldTops.length)
        assert.ok(sharedRows >= 3, `expected at least 3 shared field rows (${left.role} / ${right.role})`)
        for (let i = 0; i < sharedRows; i += 1) {
          assert.ok(Math.abs(left.fieldTops[i] - right.fieldTops[i]) <= 1,
            `${left.role} / ${right.role}: field row ${i + 1} must align (${left.fieldTops[i]} vs ${right.fieldTops[i]})`)
        }
      }
    })
  } finally {
    await harness.close()
  }
})

test('settings page: update banner offers one-click update and keeps the copyable command on its own line', async () => {
  const harness = await startHarness({
    update: { current: '0.34.5', installed: '0.34.5', latest: '0.34.6' },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=settings`)
      const banner = page.getByTestId('easydev-update-banner')
      await banner.waitFor()
      assert.equal(await banner.getAttribute('data-state'), 'update-available')
      const button = page.getByRole('button', { name: '直接更新' })
      await button.waitFor()
      assert.equal(await button.isEnabled(), true)
      assert.equal(await banner.locator('code').innerText(), 'dsh plugin --profile desktop exec easydev-update')
      // The command starts on its own line and nothing trails it, so selecting that line copies runnable text.
      const text = (await banner.innerText()).trimEnd()
      // Banner copy stays minimal and mirrors EasyDSH: version notice + command
      // hint on the left, 「直接更新」 on the right (no hot-update explanation).
      assert.equal(
        (await banner.locator('.easydev-update-banner-copy').innerText()).trim(),
        'EasyDev 有新版本 0.34.6（当前 0.34.5），在终端运行下面命令获取更新：',
      )
      assert.match(text, /EasyDev 有新版本 0\.34\.6（当前 0\.34\.5），在终端运行下面命令获取更新：/u)
      const lines = text.split('\n').map(line => line.trim()).filter(Boolean)
      assert.equal(lines.at(-1), 'dsh plugin --profile desktop exec easydev-update')

      // The reminder sits at the very top of the settings tab: first child of
      // `.easydev-page`, above the 模型与运行配置 hero card.
      const placement = await page.evaluate(() => {
        const root = document.querySelector('.easydev-page')
        const bannerEl = root.querySelector('[data-testid="easydev-update-banner"]')
        if (!bannerEl) return null
        const heroEl = root.querySelector('.easydev-hero')
        return {
          isFirstChild: root.firstElementChild === bannerEl,
          precedingSiblings: [...root.children].indexOf(bannerEl),
          bannerBottom: bannerEl.getBoundingClientRect().bottom,
          heroTop: heroEl.getBoundingClientRect().top,
        }
      })
      assert.ok(placement, 'update banner must be a direct child of .easydev-page')
      assert.equal(placement.isFirstChild, true, 'update banner must be the first element of .easydev-page')
      assert.equal(placement.precedingSiblings, 0, 'nothing may render above the update banner in .easydev-page')
      assert.ok(placement.bannerBottom <= placement.heroTop + 1,
        `update banner (bottom ${placement.bannerBottom}) must sit above the hero card (top ${placement.heroTop})`)
    })
  } finally {
    await harness.close()
  }
})

test('settings page: an already-installed newer version renders the restart banner on first open', async () => {
  const harness = await startHarness({
    update: { current: '0.34.5', installed: '0.34.6', latest: '0.34.6' },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=settings`)
      const banner = page.getByTestId('easydev-update-banner')
      await banner.waitFor()
      assert.equal(await banner.getAttribute('data-state'), 'restart-required')
      await banner.getByText('已安装版本 0.34.6，重启 DSH 生效').waitFor()
      assert.equal(await page.getByRole('button', { name: /直接更新/u }).count(), 0, 'the restart banner offers no update button')
      assert.equal(await banner.locator('code').count(), 0, 'the restart banner carries no terminal command')
      assert.equal(await page.getByText('插件已是最新版本，无需重复更新。').count(), 0)
      // Same slot as the update reminder: first child of `.easydev-page`.
      const placement = await page.evaluate(() => {
        const root = document.querySelector('.easydev-page')
        const bannerEl = root.querySelector('[data-testid="easydev-update-banner"]')
        return root.firstElementChild === bannerEl && bannerEl.dataset.state === 'restart-required'
      })
      assert.equal(placement, true, 'restart banner must be the first element of .easydev-page')
    })
  } finally {
    await harness.close()
  }
})

test('settings page: 直接更新 runs the update once and keeps the restart banner across reloads', async () => {
  const harness = await startHarness({
    update: { current: '0.34.5', installed: '0.34.5', latest: '0.34.6', checkedAt: 42 },
    runUpdate: async () => ({ status: 'updated', before: '0.34.5', after: '0.34.6' }),
  })
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=settings`)
      await page.getByRole('button', { name: '直接更新' }).click()
      const banner = page.getByTestId('easydev-update-banner')
      await banner.getByText('已安装版本 0.34.6，重启 DSH 生效').waitFor()
      assert.deepEqual(harness.getUpdateRunCalls(), ['run'])
      assert.equal(await banner.getAttribute('data-state'), 'restart-required')
      assert.equal(await page.getByRole('button', { name: /直接更新/u }).count(), 0, 'the restart banner offers no update button')
      assert.equal(await banner.locator('code').count(), 0, 'the restart banner carries no terminal command')
      assert.equal(await page.getByTestId('easydev-restart-notice').count(), 0)
      // The running version stays at 0.34.5 (the Host did not restart) while the
      // banner carries the restart prompt; the old ordinary notice is gone.
      const pageText = await page.locator('.easydev-page').innerText()
      assert.doesNotMatch(pageText, /插件已更新，必须重启 DSH/u, 'the restart prompt lives only in the banner')
      assert.doesNotMatch(pageText, /一直保留|已更新至|不支持热更新|跨页面/u)
      const placement = await page.evaluate(() => {
        const root = document.querySelector('.easydev-page')
        const bannerEl = root.querySelector('[data-testid="easydev-update-banner"]')
        return root.firstElementChild === bannerEl && bannerEl.dataset.state === 'restart-required'
      })
      assert.equal(placement, true, 'restart banner must be the first element of .easydev-page')

      // Nothing is persisted client-side: a reload re-runs update/check, which
      // re-derives restartRequired from installed (disk) vs current (running).
      await page.reload()
      const reloaded = page.getByTestId('easydev-update-banner')
      await reloaded.getByText('已安装版本 0.34.6，重启 DSH 生效').waitFor()
      assert.equal(await reloaded.getAttribute('data-state'), 'restart-required')
      assert.equal(await page.getByRole('button', { name: /直接更新/u }).count(), 0)
      assert.equal(await reloaded.locator('code').count(), 0)
    })
  } finally {
    await harness.close()
  }
})

test('settings page: 直接更新 survives the card being rebuilt while the Host update is still running', async () => {
  let notifyRunStarted
  const runStarted = new Promise(resolve => { notifyRunStarted = resolve })
  let releaseRun
  const harness = await startHarness({
    update: { current: '0.34.5', installed: '0.34.5', latest: '0.34.6', checkedAt: 42 },
    runUpdate: () => {
      notifyRunStarted()
      return new Promise(resolve => {
        releaseRun = () => resolve({ status: 'updated', before: '0.34.5', after: '0.34.6' })
      })
    },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=settings`)
      await page.getByRole('button', { name: '直接更新' }).click()
      // Wait until the Host really entered the in-flight update (the harness
      // flips `updating` and records the call before awaiting the deferred).
      const started = await Promise.race([
        runStarted.then(() => true),
        new Promise(resolve => { setTimeout(() => resolve(false), 5000).unref?.() }),
      ])
      assert.equal(started, true, 'the update run must reach the Host')
      assert.deepEqual(harness.getUpdateRunCalls(), ['run'])

      // DSH client-hmr drops the card's component state when pnpm replaces the
      // EasyDev bundle files: simulate that rebuild with a reload while the
      // Host update is still running.
      await page.reload()
      const busy = page.getByRole('button', { name: '正在更新插件…' })
      await busy.waitFor({ timeout: 5000 })
      assert.equal(await busy.isDisabled(), true, 'the rebuilt card must restore the busy state from the Host')
      assert.deepEqual(harness.getUpdateRunCalls(), ['run'], 'the rebuilt card must not start a second update')

      // Releasing the deferred run finishes the update: the polling card picks
      // up the restart-required comparison without any second click.
      releaseRun()
      const banner = page.getByTestId('easydev-update-banner')
      await banner.getByText('已安装版本 0.34.6，重启 DSH 生效').waitFor({ timeout: 5000 })
      assert.equal(await banner.getAttribute('data-state'), 'restart-required')
      assert.equal(await page.getByRole('button', { name: /直接更新/u }).count(), 0, 'the restart banner offers no update button')
      assert.deepEqual(harness.getUpdateRunCalls(), ['run'])
    })
  } finally {
    await harness.close()
  }
})

test('settings page: a degraded manifest check during 直接更新 keeps the busy banner and the failure error visible', async () => {
  let notifyRunStarted
  const runStarted = new Promise(resolve => { notifyRunStarted = resolve })
  let rejectRun
  const harness = await startHarness({
    update: { current: '0.34.5', installed: '0.34.5', latest: '0.34.6', checkedAt: 42 },
    runUpdate: () => {
      notifyRunStarted()
      return new Promise((_resolve, reject) => {
        rejectRun = () => reject(new Error('更新 EasyDev 失败：模拟网络错误'))
      })
    },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=settings`)
      await page.getByRole('button', { name: '直接更新' }).click()
      const started = await Promise.race([
        runStarted.then(() => true),
        new Promise(resolve => { setTimeout(() => resolve(false), 5000).unref?.() }),
      ])
      assert.equal(started, true, 'the update run must reach the Host')

      // Every update/check now answers with a degraded, manifest-failed result
      // while still reporting the run as updating (Host manifest timeout/5xx).
      let degradedChecks = 0
      harness.setRpcFault(method => {
        if (method !== 'update/check') return null
        degradedChecks += 1
        return {
          response: {
            ok: true,
            value: {
              current: '0.34.5',
              installed: '',
              latest: null,
              hasUpdate: false,
              restartRequired: false,
              checkedAt: 43,
              updating: true,
              error: 'manifest request failed with HTTP 503',
            },
          },
        }
      })
      // Wait for the 700ms poll to consume one degraded answer.
      const deadline = Date.now() + 3000
      while (degradedChecks === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 25))
      assert.ok(degradedChecks > 0, 'the polling card must have requested update/check')
      const busy = page.getByRole('button', { name: '正在更新插件…' })
      await busy.waitFor({ timeout: 1000 })
      assert.equal(await busy.isDisabled(), true, 'a degraded check must not hide the busy state')

      rejectRun()
      const banner = page.getByTestId('easydev-update-banner')
      await banner.getByText('更新失败：更新 EasyDev 失败：模拟网络错误').waitFor({ timeout: 3000 })
      assert.equal(await banner.getAttribute('data-state'), 'update-available')
      assert.equal(await page.getByRole('button', { name: '直接更新' }).isEnabled(), true)
    })
  } finally {
    await harness.close()
  }
})

test('settings page: 直接更新 reports up-to-date in the update banner slot when nothing changed', async () => {
  const harness = await startHarness({
    update: { current: '0.34.5', installed: '0.34.5', latest: '0.34.6', checkedAt: 42 },
    runUpdate: async () => ({ status: 'up-to-date', before: '0.34.5', after: '0.34.5' }),
  })
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=settings`)
      await page.getByRole('button', { name: '直接更新' }).click()
      const banner = page.getByTestId('easydev-update-banner')
      await banner.getByText('插件已是最新版本，无需重复更新。').waitFor()
      assert.equal(await banner.getAttribute('data-state'), 'up-to-date')
      assert.equal(await page.getByRole('button', { name: /直接更新/u }).count(), 0)
      assert.equal(await banner.locator('code').count(), 0)
      assert.equal(await page.getByText('插件已更新，必须重启 DSH，新版本才会生效。').count(), 0)
      const placement = await page.evaluate(() => {
        const root = document.querySelector('.easydev-page')
        const bannerEl = root.querySelector('[data-testid="easydev-update-banner"]')
        return root.firstElementChild === bannerEl && bannerEl.dataset.state === 'up-to-date'
      })
      assert.equal(placement, true, 'up-to-date banner must be the first element of .easydev-page')

      // The flag is local-only: a reload falls back to the Host comparison (the
      // manifest is still newer than the installed version).
      await page.reload()
      const reloaded = page.getByTestId('easydev-update-banner')
      await reloaded.waitFor()
      assert.equal(await reloaded.getAttribute('data-state'), 'update-available')
    })
  } finally {
    await harness.close()
  }
})

test('settings page: failed update keeps the update banner and shows the Host error', async () => {
  const harness = await startHarness({
    update: { current: '0.34.5', installed: '0.34.5', latest: '0.34.6' },
    runUpdate: async () => { throw new Error('更新 EasyDev 失败：模拟网络错误') },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=settings`)
      await page.getByRole('button', { name: '直接更新' }).click()
      const banner = page.getByTestId('easydev-update-banner')
      await banner.getByText('更新失败：更新 EasyDev 失败：模拟网络错误').waitFor()
      assert.equal(await banner.getAttribute('data-state'), 'update-available')
      assert.equal(await page.getByText('插件已更新，必须重启 DSH，新版本才会生效。').count(), 0)
      assert.equal(await page.getByRole('button', { name: '直接更新' }).isEnabled(), true, 'the button is re-enabled after failure')
    })
  } finally {
    await harness.close()
  }
})

test('settings page: a failed refresh check after 直接更新 still shows the restart banner from the install result', async () => {
  const harness = await startHarness({
    update: { current: '0.34.5', installed: '0.34.5', latest: '0.34.6', checkedAt: 42 },
    runUpdate: async () => ({ status: 'updated', before: '0.34.5', after: '0.34.6' }),
  })
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=settings`)
      await page.getByRole('button', { name: '直接更新' }).waitFor()
      // Only the follow-up update/check after a successful install fails.
      harness.setRpcFault(method => {
        if (method !== 'update/check' || harness.getUpdateRunCalls().length === 0) return null
        return { response: { ok: false, error: { code: 'easydev/request-failed', message: 'connection lost' } } }
      })
      await page.getByRole('button', { name: '直接更新' }).click()
      const banner = page.getByTestId('easydev-update-banner')
      await banner.getByText('已安装版本 0.34.6，重启 DSH 生效').waitFor()
      assert.equal(await banner.getAttribute('data-state'), 'restart-required')
      assert.equal(await page.getByRole('button', { name: /直接更新/u }).count(), 0, 'the stale update button must disappear')
      assert.equal(await banner.locator('code').count(), 0, 'the restart banner carries no terminal command')
      assert.equal(await page.getByText(/更新失败：/u).count(), 0, 'a failed refresh is not reported as an update failure')
    })
  } finally {
    await harness.close()
  }
})

test('agy runs panel: cancel button does not toggle <details> and 5s polling survives settle', async () => {
  const harness = await startHarness({
    agyRuns: {
      'session-A': {
        running: [
          {
            runId: 'run-live-1',
            role: 'dev',
            model: 'gemini-2.5-pro-high',
            effectModel: 'gemini-2.5-pro-high',
            effectThoughtLevel: 'high',
            deniedPermissionCount: 0,
            toolCallCount: 2,
            startedAt: Date.now() - 4000,
            elapsedSec: 4,
          },
        ],
        history: [],
      },
    },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.clock.install()
      await page.goto(`${harness.url}/?panel=agy&session=session-A`)

      const row = page.locator('details.easydev-agy-row').first()
      await row.waitFor()
      await assertSharedToolbarUntouched(page, 'agy runs panel')
      // Open the row first so we can verify Cancel doesn't collapse it.
      await row.locator('summary').click()
      assert.equal(await row.evaluate(el => el.open), true, 'row should be expanded before clicking Cancel')

      // Advance fake clock 5s and wait for the actual agy/list HTTP response
      // instead of asserting synchronously right after ticking the browser timer.
      const beforePoll = harness.getAgyListCalls().length
      const pollResponse = page.waitForResponse(
        res => res.url().endsWith('/rpc') && (res.request().postData() ?? '').includes('"agy/list"'),
      )
      await Promise.all([pollResponse, page.clock.runFor(5100)])
      assert.ok(harness.getAgyListCalls().length > beforePoll, '5s poll should fire while a run is active')

      // Hold agy/cancel on the server with an explicit arrival gate so we can
      // assert <details> stays open while canceling and never race releaseCancel().
      let markCancelArrived
      const cancelArrived = new Promise(resolve => { markCancelArrived = resolve })
      let releaseCancel
      const cancelGate = new Promise(resolve => { releaseCancel = () => resolve(null) })
      harness.setRpcFault(method => {
        if (method !== 'agy/cancel') return null
        markCancelArrived()
        return cancelGate
      })
      await row.getByRole('button', { name: '取消' }).click()
      await row.getByRole('button', { name: '取消中...' }).waitFor()
      assert.equal(await row.evaluate(el => el.open), true, 'clicking Cancel must not collapse <details>')
      await cancelArrived
      releaseCancel()

      await page.getByRole('img', { name: '已取消' }).waitFor()
      assert.equal(await page.locator('.easydev-alert--error').count(), 0)
      const callsAfterSettle = harness.getAgyListCalls().length
      const idlePoll = page.waitForResponse(
        res => res.url().endsWith('/rpc') && (res.request().postData() ?? '').includes('"agy/list"'),
      )
      await Promise.all([idlePoll, page.clock.runFor(5100)])
      await page.clock.runFor(200)
      assert.equal(harness.getAgyListCalls().length, callsAfterSettle + 1, 'the 5s poll must keep ticking once nothing is in flight')
    })
  } finally {
    await harness.close()
  }
})

test('agy runs panel: idle panel picks up a newly started run on its own within one 5s poll', async () => {
  const harness = await startHarness()
  try {
    await withPage(harness, {}, async page => {
      await page.clock.install()
      await page.goto(`${harness.url}/?panel=agy&session=session-A`)
      await page.getByText('暂无 Agy 运行').waitFor()
      const callsBeforeStart = harness.getAgyListCalls().length

      // The lead dispatches an agy subagent after the panel settled on an empty
      // list: no manual 刷新 click is involved from here on.
      harness.setAgyRuns('session-A', {
        running: [
          {
            runId: 'run-new-1',
            role: 'dev',
            model: 'gemini-2.5-pro-high',
            effectModel: 'gemini-2.5-pro-high',
            effectThoughtLevel: 'high',
            deniedPermissionCount: 0,
            toolCallCount: 0,
            startedAt: Date.now() - 1000,
            elapsedSec: 1,
          },
        ],
        history: [],
      })

      const pollResponse = page.waitForResponse(
        res => res.url().endsWith('/rpc') && (res.request().postData() ?? '').includes('"agy/list"'),
      )
      await Promise.all([pollResponse, page.clock.runFor(5100)])

      const row = page.locator('details.easydev-agy-row').first()
      await row.waitFor()
      await page.getByRole('img', { name: '运行中' }).waitFor()
      assert.ok(harness.getAgyListCalls().length > callsBeforeStart, 'the idle panel must poll for newly started runs')
    })
  } finally {
    await harness.close()
  }
})

test('agy runs panel: 5s poll pauses while the page is hidden and refreshes on return', async () => {
  const harness = await startHarness()
  try {
    await withPage(harness, {}, async page => {
      await page.clock.install()
      await page.goto(`${harness.url}/?panel=agy&session=session-A`)
      await page.getByText('暂无 Agy 运行').waitFor()

      const setHidden = hidden => page.evaluate(value => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => value })
        document.dispatchEvent(new Event('visibilitychange'))
      }, hidden)

      await setHidden(true)
      const callsWhileHidden = harness.getAgyListCalls().length
      await page.clock.runFor(16000)
      assert.equal(harness.getAgyListCalls().length, callsWhileHidden, 'no poll may fire while the page is hidden')

      const resume = page.waitForResponse(
        res => res.url().endsWith('/rpc') && (res.request().postData() ?? '').includes('"agy/list"'),
      )
      await Promise.all([resume, setHidden(false)])
      await page.clock.runFor(200)
      assert.equal(harness.getAgyListCalls().length, callsWhileHidden + 1, 'returning to the page refreshes immediately')
    })
  } finally {
    await harness.close()
  }
})

test('agy runs panel: a slow older response never wipes a newer failure alert', async () => {
  const harness = await startHarness({
    agyRuns: {
      'session-A': {
        running: [
          {
            runId: 'run-live-1',
            role: 'dev',
            model: 'gemini-2.5-pro-high',
            effectModel: 'gemini-2.5-pro-high',
            effectThoughtLevel: 'high',
            deniedPermissionCount: 0,
            toolCallCount: 2,
            startedAt: Date.now() - 4000,
            elapsedSec: 4,
          },
        ],
        history: [],
      },
    },
  })
  try {
    await withPage(harness, {}, async page => {
      // Request #1 (mount) is held back; request #2 (page becomes visible) fails fast.
      let calls = 0
      harness.setRpcFault(() => {
        calls += 1
        if (calls === 1) return { delayMs: 1500 }
        return { response: { ok: false, error: { code: 'easydev/request-failed', message: 'agy/list exploded' } } }
      })

      await page.goto(`${harness.url}/?panel=agy&session=session-A`)
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
        document.dispatchEvent(new Event('visibilitychange'))
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
        document.dispatchEvent(new Event('visibilitychange'))
      })

      await page.getByText('agy/list exploded').waitFor()
      // Let the slow mount response land: it must not clear the newer alert.
      await page.waitForResponse(res => res.url().endsWith('/rpc') && (res.request().postData() ?? '').includes('"agy/list"'), { timeout: 10000 })
      await page.waitForTimeout(300)
      assert.equal(await page.getByText('agy/list exploded').count(), 1, 'the newer failure alert must survive the stale response')
    })
  } finally {
    await harness.close()
  }
})

const todoItem = (overrides) => ({
  note: '',
  createdAt: 1000,
  updatedAt: 2000,
  activeRunCount: 0,
  latestRunStatus: null,
  unresolvedDecisionCount: 0,
  hasFailedRuns: false,
  stale: false,
  runs: [],
  ...overrides,
})

const todoSummary = (items) => ({
  total: items.length,
  pending: items.filter(item => item.status === 'pending').length,
  inProgress: items.filter(item => item.status === 'in_progress').length,
  blocked: items.filter(item => item.status === 'blocked').length,
  done: items.filter(item => item.status === 'done').length,
  skipped: items.filter(item => item.status === 'skipped').length,
  activeRuns: items.filter(item => item.displayState === 'running').length,
  failedItems: items.filter(item => item.hasFailedRuns).length,
})

test('todo dock: stays hidden while empty, appears within one 5s poll, and hides when the source is unavailable', async () => {
  const harness = await startHarness()
  try {
    await withPage(harness, {}, async page => {
      await page.clock.install()
      const initialCall = page.waitForResponse(
        res => res.url().endsWith('/rpc') && (res.request().postData() ?? '').includes('"todo/get"'),
      )
      await page.goto(`${harness.url}/?panel=todo-dock&session=session-A`)
      await initialCall
      await page.locator('.fake-composer-card').waitFor()
      const dock = page.locator('[data-testid="easydev-todo-dock"]')
      assert.equal(await dock.count(), 0, 'an empty todo list must not leave a card above the composer')
      // Nothing at all may land in the composer stack: an empty wrapper would
      // still eat one 6px flex gap above the composer card.
      const hiddenStack = await page.evaluate(() => {
        const stack = document.querySelector('.fake-composer-stack')
        const card = document.querySelector('.fake-composer-card')
        return {
          // `<style>` stays mounted for the session but generates no box.
          children: [...stack.children].map(child => `${child.tagName}.${child.className}`),
          stackHeight: stack.getBoundingClientRect().height,
          cardHeight: card.getBoundingClientRect().height,
        }
      })
      assert.deepEqual(
        hiddenStack.children,
        ['STYLE.', 'DIV.fake-composer-card'],
        'an empty dock must leave no box in the composer stack',
      )
      assert.equal(hiddenStack.stackHeight, hiddenStack.cardHeight, 'an empty dock must not add a flex gap above the composer')
      const callsBeforeInit = harness.getTodoCalls().length

      const items = [
        todoItem({ id: 't1', title: '设计定稿', status: 'done', displayState: 'done' }),
        todoItem({ id: 't2', title: '跳过文档', status: 'skipped', displayState: 'skipped' }),
        todoItem({ id: 't3', title: '并行开发', status: 'in_progress', displayState: 'running', activeRunCount: 1, latestRunStatus: 'running' }),
        todoItem({ id: 't4', title: '补充回归测试', status: 'pending', displayState: 'pending' }),
        todoItem({ id: 't5', title: '收尾清理', status: 'pending', displayState: 'pending' }),
      ]
      harness.setTodoSnapshot('session-A', { version: 1, nextSeq: 6, updatedAt: 3000, items, summary: todoSummary(items) })

      const poll = page.waitForResponse(
        res => res.url().endsWith('/rpc') && (res.request().postData() ?? '').includes('"todo/get"'),
      )
      await Promise.all([poll, page.clock.runFor(5100)])
      await dock.waitFor()
      assert.equal(await page.locator('.easydev-todo-dock-title').textContent(), '任务')
      // Counted over the projected displayState: done 1, running 1, pending 2,
      // skipped 1 — a skipped item is no longer folded into 已完成.
      assert.equal(
        await page.locator('.easydev-todo-dock-progress').textContent(),
        '1 已完成\u2002·\u20021 进行中\u2002·\u20022 待处理\u2002·\u20021 已跳过',
      )
      assert.ok(harness.getTodoCalls().length > callsBeforeInit, 'the hidden dock must keep polling for a new list')

      // An unavailable source hides the card even when a stale item list is attached.
      harness.setRpcFault(async method => {
        if (method !== 'todo/get') return null
        return {
          response: {
            ok: true,
            value: { sessionId: 'session-A', available: false, version: 0, nextSeq: 1, updatedAt: null, items, summary: todoSummary(items) },
          },
        }
      })
      const unavailablePoll = page.waitForResponse(
        res => res.url().endsWith('/rpc') && (res.request().postData() ?? '').includes('"todo/get"'),
      )
      await Promise.all([unavailablePoll, page.clock.runFor(5100)])
      await page.clock.runFor(100)
      assert.equal(await dock.count(), 0, 'an unavailable todo source must not render a card')
    })
  } finally {
    await harness.close()
  }
})

test('todo dock: pauses polling while hidden, keeps the card on a failed refresh, and clears on session switch', async () => {
  const items = [
    todoItem({ id: 't1', title: '会话 A 的任务', status: 'in_progress', displayState: 'running', activeRunCount: 1, latestRunStatus: 'running' }),
    todoItem({ id: 't2', title: '待处理步骤', status: 'pending', displayState: 'pending' }),
  ]
  const harness = await startHarness({
    todos: {
      'session-A': { version: 1, nextSeq: 3, updatedAt: 3000, items, summary: todoSummary(items) },
    },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.clock.install()
      await page.goto(`${harness.url}/?panel=todo-dock&session=session-A`)
      const dock = page.locator('[data-testid="easydev-todo-dock"]')
      await dock.waitFor()
      await page.locator('.easydev-todo-dock-header').click()
      await page.getByText('会话 A 的任务').waitFor()

      const setHidden = hidden => page.evaluate(value => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => value })
        document.dispatchEvent(new Event('visibilitychange'))
      }, hidden)

      await setHidden(true)
      const callsWhileHidden = harness.getTodoCalls().length
      await page.clock.runFor(16000)
      assert.equal(harness.getTodoCalls().length, callsWhileHidden, 'no todo/get poll may fire while the page is hidden')

      const resume = page.waitForResponse(
        res => res.url().endsWith('/rpc') && (res.request().postData() ?? '').includes('"todo/get"'),
      )
      await Promise.all([resume, setHidden(false)])
      await page.clock.runFor(200)
      assert.equal(harness.getTodoCalls().length, callsWhileHidden + 1, 'returning to the page refreshes the dock immediately')

      // A transient todo/get failure must not blank the existing dock card.
      harness.setRpcFault(async method => {
        if (method !== 'todo/get') return null
        return { response: { ok: false, error: { code: 'easydev/request-failed', message: 'todo/get exploded' } } }
      })
      const failedPoll = page.waitForResponse(
        res => res.url().endsWith('/rpc') && (res.request().postData() ?? '').includes('"todo/get"'),
      )
      await Promise.all([failedPoll, page.clock.runFor(5100)])
      await page.clock.runFor(100)
      assert.equal(await dock.count(), 1, 'a failed refresh must not hide the existing dock')
      assert.equal(await page.getByText('会话 A 的任务').count(), 1, 'the existing snapshot must stay visible after a failed refresh')

      // Switching to a session without todos remounts the dock and clears the old list.
      harness.setRpcFault(null)
      const switchRes = page.waitForResponse(
        res => res.url().endsWith('/rpc') && (res.request().postData() ?? '').includes('"todo/get"'),
      )
      await Promise.all([switchRes, page.locator('[data-session="session-B"]').click()])
      await dock.waitFor({ state: 'detached' })
      assert.equal(await page.getByText('会话 A 的任务').count(), 0, 'previous session todo items must not leak after switching sessions')
    })
  } finally {
    await harness.close()
  }
})

test('todo dock: matches the official card geometry above the composer, collapses, and marks each item state', async () => {
  const items = [
    todoItem({ id: 't1', title: '设计定稿', status: 'done', displayState: 'done', latestRunStatus: 'completed' }),
    todoItem({ id: 't2', title: '并行开发', status: 'in_progress', displayState: 'running', activeRunCount: 1, latestRunStatus: 'running' }),
    todoItem({ id: 't3', title: '等待验收', status: 'in_progress', displayState: 'awaiting_review', latestRunStatus: 'completed' }),
    todoItem({ id: 't4', title: '分片回归失败', status: 'in_progress', displayState: 'shard_failed', latestRunStatus: 'failed', hasFailedRuns: true }),
    todoItem({ id: 't5', title: '补充回归测试', status: 'pending', displayState: 'pending' }),
    todoItem({ id: 't6', title: '等待人工决策', status: 'blocked', displayState: 'blocked' }),
    todoItem({ id: 't7', title: '跳过文档', status: 'skipped', displayState: 'skipped' }),
  ]
  const harness = await startHarness({
    todos: { 'session-A': { version: 1, nextSeq: 8, updatedAt: 3000, items, summary: todoSummary(items) } },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=todo-dock&session=session-A`)
      const dock = page.locator('[data-testid="easydev-todo-dock"]')
      await dock.waitFor()
      assert.equal(await dock.getAttribute('aria-label'), '任务')

      // Collapsed by default: header only, no list, up-chevron.
      const header = page.locator('.easydev-todo-dock-header')
      assert.equal(await header.getAttribute('aria-expanded'), 'false')
      assert.equal(await page.locator('.easydev-todo-dock-list').count(), 0, 'a collapsed dock must not render the list')
      assert.equal(await page.locator('.easydev-todo-dock-chevron path').getAttribute('d'), 'M4 10l4-4 4 4')
      assert.equal(await page.locator('.easydev-todo-dock-title').textContent(), '任务')
      // Every segment follows the projected displayState, matching the row
      // markers: a finished shard awaiting acceptance is 待验收 (never 进行中),
      // a failed shard is 分片失败 and a skipped item is 已跳过.
      assert.equal(
        await page.locator('.easydev-todo-dock-progress').textContent(),
        '1 已完成\u2002·\u20021 待验收\u2002·\u20021 进行中\u2002·\u20021 已阻塞\u2002·\u20021 分片失败\u2002·\u20021 待处理\u2002·\u20021 已跳过',
      )

      await header.click()
      assert.equal(await header.getAttribute('aria-expanded'), 'true')
      assert.equal(await page.locator('.easydev-todo-dock-chevron path').getAttribute('d'), 'M4 6l4 4 4-4')
      await page.locator('.easydev-todo-dock-list').waitFor()
      // Seven rows exceed the official 180px scroll cap, so the card states its total.
      assert.equal(
        await page.locator('[data-testid="easydev-todo-dock-more"]').textContent(),
        '共 7 项 · 滚动查看全部',
      )
      assert.deepEqual(
        await page.locator('.easydev-todo-dock-item').allTextContents(),
        ['设计定稿', '并行开发', '等待验收', '分片回归失败', '补充回归测试', '等待人工决策', '跳过文档'],
        'expanded items must keep the ledger order',
      )

      // Every row keeps the compact official marker language and an announced label.
      const rows = await page.evaluate(() => [...document.querySelectorAll('.easydev-todo-dock-item')].map(li => {
        const glyph = li.querySelector('.easydev-todo-dock-glyph')
        const dot = li.querySelector('.easydev-todo-dock-dot')
        const dotBox = dot.getBoundingClientRect()
        return {
          todoId: li.dataset.todoId,
          status: li.dataset.status,
          role: glyph.getAttribute('role'),
          label: glyph.getAttribute('aria-label'),
          title: glyph.getAttribute('title'),
          modifier: [...dot.classList].find(name => name.startsWith('easydev-todo-dock-dot--')),
          width: dotBox.width,
          height: dotBox.height,
          animationName: getComputedStyle(dot).animationName,
          coreAnimationName: getComputedStyle(dot, '::after').animationName,
          coreAnimationDuration: getComputedStyle(dot, '::after').animationDuration,
          coreBackground: getComputedStyle(dot, '::after').backgroundColor,
          coreContent: getComputedStyle(dot, '::after').content,
        }
      }))
      assert.deepEqual(
        rows.map(row => [row.status, row.label, row.modifier, row.width]),
        [
          ['done', '已完成', 'easydev-todo-dock-dot--done', 10],
          ['running', '分片运行中', 'easydev-todo-dock-dot--ongoing', 14],
          ['awaiting_review', '待验收', 'easydev-todo-dock-dot--awaiting', 14],
          ['shard_failed', '分片失败', 'easydev-todo-dock-dot--error', 10],
          ['pending', '待开始', 'easydev-todo-dock-dot--idle', 10],
          ['blocked', '已阻塞', 'easydev-todo-dock-dot--error', 10],
          ['skipped', '已跳过', 'easydev-todo-dock-dot--idle', 10],
        ],
      )
      for (const row of rows) {
        assert.equal(row.role, 'img', `${row.todoId} marker must announce its state`)
        assert.equal(row.title, row.label, `${row.todoId} marker keeps a matching tooltip`)
        assert.equal(row.height, row.width, `${row.todoId} marker must stay square`)
      }
      // Solid markers paint a core; only the ongoing ring's arc turns (the 14px
      // box itself stays unrotated, so its bounds never wobble).
      const done = rows[0]
      const ongoing = rows[1]
      assert.notEqual(done.coreBackground, 'rgba(0, 0, 0, 0)', 'a done marker must paint a solid core')
      assert.equal(done.animationName, 'none')
      assert.equal(ongoing.animationName, 'none', 'the ongoing ring box must stay unrotated')
      assert.equal(ongoing.coreAnimationName, 'easydev-todo-dock-spin')
      assert.equal(ongoing.coreAnimationDuration, '1.5s')
      assert.equal(rows[2].coreAnimationName, 'none', 'an awaiting-review ring stays still')

      // Official geometry: the card is centered inside the composer stack, sized
      // from the composer tokens, and sits above the composer card.
      const geometry = await page.evaluate(() => {
        const dockEl = document.querySelector('.easydev-todo-dock')
        const container = document.querySelector('.fake-composer-stack > .easydev-root')
        const card = document.querySelector('.fake-composer-card')
        const list = document.querySelector('.easydev-todo-dock-list')
        const d = dockEl.getBoundingClientRect()
        const c = container.getBoundingClientRect()
        const k = card.getBoundingClientRect()
        const dockStyle = getComputedStyle(dockEl)
        const listStyle = getComputedStyle(list)
        return {
          dockWidth: d.width,
          dockLeftGap: d.left - c.left,
          dockRightGap: c.right - d.right,
          dockBottom: d.bottom,
          containerWidth: c.width,
          composerTop: k.top,
          borderRadius: dockStyle.borderRadius,
          backgroundColor: dockStyle.backgroundColor,
          boxShadow: dockStyle.boxShadow,
          bodyPadding: getComputedStyle(document.querySelector('.easydev-todo-dock-body')).padding,
          listMaxHeight: listStyle.maxHeight,
          listOverflowY: listStyle.overflowY,
          listClientHeight: list.clientHeight,
          listScrollHeight: list.scrollHeight,
        }
      })
      const expectedWidth = Math.min(geometry.containerWidth - 2 * 16 - 4 * 8, 912 - 4 * 8)
      assert.ok(
        Math.abs(geometry.dockWidth - expectedWidth) <= 1,
        `dock width ${geometry.dockWidth} must follow the official composer geometry (${expectedWidth})`,
      )
      assert.ok(
        Math.abs(geometry.dockLeftGap - geometry.dockRightGap) <= 1,
        `dock must be centered in the composer stack (left ${geometry.dockLeftGap} / right ${geometry.dockRightGap})`,
      )
      assert.ok(geometry.dockBottom <= geometry.composerTop + 0.5, 'the dock must sit above the composer card')
      assert.ok(
        Math.abs((geometry.composerTop - geometry.dockBottom) - 6) <= 1,
        `the dock must keep the composer stack's 6px gap (got ${geometry.composerTop - geometry.dockBottom})`,
      )
      assert.notEqual(geometry.borderRadius, '0px', 'the card must keep the official rounded surface')
      assert.notEqual(geometry.backgroundColor, 'rgba(0, 0, 0, 0)', 'the card needs a menu surface background')
      assert.notEqual(geometry.boxShadow, 'none', 'the card needs the official panel elevation')
      assert.equal(geometry.bodyPadding, '6px 12px')
      assert.equal(geometry.listMaxHeight, '180px')
      assert.equal(geometry.listOverflowY, 'auto')
      assert.ok(geometry.listClientHeight <= 180, `the list must cap at 180px (got ${geometry.listClientHeight})`)
      assert.ok(geometry.listScrollHeight > geometry.listClientHeight, 'a long list must scroll inside the 180px cap')

      // The geometry derives from the host composer tokens, not from the
      // hard-coded fallbacks: retuning the tokens must move the card.
      const tokenDriven = await page.evaluate(() => {
        const stack = document.querySelector('.fake-composer-stack')
        stack.style.setProperty('--dsh-composer-side-clearance', '40px')
        stack.style.setProperty('--dsh-composer-dock-inset', '12px')
        const measured = {
          width: document.querySelector('.easydev-todo-dock').getBoundingClientRect().width,
          containerWidth: document.querySelector('.fake-composer-stack > .easydev-root').getBoundingClientRect().width,
        }
        // Restore the composer defaults for the checks below.
        stack.style.setProperty('--dsh-composer-side-clearance', '16px')
        stack.style.setProperty('--dsh-composer-dock-inset', '8px')
        return measured
      })
      assert.ok(
        Math.abs(tokenDriven.width - Math.min(tokenDriven.containerWidth - 2 * 40 - 4 * 12, 912 - 4 * 12)) <= 1,
        `dock width ${tokenDriven.width} must follow the host composer tokens`,
      )

      // Narrower than the 912px cap the width formula itself governs the card.
      await page.setViewportSize({ width: 700, height: 800 })
      const narrowGeometry = await page.evaluate(() => ({
        width: document.querySelector('.easydev-todo-dock').getBoundingClientRect().width,
        containerWidth: document.querySelector('.fake-composer-stack > .easydev-root').getBoundingClientRect().width,
      }))
      assert.ok(narrowGeometry.containerWidth < 800, 'the narrow container must fall below the card max-width cap')
      assert.ok(
        Math.abs(narrowGeometry.width - (narrowGeometry.containerWidth - 2 * 16 - 4 * 8)) <= 1,
        `dock width ${narrowGeometry.width} must shrink with the container (${narrowGeometry.containerWidth})`,
      )
      await page.setViewportSize({ width: 1280, height: 800 })

      // Reduced motion stops the ring without breaking the page.
      await page.emulateMedia({ reducedMotion: 'reduce' })
      const reducedAnimation = await page.locator('.easydev-todo-dock-item .easydev-todo-dock-dot--ongoing')
        .first()
        .evaluate(el => getComputedStyle(el, '::after').animationName)
      assert.equal(reducedAnimation, 'none', 'reduced motion must stop the ongoing ring')

      // A completed run carrying unanswered decisions projects `needs_decision`:
      // the row must announce 待决策 and paint the dedicated decision marker.
      const withDecision = [
        ...items,
        todoItem({
          id: 't8',
          title: '待裁决问题',
          status: 'in_progress',
          displayState: 'needs_decision',
          latestRunStatus: 'completed',
          unresolvedDecisionCount: 1,
        }),
      ]
      const decisionPoll = page.waitForResponse(
        res => res.url().endsWith('/rpc') && (res.request().postData() ?? '').includes('"todo/get"'),
      )
      harness.setTodoSnapshot('session-A', {
        version: 2, nextSeq: 9, updatedAt: 4000, items: withDecision, summary: todoSummary(withDecision),
      })
      await decisionPoll
      const decisionRow = page.locator('.easydev-todo-dock-item[data-todo-id="t8"]')
      await decisionRow.waitFor()
      const decisionGlyph = decisionRow.locator('.easydev-todo-dock-glyph')
      assert.equal(await decisionGlyph.getAttribute('aria-label'), '待决策')
      assert.equal(await decisionGlyph.getAttribute('title'), '待决策')
      assert.equal(
        await decisionRow.locator('.easydev-todo-dock-dot--decision').count(),
        1,
        'a needs_decision row must use the dedicated decision marker',
      )

      // Collapsing again hides the list and its overflow hint.
      await header.click()
      assert.equal(await page.locator('.easydev-todo-dock-list').count(), 0)
      assert.equal(await page.locator('[data-testid="easydev-todo-dock-more"]').count(), 0)

      // The collapsed header carries the 待决策 segment between 已完成 and 待验收.
      const decisionProgress = await page.locator('.easydev-todo-dock-progress').textContent()
      assert.equal(
        decisionProgress,
        '1 已完成\u2002·\u20021 待决策\u2002·\u20021 待验收\u2002·\u20021 进行中\u2002·\u20021 已阻塞\u2002·\u20021 分片失败\u2002·\u20021 待处理\u2002·\u20021 已跳过',
      )
      const doneIndex = decisionProgress.indexOf('已完成')
      const decisionIndex = decisionProgress.indexOf('待决策')
      const awaitingIndex = decisionProgress.indexOf('待验收')
      assert.ok(
        doneIndex < decisionIndex && decisionIndex < awaitingIndex,
        '待决策 must sit after 已完成 and before 待验收',
      )
    })
  } finally {
    await harness.close()
  }
})

test('todo dock: counts finished shards awaiting review and hints the total of a long list', async () => {
  // Mirrors the easy_x session: 2 accepted tasks, 5 dev shards finished and
  // awaiting review, 4 still pending — 11 rows, only 7 fit the 180px cap.
  const items = [
    todoItem({ id: 't1', title: '冻结 design.md v3', status: 'done', displayState: 'done', latestRunStatus: 'completed' }),
    todoItem({ id: 't2', title: '落红测：最小失败端到端用例', status: 'done', displayState: 'done', latestRunStatus: 'completed' }),
    ...['dev 片 A', 'dev 片 B', 'dev 片 C', 'dev 片 D1', 'dev 片 D2'].map((title, i) => todoItem({
      id: `t${i + 3}`, title, status: 'in_progress', displayState: 'awaiting_review', latestRunStatus: 'completed',
    })),
    ...['测试与快照更新', '文档校准', '独立施工审查', '终审与交付报告'].map((title, i) => todoItem({
      id: `t${i + 8}`, title, status: 'pending', displayState: 'pending',
    })),
  ]
  const harness = await startHarness({
    todos: { 'session-A': { version: 1, nextSeq: 12, updatedAt: 3000, items, summary: todoSummary(items) } },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.clock.install()
      await page.goto(`${harness.url}/?panel=todo-dock&session=session-A`)
      const dock = page.locator('[data-testid="easydev-todo-dock"]')
      await dock.waitFor()
      const progress = page.locator('.easydev-todo-dock-progress')
      assert.equal(await progress.textContent(), '2 已完成\u2002·\u20025 待验收\u2002·\u20024 待处理')
      assert.ok(!(await progress.textContent()).includes('进行中'), 'finished shards awaiting acceptance must not be counted as 进行中')

      await page.locator('.easydev-todo-dock-header').click()
      await page.locator('.easydev-todo-dock-list').waitFor()
      const more = page.locator('[data-testid="easydev-todo-dock-more"]')
      await more.waitFor()
      assert.equal(await more.textContent(), '共 11 项 · 滚动查看全部')

      const fit = await page.evaluate(() => {
        const ul = document.querySelector('.easydev-todo-dock-list')
        const box = ul.getBoundingClientRect()
        const rows = [...ul.querySelectorAll('.easydev-todo-dock-item')]
        const visible = rows.filter(li => {
          const r = li.getBoundingClientRect()
          return r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5
        })
        return {
          rows: rows.length,
          visible: visible.length,
          lastRowBelowFold: rows.at(-1).getBoundingClientRect().bottom > box.bottom + 0.5,
        }
      })
      assert.equal(fit.rows, 11)
      assert.ok(fit.visible < 11, `the 180px cap must hide part of an 11-row list (visible ${fit.visible})`)
      assert.equal(fit.lastRowBelowFold, true, 'the newest row starts below the 180px fold without the hint')

      // Scrolling inside the cap actually reveals the newest item.
      await page.evaluate(() => {
        const ul = document.querySelector('.easydev-todo-dock-list')
        ul.scrollTop = ul.scrollHeight
      })
      const lastInView = await page.evaluate(() => {
        const ul = document.querySelector('.easydev-todo-dock-list')
        const last = ul.querySelector('.easydev-todo-dock-item:last-child')
        const r = last.getBoundingClientRect()
        const box = ul.getBoundingClientRect()
        return { title: last.textContent, top: r.top, bottom: r.bottom, boxTop: box.top, boxBottom: box.bottom }
      })
      assert.equal(lastInView.title, '终审与交付报告')
      assert.ok(
        lastInView.top >= lastInView.boxTop - 0.5 && lastInView.bottom <= lastInView.boxBottom + 0.5,
        'the newest item must be reachable by scrolling inside the 180px cap',
      )

      // A shrunken snapshot picked up by the next 5s poll drops the hint again.
      const short = items.slice(0, 2)
      harness.setTodoSnapshot('session-A', { version: 2, nextSeq: 12, updatedAt: 4000, items: short, summary: todoSummary(short) })
      const poll = page.waitForResponse(
        res => res.url().endsWith('/rpc') && (res.request().postData() ?? '').includes('"todo/get"'),
      )
      await Promise.all([poll, page.clock.runFor(5100)])
      await more.waitFor({ state: 'detached' })
      assert.equal(await page.locator('.easydev-todo-dock-item').count(), 2)
      assert.equal(await progress.textContent(), '2 已完成')
    })
  } finally {
    await harness.close()
  }
})

test('RoleCard: concrete DSH provider with inherit/empty model shows explicit placeholder and saves the picked catalog model', async () => {
  const harness = await startHarness({
    initialConfig: {
      roles: { dev: { provider: 'deepseek-account', model: 'inherit', reasoningEffort: 'inherit' } },
    },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=settings`)
      const card = page.locator('article[data-role="dev"]')
      await card.waitFor()
      const modelSelect = card
        .locator('label.easydev-field')
        .filter({ has: page.locator('span.easydev-label', { hasText: /^模型$/ }) })
        .locator('select')
      assert.equal(await modelSelect.inputValue(), '', 'inherit/empty model must show the placeholder, not the first catalog model')
      assert.equal(
        (await modelSelect.locator('option[value=""]').innerText()).trim(),
        '未选择模型（当前为 inherit/空，请选择具体模型）',
      )
      const firstRouteKey = await modelSelect.evaluate(el => [...el.options].find(o => o.value !== '')?.value ?? '')
      assert.ok(firstRouteKey, 'catalog must provide a concrete model option')
      await modelSelect.selectOption(firstRouteKey)
      await page.getByRole('button', { name: '保存更改' }).click()
      await page.getByText('配置已保存，已应用到当前 Host').first().waitFor()
      const saved = harness.getConfig().roles.dev
      assert.deepEqual({ provider: saved.provider, model: saved.model }, { provider: 'deepseek-account', model: 'deepseek-flash' })
    })
  } finally {
    await harness.close()
  }
})

test('agy runs panel: concurrent cancels keep each row disabled until its own request settles', async () => {
  const runningRow = (runId, role, model) => ({
    runId,
    role,
    model,
    effectModel: model,
    effectThoughtLevel: 'high',
    deniedPermissionCount: 0,
    toolCallCount: 0,
    startedAt: Date.now() - 4000,
    elapsedSec: 4,
  })
  const harness = await startHarness({
    agyRuns: {
      'session-A': {
        running: [runningRow('run-c1', 'dev', 'model-a'), runningRow('run-c2', 'review', 'model-b')],
        history: [],
      },
    },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=agy&session=session-A`)
      await page.locator('details.easydev-agy-row').first().waitFor()
      let releaseFirst
      const firstGate = new Promise(resolve => { releaseFirst = resolve })
      let releaseSecond
      const secondGate = new Promise(resolve => { releaseSecond = resolve })
      const gates = { 'run-c1': firstGate, 'run-c2': secondGate }
      harness.setRpcFault(async (method, payload) => {
        if (method !== 'agy/cancel') return null
        await gates[payload.runId]
        return null
      })
      const rowA = page.locator('details.easydev-agy-row').filter({ hasText: 'model-a' })
      const rowB = page.locator('details.easydev-agy-row').filter({ hasText: 'model-b' })
      await rowA.getByRole('button', { name: '取消' }).click()
      await rowB.getByRole('button', { name: '取消' }).click()
      assert.equal(await rowA.getByRole('button', { name: '取消中...' }).isDisabled(), true)
      assert.equal(await rowB.getByRole('button', { name: '取消中...' }).isDisabled(), true)

      // Let run-c1 settle first: its finally must not re-enable the still-canceling run-c2.
      releaseFirst()
      await rowA.getByRole('img', { name: '已取消' }).waitFor()
      const rowBAfter = page.locator('details.easydev-agy-row').filter({ hasText: 'model-b' })
      const btnB = rowBAfter.getByRole('button', { name: '取消中...' })
      assert.equal(await btnB.count(), 1, 'run-c2 must still render 取消中... after run-c1 settles')
      assert.equal(await btnB.isDisabled(), true, 'run-c2 cancel button must stay disabled')
      releaseSecond()
      await rowBAfter.getByRole('img', { name: '已取消' }).waitFor()
    })
  } finally {
    await harness.close()
  }
})

// --- agy panel × derived pending-decision state (0.46.1) --------------------

const pendingQuestions = [
  { question: '采用哪个方案？', options: ['方案 A', '方案 B'] },
  { question: '是否保留旧接口？', default: '保留' },
  { question: '测试范围？' },
]

function agyPanelHistoryRow(runId, patch = {}) {
  return {
    runId,
    role: 'design',
    model: 'gemini-design',
    status: 'completed',
    errorCode: null,
    effectModel: 'gemini-design',
    effectThoughtLevel: 'high',
    createdAt: 1_000,
    endedAt: 2_000,
    durationMs: 1_000,
    toolCallCount: 1,
    deniedPermissionCount: 0,
    outputSummary: '设计摘要',
    ...patch,
  }
}

function agyPanelTodoRun(id, patch = {}) {
  return {
    id,
    provider: 'agy',
    role: 'design',
    status: 'completed',
    createdAt: 1_000,
    endedAt: 2_000,
    ...patch,
  }
}

const decisionTodoItem = (patch = {}) => todoItem({
  id: 't1',
  title: '设计阶段',
  status: 'in_progress',
  displayState: 'needs_decision',
  latestRunStatus: 'completed',
  unresolvedDecisionCount: 3,
  ...patch,
})

const todoSnapshotOf = items => ({
  version: 1,
  nextSeq: items.length + 1,
  updatedAt: 3_000,
  items,
  summary: todoSummary(items),
})

test('agy runs panel: an unresolved blockedQuestions row keeps the 待决策 badge and full question list', async () => {
  const item = decisionTodoItem({ runs: [agyPanelTodoRun('run-unresolved', { blockedQuestionCount: 3 })] })
  const harness = await startHarness({
    agyRuns: {
      'session-A': {
        running: [],
        history: [agyPanelHistoryRow('run-unresolved', { model: 'gemini-unresolved', blockedQuestions: pendingQuestions })],
      },
    },
    todos: { 'session-A': todoSnapshotOf([item]) },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=agy&session=session-A`)
      const row = page.locator('details.easydev-agy-row').filter({ hasText: 'gemini-unresolved' })
      await row.waitFor()
      assert.equal(await row.locator('.easydev-agy-blocked').textContent(), '待决策 3')
      await row.locator('summary').click()
      assert.equal(await row.locator('.easydev-agy-questions > li').count(), 3)
      assert.equal(await row.getByText('待决策问题', { exact: true }).count(), 1)
      assert.equal(await row.getByText('历史待决策问题（已处理）').count(), 0)
      assert.equal(await row.getByText(/已留痕裁决|已由.*续聊收敛/u).count(), 0)
      assert.equal(await row.getByText('已处理', { exact: true }).count(), 0)
    })
  } finally {
    await harness.close()
  }
})

test('agy runs panel: a recorded decision clears the badge and marks the history questions as handled', async () => {
  const item = decisionTodoItem({
    displayState: 'awaiting_review',
    unresolvedDecisionCount: 0,
    decision: { runId: 'run-decided', source: 'user', summary: '用户确认方案 A', resolvedAt: 3_000 },
    runs: [agyPanelTodoRun('run-decided', { blockedQuestionCount: 3 })],
  })
  const harness = await startHarness({
    agyRuns: {
      'session-A': {
        running: [],
        history: [agyPanelHistoryRow('run-decided', { model: 'gemini-decided', blockedQuestions: pendingQuestions })],
      },
    },
    todos: { 'session-A': todoSnapshotOf([item]) },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=agy&session=session-A`)
      const row = page.locator('details.easydev-agy-row').filter({ hasText: 'gemini-decided' })
      await row.waitFor()
      assert.equal(await row.locator('.easydev-agy-blocked').count(), 0, 'a decided round must not keep the 待决策 badge')
      await row.locator('summary').click()
      assert.equal(await row.getByText('历史待决策问题（已处理）', { exact: true }).count(), 1)
      assert.equal(await row.locator('.easydev-agy-questions > li').count(), 3, 'the historical questions stay readable')
      assert.equal(await row.getByText('已留痕裁决（user）', { exact: true }).count(), 1)
      assert.equal(await row.getByText('待决策问题', { exact: true }).count(), 0)
    })
  } finally {
    await harness.close()
  }
})

test('agy runs panel: a clean follow-up round clears the badge and names the converging round', async () => {
  const item = decisionTodoItem({
    displayState: 'awaiting_review',
    unresolvedDecisionCount: 0,
    runs: [
      agyPanelTodoRun('run-round1', { createdAt: 1_000, endedAt: 2_000, blockedQuestionCount: 3 }),
      agyPanelTodoRun('run-round2', { createdAt: 3_000, endedAt: 4_000, round: 2 }),
    ],
  })
  const harness = await startHarness({
    agyRuns: {
      'session-A': {
        running: [],
        history: [
          agyPanelHistoryRow('run-round1', { model: 'gemini-round1', blockedQuestions: pendingQuestions }),
          agyPanelHistoryRow('run-round2', { model: 'gemini-round2', createdAt: 3_000, endedAt: 4_000, round: 2, continuedFrom: 'run-round1' }),
        ],
      },
    },
    todos: { 'session-A': todoSnapshotOf([item]) },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=agy&session=session-A`)
      const round1 = page.locator('details.easydev-agy-row').filter({ hasText: 'gemini-round1' })
      const round2 = page.locator('details.easydev-agy-row').filter({ hasText: 'gemini-round2' })
      await round1.waitFor()
      await round2.waitFor()
      assert.equal(await round1.locator('.easydev-agy-blocked').count(), 0, 'a converged round must not keep the 待决策 badge')
      assert.equal(await round2.locator('.easydev-agy-blocked').count(), 0)
      await round1.locator('summary').click()
      assert.equal(await round1.getByText('历史待决策问题（已处理）', { exact: true }).count(), 1)
      assert.equal(await round1.locator('.easydev-agy-questions > li').count(), 3)
      assert.equal(await round1.getByText('已由第 2 轮续聊收敛', { exact: true }).count(), 1)
      await round2.locator('summary').click()
      assert.equal(await round2.locator('.easydev-agy-questions').count(), 0, 'a clean round renders no history question block')
      assert.equal(await round2.getByText('历史待决策问题（已处理）').count(), 0)
    })
  } finally {
    await harness.close()
  }
})
