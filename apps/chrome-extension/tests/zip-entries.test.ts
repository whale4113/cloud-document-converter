import { describe, expect, it } from 'vitest'
import {
  getZipEntries,
  type ExtractionResult,
  type ZipFolderNode,
} from '../src/pages/batch-download/zip-entries'

const tree: ZipFolderNode = {
  id: 'root',
  name: 'Root',
  type: 'folder',
  children: [
    {
      id: 'a',
      name: 'A',
      type: 'folder',
      children: [
        { id: 'a:file', name: 'A', type: 'file' },
        { id: 'b:file', name: 'B', type: 'file' },
        {
          id: 'c',
          name: 'C',
          type: 'folder',
          children: [
            { id: 'c:file', name: 'C', type: 'file' },
            { id: 'd:file', name: 'D', type: 'file' },
          ],
        },
      ],
    },
  ],
}

const result = (title: string, content: string): ExtractionResult => ({
  title,
  files: [{ path: `${title}.md`, content, isBinary: false }],
})

describe('getZipEntries', () => {
  it('keeps empty parents as directories and nests descendants', () => {
    const results = new Map<string, ExtractionResult>([
      ['a:file', { title: 'A', files: [] }],
      ['b:file', result('B', 'B text')],
      ['c:file', result('C', 'C text')],
      ['d:file', result('D', 'D text')],
    ])

    expect(
      getZipEntries(tree, '', results).map(entry => entry.zipPath),
    ).toEqual(['A/B.md', 'A/C/C.md', 'A/C/D.md'])
  })

  it('includes a parent document when it has content', () => {
    const results = new Map<string, ExtractionResult>([
      ['a:file', result('A', 'A text')],
      ['b:file', result('B', 'B text')],
    ])

    expect(
      getZipEntries(tree, '', results).map(entry => entry.zipPath),
    ).toEqual(['A/A.md', 'A/B.md'])
  })

  it('keeps assets beside the renamed Markdown file', () => {
    const results = new Map<string, ExtractionResult>([
      [
        'b:file',
        {
          title: 'Original title',
          files: [
            {
              path: 'Original title.md',
              content: '![image](images/p.png)',
              isBinary: false,
            },
            {
              path: 'images/p.png',
              content: new ArrayBuffer(1),
              isBinary: true,
            },
          ],
        },
      ],
    ])

    expect(
      getZipEntries(tree, '', results).map(entry => entry.zipPath),
    ).toEqual(['A/B.md', 'A/images/p.png'])
  })

  it('adds relative links for downloaded Wiki children, including empty parents', () => {
    const results = new Map<string, ExtractionResult>([
      ['a:file', { title: 'A', files: [] }],
      ['b:file', result('B', 'B text')],
      ['c:file', { title: 'C', files: [] }],
      ['d:file', result('D', 'D text')],
    ])

    const entries = getZipEntries(tree, '', results, true)
    expect(entries.find(entry => entry.zipPath === 'A/A.md')?.content).toBe(
      '## 子页面\n\n- [B](B.md)\n- [C](C/C.md)\n',
    )
    expect(entries.find(entry => entry.zipPath === 'A/C/C.md')?.content).toBe(
      '## 子页面\n\n- [D](D.md)\n',
    )
  })

  it('preserves parent text and omits links to failed Wiki children', () => {
    const results = new Map<string, ExtractionResult>([
      ['a:file', result('A', 'A text')],
      ['b:file', result('B', 'B text')],
    ])

    const entries = getZipEntries(tree, '', results, true)
    expect(entries.find(entry => entry.zipPath === 'A/A.md')?.content).toBe(
      'A text\n\n## 子页面\n\n- [B](B.md)\n',
    )
  })
})
