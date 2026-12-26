<script setup lang="ts">
import { ref, onMounted, onUnmounted, watch, computed } from 'vue'
import {
  Settings,
  FolderDown,
  Play,
  Pause,
  ArrowLeft,
  Terminal,
  RotateCcw,
  Sparkles,
} from 'lucide-vue-next'
import { useInitLocale } from '../shared/i18n'
import { useInitTheme } from '../shared/theme'
import FileTree from './components/FileTree.vue'
import type {
  TreeNode,
  FolderNode,
  FileNode,
} from './components/FileTreeNode.vue'
import { fs, configure } from '@zip.js/zip.js'
import { cn, safeNormalizeFileName } from '@/lib/utils'
import type { WikiNode } from '@/lib/wiki'
import { getZipEntries, type ExtractionResult } from './zip-entries'

configure({ useWebWorkers: false })

const { t } = useInitLocale()
useInitTheme()

// Tree States
const rootNode = ref<FolderNode>({
  id: 'root',
  name: 'Root',
  type: 'folder',
  children: [],
})
const selectedNodeId = ref<string>('root')

// Manual Capture State
const manualCaptureActive = ref(false)
const autoWikiDownload = ref(false)

const wikiNodeToTree = (node: WikiNode, origin: string): FolderNode => {
  const seen = new Set<string>()
  const nameOf = (title: string) =>
    safeNormalizeFileName(title.slice(0, 100)) || 'doc'
  const file = (item: WikiNode, name: string): FileNode => {
    if (
      !item ||
      !/^[\w-]+$/.test(item.token) ||
      typeof item.title !== 'string' ||
      !Array.isArray(item.children)
    ) {
      throw new Error('Invalid Wiki node')
    }
    if (seen.has(item.token)) throw new Error('Repeated Wiki node')
    seen.add(item.token)
    return {
      id: `${item.token}:file`,
      name,
      type: 'file',
      url: `${origin}/wiki/${item.token}`,
      status: 'pending',
      ...(item.objType && item.objType !== 'docx' && item.objType !== '22'
        ? { unsupportedType: item.objType }
        : {}),
    }
  }
  const folder = (item: WikiNode, name: string): FolderNode => {
    if (!Array.isArray(item.children)) throw new Error('Invalid Wiki children')
    const ownFile = file(item, name)
    const names = new Set([name])
    const children = item.children.map(child => {
      if (
        !child ||
        typeof child.title !== 'string' ||
        !Array.isArray(child.children)
      ) {
        throw new Error('Invalid Wiki child')
      }
      const base = nameOf(child.title)
      let unique = base
      for (let i = 2; names.has(unique); i++) unique = `${base} (${i})`
      names.add(unique)
      return child.children.length ? folder(child, unique) : file(child, unique)
    })
    return {
      id: item.token,
      name,
      type: 'folder',
      children: [ownFile, ...children],
    }
  }
  return folder(node, nameOf(node.title))
}

// Export Status
const exporting = ref(false)
const isPaused = ref(false)
const downloadResults = ref<Map<string, ExtractionResult>>(new Map())
const activeCancels = new Map<string, () => void>()

const logs = ref<
  {
    time: string
    type: 'info' | 'success' | 'warn' | 'error'
    message: string
  }[]
>([])

// Helper: Get timestamp
const getTimestamp = () => {
  const d = new Date()
  return d.toTimeString().slice(0, 8)
}

// Add Log Entry
const addLog = (
  message: string,
  type: 'info' | 'success' | 'warn' | 'error' = 'info',
) => {
  logs.value.push({
    time: getTimestamp(),
    type,
    message,
  })
}

// Clear Logs
const clearLogs = () => {
  logs.value = []
}

