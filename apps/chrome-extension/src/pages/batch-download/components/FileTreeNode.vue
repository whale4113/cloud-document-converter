<script lang="ts">
import { type InjectionKey, type Ref } from 'vue'

export interface FileNode {
  id: string
  name: string
  type: 'file'
  url: string
  status: 'pending' | 'loading' | 'success' | 'failed' | 'skipped'
  progress?: number
  error?: string
  tabId?: number
}

export interface FolderNode {
  id: string
  name: string
  type: 'folder'
  children: (FileNode | FolderNode)[]
}

export type TreeNode = FileNode | FolderNode

export interface DragDropContext {
  draggedNodeId: Ref<string | null>
  dragOverNodeId: Ref<string | null>
  onDragStart: (e: DragEvent, node: TreeNode) => void
  onDragEnd: (e: DragEvent) => void
  onDragOver: (e: DragEvent, node: TreeNode) => void
  onDragLeave: (e: DragEvent, node: TreeNode) => void
  onDrop: (e: DragEvent, node: FolderNode) => void
}

export const DragDropKey: InjectionKey<DragDropContext> = Symbol('DragDropKey')
</script>

<script setup lang="ts">
import { ref, computed, nextTick, inject } from 'vue'
import {
  Folder,
  FolderOpen,
  FileText,
  ChevronRight,
  ChevronDown,
  Edit2,
  Trash2,
  Check,
  X,
  Loader2,
  SkipForward,
  RotateCcw,
} from 'lucide-vue-next'
import { cn } from '@/lib/utils'
import { useI18n } from 'vue-i18n'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

const { t } = useI18n()

const props = defineProps<{
  node: TreeNode
  depth: number
  selectedNodeId: string
  expandedIds: Set<string>
}>()

const emit = defineEmits<{
  (e: 'select', node: TreeNode): void
  (e: 'toggleExpand', id: string): void
  (e: 'delete', node: TreeNode): void
  (e: 'rename', node: TreeNode, newName: string): void
  (e: 'retry', node: FileNode): void
  (e: 'skip', node: FileNode): void
}>()

const isFolder = computed(() => props.node.type === 'folder')
const isExpanded = computed(() => props.expandedIds.has(props.node.id))
const isSelected = computed(() => props.selectedNodeId === props.node.id)

// Inject Drag-and-Drop Context
const dragDropCtx = inject(DragDropKey, null)

// Rename state
const isRenaming = ref(false)
const renameValue = ref('')
const renameInputRef = ref<InstanceType<typeof Input> | null>(null)

const startRename = (e: Event) => {
  e.stopPropagation()
  renameValue.value = props.node.name
  isRenaming.value = true
  nextTick(() => {
    const input: unknown = renameInputRef.value?.$el
    if (input instanceof HTMLInputElement) {
      input.focus()
      input.select()
    }
  })
}

const saveRename = (e?: Event) => {
  e?.stopPropagation()
  const trimmed = renameValue.value.trim()
  if (trimmed && trimmed !== props.node.name) {
    emit('rename', props.node, trimmed)
  }
  isRenaming.value = false
}

const cancelRename = (e: Event) => {
  e.stopPropagation()
  isRenaming.value = false
}

const handleSelect = () => {
  if (isRenaming.value) return
  emit('select', props.node)
}

const handleToggleExpand = (e: Event) => {
  e.stopPropagation()
  if (isFolder.value) {
    emit('toggleExpand', props.node.id)
  }
}
</script>

