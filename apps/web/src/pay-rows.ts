import { PAY_LABELS, PAY_PROVIDERS, formatMoney, payLinksFor, payNote, providerSupports, zelleDisplay, type PayHandles, type PayProvider } from '@divvy/domain'

export type WebPayRow = {
  provider: PayProvider
  label: string
  handleText: string
  url: string
  appUrl: string | null
  webUrl: string | null
  copyText: string | null
}

export function payRowsFor(handles: PayHandles | null | undefined, minor: number, currency: string, groupName: string) {
  const allowed = PAY_PROVIDERS.filter((provider) => providerSupports(provider, currency))
  const rows: WebPayRow[] = payLinksFor(handles, minor, currency, payNote(groupName)).map((link) => ({
    provider: link.provider,
    label: PAY_LABELS[link.provider],
    handleText: link.handle,
    url: link.url,
    appUrl: link.appUrl,
    webUrl: link.webUrl,
    copyText: null,
  }))
  const zelle = handles?.zelle
  if (zelle && providerSupports('zelle', currency) && minor > 0) {
    rows.push({ provider: 'zelle', label: 'Zelle', handleText: zelleDisplay(zelle), url: '', appUrl: null, webUrl: null, copyText: zelle })
  }
  const have = new Set(handles ? PAY_PROVIDERS.filter((provider) => handles[provider]) : [])
  return {
    rows,
    missing: allowed.filter((provider) => !have.has(provider)),
    nothing: allowed.every((provider) => !have.has(provider)),
  }
}
