# OpenTerminal Changelog

## v1.0.40 - 2026-12-23

Adds native Kimi chat (ACP) and a redesigned new-terminal launcher with a working-directory picker, fixes inconsistent tab-close confirmation, and makes Plans the default section of the Usage workspace (also includes the v1.0.39 hotfix, which was tagged without being published).

### New: Native Kimi chat
- Pick a chat-capable agent in the launcher and click "Launch Chat" to open a native conversation panel (currently Kimi; requires Kimi Code CLI 2.5.0 or newer)
- Supports Markdown rendering, code blocks, tool-call summaries, thinking content, and context usage; permission requests and questions sit docked above the composer
- Switch permission mode, model, and thinking effort beside the composer; reopen after closing a tab to resume from session history

### New & improved: New-terminal launcher
- Centralized detection and launch for 46 popular agent CLIs, installed-first sorting, search, and pre-launch model and effort selection
- New top quick-action bar: default shell (PowerShell), CMD, blank terminal, SSH, and agent settings in one click
- New "Working directory" picker: choose a startup folder with the native directory dialog or reset to the default; local terminals, agent terminals, and native chats all start in the chosen folder instead of the home directory by default
- Removed the pre-filled "Prompt" field from the launcher — type directly once the session opens

### Improved: Tab bar & Usage workspace
- Compact rounded tab strip with icons for local terminals, agents, and SSH; agent tabs show their brand mark
- "Plans" is now the first tab in the Usage workspace and its default view

### Fixes
- Fixed an issue where "Close Others" / "Close to the Right" from a chat tab's context menu bypassed close confirmation for terminal tabs
- Fixed pure chat tabs being treated as local terminals in batch-close confirmation; there is now a single shared confirmation dialog instead of stacked ones
- Includes the v1.0.39 hotfix: restored provider brand icons in the Plans "Add account" dropdown (previously shown as letter placeholders)

## v1.0.39 - 2026-12-16

Hotfix for v1.0.38, fixing the provider icons on the Plans page.

### Fixed: missing provider icons in the Plans page "Add Account" menu
- Symptom: clicking "Add Account" on the Plans page showed letter tiles (G / K / M / N) instead of provider icons
- Fix: the menu now shows the brand icons for each provider, matching the Accounts page

## v1.0.38 - 2026-12-16

This release adds 7 new themes with real card previews, and fixes highlights repainting colours chosen by the program itself.

### Added: more themes and real previews
- Adds Catppuccin Mocha / Frappé / Latte, Tokyo Night, Everforest Dark Soft, One Dark Two and Gruvbox Light, bringing the built-in collection to 19 themes
- Theme cards now show real text, terminal colours and a status-bar sample, so you can compare them before applying

### Fixed: highlights overwriting the program’s own colours
- Symptom: a TUI’s carefully chosen colours were replaced by keyword-highlight colours, producing conspicuous boxes or green text that clashed with the rest of the interface
- Fix: by default, only text the program left uncoloured is highlighted. Text the program coloured itself keeps its original appearance; rules configured to notify you about errors or leaked secrets still work
- Tunable: turn off “Settings → Highlight → Don’t repaint app colours” to restore the old behaviour

### Fixed: hard-to-read highlight previews
- Improves text contrast against the settings panel in light themes, including rule colours, sample text and the editor’s live preview

## v1.0.37 - 2026-11-28

This release adds 7 new themes with real card previews, and fixes highlights repainting colours chosen by the program itself.

### Added: more themes and real previews
- Adds Catppuccin Mocha / Frappé / Latte, Tokyo Night, Everforest Dark Soft, One Dark Two and Gruvbox Light, bringing the built-in collection to 19 themes
- Theme cards now show real text, terminal colours and a status-bar sample, so you can compare them before applying

### Fixed: highlights overwriting the program’s own colours
- Symptom: a TUI’s carefully chosen colours were replaced by keyword-highlight colours, producing conspicuous boxes or green text that clashed with the rest of the interface
- Fix: by default, only text the program left uncoloured is highlighted. Text the program coloured itself keeps its original appearance; rules configured to notify you about errors or leaked secrets still work
- Tunable: turn off “Settings → Highlight → Don’t repaint app colours” to restore the old behaviour

### Fixed: hard-to-read highlight previews
- Improves text contrast against the settings panel in light themes, including rule colours, sample text and the editor’s live preview

## v1.0.36 - 2026-11-26

This release fixes two problems in full-screen terminal programs: the wheel does nothing, and text painted on the program’s own light background is unreadable.

