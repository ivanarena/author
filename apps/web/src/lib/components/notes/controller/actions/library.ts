import type {
  LocalNote,
  LocalNotebook,
  LocalNoteSnapshot
} from '$lib/client/db';
import { liveNoteNotebookIds, noteNotebookIds } from '$lib/client/note-utils';
import {
  assignNoteToNotebook,
  createNotebook,
  deleteNotebook,
  deleteNotePermanently,
  loadNoteSnapshots,
  moveNoteToTrash,
  notebookNameExists,
  renameNotebook,
  setNoteFavorite,
  restoreNoteSnapshot,
  restoreNote
} from '$lib/client/store';
import type { NotesFilterId, NotificationAction } from '../models';

export interface NotesLibraryActionController {
  deletingNotebookId: string | null;
  filterId: NotesFilterId;
  historyLoading: boolean;
  historyOpen: boolean;
  historySnapshots: LocalNoteSnapshot[];
  linkingNoteId: string | null;
  loginOpen: boolean;
  newNotebookOpen: boolean;
  notebookError: string;
  notebookNameValue: string;
  notebooks: LocalNotebook[];
  notes: LocalNote[];
  renameNotebookError: string;
  renameNotebookValue: string;
  renamingNotebookId: string | null;
  selectedActiveNoteCount: number;
  selectedHistorySnapshotId: string | null;
  selectedNote: LocalNote | null;
  selectedNoteIds: Set<string>;
  selectedNotebookMenuOpen: boolean;
  selectedNotes: LocalNote[];
  selectedTrashedNoteCount: number;
  trash: LocalNote[];
  visibleNotes: LocalNote[];

  clearSelectedNotes: () => void;
  closeContextMenu: () => void;
  flushPendingSave: () => Promise<void>;
  editorSessionId: number;
  fileDraftInNotebook: (session: number, notebookId: string) => void;
  draftNoteId: (session: number) => string | null;
  localNotebookNameExists: (name: string, excludeId?: string) => boolean;
  newNote: () => Promise<void>;
  notify?: (
    kind: 'success' | 'error' | 'info',
    title: string,
    message?: string,
    action?: NotificationAction
  ) => void;
  refresh: () => Promise<void>;
  selectNote: (note: LocalNote) => Promise<void>;
}

export function toggleNoteSelection(
  controller: NotesLibraryActionController,
  note: LocalNote,
  selected: boolean
): void {
  const next = new Set(controller.selectedNoteIds);
  if (selected) {
    next.add(note.id);
  } else {
    next.delete(note.id);
  }
  controller.selectedNoteIds = next;
  controller.selectedNotebookMenuOpen = false;
}

export function toggleAllVisibleNotes(
  controller: NotesLibraryActionController,
  selected: boolean
): void {
  const next = new Set(controller.selectedNoteIds);
  for (const note of controller.visibleNotes) {
    if (selected) {
      next.add(note.id);
    } else {
      next.delete(note.id);
    }
  }
  controller.selectedNoteIds = next;
  controller.selectedNotebookMenuOpen = false;
}

export function clearSelectedNotes(
  controller: NotesLibraryActionController
): void {
  controller.selectedNoteIds = new Set();
  controller.selectedNotebookMenuOpen = false;
}

export function toggleSelectedNotebookMenu(
  controller: NotesLibraryActionController
): void {
  if (!controller.selectedActiveNoteCount) return;
  controller.selectedNotebookMenuOpen = !controller.selectedNotebookMenuOpen;
  controller.linkingNoteId = null;
  controller.closeContextMenu();
}

export function toggleNotebookMenuForNote(
  controller: NotesLibraryActionController,
  note: LocalNote
): void {
  if (note.trashedAt) return;
  controller.linkingNoteId =
    controller.linkingNoteId === note.id ? null : note.id;
  controller.selectedNotebookMenuOpen = false;
  controller.closeContextMenu();
}

export async function assignNotebookForSelected(
  controller: NotesLibraryActionController,
  notebookId: string | null
): Promise<void> {
  const notes = controller.selectedNotes.filter((note) => !note.trashedAt);
  if (!notes.length) return;
  const assigned =
    notebookId === null
      ? false
      : !notes.every((note) => noteNotebookIds(note).includes(notebookId));
  for (const note of notes) {
    await assignNoteToNotebook(note.id, notebookId, assigned);
  }
  controller.selectedNotebookMenuOpen = false;
  await controller.refresh();
}

