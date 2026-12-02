package com.author.core

import android.app.KeyguardManager
import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import androidx.annotation.VisibleForTesting
import androidx.core.content.edit
import com.author.BuildConfig
import com.author.UpdateCheckWorker
import java.io.OutputStream
import java.security.MessageDigest
import java.security.SecureRandom
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

private const val DEVICE_KEY = "author-device-id"
private const val DEVICE_TRUST_SECRET_KEY = "author-device-trust-secret-v1"
private const val TOKEN_KEY = "author-token"
private const val USERNAME_KEY = "author-username"
private const val LAST_USERNAME_KEY = "author-last-username"
private const val EMAIL_KEY = "author-email"
private const val DISPLAY_NAME_KEY = "author-display-name"
private const val PROFILE_IMAGE_KEY = "author-profile-image"
private const val TWO_FACTOR_KEY = "author-two-factor-enabled"
private const val SESSION_EXPIRES_KEY = "author-session-expires-at"
private const val THEME_KEY = "author-theme"
private const val SORT_KEY = "author-sort"
private const val GROUP_KEY = "author-note-group"
private const val COMPACT_VIEW_KEY = "author-compact-view"
private const val EDITOR_ZOOM_KEY = "author-editor-zoom"
private const val EDITOR_FONT_KEY = "author-editor-font"
private const val MANUSCRIPT_EXPORT_KEY = "author-manuscript-export"
private const val PENDING_MANUSCRIPT_DOCX_KEY = "author-pending-manuscript-docx"
private const val PENDING_MARKDOWN_EXPORT_KEY = "author-pending-markdown-export"
private const val EDITOR_TEXT_SIZE_KEY = "author-editor-text-size"
private const val EDITOR_LINE_HEIGHT_KEY = "author-editor-line-height"
private const val API_BASE_URL_KEY = "author-api-base-url"
private const val APP_LOCK_ENABLED_KEY = "author-app-lock-enabled-v1"
private const val LOCAL_WORKSPACE_OWNER_KEY = "localWorkspaceOwner"
private const val ENCRYPTION_AUDIT_VERSION_KEY = "localEncryptionAuditVersion"
private const val ENCRYPTION_AUDIT_VERSION = "keyring-aes:v7"
private const val LAST_SYNC_ERROR_AT_KEY = "lastSyncErrorAt"
private const val LAST_SYNC_ERROR_SOURCE_KEY = "lastSyncErrorSource"
private const val LAST_SYNC_ERROR_MESSAGE_KEY = "lastSyncErrorMessage"
private const val LAST_SYNC_ERROR_STACK_KEY = "lastSyncErrorStack"
private const val LAST_PUSHED_DEVICE_SIGNATURE_KEY = "lastPushedDeviceSignature"
private const val LAST_PULL_CURSOR_RESET_KEY = "lastPullCursorResetAt"
// Push rejections (see pushRejectionScope) keep the rejected changes pending and still let sync
// pull, then the most relevant rejection is reported. A rejection that hits every request (for
// example a proxy upload limit below the server's) stops pushing after a few requests.
private const val MAX_REJECTED_PUSH_BATCHES = 3
private const val PULL_BATCH_SIZE = 1000
private val syncMutex = Mutex()
private val VALID_SYNC_STATUSES = setOf("synced", "pending", "conflict", "deleted")
private val THEMES =
  setOf(
    "system",
    "light",
    "light-mint",
    "light-rose",
    "light-lavender",
    "dark",
    "dark-mint",
    "dark-rose",
    "dark-lavender",
  )
private const val DEFAULT_EDITOR_FONT = "dm-sans"
private val FONTS = setOf(DEFAULT_EDITOR_FONT, "newsreader", "system-sans", "system-serif", "mono")
private val GROUPS = setOf("smart", "month", "year", "none")

class NotesRepository(context: Context) : AutoCloseable {
  private val appContext = context.applicationContext
  private val prefs: SharedPreferences =
    appContext.getSharedPreferences("author", Context.MODE_PRIVATE)
  private val securePrefs = SecurePreferenceStore(prefs)
  private val crypto = NoteCrypto(prefs, securePrefs)
  private val syncClient = SyncClient { getApiBaseUrl() }
  private val random = SecureRandom()
  private val dbUseLock = Any()
  @Volatile private var closed = false
  @Volatile private var dbHandle: NotesDatabase? = null

  private val db: NotesDatabase
    get() =
      if (closed) {
        throw CancellationException("Repository closed")
      } else
        dbHandle
          ?: synchronized(this) { dbHandle ?: NotesDatabase(appContext).also { dbHandle = it } }

  private inline fun <T> withOpenDatabase(block: () -> T): T =
    synchronized(dbUseLock) {
      if (closed) throw CancellationException("Repository closed")
      block()
    }

  fun getTheme(): String {
    val stored = prefs.getString(THEME_KEY, null)
    return if (stored in THEMES) stored ?: "system" else "system"
  }

  fun setTheme(theme: String) {
    prefs.edit { putString(THEME_KEY, if (theme in THEMES) theme else "system") }
  }

  fun getSort(): String = prefs.getString(SORT_KEY, "date-desc") ?: "date-desc"

  fun setSort(sort: String) {
    prefs.edit { putString(SORT_KEY, sort) }
  }

  fun getGroup(): String {
    val stored = prefs.getString(GROUP_KEY, null)
    return if (stored in GROUPS) stored ?: "smart" else "smart"
  }

  fun setGroup(group: String) {
    prefs.edit { putString(GROUP_KEY, if (group in GROUPS) group else "smart") }
  }

  fun getCompactView(): Boolean = prefs.getBoolean(COMPACT_VIEW_KEY, false)

  fun setCompactView(value: Boolean) {
    prefs.edit { putBoolean(COMPACT_VIEW_KEY, value) }
  }

  fun getEditorZoom(): Float = prefs.getFloat(EDITOR_ZOOM_KEY, 1f).coerceIn(0.8f, 1.4f)

  fun setEditorZoom(value: Float) {
    prefs.edit { putFloat(EDITOR_ZOOM_KEY, value.coerceIn(0.8f, 1.4f)) }
  }

  fun getEditorFont(): String {
    val stored = prefs.getString(EDITOR_FONT_KEY, null)
    // Removed fonts (Figtree and its older "kedebideri" id) fall back to the default.
    return if (stored in FONTS) stored ?: DEFAULT_EDITOR_FONT else DEFAULT_EDITOR_FONT
  }

  fun setEditorFont(value: String) {
    prefs.edit { putString(EDITOR_FONT_KEY, if (value in FONTS) value else DEFAULT_EDITOR_FONT) }
  }