### Fixed: text unreadable in areas the program paints itself
- Symptom: in some full-screen programs (the Doubao CLI message card, for one) the text and the background are almost the same colour — on a dark theme that means white text on a light card, and it cannot be read. Switching themes changes how bad it is
- Cause: such programs paint a light background of their own but keep the terminal’s default text colour. They pick that background from the host terminal’s palette, and Windows’ pseudo console ships with the legacy palette instead of this app’s theme — so the card came out light grey, while a dark theme’s default text is near-white: light text on a light background
- Fix: the terminal now enforces a minimum contrast between text and background, darkening or lightening the text when the pair falls below 4.5:1. The theme’s own colours are untouched; only combinations that were already unreadable are adjusted (measured on the Doubao card: 1.05:1 → 4.8:1)
- Tunable: “Settings → Render → Minimum text contrast” (1 = no correction, range 1–21, default 4.5)

### Fixed: the wheel no longer does anything in full-screen programs
- Symptom: in a full-screen terminal program such as Pi Agent, the mouse wheel does nothing at all — the view never scrolls back to earlier content, as if the wheel were broken
- Cause: such programs ask the terminal to hand mouse events over to them, but Windows' ConPTY drops that request when it arrives before the program has switched to raw input mode. The terminal therefore does not know the program owns the mouse, degrades every wheel notch to a plain up/down arrow key, and the program reads it as cursor movement inside its own input line — so nothing moves
- Fix: while a program is in full-screen mode and no program has actually taken over the mouse, a wheel notch is translated into a page-up / page-down key, which full-screen programs understand and can scroll with (one screen per notch)
- Boundaries unchanged: programs that really do own the mouse (vim, tmux, …) keep handling the wheel themselves, and the wheel in a normal terminal (with scrollback to review) is unaffected

## v1.0.34 - 2026-11-05

This release fixes the corrupted Chinese text that appeared after a terminal had been open for a while.

### Fixed: garbled, clipped and swapped Chinese characters in long-lived terminals
- Symptoms were Chinese characters in mixed CJK/Latin lines gradually turning clipped or being replaced by other characters, individual Latin letters vanishing inside words, and stray fragments flashing on the far left. The buffer text was always correct (copy and paste returned clean content); only what was painted on screen was wrong
- The cause was the GPU renderer's glyph atlas: every pane with the same font and theme shares one atlas, and once it filled up, merging atlas pages computed texture positions wrongly, so later draws sampled a neighbouring character. Each CJK character occupies its own atlas slot, so CJK-heavy sessions hit the limit sooner — which is why it only showed up after long use with a lot of text
- The renderer component was upgraded, fixing three related defects: page merges now require equal page widths, a monotonic version counter makes every pane sharing the atlas rebuild its draw data, and an atlas that would exceed texture capacity is rebuilt wholesale instead of drawn out of bounds
- Also fixed a hidden performance problem: once the old version entered that state, it rebuilt the entire screen's draw data on every single frame, which caused noticeable stalls with several panes open

### Notes
- Only the WebGL renderer (the default) is affected. To avoid upgrading, switch "Settings → Terminal → Renderer" to "Compatible DOM" and the display recovers immediately
- On remote desktops or virtual display adapters the GPU driver may fall back from WebGL, so the symptoms can differ slightly; this fix covers that path as well

## v1.0.33 - 2026-11-02

This is a hotfix for 1.0.32: it fixes the scrollbar being visible but unable to scroll, and narrows the bar.

### Fixed: scrollbar visible but not scrolling
- Removed the native slider that was painting underneath the real one. The newest xterm no longer scrolls the legacy native container, but leftover styling still rendered a full-height, inert thumb — it looked like "the scrollbar is there, but nothing happens"
- Removed the full-height ghost slider that appeared on the alternate screen (vim, tmux, full-screen TUIs) and with short output. It could not scroll and it blocked clicks, selection and focus along the right edge
- The horizontal bar no longer shows up as a full-width band across the bottom

### Improved: narrower scrollbar
- Width reduced from 10px to 8px, taking less space on the right while staying clearly visible and easy to drag

### Notes
- A full-screen TUI's alternate screen has no scrollback of its own, so not being able to look further back while inside one is normal terminal behaviour; the history is still there once you leave the TUI
- "Auto-download updates" stays on by default (since 1.0.32): new versions download in the background, but the app never quits or installs on its own

## v1.0.32 - 2026-11-02

This release fixes the disappearing terminal scrollbar that made scrollback difficult to use, and now downloads update packages in the background by default.

