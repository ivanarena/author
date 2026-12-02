import type { Note, Notebook } from '@author/schema';
import { parseDateValue, type ParsedImportPayload } from './archive-parser';
import { deriveTitle, noteDisplayTitle, noteNotebookIds } from './note-utils';

export interface MarkdownImportFile {
  name: string;
  size?: number;
  webkitRelativePath?: string;
  text: () => Promise<string>;
}

export interface MarkdownImportOptions {
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export interface MarkdownExportFile {
  path: string;
  content: string;
}

export interface MarkdownExportArchive {
  rootName: string;
  files: MarkdownExportFile[];
}

const MARKDOWN_EXTENSION = /\.md$/i;
const FRONTMATTER_DELIMITER = '---';
const encoder = new TextEncoder();
export const MARKDOWN_IMPORT_MAX_FILES = 1000;
export const MARKDOWN_IMPORT_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MARKDOWN_IMPORT_MAX_TOTAL_BYTES = 20 * 1024 * 1024;

export async function parseNotesMarkdownImportFiles(
  files: Iterable<MarkdownImportFile>,
  options: MarkdownImportOptions = {}
): Promise<ParsedImportPayload> {
  const maxFiles = options.maxFiles ?? MARKDOWN_IMPORT_MAX_FILES;
  const maxFileBytes = options.maxFileBytes ?? MARKDOWN_IMPORT_MAX_FILE_BYTES;
  const maxTotalBytes =
    options.maxTotalBytes ?? MARKDOWN_IMPORT_MAX_TOTAL_BYTES;
  const markdownFiles = [...files].filter((file) =>
    MARKDOWN_EXTENSION.test(file.name)
  );
  if (markdownFiles.length > maxFiles) {
    throw new Error(
      `Markdown import supports up to ${maxFiles} Markdown files at a time.`
    );
  }
  const relativePaths = markdownFiles.map((file) => filePath(file));
  const strippedPaths = stripCommonLeadingDirectories(relativePaths);
  const notebookNames = new Set<string>();

  const notes: ParsedImportPayload['notes'] = [];
  let totalBytes = 0;
  for (const [index, file] of markdownFiles.entries()) {
    assertMarkdownFileWithinLimit(file, maxFileBytes);
    const path = strippedPaths[index] ?? file.name;
    const content = await file.text();
    const fileBytes = encoder.encode(content).byteLength;
    if (fileBytes > maxFileBytes) {
      throw new Error(`Markdown file "${file.name}" is too large to import.`);
    }
    totalBytes += fileBytes;
    if (totalBytes > maxTotalBytes) {
      throw new Error('Markdown import is too large. Choose a smaller folder.');
    }
    const parsed = parseMarkdownNote(content, file.name);
    // An author backup lists its notebooks exactly; its folder names are
    // only a file-safe copy ("Field notes" in "Field-notes") and would add a
    // second notebook. Other Markdown gets its notebooks from its folders.
    const folderNames = hasAuthorNotebooks(content) ? [] : parentSegments(path);
    for (const name of folderNames) notebookNames.add(name);

    notes.push({
      ...parsed,
      sourceNotebookIds: [],
      sourceNotebookNames: [
        ...new Set([...parsed.sourceNotebookNames, ...folderNames])
      ]
    });
  }

  return {
    notebooks: [...notebookNames].map((name) => ({
      sourceId: null,
      name,
      createdAt: null,
      updatedAt: null
    })),
    notes
  };
}

function assertMarkdownFileWithinLimit(
  file: MarkdownImportFile,
  maxFileBytes: number
): void {
  if (
    typeof file.size === 'number' &&
    Number.isFinite(file.size) &&
    file.size > maxFileBytes
  ) {
    throw new Error(`Markdown file "${file.name}" is too large to import.`);
  }
}

// A valid notebook list (even an empty one, for an unfiled note) from an
// author backup; a blank or broken field does not count.
function hasAuthorNotebooks(content: string): boolean {
  const value = splitFrontmatter(content).frontmatter.get('author_notebooks');
  if (value === undefined) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    // Every entry a name (an empty list: an unfiled note).
    return (
      Array.isArray(parsed) &&
      parsed.every((name) => typeof name === 'string' && name.trim() !== '')
    );
  } catch {
    return false;
  }
}

