import { createHmac, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import webPackage from '../../package.json' with { type: 'json' };
import {
  ENCRYPTION_UPGRADE_REQUIRED_MESSAGE,
  decryptNoteFields,
  decryptText,
  ENCRYPTION_KEY_MATERIAL_STORAGE_KEY,
  encryptNoteFields,
  isEncryptedText,
  keyMaterialFromPassword,
  keyringMaterialFromWrapped,
  migratePasswordMaterialToAccountKeyring
} from '../../src/lib/client/encryption';
import {
  authProofFromPassword,
  passwordVerifierFromPassword,
  randomAuthNonce
} from '../../src/lib/shared/auth-proof';

let token = '';
const localDeviceId = 'e2e-browser-device';
const loginUsername = 'owner';
const loginPassword = 'e2e-password-2026';
let e2eKeyMaterial = '';

function signupInvitation(email: string): string {
  const payload = Buffer.from(
    JSON.stringify({
      email: email.toLowerCase(),
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      nonce: randomBytes(16).toString('base64url')
    })
  ).toString('base64url');
  const signature = createHmac('sha256', 'e2e-server-secret')
    .update(`author:signup-invitation:v1:${payload}`)
    .digest('base64url');
  return `invite:v1:${payload}:${signature}`;
}

const testsWithoutPreloadedSession = new Set([
  'recovers editor text when reload interrupts the debounced save',
  'logs in from the profile menu when no session is stored',
  'signs up with the real API and logs in again with the same password',
  'keeps local drafts when signing in and then syncs them remote'
]);

const testsWithoutRemoteTokenSetup = new Set([
  'recovers editor text when reload interrupts the debounced save',
  'logs in from the profile menu when no session is stored',
  'signs up with the real API and logs in again with the same password'
]);

type RemoteNote = {
  id: string;
  title: string;
  body: string;
  notebookIds: string[];
  notebookId: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  trashedAt: string | null;
  isFavorite: boolean;
  deviceId: string;
  version: number;
  syncStatus: 'synced' | 'pending' | 'conflict' | 'deleted';
};

async function browserStoredNotes(page: Page): Promise<RemoteNote[]> {
  return await page.evaluate(
    () =>
      new Promise<RemoteNote[]>((resolve, reject) => {
        const request = indexedDB.open('author');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const transaction = db.transaction('notes', 'readonly');
          const getAll = transaction.objectStore('notes').getAll();
          getAll.onerror = () => reject(getAll.error);
          getAll.onsuccess = () => {
            resolve(getAll.result as RemoteNote[]);
            db.close();
          };
        };
      })
  );
}

async function browserEditorRecovery(page: Page): Promise<{
  title: string;
  body: string;
} | null> {
  return await page.evaluate(
    () =>
      new Promise<{ title: string; body: string } | null>((resolve, reject) => {
        const request = indexedDB.open('author');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const transaction = db.transaction('editorRecovery', 'readonly');
          const get = transaction
            .objectStore('editorRecovery')
            .get('author-editor-recovery-v1');
          get.onerror = () => reject(get.error);
          get.onsuccess = () => {
            resolve(
              get.result
                ? { title: get.result.title, body: get.result.body }
                : null
            );
            db.close();
          };
        };
      })
  );
}

async function browserDecryptedEditorRecovery(page: Page): Promise<{
  title: string;
  body: string;
} | null> {
  const [stored, keyMaterial] = await Promise.all([
    browserEditorRecovery(page),
    browserEncryptionKeyMaterial(page)
  ]);
  if (!stored || !keyMaterial) return null;
  return {
    title: await decryptText(
      stored.title,
      keyMaterial,
      'editor-recovery:v2:title'
    ),
    body: await decryptText(stored.body, keyMaterial, 'editor-recovery:v2:body')
  };
}

async function expectBrowserStoredEncryptedNote(
  page: Page,
  title: string,
  body: string,
  keyMaterial?: string
) {
  await expect
    .poll(async () => {
      const material =
        keyMaterial ?? (await browserEncryptionKeyMaterial(page));
      if (!material) return false;
      const rawNotes = await browserStoredNotes(page);
      const decryptedNotes = await Promise.all(
        rawNotes.map((note) => decryptNoteFields(note, material))
      );
      const noteIndex = decryptedNotes.findIndex(
        (note) => note.title === title && note.body === body
      );
      if (noteIndex === -1) return false;

      const rawNote = rawNotes[noteIndex];
      return (
        isEncryptedText(rawNote.title) &&
        isEncryptedText(rawNote.body) &&
        !rawNote.title.includes(title) &&
        !rawNote.body.includes(body)
      );
    })
    .toBe(true);
}

async function browserEncryptionKeyMaterial(page: Page): Promise<string> {
  return await page.evaluate(
    (key) => sessionStorage.getItem(key) ?? localStorage.getItem(key) ?? '',
    ENCRYPTION_KEY_MATERIAL_STORAGE_KEY
  );
}

async function setInputValueWithoutInputEvent(locator: Locator, value: string) {
  await locator.evaluate((element, nextValue) => {
    if (!(element instanceof HTMLInputElement)) {
      throw new Error('Expected an input element');
    }
    element.value = nextValue;
  }, value);
}

async function pullRemoteNotes(
  request: APIRequestContext
): Promise<RemoteNote[]> {
  const response = await request.post('/api/sync/pull', {
    headers: { authorization: `Bearer ${token}` },
    data: { since: null }
  });
  expect(response.ok()).toBe(true);
  const body = (await response.json()) as { notes: RemoteNote[] };
  return Promise.all(
    body.notes.map((note) => decryptNoteFields(note, e2eKeyMaterial))
  );
}

async function loginForDeviceToken(
  request: APIRequestContext,
  device: { id: string; name: string }
): Promise<string> {
  const challengeResponse = await request.post('/api/auth/challenge', {
    data: {
      username: loginUsername,
      purpose: 'login',
      clientNonce: randomAuthNonce()
    }
  });
  expect(challengeResponse.ok()).toBe(true);
  const challenge = await challengeResponse.json();
  const response = await request.post('/api/auth/login', {
    data: {
      username: loginUsername,
      proof: (await authProofFromPassword(loginPassword, challenge)).proof,
      device
    }
  });
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { token: string }).token;
}

async function pushRemoteNote(
  request: APIRequestContext,
  note: RemoteNote,
  baseVersion: number,
  device = { id: 'e2e-remote-device', name: 'E2E remote' }
) {
  const encryptedNote = await encryptNoteFields(note, e2eKeyMaterial);
  const remoteToken = await loginForDeviceToken(request, device);
  const response = await request.post('/api/sync/push', {
    headers: { authorization: `Bearer ${remoteToken}` },
    data: {
      device,
      notebooks: [],
      notes: [{ record: encryptedNote, baseVersion }]
    }
  });
  expect(response.ok()).toBe(true);
  const body = (await response.json()) as { conflicts: unknown[] };
  expect(body.conflicts).toHaveLength(0);
}

async function loginForToken(request: APIRequestContext): Promise<string> {
  const challengeResponse = await request.post('/api/auth/challenge', {
    data: {
      username: loginUsername,
      purpose: 'login',
      clientNonce: randomAuthNonce()
    }
  });
  expect(challengeResponse.ok()).toBe(true);
  const challenge = await challengeResponse.json();
  const loginBody =
    challenge.mode === 'bootstrap'
      ? {
          username: loginUsername,
          bootstrapPassword: loginPassword,
          passwordVerifier: await passwordVerifierFromPassword(loginPassword),
          device: { id: localDeviceId, name: 'E2E browser' }
        }
      : {
          username: loginUsername,
          proof: (await authProofFromPassword(loginPassword, challenge)).proof,
          device: { id: localDeviceId, name: 'E2E browser' }
        };
  const response = await request.post('/api/auth/login', {
    data: loginBody
  });
  expect(response.ok()).toBe(true);
  const body = (await response.json()) as {
    token: string;
    e2eeKeyring?: string | null;
  };
  if (body.e2eeKeyring) {
    e2eKeyMaterial = await keyringMaterialFromWrapped(
      body.e2eeKeyring,
      loginUsername,
      loginPassword
    );
    return body.token;
  }

  const passwordMaterial = await keyMaterialFromPassword(
    loginUsername,
    loginPassword
  );
  const migrated = await migratePasswordMaterialToAccountKeyring(
    loginUsername,
    passwordMaterial
  );
  const keyringChallengeResponse = await request.post('/api/auth/challenge', {
    headers: { authorization: `Bearer ${body.token}` },
    data: {
      purpose: 'keyring_update',
      clientNonce: randomAuthNonce()
    }
  });
  expect(keyringChallengeResponse.ok()).toBe(true);
  const keyringChallenge = await keyringChallengeResponse.json();
  const keyringProof = await authProofFromPassword(
    loginPassword,
    keyringChallenge
  );
  const keyringUpdate = await request.patch('/api/account', {
    headers: { authorization: `Bearer ${body.token}` },
    data: {
      e2eeKeyring: migrated.e2eeKeyring,
      expectedE2eeKeyringHash: null,
      proof: keyringProof.proof
    }
  });
  expect(keyringUpdate.ok()).toBe(true);
  e2eKeyMaterial = migrated.keyMaterial;
  return body.token;
}

async function hoverMenusThroughBridge(page: Page) {
  const menuButton = page.getByRole('button', { name: 'Show menus' });
  await expect(menuButton).toBeVisible();
  const box = await menuButton.boundingBox();
  if (!box) throw new Error('Menu button is not visible');

  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height + 6);
  await page.mouse.move(box.x + 80, box.y + box.height + 18);
}

async function swipeEditor(
  page: Page,
  direction: 'left' | 'right',
  pointerId: number
) {
  const editor = page.locator('.editor-wrap');
  const startX = direction === 'left' ? 320 : 200;
  const endX = direction === 'left' ? 200 : 320;
  await editor.dispatchEvent('pointerdown', {
    pointerId,
    pointerType: 'touch',
    clientX: startX,
    clientY: 400
  });
  await editor.dispatchEvent('pointerup', {
    pointerId,
    pointerType: 'touch',
    clientX: endX,
    clientY: 410
  });
}

async function waitForVisibleSyncedStatus(page: Page) {
  await hoverMenusThroughBridge(page);
  await expect(
    page
      .getByRole('complementary', { name: 'Notes' })
      .getByLabel('Sync status: All changes saved')
  ).toBeVisible();
}

async function clickSignInSubmit(page: Page) {
  await page
    .getByRole('dialog', { name: 'Sign in' })
    .getByRole('button', { name: 'Sign in to sync' })
    .click();
}

