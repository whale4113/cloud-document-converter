import { describe, expect, it, vi } from 'vitest'
import {
  buildTree,
  carryOverStatuses,
  defaultRefreshSettings,
  diffTrees,
  isEmptyDiff,
  iterNodes,
  parsePairs,
  parseWikiUrl,
  validateTree,
  walkWiki,
  type FetchJson,
  type HierarchyFile,
  type HierarchyFolder,
  type WikiWalk,
} from '../src/pages/batch-download/wiki-hierarchy'

const ORIGIN = 'https://example.feishu.cn'
const SPACE = '7000000000000000001'

/** A synthetic wiki: token -> { title, objType, children in sidebar order }. */
interface FakePage {
  title: string
  objType?: number
  children?: string[]
}
const WIKI: Record<string, FakePage> = {
  ROOT: { title: 'Handbook', children: ['A', 'B', 'C'] },
  A: { title: '1. Basics', children: ['A1', 'A2'] },
  A1: { title: '1.1 Tokens' },
  A2: { title: '1.2 Attention / Heads', children: ['A2x'] },
  A2x: { title: 'Notes: Q&A?' },
  B: { title: '2. Training', children: ['B1', 'BFILE'] },
  B1: { title: '2.1 Data' },
  BFILE: { title: 'script.py', objType: 12, children: ['BFILEKID'] },
  BFILEKID: { title: 'child of a file' },
  C: { title: '3. Serving' },
  EXTRA: { title: 'Appendix' },
}

/** Serves WIKI through the two tree endpoints, with children in reversed order so sort_id matters. */
function fakeApi(
  opts: { flaky?: Set<string>; refuse?: Set<string>; roots?: string[] } = {},
) {
  const calls: string[] = []
  const fetchJson: FetchJson = url => Promise.resolve(respond(url))
  const respond = (url: string): unknown => {
    calls.push(url)
    const u = new URL(url)
    const token = u.searchParams.get('wiki_token') ?? ''
    if (opts.flaky?.has(token)) {
      opts.flaky.delete(token)
      return {} // burst throttling looks like empty JSON
    }
    if (opts.refuse?.has(token)) return { code: 920004012, msg: 'no perm' }
    if (!token && u.pathname.endsWith('/get_info/')) {
      expect(u.searchParams.get('space_id')).toBe(SPACE)
      const roots = opts.roots ?? ['ROOT', 'EXTRA']
      return {
        code: 0,
        data: {
          tree: {
            root_list: roots,
            nodes: Object.fromEntries(
              roots.map((t, i) => [
                t,
                {
                  wiki_token: t,
                  title: WIKI[t].title,
                  space_id: SPACE,
                  has_child: Boolean(WIKI[t].children?.length),
                  obj_type: WIKI[t].objType ?? 22,
                  sort_id: roots.length - i,
                },
              ]),
            ),
          },
        },
      }
    }
    const page = WIKI[token]
    if (u.pathname.endsWith('/get_info/')) {
      return {
        code: 0,
        data: {
          tree: {
            nodes: {
              [token]: {
                title: ` ${page.title} `,
                space_id: SPACE,
                has_child: Boolean(page.children?.length),
              },
            },
          },
        },
      }
    }
    expect(u.searchParams.get('space_id')).toBe(SPACE)
    const kids = (page.children ?? []).map((t, i) => ({
      wiki_token: t,
      title: WIKI[t].title,
      sort_id: (i + 1) * 1024,
      has_child: Boolean(WIKI[t].children?.length),
      obj_type: WIKI[t].objType ?? 22,
    }))
    return { code: 0, data: { [token]: kids.reverse() } }
  }
  return { fetchJson, calls }
}

const noSleep = () => Promise.resolve()

const walkFake = (api = fakeApi()) =>
  walkWiki(`${ORIGIN}/wiki/ROOT?from=share`, {
    fetchJson: api.fetchJson,
    sleep: noSleep,
  })

