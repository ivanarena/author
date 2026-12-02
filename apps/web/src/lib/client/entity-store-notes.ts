import { localDb, type LocalNote, type LocalNoteSnapshot } from './db';
import { decryptNoteFields, encryptNoteFields } from './encryption';
import { getOrCreateDevice, newId, nowIso } from './local-state';
import { noteNotebookIds, primaryNotebookId } from './note-utils';
import { isLocalOnlyRecord } from './entity-store-records';

const MAX_LOCAL_NOTE_SNAPSHOTS_PER_NOTE = 50;

export async function createBlankNote(
  initial: { title?: string; body?: string; notebookId?: string | null } = {}
): Promise<LocalNote> {
  const device = await getOrCreateDevice();
  const now = nowIso();
  const notebookIds = initial.notebookId ? [initial.notebookId] : [];
  const note: LocalNote = {
    id: newId(),
    title: (initial.title ?? '').trim(),
    body: initial.body ?? '',
    notebookIds,
    notebookId: primaryNotebookId(notebookIds),
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    trashedAt: null,
    isFavorite: false,
    deviceId: device.id,
    version: 1,
    syncStatus: 'pending',
    lastSyncedVersion: 0,
    lastSyncedAt: null
  };

  await localDb.notes.put(await encryptNoteFields(note));
  return note;
}

export async function updateNoteContent(
  noteId: string,
  title: string,
  body: string
): Promise<LocalNote | null> {
  const note = await localDb.notes.get(noteId);
  if (!note || note.deletedAt) return null;

  const plainNote = await decryptNoteFields(note);
  const trimmedTitle = title.trim();
  if (plainNote.title === trimmedTitle && plainNote.body === body) {
    return plainNote;
  }

  // Prepared outside the transaction (encryption is not an IndexedDB request).
  const device = await getOrCreateDevice();
  const now = nowIso();
  const encrypted = await encryptNoteFields({
    ...note,
    title: trimmedTitle,
    body
  });
  const snapshot = await encryptNoteFields({
    ...note,
    snapshotId: newId(),
    savedAt: now,
    reason: 'edit'
  } satisfies LocalNoteSnapshot);
  // Only the text changes, on the row as it is at commit: a trash or
  // permanent delete that landed since the read above (another tab, a sync)
  // is kept. Deleted meanwhile: null, and the caller keeps the text as a new
  // note.
  const written = await localDb.transaction(
    'rw',
    [localDb.notes, localDb.noteSnapshots],
    async () => {
      const current = await localDb.notes.get(noteId);
      if (!current || current.deletedAt) return null;
      const next: LocalNote = {
        ...current,
        title: encrypted.title,
        body: encrypted.body,
        titleHash: encrypted.titleHash,
        bodyHash: encrypted.bodyHash,
        updatedAt: now,
        deviceId: device.id,
        version: current.version + 1,
        syncStatus: 'pending'
      };
      await localDb.noteSnapshots.put(historyEntry(current, note, snapshot));
      await localDb.notes.put(next);
      return next;
    }
  );
  if (!written) return null;
  await pruneSnapshotsAfterCommit(noteId);
  return { ...written, title: trimmedTitle, body };
}

export async function assignNoteToNotebook(
  noteId: string,
  notebookId: string | null,
  assigned: boolean
): Promise<LocalNote | null> {
  const note = await localDb.notes.get(noteId);
  if (!note || note.deletedAt) return note ?? null;

  // Nothing to change (judged on the row read here; the write below applies
  // the change to the row as it is then).
  const currentIds = noteNotebookIds(note);
  const nextIds = (ids: string[]) =>
    notebookId
      ? assigned
        ? ids.includes(notebookId)
          ? ids
          : [...ids, notebookId]
        : ids.filter((id) => id !== notebookId)
      : [];
  if (currentIds.join('\0') === nextIds(currentIds).join('\0'))
    return decryptNoteFields(note);

  const device = await getOrCreateDevice();
  const now = nowIso();
  // The links are recomputed from the row as stored at commit.
  const updated = await patchLiveNote(noteId, (current) => {
    const notebookIds = nextIds(noteNotebookIds(current));
    return {
      ...current,
      notebookIds,
      notebookId: primaryNotebookId(notebookIds),
      updatedAt: now,
      deviceId: device.id,
      version: current.version + 1,
      syncStatus: 'pending'
    };
  });
  if (!updated) return (await localDb.notes.get(noteId)) ?? null;
  await forgetRecordedNotebookAssignments(
    noteId,
    currentIds.filter((id) => !noteNotebookIds(updated).includes(id))
  );
  return decryptNoteFields(updated);
}

