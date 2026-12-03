package com.author.ui.state

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.os.SystemClock
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.author.BuildConfig
import com.author.core.AuthException
import com.author.core.AuthUser
import com.author.core.DebugLogEntry
import com.author.core.DebugLogStore
import com.author.core.Device
import com.author.core.LocalConflict
import com.author.core.LocalNote
import com.author.core.LocalNotebook
import com.author.core.Manuscript
import com.author.core.ManuscriptOptions
import com.author.core.ManuscriptPdfRenderer
import com.author.core.MarkdownInputFile
import com.author.core.NOTE_DATE_FILTERS
import com.author.core.NOTE_FILTER_FAVORITES_ID
import com.author.core.NOTE_FILTER_UNFILED_ID
import com.author.core.NotesRepository
import com.author.core.RepairDiagnostics
import com.author.core.StoredSession
import com.author.core.SyncHttpException
import com.author.core.SyncProgress
import com.author.core.SyncProgressPhase
import com.author.core.TrustedAuthDevice
import com.author.core.buildManuscript
import com.author.core.countWords
import com.author.core.formatDateTime
import com.author.core.manuscriptFileName
import com.author.core.normalizedNotebookName
import com.author.core.noteDisplayTitle
import com.author.core.noteNotebookIds
import com.author.core.notesForMarkdownExport
import com.author.core.nowIso
import com.author.core.prepareProfileImage
import com.author.core.printRenderedManuscript
import com.author.core.readBoundedUtf8
import com.author.core.writeManuscriptDocx
import com.author.ui.app.AppNotification
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.yield

