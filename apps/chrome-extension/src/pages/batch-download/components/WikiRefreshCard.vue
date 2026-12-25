<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RefreshCw, X, ExternalLink } from 'lucide-vue-next'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
} from '@/components/ui/card'
import { Field, FieldLabel, FieldDescription } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import {
  buildTree,
  carryOverStatuses,
  defaultRefreshSettings,
  diffTrees,
  getWikiInfo,
  isEmptyDiff,
  parseLines,
  parsePairs,
  parseWikiUrl,
  throwIfWikiCancelled,
  validateTree,
  walkWiki,
  type BuildResult,
  type HierarchyFolder,
  type RefreshSettings,
  type TreeDiff,
} from '../wiki-hierarchy'
import { createWikiFetcher } from '../wiki-fetch'

type LogType = 'info' | 'success' | 'warn' | 'error'

const props = defineProps<{
  tree: HierarchyFolder
  /** A run is active or paused; refreshing now would change files under it. */
  busy: boolean
  hasResult: (id: string) => boolean
}>()

const emit = defineEmits<{
  apply: [tree: HierarchyFolder]
  log: [message: string, type: LogType]
}>()

const { t: translate, locale } = useI18n()

/**
 * vue-i18n can't compile messages at runtime under the extension's CSP, so
 * `{name}` placeholders are filled here instead of by vue-i18n.
 */
const t = (key: string, params: Record<string, string | number> = {}) =>
  translate(key).replace(/\{(\w+)\}/g, (m, name: string) =>
    name in params ? String(params[name]) : m,
  )

const STORAGE_KEY = 'batch_download_wiki_refresh'
interface StoredSettings {
  lastRoot?: string
  byRoot: Record<string, RefreshSettings>
}

const settings = ref<RefreshSettings>(defaultRefreshSettings())
const stored = ref<StoredSettings>({ byRoot: {} })
const loaded = ref(false)

const rootToken = computed(() => parseWikiUrl(settings.value.rootUrl)?.token)
const urlInput = ref<InstanceType<typeof Input> | null>(null)
function focusUrl() {
  const input: unknown = urlInput.value?.$el
  if (input instanceof HTMLInputElement) {
    input.scrollIntoView({ block: 'center' })
    input.focus()
  }
}
const urlInvalid = computed(
  () => settings.value.rootUrl.trim() !== '' && !rootToken.value,
)

onMounted(async () => {
  try {
    const { [STORAGE_KEY]: saved } = await chrome.storage.local.get(STORAGE_KEY)
    if (saved && typeof saved === 'object' && saved.byRoot) {
      stored.value = saved as StoredSettings
      const last = stored.value.lastRoot
      if (last && stored.value.byRoot[last]) {
        settings.value = {
          ...defaultRefreshSettings(),
          ...stored.value.byRoot[last],
        }
      }
    }
  } catch (err) {
    console.error('Failed to load wiki refresh settings:', err)
  }
  loaded.value = true
})

// Switching to a wiki seen before restores that wiki's own options.
watch(
  rootToken,
  (token, prev) => {
    if (!loaded.value || !token || token === prev) return
    const saved = stored.value.byRoot[token]
    if (saved) {
      settings.value = {
        ...defaultRefreshSettings(),
        ...saved,
        rootUrl: settings.value.rootUrl,
      }
    }
  },
  // Restore before the settings watcher can save the previous page's scope
  // under the new token.
  { flush: 'sync' },
)

watch(
  settings,
  async s => {
    if (!loaded.value || !rootToken.value) return
    stored.value.lastRoot = rootToken.value
    stored.value.byRoot[rootToken.value] = { ...s }
    try {
      await chrome.storage.local.set({
        [STORAGE_KEY]: JSON.parse(JSON.stringify(stored.value)),
      })
    } catch (err) {
      console.error('Failed to save wiki refresh settings:', err)
    }
  },
  { deep: true },
)

// ---------------------------------------------------------------------------
// Refresh: walk -> build -> preview -> apply
// ---------------------------------------------------------------------------

interface Preview {
  scope: RefreshSettings['scope']
  build: BuildResult
  merged: HierarchyFolder
  kept: number
  diff: TreeDiff
}