### Fixed: terminal scrollbar and scrollback
- Adapted to xterm's custom scrollbar, fixing the scrollbar disappearing completely when the pointer leaves the terminal and becoming impossible to drag
- The scrollbar now stays visible, and its slider follows the active terminal theme for better visibility on dark backgrounds and background images
- The scrollbar is now 10px wide, taking less space on the right; mouse-wheel scrollback and slider dragging remain available

### Improved: automatic update downloads
- Download updates automatically is now enabled by default, so new versions are downloaded in the background without repeated manual action
- Existing users who explicitly disabled automatic downloads keep their choice, and the option remains available under Settings → System
- Automatic downloads never force the app to quit or install immediately; installation still happens when the user quits the app

## v1.0.31 - 2026-10-21

A small feature update: the mode buttons on the icon rail gain a double-click gesture, making sidebar toggling one step faster.

### Added: double-click a workspace button to toggle the sidebar
- Double-clicking the active "Terminal workspace / SSH workspace" button on the icon rail quickly expands or collapses the sidebar
- A single click still only switches workspaces and leaves the sidebar untouched; double-clicking the other workspace button also just switches, never disturbing the sidebar
- Keyboard activation (Enter / Space) keeps single-click semantics, so the accessibility path is unaffected

## v1.0.30 - 2026-10-18

This release improves CJK text rendering, keyword highlighting, and custom link rules; adds ReDoS protection for user-defined regular expressions; and introduces a more precise renderer performance timeline for diagnosing long freezes.

### Improved: CJK and font rendering
- The terminal now uses the Unicode 11 width table, improving alignment for Chinese text, full-width punctuation, and table lines
- A separate CJK fallback font slot was added to terminal font settings
- The WebGL renderer now rescales overlapping glyphs, reducing glyph overlap
- The font list marks monospace fonts, and the preview includes mixed Chinese/Latin samples so alignment issues are visible before applying a font

### New: highlighting and clickable link rules
- Highlight rules have a new per-line matching switch, so anchors such as `^ERROR$` apply to every line
- Custom clickable link rules are here: regex capture groups can expand into `http/https` link templates and open with Ctrl+Click
- Highlight rules can raise an in-app alert on match, useful for errors or secret leaks in long-running task output
- Overlong output now degrades line by line: only lines over 4KB are skipped instead of disabling highlighting for the whole chunk

### Fixed: highlight and font setting stability
- Fixed permission-bit highlighting for multi-line and colored `ls -l` output
- Fixed highlighted spans erasing the application's own colors; colored TUI output keeps its original styling
- Fixed crashes and silently ignored settings caused by invalid line height, cursor style, scrollback, or renderer mode; damaged legacy settings are repaired at startup
- Fixed font names containing spaces, parentheses, and similar characters silently failing in some cases

### Security: ReDoS protection for custom regexes
- Custom highlight and link rules are dynamically validated in a main-process worker before they can run synchronously in the terminal
- Each rule has a 500ms hard timeout; timed-out rules are quarantined instead of freezing the UI
- Editor previews, imports, existing settings, and hand-edited settings files all pass through the same gate
- Built-in presets are exempt; installations without custom rules do not start a worker and add no hot-path overhead
- Existing custom rules are revalidated automatically after upgrading and may briefly show a pending state

### Diagnostics: renderer freeze timeline
- Renderer freeze logs now distinguish real long tasks from timer, sleep, and scheduler delays
- New logs cover fit/reflow, xterm write consumption, write queues, and WebGL lifecycle events
- Diagnostic logs are rate-limited and contain metadata only, never terminal content
- When reporting a freeze, attaching the day's diagnostic log makes it much easier to identify reflow, output backlog, GPU, or external-program causes

## v1.0.29 - 2026-10-16

This release fixes light themes: on white themes the text inside the terminal (especially the colored output of programs) was almost unreadable, and settings dialogs and other surfaces rendered with dark-theme colors on a light background.

### Fixed: light themes were unreadable and glaring
- Reworked the terminal palettes of all three built-in light themes (GitHub Light / One Half Light / Solarized Light): all 16 ANSI colors plus the foreground now meet WCAG AA (≥ 4.5:1) against the background, so "white on white" and washed-out yellow/cyan are gone
- Light themes now enforce a minimum contrast ratio of 4.5:1 and no longer promote bold text to bright colors, so program output tuned for dark backgrounds stays readable
- GitHub Light's pure white background is softened to #f6f8fa
- Settings dialogs, dropdowns and other components now render with light-theme colors under light themes instead of dark surfaces on a light background

### Improved: UI colors derived from the active theme
- The sidebar, tab bars and the SFTP / monitor / settings panels now derive every color from the theme, so nothing is left too faint to read on light themes
- Scrollbars, shadows and accent button text follow the theme as well

## v1.0.28 - 2026-10-15

