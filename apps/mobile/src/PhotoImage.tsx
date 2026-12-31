// Shows a receipt. A saved photo is fetched with the sign-in token; encrypted groups decrypt it before display.
import { useEffect, useState } from 'react'
import { Image, type ImageStyle, type StyleProp } from 'react-native'
import type { ReceiptSource } from './flows/photo'

export function PhotoImage({ source, style, resizeMode = 'cover', testID, label }: {
  source: ReceiptSource; style?: StyleProp<ImageStyle>; resizeMode?: 'cover' | 'contain'; testID?: string; label: string
}) {
  const [uri, setUri] = useState<string | null>(source.kind === 'local' ? source.uri : null)
  useEffect(() => {
    if (source.kind !== 'remote') { setUri(source.uri); return }
    if (!source.decrypt) { setUri(source.url); return }
    let cancelled = false
    fetch(source.url, { headers: source.headers })
      .then((res) => (res.ok ? res.arrayBuffer() : Promise.reject(new Error('photo'))))
      .then((buffer) => {
        const bytes = source.decrypt!(new Uint8Array(buffer))
        let binary = ''
        for (const byte of bytes) binary += String.fromCharCode(byte)
        if (!cancelled) setUri(`data:image/jpeg;base64,${globalThis.btoa(binary)}`)
      })
      .catch(() => undefined)
    return () => { cancelled = true }
  }, [source.kind === 'remote' ? source.key : source.uri])
  if (!uri) return <Image source={{ uri: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' }} style={style} accessibilityLabel={label} testID={testID} />
  const image = source.kind === 'remote' && !source.decrypt ? { uri, headers: source.headers } : { uri }
  return <Image source={image} style={style} resizeMode={resizeMode} accessibilityLabel={label} testID={testID} />
}