export function parseMarkdownNote(
  content: string,
  fallbackFileName = 'Untitled.md'
): ParsedImportPayload['notes'][number] {
  const { frontmatter, body } = splitFrontmatter(content);
  const title =
    frontmatterString(frontmatter, 'title') ||
    deriveTitle(body) ||
    titleFromFileName(fallbackFileName);
  const exactBody = exactArchiveBody(frontmatter, content, title);
  // A note saved blank keeps its display title ("Untitled"): import skips
  // notes with neither title nor body, and the backup must not lose it.
  const exactTitle = exactArchiveTitle(frontmatter);

  return {
    sourceId: frontmatterString(frontmatter, 'author_id'),
    title:
      exactBody !== null &&
      exactTitle !== null &&
      (exactTitle.trim() || exactBody.trim())
        ? exactTitle
        : title,
    body: exactBody ?? stripGeneratedHeading(body, title),
    sourceNotebookIds: [],
    sourceNotebookNames: parseNotebookNames(
      frontmatterString(frontmatter, 'author_notebooks')
    ),
    createdAt: parseMarkdownDate(frontmatterString(frontmatter, 'created_at')),
    updatedAt: parseMarkdownDate(frontmatterString(frontmatter, 'updated_at')),
    trashedAt: parseMarkdownDate(frontmatterString(frontmatter, 'trashed_at')),
    isFavorite:
      frontmatterString(frontmatter, 'favorite')?.toLowerCase() === 'true'
  };
}

export function buildNotesMarkdownArchive(
  notes: Note[],
  notebooks: Notebook[],
  exportedAt: string
): MarkdownExportArchive {
  const activeNotebooks = notebooks.filter((notebook) => !notebook.deletedAt);
  const notebookNameById = new Map(
    activeNotebooks.map((notebook) => [notebook.id, notebook.name])
  );
  const usedPaths = new Set<string>();
  const files = notes
    .filter((note) => !note.deletedAt)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((note) => {
      const title = noteDisplayTitle(note);
      const notebookNames = noteNotebookIds(note)
        .map((id) => notebookNameById.get(id))
        .filter((name): name is string => Boolean(name));
      const notebookName = notebookNames[0];
      const path = uniquePath(
        [
          ...(notebookName ? [safePathSegment(notebookName)] : []),
          `${safePathSegment(title)}.md`
        ].join('/'),
        usedPaths
      );

      return {
        path,
        content: markdownNoteContent(note, title, notebookNames)
      };
    });

  return {
    rootName: `author-${exportedAt.slice(0, 10)}-md-frontmatter`,
    files
  };
}

// Format 2 keeps the body byte for byte: the heading is always generated and
// is the only thing removed on import, so leading/trailing whitespace and a
// body that itself starts with "# Title" survive a backup and restore. Files
// without author_format (older backups, other apps) use the legacy rules.
const ARCHIVE_FORMAT = '2';

function generatedHeading(title: string): string {
  return `\n# ${title}\n\n`;
}

// The frontmatter and heading need a one-line title; the exact title (which
// may contain line breaks) is stored JSON-encoded in author_title.
function singleLineTitle(title: string): string {
  return title.replace(/\s*[\r\n\u0085\u2028\u2029]+\s*/g, ' ').trim();
}

function exactArchiveTitle(frontmatter: Map<string, string>): string | null {
  const encoded = frontmatter.get('author_title');
  if (encoded === undefined) return null;
  try {
    const title: unknown = JSON.parse(encoded);
    return typeof title === 'string' ? title : null;
  } catch {
    return null;
  }
}

// Reads the body from the file as written, without the line-ending
// normalization used for the frontmatter, so CRLF inside a note survives.
function exactArchiveBody(
  frontmatter: Map<string, string>,
  content: string,
  title: string
): string | null {
  if (frontmatterString(frontmatter, 'author_format') !== ARCHIVE_FORMAT) {
    return null;
  }
  // The file as written uses \n; one converted to Windows line endings,
  // \r\n around the body too.
  const newline = content.startsWith(`${FRONTMATTER_DELIMITER}\r\n`)
    ? '\r\n'
    : '\n';
  const opening = `${FRONTMATTER_DELIMITER}${newline}`;
  const closing = `${newline}${FRONTMATTER_DELIMITER}${newline}`;
  const closingIndex = content.indexOf(
    closing,
    opening.length - newline.length
  );
  if (!content.startsWith(opening) || closingIndex === -1) return null;
  const body = content.slice(closingIndex + closing.length);
  const heading = generatedHeading(title).replaceAll('\n', newline);
  // The export always adds a final line break after the body; a file
  // without it (edited by hand) is not an exact backup.
  if (
    !body.startsWith(heading) ||
    body.length < heading.length + newline.length ||
    !body.endsWith(newline)
  ) {
    return null;
  }
  return body.slice(heading.length, -newline.length);
}