This release fixes the "downloads twice" issue during in-app updates: when updating from an older version the progress bar ran through twice, costing nearly double the traffic in the worst case.

### Fixed: update downloads twice
- The root cause: the updater tried a "differential download" (fetching only the changed chunks) on every download and fell back to a full re-download when it failed — and neither of our update sources can serve differential downloads, so every update ran as a differential attempt followed by a full package
- Differential download is now disabled: **every update is exactly one full download**, and the progress bar runs through once
- Note: users still on an older version will see the double download one last time while updating TO this version (the fix has to reach them first); once this version is installed, every future update downloads once

## v1.0.27 - 2026-10-15

This release adds close confirmation for terminal tabs: an accidental close no longer kills a terminal or SSH session you are working in — especially the frequent case of pressing Backspace right after clicking a tab.

### New: confirm before closing tabs
- Two new switches under Settings → Rendering & Behavior (**off by default**; leaving them off keeps the previous behaviour exactly):
  - **Confirm before closing terminal tabs**: ask before closing a local terminal tab
  - **Confirm before closing SSH tabs**: ask before closing an SSH connection tab (SSH disconnects are costly, so you can enable it for SSH only)
- Covers every user-initiated close path: the tab × button, the context menu's Close / Close others / Close right, and the Delete / Backspace keys
- "Close others" / "Close right" ask once for the whole batch, with the number of tabs shown in the dialog
- Pressing Backspace / Delete while a tab has keyboard focus (the main source of accidental closes) no longer closes it directly — it goes through the same confirmation
- Switches take effect immediately after saving, no restart needed; typing Backspace / Delete inside the terminal is completely unaffected
- Programmatic closes (a session exiting on its own, applying a layout template) never prompt

## v1.0.26 - 2026-10-11

This release is about performance and diagnosability: it fixes the multi-second UI freezes when dragging to resize the window or when a terminal floods output, and adds an on-disk diagnostic log (on by default, auto-cleaned after 7 days) so freeze reports finally come with evidence.

