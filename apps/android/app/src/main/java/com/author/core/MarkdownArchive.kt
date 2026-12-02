package com.author.core

import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

data class MarkdownInputFile(val name: String, val path: String, val text: String)

data class BoundedUtf8Text(val text: String, val byteCount: Long)

data class ParsedImportNotebook(val name: String, val createdAt: String?, val updatedAt: String?)

data class ParsedImportNote(
  val sourceId: String?,
  val title: String,
  val body: String,
  val sourceNotebookNames: List<String>,
  val createdAt: String?,
  val updatedAt: String?,
  val trashedAt: String?,
  val isFavorite: Boolean,
)

data class ParsedImportPayload(
  val notebooks: List<ParsedImportNotebook>,
  val notes: List<ParsedImportNote>,
)

data class ImportNotesResult(
  val importedNotes: Int,
  val importedNotebooks: Int,
  val reusedNotebooks: Int,
  val skippedNotes: Int,
  val noteIds: List<String>,
) {
  fun summary(): String {
    val noteText = "$importedNotes ${if (importedNotes == 1) "note" else "notes"}"
    val notebookText =
      if (importedNotebooks > 0) {
        ", $importedNotebooks new ${if (importedNotebooks == 1) "notebook" else "notebooks"}"
      } else {
        ""
      }
    val skippedText = if (skippedNotes > 0) ", $skippedNotes blank skipped" else ""
    return "Imported $noteText$notebookText$skippedText"
  }
}

fun readBoundedUtf8(input: InputStream, maxBytes: Long): BoundedUtf8Text {
  require(maxBytes > 0) { "Markdown import size limit must be positive" }
  val output = ByteArrayOutputStream()
  val buffer = ByteArray(8192)
  var byteCount = 0L

  while (true) {
    val read = input.read(buffer)
    if (read == -1) break
    byteCount += read.toLong()
    if (byteCount > maxBytes) {
      error("Markdown import file is too large")
    }
    output.write(buffer, 0, read)
  }

  return BoundedUtf8Text(output.toString(Charsets.UTF_8.name()), byteCount)
}

private val markdownExtension = Regex("\\.md$", RegexOption.IGNORE_CASE)
private const val delimiter = "---"

fun parseNotesMarkdownImportFiles(files: List<MarkdownInputFile>): ParsedImportPayload {
  val markdownFiles = files.filter { markdownExtension.containsMatchIn(it.name) }
  val strippedPaths =
    stripCommonLeadingDirectories(
      markdownFiles.map { (it.path.ifBlank { it.name }).replace('\\', '/') }
    )
  val notebookNames = linkedSetOf<String>()
  val notes =
    markdownFiles.mapIndexed { index, file ->
      val path = strippedPaths.getOrElse(index) { file.name }
      val parsed = parseMarkdownNote(file.text, file.name)
      // An author backup lists its notebooks exactly; its folder names are only a file-safe copy
      // ("Field notes" in "Field-notes") and would add a second notebook. Other Markdown gets its
      // notebooks from its folders.
      val folderNames =
        if (hasAuthorNotebookList(splitFrontmatter(file.text).first)) emptyList()
        else parentSegments(path)
      notebookNames += folderNames
      parsed.copy(sourceNotebookNames = (parsed.sourceNotebookNames + folderNames).distinct())
    }
  return ParsedImportPayload(
    notebooks = notebookNames.map { ParsedImportNotebook(it, null, null) },
    notes = notes,
  )
}

