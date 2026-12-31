import { useEffect, useState } from 'react'
import { Pressable, Text, TextInput, View } from 'react-native'
import { bytesToBase64, publicIdentity, recoveryCodeLooksValid, wrapIdentity, wrappingKeyFromPrf } from '@divvy/crypto'
import { createPasskey, getPasskey } from './e2e/passkey'
import { cachedIdentity, setupMaterial, unlockWithPrf, unlockWithRecovery } from './e2e/session'

type Call = <T>(path: string, init?: RequestInit) => Promise<T>

function friendly(reason: unknown, fallback: string) {
  return reason instanceof Error ? reason.message : fallback
}

export function EncryptionSetup({ call, rpId, onDone }: { call: Call; rpId: string; onDone: () => void }) {
  const [step, setStep] = useState<'start' | 'save' | 'confirm'>('start')
  const [code, setCode] = useState('')
  const [typed, setTyped] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState<ReturnType<typeof setupMaterial> | null>(null)
  const [passkeyResponse, setPasskeyResponse] = useState<unknown>(null)
  const [offerRecoveryOnly, setOfferRecoveryOnly] = useState(false)

  const begin = (prf: Uint8Array | null, response: unknown) => {
    const material = setupMaterial(prf)
    setPending(material)
    setPasskeyResponse(response)
    setCode(material.recoveryCode)
    setStep('save')
  }

  const start = async () => {
    setBusy(true)
    setError(null)
    setOfferRecoveryOnly(false)
    try {
      const options = await call<Record<string, unknown>>('/api/e2e/passkey/register/options', { method: 'POST', body: '{}' })
      const created = await createPasskey(options)
      let prf = created.prf
      if (!prf) {
        const unlocked = await getPasskey(await call<Record<string, unknown>>('/api/e2e/passkey/unlock/options', { method: 'POST', body: '{}' }), rpId)
        prf = unlocked.prf
      }
      if (!prf) {
        setError('This device created a passkey but did not return the encryption secret. Continue with a recovery code, or try again.')
        setOfferRecoveryOnly(true)
        return
      }
      begin(prf, created.response)
    } catch (reason) {
      const codeName = reason && typeof reason === 'object' && 'code' in reason ? String((reason as { code: string }).code) : ''
      if (codeName === 'PASSKEY_CANCELLED') {
        setError('Passkey setup was cancelled. Nothing was saved.')
        return
      }
      setError(friendly(reason, 'Could not start encryption setup'))
      setOfferRecoveryOnly(true)
    } finally {
      setBusy(false)
    }
  }

  const finish = async () => {
    if (!pending) return
    if (!recoveryCodeLooksValid(typed) || typed.replace(/[^A-Za-z0-9]/g, '').toUpperCase() !== code.replace(/[^A-Za-z0-9]/g, '')) {
      setError('Type the recovery code to confirm you saved it')
      return
    }
    setBusy(true)
    setError(null)
    try {
      if (passkeyResponse && pending.passkeyWrap) {
        await call('/api/e2e/passkey/register', {
          method: 'POST',
          body: JSON.stringify({ response: passkeyResponse, wrappedBlob: pending.passkeyWrap, recovery: pending.recovery, publicKey: pending.publicKey }),
        })
      } else {
        await call('/api/e2e/identity', { method: 'POST', body: JSON.stringify(pending.publicKey) })
        await call('/api/e2e/recovery', { method: 'POST', body: JSON.stringify(pending.recovery) })
      }
      onDone()
    } catch (reason) {
      setError(friendly(reason, 'Could not save encryption keys'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <View style={{ padding: 24, gap: 12 }} testID="e2e-setup">
      <Text style={{ fontSize: 24, fontWeight: '800' }}>Protect your groups</Text>
      {step === 'start' && (
        <>
          <Text>Divvy can lock group data so only members can read it. Unlock with a passkey when this device supports it, or with a recovery code.</Text>
          <Pressable onPress={() => { void start() }} disabled={busy} testID="e2e-setup-start"><Text>{busy ? 'Working…' : 'Set up encryption'}</Text></Pressable>
          {offerRecoveryOnly && (
            <Pressable onPress={() => begin(null, null)} testID="e2e-setup-recovery-only"><Text>Continue with a recovery code</Text></Pressable>
          )}
        </>
      )}
      {step === 'save' && (
        <>
          <Text>Save this recovery code. It is the way back in if the passkey is gone. Divvy cannot recover it for you.</Text>
          <Text testID="e2e-recovery-code" selectable>{code}</Text>
          <Pressable onPress={() => setStep('confirm')} testID="e2e-recovery-saved"><Text>I saved this code</Text></Pressable>
        </>
      )}
      {step === 'confirm' && (
        <>
          <Text>Type the recovery code to confirm you saved it.</Text>
          <TextInput value={typed} onChangeText={setTyped} autoCapitalize="characters" testID="e2e-recovery-confirm" />
          <Pressable onPress={() => { void finish() }} disabled={busy} testID="e2e-recovery-finish"><Text>Confirm and continue</Text></Pressable>
        </>
      )}
      {error && <Text testID="e2e-error">{error}</Text>}
    </View>
  )
}

export function EncryptionUnlock({ call, rpId, onDone }: { call: Call; rpId: string; onDone: () => void }) {
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const passkey = async () => {
    setBusy(true)
    setError(null)
    try {
      const options = await call<Record<string, unknown>>('/api/e2e/passkey/unlock/options', { method: 'POST', body: '{}' })
      const got = await getPasskey(options, rpId)
      if (!got.prf) throw new Error('This device cannot unlock with a passkey. Use the recovery code.')
      const unlocked = await call<{ wrappedBlob: string }>('/api/e2e/passkey/unlock', { method: 'POST', body: JSON.stringify({ response: got.response }) })
      unlockWithPrf(unlocked.wrappedBlob, got.prf)
      onDone()
    } catch (reason) {
      const codeName = reason && typeof reason === 'object' && 'code' in reason ? String((reason as { code: string }).code) : ''
      setError(codeName === 'PASSKEY_CANCELLED' ? 'Passkey unlock was cancelled.' : friendly(reason, 'Could not unlock'))
    } finally {
      setBusy(false)
    }
  }

  const recovery = async () => {
    setBusy(true)
    setError(null)
    try {
      const blob = await call<{ wrappedBlob: string; salt: string }>('/api/e2e/recovery')
      unlockWithRecovery(blob.wrappedBlob, blob.salt, code)
      onDone()
    } catch {
      setError('That recovery code isn’t right')
    } finally {
      setBusy(false)
    }
  }

  return (
    <View style={{ padding: 24, gap: 12 }} testID="e2e-unlock">
      <Text style={{ fontSize: 24, fontWeight: '800' }}>Unlock encryption</Text>
      <Pressable onPress={() => { void passkey() }} disabled={busy} testID="e2e-unlock-passkey"><Text>Unlock with passkey</Text></Pressable>
      <Text>Or enter your recovery code. Devices without passkey secrets, including iOS 15.1–18.3, use this path or QR linking from another unlocked device.</Text>
      <TextInput value={code} onChangeText={setCode} autoCapitalize="characters" testID="e2e-unlock-recovery" />
      <Pressable onPress={() => { void recovery() }} disabled={busy} testID="e2e-unlock-recovery-go"><Text>Unlock with recovery code</Text></Pressable>
      <Text>If you have another unlocked device, start device linking there and enter the check code it shows. This is only for devices that cannot use passkey secrets.</Text>
      {error && <Text testID="e2e-unlock-error">{error}</Text>}
    </View>
  )
}

export function PasskeyManager({ call, rpId }: { call: Call; rpId: string }) {
  const [status, setStatus] = useState<{ passkeys: { credentialId: string }[]; hasRecovery: boolean; hasPassphrase: boolean } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const reload = () => call<{ passkeys: { credentialId: string }[]; hasRecovery: boolean; hasPassphrase: boolean }>('/api/e2e/status').then(setStatus).catch((reason) => setError(friendly(reason, 'Could not load passkeys')))
  useEffect(() => { void reload() }, [])
  const methods = (status?.passkeys.length ?? 0) + (status?.hasRecovery ? 1 : 0) + (status?.hasPassphrase ? 1 : 0)
  const add = async () => {
    setError(null)
    try {
      const identity = cachedIdentity()
      if (!identity) throw new Error('Unlock encryption before adding a passkey')
      const options = await call<Record<string, unknown>>('/api/e2e/passkey/register/options', { method: 'POST', body: '{}' })
      const created = await createPasskey(options)
      let prf = created.prf
      if (!prf) prf = (await getPasskey(await call<Record<string, unknown>>('/api/e2e/passkey/unlock/options', { method: 'POST', body: '{}' }), rpId)).prf
      if (!prf) throw new Error('This passkey did not return an encryption secret')
      await call('/api/e2e/passkey/register', {
        method: 'POST',
        body: JSON.stringify({
          response: created.response,
          wrappedBlob: bytesToBase64(wrapIdentity(identity, wrappingKeyFromPrf(prf))),
          publicKey: publicIdentity(identity),
        }),
      })
      await reload()
    } catch (reason) {
      setError(friendly(reason, 'Could not add that passkey'))
    }
  }
  return (
    <View style={{ marginTop: 16, gap: 8 }} testID="e2e-passkeys">
      <Text style={{ fontWeight: '700' }}>Passkeys</Text>
      {(status?.passkeys ?? []).map((row) => (
        <View key={row.credentialId} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
          <Text>Passkey {row.credentialId.slice(0, 8)}</Text>
          <Pressable testID={`e2e-passkey-remove-${row.credentialId}`} onPress={() => {
            void call(`/api/e2e/passkey/${encodeURIComponent(row.credentialId)}`, { method: 'DELETE' }).then(reload).catch((reason) => setError(friendly(reason, 'Could not remove that passkey')))
          }}><Text>Remove</Text></Pressable>
        </View>
      ))}
      {methods <= 1 && <Text testID="e2e-one-method">Only one unlock method is left. Add a passkey or keep your recovery code somewhere safe.</Text>}
      <Pressable onPress={() => { void add() }} testID="e2e-passkey-add"><Text>Add a passkey</Text></Pressable>
      {error && <Text>{error}</Text>}
    </View>
  )
}