  fun isNetworkAvailable(): Boolean {
    val connectivity =
      appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? android.net.ConnectivityManager
        ?: return true
    val capabilities =
      connectivity.getNetworkCapabilities(connectivity.activeNetwork) ?: return false
    return capabilities.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET)
  }

  /** Last-used export layout on this device; the header follows the notebook. */
  fun getManuscriptOptions(): ManuscriptOptions {
    val defaults = ManuscriptOptions()
    val stored =
      runCatching { JSONObject(prefs.getString(MANUSCRIPT_EXPORT_KEY, null) ?: "{}") }.getOrNull()
        ?: return defaults
    return ManuscriptOptions(
      preset = ManuscriptPreset.fromId(stored.optString("preset")) ?: defaults.preset,
      order = ManuscriptOrder.fromId(stored.optString("order")) ?: defaults.order,
      pageSize = ManuscriptPageSize.fromId(stored.optString("pageSize")) ?: defaults.pageSize,
      pageNumbers = stored.optBooleanOrNull("pageNumbers") ?: defaults.pageNumbers,
      titlePage = stored.optBooleanOrNull("titlePage") ?: defaults.titlePage,
    )
  }

  fun setManuscriptOptions(options: ManuscriptOptions) {
    val json =
      JSONObject()
        .put("preset", options.preset.id)
        .put("order", options.order.id)
        .put("pageSize", options.pageSize.id)
        .put("pageNumbers", options.pageNumbers)
        .put("titlePage", options.titlePage)
    prefs.edit { putString(MANUSCRIPT_EXPORT_KEY, json.toString()) }
  }

  /**
   * A DOCX export waiting for the system file picker. Stored so the file can still be written if
   * the activity is recreated (rotation) or the process is killed while the picker is open.
   */
  fun setPendingManuscriptDocx(notebookId: String, options: ManuscriptOptions) {
    val json =
      JSONObject()
        .put("notebookId", notebookId)
        .put("preset", options.preset.id)
        .put("order", options.order.id)
        .put("pageSize", options.pageSize.id)
        .put("header", options.header)
        .put("pageNumbers", options.pageNumbers)
        .put("titlePage", options.titlePage)
    prefs.edit { putString(PENDING_MANUSCRIPT_DOCX_KEY, json.toString()) }
  }

  /**
   * Remembers a Markdown export while the file picker is open, so it can finish after the app was
   * restarted. Only the (non-sensitive) notebook scope is stored; null means all notes.
   */
  fun setPendingMarkdownExport(notebookIds: Set<String>?) {
    val json =
      JSONObject()
        .put("all", notebookIds == null)
        .put("notebookIds", JSONArray(notebookIds.orEmpty()))
    prefs.edit { putString(PENDING_MARKDOWN_EXPORT_KEY, json.toString()) }
  }

  /** Returns and clears the pending Markdown export: Pair(true, null) means all notes. */
  fun takePendingMarkdownExport(): Pair<Boolean, Set<String>?> {
    val raw = prefs.getString(PENDING_MARKDOWN_EXPORT_KEY, null) ?: return false to null
    prefs.edit { remove(PENDING_MARKDOWN_EXPORT_KEY) }
    val stored = runCatching { JSONObject(raw) }.getOrNull() ?: return false to null
    if (stored.optBoolean("all")) return true to null
    val ids = stored.optJSONArray("notebookIds") ?: return false to null
    return true to (0 until ids.length()).map { ids.getString(it) }.toSet()
  }

  /** Returns and clears the pending DOCX export, if any. */
  fun takePendingManuscriptDocx(): Pair<String, ManuscriptOptions>? {
    val raw = prefs.getString(PENDING_MANUSCRIPT_DOCX_KEY, null) ?: return null
    prefs.edit { remove(PENDING_MANUSCRIPT_DOCX_KEY) }
    val stored = runCatching { JSONObject(raw) }.getOrNull() ?: return null
    val notebookId =
      stored.optString("notebookId").ifEmpty {
        return null
      }
    val defaults = ManuscriptOptions()
    return notebookId to
      ManuscriptOptions(
        preset = ManuscriptPreset.fromId(stored.optString("preset")) ?: defaults.preset,
        order = ManuscriptOrder.fromId(stored.optString("order")) ?: defaults.order,
        pageSize = ManuscriptPageSize.fromId(stored.optString("pageSize")) ?: defaults.pageSize,
        header = stored.optString("header"),
        pageNumbers = stored.optBooleanOrNull("pageNumbers") ?: defaults.pageNumbers,
        titlePage = stored.optBooleanOrNull("titlePage") ?: defaults.titlePage,
      )
  }

  fun getEditorTextSize(): Float = prefs.getFloat(EDITOR_TEXT_SIZE_KEY, 16f).coerceIn(14f, 22f)

  fun setEditorTextSize(value: Float) {
    prefs.edit { putFloat(EDITOR_TEXT_SIZE_KEY, value.coerceIn(14f, 22f)) }
  }

  fun getEditorLineHeight(): Float =
    prefs.getFloat(EDITOR_LINE_HEIGHT_KEY, 1.75f).coerceIn(1.35f, 2.1f)

  fun setEditorLineHeight(value: Float) {
    prefs.edit { putFloat(EDITOR_LINE_HEIGHT_KEY, value.coerceIn(1.35f, 2.1f)) }
  }

  fun getApiBaseUrl(): String =
    prefs.getString(API_BASE_URL_KEY, BuildConfig.DEFAULT_API_BASE_URL)
      ?: BuildConfig.DEFAULT_API_BASE_URL

  fun setApiBaseUrl(value: String) {
    prefs.edit { putString(API_BASE_URL_KEY, value.trim()) }
  }

  fun isAppLockAvailable(): Boolean =
    appContext.getSystemService(KeyguardManager::class.java)?.isDeviceSecure == true

  fun getAppLockEnabled(): Boolean =
    prefs.getBoolean(APP_LOCK_ENABLED_KEY, false) && isAppLockAvailable()

  fun setAppLockEnabled(value: Boolean) {
    prefs.edit { putBoolean(APP_LOCK_ENABLED_KEY, value) }
  }

  fun getLoginHint(): String =
    prefs.getString(USERNAME_KEY, null) ?: prefs.getString(LAST_USERNAME_KEY, null) ?: ""

  fun getStoredSession(): StoredSession? {
    val token = securePrefs.getString(TOKEN_KEY) ?: return null
    val username = prefs.getString(USERNAME_KEY, null)?.trim().orEmpty()
    if (username.isEmpty()) return null
    return StoredSession(
      token = token,
      user =
        AuthUser(
          username = username,
          email = prefs.getString(EMAIL_KEY, null),
          displayName = prefs.getString(DISPLAY_NAME_KEY, null),
          profileImage = prefs.getString(PROFILE_IMAGE_KEY, null),
          twoFactorEnabled = prefs.getBoolean(TWO_FACTOR_KEY, false),
        ),
      expiresAt = prefs.getString(SESSION_EXPIRES_KEY, null),
    )
  }

  fun setStoredSession(session: StoredSession) {
    securePrefs.putString(TOKEN_KEY, session.token)
    prefs.edit {
      putString(USERNAME_KEY, session.user.username)
      putString(LAST_USERNAME_KEY, session.user.username)
      putNullableString(EMAIL_KEY, session.user.email)
      putNullableString(DISPLAY_NAME_KEY, session.user.displayName)
      putNullableString(PROFILE_IMAGE_KEY, session.user.profileImage)
      putBoolean(TWO_FACTOR_KEY, session.user.twoFactorEnabled)
      putNullableString(SESSION_EXPIRES_KEY, session.expiresAt)
    }
  }

  fun clearStoredSession(
    clearEncryptionKeyMaterial: Boolean = false,
    clearDeviceTrustSecret: Boolean = false,
  ) {
    prefs.edit {
      remove(USERNAME_KEY)
      remove(EMAIL_KEY)
      remove(DISPLAY_NAME_KEY)
      remove(PROFILE_IMAGE_KEY)
      remove(TWO_FACTOR_KEY)
      remove(SESSION_EXPIRES_KEY)
    }
    securePrefs.remove(TOKEN_KEY)
    if (clearEncryptionKeyMaterial) crypto.clearStoredEncryptionKeyMaterial()
    if (clearDeviceTrustSecret) securePrefs.remove(DEVICE_TRUST_SECRET_KEY)
  }

  fun hasStoredEncryptionKeyMaterial(): Boolean = crypto.hasStoredEncryptionKeyMaterial()

  suspend fun hasUsableStoredEncryptionKeyMaterial(): Boolean =
    withContext(Dispatchers.IO) {
      withOpenDatabase {
        val material = crypto.getStoredEncryptionKeyMaterial() ?: return@withOpenDatabase false
        if (!crypto.hasStoredEncryptionKeyMaterial()) return@withOpenDatabase false
        workspaceCanUseKeyMaterial(db.allNotes(), db.allNotebooks(), db.rawConflicts(), material)
      }
    }

  suspend fun canUseTrustedDeviceLogin(): Boolean = hasUsableStoredEncryptionKeyMaterial()

  fun enqueueBackgroundSync() {
    SyncWorker.enqueue(appContext)
  }

  suspend fun enqueueImmediateBackgroundSync() {
    SyncWorker.enqueueImmediate(appContext)
  }

  suspend fun getOrCreateDevice(): Device =
    withContext(Dispatchers.IO) { withOpenDatabase { getOrCreateDeviceInternal() } }

  private fun getOrCreateDeviceInternal(): Device {
    var id = prefs.getString(DEVICE_KEY, null)
    if (id == null) {
      id = newId()
      prefs.edit { putString(DEVICE_KEY, id) }
    }
    return db.getDevice(id) ?: Device(id, deviceName()).also { db.putDevice(it) }
  }

  private fun getOrCreateDeviceTrustSecret(): String {
    securePrefs
      .getString(DEVICE_TRUST_SECRET_KEY)
      ?.trim()
      ?.takeIf { it.length >= 32 }
      ?.let {
        return it
      }
    val bytes = ByteArray(32)
    random.nextBytes(bytes)
    val secret = base64UrlEncode(bytes)
    securePrefs.putString(DEVICE_TRUST_SECRET_KEY, secret)
    return secret
  }

  suspend fun renameCurrentDevice(name: String): Device =
    withContext(Dispatchers.IO) {
      val trimmedName = name.trim()
      require(trimmedName.isNotEmpty()) { "Device name required" }
      getOrCreateDevice().copy(name = trimmedName.take(80)).also { db.putDevice(it) }
    }

  /**
   * Tests only: runs before every note text write (createBlankNote, updateNoteContent) with the
   * title and body about to be written, and may throw (a failed write) or suspend (a slow one).
   */
  @VisibleForTesting
  internal var beforeNoteTextWrite: (suspend (title: String, body: String) -> Unit)? = null

  suspend fun createBlankNote(
    title: String = "",
    body: String = "",
    notebookId: String? = null,
  ): LocalNote =
    withContext(Dispatchers.IO) {
      beforeNoteTextWrite?.invoke(title, body)
      withOpenDatabase {
        val device = getOrCreateDeviceInternal()
        val now = nowIso()
        val notebookIds = notebookId?.let { listOf(it) } ?: emptyList()
        val note =
          LocalNote(
            id = newId(),
            title = title.trim(),
            body = body,
            titleHash = null,
            bodyHash = null,
            notebookIds = notebookIds,
            notebookId = primaryNotebookId(notebookIds),
            createdAt = now,
            updatedAt = now,
            deletedAt = null,
            trashedAt = null,
            deviceId = device.id,
            version = 1,
            syncStatus = "pending",
            lastSyncedVersion = 0,
            lastSyncedAt = null,
          )
        db.putNote(crypto.encryptNoteFields(note))
        note
      }
    }

  suspend fun updateNoteContent(noteId: String, title: String, body: String): LocalNote? =
    withContext(Dispatchers.IO) {
      beforeNoteTextWrite?.invoke(title, body)
      withOpenDatabase {
        val note = db.getNote(noteId) ?: return@withOpenDatabase null
        if (note.deletedAt != null) return@withOpenDatabase null
        val device = getOrCreateDeviceInternal()
        val now = nowIso()
        val encrypted = crypto.encryptNoteFields(note.copy(title = title.trim(), body = body))
        // Only the text changes, on the row as it is at commit: a trash or permanent delete that
        // landed since the read above (or a sync) is kept. Deleted meanwhile: null, and the caller
        // keeps the text as a new note.
        val written =
          db.replaceNoteIf(noteId, unchanged = { it.deletedAt == null }) {
            it.copy(
              title = encrypted.title,
              body = encrypted.body,
              titleHash = encrypted.titleHash,
              bodyHash = encrypted.bodyHash,
              updatedAt = now,
              deviceId = device.id,
              version = it.version + 1,
              syncStatus = "pending",
            )
          }
        if (!written) return@withOpenDatabase null
        db.getNote(noteId)?.let { crypto.decryptNoteFields(it) }
      }
    }

  suspend fun createNotebook(name: String): LocalNotebook? =
    withContext(Dispatchers.IO) {
      val trimmed = name.trim()
      if (trimmed.isEmpty()) return@withContext null
      if (notebookNameExists(trimmed)) return@withContext null
      val device = getOrCreateDevice()
      val now = nowIso()
      val notebook =
        LocalNotebook(
          id = newId(),
          name = trimmed,
          nameHash = null,
          createdAt = now,
          updatedAt = now,
          deletedAt = null,
          deviceId = device.id,
          version = 1,
          syncStatus = "pending",
          lastSyncedVersion = 0,
          lastSyncedAt = null,
        )
      db.putNotebook(crypto.encryptNotebookFields(notebook))
      notebook
    }

  suspend fun renameNotebook(notebookId: String, name: String): LocalNotebook? =
    withContext(Dispatchers.IO) {
      val trimmed = name.trim()
      if (trimmed.isEmpty()) return@withContext null
      val notebook = db.getNotebook(notebookId) ?: return@withContext null
      if (notebook.deletedAt != null) return@withContext null
      val plainNotebook = crypto.decryptNotebookFields(notebook)
      if (plainNotebook.name == trimmed) return@withContext plainNotebook
      if (notebookNameExists(trimmed, notebookId)) return@withContext null
      val device = getOrCreateDevice()
      val updated =
        plainNotebook.copy(
          name = trimmed,
          updatedAt = nowIso(),
          deviceId = device.id,
          version = notebook.version + 1,
          syncStatus = "pending",
        )
      db.putNotebook(crypto.encryptNotebookFields(updated))
      updated
    }

  private fun notebookNameExists(name: String, excludeId: String? = null): Boolean {
    val normalized = normalizedNotebookName(name)
    return db
      .allNotebooks()
      .asSequence()
      .map { crypto.decryptNotebookFields(it) }
      .any {
        it.deletedAt == null && it.id != excludeId && normalizedNotebookName(it.name) == normalized
      }
  }

  suspend fun deleteNotebook(notebookId: String) =
    withContext(Dispatchers.IO) {
      val notebook = db.getNotebook(notebookId) ?: return@withContext
      if (notebook.deletedAt != null) return@withContext
      val device = getOrCreateDevice()
      val now = nowIso()
      if (safeBaseVersion(notebook.lastSyncedVersion) == 0) {
        db.deleteNotebookRow(notebookId)
      } else {
        db.putNotebook(
          notebook.copy(
            deletedAt = now,
            updatedAt = now,
            deviceId = device.id,
            version = notebook.version + 1,
            syncStatus = "pending",
          )
        )
      }
      db
        .allNotes()
        // Trashed notes too: restoring one must not bring back a link to a deleted notebook.
        .filter { it.deletedAt == null && noteNotebookIds(it).contains(notebookId) }
        .forEach { note ->
          // On the row as stored at commit: a note deleted (or edited) since the read above
          // keeps that change.
          db.replaceNoteIf(
            note.id,
            unchanged = { it.deletedAt == null && noteNotebookIds(it).contains(notebookId) },
          ) {
            val ids = noteNotebookIds(it).filter { id -> id != notebookId }
            it.copy(
              notebookIds = ids,
              notebookId = primaryNotebookId(ids),
              updatedAt = now,
              deviceId = device.id,
              version = it.version + 1,
              syncStatus = "pending",
            )
          }
        }
    }

  suspend fun assignNoteToNotebook(
    noteId: String,
    notebookId: String?,
    assigned: Boolean,
  ): LocalNote? =
    withContext(Dispatchers.IO) {
      val note = db.getNote(noteId) ?: return@withContext null
      if (note.deletedAt != null) return@withContext crypto.decryptNoteFields(note)
      val nextIds = { ids: List<String> ->
        when {
          notebookId == null -> emptyList()
          !assigned -> ids.filter { id -> id != notebookId }
          notebookId in ids -> ids
          else -> ids + notebookId
        }
      }
      // Nothing to change (judged on the row read here; the write below applies the change to the
      // row as it is then).
      val currentIds = noteNotebookIds(note)
      if (currentIds == nextIds(currentIds)) return@withContext crypto.decryptNoteFields(note)
      val device = getOrCreateDevice()
      val now = nowIso()
      // The links are recomputed from the row as stored at commit, so a change that landed since
      // the read above (new text, a delete) is kept.
      var updated: LocalNote? = null
      db.replaceNoteIf(noteId, unchanged = { it.deletedAt == null }) {
        val notebookIds = nextIds(noteNotebookIds(it))
        it
          .copy(
            notebookIds = notebookIds,
            notebookId = primaryNotebookId(notebookIds),
            updatedAt = now,
            deviceId = device.id,
            version = it.version + 1,
            syncStatus = "pending",
          )
          .also { next -> updated = next }
      }
      val written = updated ?: return@withContext db.getNote(noteId)?.let(crypto::decryptNoteFields)
      forgetRecordedNotebookAssignments(
        noteId,
        currentIds.filter { it !in noteNotebookIds(written) },
      )
      crypto.decryptNoteFields(written)
    }

  /**
   * A user who takes a note out of a notebook while that notebook has an open conflict means it;
   * resolving the conflict must not put the note back.
   */
  private fun forgetRecordedNotebookAssignments(noteId: String, removedNotebookIds: List<String>) {
    if (removedNotebookIds.isEmpty()) return
    db
      .rawConflicts("pending")
      .filter { it.entityType == "notebook" && it.entityId in removedNotebookIds }
      .forEach { raw ->
        val json = runCatching { JSONObject(raw.conflictJson) }.getOrNull() ?: return@forEach
        val ids = json.optJSONArray(LOCAL_ASSIGNED_NOTE_IDS_KEY).toStringList()
        if (noteId !in ids) return@forEach
        json.put(LOCAL_ASSIGNED_NOTE_IDS_KEY, JSONArray(ids.filter { it != noteId }))
        db.putConflict(
          raw.id,
          raw.entityType,
          raw.entityId,
          raw.status,
          raw.createdAt,
          json.toString(),
        )
      }
  }

  suspend fun setNoteFavorite(noteId: String, isFavorite: Boolean): LocalNote? =
    withContext(Dispatchers.IO) {
      val note = db.getNote(noteId) ?: return@withContext null
      if (note.deletedAt != null || note.trashedAt != null) {
        return@withContext crypto.decryptNoteFields(note)
      }
      if (note.isFavorite == isFavorite) return@withContext crypto.decryptNoteFields(note)
      val device = getOrCreateDevice()
      val now = nowIso()
      // On the row as stored at commit (see assignNoteToNotebook).
      var updated: LocalNote? = null
      db.replaceNoteIf(noteId, unchanged = { it.deletedAt == null && it.trashedAt == null }) {
        it
          .copy(
            isFavorite = isFavorite,
            updatedAt = now,
            deviceId = device.id,
            version = it.version + 1,
            syncStatus = "pending",
          )
          .also { next -> updated = next }
      }
      val written = updated ?: return@withContext db.getNote(noteId)?.let(crypto::decryptNoteFields)
      crypto.decryptNoteFields(written)
    }

  /** Returns the trashedAt this call wrote (identifies the operation for Undo), or null. */
  suspend fun moveNoteToTrash(noteId: String): String? =
    withContext(Dispatchers.IO) {
      val device = getOrCreateDevice()
      val now = nowIso()
      // Checked and written in one transaction: of two concurrent calls only one moves the note
      // and gets a trashedAt to offer for Undo.
      val trashed =
        db.replaceNoteIf(noteId, unchanged = { it.trashedAt == null && it.deletedAt == null }) {
          it.copy(
            trashedAt = now,
            updatedAt = now,
            deviceId = device.id,
            version = it.version + 1,
            syncStatus = "pending",
          )
        }
      now.takeIf { trashed }
    }

  /**
   * Restores a trashed note. With [expectedTrashedAt] (Undo), only the trash operation that set
   * that timestamp is reversed: a later trash of the same note, e.g. from a sync, is left alone.
   * Returns whether it restored.
   */
  suspend fun restoreNote(noteId: String, expectedTrashedAt: String? = null): Boolean =
    withContext(Dispatchers.IO) {
      val note = db.getNote(noteId) ?: return@withContext false
      // A permanently deleted note (tombstone) keeps its trashedAt; never revive it.
      if (note.trashedAt == null || note.deletedAt != null) return@withContext false
      if (expectedTrashedAt != null && note.trashedAt != expectedTrashedAt) {
        return@withContext false
      }
      val device = getOrCreateDevice()
      val now = nowIso()
      // Compare-and-write on the trash operation itself: restored, deleted or trashed again since
      // the read above, the note is left alone. Other changes (e.g. a sync acknowledgement) do not
      // block the restore; the current row is restored.
      db.replaceNoteIf(
        noteId,
        unchanged = { it.deletedAt == null && it.trashedAt == note.trashedAt },
      ) {
        // A link to a notebook deleted meanwhile (e.g. by an older client) must not come back; read
        // in the same transaction, so a notebook deleted just now counts too.
        val liveNotebookIds =
          db.allNotebooks().filter { notebook -> notebook.deletedAt == null }.map { it.id }.toSet()
        val notebookIds = noteNotebookIds(it).filter { id -> id in liveNotebookIds }
        it.copy(
          notebookIds = notebookIds,
          notebookId = primaryNotebookId(notebookIds),
          trashedAt = null,
          updatedAt = now,
          deviceId = device.id,
          version = it.version + 1,
          syncStatus = "pending",
        )
      }
    }

  /**
   * Deletes a note for good. With [expectedTrashedAt] (a confirmed delete from Trash) the check and
   * the write happen in one transaction: a note restored meanwhile, or trashed again later, is
   * kept.
   */
  suspend fun deleteNotePermanently(noteId: String, expectedTrashedAt: String): Boolean =
    withContext(Dispatchers.IO) {
      val note = db.getNote(noteId) ?: return@withContext false
      val unchanged = { current: LocalNote ->
        current.deletedAt == null && current.trashedAt == expectedTrashedAt
      }
      if (!unchanged(note)) return@withContext false
      val device = getOrCreateDevice()
      val now = nowIso()
      // Whether the server has the note is decided from the row read inside the transaction: a
      // sync acknowledgement landing meanwhile must get a tombstone, not a silent local removal.
      db.deleteOrReplaceNoteIf(noteId, unchanged) {
        if (safeBaseVersion(it.lastSyncedVersion) == 0) {
          null
        } else {
          it.copy(
            deletedAt = now,
            trashedAt = it.trashedAt ?: now,
            updatedAt = now,
            deviceId = device.id,
            version = it.version + 1,
            syncStatus = "pending",
          )
        }
      }
    }

  fun loadWorkspaceSnapshot(): Workspace = withOpenDatabase { loadWorkspaceInternal() }

  suspend fun loadWorkspace(): Workspace =
    withContext(Dispatchers.IO) { withOpenDatabase { loadWorkspaceInternal() } }

  suspend fun loadWorkspacePreview(): Workspace =
    withContext(Dispatchers.IO) {
      withOpenDatabase {
        loadWorkspaceInternal(
          includeBodies = false,
          includeConflicts = false,
          includeAppDebugLog = false,
        )
      }
    }

  suspend fun loadNote(noteId: String): LocalNote? =
    withContext(Dispatchers.IO) {
      withOpenDatabase {
        db.getNote(noteId)?.let { note ->
          val keyMaterial = keyMaterialForExistingNote(note) ?: return@withOpenDatabase null
          crypto.decryptNoteFields(note, keyMaterial)
        }
      }
    }

  private fun loadWorkspaceInternal(
    includeBodies: Boolean = true,
    includeConflicts: Boolean = true,
    includeAppDebugLog: Boolean = true,
  ): Workspace {
    val rawNotes = db.allNotes()
    val rawNotebooks = db.allNotebooks()
    val rawConflicts = if (includeConflicts) db.rawConflicts("pending") else emptyList()
    val keyMaterial = keyMaterialForExistingWorkspace(rawNotes, rawNotebooks, rawConflicts)
    val notes =
      if (keyMaterial == null) {
        emptyList()
      } else {
        rawNotes.map {
          if (includeBodies) crypto.decryptNoteFields(it, keyMaterial)
          else decryptNotePreviewFields(it, keyMaterial)
        }
      }
    val notebooks =
      if (keyMaterial == null) emptyList()
      else rawNotebooks.map { crypto.decryptNotebookFields(it, keyMaterial) }
    val activeNotes =
      notes
        .filter { it.deletedAt == null && it.trashedAt == null }
        .sortedByDescending { it.updatedAt }
    val trash =
      notes
        .filter { it.deletedAt == null && it.trashedAt != null }
        .sortedByDescending { it.trashedAt ?: "" }
    return Workspace(
      notes = activeNotes,
      notebooks = notebooks.filter { it.deletedAt == null }.sortedBy { it.name.lowercase() },
      trash = trash,
      devices = db.allDevices(),
      conflicts =
        if (includeConflicts && keyMaterial != null) {
          loadPendingConflictsInternal(rawConflicts, keyMaterial)
        } else {
          emptyList()
        },
      pendingSyncCount = db.pendingSyncCount(),
      lastSyncPass = loadLastSyncPassInternal(),
      syncDebugInfo = loadSyncDebugInfoInternal(),
      appDebugLogEntries = if (includeAppDebugLog) DebugLogStore.load(appContext) else emptyList(),
    )
  }

  private fun decryptNotePreviewFields(note: LocalNote, keyMaterial: String): LocalNote =
    note.copy(
      title = crypto.decryptText(note.title, keyMaterial, "note:${note.id}:title"),
      body = "",
    )

  private fun keyMaterialForExistingWorkspace(
    notes: List<LocalNote>,
    notebooks: List<LocalNotebook>,
    conflicts: List<RawConflict> = emptyList(),
  ): String? {
    if (notes.isEmpty() && notebooks.isEmpty() && conflicts.isEmpty()) return null
    val hasEncryptedRecords =
      notes.any { crypto.isEncryptedText(it.title) || crypto.isEncryptedText(it.body) } ||
        notebooks.any { crypto.isEncryptedText(it.name) } ||
        conflicts.isNotEmpty()
    crypto.getStoredEncryptionKeyMaterial()?.let {
      if (!hasEncryptedRecords || workspaceCanUseKeyMaterial(notes, notebooks, conflicts, it)) {
        return it
      }
      return null
    }
    return if (hasEncryptedRecords) null else crypto.getEncryptionKeyMaterial()
  }

  private fun keyMaterialForExistingNote(note: LocalNote): String? {
    val hasEncryptedFields = crypto.isEncryptedText(note.title) || crypto.isEncryptedText(note.body)
    crypto.getStoredEncryptionKeyMaterial()?.let {
      if (!hasEncryptedFields || noteCanUseKeyMaterial(note, it)) return it
      return null
    }
    return if (hasEncryptedFields) null else crypto.getEncryptionKeyMaterial()
  }

  private fun workspaceCanUseKeyMaterial(
    notes: List<LocalNote>,
    notebooks: List<LocalNotebook>,
    conflicts: List<RawConflict>,
    keyMaterial: String,
  ): Boolean =
    notes.all { noteCanUseKeyMaterial(it, keyMaterial) } &&
      notebooks.all { notebookCanUseKeyMaterial(it, keyMaterial) } &&
      conflicts.all { conflictCanUseKeyMaterial(it, keyMaterial) }

  private fun noteCanUseKeyMaterial(note: LocalNote, keyMaterial: String): Boolean =
    (!crypto.isEncryptedText(note.title) ||
      crypto.canDecryptEncryptedText(
        keyMaterial = keyMaterial,
        value = note.title,
        context = "note:${note.id}:title",
      )) &&
      (!crypto.isEncryptedText(note.body) ||
        crypto.canDecryptEncryptedText(
          keyMaterial = keyMaterial,
          value = note.body,
          context = "note:${note.id}:body",
        ))

  private fun notebookCanUseKeyMaterial(notebook: LocalNotebook, keyMaterial: String): Boolean =
    !crypto.isEncryptedText(notebook.name) ||
      crypto.canDecryptEncryptedText(
        keyMaterial = keyMaterial,
        value = notebook.name,
        context = crypto.notebookNameContext(notebook),
      )

  private fun conflictCanUseKeyMaterial(raw: RawConflict, keyMaterial: String): Boolean =
    runCatching {
        when (raw.entityType) {
          "note" ->
            decryptNoteConflictForDisplay(
              noteConflictFromJson(JSONObject(raw.conflictJson)),
              keyMaterial,
            )
          "notebook" ->
            decryptNotebookConflictForDisplay(
              notebookConflictFromJson(JSONObject(raw.conflictJson)),
              keyMaterial,
            )
          else -> Unit
        }
      }
      .isSuccess

  fun recordDebugLog(level: String = "info", source: String, message: String, detail: String = "") {
    DebugLogStore.record(appContext, level, source, message, detail)
  }

  fun clearDebugLog() {
    DebugLogStore.clear(appContext)
  }

  suspend fun loadRepairDiagnostics(): RepairDiagnostics =
    withContext(Dispatchers.IO) { loadRepairDiagnosticsInternal() }

  suspend fun resetPullCursorRecovery() =
    withContext(Dispatchers.IO) {
      val resetAt = nowIso()
      db.putMeta("lastPulledRevision", "0")
      db.putMeta(LAST_PULL_CURSOR_RESET_KEY, resetAt)
      db.deleteMeta("lastPulledAt")
      recordDebugLog(
        "warn",
        "Sync",
        "Pull cursor reset for recovery",
        "The next sync will request remote changes from revision 0.",
      )
    }

  suspend fun resetDeviceSyncState() =
    withContext(Dispatchers.IO) {
      clearStoredSession(clearDeviceTrustSecret = true)
      crypto.resetStoredEncryptionKeyMaterialForDeviceSync()
      runCatching { withOpenDatabase { db.deleteMeta(LAST_PUSHED_DEVICE_SIGNATURE_KEY) } }
      recordDebugLog(
        "warn",
        "Sync",
        "Device sync state reset",
        "Stored session and trusted-login secret were cleared on this device. Active note key material was reset for the next password sign-in. Local notes and sync metadata were kept.",
      )
    }

  fun enqueueUpdateCheck() {
    UpdateCheckWorker.checkNow(appContext)
  }

  suspend fun ensureLocalNotesEncrypted() =
    withContext(Dispatchers.IO) { withOpenDatabase { ensureLocalNotesEncryptedInternal() } }

  private fun ensureLocalNotesEncryptedInternal() {
    crypto.assertSupportedEncryptionKeyMaterial()
    if (db.getMeta(ENCRYPTION_AUDIT_VERSION_KEY) == ENCRYPTION_AUDIT_VERSION) return
    val notes = db.allNotes()
    val notebooks = db.allNotebooks()
    val rawConflicts = db.rawConflicts()
    val keyMaterial = keyMaterialForExistingWorkspace(notes, notebooks, rawConflicts)
    if (keyMaterial == null) {
      if (notes.isNotEmpty() || notebooks.isNotEmpty() || rawConflicts.isNotEmpty()) {
        throw IllegalStateException("Sign in again to unlock encrypted notes")
      }
      db.putMeta(ENCRYPTION_AUDIT_VERSION_KEY, ENCRYPTION_AUDIT_VERSION)
      return
    }
    notes.forEach {
      crypto.assertSupportedEncryptedText(it.title)
      crypto.assertSupportedEncryptedText(it.body)
    }
    val changed =
      notes.filter {
        !crypto.isCurrentEncryptedText(it.title) ||
          !crypto.canDecryptEncryptedTextWithPrimaryMaterial(
            it.title,
            keyMaterial = keyMaterial,
            context = "note:${it.id}:title",
          ) ||
          !crypto.isCurrentEncryptedText(it.body) ||
          !crypto.canDecryptEncryptedTextWithPrimaryMaterial(
            it.body,
            keyMaterial = keyMaterial,
            context = "note:${it.id}:body",
          ) ||
          !crypto.isCurrentFieldHash(it.titleHash) ||
          !crypto.isCurrentFieldHash(it.bodyHash)
      }
    if (changed.isNotEmpty()) {
      val device = getOrCreateDeviceInternal()
      db.putNotes(
        changed.map { before ->
          crypto
            .encryptNoteFields(crypto.decryptNoteFields(before, keyMaterial), keyMaterial)
            .copy(
              deviceId = device.id,
              version = before.version + 1,
              syncStatus =
                if (before.syncStatus == "conflict" || before.syncStatus == "deleted")
                  before.syncStatus
                else "pending",
            )
        }
      )
    }
    notebooks.forEach { crypto.assertSupportedEncryptedText(it.name) }
    val changedNotebooks =
      notebooks.filter {
        !crypto.isCurrentEncryptedText(it.name) ||
          !crypto.canDecryptEncryptedTextWithPrimaryMaterial(
            it.name,
            keyMaterial = keyMaterial,
            context = crypto.notebookNameContext(it),
          ) ||
          !crypto.isCurrentFieldHash(it.nameHash)
      }
    if (changedNotebooks.isNotEmpty()) {
      val device = getOrCreateDeviceInternal()
      db.putNotebooks(
        changedNotebooks.map { before ->
          crypto
            .encryptNotebookFields(crypto.decryptNotebookFields(before, keyMaterial), keyMaterial)
            .copy(
              deviceId = device.id,
              version = before.version + 1,
              syncStatus =
                if (before.syncStatus == "conflict" || before.syncStatus == "deleted")
                  before.syncStatus
                else "pending",
            )
        }
      )
    }
    ensureLocalConflictsEncryptedInternal(keyMaterial)
    db.putMeta(ENCRYPTION_AUDIT_VERSION_KEY, ENCRYPTION_AUDIT_VERSION)
  }

  suspend fun login(username: String, password: String, totpCode: String?): LoginResponse =
    withContext(Dispatchers.IO) {
      val device = getOrCreateDevice()
      val deviceTrustSecret = getOrCreateDeviceTrustSecret()
      if (password.isBlank()) {
        return@withContext syncClient.loginTrustedDevice(
          username,
          totpCode,
          device,
          deviceTrustSecret,
        )
      }

      val challenge = syncClient.authChallenge(username, "login")
      val response =
        if (challenge.mode == "bootstrap") {
          syncClient.loginBootstrap(
            username,
            password,
            crypto.passwordVerifierFromPassword(password),
            totpCode,
            device,
            deviceTrustSecret,
          )
        } else {
          val proof = crypto.authProofFromPassword(password, challenge)
          val proofResponse =
            syncClient.loginWithProof(username, proof.proof, totpCode, device, deviceTrustSecret)
          check(
            crypto.verifyAuthServerProof(proof.expectedServerProof, proofResponse.serverProof)
          ) {
            "Login proof failed"
          }
          proofResponse
        }

      response.e2eeKeyring?.let {
        return@withContext response.copy(
          encryptionKeyMaterial = unlockLoginKeyring(it, response.user.username, password)
        )
      }

      val passwordMaterial = crypto.keyMaterialFromPassword(response.user.username, password)
      val migrated =
        crypto.migratePasswordMaterialToAccountKeyring(response.user.username, passwordMaterial)
      val keyringChallenge = syncClient.authChallenge(null, "keyring_update", response.token)
      val keyringProof = crypto.authProofFromPassword(password, keyringChallenge)
      syncClient.updateE2eeKeyring(
        response.token,
        migrated.e2eeKeyring,
        keyringProof.proof,
        response.e2eeKeyring?.let(::keyringHash),
      )
      response.copy(
        encryptionKeyMaterial = migrated.keyMaterial,
        e2eeKeyring = migrated.e2eeKeyring,
        recoveryCode = migrated.recoveryCode,
        recoveryKitJson = migrated.recoveryKitJson,
      )
    }

  private fun keyringHash(value: String): String =
    base64UrlEncode(MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8)))

  private fun unlockLoginKeyring(e2eeKeyring: String, username: String, password: String): String =
    try {
      crypto.keyringMaterialFromWrapped(e2eeKeyring, username, password)
    } catch (error: IllegalStateException) {
      if (error.message == ENCRYPTION_DECRYPT_FAILED_MESSAGE) {
        throw IllegalStateException(E2EE_KEYRING_UNLOCK_FAILED_MESSAGE, error)
      }
      throw error
    }

  suspend fun signup(
    username: String,
    email: String,
    invitationCode: String,
    password: String,
  ): LoginResponse =
    withContext(Dispatchers.IO) {
      val keyring = crypto.prepareNewAccountKeyring(username, password)
      syncClient
        .signup(
          username,
          email,
          invitationCode,
          crypto.passwordVerifierFromPassword(password),
          keyring.e2eeKeyring,
          getOrCreateDevice(),
          getOrCreateDeviceTrustSecret(),
        )
        .copy(
          encryptionKeyMaterial = keyring.keyMaterial,
          e2eeKeyring = keyring.e2eeKeyring,
          recoveryCode = keyring.recoveryCode,
          recoveryKitJson = keyring.recoveryKitJson,
        )
    }

  suspend fun assertLocalWorkspaceCanUseAccount(username: String, previousUsername: String?) =
    withContext(Dispatchers.IO) {
      assertLocalWorkspaceCanUseAccountInternal(username, previousUsername)
    }

  suspend fun prepareLocalWorkspaceForAccount(
    username: String,
    previousUsername: String?,
  ): Boolean =
    withContext(Dispatchers.IO) {
      prepareLocalWorkspaceForAccountInternal(username, previousUsername)
    }

  suspend fun rememberPasswordAndAdopt(
    username: String,
    password: String,
    previousUsername: String?,
    nextMaterialOverride: String? = null,
  ) =
    withContext(Dispatchers.IO) {
      withOpenDatabase {
        assertLocalWorkspaceCanUseAccountInternal(username, previousUsername)
        val next =
          nextMaterialOverride ?: crypto.prepareEncryptionPassword(username, password, null).second
        val previousMaterials =
          listOfNotNull(
              crypto.getStoredEncryptionKeyMaterial(),
              crypto.getResetEncryptionKeyMaterial(),
            )
            .distinct()
        val notes = db.allNotes()
        val notebooks = db.allNotebooks()
        val conflicts = db.rawConflicts()
        val nextCanReadWorkspace = workspaceCanUseKeyMaterial(notes, notebooks, conflicts, next)
        if (nextCanReadWorkspace) {
          crypto.commitEncryptionKeyMaterial(next)
          ensureLocalNotesEncryptedInternal()
          crypto.clearResetEncryptionKeyMaterial()
          rememberLocalWorkspaceAccount(username)
          return@withOpenDatabase
        }
        val previousThatCanReadWorkspace =
          previousMaterials.firstOrNull {
            workspaceCanUseKeyMaterial(notes, notebooks, conflicts, it)
          }
        if (previousThatCanReadWorkspace == null) {
          if (previousMaterials.isEmpty()) {
            throw IllegalStateException(ENCRYPTION_DECRYPT_FAILED_MESSAGE)
          }
          reencryptLocalRecordsReadableByPreviousOrNextInternal(previousMaterials, next)
          crypto.commitEncryptionKeyMaterial(next)
          ensureLocalNotesEncryptedInternal()
          crypto.clearResetEncryptionKeyMaterial()
          rememberLocalWorkspaceAccount(username)
          return@withOpenDatabase
        }
        reencryptLocalNotesInternal(previousThatCanReadWorkspace, next)
        crypto.commitEncryptionKeyMaterial(next)
        crypto.clearResetEncryptionKeyMaterial()
        rememberLocalWorkspaceAccount(username)
      }
    }

  suspend fun validateSession(token: String): Pair<AuthUser, String?> =
    withContext(Dispatchers.IO) { syncClient.validateSession(token) }

  suspend fun loadServerConfig(): ServerConfig =
    withContext(Dispatchers.IO) { syncClient.loadServerConfig() }

  suspend fun loadSyncStatus(token: String): RemoteSyncInfo =
    withContext(Dispatchers.IO) { syncClient.loadSyncStatus(token) }

  suspend fun loadAccount(token: String): AccountResponse =
    withContext(Dispatchers.IO) { syncClient.loadAccount(token) }

  /**
   * Replaces the account's recovery wrap and returns the new code and kit. The kit is only returned
   * after the server accepted the keyring, so it always unlocks the account.
   */
  suspend fun createReplacementRecoveryKit(
    token: String,
    password: String,
  ): PreparedAccountKeyring =
    withContext(Dispatchers.IO) {
      val username = getStoredSession()?.user?.username ?: error("Sign in again first")
      val keyMaterial =
        crypto.getStoredEncryptionKeyMaterial() ?: error("Sign in again to unlock encryption")
      val account = syncClient.loadAccount(token)
      val prepared = crypto.prepareReplacementRecoveryKit(keyMaterial, username, password)
      val challenge = syncClient.authChallenge(null, "keyring_update", token)
      val proof = crypto.authProofFromPassword(password, challenge)
      syncClient.updateE2eeKeyring(
        token,
        prepared.e2eeKeyring,
        proof.proof,
        account.e2eeKeyring?.let(::keyringHash),
      )
      prepared
    }

  suspend fun recordSyncError(error: Throwable, source: String = "Sync") =
    withContext(Dispatchers.IO) {
      if (error is CancellationException) throw error
      recordSyncErrorInternal(error, source)
    }

  suspend fun clearSyncError() = withContext(Dispatchers.IO) { clearSyncErrorInternal() }

  suspend fun adoptWithStoredKey(username: String, previousUsername: String?) =
    withContext(Dispatchers.IO) {
      withOpenDatabase {
        assertLocalWorkspaceCanUseAccountInternal(username, previousUsername)
        val material =
          crypto.getStoredEncryptionKeyMaterial()
            ?: throw IllegalStateException(ENCRYPTION_DECRYPT_FAILED_MESSAGE)
        if (!crypto.storedEncryptionKeyMaterialCanAdoptAccount(username)) {
          throw IllegalStateException(
            "Password required to restore encrypted sync for this account"
          )
        }
        if (
          !workspaceCanUseKeyMaterial(db.allNotes(), db.allNotebooks(), db.rawConflicts(), material)
        ) {
          throw IllegalStateException(ENCRYPTION_DECRYPT_FAILED_MESSAGE)
        }
        crypto.commitEncryptionKeyMaterial(material)
        rememberLocalWorkspaceAccount(username)
      }
    }

  suspend fun updateAccount(token: String, email: String?): AccountResponse =
    withContext(Dispatchers.IO) { syncClient.updateAccount(token, email) }

  suspend fun updateProfileImage(token: String, profileImage: String?): AccountResponse =
    withContext(Dispatchers.IO) { syncClient.updateProfileImage(token, profileImage) }

  suspend fun changePassword(
    token: String,
    currentPassword: String,
    newPassword: String,
  ): AccountResponse =
    withContext(Dispatchers.IO) {
      val username =
        requireStoredSessionUsernameForSensitiveOperation(getStoredSession(), "changing password")
      val current = crypto.getEncryptionKeyMaterial()
      val account = syncClient.loadAccount(token)
      val e2eeKeyring =
        crypto.rewrapKeyringForPassword(current, username, newPassword, account.e2eeKeyring)
      preflightReencryptLocalNotesInternal(current, current)
      val challenge = syncClient.authChallenge(null, "password_change", token)
      val proof = crypto.authProofFromPassword(currentPassword, challenge)
      val response =
        syncClient.changePassword(
          token,
          proof.proof,
          crypto.passwordVerifierFromPassword(newPassword),
          e2eeKeyring,
        )
      val replacementSession =
        response.session
          ?: throw IllegalStateException(
            "Password changed, but author could not create a session to sync encrypted notes"
          )
      reencryptLocalNotesInternal(current, current)
      crypto.commitEncryptionKeyMaterial(current)
      setStoredSession(
        StoredSession(replacementSession.token, response.user, replacementSession.expiresAt)
      )
      try {
        runSync(replacementSession.token)
      } catch (error: Throwable) {
        recordSyncErrorInternal(error, "Password change sync")
        throw IllegalStateException(
          "Password changed, but author could not finish syncing: ${error.message ?: "Sync failed"}",
          error,
        )
      }
      response
    }

  suspend fun setupTotp(token: String): TotpSetup =
    withContext(Dispatchers.IO) { syncClient.setupTotp(token) }

  suspend fun enableTotp(
    token: String,
    currentPassword: String,
    secret: String,
    totpCode: String,
  ): AccountResponse =
    withContext(Dispatchers.IO) {
      val challenge = syncClient.authChallenge(null, "totp", token)
      val proof = crypto.authProofFromPassword(currentPassword, challenge)
      syncClient.enableTotp(token, proof.proof, secret, totpCode)
    }

  suspend fun disableTotp(
    token: String,
    currentPassword: String,
    totpCode: String?,
  ): AccountResponse =
    withContext(Dispatchers.IO) {
      val challenge = syncClient.authChallenge(null, "totp", token)
      val proof = crypto.authProofFromPassword(currentPassword, challenge)
      syncClient.disableTotp(token, proof.proof, totpCode)
    }

  suspend fun revokeTrustedDevice(token: String, deviceId: String): AccountResponse =
    withContext(Dispatchers.IO) { syncClient.revokeTrustedDevice(token, deviceId) }

  suspend fun logout(token: String) =
    withContext(Dispatchers.IO) { runCatching { syncClient.logout(token) } }

  suspend fun deleteAccount(token: String, password: String) =
    withContext(Dispatchers.IO) {
      val challenge = syncClient.authChallenge(null, "delete_account", token)
      val proof = crypto.authProofFromPassword(password, challenge)
      syncClient.deleteAccount(token, proof.proof)
      db.clearAll()
    }

  suspend fun runSync(
    token: String,
    onProgress: suspend (SyncProgress) -> Unit = {},
  ): SyncRunResult = syncMutex.withLock { runSyncLocked(token, onProgress) }

  private suspend fun runSyncLocked(
    token: String,
    onProgress: suspend (SyncProgress) -> Unit,
  ): SyncRunResult =
    withContext(Dispatchers.IO) {
      try {
        recordDebugLog("info", "Sync", "Sync started")
        if (!crypto.hasStoredEncryptionKeyMaterial()) {
          throw IllegalStateException("Sign in again to sync encrypted notes")
        }
        onProgress(SyncProgress(SyncProgressPhase.PREPARING))
        val device = getOrCreateDevice()
        ensureLocalNotesEncrypted()
        repairSameDevicePendingConflicts()
        val pendingNoteRecords = db.pendingNotes()
        val localOnlyDeletedNoteIds =
          pendingNoteRecords
            .filter { it.deletedAt != null && safeBaseVersion(it.lastSyncedVersion) == 0 }
            .map { it.id }
        localOnlyDeletedNoteIds.forEach { db.deleteNote(it) }
        val preparedNotes =
          pendingNoteRecords
            .filter { it.id !in localOnlyDeletedNoteIds }
            .map { preparePendingNoteForPush(it, device) }
        val pendingNotebookRecords = db.pendingNotebooks()
        val localOnlyDeletedNotebookIds =
          pendingNotebookRecords
            .filter { it.deletedAt != null && safeBaseVersion(it.lastSyncedVersion) == 0 }
            .map { it.id }
        localOnlyDeletedNotebookIds.forEach { db.deleteNotebookRow(it) }
        val preparedNotebooks =
          pendingNotebookRecords
            .filter { it.id !in localOnlyDeletedNotebookIds }
            .map { preparePendingNotebookForPush(it, device) }
        if (preparedNotes.isNotEmpty()) db.putNotes(preparedNotes)
        if (preparedNotebooks.isNotEmpty()) db.putNotebooks(preparedNotebooks)
        val pendingChanges =
          preparedNotebooks.map { PendingPushChange.NotebookChange(it, it.lastSyncedVersion) } +
            preparedNotes.map { PendingPushChange.NoteChange(it, it.lastSyncedVersion) }
        // Deletions go first, and records too large to send (or notes assigned to such a notebook)
        // stay pending; see planSyncPushChanges.
        val pushPlan =
          planSyncPushChanges(pendingChanges, baseBytes = SyncClient.emptyPushRequestBytes(device))
        val unsyncable = pushPlan.unsyncable
        if (unsyncable.isNotEmpty()) {
          recordDebugLog(
            "warn",
            "Sync",
            "Pending records are too large to sync",
            unsyncable.joinToString { "${it.entityType}:${it.id}" },
          )
        }
        val totalPushCount = pendingChanges.size - unsyncable.size
        var conflicts = 0
        // `pushed` drives progress and counts changes sent; `answered` counts the changes the
        // server accepted or reported as conflicts (it may defer some).
        var pushed = 0
        val answered = mutableSetOf<String>()
        var stoppedPushError: SyncHttpException? = null
        val currentDeviceSignature = deviceSignature(device)
        if (
          pushPlan.batches.isEmpty() &&
            db.getMeta(LAST_PUSHED_DEVICE_SIGNATURE_KEY) != currentDeviceSignature
        ) {
          onProgress(SyncProgress(SyncProgressPhase.PUSHING, batchSize = 0))
          syncClient.pushSyncChanges(token, device, emptyList(), emptyList())
          db.putMeta(LAST_PUSHED_DEVICE_SIGNATURE_KEY, currentDeviceSignature)
          onProgress(SyncProgress(SyncProgressPhase.PUSHING, batchSize = 0))
        }

        val rejectedNotebookIds = mutableSetOf<String>()
        var rejectedBatches = 0
        for (plannedBatch in pushPlan.batches) {
          // Notes assigned to a notebook from a rejected batch wait for it, so the server does not
          // accept them without that assignment.
          val batch = withoutNotesInNotebooks(plannedBatch, rejectedNotebookIds)
          if (batch.isEmpty()) continue
          val notesBatch =
            batch.filterIsInstance<PendingPushChange.NoteChange>().map { it.note to it.baseVersion }
          val notebooksBatch =
            batch.filterIsInstance<PendingPushChange.NotebookChange>().map {
              it.notebook to it.baseVersion
            }
          val batchSize = notesBatch.size + notebooksBatch.size
          onProgress(
            SyncProgress(
              phase = SyncProgressPhase.PUSHING,
              pushed = pushed,
              total = totalPushCount,
              batchSize = batchSize,
            )
          )
          val response =
            try {
              syncClient.pushSyncChanges(token, device, notesBatch, notebooksBatch)
            } catch (error: SyncHttpException) {
              val scope = pushRejectionScope(error.status) ?: throw error
              // Keep the batch pending. Account-wide limits stop the remaining batches and are the
              // error worth reporting; a content rejection does not stop them unless it repeats.
              if (stoppedPushError == null || scope == PushRejectionScope.ACCOUNT) {
                stoppedPushError = error
              }
              rejectedBatches += 1
              recordDebugLog(
                "warn",
                "Sync",
                "Server rejected a push batch",
                "status=${error.status}, batchSize=$batchSize, message=${error.message}",
              )
              if (
                scope == PushRejectionScope.ACCOUNT || rejectedBatches >= MAX_REJECTED_PUSH_BATCHES
              ) {
                break
              }
              batch.filterIsInstance<PendingPushChange.NotebookChange>().forEach {
                rejectedNotebookIds += it.notebook.id
              }
              continue
            }
          db.putMeta(LAST_PUSHED_DEVICE_SIGNATURE_KEY, currentDeviceSignature)
          pushed += batchSize
          response.accepted.forEach { answered.add("${it.entityType}:${it.id}") }
          response.noteConflicts.forEach { answered.add("note:${it.entityId}") }
          response.notebookConflicts.forEach { answered.add("notebook:${it.entityId}") }
          onProgress(
            SyncProgress(
              phase = SyncProgressPhase.PUSHING,
              pushed = pushed,
              total = totalPushCount,
              batchSize = batchSize,
            )
          )
          markAcceptedChanges(response.accepted, response.serverTime, notesBatch, notebooksBatch)
          response.noteConflicts.forEach {
            if (!absorbSameDevicePushNoteConflict(it, response.serverTime)) {
              conflicts += 1
              saveNoteConflict(it)
            }
          }
          response.notebookConflicts.forEach {
            if (!absorbSameDevicePushNotebookConflict(it, response.serverTime)) {
              conflicts += 1
              saveNotebookConflict(it)
            }
          }
        }

        var lastPulledAt = db.getMeta("lastPulledAt")
        var cursor = db.getMeta("lastPulledRevision")?.toLongOrNull()?.takeIf { it >= 0 } ?: 0L
        var pulled = 0
        var hasMore = true
        var resetPullCursor = false
        while (hasMore) {
          onProgress(
            SyncProgress(phase = SyncProgressPhase.PULLING, pulled = pulled, hasMore = true)
          )
          val response = syncClient.pullSyncChanges(token, lastPulledAt, cursor, PULL_BATCH_SIZE)
          if (response.serverRevision < cursor && !resetPullCursor) {
            resetPullCursor = true
            recordDebugLog(
              "warn",
              "Sync",
              "Remote revision moved behind local cursor",
              "localCursor=$cursor, serverRevision=${response.serverRevision}",
            )
            cursor = 0L
            lastPulledAt = null
            db.putMeta("lastPulledRevision", "0")
            db.deleteMeta("lastPulledAt")
            continue
          }
          val nextCursor = safeRevisionCursor(response.serverRevision, cursor, response.hasMore)
          db.putDevices(response.devices)
          val deletedNotebookReferenceIds =
            applyRemoteDeletes(
              response.deletedNoteIds,
              response.deletedNotebookIds,
              response.deletedDeviceIds,
            )
          mergeRemoteChanges(response.notes, response.notebooks, response.serverTime, device)
          removeDeletedNotebookReferences(deletedNotebookReferenceIds, response.serverTime, device)
          db.putMeta("lastPulledAt", response.serverTime)
          db.putMeta("lastPulledRevision", nextCursor.toString())
          val pageSize =
            response.notes.size +
              response.notebooks.size +
              response.deletedNoteIds.size +
              response.deletedNotebookIds.size
          pulled += pageSize
          hasMore = response.hasMore
          onProgress(
            SyncProgress(
              phase = SyncProgressPhase.PULLING,
              pulled = pulled,
              pageSize = pageSize,
              hasMore = hasMore,
            )
          )
          cursor = nextCursor
        }

        stoppedPushError?.let { throw it }

        SyncRunResult(answered.size, pulled, conflicts, unsyncable.size).also {
          recordLastSyncPass(it)
          clearSyncErrorInternal()
          recordDebugLog(
            "info",
            "Sync",
            "Sync completed",
            "pushed=${it.pushed}, pulled=${it.pulled}, conflicts=${it.conflicts}",
          )
        }
      } catch (error: Throwable) {
        if (error is CancellationException) throw error
        recordSyncErrorInternal(error, "Sync")
        throw error
      }
    }

  suspend fun resolveConflict(conflictId: String, choice: String) =
    withContext(Dispatchers.IO) {
      val raw = db.rawConflict(conflictId) ?: return@withContext
      if (raw.status == "resolved") return@withContext
      val device = getOrCreateDevice()
      val now = nowIso()

      if (raw.entityType == "note") {
        val conflict =
          decryptNoteConflictForDisplay(noteConflictFromJson(JSONObject(raw.conflictJson)))
        if (choice == "duplicate-both") {
          val remote = conflict.remote.record
          val local = conflict.local.record
          db.putNote(
            crypto.encryptNoteFields(
              remote.copy(
                syncStatus = "synced",
                lastSyncedVersion = remote.version,
                lastSyncedAt = now,
              )
            )
          )
          db.putNote(
            crypto.encryptNoteFields(
              local.copy(
                id = newId(),
                title = if (local.title.isNotBlank()) "${local.title} copy" else "",
                createdAt = now,
                updatedAt = now,
                deviceId = device.id,
                version = 1,
                syncStatus = "pending",
                lastSyncedVersion = 0,
                lastSyncedAt = null,
              )
            )
          )
        } else {
          val selected = chooseConflictVersion(conflict, choice)
          val record = selected.record
          val isRemote = selected.source == "remote"
          db.putNote(
            crypto.encryptNoteFields(
              record.copy(
                deviceId = if (isRemote) record.deviceId else device.id,
                version = if (isRemote) conflict.remote.version else conflict.remote.version + 1,
                syncStatus = if (isRemote) "synced" else "pending",
                lastSyncedVersion = conflict.remote.version,
                lastSyncedAt = if (isRemote) now else null,
              )
            )
          )
        }
      } else {
        val conflict =
          decryptNotebookConflictForDisplay(notebookConflictFromJson(JSONObject(raw.conflictJson)))
        val assignedNoteIds =
          JSONObject(raw.conflictJson).optJSONArray(LOCAL_ASSIGNED_NOTE_IDS_KEY).toStringList()
        if (conflict.reason == "duplicate_name") {
          // The server never accepted this notebook, so notes pushed with it lost the assignment;
          // restore it so the remap below moves it to the kept notebook.
          restoreRecordedNotebookAssignments(conflict.entityId, assignedNoteIds, device, now)
          resolveDuplicateNotebookNameConflict(conflict, choice, device, now)
        } else if (choice == "duplicate-both") {
          val remote = conflict.remote.record
          val local = conflict.local.record
          val copyId = newId()
          if (remote.deletedAt != null) {
            // Notes pushed while the notebook was deleted lost the assignment; restore it so the
            // remap below moves it to the copy. Only for a remote delete: after a remote edit, a
            // note without the notebook may have been moved out on purpose.
            restoreRecordedNotebookAssignments(local.id, assignedNoteIds, device, now)
          }
          db.putNotebook(
            crypto.encryptNotebookFields(
              remote.copy(
                syncStatus = "synced",
                lastSyncedVersion = remote.version,
                lastSyncedAt = now,
              )
            )
          )
          db.putNotebook(
            crypto.encryptNotebookFields(
              local.copy(
                id = copyId,
                name = "${local.name} copy",
                nameHash = null,
                createdAt = now,
                updatedAt = now,
                deviceId = device.id,
                version = 1,
                syncStatus = "pending",
                lastSyncedVersion = 0,
                lastSyncedAt = null,
              )
            )
          )
          remapLocalNoteNotebookReferences(local.id, copyId, device, now)
        } else {
          val selected = chooseConflictVersion(conflict, choice)
          val record = selected.record
          val isRemote = selected.source == "remote"
          db.putNotebook(
            crypto.encryptNotebookFields(
              record.copy(
                deviceId = if (isRemote) record.deviceId else device.id,
                version = if (isRemote) conflict.remote.version else conflict.remote.version + 1,
                syncStatus = if (isRemote) "synced" else "pending",
                lastSyncedVersion = conflict.remote.version,
                lastSyncedAt = if (isRemote) now else null,
              )
            )
          )
          if (isRemote && record.deletedAt != null) {
            removeLocalNoteNotebookReferences(record.id, device, now)
          } else if (
            !isRemote && record.deletedAt == null && conflict.remote.record.deletedAt != null
          ) {
            // The notebook comes back after a remote delete. Notes pushed while it was deleted
            // were stored without it, so push their assignments again.
            restoreRecordedNotebookAssignments(record.id, assignedNoteIds, device, now)
            requeueLocalNoteNotebookReferences(record.id, device)
          }
        }
      }
      db.putConflict(
        raw.id,
        raw.entityType,
        raw.entityId,
        "resolved",
        raw.createdAt,
        raw.conflictJson,
      )
    }

  fun markdownExportFileName(): String = markdownArchiveFileName()

  suspend fun exportMarkdownZipTo(output: OutputStream, notebookIds: Set<String>? = null): String =
    withContext(Dispatchers.IO) {
      val notes =
        notesForMarkdownExport(db.allNotes().map { crypto.decryptNoteFields(it) }, notebookIds)
      val notebooks =
        db
          .allNotebooks()
          .map { crypto.decryptNotebookFields(it) }
          .let { allNotebooks ->
            if (notebookIds == null) allNotebooks else allNotebooks.filter { it.id in notebookIds }
          }
      writeMarkdownZip(notes, notebooks, output)
    }

  /** Decrypted notes of one notebook and its name, for a manuscript export. */
  suspend fun loadNotebookManuscriptSource(
    notebookId: String
  ): Pair<String, List<ManuscriptSourceNote>> =
    withContext(Dispatchers.IO) {
      withOpenDatabase {
        val notebook =
          db.getNotebook(notebookId)?.takeIf { it.deletedAt == null } ?: error("Notebook not found")
        val notes =
          db
            .allNotes()
            .filter {
              it.deletedAt == null && it.trashedAt == null && notebookId in noteNotebookIds(it)
            }
            .map { crypto.decryptNoteFields(it) }
            .map { ManuscriptSourceNote(it.id, it.title, it.body, it.createdAt) }
        crypto.decryptNotebookFields(notebook).name to notes
      }
    }

  suspend fun importMarkdownFiles(files: List<MarkdownInputFile>): ImportNotesResult =
    withContext(Dispatchers.IO) { importMarkdownFilesInternal(files) }

  private fun loadPendingConflictsInternal(
    rawConflicts: List<RawConflict>,
    keyMaterial: String,
  ): List<LocalConflict> =
    rawConflicts.mapNotNull { raw ->
      if (raw.entityType == "note") {
        val conflict =
          decryptNoteConflictForDisplay(
            noteConflictFromJson(JSONObject(raw.conflictJson)),
            keyMaterial,
          )
        LocalConflict(
          raw.id,
          raw.entityType,
          raw.entityId,
          raw.status,
          raw.createdAt,
          conflict,
          null,
        )
      } else {
        val conflict =
          decryptNotebookConflictForDisplay(
            notebookConflictFromJson(JSONObject(raw.conflictJson)),
            keyMaterial,
          )
        LocalConflict(
          raw.id,
          raw.entityType,
          raw.entityId,
          raw.status,
          raw.createdAt,
          null,
          conflict,
        )
      }
    }

  private fun loadLastSyncPassInternal(): LastSyncPass =
    LastSyncPass(
      completedAt = db.getMeta("lastSyncPassAt"),
      pushed = db.getMeta("lastSyncPassPushed")?.toIntOrNull() ?: 0,
      pulled = db.getMeta("lastSyncPassPulled")?.toIntOrNull() ?: 0,
      conflicts = db.getMeta("lastSyncPassConflicts")?.toIntOrNull() ?: 0,
    )

  private fun loadSyncDebugInfoInternal(): SyncDebugInfo {
    val source = db.getMeta(LAST_SYNC_ERROR_SOURCE_KEY)
    val message = db.getMeta(LAST_SYNC_ERROR_MESSAGE_KEY).orEmpty()
    val prefix = source?.takeIf { it.isNotBlank() }?.let { "$it: " }.orEmpty()
    return SyncDebugInfo(
      lastErrorAt = db.getMeta(LAST_SYNC_ERROR_AT_KEY),
      lastErrorMessage = if (message.isBlank()) "" else "$prefix$message",
      lastErrorStack = db.getMeta(LAST_SYNC_ERROR_STACK_KEY).orEmpty(),
    )
  }

  private fun loadRepairDiagnosticsInternal(): RepairDiagnostics {
    val checkedAt = nowIso()
    val notes = db.allNotes()
    val notebooks = db.allNotebooks()
    val conflicts = db.rawConflicts()
    val revisionRaw = db.getMeta("lastPulledRevision")
    val revisionValue = revisionRaw?.toLongOrNull() ?: 0L
    val revisionValid = revisionRaw == null || revisionRaw.toLongOrNull()?.let { it >= 0 } == true
    val lastPulledAt = db.getMeta("lastPulledAt")?.takeIf { it.isNotBlank() }
    val lastCursorReset = db.getMeta(LAST_PULL_CURSOR_RESET_KEY)?.takeIf { it.isNotBlank() }
    val encryptionAudit = db.getMeta(ENCRYPTION_AUDIT_VERSION_KEY)
    val workspaceOwner = db.getMeta(LOCAL_WORKSPACE_OWNER_KEY)
    val hasSession = getStoredSession() != null
    val storedKeyMaterial = crypto.getStoredEncryptionKeyMaterial()
    val hasKeyMaterial = storedKeyMaterial != null && crypto.hasStoredEncryptionKeyMaterial()
    val hasLocalRecords = notes.isNotEmpty() || notebooks.isNotEmpty() || conflicts.isNotEmpty()
    val keyMaterialCanReadWorkspace =
      storedKeyMaterial != null &&
        (!hasLocalRecords ||
          workspaceCanUseKeyMaterial(notes, notebooks, conflicts, storedKeyMaterial))
    val storedKeyMaterialCannotReadWorkspace =
      storedKeyMaterial != null && hasLocalRecords && !keyMaterialCanReadWorkspace
    val pendingCount =
      notes.count { it.syncStatus == "pending" } + notebooks.count { it.syncStatus == "pending" }
    val pendingConflictCount = conflicts.count { it.status == "pending" }
    val canResetPullCursor =
      !lastPulledAt.isNullOrBlank() || (revisionRaw != null && revisionRaw != "0") || !revisionValid
    val canResetDeviceSync =
      hasSession ||
        storedKeyMaterial != null ||
        workspaceOwner != null ||
        prefs.getString(LAST_USERNAME_KEY, null) != null ||
        securePrefs.contains(DEVICE_TRUST_SECRET_KEY)

    val entries =
      listOf(
        repairDiagnosticEntry(
          "Encryption key material",
          if (storedKeyMaterialCannotReadWorkspace || (hasSession && !hasKeyMaterial)) "error"
          else "ok",
          when {
            storedKeyMaterialCannotReadWorkspace ->
              "Stored note key material cannot unlock this workspace. Reset device sync, then sign in with your password to restore the account key."
            hasSession && !hasKeyMaterial ->
              "A signed-in device has no note key material. Sign in again before syncing encrypted notes."
            hasKeyMaterial -> "Key material is available for local encryption checks and sync."
            else ->
              "No account session is stored on this device; local-only writing remains available."
          },
        ),
        repairDiagnosticEntry(
          "Encryption audit",
          if (encryptionAudit == ENCRYPTION_AUDIT_VERSION || !hasLocalRecords) "ok" else "warning",
          when {
            encryptionAudit == ENCRYPTION_AUDIT_VERSION ->
              "Stored notes, notebooks, and conflicts have passed the current local encryption audit."
            !hasLocalRecords -> "No local note records need an encryption audit yet."
            hasKeyMaterial ->
              "The next startup or sync will scan encrypted local records and repair current envelopes where possible."
            else -> "The local encryption audit is pending until key material is available."
          },
        ),
        repairDiagnosticEntry(
          "Pull cursor",
          if (revisionValid && !(lastPulledAt != null && revisionValue == 0L)) "ok" else "warning",
          pullCursorDiagnosticDetail(
            revisionRaw,
            revisionValid,
            revisionValue,
            lastPulledAt,
            lastCursorReset,
          ),
        ),
        repairDiagnosticEntry(
          "Pending local changes",
          "ok",
          if (pendingCount == 1) {
            "1 local change is queued; local writes stay available while offline."
          } else {
            "$pendingCount local changes are queued; local writes stay available while offline."
          },
        ),
        repairDiagnosticEntry(
          "Pending conflicts",
          if (pendingConflictCount > 0) "warning" else "ok",
          when (pendingConflictCount) {
            0 -> "No unresolved sync conflicts are stored locally."
            1 ->
              "1 explicit conflict is waiting for a choice; no side will be overwritten silently."
            else ->
              "$pendingConflictCount explicit conflicts are waiting for choices; no side will be overwritten silently."
          },
        ),
        repairDiagnosticEntry(
          "Local sync metadata",
          if (invalidLocalSyncRecordCount(notes, notebooks) > 0) "warning" else "ok",
          localSyncMetadataDetail(notes, notebooks),
        ),
        repairDiagnosticEntry(
          "Notebook links",
          if (invalidNotebookLinkCount(notes) > 0) "warning" else "ok",
          notebookLinksDetail(notes),
        ),
        repairDiagnosticEntry(
          "Workspace owner",
          "ok",
          if (workspaceOwner.isNullOrBlank()) {
            "Local workspace is not bound to a remote account yet."
          } else {
            "Local workspace is bound to $workspaceOwner."
          },
        ),
      )

    return RepairDiagnostics(
      checkedAt = checkedAt,
      issueCount = entries.count { it.status != "ok" },
      canResetPullCursor = canResetPullCursor,
      canResetDeviceSync = canResetDeviceSync,
      entries = entries,
    )
  }

  private fun repairDiagnosticEntry(label: String, status: String, detail: String) =
    RepairDiagnosticEntry(label, status, detail)

  private fun pullCursorDiagnosticDetail(
    revisionRaw: String?,
    revisionValid: Boolean,
    revisionValue: Long,
    lastPulledAt: String?,
    lastCursorReset: String?,
  ): String {
    if (!revisionValid) {
      return "The stored pull cursor is invalid; reset it before the next recovery sync."
    }
    if (lastPulledAt != null && revisionValue == 0L) {
      return "A legacy timestamp cursor is present without a revision cursor; reset it to force a revision-0 recovery pull."
    }
    val cursor = revisionRaw ?: "none"
    val resetCopy = lastCursorReset?.let { " Last reset at $it." }.orEmpty()
    return "Cursor revision $cursor is ready for stable incremental pulls.$resetCopy"
  }

  private fun invalidLocalSyncRecordCount(
    notes: List<LocalNote>,
    notebooks: List<LocalNotebook>,
  ): Int =
    notes.count { invalidLocalSyncRecord(it) } + notebooks.count { invalidLocalSyncRecord(it) }

  private fun invalidLocalSyncRecord(record: LocalNote): Boolean =
    invalidLocalSyncRecord(record.version, record.lastSyncedVersion, record.syncStatus)

  private fun invalidLocalSyncRecord(record: LocalNotebook): Boolean =
    invalidLocalSyncRecord(record.version, record.lastSyncedVersion, record.syncStatus)

  private fun invalidLocalSyncRecord(
    version: Int,
    lastSyncedVersion: Int,
    syncStatus: String,
  ): Boolean {
    if (syncStatus !in VALID_SYNC_STATUSES) return true
    if (version < 0 || lastSyncedVersion < 0) return true
    if (syncStatus == "pending" && lastSyncedVersion > 0 && version <= lastSyncedVersion) {
      return true
    }
    return syncStatus == "synced" && version < lastSyncedVersion
  }

  private fun localSyncMetadataDetail(
    notes: List<LocalNote>,
    notebooks: List<LocalNotebook>,
  ): String {
    val count = invalidLocalSyncRecordCount(notes, notebooks)
    return if (count == 0) {
      "Record versions, base versions, and sync states are internally consistent."
    } else {
      "$count records have inconsistent local sync metadata; export before manual repair."
    }
  }

  private fun invalidNotebookLinkCount(notes: List<LocalNote>): Int =
    notes.count { note ->
      val rawIds =
        if (note.notebookIds.isNotEmpty()) note.notebookIds.filter { it.isNotBlank() }
        else note.notebookId?.let { listOf(it) } ?: emptyList()
      val normalizedIds = rawIds.distinct()
      rawIds.size != normalizedIds.size ||
        note.notebookId != primaryNotebookId(normalizedIds) ||
        noteNotebookIds(note) != normalizedIds
    }

  private fun notebookLinksDetail(notes: List<LocalNote>): String {
    val count = invalidNotebookLinkCount(notes)
    return if (count == 0) {
      "Note notebook assignments are normalized for sync."
    } else {
      "$count notes have denormalized notebook assignments."
    }
  }

  private fun recordLastSyncPass(result: SyncRunResult) {
    val now = nowIso()
    db.putMeta("lastSyncPassAt", now)
    db.putMeta("lastSyncPassPushed", result.pushed.toString())
    db.putMeta("lastSyncPassPulled", result.pulled.toString())
    db.putMeta("lastSyncPassConflicts", result.conflicts.toString())
  }

  private fun recordSyncErrorInternal(error: Throwable, source: String) {
    db.putMeta(LAST_SYNC_ERROR_AT_KEY, nowIso())
    db.putMeta(LAST_SYNC_ERROR_SOURCE_KEY, source)
    db.putMeta(LAST_SYNC_ERROR_MESSAGE_KEY, syncErrorMessage(error))
    db.putMeta(LAST_SYNC_ERROR_STACK_KEY, error.stackTraceToString())
    recordDebugLog("error", source, syncErrorMessage(error), error.stackTraceToString())
  }

  private fun clearSyncErrorInternal() {
    db.deleteMeta(LAST_SYNC_ERROR_AT_KEY)
    db.deleteMeta(LAST_SYNC_ERROR_SOURCE_KEY)
    db.deleteMeta(LAST_SYNC_ERROR_MESSAGE_KEY)
    db.deleteMeta(LAST_SYNC_ERROR_STACK_KEY)
  }

  private fun syncErrorMessage(error: Throwable): String =
    error.message?.takeIf { it.isNotBlank() }
      ?: error::class.java.simpleName.takeIf { it.isNotBlank() }
      ?: "Sync failed"

  private fun markAcceptedChanges(
    accepted: List<AcceptedChange>,
    syncedAt: String,
    pushedNotes: List<Pair<LocalNote, Int>>,
    pushedNotebooks: List<Pair<LocalNotebook, Int>>,
  ) {
    val pushedNoteById = pushedNotes.associate { it.first.id to it.first }
    val pushedNotebookById = pushedNotebooks.associate { it.first.id to it.first }
    for (change in accepted) {
      if (change.entityType == "note") {
        val note = db.getNote(change.id) ?: continue
        val pushed = pushedNoteById[change.id]
        val stillMatches =
          pushed == null || (note.version == pushed.version && note.updatedAt == pushed.updatedAt)
        db.putNote(
          note.copy(
            version = if (stillMatches) change.version else note.version,
            syncStatus = if (stillMatches) "synced" else "pending",
            lastSyncedVersion = change.version,
            lastSyncedAt = syncedAt,
          )
        )
      } else {
        val notebook = db.getNotebook(change.id) ?: continue
        val pushed = pushedNotebookById[change.id]
        val stillMatches =
          pushed == null ||
            (notebook.version == pushed.version && notebook.updatedAt == pushed.updatedAt)
        db.putNotebook(
          notebook.copy(
            version = if (stillMatches) change.version else notebook.version,
            syncStatus = if (stillMatches) "synced" else "pending",
            lastSyncedVersion = change.version,
            lastSyncedAt = syncedAt,
          )
        )
      }
    }
  }

  private fun applyRemoteDeletes(
    noteIds: List<String>,
    notebookIds: List<String>,
    deviceIds: List<String>,
  ): List<String> {
    val notebookIdsForReferenceCleanup = mutableListOf<String>()
    noteIds.distinct().forEach { id ->
      val note = db.getNote(id)
      if (note != null && note.syncStatus != "pending" && note.syncStatus != "conflict")
        db.deleteNote(id)
    }
    notebookIds.distinct().forEach { id ->
      val notebook = db.getNotebook(id)
      if (notebook == null) {
        notebookIdsForReferenceCleanup += id
      } else if (notebook.syncStatus != "pending" && notebook.syncStatus != "conflict") {
        db.deleteNotebookRow(id)
        notebookIdsForReferenceCleanup += id
      }
    }
    deviceIds.distinct().forEach { db.deleteDevice(it) }
    return notebookIdsForReferenceCleanup
  }

  private fun mergeRemoteChanges(
    notes: List<LocalNote>,
    notebooks: List<LocalNotebook>,
    syncedAt: String,
    currentDevice: Device,
  ) {
    notebooks.forEach { mergeRemoteNotebook(it, syncedAt, currentDevice) }
    notes.forEach { mergeRemoteNote(it, syncedAt, currentDevice) }
    val deletedNotebookIds =
      notebooks
        .filter { it.deletedAt != null }
        .mapNotNull { remote ->
          val local = db.getNotebook(remote.id)
          if (
            local?.deletedAt != null &&
              local.syncStatus != "pending" &&
              local.syncStatus != "conflict"
          )
            remote.id
          else null
        }
    removeDeletedNotebookReferences(deletedNotebookIds, syncedAt, currentDevice)
  }

  private fun mergeRemoteNote(remote: LocalNote, syncedAt: String, currentDevice: Device) {
    crypto.assertSupportedEncryptedText(remote.title)
    crypto.assertSupportedEncryptedText(remote.body)
    val local = db.getNote(remote.id)
    val remotePlain = crypto.decryptNoteFields(remote)
    val remoteStored = crypto.encryptNoteFields(remotePlain)
    val shouldRepublish =
      !crypto.isCurrentEncryptedText(remote.title) ||
        !crypto.isCurrentEncryptedText(remote.body) ||
        remote.titleHash != remoteStored.titleHash ||
        remote.bodyHash != remoteStored.bodyHash
    val remoteLocal =
      remoteStored.copy(
        deviceId = if (shouldRepublish) currentDevice.id else remoteStored.deviceId,
        version = if (shouldRepublish) nextVersionAfter(remote.version) else remoteStored.version,
        syncStatus = if (shouldRepublish) "pending" else "synced",
        lastSyncedVersion = remote.version,
        lastSyncedAt = syncedAt,
      )
    if (local == null) {
      db.putNote(remoteLocal)
      return
    }
    val localPlain = crypto.decryptNoteFields(local)
    if (
      local.syncStatus == "pending" &&
        local.lastSyncedVersion != remote.version &&
        recordsDiffer(localPlain, remotePlain)
    ) {
      if (remote.deviceId == prefs.getString(DEVICE_KEY, null)) {
        if (remote.version > local.lastSyncedVersion) {
          db.putNote(local.copy(lastSyncedVersion = remote.version, lastSyncedAt = syncedAt))
        }
        return
      }
      saveNoteConflict(
        SyncConflict(
          id = newId(),
          entityType = "note",
          entityId = remote.id,
          reason = "remote_changed",
          local =
            ConflictVersion(
              "local",
              local.deviceId,
              deviceName(local.deviceId),
              local.updatedAt,
              local.version,
              previewText(localPlain),
              localPlain,
            ),
          remote =
            ConflictVersion(
              "remote",
              remote.deviceId,
              deviceName(remote.deviceId),
              remote.updatedAt,
              remote.version,
              previewText(remotePlain),
              remotePlain,
            ),
        )
      )
      return
    }
    if (local.syncStatus != "pending" && local.syncStatus != "conflict") db.putNote(remoteLocal)
  }

  private fun mergeRemoteNotebook(remote: LocalNotebook, syncedAt: String, currentDevice: Device) {
    crypto.assertSupportedEncryptedText(remote.name)
    val local = db.getNotebook(remote.id)
    val remotePlain = crypto.decryptNotebookFields(remote)
    val remoteStored = crypto.encryptNotebookFields(remotePlain)
    val shouldRepublish =
      !crypto.isCurrentEncryptedText(remote.name) || remote.nameHash != remoteStored.nameHash
    val remoteLocal =
      remoteStored.copy(
        deviceId = if (shouldRepublish) currentDevice.id else remoteStored.deviceId,
        version = if (shouldRepublish) nextVersionAfter(remote.version) else remoteStored.version,
        syncStatus = if (shouldRepublish) "pending" else "synced",
        lastSyncedVersion = remote.version,
        lastSyncedAt = syncedAt,
      )
    if (local == null) {
      db.putNotebook(remoteLocal)
      return
    }
    val localPlain = crypto.decryptNotebookFields(local)
    if (
      local.syncStatus == "pending" &&
        local.lastSyncedVersion != remote.version &&
        recordsDiffer(localPlain, remotePlain)
    ) {
      if (remote.deviceId == prefs.getString(DEVICE_KEY, null)) {
        if (remote.version > local.lastSyncedVersion) {
          db.putNotebook(local.copy(lastSyncedVersion = remote.version, lastSyncedAt = syncedAt))
        }
        return
      }
      saveNotebookConflict(
        SyncConflict(
          id = newId(),
          entityType = "notebook",
          entityId = remote.id,
          reason = "remote_changed",
          local =
            ConflictVersion(
              "local",
              local.deviceId,
              deviceName(local.deviceId),
              local.updatedAt,
              local.version,
              previewText(localPlain),
              localPlain,
            ),
          remote =
            ConflictVersion(
              "remote",
              remote.deviceId,
              deviceName(remote.deviceId),
              remote.updatedAt,
              remote.version,
              previewText(remotePlain),
              remotePlain,
            ),
        )
      )
      return
    }
    if (local.syncStatus != "pending" && local.syncStatus != "conflict") db.putNotebook(remoteLocal)
  }

  private fun saveNoteConflict(conflict: SyncConflict<LocalNote>) {
    repeat(3) {
      val current = db.getNote(conflict.entityId)
      val effective =
        current?.let {
          conflict.copy(
            local =
              conflict.local.copy(
                deviceId = it.deviceId,
                deviceName = deviceName(it.deviceId),
                updatedAt = it.updatedAt,
                version = it.version,
                record = it,
              )
          )
        } ?: conflict
      val stored = encryptNoteConflictForStorage(effective)
      val createdAt = nowIso()
      if (
        db.putConflictIfEntityUnchanged(
          "notes",
          stored.entityId,
          current?.version,
          current?.updatedAt,
          stored.id,
          stored.entityType,
          createdAt,
          noteConflictToJson(stored).toString(),
        )
      ) {
        return
      }
    }
    error("Local note kept changing while its sync conflict was saved")
  }

  private fun repairSameDevicePendingConflicts(syncedAt: String = nowIso()) {
    db.rawConflicts("pending").forEach { raw ->
      val absorbed =
        when (raw.entityType) {
          "note" ->
            absorbSameDevicePushNoteConflict(
              noteConflictFromJson(JSONObject(raw.conflictJson)),
              syncedAt,
            )
          "notebook" ->
            absorbSameDevicePushNotebookConflict(
              notebookConflictFromJson(JSONObject(raw.conflictJson)),
              syncedAt,
            )
          else -> false
        }
      if (absorbed) {
        db.putConflict(
          raw.id,
          raw.entityType,
          raw.entityId,
          "resolved",
          raw.createdAt,
          raw.conflictJson,
        )
      }
    }
  }

  private fun absorbSameDevicePushNoteConflict(
    conflict: SyncConflict<LocalNote>,
    syncedAt: String,
  ): Boolean {
    if (conflict.reason != "remote_changed") return false
    if (conflict.remote.deviceId != prefs.getString(DEVICE_KEY, null)) return false
    val note = db.getNote(conflict.entityId) ?: return true
    db.putNote(
      note.copy(
        syncStatus = if (note.syncStatus == "deleted") "deleted" else "pending",
        lastSyncedVersion = maxOf(note.lastSyncedVersion, conflict.remote.version),
        lastSyncedAt = syncedAt,
      )
    )
    return true
  }

  private fun saveNotebookConflict(conflict: SyncConflict<LocalNotebook>) {
    repeat(3) {
      val current = db.getNotebook(conflict.entityId)
      val effective =
        current?.let {
          conflict.copy(
            local =
              conflict.local.copy(
                deviceId = it.deviceId,
                deviceName = deviceName(it.deviceId),
                updatedAt = it.updatedAt,
                version = it.version,
                record = it,
              )
          )
        } ?: conflict
      val stored = encryptNotebookConflictForStorage(effective)
      val createdAt = nowIso()
      // Local only: notes assigned to the notebook now. The server drops assignments to a notebook
      // it does not accept and a pull then removes them locally, so resolving restores them.
      val assignedNoteIds =
        db
          .allNotes()
          .filter { it.deletedAt == null && conflict.entityId in noteNotebookIds(it) }
          .map { it.id }
      if (
        db.putConflictIfEntityUnchanged(
          "notebooks",
          stored.entityId,
          current?.version,
          current?.updatedAt,
          stored.id,
          stored.entityType,
          createdAt,
          notebookConflictToJson(stored)
            .put(LOCAL_ASSIGNED_NOTE_IDS_KEY, JSONArray(assignedNoteIds))
            .toString(),
        )
      ) {
        return
      }
    }
    error("Local notebook kept changing while its sync conflict was saved")
  }

  private fun absorbSameDevicePushNotebookConflict(
    conflict: SyncConflict<LocalNotebook>,
    syncedAt: String,
  ): Boolean {
    if (conflict.reason != "remote_changed") return false
    if (conflict.remote.deviceId != prefs.getString(DEVICE_KEY, null)) return false
    val notebook = db.getNotebook(conflict.entityId) ?: return true
    db.putNotebook(
      notebook.copy(
        syncStatus = if (notebook.syncStatus == "deleted") "deleted" else "pending",
        lastSyncedVersion = maxOf(notebook.lastSyncedVersion, conflict.remote.version),
        lastSyncedAt = syncedAt,
      )
    )
    return true
  }

  private fun encryptNoteConflictForStorage(
    conflict: SyncConflict<LocalNote>,
    keyMaterial: String = crypto.getEncryptionKeyMaterial(),
  ): SyncConflict<LocalNote> {
    val localPlain = crypto.decryptNoteFields(conflict.local.record, keyMaterial)
    val remotePlain = crypto.decryptNoteFields(conflict.remote.record, keyMaterial)
    return conflict.copy(
      local =
        conflict.local.copy(
          previewText = "",
          record = crypto.encryptNoteFields(localPlain, keyMaterial),
        ),
      remote =
        conflict.remote.copy(
          previewText = "",
          record = crypto.encryptNoteFields(remotePlain, keyMaterial),
        ),
    )
  }

  private fun resolveDuplicateNotebookNameConflict(
    conflict: SyncConflict<LocalNotebook>,
    choice: String,
    device: Device,
    now: String,
  ) {
    val local = conflict.local.record
    val remote = conflict.remote.record
    val selected =
      if (choice == "duplicate-both") conflict.local else chooseConflictVersion(conflict, choice)
    val keepRemote = choice != "duplicate-both" && selected.source == "remote"

    db.putNotebook(
      crypto.encryptNotebookFields(
        remote.copy(syncStatus = "synced", lastSyncedVersion = remote.version, lastSyncedAt = now)
      )
    )

    if (keepRemote) {
      remapLocalNoteNotebookReferences(local.id, remote.id, device, now)
      if (local.id != remote.id) db.deleteNotebookRow(local.id)
      return
    }

    val copyId = newId()
    val copyName =
      uniqueNotebookCopyName(
        local.name,
        db.allNotebooks().map { crypto.decryptNotebookFields(it) },
        setOf(local.id, remote.id, copyId),
      )
    db.putNotebook(
      crypto.encryptNotebookFields(
        local.copy(
          id = copyId,
          name = copyName,
          nameHash = null,
          createdAt = now,
          updatedAt = now,
          deviceId = device.id,
          version = 1,
          syncStatus = "pending",
          lastSyncedVersion = 0,
          lastSyncedAt = null,
        )
      )
    )
    remapLocalNoteNotebookReferences(local.id, copyId, device, now)
    if (local.id != copyId) db.deleteNotebookRow(local.id)
  }

  private fun remapLocalNoteNotebookReferences(
    fromNotebookId: String,
    toNotebookId: String,
    device: Device,
    updatedAt: String,
  ) {
    db
      .allNotes()
      .filter { it.syncStatus != "conflict" && it.syncStatus != "deleted" && it.deletedAt == null }
      .forEach { note ->
        val ids = noteNotebookIds(note)
        if (fromNotebookId !in ids) return@forEach
        val nextIds = remapNotebookIds(ids, fromNotebookId, toNotebookId)
        if (nextIds == ids) return@forEach
        db.putNote(
          note.copy(
            notebookIds = nextIds,
            notebookId = primaryNotebookId(nextIds),
            updatedAt = updatedAt,
            deviceId = device.id,
            version = safePendingVersion(note),
            syncStatus = "pending",
            lastSyncedAt = null,
          )
        )
      }
  }

  private fun removeDeletedNotebookReferences(
    notebookIds: List<String>,
    updatedAt: String,
    device: Device,
  ) {
    notebookIds
      .distinct()
      .filter { it.isNotBlank() }
      .forEach { removeLocalNoteNotebookReferences(it, device, updatedAt) }
  }

  /**
   * Adds a notebook back to notes that were assigned to it when its conflict was saved but have
   * since lost it, typically because the server dropped the assignment and a pull applied that.
   * Notes edited locally since then are left alone.
   */
  private fun restoreRecordedNotebookAssignments(
    notebookId: String,
    noteIds: List<String>,
    device: Device,
    updatedAt: String,
  ) {
    noteIds
      .mapNotNull { db.getNote(it) }
      .filter { it.syncStatus == "synced" && it.deletedAt == null }
      .forEach { note ->
        val ids = noteNotebookIds(note)
        if (notebookId in ids) return@forEach
        val nextIds = (ids + notebookId).distinct()
        db.putNote(
          note.copy(
            notebookIds = nextIds,
            notebookId = primaryNotebookId(nextIds),
            updatedAt = updatedAt,
            deviceId = device.id,
            version = safePendingVersion(note),
            syncStatus = "pending",
            lastSyncedAt = null,
          )
        )
      }
  }

  private fun requeueLocalNoteNotebookReferences(notebookId: String, device: Device) {
    db
      .allNotes()
      .filter { it.syncStatus == "synced" && it.deletedAt == null }
      .filter { notebookId in noteNotebookIds(it) }
      .forEach { note ->
        db.putNote(
          note.copy(
            deviceId = device.id,
            version = safePendingVersion(note),
            syncStatus = "pending",
            lastSyncedAt = null,
          )
        )
      }
  }

  private fun removeLocalNoteNotebookReferences(
    notebookId: String,
    device: Device,
    updatedAt: String,
  ) {
    db
      .allNotes()
      .filter { it.syncStatus != "conflict" && it.syncStatus != "deleted" && it.deletedAt == null }
      .forEach { note ->
        val ids = noteNotebookIds(note)
        if (notebookId !in ids) return@forEach
        val nextIds = ids.filter { it != notebookId }.distinct()
        if (nextIds == ids) return@forEach
        db.putNote(
          note.copy(
            notebookIds = nextIds,
            notebookId = primaryNotebookId(nextIds),
            updatedAt = updatedAt,
            deviceId = device.id,
            version = safePendingVersion(note),
            syncStatus = "pending",
            lastSyncedAt = null,
          )
        )
      }
  }

  private fun decryptNoteConflictForDisplay(
    conflict: SyncConflict<LocalNote>,
    keyMaterial: String = crypto.getEncryptionKeyMaterial(),
  ): SyncConflict<LocalNote> {
    val local = crypto.decryptNoteFields(conflict.local.record, keyMaterial)
    val remote = crypto.decryptNoteFields(conflict.remote.record, keyMaterial)
    return conflict.copy(
      local = conflict.local.copy(previewText = previewText(local), record = local),
      remote = conflict.remote.copy(previewText = previewText(remote), record = remote),
    )
  }

  private fun encryptNotebookConflictForStorage(
    conflict: SyncConflict<LocalNotebook>,
    keyMaterial: String = crypto.getEncryptionKeyMaterial(),
  ): SyncConflict<LocalNotebook> {
    val localPlain = crypto.decryptNotebookFields(conflict.local.record, keyMaterial)
    val remotePlain = crypto.decryptNotebookFields(conflict.remote.record, keyMaterial)
    return conflict.copy(
      local =
        conflict.local.copy(
          previewText = "",
          record = crypto.encryptNotebookFields(localPlain, keyMaterial),
        ),
      remote =
        conflict.remote.copy(
          previewText = "",
          record = crypto.encryptNotebookFields(remotePlain, keyMaterial),
        ),
    )
  }

  private fun decryptNotebookConflictForDisplay(
    conflict: SyncConflict<LocalNotebook>,
    keyMaterial: String = crypto.getEncryptionKeyMaterial(),
  ): SyncConflict<LocalNotebook> {
    val local = crypto.decryptNotebookFields(conflict.local.record, keyMaterial)
    val remote = crypto.decryptNotebookFields(conflict.remote.record, keyMaterial)
    return conflict.copy(
      local = conflict.local.copy(previewText = previewText(local), record = local),
      remote = conflict.remote.copy(previewText = previewText(remote), record = remote),
    )
  }

  private fun <T> chooseConflictVersion(
    conflict: SyncConflict<T>,
    choice: String,
  ): ConflictVersion<T> {
    if (choice == "keep-local") return conflict.local
    if (choice == "keep-remote") return conflict.remote
    val order = compareConflictVersions(conflict.local, conflict.remote)
    return if (choice == "keep-newer") {
      if (order >= 0) conflict.local else conflict.remote
    } else {
      if (order <= 0) conflict.local else conflict.remote
    }
  }

  private fun <T> compareConflictVersions(
    local: ConflictVersion<T>,
    remote: ConflictVersion<T>,
  ): Int {
    val localTime =
      runCatching { java.time.Instant.parse(local.updatedAt).toEpochMilli() }.getOrNull()
    val remoteTime =
      runCatching { java.time.Instant.parse(remote.updatedAt).toEpochMilli() }.getOrNull()
    if (localTime != null && remoteTime != null && localTime != remoteTime)
      return localTime.compareTo(remoteTime)
    if ((localTime != null) != (remoteTime != null)) return if (localTime != null) 1 else -1
    return local.version.compareTo(remote.version)
  }

  private fun safeRevisionCursor(
    serverRevision: Long,
    previousRevision: Long,
    hasMore: Boolean,
  ): Long {
    if (
      previousRevision < 0 ||
        serverRevision < 0 ||
        serverRevision < previousRevision ||
        (hasMore && serverRevision == previousRevision)
    ) {
      throw IllegalStateException(
        "Sync pull cursor did not advance (previous $previousRevision, server $serverRevision, hasMore $hasMore)"
      )
    }
    return serverRevision
  }

  private fun assertLocalWorkspaceCanUseAccountInternal(
    username: String,
    fallbackOwnerUsername: String?,
  ) {
    val normalized = username.trim().lowercase()
    val storedOwner = db.getMeta(LOCAL_WORKSPACE_OWNER_KEY)
    val fallback = fallbackOwnerUsername?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
    val currentOwner = storedOwner ?: fallback
    val hasData =
      db.allNotes().isNotEmpty() || db.allNotebooks().isNotEmpty() || db.rawConflicts().isNotEmpty()
    if (currentOwner != null && currentOwner != normalized && hasData) {
      if (!localWorkspaceHasUnsyncedData()) return
      throw IllegalStateException(
        "Local notes on this device belong to $currentOwner. Sign in as $currentOwner to sync or export them before using another account here. If this is only test data, clear the app's local data first."
      )
    }
  }

  private fun prepareLocalWorkspaceForAccountInternal(
    username: String,
    fallbackOwnerUsername: String?,
  ): Boolean {
    val normalized = username.trim().lowercase()
    val storedOwner = db.getMeta(LOCAL_WORKSPACE_OWNER_KEY)
    val fallback = fallbackOwnerUsername?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
    val currentOwner = storedOwner ?: fallback
    val hasData =
      db.allNotes().isNotEmpty() || db.allNotebooks().isNotEmpty() || db.rawConflicts().isNotEmpty()
    if (currentOwner == null || currentOwner == normalized || !hasData) return false

    assertLocalWorkspaceCanUseAccountInternal(username, fallbackOwnerUsername)
    db.clearAll()
    return true
  }

  private fun localWorkspaceHasUnsyncedData(): Boolean =
    db.allNotes().any { it.syncStatus != "synced" } ||
      db.allNotebooks().any { it.syncStatus != "synced" } ||
      db.rawConflicts().any { it.status != "resolved" }

  private fun rememberLocalWorkspaceAccount(username: String) {
    val normalized = username.trim().lowercase()
    if (normalized.isNotEmpty()) db.putMeta(LOCAL_WORKSPACE_OWNER_KEY, normalized)
  }

  private fun preflightReencryptLocalNotesInternal(previousMaterial: String, nextMaterial: String) {
    if (previousMaterial == nextMaterial) return
    db.allNotes().forEach { crypto.reencryptNoteFields(it, previousMaterial, nextMaterial) }
    db.allNotebooks().forEach { crypto.reencryptNotebookFields(it, previousMaterial, nextMaterial) }
    db.rawConflicts().forEach { raw ->
      when (raw.entityType) {
        "note" ->
          encryptNoteConflictForStorage(
            decryptNoteConflictForDisplay(
              noteConflictFromJson(JSONObject(raw.conflictJson)),
              previousMaterial,
            ),
            nextMaterial,
          )
        "notebook" ->
          encryptNotebookConflictForStorage(
            decryptNotebookConflictForDisplay(
              notebookConflictFromJson(JSONObject(raw.conflictJson)),
              previousMaterial,
            ),
            nextMaterial,
          )
      }
    }
  }

  private fun reencryptLocalNotesInternal(previousMaterial: String, nextMaterial: String) {
    if (previousMaterial == nextMaterial) return
    val device = runCatching { db.getDevice(prefs.getString(DEVICE_KEY, "") ?: "") }.getOrNull()
    val deviceId = device?.id ?: prefs.getString(DEVICE_KEY, null) ?: newId()
    db.allNotes().forEach { note ->
      val updated =
        crypto
          .reencryptNoteFields(note, previousMaterial, nextMaterial)
          .copy(
            deviceId = deviceId,
            version = note.version + 1,
            syncStatus =
              if (note.syncStatus == "conflict" || note.syncStatus == "deleted") note.syncStatus
              else "pending",
          )
      db.putNote(updated)
    }
    db.allNotebooks().forEach { notebook ->
      val updated =
        crypto
          .reencryptNotebookFields(notebook, previousMaterial, nextMaterial)
          .copy(
            deviceId = deviceId,
            version = notebook.version + 1,
            syncStatus =
              if (notebook.syncStatus == "conflict" || notebook.syncStatus == "deleted")
                notebook.syncStatus
              else "pending",
          )
      db.putNotebook(updated)
    }
    reencryptLocalConflictsInternal(previousMaterial, nextMaterial)
    db.putMeta(ENCRYPTION_AUDIT_VERSION_KEY, ENCRYPTION_AUDIT_VERSION)
  }

  private fun reencryptLocalRecordsReadableByPreviousOrNextInternal(
    previousMaterials: List<String>,
    nextMaterial: String,
  ) {
    if (previousMaterials.isEmpty()) throw IllegalStateException(ENCRYPTION_DECRYPT_FAILED_MESSAGE)
    val device = runCatching { db.getDevice(prefs.getString(DEVICE_KEY, "") ?: "") }.getOrNull()
    val deviceId = device?.id ?: prefs.getString(DEVICE_KEY, null) ?: newId()
    db.allNotes().forEach { note ->
      if (noteCanUseKeyMaterial(note, nextMaterial)) return@forEach
      val previousMaterial =
        previousMaterials.firstOrNull { noteCanUseKeyMaterial(note, it) }
          ?: throw IllegalStateException(ENCRYPTION_DECRYPT_FAILED_MESSAGE)
      if (previousMaterial == nextMaterial) {
        throw IllegalStateException(ENCRYPTION_DECRYPT_FAILED_MESSAGE)
      }
      val updated =
        crypto
          .reencryptNoteFields(note, previousMaterial, nextMaterial)
          .copy(
            deviceId = deviceId,
            version = note.version + 1,
            syncStatus =
              if (note.syncStatus == "conflict" || note.syncStatus == "deleted") note.syncStatus
              else "pending",
          )
      db.putNote(updated)
    }
    db.allNotebooks().forEach { notebook ->
      if (notebookCanUseKeyMaterial(notebook, nextMaterial)) return@forEach
      val previousMaterial =
        previousMaterials.firstOrNull { notebookCanUseKeyMaterial(notebook, it) }
          ?: throw IllegalStateException(ENCRYPTION_DECRYPT_FAILED_MESSAGE)
      if (previousMaterial == nextMaterial) {
        throw IllegalStateException(ENCRYPTION_DECRYPT_FAILED_MESSAGE)
      }
      val updated =
        crypto
          .reencryptNotebookFields(notebook, previousMaterial, nextMaterial)
          .copy(
            deviceId = deviceId,
            version = notebook.version + 1,
            syncStatus =
              if (notebook.syncStatus == "conflict" || notebook.syncStatus == "deleted")
                notebook.syncStatus
              else "pending",
          )
      db.putNotebook(updated)
    }
    db.rawConflicts().forEach { raw ->
      if (conflictCanUseKeyMaterial(raw, nextMaterial)) return@forEach
      val previousMaterial =
        previousMaterials.firstOrNull { conflictCanUseKeyMaterial(raw, it) }
          ?: throw IllegalStateException(ENCRYPTION_DECRYPT_FAILED_MESSAGE)
      if (previousMaterial == nextMaterial) {
        throw IllegalStateException(ENCRYPTION_DECRYPT_FAILED_MESSAGE)
      }
      reencryptLocalConflictInternal(raw, previousMaterial, nextMaterial)
    }
  }

  private fun reencryptLocalConflictsInternal(previousMaterial: String, nextMaterial: String) {
    db.rawConflicts().forEach { raw ->
      reencryptLocalConflictInternal(raw, previousMaterial, nextMaterial)
    }
  }

  private fun reencryptLocalConflictInternal(
    raw: RawConflict,
    previousMaterial: String,
    nextMaterial: String,
  ) {
    when (raw.entityType) {
      "note" -> {
        val decrypted =
          decryptNoteConflictForDisplay(
            noteConflictFromJson(JSONObject(raw.conflictJson)),
            previousMaterial,
          )
        val stored = encryptNoteConflictForStorage(decrypted, nextMaterial)
        db.putConflict(
          raw.id,
          raw.entityType,
          raw.entityId,
          raw.status,
          raw.createdAt,
          noteConflictToJson(stored).toString(),
        )
      }
      "notebook" -> {
        val decrypted =
          decryptNotebookConflictForDisplay(
            notebookConflictFromJson(JSONObject(raw.conflictJson)),
            previousMaterial,
          )
        val stored = encryptNotebookConflictForStorage(decrypted, nextMaterial)
        db.putConflict(
          raw.id,
          raw.entityType,
          raw.entityId,
          raw.status,
          raw.createdAt,
          notebookConflictJsonKeepingLocalFields(stored, raw.conflictJson),
        )
      }
    }
  }

  private fun ensureLocalConflictsEncryptedInternal(
    keyMaterial: String = crypto.getEncryptionKeyMaterial()
  ) {
    db.rawConflicts().forEach { raw ->
      when (raw.entityType) {
        "note" -> {
          val conflict = noteConflictFromJson(JSONObject(raw.conflictJson))
          assertNoteConflictDoesNotNeedLegacyMigration(conflict)
          val stored =
            encryptNoteConflictForStorage(
              decryptNoteConflictForDisplay(conflict, keyMaterial),
              keyMaterial,
            )
          db.putConflict(
            raw.id,
            raw.entityType,
            raw.entityId,
            raw.status,
            raw.createdAt,
            noteConflictToJson(stored).toString(),
          )
        }
        "notebook" -> {
          val conflict = notebookConflictFromJson(JSONObject(raw.conflictJson))
          assertNotebookConflictDoesNotNeedLegacyMigration(conflict)
          val stored =
            encryptNotebookConflictForStorage(
              decryptNotebookConflictForDisplay(conflict, keyMaterial),
              keyMaterial,
            )
          db.putConflict(
            raw.id,
            raw.entityType,
            raw.entityId,
            raw.status,
            raw.createdAt,
            notebookConflictJsonKeepingLocalFields(stored, raw.conflictJson),
          )
        }
      }
    }
  }

  private fun assertNoteConflictDoesNotNeedLegacyMigration(conflict: SyncConflict<LocalNote>) {
    crypto.assertSupportedEncryptedText(conflict.local.record.title)
    crypto.assertSupportedEncryptedText(conflict.local.record.body)
    crypto.assertSupportedEncryptedText(conflict.remote.record.title)
    crypto.assertSupportedEncryptedText(conflict.remote.record.body)
  }

  private fun assertNotebookConflictDoesNotNeedLegacyMigration(
    conflict: SyncConflict<LocalNotebook>
  ) {
    crypto.assertSupportedEncryptedText(conflict.local.record.name)
    crypto.assertSupportedEncryptedText(conflict.remote.record.name)
  }

  private fun deviceName(deviceId: String): String = db.getDevice(deviceId)?.name ?: deviceId

  private fun deviceSignature(device: Device): String = "${device.id}\u0000${device.name}"

  private fun deviceName(): String =
    if (Build.MODEL.isNullOrBlank()) "Android device" else Build.MODEL

  private fun importMarkdownFilesInternal(files: List<MarkdownInputFile>): ImportNotesResult {
    val payload = parseNotesMarkdownImportFiles(files)
    if (payload.notebooks.isEmpty() && payload.notes.isEmpty()) {
      throw IllegalStateException("Markdown import does not contain notes or notebooks")
    }

    val deviceId =
      prefs.getString(DEVICE_KEY, null) ?: newId().also { prefs.edit { putString(DEVICE_KEY, it) } }
    val device = db.getDevice(deviceId) ?: Device(deviceId, deviceName()).also { db.putDevice(it) }
    val notebookIdByName =
      db
        .allNotebooks()
        .map { crypto.decryptNotebookFields(it) }
        .filter { it.deletedAt == null }
        .associateBy { normalizedNotebookName(it.name) }
        .toMutableMap()
    val importedNoteIds = mutableListOf<String>()
    var importedNotebooks = 0
    var reusedNotebooks = 0
    var skippedNotes = 0

    fun ensureNotebook(name: String, createdAt: String? = null, updatedAt: String? = null): String {
      val trimmed = name.trim()
      val normalized = normalizedNotebookName(trimmed)
      notebookIdByName[normalized]?.let {
        reusedNotebooks += 1
        return it.id
      }
      val now = nowIso()
      val notebook =
        LocalNotebook(
          id = newId(),
          name = trimmed,
          nameHash = null,
          createdAt = createdAt ?: now,
          updatedAt = updatedAt ?: createdAt ?: now,
          deletedAt = null,
          deviceId = device.id,
          version = 1,
          syncStatus = "pending",
          lastSyncedVersion = 0,
          lastSyncedAt = null,
        )
      db.putNotebook(crypto.encryptNotebookFields(notebook))
      notebookIdByName[normalized] = notebook
      importedNotebooks += 1
      return notebook.id
    }

    payload.notebooks.forEach { ensureNotebook(it.name, it.createdAt, it.updatedAt) }
    val usedNoteIds = db.allNotes().mapTo(mutableSetOf()) { it.id }
    payload.notes.forEach { parsed ->
      if (parsed.title.isBlank() && parsed.body.isBlank()) {
        skippedNotes += 1
        return@forEach
      }
      val notebookIds = parsed.sourceNotebookNames.map { ensureNotebook(it) }.distinct()
      val now = nowIso()
      val createdAt = parsed.createdAt ?: parsed.updatedAt ?: now
      val updatedAt = parsed.updatedAt ?: createdAt
      val sourceId = parsed.sourceId?.trim().orEmpty()
      val id =
        sourceId.takeIf {
          it.isNotEmpty() && it.toByteArray(Charsets.UTF_8).size <= 128 && it !in usedNoteIds
        } ?: newId()
      usedNoteIds.add(id)
      val note =
        LocalNote(
          id = id,
          title = parsed.title.trim(),
          body = parsed.body,
          titleHash = null,
          bodyHash = null,
          notebookIds = notebookIds,
          notebookId = primaryNotebookId(notebookIds),
          createdAt = createdAt,
          updatedAt = updatedAt,
          deletedAt = null,
          trashedAt = parsed.trashedAt,
          deviceId = device.id,
          version = 1,
          syncStatus = "pending",
          lastSyncedVersion = 0,
          lastSyncedAt = null,
          isFavorite = parsed.isFavorite,
        )
      db.putNote(crypto.encryptNoteFields(note))
      importedNoteIds.add(note.id)
    }

    return ImportNotesResult(
      importedNotes = importedNoteIds.size,
      importedNotebooks = importedNotebooks,
      reusedNotebooks = reusedNotebooks,
      skippedNotes = skippedNotes,
      noteIds = importedNoteIds,
    )
  }

  override fun close() {
    synchronized(dbUseLock) {
      closed = true
      synchronized(this) {
        dbHandle?.close()
        dbHandle = null
      }
    }
  }
}

private fun SharedPreferences.Editor.putNullableString(
  key: String,
  value: String?,
): SharedPreferences.Editor = if (value == null) remove(key) else putString(key, value)

internal fun requireStoredSessionUsernameForSensitiveOperation(
  session: StoredSession?,
  operation: String,
): String {
  val username = session?.user?.username?.trim().orEmpty()
  require(username.isNotEmpty()) { "Sign in again before $operation" }
  return username
}

private fun JSONObject.optBooleanOrNull(key: String): Boolean? =
  if (opt(key) is Boolean) getBoolean(key) else null