// Load persisted data
onMounted(async () => {
  addLog('Initializing Batch Download Workbench...', 'info')
  try {
    const { batch_download_tree, manualCaptureActive: captureActive } =
      await chrome.storage.local.get([
        'batch_download_tree',
        'manualCaptureActive',
      ])

    if (batch_download_tree && batch_download_tree.id === 'root') {
      rootNode.value = batch_download_tree
      addLog('Loaded saved file explorer structure.', 'success')
    } else {
      addLog(
        'No saved explorer structure found. Initialized empty root.',
        'info',
      )
    }

    if (captureActive !== undefined) {
      manualCaptureActive.value = captureActive
    }
    const requestId = new URLSearchParams(location.search).get('wikiRequestId')
    if (requestId) {
      const key = `wiki_download_${requestId}`
      const request = (await chrome.storage.session.get(key))[key] as
        | { origin: string; tree: WikiNode }
        | undefined
      await chrome.storage.session.remove(key)
      if (!request) throw new Error('Wiki download request expired')
      const origin = new URL(request.origin)
      if (
        origin.protocol !== 'https:' ||
        !/\.(feishu\.cn|feishu\.net|larksuite\.com|feishu-pre\.net|larkoffice\.com|larkenterprise\.com)$/.test(
          origin.hostname,
        )
      ) {
        throw new Error('Invalid Wiki origin')
      }
      const wikiTree = wikiNodeToTree(request.tree, origin.origin)
      autoWikiDownload.value = true
      rootNode.value = {
        id: 'root',
        name: 'Root',
        type: 'folder',
        children: [wikiTree],
      }
      void startBatchDownload()
    }
  } catch (err) {
    console.error('Failed to load storage data:', err)
    addLog(err instanceof Error ? err.message : String(err), 'error')
  }

  // Register capture listener
  chrome.runtime.onMessage.addListener(handleCapturedDocument as any)
})

onUnmounted(() => {
  chrome.runtime.onMessage.removeListener(handleCapturedDocument as any)
})

// Persist tree structure
watch(
  rootNode,
  async newTree => {
    if (autoWikiDownload.value) return
    try {
      await chrome.storage.local.set({
        batch_download_tree: JSON.parse(JSON.stringify(newTree)),
      })
    } catch (err) {
      console.error('Failed to save tree structure:', err)
    }
  },
  { deep: true },
)

// Persist capture state
watch(manualCaptureActive, async active => {
  try {
    await chrome.storage.local.set({ manualCaptureActive: active })
    if (active) {
      addLog(
        'Manual capture mode enabled. Listening for Feishu/Lark document links.',
        'success',
      )
    } else {
      addLog('Manual capture mode disabled.', 'info')
    }
  } catch (err) {
    console.error('Failed to save capture state:', err)
  }
})