async function setEditorFieldSynchronously(
  page: Page,
  label: 'Note title' | 'Note body',
  value: string
) {
  await page.getByLabel(label).evaluate((field, nextValue) => {
    const editorField = field as HTMLInputElement | HTMLTextAreaElement;
    editorField.value = nextValue;
    editorField.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
}

async function openProfileMenu(page: Page) {
  const trigger = page.getByRole('button', { name: 'Profile and settings' });
  await expect(trigger).toBeVisible();
  await trigger.hover();
  await trigger.click();
  await expect(
    page.getByRole('menu', { name: 'Profile and settings menu' })
  ).toBeVisible();
}

async function expectFieldsInVerticalOrder(
  fields: Array<{ name: string; locator: ReturnType<Page['getByLabel']> }>
) {
  const boxes = await Promise.all(
    fields.map(async ({ name, locator }) => {
      const box = await locator.boundingBox();
      if (!box) throw new Error(`${name} field is not visible`);
      return { name, top: box.y };
    })
  );

  for (let index = 1; index < boxes.length; index += 1) {
    expect(
      boxes[index].top,
      `${boxes[index].name} should appear below ${boxes[index - 1].name}`
    ).toBeGreaterThan(boxes[index - 1].top);
  }
}

async function waitForDraftEditorReady(page: Page) {
  await expect(page.getByLabel('Note title')).toBeVisible();
  await expect(page.getByLabel('Note body')).toBeVisible();
}

test.beforeEach(async ({ page, request }, testInfo) => {
  if (!testsWithoutRemoteTokenSetup.has(testInfo.title)) {
    token = await loginForToken(request);
  }

  if (testsWithoutPreloadedSession.has(testInfo.title)) {
    await page.addInitScript((deviceId) => {
      localStorage.setItem('author-device-id', deviceId);
    }, localDeviceId);
    return;
  }

  await page.addInitScript(
    ({ deviceId, authToken, username, keyMaterial, keyMaterialStorageKey }) => {
      localStorage.setItem('author-device-id', deviceId);
      localStorage.setItem('author-token', authToken);
      localStorage.setItem('author-username', username);
      localStorage.setItem(keyMaterialStorageKey, keyMaterial);
    },
    {
      deviceId: localDeviceId,
      authToken: token,
      username: loginUsername,
      keyMaterial: e2eKeyMaterial,
      keyMaterialStorageKey: ENCRYPTION_KEY_MATERIAL_STORAGE_KEY
    }
  );
});

test('uploads and removes a profile picture', async ({ page, request }) => {
  const nativeAccountUpdate = await request.put('/api/account', {
    headers: { authorization: `Bearer ${token}` },
    data: { profileImage: null }
  });
  expect(nativeAccountUpdate.ok()).toBe(true);

  await page.goto('/');
  await waitForDraftEditorReady(page);
  await openProfileMenu(page);
  await page.getByRole('menuitem', { name: 'Settings' }).click();

  const settings = page.getByRole('dialog', { name: 'Settings' });
  await settings.getByRole('button', { name: 'Account', exact: true }).click();
  await settings.getByLabel('Upload profile picture file').setInputFiles({
    name: 'profile.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n1cAAAAASUVORK5CYII=',
      'base64'
    )
  });

  await expect(settings.getByText('Profile picture saved')).toBeVisible();
  await expect(settings.getByAltText('Profile picture')).toBeVisible();

  await page.reload();
  await waitForDraftEditorReady(page);
  await expect(
    page
      .getByRole('button', { name: 'Profile and settings' })
      .getByAltText('Profile picture')
  ).toBeVisible();
  await openProfileMenu(page);
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await settings.getByRole('button', { name: 'Account', exact: true }).click();
  await settings
    .getByRole('button', { name: 'Remove profile picture' })
    .click();
  await expect(settings.getByText('Profile picture removed')).toBeVisible();
  await expect(settings.getByAltText('Profile picture')).toHaveCount(0);
});

test('keeps the note list open until the pointer moves toward the editor', async ({
  page
}) => {
  await page.goto('/');
  await expect(page).toHaveTitle('author');
  await hoverMenusThroughBridge(page);

  const navigationTransitionMs = await page
    .locator('#navigation-menus')
    .evaluate((element) =>
      Math.max(
        ...getComputedStyle(element)
          .transitionDuration.split(',')
          .map((duration) => Number.parseFloat(duration) * 1_000)
      )
    );
  const editorTransitionMs = await page
    .locator('.editor-wrap')
    .evaluate((element) =>
      Math.max(
        ...getComputedStyle(element)
          .transitionDuration.split(',')
          .map((duration) => Number.parseFloat(duration) * 1_000)
      )
    );
  expect(navigationTransitionMs).toBeLessThanOrEqual(520);
  expect(editorTransitionMs).toBeLessThanOrEqual(520);

  const notesPanel = page.getByRole('complementary', { name: 'Notes' });
  const sortLabel = notesPanel
    .getByRole('button', { name: /Sort and group notes:/ })
    .locator('span');
  await expect(sortLabel).toHaveText('Updated · Recent');
  await expect
    .poll(() =>
      sortLabel.evaluate(
        (element) => element.scrollWidth <= element.clientWidth
      )
    )
    .toBe(true);
  await expect(notesPanel.locator('.search-row')).toHaveCSS(
    'background-color',
    'rgba(0, 0, 0, 0)'
  );
  const syncState = notesPanel.locator('.sync-state');
  await expect
    .poll(() =>
      syncState.evaluate((element) => {
        element.classList.add('syncing');
        return getComputedStyle(element, '::before').borderRadius;
      })
    )
    .toBe('50%');

  const firstTitle = `First open note ${Date.now()}`;
  await page.getByLabel('Note title').fill(firstTitle);
  await page.getByLabel('Note body').fill('First note body');
  await expectBrowserStoredEncryptedNote(page, firstTitle, 'First note body');

  await notesPanel.getByRole('button', { name: 'New note' }).click();
  const secondTitle = `Second open note ${Date.now()}`;
  await page.getByLabel('Note title').fill(secondTitle);
  await page.getByLabel('Note body').fill('Second note body');
  await expectBrowserStoredEncryptedNote(page, secondTitle, 'Second note body');

  await hoverMenusThroughBridge(page);
  await notesPanel
    .getByRole('button', { name: new RegExp(firstTitle) })
    .click();

  await expect(page.getByLabel('Note title')).toHaveValue(firstTitle);
  const menuButton = page.getByRole('button', { name: 'Show menus' });
  await page.waitForTimeout(1_200);
  await expect(menuButton).toHaveAttribute('aria-expanded', 'true');
  await expect(notesPanel).toBeVisible();
  await menuButton.hover();
  await expect(menuButton).toHaveCSS('transform', 'none');
  await expect
    .poll(() =>
      menuButton.locator('svg').evaluate((element) => {
        const transform = getComputedStyle(element).transform;
        return transform === 'none' ? 1 : new DOMMatrix(transform).a;
      })
    )
    .toBeCloseTo(1.03, 2);

  const dockBox = await page
    .getByRole('navigation', { name: 'Navigation' })
    .boundingBox();
  if (!dockBox) throw new Error('Navigation dock is not visible');
  await page.mouse.move(dockBox.x + dockBox.width / 2, dockBox.y - 4);
  await page.waitForTimeout(300);
  await expect(menuButton).toHaveAttribute('aria-expanded', 'true');

  await hoverMenusThroughBridge(page);
  await page.getByLabel('Note body').hover();
  await expect(menuButton).toHaveAttribute('aria-expanded', 'false');
  await expect(notesPanel).toBeHidden();
});

test('opens selected notes at the beginning of the body', async ({ page }) => {
  await page.goto('/');
  await hoverMenusThroughBridge(page);

  const notesPanel = page.getByRole('complementary', { name: 'Notes' });
  const title = `Long note ${Date.now()}`;
  const body = Array.from(
    { length: 120 },
    (_, index) => `Line ${index + 1}`
  ).join('\n');
  await page.getByLabel('Note title').fill(title);
  await page.getByLabel('Note body').fill(body);
  await expectBrowserStoredEncryptedNote(page, title, body);

  await notesPanel.getByRole('button', { name: 'New note' }).click();
  await hoverMenusThroughBridge(page);
  await notesPanel.getByRole('button', { name: new RegExp(title) }).click();

  const noteBody = page.getByLabel('Note body');
  await expect(noteBody).toHaveValue(body);
  await expect
    .poll(() =>
      noteBody.evaluate((element: HTMLTextAreaElement) => ({
        selectionStart: element.selectionStart,
        scrollTop: element.scrollTop
      }))
    )
    .toEqual({ selectionStart: 0, scrollTop: 0 });
});

test('navigates adjacent notes with horizontal editor gestures @mobile @cross-browser', async ({
  page
}, testInfo) => {
  await page.goto('/');
  await hoverMenusThroughBridge(page);

  const notesPanel = page.getByRole('complementary', { name: 'Notes' });
  const gestureId = Date.now();
  const titles = [
    `Gesture first ${gestureId}`,
    `Gesture second ${gestureId}`,
    `Gesture third ${gestureId}`
  ];

  for (const [index, title] of titles.entries()) {
    await page.getByLabel('Note title').fill(title);
    await page.getByLabel('Note body').fill(`Body ${index + 1}`);
    await expectBrowserStoredEncryptedNote(page, title, `Body ${index + 1}`);
    if (index < titles.length - 1) {
      await hoverMenusThroughBridge(page);
      await notesPanel.getByRole('button', { name: 'New note' }).click();
    }
  }

  const pendingBody = `Saved during gesture ${gestureId}`;
  await page.getByLabel('Note body').fill(pendingBody);

  const editor = page.locator('.editor-wrap');
  if (testInfo.project.name !== 'mobile-chromium') {
    await editor.hover();
    await page.mouse.wheel(120, 0);
    await expect(page.getByLabel('Note title')).toHaveValue(titles[1]);

    await page.waitForTimeout(300);
    await page.mouse.wheel(-120, 0);
    await expect(page.getByLabel('Note title')).toHaveValue(titles[2]);
  }

  await swipeEditor(page, 'left', 41);
  await expect(page.getByLabel('Note title')).toHaveValue(titles[1]);

  const middlePendingBody = `Middle saved during gesture ${gestureId}`;
  await page.getByLabel('Note body').fill(middlePendingBody);
  await swipeEditor(page, 'left', 42);
  await expect(page.getByLabel('Note title')).toHaveValue(titles[0]);

  await swipeEditor(page, 'right', 43);
  await expect(page.getByLabel('Note title')).toHaveValue(titles[1]);
  await swipeEditor(page, 'right', 44);
  await expect(page.getByLabel('Note title')).toHaveValue(titles[2]);

  await expectBrowserStoredEncryptedNote(page, titles[1], middlePendingBody);
  await expect(page.getByLabel('Note body')).toHaveValue(pendingBody);
  await expectBrowserStoredEncryptedNote(page, titles[2], pendingBody);
});

test('renames notebooks and keeps their notes before delete', async ({
  page
}) => {
  await page.goto('/');

  await hoverMenusThroughBridge(page);
  await page.getByRole('button', { name: 'New notebook' }).click();
  await page.getByPlaceholder('Notebook name').fill('Ideas');
  await page.getByRole('button', { name: 'Create notebook' }).click();

  const notebook = page.getByRole('button', { name: 'Ideas' });
  await expect(notebook).toBeVisible();
  await notebook.hover();
  await page.getByRole('button', { name: 'Rename notebook' }).click();

  await page.getByRole('textbox', { name: 'Notebook name' }).fill('Work');
  await page.getByRole('button', { name: 'Save notebook name' }).click();
  await expect(page.getByRole('button', { name: 'Work' })).toBeVisible();
  await expect(page.locator('nav')).toHaveCSS('scrollbar-width', 'none');

  const notebookNoteTitle = `Notebook note ${Date.now()}`;
  await page.getByLabel('Note title').fill(notebookNoteTitle);
  await page.getByLabel('Note body').fill('This should be recoverable.');
  await expectBrowserStoredEncryptedNote(
    page,
    notebookNoteTitle,
    'This should be recoverable.'
  );

  await page.getByRole('button', { name: 'Work', exact: true }).hover();
  await page
    .getByRole('button', { name: 'Delete notebook', exact: true })
    .click();
  await expect(page.getByRole('group', { name: 'Delete Work?' })).toBeVisible();
  await page.getByRole('button', { name: 'Confirm delete notebook' }).click();

  await expect(page.getByRole('button', { name: 'Work' })).toHaveCount(0);
  await expect(
    page.getByText(notebookNoteTitle, { exact: true })
  ).toBeVisible();
});

test('updates note list pressed states from visible actions', async ({
  page
}) => {
  await page.goto('/');
  await waitForVisibleSyncedStatus(page);
  await hoverMenusThroughBridge(page);

  const stateId = Date.now();
  const notebookName = `Pressed state ${stateId}`;
  await page.getByRole('button', { name: 'New notebook' }).click();
  await page.getByPlaceholder('Notebook name').fill(notebookName);
  await page.getByRole('button', { name: 'Create notebook' }).click();
  await expect(
    page.getByRole('button', { name: notebookName, exact: true })
  ).toBeVisible();

  const firstTitle = `Pressed first ${stateId}`;
  const secondTitle = `Pressed second ${stateId}`;
  await page.getByLabel('Note title').fill(firstTitle);
  await page.getByLabel('Note body').fill('First note for state checks');
  await expectBrowserStoredEncryptedNote(
    page,
    firstTitle,
    'First note for state checks'
  );

  const notesPanel = page.getByRole('complementary', { name: 'Notes' });
  // The first note was started inside the new notebook; start the second
  // from All notes so it is unfiled and the selection is mixed.
  await hoverMenusThroughBridge(page);
  await page.locator('nav').getByRole('button', { name: 'All notes' }).click();
  await notesPanel.getByRole('button', { name: 'New note' }).click();
  await expect(page.getByLabel('Note title')).toHaveValue('');
  await page.getByLabel('Note title').fill(secondTitle);
  await page.getByLabel('Note body').fill('Second note for state checks');
  await expectBrowserStoredEncryptedNote(
    page,
    secondTitle,
    'Second note for state checks'
  );

  await hoverMenusThroughBridge(page);
  await notesPanel
    .getByRole('searchbox', { name: 'Search notes' })
    .fill(`${stateId}`);
  await expect(notesPanel.getByRole('listitem')).toHaveCount(2);

  const firstRow = notesPanel.getByRole('listitem').filter({
    hasText: firstTitle
  });
  await expect(firstRow).toBeVisible();
  await firstRow.hover();
  await expect(
    firstRow.getByRole('button', { name: 'Add to Favorites' })
  ).toHaveAttribute('aria-pressed', 'false');
  await firstRow.getByRole('button', { name: 'Add to Favorites' }).click();
  await expect(
    firstRow.getByRole('button', { name: 'Remove from Favorites' })
  ).toHaveAttribute('aria-pressed', 'true');

  await notesPanel.getByLabel('Select all visible notes').check();
  await expect(
    notesPanel.getByLabel('Deselect all visible notes')
  ).toBeChecked();
  await expect(
    notesPanel.getByRole('button', { name: 'Move selected to notebook' })
  ).toBeVisible();
  const selectionSummary = notesPanel.locator('.selection-summary');
  await expect(
    selectionSummary.getByText('2 selected', { exact: true })
  ).toBeVisible();
  await expect(
    selectionSummary.getByRole('button', { name: 'Clear selected notes' })
  ).toBeVisible();
  await expect(firstRow).toHaveCSS('box-shadow', 'none');

  const [firstCheckboxBox, selectionSummaryBox, newNoteButtonBox] =
    await Promise.all([
      firstRow.locator('input[type="checkbox"]').boundingBox(),
      selectionSummary.boundingBox(),
      notesPanel.getByRole('button', { name: 'New note' }).boundingBox()
    ]);
  if (!firstCheckboxBox || !selectionSummaryBox || !newNoteButtonBox) {
    throw new Error('Selection controls are not visible');
  }
  expect(newNoteButtonBox.x).toBeGreaterThan(
    selectionSummaryBox.x + selectionSummaryBox.width
  );
  // The checkbox sits on the title line, not the middle of the tall row.
  const firstTitleBox = await firstRow.locator('.note-title').boundingBox();
  if (!firstTitleBox) throw new Error('Note title is not visible');
  expect(
    Math.abs(
      firstTitleBox.y +
        firstTitleBox.height / 2 -
        (firstCheckboxBox.y + firstCheckboxBox.height / 2)
    )
  ).toBeLessThanOrEqual(3);

  // A mixed selection: only the first note is in the notebook so far.
  const secondRow = notesPanel.getByRole('listitem').filter({
    hasText: secondTitle
  });
  await expect(firstRow.getByText(notebookName)).toBeVisible();
  await expect(secondRow.getByText(notebookName)).toHaveCount(0);

  await notesPanel
    .getByRole('button', { name: 'Move selected to notebook' })
    .click();
  let notebookMenu = page.getByRole('menu', {
    name: 'Selected note notebooks'
  });
  await expect(notebookMenu).toBeVisible();
  await expect(
    notebookMenu.getByRole('menuitemcheckbox', { name: 'Unfiled' })
  ).toHaveAttribute('aria-checked', 'false');
  await expect(
    notebookMenu.getByRole('menuitemcheckbox', { name: notebookName })
  ).toHaveAttribute('aria-checked', 'false');
  await notebookMenu
    .getByRole('menuitemcheckbox', { name: notebookName })
    .click();

  // The unfiled second note gains the notebook; the first keeps it.
  await expect(secondRow.getByText(notebookName)).toBeVisible();
  await expect(firstRow.getByText(notebookName)).toBeVisible();
  await notesPanel
    .getByRole('button', { name: 'Move selected to notebook' })
    .click();
  notebookMenu = page.getByRole('menu', { name: 'Selected note notebooks' });
  await expect(
    notebookMenu.getByRole('menuitemcheckbox', { name: 'Unfiled' })
  ).toHaveAttribute('aria-checked', 'false');
  await expect(
    notebookMenu.getByRole('menuitemcheckbox', { name: notebookName })
  ).toHaveAttribute('aria-checked', 'true');
});

test('updates note history selected version pressed state', async ({
  page
}) => {
  await page.goto('/');
  await waitForVisibleSyncedStatus(page);

  const titleText = `History pressed ${Date.now()}`;
  const firstBody = 'First body saved before history opens';
  const secondBody = 'Second body saved before history opens';
  const thirdBody = 'Third body keeps history available';

  await page.getByLabel('Note title').fill(titleText);
  await page.getByLabel('Note body').fill(firstBody);
  await expectBrowserStoredEncryptedNote(page, titleText, firstBody);
  await page.getByLabel('Note body').fill(secondBody);
  await expectBrowserStoredEncryptedNote(page, titleText, secondBody);
  await page.getByLabel('Note body').fill(thirdBody);
  await expectBrowserStoredEncryptedNote(page, titleText, thirdBody);

  await page.getByRole('button', { name: 'Note history' }).click();
  const historyDialog = page.getByRole('dialog', { name: 'Note history' });
  await expect(historyDialog).toBeVisible();

  const secondSnapshot = historyDialog.getByRole('button', {
    name: new RegExp(secondBody)
  });
  const firstSnapshot = historyDialog.getByRole('button', {
    name: new RegExp(firstBody)
  });

  await expect(secondSnapshot).toHaveAttribute('aria-pressed', 'true');
  await expect(firstSnapshot).toHaveAttribute('aria-pressed', 'false');
  await firstSnapshot.click();
  await expect(firstSnapshot).toHaveAttribute('aria-pressed', 'true');
  await expect(secondSnapshot).toHaveAttribute('aria-pressed', 'false');
});

test('keeps a stored online session synced from local edits', async ({
  page,
  request
}) => {
  await page.goto('/');
  await waitForVisibleSyncedStatus(page);

  const titleText = `Online session note ${Date.now()}`;
  const bodyText = 'Autosynced from a local IndexedDB edit';

  await page.getByLabel('Note title').fill(titleText);
  await page.getByLabel('Note body').fill(bodyText);
  await expectBrowserStoredEncryptedNote(page, titleText, bodyText);

  await expect
    .poll(
      async () =>
        (await pullRemoteNotes(request)).find(
          (note) => note.title === titleText
        )?.body ?? null,
      { timeout: 15_000 }
    )
    .toBe(bodyText);
});

test('shows local IndexedDB notes after a browser reload @cross-browser', async ({
  page
}) => {
  await page.goto('/');
  await waitForVisibleSyncedStatus(page);

  const titleText = `Reloaded local note ${Date.now()}`;
  const bodyText = 'Still here after a browser reload';

  await page.getByLabel('Note title').fill(titleText);
  await page.getByLabel('Note body').fill(bodyText);
  await expectBrowserStoredEncryptedNote(page, titleText, bodyText);

  await page.reload();
  await hoverMenusThroughBridge(page);
  const reloadedNote = page
    .getByRole('complementary', { name: 'Notes' })
    .getByRole('button')
    .filter({ hasText: titleText })
    .first();
  await expect(reloadedNote).toBeVisible();

  await reloadedNote.click();
  await expect(page.getByLabel('Note body')).toHaveValue(bodyText);
});

// Playwright's clock virtualization races Firefox/WebKit IndexedDB callbacks.
// The adjacent reload test covers cross-browser persistence; keep this precise
// interrupted-debounce test on the full Chromium project.
test('recovers editor text when reload interrupts the debounced save', async ({
  page
}) => {
  await page.clock.install();
  await page.goto('/');
  await waitForDraftEditorReady(page);
  await page.clock.pauseAt(Date.now() + 1_000);

  const titleText = `Interrupted reload note ${Date.now()}`;
  const bodyText = 'Recovered from the encrypted editor recovery snapshot';

  await setEditorFieldSynchronously(page, 'Note title', titleText);
  await setEditorFieldSynchronously(page, 'Note body', bodyText);
  await expect
    .poll(() => browserDecryptedEditorRecovery(page))
    .toEqual({ title: titleText, body: bodyText });
  const encryptedRecovery = await browserEditorRecovery(page);
  expect(encryptedRecovery?.title).not.toContain(titleText);
  expect(encryptedRecovery?.body).not.toContain(bodyText);
  await expect
    .poll(() =>
      page.evaluate(() => localStorage.getItem('author-editor-recovery-v1'))
    )
    .toBeNull();
  await page.reload({ waitUntil: 'commit' });
  await page.clock.resume();

  await expect(page.getByLabel('Note title')).toHaveValue(titleText);
  await expect(page.getByLabel('Note body')).toHaveValue(bodyText);
  await expectBrowserStoredEncryptedNote(page, titleText, bodyText);
});

test('logs in from the profile menu when no session is stored', async ({
  page
}) => {
  await page.addInitScript(() => {
    localStorage.removeItem('author-token');
    localStorage.removeItem('author-username');
    localStorage.removeItem('author-display-name');
    localStorage.removeItem('author-session-expires-at');
    localStorage.removeItem('author-encryption-key-material-v1');
    sessionStorage.removeItem('author-encryption-key-material-v1');
  });

  await page.goto('/');
  await waitForDraftEditorReady(page);
  await openProfileMenu(page);
  await page.getByRole('menuitem', { name: 'Sign in to sync' }).click();
  const loginDialog = page.getByRole('dialog', { name: 'Sign in' });
  const authModeTabs = loginDialog.getByRole('tablist', {
    name: 'Authentication mode'
  });
  const signInTab = authModeTabs.getByRole('tab', { name: 'Sign in' });
  const signUpTab = authModeTabs.getByRole('tab', { name: 'Sign up' });
  await expect(authModeTabs).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(signInTab).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await signUpTab.hover();
  await expect(signUpTab).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await loginDialog.getByLabel('Username').fill(loginUsername);
  await loginDialog.getByLabel('Password', { exact: true }).fill(loginPassword);
  await clickSignInSubmit(page);

  await expect(loginDialog).toBeHidden({ timeout: 30_000 });
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('author-username')))
    .toBe(loginUsername);
  await expect.poll(() => browserEncryptionKeyMaterial(page)).not.toBe('');

  await openProfileMenu(page);
  await expect(
    page.getByRole('menuitem', { name: 'Log out and lock' })
  ).toBeVisible();
  await page.getByRole('menuitem', { name: 'Log out and lock' }).click();

  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('author-username')))
    .toBeNull();
  await expect.poll(() => browserEncryptionKeyMaterial(page)).toBe('');
  await expect(page.getByRole('dialog', { name: 'Sign in' })).toBeVisible();
});