export function markdownNoteContent(
  note: Note,
  displayTitle: string,
  notebookNames: string[] = []
): string {
  // A title of only line breaks has no one-line form: a blank heading would
  // not be recognised on import (the exact title is in author_title).
  const title = singleLineTitle(displayTitle) || 'Untitled';
  return [
    FRONTMATTER_DELIMITER,
    `title: "${escapeYamlString(title)}"`,
    `author_format: ${ARCHIVE_FORMAT}`,
    `author_title: "${escapeYamlString(JSON.stringify(note.title))}"`,
    `author_id: "${escapeYamlString(note.id)}"`,
    `author_notebooks: "${escapeYamlString(JSON.stringify(notebookNames))}"`,
    `created_at: ${formatPortableDate(note.createdAt)}`,
    `updated_at: ${formatPortableDate(note.updatedAt)}`,
    `trashed_at: ${note.trashedAt ?? ''}`,
    `favorite: ${note.isFavorite ? 'true' : 'false'}`,
    'tags: ',
    FRONTMATTER_DELIMITER
  ]
    .join('\n')
    .concat('\n', generatedHeading(title), note.body, '\n');
}

export function createZipBlob(
  archive: MarkdownExportArchive,
  exportedAt: string
): Blob {
  const fileDate = new Date(exportedAt);
  const parts: BlobPart[] = [];
  const centralDirectory: Uint8Array[] = [];
  let offset = 0;

  for (const file of archive.files) {
    const path = `${archive.rootName}/${file.path}`;
    const nameBytes = encoder.encode(path);
    const contentBytes = encoder.encode(file.content);
    const checksum = crc32(contentBytes);
    const localHeader = zipLocalFileHeader(
      nameBytes,
      contentBytes.length,
      checksum,
      fileDate
    );
    parts.push(
      localHeader as BlobPart,
      nameBytes as BlobPart,
      contentBytes as BlobPart
    );
    centralDirectory.push(
      zipCentralDirectoryHeader(
        nameBytes,
        contentBytes.length,
        checksum,
        fileDate,
        offset
      ),
      nameBytes
    );
    offset += localHeader.length + nameBytes.length + contentBytes.length;
    if (offset > 0xffffffff) {
      throw new Error('Markdown export exceeds the ZIP32 size limit');
    }
  }

  const centralDirectoryOffset = offset;
  const centralDirectorySize = centralDirectory.reduce(
    (size, chunk) => size + chunk.length,
    0
  );
  parts.push(...(centralDirectory as BlobPart[]));
  parts.push(
    zipEndOfCentralDirectory(
      archive.files.length,
      centralDirectorySize,
      centralDirectoryOffset
    ) as BlobPart
  );
  return new Blob(parts, { type: 'application/zip' });
}

export function createZipBytes(
  archive: MarkdownExportArchive,
  exportedAt: string
): Uint8Array {
  return createStoredZipBytes(
    archive.files.map((file) => ({
      path: `${archive.rootName}/${file.path}`,
      content: file.content
    })),
    exportedAt
  );
}

