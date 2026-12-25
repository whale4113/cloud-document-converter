import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  chromium,
  expect,
  test,
  type BrowserContext,
  type Page,
  type Route,
} from '@playwright/test'

/**
 * Drives the real built extension's Batch Download page against a synthetic
 * Feishu wiki served by request interception. No Feishu account is used.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url))
const extensionPath = path.resolve(dirname, '../.cache/extension')
const ORIGIN = 'https://e2e.feishu.cn'
const ROOT_URL = `${ORIGIN}/wiki/ROOT`
const SPACE = '7000000000000000001'

interface FakePage {
  title: string
  children?: string[]
}

const makeWiki = (): Partial<Record<string, FakePage>> => ({
  ROOT: { title: 'Handbook', children: ['A', 'B'] },
  A: { title: '1. Basics', children: ['A1', 'A2'] },
  A1: { title: '1.1 Tokens' },
  A2: { title: '1.2 Attention' },
  B: { title: '2. Training' },
  EXTRA: { title: 'Appendix', children: ['EXTRA1'] },
  EXTRA1: { title: 'Appendix notes' },
})

interface Harness {
  context: BrowserContext
  page: Page
  wiki: Partial<Record<string, FakePage>>
  apiCalls: { fromExtension: number; fromTab: number }
  space: { roots: string[]; incomplete: boolean }
  cleanup: () => Promise<void>
}

/**
 * @param cookiesOnlyInTab When true, API calls made directly by the extension
 *   page get a login page (as if the session cookie were not sent), so the
 *   page must fall back to fetching inside a Feishu tab.
 */
async function launch(
  cookiesOnlyInTab = false,
  options: {
    theme?: 'light' | 'dark'
    locale?: 'en-US' | 'zh-CN'
    viewport?: { width: number; height: number }
    openLogs?: boolean
  } = {},
): Promise<Harness> {
  const userDataDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'cdc-e2e-wiki-refresh-'),
  )
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    // Optional: point at a locally cached Chromium when the pinned one is missing.
    executablePath: process.env['CDC_E2E_CHROMIUM_PATH'],
    headless: true,
    viewport: options.viewport ?? { width: 1360, height: 960 },
    colorScheme: options.theme ?? 'light',
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  })
  const wiki = makeWiki()
  const apiCalls = { fromExtension: 0, fromTab: 0 }
  const space = { roots: ['ROOT', 'EXTRA'], incomplete: false }

  await context.route(
    /^https:\/\/[^/]+\.feishu\.cn\//,
    async (route: Route) => {
      const request = route.request()
      const url = new URL(request.url())
      let frameUrl = ''
      try {
        frameUrl = request.frame().url()
      } catch {
        // service-worker requests have no frame
      }
      const fromExtension = frameUrl.startsWith('chrome-extension://')

      if (url.pathname.startsWith('/space/api/wiki/v2/tree/')) {
        if (fromExtension) apiCalls.fromExtension++
        else apiCalls.fromTab++
        if (cookiesOnlyInTab && fromExtension) {
          await route.fulfill({
            contentType: 'text/html',
            body: '<html>login</html>',
          })
          return
        }
        const token = url.searchParams.get('wiki_token') ?? ''
        const node = wiki[token]
        if (!node && token) {
          await route.fulfill({
            contentType: 'application/json',
            body: JSON.stringify({ code: 920004012, msg: 'no permission' }),
          })
          return
        }
        const body =
          !token && url.pathname.endsWith('/get_info/')
            ? {
                code: 0,
                data: {
                  tree: {
                    root_list: space.incomplete ? undefined : space.roots,
                    nodes: Object.fromEntries(
                      space.roots.map(t => [
                        t,
                        {
                          wiki_token: t,
                          title: wiki[t]?.title,
                          space_id: SPACE,
                          has_child: Boolean(wiki[t]?.children?.length),
                          obj_type: 22,
                        },
                      ]),
                    ),
                  },
                },
              }
            : url.pathname.endsWith('/get_info/')
              ? {
                  code: 0,
                  data: {
                    tree: {
                      nodes: {
                        [token]: {
                          title: node?.title,
                          space_id: SPACE,
                          has_child: Boolean(node?.children?.length),
                        },
                      },
                    },
                  },
                }
              : {
                  code: 0,
                  data: {
                    [token]: (node?.children ?? []).map((t, i) => ({
                      wiki_token: t,
                      title: wiki[t]?.title,
                      sort_id: i + 1,
                      has_child: Boolean(wiki[t]?.children?.length),
                      obj_type: 22,
                    })),
                  },
                }
        await route.fulfill({
          contentType: 'application/json',
          headers: fromExtension
            ? {
                'access-control-allow-origin':
                  request.headers()['origin'] ?? '*',
                'access-control-allow-credentials': 'true',
              }
            : {},
          body: JSON.stringify(body),
        })
        return
      }
      if (url.pathname.startsWith('/wiki/')) {
        await route.fulfill({
          contentType: 'text/html',
          body: '<html><title>wiki</title><body>wiki</body></html>',
        })
        return
      }
      await route.fulfill({ status: 404, body: '' })
    },
  )

  let serviceWorker = context.serviceWorkers().at(0)
  serviceWorker ??= await context.waitForEvent('serviceworker')
  const extensionId = new URL(serviceWorker.url()).host
  await serviceWorker.evaluate(
    async settings => {
      const extension = globalThis as unknown as {
        chrome: {
          storage: {
            sync: { set: (items: Record<string, unknown>) => Promise<void> }
          }
        }
      }
      await extension.chrome.storage.sync.set(settings)
    },
    {
      'general.theme': options.theme ?? 'light',
      'general.locale': options.locale ?? 'en-US',
    },
  )
  // An open (stubbed) Feishu tab, so the tab fallback reuses it. Tabs opened
  // by the extension itself would bypass request interception and load the
  // real site, so the test never lets the fetcher open its own tab.
  const feishuTab = await context.newPage()
  await feishuTab.goto(ROOT_URL)
  const page = await context.newPage()
  await page.goto(`chrome-extension://${extensionId}/pages/batch-download.html`)
  // Existing refresh cases inspect log entries; UI cases verify the default
  // collapsed state separately.
  if (options.openLogs !== false)
    await page.getByTestId('process-logs').locator('summary').click()

  return {
    context,
    page,
    wiki,
    apiCalls,
    space,
    cleanup: async () => {
      await context.close()
      await fs.rm(userDataDir, { recursive: true, force: true })
    },
  }
}

