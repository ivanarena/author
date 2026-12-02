import { onMount, tick, untrack } from 'svelte';
import type { Device } from '@author/schema';
import type { RemoteSyncState, TrustedAuthDevice } from '@author/api-types';
import type {
  LocalConflict,
  LocalNote,
  LocalNotebook,
  LocalNoteSnapshot
} from '$lib/client/db';
import {
  getEncryptionKeyMaterialStorageMode,
  hasStoredEncryptionKeyMaterial,
  setEncryptionKeyMaterialStorageMode,
  type EncryptionKeyMaterialStorageMode
} from '$lib/client/encryption';
import {
  clearDebugLog,
  debugLogUpdatedEventName,
  formatDebugLogEntries,
  installFrontendDebugLogging,
  loadDebugLogEntries,
  recordDebugLog,
  type DebugLogEntry
} from '$lib/client/debug-log';
import {
  noteDisplayTitle,
  noteNotebookIds,
  normalizeNotebookName
} from '$lib/client/note-utils';
import {
  clearStoredSession,
  ensureLocalNotesEncrypted,
  getTheme,
  getOrCreateDevice,
  loadDevices,
  loadLastSyncPass,
  loadNotes,
  loadNotebooks,
  loadPendingConflicts,
  loadPendingSyncCount,
  loadRepairDiagnostics,
  loadSyncDebugInfo,
  loadTrash,
  localWorkspaceNeedsAccountUnlock,
  getLoginHint,
  getStoredSession,
  resetPullCursorRecovery as resetLocalPullCursorRecovery,
  setTheme,
  watchSystemTheme,
  type RepairDiagnostics,
  type ResolvedTheme
} from '$lib/client/store';
import { loadConfig } from '$lib/client/api-client';
import type { SyncProgress } from '$lib/client/sync';
import {
  DEFAULT_MANUSCRIPT_OPTIONS,
  type ManuscriptOptions
} from '$lib/client/manuscript';
import {
  countNotebookWords,
  countNotesByNotebook,
  countWords,
  filterNotesBySearch,
  filterNotesForView,
  groupNotes,
  sortNotes,
  syncIndicatorState,
  type NoteGroupBy,
  type NoteSort
} from '$lib/client/view-model';
import {
  editorMetadataRowsForNote,
  formatSyncDebugLog,
  formatRepairDiagnosticsLog,
  formatSyncPassDetail,
  formatSyncPassTime,
  metadataRowsForNote
} from './copy';
import type {
  AppNotification,
  ConfirmDialogModel,
  ConfirmRequest,
  NotificationAction,
  ArchiveOperation,
  AuthMode,
  ConflictChoice,
  ConflictDialogModel,
  ContextMenuModel,
  EditorPaneModel,
  ImportBanner,
  ManuscriptExportDialogModel,
  MetadataRow,
  NavigationDockModel,
  NoteHistoryDialogModel,
  NotesFilterId,
  NotificationStackModel,
  SignupRecoveryModalModel,
  SettingsModalModel,
  SettingsSection,
  Theme
} from './models';
import {
  EDITOR_FONT_OPTIONS,
  getEditorFontCss,
  getStoredCompactView,
  getStoredEditorFont,
  getStoredEditorLineHeight,
  getStoredEditorTextSize,
  getStoredEditorZoom,
  getStoredGroup,
  getStoredManuscriptOptions,
  setStoredManuscriptOptions,
  applyAppFont,
  getStoredSort,
  MAX_EDITOR_LINE_HEIGHT,
  MAX_EDITOR_TEXT_SIZE,
  MAX_EDITOR_ZOOM,
  MIN_EDITOR_LINE_HEIGHT,
  MIN_EDITOR_TEXT_SIZE,
  MIN_EDITOR_ZOOM,
  type EditorFont,
  zoomPercent as formatZoomPercent
} from './page-preferences';
import type { ContextMenuState, EditorSnapshot } from './ui-types';
import { adjacentNote } from '../note-navigation';
import * as accountActions from './actions/account';
import * as archiveActions from './actions/archive';
import type { ShareNotePayload } from './actions/archive';
import * as editorActions from './actions/editor';
import * as libraryActions from './actions/library';
import * as manuscriptActions from './actions/manuscript';
import type { ExportSyncResult, ManuscriptStage } from './actions/manuscript';
import * as syncActions from './actions/sync';
import * as uiActions from './actions/ui';

export type {
  AppNotification,
  ArchiveOperation,
  AuthMode,
  ConfirmDialogModel,
  ConflictChoice,
  ConflictDialogModel,
  ContextMenuModel,
  EditorPaneModel,
  ImportBanner,
  ManuscriptExportDialogModel,
  MetadataRow,
  NavigationDockModel,
  NoteHistoryDialogModel,
  NoteListPanelModel,
  NotebookSidebarModel,
  NotesFilterId,
  NotificationStackModel,
  SignupRecoveryModalModel,
  SettingsModalModel,
  SettingsSection,
  Theme
} from './models';

// Sync a couple of seconds after local edits stop, and at least every
// AUTO_SYNC_MAX_WAIT_MS while editing continues. Every push uploads whole
// encrypted notes, so syncing on each pause would resend long manuscripts.
const AUTO_SYNC_DELAY_MS = 2_000;
// Exports sync first; past this, they use this device's copy.
const EXPORT_SYNC_TIMEOUT_MS = 20_000;
const AUTO_SYNC_MAX_WAIT_MS = 20_000;
const SYNC_RETRY_DELAY_MS = 12_000;
const ONLINE_SESSION_SYNC_MS = 60_000;