/** Uncompressed (stored) ZIP with entries at exactly the given paths. */
export function createStoredZipBytes(
  files: MarkdownExportFile[],
  exportedAt: string
): Uint8Array {
  const fileDate = new Date(exportedAt);
  const chunks: Uint8Array[] = [];
  const centralDirectory: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.path);
    const contentBytes = encoder.encode(file.content);
    const checksum = crc32(contentBytes);
    const localHeader = zipLocalFileHeader(
      nameBytes,
      contentBytes.length,
      checksum,
      fileDate
    );
    chunks.push(localHeader, nameBytes, contentBytes);
    centralDirectory.push(
      zipCentralDirectoryHeader(
        nameBytes,
        contentBytes.length,
        checksum,
        fileDate,
        offset
      ),
      nameBytes
    );
    offset += localHeader.length + nameBytes.length + contentBytes.length;
  }

  const centralDirectoryOffset = offset;
  const centralDirectorySize = centralDirectory.reduce(
    (size, chunk) => size + chunk.length,
    0
  );
  chunks.push(...centralDirectory);
  chunks.push(
    zipEndOfCentralDirectory(
      files.length,
      centralDirectorySize,
      centralDirectoryOffset
    )
  );

  const totalLength = chunks.reduce((size, chunk) => size + chunk.length, 0);
  const output = new Uint8Array(totalLength);
  let cursor = 0;
  for (const chunk of chunks) {
    output.set(chunk, cursor);
    cursor += chunk.length;
  }
  return output;
}

function formatPortableDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function splitFrontmatter(content: string): {
  frontmatter: Map<string, string>;
  body: string;
} {
  const normalized = content.replaceAll('\r\n', '\n');
  if (!normalized.startsWith(`${FRONTMATTER_DELIMITER}\n`)) {
    return { frontmatter: new Map(), body: normalized };
  }

  const closingIndex = normalized.indexOf(
    `\n${FRONTMATTER_DELIMITER}\n`,
    FRONTMATTER_DELIMITER.length + 1
  );
  if (closingIndex === -1) return { frontmatter: new Map(), body: normalized };

  const rawFrontmatter = normalized.slice(
    FRONTMATTER_DELIMITER.length + 1,
    closingIndex
  );
  const body = normalized.slice(
    closingIndex + FRONTMATTER_DELIMITER.length + 2
  );

  return { frontmatter: parseSimpleYaml(rawFrontmatter), body };
}

function parseNotebookNames(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? [
          ...new Set(
            parsed.filter(
              (name): name is string =>
                typeof name === 'string' && Boolean(name.trim())
            )
          )
        ]
      : [];
  } catch {
    return [];
  }
}

function parseSimpleYaml(source: string): Map<string, string> {
  const values = new Map<string, string>();

  for (const line of source.split('\n')) {
    // [^\n], not ".": a value may contain U+2028/U+2029, which "." does
    // not match.
    const match = /^([A-Za-z0-9_-]+):\s*([^\n]*)$/.exec(line);
    if (!match) continue;
    values.set(match[1], unquoteYamlString(match[2].trim()));
  }

  return values;
}

function frontmatterString(
  frontmatter: Map<string, string>,
  key: string
): string | null {
  const value = frontmatter.get(key);
  return value?.trim() ? value : null;
}

function unquoteYamlString(value: string): string {
  if (value.length < 2) return value;
  const quote = value[0];
  if ((quote !== '"' && quote !== "'") || value.at(-1) !== quote) return value;
  const inner = value.slice(1, -1);
  return quote === '"'
    ? inner.replaceAll('\\"', '"').replaceAll('\\\\', '\\')
    : inner.replaceAll("''", "'");
}

function parseMarkdownDate(value: string | null): string | null {
  if (!value) return null;
  const match =
    /^(\d{1,2})-(\d{1,2})-(\d{4})\s+(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(
      value.trim()
    );

  if (match) {
    const [, day, month, year, hour, minute, suffix] = match;
    let hour24 = Number(hour) % 12;
    if (suffix.toUpperCase() === 'PM') hour24 += 12;
    const date = new Date(
      Number(year),
      Number(month) - 1,
      Number(day),
      hour24,
      Number(minute)
    );
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }

  return parseDateValue(value);
}

function stripGeneratedHeading(body: string, title: string): string {
  const escapedTitle = escapeRegExp(title.trim());
  if (!escapedTitle) return body.trim();
  return body
    .replace(new RegExp(`^\\s*#\\s+${escapedTitle}\\s*\\n+`, 'i'), '')
    .trim();
}

function filePath(file: MarkdownImportFile): string {
  return (file.webkitRelativePath || file.name).replaceAll('\\', '/');
}

function stripCommonLeadingDirectories(paths: string[]): string[] {
  if (!paths.length) return [];
  const splitPaths = paths.map((path) => path.split('/').filter(Boolean));
  let commonCount = 0;
  const maxCommonCount = Math.max(
    0,
    Math.min(...splitPaths.map((parts) => parts.length)) - 1
  );

  while (
    commonCount < maxCommonCount &&
    splitPaths.every(
      (parts) => parts[commonCount] === splitPaths[0][commonCount]
    )
  ) {
    commonCount += 1;
  }

  const commonDirectories = splitPaths[0].slice(0, commonCount);
  const exportRootIndex = commonDirectories.findLastIndex(isArchiveRootName);
  const stripCount =
    exportRootIndex >= 0 ? exportRootIndex + 1 : Math.min(commonCount, 1);

  if (stripCount === 0) return paths;
  return splitPaths.map((parts) => parts.slice(stripCount).join('/'));
}

function parentSegments(path: string): string[] {
  const parts = path.split('/').filter(Boolean);
  return parts.slice(0, -1);
}

function titleFromFileName(fileName: string): string {
  const baseName = fileName.replace(MARKDOWN_EXTENSION, '');
  return baseName.replaceAll('-', ' ').trim() || 'Untitled';
}

function safePathSegment(value: string): string {
  const fallback = value.trim() || 'Untitled';
  const safe = fallback
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^\.+|\.+$/g, '')
    .replace(/^-+|-+$/g, '');
  return safe || 'Untitled';
}

