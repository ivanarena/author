import {
  DEFAULT_MANUSCRIPT_OPTIONS,
  type ManuscriptOptions
} from '$lib/client/manuscript';
import type { NoteGroupBy, NoteSort } from '$lib/client/view-model';

const SORT_KEY = 'author-sort';
const GROUP_KEY = 'author-note-group';
const COMPACT_VIEW_KEY = 'author-compact-view';
const EDITOR_ZOOM_KEY = 'author-editor-zoom';
const EDITOR_FONT_KEY = 'author-editor-font';
const EDITOR_TEXT_SIZE_KEY = 'author-editor-text-size';
const EDITOR_LINE_HEIGHT_KEY = 'author-editor-line-height';
const MANUSCRIPT_EXPORT_KEY = 'author-manuscript-export';

export const MIN_EDITOR_ZOOM = 0.8;
export const MAX_EDITOR_ZOOM = 1.4;
export const EDITOR_ZOOM_STEP = 0.1;
export const MIN_EDITOR_TEXT_SIZE = 14;
export const MAX_EDITOR_TEXT_SIZE = 22;
export const MIN_EDITOR_LINE_HEIGHT = 1.35;
export const MAX_EDITOR_LINE_HEIGHT = 2.1;

export type EditorFont =
  | 'dm-sans'
  | 'newsreader'
  | 'system-sans'
  | 'system-serif'
  | 'mono';

export interface EditorFontOption {
  value: EditorFont;
  label: string;
  css: string;
}

export const EDITOR_FONT_OPTIONS: EditorFontOption[] = [
  {
    value: 'dm-sans',
    label: 'DM Sans',
    css: '"DM Sans Variable", "DM Sans", ui-sans-serif, system-ui, sans-serif'
  },
  {
    value: 'newsreader',
    label: 'Newsreader',
    css: '"Newsreader Variable", Newsreader, ui-serif, Georgia, serif'
  },
  {
    value: 'system-sans',
    label: 'System Sans',
    css: 'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
  },
  {
    value: 'system-serif',
    label: 'System Serif',
    css: 'ui-serif, Georgia, Cambria, "Times New Roman", Times, serif'
  },
  {
    value: 'mono',
    label: 'Mono',
    css: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace'
  }
];

export function getStoredSort(): NoteSort {
  const stored = localStorage.getItem(SORT_KEY);
  return stored === 'az' ||
    stored === 'za' ||
    stored === 'date-desc' ||
    stored === 'created-desc'
    ? stored
    : 'date-desc';
}

export function setStoredSort(sort: NoteSort): void {
  localStorage.setItem(SORT_KEY, sort);
}

export function getStoredGroup(): NoteGroupBy {
  const stored = localStorage.getItem(GROUP_KEY);
  return stored === 'smart' ||
    stored === 'month' ||
    stored === 'year' ||
    stored === 'none'
    ? stored
    : 'smart';
}

export function setStoredGroup(group: NoteGroupBy): void {
  localStorage.setItem(GROUP_KEY, group);
}

export function getStoredCompactView(): boolean {
  return localStorage.getItem(COMPACT_VIEW_KEY) === '1';
}

export function setStoredCompactView(compactView: boolean): void {
  localStorage.setItem(COMPACT_VIEW_KEY, compactView ? '1' : '0');
}

export function getStoredEditorZoom(): number {
  const stored = localStorage.getItem(EDITOR_ZOOM_KEY);
  const zoom = stored === null ? Number.NaN : Number(stored);
  return Number.isFinite(zoom) ? clampEditorZoom(zoom) : 1;
}

export function setStoredEditorZoom(zoom: number): void {
  localStorage.setItem(EDITOR_ZOOM_KEY, String(clampEditorZoom(zoom)));
}

export function getStoredEditorFont(): EditorFont {
  const stored = localStorage.getItem(EDITOR_FONT_KEY);
  return EDITOR_FONT_OPTIONS.some((option) => option.value === stored)
    ? (stored as EditorFont)
    : 'dm-sans';
}