test('signs up with the real API and logs in again with the same password', async ({
  browser,
  context,
  page
}, testInfo) => {
  const signupDeviceId = `e2e-signup-device-${testInfo.retry}`;
  const loginDeviceId = `e2e-signup-login-device-${testInfo.retry}`;
  const signupUsername = `e2e-signup-${testInfo.retry}-${Date.now()}`;
  const signupEmail = `e2e-signup-${testInfo.retry}@example.com`;
  const signupPassword = 'e2e-signup-password';
  const noteTitle = `Signup relogin note ${Date.now()}`;
  const noteBody = 'Created after signup and decrypted after relogin';
  await page.close();
  const signupPage = await context.newPage();

  await signupPage.addInitScript((deviceId) => {
    localStorage.setItem('author-device-id', deviceId);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: async () =>
          localStorage.getItem('author-e2e-clipboard') ?? '',
        writeText: async (value: string) => {
          localStorage.setItem('author-e2e-clipboard', value);
        }
      }
    });
  }, signupDeviceId);

  await signupPage.goto('/');

  await waitForDraftEditorReady(signupPage);
  await openProfileMenu(signupPage);
  await signupPage.getByRole('menuitem', { name: 'Sign in to sync' }).click();
  const authDialog = signupPage.getByRole('dialog', { name: 'Sign in' });
  await authDialog.getByRole('tab', { name: 'Sign up' }).click();
  const signupDialog = signupPage.getByRole('dialog', {
    name: 'Create account'
  });
  const signupUsernameField = signupDialog.getByLabel('Username');
  const signupEmailField = signupDialog.getByLabel('Email');
  const signupInvitationField = signupDialog.getByLabel('Invitation code');
  const signupPasswordField = signupDialog.getByLabel('Password', {
    exact: true
  });
  const signupConfirmPasswordField =
    signupDialog.getByLabel('Confirm password');
  await expectFieldsInVerticalOrder([
    { name: 'Username', locator: signupUsernameField },
    { name: 'Email', locator: signupEmailField },
    { name: 'Invitation code', locator: signupInvitationField },
    { name: 'Password', locator: signupPasswordField },
    { name: 'Confirm password', locator: signupConfirmPasswordField }
  ]);
  await signupUsernameField.fill(signupUsername);
  await signupEmailField.fill(signupEmail);
  await signupInvitationField.fill(signupInvitation(signupEmail));
  await setInputValueWithoutInputEvent(signupPasswordField, signupPassword);
  await setInputValueWithoutInputEvent(
    signupConfirmPasswordField,
    signupPassword
  );
  await signupDialog.getByRole('button', { name: 'Create account' }).click();

  await expect(signupDialog).toBeHidden();
  const recoveryDialog = signupPage.getByRole('dialog', {
    name: 'Save recovery key'
  });
  await expect(recoveryDialog).toBeVisible();
  const recoveryKeyField = recoveryDialog.locator('#signup-recovery-key');
  await expect(recoveryKeyField).toHaveValue(/^author-recovery-v1-/);
  const recoveryDone = recoveryDialog.getByRole('button', { name: 'Done' });
  await expect(recoveryDone).toBeDisabled();
  await recoveryDialog
    .getByRole('button', { name: 'Copy recovery key' })
    .click();
  await expect
    .poll(() =>
      signupPage.evaluate(() => localStorage.getItem('author-e2e-clipboard'))
    )
    .toMatch(/^author-recovery-v1-/);
  await recoveryDialog
    .getByRole('button', { name: 'Hide recovery key' })
    .click();
  await expect(recoveryKeyField).toHaveAttribute('type', 'password');
  await recoveryDialog
    .getByRole('button', { name: 'Show recovery key' })
    .click();
  await expect(recoveryKeyField).toHaveAttribute('type', 'text');
  const recoveryDownload = signupPage.waitForEvent('download');
  await recoveryDialog
    .getByRole('button', { name: 'Save recovery kit' })
    .click();
  expect((await recoveryDownload).suggestedFilename()).toBe(
    'author-recovery-kit.json'
  );
  await expect(recoveryDone).toBeDisabled();
  await recoveryDialog
    .getByRole('checkbox', { name: /I saved the recovery key and kit/ })
    .check();
  await expect(recoveryDone).toBeEnabled();
  await recoveryDone.click();
  await expect(recoveryDialog).toBeHidden();
  await expect
    .poll(() =>
      signupPage.evaluate(() => localStorage.getItem('author-username'))
    )
    .toBe(signupUsername);
  await expect
    .poll(() => browserEncryptionKeyMaterial(signupPage))
    .not.toBe('');
  const signupMaterial = await browserEncryptionKeyMaterial(signupPage);
  expect(signupMaterial).toMatch(/^keyring:v1:/);
  await expect(
    signupPage.getByText(ENCRYPTION_UPGRADE_REQUIRED_MESSAGE)
  ).toHaveCount(0);

  await signupPage.getByLabel('Note title').fill(noteTitle);
  await signupPage.getByLabel('Note body').fill(noteBody);
  await expectBrowserStoredEncryptedNote(
    signupPage,
    noteTitle,
    noteBody,
    signupMaterial
  );
  await waitForVisibleSyncedStatus(signupPage);

  await signupPage
    .getByRole('button', { name: 'Profile and settings' })
    .click();
  await signupPage.getByRole('menuitem', { name: 'Settings' }).click();
  const settingsDialog = signupPage.getByRole('dialog', { name: 'Settings' });
  const trustedDevices = settingsDialog.locator(
    '[aria-label="Trusted devices"]'
  );
  await expect(
    trustedDevices.getByText(
      'Removing trust stops future 2FA-code sign-in without a password and signs that device out. This device stays signed in.'
    )
  ).toBeVisible();
  await expect(trustedDevices.getByText('This browser')).toBeVisible();

  const accountPanelOverflow = await settingsDialog.evaluate(
    (dialog) => dialog.scrollWidth > dialog.clientWidth + 1
  );
  expect(accountPanelOverflow).toBe(false);

  await settingsDialog
    .getByRole('button', { name: 'Enable authenticator 2FA' })
    .click();
  const totpForm = settingsDialog.getByRole('form', {
    name: 'Two-factor authentication'
  });
  await expect(
    totpForm.getByText('Authenticator 2FA', { exact: true })
  ).toBeVisible();
  await expect(totpForm.getByLabel('Authenticator secret')).toHaveValue(
    /^[A-Z2-7]+$/
  );
  const totpOverflow = await totpForm.evaluate(
    (form) => form.scrollWidth > form.clientWidth + 1
  );
  expect(totpOverflow).toBe(false);
  await totpForm.getByRole('button', { name: 'Cancel' }).click();

  await trustedDevices
    .getByRole('button', { name: 'Remove trusted sign-in for This browser' })
    .click();

  await expect(trustedDevices.getByText('No trusted devices')).toBeVisible();
  await expect
    .poll(() =>
      signupPage.evaluate(() => localStorage.getItem('author-username'))
    )
    .toBe(signupUsername);

  const loginContext = await browser.newContext();
  try {
    const loginPage = await loginContext.newPage();
    await loginPage.addInitScript((deviceId) => {
      localStorage.setItem('author-device-id', deviceId);
    }, loginDeviceId);

    await loginPage.goto('/');
    await waitForDraftEditorReady(loginPage);
    await openProfileMenu(loginPage);
    await loginPage.getByRole('menuitem', { name: 'Sign in to sync' }).click();
    const loginDialog = loginPage.getByRole('dialog', { name: 'Sign in' });
    await loginDialog.getByLabel('Username').fill(signupUsername);
    await loginDialog
      .getByLabel('Password', { exact: true })
      .fill(signupPassword);
    await clickSignInSubmit(loginPage);

    await expect(loginDialog).toBeHidden({ timeout: 30_000 });
    await expect
      .poll(() =>
        loginPage.evaluate(() => localStorage.getItem('author-username'))
      )
      .toBe(signupUsername);
    await expect
      .poll(() => browserEncryptionKeyMaterial(loginPage), {
        timeout: 30_000
      })
      .toBe(signupMaterial);
    await expect(
      loginPage.getByText(ENCRYPTION_UPGRADE_REQUIRED_MESSAGE)
    ).toHaveCount(0);
    await expectBrowserStoredEncryptedNote(
      loginPage,
      noteTitle,
      noteBody,
      signupMaterial
    );
  } finally {
    await loginContext.close();
  }
});

