import { formatMoney } from '@divvy/domain'
import { Fragment, type ReactNode } from 'react'
import { Platform, Pressable, Text, View } from 'react-native'
import Svg, { Circle, Defs, LinearGradient, Path, Polygon, Rect, Stop, Text as SvgText } from 'react-native-svg'
import { useTheme } from '../theme/ThemeProvider'

export type FlowMember = { id: string; name: string }
export type FlowEdge = { fromId: string; toId: string; minor: number }

function initialOf(name: string) {
  return (name.trim().charAt(0) || '?').toUpperCase()
}

const SVG_FONT = Platform.OS === 'web'
  ? 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif'
  : 'System'

/** Left-to-right “who pays whom” diagram. Each row is a 44pt tap target that opens Settle up. */
export function DebtFlow({ members, edges, youId, currency, onSelect, children }: {
  members: FlowMember[]
  edges: FlowEdge[]
  youId: string
  currency: string
  onSelect: (edge: FlowEdge) => void
  children?: ReactNode
}) {
  const { tokens: D, ui: T } = useTheme()
  const nameOf = (id: string) => members.find((m) => m.id === id)?.name ?? 'Someone'
  if (edges.length === 0) {
    return (
      <View style={{ paddingVertical: 18, paddingHorizontal: 16, borderRadius: 18, backgroundColor: D.owedBg, borderWidth: 1, borderColor: `${D.owedGreen}44` }} testID="debt-flow-empty">
        <Text style={{ color: D.owedGreen, fontWeight: '700', fontSize: 15, textAlign: 'center' }}>All settled up</Text>
        <Text style={{ color: T.muted, fontSize: 13, marginTop: 4, textAlign: 'center' }}>No payments needed right now.</Text>
      </View>
    )
  }
  const rowH = 54
  const svgH = Math.max(96, edges.length * rowH + 16)
  return (
    <View style={{ backgroundColor: T.card, borderWidth: 1, borderColor: T.line, borderRadius: 20, paddingTop: 14, paddingHorizontal: 12, paddingBottom: 10 }} testID="debt-flow">
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 4, paddingBottom: 10 }}>
        <Text style={{ fontSize: 11, fontWeight: '700', letterSpacing: 0.8, color: T.muted, textTransform: 'uppercase', fontFamily: SVG_FONT }}>Who pays whom · Simplified</Text>
        <Text style={{ fontSize: 11, color: T.teal, fontWeight: '600', fontFamily: SVG_FONT }}>Tap any flow to settle</Text>
      </View>
      <View>
        <Svg width="100%" height={svgH} viewBox={`0 0 334 ${svgH}`} accessibilityRole="image" accessibilityLabel="Simplified debt payment flow diagram">
          <Defs>
            <LinearGradient id="divvyFlowGrad" x1="0%" y1="0%" x2="100%" y2="0%">
              <Stop offset="0%" stopColor={D.oweCoral} stopOpacity="0.85" />
              <Stop offset="55%" stopColor={D.tealGlow} stopOpacity="0.95" />
              <Stop offset="100%" stopColor={D.owedGreen} stopOpacity="0.95" />
            </LinearGradient>
          </Defs>
          {edges.map((edge, idx) => {
            const y = 30 + idx * rowH
            const youPay = edge.fromId === youId
            const youGet = edge.toId === youId
            const stroke = youPay ? 'url(#divvyFlowGrad)' : youGet ? D.owedGreen : D.inkSecondary
            const from = nameOf(edge.fromId)
            const to = nameOf(edge.toId)
            return (
              <Fragment key={`${edge.fromId}-${edge.toId}`}>
                <Rect x={0} y={y - 22} width={334} height={44} rx={14} fill={youPay ? 'rgba(45, 212, 191, 0.08)' : 'rgba(255,255,255,0.025)'} stroke={youPay ? D.borderGlow : D.borderSubtle} strokeWidth={1} />
                <Circle cx={24} cy={y} r={14} fill={`${D.tealGlow}28`} stroke={D.tealGlow} strokeWidth={1.3} />
                <SvgText x={24} y={y + 4} textAnchor="middle" fill={D.inkPrimary} fontSize={11} fontWeight="700" fontFamily={SVG_FONT}>{initialOf(from)}</SvgText>
                <SvgText x={46} y={y + 4} fill={D.inkPrimary} fontSize={13} fontWeight={youPay ? '700' : '500'} fontFamily={SVG_FONT}>{from.length > 8 ? `${from.slice(0, 7)}…` : from}</SvgText>
                <Path d={`M 94 ${y} C 122 ${y}, 130 ${y}, 158 ${y}`} fill="none" stroke={stroke} strokeWidth={youPay ? 2.4 : 1.7} strokeDasharray={youPay ? undefined : '4 3'} />
                <Polygon points={`162,${y} 154,${y - 4} 154,${y + 4}`} fill={youPay ? D.tealGlow : youGet ? D.owedGreen : D.inkSecondary} />
                <Circle cx={182} cy={y} r={14} fill={`${D.owedGreen}28`} stroke={D.owedGreen} strokeWidth={1.3} />
                <SvgText x={182} y={y + 4} textAnchor="middle" fill={D.inkPrimary} fontSize={11} fontWeight="700" fontFamily={SVG_FONT}>{initialOf(to)}</SvgText>
                <SvgText x={204} y={y + 4} fill={D.inkPrimary} fontSize={13} fontWeight={youGet ? '700' : '500'} fontFamily={SVG_FONT}>{to.length > 8 ? `${to.slice(0, 7)}…` : to}</SvgText>
                <SvgText x={322} y={y + 5} textAnchor="end" fill={youPay ? D.oweCoral : youGet ? D.owedGreen : D.inkPrimary} fontSize={14} fontWeight="700" fontFamily={SVG_FONT}>{formatMoney(edge.minor, currency)}</SvgText>
              </Fragment>
            )
          })}
        </Svg>
        {edges.map((edge, idx) => {
          const from = nameOf(edge.fromId)
          const to = nameOf(edge.toId)
          const words = edge.fromId === youId ? `You owe ${to}` : edge.toId === youId ? `${from} owes you` : `${from} pays ${to}`
          return (
            <Pressable
              key={`hit-${edge.fromId}-${edge.toId}`}
              onPress={() => onSelect(edge)}
              accessibilityRole="button"
              accessibilityLabel={`${words} ${formatMoney(edge.minor, currency)}. Settle up`}
              testID={`debt-flow-${edge.fromId}-${edge.toId}`}
              style={{ position: 'absolute', left: 0, right: 0, top: 8 + idx * rowH, height: 44 }}
            />
          )
        })}
      </View>
      {children}
    </View>
  )
}
