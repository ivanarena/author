package com.author.core

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import org.junit.Assert.assertEquals
import org.junit.Test

class NoteUtilsTest {
  @Test
  fun countsOnlyTokensWithLettersOrDigitsLikeTheWebClient() {
    assertEquals(0, countWords(""))
    assertEquals(0, countWords("   \n\t "))
    assertEquals(3, countWords("One two\nthree"))
    assertEquals(2, countWords("Chapter 1"))
    assertEquals(5, countWords("don't stop — well-known, è così."))
    assertEquals(2, countWords("end\n\n* * *\n\n#\n\nbegin"))
    // Unicode spaces separate words; supplementary letters count.
    assertEquals(2, countWords("one\u00A0two"))
    assertEquals(1, countWords("\uD840\uDC00"))
  }

  @Test
  fun filterNotesForViewHandlesSystemFiltersAndNotebookIds() {
    val notes =
      listOf(
        note("a", title = "Alpha"),
        note("b", title = "Bravo", notebookIds = listOf("work")),
        note("c", title = "Charlie", notebookId = "legacy"),
        note("favorite", title = "Favorite", notebookIds = listOf("starred"))
          .copy(isFavorite = true),
      )
    val trash = listOf(note("t", title = "Trashed", trashedAt = "2026-05-07T12:00:00Z"))

    assertEquals(
      listOf("a", "b", "c", "favorite"),
      filterNotesForView(notes, trash, "all").map { it.id },
    )
    assertEquals(listOf("favorite"), filterNotesForView(notes, trash, "favorites").map { it.id })
    assertEquals(listOf("a"), filterNotesForView(notes, trash, "unfiled").map { it.id })
    assertEquals(listOf("b"), filterNotesForView(notes, trash, "work").map { it.id })
    assertEquals(listOf("c"), filterNotesForView(notes, trash, "legacy").map { it.id })
    assertEquals(listOf("t"), filterNotesForView(notes, trash, "trash").map { it.id })
  }

  @Test
  fun filterNotesBySearchMatchesTitleAndBodyCaseInsensitively() {
    val notes =
      listOf(
        note("a", title = "Meeting", body = "Roadmap decisions"),
        note("b", title = "Ideas", body = "tiny durable sparks"),
      )

    assertEquals(listOf("a"), filterNotesBySearch(notes, "roadmap").map { it.id })
    assertEquals(listOf("b"), filterNotesBySearch(notes, "IDEAS").map { it.id })
    assertEquals(notes.map { it.id }, filterNotesBySearch(notes, " ").map { it.id })
  }

  @Test
  fun filterNotesByAdvancedFiltersSupportsNotebookAndDateRanges() {
    val now = Instant.parse("2026-05-07T12:00:00Z")
    val notes =
      listOf(
        note("unfiled-today", title = "Unfiled", updatedAt = "2026-05-07T10:00:00Z"),
        note(
          "work-yesterday",
          title = "Work yesterday",
          notebookIds = listOf("work"),
          updatedAt = "2026-05-06T10:00:00Z",
        ),
        note(
          "home-week",
          title = "Home week",
          notebookIds = listOf("home"),
          updatedAt = "2026-05-03T10:00:00Z",
        ),
        note(
          "work-month",
          title = "Work month",
          notebookIds = listOf("work"),
          updatedAt = "2026-04-20T10:00:00Z",
        ),
        note(
          "work-older",
          title = "Work older",
          notebookIds = listOf("work"),
          updatedAt = "2025-04-01T10:00:00Z",
        ),
      )

    assertEquals(
      listOf("work-yesterday", "work-month", "work-older"),
      filterNotesByAdvancedFilters(notes, setOf("work"), emptySet(), now).map { it.id },
    )
    assertEquals(
      listOf("unfiled-today"),
      filterNotesByAdvancedFilters(notes, setOf(NOTE_FILTER_UNFILED_ID), emptySet(), now).map {
        it.id
      },
    )
    assertEquals(
      listOf("unfiled-today", "work-yesterday"),
      filterNotesByAdvancedFilters(
          notes,
          emptySet(),
          setOf(NOTE_DATE_FILTER_TODAY, NOTE_DATE_FILTER_YESTERDAY),
          now,
        )
        .map { it.id },
    )
    assertEquals(
      listOf("work-month"),
      filterNotesByAdvancedFilters(notes, setOf("work"), setOf(NOTE_DATE_FILTER_PREVIOUS_30), now)
        .map { it.id },
    )
  }

