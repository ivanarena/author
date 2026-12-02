package com.author.ui

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.media.ExifInterface
import android.net.Uri
import android.util.Base64
import androidx.activity.ComponentActivity
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeLeft
import androidx.compose.ui.test.swipeRight
import androidx.compose.ui.test.swipeUp
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import com.author.BuildConfig
import com.author.core.LocalNote
import com.author.core.NotesRepository
import com.author.core.prepareProfileImage
import com.author.ui.app.NotesApp
import com.author.ui.state.NotesController
import com.author.ui.state.visibleNotes
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class NotesAppInstrumentedTest {
  private companion object {
    const val SAVE_DELAY_ADVANCE_MS = 250L
    const val SAVE_TIMEOUT_MS = 15_000L
  }

  @get:Rule val compose = createComposeRule()

  private lateinit var context: Context
  private val repositories = mutableListOf<NotesRepository>()

  @Before
  fun setUp() {
    context = ApplicationProvider.getApplicationContext()
    resetWorkspace()
  }

  @After
  fun tearDown() {
    repositories.forEach { it.close() }
    repositories.clear()
    resetWorkspace()
  }

  @Test
  fun editorDraftPersistsAndAppearsInNotesList() {
    val title = "Android UI draft"
    val body = "Saved through Compose"
    val repository = newRepository()

    compose.setContent {
      val scope = rememberCoroutineScope()
      val controller = remember { NotesController(repository, scope) }

      LaunchedEffect(Unit) { controller.initialize() }
      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    compose.onNodeWithTag("note-title-field").assertIsDisplayed().performTextInput(title)
    compose.onNodeWithTag("note-body-field").assertIsDisplayed().performTextInput(body)
    compose.mainClock.advanceTimeBy(SAVE_DELAY_ADVANCE_MS)
    compose.waitForIdle()
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      savedDraft(repository, title)?.body == body
    }
    val savedNote = checkNotNull(savedDraft(repository, title))

    compose.onNodeWithContentDescription("Notes").performClick()
    compose.onNodeWithTag("note-row-${savedNote.id}").assertIsDisplayed()
  }

  @Test
  fun editorStepwiseTypingKeepsLatestDraftVisibleAndSaved() {
    val repository = newRepository()
    val titleChunks = listOf("Android", " UI", " draft")
    val bodyChunks = listOf("First chunk", " typed slowly", " while autosave", " keeps up")

    compose.setContent {
      val scope = rememberCoroutineScope()
      val controller = remember { NotesController(repository, scope) }

      LaunchedEffect(Unit) { controller.initialize() }
      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    var expectedTitle = ""
    titleChunks.forEach { chunk ->
      expectedTitle += chunk
      compose.onNodeWithTag("note-title-field").assertIsDisplayed().performTextInput(chunk)
      compose.onNodeWithTag("note-title-field").assertTextEquals(expectedTitle)
    }

    var expectedBody = ""
    bodyChunks.forEach { chunk ->
      expectedBody += chunk
      compose.onNodeWithTag("note-body-field").assertIsDisplayed().performTextInput(chunk)
      compose.onNodeWithTag("note-body-field").assertTextEquals(expectedBody)
    }

    compose.mainClock.advanceTimeBy(SAVE_DELAY_ADVANCE_MS)
    compose.waitForIdle()
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      savedDraft(repository, expectedTitle)?.body == expectedBody
    }
  }

  @Test
  fun typingLongBodyAutomaticallyScrollsToCaret() {
    val repository = newRepository()
    val body = (1..120).joinToString("\n") { line -> "Typed line $line" }

    compose.setContent {
      val scope = rememberCoroutineScope()
      val controller = remember { NotesController(repository, scope) }

      LaunchedEffect(Unit) { controller.initialize() }
      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    compose.onNodeWithTag("note-body-field").assertIsDisplayed().performTextInput(body)
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) { bodyScrollPosition() > 0f }
    compose.onNodeWithTag("note-body-field").assertTextEquals(body)
  }

  @Test
  fun switchingNotesResetsBodyScrollToTop() {
    val repository = newRepository()
    val longBody = (1..180).joinToString("\n") { line -> "First note line $line" }
    val first = runBlocking { repository.createBlankNote("Long first note", longBody) }
    val second = runBlocking {
      repository.createBlankNote("Second note", "Second note starts here")
    }
    lateinit var controller: NotesController

    compose.setContent {
      val scope = rememberCoroutineScope()
      controller = remember {
        NotesController(repository, scope).also {
          it.selectedNote = first
          it.titleValue = first.title
          it.bodyValue = first.body
        }
      }

      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    compose.onNodeWithTag("note-body-field").assertIsDisplayed().performTouchInput { swipeUp() }
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) { bodyScrollPosition() > 0f }

    compose.runOnIdle { controller.selectNote(second) }
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      controller.selectedNote?.id == second.id && bodyScrollPosition() == 0f
    }
    compose.onNodeWithTag("note-body-field").assertTextEquals(second.body)
  }

  @Test
  fun horizontalEditorSwipesNavigateVisibleNotes() {
    val repository = newRepository()
    runBlocking {
      repository.createBlankNote("Gesture first", "First body")
      repository.createBlankNote("Gesture second", "Second body")
      repository.createBlankNote("Gesture third", "Third body")
    }
    val notes = runBlocking { repository.loadWorkspaceSnapshot().notes }
    lateinit var controller: NotesController
    lateinit var middleNote: LocalNote
    lateinit var nextNote: LocalNote

    compose.setContent {
      val scope = rememberCoroutineScope()
      controller = remember {
        NotesController(repository, scope).also {
          it.notes = notes
          val ordered = it.visibleNotes
          middleNote = ordered[1]
          nextNote = ordered[2]
          it.selectedNote = middleNote
          it.titleValue = middleNote.title
          it.bodyValue = middleNote.body
        }
      }

      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    val pendingBody = "Saved while swiping"
    compose.runOnIdle { controller.updateEditor("body", pendingBody) }
    compose.waitForIdle()
    compose.onNodeWithTag("editor-pane").assertIsDisplayed().performTouchInput {
      swipeLeft(durationMillis = 500)
    }
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      controller.selectedNote?.id == nextNote.id
    }
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      repository.loadWorkspaceSnapshot().notes.any {
        it.id == middleNote.id && it.body == pendingBody
      }
    }

    compose.waitForIdle()
    compose.onNodeWithTag("editor-pane").performTouchInput { swipeRight(durationMillis = 500) }
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      controller.selectedNote?.id == middleNote.id
    }
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) { controller.bodyValue == pendingBody }
  }

  @Test
  fun autosavePreservesFirstAdjacentNoteNavigationTarget() {
    val repository = newRepository()
    val notes = runBlocking {
      listOf(
        repository.createBlankNote("Oldest note", "Oldest body"),
        repository.createBlankNote("Middle note", "Middle body"),
        repository.createBlankNote("Newest note", "Newest body"),
      )
    }
    val orderedNotes = notes.sortedByDescending { it.updatedAt }
    val middleNote = orderedNotes[1]
    val nextNote = orderedNotes[2]
    lateinit var controller: NotesController

    compose.setContent {
      val scope = rememberCoroutineScope()
      controller = remember {
        NotesController(repository, scope).also {
          it.notes = notes
          it.selectedNote = middleNote
          it.titleValue = middleNote.title
          it.bodyValue = middleNote.body
        }
      }

      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    val pendingBody = "Autosave must not skip the adjacent note"
    compose.runOnIdle { controller.updateEditor("body", pendingBody) }
    compose.mainClock.advanceTimeBy(SAVE_DELAY_ADVANCE_MS)
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      repository.loadWorkspaceSnapshot().notes.any {
        it.id == middleNote.id && it.body == pendingBody
      }
    }
    compose.runOnIdle { controller.navigateAdjacentNote(forward = true) }
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      controller.selectedNote?.id == nextNote.id
    }
  }

  @Test
  fun appLockScreenBlocksNotesUntilUnlockRequested() {
    val repository = newRepository()
    val unlockRequested = AtomicBoolean(false)

    compose.setContent {
      val scope = rememberCoroutineScope()
      val controller = remember {
        NotesController(repository, scope).also {
          it.appLockEnabled = true
          it.appLocked = true
          it.appLockMessage = "Use this device's screen lock to reopen notes."
        }
      }

      NotesApp(
        controller = controller,
        onExport = {},
        onImport = {},
        onUnlockApp = { unlockRequested.set(true) },
      )
    }

    compose.onNodeWithText("author locked").assertIsDisplayed()
    compose.onNodeWithText("Unlock").assertIsDisplayed().performClick()

    compose.waitForIdle()
    assertTrue(unlockRequested.get())
  }

  @Test
  fun longPressNoteSelectsAndOpensSelectedNotesMenu() {
    val repository = newRepository()
    val notebook = runBlocking { repository.createNotebook("Existing notebook")!! }
    val note = runBlocking { repository.createBlankNote("Long press note", "Menu body") }
    lateinit var controller: NotesController

    compose.setContent {
      val scope = rememberCoroutineScope()
      controller = remember { NotesController(repository, scope).also { it.currentPage = "notes" } }

      LaunchedEffect(Unit) { controller.initialize() }
      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      compose.onAllNodesWithText(note.title).fetchSemanticsNodes().isNotEmpty()
    }
    val appRoot = compose.onRoot().fetchSemanticsNode()
    val screenCenter = appRoot.positionOnScreen.x + appRoot.size.width / 2f
    compose
      .onNodeWithTag("note-row-${note.id}")
      .performSemanticsAction(SemanticsActions.OnLongClick)

    compose.onNodeWithText("1 selected").assertIsDisplayed()
    val favoriteAction = compose.onNodeWithText("Add selected to Favorites").assertIsDisplayed()
    val actionNode = favoriteAction.fetchSemanticsNode()
    val actionCenter = actionNode.positionOnScreen.x + actionNode.size.width / 2f
    assertTrue(
      "The selected-notes menu should open on the right ($actionCenter <= $screenCenter)",
      actionCenter > screenCenter,
    )
    favoriteAction.performClick()
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      repository.loadWorkspaceSnapshot().notes.any { it.id == note.id && it.isFavorite }
    }

    compose
      .onNodeWithTag("note-row-${note.id}")
      .performSemanticsAction(SemanticsActions.OnLongClick)
    assertTrue(
      "The selected-notes menu should include the existing notebook",
      compose.onAllNodesWithText(notebook.name).fetchSemanticsNodes().size >= 2,
    )
    compose.onNodeWithText("New notebook").assertIsDisplayed().performClick()
    compose.onNodeWithText("Notebook name").performTextInput("Created from selection")
    compose.onNodeWithText("Create").performClick()

    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      val workspace = repository.loadWorkspaceSnapshot()
      val created = workspace.notebooks.firstOrNull { it.name == "Created from selection" }
      created != null &&
        workspace.notes.any { it.id == note.id && it.notebookIds.contains(created.id) }
    }
    assertTrue(
      "Creating a notebook from selection should preserve the notes filter",
      controller.filterId == "all",
    )
  }

  @Test
  fun markdownExportPassesSelectedNotebookIds() {
    val repository = newRepository()
    val notebook = runBlocking { repository.createNotebook("Export this notebook")!! }
    val exportRequested = AtomicBoolean(false)
    val exportedNotebookIds = AtomicReference<Set<String>>(emptySet())

    compose.setContent {
      val scope = rememberCoroutineScope()
      val controller = remember {
        NotesController(repository, scope).also {
          it.currentPage = "settings"
          it.settingsSection = "data"
        }
      }

      LaunchedEffect(Unit) { controller.initialize() }
      NotesApp(
        controller = controller,
        onExport = { notebookIds ->
          exportedNotebookIds.set(notebookIds.orEmpty())
          exportRequested.set(true)
        },
        onImport = {},
      )
    }

    compose.onNodeWithText("Export Markdown ZIP").assertIsDisplayed().performClick()
    compose.onNodeWithText("Export notebooks").assertIsDisplayed()
    compose.onNodeWithText(notebook.name).assertIsDisplayed().performClick()
    compose.onNodeWithText("Export").assertIsDisplayed().performClick()

    compose.waitForIdle()
    assertTrue(exportRequested.get())
    assertTrue(exportedNotebookIds.get() == setOf(notebook.id))
  }

  @Test
  fun aboutSettingsShowVersionAndUpdateActions() {
    val repository = newRepository()

    compose.setContent {
      val scope = rememberCoroutineScope()
      val controller = remember {
        NotesController(repository, scope).also {
          it.currentPage = "settings"
          it.settingsSection = "menu"
        }
      }

      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    compose.onNodeWithText("About").assertIsDisplayed().performClick()
    compose.onNodeWithText(BuildConfig.VERSION_NAME).assertIsDisplayed()
    compose.onNodeWithText("Build ${BuildConfig.VERSION_CODE}").assertIsDisplayed()
    compose.onNodeWithText("Check for updates").assertIsDisplayed()
    compose.onNodeWithText("Release notes").assertIsDisplayed()
    compose.onNodeWithText("Source code").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("MIT License").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Third-party notices").performScrollTo().assertIsDisplayed()
  }

  @Test
  fun systemBackReturnsThroughNestedSettingsMenus() {
    val repository = newRepository()
    lateinit var controller: NotesController

    compose.setContent {
      val scope = rememberCoroutineScope()
      controller = remember {
        NotesController(repository, scope).also {
          it.currentPage = "settings"
          it.settingsSection = "account"
          it.hasToken = true
          it.accountUsername = "back-test"
          it.openAccountPanel("password")
        }
      }

      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    compose.onNodeWithText("Current password").assertIsDisplayed()
    pressSystemBack()
    compose.onNodeWithText("Change password").performScrollTo().assertIsDisplayed()
    compose.runOnIdle {
      assertTrue(controller.accountPanel == null)
      assertTrue(controller.currentPage == "settings")
      assertTrue(controller.settingsSection == "account")
    }

    pressSystemBack()
    compose.onNodeWithText("Sync").assertIsDisplayed()
    compose.runOnIdle { assertTrue(controller.settingsSection == "menu") }

    pressSystemBack()
    compose.onNodeWithTag("note-title-field").assertIsDisplayed()
    compose.runOnIdle { assertTrue(controller.currentPage == "editor") }
  }

  @Test
  fun searchIconFocusesFieldAndReopeningPreservesQuery() {
    val repository = newRepository()
    val matching = runBlocking { repository.createBlankNote("Search target", "Find this note") }
    val other = runBlocking { repository.createBlankNote("Other note", "Unrelated text") }

    compose.setContent {
      val scope = rememberCoroutineScope()
      val controller = remember {
        NotesController(repository, scope).also {
          it.currentPage = "notes"
          it.notes = listOf(matching, other)
        }
      }

      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    compose.onNodeWithContentDescription("Search notes").performClick()
    compose.onNodeWithTag("notes-search-field").assertIsDisplayed().assertIsFocused()
    compose.onNodeWithTag("notes-search-field").performTextInput("target")
    compose.onNodeWithTag("note-row-${matching.id}").assertIsDisplayed()
    compose.onNodeWithTag("note-row-${other.id}").assertDoesNotExist()

    compose.onNodeWithContentDescription("Search notes").performClick()
    compose.onNodeWithTag("notes-search-field").assertDoesNotExist()
    compose.onNodeWithContentDescription("Search notes").performClick()
    compose.onNodeWithTag("notes-search-field").assertIsFocused().assertTextEquals("target")
    compose.onNodeWithContentDescription("Clear search").performClick()
    compose.onNodeWithTag("note-row-${other.id}").assertIsDisplayed()
    compose.onNodeWithTag("notes-search-field").assertIsFocused().assertTextContains("")
  }

  @Test
  fun searchRefocusesWhenReopenedDuringExitAnimation() {
    val repository = newRepository()
    lateinit var controller: NotesController

    compose.setContent {
      val scope = rememberCoroutineScope()
      controller = remember { NotesController(repository, scope).also { it.currentPage = "notes" } }

      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    compose.onNodeWithContentDescription("Search notes").performClick()
    compose.onNodeWithTag("notes-search-field").assertIsFocused()
    compose.mainClock.autoAdvance = false
    compose.runOnIdle { controller.notesSearchOpen = false }
    compose.mainClock.advanceTimeByFrame()
    compose.runOnIdle { controller.notesSearchOpen = true }
    compose.mainClock.autoAdvance = true
    compose.onNodeWithTag("notes-search-field").assertIsDisplayed().assertIsFocused()
  }

  @Test
  fun deletingOpenTrashedNoteClearsEditor() {
    assertDeletingOpenTrashedNoteClearsEditor(bulk = false)
  }

  @Test
  fun deletingSelectedOpenTrashedNoteClearsEditor() {
    assertDeletingOpenTrashedNoteClearsEditor(bulk = true)
  }

  private fun assertDeletingOpenTrashedNoteClearsEditor(bulk: Boolean) {
    val repository = newRepository()
    val note = runBlocking {
      val draft = repository.createBlankNote("Delete this note", "Do not leave this text behind")
      repository.moveNoteToTrash(draft.id)
      repository.loadNote(draft.id)!!
    }
    lateinit var controller: NotesController

    compose.setContent {
      val scope = rememberCoroutineScope()
      controller = remember {
        NotesController(repository, scope).also {
          it.selectedNote = note
          it.titleValue = note.title
          it.bodyValue = note.body
          it.trash = listOf(note)
          if (bulk) it.selectedNoteIds = setOf(note.id)
        }
      }

      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    compose.onNodeWithTag("note-body-field").assertTextEquals(note.body)
    compose.runOnIdle {
      // As confirmed in the dialog: the trash revision shown.
      val trashedAt = note.trashedAt!!
      if (bulk) controller.deleteSelectedPermanently(mapOf(note.id to trashedAt))
      else controller.deleteNotePermanently(note, trashedAt)
    }
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      repository.loadWorkspaceSnapshot().trash.none { it.id == note.id }
    }
    compose.waitForIdle()
    compose.onNodeWithTag("note-title-field").assertTextContains("")
    compose.onNodeWithTag("note-body-field").assertTextContains("")
    compose.runOnIdle { assertTrue(controller.selectedNote == null) }
  }

  @Test
  fun systemBackClosesSearchBeforeLeavingNotes() {
    val repository = newRepository()
    lateinit var controller: NotesController

    compose.setContent {
      val scope = rememberCoroutineScope()
      controller = remember {
        NotesController(repository, scope).also {
          it.currentPage = "notes"
          it.notesSearchOpen = true
        }
      }

      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    compose.onNodeWithText("Search notes").assertIsDisplayed()
    pressSystemBack()
    compose.runOnIdle {
      assertTrue(!controller.notesSearchOpen)
      assertTrue(controller.currentPage == "notes")
    }

    pressSystemBack()
    compose.onNodeWithTag("note-title-field").assertIsDisplayed()
    compose.runOnIdle { assertTrue(controller.currentPage == "editor") }
  }

  @Test
  fun profileImagePreparationProducesBoundedSquareJpeg() {
    val source = Bitmap.createBitmap(600, 300, Bitmap.Config.ARGB_8888)
    Canvas(source).apply {
      drawRect(0f, 0f, 300f, 300f, Paint().apply { color = Color.RED })
      drawRect(300f, 0f, 600f, 300f, Paint().apply { color = Color.BLUE })
    }
    val file = File(context.cacheDir, "profile-image-source.jpg")
    FileOutputStream(file).use { output -> source.compress(Bitmap.CompressFormat.JPEG, 95, output) }
    source.recycle()
    ExifInterface(file.absolutePath).apply {
      setAttribute(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_ROTATE_90.toString())
      saveAttributes()
    }

    try {
      val dataUrl = prepareProfileImage(Uri.fromFile(file), context.contentResolver)
      assertTrue(dataUrl.startsWith("data:image/jpeg;base64,"))
      val bytes = Base64.decode(dataUrl.substringAfter("base64,"), Base64.DEFAULT)
      assertTrue(bytes.size <= 128 * 1024)
      val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
      assertTrue(decoded.width == 256)
      assertTrue(decoded.height == 256)
      val top = decoded.getPixel(128, 32)
      val bottom = decoded.getPixel(128, 224)
      assertTrue(kotlin.math.abs(Color.red(top) - Color.red(bottom)) > 100)
      assertTrue(kotlin.math.abs(Color.blue(top) - Color.blue(bottom)) > 100)
      decoded.recycle()
    } finally {
      file.delete()
    }
  }

  @Test
  fun notesToolbarOrderAndNotebookSelectionAreExplicit() {
    val repository = newRepository()
    val notebook = runBlocking { repository.createNotebook("Ideas")!! }

    compose.setContent {
      val scope = rememberCoroutineScope()
      val controller = remember {
        NotesController(repository, scope).also {
          it.currentPage = "notes"
          it.notebooks = listOf(notebook)
        }
      }

      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    val notebooksLeft =
      compose.onNodeWithContentDescription("Notebooks").fetchSemanticsNode().boundsInRoot.left
    val sortLeft =
      compose.onNodeWithContentDescription("Sort notes").fetchSemanticsNode().boundsInRoot.left
    val searchLeft =
      compose.onNodeWithContentDescription("Search notes").fetchSemanticsNode().boundsInRoot.left
    assertTrue(notebooksLeft < sortLeft)
    assertTrue(sortLeft < searchLeft)

    compose.onNodeWithText(notebook.name).performClick().assertIsSelected()
  }

  @Test
  fun accountProfilePictureOpensUploadAction() {
    val repository = newRepository()
    val pickerOpened = AtomicBoolean(false)

    compose.setContent {
      val scope = rememberCoroutineScope()
      val controller = remember {
        NotesController(repository, scope).also {
          it.currentPage = "account"
          it.hasToken = true
          it.accountUsername = "owner"
        }
      }

      NotesApp(
        controller = controller,
        onExport = {},
        onImport = {},
        onPickProfileImage = { pickerOpened.set(true) },
      )
    }

    compose.onNodeWithText("Profile picture").performScrollTo().assertIsDisplayed().performClick()
    compose.onNodeWithText("Upload picture").performScrollTo().assertIsDisplayed().performClick()
    assertTrue(pickerOpened.get())
  }

  @Test
  fun systemBackReturnsFromSyncTroubleshootingToSyncMenu() {
    val repository = newRepository()
    lateinit var controller: NotesController

    compose.setContent {
      val scope = rememberCoroutineScope()
      controller = remember {
        NotesController(repository, scope).also {
          it.currentPage = "settings"
          it.settingsSection = "sync"
          it.settingsTroubleshootingPanel = "app"
        }
      }

      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    compose.onNodeWithText("Clear diagnostic log").performScrollTo().assertIsDisplayed()
    pressSystemBack()
    compose.onNodeWithText("Repair diagnostics").performScrollTo().assertIsDisplayed()
    compose.runOnIdle {
      assertTrue(controller.settingsTroubleshootingPanel == null)
      assertTrue(controller.settingsSection == "sync")
    }

    pressSystemBack()
    compose.runOnIdle { assertTrue(controller.settingsSection == "menu") }
  }

  @Test
  fun selectionToolbarSelectAllReflectsPressedState() {
    val repository = newRepository()
    val first = runBlocking { repository.createBlankNote("Select all first", "Body") }
    val second = runBlocking { repository.createBlankNote("Select all second", "Body") }

    compose.setContent {
      val scope = rememberCoroutineScope()
      val controller = remember {
        NotesController(repository, scope).also {
          it.currentPage = "notes"
          it.noteSelectionMode = true
        }
      }

      LaunchedEffect(Unit) { controller.initialize() }
      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      compose.onAllNodesWithText(first.title).fetchSemanticsNodes().isNotEmpty() &&
        compose.onAllNodesWithText(second.title).fetchSemanticsNodes().isNotEmpty()
    }
    compose.onNodeWithText("Select notes").assertIsDisplayed()
    compose
      .onNodeWithContentDescription("Select all visible notes")
      .assertIsDisplayed()
      .performClick()

    compose.onNodeWithText("2 selected").assertIsDisplayed()
    compose
      .onNodeWithContentDescription("Clear visible selection")
      .assertIsDisplayed()
      .performClick()
    compose.onNodeWithText("Select notes").assertIsDisplayed()
    compose.onNodeWithContentDescription("Select all visible notes").assertIsDisplayed()
  }

  @Test
  fun notebooksPageMarksMembershipForSelectedNote() {
    val repository = newRepository()
    val ideas = runBlocking { repository.createNotebook("Ideas")!! }
    val archive = runBlocking { repository.createNotebook("Archive")!! }
    val note = runBlocking {
      val draft = repository.createBlankNote("Notebook-marked note", "Menu body")
      repository.assignNoteToNotebook(draft.id, ideas.id, true) ?: draft
    }

    compose.setContent {
      val scope = rememberCoroutineScope()
      val controller = remember {
        NotesController(repository, scope).also {
          it.currentPage = "notebooks"
          it.noteSelectionMode = true
          it.selectedNoteIds = setOf(note.id)
        }
      }

      LaunchedEffect(Unit) { controller.initialize() }
      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    waitUntilContentDescriptionDisplayed("Selected note is in Ideas")
    compose.onNodeWithText(ideas.name).assertIsDisplayed()
    compose.onNodeWithText(archive.name).assertIsDisplayed()
    assertContentDescriptionDoesNotExist("Selected note is in Archive")
  }

  @Test
  fun editorFavoriteActionUpdatesPressedState() {
    val repository = newRepository()
    val note = runBlocking { repository.createBlankNote("Favorite pressed note", "Menu body") }
    lateinit var controller: NotesController

    compose.setContent {
      val scope = rememberCoroutineScope()
      controller = remember {
        NotesController(repository, scope).also {
          it.selectedNote = note
          it.titleValue = note.title
          it.bodyValue = note.body
        }
      }

      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    compose.onNodeWithContentDescription("Note actions").assertIsDisplayed().performClick()
    compose.onNodeWithText("Add to Favorites").assertIsDisplayed().performClick()

    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      repository.loadWorkspaceSnapshot().notes.any { it.id == note.id && it.isFavorite }
    }
    compose.onNodeWithContentDescription("Note actions").assertIsDisplayed().performClick()
    compose.onNodeWithText("Remove from Favorites").assertIsDisplayed()

    compose.runOnIdle { controller.currentPage = "notebooks" }
    waitUntilContentDescriptionDisplayed("Selected note is in Favorites")
  }

  @Test
  fun editorNotebookActionsUpdateSelectedMembershipState() {
    val repository = newRepository()
    val ideas = runBlocking { repository.createNotebook("Pressed Ideas")!! }
    val note = runBlocking { repository.createBlankNote("Notebook pressed note", "Menu body") }
    lateinit var controller: NotesController

    compose.setContent {
      val scope = rememberCoroutineScope()
      controller = remember {
        NotesController(repository, scope).also {
          it.notebooks = listOf(ideas)
          it.selectedNote = note
          it.titleValue = note.title
          it.bodyValue = note.body
        }
      }

      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    compose.onNodeWithContentDescription("Note actions").assertIsDisplayed().performClick()
    compose.onNodeWithText(ideas.name).assertIsDisplayed().performClick()
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      repository.loadWorkspaceSnapshot().notes.any {
        it.id == note.id && it.notebookIds.contains(ideas.id)
      }
    }

    compose.runOnIdle { controller.currentPage = "notebooks" }
    waitUntilContentDescriptionDisplayed("Selected note is in ${ideas.name}")
    assertContentDescriptionDoesNotExist("Selected note is unfiled")

    compose.runOnIdle { controller.currentPage = "editor" }
    compose.onNodeWithContentDescription("Note actions").assertIsDisplayed().performClick()
    compose.onNodeWithText("Unfiled").assertIsDisplayed().performClick()
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      repository.loadWorkspaceSnapshot().notes.any { it.id == note.id && it.notebookIds.isEmpty() }
    }

    compose.runOnIdle { controller.currentPage = "notebooks" }
    waitUntilContentDescriptionDisplayed("Selected note is unfiled")
    assertContentDescriptionDoesNotExist("Selected note is in ${ideas.name}")
  }

  @Test
  fun trashingSelectedNoteOffersImmediateUndo() {
    val repository = newRepository()
    val note = runBlocking { repository.createBlankNote("Undo trash note", "Restore me") }
    lateinit var controller: NotesController

    compose.setContent {
      val scope = rememberCoroutineScope()
      controller = remember { NotesController(repository, scope).also { it.currentPage = "notes" } }

      LaunchedEffect(Unit) { controller.initialize() }
      NotesApp(controller = controller, onExport = {}, onImport = {})
    }

    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      compose.onAllNodesWithText(note.title).fetchSemanticsNodes().isNotEmpty()
    }
    compose
      .onNodeWithTag("note-row-${note.id}")
      .performSemanticsAction(SemanticsActions.OnLongClick)
    compose.onNodeWithText("Move selected to Trash").performClick()
    compose.onNodeWithText("Undo").assertIsDisplayed().performClick()

    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      val workspace = repository.loadWorkspaceSnapshot()
      workspace.notes.any { it.id == note.id } && workspace.trash.none { it.id == note.id }
    }
    assertTrue("Undo should keep the notes page open", controller.currentPage == "notes")
  }

  @Test
  fun signupRecoveryPromptRequiresSavingConfirmation() {
    val repository = newRepository()
    val saveRequested = AtomicBoolean(false)

    compose.setContent {
      val scope = rememberCoroutineScope()
      val controller = remember {
        NotesController(repository, scope).also {
          it.signupRecoveryOpen = true
          it.signupRecoveryCodeValue = "author-recovery-v1-test-code"
          it.signupRecoveryKitText = "{\"type\":\"author-recovery-kit\"}\n"
        }
      }

      NotesApp(
        controller = controller,
        onExport = {},
        onSaveRecoveryKit = {
          saveRequested.set(true)
          controller.signupRecoveryMessage = "Recovery kit saved"
        },
        onImport = {},
      )
    }

    compose.onNodeWithText("Save recovery key").assertIsDisplayed()
    compose.onNodeWithText("Done").assertIsNotEnabled()
    compose.onNodeWithText("Copy key").performClick()
    waitUntilTextDisplayed("Recovery key copied")
    compose.onNodeWithText("Hide key").performClick()
    waitUntilTextDisplayed("Recovery key hidden")
    compose.onNodeWithText("Show key").performClick()
    waitUntilTextDisplayed("author-recovery-v1-test-code")
    compose.onNodeWithText("Save kit").performClick()
    compose.waitForIdle()
    assertTrue(saveRequested.get())

    compose
      .onNode(hasText("I saved the recovery key and kit") and hasClickAction())
      .performSemanticsAction(SemanticsActions.OnClick)
    compose
      .onNode(hasText("Done") and hasClickAction())
      .assertIsEnabled()
      .performSemanticsAction(SemanticsActions.OnClick)
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      compose.onAllNodesWithText("Save recovery key").fetchSemanticsNodes().isEmpty()
    }
    compose.onAllNodesWithText("Save recovery key").assertCountEquals(0)
  }

  private fun bodyScrollPosition(): Float {
    val range =
      compose
        .onNodeWithTag("note-body-field")
        .fetchSemanticsNode()
        .config[SemanticsProperties.VerticalScrollAxisRange]
    return range.value()
  }

  private fun waitUntilTextDisplayed(text: String) {
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      try {
        compose.onNodeWithText(text).assertIsDisplayed()
        true
      } catch (_: AssertionError) {
        false
      }
    }
    compose.onNodeWithText(text).assertIsDisplayed()
  }

  private fun pressSystemBack() {
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    instrumentation.runOnMainSync {
      val activity =
        ActivityLifecycleMonitorRegistry.getInstance()
          .getActivitiesInStage(Stage.RESUMED)
          .filterIsInstance<ComponentActivity>()
          .single()
      activity.onBackPressedDispatcher.onBackPressed()
    }
    compose.waitForIdle()
  }

  private fun waitUntilContentDescriptionDisplayed(contentDescription: String) {
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      try {
        compose.onNodeWithContentDescription(contentDescription).assertIsDisplayed()
        true
      } catch (_: AssertionError) {
        false
      }
    }
    compose.onNodeWithContentDescription(contentDescription).assertIsDisplayed()
  }

  private fun assertContentDescriptionDoesNotExist(contentDescription: String) {
    val exists =
      try {
        compose.onNodeWithContentDescription(contentDescription).assertIsDisplayed()
        true
      } catch (_: AssertionError) {
        false
      }
    assertTrue("$contentDescription should not exist", !exists)
  }

  private fun savedDraft(repository: NotesRepository, title: String): LocalNote? =
    repository.loadWorkspaceSnapshot().notes.firstOrNull { it.title == title }

  @Test
  fun manuscriptExportFromNotebookMenuSavesOrderedDocx() {
    val repository = newRepository()
    val notebook = runBlocking { repository.createNotebook("Poems")!! }
    runBlocking {
      listOf("Poem 10" to "tenth poem", "Poem 2" to "second poem\n* * *").forEach { (title, body) ->
        val note = repository.createBlankNote(title, body)
        repository.assignNoteToNotebook(note.id, notebook.id, true)
      }
    }
    val requestedFile = AtomicReference<String?>(null)
    lateinit var controller: NotesController

    compose.setContent {
      val scope = rememberCoroutineScope()
      controller = remember {
        NotesController(repository, scope).also { it.currentPage = "notebooks" }
      }

      LaunchedEffect(Unit) { controller.initialize() }
      NotesApp(
        controller = controller,
        onExport = {},
        onImport = {},
        onSaveManuscriptDocx = { controller.prepareManuscriptDocx() },
      )
      // Stands in for the activity's file picker.
      val documentRequest = controller.documentRequest
      LaunchedEffect(documentRequest) {
        controller.takeDocumentRequest()?.let { requestedFile.set(it.fileName) }
      }
    }

    // Long-press the notebook: counts ("* * *" is not a word) and the export action.
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      compose.onAllNodesWithText("Poems").fetchSemanticsNodes().isNotEmpty()
    }
    compose.onNodeWithText("Poems").performTouchInput { longClick() }
    compose.onNodeWithText("2 notes · 8 words").assertIsDisplayed()
    compose.onNodeWithText("Export manuscript").assertIsDisplayed().performClick()

    compose.onNodeWithText("Export manuscript").assertIsDisplayed()
    compose.onNodeWithText("Poems · 2 notes · 8 words").assertIsDisplayed()
    // The dialog scrolls on small screens (CI's emulator); reach the button first.
    compose.onNodeWithText("Save DOCX").performScrollTo().performClick()
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) { requestedFile.get() != null }
    assertTrue(requestedFile.get() == "Poems.docx")

    val output = File(context.cacheDir, "Poems.docx").apply { delete() }
    compose.runOnIdle {
      controller.completeManuscriptDocx(Uri.fromFile(output), context.contentResolver)
    }
    compose.waitUntil(timeoutMillis = SAVE_TIMEOUT_MS) {
      output.length() > 0 && controller.manuscriptNotebookId == null
    }
    val document =
      java.util.zip.ZipInputStream(output.inputStream()).use { zip ->
        generateSequence { zip.nextEntry }
          .first { it.name == "word/document.xml" }
          .let { zip.readBytes().toString(Charsets.UTF_8) }
      }
    assertTrue(document.indexOf("Poem 2") in 0 until document.indexOf("Poem 10"))
  }

  private fun newRepository(): NotesRepository =
    NotesRepository(context).also { repositories.add(it) }

  private fun resetWorkspace() {
    context.deleteDatabase("author.db")
    context.getSharedPreferences("author", Context.MODE_PRIVATE).edit().clear().commit()
  }
}