test('keeps local drafts when signing in and then syncs them remote', async ({
  page,
  request
}) => {
  await page.addInitScript(() => {
    localStorage.removeItem('author-token');
    localStorage.removeItem('author-username');
    localStorage.removeItem('author-display-name');
    localStorage.removeItem('author-session-expires-at');
    localStorage.removeItem('author-encryption-key-material-v1');
    sessionStorage.removeItem('author-encryption-key-material-v1');
  });

  await page.goto('/');
  await waitForDraftEditorReady(page);

  const titleText = `Local before login ${Date.now()}`;
  const bodyText = 'This local draft must survive account sign-in';
  await page.getByLabel('Note title').fill(titleText);
  await page.getByLabel('Note body').fill(bodyText);
  await expectBrowserStoredEncryptedNote(page, titleText, bodyText);

  await openProfileMenu(page);
  await page.getByRole('menuitem', { name: 'Sign in to sync' }).click();
  const loginDialog = page.getByRole('dialog', { name: 'Sign in' });
  await loginDialog.getByLabel('Username').fill(loginUsername);
  await loginDialog.getByLabel('Password', { exact: true }).fill(loginPassword);
  await clickSignInSubmit(page);

  await expect(loginDialog).toBeHidden({ timeout: 30_000 });
  await hoverMenusThroughBridge(page);
  await expect(page.getByText(titleText, { exact: true })).toBeVisible();
  await expectBrowserStoredEncryptedNote(page, titleText, bodyText);

  await expect
    .poll(
      async () =>
        (await pullRemoteNotes(request)).find(
          (note) => note.title === titleText
        )?.body ?? null,
      { timeout: 15_000 }
    )
    .toBe(bodyText);
});