export function setStoredEditorFont(font: EditorFont): void {
  localStorage.setItem(EDITOR_FONT_KEY, font);
  applyAppFont(font);
}

export function getEditorFontCss(font: EditorFont): string {
  return (
    EDITOR_FONT_OPTIONS.find((option) => option.value === font)?.css ??
    EDITOR_FONT_OPTIONS[0].css
  );
}

export function applyAppFont(font: EditorFont): void {
  document.documentElement.style.setProperty(
    '--app-font',
    getEditorFontCss(font)
  );
}

export function getStoredEditorTextSize(): number {
  const stored = localStorage.getItem(EDITOR_TEXT_SIZE_KEY);
  const size = stored === null ? Number.NaN : Number(stored);
  return Number.isFinite(size) ? clampEditorTextSize(size) : 16;
}

export function setStoredEditorTextSize(size: number): void {
  localStorage.setItem(EDITOR_TEXT_SIZE_KEY, String(clampEditorTextSize(size)));
}

export function getStoredEditorLineHeight(): number {
  const stored = localStorage.getItem(EDITOR_LINE_HEIGHT_KEY);
  const lineHeight = stored === null ? Number.NaN : Number(stored);
  return Number.isFinite(lineHeight) ? clampEditorLineHeight(lineHeight) : 1.75;
}

export function setStoredEditorLineHeight(lineHeight: number): void {
  localStorage.setItem(
    EDITOR_LINE_HEIGHT_KEY,
    String(clampEditorLineHeight(lineHeight))
  );
}

export function nextEditorZoom(current: number, direction: -1 | 1): number {
  return clampEditorZoom(
    Number((current + direction * EDITOR_ZOOM_STEP).toFixed(2))
  );
}

export function clampEditorZoom(value: number): number {
  return Math.min(MAX_EDITOR_ZOOM, Math.max(MIN_EDITOR_ZOOM, value));
}

export function clampEditorTextSize(value: number): number {
  return Math.min(
    MAX_EDITOR_TEXT_SIZE,
    Math.max(MIN_EDITOR_TEXT_SIZE, Math.round(value))
  );
}

export function clampEditorLineHeight(value: number): number {
  return Math.min(
    MAX_EDITOR_LINE_HEIGHT,
    Math.max(MIN_EDITOR_LINE_HEIGHT, Number(value.toFixed(2)))
  );
}

export function zoomPercent(zoom: number): string {
  return `${Math.round(zoom * 100)}%`;
}

export type StoredManuscriptOptions = Omit<ManuscriptOptions, 'header'>;

/** Last-used export layout on this device; the header follows the notebook. */
export function getStoredManuscriptOptions(): StoredManuscriptOptions {
  const defaults = { ...DEFAULT_MANUSCRIPT_OPTIONS };
  let stored: Partial<Record<keyof StoredManuscriptOptions, unknown>>;
  try {
    stored = JSON.parse(localStorage.getItem(MANUSCRIPT_EXPORT_KEY) ?? '{}');
  } catch {
    return defaults;
  }
  if (!stored || typeof stored !== 'object') return defaults;
  return {
    preset:
      stored.preset === 'poetry' || stored.preset === 'prose'
        ? stored.preset
        : defaults.preset,
    order:
      stored.order === 'title' || stored.order === 'created'
        ? stored.order
        : defaults.order,
    pageSize:
      stored.pageSize === 'a4' ||
      stored.pageSize === 'a5' ||
      stored.pageSize === 'letter'
        ? stored.pageSize
        : defaults.pageSize,
    pageNumbers:
      typeof stored.pageNumbers === 'boolean'
        ? stored.pageNumbers
        : defaults.pageNumbers,
    titlePage:
      typeof stored.titlePage === 'boolean'
        ? stored.titlePage
        : defaults.titlePage
  };
}

export function setStoredManuscriptOptions(
  options: StoredManuscriptOptions
): void {
  const { preset, order, pageSize, pageNumbers, titlePage } = options;
  localStorage.setItem(
    MANUSCRIPT_EXPORT_KEY,
    JSON.stringify({ preset, order, pageSize, pageNumbers, titlePage })
  );
}
