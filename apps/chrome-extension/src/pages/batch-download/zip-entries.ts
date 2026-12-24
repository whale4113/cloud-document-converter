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
): { zipPath: string; content: ArrayBuffer | string; isBinary: boolean }[] => {
  const sanitizedName =
    node.id === 'root' ? '' : safeNormalizeFileName(node.name)
  const currentPath = parentPath
    ? `${parentPath}/${sanitizedName}`
    : sanitizedName

  if (node.type === 'folder') {
    return node.children.flatMap(child =>
      getZipEntries(
        child,
        parentPath ? currentPath : node.id === 'root' ? '' : sanitizedName,
        downloadResults,
      ),
    )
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