/**
 * Applies `patch` to the note as stored at commit, in one transaction, so a
 * change that landed since the caller read it (new text, a trash or delete
 * from another tab) is kept. Null if the note is gone or deleted.
 */
async function patchLiveNote(
  noteId: string,
  patch: (current: LocalNote) => LocalNote
): Promise<LocalNote | null> {
  return await localDb.transaction('rw', localDb.notes, async () => {
    const current = await localDb.notes.get(noteId);
    if (!current || current.deletedAt) return null;
    const next = patch(current);
    await localDb.notes.put(next);
    return next;
  });
}

// The history entry for overwriting `current`: the one prepared from the row
// read earlier, or, if the row changed since, the row itself (already stored
// encrypted), so the version actually replaced is the one kept.
function historyEntry(
  current: LocalNote,
  read: LocalNote,
  prepared: LocalNoteSnapshot
): LocalNoteSnapshot {
  return current.version === read.version &&
    current.updatedAt === read.updatedAt
    ? prepared
    : {
        ...current,
        snapshotId: prepared.snapshotId,
        savedAt: prepared.savedAt,
        reason: prepared.reason
      };
}

// History upkeep after a committed change: failing must not report the
// change itself as failed.
async function pruneSnapshotsAfterCommit(noteId: string): Promise<void> {
  await pruneLocalNoteSnapshots(noteId).catch(() => undefined);
}

/**
 * A user who takes a note out of a notebook while that notebook has an open
 * conflict means it; resolving the conflict must not put the note back.
 */
async function forgetRecordedNotebookAssignments(
  noteId: string,
  removedNotebookIds: string[]
): Promise<void> {
  if (!removedNotebookIds.length) return;
  const conflicts = await localDb.conflicts
    .where('entityId')
    .anyOf(removedNotebookIds)
    .toArray();
  for (const conflict of conflicts) {
    if (
      conflict.entityType !== 'notebook' ||
      conflict.status !== 'pending' ||
      !conflict.assignedNoteIds?.includes(noteId)
    ) {
      continue;
    }
    await localDb.conflicts.put({
      ...conflict,
      assignedNoteIds: conflict.assignedNoteIds.filter((id) => id !== noteId)
    });
  }
}

export async function setNoteFavorite(
  noteId: string,
  isFavorite: boolean
): Promise<LocalNote | null> {
  const note = await localDb.notes.get(noteId);
  if (!note || note.deletedAt) return note ?? null;
  if (Boolean(note.isFavorite) === isFavorite) {
    return decryptNoteFields(note);
  }

  const device = await getOrCreateDevice();
  const now = nowIso();
  const updated = await patchLiveNote(noteId, (current) => ({
    ...current,
    isFavorite,
    updatedAt: now,
    deviceId: device.id,
    version: current.version + 1,
    syncStatus: 'pending'
  }));
  if (!updated) return (await localDb.notes.get(noteId)) ?? null;
  return decryptNoteFields(updated);
}

