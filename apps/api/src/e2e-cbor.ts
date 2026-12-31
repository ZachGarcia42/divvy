/** Tiny CBOR encoder for WebAuthn attestation objects and COSE keys used by the test authenticator. */

function encodeLength(major: number, length: number): Uint8Array {
  if (length < 24) return Uint8Array.of((major << 5) | length)
  if (length < 256) return Uint8Array.of((major << 5) | 24, length)
  if (length < 65536) return Uint8Array.of((major << 5) | 25, length >> 8, length & 0xff)
  throw new Error('CBOR length too large')
}

export function cborBytes(bytes: Uint8Array): Uint8Array {
  const head = encodeLength(2, bytes.length)
  const out = new Uint8Array(head.length + bytes.length)
  out.set(head)
  out.set(bytes, head.length)
  return out
}

export function cborText(text: string): Uint8Array {
  const bytes = new TextEncoder().encode(text)
  const head = encodeLength(3, bytes.length)
  const out = new Uint8Array(head.length + bytes.length)
  out.set(head)
  out.set(bytes, head.length)
  return out
}

export function cborInt(value: number): Uint8Array {
  if (value >= 0) return encodeLength(0, value)
  return encodeLength(1, -1 - value)
}

export function cborMap(entries: [Uint8Array, Uint8Array][]): Uint8Array {
  const head = encodeLength(5, entries.length)
  const parts = [head, ...entries.flatMap(([key, value]) => [key, value])]
  const length = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}
