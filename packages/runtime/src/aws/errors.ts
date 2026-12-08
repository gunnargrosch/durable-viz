/**
 * Turns AWS SDK errors into messages a user can act on.
 */

export type AwsErrorKind = 'credentials' | 'accessDenied' | 'notFound' | 'other'

export class DurableVizAwsError extends Error {
  readonly kind: AwsErrorKind
  /** The IAM action that was denied, when kind is accessDenied. */
  readonly action?: string

  constructor(kind: AwsErrorKind, message: string, options: { action?: string; cause?: unknown } = {}) {
    super(message, { cause: options.cause })
    this.name = 'DurableVizAwsError'
    this.kind = kind
    this.action = options.action
  }
}

/** The IAM actions the read-only views need. */
export const READ_ACTIONS = [
  'lambda:ListFunctions',
  'lambda:ListDurableExecutionsByFunction',
  'lambda:GetDurableExecution',
  'lambda:GetDurableExecutionHistory',
  'lambda:GetFunctionConfiguration',
]

const CREDENTIAL_ERRORS = new Set([
  'CredentialsProviderError',
  'ExpiredToken',
  'ExpiredTokenException',
  'TokenRefreshRequired',
  'UnrecognizedClientException',
  'InvalidSignatureException',
  'InvalidClientTokenId',
])

function errorName(error: unknown): string {
  if (typeof error !== 'object' || error === null) return ''
  const { name, Code, code } = error as { name?: string; Code?: string; code?: string }
  return name ?? Code ?? code ?? ''
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Classify an SDK error. `action` is the IAM action of the call that failed,
 * named in the message when access is denied.
 */
export function describeAwsError(error: unknown, action: string, profile?: string): DurableVizAwsError {
  if (error instanceof DurableVizAwsError) return error
  const name = errorName(error)
  const text = errorText(error)

  if (CREDENTIAL_ERRORS.has(name) || /token.*(expired|invalid)|sso session|could not load credentials/i.test(text)) {
    const login = profile ? `aws sso login --profile ${profile}` : 'aws sso login'
    return new DurableVizAwsError(
      'credentials',
      `AWS credentials are missing or expired. If you use IAM Identity Center, run \`${login}\` and try again. (${text})`,
      { cause: error },
    )
  }
  if (name === 'AccessDeniedException' || name === 'AccessDenied' || /not authorized to perform/i.test(text)) {
    return new DurableVizAwsError(
      'accessDenied',
      `Access denied for ${action}. The read-only views need ${READ_ACTIONS.join(', ')}. (${text})`,
      { action, cause: error },
    )
  }
  if (name === 'ResourceNotFoundException') {
    return new DurableVizAwsError('notFound', `Not found: ${text}`, { cause: error })
  }
  return new DurableVizAwsError('other', `${action} failed: ${text}`, { cause: error })
}