function isArchiveRootName(value: string): boolean {
  return (
    value.startsWith('nn-export') ||
    /^author-\d{4}-\d{2}-\d{2}-md-frontmatter$/.test(value)
  );
}

function uniquePath(path: string, usedPaths: Set<string>): string {
  if (!usedPaths.has(path)) {
    usedPaths.add(path);
    return path;
  }

  const extensionIndex = path.lastIndexOf('.');
  const stem = extensionIndex === -1 ? path : path.slice(0, extensionIndex);
  const extension = extensionIndex === -1 ? '' : path.slice(extensionIndex);
  let counter = 2;
  let candidate = `${stem}-${counter}${extension}`;
  while (usedPaths.has(candidate)) {
    counter += 1;
    candidate = `${stem}-${counter}${extension}`;
  }
  usedPaths.add(candidate);
  return candidate;
}

function escapeYamlString(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function zipLocalFileHeader(
  nameBytes: Uint8Array,
  size: number,
  checksum: number,
  date: Date
): Uint8Array {
  const header = new Uint8Array(30);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 0x0800, true);
  view.setUint16(8, 0, true);
  writeDosDateTime(view, 10, date);
  view.setUint32(14, checksum, true);
  view.setUint32(18, size, true);
  view.setUint32(22, size, true);
  view.setUint16(26, nameBytes.length, true);
  view.setUint16(28, 0, true);
  return header;
}

function zipCentralDirectoryHeader(
  nameBytes: Uint8Array,
  size: number,
  checksum: number,
  date: Date,
  offset: number
): Uint8Array {
  const header = new Uint8Array(46);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x02014b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 20, true);
  view.setUint16(8, 0x0800, true);
  view.setUint16(10, 0, true);
  writeDosDateTime(view, 12, date);
  view.setUint32(16, checksum, true);
  view.setUint32(20, size, true);
  view.setUint32(24, size, true);
  view.setUint16(28, nameBytes.length, true);
  view.setUint16(30, 0, true);
  view.setUint16(32, 0, true);
  view.setUint16(34, 0, true);
  view.setUint16(36, 0, true);
  view.setUint32(38, 0, true);
  view.setUint32(42, offset, true);
  return header;
}

function zipEndOfCentralDirectory(
  fileCount: number,
  centralDirectorySize: number,
  centralDirectoryOffset: number
): Uint8Array {
  const header = new Uint8Array(22);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(4, 0, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, fileCount, true);
  view.setUint16(10, fileCount, true);
  view.setUint32(12, centralDirectorySize, true);
  view.setUint32(16, centralDirectoryOffset, true);
  view.setUint16(20, 0, true);
  return header;
}

function writeDosDateTime(view: DataView, offset: number, date: Date): void {
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  const time =
    (safeDate.getHours() << 11) |
    (safeDate.getMinutes() << 5) |
    Math.floor(safeDate.getSeconds() / 2);
  const dosDate =
    ((safeDate.getFullYear() - 1980) << 9) |
    ((safeDate.getMonth() + 1) << 5) |
    safeDate.getDate();
  view.setUint16(offset, time, true);
  view.setUint16(offset + 2, dosDate, true);
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