fun parseMarkdownNote(content: String, fallbackFileName: String): ParsedImportNote {
  val (frontmatter, body) = splitFrontmatter(content)
  val title =
    frontmatter["title"]?.takeIf { it.isNotBlank() }
      ?: deriveTitle(body).ifBlank { titleFromFileName(fallbackFileName) }
  val exactBody = exactArchiveBody(frontmatter, content, title)
  // A note saved blank keeps its display title ("Untitled"): import skips notes with neither
  // title nor body, and the backup must not lose it.
  val exactTitle =
    exactArchiveTitle(frontmatter)?.takeIf { it.isNotBlank() || !exactBody.isNullOrBlank() }
  return ParsedImportNote(
    sourceId = frontmatter["author_id"]?.takeIf { it.isNotBlank() },
    title = if (exactBody != null) exactTitle ?: title else title,
    body = exactBody ?: stripGeneratedHeading(body, title),
    sourceNotebookNames = parseNotebookNames(frontmatter["author_notebooks"]),
    createdAt = parseMarkdownDate(frontmatter["created_at"]),
    updatedAt = parseMarkdownDate(frontmatter["updated_at"]),
    trashedAt = parseMarkdownDate(frontmatter["trashed_at"]),
    isFavorite = frontmatter["favorite"].equals("true", ignoreCase = true),
  )
}

fun markdownArchiveFileName(exportedAt: String = nowIso()): String =
  "author-${exportedAt.take(10)}-md-frontmatter.zip"

fun notesForMarkdownExport(
  notes: List<LocalNote>,
  notebookIds: Set<String>? = null,
): List<LocalNote> =
  notes.filter { note ->
    note.deletedAt == null &&
      (notebookIds == null || noteNotebookIds(note).any { it in notebookIds })
  }

fun writeMarkdownZip(
  notes: List<LocalNote>,
  notebooks: List<LocalNotebook>,
  output: OutputStream,
  exportedAt: String = nowIso(),
): String {
  val rootName = "author-${exportedAt.take(10)}-md-frontmatter"
  val activeNotebooks = notebooks.filter { it.deletedAt == null }.associateBy { it.id }
  val usedPaths = mutableSetOf<String>()
  ZipOutputStream(output, Charsets.UTF_8).use { zip ->
    notes
      .filter { it.deletedAt == null }
      .sortedByDescending { it.updatedAt }
      .forEach { note ->
        val title = noteDisplayTitle(note)
        val notebookNames = noteNotebookIds(note).mapNotNull { activeNotebooks[it]?.name }
        val notebookName = notebookNames.firstOrNull()
        val relativePath =
          uniquePath(
            listOfNotNull(notebookName?.let { safePathSegment(it) }, "${safePathSegment(title)}.md")
              .joinToString("/"),
            usedPaths,
          )
        zip.putNextEntry(ZipEntry("$rootName/$relativePath"))
        zip.write(markdownNoteContent(note, title, notebookNames).toByteArray(Charsets.UTF_8))
        zip.closeEntry()
      }
  }
  return "$rootName.zip"
}

// Format 2 keeps the body byte for byte: the heading is always generated and is the only thing
// removed on import, so leading/trailing whitespace and a body that itself starts with "# Title"
// survive a backup and restore. Files without author_format (older backups, other apps) use the
// legacy rules. Same format as the web app.
private const val ARCHIVE_FORMAT = "2"

private fun generatedHeading(title: String): String = "\n# $title\n\n"

// The frontmatter and heading need a one-line title; the exact title (which may contain line
// breaks) is stored JSON-encoded in author_title. Same as the web app.
private fun singleLineTitle(title: String): String =
  title.replace(Regex("\\s*[\\r\\n\\u0085\\u2028\\u2029]+\\s*"), " ").trim()

private fun exactArchiveTitle(frontmatter: Map<String, String>): String? {
  val encoded = frontmatter["author_title"] ?: return null
  return runCatching { org.json.JSONTokener(encoded).nextValue() as? String }.getOrNull()
}

// Reads the body from the file as written, without the line-ending normalization used for the
// frontmatter, so CRLF inside a note survives.
private fun exactArchiveBody(
  frontmatter: Map<String, String>,
  content: String,
  title: String,
): String? {
  if (frontmatter["author_format"] != ARCHIVE_FORMAT) return null
  // The file as written uses \n; one converted to Windows line endings, \r\n around the body too.
  val newline = if (content.startsWith("$delimiter\r\n")) "\r\n" else "\n"
  val opening = "$delimiter$newline"
  val closing = "$newline$delimiter$newline"
  val closingIndex = content.indexOf(closing, opening.length - newline.length)
  if (!content.startsWith(opening) || closingIndex == -1) return null
  val body = content.substring(closingIndex + closing.length)
  val heading = generatedHeading(title).replace("\n", newline)
  // The export always adds a final line break after the body; a file without it (edited by hand)
  // is not an exact backup.
  if (
    !body.startsWith(heading) ||
      body.length < heading.length + newline.length ||
      !body.endsWith(newline)
  ) {
    return null
  }
  return body.substring(heading.length, body.length - newline.length)
}

