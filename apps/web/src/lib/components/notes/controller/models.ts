import type { RemoteSyncState, TrustedAuthDevice } from '@author/api-types';
import type {
  LocalConflict,
  LocalNote,
  LocalNotebook,
  LocalNoteSnapshot
} from '$lib/client/db';
import type { EncryptionKeyMaterialStorageMode } from '$lib/client/encryption';
import type { ResolvedTheme, StoredTheme } from '$lib/client/local-state';
import type { ManuscriptOptions } from '$lib/client/manuscript';
import type {
  NoteGroup,
  NoteGroupBy,
  NoteSort,
  SyncIndicator
} from '$lib/client/view-model';
import type { EditorFont, EditorFontOption } from './page-preferences';
import type {
  ContextMenuState,
  EditorSnapshot,
  NoteCallback,
  NotebookAssignmentCallback,
  NotebookCallback
} from './ui-types';

export type NotesFilterId =
  | 'all'
  | 'favorites'
  | 'unfiled'
  | 'trash'
  | (string & {});
export type Theme = StoredTheme;
export type AuthMode = 'signin' | 'signup';
export type SettingsSection =
  | 'account'
  | 'sync'
  | 'data'
  | 'appearance'
  | 'about';
export type ConflictChoice =
  | 'keep-newer'
  | 'keep-older'
  | 'keep-local'
  | 'keep-remote'
  | 'duplicate-both';

export interface ArchiveOperation {
  label: string;
  detail: string;
  progress: number;
}

export interface ImportBanner {
  kind: 'success' | 'error';
  title: string;
  message: string;
}

export interface AppNotification {
  id: string;
  kind: 'success' | 'error' | 'info';
  title: string;
  message: string;
  actionLabel?: string;
}

export interface NotificationAction {
  label: string;
  run: () => void | Promise<void>;
}

export interface MetadataRow {
  label: string;
  value: string;
}

export interface NotebookSidebarModel {
  notes: LocalNote[];
  notebooks: LocalNotebook[];
  trash: LocalNote[];
  notebookCounts: Map<string, number>;
  favoriteCount: number;
  unfiledCount: number;
  filterId: NotesFilterId;
  newNotebookOpen: boolean;
  notebookNameValue: string;
  notebookError: string;
  renamingNotebookId: string | null;
  renameNotebookValue: string;
  renameNotebookError: string;
  deletingNotebookId: string | null;
  toggleNewNotebookMenu: () => void;
  submitNewNotebookMenu: () => void | Promise<void>;
  openNotebookContext: (event: MouseEvent, notebook: LocalNotebook) => void;
  startRenameNotebook: NotebookCallback;
  cancelRenameNotebook: () => void;
  submitRenameNotebook: NotebookCallback;
  askDeleteNotebook: NotebookCallback;
  cancelDeleteNotebook: () => void;
  confirmDeleteNotebook: NotebookCallback;
}

export interface NoteListPanelModel {
  contextMenu: ContextMenuState;
  visibleNoteGroups: NoteGroup[];
  visibleNotes: LocalNote[];
  notebooks: LocalNotebook[];
  selectedNote: LocalNote | null;
  selectedNoteIds: Set<string>;
  selectedNoteCount: number;
  selectedVisibleNoteCount: number;
  allVisibleNotesSelected: boolean;
  someVisibleNotesSelected: boolean;
  selectedActiveNoteCount: number;
  selectedTrashedNoteCount: number;
  compactView: boolean;
  linkingNoteId: string | null;
  selectedNotebookMenuOpen: boolean;
  noteSort: NoteSort;
  noteGroup: NoteGroupBy;
  searchValue: string;
  searchInput: HTMLInputElement | null;
  currentTime: Date;
  syncIndicator: SyncIndicator;
  newNote: () => void | Promise<void>;
  setNoteSort: (sort: NoteSort) => void;
  setNoteGroup: (group: NoteGroupBy) => void;
  selectNote: NoteCallback;
  toggleNoteSelection: (note: LocalNote, selected: boolean) => void;
  toggleAllVisibleNotes: (selected: boolean) => void;
  clearSelectedNotes: () => void;
  toggleSelectedNotebookMenu: () => void;
  toggleNotebookMenuForNote: NoteCallback;
  assignNotebookForSelected: (
    notebookId: string | null
  ) => void | Promise<void>;
  selectedNotesHaveNotebook: (notebookId: string | null) => boolean;
  trashSelectedNotes: () => void | Promise<void>;
  restoreSelectedNotes: () => void | Promise<void>;
  deleteSelectedNotesPermanently: () => void | Promise<void>;
  exportSelectedMarkdown: () => void | Promise<void>;
  openNoteContext: (event: MouseEvent, note: LocalNote) => void;
  restoreNoteFromRow: NoteCallback;
  deleteNotePermanentlyFromRow: NoteCallback;
  shareNote: NoteCallback;
  trashNote: NoteCallback;
  toggleNoteFavorite: NoteCallback;
  assignNotebookForNote: NotebookAssignmentCallback;
  notebookNamesForNote: (note: LocalNote) => string[];
}

