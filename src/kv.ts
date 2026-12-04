/**
 * Typed key-value store keys and key families.
 */
import type { Stage } from './judgement/types.ts'
import type { DreamCursorState } from './memory/dreamer.ts'
import type { PendingPatchProposal } from './memory/types.ts'
import type { TemperatureScaler } from './rsi/types.ts'

export type Key<V> = string & { readonly __value?: V }
export type Family<V, A extends unknown[]> = ((...name: A) => Key<V>) & { readonly prefix: string }
export const record = <V>(key: string) => key as Key<V>
export function family<V, A extends unknown[] = [string]>(prefix: string, format = (...name: A) => name.join(':')): Family<V, A> {
  return Object.assign((...name: A) => `${prefix}${format(...name)}` as Key<V>, { prefix })
}

export interface PersistedTicketGeneration {
  assignmentId: string
  hash: string
  capturedAt: string
  stages: Record<string, Stage>
  versions: Record<string, number>
}

export const KV = {
  store: { schema: record<number>('schema') },
  runtime: {
    masterId: record<string>('master-id'),
  },
  governance: {
    depositStages: record<Record<string, Stage>>('governance-deposit-stages'),
    memoryPatches: record<PendingPatchProposal[]>('governance-memory-patches'),
    temperatureScaler: record<TemperatureScaler>('governance-temperature-scaler'),
    openedHoldouts: record<Record<string, string>>('governance-opened-holdouts'),
    ticketGenerations: record<Record<string, PersistedTicketGeneration>>('governance-ticket-generations'),
    dreamCursors: record<Record<string, DreamCursorState>>('governance-dream-cursors'),
  },
}
