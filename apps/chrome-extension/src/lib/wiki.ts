export interface WikiNode {
  token: string
  title: string
  objType?: string
  children: WikiNode[]
}

// This function runs in the Feishu page's MAIN world; keep it self-contained.
export async function discoverWikiTree(): Promise<WikiNode> {
  const match = /^\/wiki\/([^/]+)/.exec(location.pathname)
  if (!match?.[1]) throw new Error('Open a Feishu Wiki document first')

  const rootToken = match[1]
  // shortcut: Feishu exposes the space ID in page requests; use an authenticated API if that changes.
  const resourceUrls = performance
    .getEntriesByType('resource')
    .map(entry => entry.name)
  const candidateUrls = [location.href, ...resourceUrls]
  const spaceId = candidateUrls
    .filter(url => url.includes(rootToken))
    .concat(candidateUrls)
    .map(url => {
      try {
        return new URL(url).searchParams.get('space_id')
      } catch {
        return null
      }
    })
    .find(Boolean)
  if (!spaceId) throw new Error('Could not find the Wiki space ID on this page')

  const request = async (path: string, token: string) => {
    const url = new URL(`/space/api/wiki/v2/tree/${path}/`, location.origin)
    url.searchParams.set('space_id', spaceId)
    url.searchParams.set('wiki_token', token)
    if (path === 'get_info') {
      url.searchParams.set('with_space', 'true')
      url.searchParams.set('with_perm', 'true')
      url.searchParams.set('expand_shortcut', 'true')
      url.searchParams.set('need_shared', 'true')
      url.searchParams.set('exclude_fields', '5')
      url.searchParams.set('with_deleted', 'true')
    }
    const response = await fetch(url, { credentials: 'same-origin' })
    if (!response.ok) {
      throw new Error(`Wiki request failed: ${response.status.toString()}`)
    }
    const body: unknown = await response.json()
    if (!body || typeof body !== 'object' || !('code' in body)) {
      throw new Error('Invalid Wiki response')
    }
    const result = body as { code: number; data?: unknown; msg?: string }
    if (result.code !== 0) throw new Error(result.msg ?? 'Wiki request failed')
    return result.data
  }

  interface RawNode {
    wiki_token: string
    title: string
    obj_type?: unknown
    has_child?: boolean
  }
  const isNode = (node: unknown): node is RawNode =>
    !!node &&
    typeof node === 'object' &&
    'wiki_token' in node &&
    typeof node.wiki_token === 'string' &&
    'title' in node &&
    typeof node.title === 'string'

  const info = (await request('get_info', rootToken)) as
    | { tree?: { nodes?: Record<string, unknown> } }
    | undefined
  const rootInfo = info?.tree?.nodes?.[rootToken]
  if (
    !rootInfo ||
    typeof rootInfo !== 'object' ||
    !('title' in rootInfo) ||
    typeof rootInfo.title !== 'string'
  ) {
    throw new Error('Could not read the current Wiki node')
  }

  const visited = new Set<string>()
  const build = async (node: RawNode): Promise<WikiNode> => {
    if (visited.has(node.wiki_token)) {
      throw new Error('Wiki tree contains a repeated node')
    }
    visited.add(node.wiki_token)
    const data = (await request('get_node_child', node.wiki_token)) as
      | Record<string, unknown>
      | undefined
    const rawChildren = data?.[node.wiki_token]
    if (!Array.isArray(rawChildren) || !rawChildren.every(isNode)) {
      throw new Error(`Could not read children of ${node.title}`)
    }
    if (node.has_child && rawChildren.length === 0) {
      throw new Error(
        `Child pages of ${node.title} are not visible in this browser`,
      )
    }
    const children: WikiNode[] = []
    for (const child of rawChildren) {
      children.push(
        child.has_child
          ? await build(child)
          : {
              token: child.wiki_token,
              title: child.title,
              ...(typeof child.obj_type === 'string' ||
              typeof child.obj_type === 'number'
                ? { objType: String(child.obj_type) }
                : {}),
              children: [],
            },
      )
    }
    return {
      token: node.wiki_token,
      title: node.title,
      ...(typeof node.obj_type === 'string' || typeof node.obj_type === 'number'
        ? { objType: String(node.obj_type) }
        : {}),
      children,
    }
  }

  return build({
    wiki_token: rootToken,
    title: rootInfo.title,
    obj_type: 'obj_type' in rootInfo ? rootInfo.obj_type : undefined,
    has_child: 'has_child' in rootInfo && rootInfo.has_child === true,
  })
}
