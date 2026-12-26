import { afterEach, describe, expect, it, vi } from 'vitest'
import { discoverWikiTree } from '../src/lib/wiki'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('discoverWikiTree', () => {
  it('reads nested Wiki children from the current page', async () => {
    vi.stubGlobal('location', new URL('https://example.feishu.cn/wiki/root'))
    vi.stubGlobal('performance', {
      getEntriesByType: () => [
        {
          name: 'https://example.feishu.cn/space/api/wiki/v2/tree/get_info/?space_id=123&wiki_token=root',
        },
      ],
    })
    const fetch = vi.fn((url: URL) => {
      const token = url.searchParams.get('wiki_token')
      const data = url.pathname.includes('get_info')
        ? {
            tree: {
              nodes: { root: { title: 'A', obj_type: 22, has_child: true } },
            },
          }
        : token === 'root'
          ? {
              root: [
                {
                  wiki_token: 'child',
                  title: 'B',
                  obj_type: 8,
                  has_child: true,
                },
              ],
            }
          : {
              child: [
                {
                  wiki_token: 'leaf',
                  title: 'C',
                  obj_type: 22,
                  has_child: false,
                },
              ],
            }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ code: 0, data }),
      })
    })
    vi.stubGlobal('fetch', fetch)

    await expect(discoverWikiTree()).resolves.toEqual({
      token: 'root',
      title: 'A',
      objType: '22',
      children: [
        {
          token: 'child',
          title: 'B',
          objType: '8',
          children: [
            {
              token: 'leaf',
              title: 'C',
              objType: '22',
              children: [],
            },
          ],
        },
      ],
    })
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(fetch.mock.calls[0]?.[0].searchParams.get('with_perm')).toBe('true')
  })

  it('fails rather than treating an invalid child response as an empty folder', async () => {
    vi.stubGlobal(
      'location',
      new URL('https://example.feishu.cn/wiki/root?space_id=123'),
    )
    vi.stubGlobal(
      'fetch',
      vi.fn((url: URL) =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              code: 0,
              data: url.pathname.includes('get_info')
                ? { tree: { nodes: { root: { title: 'A' } } } }
                : {},
            }),
        }),
      ),
    )
    await expect(discoverWikiTree()).rejects.toThrow('Could not read children')
  })

  it('reports child pages hidden from the current browser session', async () => {
    vi.stubGlobal(
      'location',
      new URL('https://example.feishu.cn/wiki/root?space_id=123'),
    )
    vi.stubGlobal(
      'fetch',
      vi.fn((url: URL) =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              code: 0,
              data: url.pathname.includes('get_info')
                ? { tree: { nodes: { root: { title: 'A', has_child: true } } } }
                : { root: [] },
            }),
        }),
      ),
    )
    await expect(discoverWikiTree()).rejects.toThrow('not visible')
  })
})