  @Test
  fun linksToDeletedNotebooksCountAsUnfiled() {
    val orphan = note("orphan", title = "Orphan", notebookIds = listOf("gone"), notebookId = "gone")
    val live = setOf("work")
    assertEquals(
      listOf("orphan"),
      filterNotesForView(listOf(orphan), emptyList(), "unfiled", live).map { it.id },
    )
    assertEquals(1, countNotesByNotebook(listOf(orphan), live)[""])
    assertEquals(emptyList<LocalNote>(), filterNotesForView(listOf(orphan), emptyList(), "unfiled"))
    // The advanced Unfiled filter agrees with the sidebar.
    assertEquals(
      listOf("orphan"),
      filterNotesByAdvancedFilters(
          listOf(orphan),
          setOf(NOTE_FILTER_UNFILED_ID),
          emptySet(),
          activeNotebookIds = live,
        )
        .map { it.id },
    )
  }

  @Test
  fun sortNotesUsesExpectedModes() {
    val notes =
      listOf(
        note("old", title = "Zed", updatedAt = "2026-05-05T12:00:00Z"),
        note("middle", title = "alpha", updatedAt = "2026-05-06T12:00:00Z"),
        note("new", title = "Beta", updatedAt = "2026-05-07T12:00:00Z"),
      )

    assertEquals(listOf("new", "middle", "old"), sortNotes(notes, "date-desc").map { it.id })
    assertEquals(listOf("middle", "new", "old"), sortNotes(notes, "az").map { it.id })
    assertEquals(listOf("old", "new", "middle"), sortNotes(notes, "za").map { it.id })
  }

  @Test
  fun createdSortOrdersAndGroupsByCreationDate() {
    val now = Instant.parse("2026-05-07T12:00:00Z")
    val notes =
      listOf(
        note(
          "old-edited",
          title = "Old",
          createdAt = "2026-04-01T10:00:00Z",
          updatedAt = "2026-05-07T11:00:00Z",
        ),
        note(
          "new",
          title = "New",
          createdAt = "2026-05-07T10:00:00Z",
          updatedAt = "2026-05-07T10:00:00Z",
        ),
        note(
          "middle",
          title = "Middle",
          createdAt = "2026-05-06T10:00:00Z",
          updatedAt = "2026-05-06T10:00:00Z",
        ),
      )

    assertEquals(listOf("old-edited", "new", "middle"), sortNotes(notes, "date-desc").map { it.id })
    val created = sortNotes(notes, "created-desc")
    assertEquals(listOf("new", "middle", "old-edited"), created.map { it.id })
    assertEquals(
      listOf("Today" to listOf("new"), "Yesterday" to listOf("middle")),
      groupNotesByDateRange(created, "created-desc", now).take(2).map { (label, group) ->
        label to group.map { it.id }
      },
    )
    assertEquals(
      listOf(2, 1),
      groupNotes(created, "created-desc", "month", now).map { (_, group) -> group.size },
    )
  }

  @Test
  fun dateSortsCompareInstantsAcrossTimestampPrecision() {
    val notes =
      listOf(
        note(
          "whole-second",
          title = "A",
          createdAt = "2026-05-07T12:00:00Z",
          updatedAt = "2026-05-07T12:00:00Z",
        ),
        note(
          "later-fraction",
          title = "B",
          createdAt = "2026-05-07T12:00:00.100Z",
          updatedAt = "2026-05-07T12:00:00.100Z",
        ),
      )

    assertEquals(
      listOf("later-fraction", "whole-second"),
      sortNotes(notes, "created-desc").map { it.id },
    )
    assertEquals(
      listOf("later-fraction", "whole-second"),
      sortNotes(notes, "date-desc").map { it.id },
    )

    val withinOneMillisecond =
      listOf(
        note("earlier", title = "A", createdAt = "2026-05-07T12:00:00.100200Z"),
        note("later", title = "B", createdAt = "2026-05-07T12:00:00.100300Z"),
      )
    assertEquals(
      listOf("later", "earlier"),
      sortNotes(withinOneMillisecond, "created-desc").map { it.id },
    )
  }