fun markdownNoteContent(
  note: LocalNote,
  displayTitle: String,
  notebookNames: List<String> = emptyList(),
): String {
  // A title of only line breaks has no one-line form: a blank heading would not be recognised on
  // import (the exact title is in author_title).
  val title = singleLineTitle(displayTitle).ifEmpty { "Untitled" }
  return listOf(
      delimiter,
      "title: \"${escapeYamlString(title)}\"",
      "author_format: $ARCHIVE_FORMAT",
      "author_title: \"${escapeYamlString(org.json.JSONObject.quote(note.title))}\"",
      "author_id: \"${escapeYamlString(note.id)}\"",
      "author_notebooks: \"${escapeYamlString(org.json.JSONArray(notebookNames).toString())}\"",
      "created_at: ${portableMarkdownDate(note.createdAt)}",
      "updated_at: ${portableMarkdownDate(note.updatedAt)}",
      "trashed_at: ${note.trashedAt.orEmpty()}",
      "favorite: ${note.isFavorite}",
      "tags: ",
      delimiter,
    )
    .joinToString("\n") + "\n" + generatedHeading(title) + note.body + "\n"
}

private fun portableMarkdownDate(value: String): String =
  runCatching { Instant.parse(value).toString() }.getOrDefault("")

// A valid notebook list (even an empty one, for an unfiled note) from an author backup; a blank or
// broken field does not count.
private fun hasAuthorNotebookList(frontmatter: Map<String, String>): Boolean {
  val array =
    frontmatter["author_notebooks"]?.let { runCatching { org.json.JSONArray(it) }.getOrNull() }
      ?: return false
  // Every entry a name (an empty list: an unfiled note); as in the web app.
  return (0 until array.length()).all { index ->
    (array.opt(index) as? String)?.isNotBlank() == true
  }
}

private fun parseNotebookNames(value: String?): List<String> {
  if (value.isNullOrBlank()) return emptyList()
  return runCatching {
      val array = org.json.JSONArray(value)
      buildList {
          for (index in 0 until array.length()) {
            // Names only: optString would turn a number into a notebook name.
            (array.opt(index) as? String)?.trim()?.takeIf(String::isNotBlank)?.let(::add)
          }
        }
        .distinct()
    }
    .getOrDefault(emptyList())
}

private fun splitFrontmatter(content: String): Pair<Map<String, String>, String> {
  val normalized = content.replace("\r\n", "\n")
  if (!normalized.startsWith("$delimiter\n")) return emptyMap<String, String>() to normalized
  val closing = normalized.indexOf("\n$delimiter\n", delimiter.length + 1)
  if (closing == -1) return emptyMap<String, String>() to normalized
  val raw = normalized.substring(delimiter.length + 1, closing)
  val body = normalized.substring(closing + delimiter.length + 2)
  return parseSimpleYaml(raw) to body
}

// [^\n], not ".": a value may contain U+2028/U+2029, which "." does not match.
private fun parseSimpleYaml(source: String): Map<String, String> =
  source
    .lineSequence()
    .mapNotNull { line ->
      val match = Regex("^([A-Za-z0-9_-]+):\\s*([^\\n]*)$").find(line) ?: return@mapNotNull null
      match.groupValues[1] to unquoteYamlString(match.groupValues[2].trim())
    }
    .toMap()

private fun unquoteYamlString(value: String): String {
  if (value.length < 2) return value
  val quote = value.first()
  if ((quote != '"' && quote != '\'') || value.last() != quote) return value
  val inner = value.substring(1, value.length - 1)
  return if (quote == '"') inner.replace("\\\"", "\"").replace("\\\\", "\\")
  else inner.replace("''", "'")
}