<template>
  <div class="select-none">
    <!-- Node item -->
    <div
      :style="{ paddingLeft: `${depth * 12 + 6}px` }"
      :class="
        cn(
          'group flex items-center justify-between py-2 px-2 rounded-lg cursor-pointer text-sm transition-colors duration-150 border border-transparent',
          isSelected
            ? 'bg-accent text-accent-foreground font-medium'
            : 'hover:bg-muted text-foreground',
          dragDropCtx?.draggedNodeId.value === node.id && 'opacity-40',
          dragDropCtx?.dragOverNodeId.value === node.id &&
            'bg-primary/20 border-dashed border-primary/50',
        )
      "
      role="treeitem"
      tabindex="0"
      :aria-level="depth + 1"
      :aria-selected="isSelected"
      :aria-expanded="isFolder ? isExpanded : undefined"
      @keydown.enter.self.prevent="handleSelect"
      @keydown.space.self.prevent="
        isFolder ? emit('toggleExpand', node.id) : handleSelect()
      "
      :draggable="!isRenaming"
      @dragstart="dragDropCtx?.onDragStart($event, node)"
      @dragend="dragDropCtx?.onDragEnd($event)"
      @dragover.prevent="dragDropCtx?.onDragOver($event, node)"
      @dragenter.prevent="dragDropCtx?.onDragOver($event, node)"
      @dragleave="dragDropCtx?.onDragLeave($event, node)"
      @drop="dragDropCtx?.onDrop($event, node as FolderNode)"
      @click="handleSelect"
    >
      <div class="flex items-center gap-1.5 min-w-0 flex-1">
        <!-- Chevron -->
        <Button
          variant="ghost"
          size="icon"
          v-if="isFolder"
          class="workbench-icon-button"
          :aria-label="
            t(
              isExpanded ? 'batch_download.collapse' : 'batch_download.expand',
            ) +
            ': ' +
            node.name
          "
          @click="handleToggleExpand"
        >
          <ChevronDown
            v-if="isExpanded"
            class="h-3.5 w-3.5 text-muted-foreground"
          />
          <ChevronRight v-else class="h-3.5 w-3.5 text-muted-foreground" />
        </Button>
        <span v-else class="w-9 shrink-0"></span>

        <!-- Icon -->
        <FolderOpen
          v-if="isFolder && isExpanded"
          class="h-4.5 w-4.5 text-primary flex-shrink-0"
        />
        <Folder
          v-else-if="isFolder"
          class="h-4.5 w-4.5 text-primary flex-shrink-0"
        />
        <FileText
          v-else
          class="h-4.5 w-4.5 text-muted-foreground flex-shrink-0"
        />

        <!-- Title / Input -->
        <div v-if="isRenaming" class="flex items-center gap-1 min-w-0 flex-1">
          <Input
            ref="renameInputRef"
            v-model="renameValue"
            :aria-label="t('batch_download.rename')"
            class="h-8 text-xs"
            @keydown.enter="saveRename"
            @keydown.esc="cancelRename"
            @click.stop
          />
          <Button
            variant="ghost"
            size="icon"
            class="workbench-icon-button status-success text-emerald-700 dark:text-emerald-400"
            :aria-label="t('save')"
            @click.stop="saveRename"
          >
            <Check class="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            class="workbench-icon-button status-error text-destructive-foreground"
            :aria-label="t('batch_download.refresh.cancel')"
            @click.stop="cancelRename"
          >
            <X class="h-3.5 w-3.5" />
          </Button>
        </div>
        <span v-else class="truncate min-w-0 pr-2" :title="node.name">
          {{ node.name }}
        </span>

        <!-- File Status Badge -->
        <template v-if="!isFolder && !isRenaming">
          <span
            v-if="(node as FileNode).status === 'loading'"
            class="flex items-center gap-1.5 text-xs text-primary"
            :title="t('batch_download.status.loading')"
          >
            <Loader2 class="h-3 w-3 animate-spin" />
            <span v-if="(node as FileNode).progress !== undefined">
              {{ Math.floor(((node as FileNode).progress ?? 0) * 100) }}%
            </span>
            <Button
              variant="ghost"
              size="icon"
              class="ml-1 size-6 text-destructive-foreground"
              :title="t('batch_download.skip')"
              :aria-label="t('batch_download.skip')"
              @click.stop="emit('skip', node as FileNode)"
            >
              <X class="h-3 w-3" />
            </Button>
          </span>
          <span
            v-else-if="(node as FileNode).status === 'success'"
            class="text-xs status-success text-emerald-700 dark:text-emerald-400 px-1 rounded"
            :title="t('batch_download.status.success')"
          >
            ✓
          </span>
          <span
            v-else-if="(node as FileNode).status === 'failed'"
            class="text-xs status-error text-destructive-foreground px-1 rounded"
            :title="(node as FileNode).error"
          >
            ✗
          </span>
          <span
            v-else-if="(node as FileNode).status === 'skipped'"
            class="text-xs bg-muted text-muted-foreground px-1 rounded"
          >
            {{ t('batch_download.status.skipped') }}
          </span>
        </template>
      </div>

      <!-- Action Buttons (Visible on Hover) -->
      <div
        v-if="!isRenaming"
        class="tree-actions items-center gap-0.5 flex-shrink-0"
      >
        <!-- Skip Action -->
        <Button
          variant="ghost"
          size="icon"
          v-if="
            !isFolder &&
            ((node as FileNode).status === 'pending' ||
              (node as FileNode).status === 'loading')
          "
          class="workbench-icon-button text-muted-foreground"
          :title="t('batch_download.skip')"
          :aria-label="t('batch_download.skip')"
          @click.stop="emit('skip', node as FileNode)"
        >
          <SkipForward class="h-3.5 w-3.5" />
        </Button>

        <!-- Retry Action -->
        <Button
          variant="ghost"
          size="icon"
          v-if="
            !isFolder &&
            ((node as FileNode).status === 'success' ||
              (node as FileNode).status === 'failed' ||
              (node as FileNode).status === 'skipped')
          "
          class="workbench-icon-button text-muted-foreground"
          :title="t('batch_download.retry')"
          :aria-label="t('batch_download.retry')"
          @click.stop="emit('retry', node as FileNode)"
        >
          <RotateCcw class="h-3.5 w-3.5" />
        </Button>

        <Button
          variant="ghost"
          size="icon"
          class="workbench-icon-button text-muted-foreground"
          :title="t('batch_download.rename')"
          :aria-label="t('batch_download.rename')"
          @click="startRename"
        >
          <Edit2 class="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          class="workbench-icon-button text-muted-foreground hover:text-destructive-foreground"
          :title="t('batch_download.delete')"
          :aria-label="t('batch_download.delete')"
          @click.stop="emit('delete', node)"
        >
          <Trash2 class="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>

    <!-- Children Nodes -->
    <div
      v-if="isFolder && isExpanded && (node as FolderNode).children.length > 0"
      role="group"
    >
      <FileTreeNode
        v-for="child in (node as FolderNode).children"
        :key="child.id"
        :node="child"
        :depth="depth + 1"
        :selected-node-id="selectedNodeId"
        :expanded-ids="expandedIds"
        @select="n => emit('select', n)"
        @toggle-expand="id => emit('toggleExpand', id)"
        @delete="n => emit('delete', n)"
        @rename="(n, name) => emit('rename', n, name)"
        @retry="n => emit('retry', n)"
        @skip="n => emit('skip', n)"
      />
    </div>
  </div>
</template>
