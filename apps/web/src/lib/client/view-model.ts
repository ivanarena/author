import type { LocalNote } from './db';
import {
  liveNoteNotebookIds,
  noteDisplayTitle,
  noteNotebookIds
} from './note-utils';
import type { RemoteSyncState } from '@author/api-types';

export type NoteSort = 'date-desc' | 'created-desc' | 'az' | 'za';
export type NoteGroupBy = 'smart' | 'month' | 'year' | 'none';
export type NoteGroup = { label: string; notes: LocalNote[] };

export type SyncIndicatorKind =
  | 'synced'
  | 'pending'
  | 'conflict'
  | 'offline'
  | 'local-only'
  | 'syncing';

export type SyncIndicatorTone = 'ok' | 'info' | 'warn' | 'error' | 'muted';

export interface SyncIndicatorState {
  isSyncing: boolean;
  conflictCount: number;
  isBrowserOnline: boolean;
  hasSession: boolean;
  pendingSyncCount: number;
  syncMessage: string;
  syncActivityLabel?: string;
  syncActivityDetail?: string;
  remoteSyncEnabled?: boolean;
  remoteSyncState?: RemoteSyncState | 'unknown';
  remoteSyncError?: string;
}

export interface SyncIndicator {
  kind: SyncIndicatorKind;
  tone: SyncIndicatorTone;
  label: string;
  detail: string;
}

const DAY_MS = 86_400_000;
const HEALTHY_SYNC_MESSAGES = new Set([
  'Online',
  'Saving',
  'Syncing',
  'Synced',
  'All changes saved',
  'All changes synced',
  'Local changes saved',
  'Signed in',
  'Preparing sync',
  'Pushing local changes',
  'Pulling remote changes',
  'Waiting to sync',
  'Remote worker queued',
  'Syncing remote worker'
]);

export function filterNotesForView(
  notes: LocalNote[],
  trash: LocalNote[],
  filterId: 'all' | 'favorites' | 'unfiled' | 'trash' | string,
  activeNotebookIds?: ReadonlySet<string>
): LocalNote[] {
  if (filterId === 'trash') return trash;

  return notes.filter((note) => {
    const notebookIds = liveNoteNotebookIds(note, activeNotebookIds);
    if (filterId === 'all') return true;
    if (filterId === 'favorites') return note.isFavorite;
    if (filterId === 'unfiled') return notebookIds.length === 0;
    return notebookIds.includes(filterId);
  });
}

export function filterNotesBySearch(
  items: LocalNote[],
  query: string
): LocalNote[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return items;

  return items.filter((note) =>
    `${note.title}\n${note.body}`.toLocaleLowerCase().includes(normalized)
  );
}

export function sortNotes(items: LocalNote[], sort: NoteSort): LocalNote[] {
  const sorted = [...items];
  if (sort === 'az' || sort === 'za') {
    sorted.sort((a, b) =>
      noteDisplayTitle(a).localeCompare(noteDisplayTitle(b), undefined, {
        numeric: true,
        sensitivity: 'base'
      })
    );
    return sort === 'az' ? sorted : sorted.reverse();
  }

  if (sort === 'created-desc') {
    return sorted.sort(
      (a, b) =>
        compareIsoDesc(a.createdAt, b.createdAt) ||
        compareIsoDesc(a.updatedAt, b.updatedAt)
    );
  }

  return sorted.sort((a, b) => compareIsoDesc(a.updatedAt, b.updatedAt));
}

// Compares instants, not strings: "12:00:00Z" and "12:00:00.100Z" sort
// wrongly as text because of the differing fraction precision. Date.parse
// stops at milliseconds, so finer digits (Android writes up to nanoseconds)
// break ties, matching Android's Instant ordering.
function compareIsoDesc(a: string, b: string): number {
  const difference = Date.parse(b) - Date.parse(a);
  if (Number.isNaN(difference)) return b.localeCompare(a);
  return difference || subMillisecondNanos(b) - subMillisecondNanos(a);
}