export function selectedNotesHaveNotebook(
  controller: NotesLibraryActionController,
  notebookId: string | null
): boolean {
  const notes = controller.selectedNotes.filter((note) => !note.trashedAt);
  if (!notes.length) return false;
  // As in the sidebar: links to deleted notebooks do not count.
  const live = new Set(controller.notebooks.map((notebook) => notebook.id));
  if (notebookId === null)
    return notes.every((note) => liveNoteNotebookIds(note, live).length === 0);
  return notes.every((note) => noteNotebookIds(note).includes(notebookId));
}

export async function trashSelectedNotes(
  controller: NotesLibraryActionController
): Promise<void> {
  const notes = controller.selectedNotes.filter((note) => !note.trashedAt);
  if (!notes.length) return;
  await controller.flushPendingSave();
  // Only the notes this call moved (each with its trash revision): a note
  // already trashed elsewhere is not offered for Undo.
  const trashedAt = new Map<string, string>();
  const openNoteId = controller.selectedNote?.id;
  // A failed write is reported, and does not hide the notes already moved
  // (or their Undo).
  const failure = await catchFailure(async () => {
    for (const note of notes) {
      const at = await moveNoteToTrash(note.id);
      if (at) trashedAt.set(note.id, at);
    }
  });
  controller.clearSelectedNotes();
  await controller.refresh();
  notifyMovedToTrash(
    controller,
    trashedAt,
    openNoteId && trashedAt.has(openNoteId) ? openNoteId : null
  );
  if (failure) notifyFailure(controller, 'Could not move to Trash', failure);
  // The open note is in the Trash now (moved here or elsewhere), not kept
  // live by a failed write.
  const selectedNoteWasTrashed = Boolean(
    openNoteId &&
    notes.some((note) => note.id === openNoteId) &&
    !controller.notes.some((note) => note.id === openNoteId)
  );

  if (selectedNoteWasTrashed) {
    const next =
      controller.notes.find((candidate) => !candidate.trashedAt) ?? null;
    if (next) {
      await controller.selectNote(next);
    } else {
      await controller.newNote();
    }
  }
}

// Runs `operation` and returns its error instead of throwing it.
async function catchFailure(
  operation: () => Promise<void>
): Promise<unknown | null> {
  try {
    await operation();
    return null;
  } catch (error) {
    return error;
  }
}

function notifyFailure(
  controller: NotesLibraryActionController,
  title: string,
  error: unknown
): void {
  controller.notify?.(
    'error',
    title,
    error instanceof Error ? error.message : 'Try again.'
  );
}

// Same "Moved to Trash · Undo" notification as the Android app. trashedAt
// comes from each trash write and identifies that operation, so an older Undo
// cannot reverse a later trash of the same note.
function notifyMovedToTrash(
  controller: NotesLibraryActionController,
  trashedAt: Map<string, string>,
  reopenNoteId: string | null
): void {
  if (!trashedAt.size) return;
  controller.notify?.(
    'info',
    trashedAt.size === 1
      ? 'Moved to Trash'
      : `${trashedAt.size} notes moved to Trash`,
    '',
    {
      label: 'Undo',
      run: () => undoMoveToTrash(controller, trashedAt, reopenNoteId)
    }
  );
}

export async function undoMoveToTrash(
  controller: NotesLibraryActionController,
  trashedAt: Map<string, string>,
  reopenNoteId: string | null
): Promise<void> {
  const restoredIds: string[] = [];
  try {
    for (const [id, at] of trashedAt) {
      // The store compares against the stored record, so a later trash of the
      // same note (another tab, a sync) is never reversed by this Undo.
      if (await restoreNote(id, at)) restoredIds.push(id);
    }
  } catch (error) {
    // Notes restored so far stay restored; Retry skips them (their trashedAt
    // no longer matches) and restores the rest.
    controller.notify?.(
      'error',
      'Undo failed',
      error instanceof Error ? error.message : 'Some notes are still in Trash',
      {
        label: 'Retry',
        run: () => undoMoveToTrash(controller, trashedAt, reopenNoteId)
      }
    );
  } finally {
    await controller.refresh();
  }
  if (!reopenNoteId || !restoredIds.includes(reopenNoteId)) return;
  const restored = controller.notes.find((note) => note.id === reopenNoteId);
  if (restored) await controller.selectNote(restored);
}

