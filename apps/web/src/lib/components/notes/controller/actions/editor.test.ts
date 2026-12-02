import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalConflict, LocalNote, LocalNotebook } from '$lib/client/db';
import type { NotesFilterId } from '../models';
import type { EditorSnapshot } from '../ui-types';
import type { NotesEditorActionController } from './editor';

const mocks = vi.hoisted(() => {
  const recoveryRecords = new Map<string, Record<string, unknown>>();
  return {
    createBlankNote: vi.fn(),
    tick: vi.fn(),
    updateNoteContent: vi.fn(),
    recoveryRecords
  };
});

vi.mock('svelte', () => ({
  tick: mocks.tick
}));

vi.mock('$lib/client/store', () => ({
  createBlankNote: mocks.createBlankNote,
  updateNoteContent: mocks.updateNoteContent
}));

vi.mock('$lib/client/db', () => ({
  localDb: {
    editorRecovery: {
      get: vi.fn(async (key: string) => mocks.recoveryRecords.get(key)),
      put: vi.fn(async (value: Record<string, unknown>) => {
        mocks.recoveryRecords.set(String(value.key), value);
      }),
      delete: vi.fn(async (key: string) => {
        mocks.recoveryRecords.delete(key);
      }),
      toArray: vi.fn(async () => [...mocks.recoveryRecords.values()])
    }
  }
}));

vi.mock('$lib/client/encryption', () => ({
  encryptText: vi.fn(async (value: string) => `encrypted:${value}`),
  decryptText: vi.fn(async (value: string) => value.replace(/^encrypted:/, ''))
}));

import {
  clearSensitiveWorkspace,
  clearPendingSave,
  flushPendingSave,
  flushPendingSaveOrThrow,
  focusEditor,
  handleEditorInput,
  openDraftNote,
  redoEditorHistory,
  restoreEditorRecovery,
  selectNote,
  showStoredNoteText,
  replayFailedEditorWrites,
  editorChangeCount,
  undoEditorHistory
} from './editor';

class MemoryStorage {
  private values = new Map<string, string>();

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, String(value));
  }
}

const recoveryKey = 'author-editor-recovery-v1';
const storage = new MemoryStorage();