test('exports selected notebooks without closing settings', async ({
  page
}) => {
  await page.goto('/');
  await hoverMenusThroughBridge(page);
  const notebookName = `Export scope ${Date.now()}`;
  await page.getByRole('button', { name: 'New notebook' }).click();
  await page.getByPlaceholder('Notebook name').fill(notebookName);
  await page.getByRole('button', { name: 'Create notebook' }).click();
  await page.getByLabel('Note title').fill('Scoped export note');
  await page.getByLabel('Note body').fill('Included in the scoped export');
  await expectBrowserStoredEncryptedNote(
    page,
    'Scoped export note',
    'Included in the scoped export'
  );

  await openProfileMenu(page);
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Data' }).click();
  await expect(page.getByText('Markdown', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Export Markdown ZIP' }).click();
  const exportScope = page.getByLabel('Choose notebooks to export');
  await expect(
    exportScope.getByText('All notebooks', { exact: true })
  ).toBeVisible();
  await exportScope.getByRole('button', { name: notebookName }).click();
  await expect(
    exportScope.getByRole('button', { name: notebookName })
  ).toHaveAttribute('aria-pressed', 'true');

  const downloadPromise = page.waitForEvent('download');
  await exportScope
    .getByRole('button', { name: 'Export', exact: true })
    .click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(
    /^author-.*-md-frontmatter\.zip$/
  );
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
});

function storedZipEntries(bytes: Buffer): Map<string, string> {
  const entries = new Map<string, string>();
  let offset = 0;
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    const size = bytes.readUInt32LE(offset + 18);
    const nameLength = bytes.readUInt16LE(offset + 26);
    const extraLength = bytes.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLength + extraLength;
    entries.set(
      bytes.toString('utf8', nameStart, nameStart + nameLength),
      bytes.toString('utf8', dataStart, dataStart + size)
    );
    offset = dataStart + size;
  }
  return entries;
}

test('exports a notebook as a manuscript DOCX and print layout @cross-browser', async ({
  page,
  browserName
}) => {
  await page.goto('/');
  await hoverMenusThroughBridge(page);
  const notebookName = `Manuscript ${Date.now()}`;
  await page.getByRole('button', { name: 'New notebook' }).click();
  await page.getByPlaceholder('Notebook name').fill(notebookName);
  await page.getByRole('button', { name: 'Create notebook' }).click();
  const notesPanel = page.getByRole('complementary', { name: 'Notes' });
  const poems = [
    { title: 'Poem 10', body: 'tenth poem\n\n  indented stanza' },
    { title: 'Poem 2', body: 'second poem\n* * *' }
  ];
  for (const [index, poem] of poems.entries()) {
    if (index > 0) {
      await hoverMenusThroughBridge(page);
      await notesPanel.getByRole('button', { name: 'New note' }).click();
      await expect(page.getByLabel('Note title')).toHaveValue('');
    }
    await page.getByLabel('Note title').fill(poem.title);
    await page.getByLabel('Note body').fill(poem.body);
    await expectBrowserStoredEncryptedNote(page, poem.title, poem.body);
  }
  // A note started with New note inside the notebook stays in it.
  await page.getByRole('button', { name: 'Note actions' }).click();
  await expect(
    page
      .getByRole('group', { name: 'Notebook links' })
      .getByRole('menuitemcheckbox', { name: notebookName })
  ).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');

  await hoverMenusThroughBridge(page);
  const notebookButton = page.getByRole('button', {
    name: notebookName,
    exact: true
  });
  await notebookButton.click({ button: 'right' });
  const notebookMenu = page.getByRole('menu', {
    name: `${notebookName} actions`
  });
  // "* * *" is not counted as words.
  await expect(notebookMenu.getByText('10 words')).toBeVisible();
  const menuAxe = await new AxeBuilder({ page })
    .include('.context-menu')
    .analyze();
  expect(menuAxe.violations).toEqual([]);

  // Keyboard: the menu takes focus, arrows move, Escape returns focus.
  // (Playwright's Firefox does not fire contextmenu for Shift+F10.)
  await page.keyboard.press('Escape');
  await expect(notebookMenu).toHaveCount(0);
  if (browserName === 'chromium') {
    await hoverMenusThroughBridge(page);
    await notebookButton.focus();
    await page.keyboard.press('Shift+F10');
    await expect(
      notebookMenu.getByRole('menuitem', {
        name: 'Export manuscript',
        exact: true
      })
    ).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(
      notebookMenu.getByRole('menuitem', { name: 'Rename' })
    ).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(notebookMenu).toHaveCount(0);
    await expect(notebookButton).toBeFocused();
  }
  await hoverMenusThroughBridge(page);
  await notebookButton.click({ button: 'right' });
  await notebookMenu
    .getByRole('menuitem', { name: 'Export manuscript', exact: true })
    .click();

  const dialog = page.getByRole('dialog', { name: 'Export manuscript' });
  await expect(dialog).toContainText('2 notes · 10 words');
  await expect(dialog.getByLabel('Running header')).toHaveValue(notebookName);
  await expect(dialog.getByRole('radio', { name: 'Poetry' })).toBeChecked();

  const downloadPromise = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Download DOCX' }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe(`${notebookName}.docx`);
  const entries = storedZipEntries(await readFile(await download.path()));
  const documentXml = entries.get('word/document.xml') ?? '';
  expect(documentXml.indexOf('Poem 2')).toBeGreaterThan(-1);
  expect(documentXml.indexOf('Poem 2')).toBeLessThan(
    documentXml.indexOf('Poem 10')
  );
  expect(documentXml).toContain('  indented stanza');
  expect(entries.get('word/header1.xml')).toContain(notebookName);
  await expect(dialog).toHaveCount(0);

  await hoverMenusThroughBridge(page);
  await notebookButton.click({ button: 'right' });
  await notebookMenu
    .getByRole('menuitem', { name: 'Export manuscript', exact: true })
    .click();
  await dialog.getByRole('radio', { name: 'A5' }).check();
  const headerInput = dialog.getByLabel('Running header');
  await headerInput.fill('RUNNING HEAD');
  // Selecting header text and releasing over the backdrop keeps it open.
  const headerBox = (await headerInput.boundingBox())!;
  const middle = headerBox.y + headerBox.height / 2;
  await page.mouse.move(headerBox.x + headerBox.width - 8, middle);
  await page.mouse.down();
  await page.mouse.move(2, middle, { steps: 8 });
  await page.mouse.up();
  await expect(dialog).toBeVisible();
  await page.evaluate(() => {
    window.print = () => {
      document.documentElement.dataset.printRequested = 'true';
    };
  });
  await dialog.getByRole('button', { name: 'Print or save PDF' }).click();
  await expect(page.locator('html')).toHaveAttribute(
    'data-print-requested',
    'true'
  );
  await expect(page.locator('html')).toHaveClass(/printing-manuscript/);
  const pages = page.locator('.manuscript-print.ms-a5 .ms-page');
  await expect(pages).toHaveCount(2);
  await expect(pages.first()).toContainText('Poem 2');
  await expect(pages.first().locator('.ms-running-header')).toHaveText(
    'RUNNING HEAD'
  );
  await expect(pages.nth(1).locator('.ms-page-number')).toHaveText('2');

  await page.emulateMedia({ media: 'print' });
  await expect(page.locator('.app-shell')).toBeHidden();
  await expect(pages.first()).toBeVisible();
  await page.emulateMedia({ media: 'screen' });
  // Leaving print media ends print mode even if afterprint never fires.
  await expect(page.locator('.manuscript-print')).toHaveCount(0);
  await expect(page.locator('html')).not.toHaveClass(/printing-manuscript/);

  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  await expect(page.locator('.manuscript-print')).toHaveCount(0);
  await expect(page.locator('html')).not.toHaveClass(/printing-manuscript/);

  // A plain click on the backdrop still closes the dialog.
  await hoverMenusThroughBridge(page);
  await notebookButton.click({ button: 'right' });
  await notebookMenu
    .getByRole('menuitem', { name: 'Export manuscript', exact: true })
    .click();
  await expect(dialog).toBeVisible();
  await page.mouse.click(4, 4);
  await expect(dialog).toHaveCount(0);
});

test("syncs before a manuscript export so other devices' edits are included @cross-browser", async ({
  page,
  request
}) => {
  await page.goto('/');
  await hoverMenusThroughBridge(page);
  const notebookName = `Synced manuscript ${Date.now()}`;
  await page.getByRole('button', { name: 'New notebook' }).click();
  await page.getByPlaceholder('Notebook name').fill(notebookName);
  await page.getByRole('button', { name: 'Create notebook' }).click();
  const title = `Shared poem ${Date.now()}`;
  await page.getByLabel('Note title').fill(title);
  await page.getByLabel('Note body').fill('Version written in the browser');
  await expectBrowserStoredEncryptedNote(
    page,
    title,
    'Version written in the browser'
  );

  // Wait until the browser has pushed the note, then edit it on "the phone".
  let remote: RemoteNote | undefined;
  await expect
    .poll(async () => {
      remote = (await pullRemoteNotes(request)).find(
        (note) => note.title === title
      );
      return remote?.body;
    })
    .toBe('Version written in the browser');
  await pushRemoteNote(
    request,
    {
      ...remote!,
      body: 'Edited on the phone',
      deviceId: 'e2e-phone-device',
      updatedAt: new Date(Date.now() + 1000).toISOString(),
      syncStatus: 'pending'
    },
    remote!.version,
    { id: 'e2e-phone-device', name: 'E2E Phone' }
  );

  // Export right away: the periodic sync has not pulled the edit yet.
  const notebookButton = page.getByRole('button', {
    name: notebookName,
    exact: true
  });
  const dialog = page.getByRole('dialog', { name: 'Export manuscript' });
  const openExport = async () => {
    await hoverMenusThroughBridge(page);
    await notebookButton.click({ button: 'right' });
    await page
      .getByRole('menuitem', { name: 'Export manuscript', exact: true })
      .click();
    await expect(dialog).toBeVisible();
  };
  await openExport();
  const downloadPromise = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Download DOCX' }).click();
  const entries = storedZipEntries(
    await readFile(await (await downloadPromise).path())
  );
  expect(entries.get('word/document.xml')).toContain('Edited on the phone');
  await expect(
    page.getByText(`${notebookName}.docx`, { exact: true })
  ).toBeVisible();

  // Offline: the dialog warns and the export says what it used.
  await page.context().setOffline(true);
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await openExport();
  await expect(dialog.getByRole('status').first()).toContainText(
    "You're offline"
  );
  const offlineDownload = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Download DOCX' }).click();
  await offlineDownload;
  await expect(
    page.getByText(
      `${notebookName}.docx. Offline, so this device's copy was exported.`
    )
  ).toBeVisible();
  await page.context().setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
});

test('note menu is accessible and returns focus to its button', async ({
  page
}) => {
  await page.goto('/');
  const title = `Menu focus ${Date.now()}`;
  await page.getByLabel('Note title').fill(title);
  const body = page.getByLabel('Note body');
  await body.fill('Some text to keep the caret in');
  await expectBrowserStoredEncryptedNote(
    page,
    title,
    'Some text to keep the caret in'
  );

  // Right-click in the text keeps the browser's own menu (cut, copy, paste,
  // spelling): the event is not cancelled. The note menu opens from the
  // toolbar.
  // Read on window at the end of bubbling, after every app listener.
  await page.evaluate(() => {
    window.addEventListener(
      'contextmenu',
      (event) => {
        (window as unknown as { contextDefault?: boolean }).contextDefault =
          !event.defaultPrevented;
      },
      { once: true }
    );
  });
  await body.click({ button: 'right' });
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { contextDefault?: boolean }).contextDefault
      )
    )
    .toBe(true);
  const menu = page.getByRole('menu', { name: `${title} actions` });
  await expect(menu).toHaveCount(0);
  const noteActions = page.getByRole('button', { name: 'Note actions' });
  await noteActions.focus();
  await page.keyboard.press('Enter');
  await expect(menu).toBeVisible();
  const axe = await new AxeBuilder({ page }).include('.context-menu').analyze();
  expect(axe.violations).toEqual([]);
  // Focus moved into the menu, so the keyboard can use it.
  await expect
    .poll(() =>
      page.evaluate(() =>
        Boolean(document.activeElement?.closest('[role="menu"]'))
      )
    )
    .toBe(true);
  // Arrow keys move between the items, wrapping at the ends.
  const focusedItem = () =>
    page.evaluate(() => document.activeElement?.textContent?.trim() ?? '');
  const firstItem = await focusedItem();
  await page.keyboard.press('ArrowDown');
  await expect.poll(focusedItem).not.toBe(firstItem);
  await page.keyboard.press('ArrowUp');
  await expect.poll(focusedItem).toBe(firstItem);
  await page.keyboard.press('End');
  const lastItem = await focusedItem();
  expect(lastItem).not.toBe(firstItem);
  await page.keyboard.press('ArrowDown');
  await expect.poll(focusedItem).toBe(firstItem);

  // In the menu's notebook name field, Home and arrows edit the text; they
  // do not move between menu items.
  await menu.getByRole('menuitem', { name: 'New notebook' }).click();
  const nameField = menu.getByPlaceholder('Notebook name');
  await expect(nameField).toBeFocused();
  await nameField.fill('Field notes');
  await page.keyboard.press('Home');
  await expect(nameField).toBeFocused();
  await expect
    .poll(() =>
      nameField.evaluate((input: HTMLInputElement) => input.selectionStart)
    )
    .toBe(0);
  await page.keyboard.press('ArrowDown');
  await expect(nameField).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(noteActions).toBeFocused();
});

