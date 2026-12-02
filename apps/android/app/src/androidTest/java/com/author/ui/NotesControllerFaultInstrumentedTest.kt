package com.author.ui

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.author.core.LocalNote
import com.author.core.NotesRepository
import com.author.core.noteNotebookIds
import com.author.ui.state.NotesController
import java.util.Collections
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Note saves that fail or stall (via NotesRepository.beforeNoteTextWrite), and the controller paths
 * that depend on them: retries at sign-out and export, refreshes, note switches, notebook filing.
 */
@RunWith(AndroidJUnit4::class)
class NotesControllerFaultInstrumentedTest {
  private val context: Context = ApplicationProvider.getApplicationContext()
  private val scopes = mutableListOf<CoroutineScope>()
  private val repositories = mutableListOf<NotesRepository>()
  private lateinit var controller: NotesController
  private lateinit var repository: NotesRepository

  // Every (title, body) that reached a note text write, in order.
  private val writes = Collections.synchronizedList(mutableListOf<Pair<String, String>>())

  @Before
  fun setUp() {
    resetWorkspace()
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    repository = NotesRepository(context)
    scopes += scope
    repositories += repository
    controller = NotesController(repository, scope)
  }

  @After
  fun tearDown() {
    repository.beforeNoteTextWrite = null
    scopes.forEach { it.cancel() }
    repositories.forEach { it.close() }
    resetWorkspace()
  }

  private fun resetWorkspace() {
    context.deleteDatabase("author.db")
    context.getSharedPreferences("author", Context.MODE_PRIVATE).edit().clear().commit()
  }

  private fun onMain(block: suspend () -> Unit) = runBlocking(Dispatchers.Main) { block() }

  private fun waitFor(timeoutMs: Long = 15_000, condition: () -> Boolean) {
    val deadline = System.currentTimeMillis() + timeoutMs
    while (!condition()) {
      check(System.currentTimeMillis() < deadline) { "condition not met in $timeoutMs ms" }
      Thread.sleep(50)
    }
  }

  private fun hasNotification(title: String) = controller.notifications.any { it.title == title }

  private fun storedNote(id: String): LocalNote? =
    repository.loadWorkspaceSnapshot().let { it.notes + it.trash }.firstOrNull { it.id == id }

  // Fails the next [count] note writes; records the ones that go through.
  private fun failWrites(count: Int) {
    val left = AtomicInteger(count)
    repository.beforeNoteTextWrite = { title, body ->
      if (left.getAndDecrement() > 0) error("disk full")
      writes += title to body
    }
  }

  private fun recordWrites() {
    repository.beforeNoteTextWrite = { title, body -> writes += title to body }
  }

  private fun openSavedNote(title: String, body: String): LocalNote =
    openNote(runBlocking { repository.createBlankNote(title, body) })

  private fun openNote(note: LocalNote): LocalNote {
    onMain {
      controller.refresh()
      controller.selectNote(note)
    }
    waitFor { controller.selectedNote?.id == note.id && controller.bodyValue == note.body }
    return note
  }

  @Test
  fun aFailedSaveKeepsTheTextAndSignOutStoresIt() {
    openSavedNote("Note", "Old body")
    failWrites(1)

    onMain { controller.updateEditor("body", "Unsaved text") }
    waitFor { hasNotification("Could not save note") }
    assertEquals("Unsaved text", controller.bodyValue)

    // Sign-out retries the failed save before it clears the key.
    onMain { controller.logout() }
    waitFor { !controller.isLocking && controller.notes.isEmpty() }
    assertEquals("Note" to "Unsaved text", writes.last())
  }

  @Test
  fun signOutIsCancelledWhileTheLastEditCannotBeSaved() {
    val note = openSavedNote("Note", "Old body")
    failWrites(Int.MAX_VALUE)

    onMain { controller.updateEditor("body", "Unsaved text") }
    waitFor { hasNotification("Could not save note") }
    onMain { controller.logout() }
    waitFor { hasNotification("Sign-out cancelled") }

    // Still signed in, with the text in the editor and the note in the list.
    assertFalse(controller.isLocking)
    assertEquals("Unsaved text", controller.bodyValue)
    assertTrue(controller.notes.any { it.id == note.id })
  }