const urlInput = (page: Page) =>
  page.getByPlaceholder('https://xxx.feishu.cn/wiki/...')

async function enableAutoRefresh(page: Page) {
  const advanced = page.locator('.advanced-options')
  if ((await advanced.getAttribute('open')) === null)
    await advanced.locator('summary').click()
  const toggle = page.getByTestId('refresh-before-run')
  if ((await toggle.getAttribute('aria-checked')) !== 'true')
    await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', 'true')
}

const scopeTitle = (scope: string) =>
  scope === 'space' ? 'Entire knowledge space' : 'Current page and subpages'

async function selectScope(page: Page, scope: string) {
  await page.getByTestId('refresh-scope').click()
  await page
    .getByRole('option', { name: scopeTitle(scope), exact: true })
    .click()
}

/** Hold the last child-list response so cancellation happens during a request. */
async function holdLastRequest(
  context: BrowserContext,
  heldToken = 'A',
  endpoint = 'get_node_child',
) {
  let announce!: () => void
  let release!: () => void
  let finish!: () => void
  const requested = new Promise<void>(resolve => (announce = resolve))
  const gate = new Promise<void>(resolve => (release = resolve))
  const completed = new Promise<void>(resolve => (finish = resolve))
  await context.route(
    `**/space/api/wiki/v2/tree/${endpoint}/**`,
    async route => {
      const token = new URL(route.request().url()).searchParams.get(
        'wiki_token',
      )
      if ((token ?? '') !== heldToken) {
        await route.fallback()
        return
      }
      announce()
      await gate
      try {
        await route.fallback()
      } finally {
        finish()
      }
    },
  )
  return { requested, release, completed }
}

test('refresh now previews the wiki, applies it, and remembers the wiki', async () => {
  const h = await launch()
  try {
    const { page } = h
    await expect(page.getByTestId('refresh-scope')).toHaveText(
      scopeTitle('subtree'),
    )
    await urlInput(page).fill(ROOT_URL)
    await page.getByTestId('refresh-now').click()

    const preview = page.getByTestId('refresh-preview')
    await expect(preview).toBeVisible()
    await expect(preview).toContainText('0 → 5 pages: 5 added')
    await expect(preview).toContainText('+ 1.1 Tokens  [1. Basics]')

    await page.getByTestId('refresh-apply').click()
    await expect(preview).toBeHidden()
    await expect(page.getByText('000 - Handbook')).toBeVisible()
    await expect(
      page.getByText('Applied refreshed tree: 5 files'),
    ).toBeVisible()

    // The direct (extension page) path worked, so no tab was needed.
    expect(h.apiCalls.fromExtension).toBeGreaterThan(0)
    expect(h.apiCalls.fromTab).toBe(0)

    // Settings and tree survive a reload.
    await page.reload()
    await expect(urlInput(page)).toHaveValue(ROOT_URL)
    await expect(page.getByTestId('refresh-scope')).toHaveText(
      scopeTitle('subtree'),
    )
    await expect(page.getByText('000 - Handbook')).toBeVisible()
  } finally {
    await h.cleanup()
  }
})

