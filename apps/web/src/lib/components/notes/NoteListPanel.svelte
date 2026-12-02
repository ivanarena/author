<script lang="ts">
  import { moveMenuFocus } from './menu-keyboard';
  import { tick } from 'svelte';
  import {
    ArchiveRestore,
    FilePlus,
    FolderSymlink,
    Inbox,
    Notebook,
    Search,
    Check,
    ChevronDown,
    ArrowDownAZ,
    ArrowDownZA,
    CalendarDays,
    CalendarPlus,
    CalendarRange,
    Clock3,
    Download,
    Ellipsis,
    List,
    Share2,
    Star,
    Trash2,
    X
  } from '@lucide/svelte';
  import type { LocalNote } from '$lib/client/db';
  import { noteDisplayTitle } from '$lib/client/note-utils';
  import {
    formatListDate,
    notePreview,
    noteSortDate
  } from '$lib/client/view-model';
  import type { NoteGroupBy, NoteSort } from '$lib/client/view-model';
  import NotebookLinkMenu from './NotebookLinkMenu.svelte';
  import type { NoteListPanelModel } from './controller/page-controller.svelte.js';

  let { model }: { model: NoteListPanelModel } = $props();
  let sortMenuOpen = $state(false);
  let sortTrigger = $state<HTMLButtonElement | null>(null);
  let sortPopover = $state<HTMLElement | null>(null);
  let batchNotebookTrigger = $state<HTMLButtonElement | null>(null);

  const sortOptions: Array<{
    value: NoteSort;
    label: string;
    shortLabel: string;
    icon: typeof Clock3;
  }> = [
    {
      value: 'date-desc',
      label: 'Recently updated',
      shortLabel: 'Updated',
      icon: Clock3
    },
    {
      value: 'created-desc',
      label: 'Recently created',
      shortLabel: 'Created',
      icon: CalendarPlus
    },
    { value: 'az', label: 'A-Z', shortLabel: 'A-Z', icon: ArrowDownAZ },
    { value: 'za', label: 'Z-A', shortLabel: 'Z-A', icon: ArrowDownZA }
  ];
  const groupOptions: Array<{
    value: NoteGroupBy;
    label: string;
    shortLabel: string;
    icon: typeof Clock3;
  }> = [
    {
      value: 'smart',
      label: 'Recent ranges',
      shortLabel: 'Recent',
      icon: Clock3
    },
    { value: 'month', label: 'Month', shortLabel: 'Month', icon: CalendarDays },
    { value: 'year', label: 'Year', shortLabel: 'Year', icon: CalendarRange },
    { value: 'none', label: 'None', shortLabel: 'None', icon: List }
  ];

  const activeSort = $derived(
    sortOptions.find((option) => option.value === model.noteSort) ??
      sortOptions[0]
  );
  const activeGroup = $derived(
    groupOptions.find((option) => option.value === model.noteGroup) ??
      groupOptions[0]
  );

  function indeterminate(node: HTMLInputElement, value: boolean) {
    node.indeterminate = value;
    return {
      update(nextValue: boolean) {
        node.indeterminate = nextValue;
      }
    };
  }

  // Caps the popover to the space left in the notes panel (which clips it);
  // it scrolls, so every option stays reachable on short phone screens, also
  // after a resize or rotation while it is open. No minimum: a taller popover
  // would be cut off by the panel.
  function fitToPanel(node: HTMLElement) {
    const panel = node.closest('.notes');
    if (!panel) return;
    const fit = () => {
      const available =
        panel.getBoundingClientRect().bottom - node.getBoundingClientRect().top;
      node.style.setProperty(
        '--sort-popover-max',
        `${Math.max(0, Math.floor(available - 10))}px`
      );
    };
    const observer = new ResizeObserver(fit);
    observer.observe(panel);
    window.visualViewport?.addEventListener('resize', fit);
    fit();
    return {
      destroy() {
        observer.disconnect();
        window.visualViewport?.removeEventListener('resize', fit);
      }
    };
  }

  // Places the selected-notes menu under the button that opened it. On short
  // phones the whole panel scrolls, so a fixed offset from the panel top
  // could put it out of view; it is also scrolled into view.
  function anchorBelowTrigger(node: HTMLElement) {
    const panel = node.closest<HTMLElement>('.notes');
    const trigger = batchNotebookTrigger;
    if (!panel || !trigger) return;
    const panelRect = panel.getBoundingClientRect();
    const top =
      trigger.getBoundingClientRect().bottom -
      panelRect.top +
      panel.scrollTop +
      8;
    node.style.top = `${Math.round(top)}px`;
    node.scrollIntoView({ block: 'nearest' });
  }

  // Anchors the note menu under the More button (keyboard clicks have no
  // pointer position); ContextMenu keeps it inside the viewport.
  function openMoreMenu(event: MouseEvent, note: LocalNote) {
    event.stopPropagation();
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    model.openNoteContext(
      new MouseEvent('contextmenu', {
        clientX: rect.right,
        clientY: rect.bottom + 4
      }),
      note
    );
  }

  function sortMenuItems(): HTMLElement[] {
    return Array.from(
      sortPopover?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? []
    );
  }

  async function openSortMenu(focus: 'checked' | 'none') {
    sortMenuOpen = true;
    if (focus === 'none') return;
    await tick();
    const items = sortMenuItems();
    (
      items.find((item) => item.getAttribute('aria-checked') === 'true') ??
      items[0]
    )?.focus();
  }

  function closeSortMenu() {
    sortMenuOpen = false;
    sortTrigger?.focus();
  }

  function toggleSortMenu(event: MouseEvent) {
    if (sortMenuOpen) {
      sortMenuOpen = false;
      return;
    }
    // detail is 0 for keyboard activation: move focus into the menu then.
    void openSortMenu(event.detail === 0 ? 'checked' : 'none');
  }

  function handleSortTriggerKeydown(event: KeyboardEvent) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      void openSortMenu('checked');
      return;
    }
    closeSortMenuOnEscape(event);
  }

  function handleSortMenuKeydown(event: KeyboardEvent) {
    if (moveMenuFocus(event, sortMenuItems())) return;
    closeSortMenuOnEscape(event);
  }

  function closeSortMenuOnBlur(event: FocusEvent) {
    const nextTarget = event.relatedTarget;
    if (
      nextTarget instanceof Node &&
      event.currentTarget instanceof HTMLElement &&
      event.currentTarget.contains(nextTarget)
    ) {
      return;
    }
    sortMenuOpen = false;
  }

  // Escape closes only the popover; the window handler would otherwise close
  // the whole navigation dock.
  function closeSortMenuOnEscape(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !sortMenuOpen) return;
    event.stopPropagation();
    closeSortMenu();
  }

  function pickSort(sort: NoteSort) {
    model.setNoteSort(sort);
    closeSortMenu();
  }

  function pickGroup(group: NoteGroupBy) {
    model.setNoteGroup(group);
    closeSortMenu();
  }