export interface NavigationDockModel
  extends NotebookSidebarModel, NoteListPanelModel {
  menusOpen: boolean;
  focusNoteSearch: () => Promise<void>;
  accountMenuOpen: boolean;
  settingsOpen: boolean;
  hasToken: boolean;
  accountUsername: string;
  accountEmail: string;
  accountDisplayName: string;
  accountProfileImage: string;
  accountTwoFactorEnabled: boolean;
  accountTrustedDevices: TrustedAuthDevice[];
  accountMessage: string;
  accountError: string;
  accountRecoveryCodeValue: string;
  accountProfileEditing: boolean;
  accountPasswordEditing: boolean;
  accountTotpEditing: boolean;
  accountDeleteEditing: boolean;
  accountTotpSecret: string;
  accountTotpUrl: string;
  accountTotpCodeValue: string;
  accountTotpPasswordValue: string;
  currentPasswordValue: string;
  newPasswordValue: string;
  confirmPasswordValue: string;
  deletePasswordValue: string;
  currentDeviceName: string;
  deviceNameEditing: boolean;
  deviceNameValue: string;
  deviceNameError: string;
  encryptionKeyStorageMode: EncryptionKeyMaterialStorageMode;
  isAccountBusy: boolean;
  isSyncing: boolean;
  isArchiveBusy: boolean;
  theme: Theme;
  resolvedTheme: ResolvedTheme;
  openMenus: () => void;
  scheduleMenusClose: (event: PointerEvent) => void;
  closeMenusOnBlur: (event: FocusEvent) => void;
  openAccountMenu: () => void;
  scheduleAccountMenuClose: () => void;
  closeAccountMenuOnBlur: (event: FocusEvent) => void;
  toggleMenus: () => void;
  closeAccountMenu: () => void;
  syncNow: () => void | Promise<void>;
  saveAccountProfile: () => void | Promise<void>;
  changeAccountPassword: () => void | Promise<void>;
  downloadRecoveryKit: () => void | Promise<void>;
  saveAccountTotp: () => void | Promise<void>;
  saveDeviceName: () => void | Promise<void>;
  setEncryptionKeyStorageMode: (mode: EncryptionKeyMaterialStorageMode) => void;
  revokeTrustedDevice: (deviceId: string) => void | Promise<void>;
  logoutAccount: () => void | Promise<void>;
  deleteAccount: () => void | Promise<void>;
  openLoginSettings: () => void;
  toggleTheme: () => void;
  openSettingsModal: (section?: SettingsSection) => void;
}

export interface EditorPaneModel {
  isLocking: boolean;
  selectedNote: LocalNote | null;
  titleValue: string;
  bodyValue: string;
  titleInput: HTMLInputElement | null;
  bodyTextarea: HTMLTextAreaElement | null;
  currentTime: Date;
  wordCount: number;
  undoStack: EditorSnapshot[];
  redoStack: EditorSnapshot[];
  editorZoom: number;
  editorFont: EditorFont;
  editorFontCss: string;
  editorTextSize: number;
  editorLineHeight: number;
  canUndoEditor: boolean;
  canRedoEditor: boolean;
  selectedDeviceName: string;
  editorMetadataRows: MetadataRow[];
  minEditorZoom: number;
  maxEditorZoom: number;
  minEditorTextSize: number;
  maxEditorTextSize: number;
  minEditorLineHeight: number;
  maxEditorLineHeight: number;
  editorFontOptions: EditorFontOption[];
  zoomPercent: () => string;
  zoomEditor: (direction: -1 | 1) => void;
  navigateAdjacentNote: (direction: -1 | 1) => void | Promise<void>;
  handleTitleKeydown: (event: KeyboardEvent) => void;
  handleEditorInput: (event: Event, field: 'title' | 'body') => void;
  undoEditorHistory: () => void;
  redoEditorHistory: () => void;
  openNoteHistory: () => void | Promise<void>;
  openEditorContext: (event: MouseEvent) => void;
}