const names = (n: HierarchyFolder): unknown =>
  n.children.map(c => (c.type === 'file' ? c.name : { [c.name]: names(c) }))

describe('parseWikiUrl', () => {
  it('accepts wiki page URLs and rejects others', () => {
    expect(parseWikiUrl(`${ORIGIN}/wiki/AbC123?x=1#h`)).toEqual({
      origin: ORIGIN,
      token: 'AbC123',
    })
    expect(parseWikiUrl(`${ORIGIN}/docx/AbC123`)).toBeNull()
    expect(parseWikiUrl('http://example.feishu.cn/wiki/AbC123')).toBeNull()
    expect(parseWikiUrl('not a url')).toBeNull()
    // only hosts the extension already has permission for
    expect(parseWikiUrl('https://evil.example.com/wiki/AbC123')).toBeNull()
    expect(parseWikiUrl('https://feishu.cn.evil.com/wiki/AbC123')).toBeNull()
    expect(parseWikiUrl('https://x.larksuite.com/wiki/AbC123')?.token).toBe(
      'AbC123',
    )
  })
})

describe('walkWiki', () => {
  it('walks depth-first in sidebar order with trimmed titles', async () => {
    const walk = await walkFake()
    expect(walk.rootTitle).toBe('Handbook')
    expect(walk.spaceId).toBe(SPACE)
    expect(walk.nodes.map(n => `${String(n.depth)}:${n.token}`)).toEqual([
      '1:A',
      '2:A1',
      '2:A2',
      '3:A2x',
      '1:B',
      '2:B1',
      '2:BFILE',
      '3:BFILEKID',
      '1:C',
    ])
  })

  it('retries a request that comes back empty', async () => {
    const api = fakeApi({ flaky: new Set(['A']) })
    const walk = await walkFake(api)
    expect(walk.nodes).toHaveLength(9)
    expect(api.calls.filter(u => u.includes('wiki_token=A&'))).toHaveLength(2)
  })

  it('defaults to the input subtree, including when it is a leaf', async () => {
    const api = fakeApi()
    const walk = await walkWiki(`${ORIGIN}/wiki/A1`, {
      fetchJson: api.fetchJson,
      sleep: noSleep,
    })
    expect(walk.scope).toBe('subtree')
    expect(walk.nodes).toEqual([])
    expect(api.calls).toHaveLength(1)
    expect(buildTree(walk).fileCount).toBe(1)
    expect(defaultRefreshSettings().scope).toBe('subtree')
  })

  it('walks an entire space from a leaf in root_list order', async () => {
    const api = fakeApi({ roots: ['EXTRA', 'ROOT'] })
    const progress = vi.fn()
    const walk = await walkWiki(`${ORIGIN}/wiki/A1`, {
      fetchJson: api.fetchJson,
      sleep: noSleep,
      scope: 'space',
      onProgress: progress,
    })
    expect(walk.scope).toBe('space')
    expect(walk.rootToken).toBe('A1')
    expect(walk.spaceId).toBe(SPACE)
    expect(walk.nodes.map(n => `${String(n.depth)}:${n.token}`)).toEqual([
      '1:EXTRA',
      '1:ROOT',
      '2:A',
      '3:A1',
      '3:A2',
      '4:A2x',
      '2:B',
      '3:B1',
      '3:BFILE',
      '4:BFILEKID',
      '2:C',
    ])
    expect(progress).toHaveBeenLastCalledWith(11)
    expect(walk.nodes.filter(n => n.token === 'A1')).toHaveLength(1)
  })

  it.each([
    { tree: { nodes: {} } },
    { tree: { root_list: ['MISSING'], nodes: {} } },
    { tree: { root_list: [null], nodes: {} } },
  ])('rejects incomplete space metadata: %j', async data => {
    const api = fakeApi()
    await expect(
      walkWiki(`${ORIGIN}/wiki/A1`, {
        scope: 'space',
        sleep: noSleep,
        fetchJson: url =>
          new URL(url).searchParams.has('wiki_token')
            ? api.fetchJson(url)
            : Promise.resolve({ code: 0, data }),
      }),
    ).rejects.toThrow(/root/)
  })

  it('does not query a space without a valid space ID', async () => {
    const fetchJson = vi.fn(() =>
      Promise.resolve({
        code: 0,
        data: { tree: { nodes: { A1: { title: 'Leaf' } } } },
      }),
    )
    await expect(
      walkWiki(`${ORIGIN}/wiki/A1`, {
        scope: 'space',
        sleep: noSleep,
        fetchJson,
      }),
    ).rejects.toThrow('space ID')
    expect(fetchJson).toHaveBeenCalledTimes(1)
  })

  it('retries space metadata but rejects a failure in another branch', async () => {
    const api = fakeApi({
      flaky: new Set(['']),
      refuse: new Set(['B']),
    })
    await expect(
      walkWiki(`${ORIGIN}/wiki/A1`, {
        scope: 'space',
        sleep: noSleep,
        fetchJson: api.fetchJson,
        attempts: 2,
      }),
    ).rejects.toMatchObject({ code: 920004012 })
    expect(
      api.calls.filter(u => !new URL(u).searchParams.has('wiki_token')),
    ).toHaveLength(2)
  })

  it('rejects missing child lists rather than returning a partial space', async () => {
    const api = fakeApi()
    await expect(
      walkWiki(`${ORIGIN}/wiki/A1`, {
        scope: 'space',
        sleep: noSleep,
        fetchJson: url =>
          url.includes('wiki_token=B&')
            ? Promise.resolve({ code: 0, data: {} })
            : api.fetchJson(url),
      }),
    ).rejects.toThrow('child list')
  })

  it('rejects repeated roots and cycles without recursing forever', async () => {
    await expect(
      walkWiki(`${ORIGIN}/wiki/A1`, {
        scope: 'space',
        sleep: noSleep,
        fetchJson: fakeApi({ roots: ['EXTRA', 'EXTRA'] }).fetchJson,
      }),
    ).rejects.toThrow('repeated page')
    const api = fakeApi()
    await expect(
      walkWiki(`${ORIGIN}/wiki/A1`, {
        scope: 'space',
        sleep: noSleep,
        fetchJson: url =>
          url.includes('/get_node_child/?') && url.includes('wiki_token=A&')
            ? Promise.resolve({
                code: 0,
                data: { A: [{ wiki_token: 'ROOT', has_child: true }] },
              })
            : api.fetchJson(url),
      }),
    ).rejects.toThrow('repeated page')
  })

  it.each(['roots', 'last branch'])(
    'rejects a late response after cancellation during %s',
    async stage => {
      const ctrl = new AbortController()
      const api = fakeApi()
      await expect(
        walkWiki(`${ORIGIN}/wiki/A1`, {
          scope: 'space',
          sleep: noSleep,
          signal: ctrl.signal,
          fetchJson: async (url, signal) => {
            expect(signal).toBe(ctrl.signal)
            const data = await api.fetchJson(url)
            if (
              stage === 'roots'
                ? !new URL(url).searchParams.has('wiki_token')
                : url.includes('wiki_token=BFILE&')
            )
              ctrl.abort()
            return data
          },
        }),
      ).rejects.toThrow('cancelled')
    },
  )

  it('fails the whole walk when a request keeps failing', async () => {
    const api = fakeApi({ refuse: new Set(['B']) })
    await expect(
      walkWiki(`${ORIGIN}/wiki/ROOT`, {
        fetchJson: api.fetchJson,
        sleep: noSleep,
        attempts: 2,
      }),
    ).rejects.toMatchObject({ code: 920004012 })
  })

  it('stops when aborted', async () => {
    const ctrl = new AbortController()
    ctrl.abort()
    await expect(
      walkWiki(`${ORIGIN}/wiki/ROOT`, {
        fetchJson: fakeApi().fetchJson,
        sleep: noSleep,
        signal: ctrl.signal,
      }),
    ).rejects.toThrow('cancelled')
  })

  it('does not fetch when cancelled during throttling', async () => {
    const ctrl = new AbortController()
    const fetchJson = vi.fn(fakeApi().fetchJson)
    await expect(
      walkWiki(`${ORIGIN}/wiki/ROOT`, {
        fetchJson,
        signal: ctrl.signal,
        sleep: () => {
          ctrl.abort()
          return Promise.resolve()
        },
      }),
    ).rejects.toThrow('cancelled')
    expect(fetchJson).not.toHaveBeenCalled()
  })

  it.each(['C', 'A2'])(
    'rejects cancellation during the final response for %s',
    async token => {
      const ctrl = new AbortController()
      const api = fakeApi()
      const fetchJson = vi.fn(async (url: string, signal?: AbortSignal) => {
        expect(signal).toBe(ctrl.signal)
        const response = await api.fetchJson(url)
        if (token === 'C' || url.includes('/get_node_child/')) ctrl.abort()
        return response
      })
      await expect(
        walkWiki(`${ORIGIN}/wiki/${token}`, {
          fetchJson,
          sleep: noSleep,
          signal: ctrl.signal,
        }),
      ).rejects.toThrow('cancelled')
      expect(fetchJson).toHaveBeenCalledTimes(token === 'C' ? 1 : 2)
    },
  )

  it('cancels a pending request without waiting for its late response', async () => {
    const ctrl = new AbortController()
    let respond!: (value: unknown) => void
    const fetchJson = vi.fn(
      () => new Promise<unknown>(resolve => (respond = resolve)),
    )
    const pending = walkWiki(`${ORIGIN}/wiki/C`, {
      fetchJson,
      sleep: noSleep,
      signal: ctrl.signal,
    })
    const rejected = expect(pending).rejects.toThrow('cancelled')
    await vi.waitFor(() => {
      expect(fetchJson).toHaveBeenCalledTimes(1)
    })
    ctrl.abort()
    await rejected
    respond(await fakeApi().fetchJson(`${ORIGIN}/get_info/?wiki_token=C`))
    expect(fetchJson).toHaveBeenCalledTimes(1)
  })

  it('does not retry when cancelled during backoff', async () => {
    const ctrl = new AbortController()
    const fetchJson = vi.fn(() => Promise.resolve({ code: 1 }))
    await expect(
      walkWiki(`${ORIGIN}/wiki/ROOT`, {
        fetchJson,
        signal: ctrl.signal,
        sleep: ms => {
          if (ms === 1500) ctrl.abort()
          return Promise.resolve()
        },
      }),
    ).rejects.toThrow('cancelled')
    expect(fetchJson).toHaveBeenCalledTimes(1)
  })
})

