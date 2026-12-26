<script setup lang="ts">
import { ref } from 'vue'
import {
  Eye,
  Copy,
  Download,
  Info,
  Settings,
  FolderDown,
} from 'lucide-vue-next'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu'
import { Flag } from '@/common/message'
import { useInitLocale } from '../shared/i18n'
import { useInitTheme } from '../shared/theme'
import { discoverWikiTree } from '@/lib/wiki'

const { t } = useInitLocale()
useInitTheme()
const wikiDownloadError = ref('')
const discoveringWiki = ref(false)

const handleDownloadWikiTree = async () => {
  discoveringWiki.value = true
  wikiDownloadError.value = ''
  try {
    const [tab] = await chrome.tabs.query({ currentWindow: true, active: true })
    if (tab?.id === undefined || !tab.url?.includes('/wiki/')) {
      throw new Error(t('lark.docx.wiki_required'))
    }
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: discoverWikiTree,
    })
    if (!result?.result) throw new Error(t('lark.docx.wiki_discovery_failed'))
    const requestId = crypto.randomUUID()
    await chrome.storage.session.set({
      [`wiki_download_${requestId}`]: {
        origin: new URL(tab.url).origin,
        tree: result.result,
      },
    })
    await chrome.tabs.create({
      url: chrome.runtime.getURL(
        `pages/batch-download.html?wikiRequestId=${requestId}`,
      ),
    })
    window.close()
  } catch (error) {
    wikiDownloadError.value =
      error instanceof Error ? error.message : String(error)
  } finally {
    discoveringWiki.value = false
  }
}

const handleMessage = async (flag: Flag) => {
  if (import.meta.env.DEV) {
    console.log(`chrome.runtime.sendMessage({ flag: '${flag}'})`)
  } else {
    await chrome.runtime.sendMessage({ flag })
  }

  window.close()
}

const handleOpenOptionsPage = () => {
  if (import.meta.env.DEV) {
    window.open('/pages/options', '_blank')
  } else {
    chrome.runtime.openOptionsPage()
  }
}

const handleOpenBatchDownloadPage = () => {
  if (import.meta.env.DEV) {
    window.open('/pages/batch-download.html', '_blank')
  } else {
    chrome.tabs.create({
      url: chrome.runtime.getURL('pages/batch-download.html'),
    })
  }
  window.close()
}
</script>

<template>
  <DropdownMenu :open="true">
    <DropdownMenuContent class="border-0 rounded-none">
      <DropdownMenuItem @select="() => handleMessage(Flag.ExecuteViewScript)">
        <Eye />
        {{ t('lark.docx.view') }}
      </DropdownMenuItem>
      <DropdownMenuItem @select="() => handleMessage(Flag.ExecuteCopyScript)">
        <Copy />
        {{ t('lark.docx.copy') }}
      </DropdownMenuItem>
      <DropdownMenuItem
        @select="() => handleMessage(Flag.ExecuteDownloadScript)"
      >
        <Download />
        {{ t('lark.docx.download') }}
      </DropdownMenuItem>
      <DropdownMenuItem
        :disabled="discoveringWiki"
        @select="handleDownloadWikiTree"
      >
        <FolderDown />
        {{ t('lark.docx.download_wiki_tree') }}
      </DropdownMenuItem>
      <p
        v-if="wikiDownloadError"
        role="alert"
        class="px-2 py-1 text-xs text-destructive"
      >
        {{ wikiDownloadError }}
      </p>
      <DropdownMenuItem @select="handleOpenBatchDownloadPage">
        <FolderDown />
        {{ t('lark.docx.batch_download') }}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        :as-child="true"
        class="underline-offset-4 hover:underline"
        href="https://github.com/whale4113/cloud-document-converter"
        target="_blank"
      >
        <a>
          <Info />
          {{ t('help.and.feedback') }}
        </a>
      </DropdownMenuItem>
      <DropdownMenuItem
        class="underline-offset-4 hover:underline"
        @select="handleOpenOptionsPage"
      >
        <Settings />
        {{ t('settings') }}
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