test('opens the notebook menu with a touch long-press @mobile', async ({
  page
}, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile-chromium');
  await page.goto('/');
  await hoverMenusThroughBridge(page);
  const notebookName = `Long press ${Date.now()}`;
  await page.getByRole('button', { name: 'New notebook' }).click();
  await page.getByPlaceholder('Notebook name').fill(notebookName);
  await page.getByRole('button', { name: 'Create notebook' }).click();
  await hoverMenusThroughBridge(page);
  const notebookButton = page.getByRole('button', {
    name: notebookName,
    exact: true
  });
  await expect(notebookButton).toBeVisible();

  // iOS fires no contextmenu on long-press, so the app detects it itself.
  const press = (holdMs: number, withClick = true) =>
    notebookButton.evaluate(
      async (element, { hold, click }) => {
        const box = element.getBoundingClientRect();
        const point = {
          bubbles: true,
          cancelable: true,
          pointerType: 'touch',
          clientX: box.x + 20,
          clientY: box.y + box.height / 2
        };
        element.dispatchEvent(new PointerEvent('pointerdown', point));
        await new Promise((resolve) => setTimeout(resolve, hold));
        element.dispatchEvent(new PointerEvent('pointerup', point));
        // Real long-presses usually end without a click.
        if (click) element.dispatchEvent(new MouseEvent('click', point));
      },
      { hold: holdMs, click: withClick }
    );

  const menu = page.getByRole('menu', { name: `${notebookName} actions` });
  await press(700);
  await expect(menu).toBeVisible();
  await expect(
    menu.getByRole('menuitem', { name: 'Export manuscript', exact: true })
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);

  // A normal tap still selects the notebook without opening the menu.
  await hoverMenusThroughBridge(page);
  await page.getByRole('button', { name: 'All notes' }).first().click();
  await hoverMenusThroughBridge(page);
  await press(80);
  await expect(menu).toHaveCount(0);

  // A mouse click after a long-press that ended without a click is not
  // swallowed.
  await press(700, false);
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await hoverMenusThroughBridge(page);
  await page.getByRole('button', { name: 'All notes' }).first().click();
  await hoverMenusThroughBridge(page);
  const row = page.locator('.notebook-row').filter({ has: notebookButton });
  await notebookButton.evaluate((element) => {
    element.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' })
    );
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await expect(row).toHaveClass(/active/);

  // An empty notebook can still be exported; it says there is nothing in it.
  await hoverMenusThroughBridge(page);
  await press(700);
  await menu
    .getByRole('menuitem', { name: 'Export manuscript', exact: true })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Export manuscript' });
  await dialog.getByRole('button', { name: 'Download DOCX' }).click();
  await expect(
    page.getByText('This notebook has no notes to export')
  ).toBeVisible();
});

test('keeps edits made during an online sync pending until the latest local version lands', async ({
  page,
  request
}) => {
  let sawFirstPush: () => void = () => undefined;
  const firstPushStarted = new Promise<void>((resolve) => {
    sawFirstPush = resolve;
  });
  let delayedFirstPush = false;

  await page.route('**/api/sync/push', async (route) => {
    if (!delayedFirstPush) {
      delayedFirstPush = true;
      sawFirstPush();
      await page.waitForTimeout(700);
    }
    await route.continue();
  });

  await page.goto('/');
  await waitForVisibleSyncedStatus(page);

  const titleText = `In-flight local edit ${Date.now()}`;
  const firstBody = 'First version sent to the server';
  const secondBody = 'Second version typed while sync is still running';

  await page.getByLabel('Note title').fill(titleText);
  await page.getByLabel('Note body').fill(firstBody);
  await expectBrowserStoredEncryptedNote(page, titleText, firstBody);

  await firstPushStarted;

  await page.getByLabel('Note body').fill(secondBody);
  await expectBrowserStoredEncryptedNote(page, titleText, secondBody);

  await expect
    .poll(
      async () =>
        (await pullRemoteNotes(request)).find(
          (note) => note.title === titleText
        )?.body ?? null,
      { timeout: 15_000 }
    )
    .toBe(secondBody);
});

test('keeps stepwise typing visible while a delayed note sync finishes stale', async ({
  page,
  request
}) => {
  const titleText = `Stepwise local edit ${Date.now()}`;
  let sawFirstNotePush: () => void = () => undefined;
  const firstNotePushStarted = new Promise<void>((resolve) => {
    sawFirstNotePush = resolve;
  });
  let delayedFirstNotePush = false;

  await page.route('**/api/sync/push', async (route) => {
    let hasNotes = false;
    try {
      const payload = JSON.parse(route.request().postData() ?? '{}') as {
        notes?: unknown[];
      };
      hasNotes = Array.isArray(payload.notes) && payload.notes.length > 0;
    } catch {
      // Ignore non-JSON probes; they are not note pushes.
    }

    if (hasNotes && !delayedFirstNotePush) {
      delayedFirstNotePush = true;
      sawFirstNotePush();
      await page.waitForTimeout(700);
    }
    await route.continue();
  });

  await page.goto('/');
  await waitForVisibleSyncedStatus(page);

  const title = page.getByLabel('Note title');
  const body = page.getByLabel('Note body');
  const chunks = [
    'First chunk',
    ' typed while sync is delayed',
    ' and this newest local text must remain'
  ];

  await title.fill(titleText);
  await body.pressSequentially(chunks[0], { delay: 10 });
  await expect(body).toHaveValue(chunks[0]);
  await expectBrowserStoredEncryptedNote(page, titleText, chunks[0]);
  await Promise.race([
    firstNotePushStarted,
    page.waitForTimeout(10_000).then(() => {
      throw new Error('Timed out waiting for the first note sync push');
    })
  ]);

  let expectedBody = chunks[0];
  for (const chunk of chunks.slice(1)) {
    expectedBody += chunk;
    await body.pressSequentially(chunk, { delay: 10 });
    await expect(body).toHaveValue(expectedBody);
  }

  await expectBrowserStoredEncryptedNote(page, titleText, expectedBody);
  await expect
    .poll(
      async () =>
        (await pullRemoteNotes(request)).find(
          (note) => note.title === titleText
        )?.body ?? null,
      { timeout: 15_000 }
    )
    .toBe(expectedBody);
});

test('keeps local offline edits and reports conflicts when the online session returns', async ({
  page,
  request
}) => {
  const now = new Date().toISOString();
  const titleText = `Reconnect conflict ${Date.now()}`;
  const note: RemoteNote = {
    id: `e2e-reconnect-conflict-${Date.now()}`,
    title: titleText,
    body: 'Original remote note',
    notebookIds: [],
    notebookId: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    trashedAt: null,
    isFavorite: false,
    deviceId: 'e2e-seed-device',
    version: 1,
    syncStatus: 'pending'
  };
  await pushRemoteNote(request, note, 0, {
    id: 'e2e-seed-device',
    name: 'E2E seed'
  });

  await page.goto('/');
  await hoverMenusThroughBridge(page);
  const seededNote = page.getByText(titleText, { exact: true });
  await expect(seededNote).toBeVisible();
  await seededNote.click();

  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await page.context().setOffline(true);

  const localBody = 'Local browser version while offline';
  await page.getByLabel('Note body').fill(localBody);
  await expectBrowserStoredEncryptedNote(page, titleText, localBody);

  const remoteBody = 'Remote phone version while browser was offline';
  await pushRemoteNote(
    request,
    {
      ...note,
      body: remoteBody,
      deviceId: 'e2e-phone-device',
      updatedAt: new Date(Date.now() + 1000).toISOString(),
      version: 2,
      syncStatus: 'pending'
    },
    1,
    { id: 'e2e-phone-device', name: 'E2E Phone' }
  );

  await page.context().setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));

  const dialog = page.getByRole('dialog', { name: 'Sync conflict' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(remoteBody);
  await expect(dialog).toContainText(localBody);
});

test('persists in browser IndexedDB, syncs, and shows stale-edit conflicts', async ({
  page,
  request
}) => {
  await page.goto('/');

  const title = page.getByLabel('Note title');
  const body = page.getByLabel('Note body');

  await expect(title).toBeVisible();
  await waitForVisibleSyncedStatus(page);

  await title.fill('Browser sync note');
  await body.fill('Stored in IndexedDB first');
  await expect(body).toHaveValue('Stored in IndexedDB first');
  await expectBrowserStoredEncryptedNote(
    page,
    'Browser sync note',
    'Stored in IndexedDB first'
  );

  await expect
    .poll(
      async () =>
        (await pullRemoteNotes(request)).find(
          (note) => note.title === 'Browser sync note'
        )?.body ?? null,
      { timeout: 15_000 }
    )
    .toBe('Stored in IndexedDB first');
  const remoteNote = (await pullRemoteNotes(request)).find(
    (note) => note.title === 'Browser sync note'
  );
  expect(remoteNote).toBeDefined();
  await waitForVisibleSyncedStatus(page);

  const phoneEdit = {
    ...remoteNote!,
    body: 'Remote phone version',
    deviceId: 'e2e-phone-device',
    updatedAt: new Date(Date.now() + 1000).toISOString(),
    version: remoteNote!.version + 1,
    syncStatus: 'pending' as const
  };
  const phoneDevice = { id: 'e2e-phone-device', name: 'E2E Phone' };
  const phoneToken = await loginForDeviceToken(request, phoneDevice);
  const encryptedPhoneEdit = await encryptNoteFields(phoneEdit, e2eKeyMaterial);
  const remotePush = await request.post('/api/sync/push', {
    headers: { authorization: `Bearer ${phoneToken}` },
    data: {
      device: phoneDevice,
      notebooks: [],
      notes: [{ record: encryptedPhoneEdit, baseVersion: remoteNote!.version }]
    }
  });
  expect(remotePush.ok()).toBe(true);

  await body.fill('Local browser version');

  const dialog = page.getByRole('dialog', { name: 'Sync conflict' });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await expect(dialog).toContainText('Remote phone version');
  await expect(dialog).toContainText('Local browser version');

  await dialog.getByRole('button', { name: 'Keep This browser' }).click();
  await expect(dialog).toBeHidden();
  await expect
    .poll(
      async () =>
        (await pullRemoteNotes(request)).find(
          (note) => note.title === 'Browser sync note'
        )?.body ?? null,
      { timeout: 15_000 }
    )
    .toBe('Local browser version');
});

test('has no serious app-shell accessibility violations @a11y @cross-browser', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await waitForDraftEditorReady(page);

  await openProfileMenu(page);
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await expect(settings).toBeVisible();
  await settings.getByRole('button', { name: 'About' }).click();
  await expect(settings.getByRole('heading', { name: 'About' })).toBeVisible();
  await expect(
    settings.getByText(webPackage.version, { exact: true })
  ).toBeVisible();
  await expect(
    settings.getByRole('link', { name: 'Release notes' })
  ).toHaveAttribute(
    'href',
    'https://github.com/ivanarena/author/releases/latest'
  );
  await expect(
    settings.getByRole('link', { name: 'Source code' })
  ).toHaveAttribute('href', 'https://github.com/ivanarena/author');
  await settings.getByRole('button', { name: 'Account' }).click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        Boolean(document.activeElement?.closest('[role="dialog"]'))
      )
    )
    .toBe(true);
  for (let index = 0; index < 20; index += 1) await page.keyboard.press('Tab');
  expect(
    await page.evaluate(() =>
      Boolean(document.activeElement?.closest('[role="dialog"]'))
    )
  ).toBe(true);

  const results = await new AxeBuilder({ page }).include('body').analyze();
  const violations = results.violations.filter((violation) =>
    ['critical', 'serious'].includes(violation.impact ?? '')
  );

  expect(
    violations.map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      nodes: violation.nodes.map((node) => node.target)
    }))
  ).toEqual([]);
});

