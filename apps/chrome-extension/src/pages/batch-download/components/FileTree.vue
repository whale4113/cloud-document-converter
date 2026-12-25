<script setup lang="ts">
import { ref, watch, computed, provide } from 'vue'
import {
  FolderPlus,
  Search,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  Download,
  Upload,
  MoreHorizontal,
  FileText,
} from 'lucide-vue-next'
import { useInitLocale } from '../../shared/i18n'
import FileTreeNode, {
  type TreeNode,
  type FolderNode,
  type FileNode,
  DragDropKey,
  type DragDropContext,
} from './FileTreeNode.vue'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu'

const { t } = useInitLocale()

const props = defineProps<{
  rootNode: FolderNode
  selectedNodeId: string
}>()

const emit = defineEmits<{
  (e: 'update:rootNode', val: FolderNode): void
  (e: 'update:selectedNodeId', val: string): void
  (e: 'retry', node: FileNode): void
  (e: 'skip', node: FileNode): void
  (e: 'exportState'): void
  (e: 'importState'): void
  (e: 'addDocuments'): void
}>()

const searchQuery = ref('')
const countDocuments = (node: TreeNode): number =>
  node.type === 'file'
    ? 1
    : node.children.reduce((sum, child) => sum + countDocuments(child), 0)
const documentCount = computed(() => countDocuments(props.rootNode))
const expandedIds = ref<Set<string>>(new Set(['root']))

// Helper to toggle expand
const handleToggleExpand = (id: string) => {
  const next = new Set(expandedIds.value)
  if (next.has(id)) {
    next.delete(id)
  } else {
    next.add(id)
  }
  expandedIds.value = next
}

// Find a node by ID in the tree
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

// Find parent folder of a node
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

// Handle Select
const handleSelect = (node: TreeNode) => {
  emit('update:selectedNodeId', node.id)
}

