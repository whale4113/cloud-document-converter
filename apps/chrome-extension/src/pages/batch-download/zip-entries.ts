import { safeNormalizeFileName } from '../../lib/utils'

interface ZipFileNode {
  id: string
  name: string
  type: 'file'
}

export interface ZipFolderNode {
  id: string
  name: string
  type: 'folder'
  children: ZipNode[]
}

type ZipNode = ZipFileNode | ZipFolderNode

export interface ExtractedFile {
  path: string
  content: ArrayBuffer | string
  isBinary: boolean
}

export interface ExtractionResult {
  title: string
  files: ExtractedFile[]
}

export const getZipEntries = (
  node: ZipNode,
  parentPath: string,
  downloadResults: Map<string, ExtractionResult>,
  includeWikiLinks = false,
): { zipPath: string; content: ArrayBuffer | string; isBinary: boolean }[] => {
  const sanitizedName =
    node.id === 'root' ? '' : safeNormalizeFileName(node.name)
  const currentPath = parentPath
    ? `${parentPath}/${sanitizedName}`
    : sanitizedName

  if (node.type === 'folder') {
    const entries = node.children.flatMap(child =>
      getZipEntries(
        child,
        parentPath ? currentPath : node.id === 'root' ? '' : sanitizedName,
        downloadResults,
        includeWikiLinks,
      ),
    )
    if (!includeWikiLinks || node.id === 'root') return entries

    const links = node.children
      .filter(
        child => !(child.type === 'file' && child.id === `${node.id}:file`),
      )
      .map(child => {
        const name = safeNormalizeFileName(child.name)
        const filename =
          child.type === 'folder'
            ? `${name}/${name}.md`
            : safeNormalizeFileName(
                child.name.endsWith('.md') ? child.name : `${child.name}.md`,
              )
        if (
          !entries.some(entry => entry.zipPath === `${currentPath}/${filename}`)
        )
          return null
        const label = child.name.replace(/\\/g, '\\\\').replace(/\]/g, '\\]')
        return `- [${label}](${filename.split('/').map(encodeURIComponent).join('/')})`
      })
      .filter((link): link is string => link !== null)
    if (links.length === 0) return entries

    const indexPath = `${currentPath}/${sanitizedName}.md`
    const index = entries.find(
      entry => entry.zipPath === indexPath && !entry.isBinary,
    )
    const navigation = `## 子页面\n\n${links.join('\n')}`
    if (index && typeof index.content === 'string') {
      index.content = `${index.content.trimEnd()}\n\n${navigation}\n`
    } else {
      entries.unshift({
        zipPath: indexPath,
        content: `${navigation}\n`,
        isBinary: false,
      })
    }
    return entries
  } else {
    const result = downloadResults.get(node.id)
    if (!result) return []

    return result.files.map(file => {
      let relativePath = file.path
      if (file.path === `${result.title}.md`) {
        const nameWithExt = node.name.endsWith('.md')
          ? node.name
          : `${node.name}.md`
        relativePath = safeNormalizeFileName(nameWithExt)
      }

      const zipPath = parentPath
        ? `${parentPath}/${relativePath}`
        : relativePath
      return {
        zipPath,
        content: file.content,
        isBinary: file.isBinary,
      }
    })
  }
}
