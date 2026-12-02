import { describe, expect, it } from 'vitest';
import type { Note, Notebook } from '@author/schema';
import {
  buildNotesMarkdownArchive,
  createZipBytes,
  parseMarkdownNote,
  parseNotesMarkdownImportFiles,
  type MarkdownImportFile
} from './markdown-archive';

describe('Markdown archive import and export', () => {
  it('parses frontmatter notes and strips the generated title heading', () => {
    const parsed = parseMarkdownNote(
      [
        '---',
        'title: "Aurora"',
        'created_at: 15-12-2023 04:35 PM',
        'updated_at: 15-12-2023 04:35 PM',
        'tags: ita',
        '---',
        '',
        '# Aurora',
        '',
        "un'aurora mi stringe"
      ].join('\n'),
      'Aurora.md'
    );

    expect(parsed).toMatchObject({
      title: 'Aurora',
      body: "un'aurora mi stringe",
      sourceNotebookIds: [],
      sourceNotebookNames: [],
      trashedAt: null
    });
    expect(parsed.createdAt).toBe(new Date(2023, 11, 15, 16, 35).toISOString());
    expect(parsed.updatedAt).toBe(parsed.createdAt);
  });

  it('parses a Notesnook-style folder export as notebooks and notes', async () => {
    const files = notesnookExportFiles();
    const parsed = await parseNotesMarkdownImportFiles(files);
    const sampleNote = parsed.notes.find((note) => note.title === 'Code ideas');

    expect(parsed.notes).toHaveLength(6);
    expect(parsed.notebooks.map((notebook) => notebook.name).sort()).toEqual([
      'drafts',
      'ideas',
      'junk',
      'poems',
      'songs'
    ]);
    expect(sampleNote).toMatchObject({
      sourceNotebookNames: ['junk'],
      createdAt: expect.any(String),
      updatedAt: expect.any(String)
    });
    expect(sampleNote?.body.startsWith('# Code ideas')).toBe(false);
    expect(parsed.notes.find((note) => note.title === 'Loose idea')).toEqual(
      expect.objectContaining({
        sourceNotebookNames: ['junk', 'ideas'],
        body: 'Loose idea\n\nA note without frontmatter.'
      })
    );
    expect(parsed.notes.map((note) => note.title)).not.toContain('Readme');
  });

  it("takes an extracted author backup's notebooks from its metadata, not its folder names", async () => {
    const archive = buildNotesMarkdownArchive(
      [
        note({
          id: 'note-1',
          title: 'Field day',
          body: 'Observations',
          notebookIds: ['field'],
          notebookId: 'field'
        })
      ],
      [notebook({ id: 'field', name: 'Field notes' })],
      '2026-04-30T10:00:00.000Z'
    );
    const parsed = await parseNotesMarkdownImportFiles(
      archive.files.map((file) => ({
        name: file.path.split('/').at(-1) ?? file.path,
        webkitRelativePath: `${archive.rootName}/${file.path}`,
        text: async () => file.content
      }))
    );

    // The folder is the file-safe "Field-notes"; no second notebook from it.
    expect(archive.files[0].path).toContain('Field-notes/');
    expect(parsed.notebooks).toEqual([]);
    expect(parsed.notes[0].sourceNotebookNames).toEqual(['Field notes']);
  });

  it('still takes notebooks from folders when the notebook field is blank', async () => {
    const parsed = await parseNotesMarkdownImportFiles([
      {
        name: 'Poem.md',
        webkitRelativePath: 'Selected/Poetry/Poem.md',
        text: async () => '---\ntitle: "Poem"\nauthor_notebooks:\n---\n\nLines'
      },
      {
        name: 'Other.md',
        webkitRelativePath: 'Selected/Other.md',
        text: async () => 'Other'
      }
    ]);

    expect(parsed.notebooks.map((notebook) => notebook.name)).toEqual([
      'Poetry'
    ]);
    expect(parsed.notes[0].sourceNotebookNames).toEqual(['Poetry']);
  });

  it('takes notebooks from folders when the notebook list has no names', async () => {
    const parsed = await parseNotesMarkdownImportFiles([
      {
        name: 'a.md',
        webkitRelativePath: 'Root/First/a.md',
        text: async () =>
          '---\ntitle: "A"\nauthor_notebooks: "[null, 42]"\n---\n\nText'
      },
      {
        name: 'b.md',
        webkitRelativePath: 'Root/Second/b.md',
        text: async () => 'B'
      }
    ]);

    expect(parsed.notes[0].sourceNotebookNames).toEqual(['First']);
  });

  it('imports a title-only backup whose final line break was removed', () => {
    const archive = buildNotesMarkdownArchive(
      [note({ id: 'note-1', title: 'Only a title', body: '' })],
      [],
      '2026-04-30T10:00:00.000Z'
    );
    const trimmed = archive.files[0].content.replace(/\n$/, '');

    const parsed = parseMarkdownNote(trimmed);

    expect(parsed.title).toBe('Only a title');
    expect(parsed.body).toBe('');
  });

  it('keeps body whitespace of a backup converted to Windows line endings', () => {
    const body = '  indented\n\nlast line  \n\n';
    const archive = buildNotesMarkdownArchive(
      [note({ id: 'note-1', title: 'Aurora', body })],
      [],
      '2026-04-30T10:00:00.000Z'
    );
    const converted = archive.files[0].content.replaceAll('\n', '\r\n');

    const parsed = parseMarkdownNote(converted);

    expect(parsed.title).toBe('Aurora');
    expect(parsed.body).toBe(body.replaceAll('\n', '\r\n'));
  });

  it('falls back to folder paths and file names without frontmatter', async () => {
    const parsed = await parseNotesMarkdownImportFiles([
      markdownFile('Export/Ideas/Loose-note.md', 'First line\nsecond'),
      markdownFile('Export/Ideas/Nested/Deep.md', '')
    ]);

    expect(parsed.notebooks.map((notebook) => notebook.name)).toEqual([
      'Ideas',
      'Nested'
    ]);
    expect(parsed.notes).toEqual([
      expect.objectContaining({
        title: 'First line',
        body: 'First line\nsecond',
        sourceNotebookNames: ['Ideas']
      }),
      expect.objectContaining({
        title: 'Deep',
        body: '',
        sourceNotebookNames: ['Ideas', 'Nested']
      })
    ]);
  });

  it('rejects Markdown imports with too many files', async () => {
    await expect(
      parseNotesMarkdownImportFiles(
        [
          markdownFile('Export/One.md', 'one'),
          markdownFile('Export/Two.md', 'two')
        ],
        { maxFiles: 1 }
      )
    ).rejects.toThrow('Markdown import supports up to 1 Markdown files');
  });

  it('rejects oversized Markdown files before reading when size is available', async () => {
    let read = false;
    await expect(
      parseNotesMarkdownImportFiles(
        [
          {
            name: 'Large.md',
            size: 20,
            text: async () => {
              read = true;
              return 'large';
            }
          }
        ],
        { maxFileBytes: 10 }
      )
    ).rejects.toThrow('Markdown file "Large.md" is too large to import.');
    expect(read).toBe(false);
  });

  it('rejects Markdown imports after the total byte limit is reached', async () => {
    await expect(
      parseNotesMarkdownImportFiles(
        [
          markdownFile('Export/One.md', '12345'),
          markdownFile('Export/Two.md', '67890')
        ],
        { maxFileBytes: 10, maxTotalBytes: 9 }
      )
    ).rejects.toThrow('Markdown import is too large');
  });

  it('builds Markdown files with frontmatter, notebook folders, and unique names', () => {
    const exportedAt = '2026-04-30T10:00:00.000Z';
    const archive = buildNotesMarkdownArchive(
      [
        note({
          id: 'note-1',
          title: 'Aurora',
          body: "un'aurora mi stringe",
          notebookIds: ['poems', 'favorites'],
          notebookId: 'poems',
          isFavorite: true,
          trashedAt: '2026-04-30T09:00:00.000Z'
        }),
        note({
          id: 'note-2',
          title: 'Aurora',
          body: '# Aurora\n\nalready has a heading',
          notebookIds: ['poems'],
          notebookId: 'poems',
          updatedAt: '2026-04-29T10:00:00.000Z'
        }),
        note({
          id: 'note-3',
          title: 'Aurora',
          body: 'third copy',
          notebookIds: ['poems'],
          notebookId: 'poems',
          updatedAt: '2026-04-28T10:00:00.000Z'
        }),
        note({
          id: 'note-4',
          title: 'Root / note',
          body: 'unfiled body',
          notebookIds: [],
          notebookId: null,
          updatedAt: '2026-04-28T10:00:00.000Z'
        })
      ],
      [
        notebook({ id: 'poems', name: 'poems' }),
        notebook({ id: 'favorites', name: 'favorites' })
      ],
      exportedAt
    );

    expect(archive.rootName).toBe('author-2026-04-30-md-frontmatter');
    expect(archive.files.map((file) => file.path)).toEqual([
      'poems/Aurora.md',
      'poems/Aurora-2.md',
      'poems/Aurora-3.md',
      'Root---note.md'
    ]);
    expect(archive.files[0].content).toContain('title: "Aurora"');
    expect(archive.files[0].content).toContain('author_id: "note-1"');
    expect(archive.files[0].content).toContain(
      'author_notebooks: "[\\"poems\\",\\"favorites\\"]"'
    );
    expect(archive.files[0].content).toContain('favorite: true');
    expect(archive.files[0].content).toContain(
      'trashed_at: 2026-04-30T09:00:00.000Z'
    );
    expect(archive.files[0].content).toContain(
      'created_at: 2026-04-30T10:00:00.000Z'
    );
    expect(parseMarkdownNote(archive.files[0].content)).toMatchObject({
      sourceId: 'note-1',
      sourceNotebookNames: ['poems', 'favorites'],
      isFavorite: true,
      trashedAt: '2026-04-30T09:00:00.000Z'
    });
    expect(archive.files[0].content).toContain('author_format: 2');
    expect(archive.files[0].content).toContain('\n# Aurora\n\n');
    // The heading is always generated, so a body that starts with the same
    // heading keeps it and comes back unchanged.
    expect(archive.files[1].content.match(/^# Aurora/gm)).toHaveLength(2);
    expect(parseMarkdownNote(archive.files[1].content).body).toBe(
      '# Aurora\n\nalready has a heading'
    );
  });

  it('restores note bodies exactly, including surrounding whitespace', () => {
    const bodies = [
      '  First indented line\n\nLast line with spaces  \n\n',
      '',
      '\n\nstarts with blank lines',
      '# Aurora',
      'trailing newline\n',
      'windows\r\nline endings\r\n'
    ];
    for (const body of bodies) {
      const archive = buildNotesMarkdownArchive(
        [note({ id: 'note-1', title: 'Aurora', body })],
        [],
        '2026-04-30T10:00:00.000Z'
      );
      expect(parseMarkdownNote(archive.files[0].content).body).toBe(body);
    }
  });

  it('restores titles with line breaks and empty titles exactly', () => {
    for (const title of [
      'First line\nsecond line',
      'Unicode\u2028line\u2029separators',
      '\u0085',
      '',
      'Quote " and \\ slash'
    ]) {
      const archive = buildNotesMarkdownArchive(
        [note({ id: 'note-1', title, body: 'Body  \r\n' })],
        [],
        '2026-04-30T10:00:00.000Z'
      );
      const parsed = parseMarkdownNote(archive.files[0].content);
      expect(parsed.title).toBe(title);
      expect(parsed.body).toBe('Body  \r\n');
    }
  });

  it('restores a title of only a line break with an indented CRLF body', () => {
    const body = '  indented\r\nsecond line\r\n';
    const archive = buildNotesMarkdownArchive(
      [note({ id: 'note-1', title: '\u0085', body })],
      [],
      '2026-04-30T10:00:00.000Z'
    );
    const parsed = parseMarkdownNote(archive.files[0].content);
    expect(parsed.title).toBe('\u0085');
    expect(parsed.body).toBe(body);
  });

  it('keeps a blank note importable as Untitled', () => {
    const archive = buildNotesMarkdownArchive(
      [note({ id: 'note-1', title: '', body: '' })],
      [],
      '2026-04-30T10:00:00.000Z'
    );
    const parsed = parseMarkdownNote(archive.files[0].content);
    expect(parsed.title).toBe('Untitled');
    expect(parsed.body).toBe('');
  });

  it('keeps importing older backups without author_format', () => {
    const legacy = [
      '---',
      'title: "Aurora"',
      'author_id: "note-1"',
      '---',
      '',
      '# Aurora',
      '',
      'old body  ',
      ''
    ].join('\n');
    expect(parseMarkdownNote(legacy)).toMatchObject({
      title: 'Aurora',
      body: 'old body'
    });
  });

  it('creates a readable zip archive containing Markdown paths', () => {
    const archive = buildNotesMarkdownArchive(
      [
        note({
          id: 'note-1',
          title: 'Aurora',
          body: 'body',
          notebookIds: ['poems'],
          notebookId: 'poems'
        })
      ],
      [notebook({ id: 'poems', name: 'poems' })],
      '2026-04-30T10:00:00.000Z'
    );
    const bytes = createZipBytes(archive, '2026-04-30T10:00:00.000Z');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const decoded = new TextDecoder().decode(bytes);

    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(view.getUint32(bytes.length - 22, true)).toBe(0x06054b50);
    expect(view.getUint16(bytes.length - 14, true)).toBe(1);
    expect(decoded).toContain(
      'author-2026-04-30-md-frontmatter/poems/Aurora.md'
    );
  });
});

function notesnookExportFiles(): MarkdownImportFile[] {
  return [
    markdownFile(
      'nn-export/junk/Code ideas.md',
      frontmatterNote(
        'Code ideas',
        '# Code ideas\n\nBuild a tiny parser first.'
      )
    ),
    markdownFile(
      'nn-export/junk/ideas/Loose idea.md',
      'Loose idea\n\nA note without frontmatter.'
    ),
    markdownFile(
      'nn-export/poems/Aurora.md',
      frontmatterNote('Aurora', "# Aurora\n\nun'aurora mi stringe")
    ),
    markdownFile(
      'nn-export/poems/Haiku.md',
      frontmatterNote('Haiku', 'river in winter')
    ),
    markdownFile(
      'nn-export/songs/Verse.md',
      frontmatterNote('Verse', '# Verse\n\nmelody fragment')
    ),
    markdownFile(
      'nn-export/songs/drafts/Bridge.md',
      frontmatterNote('Bridge', 'half-written middle eight')
    ),
    markdownFile('nn-export/Readme.txt', 'not a markdown note')
  ];
}

function frontmatterNote(title: string, body: string): string {
  return [
    '---',
    `title: "${title}"`,
    'created_at: 15-12-2023 04:35 PM',
    'updated_at: 16-12-2023 05:45 PM',
    'tags: ',
    '---',
    '',
    body
  ].join('\n');
}

function markdownFile(path: string, content: string): MarkdownImportFile {
  return {
    name: path.split('/').at(-1) ?? path,
    webkitRelativePath: path,
    text: async () => content
  };
}

function notebook(overrides: Partial<Notebook>): Notebook {
  return {
    id: 'notebook-1',
    name: 'Notebook',
    createdAt: '2026-04-30T10:00:00.000Z',
    updatedAt: '2026-04-30T10:00:00.000Z',
    deletedAt: null,
    deviceId: 'device-1',
    version: 1,
    syncStatus: 'synced',
    ...overrides
  };
}

function note(overrides: Partial<Note>): Note {
  return {
    id: 'note-1',
    title: 'Note',
    body: 'Body',
    notebookIds: [],
    notebookId: null,
    createdAt: '2026-04-30T10:00:00.000Z',
    updatedAt: '2026-04-30T10:00:00.000Z',
    deletedAt: null,
    trashedAt: null,
    isFavorite: false,
    deviceId: 'device-1',
    version: 1,
    syncStatus: 'synced',
    ...overrides
  };
}
