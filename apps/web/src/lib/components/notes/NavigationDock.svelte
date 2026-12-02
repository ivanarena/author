<script lang="ts">
  import { moveMenuFocus } from './menu-keyboard';
  import { tick } from 'svelte';
  import {
    CircleUserRound,
    LogIn,
    LogOut,
    Menu,
    Moon,
    RefreshCw,
    Settings,
    Sun
  } from '@lucide/svelte';
  import NoteListPanel from './NoteListPanel.svelte';
  import NotebookSidebar from './NotebookSidebar.svelte';
  import ProfileAvatar from './ProfileAvatar.svelte';
  import type { NavigationDockModel } from './controller/page-controller.svelte.js';

  let { model }: { model: NavigationDockModel } = $props();

  let profileTrigger = $state<HTMLButtonElement | null>(null);
  let profileMenu = $state<HTMLElement | null>(null);

  // Set when hovering opened the menus; consumed by the next click.
  let hoverOpenedAt: number | null = null;

  // Hover opens the menus for mice only: on touch, pointerenter fires right
  // before click, which then toggled them shut again.
  function openMenusOnHover(event: PointerEvent) {
    if (event.pointerType !== 'mouse') return;
    if (!model.menusOpen) hoverOpenedAt = performance.now();
    model.openMenus();
  }

  // Focusing the button does not open the menus (Tab would otherwise skip
  // past them into the profile card); Enter or Space opens them and moves
  // focus to the search field.
  function toggleMenusFromButton(event: MouseEvent) {
    // The first click right after hovering opened the menus is meant to open
    // them, not to close them again; a further click toggles as usual.
    const openedByHover =
      hoverOpenedAt !== null && performance.now() - hoverOpenedAt < 600;
    hoverOpenedAt = null;
    if (event.detail > 0 && openedByHover) return;
    model.toggleMenus();
    if (event.detail === 0 && model.menusOpen) void model.focusNoteSearch();
  }

  function profileMenuItems(): HTMLElement[] {
    return Array.from(
      profileMenu?.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not(:disabled)'
      ) ?? []
    );
  }

  async function openProfileMenu(focus: 'first' | 'last' | 'none') {
    model.openAccountMenu();
    if (focus === 'none') return;
    await tick();
    const items = profileMenuItems();
    (focus === 'last' ? items[items.length - 1] : items[0])?.focus();
  }

  function handleProfileTriggerKeydown(event: KeyboardEvent) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      void openProfileMenu(event.key === 'ArrowUp' ? 'last' : 'first');
    }
  }

  // Arrow keys, Home and End move between the commands; Escape closes the
  // menu and returns focus to its button.
  function handleProfileMenuKeydown(event: KeyboardEvent) {
    if (moveMenuFocus(event, profileMenuItems())) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      model.closeAccountMenu();
      profileTrigger?.focus();
    } else if (event.key === 'Tab') {
      // Tab leaves the menu (its items are not in the tab order): close it
      // and let focus move on from the button.
      model.closeAccountMenu();
      profileTrigger?.focus();
    }
  }
</script>

<div
  class="menu-dock"
  class:open={model.menusOpen}
  role="navigation"
  aria-label="Navigation"
  onpointerleave={model.scheduleMenusClose}
  onfocusout={model.closeMenusOnBlur}