  @Test
  fun groupNotesByDateRangeGroupsOnlyDateSort() {
    val now = Instant.parse("2026-05-07T12:00:00Z")
    val notes =
      listOf(
        note("today", title = "Today", updatedAt = "2026-05-07T10:00:00Z"),
        note("yesterday", title = "Yesterday", updatedAt = "2026-05-06T10:00:00Z"),
      )

    assertEquals(
      listOf("Today" to listOf("today"), "Yesterday" to listOf("yesterday")),
      groupNotesByDateRange(notes, "date-desc", now).map { (label, group) ->
        label to group.map { it.id }
      },
    )
    assertEquals(
      listOf("A-Z" to listOf("today", "yesterday")),
      groupNotesByDateRange(notes, "az", now).map { (label, group) -> label to group.map { it.id } },
    )
  }

  @Test
  fun groupNotesSupportsMonthYearAndNoHeadingModes() {
    val now = Instant.parse("2026-05-07T12:00:00Z")
    val notes =
      listOf(
        note("may-new", title = "May new", updatedAt = "2026-05-07T10:00:00Z"),
        note("may-old", title = "May old", updatedAt = "2026-05-01T10:00:00Z"),
        note("april", title = "April", updatedAt = "2026-04-30T10:00:00Z"),
      )
    val monthFormatter =
      DateTimeFormatter.ofPattern("MMMM yyyy", Locale.getDefault()).withZone(ZoneId.systemDefault())
    val mayLabel = monthFormatter.format(Instant.parse("2026-05-07T10:00:00Z"))
    val aprilLabel = monthFormatter.format(Instant.parse("2026-04-30T10:00:00Z"))

    assertEquals(
      listOf(mayLabel to listOf("may-new", "may-old"), aprilLabel to listOf("april")),
      groupNotes(notes, "date-desc", "month", now).map { (label, group) ->
        label to group.map { it.id }
      },
    )
    assertEquals(
      listOf("2026" to listOf("may-new", "may-old", "april")),
      groupNotes(notes, "date-desc", "year", now).map { (label, group) ->
        label to group.map { it.id }
      },
    )
    assertEquals(
      listOf("" to listOf("may-new", "may-old", "april")),
      groupNotes(notes, "az", "none", now).map { (label, group) -> label to group.map { it.id } },
    )
  }

  @Test
  fun recordsDifferUsesHashesAndNotebookMembershipForSyncConflicts() {
    val local =
      note(
          "sync",
          title = "Encrypted title",
          body = "Encrypted body",
          notebookIds = listOf("work"),
          notebookId = "work",
        )
        .copy(titleHash = "hash:title:1", bodyHash = "hash:body:1")
    val sameEncryptedWithDifferentCiphertext =
      local.copy(title = "Different ciphertext title", body = "Different ciphertext body")
    val changedBodyHash = sameEncryptedWithDifferentCiphertext.copy(bodyHash = "hash:body:2")
    val changedNotebook =
      sameEncryptedWithDifferentCiphertext.copy(notebookIds = listOf("personal"))
    val changedFavorite = sameEncryptedWithDifferentCiphertext.copy(isFavorite = true)

    assertEquals(false, recordsDiffer(local, sameEncryptedWithDifferentCiphertext))
    assertEquals(true, recordsDiffer(local, changedBodyHash))
    assertEquals(true, recordsDiffer(local, changedNotebook))
    assertEquals(true, recordsDiffer(local, changedFavorite))
  }

  @Test
  fun planPushBatchesRespectsTotalChangeLimit() {
    val items = (1..43).toList()

    val plan = planPushBatches(items, baseBytes = 50, maxChanges = 20, maxBytes = 1_000_000) { 10 }

    assertEquals(listOf(20, 20, 3), plan.batches.map { it.size })
    assertEquals(items, plan.batches.flatten())
    assertEquals(emptyList<Int>(), plan.oversized)
  }

  @Test
  fun planPushBatchesRespectsSerializedSizeAndKeepsOrder() {
    val sizes = listOf(400, 400, 400, 100, 700, 100)

    val plan =
      planPushBatches(sizes.indices.toList(), baseBytes = 100, maxChanges = 20, maxBytes = 1_000) {
        sizes[it]
      }

    assertEquals(listOf(listOf(0, 1), listOf(2, 3), listOf(4, 5)), plan.batches)
    assertEquals(true, plan.batches.all { batch -> 100 + batch.sumOf { sizes[it] + 1 } <= 1_000 })
  }