  @Test
  fun aRetryDoesNotOverwriteNewerTextOfTheSameNote() {
    // Saves of A and then B fail.
    val a = runBlocking { repository.createBlankNote("A", "A old") }
    val b = runBlocking { repository.createBlankNote("B", "B old") }
    openNote(a)
    failWrites(1)
    onMain { controller.updateEditor("body", "A failed") }
    waitFor { hasNotification("Could not save note") }
    openNote(b)
    failWrites(1)
    onMain { controller.updateEditor("body", "B failed") }
    waitFor {
      writes.isEmpty() && controller.notifications.count { it.title == "Could not save note" } >= 2
    }

    // The export retries them in turn; A's retry is held while B gets newer text.
    val gate = CompletableDeferred<Unit>()
    repository.beforeNoteTextWrite = { title, body ->
      if (title == "A") gate.await()
      writes += title to body
    }
    onMain { controller.prepareMarkdownExport(null) }
    Thread.sleep(300)
    onMain { controller.updateEditor("body", "B newer") }
    // Past the debounce: the newer write is queued behind A's retry.
    Thread.sleep(600)
    gate.complete(Unit)

    waitFor { controller.documentRequest != null }
    // B's old failed text is never written after its newer text.
    assertEquals(listOf("A" to "A failed", "B" to "B newer"), writes.toList())
    assertEquals("A failed", storedNote(a.id)?.body)
    assertEquals("B newer", storedNote(b.id)?.body)
  }

  @Test
  fun closingTheAppRetriesAFailedSaveOfANoteNoLongerOpen() {
    val note = openSavedNote("Note", "Old body")
    failWrites(1)
    onMain { controller.updateEditor("body", "Failed once") }
    waitFor { hasNotification("Could not save note") }
    openSavedNote("Other", "Other body")

    // As when the app's screen is finished for good (NotesViewModel.onCleared).
    onMain { controller.close() }

    // close() releases the database in the background; read it back with a fresh repository.
    val reopened = NotesRepository(context).also { repositories += it }
    waitFor {
      runCatching { reopened.loadWorkspaceSnapshot() }
        .getOrNull()
        ?.notes
        ?.any { it.id == note.id && it.body == "Failed once" } == true
    }
  }

  @Test
  fun exportFailsWhileTheLastEditCannotBeSaved() {
    openSavedNote("Note", "Old body")
    failWrites(Int.MAX_VALUE)

    onMain { controller.updateEditor("body", "Unsaved text") }
    waitFor { hasNotification("Could not save note") }
    onMain { controller.prepareMarkdownExport(null) }
    waitFor { hasNotification("Export failed") }

    // No file picker for an export that would miss the edit.
    assertNull(controller.documentRequest)
  }

  @Test
  fun aRefreshDuringASlowSaveKeepsTheNewerEditorText() {
    val note = openSavedNote("Note", "Old body")
    val gate = CompletableDeferred<Unit>()
    repository.beforeNoteTextWrite = { title, body ->
      gate.await()
      writes += title to body
    }

    onMain { controller.updateEditor("body", "Typed text") }
    // The save has started and is held; a refresh reads the old body meanwhile.
    Thread.sleep(400)
    onMain { controller.refresh() }
    assertEquals("Typed text", controller.bodyValue)

    gate.complete(Unit)
    waitFor { storedNote(note.id)?.body == "Typed text" }
    assertEquals("Typed text", controller.bodyValue)
  }

