import { tick } from 'svelte';
import {
  localDb,
  type LocalConflict,
  type LocalNote,
  type LocalNotebook
} from '$lib/client/db';
import { decryptText, encryptText } from '$lib/client/encryption';
import { createBlankNote, updateNoteContent } from '$lib/client/store';
import { pushEditorHistory, sameEditorSnapshot } from '../editor-history';
import type { NotesFilterId } from '../models';
import type { EditorSnapshot } from '../ui-types';

const EMPTY_NOTEBOOK_FILTERS = new Set<NotesFilterId>([
  'all',
  'favorites',
  'unfiled',
  'trash'
]);
const MAX_EDITOR_HISTORY = 120;
const EDITOR_RECOVERY_KEY = 'author-editor-recovery-v1';

interface EditorRecoverySnapshot {
  version: 2;
  noteId: string | null;
  notebookId: string | null;
  title: string;
  body: string;
  savedAt: string;
  draftKey?: string;
  inputKey?: string;
}

let editorRecoveryQueue: Promise<void> = Promise.resolve();
// Note writes run one at a time, in order: an older write can never land
// after (and overwrite) a newer one, and no two writes of the same draft
// overlap.
let noteWriteQueue: Promise<void> = Promise.resolve();

// What one note write saves, captured when the write is scheduled to run (the
// debounce firing, a flush). Saving a snapshot rather than reading the editor
// later keeps text from going to the wrong note after a switch.
interface NoteWriteSnapshot {
  noteId: string | null;
  session: number;
  title: string;
  body: string;
  notebookId: string | null;
  revision: number;
}

function captureNoteWrite(
  controller: NotesEditorActionController,
  noteId: string | null
): NoteWriteSnapshot {
  return {
    // The note shown with this text right now (a draft may have been created
    // since the save was scheduled).
    noteId: noteId ?? controller.selectedNote?.id ?? null,
    session: controller.editorSessionId,
    title: controller.titleValue,
    body: controller.bodyValue,
    notebookId: draftNotebookId(controller),
    revision: editRevision
  };
}

// Takes a still-pending (debounced) save now, before the editor switches to
// another note, and queues it without waiting.
function commitPendingSave(controller: NotesEditorActionController): void {
  if (!controller.saveTimer) return;
  const snapshot = captureNoteWrite(controller, controller.pendingSaveNoteId);
  clearPendingSave(controller);
  void queueSnapshotWrite(controller, snapshot, {
    reportFailure: true
  }).catch(() => undefined);
}

// Draft notes created by a write, per editor session: a later write of the
// same draft updates that note instead of creating a second one.
const createdDrafts = new Map<number, string>();

// Notes deleted elsewhere while open here, mapped to the note their text was
// kept in, so later saves for the old id go to that note, not a duplicate.
const replacedNoteIds = new Map<string, string>();

// Per note (or draft), the newest write that failed; removed when a later
// write of the same note succeeds. Sign-out retries them.
const failedNoteWrites = new Map<string, NoteWriteSnapshot>();

// For a save started in the background (debounce, note switch), which has no
// caller to report to. The text stays in the recovery copy and
// failedNoteWrites.
function notifySaveFailed(
  controller: NotesEditorActionController,
  error: unknown
): void {
  controller.notify?.(
    'error',
    'Could not save note',
    error instanceof Error ? error.message : 'Your text is kept for a retry.'
  );
}

function noteWriteKey(snapshot: NoteWriteSnapshot): string {
  return snapshot.noteId ?? `draft:${snapshot.session}`;
}