export async function restoreSelectedNotes(
  controller: NotesLibraryActionController
): Promise<void> {
  const notes = controller.selectedNotes.filter((note) => note.trashedAt);
  if (!notes.length) return;
  for (const note of notes) {
    await restoreNote(note.id);
  }
  const firstRestoredId = notes[0]?.id ?? null;
  controller.filterId = 'all';
  controller.clearSelectedNotes();
  await controller.refresh();
  const restored = firstRestoredId
    ? controller.notes.find((note) => note.id === firstRestoredId)
    : null;
  if (restored) await controller.selectNote(restored);
}

// `confirmed` holds each note's trashedAt as shown when the user confirmed:
// only that trash revision is deleted (see deleteNotePermanently).
export async function deleteSelectedNotesPermanently(
  controller: NotesLibraryActionController,
  confirmed: ReadonlyMap<string, string>
): Promise<void> {
  if (!confirmed.size) return;
  await controller.flushPendingSave();
  // Taken before refresh(), which can drop the note that is gone.
  const openNoteId = controller.selectedNote?.id;
  // The confirmed notes, not the selection now (it can change while the
  // dialog is open).
  const deletedIds = new Set<string>();
  const failure = await catchFailure(async () => {
    for (const [id, expectedTrashedAt] of confirmed) {
      if (await deleteNotePermanently(id, { expectedTrashedAt })) {
        deletedIds.add(id);
      }
    }
  });
  for (const id of deletedIds) controller.selectedNoteIds.delete(id);
  controller.selectedNoteIds = new Set(controller.selectedNoteIds);
  await controller.refresh();
  if (failure) notifyFailure(controller, 'Could not delete notes', failure);
  const selectedNoteWasDeleted = Boolean(
    openNoteId && deletedIds.has(openNoteId)
  );

  if (selectedNoteWasDeleted) {
    const next =
      controller.filterId === 'trash'
        ? (controller.trash[0] ?? null)
        : (controller.notes[0] ?? null);
    if (next) {
      await controller.selectNote(next);
    } else {
      await controller.newNote();
    }
  }
}

export async function contextCreateNotebookForNote(
  controller: NotesLibraryActionController,
  note: LocalNote,
  rawName: string
): Promise<string | null> {
  const name = rawName.trim();
  if (!name) return 'Name required';
  if (
    controller.localNotebookNameExists(name) ||
    (await notebookNameExists(name))
  ) {
    return 'Notebook already exists';
  }

  const notebook = await createNotebook(name);
  if (!notebook) return 'Notebook already exists';

  const updated = await assignNoteToNotebook(note.id, notebook.id, true);
  if (updated && controller.selectedNote?.id === note.id) {
    controller.selectedNote = updated;
  }
  controller.filterId = notebook.id;
  await controller.refresh();
  controller.closeContextMenu();
  return null;
}

export async function assignNotebookForNote(
  controller: NotesLibraryActionController,
  note: LocalNote,
  notebookId: string | null
): Promise<void> {
  const updated = await assignNoteToNotebook(
    note.id,
    notebookId,
    notebookId ? !noteNotebookIds(note).includes(notebookId) : false
  );
  if (updated && controller.selectedNote?.id === note.id) {
    controller.selectedNote = updated;
  }
  await controller.refresh();
}

export async function toggleNoteFavorite(
  controller: NotesLibraryActionController,
  note: LocalNote
): Promise<void> {
  if (note.trashedAt) return;
  await controller.flushPendingSave();
  const updated = await setNoteFavorite(note.id, !note.isFavorite);
  if (updated && controller.selectedNote?.id === note.id) {
    controller.selectedNote = updated;
  }
  controller.linkingNoteId = null;
  controller.selectedNotebookMenuOpen = false;
  await controller.refresh();
}

export function toggleNewNotebookMenu(
  controller: NotesLibraryActionController
): void {
  controller.newNotebookOpen = !controller.newNotebookOpen;
  controller.loginOpen = false;
  controller.renamingNotebookId = null;
  controller.deletingNotebookId = null;
  controller.notebookNameValue = '';
  controller.notebookError = '';
}

