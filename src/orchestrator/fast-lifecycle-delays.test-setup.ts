/**
 * Import FIRST, before lifecycle.ts, in tests that drive real launch paths.
 *
 * lifecycle.ts reads these settle delays from the environment once, at module
 * load, and sleeps on them for real. Against a stubbed proxy there is nothing
 * to settle, so the defaults (2-10 s per launch) only add wall-clock time.
 * Each test file runs in its own process, so this cannot leak into others.
 * Timeouts (SPAWN_TIMEOUT_MS etc.) are left alone: shortening them would let
 * a watchdog fire mid-test and change the outcome being asserted.
 */
for (const key of [
  'RENAME_DELAY_MS',
  'EXIT_WAIT_MS',
  'POST_SPAWN_ACTIVE_DELAY_MS',
  'POST_RENAME_TASK_DELAY_MS',
  'TASK_SUBMIT_CHECK_DELAY_MS',
  'INTERRUPT_KEY_DELAY_MS',
  'PASTE_INGEST_DELAY_MAX_MS',
  'INPUT_BOX_READY_TIMEOUT_MS',
  'INPUT_BOX_POLL_MS',
]) {
  process.env[key] ??= '0';
}