function queueSnapshotWrite(
  controller: NotesEditorActionController,
  snapshot: NoteWriteSnapshot,
  {
    reportFailure = false,
    retry = false
  }: { reportFailure?: boolean; retry?: boolean } = {}
): Promise<void> {
  const key = noteWriteKey(snapshot);
  let committed = false;
  pendingWritesByNote.set(key, (pendingWritesByNote.get(key) ?? 0) + 1);
  const result = queueNoteWrite(async (written) => {
    // A retry runs only if its snapshot is still that note's newest failed
    // one: a newer write of the note may have landed while it was queued.
    if (retry && failedNoteWrites.get(key) !== snapshot) {
      written();
      return;
    }
    await saveEditorNow(controller, snapshot, () => {
      // Recorded at the commit, which happens in write order: an older
      // write's outcome can never land after a newer one's.
      committed = true;
      noteCommits += 1;
      if (failedNoteWrites.delete(key)) void forgetFailedEditorWrite(key);
      // One editor session edits one note: its draft's failures are
      // superseded too.
      const draft = `draft:${snapshot.session}`;
      if (failedNoteWrites.delete(draft)) void forgetFailedEditorWrite(draft);
      written();
    });
  });
  void result
    .finally(() => {
      const left = (pendingWritesByNote.get(key) ?? 1) - 1;
      if (left > 0) pendingWritesByNote.set(key, left);
      else pendingWritesByNote.delete(key);
    })
    .catch(() => undefined);
  result.catch((error: unknown) => {
    // Only a write that failed before its text was stored needs a retry; a
    // later failure (e.g. the list refresh) leaves nothing unsaved.
    if (committed) return;
    failedNoteWrites.set(key, snapshot);
    // The single recovery copy is overwritten by the next note's input:
    // keep this text in a record of its own until it is stored.
    void rememberFailedEditorWrite(key, snapshot);
    if (reportFailure) notifySaveFailed(controller, error);
  });
  return result;
}

// Writes queued or running (including their list refresh), per note or
// draft (noteWriteKey).
const pendingWritesByNote = new Map<string, number>();
// Note writes stored so far; a refresh compares it (see editorChangeCount).
let noteCommits = 0;

function pendingNoteWrites(): number {
  return pendingWritesByNote.size;
}

// The queue moves on as soon as the operation reports its write done
// (`written`), not after its follow-up list refresh.
function queueNoteWrite(
  operation: (written: () => void) => Promise<void>
): Promise<void> {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const run = () => operation(release);
  const result = noteWriteQueue.then(run, run);
  noteWriteQueue = Promise.race([
    released,
    result.then(
      () => undefined,
      () => undefined
    )
  ]);
  return result;
}

// Each input bumps editRevision; durableRevision follows once the encrypted
// recovery snapshot for that input has committed. Between the two, a reload
// could lose the edit (encryption and IndexedDB are asynchronous).
let editRevision = 0;
let durableRevision = 0;
// The notebook of the draft in that editor session (see draftNotebookId).
let draftNotebook: { session: number; notebookId: string | null } | null = null;
// Identifies this page's drafts in the recovery record (see draftKey).
const pageDraftPrefix = Math.random().toString(36).slice(2);

function draftKey(session: number): string {
  return `${pageDraftPrefix}:${session}`;
}

// Identifies an editor input (editRevision) across page loads.
function inputKey(revision: number): string {
  return `${pageDraftPrefix}:input:${revision}`;
}

/**
 * Counts editor inputs and stored note writes. A refresh takes it before
 * reading: if it changed by the time the refresh applies, what it read may
 * be older than the editor's text.
 */
export function editorChangeCount(): number {
  return editRevision + noteCommits;
}

/**
 * Shows the stored text of the open note (e.g. pulled from another device)
 * if the editor has nothing of its own pending for it: no input or stored
 * write since `changeCount` was taken, no save of this note waiting, queued,
 * running or failed. Otherwise the next save would write the stale editor
 * text over it.
 */
export function showStoredNoteText(
  controller: NotesEditorActionController,
  note: LocalNote,
  changeCount: number
): void {
  const keys = [note.id, `draft:${controller.editorSessionId}`];
  if (
    editorChangeCount() !== changeCount ||
    controller.saveTimer ||
    keys.some(
      (key) => pendingWritesByNote.has(key) || failedNoteWrites.has(key)
    )
  ) {
    return;
  }
  // Titles are stored trimmed: a trailing space just typed is not a change.
  if (
    note.title === controller.titleValue.trim() &&
    note.body === controller.bodyValue
  ) {
    return;
  }
  controller.titleValue = note.title;
  controller.bodyValue = note.body;
  resetEditorHistory(controller);
}

/** True while the latest editor input is not yet stored anywhere durable. */
export function hasUndurableEdits(): boolean {
  return editRevision > durableRevision;
}

export interface NotesEditorActionController {
  isLocking?: boolean;
  notify?: (
    kind: 'success' | 'error' | 'info',
    title: string,
    message?: string
  ) => void;
  bodyTextarea: HTMLTextAreaElement | null;
  bodyValue: string;
  canRedoEditor: boolean;
  canUndoEditor: boolean;
  conflicts: LocalConflict[];
  editorSessionId: number;
  filterId: NotesFilterId;
  lastHistorySnapshot: EditorSnapshot;
  notes: LocalNote[];
  notebooks: LocalNotebook[];
  pendingSaveNoteId: string | null;
  pendingSyncCount: number;
  redoStack: EditorSnapshot[];
  saveTimer: ReturnType<typeof setTimeout> | null;
  selectedNote: LocalNote | null;
  selectedNoteIds: Set<string>;
  titleInput: HTMLInputElement | null;
  titleValue: string;
  trash: LocalNote[];
  undoStack: EditorSnapshot[];

