import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  LocalNote,
  LocalNotebook,
  LocalNoteSnapshot
} from '$lib/client/db';
import type { NotesFilterId } from '../models';
import type { NotesLibraryActionController } from './library';

const mocks = vi.hoisted(() => ({
  assignNoteToNotebook: vi.fn(),
  createNotebook: vi.fn(),
  deleteNotebook: vi.fn(),
  deleteNotePermanently: vi.fn(),
  loadNoteSnapshots: vi.fn(),
  moveNoteToTrash: vi.fn(),
  notebookNameExists: vi.fn(),
  renameNotebook: vi.fn(),
  setNoteFavorite: vi.fn(),
  restoreNoteSnapshot: vi.fn(),
  restoreNote: vi.fn()
}));

vi.mock('$lib/client/store', () => ({
  assignNoteToNotebook: mocks.assignNoteToNotebook,
  createNotebook: mocks.createNotebook,
  deleteNotebook: mocks.deleteNotebook,
  deleteNotePermanently: mocks.deleteNotePermanently,
  loadNoteSnapshots: mocks.loadNoteSnapshots,
  moveNoteToTrash: mocks.moveNoteToTrash,
  notebookNameExists: mocks.notebookNameExists,
  renameNotebook: mocks.renameNotebook,
  setNoteFavorite: mocks.setNoteFavorite,
  restoreNoteSnapshot: mocks.restoreNoteSnapshot,
  restoreNote: mocks.restoreNote
}));

import {
  assignNotebookForNote,
  assignNotebookForSelected,
  clearSelectedNotes,
  closeNoteHistory,
  confirmDeleteNotebook,
  contextCreateNotebookForNote,
  deleteNotePermanentlyFromRow,
  deleteSelectedNotesPermanently,
  openNoteHistory,
  restoreSelectedNotes,
  restoreSelectedHistorySnapshot,
  selectedNotesHaveNotebook,
  selectHistorySnapshot,
  submitNewNotebookMenu,
  submitRenameNotebook,
  toggleAllVisibleNotes,
  toggleNoteFavorite,
  toggleNoteSelection,
  toggleSelectedNotebookMenu,
  trashSelectedNotes,
  undoMoveToTrash
} from './library';

function note(overrides: Partial<LocalNote> = {}): LocalNote {
  return {
    id: 'note-1',
    title: 'Note',
    body: 'Body',
    notebookIds: [],
    notebookId: null,
    createdAt: '2026-05-29T10:00:00.000Z',
    updatedAt: '2026-05-29T10:00:00.000Z',
    deletedAt: null,
    trashedAt: null,
    isFavorite: false,
    deviceId: 'device-1',
    version: 1,
    syncStatus: 'synced',
    lastSyncedVersion: 1,
    lastSyncedAt: '2026-05-29T10:00:00.000Z',
    ...overrides
  };
}

function notebook(overrides: Partial<LocalNotebook> = {}): LocalNotebook {
  return {
    id: 'notebook-1',
    name: 'Work',
    createdAt: '2026-05-29T10:00:00.000Z',
    updatedAt: '2026-05-29T10:00:00.000Z',
    deletedAt: null,
    deviceId: 'device-1',
    version: 1,
    syncStatus: 'synced',
    lastSyncedVersion: 1,
    lastSyncedAt: '2026-05-29T10:00:00.000Z',
    ...overrides
  };
}

function snapshot(
  overrides: Partial<LocalNoteSnapshot> = {}
): LocalNoteSnapshot {
  return {
    ...note(),
    snapshotId: 'snapshot-1',
    savedAt: '2026-05-29T10:05:00.000Z',
    reason: 'edit',
    ...overrides
  };
}

