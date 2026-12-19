import { EventEmitter } from 'node:events'
import type { UserEvent } from '../../shared/types'

/**
 * Server → open app pushes, per user (the /api/events stream): an automation woke the AI in a chat,
 * tasks or watchers changed. Best effort — the app reloads what it shows on each one.
 */
const bus = new EventEmitter()
bus.setMaxListeners(0)

export function publish(userId: string, e: UserEvent): void {
  bus.emit(userId, e)
}

export function onUserEvent(userId: string, cb: (e: UserEvent) => void): () => void {
  bus.on(userId, cb)
  return () => void bus.off(userId, cb)
}