describe('buildTree', () => {
  it('exports each space page once without an extra input or synthetic root file', async () => {
    const walk = await walkWiki(`${ORIGIN}/wiki/A1`, {
      scope: 'space',
      sleep: noSleep,
      fetchJson: fakeApi().fetchJson,
    })
    const result = buildTree(walk, {
      leads: [
        { token: 'A1', title: 'Already present' },
        { token: 'INTRO', title: 'Introduction' },
      ],
      renames: { A1: 'Tokenizers' },
    })
    expect(result.problems).toEqual([])
    expect(result.fileCount).toBe(10)
    expect(result.folderCount).toBe(4)
    const files = [...iterNodes(result.tree)].filter(
      (n): n is HierarchyFile => n.type === 'file',
    )
    expect(files.map(n => n.url)).toEqual(
      ['INTRO', 'ROOT', 'A', 'A1', 'A2', 'A2x', 'B', 'B1', 'C', 'EXTRA'].map(
        t => `${ORIGIN}/wiki/${t}`,
      ),
    )
    expect(files[0].name).toBe('000 - Introduction')
    expect(files[3].name).toBe('003 - Tokenizers')
    expect(files[9].name).toBe('009 - Appendix')
    expect(result.unusedRenames).toEqual([])
  })

  it('filters whole-space top-level sections with unchanged numbers', async () => {
    const walk = await walkWiki(`${ORIGIN}/wiki/A1`, {
      scope: 'space',
      sleep: noSleep,
      fetchJson: fakeApi({ roots: ['A', 'B', 'C'] }).fetchJson,
    })
    const result = buildTree(walk, { only: ['1.', '3.'] })
    expect(result.problems).toEqual([])
    expect(names(result.tree)).toEqual([
      '000 - 1. Basics',
      {
        '1. Basics': [
          '001 - 1.1 Tokens',
          '002 - 1.2 Attention / Heads',
          { '1.2 Attention / Heads': ['003 - Notes: Q&A?'] },
        ],
      },
      '006 - 3. Serving',
    ])
  })
  it('numbers pages in order, pairs each parent page with a folder, drops non-docs', async () => {
    const r = buildTree(await walkFake())
    expect(r.problems).toEqual([])
    expect(names(r.tree)).toEqual([
      '000 - Handbook',
      '001 - 1. Basics',
      {
        '1. Basics': [
          '002 - 1.1 Tokens',
          '003 - 1.2 Attention / Heads',
          { '1.2 Attention / Heads': ['004 - Notes: Q&A?'] },
        ],
      },
      '005 - 2. Training',
      { '2. Training': ['006 - 2.1 Data'] },
      '007 - 3. Serving',
    ])
    expect(r.dropped).toEqual([
      {
        token: 'BFILE',
        title: 'script.py',
        url: `${ORIGIN}/wiki/BFILE`,
        objType: 12,
      },
    ])
    expect(r.fileCount).toBe(8)
    expect(r.folderCount).toBe(3)
    const first = r.tree.children[0] as HierarchyFile
    expect(first).toEqual({
      id: 'file_ROOT',
      name: '000 - Handbook',
      type: 'file',
      url: `${ORIGIN}/wiki/ROOT`,
      status: 'pending',
    })
    expect(r.tree.children[2].id).toBe('folder_A')
  })

  it('puts leads first, applies renames, and keeps full numbering in a subset', async () => {
    const r = buildTree(await walkFake(), {
      leads: [{ token: 'INTRO', title: 'Read me first' }],
      renames: { A1: '1.1 Tokenizers', NOPE: 'x' },
      only: ['2.'],
    })
    expect(r.problems).toEqual([])
    expect(r.unusedRenames).toEqual(['NOPE'])
    expect(names(r.tree)).toEqual([
      '006 - 2. Training',
      { '2. Training': ['007 - 2.1 Data'] },
    ])
    const full = buildTree(await walkFake(), {
      leads: [{ token: 'INTRO', title: 'Read me first' }],
      renames: { A1: '1.1 Tokenizers' },
    })
    const all = [...iterNodes(full.tree)].map(n => n.name)
    expect(all.slice(0, 2)).toEqual(['Root', '000 - Read me first'])
    expect(all).toContain('003 - 1.1 Tokenizers')
  })

  it('can leave names unnumbered and widens numbers for large trees', async () => {
    const plain = buildTree(await walkFake(), { numbering: false })
    expect(plain.problems).toEqual([])
    expect(plain.tree.children[0].name).toBe('Handbook')

    const big: WikiWalk = {
      origin: ORIGIN,
      rootToken: 'R',
      rootTitle: 'Root page',
      spaceId: SPACE,
      nodes: Array.from({ length: 1200 }, (_, i) => ({
        token: `P${String(i)}`,
        title: `Page ${String(i)}`,
        depth: 1,
        objType: 22,
      })),
    }
    const r = buildTree(big)
    expect(r.problems).toEqual([])
    expect(r.tree.children[1].name).toBe('0001 - Page 0')
  })

  it('keeps original numbering across non-adjacent sections', async () => {
    const walk = await walkFake()
    const full = buildTree(walk)
    const subset = buildTree(walk, { only: ['1.', '3.'] })
    const files = [...iterNodes(subset.tree)].filter(
      (n): n is HierarchyFile => n.type === 'file',
    )
    expect(subset.problems).toEqual([])
    expect(files.map(n => n.name)).toEqual([
      '001 - 1. Basics',
      '002 - 1.1 Tokens',
      '003 - 1.2 Attention / Heads',
      '004 - Notes: Q&A?',
      '007 - 3. Serving',
    ])
    const fullNames = new Map(
      [...iterNodes(full.tree)].map(n => [n.id, n.name]),
    )
    expect(files.every(n => n.name === fullNames.get(n.id))).toBe(true)
    expect(subset.fileCount).toBe(5)
    expect(subset.folderCount).toBe(2)
  })
})