const walking = ref(false)
const refreshError = ref('')
const pagesFound = ref(0)
const preview = ref<Preview | null>(null)
let abort: AbortController | null = null
/** Set while a run waits for the user to decide on the preview. */
let pendingRun: ((proceed: boolean) => void) | null = null
const waitingForRun = ref(false)
const settingsLocked = computed(
  () => props.busy || walking.value || waitingForRun.value,
)

// A preview belongs to the settings snapshot that produced it.
watch(
  settings,
  () => {
    abort?.abort()
    preview.value = null
    refreshError.value = ''
    finishRun(false)
  },
  { deep: true, flush: 'sync' },
)

watch(
  () => props.busy,
  busy => {
    if (!busy) return
    abort?.abort()
    preview.value = null
    finishRun(false)
  },
)

onUnmounted(() => {
  abort?.abort()
  finishRun(false)
})

const unchanged = computed(() =>
  preview.value ? isEmptyDiff(preview.value.diff) : false,
)

const log = (m: string, type: LogType = 'info') => emit('log', m, type)

async function computePreview(): Promise<Preview | null> {
  refreshError.value = ''
  const s = { ...settings.value }
  const parsed = parseWikiUrl(s.rootUrl)
  if (!parsed) {
    log(t('batch_download.refresh.invalid_url'), 'error')
    return null
  }
  const leads = parsePairs(s.leads)
  const renames = parsePairs(s.renames)
  for (const bad of [...leads.invalid, ...renames.invalid])
    log(t('batch_download.refresh.bad_line', { line: bad }), 'warn')

  walking.value = true
  pagesFound.value = 0
  const controller = new AbortController()
  abort = controller
  const fetcher = createWikiFetcher(parsed.origin, s.rootUrl.trim())
  let result: Preview | null = null
  log(
    t('batch_download.refresh.walking_log', {
      url: s.rootUrl.trim(),
      scope: t(`batch_download.refresh.scope.${s.scope}`),
    }),
  )
  try {
    const opts = {
      fetchJson: fetcher.fetchJson,
      scope: s.scope,
      signal: controller.signal,
      onProgress: (n: number) => (pagesFound.value = n),
    }
    const walk = await walkWiki(s.rootUrl, opts)
    // Leads without a title: ask Feishu once, fall back to the token.
    for (const lead of leads.pairs) {
      if (lead.title) continue
      try {
        lead.title = (await getWikiInfo(walk.origin, lead.token, opts, 1)).title
      } catch {
        throwIfWikiCancelled(controller.signal)
        lead.title = lead.token
        log(
          t('batch_download.refresh.lead_no_title', { token: lead.token }),
          'warn',
        )
      }
    }
    throwIfWikiCancelled(controller.signal)
    log(
      t('batch_download.refresh.walked', {
        count: walk.nodes.length + (walk.scope === 'space' ? 0 : 1),
        mode: fetcher.mode(),
      }),
      'success',
    )

    const build = buildTree(walk, {
      leads: leads.pairs,
      renames: Object.fromEntries(renames.pairs.map(p => [p.token, p.title])),
      only: parseLines(s.only),
      numbering: s.numbering,
    })
    for (const d of build.dropped)
      log(
        t('batch_download.refresh.dropped', { title: d.title, url: d.url }),
        'warn',
      )
    for (const r of build.unusedRenames)
      log(t('batch_download.refresh.unused_rename', { token: r }), 'warn')

    const { tree: merged, kept } = carryOverStatuses(
      props.tree,
      build.tree,
      props.hasResult,
    )
    build.problems.push(...validateTree(merged, null))
    for (const p of build.problems) log(p, 'error')
    if (build.fileCount === 0)
      build.problems.push(t('batch_download.refresh.empty'))
    throwIfWikiCancelled(controller.signal)
    result = {
      scope: s.scope,
      build,
      merged,
      kept,
      diff: diffTrees(props.tree, build.tree),
    }
  } catch (err) {
    if (!controller.signal.aborted) {
      refreshError.value = t('batch_download.refresh.failed', {
        error: err instanceof Error ? err.message : String(err),
      })
      log(refreshError.value, 'error')
    } else log(t('batch_download.refresh.cancelled'), 'warn')
  } finally {
    await fetcher.dispose()
    walking.value = false
    abort = null
  }
  if (controller.signal.aborted && result)
    log(t('batch_download.refresh.cancelled'), 'warn')
  return controller.signal.aborted || props.busy ? null : result
}

