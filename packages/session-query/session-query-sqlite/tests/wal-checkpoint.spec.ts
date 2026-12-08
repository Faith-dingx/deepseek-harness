import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import {
  checkpointIndexDatabase,
  flushIndexDatabases,
  trackIndexDatabase,
  untrackIndexDatabase,
} from '../src/wal-checkpoint.ts'

const temporaryDirectories: string[] = []

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

async function temporaryPath(name = 'wal.db'): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-session-wal-'))
  temporaryDirectories.push(directory)
  return join(directory, name)
}

/**
 * Size of the write-ahead log of a database, or `null` when the log is gone.
 * @param path - database path.
 * @returns the log size in bytes, or null when no log file exists.
 */
async function walSize(path: string): Promise<number | null> {
  try {
    return (await stat(`${path}-wal`)).size
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/**
 * Open a WAL database and fill its write-ahead log with committed rows.
 * @param path - database path.
 * @returns the open handle.
 */
function openBusyDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = wal')
  db.exec('CREATE TABLE IF NOT EXISTS probe (id INTEGER PRIMARY KEY, payload TEXT)')
  const insert = db.prepare('INSERT INTO probe (payload) VALUES (?)')
  db.exec('BEGIN')
  for (let index = 0; index < 2_000; index += 1) insert.run('x'.repeat(400))
  db.exec('COMMIT')
  return db
}

/**
 * Assert that the write-ahead log holds no committed data any more.
 *
 * A converged log is either gone (the last connection closed it) or empty.
 * @param path - database path.
 */
async function expectConvergedLog(path: string): Promise<void> {
  const size = await walSize(path)
  expect(size === null || size === 0).toBe(true)
}

describe('session-search WAL convergence', () => {
  it('truncates the write-ahead log of an open index handle', async () => {
    const path = await temporaryPath()
    const db = openBusyDatabase(path)
    expect(await walSize(path)).toBeGreaterThan(0)

    checkpointIndexDatabase(db)

    expect(await walSize(path)).toBe(0)
    db.close()
  })

  it('closes every tracked handle and converges the log on a stop without disposal', async () => {
    const path = await temporaryPath()
    const db = openBusyDatabase(path)
    trackIndexDatabase(db)

    flushIndexDatabases()

    await expectConvergedLog(path)
    expect(() => { db.exec('SELECT 1') }).toThrow()
  })

  it('keeps tearing down when one handle refuses to checkpoint', async () => {
    const failingPath = await temporaryPath('failing.db')
    const healthyPath = await temporaryPath('healthy.db')
    const failing = openBusyDatabase(failingPath)
    const healthy = openBusyDatabase(healthyPath)
    const exec = vi.spyOn(failing, 'exec').mockImplementation(() => { throw new Error('checkpoint failed') })
    trackIndexDatabase(failing)
    trackIndexDatabase(healthy)

    expect(() => { flushIndexDatabases() }).not.toThrow()

    expect(exec).toHaveBeenCalled()
    await expectConvergedLog(healthyPath)
    expect(() => { healthy.exec('SELECT 1') }).toThrow()
  })

  it('drops a closed handle from the registry', async () => {
    const path = await temporaryPath()
    const db = openBusyDatabase(path)
    trackIndexDatabase(db)
    untrackIndexDatabase(db)

    flushIndexDatabases()

    // The handle is no longer tracked, so the flush leaves it alone.
    expect(() => { db.exec('SELECT 1') }).not.toThrow()
    db.close()
  })

  it('converges the log when the plugin is disposed', async () => {
    const path = await temporaryPath('plugin.db')
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    const search = await ctx.plugin(SqliteSessionQueryEngine, { path, openAt: 'first-search' })
    const service = ctx.sessionQuery as SqliteSessionQueryEngine
    await service.searchSessions({ query: 'needle' })

    // A second connection commits rows so the log holds committed data.
    const writer = openBusyDatabase(path)
    expect(await walSize(path)).toBeGreaterThan(0)

    await search.dispose()

    await expectConvergedLog(path)
    writer.close()
  })

  it('converges the log when the process stops without disposing the plugin', async () => {
    const path = await temporaryPath('exit.db')
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SqliteSessionQueryEngine, { path, openAt: 'first-search' })
    const service = ctx.sessionQuery as SqliteSessionQueryEngine
    await service.searchSessions({ query: 'needle' })

    const writer = openBusyDatabase(path)
    expect(await walSize(path)).toBeGreaterThan(0)

    // The process-exit hook runs the same flush a stop without disposal runs.
    flushIndexDatabases()

    await expectConvergedLog(path)
    writer.close()
  })
})