/** Returns the trashedAt this call wrote (identifies the operation for Undo), or null. */
export async function moveNoteToTrash(noteId: string): Promise<string | null> {
  const note = await localDb.notes.get(noteId);
  if (!note || note.trashedAt || note.deletedAt) return null;

  // Prepared outside the transaction, as in restoreNote.
  const device = await getOrCreateDevice();
  const now = nowIso();
  const snapshot = await encryptNoteFields({
    ...note,
    snapshotId: newId(),
    savedAt: now,
    reason: 'trash'
  } satisfies LocalNoteSnapshot);
  // Compare-and-write: of two concurrent trash calls (two tabs), only one
  // moves the note and gets a trashedAt to offer for Undo.
  const trashed = await localDb.transaction(
    'rw',
    [localDb.notes, localDb.noteSnapshots],
    async () => {
      const current = await localDb.notes.get(noteId);
      // An edit that landed meanwhile is trashed with the note (the history
      // entry above holds the text read before it).
      if (!current || current.trashedAt || current.deletedAt) return false;
      await localDb.noteSnapshots.put(snapshot);
      await localDb.notes.put({
        ...current,
        trashedAt: now,
        updatedAt: now,
        deviceId: device.id,
        version: current.version + 1,
        syncStatus: 'pending'
      });
      return true;
    }
  );
  if (!trashed) return null;
  // Committed: history upkeep failing must not hide that (or its Undo).
  await pruneSnapshotsAfterCommit(noteId);
  return now;
}

/**
 * Restores a trashed note. With `expectedTrashedAt` (Undo), only the trash
 * operation that set that timestamp is reversed: a later trash of the same
 * note, from another tab or a sync, is left alone. Returns whether it restored.
 */
export async function restoreNote(
  noteId: string,
  expectedTrashedAt?: string
): Promise<boolean> {
  const note = await localDb.notes.get(noteId);
  // A permanently deleted note (tombstone) keeps its trashedAt; never revive it.
  if (!note || !note.trashedAt || note.deletedAt) return false;
  if (expectedTrashedAt !== undefined && note.trashedAt !== expectedTrashedAt)
    return false;

  // Prepared outside the transaction: encryption is not an IndexedDB request
  // and awaiting it inside would commit the transaction early.
  const device = await getOrCreateDevice();
  const now = nowIso();
  const snapshot = await encryptNoteFields({
    ...note,
    snapshotId: newId(),
    savedAt: now,
    reason: 'restore'
  } satisfies LocalNoteSnapshot);
  // Compare-and-write, in one transaction with the notebook check.
  const restored = await localDb.transaction(
    'rw',
    [localDb.notes, localDb.noteSnapshots, localDb.notebooks],
    async () => {
      const current = await localDb.notes.get(noteId);
      // Compared on the trash operation itself: restored, deleted or trashed
      // again since the read above, the note is left alone. Other changes
      // (e.g. a sync acknowledgement) do not block the restore.
      if (
        !current ||
        current.deletedAt ||
        current.trashedAt !== note.trashedAt
      ) {
        return false;
      }
      // A link to a notebook deleted meanwhile (e.g. by an older client)
      // must not come back with the note.
      const liveNotebookIds = new Set(
        (await localDb.notebooks.toArray())
          .filter((notebook) => !notebook.deletedAt)
          .map((notebook) => notebook.id)
      );
      const notebookIds = noteNotebookIds(current).filter((id) =>
        liveNotebookIds.has(id)
      );
      await localDb.noteSnapshots.put(snapshot);
      await localDb.notes.put({
        ...current,
        notebookIds,
        notebookId: primaryNotebookId(notebookIds),
        trashedAt: null,
        updatedAt: now,
        deviceId: device.id,
        version: current.version + 1,
        syncStatus: 'pending'
      });
      return true;
    }
  );
  if (restored) await pruneSnapshotsAfterCommit(noteId);
  return restored;
}

/**
 * Deletes a note for good. With `expectedTrashedAt` (a confirmed delete from
 * Trash) the check and the write happen in one transaction: a note restored
 * meanwhile, or trashed again later, is kept along with its history.
 */