export async function submitNewNotebookMenu(
  controller: NotesLibraryActionController
): Promise<void> {
  const name = controller.notebookNameValue.trim();
  if (!name) {
    controller.notebookError = 'Name required';
    return;
  }

  // What was open when the user asked, not whatever is open once the
  // notebook exists: a saved note, or the draft of this editor session.
  const targetNoteId = controller.selectedNote?.trashedAt
    ? null
    : (controller.selectedNote?.id ?? null);
  const draftSession = controller.selectedNote
    ? null
    : controller.editorSessionId;

  if (
    controller.localNotebookNameExists(name) ||
    (await notebookNameExists(name))
  ) {
    controller.notebookError = 'Notebook already exists';
    return;
  }

  const notebook = await createNotebook(name);
  if (notebook) {
    controller.filterId = notebook.id;
    // The notebook exists now: the form closes even if filing fails (asking
    // again would only say it already exists).
    controller.newNotebookOpen = false;
    controller.notebookNameValue = '';
    controller.notebookError = '';
    const failure = await catchFailure(async () => {
      let noteId = targetNoteId;
      if (draftSession !== null) {
        // Unsaved, the draft's first save files it there; saved meanwhile
        // (with the old notebook), it is assigned below.
        controller.fileDraftInNotebook(draftSession, notebook.id);
        await controller.flushPendingSave();
        noteId = controller.draftNoteId(draftSession);
      }
      if (noteId) {
        const updated = await assignNoteToNotebook(noteId, notebook.id, true);
        // Gone or deleted meanwhile (another tab): nothing was filed.
        if (
          !updated ||
          updated.deletedAt ||
          !noteNotebookIds(updated).includes(notebook.id)
        ) {
          throw new Error('The note no longer exists.');
        }
        if (controller.selectedNote?.id === noteId) {
          controller.selectedNote = updated;
        }
      }
    });
    // Reported first: a failing list refresh must not hide it.
    if (failure) {
      notifyFailure(
        controller,
        `Notebook created, but the note was not added to it`,
        failure
      );
    }
    await controller.refresh();
  } else {
    controller.notebookError = 'Notebook already exists';
  }
}

export function startRenameNotebook(
  controller: NotesLibraryActionController,
  notebook: LocalNotebook
): void {
  controller.renamingNotebookId = notebook.id;
  controller.deletingNotebookId = null;
  controller.newNotebookOpen = false;
  controller.loginOpen = false;
  controller.renameNotebookValue = notebook.name;
  controller.renameNotebookError = '';
}

export function cancelRenameNotebook(
  controller: NotesLibraryActionController
): void {
  controller.renamingNotebookId = null;
  controller.renameNotebookValue = '';
  controller.renameNotebookError = '';
}

export async function submitRenameNotebook(
  controller: NotesLibraryActionController,
  notebook: LocalNotebook
): Promise<void> {
  const name = controller.renameNotebookValue.trim();
  if (!name) {
    controller.renameNotebookError = 'Name required';
    return;
  }

  if (
    controller.localNotebookNameExists(name, notebook.id) ||
    (await notebookNameExists(name, notebook.id))
  ) {
    controller.renameNotebookError = 'Notebook already exists';
    return;
  }

  const updated = await renameNotebook(notebook.id, name);
  if (!updated) {
    controller.renameNotebookError = 'Notebook already exists';
    return;
  }

  await controller.refresh();
  controller.renamingNotebookId = null;
  controller.renameNotebookValue = '';
  controller.renameNotebookError = '';
}

export function askDeleteNotebook(
  controller: NotesLibraryActionController,
  notebook: LocalNotebook
): void {
  controller.deletingNotebookId = notebook.id;
  controller.renamingNotebookId = null;
  controller.newNotebookOpen = false;
  controller.loginOpen = false;
}

export function cancelDeleteNotebook(
  controller: NotesLibraryActionController
): void {
  controller.deletingNotebookId = null;
}

export async function confirmDeleteNotebook(
  controller: NotesLibraryActionController,
  notebook: LocalNotebook
): Promise<void> {
  const selectedNoteWasInNotebook = Boolean(
    controller.selectedNote &&
    !controller.selectedNote.trashedAt &&
    noteNotebookIds(controller.selectedNote).includes(notebook.id)
  );

  await deleteNotebook(notebook.id);

  if (controller.filterId === notebook.id) {
    controller.filterId = 'all';
  }

  controller.deletingNotebookId = null;
  await controller.refresh();

  if (selectedNoteWasInNotebook) {
    const next = controller.notes.find(
      (note) => note.id !== controller.selectedNote?.id
    );
    if (next) {
      await controller.selectNote(next);
    } else {
      await controller.newNote();
    }
  }
}