class NotesController(private val repository: NotesRepository, private val scope: CoroutineScope) :
  AutoCloseable {
  private companion object {
    const val MIN_PASSWORD_LENGTH = 15
    const val MAX_MARKDOWN_IMPORT_FILE_BYTES = 2L * 1024L * 1024L
    const val MAX_MARKDOWN_IMPORT_TOTAL_BYTES = 20L * 1024L * 1024L
    const val UNDO_SNAPSHOT_INTERVAL_MS = 1_500L

    // Sync a couple of seconds after local edits stop, and at least every AUTO_SYNC_MAX_WAIT_MS
    // while editing continues. Every push uploads whole encrypted notes.
    const val AUTO_SYNC_DELAY_MS = 2_000L
    const val AUTO_SYNC_MAX_WAIT_MS = 20_000L

    // The server's push rate limit uses a one-minute window.
    const val RATE_LIMITED_RETRY_MS = 60_000L

    // Push responses that reject the content; repeating the same toast on every retry is noise.
    val REJECTED_SYNC_STATUSES = setOf(400, 409, 413)
    const val UNSYNCABLE_DETAIL =
      "A note or notebook name is larger than the server accepts. Split long notes or shorten " +
        "long notebook names. Changes stay saved on this device."

    fun passwordMeetsMinimumLength(password: String): Boolean =
      password.codePointCount(0, password.length) >= MIN_PASSWORD_LENGTH
  }

  private val initialSession = repository.getStoredSession()
  private var pageBackStack by mutableStateOf<List<String>>(emptyList())

  var notes by mutableStateOf<List<LocalNote>>(emptyList())
  var notebooks by mutableStateOf<List<LocalNotebook>>(emptyList())
  var trash by mutableStateOf<List<LocalNote>>(emptyList())
  var devices by mutableStateOf<List<Device>>(emptyList())
  var conflicts by mutableStateOf<List<LocalConflict>>(emptyList())
  var selectedNote by mutableStateOf<LocalNote?>(null)
  var noteSelectionMode by mutableStateOf(false)
  var bulkMenuOpen by mutableStateOf(false)
  // Set while signing out: the editor is read-only so no edit arrives after the last save.
  var isLocking by mutableStateOf(false)
  // Incremented whenever the session is cleared; work started under the old session drops its
  // results.
  private var sessionGeneration = 0
  var recoveryPasswordValue by mutableStateOf("")
  var isRecoveryKitBusy by mutableStateOf(false)
  // A file picker to open, set once a file is prepared. The current activity launches it and clears
  // it (takeDocumentRequest): work that finishes after a rotation must not reach the launchers of
  // the destroyed activity.
  var documentRequest by mutableStateOf<DocumentRequest?>(null)
    private set

  fun takeDocumentRequest(): DocumentRequest? = documentRequest.also { documentRequest = null }

  /** The system has no file picker for [request] (e.g. it is disabled): drop what was prepared. */
  fun documentPickerUnavailable(request: DocumentRequest) {
    when (request.picker) {
      DocumentPicker.MarkdownExport -> repository.takePendingMarkdownExport()
      DocumentPicker.ManuscriptDocx -> {
        preparedManuscriptDocx = null
        repository.takePendingManuscriptDocx()
      }
      // Kept: saving can be tried again from the recovery prompt.
      DocumentPicker.RecoveryKit -> Unit
    }
    notify("error", "Could not open the file picker", "No app on this device can save the file.")
  }

  // Shown by ConfirmDialog; destructive actions that cannot be undone ask first.
  var confirmRequest by mutableStateOf<ConfirmRequest?>(null)
  var selectedNoteIds by mutableStateOf<Set<String>>(emptySet())
  var titleValue by mutableStateOf("")
  var bodyValue by mutableStateOf("")
  var filterId by mutableStateOf("all")
  var searchValue by mutableStateOf("")
  var notesSearchOpen by mutableStateOf(false)
  var noteSort by mutableStateOf(repository.getSort())
  var noteGroup by mutableStateOf(repository.getGroup())
  // Outlives the notes page so the list keeps its scroll position while a note is open.
  val noteListState = LazyListState()
  // What the list showed when its scroll position was last valid; see NoteListPanel.
  var noteListContext: String? = null
  var noteFilterNotebookIds by mutableStateOf<Set<String>>(emptySet())
  var noteFilterDateRanges by mutableStateOf<Set<String>>(emptySet())
  var compactView by mutableStateOf(repository.getCompactView())
  var editorZoom by mutableFloatStateOf(repository.getEditorZoom())
  var editorFont by mutableStateOf(repository.getEditorFont())
  var editorTextSize by mutableFloatStateOf(repository.getEditorTextSize())
  var editorLineHeight by mutableFloatStateOf(repository.getEditorLineHeight())
  var theme by mutableStateOf(repository.getTheme())
  var appLockAvailable by mutableStateOf(repository.isAppLockAvailable())
  var appLockEnabled by mutableStateOf(repository.getAppLockEnabled())
  var appLocked by mutableStateOf(repository.getAppLockEnabled())
  var appLockMessage by mutableStateOf("")
  var currentPage by mutableStateOf("editor")
  var loginOpen by mutableStateOf(false)
  var settingsSection by mutableStateOf("account")
  var settingsTroubleshootingPanel by mutableStateOf<String?>(null)
  var newNotebookOpen by mutableStateOf(false)
  var notebookNameValue by mutableStateOf("")
  var notebookError by mutableStateOf("")
  var renamingNotebookId by mutableStateOf<String?>(null)
  var renameNotebookValue by mutableStateOf("")
  var deletingNotebookId by mutableStateOf<String?>(null)
  var authMode by mutableStateOf("signin")
  var deviceOtpLoginAvailable by mutableStateOf(false)
  var loginUsernameValue by mutableStateOf(repository.getLoginHint())
  var loginPasswordValue by mutableStateOf("")
  var loginTotpCodeValue by mutableStateOf("")
  var signupEmailValue by mutableStateOf("")
  var signupInvitationValue by mutableStateOf("")
  var signupConfirmPasswordValue by mutableStateOf("")
  var signupEnabled by mutableStateOf(false)
  var signupEmailRequired by mutableStateOf(true)
  var loginError by mutableStateOf("")
  var isLoggingIn by mutableStateOf(false)
  var hasToken by mutableStateOf(initialSession != null)
  var accountUsername by mutableStateOf(initialSession?.user?.username ?: "")
  var accountEmail by mutableStateOf(initialSession?.user?.email ?: "")
  var accountDisplayName by mutableStateOf(initialSession?.user?.displayName ?: "")
  var accountProfileImage by mutableStateOf(initialSession?.user?.profileImage ?: "")
  var isProfileImageBusy by mutableStateOf(false)
  var accountTwoFactorEnabled by mutableStateOf(initialSession?.user?.twoFactorEnabled ?: false)
  var accountTrustedDevices by mutableStateOf<List<TrustedAuthDevice>>(emptyList())
  var accountMessage by mutableStateOf("")
  var accountError by mutableStateOf("")
  var signupRecoveryOpen by mutableStateOf(false)
  var signupRecoveryCodeValue by mutableStateOf("")
  var signupRecoveryKitText by mutableStateOf("")
  var signupRecoveryCodeVisible by mutableStateOf(true)
  var signupRecoverySaved by mutableStateOf(false)
  var signupRecoveryMessage by mutableStateOf("")
  var accountPanel by mutableStateOf<String?>(null)
  var accountProfileEditing by mutableStateOf(false)
  var accountPasswordEditing by mutableStateOf(false)
  var accountTotpEditing by mutableStateOf(false)
  var accountTotpSecret by mutableStateOf("")
  var accountTotpUrl by mutableStateOf("")
  var accountTotpCodeValue by mutableStateOf("")
  var accountTotpPasswordValue by mutableStateOf("")
  var accountDeleteEditing by mutableStateOf(false)
  var currentDeviceName by mutableStateOf("")
  var deviceNameEditing by mutableStateOf(false)
  var deviceNameValue by mutableStateOf("")
  var deviceNameError by mutableStateOf("")
  var currentPasswordValue by mutableStateOf("")
  var newPasswordValue by mutableStateOf("")
  var confirmPasswordValue by mutableStateOf("")
  var deletePasswordValue by mutableStateOf("")
  var apiBaseUrl by mutableStateOf(repository.getApiBaseUrl())
  var serverApiBaseUrl by mutableStateOf(BuildConfig.DEFAULT_API_BASE_URL)
  var serverConfigError by mutableStateOf("")
  var serverRemoteDatabaseConfigured by mutableStateOf(false)
  var serverRemoteSyncEnabled by mutableStateOf(false)
  var syncMessage by mutableStateOf(if (hasToken) "All changes saved" else "Sign in to sync")
  var syncActivityLabel by mutableStateOf("")
  var syncActivityDetail by mutableStateOf("")
  var isSyncing by mutableStateOf(false)
  var pendingSyncCount by mutableIntStateOf(0)
  var lastSyncPassTitle by mutableStateOf("No completed pass yet")
  var lastSyncPassDetail by mutableStateOf("No sync pass has completed on this device.")
  var syncDebugTitle by mutableStateOf("No sync errors yet")
  var syncDebugDetail by mutableStateOf("The most recent sync error will appear here.")
  var syncDebugLog by mutableStateOf("No sync errors recorded on this device.")
  var repairDiagnosticsTitle by mutableStateOf(formatRepairDiagnosticsTitle(null))
  var repairDiagnosticsDetail by mutableStateOf(formatRepairDiagnosticsDetail(null))
  var repairDiagnosticsLog by mutableStateOf(formatRepairDiagnosticsLog(null))
  var canResetPullCursor by mutableStateOf(false)
  var canResetDeviceSync by mutableStateOf(false)
  var appDebugTitle by mutableStateOf(formatAppDebugTitle(emptyList()))
  var appDebugDetail by mutableStateOf(formatAppDebugDetail(emptyList()))
  var appDebugLog by mutableStateOf(DebugLogStore.format(emptyList()))
  var remoteSyncEnabled by mutableStateOf(false)
  var remoteSyncState by mutableStateOf("unknown")
  var remoteSyncError by mutableStateOf("")
  var notifications by mutableStateOf<List<AppNotification>>(emptyList())
  var undoStack by mutableStateOf<List<Pair<String, String>>>(emptyList())
  var redoStack by mutableStateOf<List<Pair<String, String>>>(emptyList())
  var isArchiveBusy by mutableStateOf(false)
  var importBanner by mutableStateOf("")

  private var saveJob: Job? = null
  // Editor writes run here, off the UI thread and one at a time: close() (on the UI thread) can
  // wait for them without deadlocking, and a slow first write of a draft cannot race a second one
  // into creating a duplicate note.
  // limitedParallelism(1): writes start in the order they were captured, so each takes the (fair,
  // FIFO) write mutex in capture order and an older snapshot can never land after a newer one.
  private val writerScope = CoroutineScope(SupervisorJob() + Dispatchers.IO.limitedParallelism(1))
  private val writeMutex = Mutex()
  // Editor session → id of the note the writer created for that session's draft; guarded by
  // writeMutex. Kept per session: a later write of an older draft must not create it twice.
  private val writtenDrafts = mutableMapOf<Int, String>()
  // Notes deleted elsewhere while open here → the note their text was kept in; guarded by
  // writeMutex.
  private val replacedNoteIds = mutableMapOf<String, String>()
  // Bumped whenever the editor switches to another note or a new draft (UI thread only).
  private var editorSession = 0
  // Bumped by every editor input and every stored editor write: text a refresh read before either
  // is older than the editor's and must not replace it.
  private val editorChanges = java.util.concurrent.atomic.AtomicInteger()
  // (editor session, notebook) of the draft in that session; see draftNotebookId.
  private var draftNotebook: Pair<Int, String?>? = null
  // Per note (or draft), the newest write that failed; removed when a later write of the same note
  // succeeds. Sign-out and close() retry them.
  private val failedWrites = java.util.concurrent.ConcurrentHashMap<String, EditorWrite>()
  // Every write not yet finished. A write keeps running on writerScope even if whoever started it
  // is cancelled (the ViewModel scope ends before close()).
  private val writesInFlight =
    java.util.concurrent.ConcurrentHashMap.newKeySet<kotlinx.coroutines.Deferred<LocalNote?>>()
  private var autoSyncJob: Job? = null
  private var retrySyncJob: Job? = null
  private var autoSyncWaitStartedAt: Long? = null
  private var syncQueued = false
  private var completedSyncs = 0
  private var unsyncableCount = 0
  private var lastSyncRejection = ""
  private var lastUndoSnapshotAt = 0L
  private var lastUndoSnapshotField = ""
  private var adjacentNoteNavigationInProgress = false
  private var gestureNoteOrderIds = emptyList<String>()
  private var gestureNoteOrderContext = ""
  private var newNotebookTargetNoteIds: Set<String> = emptySet()
  private var preparedSignupRecoveryKit: ByteArray? = null
  private var notificationActions = emptyMap<String, () -> Unit>()
  private var closed = false

  override fun close() {
    if (closed) return
    closed = true
    val unsaved =
      if (saveJob != null && selectedNote?.trashedAt == null) currentEditorWrite() else null
    saveJob?.cancel()
    saveJob = null
    try {
      // Runs on the UI thread. Everything awaited here runs on writerScope (IO), never on this
      // thread, so the wait cannot deadlock.
      val drained = runBlocking {
        withTimeoutOrNull(CLOSE_SAVE_TIMEOUT_MS) {
          // Writes already running finish first, so failedWrites holds their outcome.
          writesInFlight.toList().forEach { it.join() }
          // Writes that failed get one more try (their notes may no longer be open), before the
          // newest text, and not for the note that text belongs to.
          failedWrites.values
            .filter { it.key != unsaved?.key }
            .sortedBy { it.session }
            .forEach { startEditorWrite(it, retry = true) }
          if (unsaved != null) startEditorWrite(unsaved)
          // Failures are logged by startEditorWrite.
          writesInFlight.toList().forEach { it.join() }
        }
      }
      if (drained == null) {
        repository.recordDebugLog(
          "error",
          "App",
          "Closing before the last note save finished",
          "A save was still running after ${CLOSE_SAVE_TIMEOUT_MS / 1000}s",
        )
      }
    } catch (error: Throwable) {
      runCatching {
        repository.recordDebugLog(
          "error",
          "App",
          "Could not flush pending save before closing",
          error.stackTraceToString(),
        )
      }
    } finally {
      autoSyncJob?.cancel()
      autoSyncJob = null
      retrySyncJob?.cancel()
      retrySyncJob = null
      writerScope.cancel()
      // Closing waits for the database lock, which a write that outlived the timeout may still
      // hold: never block the UI thread on it.
      Thread({ runCatching { repository.close() } }, "author-repository-close").start()
    }
  }

  fun openAccountPanel(panel: String) {
    accountPanel = panel
    accountError = ""
    accountMessage = ""
    accountProfileEditing = panel == "email"
    accountPasswordEditing = panel == "password"
    accountDeleteEditing = panel == "delete"
    if (panel != "device") deviceNameEditing = false
    if (panel == "totp") {
      startTotpEdit()
    } else {
      cancelTotpEdit()
    }
  }

  fun closeAccountPanel() {
    accountPanel = null
    accountError = ""
    accountMessage = ""
    recoveryPasswordValue = ""
    accountProfileEditing = false
    accountPasswordEditing = false
    accountDeleteEditing = false
    currentPasswordValue = ""
    newPasswordValue = ""
    confirmPasswordValue = ""
    deletePasswordValue = ""
    cancelTotpEdit()
    cancelDeviceNameEdit()
  }

  fun initialize() {
    scope.launch {
      try {
        refresh(preview = true)
        yield()
        repository.recordDebugLog("info", "App", "Opening workspace")
        runCatching {
            repository.ensureLocalNotesEncrypted()
            refresh()
          }
          .onFailure { repository.recordSyncError(it, "Local workspace") }
        deviceOtpLoginAvailable = repository.canUseTrustedDeviceLogin()
        runCatching { refreshServerConfigNow() }
          .onFailure { serverConfigError = it.message ?: "Could not reach sync API" }
        refreshAppLockState()
        repository.getStoredSession()?.let { resumeSession(it.token) }
        repository.recordDebugLog("info", "App", "Workspace opened")
      } catch (error: CancellationException) {
        throw error
      } catch (error: Throwable) {
        repository.recordDebugLog("error", "App", "Startup failed", error.stackTraceToString())
        notify("error", "Startup failed", error.message ?: "Could not open notes")
      }
    }
  }

  fun refreshAsync() {
    scope.launch { refresh() }
  }

  val canHandleBack: Boolean
    get() =
      loginOpen ||
        signupRecoveryOpen ||
        (currentPage == "notes" && notesSearchOpen) ||
        ((currentPage == "account" ||
          (currentPage == "settings" && settingsSection == "account")) && accountPanel != null) ||
        (currentPage == "settings" &&
          settingsSection == "sync" &&
          settingsTroubleshootingPanel != null) ||
        noteSelectionMode ||
        selectedNoteIds.isNotEmpty() ||
        (currentPage == "settings" && settingsSection != "menu") ||
        pageBackStack.isNotEmpty() ||
        currentPage != "editor"

  fun navigateTo(page: String, addToBackStack: Boolean = true) {
    if (page == currentPage) return
    if (addToBackStack) pageBackStack = (pageBackStack + currentPage).takeLast(24)
    currentPage = page
    if (page == "settings") openSettingsSection("menu")
  }

  fun openSettingsSection(section: String) {
    settingsSection = section
    if (section != "account" && accountPanel != null) closeAccountPanel()
    if (section != "sync") settingsTroubleshootingPanel = null
  }

  fun handleBack() {
    if (signupRecoveryOpen) return
    if (loginOpen) {
      if (!isLoggingIn) loginOpen = false
      return
    }
    if (currentPage == "notes" && notesSearchOpen) {
      notesSearchOpen = false
      return
    }
    if (
      (currentPage == "account" || (currentPage == "settings" && settingsSection == "account")) &&
        accountPanel != null
    ) {
      if (accountPanel == "device" && deviceNameEditing) {
        cancelDeviceNameEdit()
      } else {
        closeAccountPanel()
      }
      return
    }
    if (
      currentPage == "settings" && settingsSection == "sync" && settingsTroubleshootingPanel != null
    ) {
      settingsTroubleshootingPanel = null
      return
    }
    if (noteSelectionMode || selectedNoteIds.isNotEmpty()) {
      clearSelection()
      return
    }
    if (currentPage == "settings" && settingsSection != "menu") {
      openSettingsSection("menu")
      return
    }

    val previous = pageBackStack.lastOrNull()
    if (previous != null) {
      pageBackStack = pageBackStack.dropLast(1)
      currentPage = previous
      if (previous == "settings") openSettingsSection("menu")
      return
    }

    if (currentPage != "editor") {
      currentPage = "editor"
    }
  }

  fun openLogin(mode: String = "signin") {
    authMode = if (mode == "signup" && signupEnabled) "signup" else "signin"
    loginUsernameValue = repository.getLoginHint()
    deviceOtpLoginAvailable = false
    refreshDeviceOtpLoginAvailability()
    loginPasswordValue = ""
    loginTotpCodeValue = ""
    signupEmailValue = ""
    signupInvitationValue = ""
    signupConfirmPasswordValue = ""
    loginError = ""
    loginOpen = true
  }

  private fun refreshDeviceOtpLoginAvailability() {
    if (authMode != "signin") {
      deviceOtpLoginAvailable = false
      return
    }
    scope.launch {
      val available = runCatching { repository.canUseTrustedDeviceLogin() }.getOrDefault(false)
      if (authMode == "signin") deviceOtpLoginAvailable = available
    }
  }

  fun refreshAppLockState() {
    appLockAvailable = repository.isAppLockAvailable()
    if (!appLockAvailable) repository.setAppLockEnabled(false)
    appLockEnabled = repository.getAppLockEnabled()
    if (!appLockEnabled) appLocked = false
    if (!appLockAvailable && appLockMessage.isBlank()) {
      appLockMessage = "Device screen lock is unavailable."
    }
  }

  fun toggleAppLock() {
    refreshAppLockState()
    if (appLockEnabled) {
      repository.setAppLockEnabled(false)
      appLockEnabled = false
      appLocked = false
      appLockMessage = "App lock disabled."
      notify("success", "App lock disabled", "author will stay open after leaving the app.")
      return
    }

    if (!appLockAvailable) {
      appLockMessage = "Set a device screen lock before enabling author app lock."
      notify("error", "Screen lock unavailable", appLockMessage)
      return
    }

    repository.setAppLockEnabled(true)
    appLockEnabled = true
    appLockMessage = "App lock enabled."
    notify(
      "success",
      "App lock enabled",
      "author will ask for this device's screen lock when reopened.",
    )
  }

  fun lockAppIfEnabled() {
    refreshAppLockState()
    if (!appLockEnabled) return
    scope.launch { flushPendingSave() }
    loginOpen = false
    appLocked = true
    appLockMessage = "Use this device's screen lock to reopen notes."
  }

  fun prepareAppUnlock() {
    appLockMessage = "Waiting for device unlock."
  }

  fun unlockApp() {
    appLocked = false
    appLockMessage = ""
  }

  fun appLockAuthenticationFailed() {
    if (appLocked) appLockMessage = "Unlock canceled."
  }

  fun appLockUnavailable() {
    appLockMessage = "Device screen lock is unavailable."
    notify("error", "Screen lock unavailable", appLockMessage)
    repository.setAppLockEnabled(false)
    appLockEnabled = false
    appLocked = false
  }

  fun chooseAuthMode(mode: String) {
    if (isLoggingIn || authMode == mode) return
    if (mode == "signup" && !signupEnabled) {
      loginError = "Signup is disabled"
      return
    }
    authMode = mode
    loginError = ""
    deviceOtpLoginAvailable = false
    refreshDeviceOtpLoginAvailability()
    loginPasswordValue = ""
    loginTotpCodeValue = ""
    signupConfirmPasswordValue = ""
    if (mode == "signin") {
      signupEmailValue = ""
      signupInvitationValue = ""
      loginUsernameValue = repository.getLoginHint()
    }
  }

  suspend fun refresh(preview: Boolean = false) {
    val generation = sessionGeneration
    val session = editorSession
    val changes = editorChanges.get()
    val selectedId = selectedNote?.id
    val workspace = if (preview) repository.loadWorkspacePreview() else repository.loadWorkspace()
    val currentDevice = if (preview) null else repository.getOrCreateDevice()
    // Signed out (and locked) while reading: these notes belong to the old session.
    if (generation != sessionGeneration) return
    notes = workspace.notes
    notebooks = workspace.notebooks
    trash = workspace.trash
    devices =
      if (currentDevice == null) workspace.devices
      else if (workspace.devices.any { it.id == currentDevice.id }) workspace.devices
      else listOf(currentDevice) + workspace.devices
    if (currentDevice != null) {
      currentDeviceName = currentDevice.name
      if (!deviceNameEditing) deviceNameValue = currentDevice.name
    }
    conflicts = workspace.conflicts
    pendingSyncCount = workspace.pendingSyncCount
    lastSyncPassTitle =
      workspace.lastSyncPass.completedAt?.let { formatDateTime(it) } ?: "No completed pass yet"
    lastSyncPassDetail =
      if (workspace.lastSyncPass.completedAt == null) {
        "No sync pass has completed on this device."
      } else {
        "${workspace.lastSyncPass.pushed} pushed, ${workspace.lastSyncPass.pulled} pulled, ${workspace.lastSyncPass.conflicts} conflicts"
      }
    syncDebugTitle =
      workspace.syncDebugInfo.lastErrorAt?.let { formatDateTime(it) } ?: "No sync errors yet"
    syncDebugDetail =
      workspace.syncDebugInfo.lastErrorMessage.ifBlank {
        "The most recent sync error will appear here."
      }
    syncDebugLog =
      formatSyncDebugLog(
        workspace.syncDebugInfo.lastErrorAt,
        workspace.syncDebugInfo.lastErrorMessage,
        workspace.syncDebugInfo.lastErrorStack,
      )
    appDebugTitle = formatAppDebugTitle(workspace.appDebugLogEntries)
    appDebugDetail = formatAppDebugDetail(workspace.appDebugLogEntries)
    appDebugLog = DebugLogStore.format(workspace.appDebugLogEntries)
    val validNotebookFilterIds =
      notebooks.filter { it.deletedAt == null }.map { it.id }.toSet() + NOTE_FILTER_UNFILED_ID
    noteFilterNotebookIds = noteFilterNotebookIds.filter { it in validNotebookFilterIds }.toSet()
    noteFilterDateRanges = noteFilterDateRanges.filter { it in NOTE_DATE_FILTERS }.toSet()
    selectedNoteIds = selectedNoteIds.filter { id -> (notes + trash).any { it.id == id } }.toSet()
    // Only if the editor still shows the note it showed when the refresh started, and has no newer
    // text of its own (pending, being written, or failed).
    if (!preview && selectedId != null && editorSession == session) {
      val refreshed = (notes + trash).firstOrNull { it.id == selectedId }
      selectedNote = refreshed
      val localTextPending =
        editorChanges.get() != changes ||
          saveJob != null ||
          writesInFlight.isNotEmpty() ||
          failedWrites.containsKey(selectedId)
      if (!localTextPending && refreshed != null) {
        titleValue = refreshed.title
        bodyValue = refreshed.body
      }
    }
  }

  fun clearDebugLog() {
    repository.clearDebugLog()
    appDebugTitle = formatAppDebugTitle(emptyList())
    appDebugDetail = formatAppDebugDetail(emptyList())
    appDebugLog = DebugLogStore.format(emptyList())
  }

  fun resetPullCursorRecovery() {
    scope.launch {
      try {
        repository.resetPullCursorRecovery()
        syncMessage = "Pull cursor reset"
        refreshRepairDiagnosticsNow()
        notify(
          "success",
          "Pull cursor reset",
          "The next sync will verify remote changes from revision 0.",
        )
      } catch (error: Throwable) {
        repository.recordDebugLog(
          "error",
          "Sync",
          "Could not reset pull cursor",
          error.stackTraceToString(),
        )
        notify("error", "Repair failed", error.message ?: "Could not reset pull cursor")
      }
    }
  }

  fun resetDeviceSyncState() {
    scope.launch {
      try {
        repository.resetDeviceSyncState()
        clearLocalSession(
          "Device sync reset. Sign in again to reestablish encrypted sync.",
          openLogin = true,
        )
        refresh()
        refreshRepairDiagnosticsNow()
        notify(
          "success",
          "Device sync reset",
          "Sign in with your password to restore encrypted sync.",
        )
      } catch (error: Throwable) {
        repository.recordDebugLog(
          "error",
          "Sync",
          "Could not reset device sync",
          error.stackTraceToString(),
        )
        notify("error", "Repair failed", error.message ?: "Could not reset device sync")
      }
    }
  }

  fun refreshRepairDiagnostics() {
    scope.launch {
      try {
        refreshRepairDiagnosticsNow()
      } catch (error: Throwable) {
        repository.recordDebugLog(
          "error",
          "Database",
          "Could not load repair diagnostics",
          error.stackTraceToString(),
        )
        notify("error", "Diagnostics failed", error.message ?: "Could not load repair diagnostics")
      }
    }
  }

  private fun formatSyncDebugLog(
    lastErrorAt: String?,
    lastErrorMessage: String,
    lastErrorStack: String,
  ): String {
    if (lastErrorAt == null && lastErrorMessage.isBlank()) {
      return "No sync errors recorded on this device."
    }

    return listOf(
        "Time: ${lastErrorAt?.let { formatDateTime(it) } ?: "Unknown"}",
        "Message: ${lastErrorMessage.ifBlank { "Sync failed" }}",
        lastErrorStack.takeIf { it.isNotBlank() }?.let { "\n$it" }.orEmpty(),
      )
      .filter { it.isNotBlank() }
      .joinToString("\n")
  }

  private fun formatAppDebugTitle(entries: List<DebugLogEntry>?): String =
    entries?.lastOrNull()?.at?.let { formatDateTime(it) } ?: "No diagnostic logs recorded"

  private fun formatAppDebugDetail(entries: List<DebugLogEntry>?): String =
    if (entries.isNullOrEmpty()) {
      "App, database, sync, and worker logs will appear here."
    } else {
      "${entries.size} entries saved locally"
    }

  private fun formatRepairDiagnosticsTitle(diagnostics: RepairDiagnostics?): String =
    when {
      diagnostics == null -> "Not checked yet"
      diagnostics.issueCount == 0 -> "No repair issues found"
      diagnostics.issueCount == 1 -> "1 repair issue found"
      else -> "${diagnostics.issueCount} repair issues found"
    }

  private fun formatRepairDiagnosticsDetail(diagnostics: RepairDiagnostics?): String =
    diagnostics?.checkedAt?.let { "Last checked ${formatDateTime(it)}" }
      ?: "Local sync, encryption, and recovery checks will appear here."

  private fun formatRepairDiagnosticsLog(diagnostics: RepairDiagnostics?): String =
    diagnostics?.entries?.joinToString("\n\n") {
      "[${it.status.uppercase()}] ${it.label}\n${it.detail}"
    } ?: "Repair diagnostics have not run yet."

  private suspend fun refreshRepairDiagnosticsNow() {
    val diagnostics = repository.loadRepairDiagnostics()
    repairDiagnosticsTitle = formatRepairDiagnosticsTitle(diagnostics)
    repairDiagnosticsDetail = formatRepairDiagnosticsDetail(diagnostics)
    repairDiagnosticsLog = formatRepairDiagnosticsLog(diagnostics)
    canResetPullCursor = diagnostics.canResetPullCursor
    canResetDeviceSync = diagnostics.canResetDeviceSync
  }

  private fun pluralizeSyncCount(value: Int, singular: String): String =
    "$value $singular${if (value == 1) "" else "s"}"

  private fun updateSyncProgress(progress: SyncProgress) {
    val (label, detail) =
      when (progress.phase) {
        SyncProgressPhase.PREPARING ->
          "Preparing sync" to "Checking local changes before the network pass"
        SyncProgressPhase.PUSHING -> {
          val detail =
            when {
              progress.total == 0 -> "No local changes to push"
              progress.pushed == 0 ->
                "Sending ${pluralizeSyncCount(progress.total, "local change")}"
              else -> "${progress.pushed} of ${progress.total} local changes pushed"
            }
          "Pushing local changes" to detail
        }
        SyncProgressPhase.PULLING -> {
          val detail =
            if (progress.pulled == 0) {
              "Checking for remote changes"
            } else {
              "${pluralizeSyncCount(progress.pulled, "remote change")} pulled${if (progress.hasMore) ", checking for more" else ""}"
            }
          "Pulling remote changes" to detail
        }
      }
    syncActivityLabel = label
    syncActivityDetail = detail
    syncMessage = label
  }

  fun deviceName(deviceId: String?): String =
    deviceId?.let { id -> devices.firstOrNull { it.id == id }?.name ?: id } ?: "Unknown device"

  fun selectNote(note: LocalNote) {
    gestureNoteOrderIds = emptyList()
    navigateTo("editor")
    scope.launch { openNote(note) }
  }

  private fun captureGestureNoteOrder() {
    val selectedId = selectedNote?.id ?: return
    val context =
      listOf(
          filterId,
          searchValue,
          noteSort,
          noteGroup,
          noteFilterNotebookIds.sorted().joinToString(","),
          noteFilterDateRanges.sorted().joinToString(","),
        )
        .joinToString("\u0000")
    if (context != gestureNoteOrderContext || selectedId !in gestureNoteOrderIds) {
      // The order on screen: grouping can rearrange the sorted notes.
      gestureNoteOrderIds = visibleGroups.flatMap { (_, group) -> group.map { it.id } }
      gestureNoteOrderContext = context
    }
  }

  fun navigateAdjacentNote(forward: Boolean) {
    if (adjacentNoteNavigationInProgress) return
    val selectedId = selectedNote?.id ?: return
    captureGestureNoteOrder()

    val visibleNotesById = visibleNotes.associateBy { it.id }
    val gestureOrderedNotes = gestureNoteOrderIds.mapNotNull(visibleNotesById::get)
    val selectedIndex = gestureOrderedNotes.indexOfFirst { it.id == selectedId }
    if (selectedIndex < 0) return
    val direction = if (forward) 1 else -1
    val note = gestureOrderedNotes.getOrNull(selectedIndex + direction) ?: return

    adjacentNoteNavigationInProgress = true
    navigateTo("editor")
    scope.launch {
      try {
        openNote(note)
      } finally {
        adjacentNoteNavigationInProgress = false
      }
    }
  }

  private suspend fun openNote(note: LocalNote) {
    flushPendingSave()
    val fullNote = repository.loadNote(note.id)
    // Typing can continue while the note loads: save that to the old note before replacing it.
    commitPendingSave()
    if (fullNote == null) {
      refresh()
      openDraftNote()
      return
    }
    editorSession += 1
    selectedNote = fullNote
    titleValue = fullNote.title
    bodyValue = fullNote.body
    resetHistory()
  }

  fun newNote() {
    navigateTo("editor")
    scope.launch {
      flushPendingSave()
      // A new note started inside a notebook belongs to it (draftNotebookId); only Trash, where
      // notes cannot be created, switches back to all notes.
      if (filterId == "trash") filterId = "all"
      commitPendingSave()
      openDraftNote()
    }
  }

  /**
   * Opens [note] (or a draft) in place of a note that was removed. Only stays in the editor if the
   * user was there: list and bulk actions must not jump away from the notes page.
   */
  private suspend fun replaceOpenNote(note: LocalNote?) {
    when {
      note == null -> openDraftNote()
      currentPage == "editor" -> selectNote(note)
      else -> openNote(note)
    }
  }

  fun openDraftNote() {
    saveJob?.cancel()
    saveJob = null
    editorSession += 1
    selectedNote = null
    titleValue = ""
    bodyValue = ""
    resetHistory()
  }

  private fun clearSensitiveWorkspace() {
    saveJob?.cancel()
    saveJob = null
    failedWrites.clear()
    // Results of writes still finishing belong to the cleared editor (see saveEditorNow).
    editorSession += 1
    notes = emptyList()
    notebooks = emptyList()
    trash = emptyList()
    conflicts = emptyList()
    selectedNote = null
    selectedNoteIds = emptySet()
    noteSelectionMode = false
    titleValue = ""
    bodyValue = ""
    filterId = "all"
    noteFilterNotebookIds = emptySet()
    noteFilterDateRanges = emptySet()
    pendingSyncCount = 0
    resetHistory()
  }

  fun updateEditor(field: String, value: String) {
    if (isLocking) return
    val normalizedField = if (field == "title") "title" else "body"
    if (normalizedField == "title" && titleValue == value) return
    if (normalizedField == "body" && bodyValue == value) return

    // Freeze the neighbors before autosave can move the edited note in date order.
    captureGestureNoteOrder()
    val before = titleValue to bodyValue
    if (normalizedField == "title") titleValue = value else bodyValue = value
    val now = SystemClock.uptimeMillis()
    val shouldCaptureUndo =
      undoStack.isEmpty() ||
        lastUndoSnapshotField != normalizedField ||
        now - lastUndoSnapshotAt >= UNDO_SNAPSHOT_INTERVAL_MS
    if (shouldCaptureUndo) {
      undoStack = (undoStack + before).takeLast(120)
      redoStack = emptyList()
      lastUndoSnapshotAt = now
      lastUndoSnapshotField = normalizedField
    } else if (redoStack.isNotEmpty()) {
      redoStack = emptyList()
    }
    scheduleSave()
  }

  fun undoEditor() {
    // Signing out: the last save is already taken; no change may follow it.
    if (isLocking) return
    val snapshot = undoStack.lastOrNull() ?: return
    redoStack = (redoStack + (titleValue to bodyValue)).takeLast(120)
    undoStack = undoStack.dropLast(1)
    titleValue = snapshot.first
    bodyValue = snapshot.second
    lastUndoSnapshotAt = SystemClock.uptimeMillis()
    lastUndoSnapshotField = ""
    scheduleSave()
  }

  fun redoEditor() {
    if (isLocking) return
    val snapshot = redoStack.lastOrNull() ?: return
    undoStack = (undoStack + (titleValue to bodyValue)).takeLast(120)
    redoStack = redoStack.dropLast(1)
    titleValue = snapshot.first
    bodyValue = snapshot.second
    lastUndoSnapshotAt = SystemClock.uptimeMillis()
    lastUndoSnapshotField = ""
    scheduleSave()
  }

  fun zoomEditor(direction: Int) {
    editorZoom = (editorZoom + direction * 0.1f).coerceIn(0.8f, 1.4f)
    repository.setEditorZoom(editorZoom)
  }

  fun setSort(sort: String) {
    noteSort = sort
    repository.setSort(sort)
  }

  fun setGroup(group: String) {
    noteGroup = group
    repository.setGroup(group)
  }

  fun toggleNoteFilterNotebook(notebookId: String) {
    val normalized = if (notebookId.isBlank()) NOTE_FILTER_UNFILED_ID else notebookId.trim()
    noteFilterNotebookIds =
      if (normalized in noteFilterNotebookIds) noteFilterNotebookIds - normalized
      else noteFilterNotebookIds + normalized
  }

  fun toggleNoteFilterDateRange(range: String) {
    if (range !in NOTE_DATE_FILTERS) return
    noteFilterDateRanges =
      if (range in noteFilterDateRanges) noteFilterDateRanges - range
      else noteFilterDateRanges + range
  }

  fun clearNoteFilters() {
    noteFilterNotebookIds = emptySet()
    noteFilterDateRanges = emptySet()
  }

  fun clearNotebookFilters() {
    noteFilterNotebookIds = emptySet()
  }

  fun clearDateFilters() {
    noteFilterDateRanges = emptySet()
  }

  fun toggleCompactView() {
    compactView = !compactView
    repository.setCompactView(compactView)
  }

  fun checkForUpdates() {
    repository.enqueueUpdateCheck()
    notify(
      "success",
      "Checking for updates",
      "author will notify you if a newer Android release is available.",
    )
  }

  fun setThemeChoice(value: String) {
    theme = value
    repository.setTheme(theme)
  }

  fun chooseEditorFont(value: String) {
    editorFont = value
    repository.setEditorFont(value)
  }

  fun adjustEditorTextSize(delta: Float) {
    editorTextSize = (editorTextSize + delta).coerceIn(14f, 22f)
    repository.setEditorTextSize(editorTextSize)
  }

  fun adjustEditorLineHeight(delta: Float) {
    editorLineHeight = (editorLineHeight + delta).coerceIn(1.35f, 2.1f)
    repository.setEditorLineHeight(editorLineHeight)
  }

  fun toggleSelection(note: LocalNote, selected: Boolean) {
    noteSelectionMode = true
    selectedNoteIds = if (selected) selectedNoteIds + note.id else selectedNoteIds - note.id
  }

  fun toggleAllVisible(selected: Boolean) {
    noteSelectionMode = true
    selectedNoteIds =
      if (selected) selectedNoteIds + visibleNotes.map { it.id }
      else selectedNoteIds - visibleNotes.map { it.id }.toSet()
  }

  fun clearSelection() {
    noteSelectionMode = false
    bulkMenuOpen = false
    selectedNoteIds = emptySet()
  }

  fun openNewNotebook(targetNoteIds: Set<String> = emptySet()) {
    newNotebookTargetNoteIds = targetNoteIds
    notebookNameValue = ""
    notebookError = ""
    newNotebookOpen = true
  }

  fun dismissNewNotebook() {
    newNotebookOpen = false
    newNotebookTargetNoteIds = emptySet()
    notebookNameValue = ""
    notebookError = ""
  }

  fun createNotebook() {
    val trimmed = notebookNameValue.trim()
    if (trimmed.isEmpty()) {
      notebookError = "Name required"
      notify("error", "Notebook name required", "Enter a name before creating a notebook.")
      return
    }
    if (notebookNameTaken(trimmed)) {
      notebookError = "Name already exists"
      notify("error", "Notebook already exists", "Use a different notebook name.")
      return
    }
    val creatingForAssignment = newNotebookTargetNoteIds.isNotEmpty()
    val targetNoteIds =
      newNotebookTargetNoteIds.ifEmpty {
        selectedNote?.takeIf { it.trashedAt == null }?.let { setOf(it.id) } ?: emptySet()
      }
    // The open draft, if any: it may get its first save while the notebook is being created.
    val draftSession = editorSession.takeIf { !creatingForAssignment && selectedNote == null }
    scope.launch {
      val notebook = repository.createNotebook(trimmed)
      if (notebook == null) {
        notebookError = "Name already exists"
        notify("error", "Notebook already exists", "Use a different notebook name.")
        return@launch
      }
      if (!creatingForAssignment) {
        filterId = notebook.id
      }
      // Like the open note, the draft that was open goes into the new notebook, even if the editor
      // moved on meanwhile: still unsaved and open, its next save files it there; saved already
      // (with the old notebook), it is assigned below.
      // The notebook exists now: the form closes even if filing fails (asking again would only say
      // it already exists).
      notebookNameValue = ""
      notebookError = ""
      newNotebookOpen = false
      newNotebookTargetNoteIds = emptySet()
      val failure = catchFailure {
        var draftNoteId: String? = null
        if (draftSession != null) {
          if (draftSession == editorSession) draftNotebook = draftSession to notebook.id
          flushPendingSave()
          draftNoteId = writeMutex.withLock { writtenDrafts[draftSession] }
        }
        (targetNoteIds + listOfNotNull(draftNoteId)).forEach { noteId ->
          val updated = repository.assignNoteToNotebook(noteId, notebook.id, true)
          // Gone or deleted meanwhile: nothing was filed.
          if (
            updated == null || updated.deletedAt != null || notebook.id !in noteNotebookIds(updated)
          ) {
            error("The note no longer exists.")
          }
          if (selectedNote?.id == noteId) selectedNote = updated
        }
      }
      failure?.let {
        notify(
          "error",
          "Notebook created, but the note was not added to it",
          it.message ?: "Try again.",
        )
      }
      refresh()
      scheduleSyncAfterLocalChange()
    }
  }

  fun startRename(notebook: LocalNotebook) {
    renamingNotebookId = notebook.id
    renameNotebookValue = notebook.name
    deletingNotebookId = null
    newNotebookOpen = false
  }

  fun submitRename(notebook: LocalNotebook) {
    val trimmed = renameNotebookValue.trim()
    if (trimmed.isEmpty()) return
    if (notebookNameTaken(trimmed, notebook.id)) {
      notify("error", "Notebook already exists", "Use a different notebook name.")
      return
    }
    scope.launch {
      val renamed = repository.renameNotebook(notebook.id, trimmed)
      if (renamed == null) return@launch
      renamingNotebookId = null
      refresh()
      scheduleSyncAfterLocalChange()
    }
  }

  private fun notebookNameTaken(name: String, excludeId: String? = null): Boolean {
    val normalized = normalizedNotebookName(name)
    return notebooks.any {
      it.deletedAt == null && it.id != excludeId && normalizedNotebookName(it.name) == normalized
    }
  }

  fun confirmDeleteNotebook(notebook: LocalNotebook) {
    scope.launch {
      repository.deleteNotebook(notebook.id)
      if (filterId == notebook.id) filterId = "all"
      noteFilterNotebookIds = noteFilterNotebookIds - notebook.id
      deletingNotebookId = null
      refresh()
      selectedNote?.takeIf { noteNotebookIds(it).contains(notebook.id) }?.let { openDraftNote() }
      scheduleSyncAfterLocalChange()
    }
  }

  fun assignNotebook(note: LocalNote, notebookId: String?) {
    scope.launch {
      val assigned = notebookId != null && !noteNotebookIds(note).contains(notebookId)
      val updated = repository.assignNoteToNotebook(note.id, notebookId, assigned)
      if (selectedNote?.id == note.id) selectedNote = updated
      refresh()
      scheduleSyncAfterLocalChange()
    }
  }

  fun assignNotebookForSelected(notebookId: String?) {
    scope.launch {
      val active = selectedNotes.filter { it.trashedAt == null }
      val assigned = notebookId != null && !active.all { noteNotebookIds(it).contains(notebookId) }
      active.forEach { repository.assignNoteToNotebook(it.id, notebookId, assigned) }
      refresh()
      scheduleSyncAfterLocalChange()
    }
  }

  fun toggleFavorite(note: LocalNote) {
    if (note.trashedAt != null) return
    scope.launch {
      flushPendingSave()
      val updated = repository.setNoteFavorite(note.id, !note.isFavorite)
      if (selectedNote?.id == note.id) selectedNote = updated
      refresh()
      scheduleSyncAfterLocalChange()
    }
  }

  fun setSelectedFavorite(favorite: Boolean) {
    val targets = selectedNotes.filter { it.trashedAt == null }
    if (targets.isEmpty()) return
    scope.launch {
      flushPendingSave()
      targets.forEach { repository.setNoteFavorite(it.id, favorite) }
      refresh()
      scheduleSyncAfterLocalChange()
    }
  }

  fun trashNote(note: LocalNote) {
    scope.launch {
      val reopenNoteId = note.id.takeIf { currentPage == "editor" && selectedNote?.id == it }
      flushPendingSave()
      val trashedAt = repository.moveNoteToTrash(note.id)
      refresh()
      if (selectedNote?.id == note.id) replaceOpenNote(notes.firstOrNull { it.id != note.id })
      // Null: already trashed elsewhere, nothing for this Undo to reverse.
      if (trashedAt != null) notifyNotesMovedToTrash(mapOf(note.id to trashedAt), reopenNoteId)
      scheduleSyncAfterLocalChange()
    }
  }

  fun restoreNote(note: LocalNote) {
    scope.launch {
      repository.restoreNote(note.id)
      filterId = "all"
      refresh()
      notes.firstOrNull { it.id == note.id }?.let(::selectNote)
      scheduleSyncAfterLocalChange()
    }
  }

  // Both capture the trash revision the user sees: only that is deleted on confirm, so a note
  // restored (or trashed again) while the dialog is open is kept.
  fun requestDeleteNotePermanently(note: LocalNote) {
    val trashedAt = note.trashedAt ?: return
    confirmRequest =
      ConfirmRequest(
        title = "Delete note permanently?",
        message = "“${noteDisplayTitle(note)}” will be deleted. This cannot be undone.",
        confirmLabel = "Delete",
      ) {
        deleteNotePermanently(note, trashedAt)
      }
  }

  fun requestDeleteSelectedPermanently() {
    val shown = selectedNotes.mapNotNull { note -> note.trashedAt?.let { note.id to it } }.toMap()
    if (shown.isEmpty()) return
    val count = shown.size
    confirmRequest =
      ConfirmRequest(
        title = if (count == 1) "Delete note permanently?" else "Delete $count notes permanently?",
        message = "This cannot be undone.",
        confirmLabel = "Delete",
      ) {
        deleteSelectedPermanently(shown)
      }
  }

  fun answerConfirm(confirmed: Boolean) {
    val request = confirmRequest ?: return
    confirmRequest = null
    if (confirmed) request.onConfirm()
  }

  fun deleteNotePermanently(note: LocalNote, expectedTrashedAt: String) {
    scope.launch {
      flushPendingSave()
      val deletingOpenNote = selectedNote?.id == note.id
      // Restored or trashed again while the dialog was open: nothing changes.
      if (!repository.deleteNotePermanently(note.id, expectedTrashedAt)) {
        refresh()
        return@launch
      }
      selectedNoteIds = selectedNoteIds - note.id
      refresh()
      if (deletingOpenNote)
        replaceOpenNote(if (filterId == "trash") trash.firstOrNull() else notes.firstOrNull())
      scheduleSyncAfterLocalChange()
    }
  }

  fun trashSelected() {
    val targets = selectedNotes.filter { it.trashedAt == null }
    if (targets.isEmpty()) return
    scope.launch {
      // Undo reopens the note that was open, not simply the first of the batch.
      val reopenNoteId =
        selectedNote?.id?.takeIf { id -> currentPage == "editor" && targets.any { it.id == id } }
      flushPendingSave()
      val targetIds = targets.map { it.id }.toSet()
      // Only the notes this call moved: one already trashed elsewhere is not offered for Undo.
      val trashedAt = mutableMapOf<String, String>()
      // A failed write is reported, and does not hide the notes already moved (or their Undo).
      val failure = catchFailure {
        targets.forEach { note ->
          repository.moveNoteToTrash(note.id)?.let { trashedAt[note.id] = it }
        }
      }
      selectedNoteIds = selectedNoteIds - targetIds
      if (selectedNoteIds.isEmpty()) noteSelectionMode = false
      refresh()
      notifyNotesMovedToTrash(trashedAt, reopenNoteId?.takeIf { it in trashedAt })
      failure?.let { notify("error", "Could not move to Trash", it.message ?: "Try again.") }
      // The open note is in the Trash now, not kept live by a failed write.
      if (selectedNote?.id in targetIds && notes.none { it.id == selectedNote?.id }) {
        replaceOpenNote(notes.firstOrNull { it.id !in targetIds })
      }
      scheduleSyncAfterLocalChange()
    }
  }

  fun restoreSelected() {
    val targets = selectedNotes.filter { it.trashedAt != null }
    if (targets.isEmpty()) return
    scope.launch {
      val targetIds = targets.map { it.id }.toSet()
      targets.forEach { repository.restoreNote(it.id) }
      selectedNoteIds = selectedNoteIds - targetIds
      if (selectedNoteIds.isEmpty()) noteSelectionMode = false
      filterId = "all"
      refresh()
      targets.firstOrNull()?.let { target ->
        notes.firstOrNull { it.id == target.id }?.let { replaceOpenNote(it) }
      }
      scheduleSyncAfterLocalChange()
    }
  }

  /**
   * Deletes the notes in [confirmed] (id → the trashedAt the user confirmed), not the selection at
   * the time of the call: it can change while the dialog is open.
   */
  fun deleteSelectedPermanently(confirmed: Map<String, String>) {
    if (confirmed.isEmpty()) return
    scope.launch {
      flushPendingSave()
      // Taken before refresh(), which clears selectedNote once its note is gone.
      val openNoteId = selectedNote?.id
      val deletedIds = mutableSetOf<String>()
      val failure = catchFailure {
        confirmed.forEach { (id, expected) ->
          if (repository.deleteNotePermanently(id, expected)) deletedIds += id
        }
      }
      selectedNoteIds = selectedNoteIds - deletedIds
      if (selectedNoteIds.isEmpty()) noteSelectionMode = false
      refresh()
      failure?.let { notify("error", "Could not delete notes", it.message ?: "Try again.") }
      if (openNoteId in deletedIds) {
        replaceOpenNote(if (filterId == "trash") trash.firstOrNull() else notes.firstOrNull())
      }
      scheduleSyncAfterLocalChange()
    }
  }

  fun submitLogin() {
    val username = loginUsernameValue.trim()
    val password = loginPasswordValue
    val hasPassword = password.isNotBlank()
    val canUseDeviceOtpLogin = authMode == "signin" && !hasPassword && deviceOtpLoginAvailable
    if (username.isEmpty()) {
      showLoginError("Username required")
      return
    }
    if (!hasPassword && authMode == "signup") {
      showLoginError("Password required")
      return
    }
    if (authMode == "signup" && !passwordMeetsMinimumLength(password)) {
      showLoginError("Password must be at least $MIN_PASSWORD_LENGTH characters")
      return
    }
    if (!hasPassword && !canUseDeviceOtpLogin) {
      showLoginError(
        if (authMode == "signin" && repository.hasStoredEncryptionKeyMaterial()) {
          "Password required to restore encrypted sync on this device"
        } else {
          "Password required on first login for this device"
        }
      )
      return
    }
    if (canUseDeviceOtpLogin && loginTotpCodeValue.isBlank()) {
      showLoginError("2FA code required")
      return
    }
    if (authMode == "signup" && password != signupConfirmPasswordValue) {
      showLoginError("Passwords do not match")
      return
    }
    if (authMode == "signup" && !signupEnabled) {
      showLoginError("Signup is disabled")
      return
    }
    if (authMode == "signup" && signupEmailRequired && signupEmailValue.isBlank()) {
      showLoginError("Email required")
      return
    }
    if (authMode == "signup" && signupInvitationValue.isBlank()) {
      showLoginError("Invitation code required")
      return
    }
    scope.launch {
      isLoggingIn = true
      loginError = ""
      try {
        val wasSignup = authMode == "signup"
        val previousUsername =
          repository.getStoredSession()?.user?.username
            ?: repository.getLoginHint().ifBlank { null }
        val response =
          if (wasSignup) {
            repository.signup(username, signupEmailValue, signupInvitationValue, password)
          } else {
            repository.login(username, password, loginTotpCodeValue.trim().ifBlank { null })
          }
        val workspaceCleared =
          try {
            repository.prepareLocalWorkspaceForAccount(response.user.username, previousUsername)
          } catch (error: Throwable) {
            runCatching { repository.logout(response.token) }
            throw error
          }
        val adoptionPreviousUsername = if (workspaceCleared) null else previousUsername
        try {
          repository.assertLocalWorkspaceCanUseAccount(
            response.user.username,
            adoptionPreviousUsername,
          )
        } catch (error: Throwable) {
          runCatching { repository.logout(response.token) }
          throw error
        }
        if (hasPassword) {
          repository.rememberPasswordAndAdopt(
            response.user.username,
            password,
            adoptionPreviousUsername,
            response.encryptionKeyMaterial,
          )
        } else {
          repository.adoptWithStoredKey(response.user.username, adoptionPreviousUsername)
        }
        repository.setStoredSession(
          StoredSession(response.token, response.user, response.expiresAt)
        )
        applyAccount(
          response.user,
          listOf(
            TrustedAuthDevice(
              deviceId = response.device.id,
              deviceName = response.device.name,
              createdAt = "",
              lastUsedAt = "",
              current = true,
            )
          ),
        )
        deviceOtpLoginAvailable = repository.canUseTrustedDeviceLogin()
        loginOpen = false
        hasToken = true
        if (
          wasSignup &&
            !response.recoveryCode.isNullOrBlank() &&
            !response.recoveryKitJson.isNullOrBlank()
        ) {
          showSignupRecoveryPrompt(response.recoveryCode, response.recoveryKitJson)
        }
        authMode = "signin"
        loginPasswordValue = ""
        loginTotpCodeValue = ""
        signupEmailValue = ""
        signupInvitationValue = ""
        signupConfirmPasswordValue = ""
        syncMessage = "Signed in"
        notify(
          "success",
          if (wasSignup) "Account created" else "Signed in",
          "Syncing local and remote notes.",
        )
        refreshAccount()
        syncNow()
      } catch (error: Throwable) {
        loginError = error.message ?: "Login failed"
        syncMessage = loginError
        notify("error", "Sign-in failed", loginError)
      } finally {
        isLoggingIn = false
      }
    }
  }

  private fun showLoginError(message: String) {
    loginError = message
    notify("error", "Sign-in failed", message)
  }

  fun syncNow() {
    scope.launch { syncNowAndWait() }
  }

  /** Runs a sync now and returns when it has finished (or did not start). */
  private suspend fun syncNowAndWait() {
    if (isArchiveBusy) {
      syncQueued = true
      syncMessage = "Sync paused during import/export"
      return
    }
    val token = repository.getStoredSession()?.token
    hasToken = token != null
    if (token == null) return
    if (isSyncing) {
      syncQueued = true
      return
    }
    if (!repository.hasUsableStoredEncryptionKeyMaterial()) {
      repository.recordSyncError(
        IllegalStateException("Sign in again to sync encrypted notes"),
        "Sync",
      )
      refresh()
      expireSession("Sign in again to sync encrypted notes")
      return
    }
    isSyncing = true
    updateSyncProgress(SyncProgress(SyncProgressPhase.PREPARING))
    var syncCompleted = false
    // Signed out (and maybe into another account) while this pass ran: its progress, results and
    // errors belong to the old session.
    val generation = sessionGeneration
    val stale = { generation != sessionGeneration }
    try {
      // An edit that cannot be stored fails the sync rather than report "Local changes saved".
      flushPendingSaveOrThrow()
      if (stale()) return
      val result =
        repository.runSync(token) { progress ->
          withContext(Dispatchers.Main) { if (!stale()) updateSyncProgress(progress) }
        }
      if (stale()) return
      lastSyncRejection = ""
      val unsyncableMessage =
        when {
          result.unsyncable == 1 -> "1 change can't sync"
          result.unsyncable > 1 -> "${result.unsyncable} changes can't sync"
          else -> ""
        }
      syncMessage =
        if (result.conflicts > 0) {
          "${result.conflicts} conflicts"
        } else {
          unsyncableMessage.ifEmpty { "Local changes saved" }
        }
      if (result.unsyncable > 0 && result.unsyncable != unsyncableCount) {
        notify("error", "Some changes are too large to sync", UNSYNCABLE_DETAIL)
      }
      unsyncableCount = result.unsyncable
      refresh()
      try {
        val remote = repository.loadSyncStatus(token)
        if (stale()) return
        remoteSyncEnabled = remote.enabled
        remoteSyncState = remote.state
        remoteSyncError = remote.lastError ?: ""
        if (!remote.lastError.isNullOrBlank()) {
          repository.recordSyncError(IllegalStateException(remote.lastError), "Remote worker")
          refresh()
        }
      } catch (error: AuthException) {
        if (stale()) return
        repository.recordSyncError(error, "Remote worker status")
        refresh()
        expireSession(error.message ?: "Sign-in expired")
        return
      } catch (error: Throwable) {
        if (stale()) return
        repository.recordSyncError(error, "Remote worker status")
        refresh()
        remoteSyncEnabled = true
        remoteSyncState = "error"
        remoteSyncError = error.message ?: "Could not check remote worker"
      }
      runCatching { refreshServerConfigNow() }
        .onFailure { serverConfigError = it.message ?: "Could not reach sync API" }
      syncCompleted = true
      completedSyncs += 1
    } catch (error: CancellationException) {
      throw error
    } catch (error: AuthException) {
      if (stale()) return
      refresh()
      expireSession(error.message ?: "Sign-in expired")
    } catch (error: Throwable) {
      if (stale()) return
      refresh()
      syncMessage = error.message ?: "Sync failed"
      if (error is SyncHttpException && error.status == 429) {
        // Rate limited: retry quietly once the server's limit window has passed.
        retrySyncJob?.cancel()
        retrySyncJob =
          scope.launch {
            delay(RATE_LIMITED_RETRY_MS)
            retrySyncJob = null
            syncNow()
          }
      } else if (error is SyncHttpException && error.status in REJECTED_SYNC_STATUSES) {
        if (lastSyncRejection != syncMessage) notify("error", "Sync failed", syncMessage)
        lastSyncRejection = syncMessage
      } else {
        notify("error", "Sync failed", syncMessage)
      }
    } finally {
      isSyncing = false
      syncActivityLabel = ""
      syncActivityDetail = ""
      // Records too large to push stay pending and must not re-trigger syncs on their own.
      val shouldSyncAgain = syncCompleted && (syncQueued || pendingSyncCount > unsyncableCount)
      syncQueued = false
      if (shouldSyncAgain) scheduleSyncAfterLocalChange()
    }
  }

  fun saveAccountProfile() {
    val token = repository.getStoredSession()?.token ?: return
    scope.launch {
      try {
        val response = repository.updateAccount(token, accountEmail.ifBlank { null })
        val session = repository.getStoredSession()
        if (session != null) repository.setStoredSession(session.copy(user = response.user))
        applyAccount(response.user, response.trustedDevices)
        accountProfileEditing = false
        accountPanel = null
        accountMessage = "Email saved"
        notify("success", "Email saved")
      } catch (error: Throwable) {
        accountError = error.message ?: "Could not save email"
        notify("error", "Email not saved", accountError)
      }
    }
  }

  fun updateProfileImage(uri: Uri, resolver: ContentResolver) {
    val token = repository.getStoredSession()?.token ?: return
    if (isProfileImageBusy) return
    scope.launch {
      isProfileImageBusy = true
      accountError = ""
      accountMessage = ""
      try {
        val profileImage = withContext(Dispatchers.IO) { prepareProfileImage(uri, resolver) }
        saveProfileImage(token, profileImage)
        accountMessage = "Profile picture saved"
        notify("success", accountMessage)
      } catch (error: Throwable) {
        accountError = error.message ?: "Could not update profile picture"
        notify("error", "Profile picture not saved", accountError)
      } finally {
        isProfileImageBusy = false
      }
    }
  }

  fun removeProfileImage() {
    val token = repository.getStoredSession()?.token ?: return
    if (isProfileImageBusy) return
    scope.launch {
      isProfileImageBusy = true
      accountError = ""
      accountMessage = ""
      try {
        saveProfileImage(token, null)
        accountMessage = "Profile picture removed"
        notify("success", accountMessage)
      } catch (error: Throwable) {
        accountError = error.message ?: "Could not remove profile picture"
        notify("error", "Profile picture not removed", accountError)
      } finally {
        isProfileImageBusy = false
      }
    }
  }

  private suspend fun saveProfileImage(token: String, profileImage: String?) {
    val response = repository.updateProfileImage(token, profileImage)
    val session = repository.getStoredSession()
    if (session != null) repository.setStoredSession(session.copy(user = response.user))
    applyAccount(response.user, response.trustedDevices)
  }

  fun startDeviceNameEdit() {
    deviceNameEditing = true
    deviceNameValue = currentDeviceName
    deviceNameError = ""
    accountMessage = ""
  }

  fun cancelDeviceNameEdit() {
    deviceNameEditing = false
    deviceNameValue = currentDeviceName
    deviceNameError = ""
  }

  fun saveDeviceName() {
    if (deviceNameValue.isBlank()) {
      deviceNameError = "Device name required"
      notify("error", "Device name required")
      return
    }
    scope.launch {
      try {
        val device = repository.renameCurrentDevice(deviceNameValue)
        currentDeviceName = device.name
        deviceNameValue = device.name
        accountTrustedDevices =
          accountTrustedDevices.map {
            if (it.deviceId == device.id) it.copy(deviceName = device.name) else it
          }
        accountPanel = null
        deviceNameEditing = false
        deviceNameError = ""
        accountMessage = "Device name saved"
        refresh()
        notify("success", "Device name saved")
        if (hasToken) syncNow()
      } catch (error: Throwable) {
        deviceNameError = error.message ?: "Could not save device name"
        notify("error", "Device name not saved", deviceNameError)
      }
    }
  }

  fun revokeTrustedDevice(deviceId: String) {
    val token = repository.getStoredSession()?.token ?: return
    scope.launch {
      try {
        val response = repository.revokeTrustedDevice(token, deviceId)
        val session = repository.getStoredSession()
        if (session != null) repository.setStoredSession(session.copy(user = response.user))
        applyAccount(response.user, response.trustedDevices)
        deviceOtpLoginAvailable =
          response.trustedDevices.any { it.current } && repository.canUseTrustedDeviceLogin()
        accountMessage = "Trusted device removed"
        notify("success", "Trusted device removed")
      } catch (error: Throwable) {
        accountError = error.message ?: "Could not remove trusted device"
        notify("error", "Trusted device not removed", accountError)
      }
    }
  }

  fun refreshAccount() {
    val token = repository.getStoredSession()?.token ?: return
    val generation = sessionGeneration
    scope.launch {
      try {
        val response = repository.loadAccount(token)
        // Signed out (or into another account) while the request was running.
        if (generation != sessionGeneration) return@launch
        val session = repository.getStoredSession()
        if (session != null) repository.setStoredSession(session.copy(user = response.user))
        applyAccount(response.user, response.trustedDevices)
        deviceOtpLoginAvailable =
          response.trustedDevices.any { it.current } && repository.canUseTrustedDeviceLogin()
      } catch (error: CancellationException) {
        throw error
      } catch (error: AuthException) {
        if (generation != sessionGeneration) return@launch
        repository.recordSyncError(error, "Account refresh")
        expireSession(error.message ?: "Sign-in expired")
      } catch (error: Throwable) {
        repository.recordSyncError(error, "Account refresh")
      }
    }
  }

  fun startTotpEdit() {
    val token = repository.getStoredSession()?.token ?: return
    accountTotpEditing = true
    accountProfileEditing = false
    accountPasswordEditing = false
    accountDeleteEditing = false
    accountTotpCodeValue = ""
    accountTotpPasswordValue = ""
    accountError = ""
    accountMessage = ""
    if (accountTwoFactorEnabled) {
      accountTotpSecret = ""
      accountTotpUrl = ""
      return
    }
    scope.launch {
      try {
        val setup = repository.setupTotp(token)
        accountTotpSecret = setup.secret
        accountTotpUrl = setup.otpauthUrl
      } catch (error: Throwable) {
        accountError = error.message ?: "Could not start 2FA setup"
        notify("error", "2FA setup failed", accountError)
        accountTotpEditing = false
      }
    }
  }

  fun cancelTotpEdit() {
    accountTotpEditing = false
    accountTotpSecret = ""
    accountTotpUrl = ""
    accountTotpCodeValue = ""
    accountTotpPasswordValue = ""
    accountError = ""
  }

  fun saveTotp() {
    val token = repository.getStoredSession()?.token ?: return
    if (accountTotpPasswordValue.isBlank()) {
      accountError = "Current password required"
      notify("error", "Current password required")
      return
    }
    if (accountTotpCodeValue.isBlank()) {
      accountError = "2FA code required"
      notify("error", "2FA code required")
      return
    }
    if (!accountTwoFactorEnabled && accountTotpSecret.isBlank()) {
      accountError = "2FA setup not ready"
      notify("error", "2FA setup not ready")
      return
    }
    scope.launch {
      try {
        val response =
          if (accountTwoFactorEnabled) {
            repository.disableTotp(token, accountTotpPasswordValue, accountTotpCodeValue)
          } else {
            repository.enableTotp(
              token,
              accountTotpPasswordValue,
              accountTotpSecret,
              accountTotpCodeValue,
            )
          }
        applyAccount(response.user, response.trustedDevices)
        clearLocalSession("2FA changed. Sign in again to keep syncing.", openLogin = true)
        loginUsernameValue = response.user.username
        notify("success", "2FA changed", "Sign in again to keep syncing.")
      } catch (error: Throwable) {
        accountError = error.message ?: "Could not update 2FA"
        notify("error", "2FA not changed", accountError)
      }
    }
  }

  fun createReplacementRecoveryKit() {
    val token = repository.getStoredSession()?.token ?: return
    val password = recoveryPasswordValue
    if (password.isBlank()) {
      accountError = "Enter your password to create a recovery kit"
      return
    }
    if (isRecoveryKitBusy) return
    isRecoveryKitBusy = true
    val generation = sessionGeneration
    scope.launch {
      try {
        val kit = repository.createReplacementRecoveryKit(token, password)
        // Signed out meanwhile: the kit belongs to the old session; do not show it.
        if (generation != sessionGeneration) return@launch
        closeAccountPanel()
        // The same prompt as after sign-up: shows the code and saves the kit file.
        showSignupRecoveryPrompt(kit.recoveryCode, kit.recoveryKitJson)
      } catch (error: CancellationException) {
        throw error
      } catch (error: Throwable) {
        if (generation != sessionGeneration) return@launch
        // The server answers 409 when the password proof or the expected keyring does not match;
        // its wording is about the protocol, not the user. Same text as the web app.
        accountError =
          if (error is SyncHttpException && error.status == 409) {
            "Wrong password, or your account changed on another device. Try again."
          } else {
            error.message ?: "Could not create recovery kit"
          }
        notify("error", "Recovery kit failed", accountError)
      } finally {
        isRecoveryKitBusy = false
      }
    }
  }

  fun changePassword() {
    val token = repository.getStoredSession()?.token ?: return
    if (currentPasswordValue.isBlank()) {
      accountError = "Current password required"
      notify("error", "Current password required")
      return
    }
    if (newPasswordValue.isBlank()) {
      accountError = "New password required"
      notify("error", "New password required")
      return
    }
    if (!passwordMeetsMinimumLength(newPasswordValue)) {
      accountError = "New password must be at least $MIN_PASSWORD_LENGTH characters"
      notify("error", accountError)
      return
    }
    if (newPasswordValue != confirmPasswordValue) {
      accountError = "Passwords do not match"
      notify("error", "Passwords do not match")
      return
    }
    scope.launch {
      try {
        val response = repository.changePassword(token, currentPasswordValue, newPasswordValue)
        applyAccount(response.user, response.trustedDevices)
        hasToken = repository.getStoredSession() != null
        currentPasswordValue = ""
        newPasswordValue = ""
        confirmPasswordValue = ""
        accountPasswordEditing = false
        accountPanel = null
        accountMessage = "Password changed"
        syncMessage = "Local changes saved"
        refresh()
        notify("success", "Password changed", "Your encrypted notes stayed on the same data key.")
      } catch (error: Throwable) {
        accountError = error.message ?: "Could not change password"
        val syncIncomplete = accountError.startsWith("Password changed, but")
        if (syncIncomplete) {
          val storedSession = repository.getStoredSession()
          hasToken = storedSession != null
          storedSession?.user?.let { applyUser(it) }
          currentPasswordValue = ""
          newPasswordValue = ""
          confirmPasswordValue = ""
          accountPasswordEditing = false
          syncMessage = "Password changed; sync retry needed"
          refresh()
        }
        notify(
          "error",
          if (syncIncomplete) "Password sync incomplete" else "Password not changed",
          accountError,
        )
      }
    }
  }

  fun logout() {
    if (isLocking) return
    // A new recovery kit may already be saved on the server: signing out now would drop the only
    // copy of its code.
    if (isRecoveryKitBusy) {
      notify("info", "Creating a recovery kit", "Sign out once it is ready.")
      return
    }
    val token = repository.getStoredSession()?.token
    // Before anything else: no edit can arrive after the final save below is taken.
    isLocking = true
    scope.launch {
      try {
        // Save the last edit with the account key before it is cleared, then lock and tell the
        // server (best effort). If it cannot be saved, stay signed in rather than lose it.
        try {
          flushPendingSaveOrThrow()
        } catch (error: CancellationException) {
          throw error
        } catch (error: Throwable) {
          notify(
            "error",
            "Sign-out cancelled",
            "Your last edit could not be saved: ${error.message ?: "unknown error"}",
          )
          return@launch
        }
        clearSensitiveWorkspace()
        clearLocalSession(
          "Signed out and locked",
          openLogin = true,
          clearEncryptionKeyMaterial = true,
        )
        if (token != null) runCatching { repository.logout(token) }
        notify("info", "Signed out and locked", "Sign in to unlock notes on this device.")
      } finally {
        isLocking = false
      }
    }
  }

  fun deleteAccount() {
    val token = repository.getStoredSession()?.token ?: return
    if (deletePasswordValue.isBlank()) {
      accountError = "Password required to delete account"
      notify("error", "Password required to delete account")
      return
    }
    scope.launch {
      try {
        flushPendingSave()
        repository.deleteAccount(token, deletePasswordValue)
        clearLocalSession("Account deleted", clearEncryptionKeyMaterial = true)
        refresh()
        openDraftNote()
        notify("info", "Account deleted")
      } catch (error: Throwable) {
        accountError = error.message ?: "Could not delete account"
        notify("error", "Account not deleted", accountError)
      }
    }
  }

  fun resolveConflict(choice: String) {
    val conflict = conflicts.firstOrNull() ?: return
    scope.launch {
      repository.resolveConflict(conflict.id, choice)
      refresh()
      syncNow()
    }
  }

  fun prepareMarkdownExport(notebookIds: Set<String>?) {
    scope.launch {
      // The last edit (e.g. a draft's first save) counts for the check below, and must be in the
      // export.
      catchFailure { flushPendingSaveOrThrow() }
        ?.let {
          notify("error", "Export failed", "Your last edit could not be saved: ${it.message}")
          return@launch
        }
      // A retried save (e.g. a draft's first) is stored but not yet in the lists.
      refresh()
      if (notebookIds != null && notesForMarkdownExport(notes + trash, notebookIds).isEmpty()) {
        notify("info", "No notes to export", "Selected notebooks do not contain notes.")
        return@launch
      }
      isArchiveBusy = true
      try {
        // Stored, not kept in memory: the export finishes even if the app restarts while the
        // picker is open.
        repository.setPendingMarkdownExport(notebookIds?.toSet())
        documentRequest =
          DocumentRequest(DocumentPicker.MarkdownExport, repository.markdownExportFileName())
      } catch (error: Throwable) {
        notify("error", "Export failed", error.message ?: "Could not export notes")
      } finally {
        isArchiveBusy = false
      }
    }
  }

  fun showSignupRecoveryPrompt(recoveryCode: String, recoveryKitText: String) {
    if (recoveryCode.isBlank() || recoveryKitText.isBlank()) return
    signupRecoveryCodeValue = recoveryCode
    signupRecoveryKitText = recoveryKitText
    signupRecoveryCodeVisible = true
    signupRecoverySaved = false
    signupRecoveryMessage = ""
    signupRecoveryOpen = true
  }

  fun completeSignupRecoveryPrompt() {
    if (!signupRecoverySaved) return
    signupRecoveryOpen = false
    signupRecoveryCodeValue = ""
    signupRecoveryKitText = ""
    signupRecoveryCodeVisible = true
    signupRecoverySaved = false
    signupRecoveryMessage = ""
    preparedSignupRecoveryKit = null
  }

  fun prepareSignupRecoveryKitSave() {
    val kit = signupRecoveryKitText
    if (kit.isBlank()) return
    preparedSignupRecoveryKit = kit.toByteArray(Charsets.UTF_8)
    signupRecoveryMessage = "Recovery kit ready"
    documentRequest = DocumentRequest(DocumentPicker.RecoveryKit, recoveryKitFileName())
  }

  // Files are opened with "wt": plain "w" does not truncate on many document providers, so
  // saving over a larger existing file would leave its old tail behind (corrupt ZIP/JSON).
  fun completeSignupRecoveryKitSave(uri: Uri?, resolver: ContentResolver) {
    val bytes = preparedSignupRecoveryKit
    preparedSignupRecoveryKit = null
    if (uri == null) return
    if (bytes == null) {
      // The app was restarted while the file picker was open; the kit is no longer in memory.
      discardInterruptedDocument(uri, resolver, "Recovery kit not saved")
      return
    }
    scope.launch {
      runCatching {
          withContext(Dispatchers.IO) {
            resolver.openOutputStream(uri, "wt")?.use { it.write(bytes) }
              ?: error("Could not open the selected file")
          }
        }
        .onSuccess {
          signupRecoveryMessage = "Recovery kit saved"
          notify("success", "Recovery kit saved")
        }
        .onFailure {
          signupRecoveryMessage = it.message ?: "Could not save recovery kit"
          notify("error", "Recovery kit failed", signupRecoveryMessage)
        }
    }
  }

  fun completeMarkdownExport(uri: Uri?, resolver: ContentResolver) {
    val (pending, notebookIds) = repository.takePendingMarkdownExport()
    if (!pending) {
      if (uri != null) discardInterruptedDocument(uri, resolver, "Export not saved")
      return
    }
    if (uri == null) return
    scope.launch {
      isArchiveBusy = true
      runCatching {
          // An edit saved while the picker was open (e.g. on leaving the app) must be in the ZIP.
          flushPendingSaveOrThrow()
          resolver.openOutputStream(uri, "wt")?.use {
            repository.exportMarkdownZipTo(it, notebookIds)
          } ?: error("Could not open export destination")
        }
        .onSuccess { notify("success", "Export complete", "Markdown ZIP saved.") }
        .onFailure { notify("error", "Export failed", it.message ?: "Could not write file") }
      isArchiveBusy = false
    }
  }

  fun importMarkdownUris(uris: List<Uri>, resolver: ContentResolver) {
    if (uris.isEmpty()) return
    scope.launch {
      isArchiveBusy = true
      try {
        var totalBytes = 0L
        val unreadable = mutableListOf<String>()
        // Provider queries and reads can be slow (cloud documents): keep them off the UI thread.
        val files =
          withContext(Dispatchers.IO) {
            uris.mapNotNull { uri ->
              val name = displayName(uri, resolver)
              val declaredSize = contentSize(uri, resolver)
              if (declaredSize != null && declaredSize > MAX_MARKDOWN_IMPORT_FILE_BYTES) {
                error("$name is too large to import")
              }
              if (
                declaredSize != null && totalBytes + declaredSize > MAX_MARKDOWN_IMPORT_TOTAL_BYTES
              ) {
                error("Markdown import is too large")
              }
              val remainingBytes = MAX_MARKDOWN_IMPORT_TOTAL_BYTES - totalBytes
              if (remainingBytes <= 0) error("Markdown import is too large")
              val bounded =
                resolver.openInputStream(uri)?.use {
                  readBoundedUtf8(it, minOf(MAX_MARKDOWN_IMPORT_FILE_BYTES, remainingBytes))
                }
              if (bounded == null) {
                unreadable += name
                return@mapNotNull null
              }
              totalBytes += bounded.byteCount
              MarkdownInputFile(name, importPath(uri, name), bounded.text)
            }
          }
        val result = repository.importMarkdownFiles(files)
        val unreadableText =
          if (unreadable.isEmpty()) "" else ". Could not open ${unreadable.joinToString(", ")}"
        importBanner = result.summary() + unreadableText
        notify(if (unreadable.isEmpty()) "success" else "info", "Import succeeded", importBanner)
        refresh()
        result.noteIds.firstOrNull()?.let { id ->
          notes.firstOrNull { it.id == id }?.let(::selectNote)
        }
        scheduleSyncAfterLocalChange()
      } catch (error: Throwable) {
        importBanner = error.message ?: "Import failed"
        notify("error", "Import failed", importBanner)
      } finally {
        isArchiveBusy = false
      }
    }
  }

  private fun scheduleSave() {
    if (selectedNote?.trashedAt != null) return
    editorChanges.incrementAndGet()
    draftNotebookId()
    saveJob?.cancel()
    selectedNote?.let { selectedNote = it.copy(title = titleValue.trim(), syncStatus = "pending") }
    saveJob =
      scope.launch {
        delay(120)
        saveJob = null
        saveEditorNow()
      }
  }

  // Takes a still-pending (debounced) save now, before the editor switches to another note, and
  // queues it without waiting.
  private fun commitPendingSave() {
    if (saveJob == null) return
    saveJob?.cancel()
    saveJob = null
    if (selectedNote?.trashedAt != null) return
    val pending = startEditorWrite(currentEditorWrite())
    val generation = sessionGeneration
    scope.launch {
      try {
        // Signed out meanwhile: the decrypted note must not reappear in the cleared workspace.
        pending
          .await()
          ?.takeIf { generation == sessionGeneration }
          ?.let {
            mergeSavedNote(it)
            scheduleSyncAfterLocalChange()
          }
      } catch (error: CancellationException) {
        throw error
      } catch (error: Throwable) {
        notifySaveFailed(error)
      }
    }
  }

  private suspend fun flushPendingSave() {
    if (saveJob != null) {
      saveJob?.cancel()
      saveJob = null
      saveEditorNow()
    }
    // Every write already started (debounced or committed on a note switch) must land before
    // callers
    // read notes back from the database (exports, sync). They run on writerScope, never on the
    // caller, so this cannot wait on itself.
    writesInFlight.toList().forEach { it.join() }
  }

  // Like flushPendingSave, but the latest text of every note must be stored: retries writes that
  // failed and throws if one fails again.
  private suspend fun flushPendingSaveOrThrow() {
    flushPendingSave()
    failedWrites.values
      .sortedBy { it.session }
      .forEach { startEditorWrite(it, retry = true).await() }
  }

  private data class EditorWrite(
    val session: Int,
    val noteId: String?,
    val title: String,
    val body: String,
    val notebookId: String?,
  ) {
    // The note this write belongs to; a draft has none until its first write creates it.
    val key: String
      get() = noteId ?: "draft:$session"
  }

  private fun currentEditorWrite() =
    EditorWrite(editorSession, selectedNote?.id, titleValue, bodyValue, draftNotebookId())

  // retry: a write from failedWrites, which runs only if it is still the newest failed write of its
  // note when its turn comes (a newer write of that note may have been queued before it).
  private fun startEditorWrite(write: EditorWrite, retry: Boolean = false) =
    writerScope
      .async { persistEditorWrite(write, retry) }
      .also { job ->
        writesInFlight += job
        job.invokeOnCompletion { cause ->
          writesInFlight -= job
          if (cause != null && cause !is CancellationException) {
            runCatching {
              repository.recordDebugLog(
                "error",
                "App",
                "Note save failed",
                cause.stackTraceToString(),
              )
            }
          }
        }
      }

  // Checks, writes and records the outcome under writeMutex, which writes take in capture order:
  // an older write's outcome can never land after a newer one's.
  private suspend fun persistEditorWrite(write: EditorWrite, retry: Boolean): LocalNote? =
    writeMutex.withLock {
      if (retry && failedWrites[write.key] !== write) return@withLock null
      try {
        writeEditorText(write).also {
          editorChanges.incrementAndGet()
          failedWrites.remove(write.key)
          // One session edits one note: its draft's older failures are superseded too.
          failedWrites.remove("draft:${write.session}")
        }
      } catch (error: Throwable) {
        if (error !is CancellationException) failedWrites[write.key] = write
        throw error
      }
    }

  // Guarded by writeMutex (see persistEditorWrite).
  private suspend fun writeEditorText(write: EditorWrite): LocalNote? {
    val noteId = (write.noteId ?: writtenDrafts[write.session])?.let { replacedNoteIds[it] ?: it }
    val hasText = write.title.isNotBlank() || write.body.isNotBlank()
    return when {
      noteId != null ->
        repository.updateNoteContent(noteId, write.title, write.body)
          // Deleted elsewhere (e.g. by a sync) while open here: keep the text as a new note.
          ?: if (hasText) {
            repository.createBlankNote(write.title, write.body, write.notebookId).also {
              replacedNoteIds[noteId] = it.id
            }
          } else {
            null
          }
      hasText ->
        repository.createBlankNote(write.title, write.body, write.notebookId).also {
          writtenDrafts[write.session] = it.id
        }
      else -> null
    }
  }

  private suspend fun saveEditorNow() {
    val current = selectedNote
    val generation = sessionGeneration
    val write = currentEditorWrite()
    val pending = startEditorWrite(write)
    val saved =
      try {
        pending.await()
      } catch (error: CancellationException) {
        throw error
      } catch (error: Throwable) {
        notifySaveFailed(error)
        return
      }
    // Signed out meanwhile: the decrypted note must not reappear in the cleared workspace.
    if (generation != sessionGeneration) return
    if (saved != null) {
      if (write.noteId != null && saved.id != write.noteId && selectedNote?.id == write.noteId) {
        notify("info", "Note was deleted elsewhere", "Your text was kept as a new note.")
      }
      // The editor may have moved to another note while this write ran.
      if (write.session == editorSession) selectedNote = saved
      mergeSavedNote(saved)
      if (saved.syncStatus == "pending") pendingSyncCount = maxOf(pendingSyncCount, 1)
      scheduleSyncAfterLocalChange()
    } else if (current != null) {
      refresh()
      scheduleSyncAfterLocalChange()
    }
  }

  // Runs [block] and returns its failure instead of throwing it (an uncaught one would crash the
  // app); cancellation still propagates.
  private inline fun catchFailure(block: () -> Unit): Throwable? =
    try {
      block()
      null
    } catch (error: CancellationException) {
      throw error
    } catch (error: Throwable) {
      error
    }

  // The text stays in failedWrites: the next edit of that note, sign-out or closing retries it.
  private fun notifySaveFailed(error: Throwable) {
    notify("error", "Could not save note", error.message ?: "Your text is still open here.")
  }

  private fun mergeSavedNote(note: LocalNote) {
    if (note.deletedAt != null) {
      notes = notes.filterNot { it.id == note.id }
      trash = trash.filterNot { it.id == note.id }
      return
    }
    if (note.trashedAt != null) {
      notes = notes.filterNot { it.id == note.id }
      trash =
        (listOf(note) + trash.filterNot { it.id == note.id }).sortedByDescending {
          it.trashedAt ?: ""
        }
    } else {
      trash = trash.filterNot { it.id == note.id }
      notes =
        (listOf(note) + notes.filterNot { it.id == note.id }).sortedByDescending { it.updatedAt }
    }
  }

  // The notebook shown when the first text was typed into this editor session (scheduleSave runs
  // on every input): a draft stays there even if the list switches to another notebook before the
  // first save.
  private fun draftNotebookId(): String? {
    draftNotebook
      ?.takeIf { it.first == editorSession }
      ?.let {
        return it.second
      }
    return filterNotebookId().also { draftNotebook = editorSession to it }
  }

  private fun filterNotebookId(): String? =
    if (filterId in setOf("all", NOTE_FILTER_FAVORITES_ID, "unfiled", "trash")) null else filterId

  private fun resetHistory() {
    undoStack = emptyList()
    redoStack = emptyList()
    lastUndoSnapshotAt = 0L
    lastUndoSnapshotField = ""
  }

  private fun scheduleSyncAfterLocalChange() {
    if (!hasToken) return
    if (isArchiveBusy) {
      syncQueued = true
      return
    }
    repository.enqueueBackgroundSync()
    if (isSyncing) {
      syncQueued = true
      return
    }
    // A rate-limit retry is already scheduled; it will push this change too.
    if (retrySyncJob?.isActive == true) return
    // Debounce: each change moves the sync later, but never past the max wait.
    val now = System.nanoTime() / 1_000_000
    val waitStartedAt = autoSyncWaitStartedAt.takeIf { autoSyncJob?.isActive == true } ?: now
    autoSyncWaitStartedAt = waitStartedAt
    val delayMs =
      minOf(AUTO_SYNC_DELAY_MS, waitStartedAt + AUTO_SYNC_MAX_WAIT_MS - now).coerceAtLeast(0L)
    autoSyncJob?.cancel()
    autoSyncJob =
      scope.launch {
        delay(delayMs)
        autoSyncJob = null
        autoSyncWaitStartedAt = null
        syncNow()
      }
  }

  /** Saves pending edits and syncs in the background when the app leaves the foreground. */
  fun onAppBackgrounded() {
    scope.launch {
      flushPendingSave()
      if (hasToken && pendingSyncCount > 0) repository.enqueueImmediateBackgroundSync()
    }
  }

  private suspend fun resumeSession(token: String) {
    if (!repository.hasUsableStoredEncryptionKeyMaterial()) {
      expireSession("Sign in again to sync encrypted notes")
      return
    }
    val generation = sessionGeneration
    try {
      val (user, expiresAt) = repository.validateSession(token)
      // Signed out while validating: do not bring the old session back.
      if (generation != sessionGeneration) return
      repository.setStoredSession(StoredSession(token, user, expiresAt))
      applyUser(user)
      hasToken = true
      refreshAccount()
      syncNow()
    } catch (error: CancellationException) {
      throw error
    } catch (error: AuthException) {
      if (generation != sessionGeneration) return
      repository.recordSyncError(error, "Session resume")
      refresh()
      expireSession(error.message ?: "Sign-in expired")
    } catch (error: Throwable) {
      if (generation != sessionGeneration) return
      repository.recordSyncError(error, "Session resume")
      refresh()
      syncMessage = error.message ?: "Sync failed"
    }
  }

  private fun applyUser(user: AuthUser) {
    accountUsername = user.username
    accountEmail = user.email ?: ""
    accountDisplayName = user.displayName ?: ""
    accountProfileImage = user.profileImage ?: ""
    accountTwoFactorEnabled = user.twoFactorEnabled
  }

  private fun applyAccount(user: AuthUser, trustedDevices: List<TrustedAuthDevice>) {
    applyUser(user)
    accountTrustedDevices = trustedDevices
  }

  private fun expireSession(message: String) {
    clearLocalSession(message, openLogin = true)
    notify("error", "Session ended", message)
  }

  private fun clearLocalSession(
    message: String,
    openLogin: Boolean = false,
    clearEncryptionKeyMaterial: Boolean = false,
  ) {
    sessionGeneration += 1
    repository.clearStoredSession(clearEncryptionKeyMaterial)
    hasToken = false
    accountUsername = ""
    accountEmail = ""
    accountDisplayName = ""
    accountProfileImage = ""
    isProfileImageBusy = false
    accountTwoFactorEnabled = false
    accountTrustedDevices = emptyList()
    accountMessage = message
    accountError = ""
    signupRecoveryOpen = false
    signupRecoveryCodeValue = ""
    signupRecoveryKitText = ""
    signupRecoveryCodeVisible = true
    signupRecoverySaved = false
    signupRecoveryMessage = ""
    preparedSignupRecoveryKit = null
    accountPanel = null
    recoveryPasswordValue = ""
    accountProfileEditing = false
    accountPasswordEditing = false
    accountTotpEditing = false
    accountDeleteEditing = false
    accountTotpSecret = ""
    accountTotpUrl = ""
    accountTotpCodeValue = ""
    accountTotpPasswordValue = ""
    deviceNameEditing = false
    deviceNameError = ""
    loginUsernameValue = repository.getLoginHint()
    deviceOtpLoginAvailable = false
    loginPasswordValue = ""
    loginTotpCodeValue = ""
    signupEmailValue = ""
    signupInvitationValue = ""
    signupConfirmPasswordValue = ""
    loginOpen = openLogin
    if (openLogin) refreshDeviceOtpLoginAvailability()
    syncMessage = if (message.isBlank()) "Sign in to sync" else message
    remoteSyncEnabled = false
    remoteSyncState = "unknown"
    remoteSyncError = ""
    syncQueued = false
    unsyncableCount = 0
    lastSyncRejection = ""
    autoSyncJob?.cancel()
    autoSyncJob = null
    retrySyncJob?.cancel()
    retrySyncJob = null
  }

  fun saveApiBaseUrl() {
    val normalized = apiBaseUrl.trim().trimEnd('/')
    if (!isHttpApiUrl(normalized)) {
      notify("error", "Invalid API URL", "Use the author HTTP API URL, not a database URL.")
      return
    }
    val previous = repository.getApiBaseUrl().trim().trimEnd('/')
    val changed = normalized != previous
    apiBaseUrl = normalized
    repository.setApiBaseUrl(normalized)
    if (changed && hasToken) {
      clearLocalSession("Sign in to sync with this server.", openLogin = true)
    }
    notify("info", "API URL saved", normalized)
    refreshServerConfig(showNotification = true)
  }

  fun useBuildApiBaseUrl() {
    apiBaseUrl = BuildConfig.DEFAULT_API_BASE_URL
    saveApiBaseUrl()
  }

  fun refreshServerConfig(showNotification: Boolean = false) {
    scope.launch {
      try {
        refreshServerConfigNow()
        if (showNotification) notify("success", "Server config loaded", serverApiBaseUrl)
      } catch (error: Throwable) {
        val message = error.message ?: "Could not reach sync API"
        serverConfigError = message
        if (showNotification) notify("error", "Server config failed", message)
      }
    }
  }

  private suspend fun refreshServerConfigNow() {
    val config = repository.loadServerConfig()
    serverApiBaseUrl = config.apiBaseUrl
    serverRemoteDatabaseConfigured = config.remoteDatabaseConfigured
    serverRemoteSyncEnabled = config.remoteSyncEnabled
    signupEnabled = config.signupEnabled
    signupEmailRequired = config.signupEmailRequired
    if (!signupEnabled && authMode == "signup") {
      authMode = "signin"
      signupEmailValue = ""
      signupInvitationValue = ""
      signupConfirmPasswordValue = ""
    }
    serverConfigError = ""
  }

  private fun isHttpApiUrl(value: String): Boolean =
    runCatching { java.net.URL(value) }
      .getOrNull()
      ?.let { parsed ->
        parsed.protocol in setOf("http", "https") && !parsed.host.isNullOrBlank()
      } == true

  fun dismissNotification(id: String) {
    notifications = notifications.filterNot { it.id == id }
    notificationActions = notificationActions - id
  }

  fun runNotificationAction(id: String) {
    val action = notificationActions[id] ?: return
    dismissNotification(id)
    action()
  }

  private fun notify(
    kind: String,
    title: String,
    message: String = "",
    actionLabel: String = "",
    action: (() -> Unit)? = null,
  ) {
    val id = java.util.UUID.randomUUID().toString()
    val next = notifications.takeLast(2) + AppNotification(id, kind, title, message, actionLabel)
    val nextIds = next.map { it.id }.toSet()
    notificationActions = notificationActions.filterKeys { it in nextIds }
    if (action != null) notificationActions = notificationActions + (id to action)
    notifications = next
    scope.launch {
      // Leave time to reach an action such as Undo.
      delay(if (kind == "error" || action != null) 7000 else 4200)
      dismissNotification(id)
    }
  }

  // trashedAt comes from each trash write and identifies that operation, so Undo only reverses
  // it, not a later trash of the same note.
  private fun notifyNotesMovedToTrash(trashedAt: Map<String, String>, reopenNoteId: String?) {
    val ids = trashedAt.keys
    if (ids.isEmpty()) return
    notify(
      "info",
      if (ids.size == 1) "Moved to Trash" else "${ids.size} notes moved to Trash",
      actionLabel = "Undo",
    ) {
      restoreTrashedNotes(trashedAt, reopenNoteId)
    }
  }

  private fun restoreTrashedNotes(trashedAt: Map<String, String>, reopenNoteId: String?) {
    if (trashedAt.isEmpty()) return
    scope.launch {
      val restoredIds = mutableListOf<String>()
      try {
        // The repository compares against the stored record, so a later trash of the same note
        // (e.g. from a sync) is never reversed by this Undo.
        trashedAt.forEach { (id, at) -> if (repository.restoreNote(id, at)) restoredIds += id }
      } catch (error: CancellationException) {
        throw error
      } catch (error: Throwable) {
        // Notes restored so far stay restored; Retry skips them and restores the rest.
        notify(
          "error",
          "Undo failed",
          error.message ?: "Some notes are still in Trash",
          actionLabel = "Retry",
        ) {
          restoreTrashedNotes(trashedAt, reopenNoteId)
        }
      }
      if (restoredIds.isEmpty()) {
        refresh()
        return@launch
      }
      selectedNoteIds = selectedNoteIds - restoredIds.toSet()
      filterId = "all"
      refresh()
      reopenNoteId
        ?.takeIf { it in restoredIds }
        ?.let { id -> notes.firstOrNull { it.id == id }?.let(::selectNote) }
      scheduleSyncAfterLocalChange()
    }
  }

  private fun discardInterruptedDocument(uri: Uri, resolver: ContentResolver, title: String) {
    scope.launch {
      withContext(Dispatchers.IO) {
        runCatching { DocumentsContract.deleteDocument(resolver, uri) }
      }
      notify("error", title, "The app was restarted while choosing the file. Try again.")
    }
  }

  private fun displayName(uri: Uri, resolver: ContentResolver): String {
    val fromCursor =
      resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) cursor.getString(0) else null
      }
    return fromCursor ?: uri.lastPathSegment?.substringAfterLast('/') ?: "note.md"
  }

  private fun contentSize(uri: Uri, resolver: ContentResolver): Long? {
    val fromCursor =
      resolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getLong(0) else null
      }
    return fromCursor?.takeIf { it >= 0 }
  }

  private fun importPath(uri: Uri, displayName: String): String {
    val candidates =
      listOfNotNull(
        runCatching { DocumentsContract.getDocumentId(uri) }.getOrNull(),
        uri.path,
        uri.lastPathSegment,
      )
    return candidates
      .asSequence()
      .map { Uri.decode(it) ?: it }
      .map { it.substringAfter("/document/", it).substringAfter(':', it) }
      .map { it.replace('\\', '/').trim('/') }
      .firstOrNull { it.endsWith(displayName) } ?: displayName
  }

  private fun recoveryKitFileName(): String =
    "author-recovery-kit-${java.time.Instant.now().toString().take(10)}.json"

  // ---------------------------------------------------------------------------
  // Manuscript export (see docs/manuscript-export.md; mirrors the web client).

  var manuscriptNotebookId by mutableStateOf<String?>(null)
    private set

  var manuscriptOptions by mutableStateOf(ManuscriptOptions())
    private set

  var manuscriptStage by mutableStateOf(ManuscriptStage.IDLE)
    private set

  /** The export the user started (for its button's progress indicator). */
  var manuscriptAction by mutableStateOf<ManuscriptAction?>(null)
    private set

  val manuscriptBusy: Boolean
    get() = manuscriptStage != ManuscriptStage.IDLE

  /** Changes whenever the export dialog opens or closes; closing cancels pending work. */
  private var manuscriptSession = 0
  private var preparedManuscriptDocx: PreparedManuscriptDocx? = null

  val manuscriptNotebook: LocalNotebook?
    get() = notebooks.firstOrNull { it.id == manuscriptNotebookId && it.deletedAt == null }

  fun notebookNoteCount(notebookId: String): Int = notes.count { notebookId in noteNotebookIds(it) }

  fun notebookWordCount(notebookId: String): Int =
    notes
      .filter { notebookId in noteNotebookIds(it) }
      .sumOf { countWords("${it.title} ${it.body}") }

  /** Unresolved conflicts on the export notebook or its notes. */
  val manuscriptConflictCount: Int
    get() {
      val notebookId = manuscriptNotebookId ?: return 0
      val noteIds = notes.filter { notebookId in noteNotebookIds(it) }.map { it.id }.toSet()
      return conflicts.count { conflict ->
        conflict.status == "pending" &&
          if (conflict.entityType == "note") conflict.entityId in noteIds
          else conflict.entityId == notebookId
      }
    }

  val manuscriptOffline: Boolean
    get() = hasToken && !repository.isNetworkAvailable()

  fun openManuscriptExport(notebook: LocalNotebook) {
    manuscriptOptions = repository.getManuscriptOptions().copy(header = notebook.name)
    manuscriptSession += 1
    manuscriptNotebookId = notebook.id
  }

  fun closeManuscriptExport() {
    if (manuscriptNotebookId == null) return
    manuscriptSession += 1
    manuscriptNotebookId = null
    preparedManuscriptDocx = null
  }

  fun updateManuscriptOptions(options: ManuscriptOptions) {
    manuscriptOptions = options
    repository.setManuscriptOptions(options)
  }

  /** Pushes and pulls first so other devices' edits are included; capped, never cancelled. */
  private suspend fun syncForExport(): ExportSyncResult {
    if (repository.getStoredSession() == null) return ExportSyncResult.LOCAL_ONLY
    if (!repository.isNetworkAvailable()) return ExportSyncResult.OFFLINE
    val deadline = System.currentTimeMillis() + EXPORT_SYNC_TIMEOUT_MS
    // A sync already running may have started before the latest edits.
    while (isSyncing && System.currentTimeMillis() < deadline) delay(100)
    if (isSyncing) return ExportSyncResult.FAILED
    val before = completedSyncs
    val job = scope.launch { syncNowAndWait() }
    withTimeoutOrNull((deadline - System.currentTimeMillis()).coerceAtLeast(0)) { job.join() }
    return if (completedSyncs > before) ExportSyncResult.SYNCED else ExportSyncResult.FAILED
  }

  private suspend fun compileManuscript(notebookId: String): Manuscript {
    // The editor may still hold unsaved text from the last few hundred ms; it must be in the
    // export.
    flushPendingSaveOrThrow()
    val (title, sourceNotes) = repository.loadNotebookManuscriptSource(notebookId)
    val manuscript = buildManuscript(title, sourceNotes, manuscriptOptions)
    if (manuscript.sections.isEmpty()) error("This notebook has no notes to export")
    return manuscript
  }

  private fun runManuscriptAction(
    kind: ManuscriptAction,
    action: suspend (Manuscript, stillOpen: () -> Boolean, synced: ExportSyncResult) -> Unit,
  ) {
    if (manuscriptBusy || isArchiveBusy) return
    val notebookId = manuscriptNotebookId ?: return
    val session = manuscriptSession
    val stillOpen = { manuscriptSession == session }
    scope.launch {
      manuscriptAction = kind
      manuscriptStage = ManuscriptStage.SYNCING
      try {
        val synced = syncForExport()
        if (!stillOpen()) return@launch
        manuscriptStage = ManuscriptStage.PREPARING
        val manuscript = compileManuscript(notebookId)
        if (stillOpen()) action(manuscript, stillOpen, synced)
      } catch (error: CancellationException) {
        throw error
      } catch (error: Throwable) {
        notify("error", "Manuscript export failed", error.message ?: "Could not export manuscript")
      } finally {
        manuscriptStage = ManuscriptStage.IDLE
        manuscriptAction = null
      }
    }
  }

  /** Syncs and compiles, then asks the UI to pick where to save the DOCX. */
  fun prepareManuscriptDocx() {
    val notebookId = manuscriptNotebookId ?: return
    runManuscriptAction(ManuscriptAction.DOCX) { manuscript, _, synced ->
      preparedManuscriptDocx = PreparedManuscriptDocx(manuscript, synced)
      repository.setPendingManuscriptDocx(notebookId, manuscriptOptions)
      documentRequest =
        DocumentRequest(DocumentPicker.ManuscriptDocx, manuscriptFileName(manuscript.title, "docx"))
    }
  }

  fun completeManuscriptDocx(uri: Uri?, resolver: ContentResolver) {
    val prepared = preparedManuscriptDocx
    preparedManuscriptDocx = null
    val pending = repository.takePendingManuscriptDocx()
    if (uri == null || (prepared == null && pending == null)) return
    scope.launch {
      runCatching {
          // After the app process was restarted while the picker was open, rebuild the manuscript
          // from the stored request (from this device's copy).
          val manuscript =
            prepared?.manuscript
              ?: pending!!.let { (notebookId, options) ->
                val (title, sourceNotes) = repository.loadNotebookManuscriptSource(notebookId)
                buildManuscript(title, sourceNotes, options)
              }
          if (manuscript.sections.isEmpty()) error("This notebook has no notes to export")
          withContext(Dispatchers.IO) {
            resolver.openOutputStream(uri, "wt")?.use {
              writeManuscriptDocx(manuscript, nowIso(), it)
            } ?: error("Could not open export destination")
          }
          manuscript
        }
        .onSuccess { manuscript ->
          val fileName = manuscriptFileName(manuscript.title, "docx")
          closeManuscriptExport()
          val notice = prepared?.let { exportSyncNotice(it.synced) }.orEmpty()
          notify(
            "success",
            "Manuscript exported",
            if (notice.isEmpty()) fileName else "$fileName. $notice",
          )
        }
        .onFailure { error ->
          // Do not leave the empty file the picker created behind.
          runCatching { DocumentsContract.deleteDocument(resolver, uri) }
          notify("error", "Manuscript export failed", error.message ?: "Could not write file")
        }
    }
  }

  /** Syncs, lays out the pages and opens the system print dialog (which can save a PDF). */
  fun printManuscript(context: Context) {
    runManuscriptAction(ManuscriptAction.PRINT) { manuscript, stillOpen, synced ->
      val rendered =
        withContext(Dispatchers.Default) { ManuscriptPdfRenderer(context).render(manuscript) }
      if (!stillOpen()) return@runManuscriptAction
      closeManuscriptExport()
      val notice = exportSyncNotice(synced)
      if (notice.isNotEmpty()) notify("info", "Printing this device's copy", notice)
      printRenderedManuscript(context, rendered, manuscript.options.pageSize)
    }
  }
}

