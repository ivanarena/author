import { describe, expect, it } from 'vitest';
import type { LocalNote } from './db';
import { noteDisplayTitle, noteNotebookIds } from './note-utils';
import {
  countNotebookWords,
  countNotesByNotebook,
  countWords,
  dateRangeLabel,
  filterNotesBySearch,
  filterNotesForView,
  groupNotes,
  groupNotesByDateRange,
  relativeAge,
  sortNotes,
  syncIndicatorState
} from './view-model';

const baseNote: LocalNote = {
  id: 'note-1',
  title: 'Draft',
  body: 'First body',
  notebookIds: [],
  notebookId: null,
  createdAt: '2026-04-20T08:00:00.000Z',
  updatedAt: '2026-04-29T08:00:00.000Z',
  deletedAt: null,
  trashedAt: null,
  isFavorite: false,
  deviceId: 'device-a',
  version: 1,
  syncStatus: 'synced',
  lastSyncedVersion: 1,
  lastSyncedAt: '2026-04-29T08:00:00.000Z'
};

function note(overrides: Partial<LocalNote>): LocalNote {
  return { ...baseNote, ...overrides };
}

describe('client note view model', () => {
  it('filters, searches, and sorts note lists without mutating the source', () => {
    const notes = [
      note({
        id: 'b',
        title: 'Beta',
        body: 'Project notes',
        notebookIds: ['work'],
        notebookId: 'work'
      }),
      note({
        id: 'a',
        title: 'Alpha',
        body: 'Shopping list',
        updatedAt: '2026-04-30T08:00:00.000Z'
      }),
      note({
        id: 'c',
        title: '',
        body: 'Loose idea',
        notebookIds: ['personal'],
        notebookId: 'personal'
      })
    ];

    expect(
      filterNotesForView(notes, [], 'unfiled').map((item) => item.id)
    ).toEqual(['a']);
    expect(
      filterNotesForView(notes, [], 'work').map((item) => item.id)
    ).toEqual(['b']);
    expect(
      filterNotesForView(
        [notes[0], note({ id: 'favorite', isFavorite: true })],
        [],
        'favorites'
      ).map((item) => item.id)
    ).toEqual(['favorite']);
    expect(filterNotesBySearch(notes, 'shop').map((item) => item.id)).toEqual([
      'a'
    ]);
    expect(sortNotes(notes, 'az').map((item) => item.id)).toEqual([
      'a',
      'b',
      'c'
    ]);
    expect(notes.map((item) => item.id)).toEqual(['b', 'a', 'c']);
  });

  it('groups date-sorted notes against an explicit clock', () => {
    const now = new Date('2026-04-30T12:00:00.000Z');
    const notes = [
      note({ id: 'today', updatedAt: '2026-04-30T08:00:00.000Z' }),
      note({ id: 'yesterday', updatedAt: '2026-04-29T08:00:00.000Z' }),
      note({ id: 'future', updatedAt: '2026-05-01T08:00:00.000Z' })
    ];

    expect(
      groupNotesByDateRange(notes, 'date-desc', now).map((group) => group.label)
    ).toEqual(['Today', 'Yesterday', 'Future']);
    expect(dateRangeLabel('2026-04-10T08:00:00.000Z', now)).toBe(
      'Previous 30 days'
    );
    expect(relativeAge('2026-03-30T08:00:00.000Z', now)).toBe('1mo ago');
  });

  it('counts calendar days across a daylight-saving change', () => {
    // Local times: in zones with DST (e.g. Europe/Vienna) the midnights of
    // March 29 and 30, 2026 are only 23 hours apart.
    const now = new Date(2026, 2, 30, 12);
    const yesterday = new Date(2026, 2, 29, 12).toISOString();
    expect(dateRangeLabel(yesterday, now)).toBe('Yesterday');
    expect(relativeAge(yesterday, now)).toBe('1d ago');
    expect(
      dateRangeLabel(
        new Date(2026, 9, 25, 12).toISOString(),
        new Date(2026, 9, 26, 12)
      )
    ).toBe('Yesterday');
  });

  it('sorts and groups by creation date when sorting by creation', () => {
    const now = new Date('2026-04-30T12:00:00.000Z');
    const notes = [
      note({
        id: 'old-edited',
        createdAt: '2026-03-01T08:00:00.000Z',
        updatedAt: '2026-04-30T09:00:00.000Z'
      }),
      note({
        id: 'new',
        createdAt: '2026-04-30T08:00:00.000Z',
        updatedAt: '2026-04-30T08:00:00.000Z'
      }),
      note({
        id: 'middle',
        createdAt: '2026-04-29T08:00:00.000Z',
        updatedAt: '2026-04-29T08:00:00.000Z'
      })
    ];

    expect(sortNotes(notes, 'date-desc').map((item) => item.id)).toEqual([
      'old-edited',
      'new',
      'middle'
    ]);
    const created = sortNotes(notes, 'created-desc');
    expect(created.map((item) => item.id)).toEqual([
      'new',
      'middle',
      'old-edited'
    ]);
    expect(
      groupNotesByDateRange(created, 'created-desc', now).map((group) => [
        group.label,
        group.notes.map((item) => item.id)
      ])
    ).toEqual([
      ['Today', ['new']],
      ['Yesterday', ['middle']],
      [
        new Date('2026-03-01T08:00:00.000Z').toLocaleString(undefined, {
          month: 'long'
        }),
        ['old-edited']
      ]
    ]);
    expect(
      groupNotes(created, 'created-desc', 'month', now).map(
        (group) => group.notes.length
      )
    ).toEqual([2, 1]);
  });

  it('orders by instant even when timestamp precision differs', () => {
    const notes = [
      note({
        id: 'whole-second',
        createdAt: '2026-04-30T12:00:00Z',
        updatedAt: '2026-04-30T12:00:00Z'
      }),
      note({
        id: 'later-fraction',
        createdAt: '2026-04-30T12:00:00.100Z',
        updatedAt: '2026-04-30T12:00:00.100Z'
      })
    ];

    expect(sortNotes(notes, 'created-desc').map((item) => item.id)).toEqual([
      'later-fraction',
      'whole-second'
    ]);
    expect(sortNotes(notes, 'date-desc').map((item) => item.id)).toEqual([
      'later-fraction',
      'whole-second'
    ]);

    const withinOneMillisecond = [
      note({ id: 'earlier', createdAt: '2026-04-30T12:00:00.100200Z' }),
      note({ id: 'later', createdAt: '2026-04-30T12:00:00.100300Z' })
    ];
    expect(
      sortNotes(withinOneMillisecond, 'created-desc').map((item) => item.id)
    ).toEqual(['later', 'earlier']);
  });

  it('groups notes by explicit month, year, or no heading', () => {
    const now = new Date('2026-04-30T12:00:00.000Z');
    const notes = [
      note({ id: 'april-new', updatedAt: '2026-04-30T08:00:00.000Z' }),
      note({ id: 'april-old', updatedAt: '2026-04-02T08:00:00.000Z' }),
      note({ id: 'march', updatedAt: '2026-03-29T08:00:00.000Z' })
    ];
    const aprilLabel = new Date('2026-04-30T08:00:00.000Z').toLocaleString(
      undefined,
      { month: 'long', year: 'numeric' }
    );
    const marchLabel = new Date('2026-03-29T08:00:00.000Z').toLocaleString(
      undefined,
      { month: 'long', year: 'numeric' }
    );

    expect(
      groupNotes(notes, 'date-desc', 'month', now).map((group) => [
        group.label,
        group.notes.map((item) => item.id)
      ])
    ).toEqual([
      [aprilLabel, ['april-new', 'april-old']],
      [marchLabel, ['march']]
    ]);
    expect(
      groupNotes(notes, 'date-desc', 'year', now).map((group) => group.label)
    ).toEqual(['2026']);
    expect(groupNotes(notes, 'az', 'none', now)).toEqual([
      { label: '', notes }
    ]);
  });

  it('treats links to deleted notebooks as unfiled when given the live notebooks', () => {
    const orphan = note({
      id: 'orphan',
      notebookIds: ['gone'],
      notebookId: 'gone'
    });
    const live = new Set(['work']);
    expect(
      filterNotesForView([orphan], [], 'unfiled', live).map((item) => item.id)
    ).toEqual(['orphan']);
    expect(countNotesByNotebook([orphan], live).get('')).toBe(1);
    expect(filterNotesForView([orphan], [], 'unfiled')).toEqual([]);
  });

  it('normalizes notebook ids and counts multi-notebook notes once per notebook', () => {
    const notes = [
      note({
        id: 'one',
        notebookIds: ['work', 'work', ' personal '],
        notebookId: 'work'
      }),
      note({ id: 'two', notebookIds: [], notebookId: null })
    ];

    expect(noteNotebookIds(notes[0])).toEqual(['work', 'personal']);
    expect(countNotesByNotebook(notes)).toEqual(
      new Map([
        ['work', 1],
        ['personal', 1],
        ['', 1]
      ])
    );
  });

  it('counts only tokens that contain letters or digits', () => {
    expect(countWords('')).toBe(0);
    expect(countWords('   \n\t ')).toBe(0);
    expect(countWords('One two\nthree')).toBe(3);
    expect(countWords('Chapter 1')).toBe(2);
    expect(countWords("don't stop — well-known, è così.")).toBe(5);
    expect(countWords('end\n\n* * *\n\n#\n\nbegin')).toBe(2);
    // Same cases as the Android NoteUtilsTest.
    expect(countWords('one\u00A0two')).toBe(2);
    expect(countWords('\uD840\uDC00')).toBe(1);
  });

  it('counts words of active notes in a notebook', () => {
    const notes = [
      note({ id: 'a', title: 'One', body: 'two three', notebookIds: ['n1'] }),
      note({
        id: 'b',
        title: '',
        body: 'four * * *',
        notebookIds: ['n1', 'n2']
      }),
      note({ id: 'c', title: 'Other', body: 'words', notebookIds: ['n2'] }),
      note({
        id: 'd',
        title: 'Trashed',
        body: 'ignored',
        notebookIds: ['n1'],
        trashedAt: '2026-01-01T00:00:00.000Z'
      })
    ];

    expect(countNotebookWords(notes, 'n1')).toBe(4);
    expect(countNotebookWords(notes, 'n2')).toBe(3);
    expect(countNotebookWords(notes, 'missing')).toBe(0);
  });

  it('derives stable display titles and sync indicator states', () => {
    expect(
      noteDisplayTitle(note({ title: '', body: '\n  Body title\nsecond line' }))
    ).toBe('Body title');
    expect(
      noteDisplayTitle(
        note({ title: '', body: '', trashedAt: '2026-04-30T00:00:00.000Z' })
      )
    ).toBe('Trashed note');

    expect(
      syncIndicatorState({
        isSyncing: true,
        conflictCount: 0,
        isBrowserOnline: true,
        hasSession: true,
        pendingSyncCount: 0,
        syncMessage: 'Pushing local changes',
        syncActivityLabel: 'Pushing local changes',
        syncActivityDetail: '2 of 5 local changes pushed',
        remoteSyncEnabled: false,
        remoteSyncState: 'disabled',
        remoteSyncError: ''
      })
    ).toMatchObject({
      kind: 'syncing',
      tone: 'info',
      label: 'Pushing local changes',
      detail: '2 of 5 local changes pushed'
    });

    expect(
      syncIndicatorState({
        isSyncing: false,
        conflictCount: 2,
        isBrowserOnline: true,
        hasSession: true,
        pendingSyncCount: 0,
        syncMessage: 'All changes saved',
        remoteSyncEnabled: false,
        remoteSyncState: 'disabled',
        remoteSyncError: ''
      })
    ).toMatchObject({
      kind: 'conflict',
      tone: 'error',
      label: '2 conflicts',
      detail: ''
    });

    expect(
      syncIndicatorState({
        isSyncing: false,
        conflictCount: 0,
        isBrowserOnline: true,
        hasSession: true,
        pendingSyncCount: 3,
        syncMessage: 'Signed in',
        remoteSyncEnabled: false,
        remoteSyncState: 'disabled',
        remoteSyncError: ''
      })
    ).toMatchObject({
      kind: 'pending',
      label: 'Waiting to sync',
      detail: '3 local changes queued'
    });

    expect(
      syncIndicatorState({
        isSyncing: false,
        conflictCount: 0,
        isBrowserOnline: true,
        hasSession: true,
        pendingSyncCount: 0,
        syncMessage: 'Sign-in expired',
        remoteSyncEnabled: false,
        remoteSyncState: 'disabled',
        remoteSyncError: ''
      })
    ).toMatchObject({
      kind: 'synced',
      label: 'All changes saved',
      detail: 'Sign-in expired'
    });

    expect(
      syncIndicatorState({
        isSyncing: false,
        conflictCount: 0,
        isBrowserOnline: true,
        hasSession: true,
        pendingSyncCount: 0,
        syncMessage: 'Local changes saved',
        remoteSyncEnabled: true,
        remoteSyncState: 'queued',
        remoteSyncError: ''
      })
    ).toMatchObject({
      kind: 'pending',
      tone: 'info',
      label: 'Remote worker queued',
      detail: 'Local changes saved'
    });

    expect(
      syncIndicatorState({
        isSyncing: false,
        conflictCount: 0,
        isBrowserOnline: true,
        hasSession: true,
        pendingSyncCount: 0,
        syncMessage: 'Local changes saved',
        remoteSyncEnabled: true,
        remoteSyncState: 'synced',
        remoteSyncError: ''
      })
    ).toMatchObject({
      kind: 'synced',
      tone: 'ok',
      label: 'All changes synced'
    });
  });
});