// Add a folder under the currently selected node
const addFolder = () => {
  let targetFolderId = props.selectedNodeId || 'root'
  let targetFolder = findNodeById(props.rootNode, targetFolderId)

  // If selected node is a file, add it to its parent folder
  if (targetFolder && targetFolder.type === 'file') {
    const parent = findParentFolder(props.rootNode, targetFolderId)
    if (parent) {
      targetFolder = parent
      targetFolderId = parent.id
    }
  }

  if (!targetFolder || targetFolder.type !== 'folder') {
    targetFolder = props.rootNode
    targetFolderId = 'root'
  }

  // Create unique folder name
  const existingFolderNames = targetFolder.children
    .filter(c => c.type === 'folder')
    .map(c => c.name)

  let name = t('batch_download.new_folder')
  let counter = 1
  while (existingFolderNames.includes(name)) {
    name = `${t('batch_download.new_folder')} (${counter})`
    counter++
  }

  const newFolder: FolderNode = {
    id: `folder_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
    name,
    type: 'folder',
    children: [],
  }

  targetFolder.children.push(newFolder)
  expandedIds.value.add(targetFolderId)
  expandedIds.value.add(newFolder.id)

  emit('update:rootNode', { ...props.rootNode })
  emit('update:selectedNodeId', newFolder.id)
}

// Handle Delete Node
const handleDeleteNode = (nodeToDelete: TreeNode) => {
  if (nodeToDelete.id === 'root') return // Cannot delete root

  const parent = findParentFolder(props.rootNode, nodeToDelete.id)
  if (parent) {
    parent.children = parent.children.filter(c => c.id !== nodeToDelete.id)

    // If deleted node was selected, select the parent folder
    if (props.selectedNodeId === nodeToDelete.id) {
      emit('update:selectedNodeId', parent.id)
    }

    emit('update:rootNode', { ...props.rootNode })
  }
}

// Handle Rename Node
const handleRenameNode = (node: TreeNode, newName: string) => {
  const target = findNodeById(props.rootNode, node.id)
  if (target) {
    target.name = newName
    emit('update:rootNode', { ...props.rootNode })
  }
}

// Expand all folders helper
const expandAll = () => {
  const ids = new Set<string>()
  const collectFolderIds = (n: TreeNode) => {
    if (n.type === 'folder') {
      ids.add(n.id)
      n.children.forEach(collectFolderIds)
    }
  }
  collectFolderIds(props.rootNode)
  expandedIds.value = ids
}

// Collapse all folders helper
const collapseAll = () => {
  expandedIds.value = new Set(['root'])
}

// Filtered tree based on search query
const filteredRootNode = computed(() => {
  if (!searchQuery.value.trim()) return props.rootNode

  const query = searchQuery.value.toLowerCase().trim()

  const filterTree = (node: TreeNode): TreeNode | null => {
    if (node.name.toLowerCase().includes(query)) {
      // If folder or file matches, return it fully
      return node
    }

    if (node.type === 'folder') {
      const matchedChildren = node.children
        .map(filterTree)
        .filter((c): c is TreeNode => c !== null)

      if (matchedChildren.length > 0) {
        return {
          ...node,
          children: matchedChildren,
        } as FolderNode
      }
    }

    return null
  }

  const result = filterTree(props.rootNode)
  return (
    (result as FolderNode) || {
      id: 'root',
      name: props.rootNode.name,
      type: 'folder',
      children: [],
    }
  )
})

// Auto expand nodes on search
watch(searchQuery, newVal => {
  if (newVal.trim()) {
    expandAll()
  }
})

// Drag and Drop implementation
const draggedNodeId = ref<string | null>(null)
const draggedNode = ref<TreeNode | null>(null)
const dragOverNodeId = ref<string | null>(null)
const expandTimeout = ref<ReturnType<typeof setTimeout> | null>(null)

// Helper: Check if childId is a descendant of parent
const isDescendant = (parent: FolderNode, childId: string): boolean => {
  for (const child of parent.children) {
    if (child.id === childId) return true
    if (child.type === 'folder') {
      if (isDescendant(child, childId)) return true
    }
  }
  return false
}

// Helper: Check if a drop target is valid
const isDropTargetValid = (targetNode: TreeNode): boolean => {
  if (!draggedNode.value) return false
  if (targetNode.type !== 'folder') return false
  if (draggedNode.value.id === targetNode.id) return false

  // A folder cannot be dropped into its own descendant
  if (
    draggedNode.value.type === 'folder' &&
    isDescendant(draggedNode.value as FolderNode, targetNode.id)
  ) {
    return false
  }
  return true
}

const handleDragStart = (e: DragEvent, node: TreeNode) => {
  // Disallow dragging the root node
  if (node.id === 'root') {
    e.preventDefault()
    return
  }
  draggedNodeId.value = node.id
  draggedNode.value = node
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', node.id)
  }
}

const handleDragEnd = (e: DragEvent) => {
  cleanupDrag()
}

const handleDragOver = (e: DragEvent, targetNode: TreeNode) => {
  if (!isDropTargetValid(targetNode)) {
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'none'
    }
    return
  }

  if (e.dataTransfer) {
    e.dataTransfer.dropEffect = 'move'
  }

  if (dragOverNodeId.value !== targetNode.id) {
    dragOverNodeId.value = targetNode.id

    // Auto-expand folder after hovering for 800ms
    if (expandTimeout.value) {
      clearTimeout(expandTimeout.value)
      expandTimeout.value = null
    }

    if (targetNode.type === 'folder' && !expandedIds.value.has(targetNode.id)) {
      expandTimeout.value = setTimeout(() => {
        if (dragOverNodeId.value === targetNode.id) {
          expandedIds.value.add(targetNode.id)
        }
      }, 800)
    }
  }
}

const handleDragLeave = (e: DragEvent, targetNode: TreeNode) => {
  if (dragOverNodeId.value === targetNode.id) {
    dragOverNodeId.value = null
    if (expandTimeout.value) {
      clearTimeout(expandTimeout.value)
      expandTimeout.value = null
    }
  }
}

const handleDrop = (e: DragEvent, targetNode: FolderNode) => {
  e.preventDefault()
  if (!draggedNode.value || !isDropTargetValid(targetNode)) {
    cleanupDrag()
    return
  }

  // 1. Find and remove from current parent
  const parent = findParentFolder(props.rootNode, draggedNode.value.id)
  if (parent) {
    parent.children = parent.children.filter(
      c => c.id !== draggedNode.value!.id,
    )
  }

  // 2. Add to target folder children
  targetNode.children.push(draggedNode.value)

  // 3. Auto-expand target folder to show items
  expandedIds.value.add(targetNode.id)

  // 4. Trigger deep reactivity/saving
  emit('update:rootNode', { ...props.rootNode })

  cleanupDrag()
}

const cleanupDrag = () => {
  draggedNodeId.value = null
  draggedNode.value = null
  dragOverNodeId.value = null
  if (expandTimeout.value) {
    clearTimeout(expandTimeout.value)
    expandTimeout.value = null
  }
}

// Provide Drag and Drop Context
provide(DragDropKey, {
  draggedNodeId,
  dragOverNodeId,
  onDragStart: handleDragStart,
  onDragEnd: handleDragEnd,
  onDragOver: handleDragOver,
  onDragLeave: handleDragLeave,
  onDrop: handleDrop,
})
</script>

<template>
  <div class="flex flex-col min-w-0">
    <!-- Explorer Header -->
    <CardHeader class="panel-heading">
      <div>
        <CardTitle class="flex items-center gap-2">
          {{ t('batch_download.documents') }}
          <span
            class="text-xs font-normal text-muted-foreground bg-muted rounded-md px-2 py-1"
          >
            {{ documentCount }} {{ t('batch_download.documents.count') }}
          </span>
        </CardTitle>
        <CardDescription class="mt-2">
          {{ t('batch_download.documents.hint') }}
        </CardDescription>
      </div>
      <div class="flex items-center gap-2">
        <Button
          variant="outline"
          class="workbench-button"
          :title="t('batch_download.new_folder')"
          @click="addFolder"
        >
          <FolderPlus class="h-4 w-4" />
          {{ t('batch_download.new_folder') }}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger as-child>
            <Button
              variant="ghost"
              size="icon"
              :aria-label="t('batch_download.more')"
              :title="t('batch_download.more')"
              data-testid="tree-more"
            >
              <MoreHorizontal class="size-5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem @select="emit('importState')">
              <Upload class="h-4 w-4" />
              {{ t('batch_download.import_state') }}
            </DropdownMenuItem>
            <DropdownMenuItem @select="emit('exportState')">
              <Download class="h-4 w-4" />
              {{ t('batch_download.export_state') }}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </CardHeader>

    <!-- Search Input -->
    <div
      class="px-5 py-3 border-b border-border flex flex-wrap items-center gap-3"
    >
      <div class="relative flex items-center flex-1 min-w-40">
        <Search class="absolute left-2.5 h-3.5 w-3.5 text-muted-foreground" />
        <Input
          v-model="searchQuery"
          type="text"
          :placeholder="t('batch_download.search')"
          :aria-label="t('batch_download.search')"
          class="workbench-input pl-8"
        />
      </div>
      <div class="flex gap-1">
        <Button
          variant="outline"
          size="sm"
          class="workbench-button"
          @click="expandAll"
        >
          {{ t('batch_download.expand') }}
        </Button>
        <Button
          variant="outline"
          size="sm"
          class="workbench-button"
          @click="collapseAll"
        >
          {{ t('batch_download.collapse') }}
        </Button>
      </div>
    </div>

    <!-- Tree Content -->
    <div
      class="flex-1 overflow-y-auto p-3 min-h-80 max-h-[600px]"
      role="tree"
      :aria-label="t('batch_download.documents')"
    >
      <!-- Root Node Details -->
      <div
        :class="
          cn(
            'group flex items-center justify-between py-2.5 px-2 rounded-lg cursor-pointer text-sm font-medium transition-colors border border-transparent',
            selectedNodeId === 'root'
              ? 'bg-accent text-accent-foreground'
              : 'hover:bg-muted text-foreground',
            dragOverNodeId === 'root' &&
              'bg-primary/20 border-dashed border-primary/50',
          )
        "
        role="treeitem"
        tabindex="0"
        :aria-selected="selectedNodeId === 'root'"
        :aria-expanded="expandedIds.has('root')"
        @keydown.enter.self.prevent="handleSelect(rootNode)"
        @keydown.space.self.prevent="handleToggleExpand('root')"
        @click="handleSelect(rootNode)"
        @dragover.prevent="handleDragOver($event, rootNode)"
        @dragenter.prevent="handleDragOver($event, rootNode)"
        @dragleave="handleDragLeave($event, rootNode)"
        @drop="handleDrop($event, rootNode)"
      >
        <div class="flex items-center gap-1.5">
          <Button
            variant="ghost"
            size="icon"
            class="workbench-icon-button"
            :aria-label="
              t(
                expandedIds.has('root')
                  ? 'batch_download.collapse'
                  : 'batch_download.expand',
              ) +
              ': ' +
              t('batch_download.root_folder')
            "
            @click.stop="handleToggleExpand('root')"
          >
            <ChevronDown
              v-if="expandedIds.has('root')"
              class="h-3.5 w-3.5 text-muted-foreground"
            />
            <ChevronRight v-else class="h-3.5 w-3.5 text-muted-foreground" />
          </Button>
          <FolderOpen
            v-if="expandedIds.has('root')"
            class="h-4.5 w-4.5 text-primary flex-shrink-0"
          />
          <Folder v-else class="h-4.5 w-4.5 text-primary flex-shrink-0" />
          <span class="truncate">{{ t('batch_download.root_folder') }}</span>
        </div>
      </div>

      <!-- Root Children Recurse -->
      <div
        v-if="expandedIds.has('root') && filteredRootNode.children.length > 0"
        class="mt-1"
      >
        <FileTreeNode
          v-for="child in filteredRootNode.children"
          :key="child.id"
          :node="child"
          :depth="1"
          :selected-node-id="selectedNodeId"
          :expanded-ids="expandedIds"
          @select="handleSelect"
          @toggle-expand="handleToggleExpand"
          @delete="handleDeleteNode"
          @rename="handleRenameNode"
          @retry="node => emit('retry', node)"
          @skip="node => emit('skip', node)"
        />
      </div>
      <div
        v-else-if="filteredRootNode.children.length === 0"
        class="text-center py-12 px-4 flex flex-col items-center"
      >
        <div class="p-4 rounded-2xl bg-muted text-primary mb-4">
          <FileText class="h-7 w-7" />
        </div>
        <h3 class="font-semibold text-sm">
          {{
            t(
              searchQuery
                ? 'batch_download.search.empty'
                : 'batch_download.empty.title',
            )
          }}
        </h3>
        <p
          v-if="!searchQuery"
          class="text-xs text-muted-foreground mt-2 max-w-80 leading-relaxed"
        >
          {{ t('batch_download.empty.desc') }}
        </p>
        <Button
          variant="outline"
          v-if="searchQuery"
          class="workbench-button mt-5"
          @click="searchQuery = ''"
        >
          {{ t('batch_download.search.clear') }}
        </Button>
        <Button
          variant="outline"
          v-else
          class="workbench-button mt-5"
          @click="emit('addDocuments')"
        >
          {{ t('batch_download.empty.add') }}
        </Button>
      </div>
    </div>
  </div>
</template>