export interface NoteHistoryDialogModel {
  historyModal: HTMLElement | null;
  historyLoading: boolean;
  historyOpen: boolean;
  historySnapshots: LocalNoteSnapshot[];
  selectedHistorySnapshot: LocalNoteSnapshot | null;
  selectedHistorySnapshotId: string | null;
  selectedNote: LocalNote | null;
  closeNoteHistory: () => void;
  restoreSelectedHistorySnapshot: () => void | Promise<void>;
  selectHistorySnapshot: (snapshotId: string) => void;
}

export interface SettingsModalModel {
  settingsModal: HTMLElement | null;
  loginModal: HTMLElement | null;
  importMarkdownInput: HTMLInputElement | null;
  hasToken: boolean;
  accountUsername: string;
  accountEmail: string;
  accountDisplayName: string;
  accountProfileImage: string;
  accountTwoFactorEnabled: boolean;
  accountTrustedDevices: TrustedAuthDevice[];
  accountMessage: string;
  accountError: string;
  accountRecoveryCodeValue: string;
  accountProfileEditing: boolean;
  accountPasswordEditing: boolean;
  accountRecoveryEditing: boolean;
  recoveryPasswordValue: string;
  accountTotpEditing: boolean;
  accountDeleteEditing: boolean;
  accountTotpSecret: string;
  accountTotpUrl: string;
  accountTotpCodeValue: string;
  accountTotpPasswordValue: string;
  currentPasswordValue: string;
  newPasswordValue: string;
  confirmPasswordValue: string;
  deletePasswordValue: string;
  currentDeviceName: string;
  deviceNameEditing: boolean;
  deviceNameValue: string;
  deviceNameError: string;
  encryptionKeyStorageMode: EncryptionKeyMaterialStorageMode;
  isAccountBusy: boolean;
  isSyncing: boolean;
  isImporting: boolean;
  isArchiveBusy: boolean;
  notebooks: LocalNotebook[];
  archiveOperation: ArchiveOperation | null;
  importBanner: ImportBanner | null;
  compactView: boolean;
  theme: Theme;
  settingsSection: SettingsSection;
  editorZoom: number;
  editorFont: EditorFont;
  editorTextSize: number;
  editorLineHeight: number;
  minEditorZoom: number;
  maxEditorZoom: number;
  minEditorTextSize: number;
  maxEditorTextSize: number;
  minEditorLineHeight: number;
  maxEditorLineHeight: number;
  editorFontOptions: EditorFontOption[];
  loginOpen: boolean;
  authMode: AuthMode;
  deviceOtpLoginAvailable: boolean;
  loginUsernameValue: string;
  loginPasswordValue: string;
  loginTotpCodeValue: string;
  signupEmailValue: string;
  signupInvitationValue: string;
  signupConfirmPasswordValue: string;
  signupEnabled: boolean;
  signupEmailRequired: boolean;
  loginError: string;
  isLoggingIn: boolean;
  pendingSyncCount: number;
  syncIndicator: SyncIndicator;
  lastSyncPassTitle: string;
  lastSyncPassDetail: string;
  remoteSyncEnabled: boolean;
  remoteSyncState: RemoteSyncState | 'unknown';
  remoteSyncError: string;
  syncDebugTitle: string;
  syncDebugDetail: string;
  syncDebugLog: string;
  repairDiagnosticsTitle: string;
  repairDiagnosticsDetail: string;
  repairDiagnosticsLog: string;
  canResetPullCursor: boolean;
  appDebugTitle: string;
  appDebugDetail: string;
  appDebugLog: string;
  refreshRepairDiagnostics: () => void | Promise<void>;
  resetPullCursorRecovery: () => void | Promise<void>;
  clearAppDebugLog: () => void;
  syncNow: () => void | Promise<void>;
  saveAccountProfile: () => void | Promise<void>;
  uploadAccountProfileImage: (file: File) => void | Promise<void>;
  removeAccountProfileImage: () => void | Promise<void>;
  changeAccountPassword: () => void | Promise<void>;
  downloadRecoveryKit: () => void | Promise<void>;
  startRecoveryKitDownload: () => void;
  cancelRecoveryKitDownload: () => void;
  saveAccountTotp: () => void | Promise<void>;
  saveDeviceName: () => void | Promise<void>;
  setEncryptionKeyStorageMode: (mode: EncryptionKeyMaterialStorageMode) => void;
  revokeTrustedDevice: (deviceId: string) => void | Promise<void>;
  logoutAccount: () => void | Promise<void>;
  deleteAccount: () => void | Promise<void>;
  toggleLoginMenu: () => void;
  closeLoginModal: () => void;
  startAccountProfileEdit: () => void;
  cancelAccountProfileEdit: () => void;
  startDeviceNameEdit: () => void;
  cancelDeviceNameEdit: () => void;
  startAccountPasswordEdit: () => void;
  cancelAccountPasswordEdit: () => void;
  startAccountTotpEdit: () => void | Promise<void>;
  cancelAccountTotpEdit: () => void;
  startAccountDeleteEdit: () => void;
  cancelAccountDeleteEdit: () => void;
  setSettingsSection: (section: SettingsSection) => void;
  exportMarkdown: (notebookIds?: string[]) => void | Promise<void>;
  exportSelectedMarkdown: () => void | Promise<void>;
  shareNote: NoteCallback;
  startMarkdownImport: () => void;
  handleMarkdownImport: (event: Event) => void | Promise<void>;
  toggleCompactView: () => void;
  setThemeChoice: (theme: Theme) => void;
  setEditorFont: (font: EditorFont) => void;
  setEditorTextSize: (size: number) => void;
  setEditorLineHeight: (lineHeight: number) => void;
  zoomEditor: (direction: -1 | 1) => void;
  zoomPercent: () => string;
  submitLoginMenu: () => void | Promise<void>;
  setAuthMode: (mode: AuthMode) => void;
  closeSettings: () => void;
}

