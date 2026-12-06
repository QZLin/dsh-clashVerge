import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { HOST_LIMIT, type createRecorder } from './proxy.js'

export interface StatisticsEvent { count: number; lastAt: number; lastHost: string }
export interface StatisticsStoreOptions {
  file: string
  recorder: ReturnType<typeof createRecorder>
  fallback: StatisticsEvent
  blocked: StatisticsEvent
  warn: (message: string) => void
  intervalMs?: number
}

/** Durable statistics, separate from configuration. Writes replace the previous file atomically. */
export function createStatisticsStore({ file, recorder, fallback, blocked, warn, intervalMs = 5_000 }: StatisticsStoreOptions) {
  let savedRevision = recorder.revision
  let timer
  const validEvent = event => event !== null && typeof event === 'object'
    && Number.isInteger(event.count) && event.count >= 0
    && Number.isInteger(event.lastAt) && event.lastAt >= 0
    && typeof event.lastHost === 'string'

  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (data?.version !== 1 || !validEvent(data.fallback) || !validEvent(data.blocked)) {
      throw new Error('invalid statistics file or unsupported version')
    }
    recorder.restore(data.stats)
    for (const [target, source] of [[fallback, data.fallback], [blocked, data.blocked]]) {
      target.count = source.count
      target.lastAt = source.lastAt
      target.lastHost = source.lastHost
    }
    savedRevision = recorder.revision
  } catch (error) {
    if (error.code !== 'ENOENT') warn(`ignoring unreadable statistics file: ${error.message}`)
  }

  const flush = (force = false) => {
    if (!force && savedRevision === recorder.revision) return
    const temporary = `${file}.${process.pid}.tmp`
    try {
      // The UI's Top 20 would silently discard other hosts. Persist the entire bounded table.
      const { now, rate, connections, ...stats } = recorder.snapshot({ top: HOST_LIMIT })
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(temporary, `${JSON.stringify({
        version: 1,
        stats: { ...stats, connections: { total: connections.total } },
        fallback: { ...fallback },
        blocked: { ...blocked },
      })}\n`, { mode: 0o600 })
      renameSync(temporary, file)
      savedRevision = recorder.revision
    } catch (error) {
      warn(`cannot persist statistics: ${error.message}`)
      try { unlinkSync(temporary) } catch { /* No temporary file, or cleanup also failed. */ }
    }
  }
  const onExit = () => flush()

  return {
    flush,
    start() {
      if (timer !== undefined) return
      timer = setInterval(() => flush(), intervalMs)
      timer.unref?.()
      process.on('exit', onExit)
    },
    close() {
      clearInterval(timer)
      timer = undefined
      process.removeListener('exit', onExit)
      flush()
    },
  }
}