enum class ManuscriptAction {
  PRINT,
  DOCX,
}

enum class ManuscriptStage {
  IDLE,
  SYNCING,
  PREPARING,
}

/** How an export's data relates to other devices. */
enum class ExportSyncResult {
  LOCAL_ONLY,
  SYNCED,
  OFFLINE,
  FAILED,
}

/** Why an export may not include other devices' latest changes. */
fun exportSyncNotice(result: ExportSyncResult): String =
  when (result) {
    ExportSyncResult.OFFLINE -> "Offline, so this device's copy was exported."
    ExportSyncResult.FAILED -> "Sync didn't finish, so this device's copy was exported."
    else -> ""
  }

private class PreparedManuscriptDocx(val manuscript: Manuscript, val synced: ExportSyncResult)

// Exports sync first; past this, they use this device's copy.
private const val EXPORT_SYNC_TIMEOUT_MS = 20_000L
private const val CLOSE_SAVE_TIMEOUT_MS = 10_000L

data class ConfirmRequest(
  val title: String,
  val message: String,
  val confirmLabel: String,
  val onConfirm: () -> Unit,
)

enum class DocumentPicker {
  MarkdownExport,
  RecoveryKit,
  ManuscriptDocx,
}

data class DocumentRequest(val picker: DocumentPicker, val fileName: String)
