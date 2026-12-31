export function passkeyFailure(reason: unknown) {
  const name = reason && typeof reason === 'object' && 'name' in reason ? String((reason as { name: string }).name) : ''
  const code = reason && typeof reason === 'object' && 'code' in reason ? String((reason as { code: string }).code) : ''
  const message = reason instanceof Error ? reason.message : ''
  if (code === 'PASSKEY_CANCELLED' || name === 'NotAllowedError' || /cancel|abort|user cancelled/i.test(message)) {
    return Object.assign(new Error('Passkey was cancelled'), { code: 'PASSKEY_CANCELLED' })
  }
  if (code === 'PRF_UNAVAILABLE' || name === 'NotSupportedError' || /not supported|unavailable/i.test(message)) {
    return Object.assign(new Error('This device could not use a passkey for encryption. You can continue with a recovery code.'), { code: 'PRF_UNAVAILABLE' })
  }
  return Object.assign(new Error('The passkey could not be used. Try again, or use your recovery code.'), { code: 'PASSKEY_FAILED' })
}
