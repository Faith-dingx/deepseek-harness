/**
 * WAL convergence for the session-search index.
 *
 * The index is a long-lived SQLite connection: the host keeps it open between
 * searches, and a supervisor stop (SIGTERM) ends the process without the
 * operator ever closing the handle. An unclosed WAL connection leaves the
 * write-ahead log on disk at full size, so every later open replays it and the
 * stop window leaves a large window of committed-but-uncheckpointed data.
 *
 * This module owns two things:
 * - the best-effort `PRAGMA wal_checkpoint(TRUNCATE)` that folds the WAL back
 *   into the database file and truncates the log to zero bytes, and
 * - a registry of open index handles with a process-exit hook, so a stop that
 *   bypasses plugin disposal still converges the log.
 *
 * Every function here is failure-tolerant by contract: teardown must never
 * fail, hang, or prevent the process from exiting.
 *
 * @module @deepseek-ai/dsh-session-query-sqlite/wal-checkpoint
 */

import type { DatabaseSync } from 'node:sqlite'

/** Open index handles that must converge when the process stops. */
const openHandles = new Set<DatabaseSync>()

/** Installed process-exit hook, absent while no index handle is open. */
let exitHook: (() => void) | undefined

/**
 * Fold the write-ahead log of one handle back into the database file.
 *
 * `TRUNCATE` also truncates the log file to zero bytes, which is the state a
 * clean stop should leave behind. The busy timeout is pinned to zero first so
 * a checkpoint that cannot take the write lock returns immediately instead of
 * stalling the stop path.
 * @param db - open index handle.
 */
export function checkpointIndexDatabase(db: DatabaseSync): void {
  try {
    db.exec('PRAGMA busy_timeout = 0')
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } catch {
    // A busy, closed, or unavailable checkpoint must never fail a teardown.
  }
}

/**
 * Checkpoint and close every tracked index handle.
 *
 * Failures are swallowed per handle so one broken database cannot keep the
 * others open or keep the process from exiting.
 */
export function flushIndexDatabases(): void {
  for (const db of [...openHandles]) {
    checkpointIndexDatabase(db)
    try {
      db.close()
    } catch {
      // A handle that refuses to close is abandoned; the exit path continues.
    }
    openHandles.delete(db)
  }
  if (openHandles.size === 0) removeExitHook()
}

/**
 * Register an open index handle and make sure the process-exit hook is armed.
 * @param db - open index handle owned by the search service.
 */
export function trackIndexDatabase(db: DatabaseSync): void {
  openHandles.add(db)
  installExitHook()
}

/**
 * Drop a closed index handle from the registry.
 * @param db - index handle that is no longer open.
 */
export function untrackIndexDatabase(db: DatabaseSync): void {
  openHandles.delete(db)
  if (openHandles.size === 0) removeExitHook()
}

/** Arm the process-exit hook that converges the log on an abrupt stop. */
function installExitHook(): void {
  if (exitHook !== undefined) return
  exitHook = () => {
    exitHook = undefined
    flushIndexDatabases()
  }
  process.on('exit', exitHook)
}

/** Remove the process-exit hook once no index handle needs it. */
function removeExitHook(): void {
  if (exitHook === undefined) return
  process.removeListener('exit', exitHook)
  exitHook = undefined
}