  closeMenus: () => void;
  closeNotebookMenus: () => void;
  refresh: () => Promise<void>;
  scheduleSync?: (delayMs?: number) => void;
}

export async function selectNote(
  controller: NotesEditorActionController,
  note: LocalNote
): Promise<void> {
  await flushPendingSave(controller);
  // The note open already: its editor text is the newest, and the list row
  // that was clicked may still hold the text from before the last save.
  if (note.id === controller.selectedNote?.id) {
    controller.closeNotebookMenus();
    void focusEditor(controller, 'body', 'start');
    return;
  }
  // Typing can continue while the flush waits; save that too before the
  // editor shows the other note.
  commitPendingSave(controller);
  // The list's copy, if newer than the one passed in (e.g. synced since).
  const current =
    [...controller.notes, ...controller.trash].find(
      (candidate) => candidate.id === note.id
    ) ?? note;
  controller.editorSessionId += 1;
  controller.selectedNote = current;
  controller.closeNotebookMenus();
  controller.titleValue = current.title;
  controller.bodyValue = current.body;
  resetEditorHistory(controller);
  void focusEditor(
    controller,
    current.title || current.body ? 'body' : 'title',
    'start'
  );
}

export async function newNote(
  controller: NotesEditorActionController
): Promise<void> {
  controller.closeMenus();
  await flushPendingSave(controller);
  commitPendingSave(controller);
  // A new note started inside a notebook belongs to it (draftNotebookId);
  // only Trash, where notes cannot be created, switches back to all notes.
  if (controller.filterId === 'trash') controller.filterId = 'all';
  openDraftNote(controller);
}

export function handleEditorInput(
  controller: NotesEditorActionController,
  event: Event,
  field: 'title' | 'body'
): void {
  // Signing out: the field is read-only; ignore anything that slips through.
  if (controller.isLocking) return;
  const value = (event.currentTarget as HTMLInputElement | HTMLTextAreaElement)
    .value;
  const nextSnapshot = {
    title: field === 'title' ? value : controller.titleValue,
    body: field === 'body' ? value : controller.bodyValue
  };

  if (field === 'title') {
    controller.titleValue = value;
  } else {
    controller.bodyValue = value;
  }

  if (!sameEditorSnapshot(controller.lastHistorySnapshot, nextSnapshot)) {
    controller.undoStack = pushEditorHistory(
      controller.undoStack,
      controller.lastHistorySnapshot,
      MAX_EDITOR_HISTORY
    );
    controller.redoStack = [];
    controller.lastHistorySnapshot = nextSnapshot;
  }

  scheduleNoteSave(controller);
  rememberEditorRecovery(controller);
}

export function undoEditorHistory(
  controller: NotesEditorActionController
): void {
  // Signing out: the editor is read-only, Undo/Redo included.
  if (controller.isLocking) return;
  if (!controller.canUndoEditor) return;
  const current = currentEditorSnapshot(controller);
  const snapshot = controller.undoStack[controller.undoStack.length - 1];
  if (!snapshot) return;
  controller.undoStack = controller.undoStack.slice(0, -1);
  controller.redoStack = pushEditorHistory(
    controller.redoStack,
    current,
    MAX_EDITOR_HISTORY
  );
  applyEditorHistorySnapshot(controller, snapshot);
}

export function redoEditorHistory(
  controller: NotesEditorActionController
): void {
  // Signing out: the editor is read-only, Undo/Redo included.
  if (controller.isLocking) return;
  if (!controller.canRedoEditor) return;
  const current = currentEditorSnapshot(controller);
  const snapshot = controller.redoStack[controller.redoStack.length - 1];
  if (!snapshot) return;
  controller.redoStack = controller.redoStack.slice(0, -1);
  controller.undoStack = pushEditorHistory(
    controller.undoStack,
    current,
    MAX_EDITOR_HISTORY
  );
  applyEditorHistorySnapshot(controller, snapshot);
}