private fun parseMarkdownDate(value: String?): String? {
  if (value.isNullOrBlank()) return null
  val match =
    Regex(
        "^(\\d{1,2})-(\\d{1,2})-(\\d{4})\\s+(\\d{1,2}):(\\d{2})\\s*(AM|PM)$",
        RegexOption.IGNORE_CASE,
      )
      .find(value.trim())
  if (match != null) {
    val day = match.groupValues[1]
    val month = match.groupValues[2]
    val year = match.groupValues[3]
    val hour = match.groupValues[4]
    val minute = match.groupValues[5]
    val suffix = match.groupValues[6]
    var hour24 = hour.toInt() % 12
    if (suffix.uppercase(Locale.US) == "PM") hour24 += 12
    return runCatching {
        java.time.LocalDateTime.of(year.toInt(), month.toInt(), day.toInt(), hour24, minute.toInt())
          .atZone(ZoneId.systemDefault())
          .toInstant()
          .toString()
      }
      .getOrNull()
  }
  return runCatching { Instant.parse(value.trim()).toString() }.getOrNull()
    ?: runCatching { Instant.from(DateTimeFormatter.ISO_DATE_TIME.parse(value.trim())).toString() }
      .getOrNull()
}

private fun stripGeneratedHeading(body: String, title: String): String {
  val escaped = Regex.escape(title.trim())
  if (escaped.isEmpty()) return body.trim()
  return body.replace(Regex("^\\s*#\\s+$escaped\\s*\\n+", RegexOption.IGNORE_CASE), "").trim()
}

private fun stripCommonLeadingDirectories(paths: List<String>): List<String> {
  if (paths.isEmpty()) return emptyList()
  val splitPaths = paths.map { it.split('/').filter(String::isNotBlank) }
  val maxCommon = (splitPaths.minOf { it.size } - 1).coerceAtLeast(0)
  var common = 0
  while (common < maxCommon && splitPaths.all { it[common] == splitPaths[0][common] }) common += 1
  val commonDirs = splitPaths[0].take(common)
  val archiveRootIndex = commonDirs.indexOfLast { isArchiveRootName(it) }
  val stripCount = if (archiveRootIndex >= 0) archiveRootIndex + 1 else minOf(common, 1)
  return if (stripCount == 0) paths else splitPaths.map { it.drop(stripCount).joinToString("/") }
}

private fun parentSegments(path: String): List<String> =
  path.split('/').filter(String::isNotBlank).dropLast(1)

private fun titleFromFileName(fileName: String): String =
  fileName.replace(markdownExtension, "").replace('-', ' ').trim().ifBlank { "Untitled" }

private fun safePathSegment(value: String): String =
  value
    .trim()
    .ifBlank { "Untitled" }
    .replace(Regex("""[\\/:*?"<>|]"""), "-")
    .replace(Regex("\\s+"), "-")
    .replace(Regex("^\\.+|\\.+$"), "")
    .replace(Regex("^-+|-+$"), "")
    .ifBlank { "Untitled" }

private fun isArchiveRootName(value: String): Boolean =
  value.startsWith("nn-export") ||
    Regex("^author-\\d{4}-\\d{2}-\\d{2}-md-frontmatter$").matches(value)

private fun uniquePath(path: String, usedPaths: MutableSet<String>): String {
  if (usedPaths.add(path)) return path
  val extensionIndex = path.lastIndexOf('.')
  val stem = if (extensionIndex == -1) path else path.substring(0, extensionIndex)
  val extension = if (extensionIndex == -1) "" else path.substring(extensionIndex)
  var counter = 2
  var candidate = "$stem-$counter$extension"
  while (!usedPaths.add(candidate)) {
    counter += 1
    candidate = "$stem-$counter$extension"
  }
  return candidate
}

private fun escapeYamlString(value: String): String =
  value.replace("\\", "\\\\").replace("\"", "\\\"")