  @Test
  fun planPushBatchesLeavesOutItemsThatCannotFit() {
    val sizes = mapOf("small" to 100, "huge" to 5_000, "tail" to 100)

    val plan =
      planPushBatches(sizes.keys.toList(), baseBytes = 100, maxChanges = 20, maxBytes = 1_000) {
        sizes.getValue(it)
      }

    assertEquals(listOf("huge"), plan.oversized)
    assertEquals(listOf(listOf("small", "tail")), plan.batches)
  }

  @Test
  fun planSyncPushChangesSendsDeletionsFirstInTheirOwnBatches() {
    val plan =
      planSyncPushChanges(
        listOf(
          notebookChange("new-notebook"),
          PendingPushChange.NoteChange(
            note("new-note", title = "New", notebookIds = listOf("new-notebook")),
            1,
          ),
          PendingPushChange.NoteChange(
            note("deleted-note", title = "Gone").copy(deletedAt = "2026-05-08T12:00:00Z"),
            1,
          ),
          notebookChange("deleted-notebook", deletedAt = "2026-05-08T12:00:00Z"),
        ),
        baseBytes = 100,
      )

    assertEquals(
      listOf(listOf("deleted-note", "deleted-notebook"), listOf("new-notebook", "new-note")),
      plan.batches.map { batch -> batch.map { it.id } },
    )
    assertEquals(emptyList<PendingPushChange>(), plan.unsyncable)
  }

  @Test
  fun planSyncPushChangesHoldsBackNotesInANotebookTooLargeToSync() {
    val plan =
      planSyncPushChanges(
        listOf(
          notebookChange("huge", name = "x".repeat(SyncLimits.NOTEBOOK_NAME_BYTES + 1)),
          PendingPushChange.NoteChange(
            note("in-huge", title = "In", notebookIds = listOf("huge")),
            1,
          ),
          PendingPushChange.NoteChange(
            note("deleted-in-huge", title = "Gone", notebookIds = listOf("huge"))
              .copy(deletedAt = "2026-05-08T12:00:00Z"),
            1,
          ),
          PendingPushChange.NoteChange(note("unfiled", title = "Unfiled"), 1),
        ),
        baseBytes = 100,
      )

    assertEquals(listOf("huge", "in-huge"), plan.unsyncable.map { it.id })
    assertEquals(
      listOf(listOf("deleted-in-huge"), listOf("unfiled")),
      plan.batches.map { batch -> batch.map { it.id } },
    )
  }

  @Test
  fun pushRejectionScopeSeparatesBatchAndAccountLimits() {
    assertEquals(PushRejectionScope.BATCH, pushRejectionScope(400))
    assertEquals(PushRejectionScope.BATCH, pushRejectionScope(413))
    assertEquals(PushRejectionScope.ACCOUNT, pushRejectionScope(409))
    assertEquals(PushRejectionScope.ACCOUNT, pushRejectionScope(429))
    assertEquals(null, pushRejectionScope(401))
    assertEquals(null, pushRejectionScope(500))
  }

  @Test
  fun withoutNotesInNotebooksDropsLiveNotesOfRejectedNotebooks() {
    val batch =
      listOf(
        notebookChange("kept-notebook"),
        PendingPushChange.NoteChange(
          note("in-rejected", title = "A", notebookIds = listOf("rejected")),
          0,
        ),
        PendingPushChange.NoteChange(
          note("deleted-in-rejected", title = "B", notebookIds = listOf("rejected"))
            .copy(deletedAt = "2026-05-08T12:00:00Z"),
          0,
        ),
        PendingPushChange.NoteChange(note("elsewhere", title = "C", notebookIds = listOf("x")), 0),
      )

    assertEquals(
      listOf("kept-notebook", "deleted-in-rejected", "elsewhere"),
      withoutNotesInNotebooks(batch, setOf("rejected")).map { it.id },
    )
    assertEquals(batch, withoutNotesInNotebooks(batch, emptySet()))
  }

