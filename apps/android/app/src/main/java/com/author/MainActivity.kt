package com.author

import android.Manifest
import android.app.Activity
import android.app.KeyguardManager
import android.content.ActivityNotFoundException
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.author.core.DOCX_MIME_TYPE
import com.author.ui.app.NotesApp
import com.author.ui.state.DocumentPicker
import com.author.ui.state.NotesController

class MainActivity : ComponentActivity() {
  private val notesViewModel: NotesViewModel by viewModels()

  // The controller is missing only if secure storage could not be opened; results are dropped then.
  private fun withController(block: (NotesController) -> Unit) {
    if (::controller.isInitialized) block(controller)
  }

  private lateinit var controller: NotesController
  private var appLockAuthenticating = false

  private val notificationPermissionLauncher =
    registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

  private val exportLauncher =
    registerForActivityResult(ActivityResultContracts.CreateDocument("application/zip")) { uri: Uri?
      ->
      withController { it.completeMarkdownExport(uri, contentResolver) }
    }

  private val manuscriptDocxLauncher =
    registerForActivityResult(ActivityResultContracts.CreateDocument(DOCX_MIME_TYPE)) { uri: Uri? ->
      withController { it.completeManuscriptDocx(uri, contentResolver) }
    }

  private val recoveryKitLauncher =
    registerForActivityResult(ActivityResultContracts.CreateDocument("application/json")) {
      uri: Uri? ->
      withController { it.completeSignupRecoveryKitSave(uri, contentResolver) }
    }

  private val importLauncher =
    registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris: List<Uri> ->
      withController { it.importMarkdownUris(uris, contentResolver) }
    }

  private val profileImageLauncher =
    registerForActivityResult(ActivityResultContracts.GetContent()) { uri: Uri? ->
      if (uri != null) withController { it.updateProfileImage(uri, contentResolver) }
    }

  private val appUnlockLauncher =
    registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
      appLockAuthenticating = false
      if (result.resultCode == Activity.RESULT_OK) {
        withController { it.unlockApp() }
      } else {
        withController { it.appLockAuthenticationFailed() }
      }
    }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    // Before any activity result can be delivered (results for a recreated activity arrive after
    // onCreate), so the picker callbacks always find the controller.
    notesViewModel.controller.getOrNull()?.let { controller = it }
    requestNotificationPermission()
    enableEdgeToEdge()
    setContent {
      val notesController = notesViewModel.controller.getOrNull()
      if (notesController == null) {
        Column(
          modifier = Modifier.fillMaxSize().padding(24.dp),
          verticalArrangement = Arrangement.Center,
          horizontalAlignment = Alignment.Start,
        ) {
          Text(
            "author could not unlock secure local storage",
            style = MaterialTheme.typography.titleLarge,
          )
          Text(
            "Your encrypted database and key records were left unchanged. Restart the device and try again; do not clear app data if you have unsynced notes.",
            modifier = Modifier.padding(top = 12.dp),
          )
        }
        return@setContent
      }

      // Opens the picker for a file the controller prepared, in this (current) activity.
      val documentRequest = notesController.documentRequest
      LaunchedEffect(documentRequest) {
        val request = notesController.takeDocumentRequest() ?: return@LaunchedEffect
        try {
          when (request.picker) {
            DocumentPicker.MarkdownExport -> exportLauncher.launch(request.fileName)
            DocumentPicker.RecoveryKit -> recoveryKitLauncher.launch(request.fileName)
            DocumentPicker.ManuscriptDocx -> manuscriptDocxLauncher.launch(request.fileName)
          }
        } catch (error: ActivityNotFoundException) {
          notesController.documentPickerUnavailable(request)
        }
      }
      NotesApp(
        controller = notesController,
        onExport = { notebookIds -> notesController.prepareMarkdownExport(notebookIds) },
        onSaveRecoveryKit = { notesController.prepareSignupRecoveryKitSave() },
        onImport = {
          importLauncher.launch(arrayOf("text/markdown", "text/plain", "application/octet-stream"))
        },
        onPickProfileImage = { profileImageLauncher.launch("image/*") },
        onSaveManuscriptDocx = { notesController.prepareManuscriptDocx() },
        onUnlockApp = { requestAppUnlock() },
      )
    }
  }

  override fun onStop() {
    super.onStop()
    if (::controller.isInitialized) {
      controller.onAppBackgrounded()
      if (!appLockAuthenticating) controller.lockAppIfEnabled()
    }
  }

  private fun requestNotificationPermission() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    if (
      checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
        PackageManager.PERMISSION_GRANTED
    )
      return

    notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
  }

  @Suppress("DEPRECATION")
  private fun requestAppUnlock() {
    if (!::controller.isInitialized || appLockAuthenticating) return
    val keyguard = getSystemService(KeyguardManager::class.java)
    if (keyguard?.isDeviceSecure != true) {
      controller.appLockUnavailable()
      return
    }
    val intent =
      keyguard.createConfirmDeviceCredentialIntent(
        "Unlock author",
        "Use this device's screen lock to reopen notes.",
      )
    if (intent == null) {
      controller.appLockUnavailable()
      return
    }
    appLockAuthenticating = true
    controller.prepareAppUnlock()
    appUnlockLauncher.launch(intent)
  }
}