export function clearPendingSave(
  controller: NotesEditorActionController
): void {
  if (controller.saveTimer) {
    clearTimeout(controller.saveTimer);
    controller.saveTimer = null;
  }
  controller.pendingSaveNoteId = null;
}

// The note of a recovered edit is gone (deleted in another tab or by a
// sync) but its last edit was never saved: keep the text as a new note.
async function recoverIntoNewNote(
  controller: NotesEditorActionController,
  recovery: EditorRecoverySnapshot
): Promise<boolean> {
  const replacement = await createBlankNote({
    title: recovery.title,
    body: recovery.body,
    notebookId: recovery.notebookId
  });
  await controller.refresh();
  controller.editorSessionId += 1;
  controller.selectedNote =
    controller.notes.find((candidate) => candidate.id === replacement.id) ??
    replacement;
  controller.closeNotebookMenus();
  controller.titleValue = recovery.title;
  controller.bodyValue = recovery.body;
  resetEditorHistory(controller);
  await clearEditorRecovery();
  controller.notify?.(
    'info',
    'Recovered unsaved text',
    'Its note had been deleted, so it was kept as a new note.'
  );
  controller.scheduleSync?.(0);
  return true;
}

export async function restoreEditorRecovery(
  controller: NotesEditorActionController
): Promise<boolean> {
  const recovery = await readEditorRecovery();
  if (!recovery) return false;

  if (!recovery.noteId && !recovery.title.trim() && !recovery.body.trim()) {
    await clearEditorRecovery();
    return false;
  }

  if (recovery.noteId) {
    const existing = [...controller.notes, ...controller.trash].find(
      (note) => note.id === recovery.noteId
    );
    if (existing?.trashedAt && !existing.deletedAt) {
      await clearEditorRecovery();
      return false;
    }
    if (!existing || existing.deletedAt) {
      return await recoverIntoNewNote(controller, recovery);
    }

    let note = existing;
    if (
      existing.title !== recovery.title.trim() ||
      existing.body !== recovery.body
    ) {
      const updated = await updateNoteContent(
        recovery.noteId,
        recovery.title,
        recovery.body
      );
      // Deleted since the list was loaded (another tab): the text was not
      // stored, so keep it as a new note too.
      if (!updated) return await recoverIntoNewNote(controller, recovery);
      note = updated;
      await controller.refresh();
      note =
        [...controller.notes, ...controller.trash].find(
          (candidate) => candidate.id === recovery.noteId
        ) ?? note;
    }

    controller.editorSessionId += 1;
    controller.selectedNote = note;
    controller.closeNotebookMenus();
    controller.titleValue = recovery.title;
    controller.bodyValue = recovery.body;
    resetEditorHistory(controller);
    await clearEditorRecoveryIfMatches(recovery.noteId, recovery);
    void focusEditor(
      controller,
      recovery.title || recovery.body ? 'body' : 'title'
    );
    controller.scheduleSync?.(0);
    return true;
  }

  const note = await createBlankNote({
    title: recovery.title,
    body: recovery.body,
    notebookId: recovery.notebookId
  });
  await controller.refresh();
  const current =
    controller.notes.find((candidate) => candidate.id === note.id) ?? note;
  controller.editorSessionId += 1;
  controller.selectedNote = current;
  controller.closeNotebookMenus();
  controller.titleValue = recovery.title;
  controller.bodyValue = recovery.body;
  resetEditorHistory(controller);
  await clearEditorRecovery();
  void focusEditor(
    controller,
    recovery.title || recovery.body ? 'body' : 'title'
  );
  controller.scheduleSync?.(0);
  return true;
}

// `reportFailure`: for flushes nobody awaits (leaving the page or window),
// which would otherwise drop a failure silently.
export async function flushPendingSave(
  controller: NotesEditorActionController,
  { reportFailure = false }: { reportFailure?: boolean } = {}
): Promise<void> {
  if (controller.saveTimer) {
    const snapshot = captureNoteWrite(controller, controller.pendingSaveNoteId);
    clearPendingSave(controller);
    await queueSnapshotWrite(controller, snapshot, { reportFailure });
  }
  // A save that already started must be written before callers read the
  // note back from the database (exports, sharing, sync).
  await noteWriteQueue;
}

/**
 * Like flushPendingSave, but every note's latest text must be stored before
 * it returns: earlier writes that failed are retried, and it throws if one
 * fails again. Also waits for the encrypted recovery copy. For sign-out,
 * which clears the key.
 */