test('whole-space refresh from a leaf previews all roots once and remembers the scope', async () => {
  const h = await launch()
  try {
    const { page } = h
    const scope = page.getByTestId('refresh-scope')
    await urlInput(page).fill(`${ORIGIN}/wiki/A1`)
    await selectScope(page, 'space')
    await page.getByTestId('refresh-now').click()
    const preview = page.getByTestId('refresh-preview')
    await expect(preview).toContainText('Entire knowledge space')
    await expect(preview).toContainText('0 → 7 pages: 7 added')
    await expect(preview).toContainText('+ Appendix notes  [Appendix]')
    await expect(page.getByText('Read 7 pages from Feishu')).toBeVisible()
    await page.getByTestId('refresh-apply').click()
    await page.getByRole('button', { name: 'Expand', exact: true }).click()
    await expect(
      page.getByText('000 - Handbook', { exact: true }),
    ).toBeVisible()
    await expect(
      page.getByText('005 - Appendix', { exact: true }),
    ).toBeVisible()
    // The input leaf is not inserted at the beginning a second time.
    await expect(
      page.getByText('002 - 1.1 Tokens', { exact: true }),
    ).toHaveCount(1)
    await expect(
      page.getByText('Applied refreshed tree: 7 files'),
    ).toBeVisible()
    await page.reload()
    await expect(urlInput(page)).toHaveValue(`${ORIGIN}/wiki/A1`)
    await expect(scope).toHaveText(scopeTitle('space'))
  } finally {
    await h.cleanup()
  }
})

test('changing scope discards the old preview and refreshes with the new scope', async () => {
  const h = await launch()
  try {
    const { page } = h
    await urlInput(page).fill(`${ORIGIN}/wiki/A1`)
    await page.getByTestId('refresh-now').click()
    await expect(page.getByTestId('refresh-preview')).toContainText('1 added')
    await selectScope(page, 'space')
    await expect(page.getByTestId('refresh-preview')).toBeHidden()
    await page.getByTestId('refresh-now').click()
    await expect(page.getByTestId('refresh-preview')).toContainText('7 added')
    await selectScope(page, 'subtree')
    await expect(page.getByTestId('refresh-preview')).toBeHidden()
    await page.getByTestId('refresh-now').click()
    await expect(page.getByTestId('refresh-preview')).toContainText('1 added')
  } finally {
    await h.cleanup()
  }
})

test('restores the parsing scope saved for each input page', async () => {
  const h = await launch()
  try {
    const { page } = h
    const scope = page.getByTestId('refresh-scope')
    await urlInput(page).fill(`${ORIGIN}/wiki/A1`)
    await selectScope(page, 'space')
    await urlInput(page).fill(ROOT_URL)
    await selectScope(page, 'subtree')
    await urlInput(page).fill(`${ORIGIN}/wiki/A1`)
    await expect(scope).toHaveText(scopeTitle('space'))
    await urlInput(page).fill(ROOT_URL)
    await expect(scope).toHaveText(scopeTitle('subtree'))
  } finally {
    await h.cleanup()
  }
})

test('whole-space section filters retain numbering and exclude duplicate lead pages', async () => {
  const h = await launch()
  try {
    const { page, wiki } = h
    h.space.roots = ['A', 'B', 'C']
    wiki['C'] = { title: '3. Serving' }
    await urlInput(page).fill(`${ORIGIN}/wiki/A1`)
    await selectScope(page, 'space')
    await page.getByText('Advanced options', { exact: true }).click()
    await page
      .getByRole('textbox', { name: 'Pages to place first' })
      .fill('A1 = Already in space\nINTRO = Introduction')
    await page.getByPlaceholder('1.\n2.').fill('1.\n3.')
    await page.getByTestId('refresh-now').click()
    await expect(page.getByTestId('refresh-preview')).toContainText('4 added')
    await page.getByTestId('refresh-apply').click()
    await page.getByRole('button', { name: 'Expand', exact: true }).click()
    await expect(
      page.getByText('001 - 1. Basics', { exact: true }),
    ).toBeVisible()
    await expect(
      page.getByText('005 - 3. Serving', { exact: true }),
    ).toBeVisible()
    await expect(
      page.getByText('002 - 1.1 Tokens', { exact: true }),
    ).toHaveCount(1)
    await expect(
      page.getByText('004 - 2. Training', { exact: true }),
    ).toHaveCount(0)
  } finally {
    await h.cleanup()
  }
})

