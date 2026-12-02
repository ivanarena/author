import type { Note } from '@author/schema';

export function deriveTitle(body: string): string {
  const firstLine = body
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return '';
  return firstLine.slice(0, 120);
}

export function noteDisplayTitle(
  note: Pick<Note, 'title' | 'body' | 'trashedAt'>
): string {
  return (
    note.title ||
    deriveTitle(note.body) ||
    (note.trashedAt ? 'Trashed note' : 'Untitled')
  );
}

export function normalizeNotebookName(name: string): string {
  return name.trim().toLowerCase();
}

export function noteNotebookIds(
  note: Pick<Note, 'notebookId' | 'notebookIds'>
): string[] {
  const ids = note.notebookIds?.length
    ? note.notebookIds
    : note.notebookId
      ? [note.notebookId]
      : [];
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
}

/**
 * The note's notebooks, without links to notebooks not in `liveNotebookIds`
 * (deleted, e.g. synced from an older client): a note with only such links
 * counts as unfiled. Without `liveNotebookIds`, all links.
 */
export function liveNoteNotebookIds(
  note: Pick<Note, 'notebookId' | 'notebookIds'>,
  liveNotebookIds?: ReadonlySet<string>
): string[] {
  const ids = noteNotebookIds(note);
  return liveNotebookIds ? ids.filter((id) => liveNotebookIds.has(id)) : ids;
}

export function primaryNotebookId(ids: string[]): string | null {
  return ids[0] ?? null;
}