</script>

<aside class="notes" aria-label="Notes">
  <div class="notes-toolbar">
    <div class="search-row">
      <label class="sr-only" for="note-search">Search notes</label>
      <Search size={14} strokeWidth={1.8} />
      <input
        id="note-search"
        type="search"
        bind:this={model.searchInput}
        bind:value={model.searchValue}
        autocomplete="off"
        placeholder="Search notes"
      />
      {#if model.searchValue}
        <button
          class="icon-button mini"
          title="Clear search"
          aria-label="Clear search"
          type="button"
          onclick={() => (model.searchValue = '')}
        >
          <X size={13} strokeWidth={1.8} />
        </button>
      {/if}
    </div>

    <div
      class="sort-menu"
      role="group"
      aria-label="Sort and group notes"
      onfocusout={closeSortMenuOnBlur}
    >
      <button
        class="sort-trigger"
        type="button"
        aria-label={`Sort and group notes: ${activeSort.label}, grouped by ${activeGroup.label}`}
        aria-haspopup="menu"
        aria-expanded={sortMenuOpen}
        bind:this={sortTrigger}
        onclick={toggleSortMenu}
        onkeydown={handleSortTriggerKeydown}
      >
        <activeSort.icon size={14} strokeWidth={1.8} />
        <span>{activeSort.shortLabel} · {activeGroup.shortLabel}</span>
        <ChevronDown size={13} strokeWidth={1.8} />
      </button>
      {#if sortMenuOpen}
        <div
          class="sort-popover"
          role="menu"
          aria-label="Sort and group notes"
          tabindex="-1"
          bind:this={sortPopover}
          use:fitToPanel
          onkeydown={handleSortMenuKeydown}
        >
          <div class="sort-popover-section">Sort notes</div>
          {#each sortOptions as option}
            <button
              type="button"
              role="menuitemradio"
              aria-checked={model.noteSort === option.value}
              class:active={model.noteSort === option.value}
              onclick={() => pickSort(option.value)}
            >
              <option.icon size={14} strokeWidth={1.8} />
              <span>{option.label}</span>
              <Check
                size={13}
                strokeWidth={1.8}
                opacity={model.noteSort === option.value ? 1 : 0}
              />
            </button>
          {/each}
          <div class="sort-popover-section">Group notes</div>
          {#each groupOptions as option}
            <button
              type="button"
              role="menuitemradio"
              aria-checked={model.noteGroup === option.value}
              class:active={model.noteGroup === option.value}
              onclick={() => pickGroup(option.value)}
            >
              <option.icon size={14} strokeWidth={1.8} />
              <span>{option.label}</span>
              <Check
                size={13}
                strokeWidth={1.8}
                opacity={model.noteGroup === option.value ? 1 : 0}
              />
            </button>
          {/each}
        </div>
      {/if}
    </div>
  </div>

  <div class="icon-row">
    <div
      class="selection-summary"
      class:selecting={model.selectedNoteCount > 0}
    >
      <label class="select-all-control">
        <input
          type="checkbox"
          checked={model.allVisibleNotesSelected}
          disabled={!model.visibleNotes.length}
          aria-label={model.allVisibleNotesSelected
            ? 'Deselect all visible notes'
            : 'Select all visible notes'}
          use:indeterminate={model.someVisibleNotesSelected &&
            !model.allVisibleNotesSelected}
          onchange={(event) =>
            model.toggleAllVisibleNotes(
              (event.currentTarget as HTMLInputElement).checked
            )}
          onclick={(event) => event.stopPropagation()}
        />
        <span
          >{model.allVisibleNotesSelected ? 'Deselect all' : 'Select all'}</span
        >
      </label>
      {#if model.selectedNoteCount}
        <span class="selection-count" role="status" aria-live="polite"
          >{model.selectedNoteCount} selected</span
        >
        <button
          class="selection-clear icon-button mini"
          type="button"
          title="Clear selected notes"
          aria-label="Clear selected notes"
          onclick={model.clearSelectedNotes}
        >
          <X size={13} strokeWidth={1.8} />
        </button>
      {/if}
    </div>
    {#if model.selectedNoteCount}
      <div
        class="batch-actions"
        role="group"
        aria-label="Selected note actions"
      >
        {#if model.selectedActiveNoteCount}
          <button
            class="icon-button mini"
            type="button"
            title="Export selected notes"
            aria-label="Export selected notes"
            onclick={() => void model.exportSelectedMarkdown()}
          >
            <Download size={14} strokeWidth={1.8} />
          </button>
          <button
            class="icon-button mini"
            type="button"
            title="Move selected to notebook"
            aria-label="Move selected to notebook"
            aria-expanded={model.selectedNotebookMenuOpen}
            bind:this={batchNotebookTrigger}
            onclick={model.toggleSelectedNotebookMenu}
          >
            <FolderSymlink size={14} strokeWidth={1.8} />
          </button>
          <button
            class="icon-button mini danger"
            type="button"
            title="Move selected to Trash"
            aria-label="Move selected to Trash"
            onclick={() => void model.trashSelectedNotes()}
          >
            <Trash2 size={14} strokeWidth={1.8} />
          </button>
        {/if}
        {#if model.selectedTrashedNoteCount}
          <button
            class="icon-button mini"
            type="button"
            title="Restore selected"
            aria-label="Restore selected"
            onclick={() => void model.restoreSelectedNotes()}
          >
            <ArchiveRestore size={14} strokeWidth={1.8} />
          </button>
          <button
            class="icon-button mini danger"
            type="button"
            title="Delete selected permanently"
            aria-label="Delete selected permanently"
            onclick={() => void model.deleteSelectedNotesPermanently()}
          >
            <Trash2 size={14} strokeWidth={1.8} />
          </button>
        {/if}
      </div>
    {/if}
    <button
      class="icon-button"
      title="New note"
      aria-label="New note"
      onclick={model.newNote}
    >
      <FilePlus size={16} strokeWidth={1.8} />
    </button>
    <p class="sync-line">
      <span
        class={`sync-state ${model.syncIndicator.tone}`}
        class:syncing={model.syncIndicator.kind === 'syncing'}
        aria-label={`Sync status: ${model.syncIndicator.label}`}
        >{model.syncIndicator.label}</span
      >
      {#if model.syncIndicator.detail}
        <span class="sync-detail">{model.syncIndicator.detail}</span>
      {/if}
    </p>
  </div>

  <div class="note-list" class:compact={model.compactView}>
    {#each model.visibleNoteGroups as group}
      {#if group.notes.length}
        {#if group.label}
          <div class="date-range">{group.label}</div>
        {/if}
        <div class="note-group" role="list" aria-label={group.label || 'Notes'}>
          {#each group.notes as note}
            {@const noteNotebookNames = model.notebookNamesForNote(note)}
            <div
              class="note-row"
              data-note-id={note.id}
              class:active={model.selectedNote?.id === note.id}
              class:selected={model.selectedNoteIds.has(note.id)}
              class:pending={note.syncStatus === 'pending'}
              class:conflicted={note.syncStatus === 'conflict'}
              role="listitem"
              oncontextmenu={(event) => model.openNoteContext(event, note)}
            >
              <label
                class="note-select-cell"
                title="Select note"
                aria-label={`Select ${noteDisplayTitle(note)}`}
              >
                <input
                  type="checkbox"
                  checked={model.selectedNoteIds.has(note.id)}
                  onclick={(event) => event.stopPropagation()}
                  onchange={(event) =>
                    model.toggleNoteSelection(
                      note,
                      (event.currentTarget as HTMLInputElement).checked
                    )}
                />
              </label>
              <button class="note-main" onclick={() => model.selectNote(note)}>
                <span class="note-heading">
                  <span class="note-title-line">
                    <span class="note-title">{noteDisplayTitle(note)}</span>
                    {#if note.isFavorite}
                      <Star
                        class="favorite-marker"
                        size={12}
                        strokeWidth={1.8}
                        fill="currentColor"
                        aria-hidden="true"
                      />
                    {/if}
                  </span>
                  {#if model.compactView}
                    {@const listDate = noteSortDate(note, model.noteSort)}
                    <time class="note-age" datetime={listDate}
                      >{formatListDate(listDate)}</time
                    >
                  {/if}
                </span>
                {#if !model.compactView}
                  <span class="note-preview"
                    >{notePreview(note) || 'No text'}</span
                  >
                  {#if noteNotebookNames.length}
                    <span class="note-notebooks">
                      <Notebook size={12} strokeWidth={1.8} />
                      <span>{noteNotebookNames.join(', ')}</span>
                    </span>
                  {/if}
                  <span class="note-context">
                    <time>Updated {formatListDate(note.updatedAt)}</time>
                    <time>Created {formatListDate(note.createdAt)}</time>
                  </span>
                {/if}
              </button>

              <div class="row-actions">
                {#if note.trashedAt}
                  <button
                    class="icon-button mini"
                    title="Restore note"
                    aria-label="Restore note"
                    onclick={(event) => {
                      event.stopPropagation();
                      void model.restoreNoteFromRow(note);
                    }}
                  >
                    <ArchiveRestore size={14} strokeWidth={1.8} />
                  </button>
                  <button
                    class="icon-button mini danger"
                    title="Delete permanently"
                    aria-label="Delete permanently"
                    onclick={(event) => {
                      event.stopPropagation();
                      void model.deleteNotePermanentlyFromRow(note);
                    }}
                  >
                    <Trash2 size={14} strokeWidth={1.8} />
                  </button>
                {:else}
                  <button
                    class="icon-button mini favorite-button"
                    class:active={note.isFavorite}
                    title={note.isFavorite
                      ? 'Remove from Favorites'
                      : 'Add to Favorites'}
                    aria-label={note.isFavorite
                      ? 'Remove from Favorites'
                      : 'Add to Favorites'}
                    aria-pressed={note.isFavorite}
                    onclick={(event) => {
                      event.stopPropagation();
                      void model.toggleNoteFavorite(note);
                    }}
                  >
                    <Star
                      size={14}
                      strokeWidth={1.8}
                      fill={note.isFavorite ? 'currentColor' : 'none'}
                    />
                  </button>
                  <button
                    class="icon-button mini"
                    title="Share note"
                    aria-label="Share note"
                    onclick={(event) => {
                      event.stopPropagation();
                      void model.shareNote(note);
                    }}
                  >
                    <Share2 size={14} strokeWidth={1.8} />
                  </button>
                  <button
                    class="icon-button mini"
                    title="Notebooks"
                    aria-label="Notebooks"
                    onclick={(event) => {
                      event.stopPropagation();
                      model.toggleNotebookMenuForNote(note);
                    }}
                  >
                    <FolderSymlink size={14} strokeWidth={1.8} />
                  </button>
                  <button
                    class="icon-button mini danger"
                    title="Move to Trash"
                    aria-label="Move to Trash"
                    onclick={(event) => {
                      event.stopPropagation();
                      void model.trashNote(note);
                    }}
                  >
                    <Trash2 size={14} strokeWidth={1.8} />
                  </button>
                {/if}
                <!-- Shown instead of the buttons above in compact rows on phones. -->
                <button
                  class="icon-button mini row-more"
                  title="More actions"
                  aria-label={`More actions for ${noteDisplayTitle(note)}`}
                  aria-haspopup="menu"
                  aria-expanded={model.contextMenu?.type === 'note' &&
                    model.contextMenu.noteId === note.id}
                  onclick={(event) => openMoreMenu(event, note)}
                >
                  <Ellipsis size={14} strokeWidth={1.8} />
                </button>
              </div>

              {#if model.linkingNoteId === note.id && !note.trashedAt}
                <NotebookLinkMenu
                  {note}
                  notebooks={model.notebooks}
                  onAssign={model.assignNotebookForNote}
                />
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    {/each}
    {#if !model.visibleNotes.length}
      <p class="empty-list">
        {model.searchValue ? 'No matching notes' : 'No notes'}
      </p>
    {/if}
  </div>

  {#if model.selectedNotebookMenuOpen && model.selectedActiveNoteCount}
    <div
      class="batch-popover"
      role="menu"
      aria-label="Selected note notebooks"
      tabindex="-1"
      use:anchorBelowTrigger
      oncontextmenu={(event) => event.preventDefault()}
    >
      <button
        role="menuitemcheckbox"
        aria-checked={model.selectedNotesHaveNotebook(null)}
        onclick={() => void model.assignNotebookForSelected(null)}
      >
        <Inbox size={14} strokeWidth={1.8} />
        <span>Unfiled</span>
      </button>
      {#each model.notebooks as notebook}
        <button
          role="menuitemcheckbox"
          aria-checked={model.selectedNotesHaveNotebook(notebook.id)}
          onclick={() => void model.assignNotebookForSelected(notebook.id)}
        >
          <Notebook size={14} strokeWidth={1.8} />
          <span>{notebook.name}</span>
        </button>
      {/each}
    </div>
  {/if}
</aside>