describe('validateTree', () => {
  it('still rejects numbering gaps in an unfiltered tree', async () => {
    const tree = buildTree(await walkFake()).tree
    tree.children.splice(1, 2)
    expect(validateTree(tree, 3)).toContain(
      'numbers are not contiguous in tree order',
    )
  })

  it.each(['000 - repeated', '006 - out of order'])(
    'rejects %s even when gaps are allowed',
    async name => {
      const tree = buildTree(await walkFake()).tree
      tree.children[1].name = name
      expect(validateTree(tree, 3, { allowNumberingGaps: true })).toContain(
        'numbers are not strictly increasing in tree order',
      )
    },
  )
})
describe('diffTrees', () => {
  it('reports nothing for identical trees, even when renumbered', async () => {
    const a = buildTree(await walkFake()).tree
    const b = buildTree(await walkFake(), {
      leads: [{ token: 'INTRO', title: 'Lead' }],
    }).tree
    const d = diffTrees(a, b)
    expect(d.added.map(p => p.key)).toEqual(['INTRO'])
    expect(d.removed).toEqual([])
    expect(d.renamed).toEqual([])
    expect(d.moved).toEqual([])
    expect(d.reordered).toBe(false)
    expect(isEmptyDiff(diffTrees(a, structuredClone(a)))).toBe(true)
  })

  it('finds added, removed, renamed, moved and reordered pages', async () => {
    const before = buildTree(await walkFake()).tree
    const walk = await walkFake()
    walk.nodes = walk.nodes.filter(n => n.token !== 'C') // removed
    walk.nodes.push({ token: 'D', title: '4. New', depth: 1, objType: 22 }) // added
    const b1 = walk.nodes.find(n => n.token === 'B1')
    if (b1) b1.title = '2.1 Datasets' // renamed
    const a2x = walk.nodes.findIndex(n => n.token === 'A2x')
    walk.nodes[a2x].depth = 2 // moved up out of "1.2 Attention / Heads"
    const after = buildTree(walk).tree
    const d = diffTrees(before, after)
    expect(d.added.map(p => p.key)).toEqual(['D'])
    expect(d.removed.map(p => p.key)).toEqual(['C'])
    expect(d.renamed).toEqual([
      { key: 'B1', from: '2.1 Data', to: '2.1 Datasets' },
    ])
    expect(d.moved).toEqual([
      {
        key: 'A2x',
        title: 'Notes: Q&A?',
        from: '1. Basics / 1.2 Attention / Heads',
        to: '1. Basics',
      },
    ])
    expect(d.reordered).toBe(false)

    const swapped = structuredClone(before)
    ;[swapped.children[0], swapped.children[5]] = [
      swapped.children[5],
      swapped.children[0],
    ]
    expect(diffTrees(before, swapped).reordered).toBe(true)
  })
})

