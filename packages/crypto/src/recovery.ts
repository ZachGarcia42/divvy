import { randomBytes } from './bytes.ts'
import { normalizeRecoveryCode } from './kdf.ts'

/** Crockford base32 without I, L, O, U. 24 characters = 120 bits. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

export function generateRecoveryCode(): string {
  const bytes = randomBytes(15)
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += ALPHABET[(value >>> bits) & 31]
    }
  }
  return formatRecoveryCode(out)
}

export function formatRecoveryCode(code: string): string {
  const normalized = normalizeRecoveryCode(code)
  return normalized.replace(/(.{4})/g, '$1-').replace(/-$/, '')
}

export function recoveryCodeLooksValid(code: string): boolean {
  const normalized = normalizeRecoveryCode(code)
  if (normalized.length !== 24) return false
  for (const ch of normalized) if (!ALPHABET.includes(ch)) return false
  return true
}

export function recoveryEntropyBits(code: string): number {
  return normalizeRecoveryCode(code).length * 5
}