export interface SignupRecoveryModalModel {
  signupRecoveryOpen: boolean;
  signupRecoveryCodeValue: string;
  signupRecoveryKitText: string;
  signupRecoveryCodeVisible: boolean;
  signupRecoverySaved: boolean;
  signupRecoveryMessage: string;
  copySignupRecoveryCode: () => void | Promise<void>;
  downloadSignupRecoveryKit: () => void;
  completeSignupRecoveryPrompt: () => void;
}

export interface ContextMenuModel {
  contextMenu: ContextMenuState;
  contextNote: LocalNote | null;
  contextNotebook: LocalNotebook | null;
  notebooks: LocalNotebook[];
  contextRenameNotebook: NotebookCallback;
  contextDeleteNotebook: NotebookCallback;
  contextExportManuscript: NotebookCallback;
  contextNotebookMetadataRows: (notebook: LocalNotebook) => MetadataRow[];
  contextTrashNote: NoteCallback;
  contextShareNote: NoteCallback;
  contextToggleFavorite: NoteCallback;
  contextRestoreNote: NoteCallback;
  contextRestorePreviousNoteVersion: NoteCallback;
  contextDeleteNotePermanently: NoteCallback;
  contextNoteMetadataRows: (note: LocalNote) => MetadataRow[];
  contextAssignNotebookForNote: NotebookAssignmentCallback;
  contextCreateNotebookForNote: (
    note: LocalNote,
    name: string
  ) => Promise<string | null>;
}

export interface ManuscriptExportDialogModel {
  manuscriptModal: HTMLElement | null;
  manuscriptNotebook: LocalNotebook | null;
  manuscriptNoteCount: number;
  manuscriptWordCount: number;
  manuscriptOptions: ManuscriptOptions;
  manuscriptBusy: boolean;
  manuscriptStage: 'idle' | 'syncing' | 'preparing';
  manuscriptConflictCount: number;
  hasToken: boolean;
  isBrowserOnline: boolean;
  isArchiveBusy: boolean;
  setManuscriptOption: <K extends keyof ManuscriptOptions>(
    key: K,
    value: ManuscriptOptions[K]
  ) => void;
  closeManuscriptExport: () => void;
  exportManuscriptDocx: () => void | Promise<void>;
  printManuscript: () => void | Promise<void>;
}

export interface ConflictDialogModel {
  activeConflict: LocalConflict | null;
  conflictMessage: (conflict: LocalConflict) => string;
  resolveActiveConflict: (choice: ConflictChoice) => void | Promise<void>;
}

export interface NotificationStackModel {
  notifications: AppNotification[];
  dismissNotification: (id: string) => void;
  runNotificationAction: (id: string) => void;
}

export interface ConfirmRequest {
  title: string;
  message: string;
  confirmLabel: string;
}

export interface ConfirmDialogModel {
  confirmRequest: ConfirmRequest | null;
  answerConfirm: (confirmed: boolean) => void;
}