>
  <div class="dock-buttons">
    <button
      class="icon-button menu-trigger"
      title="Show menus"
      aria-label="Show menus"
      aria-controls="navigation-menus"
      aria-expanded={model.menusOpen}
      onpointerenter={openMenusOnHover}
      onclick={toggleMenusFromButton}
    >
      <Menu size={18} strokeWidth={1.8} />
    </button>
    <div
      class="profile-menu"
      class:open={model.accountMenuOpen}
      role="group"
      aria-label="Profile menu"
      onpointerenter={model.openAccountMenu}
      onpointerleave={model.scheduleAccountMenuClose}
      onfocusout={model.closeAccountMenuOnBlur}
    >
      <button
        class="icon-button profile-trigger"
        class:active={model.accountMenuOpen || model.settingsOpen}
        type="button"
        title="Profile and settings"
        aria-label="Profile and settings"
        aria-haspopup="menu"
        aria-controls="profile-menu"
        aria-expanded={model.accountMenuOpen}
        bind:this={profileTrigger}
        onclick={(event) =>
          void openProfileMenu(event.detail === 0 ? 'first' : 'none')}
        onkeydown={handleProfileTriggerKeydown}
      >
        {#if model.accountProfileImage}
          <ProfileAvatar src={model.accountProfileImage} size={22} />
        {:else}
          <CircleUserRound size={18} strokeWidth={1.8} />
        {/if}
      </button>

      <div class="profile-hover-card" aria-hidden={!model.accountMenuOpen}>
        <header class="profile-card-header">
          {#if model.accountProfileImage}
            <ProfileAvatar src={model.accountProfileImage} size={34} />
          {:else}
            <CircleUserRound size={30} strokeWidth={1.6} />
          {/if}
          <div>
            <strong
              >{model.hasToken
                ? model.accountUsername
                : 'Local workspace'}</strong
            >
            {#if model.hasToken}
              <span class="profile-username"
                >{model.accountEmail || 'Signed in'}</span
              >
            {/if}
            <span
              class={`sync-state ${model.syncIndicator.tone}`}
              class:syncing={model.syncIndicator.kind === 'syncing'}
              aria-label={`Sync status: ${model.syncIndicator.label}`}
              >{model.syncIndicator.label}</span
            >
          </div>
        </header>
        <!-- Signed out, the detail is "Sign in to sync", which the action below already says. -->
        {#if model.syncIndicator.detail && model.hasToken}
          <p class="profile-card-detail">{model.syncIndicator.detail}</p>
        {/if}
        <!-- Only the commands form the menu; identity and status sit above it. -->
        <div
          class="profile-card-actions"
          id="profile-menu"
          role="menu"
          aria-label="Profile and settings menu"
          tabindex="-1"
          bind:this={profileMenu}
          onkeydown={handleProfileMenuKeydown}
        >
          {#if model.hasToken}
            <button
              class="profile-quick-action"
              type="button"
              role="menuitem"
              tabindex="-1"
              disabled={model.isSyncing || model.isArchiveBusy}
              onclick={model.syncNow}
            >
              <RefreshCw size={14} strokeWidth={1.8} />
              <span>
                {model.isArchiveBusy
                  ? 'Sync paused'
                  : model.isSyncing
                    ? model.syncIndicator.label
                    : 'Sync now'}
              </span>
            </button>
            <button
              class="profile-quick-action"
              type="button"
              role="menuitem"
              tabindex="-1"
              disabled={model.isAccountBusy}
              onclick={model.logoutAccount}
            >
              <LogOut size={14} strokeWidth={1.8} />
              <span
                >{model.isAccountBusy
                  ? 'Signing out'
                  : 'Log out and lock'}</span
              >
            </button>
          {:else}
            <button
              class="profile-quick-action primary"
              type="button"
              role="menuitem"
              tabindex="-1"
              onclick={model.openLoginSettings}
            >
              <LogIn size={14} strokeWidth={1.8} />
              <span>Sign in to sync</span>
            </button>
          {/if}
          <button
            class="profile-quick-action"
            type="button"
            role="menuitem"
            tabindex="-1"
            onclick={model.toggleTheme}
          >
            {#if model.resolvedTheme.startsWith('dark')}
              <Sun size={14} strokeWidth={1.8} />
              <span>Light</span>
            {:else}
              <Moon size={14} strokeWidth={1.8} />
              <span>Dark</span>
            {/if}
          </button>
          <button
            class="profile-quick-action"
            type="button"
            role="menuitem"
            tabindex="-1"
            onclick={() => model.openSettingsModal()}
          >
            <Settings size={14} strokeWidth={1.8} />
            <span>Settings</span>
          </button>
        </div>
      </div>
    </div>
  </div>

  <div
    class="menu-panels"
    id="navigation-menus"
    role="group"
    aria-label="Navigation menus"
    onpointerenter={model.openMenus}
    onpointerdown={model.openMenus}
    onfocusin={model.openMenus}
  >
    <NotebookSidebar {model} />
    <NoteListPanel {model} />
  </div>
</div>