test('legacy settings without scope still refresh only the input page subtree', async () => {
  const h = await launch()
  try {
    const { page } = h
    await page.evaluate(async rootUrl => {
      const extension = globalThis as unknown as {
        chrome: {
          storage: {
            local: { set: (items: Record<string, unknown>) => Promise<void> }
          }
        }
      }
      await extension.chrome.storage.local.set({
        batch_download_wiki_refresh: {
          lastRoot: 'A1',
          byRoot: {
            A1: {
              rootUrl,
              beforeEachRun: false,
              leads: '',
              renames: '',
              only: '',
              numbering: true,
            },
          },
        },
      })
    }, `${ORIGIN}/wiki/A1`)
    await page.reload()
    await expect(page.getByTestId('refresh-scope')).toHaveText(
      scopeTitle('subtree'),
    )
    await expect(urlInput(page)).toHaveValue(`${ORIGIN}/wiki/A1`)
    await page.getByTestId('refresh-now').click()
    await expect(page.getByTestId('refresh-preview')).toContainText('1 added')
  } finally {
    await h.cleanup()
  }
})

test('incomplete space roots preserve the old tree and prevent automatic export', async () => {
  const h = await launch()
  try {
    const { page } = h
    await urlInput(page).fill(ROOT_URL)
    await page.getByTestId('refresh-now').click()
    await page.getByTestId('refresh-apply').click()
    await selectScope(page, 'space')
    await enableAutoRefresh(page)
    h.space.incomplete = true
    await page.getByRole('button', { name: 'Export ZIP' }).click()
    await expect(page.getByTestId('refresh-error')).toContainText(
      'Wiki refresh failed',
    )
    await expect(
      page.getByText('000 - Handbook', { exact: true }),
    ).toBeVisible()
    await expect(page.getByTestId('refresh-preview')).toBeHidden()
    await expect(page.getByRole('button', { name: 'Pause' })).toHaveCount(0)
  } finally {
    await h.cleanup()
  }
})

test('whole-space refresh uses the existing authenticated tab fallback', async () => {
  const h = await launch(true)
  try {
    const { page } = h
    await urlInput(page).fill(`${ORIGIN}/wiki/A1`)
    await selectScope(page, 'space')
    await page.getByTestId('refresh-now').click()
    await expect(page.getByTestId('refresh-preview')).toContainText('7 added')
    await expect(page.getByText('(via tab)')).toBeVisible()
    expect(h.apiCalls.fromTab).toBeGreaterThan(0)
  } finally {
    await h.cleanup()
  }
})

test('refresh before export waits for a decision when the wiki changed', async () => {
  const h = await launch()
  try {
    const { page, wiki } = h
    await urlInput(page).fill(ROOT_URL)
    await page.getByTestId('refresh-now').click()
    await page.getByTestId('refresh-apply').click()
    await enableAutoRefresh(page)

    // Feishu renames a page after the tree was built.
    wiki['A2'] = { title: '1.2 Self-Attention' }

    const exportButton = page.getByRole('button', { name: 'Export ZIP' })
    await exportButton.click()
    const preview = page.getByTestId('refresh-preview')
    await expect(preview).toContainText('1 renamed')
    await expect(preview).toContainText(
      '~ 1.2 Attention  →  1.2 Self-Attention',
    )
    await expect(page.getByTestId('refresh-scope')).toBeDisabled()

    // Cancel: no run starts and the tree is unchanged.
    await page.getByRole('button', { name: 'Cancel export' }).click()
    await expect(preview).toBeHidden()
    await expect(page.getByRole('button', { name: 'Pause' })).toHaveCount(0)
    await expect(exportButton).toBeEnabled()

    // Apply and export: the new tree is applied and the run starts.
    await exportButton.click()
    await page.getByRole('button', { name: 'Apply and export' }).click()
    await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible()
    await expect(
      page.getByText('Applied refreshed tree: 5 files'),
    ).toBeVisible()
    // Refreshing is locked while the run is active.
    await expect(page.getByTestId('refresh-now')).toBeDisabled()
    await expect(page.getByTestId('refresh-scope')).toBeDisabled()
  } finally {
    await h.cleanup()
  }
})

test('refresh before export starts at once when nothing changed', async () => {
  const h = await launch()
  try {
    const { page } = h
    await urlInput(page).fill(ROOT_URL)
    await page.getByTestId('refresh-now').click()
    await page.getByTestId('refresh-apply').click()
    await enableAutoRefresh(page)

    await page.getByRole('button', { name: 'Export ZIP' }).click()
    await expect(page.getByTestId('refresh-preview')).toBeHidden()
    await expect(
      page.getByText('The wiki matches the current tree.'),
    ).toBeVisible()
    await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible()
  } finally {
    await h.cleanup()
  }
})

