import { useState } from 'react'
import { Pressable, Text, TextInput, View } from 'react-native'
import { recoveryCodeLooksValid } from '@divvy/crypto'
import { createPasskey, getPasskey } from './e2e/passkey'
import { setupMaterial, unlockWithPrf, unlockWithRecovery } from './e2e/session'

type Call = <T>(path: string, init?: RequestInit) => Promise<T>

export function EncryptionSetup({ call, rpId, onDone }: { call: Call; rpId: string; onDone: () => void }) {
  const [step, setStep] = useState<'start' | 'save' | 'confirm'>('start')
  const [code, setCode] = useState('')
  const [typed, setTyped] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState<ReturnType<typeof setupMaterial> | null>(null)
  const [passkeyResponse, setPasskeyResponse] = useState<unknown>(null)

  const start = async () => {
    setBusy(true)
    setError(null)
    try {
      let prf: Uint8Array | null = null
      let response: unknown = null
      try {
        const options = await call<Record<string, unknown>>('/api/e2e/passkey/register/options', { method: 'POST', body: '{}' })
        const created = await createPasskey(options)
        prf = created.prf
        response = created.response
        if (!prf) {
          const unlocked = await getPasskey(await call<Record<string, unknown>>('/api/e2e/passkey/unlock/options', { method: 'POST', body: '{}' }), rpId)
          prf = unlocked.prf
        }
      } catch {
        prf = null
      }
      const material = setupMaterial(prf)
      setPending(material)
      setPasskeyResponse(response)
      setCode(material.recoveryCode)
      setStep('save')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not start encryption setup')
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
      setError(reason instanceof Error ? reason.message : 'Could not save encryption keys')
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
      setError(reason instanceof Error ? reason.message : 'Could not unlock')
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
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'That recovery code did not work')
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
      {error && <Text>{error}</Text>}
    </View>
  )
}