export class NotesPageController
  implements
    NavigationDockModel,
    EditorPaneModel,
    NoteHistoryDialogModel,
    SettingsModalModel,
    SignupRecoveryModalModel,
    ContextMenuModel,
    ManuscriptExportDialogModel,
    ConflictDialogModel,
    ConfirmDialogModel,
    NotificationStackModel
{
  notes = $state<LocalNote[]>([]);
  notebooks = $state<LocalNotebook[]>([]);
  activeNotebookIds = $derived(
    new Set(
      this.notebooks
        .filter((notebook) => !notebook.deletedAt)
        .map((notebook) => notebook.id)
    )
  );
  trash = $state<LocalNote[]>([]);
  devices = $state<Device[]>([]);
  conflicts = $state<LocalConflict[]>([]);
  pendingSyncCount = $state(0);
  selectedNote = $state<LocalNote | null>(null);
  selectedNoteIds = $state<Set<string>>(new Set());
  titleValue = $state('');
  bodyValue = $state('');
  filterId = $state<NotesFilterId>('all');
  linkingNoteId = $state<string | null>(null);
  selectedNotebookMenuOpen = $state(false);
  syncMessage = $state('Sign in to sync');
  syncActivityLabel = $state('');
  syncActivityDetail = $state('');
  remoteSyncEnabled = $state(false);
  remoteSyncState = $state<RemoteSyncState | 'unknown'>('unknown');
  remoteSyncError = $state('');
  isSyncing = $state(false);
  isLoggingIn = $state(false);
  isAccountBusy = $state(false);
  // Set while signing out: the editor is read-only so no edit can arrive
  // after the last save was taken and before the key is cleared.
  isLocking = $state(false);
  hasToken = $state(false);
  accountUsername = $state('');
  accountEmail = $state('');
  accountDisplayName = $state('');
  accountProfileImage = $state('');
  accountTwoFactorEnabled = $state(false);
  accountTrustedDevices = $state<TrustedAuthDevice[]>([]);
  accountMessage = $state('');
  accountError = $state('');
  accountRecoveryCodeValue = $state('');
  signupRecoveryOpen = $state(false);
  signupRecoveryCodeValue = $state('');
  signupRecoveryKitText = $state('');
  signupRecoveryCodeVisible = $state(true);
  signupRecoverySaved = $state(false);
  signupRecoveryMessage = $state('');
  accountProfileEditing = $state(false);
  accountPasswordEditing = $state(false);
  accountRecoveryEditing = $state(false);
  recoveryPasswordValue = $state('');
  accountTotpEditing = $state(false);
  accountTotpSecret = $state('');
  accountTotpUrl = $state('');
  accountTotpCodeValue = $state('');
  accountTotpPasswordValue = $state('');
  accountDeleteEditing = $state(false);
  currentDeviceName = $state('');
  deviceNameEditing = $state(false);
  deviceNameValue = $state('');
  deviceNameError = $state('');
  encryptionKeyStorageMode =
    $state<EncryptionKeyMaterialStorageMode>('persistent');
  currentPasswordValue = $state('');
  newPasswordValue = $state('');
  confirmPasswordValue = $state('');
  deletePasswordValue = $state('');
  isBrowserOnline = $state(true);
  theme = $state<Theme>('light');
  resolvedTheme = $state<ResolvedTheme>('light');
  newNotebookOpen = $state(false);
  notebookNameValue = $state('');
  notebookError = $state('');
  loginOpen = $state(false);
  authMode = $state<AuthMode>('signin');
  deviceOtpLoginAvailable = $state(false);
  loginUsernameValue = $state('');
  loginPasswordValue = $state('');
  loginTotpCodeValue = $state('');
  signupEmailValue = $state('');
  signupInvitationValue = $state('');
  signupConfirmPasswordValue = $state('');
  signupEnabled = $state(false);
  signupEmailRequired = $state(true);
  loginError = $state('');
  renamingNotebookId = $state<string | null>(null);
  renameNotebookValue = $state('');
  renameNotebookError = $state('');
  deletingNotebookId = $state<string | null>(null);
  noteSort = $state<NoteSort>('date-desc');
  noteGroup = $state<NoteGroupBy>('smart');
  searchValue = $state('');
  compactView = $state(false);
  editorZoom = $state(1);
  editorFont = $state<EditorFont>('dm-sans');
  editorTextSize = $state(16);
  editorLineHeight = $state(1.75);
  currentTime = $state(new Date());
  menusOpen = $state(false);
  sessionGeneration = 0;
  accountMenuOpen = $state(false);
  isImporting = $state(false);
  archiveOperation = $state<ArchiveOperation | null>(null);
  importBanner = $state<ImportBanner | null>(null);
  notifications = $state<AppNotification[]>([]);
  historyOpen = $state(false);
  historyLoading = $state(false);
  historySnapshots = $state<LocalNoteSnapshot[]>([]);
  selectedHistorySnapshotId = $state<string | null>(null);
  manuscriptNotebookId = $state<string | null>(null);
  manuscriptOptions = $state<ManuscriptOptions>({
    ...DEFAULT_MANUSCRIPT_OPTIONS,
    header: ''
  });
  manuscriptBusy = $state(false);
  manuscriptStage = $state<ManuscriptStage>('idle');
  /** Changes whenever the export dialog opens or closes. */
  manuscriptSession = 0;
  settingsSection = $state<SettingsSection>('account');
  settingsOpen = $state(false);
  contextMenu = $state<ContextMenuState>(null);
  confirmRequest = $state<ConfirmRequest | null>(null);
  private confirmResolve: ((confirmed: boolean) => void) | null = null;
  undoStack = $state<EditorSnapshot[]>([]);
  redoStack = $state<EditorSnapshot[]>([]);
  lastSyncPass = $state({
    completedAt: null as string | null,
    pushed: 0,
    pulled: 0,
    conflicts: 0
  });
  syncDebugInfo = $state({
    lastErrorAt: null as string | null,
    lastErrorMessage: '',
    lastErrorStack: ''
  });
  repairDiagnostics = $state<RepairDiagnostics | null>(null);
  appDebugLogEntries = $state<DebugLogEntry[]>([]);

  titleInput: HTMLInputElement | null = null;
  bodyTextarea: HTMLTextAreaElement | null = null;
  searchInput: HTMLInputElement | null = null;
  importMarkdownInput: HTMLInputElement | null = null;
  settingsModal: HTMLElement | null = null;
  loginModal: HTMLElement | null = null;
  historyModal: HTMLElement | null = null;
  manuscriptModal: HTMLElement | null = null;
  readonly minEditorZoom = MIN_EDITOR_ZOOM;
  readonly maxEditorZoom = MAX_EDITOR_ZOOM;
  readonly minEditorTextSize = MIN_EDITOR_TEXT_SIZE;
  readonly maxEditorTextSize = MAX_EDITOR_TEXT_SIZE;
  readonly minEditorLineHeight = MIN_EDITOR_LINE_HEIGHT;
  readonly maxEditorLineHeight = MAX_EDITOR_LINE_HEIGHT;
  readonly editorFontOptions = EDITOR_FONT_OPTIONS;

  saveTimer: ReturnType<typeof setTimeout> | null = null;
  pendingSaveNoteId: string | null = null;
  autoSyncTimer: ReturnType<typeof setTimeout> | null = null;
  autoSyncWaitStartedAt: number | null = null;
  autoSyncUrgent = false;
  unsyncableCount = $state(0);
  lastSyncRejection = '';
  syncRejectionCount = 0;
  syncBackoffUntil = 0;
  private pullOnlySyncInFlight = false;
  retrySyncTimer: ReturnType<typeof setTimeout> | null = null;
  private onlineSessionTimer: ReturnType<typeof setInterval> | null = null;
  menuCloseTimer: ReturnType<typeof setTimeout> | null = null;
  accountMenuCloseTimer: ReturnType<typeof setTimeout> | null = null;
  remoteStatusTimer: ReturnType<typeof setTimeout> | null = null;
  private notificationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private notificationActions = new Map<string, NotificationAction>();
  editorSessionId = 0;
  private adjacentNoteNavigationPending = false;
  private gestureNoteOrderIds: string[] = [];
  private gestureNoteOrderContext = '';
  syncQueued = false;
  lastHistorySnapshot: EditorSnapshot = { title: '', body: '' };

  filteredNotes = $derived(
    filterNotesForView(
      this.notes,
      this.trash,
      this.filterId,
      this.activeNotebookIds
    )
  );
  searchedNotes = $derived(
    filterNotesBySearch(this.filteredNotes, this.searchValue)
  );
  visibleNotes = $derived(sortNotes(this.searchedNotes, this.noteSort));
  visibleNoteGroups = $derived(
    groupNotes(
      this.visibleNotes,
      this.noteSort,
      this.noteGroup,
      this.currentTime
    )
  );
  selectedNoteCount = $derived(this.selectedNoteIds.size);
  selectedVisibleNoteCount = $derived(
    this.visibleNotes.filter((note) => this.selectedNoteIds.has(note.id)).length
  );
  allVisibleNotesSelected = $derived(
    this.visibleNotes.length > 0 &&
      this.selectedVisibleNoteCount === this.visibleNotes.length
  );
  someVisibleNotesSelected = $derived(this.selectedVisibleNoteCount > 0);
  selectedNotes = $derived(
    [...this.notes, ...this.trash].filter((note) =>
      this.selectedNoteIds.has(note.id)
    )
  );
  selectedActiveNoteCount = $derived(
    this.selectedNotes.filter((note) => !note.trashedAt).length
  );
  selectedTrashedNoteCount = $derived(
    this.selectedNotes.filter((note) => note.trashedAt).length
  );
  favoriteCount = $derived(this.notes.filter((note) => note.isFavorite).length);
  wordCount = $derived(countWords(`${this.titleValue} ${this.bodyValue}`));
  activeConflict = $derived(this.conflicts[0] ?? null);
  notebookCounts = $derived(
    countNotesByNotebook(this.notes, this.activeNotebookIds)
  );
  unfiledCount = $derived(this.notebookCounts.get('') ?? 0);
  syncIndicator = $derived(
    syncIndicatorState({
      isSyncing: this.isSyncing,
      conflictCount: this.conflicts.length,
      isBrowserOnline: this.isBrowserOnline,
      hasSession: this.hasToken,
      pendingSyncCount: this.pendingSyncCount,
      syncMessage: this.syncMessage,
      syncActivityLabel: this.syncActivityLabel,
      syncActivityDetail: this.syncActivityDetail,
      remoteSyncEnabled: this.remoteSyncEnabled,
      remoteSyncState: this.remoteSyncState,
      remoteSyncError: this.remoteSyncError
    })
  );
  lastSyncPassTitle = $derived(
    this.lastSyncPass.completedAt
      ? formatSyncPassTime(this.lastSyncPass.completedAt)
      : 'No completed pass yet'
  );
  lastSyncPassDetail = $derived(formatSyncPassDetail(this.lastSyncPass));
  syncDebugTitle = $derived(
    this.syncDebugInfo.lastErrorAt
      ? formatSyncPassTime(this.syncDebugInfo.lastErrorAt)
      : 'No sync errors yet'
  );
  syncDebugDetail = $derived(
    this.syncDebugInfo.lastErrorMessage ||
      'The most recent sync error will appear here.'
  );
  syncDebugLog = $derived(formatSyncDebugLog(this.syncDebugInfo));
  repairDiagnosticsTitle = $derived(
    this.repairDiagnostics
      ? this.repairDiagnostics.issueCount === 0
        ? 'No repair issues found'
        : `${this.repairDiagnostics.issueCount} repair ${
            this.repairDiagnostics.issueCount === 1 ? 'issue' : 'issues'
          } found`
      : 'Not checked yet'
  );
  repairDiagnosticsDetail = $derived(
    this.repairDiagnostics
      ? `Last checked ${formatSyncPassTime(this.repairDiagnostics.checkedAt)}`
      : 'Local sync, encryption, and recovery checks will appear here.'
  );
  repairDiagnosticsLog = $derived(
    formatRepairDiagnosticsLog(this.repairDiagnostics)
  );
  canResetPullCursor = $derived(
    Boolean(this.repairDiagnostics?.canResetPullCursor)
  );
  appDebugTitle = $derived(
    this.appDebugLogEntries.at(-1)?.at
      ? formatSyncPassTime(this.appDebugLogEntries.at(-1)?.at ?? '')
      : 'No diagnostic logs recorded'
  );
  appDebugDetail = $derived(
    this.appDebugLogEntries.at(-1)
      ? `${this.appDebugLogEntries.length} entries saved locally`
      : 'App, database, sync, and worker logs will appear here.'
  );
  appDebugLog = $derived(formatDebugLogEntries(this.appDebugLogEntries));
  contextNote = $derived(this.getContextNote(this.contextMenu));
  contextNotebook = $derived(this.getContextNotebook(this.contextMenu));
  manuscriptNotebook = $derived(
    this.notebooks.find(
      (notebook) =>
        notebook.id === this.manuscriptNotebookId && !notebook.deletedAt
    ) ?? null
  );
  manuscriptNoteCount = $derived(
    this.manuscriptNotebookId
      ? (this.notebookCounts.get(this.manuscriptNotebookId) ?? 0)
      : 0
  );
  /** Unresolved conflicts on this notebook or its notes. */
  manuscriptConflictCount = $derived.by(() => {
    const notebookId = this.manuscriptNotebookId;
    if (!notebookId) return 0;
    const noteIds = new Set(
      this.notes
        .filter((note) => noteNotebookIds(note).includes(notebookId))
        .map((note) => note.id)
    );
    return this.conflicts.filter(
      (conflict) =>
        conflict.status === 'pending' &&
        (conflict.entityType === 'note'
          ? noteIds.has(conflict.entityId)
          : conflict.entityId === notebookId)
    ).length;
  });
  manuscriptWordCount = $derived(
    this.manuscriptNotebookId
      ? countNotebookWords(this.notes, this.manuscriptNotebookId)
      : 0
  );
  selectedDeviceName = $derived(
    this.selectedNote ? this.deviceName(this.selectedNote.deviceId) : ''
  );
  editorMetadataRows = $derived(
    this.selectedNote
      ? editorMetadataRowsForNote(
          this.selectedNote,
          this.deviceName(this.selectedNote.deviceId),
          this.hasToken
        )
      : [{ label: 'Status', value: 'Unsaved draft' }]
  );
  isArchiveBusy = $derived(Boolean(this.archiveOperation) || this.isImporting);
  canUndoEditor = $derived(
    this.undoStack.length > 0 &&
      !this.selectedNote?.trashedAt &&
      !this.isLocking
  );
  canRedoEditor = $derived(
    this.redoStack.length > 0 &&
      !this.selectedNote?.trashedAt &&
      !this.isLocking
  );
  editorFontCss = $derived(getEditorFontCss(this.editorFont));
  selectedHistorySnapshot = $derived(
    this.selectedHistorySnapshotId
      ? (this.historySnapshots.find(
          (snapshot) => snapshot.snapshotId === this.selectedHistorySnapshotId
        ) ?? null)
      : null
  );

  constructor() {
    $effect(() => {
      if (this.settingsOpen) void this.focusSettingsModal();
    });

    $effect(() => {
      if (this.loginOpen) void this.focusLoginModal();
    });

    $effect(() => {
      if (this.historyOpen) void this.focusHistoryModal();
    });

    $effect(() => {
      if (
        this.hasToken &&
        this.isBrowserOnline &&
        this.pendingSyncCount > this.unsyncableCount
      ) {
        // Untracked: scheduling reads sync state such as isSyncing, which must
        // not re-run this effect and queue a sync after every sync.
        untrack(() => this.scheduleSync(AUTO_SYNC_DELAY_MS));
      }
    });

    onMount(() => {
      const stopDebugLogging = installFrontendDebugLogging();
      const handleDebugLogUpdated = () => {
        this.appDebugLogEntries = loadDebugLogEntries();
      };
      window.addEventListener(
        debugLogUpdatedEventName(),
        handleDebugLogUpdated
      );
      this.appDebugLogEntries = loadDebugLogEntries();
      this.isBrowserOnline = navigator.onLine;
      const clock = setInterval(() => {
        this.currentTime = new Date();
      }, 1000);
      this.onlineSessionTimer = setInterval(() => {
        if (document.visibilityState !== 'hidden') {
          this.scheduleAutomaticSync();
        }
      }, ONLINE_SESSION_SYNC_MS);

      document.addEventListener(
        'visibilitychange',
        this.handleVisibilityChange
      );
      window.addEventListener('pagehide', this.handlePageHide);
      window.addEventListener('beforeunload', this.handleBeforeUnload);
      window.addEventListener('blur', this.handleWindowBlur);
      const stopWatchingSystemTheme = watchSystemTheme((theme) => {
        this.resolvedTheme = theme;
      });

      void this.initialize();

      return () => {
        clearInterval(clock);
        void this.flushPendingSaveInBackground();
        if (this.menuCloseTimer) clearTimeout(this.menuCloseTimer);
        if (this.accountMenuCloseTimer)
          clearTimeout(this.accountMenuCloseTimer);
        if (this.autoSyncTimer) clearTimeout(this.autoSyncTimer);
        if (this.retrySyncTimer) clearTimeout(this.retrySyncTimer);
        if (this.onlineSessionTimer) clearInterval(this.onlineSessionTimer);
        if (this.remoteStatusTimer) clearTimeout(this.remoteStatusTimer);
        for (const timer of this.notificationTimers.values()) {
          clearTimeout(timer);
        }
        this.notificationTimers.clear();
        document.removeEventListener(
          'visibilitychange',
          this.handleVisibilityChange
        );
        window.removeEventListener('pagehide', this.handlePageHide);
        window.removeEventListener('beforeunload', this.handleBeforeUnload);
        window.removeEventListener('blur', this.handleWindowBlur);
        window.removeEventListener(
          debugLogUpdatedEventName(),
          handleDebugLogUpdated
        );
        stopWatchingSystemTheme();
        stopDebugLogging();
      };
    });
  }

  handleOnline = () => {
    this.isBrowserOnline = true;
    this.syncMessage = this.hasToken ? 'All changes saved' : 'Sign in to sync';
    void this.resumeOnlineSession();
  };

  handleOffline = () => {
    this.isBrowserOnline = false;
    if (this.autoSyncTimer) {
      clearTimeout(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
    this.syncMessage = 'Offline';
  };

  handleVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      if (!navigator.onLine) {
        this.isBrowserOnline = false;
      }
      this.scheduleAutomaticSync();
      return;
    }

    void this.flushPendingSaveInBackground().then(() =>
      this.scheduleAutomaticSync()
    );
  };

  handlePageHide = () => {
    void this.flushPendingSaveInBackground();
  };

  // Asks before leaving only in the few milliseconds after an edit while its
  // encrypted recovery copy is still being written; otherwise leaves silently.
  handleBeforeUnload = (event: BeforeUnloadEvent) => {
    if (!editorActions.hasUndurableEdits()) return;
    void this.flushPendingSaveInBackground();
    event.preventDefault();
    event.returnValue = '';
  };

  handleWindowBlur = () => {
    // Save now; the save schedules the usual debounced sync, so leaving the
    // window does not add a sync of its own.
    void this.flushPendingSaveInBackground();
  };

  /**
   * Syncs now for interval and visibility triggers. While a recent
   * rejected push has automatic syncs backing off, these triggers only pull,
   * so remote changes still arrive without resending the rejected data.
   * Edits and manual syncs still push as usual.
   */
  private scheduleAutomaticSync = () => {
    if (Date.now() < this.syncBackoffUntil) {
      // A scheduled full sync (an edit's debounce or a rate-limit retry) pulls
      // too, so only start a pull-only sync when none is waiting.
      if (
        this.hasToken &&
        this.isBrowserOnline &&
        !this.isSyncing &&
        !this.pullOnlySyncInFlight &&
        !this.autoSyncTimer &&
        !this.retrySyncTimer
      ) {
        this.pullOnlySyncInFlight = true;
        void this.syncNow({ pullOnly: true }).finally(() => {
          this.pullOnlySyncInFlight = false;
        });
      }
      return;
    }
    this.scheduleSync(0);
  };

  handleTitleKeydown = (event: KeyboardEvent) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    void this.focusEditor('body');
  };

  handleGlobalKeydown = (event: KeyboardEvent) => {
    const key = event.key.toLowerCase();

    if (
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      key === 'k' &&
      !this.settingsOpen &&
      !this.loginOpen
    ) {
      event.preventDefault();
      void this.focusNoteSearch();
      return;
    }

    if (
      (event.metaKey || event.ctrlKey) &&
      this.isEditorEventTarget(event.target)
    ) {
      if (key === 'z') {
        event.preventDefault();
        if (event.shiftKey) {
          this.redoEditorHistory();
        } else {
          this.undoEditorHistory();
        }
        return;
      }

      if (key === 'y') {
        event.preventDefault();
        this.redoEditorHistory();
        return;
      }
    }

    if (event.key !== 'Escape') return;
    // A notebook picker inside the list is the top layer: close only it and
    // return focus to the button that opened it.
    if (this.selectedNotebookMenuOpen || this.linkingNoteId) {
      const trigger = this.selectedNotebookMenuOpen
        ? document.querySelector<HTMLElement>(
            'button[aria-label="Move selected to notebook"]'
          )
        : document.querySelector<HTMLElement>(
            `.note-row[data-note-id="${CSS.escape(this.linkingNoteId ?? '')}"] button[aria-label="Notebooks"]`
          );
      this.closeNotebookMenus();
      trigger?.focus();
      return;
    }
    // Escape closes the topmost layer; the navigation dock only when nothing
    // sits above it.
    const layerOpen = Boolean(
      this.contextMenu ||
      this.accountMenuOpen ||
      this.historyOpen ||
      this.manuscriptNotebookId ||
      this.settingsOpen ||
      this.loginOpen
    );
    if (!layerOpen && this.menusOpen) {
      const focused =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      this.closeMenus();
      // Keep keyboard focus on the menu button instead of dropping it to the
      // page.
      const trigger = document.querySelector<HTMLElement>('.menu-trigger');
      if (trigger && focused?.closest('.menu-dock') && focused !== trigger) {
        trigger.focus();
      }
    }
    this.closeContextMenu();
    this.closeAccountMenu();
    this.closeNoteHistory();
    this.closeManuscriptExport();
    this.closeSettings();
    this.closeNotebookMenus();
  };

  handleWindowClick = (event: MouseEvent) => {
    const insideContextMenu = this.eventPathMatches(event, '.context-menu');
    if (!insideContextMenu) {
      this.closeContextMenu();
    }
    if (
      !this.eventPathMatches(
        event,
        '.menu-dock, .batch-actions, .batch-popover, .link-popover, .row-actions, .context-menu'
      )
    ) {
      this.closeNotebookMenus();
    }
    if (!this.eventPathMatches(event, '.profile-menu')) {
      this.closeAccountMenu();
    }
    if (!this.settingsOpen) return;
    if (
      this.eventPathMatches(
        event,
        '.settings-modal, .login-layer, .login-modal, .profile-menu'
      )
    )
      return;
    this.closeSettings();
  };

  private eventPathMatches(event: Event, selector: string): boolean {
    return event
      .composedPath()
      .some((node) => node instanceof Element && node.matches(selector));
  }

  selectNote = async (note: LocalNote) => {
    this.gestureNoteOrderIds = [];
    await editorActions.selectNote(this, note);
  };

  navigateAdjacentNote = async (direction: -1 | 1) => {
    if (this.adjacentNoteNavigationPending) return;
    const selectedNoteId = this.selectedNote?.id ?? null;
    const context = `${this.filterId}\0${this.searchValue}\0${this.noteSort}\0${this.noteGroup}`;
    if (
      context !== this.gestureNoteOrderContext ||
      !selectedNoteId ||
      !this.gestureNoteOrderIds.includes(selectedNoteId)
    ) {
      // The order on screen: grouping can rearrange the sorted notes.
      this.gestureNoteOrderIds = this.visibleNoteGroups.flatMap((group) =>
        group.notes.map((note) => note.id)
      );
      this.gestureNoteOrderContext = context;
    }

    const visibleNotesById = new Map(
      this.visibleNotes.map((note) => [note.id, note])
    );
    const gestureOrderedNotes = this.gestureNoteOrderIds.flatMap((id) => {
      const note = visibleNotesById.get(id);
      return note ? [note] : [];
    });
    const note = adjacentNote(gestureOrderedNotes, selectedNoteId, direction);
    if (!note) return;

    this.adjacentNoteNavigationPending = true;
    try {
      await editorActions.selectNote(this, note);
    } finally {
      this.adjacentNoteNavigationPending = false;
    }
  };

  newNote = async () => {
    await editorActions.newNote(this);
  };

  handleEditorInput = (event: Event, field: 'title' | 'body') => {
    editorActions.handleEditorInput(this, event, field);
  };

  undoEditorHistory = () => {
    editorActions.undoEditorHistory(this);
  };

  redoEditorHistory = () => {
    editorActions.redoEditorHistory(this);
  };

  openNoteHistory = async () => {
    if (!this.selectedNote) return;
    await libraryActions.openNoteHistory(this, this.selectedNote);
  };

  closeNoteHistory = () => {
    libraryActions.closeNoteHistory(this);
  };

  selectHistorySnapshot = (snapshotId: string) => {
    libraryActions.selectHistorySnapshot(this, snapshotId);
  };

  restoreSelectedHistorySnapshot = async () => {
    if (!this.selectedNote) return;
    await libraryActions.restoreSelectedHistorySnapshot(
      this,
      this.selectedNote
    );
  };

  openMenus = () => {
    uiActions.openMenus(this);
  };

  toggleMenus = () => {
    uiActions.toggleMenus(this);
  };

  openAccountMenu = () => {
    uiActions.openAccountMenu(this);
  };

  closeAccountMenu = () => {
    uiActions.closeAccountMenu(this);
  };

  scheduleAccountMenuClose = () => {
    uiActions.scheduleAccountMenuClose(this);
  };

  scheduleMenusClose = (event: PointerEvent) => {
    uiActions.scheduleMenusClose(this, event);
  };

  closeMenusOnBlur = (event: FocusEvent) => {
    uiActions.closeMenusOnBlur(this, event);
  };

  closeAccountMenuOnBlur = (event: FocusEvent) => {
    uiActions.closeAccountMenuOnBlur(this, event);
  };

  openSettingsModal = (section: SettingsSection = 'account') => {
    uiActions.openSettingsModal(this, section);
  };

  openLoginSettings = () => {
    this.settingsOpen = false;
    accountActions.openLoginSettings(this);
    this.closeContextMenu();
  };

  closeSettings = () => {
    // Never keep a typed password around once its form is out of sight.
    accountActions.cancelRecoveryKitDownload(this);
    uiActions.closeSettings(this);
  };

  setSettingsSection = (section: SettingsSection) => {
    if (section !== this.settingsSection) {
      accountActions.cancelRecoveryKitDownload(this);
    }
    uiActions.setSettingsSection(this, section);
  };

  clearAppDebugLog = () => {
    clearDebugLog();
    this.appDebugLogEntries = [];
  };

  refreshRepairDiagnostics = async () => {
    try {
      this.repairDiagnostics = await loadRepairDiagnostics();
    } catch (error) {
      recordDebugLog({
        level: 'error',
        source: 'Database',
        message: 'Could not load repair diagnostics',
        detail: error
      });
      this.notify(
        'error',
        'Diagnostics failed',
        error instanceof Error
          ? error.message
          : 'Could not load repair diagnostics'
      );
    }
  };

  resetPullCursorRecovery = async () => {
    try {
      await resetLocalPullCursorRecovery();
      this.syncMessage = 'Pull cursor reset';
      await this.refreshRepairDiagnostics();
      this.notify(
        'success',
        'Pull cursor reset',
        'The next sync will verify remote changes from revision 0.'
      );
    } catch (error) {
      recordDebugLog({
        level: 'error',
        source: 'Sync',
        message: 'Could not reset pull cursor',
        detail: error
      });
      this.notify(
        'error',
        'Repair failed',
        error instanceof Error ? error.message : 'Could not reset pull cursor'
      );
    }
  };

  setNoteSort = (sort: NoteSort) => {
    uiActions.setNoteSort(this, sort);
  };

  setNoteGroup = (group: NoteGroupBy) => {
    uiActions.setNoteGroup(this, group);
  };

  toggleNoteSelection = (note: LocalNote, selected: boolean) => {
    libraryActions.toggleNoteSelection(this, note, selected);
  };

  toggleAllVisibleNotes = (selected: boolean) => {
    libraryActions.toggleAllVisibleNotes(this, selected);
  };

  clearSelectedNotes = () => {
    libraryActions.clearSelectedNotes(this);
  };

  toggleSelectedNotebookMenu = () => {
    libraryActions.toggleSelectedNotebookMenu(this);
  };

  toggleNotebookMenuForNote = (note: LocalNote) => {
    libraryActions.toggleNotebookMenuForNote(this, note);
  };

  assignNotebookForSelected = async (notebookId: string | null) => {
    await libraryActions.assignNotebookForSelected(this, notebookId);
  };

  selectedNotesHaveNotebook = (notebookId: string | null): boolean => {
    return libraryActions.selectedNotesHaveNotebook(this, notebookId);
  };

  trashSelectedNotes = async () => {
    await libraryActions.trashSelectedNotes(this);
  };

  restoreSelectedNotes = async () => {
    await libraryActions.restoreSelectedNotes(this);
  };

  // Resolves with the user's answer from ConfirmDialog. A newer request
  // cancels an unanswered one.
  confirmAction = (request: ConfirmRequest): Promise<boolean> => {
    this.confirmResolve?.(false);
    this.confirmRequest = request;
    return new Promise((resolve) => {
      this.confirmResolve = resolve;
    });
  };

  answerConfirm = (confirmed: boolean) => {
    const resolve = this.confirmResolve;
    this.confirmResolve = null;
    this.confirmRequest = null;
    resolve?.(confirmed);
  };

  deleteSelectedNotesPermanently = async () => {
    const count = this.selectedTrashedNoteCount;
    if (!count) return;
    // What the user is shown and confirms: these trash revisions only.
    const shown = new Map(
      this.selectedNotes.flatMap((note) =>
        note.trashedAt ? [[note.id, note.trashedAt] as const] : []
      )
    );
    const confirmed = await this.confirmAction({
      title:
        count === 1
          ? 'Delete note permanently?'
          : `Delete ${count} notes permanently?`,
      message: 'This cannot be undone.',
      confirmLabel: 'Delete permanently'
    });
    if (!confirmed) return;
    await libraryActions.deleteSelectedNotesPermanently(this, shown);
  };

  toggleCompactView = () => {
    uiActions.toggleCompactView(this);
  };

  zoomEditor = (direction: -1 | 1) => {
    uiActions.zoomEditor(this, direction);
  };

  zoomPercent = (): string => formatZoomPercent(this.editorZoom);

  setEditorFont = (font: EditorFont) => {
    uiActions.setEditorFont(this, font);
  };

  setEditorTextSize = (size: number) => {
    uiActions.setEditorTextSize(this, size);
  };

  setEditorLineHeight = (lineHeight: number) => {
    uiActions.setEditorLineHeight(this, lineHeight);
  };

  openNotebookContext = (event: MouseEvent, notebook: LocalNotebook) => {
    event.preventDefault();
    event.stopPropagation();
    this.contextMenu = this.positionContextMenu({
      type: 'notebook',
      notebookId: notebook.id,
      x: event.clientX,
      y: event.clientY
    });
  };

  openNoteContext = (event: MouseEvent, note: LocalNote) => {
    event.preventDefault();
    event.stopPropagation();
    this.contextMenu = this.positionContextMenu({
      type: 'note',
      noteId: note.id,
      x: event.clientX,
      y: event.clientY
    });
  };

  openEditorContext = (event: MouseEvent) => {
    if (!this.selectedNote) return;
    // The title and body keep the browser's own menu (cut, copy, paste,
    // spelling); the note menu opens from the rest of the editor and from the
    // toolbar's Note actions button.
    const target = event.target;
    if (
      event.shiftKey ||
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.contextMenu = this.positionContextMenu({
      type: 'editor',
      noteId: this.selectedNote.id,
      x: event.clientX,
      y: event.clientY
    });
  };

  contextRenameNotebook = (notebook: LocalNotebook) => {
    this.startRenameNotebook(notebook);
    this.closeContextMenu();
  };

  contextDeleteNotebook = (notebook: LocalNotebook) => {
    this.askDeleteNotebook(notebook);
    this.closeContextMenu();
  };

  contextExportManuscript = (notebook: LocalNotebook) => {
    this.closeContextMenu();
    this.manuscriptOptions = {
      ...getStoredManuscriptOptions(),
      header: notebook.name
    };
    this.manuscriptSession += 1;
    this.manuscriptNotebookId = notebook.id;
  };

  contextNotebookMetadataRows = (notebook: LocalNotebook): MetadataRow[] => {
    const notes = this.notebookCounts.get(notebook.id) ?? 0;
    const words = countNotebookWords(this.notes, notebook.id);
    return [
      { label: 'Notes', value: `${notes} ${notes === 1 ? 'note' : 'notes'}` },
      {
        label: 'Words',
        value: `${words.toLocaleString()} ${words === 1 ? 'word' : 'words'}`
      }
    ];
  };

  setManuscriptOption = <K extends keyof ManuscriptOptions>(
    key: K,
    value: ManuscriptOptions[K]
  ) => {
    this.manuscriptOptions = { ...this.manuscriptOptions, [key]: value };
    setStoredManuscriptOptions(this.manuscriptOptions);
  };

  syncForExport = async (): Promise<ExportSyncResult> => {
    if (!this.hasToken) return 'local-only';
    if (!this.isBrowserOnline) return 'offline';
    const deadline = Date.now() + EXPORT_SYNC_TIMEOUT_MS;
    const wait = (ms: number) =>
      new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
    // A sync already running may have started before the latest edits.
    while (this.isSyncing && Date.now() < deadline) await wait(100);
    if (this.isSyncing) return 'failed';
    const before = this.lastSyncPass.completedAt;
    await Promise.race([this.syncNow(), wait(deadline - Date.now())]);
    return this.lastSyncPass.completedAt !== before ? 'synced' : 'failed';
  };

  closeManuscriptExport = () => {
    if (this.manuscriptNotebookId === null) return;
    this.manuscriptSession += 1;
    this.manuscriptNotebookId = null;
  };

  exportManuscriptDocx = async () => {
    await manuscriptActions.exportManuscriptDocx(this);
  };

  printManuscript = async () => {
    await manuscriptActions.printManuscript(this);
  };

  contextTrashNote = async (note: LocalNote) => {
    this.closeContextMenu();
    await this.trashNote(note);
  };

  contextShareNote = async (note: LocalNote) => {
    this.closeContextMenu();
    await this.shareNote(note);
  };

  contextRestoreNote = async (note: LocalNote) => {
    this.closeContextMenu();
    await this.restoreNoteFromRow(note);
  };

  contextRestorePreviousNoteVersion = async (note: LocalNote) => {
    this.closeContextMenu();
    await libraryActions.openNoteHistory(this, note);
  };

  contextDeleteNotePermanently = async (note: LocalNote) => {
    this.closeContextMenu();
    await this.deleteNotePermanentlyFromRow(note);
  };

  contextNoteMetadataRows = (note: LocalNote): MetadataRow[] =>
    metadataRowsForNote(
      note,
      countWords(`${note.title} ${note.body}`),
      this.deviceName(note.deviceId),
      this.hasToken
    );

  contextAssignNotebookForNote = async (
    note: LocalNote,
    notebookId: string | null
  ) => {
    await this.assignNotebookForNote(note, notebookId);
    this.closeContextMenu();
  };

  contextCreateNotebookForNote = async (
    note: LocalNote,
    rawName: string
  ): Promise<string | null> => {
    return libraryActions.contextCreateNotebookForNote(this, note, rawName);
  };

  assignNotebookForNote = async (
    note: LocalNote,
    notebookId: string | null
  ) => {
    await libraryActions.assignNotebookForNote(this, note, notebookId);
  };

  toggleNewNotebookMenu = () => {
    libraryActions.toggleNewNotebookMenu(this);
  };

  submitNewNotebookMenu = async () => {
    await libraryActions.submitNewNotebookMenu(this);
  };

  startRenameNotebook = (notebook: LocalNotebook) => {
    libraryActions.startRenameNotebook(this, notebook);
  };

  cancelRenameNotebook = () => {
    libraryActions.cancelRenameNotebook(this);
  };

  submitRenameNotebook = async (notebook: LocalNotebook) => {
    await libraryActions.submitRenameNotebook(this, notebook);
  };

  askDeleteNotebook = (notebook: LocalNotebook) => {
    libraryActions.askDeleteNotebook(this, notebook);
  };

  cancelDeleteNotebook = () => {
    libraryActions.cancelDeleteNotebook(this);
  };

  confirmDeleteNotebook = async (notebook: LocalNotebook) => {
    await libraryActions.confirmDeleteNotebook(this, notebook);
  };

  trashNote = async (note: LocalNote) => {
    await libraryActions.trashNote(this, note);
  };

  toggleNoteFavorite = async (note: LocalNote) => {
    await libraryActions.toggleNoteFavorite(this, note);
  };

  contextToggleFavorite = async (note: LocalNote) => {
    this.closeContextMenu();
    await libraryActions.toggleNoteFavorite(this, note);
  };

  restoreNoteFromRow = async (note: LocalNote) => {
    await libraryActions.restoreNoteFromRow(this, note);
  };

  deleteNotePermanentlyFromRow = async (note: LocalNote) => {
    const confirmed = await this.confirmAction({
      title: 'Delete note permanently?',
      message: `“${noteDisplayTitle(note)}” will be deleted. This cannot be undone.`,
      confirmLabel: 'Delete permanently'
    });
    if (!confirmed) return;
    // Deletes the trash revision that was confirmed; a note restored (or
    // trashed again) while asking is kept.
    await libraryActions.deleteNotePermanentlyFromRow(this, note);
  };

  syncNow = async (options: { pullOnly?: boolean } = {}) => {
    await syncActions.syncNow(this, options);
    if (this.settingsOpen && this.settingsSection === 'sync') {
      await this.refreshRepairDiagnostics();
    }
  };

  exportMarkdown = async (notebookIds?: string[]) => {
    await archiveActions.exportMarkdown(this, notebookIds);
  };

  exportSelectedMarkdown = async () => {
    await archiveActions.exportSelectedMarkdown(this);
  };

  shareNote = async (note: LocalNote) => {
    await archiveActions.shareNote(this, note);
  };

  startMarkdownImport = () => {
    archiveActions.startMarkdownImport(this);
  };

  handleMarkdownImport = async (event: Event) => {
    await archiveActions.handleMarkdownImport(this, event);
  };

  toggleLoginMenu = () => {
    this.newNotebookOpen = false;
    accountActions.openLoginSettings(this);
  };

  closeLoginModal = () => {
    accountActions.closeLoginModal(this);
  };

  setAuthMode = (mode: AuthMode) => {
    accountActions.setAuthMode(this, mode);
  };

  startAccountProfileEdit = () => {
    accountActions.startAccountProfileEdit(this);
  };

  cancelAccountProfileEdit = () => {
    accountActions.cancelAccountProfileEdit(this);
  };

  startDeviceNameEdit = () => {
    accountActions.startDeviceNameEdit(this);
  };

  cancelDeviceNameEdit = () => {
    accountActions.cancelDeviceNameEdit(this);
  };

  saveDeviceName = async () => {
    await accountActions.saveDeviceName(this);
  };

  setEncryptionKeyStorageMode = (mode: EncryptionKeyMaterialStorageMode) => {
    setEncryptionKeyMaterialStorageMode(mode);
    this.encryptionKeyStorageMode = getEncryptionKeyMaterialStorageMode();
    this.deviceOtpLoginAvailable = hasStoredEncryptionKeyMaterial();
    this.accountMessage =
      mode === 'session'
        ? 'Sync key will be forgotten when this browser session ends.'
        : 'Sync key will stay on this browser for offline restarts.';
  };

  startAccountPasswordEdit = () => {
    accountActions.startAccountPasswordEdit(this);
  };

  cancelAccountPasswordEdit = () => {
    accountActions.cancelAccountPasswordEdit(this);
  };

  startAccountTotpEdit = async () => {
    await accountActions.startAccountTotpEdit(this);
  };

  cancelAccountTotpEdit = () => {
    accountActions.cancelAccountTotpEdit(this);
  };

  startAccountDeleteEdit = () => {
    accountActions.startAccountDeleteEdit(this);
  };

  cancelAccountDeleteEdit = () => {
    accountActions.cancelAccountDeleteEdit(this);
  };

  submitLoginMenu = async () => {
    await accountActions.submitLoginMenu(this);
  };

  toggleTheme = () => {
    uiActions.toggleTheme(this);
  };

  setThemeChoice = (theme: Theme) => {
    uiActions.setThemeChoice(this, theme);
  };

  saveAccountProfile = async () => {
    await accountActions.saveAccountProfile(this);
  };

  uploadAccountProfileImage = async (file: File) => {
    await accountActions.uploadAccountProfileImage(this, file);
  };

  removeAccountProfileImage = async () => {
    await accountActions.removeAccountProfileImage(this);
  };

  changeAccountPassword = async () => {
    await accountActions.changeAccountPassword(this);
  };

  downloadRecoveryKit = async () => {
    await accountActions.downloadRecoveryKit(this);
  };

  startRecoveryKitDownload = () => {
    accountActions.startRecoveryKitDownload(this);
  };

  cancelRecoveryKitDownload = () => {
    accountActions.cancelRecoveryKitDownload(this);
  };

  showSignupRecoveryPrompt = (
    recoveryCode: string,
    recoveryKitText: string
  ) => {
    if (!recoveryCode || !recoveryKitText) return;
    this.signupRecoveryCodeValue = recoveryCode;
    this.signupRecoveryKitText = recoveryKitText;
    this.signupRecoveryCodeVisible = true;
    this.signupRecoverySaved = false;
    this.signupRecoveryMessage = '';
    this.signupRecoveryOpen = true;
  };

  copySignupRecoveryCode = async () => {
    if (!this.signupRecoveryCodeValue) return;
    await navigator.clipboard.writeText(this.signupRecoveryCodeValue);
    this.signupRecoveryMessage = 'Recovery key copied';
  };

  downloadSignupRecoveryKit = () => {
    if (!this.signupRecoveryKitText) return;
    this.downloadBlob(
      new Blob([this.signupRecoveryKitText], {
        type: 'application/json'
      }),
      'author-recovery-kit.json'
    );
    this.signupRecoveryMessage = 'Recovery kit saved';
  };

  completeSignupRecoveryPrompt = () => {
    if (!this.signupRecoverySaved) return;
    this.signupRecoveryOpen = false;
    this.signupRecoveryCodeValue = '';
    this.signupRecoveryKitText = '';
    this.signupRecoveryCodeVisible = true;
    this.signupRecoverySaved = false;
    this.signupRecoveryMessage = '';
  };

  saveAccountTotp = async () => {
    await accountActions.saveAccountTotp(this);
  };

  revokeTrustedDevice = async (deviceId: string) => {
    await accountActions.revokeTrustedDevice(this, deviceId);
  };

  logoutAccount = async () => {
    await accountActions.logoutAccount(this);
  };

  deleteAccount = async () => {
    await accountActions.deleteAccount(this);
  };

  resolveActiveConflict = async (choice: ConflictChoice) => {
    await syncActions.resolveActiveConflict(this, choice);
  };

  conflictMessage = (conflict: LocalConflict): string => {
    if (conflict.conflict.reason === 'duplicate_name') {
      return 'A notebook with this name already exists. Keep the existing notebook or keep the local one as a renamed copy.';
    }

    return 'Choose which version to keep. Both versions are preserved until you decide.';
  };

  private initialize = async () => {
    recordDebugLog({
      level: 'info',
      source: 'App',
      message: 'Opening workspace'
    });
    try {
      this.theme = getTheme();
      this.resolvedTheme = setTheme(this.theme);
      this.noteSort = getStoredSort();
      this.noteGroup = getStoredGroup();
      this.compactView = getStoredCompactView();
      this.editorZoom = getStoredEditorZoom();
      this.editorFont = getStoredEditorFont();
      applyAppFont(this.editorFont);
      this.editorTextSize = getStoredEditorTextSize();
      this.editorLineHeight = getStoredEditorLineHeight();
      const storedSession = getStoredSession();
      this.accountUsername = storedSession?.user.username ?? '';
      this.accountEmail = storedSession?.user.email ?? '';
      this.accountDisplayName = storedSession?.user.displayName ?? '';
      this.accountProfileImage = storedSession?.user.profileImage ?? '';
      this.accountTwoFactorEnabled = Boolean(
        storedSession?.user.twoFactorEnabled
      );
      this.loginUsernameValue = getLoginHint();
      this.deviceOtpLoginAvailable = hasStoredEncryptionKeyMaterial();
      this.encryptionKeyStorageMode = getEncryptionKeyMaterialStorageMode();
      await this.refreshPublicConfig();
      if (!storedSession?.token && (await localWorkspaceNeedsAccountUnlock())) {
        recordDebugLog({
          level: 'info',
          source: 'App',
          message: 'Account workspace locked until sign-in'
        });
        this.clearSensitiveWorkspace();
        this.loginOpen = true;
        this.accountMessage = 'Sign in again to unlock notes.';
        this.syncMessage = 'Sign in to unlock and sync';
        return;
      }
      if (storedSession?.token && !hasStoredEncryptionKeyMaterial()) {
        recordDebugLog({
          level: 'warn',
          source: 'App',
          message: 'Stored session has no encryption key material'
        });
        this.clearLocalSession({
          accountMessage: 'Sign in again to unlock notes.',
          openLogin: true,
          syncMessage: 'Sign in to unlock and sync'
        });
        return;
      }
      await ensureLocalNotesEncrypted();
      await this.refresh();
      await editorActions.replayFailedEditorWrites(this);
      if (!(await editorActions.restoreEditorRecovery(this))) {
        this.openDraftNote();
      }

      this.hasToken = Boolean(storedSession?.token);
      if (storedSession?.token) {
        await this.resumeOnlineSession(storedSession.token);
      }
      recordDebugLog({
        level: 'info',
        source: 'App',
        message: 'Workspace opened'
      });
    } catch (error) {
      recordDebugLog({
        level: 'error',
        source: 'App',
        message: 'Startup failed',
        detail: error
      });
      this.notify(
        'error',
        'Startup failed',
        error instanceof Error ? error.message : 'Could not open notes'
      );
    }
  };

  refreshPublicConfig = async () => {
    try {
      const config = await loadConfig();
      this.signupEnabled = config.signup.enabled;
      this.signupEmailRequired = config.signup.emailRequired;
      if (!this.signupEnabled && this.authMode === 'signup') {
        this.authMode = 'signin';
        this.signupEmailValue = '';
        this.signupInvitationValue = '';
        this.signupConfirmPasswordValue = '';
      }
    } catch (error) {
      recordDebugLog({
        level: 'warn',
        source: 'API',
        message: 'Could not load public config',
        detail: error
      });
      this.signupEnabled = false;
      this.signupEmailRequired = true;
      if (this.authMode === 'signup') this.authMode = 'signin';
    }
  };

  refreshAccount = async (token = getStoredSession()?.token ?? null) => {
    await syncActions.refreshAccount(this, token);
  };

  private resumeOnlineSession = async (
    token = getStoredSession()?.token ?? null
  ) => {
    await syncActions.resumeOnlineSession(this, token);
  };

  private refreshSeq = 0;
  private appliedRefreshSeq = 0;

  refresh = async () => {
    const generation = this.sessionGeneration;
    const editorSession = this.editorSessionId;
    const editorChanges = editorActions.editorChangeCount();
    const refreshSeq = ++this.refreshSeq;
    try {
      const [
        notes,
        notebooks,
        trash,
        conflicts,
        devices,
        currentDevice,
        pendingSyncCount,
        lastSyncPass,
        syncDebugInfo
      ] = await Promise.all([
        loadNotes(),
        loadNotebooks(),
        loadTrash(),
        loadPendingConflicts(),
        loadDevices(),
        getOrCreateDevice(),
        loadPendingSyncCount(),
        loadLastSyncPass(),
        loadSyncDebugInfo()
      ]);

      // Signed out (and locked) while reading: these decrypted notes belong
      // to the old session and must not be shown.
      if (this.sessionGeneration !== generation) return;
      // A refresh that started later has already shown newer data.
      if (refreshSeq < this.appliedRefreshSeq) return;
      this.appliedRefreshSeq = refreshSeq;
      this.notes = notes;
      this.notebooks = notebooks;
      this.trash = trash;
      this.conflicts = conflicts;
      this.devices = devices.some((device) => device.id === currentDevice.id)
        ? devices
        : [currentDevice, ...devices];
      this.currentDeviceName = currentDevice.name;
      if (!this.deviceNameEditing) this.deviceNameValue = currentDevice.name;
      this.pendingSyncCount = pendingSyncCount;
      this.lastSyncPass = lastSyncPass;
      this.syncDebugInfo = syncDebugInfo;
      this.refreshSelectedNote(notes, trash);
      if (this.selectedNote && this.editorSessionId === editorSession) {
        editorActions.showStoredNoteText(
          this,
          this.selectedNote,
          editorChanges
        );
      }
      this.pruneSelectedNotes(notes, trash);
    } catch (error) {
      recordDebugLog({
        level: 'error',
        source: 'Database',
        message: 'Could not load local workspace',
        detail: error
      });
      throw error;
    }
  };

  clearPendingSave = () => {
    editorActions.clearPendingSave(this);
  };

  closeNotebookMenus = () => {
    this.linkingNoteId = null;
    this.selectedNotebookMenuOpen = false;
  };

  closeMenus = () => {
    if (this.menuCloseTimer) {
      clearTimeout(this.menuCloseTimer);
      this.menuCloseTimer = null;
    }
    this.menusOpen = false;
  };

  private pruneSelectedNotes = (notes: LocalNote[], trash: LocalNote[]) => {
    if (!this.selectedNoteIds.size) return;
    const noteIds = new Set([...notes, ...trash].map((note) => note.id));
    const selectedNoteIds = [...this.selectedNoteIds].filter((noteId) =>
      noteIds.has(noteId)
    );
    if (selectedNoteIds.length !== this.selectedNoteIds.size) {
      this.selectedNoteIds = new Set(selectedNoteIds);
    }
    if (!selectedNoteIds.length) {
      this.selectedNotebookMenuOpen = false;
    }
  };

  private refreshSelectedNote = (notes: LocalNote[], trash: LocalNote[]) => {
    if (!this.selectedNote) return;
    const current = [...notes, ...trash].find(
      (note) => note.id === this.selectedNote?.id
    );
    if (current) {
      this.selectedNote = current;
    }
  };

  fileDraftInNotebook = (session: number, notebookId: string) => {
    editorActions.fileDraftInNotebook(this, session, notebookId);
  };

  draftNoteId = (session: number) => editorActions.draftNoteId(session);

  flushPendingSave = async () => {
    await editorActions.flushPendingSave(this);
  };

  // For flushes nobody awaits: a failure is shown (not left unhandled).
  private flushPendingSaveInBackground = async () => {
    await editorActions
      .flushPendingSave(this, { reportFailure: true })
      .catch(() => undefined);
  };

  openDraftNote = () => {
    editorActions.openDraftNote(this);
  };

  clearSensitiveWorkspace = () => {
    editorActions.clearSensitiveWorkspace(this);
  };

  private focusEditor = async (target: 'title' | 'body') => {
    await editorActions.focusEditor(this, target);
  };

  private isEditorEventTarget = (target: EventTarget | null): boolean =>
    editorActions.isEditorEventTarget(this, target);

  closeContextMenu = () => {
    this.contextMenu = null;
  };

  private focusSettingsModal = async () => {
    await tick();
    this.settingsModal?.focus({ preventScroll: true });
  };

  private focusLoginModal = async () => {
    await tick();
    this.loginModal?.focus({ preventScroll: true });
  };

  private focusHistoryModal = async () => {
    await tick();
    this.historyModal?.focus({ preventScroll: true });
  };

  // Opens the note list first: its search field cannot take focus while the
  // list is hidden (Ctrl/Cmd+K from the editor, keyboard activation).
  focusNoteSearch = async () => {
    this.openMenus();
    await tick();
    this.searchInput?.focus({ preventScroll: true });
    this.searchInput?.select();
  };

  downloadBlob = (blob: Blob, fileName: string) => {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    anchor.addEventListener('click', (event) => event.stopPropagation());
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    // Revoking right away can cancel a download the browser has not started
    // reading yet (FileSaver.js waits 40s for the same reason).
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  shareNotePayload = async ({
    title,
    text
  }: ShareNotePayload): Promise<'shared' | 'copied'> => {
    if (typeof navigator.share === 'function') {
      await navigator.share({ title, text });
      return 'shared';
    }

    if (!navigator.clipboard?.writeText) {
      throw new Error('Sharing is not available in this browser');
    }
    await navigator.clipboard.writeText(text);
    return 'copied';
  };

  beginArchiveOperation = (label: string, detail: string, progress: number) => {
    this.settingsSection = 'data';
    this.isImporting = true;
    this.archiveOperation = { label, detail, progress };
    this.importBanner = null;
    this.syncMessage = label;
    if (this.autoSyncTimer) {
      clearTimeout(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
  };

  updateArchiveOperation = (detail: string, progress: number) => {
    if (!this.archiveOperation) return;
    this.archiveOperation = {
      ...this.archiveOperation,
      detail,
      progress: Math.max(0, Math.min(100, progress))
    };
  };

  endArchiveOperation = (syncAfter = false) => {
    this.archiveOperation = null;
    this.isImporting = false;
    if (syncAfter || this.syncQueued) {
      this.syncQueued = false;
      this.scheduleSync(0);
    }
  };

  yieldToUi = async () => {
    await tick();
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve())
    );
  };

  flushPendingSaveOrThrow = async () => {
    await editorActions.flushPendingSaveOrThrow(this);
  };

  clearLocalSession = ({
    accountMessage = '',
    clearEncryptionKeyMaterial = false,
    openLogin = false,
    syncMessage = 'Sign in to sync'
  }: {
    accountMessage?: string;
    clearEncryptionKeyMaterial?: boolean;
    openLogin?: boolean;
    syncMessage?: string;
  } = {}) => {
    // Work started under the old session (e.g. a sync pass) checks this and
    // drops its results.
    this.sessionGeneration += 1;
    // A pending confirmation would sit above (and block) the sign-in dialog.
    this.answerConfirm(false);
    clearStoredSession({ clearEncryptionKeyMaterial });
    this.hasToken = false;
    this.accountUsername = '';
    this.accountEmail = '';
    this.accountDisplayName = '';
    this.accountProfileImage = '';
    this.accountTwoFactorEnabled = false;
    this.accountTrustedDevices = [];
    this.accountMessage = accountMessage;
    this.accountError = '';
    this.accountRecoveryCodeValue = '';
    this.signupRecoveryOpen = false;
    this.signupRecoveryCodeValue = '';
    this.signupRecoveryKitText = '';
    this.signupRecoveryCodeVisible = true;
    this.signupRecoverySaved = false;
    this.signupRecoveryMessage = '';
    this.accountProfileEditing = false;
    this.accountPasswordEditing = false;
    this.accountRecoveryEditing = false;
    this.recoveryPasswordValue = '';
    this.accountTotpEditing = false;
    this.accountDeleteEditing = false;
    this.accountTotpSecret = '';
    this.accountTotpUrl = '';
    this.accountTotpCodeValue = '';
    this.accountTotpPasswordValue = '';
    this.currentPasswordValue = '';
    this.newPasswordValue = '';
    this.confirmPasswordValue = '';
    this.deletePasswordValue = '';
    this.loginUsernameValue = getLoginHint();
    this.deviceOtpLoginAvailable = hasStoredEncryptionKeyMaterial();
    this.loginPasswordValue = '';
    this.loginTotpCodeValue = '';
    this.signupEmailValue = '';
    this.signupInvitationValue = '';
    this.signupConfirmPasswordValue = '';
    this.loginError = '';
    this.loginOpen = openLogin;
    this.accountMenuOpen = false;
    this.syncQueued = false;
    this.unsyncableCount = 0;
    this.lastSyncRejection = '';
    this.syncRejectionCount = 0;
    this.syncBackoffUntil = 0;
    this.syncMessage = syncMessage;
    if (this.autoSyncTimer) {
      clearTimeout(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
    if (this.retrySyncTimer) {
      clearTimeout(this.retrySyncTimer);
      this.retrySyncTimer = null;
    }
    if (this.remoteStatusTimer) {
      clearTimeout(this.remoteStatusTimer);
      this.remoteStatusTimer = null;
    }
    this.remoteSyncEnabled = false;
    this.remoteSyncState = 'unknown';
    this.remoteSyncError = '';
    if (openLogin) {
      this.settingsOpen = false;
    }
  };

  dismissNotification = (id: string) => {
    const timer = this.notificationTimers.get(id);
    if (timer) clearTimeout(timer);
    this.notificationTimers.delete(id);
    this.notificationActions.delete(id);
    this.notifications = this.notifications.filter(
      (notification) => notification.id !== id
    );
  };

  runNotificationAction = async (id: string) => {
    const action = this.notificationActions.get(id);
    this.dismissNotification(id);
    if (!action) return;
    try {
      await action.run();
    } catch (error) {
      this.notify(
        'error',
        `${action.label} failed`,
        error instanceof Error ? error.message : 'Please try again'
      );
    }
  };

  notify = (
    kind: AppNotification['kind'],
    title: string,
    message = '',
    action?: NotificationAction
  ) => {
    const id = crypto.randomUUID();
    if (action) this.notificationActions.set(id, action);
    // At most three on screen: the oldest go, with their timers and actions.
    for (const evicted of this.notifications.slice(0, -2)) {
      this.dismissNotification(evicted.id);
    }
    this.notifications = [
      ...this.notifications,
      { id, kind, title, message, actionLabel: action?.label }
    ];
    // Leave time to reach an action such as Undo.
    const duration = kind === 'error' || action ? 7000 : 4200;
    const timer = setTimeout(() => {
      this.dismissNotification(id);
    }, duration);
    this.notificationTimers.set(id, timer);
  };

  private notebookName = (notebookId: string | null): string | null => {
    if (!notebookId) return null;
    return (
      this.notebooks.find((notebook) => notebook.id === notebookId)?.name ??
      null
    );
  };

  notebookNamesForNote = (note: LocalNote): string[] =>
    noteNotebookIds(note)
      .map((notebookId) => this.notebookName(notebookId))
      .filter((name): name is string => Boolean(name));

  private deviceName(deviceId: string | null | undefined): string {
    if (!deviceId) return 'Unknown device';
    return (
      this.devices.find((device) => device.id === deviceId)?.name ?? deviceId
    );
  }

  private positionContextMenu = <T extends Exclude<ContextMenuState, null>>(
    menu: T
  ): T => {
    const width = menu.type === 'notebook' ? 210 : 280;
    // Notebook menu: counts, Export manuscript, Rename, Delete.
    const height =
      menu.type === 'notebook'
        ? 190
        : Math.min(400, 182 + Math.max(1, this.notebooks.length) * 40);
    return {
      ...menu,
      x: Math.min(menu.x, window.innerWidth - width - 8),
      y: Math.min(menu.y, window.innerHeight - height - 8)
    };
  };

  private getContextNote(menu: ContextMenuState): LocalNote | null {
    if (menu?.type !== 'note' && menu?.type !== 'editor') return null;
    return (
      [...this.notes, ...this.trash].find((note) => note.id === menu.noteId) ??
      null
    );
  }

  private getContextNotebook(menu: ContextMenuState): LocalNotebook | null {
    if (menu?.type !== 'notebook') return null;
    return (
      this.notebooks.find((notebook) => notebook.id === menu.notebookId) ?? null
    );
  }

  localNotebookNameExists = (name: string, excludeId?: string): boolean => {
    const normalized = normalizeNotebookName(name);
    if (!normalized) return false;
    return this.notebooks.some(
      (notebook) =>
        notebook.id !== excludeId &&
        normalizeNotebookName(notebook.name) === normalized
    );
  };

  scheduleSync = (delayMs = AUTO_SYNC_DELAY_MS) => {
    syncActions.scheduleSync(this, delayMs, AUTO_SYNC_MAX_WAIT_MS);
  };

  scheduleSyncRetry = (delayMs = SYNC_RETRY_DELAY_MS) => {
    syncActions.scheduleSyncRetry(this, delayMs);
  };

  updateSyncProgress = (progress: SyncProgress) => {
    syncActions.updateSyncProgress(this, progress);
  };

  refreshRemoteSyncStatus = async (
    token = getStoredSession()?.token ?? null
  ) => {
    await syncActions.refreshRemoteSyncStatus(this, token);
  };

  expireSession = (message = 'Sign-in expired') => {
    syncActions.expireSession(this, message);
  };

  handleSyncError = async (
    error: unknown,
    options: { pullOnly?: boolean } = {}
  ) => {
    await syncActions.handleSyncError(this, error, options);
  };
}

export function createNotesPageController(): NotesPageController {
  return new NotesPageController();
}