export async function flushPendingSaveOrThrow(
  controller: NotesEditorActionController
): Promise<void> {
  // A failure here is kept in failedNoteWrites and retried below.
  await flushPendingSave(controller).catch(() => undefined);
  const failed = [...failedNoteWrites.values()].sort(
    (a, b) => a.session - b.session
  );
  for (const snapshot of failed) {
    await queueSnapshotWrite(controller, snapshot, { retry: true });
  }
  await editorRecoveryQueue;
}

export function openDraftNote(controller: NotesEditorActionController): void {
  clearPendingSave(controller);
  // A queued or failed write's recovery copy is the only crash-safe copy of
  // its text until it commits; it clears that copy itself afterwards.
  if (pendingNoteWrites() === 0 && failedNoteWrites.size === 0) {
    void clearEditorRecovery();
  }
  controller.editorSessionId += 1;
  controller.selectedNote = null;
  controller.closeNotebookMenus();
  controller.titleValue = '';
  controller.bodyValue = '';
  resetEditorHistory(controller);
  void focusEditor(controller, 'title');
}

export function clearSensitiveWorkspace(
  controller: NotesEditorActionController
): void {
  clearPendingSave(controller);
  failedNoteWrites.clear();
  // Do not erase encrypted crash recovery while the account key is locked.
  // Legacy plaintext recovery cannot be retained on a locked surface.
  safeLocalStorage()?.removeItem(EDITOR_RECOVERY_KEY);
  controller.editorSessionId += 1;
  controller.notes = [];
  controller.notebooks = [];
  controller.trash = [];
  controller.conflicts = [];
  controller.selectedNote = null;
  controller.selectedNoteIds = new Set();
  controller.titleValue = '';
  controller.bodyValue = '';
  controller.filterId = 'all';
  controller.pendingSyncCount = 0;
  controller.closeNotebookMenus();
  resetEditorHistory(controller);
}

export async function focusEditor(
  controller: NotesEditorActionController,
  target: 'title' | 'body',
  selection: 'start' | 'end' = 'end'
): Promise<void> {
  await tick();
  const element =
    target === 'body' ? controller.bodyTextarea : controller.titleInput;
  if (!element || element.readOnly) return;

  const caret = selection === 'start' ? 0 : element.value.length;
  element.focus({ preventScroll: true });
  element.setSelectionRange(caret, caret);
  if (target === 'body' && selection === 'start') element.scrollTop = 0;
}

export function isEditorEventTarget(
  controller: NotesEditorActionController,
  target: EventTarget | null
): boolean {
  return target === controller.titleInput || target === controller.bodyTextarea;
}

async function saveEditorNow(
  controller: NotesEditorActionController,
  snapshot: NoteWriteSnapshot,
  onWritten?: () => void
): Promise<void> {
  const requestedNoteId =
    snapshot.noteId ?? createdDrafts.get(snapshot.session) ?? null;
  const currentNoteId = requestedNoteId
    ? (replacedNoteIds.get(requestedNoteId) ?? requestedNoteId)
    : null;
  const titleToSave = snapshot.title;
  const bodyToSave = snapshot.body;
  // The snapshot covers every input up to when it was captured.
  const revision = snapshot.revision;
  let savedNoteId: string | null = currentNoteId;

  if (currentNoteId) {
    const updated = await updateNoteContent(
      currentNoteId,
      titleToSave,
      bodyToSave
    );
    if (updated) {
      if (
        controller.selectedNote?.id === currentNoteId ||
        controller.selectedNote?.id === requestedNoteId
      ) {
        controller.selectedNote = updated;
      }
    } else if (titleToSave.trim() || bodyToSave.trim()) {
      // The note was deleted elsewhere (another tab, a sync) while it was
      // open here: keep the text as a new note instead of dropping it.
      const replacement = await createBlankNote({
        title: titleToSave,
        body: bodyToSave,
        notebookId: snapshot.notebookId
      });
      savedNoteId = replacement.id;
      replacedNoteIds.set(currentNoteId, replacement.id);
      // The recovery copy may already hold newer text for the deleted note:
      // point it at the replacement, whatever its text.
      await retargetEditorRecovery(currentNoteId, replacement.id);
      if (
        controller.selectedNote?.id === currentNoteId ||
        controller.selectedNote?.id === requestedNoteId
      ) {
        controller.selectedNote = replacement;
      }
      controller.notify?.(
        'info',
        'Note was deleted elsewhere',
        'Your text was kept as a new note.'
      );
    }
  } else if (titleToSave.trim() || bodyToSave.trim()) {
    // Writes are queued, so the same draft is never created twice at once.
    const note = await createBlankNote({
      title: titleToSave,
      body: bodyToSave,
      notebookId: snapshot.notebookId
    });
    savedNoteId = note.id;
    createdDrafts.set(snapshot.session, note.id);
    await claimDraftRecovery(snapshot.session, note.id);
    const stillEditingDraft =
      controller.editorSessionId === snapshot.session &&
      controller.selectedNote === null;
    if (stillEditingDraft) controller.selectedNote = note;
  }

  // The note is in the database now; the list refresh below can be slow for
  // large libraries and nobody needs to wait for it.
  durableRevision = Math.max(durableRevision, revision);
  onWritten?.();
  await controller.refresh();
  if (savedNoteId) {
    await clearEditorRecoveryIfMatches(savedNoteId, {
      inputKey: inputKey(revision),
      title: titleToSave,
      body: bodyToSave
    });
  }
  // Debounced: syncing after every pause would resend the whole note.
  controller.scheduleSync?.();
}