/** "Refresh now": always show the preview, even when nothing changed. */
async function refreshNow() {
  if (props.busy || walking.value || waitingForRun.value) return
  preview.value = null
  preview.value = await computePreview()
}

function cancelWalk() {
  abort?.abort()
}

function apply() {
  const p = preview.value
  if (props.busy || walking.value || !p || p.build.problems.length) return
  emit('apply', p.merged)
  log(
    t('batch_download.refresh.applied', {
      files: p.build.fileCount,
      folders: p.build.folderCount,
      kept: p.kept,
    }),
    'success',
  )
  preview.value = null
  finishRun(true)
}

function discard() {
  preview.value = null
  finishRun(false)
}

function finishRun(proceed: boolean) {
  waitingForRun.value = false
  const resolve = pendingRun
  pendingRun = null
  resolve?.(proceed)
}

/**
 * Called by the page before Export/Resume. Resolves true to start the run.
 * Off: start immediately. On: refresh; an unchanged tree starts at once,
 * a changed one waits for Apply (start with new tree) / Keep current (start
 * with old tree) / Cancel.
 */
async function prepareRun(): Promise<boolean> {
  if (props.busy || walking.value || waitingForRun.value) return false
  preview.value = null
  if (!settings.value.beforeEachRun) return true
  if (!rootToken.value) {
    log(t('batch_download.refresh.invalid_url'), 'error')
    return false
  }
  const p = await computePreview()
  if (!p || props.busy) return false // never export after a failed or cancelled walk
  if (isEmptyDiff(p.diff) && !p.build.problems.length) {
    emit('apply', p.merged) // same pages; pick up statuses/ids consistently
    log(t('batch_download.refresh.no_changes'), 'success')
    return true
  }
  preview.value = p
  waitingForRun.value = true
  return new Promise<boolean>(resolve => (pendingRun = resolve))
}

function keepCurrentAndRun() {
  if (props.busy || walking.value) return
  preview.value = null
  log(t('batch_download.refresh.kept_current'), 'warn')
  finishRun(true)
}

defineExpose({ prepareRun, focusUrl })

const LIST_LIMIT = 100
const sections = computed(() => {
  const d = preview.value?.diff
  if (!d) return []
  return [
    {
      key: 'added',
      sign: '+',
      cls: 'status-success text-emerald-700 dark:text-emerald-400',
      rows: d.added.map(p => `${p.title}  [${p.path || 'Root'}]`),
    },
    {
      key: 'removed',
      sign: '−',
      cls: 'status-error text-destructive-foreground',
      rows: d.removed.map(p => `${p.title}  [${p.path || 'Root'}]`),
    },
    {
      key: 'renamed',
      sign: '~',
      cls: 'status-warning text-amber-800 dark:text-amber-300',
      rows: d.renamed.map(r => `${r.from}  →  ${r.to}`),
    },
    {
      key: 'moved',
      sign: '>',
      cls: 'text-primary',
      rows: d.moved.map(
        m => `${m.title}  [${m.from || 'Root'}] → [${m.to || 'Root'}]`,
      ),
    },
  ].filter(s => s.rows.length)
})
</script>