  @Test
  fun syncFieldLimitsCountUtf8Bytes() {
    assertEquals(false, exceedsSyncFieldLimits(note("small", title = "Small", body = "Body")))
    assertEquals(
      true,
      exceedsSyncFieldLimits(note("huge", title = "", body = "x".repeat(SyncLimits.BODY_BYTES + 1))),
    )
    assertEquals(
      true,
      exceedsSyncFieldLimits(
        note("accented", title = "", body = "è".repeat(SyncLimits.BODY_BYTES / 2 + 1))
      ),
    )
    assertEquals(
      true,
      exceedsSyncFieldLimits(note("title", title = "x".repeat(SyncLimits.TITLE_BYTES + 1))),
    )
  }

  @Test
  fun remapNotebookIdsReplacesAndDeduplicatesNotebookReferences() {
    assertEquals(
      listOf("remote", "other"),
      remapNotebookIds(listOf("local", "other", "local"), "local", "remote"),
    )
  }

  @Test
  fun preparePendingNoteForPushUsesCurrentDeviceAndValidBaseVersion() {
    val prepared =
      preparePendingNoteForPush(
        note(
            "pulled",
            title = "Pulled",
            notebookIds = listOf(" work ", "", "work", "home"),
            notebookId = "legacy",
          )
          .copy(
            deviceId = "remote-device",
            version = 1,
            syncStatus = "pending",
            lastSyncedVersion = 1,
          ),
        Device("android-device", "Android"),
      )

    assertEquals("android-device", prepared.deviceId)
    assertEquals(2, prepared.version)
    assertEquals("pending", prepared.syncStatus)
    assertEquals(1, prepared.lastSyncedVersion)
    assertEquals(listOf("work", "home"), prepared.notebookIds)
    assertEquals("work", prepared.notebookId)
  }

  @Test
  fun preparePendingNotebookForPushClampsInvalidBaseVersion() {
    val prepared =
      preparePendingNotebookForPush(
        notebook("book", "Work")
          .copy(
            deviceId = "remote-device",
            version = 0,
            syncStatus = "pending",
            lastSyncedVersion = -1,
          ),
        Device("android-device", "Android"),
      )

    assertEquals("android-device", prepared.deviceId)
    assertEquals(1, prepared.version)
    assertEquals("pending", prepared.syncStatus)
    assertEquals(0, prepared.lastSyncedVersion)
  }

  @Test
  fun uniqueNotebookCopyNameAvoidsExistingActiveNotebookNames() {
    val notebooks =
      listOf(
        notebook("source", "Ideas"),
        notebook("copy", "Ideas copy"),
        notebook("copy-2", "Ideas copy 2"),
        notebook("deleted", "Ideas copy 3", deletedAt = "2026-05-07T12:00:00Z"),
      )

    assertEquals("Ideas copy 3", uniqueNotebookCopyName("Ideas", notebooks, setOf("source")))
  }

  private fun notebookChange(id: String, name: String = "Notebook", deletedAt: String? = null) =
    PendingPushChange.NotebookChange(
      LocalNotebook(
        id = id,
        name = name,
        nameHash = null,
        createdAt = "2026-05-01T12:00:00Z",
        updatedAt = "2026-05-01T12:00:00Z",
        deletedAt = deletedAt,
        deviceId = "device",
        version = 1,
        syncStatus = "pending",
        lastSyncedVersion = 0,
        lastSyncedAt = null,
      ),
      1,
    )

  private fun note(
    id: String,
    title: String,
    body: String = "",
    notebookIds: List<String> = emptyList(),
    notebookId: String? = null,
    updatedAt: String = "2026-05-07T12:00:00Z",
    trashedAt: String? = null,
    createdAt: String = "2026-05-01T12:00:00Z",
  ) =
    LocalNote(
      id = id,
      title = title,
      body = body,
      titleHash = null,
      bodyHash = null,
      notebookIds = notebookIds,
      notebookId = notebookId,
      createdAt = createdAt,
      updatedAt = updatedAt,
      deletedAt = null,
      trashedAt = trashedAt,
      deviceId = "test-device",
      version = 1,
      syncStatus = "synced",
      lastSyncedVersion = 1,
      lastSyncedAt = null,
    )

  private fun notebook(id: String, name: String, deletedAt: String? = null) =
    LocalNotebook(
      id = id,
      name = name,
      nameHash = null,
      createdAt = "2026-05-01T12:00:00Z",
      updatedAt = "2026-05-07T12:00:00Z",
      deletedAt = deletedAt,
      deviceId = "test-device",
      version = 1,
      syncStatus = "synced",
      lastSyncedVersion = 1,
      lastSyncedAt = null,
    )
}