function controller(
  overrides: Partial<NotesLibraryActionController> = {}
): NotesLibraryActionController {
  return {
    deletingNotebookId: null,
    filterId: 'all' as NotesFilterId,
    historyLoading: false,
    historyOpen: false,
    historySnapshots: [],
    linkingNoteId: null,
    loginOpen: false,
    newNotebookOpen: false,
    notebookError: '',
    notebookNameValue: '',
    notebooks: [],
    notes: [],
    renameNotebookError: '',
    renameNotebookValue: '',
    renamingNotebookId: null,
    selectedActiveNoteCount: 0,
    selectedHistorySnapshotId: null,
    selectedNote: null,
    selectedNoteIds: new Set<string>(),
    selectedNotebookMenuOpen: false,
    selectedNotes: [],
    selectedTrashedNoteCount: 0,
    trash: [],
    visibleNotes: [],
    clearSelectedNotes: vi.fn(),
    closeContextMenu: vi.fn(),
    flushPendingSave: vi.fn(),
    editorSessionId: 1,
    fileDraftInNotebook: vi.fn(),
    draftNoteId: vi.fn(() => null),
    localNotebookNameExists: vi.fn(() => false),
    newNote: vi.fn(),
    notify: vi.fn(),
    refresh: vi.fn(),
    selectNote: vi.fn(),
    ...overrides
  };
}