function scheduleNoteSave(controller: NotesEditorActionController): void {
  if (controller.selectedNote?.trashedAt) return;
  clearPendingSave(controller);
  const noteId = controller.selectedNote?.id ?? null;
  controller.pendingSaveNoteId = noteId;
  if (controller.selectedNote) {
    controller.selectedNote = {
      ...controller.selectedNote,
      title: controller.titleValue.trim(),
      body: controller.bodyValue,
      updatedAt: new Date().toISOString(),
      syncStatus: 'pending'
    };
  }

  controller.saveTimer = setTimeout(() => {
    controller.saveTimer = null;
    const snapshot = captureNoteWrite(controller, noteId);
    void queueSnapshotWrite(controller, snapshot, {
      reportFailure: true
    }).catch(() => undefined);
  }, 120);
}

function safeLocalStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function queueEditorRecovery<T>(operation: () => Promise<T>): Promise<T> {
  const result = editorRecoveryQueue.then(operation, operation);
  editorRecoveryQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

function editorRecoveryContext(field: 'title' | 'body'): string {
  return `editor-recovery:v2:${field}`;
}

async function readEditorRecovery(): Promise<EditorRecoverySnapshot | null> {
  return await queueEditorRecovery(readEditorRecoveryRecord);
}

// The unqueued reads and writes below run inside queueEditorRecovery, so a
// check and the write that depends on it happen as one step: a newer edit's
// snapshot cannot land in between and be lost.
async function readEditorRecoveryRecord(): Promise<EditorRecoverySnapshot | null> {
  const stored = await localDb.editorRecovery.get(EDITOR_RECOVERY_KEY);
  if (stored) {
    return {
      version: 2,
      noteId: stored.noteId,
      notebookId: stored.notebookId,
      title: await decryptText(
        stored.title,
        undefined,
        editorRecoveryContext('title')
      ),
      body: await decryptText(
        stored.body,
        undefined,
        editorRecoveryContext('body')
      ),
      savedAt: stored.savedAt,
      draftKey: stored.draftKey,
      inputKey: stored.inputKey
    };
  }

  // Migrate the previous plaintext crash record only after its encrypted
  // replacement has committed successfully.
  const storage = safeLocalStorage();
  const raw = storage?.getItem(EDITOR_RECOVERY_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.version !== 1) return null;
    const recovery: EditorRecoverySnapshot = {
      version: 2,
      noteId: typeof parsed.noteId === 'string' ? parsed.noteId : null,
      notebookId:
        typeof parsed.notebookId === 'string' ? parsed.notebookId : null,
      title: typeof parsed.title === 'string' ? parsed.title : '',
      body: typeof parsed.body === 'string' ? parsed.body : '',
      savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : ''
    };
    // Also removes the plaintext record once the encrypted one is stored.
    await putEditorRecoveryRecord(recovery);
    return recovery;
  } catch {
    return null;
  }
}

async function writeEditorRecovery(
  snapshot: EditorRecoverySnapshot
): Promise<void> {
  await queueEditorRecovery(() => putEditorRecoveryRecord(snapshot));
}