### Fixed: intermittent UI freezes
- While dragging to resize, the terminal grid reflow now runs at most once every 150ms instead of every frame, with a final reflow at the settled size — dragging no longer locks up the UI
- Terminal output is now written to xterm in 16ms batches: when several high-refresh TUIs (e.g. an AI coding assistant's concurrent subagents) flood the screen at once, output no longer backlogs into a multi-second freeze
- Together, these keep tab switching, typing and pane dragging responsive under heavy load

### New: diagnostic log
- New Settings → System toggle "Diagnostic log" (**on by default**)
- Key events — startup, UI freezes (with duration and which process stalled), crashes — are written to the log directory, one file per day, **auto-deleted after 7 days**
- While off, nothing is recorded
- Attach the day's log file when reporting a problem to pinpoint the freeze source

## v1.0.25 - 2026-10-10

## v1.0.23

### SFTP file management
- **The list is now a real table**: Name / Size / Modified / Permissions / Owner / Group are aligned in six columns, with a sticky header that stays visible while scrolling long listings.
- **Click-to-sort headers**: all six columns sort, with arrow indicators for ascending/descending; directories always come before files.
- **Adjustable font size**: use the A- / A+ toolbar buttons or Ctrl+mouse wheel to scale between 0.8x and 1.8x. Row height follows the font size, and the setting is remembered locally, so it survives reopening the panel.
- **Real owner / group names**: previously only numeric UID / GID were shown; the client now parses the real names (`eveuser`, `root`, ...) out of the data returned by the SSH server.
- **Context menu on empty space**: right-click anywhere in the blank area of the list to get New Folder, Upload, Refresh and friends without having to select a row first.
- The modified column now reads `2026/10/08 15:23`, and sizes read `30.7 KB`.

### Fixes
- Fixed the file panel's six columns not actually aligning to the grid (the sort icon's style class was being cloned onto the row element, overriding the row's grid layout).

## v1.0.23

### SFTP file management
- **The list is now a real table**: Name / Size / Modified / Permissions / Owner / Group are aligned in six columns, with a sticky header that stays visible while scrolling long listings.
- **Click-to-sort headers**: all six columns sort, with arrow indicators for ascending/descending; directories always come before files.
- **Adjustable font size**: use the A- / A+ toolbar buttons or Ctrl+mouse wheel to scale between 0.8x and 1.8x. Row height follows the font size, and the setting is remembered locally, so it survives reopening the panel.
- **Real owner / group names**: previously only numeric UID / GID were shown; the client now parses the real names (`eveuser`, `root`, ...) out of the data returned by the SSH server.
- **Context menu on empty space**: right-click anywhere in the blank area of the list to get New Folder, Upload, Refresh and friends without having to select a row first.
- The modified column now reads `2026/10/08 15:23`, and sizes read `30.7 KB`.

### Fixes
- Fixed the file panel's six columns not actually aligning to the grid (the sort icon's style class was being cloned onto the row element, overriding the row's grid layout).

## v1.0.24 - 2026-10-09

## v1.0.23

### SFTP file management
- **The list is now a real table**: Name / Size / Modified / Permissions / Owner / Group are aligned in six columns, with a sticky header that stays visible while scrolling long listings.
- **Click-to-sort headers**: all six columns sort, with arrow indicators for ascending/descending; directories always come before files.
- **Adjustable font size**: use the A- / A+ toolbar buttons or Ctrl+mouse wheel to scale between 0.8x and 1.8x. Row height follows the font size, and the setting is remembered locally, so it survives reopening the panel.
- **Real owner / group names**: previously only numeric UID / GID were shown; the client now parses the real names (`eveuser`, `root`, ...) out of the data returned by the SSH server.
- **Context menu on empty space**: right-click anywhere in the blank area of the list to get New Folder, Upload, Refresh and friends without having to select a row first.
- The modified column now reads `2026/10/08 15:23`, and sizes read `30.7 KB`.

### Fixes
- Fixed the file panel's six columns not actually aligning to the grid (the sort icon's style class was being cloned onto the row element, overriding the row's grid layout).

## v1.0.23 - 2026-10-09

### SFTP file management
- **The list is now a real table**: Name / Size / Modified / Permissions / Owner / Group are aligned in six columns, with a sticky header that stays visible while scrolling long listings.
- **Click-to-sort headers**: all six columns sort, with arrow indicators for ascending/descending; directories always come before files.
- **Adjustable font size**: use the A- / A+ toolbar buttons or Ctrl+mouse wheel to scale between 0.8x and 1.8x. Row height follows the font size, and the setting is remembered locally, so it survives reopening the panel.
- **Real owner / group names**: previously only numeric UID / GID were shown; the client now parses the real names (`eveuser`, `root`, ...) out of the data returned by the SSH server.
- **Context menu on empty space**: right-click anywhere in the blank area of the list to get New Folder, Upload, Refresh and friends without having to select a row first.
- The modified column now reads `2026/10/08 15:23`, and sizes read `30.7 KB`.

### Fixes
- Fixed the file panel's six columns not actually aligning to the grid (the sort icon's style class was being cloned onto the row element, overriding the row's grid layout).

## v1.0.22 - 2026-10-08

### IME
- **Fixed: Chinese IME candidate window not following the caret** (regression in v1.0.21): the v1.0.21 build environment had a terminal component dependency that did not match the locked version, so the installer shipped an older build without the upstream IME fix; this release restores the terminal component version used by v1.0.20, and the candidate window follows the caret again.

### Installer
- The MSI installer is discontinued (electron-updater never supported MSI auto-updates); the NSIS exe is now the only installer format.

### Internal
- The packaging pipeline now verifies dependency consistency before building: installed dependencies are compared against the lockfile and the build aborts on any mismatch, preventing this class of issue from recurring.

## v1.0.21 - 2026-10-07

### Background image experience
- **No more wash-out on light themes**: with a background image set, lowering the opacity now dims the image on every theme (on light themes it used to fade the image to white, making text unreadable).
- **Automatic text brightening**: in image mode the terminal enforces WCAG AA-level contrast, so dark foreground text from light themes stays readable over wallpapers.
- **New "Background dim" slider** (Settings → Theme): overlays an independent dim layer on the image, darkening it while preserving saturation. 30–50% works well for bright images.
- Default background image opacity changed from 60% to 30%.

### Performance
- Settings writes no longer make every terminal pane rewrite its options and refit (field-level subscriptions — only affected panes react).
- SFTP file list virtualization: directories with tens of thousands of entries (e.g. node_modules) no longer freeze the window.
- A crashing pane no longer takes down the whole workspace: per-panel error boundary with a retry button.
- Smoother SSH bottom-panel dragging; noticeably cheaper rendering for the transfer panel and monitor charts.

### Installer size
- Installer slimmed by about **90MB** (bundled dependencies 98MB → 8.1MB): UI-only packages are no longer shipped twice.

### Security hardening
- Local paths for SFTP upload/download and ZMODEM transfers are only accepted when picked through a native dialog, blocking crafted read/write paths.
- SSH private key files are validated (must be a regular file ≤ 1MB).
- Window security options pinned explicitly (contextIsolation / nodeIntegration / webSecurity) instead of relying on defaults.

### Stability fixes
- ZMODEM: write errors now terminate the transfer correctly, progress events are throttled, terminal events are emitted on session detach.
- Corrupted connections/commands config files are backed up before rebuilding instead of silently losing settings.
- Failed layout-template applies restore the previous layout; portals mounted while locked are properly inerted.
- The release channel refuses downgrades and verifies assets by sha512.
- SFTP operations have per-op timeouts with one automatic retry on half-dead channels.
- Multiple hardening fixes in the startup chain and host-key verification.

### Misc
- Auto-numbered terminal tab titles ("Terminal 3") now follow the UI language.
- The lock shortcut Ctrl+L uses physical key codes, so Dvorak and other non-QWERTY layouts trigger it correctly.
- Removed the dead "update channel" dropdown from Settings.

## v1.0.20 - 2026-10-01

### Input Method Fixes
- **Fixed the Chinese IME candidate window not following the cursor**: typing Chinese in the terminal (especially in fast-repainting TUI apps such as Kimi Code or Claude Code) previously made the candidate window drift far away from the caret; it now appears right next to it. The bundled terminal component was upgraded to a version containing the upstream IME fixes.

### Lock Screen Hardening
- **The application menu is removed while locked**: the Alt-revealed menu exposes Reload / DevTools / Zoom items that mouse clicks could use to bypass keyboard interception, so the whole menu is detached during lock and rebuilt on unlock.
- The Ctrl+L instant-lock key classification was extracted into a dedicated module with 29 table-driven test cases to prevent regressions.
- The global show/hide shortcut recorder now reserves Ctrl+L, so a global registration can no longer silently disable the panic lock at the OS level.
- Fixed: after system suspend or window focus loss, the lock screen cooldown countdown could outlive its real deadline, keeping the password input disabled for longer than necessary.

## v1.0.19 - 2026-09-28

### Update mechanism change
- **GitHub is now the primary update source**: update checks go to GitHub releases first (following the system proxy), gated by a 20-second connectivity probe — without a proxy, or when GitHub is unreachable, the app does not hang but falls back to the domestic update channel (forced direct connection).
- **GitHub releases carry the installer assets again** (exe + blockmap + latest.yml), in step with the domestic channel.

### Terminal highlighting: performance and compatibility
- **Faster engine**: colour sequences are precomputed at compile time (no per-span hex parsing); span claiming moved from a linear scan to sorted insertion (binary search); escape-free text floods (e.g. cat of a large file) skip redundant rescans. Measured on 200KB payloads: ~19–56% faster on match-dense output, ~54% faster on plain streamed text, with output byte-identical to the previous version.
- **Broader escape-sequence coverage**: DCS/APC/PM/SOS (tmux passthrough, sixel, kitty graphics protocol) and DEC single-character sequences (save/restore cursor, etc.) are now recognised, so normal text on the same line no longer loses its highlighting in those scenarios.

### Highlight settings page fixes
- The "group by category" view now actually clusters by category (it was previously flattened back to priority order).
- New "basic rule" switch in the rule editor: your own rules can join the set that stays active in "basic only" mode.
- The profile editor lists the rules a partial selection leaves out.
- "Replace current rules" imports now ask for confirmation, and the dialog defaults back to "append" each time it opens.
- Assorted small fixes: rapid toggles could lose a change, value-band rows were not kept sorted by threshold, the colour field lingered after clearing a background, and more.

## v1.0.18 - 2026-09-24

- **Fixed a serious v1.0.17 regression: the password could not be typed on the lock screen**. v1.0.17 swallowed all keyboard input at the renderer level while locked (meant to block zoom/reload shortcuts), but the default action of a key press is exactly "insert the character into the focused field" — so the lock screen's password box received nothing and the app could not be unlocked.
- Shortcut blocking now happens entirely in the main process (`before-input-event`) and only for reload / DevTools / zoom chords; normal typing is unaffected.
- **New lock shortcut Ctrl+L**: press it anywhere inside the app — terminals included — to lock immediately. When no lock password is set the chord is left alone (a shell's Ctrl+L clear-screen keeps working).
- **If v1.0.17 locked you out**: quit the app completely → delete `%APPDATA%\OpenTerminal\lock.json` → start it again (with the lock data gone the screen will not lock), then upgrade and set a new lock password.

## v1.0.17 - 2026-09-24

- **New Settings → Lock tab**: set, change or remove a lock password (stored on this machine only, scrypt one-way hash — no plaintext, no account system)
- **Three ways to lock**: lock now, auto-lock after the system is idle for a chosen time (1/5/15/30/60 minutes, off by default), and lock at startup
- The mask is fully opaque; terminal sessions keep running behind it and stay connected — unlocking restores everything
- Wrong attempts enter a growing cooldown (1s→30s) to stop guessing at the keyboard
- **The lock survives quitting and relaunching**: tray exit, task-manager kill or a crash do not get around it
- While locked, reload (Ctrl+R / F5), DevTools and zoom shortcuts are disabled, so the sessions behind the mask cannot be killed by accident
- A forgotten password cannot be recovered; the only way back in is deleting this machine's `%APPDATA%\OpenTerminal\lock.json` and setting a new one

- Packaged builds no longer honour `ELECTRON_RENDERER_URL` / `OT_UPDATE_URL`, closing an injection path that could point the app or its update feed at a hostile address
- The renderer preload runs sandboxed again
- An unreadable or corrupt known-hosts store now refuses connections and asks for the file to be repaired or deleted, instead of silently overwriting every pinned host fingerprint
- Connect-time password/passphrase prompts now match the bookmark's auth method (a key/agent bookmark no longer pops a password dialog or offers a leftover stored password)
- Fixed missing or duplicate session-exit broadcasts when an SSH connection dies — the terminal no longer hangs on "connecting"
- Closing one split-pane monitor no longer stops the sibling pane's polling
- Session-log index entries are path-validated, so a tampered index cannot write outside the log directory
- Settings are saved atomically, with a retry for Windows file-lock errors

- Added CI (GitHub Actions): typecheck + 10 offline tests + build
- The freeze-detection log no longer reports timer throttling as a ~1-minute "stall" while the window is hidden in the tray

## v1.0.16 - 2026-09-23

- **Built-in rules 11 → 22**: new dangerous/destructive commands (`rm -rf`, `mkfs`, `dd if=`, `chmod 777`, `drop database`, piping into `sh`, …), suspected secret/token reminders, delete/move/overwrite operations, create operations, log levels, exit codes, HTTP status codes, durations (ms), percentage progress, network & IP addresses, timestamps, `root@` prompts, shell keywords, quoted strings, environment variables and more
- **Status words in three colours, case-insensitive**: success (`Success` / `Succeeded` / `good` / `done` / `OK` / `✓`), warning (`Warning` / `Caution` / `Deprecated` / `⚠`), error & fatal (`Error` / `NG` / `err` / `bug` / `fail` / `FATAL` / `CRITICAL` / `PANIC` / `✗`)
- `not ok` / `not found` correctly show as errors instead of success green
- **Value-banded colours**: percentages below 20% red, 20–50% yellow, 50–80% light green, 80%+ green; exit codes, HTTP status codes and durations are banded the same way
- **Three highlight modes**: all / basic (only the key error, success, warning, dangerous-command and secret rules — about a quarter of the cost) / off (zero cost)
- Rules support "ignore case" and "value bands" switches, with a live preview against your own test text in the editor
- Import / export rules as JSON to share one palette across a team
- **Per-host rule sets**: save a subset of rules as a named set and bind it to a host in the SSH connection editor (off by default; unbound hosts run every rule)
- **Hit/duration stats**: per-rule hit count and scan time for the session (off by default, zero cost when off)
- **Theme-following colours**: rule colours map onto the active terminal theme's palette (off by default)

- The highlight settings page gained a category column (safety / status / file / network / text / metric) with grouping
- Fixed the highlight settings toolbar squeezing labels into vertical text and mis-aligning buttons in narrow windows

- New regression tests for the highlight presets (word boundaries, case flag, negative words, value bands, import/export, chunked streaming); the full `npm test` suite passes

## v1.0.15 - 2026-09-20

- **Custom terminal background image**: Settings → Theme → Background image lets you use any local image as the terminal background, with 10%–100% image opacity control; removing the image restores the solid background
- **Duplicate-name warning in the theme editor**: creating or renaming a theme that collides with a builtin or another custom theme now shows a hint (saving is still allowed)
- Theme editor seed colors are normalized; invalid color values can no longer enter custom themes
- Corrupted custom theme colors are auto-repaired to defaults with a warning logged

- The selected item in the settings dialog's left navigation is now white, matching the contrast of unselected items (fixes unreadable blue text on dark backgrounds)
- New background-image and opacity controls ship with localized strings in all four languages (zh-CN / zh-TW / en / ja)

- Added freeze-duration probes for the renderer and main process to help diagnose future "not responding" reports

## v1.0.14 - 2026-09-20

- Fixed silent corruption of uploaded files **larger than ~250KB** (size looked correct but the content had scrambled bytes)
- Fixed a remote file-handle leak on every download and a leftover SFTP channel after every transfer; a malformed server response no longer crashes the whole app
- Uploading over an existing file now asks for confirmation; partially failed multi-file deletes are now reported
- Permission editor fixes: files with unknown mode no longer get a stray `chmod 000`; an empty GID is no longer replaced by the new UID; setuid / setgid / sticky bits are shown and preserved
- chmod / chown now time out instead of spinning forever

- Fixed Chinese output over SSH turning into mojibake (multi-byte chars split across network chunks)
- Fixed command history being lost or corrupted after accepting a Tab completion
- Fixed editing keys (Ctrl+U / Ctrl+W, …) being written into command history (the "two commands merged" entries)
- `cd ~/dir` and `cd $HOME/...` are now remembered; new terminals restore them
- URL click ranges inside lines containing CJK characters no longer shift; degenerate sizes are no longer sent when the window is tiny
- SSH sessions report the real exit code; ZMODEM timeouts no longer dump garbage into the terminal or the log

- A failed session restore no longer disables snapshot saving for the whole run
- Monitor CPU / network history charts now redraw live; polling stops while the SSH workspace is hidden
- Broadcast: closing one pane of a split no longer drops the other from broadcast targets; unchecking one target no longer clears the rest
- Connection failures show the real reason; double-clicks no longer open duplicate sessions
- Fixed "Close others / Close right" skipping tabs
- Language switches apply from the first frame; active-tab text adapts after a theme switch (no more unreadable labels on light themes)
- The private-key path field no longer claims to be a server-side path

- File drops can no longer navigate the window; external links are limited to http(s) / ftp; IPC is sender-checked
- Stored passwords are only used for password-auth bookmarks (key-auth bookmarks no longer fall back to sending a password)
- Connections / known hosts are written atomically — a crash can no longer wipe them
- A crashed renderer has all of its sessions and logs reclaimed automatically
- A corrupted custom theme no longer prevents the app from starting
- Update-channel publishing is atomic — a failed publish can no longer break auto-update

## v1.0.13 - 2026-09-20

- Simplified Chinese, Traditional Chinese, English and Japanese, switchable in Settings → System → Language; applies instantly and persists
- The whole app is translated: settings pages, workspace, terminal context menu and search, SSH connections, file panel, system monitor, command panel, tray menu and the close prompt
- antd's built-in component texts (empty states, pagination, …) follow the interface language

- The changelog now ships **inside the app**, so it works offline instead of relying on a network endpoint
- The changelog is multi-language: shown in the active interface language, falling back to Simplified Chinese for versions without a translation

- Fixed "Close button → Ask every time" doing nothing (it was silently rewritten to "Minimize to tray")
- Highlight rules are no longer silently dropped over shape problems: string priorities, 0/1 booleans and a missing foreground colour are repaired, and unknown fields are preserved
- Settings parse warnings are written to `settings-warnings.log` so a broken config is traceable

- The terminal toolbar is configurable (Settings → Rendering & behaviour): open working directory (on by default), session-log recording, open logs folder
- "Open working directory" opens the terminal's current folder in the file manager, tracked live through `cd`
- The global show/hide shortcut is now **press-to-record**: focus the field and hit the combo; Esc cancels, Backspace clears; a modifier or function key is required so plain typing is never hijacked
- "Input suggestions" and "Record command history" now default to off (existing installs are reset once; later manual changes are never overwritten)
- Fixed the settings dialog content column not scrolling (an antd v6 container class rename); the theme page no longer shows a second nested scrollbar
- UI polish: render-mode and language pickers are joined segments, with corrected text contrast on the selected segment

`scripts/sync-changelog.cjs` merges `RELEASE_NOTES.en.md` into this file at
release time. The content ships inside the app; the About tab shows the
changelog for the active interface language and falls back to Simplified
Chinese for versions that have no translation yet.

## v1.0.12 - 2026-09-20

### Light-theme contrast fixes
- Tab bar and sidebar colours now derive from the theme background's luminance: on light themes the tab bar stays in the terminal's own colour family (no more muddy grey strip), while dark themes are unchanged
- Fixed tabs rendering as dark blocks with white text on light themes: tab surfaces and labels now come from theme variables — inactive tabs are light with dark text, and active-tab text is darkened automatically
- The settings dialog now follows light themes throughout: labels, descriptions, tables and palette text on the font, highlight and theme pages track the theme foreground and stay readable

### Stability
- Session-log writes now use a per-file buffer with a single drain loop: burst output is merged and stays ordered, with no unbounded queue growth
- Settings writes are serialized: changing the close action from the tray no longer clobbers a concurrent save from the settings UI