test('a failed walk leaves the tree untouched and does not export', async () => {
  const h = await launch()
  try {
    const { page, wiki } = h
    await urlInput(page).fill(ROOT_URL)
    await page.getByTestId('refresh-now').click()
    await page.getByTestId('refresh-apply').click()
    await enableAutoRefresh(page)

    // The root page disappears from the wiki: get_info returns no node.
    delete wiki['ROOT']
    await page.getByRole('button', { name: 'Export ZIP' }).click()
    await expect(page.getByTestId('refresh-error')).toContainText(
      'Wiki refresh failed',
      {
        timeout: 40_000,
      },
    )
    await expect(page.getByRole('button', { name: 'Pause' })).toHaveCount(0)
    await expect(page.getByText('000 - Handbook')).toBeVisible()
  } finally {
    await h.cleanup()
  }
})

test('falls back to fetching inside a Feishu tab when cookies are not sent', async () => {
  const h = await launch(true)
  try {
    const { page, context } = h
    const pagesBefore = context.pages().length
    await urlInput(page).fill(ROOT_URL)
    await page.getByTestId('refresh-now').click()
    await expect(page.getByTestId('refresh-preview')).toContainText('5 added', {
      timeout: 40_000,
    })
    await expect(page.getByText('(via tab)')).toBeVisible()
    expect(h.apiCalls.fromTab).toBeGreaterThan(0)
    // It reused the open Feishu tab and left it open.
    expect(context.pages().length).toBe(pagesBefore)
    await page.getByTestId('refresh-apply').click()
    await expect(page.getByText('000 - Handbook')).toBeVisible()
  } finally {
    await h.cleanup()
  }
})

test('applies non-adjacent sections with their original numbers', async () => {
  const h = await launch()
  try {
    const { page, wiki } = h
    wiki['ROOT'] = { title: 'Handbook', children: ['A', 'B', 'C'] }
    wiki['C'] = { title: '3. Serving' }
    await urlInput(page).fill(ROOT_URL)
    await page.getByText('Advanced options', { exact: true }).click()
    await page.getByPlaceholder('1.\n2.').fill('1.\n3.')
    await page.getByTestId('refresh-now').click()
    await expect(page.getByTestId('refresh-preview')).toContainText(
      '0 → 4 pages: 4 added',
    )
    await expect(page.getByTestId('refresh-apply')).toBeEnabled()
    await page.getByTestId('refresh-apply').click()
    await expect(
      page.getByText('001 - 1. Basics', { exact: true }),
    ).toBeVisible()
    await expect(
      page.getByText('005 - 3. Serving', { exact: true }),
    ).toBeVisible()
    await expect(
      page.getByText('004 - 2. Training', { exact: true }),
    ).toHaveCount(0)
    await expect(page.getByText('000 - Handbook', { exact: true })).toHaveCount(
      0,
    )
  } finally {
    await h.cleanup()
  }
})

test('invalidates a manual preview before exporting the current tree', async () => {
  const h = await launch()
  try {
    const { page, wiki } = h
    await urlInput(page).fill(ROOT_URL)
    await page.getByTestId('refresh-now').click()
    await page.getByTestId('refresh-apply').click()
    wiki['B'] = { title: '2. Changed' }
    await page.getByTestId('refresh-now').click()
    await expect(page.getByTestId('refresh-preview')).toContainText('1 renamed')

    // Automatic refresh is off: exporting must invalidate the old snapshot.
    await page.getByRole('button', { name: 'Export ZIP' }).click()
    await expect(
      page.getByRole('button', { name: 'Pause', exact: true }),
    ).toBeVisible()
    await expect(page.getByTestId('refresh-preview')).toBeHidden()
    await expect(page.getByTestId('refresh-apply')).toHaveCount(0)
    await expect(
      page.getByText('004 - 2. Training', { exact: true }),
    ).toBeVisible()
    await expect(
      page.getByText('004 - 2. Changed', { exact: true }),
    ).toHaveCount(0)
    await page.getByRole('button', { name: 'Pause', exact: true }).click()
    await expect(page.getByTestId('refresh-now')).toBeDisabled()
    await expect(page.getByTestId('refresh-preview')).toBeHidden()
  } finally {
    await h.cleanup()
  }
})

