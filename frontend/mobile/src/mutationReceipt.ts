import type { MutationIntent, NoteDocument, PendingOperation } from './types'

type MutationPayload = Omit<MutationIntent, 'operation_id' | 'state' | 'error'>
type State = MutationIntent['state']

function invalid(): never { throw new Error('MOBILE_MUTATION_NOT_CONFIRMED') }

export async function contentHash(text: string) {
  const bytes = new TextEncoder().encode(text)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function replacementHash(text: string | undefined, expected: string) {
  if (text === undefined) return undefined
  const hash = await contentHash(text)
  return hash === expected ? undefined : hash
}

// Copy the primitive fields before another host call can change the reply.
function receipt(result: MutationIntent, states: State[]): MutationIntent {
  if (!result) return invalid()
  const { operation_id, kind, file_id, path, destination, expected, replacement_hash, state, error } = result
  if (![operation_id, file_id, path].every(value => typeof value === 'string' && value.trim())
    || typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)
    || (kind !== 'delete' && kind !== 'rename')
    || typeof destination !== 'string' || (kind === 'delete' ? destination !== '' : !destination.trim())
    || (replacement_hash !== undefined && (kind !== 'rename' || /\.canvas$/i.test(path)
      || typeof replacement_hash !== 'string' || !/^[a-f0-9]{64}$/.test(replacement_hash) || replacement_hash === expected))
    || !states.includes(state) || (error !== null && (state === 'committed' || typeof error !== 'string'))) return invalid()
  return { operation_id, kind, file_id, path, destination, expected, replacement_hash, state, error }
}

export function matchMutation(result: MutationIntent, frozen: MutationPayload | MutationIntent, states: State[]) {
  const intent = receipt(result, states)
  if (('operation_id' in frozen && intent.operation_id !== frozen.operation_id)
    || intent.kind !== frozen.kind || intent.file_id !== frozen.file_id || intent.expected !== frozen.expected
    || intent.path !== frozen.path || intent.destination !== frozen.destination
    || intent.replacement_hash !== frozen.replacement_hash) return invalid()
  return intent
}

// A pending row has no file ID or hash. Only its own observed operation can supply those.
export function recoverMutation(result: MutationIntent, row: PendingOperation) {
  const intent = receipt(result, ['prepared', 'committed', 'cancelled', 'rejected'])
  if (row.state !== 'prepared' || row.draft_id !== null || intent.operation_id !== row.operation_id
    || intent.kind !== row.kind || intent.path !== row.path || intent.destination !== row.destination) return invalid()
  return intent
}

export function matchesPreview(doc: NoteDocument, intent: MutationIntent) {
  return doc && doc.file_id === intent.file_id && doc.path === intent.path && doc.hash === intent.expected
    && !doc.is_folder && !doc.deleted
}