export async function deleteNotePermanently(
  noteId: string,
  { expectedTrashedAt }: { expectedTrashedAt?: string } = {}
): Promise<boolean> {
  const device = await getOrCreateDevice();
  const now = nowIso();
  return await localDb.transaction(
    'rw',
    [localDb.notes, localDb.noteSnapshots],
    async () => {
      const note = await localDb.notes.get(noteId);
      if (!note || note.deletedAt) return false;
      if (
        expectedTrashedAt !== undefined &&
        note.trashedAt !== expectedTrashedAt
      )
        return false;

      await deleteLocalNoteSnapshots(noteId);
      if (isLocalOnlyRecord(note)) {
        await localDb.notes.delete(noteId);
        return true;
      }
      await localDb.notes.put({
        ...note,
        deletedAt: now,
        trashedAt: note.trashedAt ?? now,
        updatedAt: now,
        deviceId: device.id,
        version: note.version + 1,
        syncStatus: 'pending'
      });
      return true;
    }
  );
}

export async function loadNoteSnapshots(
  noteId: string,
  limit = 20
): Promise<LocalNoteSnapshot[]> {
  const snapshots = await localDb.noteSnapshots
    .where('id')
    .equals(noteId)
    .toArray();
  const sorted = sortLocalNoteSnapshots(snapshots).slice(0, limit);
  return Promise.all(sorted.map((snapshot) => decryptNoteFields(snapshot)));
}

export async function restoreNoteSnapshot(
  noteId: string,
  snapshotId: string
): Promise<LocalNote | null> {
  const storedSnapshot = await localDb.noteSnapshots.get(snapshotId);
  if (!storedSnapshot || storedSnapshot.id !== noteId) return null;
  const snapshot = await decryptNoteFields(storedSnapshot);
  return restoreLoadedNoteSnapshot(noteId, snapshot);
}

async function restoreLoadedNoteSnapshot(
  noteId: string,
  snapshot: LocalNoteSnapshot
): Promise<LocalNote | null> {
  const note = await localDb.notes.get(noteId);
  if (!note || note.deletedAt || note.trashedAt) return null;

  // Prepared outside the transaction (encryption is not an IndexedDB request).
  const device = await getOrCreateDevice();
  const now = nowIso();
  const encrypted = await encryptNoteFields({
    ...note,
    title: snapshot.title,
    body: snapshot.body
  });
  const previous = await encryptNoteFields({
    ...note,
    snapshotId: newId(),
    savedAt: now,
    reason: 'restore'
  } satisfies LocalNoteSnapshot);
  // On the row as stored at commit: trashed or deleted meanwhile, nothing is
  // restored; the version replaced is the one kept in history.
  const restored = await localDb.transaction(
    'rw',
    [localDb.notes, localDb.noteSnapshots],
    async () => {
      const current = await localDb.notes.get(noteId);
      if (!current || current.deletedAt || current.trashedAt) return null;
      const next: LocalNote = {
        ...current,
        title: encrypted.title,
        body: encrypted.body,
        titleHash: encrypted.titleHash,
        bodyHash: encrypted.bodyHash,
        updatedAt: now,
        deviceId: device.id,
        version: current.version + 1,
        syncStatus: 'pending'
      };
      await localDb.noteSnapshots.put(historyEntry(current, note, previous));
      await localDb.notes.put(next);
      return next;
    }
  );
  if (!restored) return null;
  await pruneSnapshotsAfterCommit(noteId);
  return { ...restored, title: snapshot.title, body: snapshot.body };
}

async function pruneLocalNoteSnapshots(noteId: string): Promise<void> {
  const snapshots = await localDb.noteSnapshots
    .where('id')
    .equals(noteId)
    .toArray();
  const expired = sortLocalNoteSnapshots(snapshots).slice(
    MAX_LOCAL_NOTE_SNAPSHOTS_PER_NOTE
  );
  if (!expired.length) return;
  await localDb.noteSnapshots.bulkDelete(
    expired.map((snapshot) => snapshot.snapshotId)
  );
}

async function deleteLocalNoteSnapshots(noteId: string): Promise<void> {
  await localDb.noteSnapshots.where('id').equals(noteId).delete();
}

function sortLocalNoteSnapshots(
  snapshots: LocalNoteSnapshot[]
): LocalNoteSnapshot[] {
  return [...snapshots].sort(
    (a, b) =>
      b.savedAt.localeCompare(a.savedAt) ||
      b.snapshotId.localeCompare(a.snapshotId)
  );
}
