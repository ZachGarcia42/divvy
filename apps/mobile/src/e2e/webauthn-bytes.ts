/** Browser WebAuthn needs credential ids as bytes. The API sends base64url strings. */
export function credentialIdBytes(value: string) {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + (value.length % 4 === 0 ? '' : '='.repeat(4 - (value.length % 4)))
  const binary = globalThis.atob(padded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out.buffer
}

export function credentialsToBytes(rows: unknown) {
  if (!Array.isArray(rows)) return []
  return rows.map((row) => {
    const item = row as { id: string; type?: string; transports?: string[] }
    return { type: 'public-key' as const, id: credentialIdBytes(String(item.id)), transports: item.transports }
  })
}
