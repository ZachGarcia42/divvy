const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function utf8(text: string): Uint8Array {
  return encoder.encode(text)
}

export function fromUtf8(bytes: Uint8Array): string {
  return decoder.decode(bytes)
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

export function bytesToBase64(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!
    const b = bytes[i + 1]
    const c = bytes[i + 2]
    const triple = (a << 16) | ((b ?? 0) << 8) | (c ?? 0)
    out += B64[(triple >> 18) & 63]
    out += B64[(triple >> 12) & 63]
    out += b === undefined ? '=' : B64[(triple >> 6) & 63]
    out += c === undefined ? '=' : B64[triple & 63]
  }
  return out
}

export function base64ToBytes(value: string): Uint8Array {
  const clean = value.replace(/[^A-Za-z0-9+/]/g, '')
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4))
  let offset = 0
  for (let i = 0; i < clean.length; i += 4) {
    const a = B64.indexOf(clean[i]!)
    const b = B64.indexOf(clean[i + 1]!)
    const c = clean[i + 2] ? B64.indexOf(clean[i + 2]!) : 0
    const d = clean[i + 3] ? B64.indexOf(clean[i + 3]!) : 0
    const triple = (a << 18) | (b << 12) | (c << 6) | d
    out[offset++] = (triple >> 16) & 255
    if (clean[i + 2]) out[offset++] = (triple >> 8) & 255
    if (clean[i + 3]) out[offset++] = triple & 255
  }
  return out.subarray(0, offset)
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function base64UrlToBytes(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4))
  return base64ToBytes(normalized + pad)
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}

export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length)
  const cryptoObj = globalThis.crypto
  if (!cryptoObj?.getRandomValues) throw new Error('Secure random numbers are not available')
  cryptoObj.getRandomValues(out)
  return out
}