async function putEditorRecoveryRecord(
  snapshot: EditorRecoverySnapshot
): Promise<void> {
  await localDb.editorRecovery.put({
    ...snapshot,
    key: EDITOR_RECOVERY_KEY,
    title: await encryptText(
      snapshot.title,
      undefined,
      editorRecoveryContext('title')
    ),
    body: await encryptText(
      snapshot.body,
      undefined,
      editorRecoveryContext('body')
    )
  });
  safeLocalStorage()?.removeItem(EDITOR_RECOVERY_KEY);
}

// Saves that failed keep their text in records of their own (the single
// recovery copy above follows the latest input, of whichever note), until a
// later write of that note is stored or startup replays them.
const FAILED_WRITE_PREFIX = `${EDITOR_RECOVERY_KEY}:failed:`;

function failedWriteRecordKey(key: string): string {
  // Draft sessions restart at every page load: scope them to this page.
  return `${FAILED_WRITE_PREFIX}${key.startsWith('draft:') ? `${pageDraftPrefix}:` : ''}${key}`;
}

async function rememberFailedEditorWrite(
  key: string,
  snapshot: NoteWriteSnapshot
): Promise<void> {
  await queueEditorRecovery(async () => {
    await localDb.editorRecovery.put({
      key: failedWriteRecordKey(key),
      version: 2,
      noteId: snapshot.noteId,
      notebookId: snapshot.notebookId,
      title: await encryptText(
        snapshot.title,
        undefined,
        editorRecoveryContext('title')
      ),
      body: await encryptText(
        snapshot.body,
        undefined,
        editorRecoveryContext('body')
      ),
      savedAt: new Date().toISOString()
    });
  }).catch(() => undefined);
}

async function forgetFailedEditorWrite(key: string): Promise<void> {
  await queueEditorRecovery(async () => {
    await localDb.editorRecovery.delete(failedWriteRecordKey(key));
  }).catch(() => undefined);
}

/**
 * Stores the text of saves that failed before the page was closed. Into its
 * note, unless that note changed since (another tab or device): then, like a
 * deleted note, into a new note, so neither text is lost. Returns how many.
 */
export async function replayFailedEditorWrites(
  controller: NotesEditorActionController
): Promise<number> {
  const records = (await localDb.editorRecovery.toArray()).filter((record) =>
    record.key.startsWith(FAILED_WRITE_PREFIX)
  );
  let replayed = 0;
  for (const record of records) {
    const title = await decryptText(
      record.title,
      undefined,
      editorRecoveryContext('title')
    );
    const body = await decryptText(
      record.body,
      undefined,
      editorRecoveryContext('body')
    );
    const existing = record.noteId
      ? controller.notes.find((note) => note.id === record.noteId)
      : undefined;
    const untouchedSince =
      existing && Date.parse(existing.updatedAt) <= Date.parse(record.savedAt);
    const stored =
      existing && untouchedSince
        ? await updateNoteContent(existing.id, title, body)
        : null;
    if (!stored && (title.trim() || body.trim())) {
      await createBlankNote({ title, body, notebookId: record.notebookId });
    }
    await localDb.editorRecovery.delete(record.key);
    replayed += 1;
  }
  if (replayed) {
    await controller.refresh();
    controller.notify?.(
      'info',
      'Recovered unsaved text',
      'Text from saves that failed earlier is stored now.'
    );
  }
  return replayed;
}

async function clearEditorRecovery(): Promise<void> {
  await queueEditorRecovery(deleteEditorRecoveryRecord);
}

async function deleteEditorRecoveryRecord(): Promise<void> {
  await localDb.editorRecovery.delete(EDITOR_RECOVERY_KEY);
  safeLocalStorage()?.removeItem(EDITOR_RECOVERY_KEY);
}

function rememberEditorRecovery(controller: NotesEditorActionController): void {
  if (controller.selectedNote?.trashedAt) return;
  // A draft whose first save already created its note (selectedNote follows
  // a moment later) records that note, not a new draft.
  const noteId =
    controller.selectedNote?.id ??
    createdDrafts.get(controller.editorSessionId) ??
    null;
  const revision = ++editRevision;
  const markDurable = () => {
    durableRevision = Math.max(durableRevision, revision);
  };
  if (
    !noteId &&
    !controller.titleValue.trim() &&
    !controller.bodyValue.trim()
  ) {
    // An empty draft has nothing to lose (but a queued or failed save may
    // still need its recovery copy).
    markDurable();
    if (pendingNoteWrites() === 0 && failedNoteWrites.size === 0) {
      void clearEditorRecovery();
    }
    return;
  }

  void writeEditorRecovery({
    version: 2,
    noteId,
    draftKey: noteId ? undefined : draftKey(controller.editorSessionId),
    notebookId: draftNotebookId(controller),
    title: controller.titleValue,
    body: controller.bodyValue,
    savedAt: new Date().toISOString(),
    inputKey: inputKey(revision)
  }).then(markDurable, () => undefined);
}

