/** Software ES256 authenticator for tests. Produces WebAuthn registration and assertion JSON. */
import { createHash, webcrypto } from 'node:crypto'
import { cborBytes, cborInt, cborMap, cborText, concat } from './e2e-cbor.ts'

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')

/** WebCrypto returns raw r||s; WebAuthn ES256 signatures are DER SEQUENCE of two INTEGERs. */
function rawEcdsaToDer(raw: Uint8Array) {
  const int = (bytes: Uint8Array) => {
    let start = 0
    while (start < bytes.length - 1 && bytes[start] === 0) start++
    const body = bytes[start]! & 0x80 ? Uint8Array.of(0, ...bytes.subarray(start)) : bytes.subarray(start)
    return concat(Uint8Array.of(0x02, body.length), body)
  }
  const body = concat(int(raw.subarray(0, 32)), int(raw.subarray(32)))
  return concat(Uint8Array.of(0x30, body.length), body)
}

function sha256(bytes: Uint8Array) {
  return new Uint8Array(createHash('sha256').update(bytes).digest())
}

function coseEs256(x: Uint8Array, y: Uint8Array) {
  return cborMap([
    [cborInt(1), cborInt(2)],
    [cborInt(3), cborInt(-7)],
    [cborInt(-1), cborInt(1)],
    [cborInt(-2), cborBytes(x)],
    [cborInt(-3), cborBytes(y)],
  ])
}

export class SoftwareAuthenticator {
  readonly credentialId = webcrypto.getRandomValues(new Uint8Array(16))
  private counter = 0
  private key: webcrypto.CryptoKeyPair | null = null
  private x = new Uint8Array()
  private y = new Uint8Array()

  async ready() {
    if (this.key) return
    this.key = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    const jwk = await webcrypto.subtle.exportKey('jwk', this.key.publicKey)
    this.x = Uint8Array.from(Buffer.from(jwk.x!, 'base64url'))
    this.y = Uint8Array.from(Buffer.from(jwk.y!, 'base64url'))
  }

  async register(challenge: string, origin: string, rpId: string) {
    await this.ready()
    const clientData = {
      type: 'webauthn.create',
      challenge,
      origin,
      crossOrigin: false,
    }
    const clientDataJSON = new TextEncoder().encode(JSON.stringify(clientData))
    const rpIdHash = sha256(new TextEncoder().encode(rpId))
    const flags = Uint8Array.of(0x45) // UP | UV | AT
    const counter = Uint8Array.of(0, 0, 0, 0)
    const aaguid = new Uint8Array(16)
    const idLen = Uint8Array.of(0, this.credentialId.length)
    const cose = coseEs256(this.x, this.y)
    const authData = concat(rpIdHash, flags, counter, aaguid, idLen, this.credentialId, cose)
    const attestationObject = cborMap([
      [cborText('fmt'), cborText('none')],
      [cborText('attStmt'), cborMap([])],
      [cborText('authData'), cborBytes(authData)],
    ])
    const id = b64url(this.credentialId)
    return {
      id,
      rawId: id,
      type: 'public-key' as const,
      clientExtensionResults: { prf: { enabled: true } },
      response: {
        clientDataJSON: b64url(clientDataJSON),
        attestationObject: b64url(attestationObject),
        transports: ['internal'],
      },
    }
  }

  async assert(challenge: string, origin: string, rpId: string) {
    await this.ready()
    this.counter += 1
    const clientData = {
      type: 'webauthn.get',
      challenge,
      origin,
      crossOrigin: false,
    }
    const clientDataJSON = new TextEncoder().encode(JSON.stringify(clientData))
    const rpIdHash = sha256(new TextEncoder().encode(rpId))
    const flags = Uint8Array.of(0x05) // UP | UV
    const counter = Uint8Array.of((this.counter >>> 24) & 0xff, (this.counter >>> 16) & 0xff, (this.counter >>> 8) & 0xff, this.counter & 0xff)
    const authData = concat(rpIdHash, flags, counter)
    const signed = concat(authData, sha256(clientDataJSON))
    const raw = new Uint8Array(await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.key!.privateKey, signed))
    const signature = rawEcdsaToDer(raw)
    const id = b64url(this.credentialId)
    return {
      id,
      rawId: id,
      type: 'public-key' as const,
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(clientDataJSON),
        authenticatorData: b64url(authData),
        signature: b64url(signature),
      },
    }
  }
}