  @Test
  fun textTypedJustBeforeSwitchingNotesIsSavedToTheOldNote() {
    val other = runBlocking { repository.createBlankNote("Other", "Other body") }
    val note = openSavedNote("Note", "Old body")
    recordWrites()

    // Typed and switched away at once, before the save delay has passed.
    onMain {
      controller.updateEditor("body", "Typed before switching")
      controller.selectNote(other)
    }

    waitFor { controller.selectedNote?.id == other.id }
    waitFor { storedNote(note.id)?.body == "Typed before switching" }
    assertEquals("Other body", controller.bodyValue)
    assertEquals("Other body", storedNote(other.id)?.body)
  }

  @Test
  fun textTypedWhileSwitchingNotesIsSavedToTheOldNote() {
    val other = runBlocking { repository.createBlankNote("Other", "Other body") }
    val note = openSavedNote("Note", "Old body")
    val gate = CompletableDeferred<Unit>()
    repository.beforeNoteTextWrite = { title, body ->
      if (body == "First part") gate.await()
      writes += title to body
    }

    onMain {
      controller.updateEditor("body", "First part")
      controller.selectNote(other)
    }
    // The switch waits for that save; typing goes on meanwhile.
    Thread.sleep(300)
    onMain { controller.updateEditor("body", "First part and more") }
    gate.complete(Unit)

    waitFor { controller.selectedNote?.id == other.id }
    waitFor { storedNote(note.id)?.body == "First part and more" }
    Thread.sleep(500)
    assertEquals("Other body", controller.bodyValue)
    assertEquals("Other body", storedNote(other.id)?.body)
  }

  @Test
  fun aNotebookCreatedFromAnUnsavedDraftGetsTheDraft() {
    onMain {
      controller.refresh()
      controller.openDraftNote()
      controller.updateEditor("title", "Draft poem")
      // Before the draft's first save.
      controller.notebookNameValue = "Poems"
      controller.createNotebook()
    }

    waitFor {
      val notebook = controller.notebooks.firstOrNull { it.name == "Poems" }
      notebook != null &&
        controller.notes.any { it.title == "Draft poem" && notebook.id in noteNotebookIds(it) }
    }
    assertEquals(1, controller.notes.count { it.title == "Draft poem" })
  }

  @Test
  fun aNotebookIsCreatedEvenIfItsNoteWasDeletedMeanwhile() {
    val note = openSavedNote("Note", "Body")
    // Deleted behind the controller's back (e.g. in another window or by a sync).
    runBlocking {
      val trashedAt = repository.moveNoteToTrash(note.id)!!
      repository.deleteNotePermanently(note.id, trashedAt)
    }

    onMain {
      controller.notebookNameValue = "Poems"
      controller.newNotebookOpen = true
      controller.createNotebook()
    }

    waitFor { hasNotification("Notebook created, but the note was not added to it") }
    assertFalse(controller.newNotebookOpen)
    // The list refreshes right after the notification.
    waitFor { controller.notebooks.any { it.name == "Poems" } }
  }

  @Test
  fun aMissingFilePickerDropsThePreparedExport() {
    runBlocking { repository.createBlankNote("Note", "Body") }
    onMain {
      controller.refresh()
      controller.prepareMarkdownExport(null)
    }
    waitFor { controller.documentRequest != null }

    onMain { controller.documentPickerUnavailable(controller.takeDocumentRequest()!!) }

    assertTrue(hasNotification("Could not open the file picker"))
    assertFalse(repository.takePendingMarkdownExport().first)
  }

  @Test
  fun signOutWaitsForARecoveryKitBeingCreated() {
    onMain {
      controller.isRecoveryKitBusy = true
      controller.logout()
    }

    assertTrue(hasNotification("Creating a recovery kit"))
    assertFalse(controller.isLocking)
  }

  @Test
  fun undoChangesNothingWhileSigningOut() {
    openSavedNote("Note", "Old body")
    onMain { controller.updateEditor("body", "Edited") }
    waitFor { controller.undoStack.isNotEmpty() }

    onMain {
      controller.isLocking = true
      controller.undoEditor()
    }

    assertEquals("Edited", controller.bodyValue)
  }
}
