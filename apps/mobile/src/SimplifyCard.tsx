// "Why am I paying someone else?" — the plain-language card next to simplified payments.
// Shown until the person taps Got it, then a quiet "How this works" brings it back.
import { SIMPLIFY_COPY, SIMPLIFY_EXAMPLE, formatMoney, savingsText, simplifySavings } from '@divvy/domain'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { useEffect, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import type { GroupDetail } from './types'

const T = { card: '#ffffff', teal: '#0f766e', mint: '#cfe3db', soft: '#f3faf7', ink: '#12201a', body: '#3a453f', muted: '#5c6c64' }

const KEY = 'divvy.simplifyInfo.v1'

function ledgerOf(detail: GroupDetail) {
  return {
    expenses: detail.expenses.flatMap((expense) => expense.shares ? [{
      id: expense.id,
      kind: expense.kind === 'reimbursement' ? 'reimbursement' as const : 'expense' as const,
      payers: expense.payers.map((payer) => ({ participantId: payer.participantId, minor: payer.minor })),
      shares: expense.shares.map((share) => ({ participantId: share.participantId, minor: share.minor })),
    }] : []),
    settlements: detail.settlements.map((settlement) => ({ id: settlement.id, fromId: settlement.fromId, toId: settlement.toId, minor: settlement.minor })),
  }
}

export function SimplifyCard({ detail, onToggle, busy }: { detail: GroupDetail; onToggle?: () => void; busy?: boolean }) {
  const simplified = detail.group.simplify !== false
  const [open, setOpen] = useState(false)
  const [ready, setReady] = useState(false)
  useEffect(() => {
    let live = true
    AsyncStorage.getItem(KEY).then((value) => { if (live) { setOpen(value !== 'seen'); setReady(true) } }).catch(() => { if (live) { setOpen(true); setReady(true) } })
    return () => { live = false }
  }, [])
  const savings = simplified ? simplifySavings({ ...ledgerOf(detail), payments: detail.payments, nets: detail.nets }) : null
  const money = formatMoney(SIMPLIFY_EXAMPLE.minor, detail.currency)
  const dismiss = () => { setOpen(false); void AsyncStorage.setItem(KEY, 'seen') }

  return (
    <View style={s.wrap} testID="simplify-card">
      <View style={s.head}>
        <Text style={s.kicker}>{simplified ? 'Simplified debts' : 'Direct debts'}</Text>
        {ready && !open && (
          <Pressable onPress={() => setOpen(true)} accessibilityRole="button" accessibilityLabel={SIMPLIFY_COPY.reopen} testID="simplify-how">
            <Text style={s.link}>{SIMPLIFY_COPY.reopen}</Text>
          </Pressable>
        )}
      </View>
      {open && (
        <View style={s.card} testID="simplify-explain">
          <Text style={s.title} accessibilityRole="header">{SIMPLIFY_COPY.title}</Text>
          <Text style={s.lead}>{SIMPLIFY_COPY.lead}</Text>
          <View style={s.example}>
            <Text style={s.exLine}>{SIMPLIFY_COPY.beforeLabel}: Ana → Ben {money}, Ben → Cleo {money}</Text>
            <Text style={s.exLine}>{SIMPLIFY_COPY.afterLabel}: Ana → Cleo {money}</Text>
            <Text style={s.outcome}>{SIMPLIFY_EXAMPLE.outcome}</Text>
          </View>
          <Text style={[s.promise, { paddingRight: 132 }]}>{SIMPLIFY_COPY.promise}</Text>
          {savings && <Text style={s.savings} testID="simplify-savings">{savingsText(savings)}</Text>}
          <Pressable style={s.done} onPress={dismiss} accessibilityRole="button" testID="simplify-got-it">
            <Text style={s.doneText}>{SIMPLIFY_COPY.done}</Text>
          </Pressable>
        </View>
      )}
      {onToggle && (
        <Pressable style={s.toggle} onPress={onToggle} disabled={busy} accessibilityRole="button" accessibilityState={{ disabled: !!busy }} testID="simplify-toggle">
          <Text style={s.toggleText}>{busy ? 'Updating…' : simplified ? 'Show direct debts' : 'Simplify debts'}</Text>
        </Pressable>
      )}
    </View>
  )
}

const s = StyleSheet.create({
  wrap: { marginTop: 4, marginBottom: 88 },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginHorizontal: 4, marginTop: 14, marginBottom: 8 },
  kicker: { fontSize: 12, fontWeight: '800', letterSpacing: 1.1, textTransform: 'uppercase', color: T.muted },
  link: { color: T.teal, fontWeight: '800', fontSize: 13 },
  card: { backgroundColor: T.soft, borderWidth: 1, borderColor: T.mint, borderRadius: 20, padding: 14, gap: 6 },
  title: { fontSize: 17, fontWeight: '900', color: T.ink, letterSpacing: -0.3 },
  lead: { fontSize: 14, lineHeight: 20, color: T.body, fontWeight: '500' },
  example: { backgroundColor: T.card, borderRadius: 14, padding: 12, marginTop: 4 },
  exLabel: { fontSize: 11, fontWeight: '800', letterSpacing: 0.8, textTransform: 'uppercase', color: T.muted },
  exLine: { fontSize: 15, fontWeight: '800', color: T.ink, marginTop: 3, fontVariant: ['tabular-nums'] },
  outcome: { fontSize: 13, color: T.body, fontWeight: '600', marginTop: 8 },
  promise: { fontSize: 14, lineHeight: 20, color: T.ink, fontWeight: '700' },
  savings: { fontSize: 13.5, color: T.teal, fontWeight: '800' },
  done: { alignSelf: 'flex-start', minHeight: 44, justifyContent: 'center', paddingHorizontal: 4 },
  doneText: { color: T.teal, fontWeight: '900', fontSize: 15 },
  toggle: { alignSelf: 'flex-start', minHeight: 44, justifyContent: 'center', marginTop: 4, paddingHorizontal: 4 },
  toggleText: { color: T.teal, fontWeight: '800', fontSize: 14 },
})
