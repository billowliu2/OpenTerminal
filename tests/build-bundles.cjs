/* Rebuild every esbuild bundle the tests load, so a test run can never exercise
   a stale bundle. `npm test` calls this first; run it standalone when you only
   want fresh bundles.

   The aliases live here (and nowhere else) so every bundle resolves `electron`
   and `@shared` the same way. A bundle built without
   `--alias:@shared=./src/shared` does not even compile: pty.ts reaches
   @shared/theme through settingsStore.ts -> windowChrome.ts.

   Usage: node tests/build-bundles.cjs */
const path = require('node:path')
const esbuild = require('esbuild')

const ROOT = path.join(__dirname, '..')

/** Loader tweaks every bundle shares: `?asset` imports land on text loaders. */
const LOADERS = { '.png': 'text' }

const BUNDLES = [
  // Real session layer: pty.ts also re-exports the ssh + sysinfo engines.
  { entry: 'src/main/pty.ts', out: 'tests/.session-e2e.cjs', external: ['@lydell/node-pty', 'ssh2'] },
  // The real SSH service on its own (no electron surface at all), so the
  // loopback harness can exercise the shipped connect/verify/shell code
  // instead of a hand-copied ConnectConfig.
  { entry: 'src/main/ssh.ts', out: 'tests/.ssh.cjs', external: ['ssh2'] },
  // ESM (`.mjs`): tests/sftp-*.mjs load it with `await import()`.
  { entry: 'src/main/sftp.ts', out: 'tests/.sftp-svc.mjs', format: 'esm', external: ['ssh2'] },
  { entry: 'src/main/commands.ts', out: 'tests/.commands-store.cjs' },
  // SSH bookmarks store: CRUD, the public/secret split, corrupt-file backup.
  // Its electron surface is `safeStorage` (already in the stub, unavailable ->
  // the store's `plain:` dev fallback).
  { entry: 'src/main/connectionsStore.ts', out: 'tests/.connections-store.cjs' },
  // Known-hosts store: TOFU / changed / unreadable fail-closed behavior.
  { entry: 'src/main/knownHosts.ts', out: 'tests/.known-hosts.cjs' },
  { entry: 'src/main/settingsStore.ts', out: 'tests/.settings-store.cjs' },
  // Local-path admission (grants): pure fs/path, no electron surface at all.
  { entry: 'src/main/localPathGrants.ts', out: 'tests/.local-path-grants.cjs' },
  // Lock-password store: scrypt verifier, round trip, damaged-file handling.
  { entry: 'src/main/lockStore.ts', out: 'tests/.lock-store.cjs' },
  // Lock controller: cooldown ladder, serialized attempts, persisted flags.
  // Pulls in settingsStore + broadcast, which is why the electron stub needs
  // powerMonitor as well.
  { entry: 'src/main/lockController.ts', out: 'tests/.lock-controller.cjs' },
  // Lock keyboard classifier: pure, so the bundle needs no electron surface.
  { entry: 'src/main/lockShortcuts.ts', out: 'tests/.lock-shortcuts.cjs' },
  // Reserved-accelerator table shared by the settings recorder and main's
  // registration guard: pure, table-tested.
  { entry: 'src/shared/reservedAccelerators.ts', out: 'tests/.reserved-accelerators.cjs' },
  // Auto terminal-tab titles: the pattern table is shared by the renderer's
  // numbering and its language-switch retitle pass. Pure + dictionary-only.
  { entry: 'tests/terminal-title.mjs', out: 'tests/.terminal-title.cjs' },
  // Update service: feed probe/fallback. `electron-updater` is aliased to a
  // stub (the real package boots Electron), and the shell half (tray.ts) pulls
  // a `?asset` import, hence LOADERS.
  // Native PTY/SSH modules stay external: updater.ts reads the live-session
  // count from pty.ts, and esbuild must not try to load their `.node` addons.
  {
    entry: 'src/main/updater.ts',
    out: 'tests/.updater.cjs',
    external: ['@lydell/node-pty', 'ssh2', 'cpu-features'],
    alias: { 'electron-updater': './tests/electron-updater-stub.cjs' }
  },
  // IPC sender-frame guard: driven through the real registerIpc registration
  // path (the stub records handlers instead of dropping them).
  {
    entry: 'src/main/ipc.ts',
    out: 'tests/.ipc.cjs',
    external: ['ssh2', '@lydell/node-pty', 'font-list', 'cpu-features']
  },
  // Session-log plain-text transformer: ANSI state machine + alt-screen folding.
  { entry: 'src/main/logSanitizer.ts', out: 'tests/.log-sanitizer.cjs' },
  // Channel-name constants, so a test can name channels instead of inlining
  // string literals that would silently drift from src/shared/ipc.ts.
  { entry: 'src/shared/ipc.ts', out: 'tests/.ipc-channels.cjs' },
  { entry: 'src/shared/i18n/index.ts', out: 'tests/.i18n.cjs' },
  // zmodem.js stays bundled (NOT external) — the test drives a second in-process
  // Sentry from the same library.
  { entry: 'src/main/zmodem.ts', out: 'tests/.zmodem-e2e.cjs', external: ['ssh2'] },
  // The smoke test imports the renderer engine (.ts), so it needs bundling too.
  { entry: 'tests/hl-split-smoke.mjs', out: 'tests/.hl-split-smoke.cjs' },
  // Preset-rule assertions (word boundaries, case flag) over the same engine.
  { entry: 'tests/hl-rules.mjs', out: 'tests/.hl-rules.cjs' },
  // Diagnostic app log: daily naming, retention sweep, async append queue.
  { entry: 'src/main/appLog.ts', out: 'tests/.app-log.cjs' },
  // Rule-validation service: worker pool, hard budget, dedupe, write-back.
  // `node:worker_threads` is a Node builtin, so the pool itself bundles.
  { entry: 'src/main/redosValidator.ts', out: 'tests/.redos-validator.cjs' },
  // The REAL probe worker as a standalone script the test can spawn in a thread
  // — the pool's terminate path only means something against the shipped
  // implementation, not against a stub.
  { entry: 'src/main/redosProbeWorker.ts', out: 'tests/.redos-probe-worker.cjs' },
  // Usage workspace: encrypted account store (safeStorage surface is in the stub).
  { entry: 'src/main/usage/accountsStore.ts', out: 'tests/.usage-accounts.cjs' },
  // Refresh service: transport, cache, scheduler; the test injects fetchImpl.
  { entry: 'src/main/usage/refresh.ts', out: 'tests/.usage-refresh.cjs' },
  // Alert engine: persisted set, restore timers (real ones in the test).
  { entry: 'src/main/usage/alertEngine.ts', out: 'tests/.usage-alert-engine.cjs' },
  // Snapshot history store: stable account ids, real temp file, write failures.
  { entry: 'src/main/usage/snapshots.ts', out: 'tests/.usage-snapshots.cjs' },
  // Provider registry + all 19 adapters, fed fixture JSON by the test.
  { entry: 'src/main/usage/providers/registry.ts', out: 'tests/.usage-providers.cjs' },
  // Nine-channel push adapters: payload shapes, signing, success/failure checks.
  { entry: 'src/main/usage/webhookChannels.ts', out: 'tests/.usage-webhook-channels.cjs' },
  // Push store: safeStorage ciphertext / plain: fallback / cooldown / backoff / logs.
  { entry: 'src/main/usage/pushStore.ts', out: 'tests/.usage-push-store.cjs' },
  // Sender: 15s timeout, redirect refusal, one transport retry, iLink recovery.
  { entry: 'src/main/usage/webhookSend.ts', out: 'tests/.usage-webhook-send.cjs' },
  // Push engine: cooldowns, backoff, serial batches, hourly unref-ed resend.
  { entry: 'src/main/usage/push.ts', out: 'tests/.usage-push.cjs' },
  // Agent configuration (P5): three parser/writer pairs, CAS writes, backups and
  // the model list/probe transports. `electron` stays external because the tests
  // inject `fetchImpl`; `smol-toml` and `yaml` are bundled so the offline test
  // exercises the same code the main process runs.
  {
    entry: 'src/main/usage/agentConfigService.ts',
    out: 'tests/.usage-agent-config.cjs',
    external: ['electron']
  },
  // Subscription cards (P7a): the real probes, the two stores and the service.
  // `electron` stays external because the tests drive the injected seams
  // (fetchImpl / homeDir / env / execFileImpl / probes) and touch no real home
  // directory; `smol-toml` bundles so the Devin reader runs for real.
  {
    entry: 'tests/usage-subscriptions-entry.mjs',
    out: 'tests/.usage-subscriptions.cjs',
    external: ['electron']
  },
  // Local agent usage (P6): the real scan service with an injected fake runner.
  // `electron` stays external because the test drives the injected seams
  // (runner / cachePath / localCollectors) and touches no real home directory.
  {
    entry: 'src/main/usage/localUsage.ts',
    out: 'tests/.usage-local-usage.cjs',
    external: ['electron']
  },
  // Native agent chat (ACP): the transport peer is transport-agnostic and the
  // service is driven with in-memory PassThrough streams and an injected
  // broadcastImpl; `electron` stays external (imported only by index.ts).
  { entry: 'src/main/agentChat/acpPeer.ts', out: 'tests/.agent-chat-acp.cjs' },
  { entry: 'src/main/agentChat/service.ts', out: 'tests/.agent-chat-service.cjs', external: ['electron'] }
]

for (const { entry, out, format = 'cjs', external = [], alias = {} } of BUNDLES) {
  esbuild.buildSync({
    absWorkingDir: ROOT,
    entryPoints: [path.join(ROOT, entry)],
    outfile: path.join(ROOT, out),
    bundle: true,
    platform: 'node',
    format,
    external,
    loader: LOADERS,
    alias: { electron: './tests/electron-stub.cjs', '@shared': './src/shared', ...alias },
    logLevel: 'warning'
  })
  console.log(`built ${out}`)
}