for (const scope of ['subtree', 'space']) {
  for (const cookiesOnlyInTab of [false, true]) {
    test(`cancels ${scope} automatic refresh during the last ${cookiesOnlyInTab ? 'tab' : 'direct'} request without exporting`, async () => {
      const h = await launch(cookiesOnlyInTab)
      let held: Awaited<ReturnType<typeof holdLastRequest>> | undefined
      try {
        const { page } = h
        await urlInput(page).fill(ROOT_URL)
        await selectScope(page, scope)
        await page.getByTestId('refresh-now').click()
        await page.getByTestId('refresh-apply').click()
        await enableAutoRefresh(page)
        held = await holdLastRequest(
          h.context,
          scope === 'space' ? 'EXTRA' : 'A',
        )

        const exportButton = page.getByRole('button', { name: 'Export ZIP' })
        await exportButton.click()
        await held.requested
        await expect(page.getByTestId('refresh-scope')).toBeDisabled()
        await page.getByRole('button', { name: 'Cancel', exact: true }).click()
        // Cancellation must complete while the response is still withheld.
        await expect(exportButton).toBeEnabled()
        await expect(
          page.getByText(
            'Wiki refresh cancelled; the current tree is unchanged.',
            { exact: true },
          ),
        ).toBeVisible()
        await expect(
          page.getByRole('button', { name: 'Pause', exact: true }),
        ).toHaveCount(0)
        await expect(page.getByTestId('refresh-preview')).toBeHidden()

        held.release()
        await held.completed
        await expect(
          page.getByRole('button', { name: 'Pause', exact: true }),
        ).toHaveCount(0)
        await expect(page.getByTestId('refresh-preview')).toBeHidden()
        await expect(
          page.getByText('000 - Handbook', { exact: true }),
        ).toBeVisible()
        await expect(
          page.getByText('The wiki matches the current tree.', { exact: true }),
        ).toHaveCount(0)
      } finally {
        held?.release()
        await h.cleanup()
      }
    })
  }
}

test('cancels while reading space roots without producing a partial preview', async () => {
  const h = await launch()
  let held: Awaited<ReturnType<typeof holdLastRequest>> | undefined
  try {
    const { page } = h
    await urlInput(page).fill(`${ORIGIN}/wiki/A1`)
    await selectScope(page, 'space')
    held = await holdLastRequest(h.context, '', 'get_info')
    await page.getByTestId('refresh-now').click()
    await held.requested
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(page.getByTestId('refresh-now')).toBeEnabled()
    await expect(page.getByTestId('refresh-scope')).toBeEnabled()
    held.release()
    await held.completed
    await expect(page.getByTestId('refresh-preview')).toBeHidden()
  } finally {
    held?.release()
    await h.cleanup()
  }
})

test('does not start export while a manual refresh is still reading the wiki', async () => {
  const h = await launch()
  let held: Awaited<ReturnType<typeof holdLastRequest>> | undefined
  try {
    const { page } = h
    await urlInput(page).fill(ROOT_URL)
    await page.getByTestId('refresh-now').click()
    await page.getByTestId('refresh-apply').click()
    held = await holdLastRequest(h.context)
    await page.getByTestId('refresh-now').click()
    await held.requested
    await page.getByRole('button', { name: 'Export ZIP' }).click()
    await expect(
      page.getByRole('button', { name: 'Pause', exact: true }),
    ).toHaveCount(0)
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(page.getByTestId('refresh-now')).toBeEnabled()
    held.release()
    await held.completed
    await expect(page.getByTestId('refresh-preview')).toBeHidden()
    await expect(
      page.getByRole('button', { name: 'Pause', exact: true }),
    ).toHaveCount(0)
  } finally {
    held?.release()
    await h.cleanup()
  }
})

/**
 * Resolve computed CSS colors and translucent ancestor backgrounds in Chromium,
 * then check actual text contrast, including placeholders and preview statuses.
 */
async function textContrast(page: Page) {
  return page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Canvas context unavailable')
    const rgba = (color: string) => {
      ctx.clearRect(0, 0, 1, 1)
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 1, 1)
      return Array.from(ctx.getImageData(0, 0, 1, 1).data).map(v => v / 255)
    }
    const overlay = (top: number[], base: number[]) =>
      [0, 1, 2].map(i => top[i] * top[3] + base[i] * (1 - top[3]))
    const luminance = (rgb: number[]) =>
      rgb.slice(0, 3).reduce((sum, v, i) => {
        const linear = v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
        return sum + linear * [0.2126, 0.7152, 0.0722][i]
      }, 0)
    const targets = document.querySelectorAll<HTMLElement>(
      '.workbench-header p, .step-description, [data-testid="wiki-refresh-card"] p, ' +
        '[data-testid="wiki-refresh-card"] [data-slot="field-label"], #wiki-scope-hint, ' +
        '.workbench-button, .workbench-input, .status-success, .status-warning, .status-error',
    )
    const results: { text: string; ratio: number }[] = []
    for (const el of targets) {
      const style = getComputedStyle(el)
      if (
        !el.getBoundingClientRect().width ||
        style.visibility === 'hidden' ||
        el.matches(':disabled')
      )
        continue
      const ancestors: HTMLElement[] = []
      for (let node: HTMLElement | null = el; node; node = node.parentElement)
        ancestors.unshift(node)
      let bg = [1, 1, 1]
      for (const node of ancestors)
        bg = overlay(rgba(getComputedStyle(node).backgroundColor), bg)
      const colors = [style.color]
      if (el instanceof HTMLInputElement && el.placeholder)
        colors.push(getComputedStyle(el, '::placeholder').color)
      for (const color of colors) {
        const fg = overlay(rgba(color), bg)
        const a = luminance(fg)
        const b = luminance(bg)
        results.push({
          text: (
            el.textContent.trim() ||
            (el.getAttribute('placeholder') ?? el.tagName)
          ).slice(0, 80),
          ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
        })
      }
    }
    return results
  })
}