test('keeps the editor usable on a narrow mobile viewport @mobile', async ({
  page
}) => {
  await page.setViewportSize({ width: 412, height: 915 });
  await page.goto('/');
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute(
    'content',
    /interactive-widget=resizes-content/
  );
  await waitForDraftEditorReady(page);
  const metadataStrip = page.getByLabel('Note metadata');
  const metadataStatus = metadataStrip.locator('span').first();
  await expect(metadataStatus).toHaveCSS('white-space', 'nowrap');

  const titleText = `Mobile viewport note ${Date.now()}`;
  const bodyText = 'Written on the narrow browser project';

  await page.getByLabel('Note title').fill(titleText);
  await page.getByLabel('Note body').fill(bodyText);
  await expect(page.getByLabel('Note body')).toHaveValue(bodyText);
  await expectBrowserStoredEncryptedNote(page, titleText, bodyText);

  await expect(metadataStatus).toHaveText('Synced');
  await expect(metadataStatus).toHaveClass(/sync-ok/);
  const syncDot = await metadataStatus.evaluate((element) => {
    const style = getComputedStyle(element, '::before');
    return {
      width: style.width,
      height: style.height,
      borderRadius: style.borderRadius
    };
  });
  expect(syncDot).toEqual({
    width: '6px',
    height: '6px',
    borderRadius: '50%'
  });
  // Narrow screens wrap the metadata instead of hiding it in a horizontal
  // scroller: touch has no hover to reveal it, and a horizontal swipe changes
  // the note.
  await expect
    .poll(() =>
      metadataStrip.evaluate(
        (element) => element.scrollWidth <= element.clientWidth
      )
    )
    .toBe(true);
  // Every item is shown in full inside the strip (none hidden or squeezed to
  // nothing), and the items that do not fit on one line wrap to the next.
  const layout = await metadataStrip.evaluate((strip) => {
    const box = strip.getBoundingClientRect();
    const items = Array.from(strip.children).map((item) => {
      const rect = item.getBoundingClientRect();
      return {
        text: item.textContent?.trim() ?? '',
        visible: getComputedStyle(item).display !== 'none',
        width: rect.width,
        // Text cut off inside its own box (ellipsis) also counts as hidden.
        clipped: item.scrollWidth > item.clientWidth + 1,
        inside:
          rect.left >= box.left - 1 &&
          rect.right <= box.right + 1 &&
          rect.bottom <= box.bottom + 1,
        top: Math.round(rect.top)
      };
    });
    const totalWidth = items.reduce((sum, item) => sum + item.width, 0);
    return { items, overflowsOneLine: totalWidth > box.width };
  });
  expect(layout.items.length).toBeGreaterThan(2);
  for (const item of layout.items) {
    expect(item, item.text).toMatchObject({
      visible: true,
      inside: true,
      clipped: false
    });
    expect(item.width, item.text).toBeGreaterThan(0);
  }
  if (layout.overflowsOneLine) {
    expect(new Set(layout.items.map((item) => item.top)).size).toBeGreaterThan(
      1
    );
  }
});

test('asks before deleting a note permanently and keeps it on Cancel', async ({
  page
}) => {
  await page.goto('/');
  await waitForDraftEditorReady(page);
  const title = `Delete confirm ${Date.now()}`;
  await page.getByLabel('Note title').fill(title);
  await page.getByLabel('Note body').fill('Text that must not vanish');
  await expectBrowserStoredEncryptedNote(
    page,
    title,
    'Text that must not vanish'
  );

  await page.getByRole('button', { name: 'Note actions' }).click();
  await page.getByRole('menuitem', { name: 'Move to Trash' }).click();
  await hoverMenusThroughBridge(page);
  await page
    .locator('nav')
    .getByRole('button', { name: /^Trash/ })
    .click();
  const notesPanel = page.getByRole('complementary', { name: 'Notes' });
  const row = notesPanel.getByRole('listitem').filter({ hasText: title });
  await expect(row).toBeVisible();

  const dialog = page.getByRole('alertdialog', {
    name: 'Delete note permanently?'
  });
  const askToDelete = async () => {
    await row.hover();
    await row.getByRole('button', { name: 'Delete permanently' }).click();
    await expect(dialog).toBeVisible();
  };

  // Cancel takes the initial focus; Escape and Cancel both keep the note.
  await askToDelete();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(row).toBeVisible();
  await askToDelete();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row).toBeVisible();

  await askToDelete();
  await dialog.getByRole('button', { name: 'Delete permanently' }).click();
  await expect(row).toHaveCount(0);

  await page.reload();
  await waitForDraftEditorReady(page);
  await hoverMenusThroughBridge(page);
  await page
    .locator('nav')
    .getByRole('button', { name: /^Trash/ })
    .click();
  await expect(
    notesPanel.getByRole('listitem').filter({ hasText: title })
  ).toHaveCount(0);
  // Gone for good, not restored.
  await page.locator('nav').getByRole('button', { name: 'All notes' }).click();
  await expect(
    notesPanel.getByRole('listitem').filter({ hasText: title })
  ).toHaveCount(0);
});

