import { clearLocalWorkspace, getStoredSession } from '$lib/client/store';
import {
  deleteAccount as deleteAccountRequest,
  logout
} from '$lib/client/api-client';
import type { NotesAccountActionController } from './types';

export function startAccountDeleteEdit(
  controller: NotesAccountActionController
): void {
  controller.accountDeleteEditing = true;
  controller.accountProfileEditing = false;
  controller.accountPasswordEditing = false;
  controller.accountTotpEditing = false;
  controller.deletePasswordValue = '';
  controller.accountError = '';
  controller.accountMessage = '';
}

export function cancelAccountDeleteEdit(
  controller: NotesAccountActionController
): void {
  controller.accountDeleteEditing = false;
  controller.deletePasswordValue = '';
  controller.accountError = '';
}

export async function logoutAccount(
  controller: NotesAccountActionController
): Promise<void> {
  const token = getStoredSession()?.token ?? null;
  if (controller.isAccountBusy) return;
  controller.isAccountBusy = true;
  // Synchronously, before any await: no edit can arrive after the final
  // save below is taken.
  controller.isLocking = true;
  controller.accountError = '';
  try {
    // Stop sync work tied to this session at once (it checks the
    // generation), finish writing the last edit and its recovery copy with
    // the account key, then lock and tell the server (best effort). If the
    // edit cannot be saved, stay signed in rather than lose it.
    controller.sessionGeneration += 1;
    try {
      await controller.flushPendingSaveOrThrow();
    } catch (error) {
      controller.notify(
        'error',
        'Sign-out cancelled',
        `Your last edit could not be saved: ${
          error instanceof Error ? error.message : 'unknown error'
        }`
      );
      return;
    }
    controller.clearSensitiveWorkspace();
    controller.clearLocalSession({
      accountMessage: 'Signed out and locked',
      clearEncryptionKeyMaterial: true,
      openLogin: true,
      syncMessage: 'Sign in to unlock and sync'
    });
    if (token) await logout(token).catch(() => undefined);
    controller.notify(
      'info',
      'Signed out and locked',
      'Sign in to unlock notes on this browser.'
    );
  } finally {
    controller.isLocking = false;
    controller.isAccountBusy = false;
  }
}

export async function deleteAccount(
  controller: NotesAccountActionController
): Promise<void> {
  const token = getStoredSession()?.token ?? null;
  if (!token || controller.isAccountBusy) return;
  if (!controller.deletePasswordValue.trim()) {
    controller.accountError = 'Password required to delete account';
    return;
  }
  controller.isAccountBusy = true;
  controller.accountError = '';
  controller.accountMessage = '';
  try {
    await controller.flushPendingSave();
    await deleteAccountRequest(token, {
      password: controller.deletePasswordValue
    });
    await clearLocalWorkspace();
    await controller.refresh();
    controller.openDraftNote();
    controller.deletePasswordValue = '';
    controller.accountDeleteEditing = false;
    controller.clearLocalSession({
      accountMessage: 'Account deleted',
      clearEncryptionKeyMaterial: true,
      syncMessage: 'Sign in to sync'
    });
    controller.notify('info', 'Account deleted');
  } catch (error) {
    controller.accountError =
      error instanceof Error ? error.message : 'Could not delete account';
    controller.notify(
      'error',
      'Delete account failed',
      controller.accountError
    );
  } finally {
    controller.isAccountBusy = false;
  }
}