async function openOptions(h: Harness) {
  const page = await h.context.newPage()
  await page.goto(new URL('options.html', h.page.url()).href)
  await expect(page.locator('button[type="submit"]')).toBeEnabled()
  return page
}

async function themeAppearance(page: Page) {
  return page.evaluate(() => {
    const root = getComputedStyle(document.documentElement)
    const card = document.querySelector('[data-slot="card"]')
    if (!card) throw new Error('Shared Card unavailable')
    const cardStyle = getComputedStyle(card)
    return {
      tokens: Object.fromEntries(
        [
          '--background',
          '--foreground',
          '--card',
          '--card-foreground',
          '--primary',
          '--primary-foreground',
          '--muted',
          '--muted-foreground',
          '--accent',
          '--accent-foreground',
          '--border',
          '--input',
          '--ring',
          '--popover',
          '--popover-foreground',
          '--radius',
        ].map(key => [key, root.getPropertyValue(key).trim()]),
      ),
      font: getComputedStyle(document.body).fontFamily,
      card: {
        background: cardStyle.backgroundColor,
        color: cardStyle.color,
        border: cardStyle.borderColor,
        radius: cardStyle.borderRadius,
      },
    }
  })
}

function buttonAppearance(el: Element) {
  const style = getComputedStyle(el)
  return {
    background: style.backgroundColor,
    color: style.color,
    radius: style.borderRadius,
    weight: style.fontWeight,
  }
}

for (const theme of ['light', 'dark'] as const) {
  test(`workbench UI: Chinese onboarding and readable ${theme} theme`, async ({
    browserName,
  }, testInfo) => {
    expect(browserName).toBe('chromium')
    const h = await launch(false, { theme, locale: 'zh-CN', openLogs: false })
    try {
      const { page } = h
      await expect(page.locator('html')).toHaveClass(
        theme === 'dark' ? 'dark' : '',
      )
      await expect(
        page.getByRole('heading', { name: '批量下载工作台' }),
      ).toBeVisible()
      await expect(page.getByTestId('refresh-scope')).toHaveText(
        '当前页面及子页面',
      )
      const logs = page.getByTestId('process-logs')
      await expect(logs).not.toHaveAttribute('open')
      await expect(page.locator('.advanced-options')).not.toHaveAttribute(
        'open',
      )
      const exportButton = page.getByRole('button', {
        name: '导出 ZIP',
        exact: true,
      })
      await expect(exportButton).toBeDisabled()
      await page.getByRole('button', { name: '添加知识库文档' }).click()
      await expect(urlInput(page)).toBeFocused()
      await urlInput(page).fill('https://example.com/not-a-wiki')
      await expect(urlInput(page)).toHaveAttribute('aria-invalid', 'true')
      await expect(page.getByTestId('refresh-now')).toBeDisabled()

      await urlInput(page).fill(ROOT_URL)
      const optionsPage = await openOptions(h)
      await expect(optionsPage.locator('html')).toHaveClass(
        theme === 'dark' ? 'dark' : '',
      )
      expect(await themeAppearance(page)).toEqual(
        await themeAppearance(optionsPage),
      )
      expect(
        await page.getByTestId('refresh-now').evaluate(buttonAppearance),
      ).toEqual(
        await optionsPage
          .locator('button[type="submit"]')
          .evaluate(buttonAppearance),
      )
      await expect(urlInput(page)).toHaveAttribute('data-slot', 'input')
      await expect(page.getByTestId('refresh-scope')).toHaveAttribute(
        'data-slot',
        'select-trigger',
      )
      await optionsPage.screenshot({
        path: testInfo.outputPath(`options-${theme}.png`),
        fullPage: true,
      })
      await optionsPage.close()
      await urlInput(page).press('Enter')
      await expect(page.getByTestId('refresh-preview')).toContainText('新增 5')
      await expect(exportButton).toBeDisabled()
      const contrast = await textContrast(page)
      expect(contrast.length).toBeGreaterThan(12)
      expect(
        contrast.filter(item => item.ratio < 4.5),
        JSON.stringify(contrast),
      ).toEqual([])
      await page.screenshot({
        path: testInfo.outputPath(`preview-${theme}.png`),
        fullPage: true,
      })

      await page.getByTestId('refresh-apply').click()
      await page.getByRole('button', { name: '展开全部', exact: true }).click()
      await expect(
        page.getByText('002 - 1.1 Tokens', { exact: true }),
      ).toBeVisible()
      await expect(exportButton).toBeEnabled()
      const file = page
        .getByRole('treeitem')
        .filter({ has: page.getByText('002 - 1.1 Tokens', { exact: true }) })
        .last()
      await file.focus()
      await expect(
        file.getByRole('button', { name: '重命名', exact: true }),
      ).toBeVisible()
      await file.getByRole('button', { name: '跳过', exact: true }).click()
      await expect(file).toContainText('已跳过')
      await expect(page.getByRole('progressbar')).toHaveAttribute(
        'aria-valuenow',
        '1',
      )
      await expect(logs).not.toHaveAttribute('open')
      await page.getByRole('button', { name: '重置状态', exact: true }).click()
      await expect(exportButton).toBeEnabled()
      await page.evaluate(() => {
        window.scrollTo(0, 0)
      })
      await page.screenshot({
        path: testInfo.outputPath(`workbench-${theme}.png`),
        fullPage: true,
      })
      await logs.locator('summary').click()
      await expect(
        page.getByText('已应用刷新后的目录树：5 个文件'),
      ).toBeVisible()
    } finally {
      await h.cleanup()
    }
  })
}