function note(overrides: Partial<LocalNote> = {}): LocalNote {
  return {
    id: 'note-1',
    title: 'Draft',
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

function controller(
  overrides: Partial<NotesEditorActionController> = {}
): NotesEditorActionController {
  const initialSnapshot: EditorSnapshot = { title: '', body: '' };
  return {
    bodyTextarea: null,
    bodyValue: '',
    canRedoEditor: false,
    canUndoEditor: false,
    conflicts: [] as LocalConflict[],
    editorSessionId: 0,
    filterId: 'all' as NotesFilterId,
    lastHistorySnapshot: initialSnapshot,
    notes: [],
    notebooks: [],
    pendingSaveNoteId: null,
    pendingSyncCount: 0,
    redoStack: [],
    saveTimer: null,
    selectedNote: null,
    selectedNoteIds: new Set<string>(),
    titleInput: null,
    titleValue: '',
    trash: [],
    undoStack: [],
    closeMenus: vi.fn(),
    closeNotebookMenus: vi.fn(),
    refresh: vi.fn(),
    scheduleSync: vi.fn(),
    ...overrides
  };
}

function inputEvent(value: string): Event {
  return {
    currentTarget: { value }
  } as unknown as Event;
}

describe('editor actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('localStorage', storage);
    storage.clear();
    mocks.recoveryRecords.clear();
    mocks.tick.mockResolvedValue(undefined);
    mocks.updateNoteContent.mockImplementation(
      async (id: string, title: string, body: string) =>
        note({
          id,
          title: title.trim(),
          body,
          syncStatus: 'pending',
          lastSyncedVersion: 1
        })
    );
    mocks.createBlankNote.mockImplementation(
      async ({
        title,
        body,
        notebookId
      }: {
        title: string;
        body: string;
        notebookId?: string | null;
      }) =>
        note({
          id: 'created-note',
          title: title.trim(),
          body,
          notebookId: notebookId ?? null,
          notebookIds: notebookId ? [notebookId] : [],
          syncStatus: 'pending',
          lastSyncedVersion: 0,
          lastSyncedAt: null
        })
    );
  });

  it('selects a note only after flushing pending editor text', async () => {
    const selected = note({ title: 'Selected', body: 'Text' });
    const model = controller({
      saveTimer: setTimeout(() => undefined, 1000),
      pendingSaveNoteId: 'old-note',
      titleValue: 'Unsaved',
      bodyValue: 'Text'
    });

    await selectNote(model, selected);

    expect(mocks.updateNoteContent).toHaveBeenCalledWith(
      'old-note',
      'Unsaved',
      'Text'
    );
    expect(model.selectedNote).toBe(selected);
    expect(model.titleValue).toBe('Selected');
    expect(model.bodyValue).toBe('Text');
    expect(model.closeMenus).not.toHaveBeenCalled();
    expect(model.closeNotebookMenus).toHaveBeenCalled();
  });

  it('focuses an opened note at the beginning of its body', async () => {
    const bodyTextarea = {
      value: 'A long note body',
      readOnly: false,
      scrollTop: 240,
      focus: vi.fn(),
      setSelectionRange: vi.fn()
    } as unknown as HTMLTextAreaElement;

    await focusEditor(controller({ bodyTextarea }), 'body', 'start');

    expect(bodyTextarea.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(bodyTextarea.setSelectionRange).toHaveBeenCalledWith(0, 0);
    expect(bodyTextarea.scrollTop).toBe(0);
  });

  it('records recovery text and flushes a pending edit to the selected note', async () => {
    const selected = note();
    const model = controller({
      selectedNote: selected,
      titleValue: selected.title,
      bodyValue: selected.body,
      lastHistorySnapshot: {
        title: selected.title,
        body: selected.body
      }
    });

    handleEditorInput(model, inputEvent('Body changed'), 'body');

    expect(model.bodyValue).toBe('Body changed');
    expect(model.selectedNote).toMatchObject({
      id: selected.id,
      body: 'Body changed',
      syncStatus: 'pending'
    });
    expect(model.pendingSaveNoteId).toBe(selected.id);
    await vi.waitFor(() => {
      expect(mocks.recoveryRecords.get(recoveryKey)).toMatchObject({
        noteId: selected.id,
        title: `encrypted:${selected.title}`,
        body: 'encrypted:Body changed'
      });
    });
    expect(localStorage.getItem(recoveryKey)).toBeNull();

    await flushPendingSave(model);

    expect(mocks.updateNoteContent).toHaveBeenCalledWith(
      selected.id,
      selected.title,
      'Body changed'
    );
    expect(model.saveTimer).toBeNull();
    expect(localStorage.getItem(recoveryKey)).toBeNull();
    expect(model.scheduleSync).toHaveBeenCalledWith();
  });

  it('waits for a debounced save that already started before flushing returns', async () => {
    const selected = note();
    const model = controller({
      selectedNote: selected,
      titleValue: selected.title,
      bodyValue: selected.body,
      lastHistorySnapshot: { title: selected.title, body: selected.body }
    });
    let finishSave: () => void = () => undefined;
    mocks.updateNoteContent.mockImplementationOnce(
      (id: string, title: string, body: string) =>
        new Promise((resolve) => {
          finishSave = () => resolve(note({ id, title, body }));
        })
    );

    handleEditorInput(model, inputEvent('Typed just before export'), 'body');
    // The debounce fires and the save starts writing, but has not finished.
    await vi.waitFor(() => expect(mocks.updateNoteContent).toHaveBeenCalled());
    expect(model.saveTimer).toBeNull();

    let flushed = false;
    const flush = flushPendingSave(model).then(() => {
      flushed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(flushed).toBe(false);

    finishSave();
    await flush;
    expect(flushed).toBe(true);
  });

  it('does not make a flush wait for the list refresh after a save', async () => {
    const selected = note();
    let finishRefresh: () => void = () => undefined;
    const model = controller({
      selectedNote: selected,
      titleValue: selected.title,
      bodyValue: selected.body,
      lastHistorySnapshot: { title: selected.title, body: selected.body },
      refresh: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishRefresh = resolve;
          })
      )
    });

    handleEditorInput(model, inputEvent('Switching notes right away'), 'body');
    await vi.waitFor(() => expect(model.refresh).toHaveBeenCalled());

    // The note is written; only the (slow) refresh is still running.
    const outcome = await Promise.race([
      flushPendingSave(model).then(() => 'flushed'),
      new Promise((resolve) => setTimeout(() => resolve('waiting'), 200))
    ]);
    expect(outcome).toBe('flushed');
    expect(mocks.updateNoteContent).toHaveBeenCalledWith(
      selected.id,
      selected.title,
      'Switching notes right away'
    );
    finishRefresh();
  });

  it("never writes the next note's text into the previous note when switching", async () => {
    const first = note({ id: 'note-a', title: 'A', body: 'A body' });
    const second = note({ id: 'note-b', title: 'B', body: 'B body' });
    const model = controller({
      selectedNote: first,
      titleValue: first.title,
      bodyValue: first.body,
      lastHistorySnapshot: { title: first.title, body: first.body }
    });
    let releaseFirstWrite: () => void = () => undefined;
    mocks.updateNoteContent.mockImplementationOnce(
      (id: string, title: string, body: string) =>
        new Promise((resolve) => {
          releaseFirstWrite = () => resolve(note({ id, title, body }));
        })
    );

    handleEditorInput(model, inputEvent('A edit 1'), 'body');
    // The debounce starts the first write, which is held.
    await vi.waitFor(() => expect(mocks.updateNoteContent).toHaveBeenCalled());
    const switching = selectNote(model, second);
    // Still showing A while the switch waits: keep typing into it.
    handleEditorInput(model, inputEvent('A edit 2'), 'body');
    releaseFirstWrite();
    await switching;
    await flushPendingSave(model);
    await vi.waitFor(() =>
      expect(mocks.updateNoteContent).toHaveBeenCalledWith(
        'note-a',
        'A',
        'A edit 2'
      )
    );

    const writesToA = mocks.updateNoteContent.mock.calls.filter(
      ([id]) => id === 'note-a'
    );
    expect(writesToA.map(([, , body]) => body)).not.toContain('B body');
    expect(model.selectedNote?.id).toBe('note-b');
  });

  it('keeps text typed into a note deleted elsewhere as a new note', async () => {
    const selected = note();
    const notify = vi.fn();
    const model = controller({
      selectedNote: selected,
      titleValue: selected.title,
      bodyValue: selected.body,
      lastHistorySnapshot: { title: selected.title, body: selected.body },
      notify
    });
    mocks.updateNoteContent.mockResolvedValue(null);

    handleEditorInput(model, inputEvent('Typed after the delete'), 'body');
    await flushPendingSave(model);
    await vi.waitFor(() => expect(mocks.createBlankNote).toHaveBeenCalled());

    expect(mocks.createBlankNote).toHaveBeenCalledWith(
      expect.objectContaining({
        title: selected.title,
        body: 'Typed after the delete'
      })
    );
    expect(notify).toHaveBeenCalledWith(
      'info',
      'Note was deleted elsewhere',
      'Your text was kept as a new note.'
    );
  });

  it('restores unsaved draft recovery into a newly created local note', async () => {
    const created = note({
      id: 'created-note',
      title: 'Recovered',
      body: 'Still here',
      notebookId: 'notebook-1',
      notebookIds: ['notebook-1']
    });
    const model = controller({
      notes: [created],
      notebooks: [notebook()],
      refresh: vi.fn(async () => undefined)
    });
    localStorage.setItem(
      recoveryKey,
      JSON.stringify({
        version: 1,
        noteId: null,
        notebookId: 'notebook-1',
        title: 'Recovered',
        body: 'Still here',
        savedAt: '2026-05-29T10:10:00.000Z'
      })
    );

    await expect(restoreEditorRecovery(model)).resolves.toBe(true);

    expect(mocks.createBlankNote).toHaveBeenCalledWith({
      title: 'Recovered',
      body: 'Still here',
      notebookId: 'notebook-1'
    });
    expect(model.selectedNote).toMatchObject({ id: 'created-note' });
    expect(model.titleValue).toBe('Recovered');
    expect(model.bodyValue).toBe('Still here');
    expect(model.scheduleSync).toHaveBeenCalledWith(0);
    expect(localStorage.getItem(recoveryKey)).toBeNull();
  });

  it('keeps recovered text whose note was deleted elsewhere as a new note', async () => {
    const notify = vi.fn();
    const model = controller({
      notes: [],
      trash: [],
      refresh: vi.fn(async () => undefined),
      notify
    });
    localStorage.setItem(
      recoveryKey,
      JSON.stringify({
        version: 1,
        noteId: 'deleted-elsewhere',
        notebookId: null,
        title: 'Unsaved',
        body: 'Last edit',
        savedAt: '2026-05-29T10:10:00.000Z'
      })
    );

    await expect(restoreEditorRecovery(model)).resolves.toBe(true);

    expect(mocks.createBlankNote).toHaveBeenCalledWith({
      title: 'Unsaved',
      body: 'Last edit',
      notebookId: null
    });
    expect(model.bodyValue).toBe('Last edit');
    expect(notify).toHaveBeenCalledWith(
      'info',
      'Recovered unsaved text',
      'Its note had been deleted, so it was kept as a new note.'
    );
  });

  it('keeps recovered text as a new note when its note is deleted during startup', async () => {
    const listed = note({ id: 'deleted-during-startup' });
    const model = controller({
      notes: [listed],
      trash: [],
      refresh: vi.fn(async () => undefined)
    });
    localStorage.setItem(
      recoveryKey,
      JSON.stringify({
        version: 1,
        noteId: listed.id,
        notebookId: null,
        title: listed.title,
        body: 'Never stored',
        savedAt: '2026-05-29T10:10:00.000Z'
      })
    );
    // Deleted in another tab after the list was loaded.
    mocks.updateNoteContent.mockResolvedValueOnce(null);

    await expect(restoreEditorRecovery(model)).resolves.toBe(true);

    expect(mocks.createBlankNote).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'Never stored' })
    );
    expect(model.bodyValue).toBe('Never stored');
  });

  it('keeps undo and redo snapshots plain text and schedules a save', () => {
    const model = controller({
      canUndoEditor: true,
      canRedoEditor: true,
      selectedNote: note(),
      titleValue: 'Second',
      bodyValue: 'Beta',
      lastHistorySnapshot: { title: 'Second', body: 'Beta' },
      undoStack: [{ title: 'First', body: 'Alpha' }]
    });

    undoEditorHistory(model);

    expect(model.titleValue).toBe('First');
    expect(model.bodyValue).toBe('Alpha');
    expect(model.redoStack).toEqual([{ title: 'Second', body: 'Beta' }]);
    expect(model.pendingSaveNoteId).toBe('note-1');

    redoEditorHistory(model);

    expect(model.titleValue).toBe('Second');
    expect(model.bodyValue).toBe('Beta');
    expect(model.undoStack.at(-1)).toEqual({ title: 'First', body: 'Alpha' });
    clearPendingSave(model);
  });

  it('keeps encrypted recovery when locking the workspace', async () => {
    const model = controller({
      conflicts: [
        {
          id: 'conflict-1',
          entityType: 'note',
          entityId: 'note-1',
          status: 'pending',
          createdAt: '2026-05-29T10:00:00.000Z',
          conflict: {} as LocalConflict['conflict']
        }
      ],
      filterId: 'trash',
      notes: [note()],
      notebooks: [notebook()],
      pendingSyncCount: 3,
      selectedNote: note(),
      selectedNoteIds: new Set(['note-1']),
      titleValue: 'Secret',
      bodyValue: 'Secret body',
      trash: [note({ id: 'trashed', trashedAt: '2026-05-29T10:00:00.000Z' })]
    });
    localStorage.setItem(
      recoveryKey,
      JSON.stringify({
        version: 1,
        noteId: 'note-1',
        notebookId: null,
        title: 'Legacy secret',
        body: 'Legacy secret body',
        savedAt: '2026-05-29T10:00:00.000Z'
      })
    );
    mocks.recoveryRecords.set(recoveryKey, {
      key: recoveryKey,
      version: 2,
      noteId: 'note-1',
      notebookId: null,
      title: 'encrypted:Secret',
      body: 'encrypted:Secret body',
      savedAt: '2026-05-29T10:00:00.000Z'
    });

    clearSensitiveWorkspace(model);

    expect(model.notes).toEqual([]);
    expect(model.notebooks).toEqual([]);
    expect(model.trash).toEqual([]);
    expect(model.conflicts).toEqual([]);
    expect(model.selectedNote).toBeNull();
    expect(model.selectedNoteIds.size).toBe(0);
    expect(model.titleValue).toBe('');
    expect(model.bodyValue).toBe('');
    expect(model.filterId).toBe('all');
    expect(model.pendingSyncCount).toBe(0);
    await vi.waitFor(() =>
      expect(localStorage.getItem(recoveryKey)).toBeNull()
    );
    expect(mocks.recoveryRecords.get(recoveryKey)).toMatchObject({
      title: 'encrypted:Secret',
      body: 'encrypted:Secret body'
    });
  });

  it('opens a blank draft without carrying pending recovery state', async () => {
    const model = controller({
      saveTimer: setTimeout(() => undefined, 1000),
      selectedNote: note(),
      titleValue: 'Old',
      bodyValue: 'Old body'
    });
    localStorage.setItem(
      recoveryKey,
      JSON.stringify({
        version: 1,
        noteId: 'note-1',
        notebookId: null,
        title: 'Old',
        body: 'Old body',
        savedAt: '2026-05-29T10:00:00.000Z'
      })
    );

    await openDraftNote(model);

    expect(model.selectedNote).toBeNull();
    expect(model.titleValue).toBe('');
    expect(model.bodyValue).toBe('');
    expect(model.saveTimer).toBeNull();
    await vi.waitFor(() =>
      expect(localStorage.getItem(recoveryKey)).toBeNull()
    );
    expect(mocks.recoveryRecords.has(recoveryKey)).toBe(false);
  });

  it('files a draft in the notebook it was started in', async () => {
    const model = controller({ filterId: 'notebook-a' as NotesFilterId });
    openDraftNote(model);
    handleEditorInput(model, inputEvent('Draft text'), 'body');
    // The list moves to another notebook before the first save.
    model.filterId = 'notebook-b' as NotesFilterId;

    await flushPendingSave(model);

    expect(mocks.createBlankNote).toHaveBeenCalledWith(
      expect.objectContaining({ notebookId: 'notebook-a' })
    );
  });

  it('retries a failed save at sign-out and throws if it fails again', async () => {
    const selected = note({ id: 'note-retry' });
    const model = controller({
      selectedNote: selected,
      titleValue: selected.title,
      bodyValue: selected.body,
      lastHistorySnapshot: { title: selected.title, body: selected.body }
    });
    mocks.updateNoteContent.mockRejectedValueOnce(new Error('disk full'));
    handleEditorInput(model, inputEvent('Edit that failed to save'), 'body');
    await expect(flushPendingSave(model)).rejects.toThrow('disk full');

    // The editor moves on; the failed text is only in memory now.
    openDraftNote(model);
    mocks.updateNoteContent.mockRejectedValueOnce(new Error('still full'));
    await expect(flushPendingSaveOrThrow(model)).rejects.toThrow('still full');

    await flushPendingSaveOrThrow(model);
    expect(mocks.updateNoteContent).toHaveBeenLastCalledWith(
      selected.id,
      selected.title,
      'Edit that failed to save'
    );
    // Stored now: nothing left to retry.
    mocks.updateNoteContent.mockClear();
    await flushPendingSaveOrThrow(model);
    expect(mocks.updateNoteContent).not.toHaveBeenCalled();
  });

  it("points a draft's newer recovery copy at the note its first save created", async () => {
    // Editor sessions only grow in the app; module state from earlier tests
    // must not see this one as a draft they created.
    const model = controller({ editorSessionId: 9000 });
    openDraftNote(model);
    let finishInsert: () => void = () => undefined;
    mocks.createBlankNote.mockImplementationOnce(
      async ({ title, body }: { title: string; body: string }) => {
        await new Promise<void>((resolve) => {
          finishInsert = resolve;
        });
        return note({ id: 'held-draft', title, body });
      }
    );

    handleEditorInput(model, inputEvent('First words'), 'body');
    const firstSave = flushPendingSave(model);
    await vi.waitFor(() => expect(mocks.createBlankNote).toHaveBeenCalled());
    // Newer text reaches the recovery copy while the insert is held.
    handleEditorInput(model, inputEvent('First words and more'), 'body');
    await vi.waitFor(() =>
      expect(mocks.recoveryRecords.get(recoveryKey)).toMatchObject({
        noteId: null,
        body: 'encrypted:First words and more'
      })
    );

    finishInsert();
    await firstSave;

    // A reload now updates that note instead of creating a second one.
    await vi.waitFor(() =>
      expect(mocks.recoveryRecords.get(recoveryKey)).toMatchObject({
        noteId: 'held-draft',
        body: 'encrypted:First words and more'
      })
    );
    clearPendingSave(model);
  });

  it('does not retry a write whose text was stored when only its refresh failed', async () => {
    const selected = note({ id: 'note-refresh' });
    let failRefresh: (error: Error) => void = () => undefined;
    const refresh = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            failRefresh = reject;
          })
      )
      .mockResolvedValue(undefined);
    const model = controller({
      selectedNote: selected,
      titleValue: selected.title,
      bodyValue: selected.body,
      lastHistorySnapshot: { title: selected.title, body: selected.body },
      refresh
    });

    handleEditorInput(model, inputEvent('Older text'), 'body');
    const olderSave = flushPendingSave(model);
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    handleEditorInput(model, inputEvent('Newer text'), 'body');
    const newerSave = flushPendingSave(model);
    await vi.waitFor(() =>
      expect(mocks.updateNoteContent).toHaveBeenLastCalledWith(
        selected.id,
        selected.title,
        'Newer text'
      )
    );
    // The older write's list refresh fails after the newer text is stored.
    failRefresh(new Error('refresh failed'));
    await expect(olderSave).rejects.toThrow('refresh failed');
    await newerSave;

    mocks.updateNoteContent.mockClear();
    await flushPendingSaveOrThrow(model);
    expect(mocks.updateNoteContent).not.toHaveBeenCalled();
  });

  it('shows text pulled from another device when the editor has nothing pending', () => {
    const open = note({ id: 'note-pulled', body: 'Old body' });
    const model = controller({
      selectedNote: open,
      titleValue: `${open.title} `,
      bodyValue: open.body
    });
    const inputs = editorChangeCount();

    // Same text (the trailing space just typed is not stored): left alone.
    showStoredNoteText(model, open, inputs);
    expect(model.titleValue).toBe(`${open.title} `);

    showStoredNoteText(model, { ...open, body: 'Pulled body' }, inputs);
    expect(model.bodyValue).toBe('Pulled body');
  });

  it('keeps the editor text when an input landed during the refresh', () => {
    const open = note({ id: 'note-typing', body: 'Old body' });
    const model = controller({
      selectedNote: open,
      titleValue: open.title,
      bodyValue: open.body,
      lastHistorySnapshot: { title: open.title, body: open.body }
    });
    const inputs = editorChangeCount();
    handleEditorInput(model, inputEvent('Typed meanwhile'), 'body');

    showStoredNoteText(model, { ...open, body: 'Pulled body' }, inputs);

    expect(model.bodyValue).toBe('Typed meanwhile');
    clearPendingSave(model);
  });

  it('keeps the recovery copy of a failed save when a new note is started', async () => {
    const model = controller({ editorSessionId: 9100 });
    openDraftNote(model);
    mocks.createBlankNote.mockRejectedValueOnce(new Error('quota exceeded'));
    handleEditorInput(model, inputEvent('Only copy'), 'body');
    await expect(flushPendingSave(model)).rejects.toThrow('quota exceeded');
    await vi.waitFor(() =>
      expect(mocks.recoveryRecords.get(recoveryKey)).toMatchObject({
        body: 'encrypted:Only copy'
      })
    );

    openDraftNote(model);
    await flushPendingSave(model);

    expect(mocks.recoveryRecords.get(recoveryKey)).toMatchObject({
      body: 'encrypted:Only copy'
    });
    // Stored on the next try; the copy is no longer needed then.
    await flushPendingSaveOrThrow(model);
  });

  it('keeps the newer editor text when the open note is clicked in the list', async () => {
    const open = note({ id: 'note-reselect', body: 'Old body' });
    const model = controller({
      selectedNote: open,
      titleValue: open.title,
      bodyValue: open.body,
      lastHistorySnapshot: { title: open.title, body: open.body }
    });
    handleEditorInput(model, inputEvent('Newer body'), 'body');

    // The list row still holds the note as it was before the save.
    await selectNote(model, open);

    expect(model.bodyValue).toBe('Newer body');
  });

  it("does not hold back another note's pulled text while one save failed", async () => {
    const failing = note({ id: 'note-failing' });
    const model = controller({
      selectedNote: failing,
      titleValue: failing.title,
      bodyValue: failing.body,
      lastHistorySnapshot: { title: failing.title, body: failing.body }
    });
    mocks.updateNoteContent.mockRejectedValueOnce(new Error('disk full'));
    handleEditorInput(model, inputEvent('Unsaved'), 'body');
    await expect(flushPendingSave(model)).rejects.toThrow('disk full');

    const other = note({ id: 'note-clean', body: 'Old body' });
    await selectNote(model, other);
    const changes = editorChangeCount();
    showStoredNoteText(model, { ...other, body: 'Pulled body' }, changes);

    expect(model.bodyValue).toBe('Pulled body');
    await flushPendingSaveOrThrow(model);
  });

  it('keeps a failed save in a record of its own and stores it on the next start', async () => {
    const failing = note({ id: 'note-replay' });
    const model = controller({
      selectedNote: failing,
      titleValue: failing.title,
      bodyValue: failing.body,
      lastHistorySnapshot: { title: failing.title, body: failing.body },
      notes: [failing]
    });
    mocks.updateNoteContent.mockRejectedValueOnce(new Error('disk full'));
    handleEditorInput(model, inputEvent('Failed text'), 'body');
    await expect(flushPendingSave(model)).rejects.toThrow('disk full');
    const failedKey = 'author-editor-recovery-v1:failed:note-replay';
    await vi.waitFor(() =>
      expect(mocks.recoveryRecords.get(failedKey)).toMatchObject({
        noteId: 'note-replay',
        body: 'encrypted:Failed text'
      })
    );

    // The next start (the page was reloaded before a retry).
    mocks.updateNoteContent.mockClear();
    await expect(replayFailedEditorWrites(model)).resolves.toBe(1);
    expect(mocks.updateNoteContent).toHaveBeenCalledWith(
      'note-replay',
      failing.title,
      'Failed text'
    );
    expect(mocks.recoveryRecords.has(failedKey)).toBe(false);
    // This page still holds the failure in memory; a retry clears it.
    await flushPendingSaveOrThrow(model);
  });

  it('skips a retry when a newer write of the same note landed first', async () => {
    const open = note({ id: 'note-retry-order' });
    const model = controller({
      selectedNote: open,
      titleValue: open.title,
      bodyValue: open.body,
      lastHistorySnapshot: { title: open.title, body: open.body }
    });
    mocks.updateNoteContent.mockRejectedValueOnce(new Error('disk full'));
    handleEditorInput(model, inputEvent('Older text'), 'body');
    await expect(flushPendingSave(model)).rejects.toThrow('disk full');

    // A newer edit is queued before the retry and stored first.
    handleEditorInput(model, inputEvent('Newer text'), 'body');
    const newer = flushPendingSave(model);
    await flushPendingSaveOrThrow(model);
    await newer;

    expect(mocks.updateNoteContent).toHaveBeenLastCalledWith(
      open.id,
      open.title,
      'Newer text'
    );
  });
});
