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

// The compact audit toolbar rule lives on `.easydev-audit-toolbar--tight`, but
// the todo and agy panels share the bare `.easydev-audit-toolbar` class. They
// render no `title`, so an ellipsized hint would hide text from them: assert
// the base toolbar keeps its wrapping hint and its 32px button.
async function assertSharedToolbarUntouched(page, label) {
  const bar = await page.evaluate(() => {
    const el = document.querySelector('.easydev-audit-toolbar')
    const hint = el?.querySelector('.easydev-section-hint')
    const btn = el?.querySelector('.easydev-btn')
    return el && {
      tight: el.classList.contains('easydev-audit-toolbar--tight'),
      btnHeight: btn?.getBoundingClientRect().height ?? null,
      hintWhiteSpace: hint ? getComputedStyle(hint).whiteSpace : null,
    }
  })
  assert.ok(bar, `${label} must render its toolbar`)
  assert.equal(bar.tight, false, `${label} must keep the bare .easydev-audit-toolbar (no --tight)`)
  assert.equal(bar.btnHeight, 32, `${label} button must keep the base 32px height, not the audit 28px rule`)
  assert.notEqual(bar.hintWhiteSpace, 'nowrap', `${label} hint must stay wrapping, not ellipsized`)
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
      await page.getByText('配置已保存并热更新').first().waitFor()
      assert.equal(harness.getConfig().workflow.defaultDesignRounds, 4)

      await page.reload()
      await designRounds.waitFor()
      assert.equal(await designRounds.inputValue(), '4')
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

test('settings page: update banner puts the copyable update command on its own line', async () => {
  const harness = await startHarness({
    update: { current: '0.34.5', latest: '0.34.6', hasUpdate: true },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=settings`)
      const banner = page.locator('.easydev-alert--warn').filter({ hasText: 'EasyDev 有新版本' })
      await banner.waitFor()
      assert.equal(await banner.locator('code').innerText(), 'dsh plugin --profile desktop exec easydev-update')
      // The command starts on its own line and nothing trails it, so selecting that line copies runnable text.
      const text = (await banner.innerText()).trimEnd()
      assert.match(text, /更新方式不变，在终端运行：\n\s*dsh plugin --profile desktop exec easydev-update$/u)
      const lines = text.split('\n').map(line => line.trim()).filter(Boolean)
      assert.equal(lines.at(-1), 'dsh plugin --profile desktop exec easydev-update')

      // The reminder sits at the very top of the settings tab: first child of
      // `.easydev-page`, above the 模型与运行配置 hero card.
      const placement = await page.evaluate(() => {
        const root = document.querySelector('.easydev-page')
        const bannerEl = [...root.children].find(el => el.matches('.easydev-alert--warn')
          && (el.textContent ?? '').includes('EasyDev 有新版本'))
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

test('context audit panel: switching session clears previous audit snapshot', async () => {
  const harness = await startHarness()
  try {
    await withPage(harness, {}, async page => {
      await page.goto(`${harness.url}/?panel=audit&session=session-A`)
      await page.getByRole('button', { name: '生成审计快照' }).click()
      await page.getByText('12,345').waitFor()

      await page.locator('[data-session="session-B"]').click()
      // Old snapshot is cleared immediately upon session switch.
      assert.equal(await page.getByText('12,345').count(), 0, 'previous session snapshot must be cleared')
      await page.getByRole('button', { name: '生成审计快照' }).waitFor()

      await page.getByRole('button', { name: '生成审计快照' }).click()
      await page.getByText('999').waitFor()
    })
  } finally {
    await harness.close()
  }
})

test('session panel: audit section sorts last and stays pinned to the bottom of the panel', async () => {
  const harness = await startHarness()
  try {
    // The mock panel is 420px tall, so the component publishes a 252px cap
    // (60% of the measured panel height) instead of the old 60dvh (360px).
    await withPage(harness, { viewport: { width: 1280, height: 600 } }, async page => {
      await page.goto(`${harness.url}/?layout=panel&panel=audit&session=session-A`)
      await page.getByRole('button', { name: '生成审计快照' }).waitFor()

      // Pre-snapshot the pinned section must stay a single compact row: the
      // redundant inner header is gone, the long hint ellipsizes on one line
      // (full text stays reachable via `title`), and the toolbar button uses
      // the compact 28px rule. Measured on this mock panel: section 43px
      // (was 98.5px before compaction), hint 18px, button 28px.
      const compact = await page.evaluate(() => {
        const section = document.querySelector('[data-session-panel-section="easydev"]')
        const hint = section.querySelector('.easydev-section-hint')
        const btn = section.querySelector('.easydev-audit-toolbar--tight .easydev-btn')
        return {
          heads: document.querySelectorAll('.easydev-audit-head').length,
          sectionHeight: section.getBoundingClientRect().height,
          hintClientHeight: hint.clientHeight,
          hintScrollWidth: hint.scrollWidth,
          hintClientWidth: hint.clientWidth,
          hintTitle: hint.getAttribute('title'),
          btnHeight: btn.getBoundingClientRect().height,
        }
      })
      assert.equal(compact.heads, 0, 'the redundant inner audit header (上下文审计 / 会话级 · 手动刷新) must be gone')
      assert.ok(
        compact.hintClientHeight <= 20,
        `the audit hint must render on a single line (clientHeight ${compact.hintClientHeight})`,
      )
      assert.ok(
        compact.hintScrollWidth > compact.hintClientWidth,
        `the audit hint must ellipsize instead of wrapping (scrollWidth ${compact.hintScrollWidth} vs clientWidth ${compact.hintClientWidth})`,
      )
      assert.ok(
        compact.hintTitle?.includes('不自动轮询'),
        `the ellipsized audit hint must expose its full text via title (got ${JSON.stringify(compact.hintTitle)})`,
      )
      assert.ok(
        compact.sectionHeight <= 50,
        `the pre-snapshot audit section must stay about half its former 98.5px height (got ${compact.sectionHeight})`,
      )
      assert.ok(
        compact.btnHeight <= 30,
        `the audit toolbar button must use the compact 28px rule, below the 32px base .easydev-btn (got ${compact.btnHeight})`,
      )

      const readLayout = () => page.evaluate(() => {
        const panel = document.querySelector('[data-session-panel]')
        const audit = panel.querySelector('[data-session-panel-section="easydev"]')
        const agy = panel.querySelector('[data-session-panel-section="easydev-agy"]')
        const sections = [...panel.querySelectorAll(':scope > [data-session-panel-section]')]
        const style = getComputedStyle(audit)
        const panelRect = panel.getBoundingClientRect()
        const auditRect = audit.getBoundingClientRect()
        return {
          position: style.position,
          bottom: style.bottom,
          lastSectionId: sections.at(-1)?.dataset.sessionPanelSection,
          panel: {
            top: panelRect.top,
            bottom: panelRect.bottom,
            paddingBottom: parseFloat(getComputedStyle(panel).paddingBottom),
            clientHeight: panel.clientHeight,
            scrollTop: panel.scrollTop,
            maxScroll: panel.scrollHeight - panel.clientHeight,
          },
          audit: {
            top: auditRect.top,
            bottom: auditRect.bottom,
            height: auditRect.height,
            clientHeight: audit.clientHeight,
            scrollHeight: audit.scrollHeight,
            maxHeight: style.maxHeight,
            position: style.position,
          },
          agyBottom: agy.getBoundingClientRect().bottom,
        }
      })

      const atTop = await readLayout()
      assert.equal(atTop.position, 'sticky', 'audit section must use position: sticky')
      assert.equal(atTop.bottom, '0px', 'audit section must pin to bottom: 0')
      assert.equal(atTop.lastSectionId, 'easydev', 'audit section must be the last section of the panel')
      assert.ok(atTop.panel.maxScroll > 0, 'mock panel must scroll for the sticky check to mean anything')
      assert.equal(atTop.panel.scrollTop, 0)
      // A sticky child is clamped to the scroll container's content box, so
      // `bottom: 0` lands on the panel's content bottom (DSH: 6px panel bottom
      // padding stays clear, exactly where a static last section would end).
      const contentBottom = atTop.panel.bottom - atTop.panel.paddingBottom
      assert.ok(
        Math.abs(atTop.audit.bottom - contentBottom) <= 1,
        `audit section must stick to the panel bottom (${atTop.audit.bottom} vs ${contentBottom})`,
      )
      assert.ok(
        atTop.audit.top >= atTop.panel.top - 1,
        `audit section must stay inside the panel view (top ${atTop.audit.top} vs panel ${atTop.panel.top})`,
      )

      await page.evaluate(() => {
        const panel = document.querySelector('[data-session-panel]')
        panel.scrollTop = panel.scrollHeight
      })
      const atBottom = await readLayout()
      assert.ok(atBottom.panel.scrollTop > 0, 'panel must scroll to the bottom')
      assert.ok(
        atBottom.audit.top >= atBottom.panel.top - 1,
        `audit section must stay inside the panel when scrolled to the end (top ${atBottom.audit.top} vs panel ${atBottom.panel.top})`,
      )
      assert.ok(
        atBottom.audit.bottom <= atBottom.panel.bottom + 1,
        `scrolled to the end the audit section must stay visible (bottom ${atBottom.audit.bottom} vs panel ${atBottom.panel.bottom})`,
      )
      assert.ok(
        atBottom.audit.top >= atBottom.agyBottom - 1,
        `audit section must stay last in flow (top ${atBottom.audit.top} vs agy bottom ${atBottom.agyBottom})`,
      )

      await page.getByRole('button', { name: '生成审计快照' }).click()
      await page.getByText('12,345').waitFor()
      const expanded = await readLayout()
      const snapshotToolbar = await page.evaluate(() => {
        const section = document.querySelector('[data-session-panel-section="easydev"]')
        const bar = section.querySelector('.easydev-audit-toolbar')
        const hint = bar.querySelector('.easydev-section-hint')
        return {
          isTight: bar.classList.contains('easydev-audit-toolbar--tight'),
          height: bar.getBoundingClientRect().height,
          hintClientHeight: hint.clientHeight,
          grid: section.querySelectorAll('.easydev-audit-grid').length,
        }
      })
      assert.ok(
        snapshotToolbar.height <= 30,
        `the snapshot toolbar must stay one compact row (height ${snapshotToolbar.height})`,
      )
      assert.equal(snapshotToolbar.isTight, true, 'the snapshot toolbar must opt into the audit-only tight modifier')
      assert.ok(
        snapshotToolbar.hintClientHeight <= 20,
        `the snapshot hint must stay on one line (clientHeight ${snapshotToolbar.hintClientHeight})`,
      )
      assert.ok(snapshotToolbar.grid > 0, 'the snapshot stats grid must still render')
      assert.equal(expanded.audit.position, 'sticky', 'the last section must still be sticky once a snapshot renders')
      assert.ok(
        expanded.audit.height <= Math.round(expanded.panel.clientHeight * 0.6) + 1,
        `audit section (${expanded.audit.height}) must be capped at 60% of the measured panel height (${expanded.panel.clientHeight})`,
      )
      assert.ok(
        expanded.audit.height <= expanded.panel.clientHeight,
        `audit section (${expanded.audit.height}) must never exceed the panel height (${expanded.panel.clientHeight})`,
      )
      assert.ok(
        expanded.audit.scrollHeight > expanded.audit.clientHeight,
        `a tall snapshot must scroll inside the audit section (${expanded.audit.scrollHeight} vs ${expanded.audit.clientHeight})`,
      )
      assert.ok(
        expanded.audit.top >= expanded.panel.top - 1,
        `a tall snapshot must not push the audit section top out of view (top ${expanded.audit.top} vs panel ${expanded.panel.top})`,
      )
    })
  } finally {
    await harness.close()
  }
})

test('session panel: a short panel keeps the whole audit section in view and re-caps it on resize', async () => {
  const harness = await startHarness()
  try {
    await withPage(harness, { viewport: { width: 1280, height: 600 } }, async page => {
      await page.goto(`${harness.url}/?layout=panel&panel=audit&session=session-A`)
      await page.getByRole('button', { name: '生成审计快照' }).waitFor()

      // A tall multi-line composer (or attachments) shrinks the DSH panel well
      // below 60dvh of the viewport; a 240px panel reproduces that. The old
      // viewport-based 360px cap made the section taller than its own scroll
      // container, so scrolled to the panel bottom its title row was clipped
      // above the panel top.
      const setPanelHeight = px => page.evaluate(height => {
        document.querySelector('[data-session-panel]').style.height = `${height}px`
      }, px)
      const waitForCap = expected => page.waitForFunction(want => {
        const section = document.querySelector('[data-session-panel-section="easydev"]')
        return section.style.getPropertyValue('--easydev-audit-max-h') === want
      }, expected)
      const readFit = () => page.evaluate(() => {
        const panel = document.querySelector('[data-session-panel]')
        const audit = panel.querySelector('[data-session-panel-section="easydev"]')
        const p = panel.getBoundingClientRect()
        const a = audit.getBoundingClientRect()
        return {
          panel: {
            top: p.top,
            bottom: p.bottom,
            clientHeight: panel.clientHeight,
            scrollTop: panel.scrollTop,
            maxScroll: panel.scrollHeight - panel.clientHeight,
          },
          audit: {
            top: a.top,
            bottom: a.bottom,
            height: a.height,
            clientHeight: audit.clientHeight,
            scrollHeight: audit.scrollHeight,
          },
        }
      })

      await setPanelHeight(240)
      await waitForCap('144px')
      await page.getByRole('button', { name: '生成审计快照' }).click()
      await page.getByText('12,345').waitFor()

      // Both scroll extremes: a section taller than the panel loses its top at
      // one end and overflows the panel at the other.
      for (const [label, scroll] of [['panel scrolled to top', 0], ['panel scrolled to bottom', null]]) {
        await page.evaluate(to => {
          const panel = document.querySelector('[data-session-panel]')
          panel.scrollTop = to === null ? panel.scrollHeight : to
        }, scroll)
        const fit = await readFit()
        const atBottom = scroll === null
        assert.ok(atBottom ? fit.panel.scrollTop > 0 : fit.panel.scrollTop === 0, `${label}: scroll position must take effect`)
        assert.ok(fit.audit.height <= 144 + 1, `${label}: audit section (${fit.audit.height}) must be capped at 60% of the 240px panel`)
        assert.ok(
          fit.audit.top >= fit.panel.top - 1,
          `${label}: audit section top (${fit.audit.top}) must stay inside the panel (top ${fit.panel.top})`,
        )
        assert.ok(
          fit.audit.bottom <= fit.panel.bottom + 1,
          `${label}: audit section bottom (${fit.audit.bottom}) must stay inside the panel (bottom ${fit.panel.bottom})`,
        )
        assert.ok(
          fit.audit.scrollHeight > fit.audit.clientHeight,
          `${label}: the long snapshot must scroll inside the audit section (${fit.audit.scrollHeight} vs ${fit.audit.clientHeight})`,
        )
      }

      // A taller panel (composer collapsed, larger window) must lift the cap
      // through the ResizeObserver instead of keeping the first measurement.
      await setPanelHeight(320)
      await waitForCap('192px')
      await page.evaluate(() => {
        const panel = document.querySelector('[data-session-panel]')
        panel.scrollTop = panel.scrollHeight
      })
      const grown = await readFit()
      assert.ok(grown.audit.height > 144 + 1, `raising the panel must raise the cap (${grown.audit.height} vs 144)`)
      assert.ok(grown.audit.height <= 320 * 0.6 + 1, `audit section (${grown.audit.height}) must follow the 320px panel cap (192px)`)
      assert.ok(
        grown.audit.height <= grown.panel.clientHeight,
        `audit section (${grown.audit.height}) must fit the grown panel (${grown.panel.clientHeight})`,
      )
      assert.ok(
        grown.audit.top >= grown.panel.top - 1,
        `grown panel: audit section top (${grown.audit.top}) must stay inside the panel (top ${grown.panel.top})`,
      )
      assert.ok(
        grown.audit.bottom <= grown.panel.bottom + 1,
        `grown panel: audit section bottom (${grown.audit.bottom}) must stay inside the panel (bottom ${grown.panel.bottom})`,
      )
    })
  } finally {
    await harness.close()
  }
})

test('session panel: a max-height-only panel (real host shape) keeps a full-size audit cap', async () => {
  const harness = await startHarness()
  try {
    await withPage(harness, { viewport: { width: 1280, height: 600 } }, async page => {
      await page.goto(`${harness.url}/?layout=panel&panel=audit&session=session-A`)
      await page.getByRole('button', { name: '生成审计快照' }).waitFor()

      // DSH's `.panel` only sets max-height (no height), so its clientHeight is
      // content-driven and shrinks to whatever the audit cap allows. A brand new
      // session has no todo/agy rows, so the audit section is the only content:
      // reading clientHeight as the basis fed the cap its own output and parked
      // the snapshot in an 80px sliver.
      await page.evaluate(() => {
        const panel = document.querySelector('[data-session-panel]')
        panel.style.height = 'auto'
        panel.style.maxHeight = '600px'
        for (const id of ['easydev-todo', 'easydev-agy']) {
          panel.querySelector(`[data-session-panel-section="${id}"]`).style.display = 'none'
        }
      })
      const cap = () => page.evaluate(() => {
        const section = document.querySelector('[data-session-panel-section="easydev"]')
        return section.style.getPropertyValue('--easydev-audit-max-h')
      })
      // 60% of the resolved max-height (600px), independent of how short the
      // panel currently is; settles on whatever the observer picks.
      await page.waitForFunction(() => {
        const value = document.querySelector('[data-session-panel-section="easydev"]').style.getPropertyValue('--easydev-audit-max-h')
        return Boolean(value) && value !== '252px'
      })
      assert.equal(await cap(), '360px', 'the cap must follow the resolved max-height (0.6 x 600px), not the content-driven clientHeight')

      await page.getByRole('button', { name: '生成审计快照' }).click()
      await page.getByText('12,345').waitFor()

      const layout = await page.evaluate(() => {
        const panel = document.querySelector('[data-session-panel]')
        const audit = panel.querySelector('[data-session-panel-section="easydev"]')
        const p = panel.getBoundingClientRect()
        const a = audit.getBoundingClientRect()
        return {
          cap: audit.style.getPropertyValue('--easydev-audit-max-h'),
          panel: { top: p.top, bottom: p.bottom, clientHeight: panel.clientHeight },
          audit: {
            top: a.top,
            bottom: a.bottom,
            height: a.height,
            clientHeight: audit.clientHeight,
            scrollHeight: audit.scrollHeight,
          },
        }
      })
      assert.equal(layout.cap, '360px', 'rendering a snapshot must not rewrite the cap from the shrunken panel height')
      assert.ok(
        layout.audit.height > 340 && layout.audit.height <= 361,
        `the tall snapshot must expand to the 360px cap (got ${layout.audit.height}, not an 80px sliver)`,
      )
      assert.ok(
        layout.audit.scrollHeight > layout.audit.clientHeight,
        `the snapshot must scroll inside the audit section (${layout.audit.scrollHeight} vs ${layout.audit.clientHeight})`,
      )
      assert.ok(
        layout.audit.top >= layout.panel.top - 1,
        `audit section top (${layout.audit.top}) must stay inside the panel (top ${layout.panel.top})`,
      )
      assert.ok(
        layout.audit.bottom <= layout.panel.bottom + 1,
        `audit section bottom (${layout.audit.bottom}) must stay inside the panel (bottom ${layout.panel.bottom})`,
      )
      assert.ok(
        layout.panel.clientHeight <= 600,
        `the panel must stay within its own max-height (clientHeight ${layout.panel.clientHeight})`,
      )

      // Shrinking the panel's max-height tightens the cap; growing it back cannot
      // be noticed by ResizeObserver while the panel stays short, so a window
      // resize must lift the cap again instead of leaving it at the tight value.
      await page.evaluate(() => { document.querySelector('[data-session-panel]').style.maxHeight = '240px' })
      await page.waitForFunction(() => document.querySelector('[data-session-panel-section="easydev"]')
        .style.getPropertyValue('--easydev-audit-max-h') === '144px')
      await page.evaluate(() => {
        document.querySelector('[data-session-panel]').style.maxHeight = '600px'
        window.dispatchEvent(new Event('resize'))
      })
      await page.waitForFunction(() => document.querySelector('[data-session-panel-section="easydev"]')
        .style.getPropertyValue('--easydev-audit-max-h') === '360px')
      assert.equal(await cap(), '360px', 'a window resize must lift the cap back after the panel grew roomier')
    })
  } finally {
    await harness.close()
  }
})

test('session panel: an audit section dragged out of last place renders as a plain block', async () => {
  const harness = await startHarness()
  try {
    await withPage(harness, { viewport: { width: 1280, height: 600 } }, async page => {
      await page.goto(`${harness.url}/?layout=panel&panel=audit&session=session-A`)
      await page.getByRole('button', { name: '生成审计快照' }).waitFor()
      await page.getByRole('button', { name: '生成审计快照' }).click()
      await page.getByText('12,345').waitFor()

      // A stored drag order (localStorage dsh.sessionPanel.sectionOrder) can
      // leave a section after the audit one; sticky there would cover that
      // section mid-panel instead of pinning to the bottom.
      await page.evaluate(() => {
        const panel = document.querySelector('[data-session-panel]')
        const trailing = document.createElement('section')
        trailing.className = 'section'
        trailing.dataset.sessionPanelSection = 'zz-last'
        trailing.textContent = '拖到审计区之后的区块'
        panel.appendChild(trailing)
      })
      const layout = await page.evaluate(() => {
        const panel = document.querySelector('[data-session-panel]')
        const audit = panel.querySelector('[data-session-panel-section="easydev"]')
        const style = getComputedStyle(audit)
        return {
          lastSectionId: [...panel.querySelectorAll(':scope > [data-session-panel-section]')].at(-1)?.dataset.sessionPanelSection,
          position: style.position,
          maxHeight: style.maxHeight,
          clientHeight: audit.clientHeight,
          scrollHeight: audit.scrollHeight,
        }
      })
      assert.equal(layout.lastSectionId, 'zz-last', 'the trailing section must come after the audit section')
      assert.notEqual(layout.position, 'sticky', 'a non-last audit section must not stick to the panel bottom')
      assert.equal(layout.position, 'relative', 'a non-last audit section must fall back to the host section positioning')
      assert.equal(layout.maxHeight, 'none', 'a non-last audit section must not be capped by the sticky rule')
      assert.ok(
        layout.clientHeight >= layout.scrollHeight,
        `an uncapped audit section must not scroll internally (${layout.scrollHeight} vs ${layout.clientHeight})`,
      )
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

test('todo progress panel: idle panel picks up a newly initialized todo list within one 5s poll and renders failure badge', async () => {
  const harness = await startHarness()
  try {
    await withPage(harness, {}, async page => {
      await page.clock.install()
      await page.goto(`${harness.url}/?panel=todo&session=session-A`)
      await page.getByText('暂无任务清单').waitFor()
      await assertSharedToolbarUntouched(page, 'todo progress panel')
      const callsBeforeInit = harness.getTodoCalls().length

      harness.setTodoSnapshot('session-A', {
        version: 1,
        nextSeq: 3,
        updatedAt: Date.now(),
        items: [
          {
            id: 't1',
            title: '完成后端核心实现',
            status: 'done',
            displayState: 'done',
            note: '单测全绿',
            updatedAt: Date.now(),
            activeRunCount: 0,
            latestRunStatus: 'completed',
            hasFailedRuns: false,
            stale: false,
            runs: [],
          },
          {
            id: 't2',
            title: '并行开发与复审',
            status: 'in_progress',
            displayState: 'awaiting_review',
            note: '',
            updatedAt: Date.now(),
            activeRunCount: 0,
            latestRunStatus: 'completed',
            hasFailedRuns: true,
            stale: false,
            runs: [
              { id: 'c-fail', provider: 'dsh_subagent', role: 'dev', status: 'failed', createdAt: 1000, updatedAt: 2000, errorCode: 'boom' },
              { id: 'c-ok', provider: 'agy', role: 'review', status: 'completed', createdAt: 3000, updatedAt: 4000, round: 2 },
            ],
          },
        ],
        summary: { total: 2, pending: 0, inProgress: 1, blocked: 0, done: 1, skipped: 0, activeRuns: 0, failedItems: 1 },
      })

      const pollResponse = page.waitForResponse(
        res => res.url().endsWith('/rpc') && (res.request().postData() ?? '').includes('"todo/get"'),
      )
      await Promise.all([pollResponse, page.clock.runFor(5100)])

      await page.getByText('进度 1/2（50%）').waitFor()
      const bar = page.getByRole('progressbar', { name: '任务完成进度' })
      await bar.waitFor()
      assert.equal(await bar.getAttribute('aria-valuenow'), '50')
      await page.getByText('并行开发与复审').waitFor()
      await page.getByText('含失败分片').waitFor()
      assert.ok(harness.getTodoCalls().length > callsBeforeInit, 'empty todo panel must keep polling for newly initialized lists')
    })
  } finally {
    await harness.close()
  }
})

test('todo progress panel: pauses polling while hidden, refreshes on return, and switches session cleanly', async () => {
  const harness = await startHarness({
    todos: {
      'session-A': {
        version: 1,
        nextSeq: 2,
        updatedAt: Date.now(),
        items: [
          {
            id: 't1',
            title: '会话 A 的任务',
            status: 'in_progress',
            displayState: 'in_progress',
            note: '',
            updatedAt: Date.now(),
            activeRunCount: 0,
            latestRunStatus: null,
            hasFailedRuns: false,
            stale: false,
            runs: [],
          },
        ],
        summary: { total: 1, pending: 0, inProgress: 1, blocked: 0, done: 0, skipped: 0, activeRuns: 0, failedItems: 0 },
      },
    },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.clock.install()
      await page.goto(`${harness.url}/?panel=todo&session=session-A`)
      await page.getByText('会话 A 的任务').waitFor()

      const setHidden = hidden => page.evaluate(value => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => value })
        document.dispatchEvent(new Event('visibilitychange'))
      }, hidden)

      await setHidden(true)
      const callsWhileHidden = harness.getTodoCalls().length
      await page.clock.runFor(16000)
      assert.equal(harness.getTodoCalls().length, callsWhileHidden, 'no todo/get poll may fire while hidden')

      const resume = page.waitForResponse(
        res => res.url().endsWith('/rpc') && (res.request().postData() ?? '').includes('"todo/get"'),
      )
      await Promise.all([resume, setHidden(false)])
      await page.clock.runFor(200)
      assert.equal(harness.getTodoCalls().length, callsWhileHidden + 1, 'returning to the page refreshes todo immediately')

      // Switch to session-B (empty todo list) and verify session-A items disappear.
      const switchRes = page.waitForResponse(
        res => res.url().endsWith('/rpc') && (res.request().postData() ?? '').includes('"todo/get"'),
      )
      await Promise.all([switchRes, page.locator('[data-session="session-B"]').click()])
      await page.getByText('暂无任务清单').waitFor()
      assert.equal(await page.getByText('会话 A 的任务').count(), 0, 'previous session todo items must not leak after switching sessions')
    })
  } finally {
    await harness.close()
  }
})

test('todo progress panel: renders running and stale states, and manual refresh re-fetches the snapshot', async () => {
  const now = Date.now()
  const harness = await startHarness({
    todos: {
      'session-A': {
        version: 2,
        nextSeq: 2,
        updatedAt: now,
        items: [
          {
            id: 't1',
            title: '等待并行分片',
            status: 'in_progress',
            displayState: 'running',
            note: '',
            updatedAt: now,
            activeRunCount: 1,
            latestRunStatus: 'running',
            hasFailedRuns: false,
            stale: true,
            runs: [
              { id: 'run-2', provider: 'agy', role: 'dev', status: 'running', createdAt: now, updatedAt: now, round: 2 },
            ],
          },
        ],
        summary: { total: 1, pending: 0, inProgress: 1, blocked: 0, done: 0, skipped: 0, activeRuns: 1, failedItems: 0 },
      },
    },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.clock.install()
      await page.goto(`${harness.url}/?panel=todo&session=session-A`)
      await page.getByText('等待并行分片').waitFor()
      assert.equal(await page.getByRole('img', { name: '分片运行中' }).count(), 1)
      assert.equal(await page.getByText('可能未同步').count(), 1)
      assert.equal(await page.getByText('在途分片 1').count(), 1)
      assert.equal(await page.getByText('开发 · agy · 运行中 · R2').count(), 1)
      const callsBeforeRefresh = harness.getTodoCalls().length

      harness.setTodoSnapshot('session-A', {
        version: 3,
        nextSeq: 2,
        updatedAt: Date.now(),
        items: [
          {
            id: 't1',
            title: '分片通过验收',
            status: 'done',
            displayState: 'done',
            note: '',
            updatedAt: Date.now(),
            activeRunCount: 0,
            latestRunStatus: 'completed',
            hasFailedRuns: false,
            stale: false,
            runs: [
              { id: 'run-2', provider: 'agy', role: 'dev', status: 'completed', createdAt: now, updatedAt: now, round: 2 },
            ],
          },
        ],
        summary: { total: 1, pending: 0, inProgress: 0, blocked: 0, done: 1, skipped: 0, activeRuns: 0, failedItems: 0 },
      })
      const refreshResponse = page.waitForResponse(
        res => res.url().endsWith('/rpc') && (res.request().postData() ?? '').includes('"todo/get"'),
      )
      await Promise.all([refreshResponse, page.getByRole('button', { name: '刷新' }).click()])
      await page.getByText('分片通过验收').waitFor()
      assert.equal(harness.getTodoCalls().length, callsBeforeRefresh + 1, 'manual refresh must trigger exactly one extra todo/get')
      const bar = page.getByRole('progressbar', { name: '任务完成进度' })
      assert.equal(await bar.getAttribute('aria-valuenow'), '100')
      assert.equal(await page.getByText('可能未同步').count(), 0)
      assert.equal(await page.getByText('无在途分片').count(), 1)
    })
  } finally {
    await harness.close()
  }
})

test('todo progress panel: surfaces RPC errors without dropping the snapshot and renders the source-unavailable state', async () => {
  const harness = await startHarness({
    todos: {
      'session-A': {
        version: 1,
        nextSeq: 2,
        updatedAt: Date.now(),
        items: [
          {
            id: 't1',
            title: '保留的任务',
            status: 'in_progress',
            displayState: 'in_progress',
            note: '',
            updatedAt: Date.now(),
            activeRunCount: 0,
            latestRunStatus: null,
            hasFailedRuns: false,
            stale: false,
            runs: [],
          },
        ],
        summary: { total: 1, pending: 0, inProgress: 1, blocked: 0, done: 0, skipped: 0, activeRuns: 0, failedItems: 0 },
      },
    },
  })
  try {
    await withPage(harness, {}, async page => {
      await page.clock.install()
      await page.goto(`${harness.url}/?panel=todo&session=session-A`)
      await page.getByText('保留的任务').waitFor()

      harness.setRpcFault(async method => {
        if (method !== 'todo/get') return null
        return { response: { ok: false, error: { code: 'easydev/request-failed', message: 'todo/get exploded' } } }
      })
      const failedCall = page.waitForResponse(
        res => res.url().endsWith('/rpc') && (res.request().postData() ?? '').includes('"todo/get"'),
      )
      await Promise.all([failedCall, page.getByRole('button', { name: '刷新' }).click()])
      await page.getByRole('alert').getByText('todo/get exploded').waitFor()
      assert.equal(await page.getByRole('alert').count(), 1)
      assert.equal(await page.getByText('保留的任务').count(), 1, 'existing snapshot must stay visible after a failed refresh')

      harness.setRpcFault(async method => {
        if (method !== 'todo/get') return null
        return {
          response: {
            ok: true,
            value: {
              sessionId: 'session-A',
              available: false,
              version: 0,
              nextSeq: 1,
              updatedAt: null,
              items: [],
              summary: { total: 0, pending: 0, inProgress: 0, blocked: 0, done: 0, skipped: 0, activeRuns: 0, failedItems: 0 },
            },
          },
        }
      })
      const unavailableCall = page.waitForResponse(
        res => res.url().endsWith('/rpc') && (res.request().postData() ?? '').includes('"todo/get"'),
      )
      await Promise.all([unavailableCall, page.getByRole('button', { name: '刷新' }).click()])
      await page.getByText('任务进度源不可用（预设未加载或正在重载）。').waitFor()
      assert.equal(await page.getByRole('alert').count(), 0, 'a successful refresh clears the previous error alert')
      assert.equal(await page.getByText('保留的任务').count(), 0)
      assert.equal(await page.getByText('暂无任务清单').count(), 0, 'unavailable state must not fall through to the empty-list copy')
    })
  } finally {
    await harness.close()
  }
})