test('workbench UI: theme saved in options is reused after reload', async () => {
  const h = await launch(false, { theme: 'light', openLogs: false })
  try {
    const optionsPage = await openOptions(h)
    await optionsPage.locator('#form-vee-general-theme').click()
    await optionsPage.getByRole('option', { name: 'Dark', exact: true }).click()
    await optionsPage.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(optionsPage.locator('html')).toHaveClass('dark')
    await h.page.reload()
    await expect(h.page.locator('html')).toHaveClass('dark')
    expect(await themeAppearance(h.page)).toEqual(
      await themeAppearance(optionsPage),
    )
  } finally {
    await h.cleanup()
  }
})

test('workbench UI: narrow layout, search recovery and directory tools', async ({
  browserName,
}, testInfo) => {
  expect(browserName).toBe('chromium')
  const h = await launch(false, {
    theme: 'dark',
    locale: 'zh-CN',
    viewport: { width: 720, height: 960 },
    openLogs: false,
  })
  try {
    const { page } = h
    await urlInput(page).fill(ROOT_URL)
    await page.getByTestId('refresh-now').click()
    await page.getByTestId('refresh-apply').click()
    await page.getByRole('button', { name: '展开全部', exact: true }).click()
    const search = page.getByRole('textbox', { name: '搜索文件/文件夹...' })
    await search.fill('not-found')
    await expect(page.getByText('没有匹配的文档')).toBeVisible()
    await page.getByRole('button', { name: '清空搜索' }).click()
    await expect(
      page.getByText('002 - 1.1 Tokens', { exact: true }),
    ).toBeVisible()
    await page.getByRole('button', { name: '新建文件夹', exact: true }).click()
    await expect(
      page
        .getByRole('treeitem')
        .filter({ has: page.getByText('新建文件夹', { exact: true }) })
        .last(),
    ).toBeVisible()
    await page.getByTestId('tree-more').click()
    await expect(
      page.getByRole('menuitem', { name: '导入预览状态' }),
    ).toBeVisible()
    await expect(
      page.getByRole('menuitem', { name: '导出预览状态' }),
    ).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('tree-more')).toHaveAttribute(
      'aria-expanded',
      'false',
    )
    for (const width of [720, 390]) {
      await page.setViewportSize({ width, height: 960 })
      const settingsButton = page.getByRole('button', {
        name: '设置',
        exact: true,
      })
      await expect(settingsButton).toBeVisible()
      expect((await settingsButton.boundingBox())?.height).toBeLessThanOrEqual(
        44,
      )
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true)
      await page.screenshot({
        path: testInfo.outputPath(`workbench-${String(width)}.png`),
        fullPage: true,
      })
    }
  } finally {
    await h.cleanup()
  }
})