function subMillisecondNanos(iso: string): number {
  const fraction = /\.(\d+)/.exec(iso)?.[1] ?? '';
  return Number(fraction.padEnd(9, '0').slice(3, 9));
}

// The date a note is ordered and grouped by: its creation date when sorting
// by creation, otherwise its last update.
export function noteSortDate(note: LocalNote, sort: NoteSort): string {
  return sort === 'created-desc' ? note.createdAt : note.updatedAt;
}

export function groupNotesByDateRange(
  items: LocalNote[],
  sort: NoteSort,
  now = new Date()
): NoteGroup[] {
  if (!items.length) return [];
  if (sort === 'az' || sort === 'za')
    return [{ label: sort === 'az' ? 'A-Z' : 'Z-A', notes: items }];

  return groupNotesByLabel(items, (note) =>
    dateRangeLabel(noteSortDate(note, sort), now)
  );
}

export function groupNotes(
  items: LocalNote[],
  sort: NoteSort,
  groupBy: NoteGroupBy,
  now = new Date()
): NoteGroup[] {
  if (!items.length) return [];
  if (groupBy === 'none') return [{ label: '', notes: items }];
  if (groupBy === 'month')
    return groupNotesByLabel(items, (note) =>
      monthLabel(noteSortDate(note, sort))
    );
  if (groupBy === 'year')
    return groupNotesByLabel(items, (note) =>
      yearLabel(noteSortDate(note, sort))
    );
  return groupNotesByDateRange(items, sort, now);
}

function groupNotesByLabel(
  items: LocalNote[],
  getLabel: (note: LocalNote) => string
): NoteGroup[] {
  const groups = new Map<string, LocalNote[]>();
  for (const note of items) {
    const label = getLabel(note);
    groups.set(label, [...(groups.get(label) ?? []), note]);
  }

  return Array.from(groups, ([label, groupNotes]) => ({
    label,
    notes: groupNotes
  }));
}

export function dateRangeLabel(iso: string, now = new Date()): string {
  const date = new Date(iso);
  const today = startOfDay(now);
  const target = startOfDay(date);
  const daysAgo = calendarDaysBetween(target, today);

  if (daysAgo < 0) return 'Future';
  if (daysAgo === 0) return 'Today';
  if (daysAgo === 1) return 'Yesterday';
  if (daysAgo < 7) return 'Previous 7 days';
  if (daysAgo < 30) return 'Previous 30 days';
  if (daysAgo < 365) return date.toLocaleString(undefined, { month: 'long' });
  return String(date.getFullYear());
}

function monthLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  return date.toLocaleString(undefined, { month: 'long', year: 'numeric' });
}

function yearLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  return String(date.getFullYear());
}

export function formatListDate(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  });
}

export function relativeAge(iso: string, now = new Date()): string {
  const date = new Date(iso);
  const today = startOfDay(now);
  const target = startOfDay(date);
  const daysAgo = Math.max(0, calendarDaysBetween(target, today));

  if (daysAgo === 0) return 'today';
  if (daysAgo === 1) return '1d ago';
  if (daysAgo < 30) return `${daysAgo}d ago`;

  const monthsAgo = Math.floor(daysAgo / 30);
  if (monthsAgo < 12) return `${monthsAgo}mo ago`;

  const yearsAgo = Math.floor(daysAgo / 365);
  return `${yearsAgo}y ago`;
}

const WORD_CHARACTER = /[\p{L}\p{N}]/u;

// A word is a whitespace-separated token with at least one letter or digit,
// so scene breaks (`* * *`), dashes and stray punctuation are not counted.
export function countWords(text: string): number {
  let count = 0;
  for (const token of text.split(/\s+/)) {
    if (WORD_CHARACTER.test(token)) count += 1;
  }
  return count;
}