export async function trashNote(
  controller: NotesLibraryActionController,
  note: LocalNote
): Promise<void> {
  const trashedAt = await moveNoteToTrash(note.id);
  await controller.refresh();

  const wasOpen = controller.selectedNote?.id === note.id;
  if (wasOpen) {
    const next =
      controller.notes.find((candidate) => candidate.id !== note.id) ?? null;
    if (next) {
      await controller.selectNote(next);
    } else {
      await controller.newNote();
    }
  }
  // Null: already trashed elsewhere, nothing for this Undo to reverse.
  if (trashedAt) {
    notifyMovedToTrash(
      controller,
      new Map([[note.id, trashedAt]]),
      wasOpen ? note.id : null
    );
  }
}

export async function restoreNoteFromRow(
  controller: NotesLibraryActionController,
  note: LocalNote
): Promise<void> {
  await restoreNote(note.id);
  controller.filterId = 'all';
  await controller.refresh();
  const restored = controller.notes.find(
    (candidate) => candidate.id === note.id
  );
  if (restored) await controller.selectNote(restored);
}

export async function openNoteHistory(
  controller: NotesLibraryActionController,
  note: LocalNote
): Promise<void> {
  if (note.trashedAt) return;
  await controller.flushPendingSave();
  controller.historyOpen = true;
  controller.historyLoading = true;
  controller.historySnapshots = [];
  controller.selectedHistorySnapshotId = null;
  controller.selectedNotebookMenuOpen = false;
  controller.linkingNoteId = null;
  controller.closeContextMenu();

  try {
    const snapshots = await loadNoteSnapshots(note.id, 50);
    controller.historySnapshots = snapshots;
    controller.selectedHistorySnapshotId = snapshots[0]?.snapshotId ?? null;
  } catch (error) {
    closeNoteHistory(controller);
    controller.notify?.(
      'error',
      'History unavailable',
      error instanceof Error ? error.message : 'Could not load local history'
    );
  } finally {
    controller.historyLoading = false;
  }
}

export function closeNoteHistory(
  controller: NotesLibraryActionController
): void {
  controller.historyOpen = false;
  controller.historyLoading = false;
  controller.historySnapshots = [];
  controller.selectedHistorySnapshotId = null;
}

export function selectHistorySnapshot(
  controller: NotesLibraryActionController,
  snapshotId: string
): void {
  if (
    !controller.historySnapshots.some(
      (snapshot) => snapshot.snapshotId === snapshotId
    )
  ) {
    return;
  }
  controller.selectedHistorySnapshotId = snapshotId;
}

export async function restoreSelectedHistorySnapshot(
  controller: NotesLibraryActionController,
  note: LocalNote
): Promise<void> {
  if (note.trashedAt || !controller.selectedHistorySnapshotId) return;
  await controller.flushPendingSave();
  const restored = await restoreNoteSnapshot(
    note.id,
    controller.selectedHistorySnapshotId
  );
  if (!restored) {
    controller.notify?.(
      'info',
      'Version unavailable',
      'This local note history entry is no longer available.'
    );
    return;
  }

  await controller.refresh();
  const current =
    controller.notes.find((candidate) => candidate.id === restored.id) ??
    restored;
  await controller.selectNote(current);
  closeNoteHistory(controller);
  controller.notify?.(
    'success',
    'Version restored',
    'The restored text is saved locally and queued for sync.'
  );
}

// Deletes the trash revision of `note` as given (the one the user confirmed).
export async function deleteNotePermanentlyFromRow(
  controller: NotesLibraryActionController,
  note: LocalNote
): Promise<void> {
  if (!note.trashedAt) return;
  await controller.flushPendingSave();
  // Restored or trashed again while the dialog was open: nothing changes.
  if (
    !(await deleteNotePermanently(note.id, {
      expectedTrashedAt: note.trashedAt
    }))
  ) {
    await controller.refresh();
    return;
  }
  const selectedNoteWasDeleted = controller.selectedNote?.id === note.id;
  controller.selectedNoteIds.delete(note.id);
  controller.selectedNoteIds = new Set(controller.selectedNoteIds);
  await controller.refresh();

  if (selectedNoteWasDeleted) {
    const next =
      controller.filterId === 'trash'
        ? (controller.trash.find((candidate) => candidate.id !== note.id) ??
          null)
        : (controller.notes[0] ?? null);
    if (next) {
      await controller.selectNote(next);
    } else {
      await controller.newNote();
    }
  }
}