describe('carryOverStatuses', () => {
  it('keeps completed and skipped pages when switching from a subtree to a space', async () => {
    const before = buildTree(await walkFake()).tree
    const original = [...iterNodes(before)].find(
      (n): n is HierarchyFile => n.id === 'file_A1' && n.type === 'file',
    )
    const skipped = [...iterNodes(before)].find(n => n.id === 'file_C')
    if (!original || !skipped) throw new Error('Missing fixture pages')
    original.id = 'captured_tokens'
    original.status = 'success'
    if (skipped.type === 'file') skipped.status = 'skipped'
    const after = buildTree(
      await walkWiki(`${ORIGIN}/wiki/A1`, {
        scope: 'space',
        sleep: noSleep,
        fetchJson: fakeApi().fetchJson,
      }),
    ).tree
    const { tree, kept } = carryOverStatuses(
      before,
      after,
      id => id === 'captured_tokens',
    )
    expect(kept).toBe(1)
    expect([...iterNodes(tree)]).toContainEqual(
      expect.objectContaining({ id: 'captured_tokens', status: 'success' }),
    )
    expect([...iterNodes(tree)]).toContainEqual(
      expect.objectContaining({ id: 'file_C', status: 'skipped' }),
    )
    expect(validateTree(tree, 3)).toEqual([])
    expect(diffTrees(before, after).added.map(n => n.key)).toEqual(['EXTRA'])
  })
  it('keeps finished work by page, not by name or id', async () => {
    // A hand-captured tree with random ids and un-numbered names.
    const before: HierarchyFolder = {
      id: 'root',
      name: 'Root',
      type: 'folder',
      children: [
        file('file_1_x', 'Tokens', 'A1', 'success'),
        file('file_2_y', 'Data', 'B1', 'success'),
        file('file_3_z', 'Serving', 'C', 'skipped'),
        file('file_4_w', 'Basics', 'A', 'failed'),
      ],
    }
    const after = buildTree(await walkFake()).tree
    const { tree, kept } = carryOverStatuses(
      before,
      after,
      id => id === 'file_1_x',
    )
    const byUrl = new Map(
      [...iterNodes(tree)]
        .filter((n): n is HierarchyFile => n.type === 'file')
        .map(n => [n.url.split('/').pop(), n]),
    )
    expect(kept).toBe(1)
    expect(byUrl.get('A1')).toMatchObject({ id: 'file_1_x', status: 'success' })
    // success without an in-memory result must be re-extracted
    expect(byUrl.get('B1')).toMatchObject({ id: 'file_2_y', status: 'pending' })
    expect(byUrl.get('C')).toMatchObject({ id: 'file_3_z', status: 'skipped' })
    expect(byUrl.get('A')).toMatchObject({ id: 'file_4_w', status: 'pending' })
    expect(byUrl.get('ROOT')).toMatchObject({
      id: 'file_ROOT',
      status: 'pending',
    })
    // the built tree itself is untouched
    expect((after.children[0] as HierarchyFile).id).toBe('file_ROOT')
  })
})

describe('parsePairs', () => {
  it('reads url-or-token = title lines', () => {
    expect(
      parsePairs(
        `${ORIGIN}/wiki/Tok1 = Intro = guide\n\n  Tok2=Second \nbad token = x\nTok3`,
      ),
    ).toEqual({
      pairs: [
        { token: 'Tok1', title: 'Intro = guide' },
        { token: 'Tok2', title: 'Second' },
        { token: 'Tok3', title: '' },
      ],
      invalid: ['bad token = x'],
    })
  })
})

function file(
  id: string,
  name: string,
  token: string,
  status: HierarchyFile['status'],
): HierarchyFile {
  return { id, name, type: 'file', url: `${ORIGIN}/wiki/${token}`, status }
}