export function countNotebookWords(
  items: LocalNote[],
  notebookId: string
): number {
  let count = 0;
  for (const note of items) {
    if (note.deletedAt || note.trashedAt) continue;
    if (!noteNotebookIds(note).includes(notebookId)) continue;
    count += countWords(`${note.title} ${note.body}`);
  }
  return count;
}

export function notePreview(note: LocalNote): string {
  return note.body.replace(/\s+/g, ' ').trim().slice(0, 96);
}

export function countNotesByNotebook(
  items: LocalNote[],
  activeNotebookIds?: ReadonlySet<string>
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const note of items) {
    const notebookIds = liveNoteNotebookIds(note, activeNotebookIds);
    if (!notebookIds.length) {
      counts.set('', (counts.get('') ?? 0) + 1);
      continue;
    }

    for (const key of notebookIds) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

export function syncIndicatorState(state: SyncIndicatorState): SyncIndicator {
  const {
    isSyncing,
    conflictCount,
    isBrowserOnline,
    hasSession,
    pendingSyncCount,
    syncMessage,
    syncActivityLabel = '',
    syncActivityDetail = '',
    remoteSyncEnabled = false,
    remoteSyncState = 'disabled',
    remoteSyncError = ''
  } = state;

  if (isSyncing) {
    const label = syncActivityLabel || 'Syncing changes';
    return syncIndicator(
      'syncing',
      label,
      syncActivityDetail || (remoteSyncEnabled ? 'Remote not synced yet' : '')
    );
  }
  if (conflictCount > 0) {
    return syncIndicator(
      'conflict',
      `${conflictCount} conflict${conflictCount === 1 ? '' : 's'}`,
      ''
    );
  }
  if (!isBrowserOnline) return syncIndicator('offline', 'Offline', '');
  if (!hasSession)
    return syncIndicator('local-only', 'Local only', 'Sign in to sync');
  if (pendingSyncCount > 0) {
    const label = 'Waiting to sync';
    return syncIndicator(
      'pending',
      label,
      syncDetail(syncMessage, label) ||
        `${pendingSyncCount} local change${pendingSyncCount === 1 ? '' : 's'} queued`
    );
  }

  if (remoteSyncEnabled) {
    if (remoteSyncState === 'queued') {
      const label = 'Remote worker queued';
      return syncIndicator('pending', label, 'Local changes saved');
    }
    if (remoteSyncState === 'syncing' || remoteSyncState === 'unknown') {
      const label = 'Syncing remote worker';
      return syncIndicator('syncing', label, 'Local changes saved');
    }
    if (remoteSyncState === 'error') {
      return syncIndicator('conflict', 'Remote worker failed', remoteSyncError);
    }
  }

  const label = remoteSyncEnabled ? 'All changes synced' : 'All changes saved';
  return syncIndicator('synced', label, syncDetail(syncMessage, label));
}

// Whole calendar days between two local midnights. Rounding, not flooring:
// across a daylight-saving change the midnights are 23 or 25 hours apart.
function calendarDaysBetween(from: Date, to: Date): number {
  return Math.round((to.getTime() - from.getTime()) / DAY_MS);
}

function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function syncIndicator(
  kind: SyncIndicatorKind,
  label: string,
  detail: string
): SyncIndicator {
  return { kind, tone: syncIndicatorTone(kind), label, detail };
}

function syncIndicatorTone(kind: SyncIndicatorKind): SyncIndicatorTone {
  if (kind === 'synced') return 'ok';
  if (kind === 'pending' || kind === 'syncing') return 'info';
  if (kind === 'offline') return 'warn';
  if (kind === 'local-only') return 'muted';
  return 'error';
}

function syncDetail(syncMessage: string, label: string): string {
  return syncMessage &&
    !HEALTHY_SYNC_MESSAGES.has(syncMessage) &&
    syncMessage !== label
    ? syncMessage
    : '';
}