<template>
  <div class="flex flex-col" data-testid="wiki-refresh-card">
    <CardHeader class="pt-6">
      <CardTitle class="flex items-center gap-2">
        <RefreshCw class="h-4 w-4 text-primary" />
        {{ t('batch_download.refresh.title') }}
      </CardTitle>
      <CardDescription class="leading-relaxed">
        {{ t('batch_download.refresh.desc') }}
      </CardDescription>
    </CardHeader>
    <CardContent class="flex flex-col gap-4 pt-4 pb-6">
      <Field class="gap-2">
        <FieldLabel for="wiki-root-url">{{
          t('batch_download.refresh.root_url')
        }}</FieldLabel>
        <Input
          id="wiki-root-url"
          ref="urlInput"
          v-model.trim="settings.rootUrl"
          type="url"
          :disabled="settingsLocked"
          :placeholder="t('batch_download.refresh.root_url.placeholder')"
          :aria-invalid="urlInvalid"
          class="workbench-input"
          :aria-describedby="urlInvalid ? 'wiki-url-error' : undefined"
          @keydown.enter.prevent="refreshNow"
        />
        <span
          v-if="urlInvalid"
          id="wiki-url-error"
          class="status-error text-destructive-foreground text-xs"
        >
          {{ t('batch_download.refresh.invalid_url') }}
        </span>
      </Field>

      <Field class="gap-2">
        <FieldLabel for="wiki-scope">{{
          t('batch_download.refresh.scope')
        }}</FieldLabel>
        <Select v-model="settings.scope" :disabled="settingsLocked">
          <SelectTrigger
            id="wiki-scope"
            class="w-full"
            aria-describedby="wiki-scope-hint"
            data-testid="refresh-scope"
          >
            <SelectValue>{{
              t(`batch_download.refresh.scope.${settings.scope}`)
            }}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem :key="`${locale}_subtree`" value="subtree">{{
              t('batch_download.refresh.scope.subtree')
            }}</SelectItem>
            <SelectItem :key="`${locale}_space`" value="space">{{
              t('batch_download.refresh.scope.space')
            }}</SelectItem>
          </SelectContent>
        </Select>
        <FieldDescription id="wiki-scope-hint" class="leading-relaxed">
          {{ t(`batch_download.refresh.scope.${settings.scope}.hint`) }}
        </FieldDescription>
      </Field>

      <details class="advanced-options text-xs">
        <summary>
          {{ t('batch_download.refresh.advanced') }}
        </summary>
        <div class="flex flex-col gap-3 mt-4">
          <Field orientation="horizontal" class="gap-3">
            <FieldLabel for="wiki-before-run" class="text-xs flex-1">{{
              t('batch_download.refresh.before_each_run')
            }}</FieldLabel>
            <Switch
              id="wiki-before-run"
              v-model="settings.beforeEachRun"
              :disabled="settingsLocked"
              data-testid="refresh-before-run"
            />
          </Field>
          <Field orientation="horizontal" class="gap-3">
            <FieldLabel for="wiki-numbering" class="text-xs flex-1">{{
              t('batch_download.refresh.numbering')
            }}</FieldLabel>
            <Switch
              id="wiki-numbering"
              v-model="settings.numbering"
              :disabled="settingsLocked"
            />
          </Field>
          <Field class="gap-2">
            <FieldLabel for="wiki-leads">{{
              t('batch_download.refresh.leads')
            }}</FieldLabel>
            <Textarea
              id="wiki-leads"
              v-model="settings.leads"
              :disabled="settingsLocked"
              rows="3"
              spellcheck="false"
              :placeholder="t('batch_download.refresh.pairs.placeholder')"
              class="workbench-input font-mono"
            />
            <FieldDescription class="text-xs">
              {{ t('batch_download.refresh.leads.hint') }}
            </FieldDescription>
          </Field>
          <Field class="gap-2">
            <FieldLabel for="wiki-renames">{{
              t('batch_download.refresh.renames')
            }}</FieldLabel>
            <Textarea
              id="wiki-renames"
              v-model="settings.renames"
              :disabled="settingsLocked"
              rows="3"
              spellcheck="false"
              :placeholder="t('batch_download.refresh.pairs.placeholder')"
              class="workbench-input font-mono"
            />
            <FieldDescription class="text-xs">
              {{ t('batch_download.refresh.renames.hint') }}
            </FieldDescription>
          </Field>
          <Field class="gap-2">
            <FieldLabel for="wiki-only">{{
              t('batch_download.refresh.only')
            }}</FieldLabel>
            <Textarea
              id="wiki-only"
              v-model="settings.only"
              :disabled="settingsLocked"
              rows="3"
              spellcheck="false"
              :placeholder="t('batch_download.refresh.only.placeholder')"
              class="workbench-input font-mono"
            />
            <FieldDescription class="text-xs">
              {{ t('batch_download.refresh.only.hint') }}
            </FieldDescription>
          </Field>
        </div>
      </details>

      <div class="flex flex-col gap-2">
        <span class="text-xs text-muted-foreground" aria-live="polite">
          <template v-if="walking">
            {{ t('batch_download.refresh.walking', { count: pagesFound }) }}
          </template>
          <template v-else-if="busy">
            {{ t('batch_download.refresh.busy') }}
          </template>
        </span>
        <div class="flex items-center gap-2">
          <Button
            v-if="walking"
            variant="outline"
            class="workbench-button"
            @click="cancelWalk"
          >
            <X class="h-3.5 w-3.5" />
            {{ t('batch_download.refresh.cancel') }}
          </Button>
          <Button
            size="lg"
            class="workbench-button flex-1"
            :disabled="busy || walking || waitingForRun || !rootToken"
            data-testid="refresh-now"
            @click="refreshNow"
          >
            <RefreshCw :class="cn('h-3.5 w-3.5', walking && 'animate-spin')" />
            {{ t('batch_download.refresh.now') }}
          </Button>
        </div>
      </div>
      <p
        v-if="refreshError"
        class="status-error text-destructive-foreground text-xs break-words"
        role="alert"
        data-testid="refresh-error"
      >
        {{ refreshError }}
      </p>
      <p class="text-xs text-muted-foreground">
        {{ t('batch_download.refresh.preview.hint') }}
      </p>

      <!-- Preview -->
      <div
        v-if="preview"
        class="border border-border rounded-lg bg-background p-4 flex flex-col gap-3 text-xs"
        role="region"
        :aria-label="t('batch_download.refresh.preview')"
        data-testid="refresh-preview"
      >
        <h3 class="font-semibold text-sm">
          {{ t('batch_download.refresh.preview') }}
        </h3>
        <div class="text-muted-foreground">
          {{ t('batch_download.refresh.scope') }}:
          {{ t(`batch_download.refresh.scope.${preview.scope}`) }}
        </div>
        <div class="font-medium">
          {{
            t('batch_download.refresh.summary', {
              before: preview.diff.before,
              after: preview.diff.after,
              added: preview.diff.added.length,
              removed: preview.diff.removed.length,
              renamed: preview.diff.renamed.length,
              moved: preview.diff.moved.length,
            })
          }}
          <span
            v-if="preview.diff.reordered"
            class="status-warning text-amber-800 dark:text-amber-300"
          >
            · {{ t('batch_download.refresh.reordered') }}
          </span>
        </div>
        <div
          v-if="unchanged"
          class="status-success text-emerald-700 dark:text-emerald-400"
        >
          {{ t('batch_download.refresh.no_changes') }}
        </div>
        <div v-if="preview.kept" class="text-muted-foreground">
          {{ t('batch_download.refresh.kept', { count: preview.kept }) }}
        </div>

        <div class="max-h-56 overflow-y-auto leading-relaxed">
          <div v-for="s in sections" :key="s.key" class="mb-1.5">
            <div
              v-for="(row, i) in s.rows.slice(0, LIST_LIMIT)"
              :key="i"
              :class="cn('break-all', s.cls)"
            >
              {{ s.sign }} {{ row }}
            </div>
            <div
              v-if="s.rows.length > LIST_LIMIT"
              class="text-muted-foreground"
            >
              … {{ s.rows.length - LIST_LIMIT }}
            </div>
          </div>
          <div
            v-for="d in preview.build.dropped"
            :key="d.token"
            class="text-muted-foreground break-all"
          >
            {{ t('batch_download.refresh.dropped_short', { title: d.title }) }}
            <a
              :href="d.url"
              target="_blank"
              rel="noopener"
              class="inline-flex items-center underline"
              :aria-label="d.title"
              ><ExternalLink class="h-3 w-3"
            /></a>
          </div>
          <div
            v-for="(p, i) in preview.build.problems"
            :key="'p' + i"
            class="status-error text-destructive-foreground font-semibold"
          >
            {{ p }}
          </div>
        </div>

        <div class="flex flex-wrap items-center justify-end gap-2">
          <Button variant="outline" class="workbench-button" @click="discard">
            {{
              waitingForRun
                ? t('batch_download.refresh.cancel_run')
                : t('batch_download.refresh.discard')
            }}
          </Button>
          <Button
            variant="outline"
            v-if="waitingForRun"
            class="workbench-button"
            @click="keepCurrentAndRun"
          >
            {{ t('batch_download.refresh.keep_current') }}
          </Button>
          <Button
            class="workbench-button"
            :disabled="busy || walking || preview.build.problems.length > 0"
            data-testid="refresh-apply"
            @click="apply"
          >
            {{
              waitingForRun
                ? t('batch_download.refresh.apply_run')
                : t('batch_download.refresh.apply')
            }}
          </Button>
        </div>
      </div>
    </CardContent>
  </div>
</template>