describe('library actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.assignNoteToNotebook.mockImplementation(
      async (id: string, notebookId: string | null, assigned: boolean) =>
        note({
          id,
          notebookId: assigned ? notebookId : null,
          notebookIds: assigned && notebookId ? [notebookId] : [],
          syncStatus: 'pending'
        })
    );
    mocks.createNotebook.mockResolvedValue(notebook());
    mocks.deleteNotebook.mockResolvedValue(undefined);
    mocks.deleteNotePermanently.mockResolvedValue(true);
    mocks.loadNoteSnapshots.mockResolvedValue([]);
    mocks.moveNoteToTrash.mockResolvedValue('2026-05-29T11:00:00.000Z');
    mocks.notebookNameExists.mockResolvedValue(false);
    mocks.renameNotebook.mockResolvedValue(notebook({ name: 'Renamed' }));
    mocks.setNoteFavorite.mockImplementation(
      async (id: string, isFavorite: boolean) =>
        note({ id, isFavorite, syncStatus: 'pending' })
    );
    mocks.restoreNoteSnapshot.mockResolvedValue(null);
    mocks.restoreNote.mockResolvedValue(true);
  });

  it('keeps note selection stable and closes notebook menus', () => {
    const first = note({ id: 'note-1' });
    const second = note({ id: 'note-2' });
    const model = controller({
      selectedNoteIds: new Set(['note-1']),
      selectedNotebookMenuOpen: true,
      visibleNotes: [first, second]
    });

    toggleNoteSelection(model, second, true);
    expect(model.selectedNoteIds).toEqual(new Set(['note-1', 'note-2']));
    expect(model.selectedNotebookMenuOpen).toBe(false);

    toggleAllVisibleNotes(model, false);
    expect(model.selectedNoteIds.size).toBe(0);

    model.selectedNoteIds = new Set(['note-1']);
    model.selectedNotebookMenuOpen = true;
    clearSelectedNotes(model);
    expect(model.selectedNoteIds.size).toBe(0);
    expect(model.selectedNotebookMenuOpen).toBe(false);
  });

  it('toggles selected notebook assignments and reports aggregate selection state', async () => {
    const first = note({ id: 'note-1', notebookIds: ['notebook-1'] });
    const second = note({ id: 'note-2', notebookIds: [] });
    const model = controller({
      selectedNotes: [first, second],
      selectedActiveNoteCount: 2
    });

    expect(selectedNotesHaveNotebook(model, 'notebook-1')).toBe(false);
    toggleSelectedNotebookMenu(model);
    expect(model.selectedNotebookMenuOpen).toBe(true);
    expect(model.closeContextMenu).toHaveBeenCalled();

    await assignNotebookForSelected(model, 'notebook-1');

    expect(mocks.assignNoteToNotebook).toHaveBeenCalledWith(
      'note-1',
      'notebook-1',
      true
    );
    expect(mocks.assignNoteToNotebook).toHaveBeenCalledWith(
      'note-2',
      'notebook-1',
      true
    );
    expect(model.selectedNotebookMenuOpen).toBe(false);
    expect(model.refresh).toHaveBeenCalled();
  });

  it('moves selected active notes to trash and selects a safe next note', async () => {
    const selected = note({ id: 'note-1' });
    const next = note({ id: 'note-2' });
    const model = controller({
      notes: [next],
      selectedNote: selected,
      selectedNotes: [selected],
      clearSelectedNotes: vi.fn()
    });

    await trashSelectedNotes(model);

    expect(model.flushPendingSave).toHaveBeenCalled();
    expect(mocks.moveNoteToTrash).toHaveBeenCalledWith('note-1');
    expect(model.clearSelectedNotes).toHaveBeenCalled();
    expect(model.refresh).toHaveBeenCalled();
    expect(model.selectNote).toHaveBeenCalledWith(next);
  });

  it('offers Undo that reverses only its own trash and reopens the open note', async () => {
    const open = note({ id: 'note-2' });
    const other = note({ id: 'note-3' });
    const model = controller({
      selectedNote: open,
      selectedNotes: [other, open]
    });
    mocks.moveNoteToTrash.mockResolvedValue('2026-05-29T11:00:00.000Z');

    await trashSelectedNotes(model);

    const [kind, title, , action] = vi.mocked(model.notify!).mock.calls[0];
    expect([kind, title, action?.label]).toEqual([
      'info',
      '2 notes moved to Trash',
      'Undo'
    ]);
    model.notes = [other, open];
    mocks.restoreNote.mockResolvedValue(true);
    await action!.run();
    expect(mocks.restoreNote).toHaveBeenCalledWith(
      'note-3',
      '2026-05-29T11:00:00.000Z'
    );
    expect(mocks.restoreNote).toHaveBeenCalledWith(
      'note-2',
      '2026-05-29T11:00:00.000Z'
    );
    expect(model.selectNote).toHaveBeenLastCalledWith(open);
  });

  it('offers Undo only for the notes this call moved to Trash', async () => {
    const first = note({ id: 'note-1' });
    const elsewhere = note({ id: 'note-2' });
    const model = controller({ selectedNotes: [first, elsewhere] });
    mocks.moveNoteToTrash
      .mockResolvedValueOnce('2026-05-29T11:00:00.000Z')
      // Already trashed in another tab.
      .mockResolvedValueOnce(null);

    await trashSelectedNotes(model);

    const [, title, , action] = vi.mocked(model.notify!).mock.calls[0];
    expect(title).toBe('Moved to Trash');
    await action!.run();
    expect(mocks.restoreNote).toHaveBeenCalledTimes(1);
    expect(mocks.restoreNote).toHaveBeenCalledWith(
      'note-1',
      '2026-05-29T11:00:00.000Z'
    );
  });

  it('reports a failed trash write and still offers Undo for the notes moved', async () => {
    const open = note({ id: 'note-2' });
    const model = controller({
      selectedNote: open,
      selectedNotes: [note({ id: 'note-1' }), open],
      // note-2 stays live: its write failed.
      notes: [open]
    });
    mocks.moveNoteToTrash
      .mockResolvedValueOnce('2026-05-29T11:00:00.000Z')
      .mockRejectedValueOnce(new Error('disk full'));

    await trashSelectedNotes(model);

    expect(model.refresh).toHaveBeenCalled();
    const calls = vi.mocked(model.notify!).mock.calls;
    expect([calls[0][1], calls[0][3]?.label]).toEqual([
      'Moved to Trash',
      'Undo'
    ]);
    expect(calls[1].slice(0, 3)).toEqual([
      'error',
      'Could not move to Trash',
      'disk full'
    ]);
    // The open note was not moved, so the editor keeps it.
    expect(model.selectNote).not.toHaveBeenCalled();
    expect(model.newNote).not.toHaveBeenCalled();
  });

  it('leaves the editor alone when a confirmed delete no longer applies', async () => {
    const trashed = note({
      id: 'trashed',
      trashedAt: '2026-05-29T10:00:00.000Z'
    });
    mocks.deleteNotePermanently.mockResolvedValue(false);
    const model = controller({
      filterId: 'trash',
      selectedNote: trashed,
      selectedNoteIds: new Set(['trashed'])
    });

    await deleteNotePermanentlyFromRow(model, trashed);
    await deleteSelectedNotesPermanently(
      model,
      new Map([['trashed', '2026-05-29T10:00:00.000Z']])
    );

    expect(model.selectNote).not.toHaveBeenCalled();
    expect(model.newNote).not.toHaveBeenCalled();
    expect(model.selectedNoteIds.has('trashed')).toBe(true);
  });

  it('keeps notes restored so far and offers Retry when Undo fails', async () => {
    const model = controller({ notes: [] });
    mocks.restoreNote
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('disk full'));

    await undoMoveToTrash(
      model,
      new Map([
        ['a', '2026-05-29T11:00:00.000Z'],
        ['b', '2026-05-29T11:00:00.000Z']
      ]),
      null
    );

    expect(model.refresh).toHaveBeenCalled();
    const [kind, title, message, action] = vi.mocked(model.notify!).mock
      .calls[0];
    expect([kind, title, message, action?.label]).toEqual([
      'error',
      'Undo failed',
      'disk full',
      'Retry'
    ]);
  });

  it('restores and permanently deletes selected trashed notes explicitly', async () => {
    const trashed = note({
      id: 'trashed',
      trashedAt: '2026-05-29T10:00:00.000Z'
    });
    const restored = note({ id: 'trashed', trashedAt: null });
    const model = controller({
      notes: [restored],
      selectedNotes: [trashed],
      clearSelectedNotes: vi.fn()
    });

    await restoreSelectedNotes(model);

    expect(mocks.restoreNote).toHaveBeenCalledWith('trashed');
    expect(model.filterId).toBe('all');
    expect(model.clearSelectedNotes).toHaveBeenCalled();
    expect(model.selectNote).toHaveBeenCalledWith(restored);

    await deleteSelectedNotesPermanently(
      controller({
        filterId: 'trash',
        selectedNote: trashed,
        selectedNotes: [trashed],
        trash: [],
        clearSelectedNotes: vi.fn()
      }),
      new Map([['trashed', '2026-05-29T10:00:00.000Z']])
    );

    expect(mocks.deleteNotePermanently).toHaveBeenCalledWith('trashed', {
      expectedTrashedAt: '2026-05-29T10:00:00.000Z'
    });
  });

  it('creates notebooks only after local and remote duplicate checks pass', async () => {
    const selected = note({ id: 'note-1' });
    const created = notebook({ id: 'new-notebook', name: 'Ideas' });
    mocks.createNotebook.mockResolvedValueOnce(created);
    const model = controller({
      notebookNameValue: ' Ideas ',
      selectedNote: selected
    });

    await submitNewNotebookMenu(model);

    expect(mocks.notebookNameExists).toHaveBeenCalledWith('Ideas');
    expect(mocks.createNotebook).toHaveBeenCalledWith('Ideas');
    expect(mocks.assignNoteToNotebook).toHaveBeenCalledWith(
      selected.id,
      created.id,
      true
    );
    expect(model.filterId).toBe(created.id);
    expect(model.newNotebookOpen).toBe(false);
    expect(model.notebookNameValue).toBe('');
    expect(model.fileDraftInNotebook).not.toHaveBeenCalled();

    // An unsaved draft goes into the new notebook too.
    mocks.createNotebook.mockResolvedValueOnce(created);
    const drafting = controller({ notebookNameValue: 'Ideas 2' });
    await submitNewNotebookMenu(drafting);
    expect(drafting.fileDraftInNotebook).toHaveBeenCalledWith(1, created.id);

    // The note open when the user asked is filed, even if another is opened
    // while the notebook is created; so is a draft saved meanwhile.
    const asked = note({ id: 'asked' });
    const switching = controller({
      notebookNameValue: 'Ideas 3',
      selectedNote: asked
    });
    mocks.createNotebook.mockImplementationOnce(async () => {
      switching.selectedNote = note({ id: 'opened-later' });
      return created;
    });
    mocks.assignNoteToNotebook.mockClear();
    await submitNewNotebookMenu(switching);
    expect(mocks.assignNoteToNotebook).toHaveBeenCalledTimes(1);
    expect(mocks.assignNoteToNotebook).toHaveBeenCalledWith(
      'asked',
      created.id,
      true
    );
    expect(switching.selectedNote?.id).toBe('opened-later');

    mocks.createNotebook.mockResolvedValueOnce(created);
    mocks.assignNoteToNotebook.mockClear();
    const savedDraft = controller({
      notebookNameValue: 'Ideas 4',
      draftNoteId: vi.fn(() => 'draft-note')
    });
    await submitNewNotebookMenu(savedDraft);
    expect(savedDraft.flushPendingSave).toHaveBeenCalled();
    expect(mocks.assignNoteToNotebook).toHaveBeenCalledWith(
      'draft-note',
      created.id,
      true
    );

    // The note was deleted before it could be filed: said so, form closed.
    mocks.createNotebook.mockResolvedValueOnce(created);
    mocks.assignNoteToNotebook.mockResolvedValueOnce(null);
    const vanished = controller({
      notebookNameValue: 'Ideas 5',
      selectedNote: note({ id: 'vanished' }),
      newNotebookOpen: true
    });
    await submitNewNotebookMenu(vanished);
    expect(vanished.newNotebookOpen).toBe(false);
    expect(vanished.notify).toHaveBeenCalledWith(
      'error',
      'Notebook created, but the note was not added to it',
      'The note no longer exists.'
    );

    const duplicate = controller({
      notebookNameValue: 'Ideas',
      localNotebookNameExists: vi.fn(() => true)
    });
    await submitNewNotebookMenu(duplicate);
    expect(duplicate.notebookError).toBe('Notebook already exists');
  });

  it('renames and deletes notebooks without leaving selected notes orphaned', async () => {
    const target = notebook({ id: 'notebook-1', name: 'Work' });
    const selected = note({ id: 'note-1', notebookIds: ['notebook-1'] });
    const next = note({ id: 'note-2' });
    const model = controller({
      filterId: 'notebook-1',
      notes: [selected, next],
      renameNotebookValue: ' Renamed ',
      selectedNote: selected
    });

    await submitRenameNotebook(model, target);

    expect(mocks.renameNotebook).toHaveBeenCalledWith('notebook-1', 'Renamed');
    expect(model.renamingNotebookId).toBeNull();
    expect(model.renameNotebookValue).toBe('');

    await confirmDeleteNotebook(model, target);

    expect(mocks.deleteNotebook).toHaveBeenCalledWith('notebook-1');
    expect(model.filterId).toBe('all');
    expect(model.deletingNotebookId).toBeNull();
    expect(model.selectNote).toHaveBeenCalledWith(next);
  });

  it('creates a notebook from a row context and updates the selected note', async () => {
    const selected = note({ id: 'note-1' });
    const created = notebook({ id: 'context-notebook', name: 'Contexts' });
    const updated = note({
      id: selected.id,
      notebookId: created.id,
      notebookIds: [created.id]
    });
    mocks.createNotebook.mockResolvedValueOnce(created);
    mocks.assignNoteToNotebook.mockResolvedValueOnce(updated);
    const model = controller({ selectedNote: selected });

    await expect(
      contextCreateNotebookForNote(model, selected, ' Contexts ')
    ).resolves.toBeNull();

    expect(model.selectedNote).toBe(updated);
    expect(model.filterId).toBe(created.id);
    expect(model.closeContextMenu).toHaveBeenCalled();
  });

  it('updates row-level assignments and permanent deletes only trashed notes', async () => {
    const selected = note({ id: 'note-1', notebookIds: [] });
    const assigned = note({ id: 'note-1', notebookIds: ['notebook-1'] });
    mocks.assignNoteToNotebook.mockResolvedValueOnce(assigned);
    const model = controller({
      selectedNote: selected,
      selectedNoteIds: new Set(['trashed'])
    });

    await assignNotebookForNote(model, selected, 'notebook-1');

    expect(mocks.assignNoteToNotebook).toHaveBeenCalledWith(
      'note-1',
      'notebook-1',
      true
    );
    expect(model.selectedNote).toBe(assigned);

    const active = note({ id: 'active' });
    await deleteNotePermanentlyFromRow(model, active);
    expect(mocks.deleteNotePermanently).not.toHaveBeenCalled();

    const trashed = note({
      id: 'trashed',
      trashedAt: '2026-05-29T10:00:00.000Z'
    });
    await deleteNotePermanentlyFromRow(
      controller({
        selectedNote: trashed,
        selectedNoteIds: new Set(['trashed']),
        trash: [],
        filterId: 'trash'
      }),
      trashed
    );
    expect(mocks.deleteNotePermanently).toHaveBeenCalledWith('trashed', {
      expectedTrashedAt: '2026-05-29T10:00:00.000Z'
    });
  });

  it('toggles row favorites after flushing pending editor text', async () => {
    const selected = note({ id: 'note-1' });
    const model = controller({
      selectedNote: selected,
      linkingNoteId: 'note-1'
    });

    await toggleNoteFavorite(model, selected);

    expect(model.flushPendingSave).toHaveBeenCalled();
    expect(mocks.setNoteFavorite).toHaveBeenCalledWith('note-1', true);
    expect(model.selectedNote).toMatchObject({
      id: 'note-1',
      isFavorite: true,
      syncStatus: 'pending'
    });
    expect(model.linkingNoteId).toBeNull();
    expect(model.refresh).toHaveBeenCalled();

    await toggleNoteFavorite(model, note({ id: 'trashed', trashedAt: 'now' }));
    expect(mocks.setNoteFavorite).toHaveBeenCalledTimes(1);
  });

  it('opens local note history and selects the newest snapshot', async () => {
    const selected = note({ id: 'note-1' });
    const newer = snapshot({
      snapshotId: 'snapshot-newer',
      title: 'Newer',
      savedAt: '2026-05-29T10:07:00.000Z'
    });
    const older = snapshot({
      snapshotId: 'snapshot-older',
      title: 'Older',
      savedAt: '2026-05-29T10:05:00.000Z'
    });
    mocks.loadNoteSnapshots.mockResolvedValueOnce([newer, older]);
    const model = controller({
      linkingNoteId: 'note-1',
      selectedNotebookMenuOpen: true
    });

    await openNoteHistory(model, selected);

    expect(model.flushPendingSave).toHaveBeenCalled();
    expect(mocks.loadNoteSnapshots).toHaveBeenCalledWith('note-1', 50);
    expect(model.historyOpen).toBe(true);
    expect(model.historyLoading).toBe(false);
    expect(model.historySnapshots).toEqual([newer, older]);
    expect(model.selectedHistorySnapshotId).toBe('snapshot-newer');
    expect(model.selectedNotebookMenuOpen).toBe(false);
    expect(model.linkingNoteId).toBeNull();
    expect(model.closeContextMenu).toHaveBeenCalled();
  });

  it('closes local note history and reports load failures', async () => {
    const selected = note({ id: 'note-1' });
    mocks.loadNoteSnapshots.mockRejectedValueOnce(
      new Error('IndexedDB failed')
    );
    const model = controller();

    await openNoteHistory(model, selected);

    expect(model.historyOpen).toBe(false);
    expect(model.historyLoading).toBe(false);
    expect(model.historySnapshots).toEqual([]);
    expect(model.selectedHistorySnapshotId).toBeNull();
    expect(model.notify).toHaveBeenCalledWith(
      'error',
      'History unavailable',
      'IndexedDB failed'
    );
  });

  it('changes, restores, and closes selected local note history', async () => {
    const selected = note({ id: 'note-1', title: 'Current' });
    const restored = note({
      id: 'note-1',
      title: 'Historical',
      syncStatus: 'pending'
    });
    const first = snapshot({ snapshotId: 'snapshot-1' });
    const second = snapshot({ snapshotId: 'snapshot-2' });
    mocks.restoreNoteSnapshot.mockResolvedValueOnce(restored);
    const model = controller({
      historyOpen: true,
      historySnapshots: [first, second],
      notes: [restored],
      selectedHistorySnapshotId: first.snapshotId,
      selectedNote: selected
    });

    selectHistorySnapshot(model, second.snapshotId);
    await restoreSelectedHistorySnapshot(model, selected);

    expect(model.selectedHistorySnapshotId).toBeNull();
    expect(model.historyOpen).toBe(false);
    expect(model.historySnapshots).toEqual([]);
    expect(mocks.restoreNoteSnapshot).toHaveBeenCalledWith(
      'note-1',
      'snapshot-2'
    );
    expect(model.refresh).toHaveBeenCalled();
    expect(model.selectNote).toHaveBeenCalledWith(restored);
    expect(model.notify).toHaveBeenCalledWith(
      'success',
      'Version restored',
      'The restored text is saved locally and queued for sync.'
    );

    model.historyOpen = true;
    model.historyLoading = true;
    model.historySnapshots = [first];
    model.selectedHistorySnapshotId = first.snapshotId;
    closeNoteHistory(model);
    expect(model.historyOpen).toBe(false);
    expect(model.historyLoading).toBe(false);
    expect(model.historySnapshots).toEqual([]);
    expect(model.selectedHistorySnapshotId).toBeNull();
  });
});
