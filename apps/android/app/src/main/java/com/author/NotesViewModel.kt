package com.author

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.author.core.NotesRepository
import com.author.ui.state.NotesController

/**
 * Owns the notes controller so it survives configuration changes (rotation, theme, resizing): the
 * open note, page, scroll positions and any file-picker request in progress are kept instead of
 * being rebuilt by a new activity.
 */
class NotesViewModel(application: Application) : AndroidViewModel(application) {
  val controller: Result<NotesController> = runCatching {
    NotesController(NotesRepository(application), viewModelScope)
  }

  init {
    controller.getOrNull()?.initialize()
  }

  override fun onCleared() {
    controller.getOrNull()?.close()
  }
}