// Handle captured documents from content script
const handleCapturedDocument = (message: any) => {
  if (autoWikiDownload.value) return
  if (message.type === 'CDC_CAPTURED_DOCUMENT') {
    const { url, title } = message

    // Check if URL is already in the explorer
    const isUrlCaptured = (node: TreeNode): boolean => {
      if (node.type === 'file' && node.url === url) return true
      if (node.type === 'folder') {
        return node.children.some(isUrlCaptured)
      }
      return false
    }

    if (isUrlCaptured(rootNode.value)) {
      addLog(`Skipped: document already in explorer: "${title}"`, 'warn')
      return
    }

    // Locate target folder node
    const findNodeById = (node: TreeNode, id: string): TreeNode | null => {
      if (node.id === id) return node
      if (node.type === 'folder') {
        for (const child of node.children) {
          const found = findNodeById(child, id)
          if (found) return found
        }
      }
      return null
    }

    const findParentFolder = (
      node: FolderNode,
      childId: string,
    ): FolderNode | null => {
      if (node.children.some(c => c.id === childId)) return node
      for (const child of node.children) {
        if (child.type === 'folder') {
          const found = findParentFolder(child, childId)
          if (found) return found
        }
      }
      return null
    }

    let targetFolderId = selectedNodeId.value || 'root'
    let targetFolder = findNodeById(rootNode.value, targetFolderId)

    if (targetFolder && targetFolder.type === 'file') {
      const parent = findParentFolder(rootNode.value, targetFolderId)
      if (parent) {
        targetFolder = parent
        targetFolderId = parent.id
      }
    }

    if (!targetFolder || targetFolder.type !== 'folder') {
      targetFolder = rootNode.value
      targetFolderId = 'root'
    }

    // Generate unique name for file node
    const siblings = targetFolder.children
    let name = title
    let counter = 1
    while (siblings.some(s => s.name === name)) {
      name = `${title} (${counter})`
      counter++
    }

    const newFile: FileNode = {
      id: `file_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      name,
      type: 'file',
      url,
      status: 'pending',
    }

    targetFolder.children.push(newFile)
    rootNode.value = { ...rootNode.value } // Trigger deep watcher

    addLog(
      `Captured document: "${name}" -> added to folder "${targetFolder.name}"`,
      'success',
    )
  }
}

// Toggle manual capture mode
const toggleManualCapture = () => {
  manualCaptureActive.value = !manualCaptureActive.value
}

// Open Options Page
const handleOpenOptionsPage = () => {
  if (import.meta.env.DEV) {
    window.open('/pages/options', '_blank')
  } else {
    chrome.runtime.openOptionsPage()
  }
}

// Helper: Normalize URLs for tab matching
const normalizeUrl = (url: string) => {
  try {
    const u = new URL(url)
    return u.origin + u.pathname
  } catch {
    return url
  }
}

// Promise helper to wait for tab loading completion
const waitTabLoaded = (tabId: number): Promise<void> => {
  return new Promise(resolve => {
    const listener = (tid: number, changeInfo: any) => {
      if (tid === tabId && changeInfo.status === 'complete') {
        chrome.tabs.onUpdated.removeListener(listener)
        resolve()
      }
    }
    chrome.tabs.onUpdated.addListener(listener)
  })
}

// Helper to wait for the Feishu document compiler to initialize on the page
const waitDocxReady = async (tabId: number): Promise<boolean> => {
  const maxTries = 30
  addLog(
    `[Diagnostic] Starting docx ready check for tabId ${tabId}. Max tries: ${maxTries}`,
    'info',
  )
  for (let i = 0; i < maxTries; i++) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          const PageMain = (window as any).PageMain
          const editor = (window as any).editor
          return {
            url: window.location.href,
            title: document.title,
            hasPageMain: typeof PageMain !== 'undefined',
            hasBlockManager:
              typeof PageMain !== 'undefined' &&
              typeof PageMain.blockManager !== 'undefined',
            hasRootBlockModel:
              typeof PageMain !== 'undefined' &&
              typeof PageMain.blockManager !== 'undefined' &&
              typeof PageMain.blockManager.rootBlockModel !== 'undefined',
            hasEditor: typeof editor !== 'undefined',
          }
        },
        world: 'MAIN',
      })

      if (results && results[0]?.result) {
        const status = results[0].result
        const isReady = status.hasRootBlockModel || status.hasEditor

        addLog(
          `[Diagnostic] Try ${i + 1}/${maxTries}: URL="${status.url}", Title="${status.title}", PageMain=${status.hasPageMain}, BlockManager=${status.hasBlockManager}, RootBlockModel=${status.hasRootBlockModel}, Editor=${status.hasEditor} => Ready=${isReady}`,
          isReady ? 'success' : 'info',
        )

        if (isReady) {
          return true
        }
      } else {
        addLog(
          `[Diagnostic] Try ${i + 1}/${maxTries}: No result returned from script execution`,
          'warn',
        )
      }
    } catch (err: any) {
      addLog(
        `[Diagnostic] Try ${i + 1}/${maxTries} execution failed: ${err.message || String(err)}`,
        'warn',
      )
    }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  return false
}

// Recursive function to collect all FileNodes from the tree
const collectFileNodes = (node: TreeNode): FileNode[] => {
  if (node.type === 'file') return [node]
  return node.children.flatMap(collectFileNodes)
}

// Computed values for progress and state checks
const totalCount = computed(() => collectFileNodes(rootNode.value).length)
const successCount = computed(
  () =>
    collectFileNodes(rootNode.value).filter(f => f.status === 'success').length,
)
const hasStatuses = computed(() =>
  collectFileNodes(rootNode.value).some(f => f.status !== 'pending'),
)

// Process a single file extraction
const processFile = async (file: FileNode) => {
  let tabId: number | undefined
  let openedWindowId: number | undefined
  let isCancelled = false
  let resolvePromise: any
  let rejectPromise: any

  const promise = new Promise<ExtractionResult>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })

  const cancel = () => {
    isCancelled = true
    addLog(`Cancelled/Skipped document: "${file.name}"`, 'warn')
    if (openedWindowId !== undefined) {
      chrome.windows.remove(openedWindowId).catch(() => {})
    }
    rejectPromise(new Error('Cancelled by user'))
  }
  activeCancels.set(file.id, cancel)

  try {
    if (autoWikiDownload.value && file.unsupportedType) {
      throw new Error(
        `Unsupported Wiki page type "${file.unsupportedType}"; only Docx pages can be converted`,
      )
    }
    // Step 1: Find or open tab/window
    const allTabs = await chrome.tabs.query({})
    const existingTab = allTabs.find(
      t => t.url && normalizeUrl(t.url) === normalizeUrl(file.url),
    )

    if (isCancelled) throw new Error('Cancelled by user')

    if (existingTab && existingTab.id !== undefined) {
      tabId = existingTab.id
      file.tabId = tabId
      addLog(
        `Found open tab for "${file.name}". Injecting extraction script...`,
        'info',
      )
    } else {
      addLog(
        `[Diagnostic] Creating background window for URL: ${file.url}`,
        'info',
      )
      const win = await chrome.windows.create({
        url: file.url,
        focused: false,
        width: 1024,
        height: 768,
      })
      if (!win || win.id === undefined) {
        throw new Error('Failed to create background window')
      }
      openedWindowId = win.id
      addLog(`[Diagnostic] Created background window ID: ${win.id}`, 'info')

      if (win.tabs && win.tabs.length > 0) {
        tabId = win.tabs[0]?.id
      } else {
        const tabs = await chrome.tabs.query({ windowId: win.id })
        tabId = tabs[0]?.id
      }

      if (tabId === undefined) {
        throw new Error('Failed to retrieve tab ID for the background window')
      }

      file.tabId = tabId
      addLog(
        `[Diagnostic] Waiting for tab ID ${tabId} loading status to be 'complete'...`,
        'info',
      )
      await waitTabLoaded(tabId)
      addLog(
        `Background window loaded (status 'complete'). Waiting for docx compiler to initialize...`,
        'info',
      )
    }

    if (isCancelled) throw new Error('Cancelled by user')

    // Wait for docx component on the page
    const ready = await waitDocxReady(tabId!)
    if (!ready) {
      throw new Error(
        'This page is not a supported Docx document, or it did not finish loading.',
      )
    }

    if (isCancelled) throw new Error('Cancelled by user')

    // Step 2: Inject extraction script
    await chrome.scripting.executeScript({
      files: ['bundles/scripts/extract-lark-docx.js'],
      target: { tabId: tabId! },
      world: 'MAIN',
    })

    // Step 3: Wait for extraction complete message
    const listener = (message: any, sender: any) => {
      if (sender.tab?.id === tabId) {
        if (message.type === 'CDC_EXTRACTION_SUCCESS') {
          chrome.runtime.onMessage.removeListener(listener as any)
          resolvePromise(message.data)
        } else if (message.type === 'CDC_EXTRACTION_ERROR') {
          chrome.runtime.onMessage.removeListener(listener as any)
          rejectPromise(new Error(message.error))
        }
      }
    }
    chrome.runtime.onMessage.addListener(listener as any)

    // Update cancel function to also clean up listener
    const originalCancel = cancel
    activeCancels.set(file.id, () => {
      chrome.runtime.onMessage.removeListener(listener as any)
      originalCancel()
    })

    const result = await promise
    if (autoWikiDownload.value) {
      const markdown = result.files.find(
        item => item.path === `${result.title}.md`,
      )
      const assets = result.files.filter(item => item !== markdown)
      if (markdown && typeof markdown.content === 'string') {
        if (!markdown.content.trim() && assets.length === 0) {
          result.files = []
        } else {
          let content = markdown.content
          for (const asset of assets) {
            const oldPath = asset.path
            asset.path = `${file.id.split(':')[0]}/${oldPath}`
            content = content.split(oldPath).join(asset.path)
          }
          markdown.content = content
        }
      }
    }
    console.log(
      '[Diagnostic] batch-download.vue received result for:',
      file.name,
      {
        title: result.title,
        filesCount: result.files?.length,
        files: result.files?.map(f => ({
          path: f.path,
          isBinary: f.isBinary,
          contentType: typeof f.content,
          contentLength:
            typeof f.content === 'string' ? f.content.length : 'N/A',
        })),
      },
    )

    // Print receiving diagnostics to UI Process Log
    if (result && result.files) {
      const filesSummary = result.files
        .map(f => {
          const sizeStr =
            typeof f.content === 'string'
              ? `${f.content.length} chars`
              : 'unknown'
          return `${f.path.split('/').pop() ?? f.path} (${f.isBinary ? 'binary' : 'text'}, ${sizeStr})`
        })
        .join(', ')
      addLog(
        `[Diagnostic] Received files for "${file.name}": [${filesSummary}]`,
        'info',
      )
    }

    downloadResults.value.set(file.id, result)

    file.status = 'success'
    file.progress = 1
    addLog(`Successfully extracted "${file.name}".`, 'success')
  } catch (err: any) {
    if (isCancelled) {
      file.status = 'skipped'
      file.error = 'Skipped by user'
    } else {
      console.error(`Failed to process ${file.name}:`, err)
      file.status = 'failed'
      file.error = err.message || String(err)
      addLog(`Failed to download "${file.name}": ${file.error}`, 'error')
    }
  } finally {
    activeCancels.delete(file.id)
    file.tabId = undefined
    if (openedWindowId !== undefined) {
      try {
        await chrome.windows.remove(openedWindowId)
      } catch {
        // window might have been closed by user
      }
    }
  }
}

// Queue runner processing files recursively
const processNext = async () => {
  if (!exporting.value || isPaused.value) return

  const files = collectFileNodes(rootNode.value)
  const nextFile = files.find(f => f.status === 'pending')

  if (nextFile) {
    nextFile.status = 'loading'
    nextFile.progress = 0
    nextFile.error = undefined
    rootNode.value = { ...rootNode.value } // Trigger watcher/save

    await processFile(nextFile)

    rootNode.value = { ...rootNode.value } // Trigger watcher/save
    setTimeout(processNext, 0)
  } else {
    const anyLoading = files.some(f => f.status === 'loading')
    if (!anyLoading) {
      // All pending files processed! Let's package ZIP
      await packageZip()
      exporting.value = false
    }
  }
}

// Package successful downloads into ZIP
const packageZip = async () => {
  const successCount = downloadResults.value.size
  if (successCount === 0) {
    addLog('No document extractions succeeded. ZIP export cancelled.', 'error')
    return
  }

  addLog(`Packaging ${successCount} successful documents into ZIP...`, 'info')

  try {
    const zipFs = new fs.FS()
    const zipEntries = getZipEntries(
      rootNode.value,
      '',
      downloadResults.value,
      autoWikiDownload.value,
    )
    if (zipEntries.length === 0) {
      addLog('All pages are empty; there is nothing to export.', 'warn')
      return
    }

    for (const entry of zipEntries) {
      if (entry.isBinary) {
        try {
          console.log(
            `[Diagnostic] Packaging binary entry: ${entry.zipPath}, content type: ${typeof entry.content}`,
          )
          const res = await fetch(entry.content as string)
          const blob = await res.blob()
          addLog(
            `[Diagnostic] Packaging binary entry: ${entry.zipPath}, size=${blob.size} bytes`,
            'info',
          )
          zipFs.addBlob(entry.zipPath, blob)
        } catch (fetchErr: any) {
          console.error(
            `Failed to decode data URL for ${entry.zipPath}:`,
            fetchErr,
          )
          addLog(
            `Failed to package binary asset ${entry.zipPath}: ${fetchErr.message || String(fetchErr)}`,
            'error',
          )
        }
      } else {
        addLog(
          `[Diagnostic] Packaging text entry: ${entry.zipPath}, size=${typeof entry.content === 'string' ? entry.content.length : 0} chars`,
          'info',
        )
        zipFs.addText(entry.zipPath, entry.content as string)
      }
    }

    const zipBlob = await zipFs.exportBlob()
    const url = URL.createObjectURL(zipBlob)
    const a = document.createElement('a')
    a.href = url
    a.download = autoWikiDownload.value
      ? `${safeNormalizeFileName(rootNode.value.children[0]?.name ?? 'Wiki')}.zip`
      : `CDC-Batch-Export-${new Date().toISOString().slice(0, 10)}.zip`
    a.click()
    URL.revokeObjectURL(url)

    addLog('Export complete! ZIP file initiated download.', 'success')
  } catch (globalErr: any) {
    console.error('Batch ZIP packaging error:', globalErr)
    addLog(
      `Critical error during batch packaging: ${globalErr.message || String(globalErr)}`,
      'error',
    )
  }
}

// Actions from control panel
const startBatchDownload = async () => {
  const files = collectFileNodes(rootNode.value)
  if (files.length === 0) {
    addLog(
      'No documents to download. Please capture some documents first.',
      'warn',
    )
    return
  }

  // Pre-check: If any success node is missing from in-memory results, reset it to pending!
  files.forEach(file => {
    if (file.status === 'success' && !downloadResults.value.has(file.id)) {
      file.status = 'pending'
    }
  })

  // Set failed files back to pending so they retry automatically.
  files.forEach(file => {
    if (file.status === 'failed') {
      file.status = 'pending'
    }
  })

  rootNode.value = { ...rootNode.value } // Trigger save

  exporting.value = true
  isPaused.value = false
  clearLogs()
  addLog('Starting batch download process...', 'info')

  processNext()
}

const pauseBatchDownload = () => {
  isPaused.value = true
  addLog('Pausing batch download after current file completes...', 'warn')
}

const resumeBatchDownload = () => {
  isPaused.value = false
  addLog('Resuming batch download...', 'info')
  processNext()
}

const stopAndPackage = async () => {
  isPaused.value = false
  exporting.value = false
  addLog('Export stopped by user. Packaging completed documents...', 'info')
  await packageZip()
}

const resetAllStatuses = () => {
  const files = collectFileNodes(rootNode.value)
  files.forEach(file => {
    file.status = 'pending'
    file.progress = undefined
    file.error = undefined
  })
  downloadResults.value.clear()
  rootNode.value = { ...rootNode.value }
  addLog('Reset all document statuses and cleared cached results.', 'info')
}

// Handlers for FileTree retry/skip events
const handleRetryFile = async (file: FileNode) => {
  addLog(`Manual retry requested for "${file.name}"...`, 'info')
  file.status = 'pending'
  file.progress = 0
  file.error = undefined
  rootNode.value = { ...rootNode.value }

  if (!exporting.value) {
    exporting.value = true
    isPaused.value = false
    processNext()
  }
}

const handleSkipFile = (file: FileNode) => {
  addLog(`Skip requested for "${file.name}"`, 'info')
  if (file.status === 'loading') {
    const cancel = activeCancels.get(file.id)
    if (cancel) {
      cancel()
    } else {
      file.status = 'skipped'
      file.error = 'Skipped by user'
      rootNode.value = { ...rootNode.value }
    }
  } else {
    file.status = 'skipped'
    rootNode.value = { ...rootNode.value }
  }
}

// Ref for hidden file input
const importFileInput = ref<HTMLInputElement | null>(null)

// Validate imported tree structure recursively
const validateTreeStructure = (node: any): boolean => {
  if (!node || typeof node !== 'object') return false
  if (typeof node.id !== 'string' || typeof node.name !== 'string') return false
  if (node.type !== 'folder' && node.type !== 'file') return false
  if (node.type === 'file') {
    if (typeof node.url !== 'string') return false
  } else {
    if (!Array.isArray(node.children)) return false
    for (const child of node.children) {
      if (!validateTreeStructure(child)) return false
    }
  }
  return true
}

// Reset node statuses on import to ensure a clean download slate
const resetStatusesToPending = (node: TreeNode) => {
  if (node.type === 'file') {
    node.status = 'pending'
    node.progress = undefined
    node.error = undefined
    node.tabId = undefined
  } else if (node.type === 'folder') {
    node.children.forEach(resetStatusesToPending)
  }
}

// Export the current rootNode structure to a JSON file
const handleExportState = () => {
  try {
    const jsonStr = JSON.stringify(rootNode.value, null, 2)
    const blob = new Blob([jsonStr], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    const dateStr = new Date().toISOString().slice(0, 10)
    a.href = url
    a.download = `cdc-explorer-state-${dateStr}.json`
    a.click()
    URL.revokeObjectURL(url)

    const docCount = collectFileNodes(rootNode.value).length
    addLog(
      `Successfully exported preview directory state (${docCount} documents).`,
      'success',
    )
  } catch (err: any) {
    console.error('Failed to export preview state:', err)
    addLog(
      `Failed to export preview directory state: ${err.message || String(err)}`,
      'error',
    )
  }
}

// Open the file selection dialog for importing a state JSON file
const handleImportState = () => {
  importFileInput.value?.click()
}

// Handle imported file parsing and validation
const handleImportFileChange = (event: Event) => {
  const target = event.target as HTMLInputElement
  const file = target.files?.[0]
  if (!file) return

  const reader = new FileReader()
  reader.onload = async e => {
    try {
      const text = e.target?.result as string
      const parsed = JSON.parse(text)

      // Perform validation checks
      const isValid =
        validateTreeStructure(parsed) &&
        parsed.id === 'root' &&
        parsed.type === 'folder'
      if (!isValid) {
        addLog(t('batch_download.import_state.invalid'), 'error')
        target.value = ''
        return
      }

      // Reset statuses to pending to start fresh
      resetStatusesToPending(parsed)

      // Apply the imported state
      rootNode.value = parsed
      selectedNodeId.value = 'root'

      const docCount = collectFileNodes(parsed).length
      addLog(
        `${t('batch_download.import_state.success')} (${docCount} documents)`,
        'success',
      )
    } catch (err: any) {
      console.error('Failed to parse imported JSON:', err)
      addLog(
        `${t('batch_download.import_state.invalid')}: ${err.message || String(err)}`,
        'error',
      )
    } finally {
      target.value = '' // Reset input value so the change event fires even if the same file is selected again
    }
  }

  reader.onerror = () => {
    addLog('Failed to read file from disk.', 'error')
    target.value = ''
  }

  reader.readAsText(file)
}
</script>

<template>
  <div
    class="w-full min-h-screen bg-background text-foreground flex flex-col antialiased"
  >
    <!-- Header -->
    <header
      class="border-b border-border bg-card/60 backdrop-blur-md sticky top-0 z-50 px-6 py-4 flex items-center justify-between"
    >
      <div class="flex items-center gap-3">
        <a
          href="#"
          class="p-2 hover:bg-muted rounded-lg transition-colors border border-border"
          @click.prevent="handleOpenOptionsPage"
        >
          <ArrowLeft class="h-4 w-4" />
        </a>
        <div class="flex items-center gap-2">
          <img class="w-6" src="/logo.svg" />
          <h1 class="text-lg font-semibold tracking-tight">
            {{ t('batch_download.title') }}
          </h1>
        </div>
      </div>
      <div class="flex items-center gap-2">
        <button
          class="p-2 hover:bg-muted rounded-lg transition-colors border border-border"
          @click="handleOpenOptionsPage"
        >
          <Settings class="h-4 w-4" />
        </button>
      </div>
    </header>

    <!-- Main Container -->
    <main
      class="flex-1 max-w-[1600px] w-full mx-auto px-6 py-6 grid grid-cols-12 gap-6 min-h-[calc(100vh-73px)]"
    >
      <!-- Left Panel: VSCode Explorer Tree -->
      <section
        class="col-span-12 lg:col-span-4 flex flex-col h-[calc(100vh-120px)]"
      >
        <FileTree
          v-model:rootNode="rootNode"
          v-model:selectedNodeId="selectedNodeId"
          class="flex-1"
          @retry="handleRetryFile"
          @skip="handleSkipFile"
          @export-state="handleExportState"
          @import-state="handleImportState"
        />
      </section>

      <!-- Right Panel: Operations -->
      <section
        class="col-span-12 lg:col-span-8 flex flex-col gap-6 h-[calc(100vh-120px)]"
      >
        <!-- Actions Card -->
        <div
          class="bg-card rounded-lg border border-border p-6 shadow-sm flex flex-col gap-6"
        >
          <div class="flex items-center justify-between">
            <h2 class="font-semibold text-base flex items-center gap-2">
              <Sparkles class="h-4 w-4 text-primary" />
              Controls & Actions
            </h2>
          </div>

          <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
            <!-- Capture Button Card -->
            <div
              :class="
                cn(
                  'border rounded-lg p-5 flex flex-col justify-between transition-all duration-200',
                  manualCaptureActive
                    ? 'border-emerald-500 bg-emerald-500/5 dark:bg-emerald-500/10 shadow-[0_0_15px_rgba(16,185,129,0.05)]'
                    : 'border-border bg-muted/20 hover:bg-muted/40',
                )
              "
            >
              <div>
                <h3 class="font-medium text-sm flex items-center gap-1.5">
                  <span
                    v-if="manualCaptureActive"
                    class="relative flex h-2 w-2"
                  >
                    <span
                      class="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"
                    ></span>
                    <span
                      class="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"
                    ></span>
                  </span>
                  {{ t('batch_download.manual_capture') }}
                </h3>
                <p class="text-xs text-muted-foreground mt-1.5 leading-relaxed">
                  {{ t('batch_download.manual_capture.desc') }}
                </p>
              </div>

              <div class="mt-4 flex items-center justify-between gap-4">
                <span class="text-xs text-muted-foreground">
                  Status:
                  <span
                    :class="
                      manualCaptureActive
                        ? 'text-emerald-600 font-semibold'
                        : 'text-foreground/60'
                    "
                  >
                    {{
                      manualCaptureActive
                        ? t('batch_download.manual_capture.active')
                        : 'Idle'
                    }}
                  </span>
                </span>
                <button
                  :class="
                    cn(
                      'px-4 py-2 rounded-md font-medium text-xs flex items-center gap-1.5 transition-colors cursor-pointer',
                      manualCaptureActive
                        ? 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-sm'
                        : 'bg-primary text-primary-foreground hover:bg-primary/95',
                    )
                  "
                  @click="toggleManualCapture"
                >
                  <Pause v-if="manualCaptureActive" class="h-3.5 w-3.5" />
                  <Play v-else class="h-3.5 w-3.5" />
                  {{ manualCaptureActive ? 'Stop Capture' : 'Start Capture' }}
                </button>
              </div>
            </div>

            <!-- Export Button Card -->
            <div
              class="border border-border rounded-lg p-5 bg-muted/20 hover:bg-muted/40 flex flex-col justify-between transition-all duration-200"
            >
              <div>
                <h3 class="font-medium text-sm flex items-center gap-1.5">
                  <FolderDown class="h-4.5 w-4.5 text-blue-500" />
                  {{ t('batch_download.download_export') }}
                </h3>
                <p class="text-xs text-muted-foreground mt-1.5 leading-relaxed">
                  Extracts Markdown and downloads resources for all listed
                  pages, packaging them in the structured ZIP format.
                </p>
              </div>

              <div class="mt-4 flex items-center justify-between gap-4">
                <span class="text-xs text-muted-foreground">
                  Progress: {{ successCount }} / {{ totalCount }}
                </span>

                <div class="flex items-center gap-2">
                  <!-- Reset Button -->
                  <button
                    v-if="!exporting && hasStatuses"
                    class="bg-muted hover:bg-muted/80 text-foreground border border-border px-3 py-2 rounded-md font-medium text-xs flex items-center gap-1.5 transition-colors cursor-pointer shadow-sm"
                    @click="resetAllStatuses"
                  >
                    Reset
                  </button>

                  <!-- Main Action Buttons -->
                  <template v-if="!exporting">
                    <button
                      class="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-md font-medium text-xs flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shadow-sm"
                      :disabled="totalCount === 0"
                      @click="startBatchDownload"
                    >
                      <FolderDown class="h-3.5 w-3.5" />
                      {{ hasStatuses ? 'Resume Export' : 'Export ZIP' }}
                    </button>
                  </template>

                  <template v-else>
                    <!-- Pause Button -->
                    <button
                      v-if="!isPaused"
                      class="bg-amber-600 hover:bg-amber-700 text-white px-4 py-2 rounded-md font-medium text-xs flex items-center gap-1.5 transition-colors cursor-pointer shadow-sm"
                      @click="pauseBatchDownload"
                    >
                      <Pause class="h-3.5 w-3.5" />
                      Pause
                    </button>

                    <!-- Resume & Stop/Package Buttons -->
                    <template v-else>
                      <button
                        class="bg-emerald-600 hover:bg-emerald-700 text-white px-3 py-2 rounded-md font-medium text-xs flex items-center gap-1.5 transition-colors cursor-pointer shadow-sm"
                        @click="resumeBatchDownload"
                      >
                        <Play class="h-3.5 w-3.5" />
                        Resume
                      </button>
                      <button
                        class="bg-blue-600 hover:bg-blue-700 text-white px-3 py-2 rounded-md font-medium text-xs flex items-center gap-1.5 transition-colors cursor-pointer shadow-sm"
                        @click="stopAndPackage"
                      >
                        <FolderDown class="h-3.5 w-3.5" />
                        Package
                      </button>
                    </template>
                  </template>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- Terminal Console Logs Card -->
        <div
          class="flex-1 bg-card rounded-lg border border-border shadow-sm flex flex-col overflow-hidden min-h-[300px]"
        >
          <!-- Logs Header -->
          <div
            class="p-4 border-b border-border flex items-center justify-between"
          >
            <h2 class="font-semibold text-sm flex items-center gap-2">
              <Terminal class="h-4 w-4 text-muted-foreground" />
              Process Log & Output
            </h2>
            <button
              class="p-1 hover:bg-muted rounded text-muted-foreground hover:text-foreground transition-colors"
              title="Clear Logs"
              @click="clearLogs"
            >
              <RotateCcw class="h-3.5 w-3.5" />
            </button>
          </div>

          <!-- Logs Body -->
          <div
            class="flex-1 bg-black/90 p-4 font-mono text-[11px] leading-normal overflow-y-auto max-h-[450px]"
          >
            <div v-if="logs.length === 0" class="text-zinc-500 italic">
              No logs recorded. Select a command or start links capture.
            </div>
            <div
              v-for="(log, idx) in logs"
              :key="idx"
              class="mb-1 flex items-start gap-2"
            >
              <span class="text-zinc-500 flex-shrink-0 select-none"
                >[{{ log.time }}]</span
              >
              <span
                :class="
                  cn('break-all', {
                    'text-zinc-300': log.type === 'info',
                    'text-emerald-400': log.type === 'success',
                    'text-amber-400': log.type === 'warn',
                    'text-rose-400 font-bold': log.type === 'error',
                  })
                "
              >
                {{ log.message }}
              </span>
            </div>
          </div>
        </div>
      </section>
    </main>
    <input
      ref="importFileInput"
      type="file"
      accept=".json"
      class="hidden"
      @change="handleImportFileChange"
    />
  </div>
</template>
