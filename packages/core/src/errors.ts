/**
 * Stable UPPER_SNAKE error codes and unified CLI/MCP error envelopes for Magic Memory.
 */

export type AppErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'PERMISSION_DENIED'
  | 'FORBIDDEN'
  | 'CONFIRMATION_REQUIRED'
  | 'DISABLED'
  | 'STORAGE_CORRUPT'
  | 'CONFLICT'
  | 'PORT_IN_USE'
  | 'DAEMON_UNAVAILABLE'
  | 'SECRET_DETECTED'
  | 'INTERNAL_ERROR'

export interface AppErrorPayload {
  readonly code: AppErrorCode
  readonly message: string
  readonly hint: string
}

export interface CliSuccessEnvelope<T = unknown> {
  readonly ok: true
  readonly data: T
}

export interface CliErrorEnvelope {
  readonly ok: false
  readonly error: AppErrorPayload
}

export type CliEnvelope<T = unknown> = CliSuccessEnvelope<T> | CliErrorEnvelope

export class MagicMemoryError extends Error {
  readonly code: AppErrorCode
  readonly hint: string
  readonly exitCode: 1 | 2

  constructor(
    code: AppErrorCode,
    message: string,
    hint: string,
    exitCode?: 1 | 2,
  ) {
    super(message)
    this.name = 'MagicMemoryError'
    this.code = code
    this.hint = hint
    this.exitCode = exitCode ?? (code === 'INVALID_ARGUMENT' ? 2 : 1)
  }
}

export function createAppError(
  code: AppErrorCode,
  message: string,
  hint: string,
  exitCode?: 1 | 2,
): MagicMemoryError {
  return new MagicMemoryError(code, message, hint, exitCode)
}

export function formatCliSuccessEnvelope<T>(data: T): CliSuccessEnvelope<T> {
  return { ok: true, data }
}

export function formatCliErrorEnvelope(error: AppErrorPayload): CliErrorEnvelope {
  return { ok: false, error }
}

export function defaultHintForCode(code: AppErrorCode): string {
  switch (code) {
    case 'INVALID_ARGUMENT':
      return 'Run `magic-memory --help` to inspect valid subcommands and flags.'
    case 'NOT_FOUND':
      return 'Verify the target ID or path via `magic-memory status --json` or `ctx_memory(action="list")`.'
    case 'ALREADY_EXISTS':
      return 'Inspect the existing entry or update it instead of creating a duplicate.'
    case 'PERMISSION_DENIED':
    case 'FORBIDDEN':
      return 'Check workspace ownership, permissions, or pass explicit authorization flags.'
    case 'CONFIRMATION_REQUIRED':
      return 'Preview first with `dry_run: true`, then re-run with `confirm: true` to apply.'
    case 'DISABLED':
      return 'Enable Magic Memory in settings before invoking memory operations.'
    case 'STORAGE_CORRUPT':
      return 'Run `magic-memory doctor --json` and inspect `.corrupt.<ts>` backups in the profile directory.'
    case 'CONFLICT':
      return 'Inspect conflicting entries via `ctx_memory(action="history")` or resolve via `ctx_memory(action="update"|"archive")`.'
    case 'PORT_IN_USE':
      return 'Run `magic-memory status --json` to inspect the active daemon, or pass a different `--port`.'
    case 'DAEMON_UNAVAILABLE':
      return 'Start the daemon via `magic-memory daemon start` or check `magic-memory doctor --json`.'
    case 'SECRET_DETECTED':
      return 'Remove credentials, tokens, or API keys from the content before storing.'
    case 'INTERNAL_ERROR':
      return 'Run `magic-memory doctor --json` and `magic-memory logs --lines 50 --json` to diagnose.'
  }
}

export function classifyError(err: unknown): AppErrorPayload & { readonly exitCode: 1 | 2 } {
  if (err instanceof MagicMemoryError) {
    return { code: err.code, message: err.message, hint: err.hint, exitCode: err.exitCode }
  }

  const message = err instanceof Error ? err.message : String(err)
  const lower = message.toLowerCase()
  const errCode = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined

  if (typeof errCode === 'string' && errCode.startsWith('ERR_PARSE_ARGS')) {
    return {
      code: 'INVALID_ARGUMENT',
      message,
      hint: defaultHintForCode('INVALID_ARGUMENT'),
      exitCode: 2,
    }
  }
  if (errCode === 'EADDRINUSE' || lower.includes('already in use')) {
    return { code: 'PORT_IN_USE', message, hint: defaultHintForCode('PORT_IN_USE'), exitCode: 1 }
  }
  if (errCode === 'EACCES' || errCode === 'EPERM' || lower.includes('permission denied')) {
    return { code: 'PERMISSION_DENIED', message, hint: defaultHintForCode('PERMISSION_DENIED'), exitCode: 1 }
  }
  if (lower.includes('cross-project mutation refused') || lower.includes('forbidden') || lower.includes('disallowed')) {
    return { code: 'FORBIDDEN', message, hint: defaultHintForCode('FORBIDDEN'), exitCode: 1 }
  }
  if (lower.includes('confirm: true') || lower.includes('confirmation required')) {
    return { code: 'CONFIRMATION_REQUIRED', message, hint: defaultHintForCode('CONFIRMATION_REQUIRED'), exitCode: 1 }
  }
  if (lower.includes('secret') || lower.includes('credential pattern')) {
    return { code: 'SECRET_DETECTED', message, hint: defaultHintForCode('SECRET_DETECTED'), exitCode: 1 }
  }
  if (lower.includes('not found') || lower.includes('no such')) {
    return { code: 'NOT_FOUND', message, hint: defaultHintForCode('NOT_FOUND'), exitCode: 1 }
  }
  if (lower.includes('disabled')) {
    return { code: 'DISABLED', message, hint: defaultHintForCode('DISABLED'), exitCode: 1 }
  }
  if (lower.includes('corrupt') || lower.includes('malformed')) {
    return { code: 'STORAGE_CORRUPT', message, hint: defaultHintForCode('STORAGE_CORRUPT'), exitCode: 1 }
  }
  if (lower.includes('invalid') || lower.includes('required') || lower.includes('unknown ')) {
    return { code: 'INVALID_ARGUMENT', message, hint: defaultHintForCode('INVALID_ARGUMENT'), exitCode: 1 }
  }

  return {
    code: 'INTERNAL_ERROR',
    message,
    hint: defaultHintForCode('INTERNAL_ERROR'),
    exitCode: 1,
  }
}