test('Undo brings back a note moved to Trash', async ({ page }) => {
  await page.goto('/');
  await waitForDraftEditorReady(page);
  const title = `Undo trash ${Date.now()}`;
  const body = 'Back from the Trash';
  await page.getByLabel('Note title').fill(title);
  await page.getByLabel('Note body').fill(body);
  await expectBrowserStoredEncryptedNote(page, title, body);

  await page.getByRole('button', { name: 'Note actions' }).click();
  const trashCount = page
    .locator('nav .nav-row')
    .filter({ hasText: 'Trash' })
    .locator('.nav-count');
  const trashedBefore = Number(await trashCount.textContent());
  await page.getByRole('menuitem', { name: 'Move to Trash' }).click();
  await expect(page.getByLabel('Note title')).not.toHaveValue(title);
  // It really is in the Trash before Undo (checked without navigating, so
  // the notification cannot time out meanwhile).
  await expect(trashCount).toHaveText(String(trashedBefore + 1));
  await page.locator('.notification-action', { hasText: 'Undo' }).click();

  // The note that was open comes back into the editor, out of the Trash.
  await expect(page.getByLabel('Note title')).toHaveValue(title);
  await expect(page.getByLabel('Note body')).toHaveValue(body);
  await expect(trashCount).toHaveText(String(trashedBefore));

  await page.reload();
  await waitForDraftEditorReady(page);
  await hoverMenusThroughBridge(page);
  const notesPanel = page.getByRole('complementary', { name: 'Notes' });
  await page.locator('nav').getByRole('button', { name: 'All notes' }).click();
  await expect(
    notesPanel.getByRole('listitem').filter({ hasText: title })
  ).toBeVisible();
  await page
    .locator('nav')
    .getByRole('button', { name: /^Trash/ })
    .click();
  await expect(
    notesPanel.getByRole('listitem').filter({ hasText: title })
  ).toHaveCount(0);
});

test('sort menu works from the keyboard and keeps the choice', async ({
  page
}) => {
  await page.goto('/');
  await waitForDraftEditorReady(page);
  // Two notes whose orders differ: "older" is created first but edited last.
  const tag = `Sort order ${Date.now()}`;
  const older = `${tag} older`;
  const newer = `${tag} newer`;
  await page.getByLabel('Note title').fill(older);
  await page.getByLabel('Note body').fill('Created first');
  await expectBrowserStoredEncryptedNote(page, older, 'Created first');
  await hoverMenusThroughBridge(page);
  const notesPanel = page.getByRole('complementary', { name: 'Notes' });
  await notesPanel.getByRole('button', { name: 'New note' }).click();
  await expect(page.getByLabel('Note title')).toHaveValue('');
  await page.getByLabel('Note title').fill(newer);
  await page.getByLabel('Note body').fill('Created second');
  await expectBrowserStoredEncryptedNote(page, newer, 'Created second');
  await hoverMenusThroughBridge(page);
  await notesPanel
    .getByRole('listitem')
    .filter({ hasText: older })
    .locator('.note-title')
    .click();
  await expect(page.getByLabel('Note title')).toHaveValue(older);
  await page.getByLabel('Note body').fill('Created first, edited last');
  await expectBrowserStoredEncryptedNote(
    page,
    older,
    'Created first, edited last'
  );
  await hoverMenusThroughBridge(page);
  await notesPanel.getByRole('searchbox', { name: 'Search notes' }).fill(tag);
  const rowOrder = () =>
    notesPanel.getByRole('listitem').locator('.note-title').allInnerTexts();
  await expect.poll(rowOrder).toEqual([older, newer]);

  const trigger = notesPanel.getByRole('button', {
    name: /Sort and group notes:/
  });
  await expect(trigger.locator('span')).toHaveText('Updated · Recent');

  // Arrow keys open the menu on the checked option and move between options.
  await trigger.focus();
  await page.keyboard.press('ArrowDown');
  const menu = notesPanel.getByRole('menu', { name: 'Sort and group notes' });
  await expect(
    menu.getByRole('menuitemradio', { name: 'Recently updated' })
  ).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(
    menu.getByRole('menuitemradio', { name: 'Recently created' })
  ).toBeFocused();
  await page.keyboard.press('End');
  await expect(menu.getByRole('menuitemradio').last()).toBeFocused();
  await page.keyboard.press('Home');
  await expect(
    menu.getByRole('menuitemradio', { name: 'Recently updated' })
  ).toBeFocused();

  // Escape closes the menu and returns focus to its button.
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(trigger.locator('span')).toHaveText('Created · Recent');
  await expect.poll(rowOrder).toEqual([newer, older]);

  await page.reload();
  await waitForDraftEditorReady(page);
  await hoverMenusThroughBridge(page);
  await expect(
    notesPanel
      .getByRole('button', { name: /Sort and group notes:/ })
      .locator('span')
  ).toHaveText('Created · Recent');
  await notesPanel.getByRole('searchbox', { name: 'Search notes' }).fill(tag);
  await expect.poll(rowOrder).toEqual([newer, older]);
  await notesPanel
    .getByRole('button', { name: /Sort and group notes:/ })
    .click();
  await expect(
    notesPanel.getByRole('menuitemradio', { name: 'Recently created' })
  ).toHaveAttribute('aria-checked', 'true');
});

test('reaches every navigation row on a short phone screen', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 400 });
  await page.goto('/');
  await waitForDraftEditorReady(page);
  const nav = page.locator('nav');
  // Playwright clicks only when the row itself receives the click, so a row
  // covered by the pinned Trash row fails here.
  for (const name of ['All notes', 'Favorites', 'Unfiled', 'Trash']) {
    const button = nav.getByRole('button', { name: new RegExp(`^${name}`) });
    if (!(await button.isVisible())) {
      await page.getByRole('button', { name: 'Show menus' }).click();
    }
    await button.click();
    await expect(
      nav.locator('.nav-row.active').getByRole('button', { name })
    ).toBeVisible();
  }
});

for (const viewport of [
  { width: 320, height: 400 },
  { width: 667, height: 320 }
]) {
  test(`opens a note from the list on a ${viewport.width}x${viewport.height} phone screen`, async ({
    page
  }) => {
    await page.setViewportSize(viewport);
    await page.goto('/');
    await waitForDraftEditorReady(page);
    const notesPanel = page.getByRole('complementary', { name: 'Notes' });
    const searchbox = notesPanel.getByRole('searchbox', {
      name: 'Search notes'
    });
    const showList = async () => {
      if (!(await searchbox.isVisible())) {
        await page.getByRole('button', { name: 'Show menus' }).click();
      }
    };
    const stamp = Date.now();
    const first = `Short ${viewport.width} first ${stamp}`;
    const second = `Short ${viewport.width} second ${stamp}`;
    await page.getByLabel('Note title').fill(first);
    await page.getByLabel('Note body').fill('First note');
    await expectBrowserStoredEncryptedNote(page, first, 'First note');
    await showList();
    await notesPanel.getByRole('button', { name: 'New note' }).click();
    await expect(page.getByLabel('Note title')).toHaveValue('');
    await page.getByLabel('Note title').fill(second);
    await page.getByLabel('Note body').fill('Second note');
    await expectBrowserStoredEncryptedNote(page, second, 'Second note');

    // The row itself must take the click (not be clipped or covered), with
    // and without a search.
    const open = async (title: string, search: string) => {
      await showList();
      await searchbox.fill(search);
      const row = notesPanel
        .getByRole('listitem')
        .filter({ hasText: title })
        .locator('.note-title');
      await expect(row).toBeAttached();
      // Scroll like a user (the wheel, like a finger, moves only containers
      // that can be scrolled), then tap where the row is. Playwright's own
      // click would scroll even a clipped container into view.
      const inPanel = async () => {
        const [rowBox, panelBox] = await Promise.all([
          row.boundingBox(),
          notesPanel.boundingBox()
        ]);
        if (!rowBox || !panelBox) return null;
        const centerY = rowBox.y + rowBox.height / 2;
        return centerY > panelBox.y && centerY < panelBox.y + panelBox.height
          ? { x: rowBox.x + Math.min(rowBox.width / 2, 40), y: centerY }
          : null;
      };
      const panelBox = await notesPanel.boundingBox();
      if (!panelBox) throw new Error('Notes panel is not visible');
      await page.mouse.move(
        panelBox.x + panelBox.width / 2,
        panelBox.y + panelBox.height - 12
      );
      let point = await inPanel();
      for (let step = 0; !point && step < 10; step += 1) {
        await page.mouse.wheel(0, 80);
        await page.waitForTimeout(50);
        point = await inPanel();
      }
      if (!point) throw new Error(`"${title}" cannot be scrolled into view`);
      await page.mouse.click(point.x, point.y);
      await expect(page.getByLabel('Note title')).toHaveValue(title);
    };
    await open(first, '');
    await open(second, '');
    await open(first, first);
  });
}

test('opens the selected-notes notebook menu in view on a short phone screen', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 400 });
  await page.goto('/');
  await waitForDraftEditorReady(page);
  const notesPanel = page.getByRole('complementary', { name: 'Notes' });
  const showList = async () => {
    const menuButton = page.getByRole('button', { name: 'Show menus' });
    if ((await menuButton.getAttribute('aria-expanded')) !== 'true') {
      await menuButton.click();
    }
    await expect(notesPanel.getByRole('searchbox')).toBeVisible();
  };
  const stamp = Date.now();
  const titles = ['one', 'two', 'three'].map((n) => `Batch ${n} ${stamp}`);
  for (const [index, title] of titles.entries()) {
    if (index > 0) {
      await showList();
      await notesPanel.getByRole('button', { name: 'New note' }).click();
      await expect(page.getByLabel('Note title')).toHaveValue('');
    }
    await page.getByLabel('Note title').fill(title);
    await page.getByLabel('Note body').fill('Batch body');
    await expectBrowserStoredEncryptedNote(page, title, 'Batch body');
  }
  await showList();
  await notesPanel
    .getByRole('checkbox', { name: `Select ${titles[0]}` })
    .check();
  // The panel is scrolled down a little, as after reaching a lower row.
  await notesPanel.evaluate((panel) => (panel.scrollTop = 120));
  await notesPanel
    .getByRole('button', { name: 'Move selected to notebook' })
    .click();

  const unfiled = page
    .getByRole('menu', { name: 'Selected note notebooks' })
    .getByRole('menuitemcheckbox', { name: 'Unfiled' });
  await expect(unfiled).toBeVisible();
  // A tap at the option lands on it (not clipped above the panel).
  // Inside the scrolled panel, which clips anything above its top edge.
  await expect
    .poll(async () => {
      const [optionBox, panelBox] = await Promise.all([
        unfiled.boundingBox(),
        notesPanel.boundingBox()
      ]);
      return Boolean(optionBox && panelBox && optionBox.y >= panelBox.y - 1);
    })
    .toBe(true);
  const box = await unfiled.boundingBox();
  if (!box) throw new Error('Menu option is not visible');
  const hit = await page.evaluate(
    ([x, y]) =>
      Boolean(
        document
          .elementFromPoint(x, y)
          ?.closest('[aria-label="Selected note notebooks"]')
      ),
    [box.x + box.width / 2, box.y + box.height / 2]
  );
  expect(hit).toBe(true);
});