async function retargetEditorRecovery(
  previousNoteId: string,
  nextNoteId: string
): Promise<void> {
  await queueEditorRecovery(async () => {
    const recovery = await readEditorRecoveryRecord();
    if (!recovery || recovery.noteId !== previousNoteId) return;
    await putEditorRecoveryRecord({
      ...recovery,
      noteId: nextNoteId,
      savedAt: new Date().toISOString()
    });
  });
}

// Points the recovery record of the draft from `session` at the note its
// first save created, whatever text it holds by now (newer input may have
// landed meanwhile): a reload then updates that note instead of creating a
// second one.
async function claimDraftRecovery(
  session: number,
  noteId: string
): Promise<void> {
  await queueEditorRecovery(async () => {
    const recovery = await readEditorRecoveryRecord();
    if (recovery?.noteId !== null || recovery.draftKey !== draftKey(session)) {
      return;
    }
    await putEditorRecoveryRecord({
      ...recovery,
      noteId,
      draftKey: undefined,
      savedAt: new Date().toISOString()
    });
  });
}

// Clears the recovery copy of `noteId` if it holds the text just stored:
// written by the same input (`inputKey`), or, for a record from an older
// version without one, with the same text.
async function clearEditorRecoveryIfMatches(
  noteId: string,
  stored: { inputKey?: string; title: string; body: string }
): Promise<void> {
  await queueEditorRecovery(async () => {
    const recovery = await readEditorRecoveryRecord();
    if (recovery?.noteId !== noteId) return;
    const sameInput =
      recovery.inputKey !== undefined
        ? recovery.inputKey === stored.inputKey
        : recovery.title === stored.title && recovery.body === stored.body;
    if (sameInput) await deleteEditorRecoveryRecord();
  });
}

function currentEditorSnapshot(
  controller: NotesEditorActionController
): EditorSnapshot {
  return {
    title: controller.titleValue,
    body: controller.bodyValue
  };
}

function resetEditorHistory(controller: NotesEditorActionController): void {
  controller.undoStack = [];
  controller.redoStack = [];
  controller.lastHistorySnapshot = currentEditorSnapshot(controller);
}

function applyEditorHistorySnapshot(
  controller: NotesEditorActionController,
  snapshot: EditorSnapshot
): void {
  controller.titleValue = snapshot.title;
  controller.bodyValue = snapshot.body;
  controller.lastHistorySnapshot = snapshot;
  scheduleNoteSave(controller);
  rememberEditorRecovery(controller);
}

/**
 * Files the draft of editor session `session` in `notebookId` (e.g. one just
 * created), if it is still the open draft: its next save goes there.
 */
export function fileDraftInNotebook(
  controller: NotesEditorActionController,
  session: number,
  notebookId: string
): void {
  if (session !== controller.editorSessionId) return;
  draftNotebook = { session, notebookId };
  // The crash-recovery copy too, so a reload files the draft there as well.
  void queueEditorRecovery(async () => {
    const recovery = await readEditorRecoveryRecord();
    if (recovery?.noteId !== null || recovery.draftKey !== draftKey(session)) {
      return;
    }
    await putEditorRecoveryRecord({ ...recovery, notebookId });
  }).catch(() => undefined);
}

/** The note a draft's first save created for editor session `session`, if any. */
export function draftNoteId(session: number): string | null {
  return createdDrafts.get(session) ?? null;
}

// The notebook shown when the first text was typed into this editor session:
// a draft stays there even if the list switches to another notebook before
// the first save. (Every input with text records recovery, which calls this.)
function draftNotebookId(
  controller: NotesEditorActionController
): string | null {
  if (draftNotebook?.session !== controller.editorSessionId) {
    draftNotebook = {
      session: controller.editorSessionId,
      notebookId: filterNotebookId(controller)
    };
  }
  return draftNotebook.notebookId;
}

function filterNotebookId(
  controller: NotesEditorActionController
): string | null {
  return EMPTY_NOTEBOOK_FILTERS.has(controller.filterId)
    ? null
    : controller.filterId;
}
