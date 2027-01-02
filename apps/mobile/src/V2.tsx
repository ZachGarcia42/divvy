// Design v2 screens: Groups home, group view, Add-expense ink sheet, expense detail, settle up.
// Data logic stays in App.tsx (Ledger) and flows/*; these components only render and report taps.
import { EscapeLayer } from './useEscape'
import { exponentOf, formatMoney, parseMajor, searchCurrencies, type SplitMethod, type SplitSpec } from '@divvy/domain'
import { useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { ActivityIndicator, Modal, useWindowDimensions, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { adjustDisplay, adjustSign, adjustTyped, sanitizeAmountText, evaluate, groupedMajor, majorString, METHOD_LABELS, METHODS, newDraft, switchMethod, toggleAdjustSign, type Draft } from './flows/split'
import {
  breakdown, defaultPayment, groupByDate, historyLines, NEW_GROUP_CURRENCY, methodPhrase, monthDay, netTone, NET_WORDS, overallUsd, peopleCount, rowSubtitle,
  signedMoney, groupIcon, PICKER_EMOJIS, DEFAULT_EMOJI, updatedPhrase, yourPosition, type HistoryEntry,
} from './flows/view'
import { amountWidth } from './flows/amount'
import { symbolOf } from './flows/symbol'
import { canLoadMore, feedRow, feedView, groupFeedByDay, TONE_ICON, type FeedChip, type FeedEntry, type FeedSection, type FeedState, type FeedTone } from './flows/feed'
import { middleEllipsis } from './flows/composer'
import { Ionicons } from '@expo/vector-icons'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { SelectInput } from './SelectInput'
import { BottomSheet } from './BottomSheet'
import { DateChip } from './DatePicker'
import { dateToSave } from './flows/date'
import { amountPlaceholder, conversionLines, manualRateOrNull, rowOriginalText, RATE_DOWN_MESSAGE, rateLabel, rateSourceText, sheetMoney, type Quote } from './flows/fx'
import type { Expense, GroupDetail, Home, HomeGroup, PhotoInfo, Payment, Settlement } from './types'
import { KEEP_PHOTO, photoDirty, removeDraft, shownPhoto, type PhotoDraft, type PhotoUiError, type PickedPhoto, type ReceiptSource } from './flows/photo'
import { ReceiptCard, ReceiptRow, ReceiptSourceSheet, ReceiptViewer } from './Receipt'
import { PayNudge, PayRowsSection, paySummary } from './Pay'
import { SimplifyCard } from './SimplifyCard'
import { payRowsFor, type PayRow } from './flows/pay'
import type { PayHandles } from '@divvy/domain'
import { BlurView } from 'expo-blur'
import { registerThemeBinder, useTheme } from './theme/ThemeProvider'
import { DARK, uiFrom, type Ui } from './theme/tokens'
import { CountMoney } from './ui/CountUp'
import { DebtFlow } from './ui/DebtFlow'

export const T: Ui = { ...uiFrom(DARK) }
const AVATARS = () => T.avatar
const web = Platform.OS === 'web'
/** Web only: CSS `order`, so the DOM (keyboard) order can differ from the look. */
const ord = (n: number) => (web ? { order: n } : undefined) as object | undefined
// Web: a visible keyboard focus ring on every interactive control (buttons, links, inputs, anything tabbable). The inline
// `outlineStyle: none` on the inputs would hide it, hence !important. Drawn inside the box so clipping parents can't cut it.
const doc = (globalThis as unknown as { document?: { getElementById(id: string): unknown; createElement(tag: string): { id: string; textContent: string }; head: { appendChild(node: unknown): void } } }).document
if (web && doc && !doc.getElementById('divvy-focus-ring')) {
  const style = doc.createElement('style')
  style.id = 'divvy-focus-ring'
  style.textContent = `a:focus-visible, button:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible, [role="button"]:focus-visible, [role="tab"]:focus-visible, [role="checkbox"]:focus-visible, [role="link"]:focus-visible, [tabindex]:not([tabindex="-1"]):focus-visible { outline: 3px solid #2DD4BF !important; outline-offset: -3px !important; }` +
    /* Groups rows: match the row's corner radius and sit 2px outside so the ring does not touch "Settled up". */
    `[data-testid^="group-"]:focus-visible { outline: 3px solid #2DD4BF !important; outline-offset: 2px !important; border-radius: 12px !important; }` +
    `[data-testid="expense-amount"]:focus, [data-testid="expense-amount"]:focus-visible { outline: none !important; box-shadow: none !important; }`
  doc.head.appendChild(style)
}
const noOutline = (web ? { outlineStyle: 'none' } : {}) as object

export function Avatar({ name, index = 0, size = 34, deleted = false }: { name: string; index?: number; size?: number; deleted?: boolean }) {
  const grey = deleted || name.startsWith('Deleted user')
  const palette = AVATARS()
  const [bg, fg] = grey ? (T.name === 'dark' ? ['#243036', '#C5D4D2'] as const : ['#d5d8d6', '#3A524F'] as const) : palette[index % palette.length]!
  return (
    <View accessible={false} importantForAccessibility="no-hide-descendants" style={{ width: size, height: size, borderRadius: size * 0.34, backgroundColor: bg, alignItems: 'center', justifyContent: 'center' }}>
      <Text style={{ color: fg, fontWeight: '900', fontSize: size * 0.4 }}>{grey ? '' : (name.trim().charAt(0) || '?').toUpperCase()}</Text>
    </View>
  )
}

export const todayIso = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** Header icons: Ionicons vector glyphs (clean outlines, designed on a centred em box), sized to the button with no line-height or font padding so they sit in the middle of the circle. */
const ICONS: Record<string, { name: 'chevron-back' | 'share-outline' | 'create-outline' | 'time-outline'; testID: string }> = {
  '‹': { name: 'chevron-back', testID: 'icon-chevron' },
  '⇪': { name: 'share-outline', testID: 'icon-share' },
  '✎': { name: 'create-outline', testID: 'icon-edit' },
  '◷': { name: 'time-outline', testID: 'icon-clock' },
}
const ICON_SIZE = 24
void Ionicons.loadFont().catch(() => undefined) // start loading the icon font at import so the first header does not flash empty

function IconShape({ glyph }: { glyph: string }) {
  const icon = ICONS[glyph]
  if (!icon) return <Text style={k.ibText} accessible={false}>{glyph}</Text>
  return (
    <Ionicons name={icon.name} size={ICON_SIZE} color={T.ink} testID={icon.testID} accessible={false}
      style={{ width: ICON_SIZE, height: ICON_SIZE, lineHeight: ICON_SIZE, textAlign: 'center', textAlignVertical: 'center', includeFontPadding: false }} />
  )
}

function IconButton({ label, glyph, onPress, testID, compact }: { label: string; glyph: string; onPress: () => void; testID?: string; compact?: boolean }) {
  return (
    <Pressable style={[k.ib, compact && k.ibCompact]} onPress={onPress} hitSlop={compact ? { top: 0, bottom: 0, left: 2, right: 2 } : 4} accessibilityRole="button" accessibilityLabel={label} testID={testID}>
      <IconShape glyph={glyph} />
    </Pressable>
  )
}

export type Tab = 'groups' | 'activity' | 'account'
export function TabBar({ tab, onTab }: { tab: Tab; onTab: (tab: Tab) => void }) {
  useTheme()
  const item = (id: Tab, icon: 'people-outline' | 'pulse-outline' | 'person-outline', iconOn: 'people' | 'pulse' | 'person', label: string) => (
    <Pressable key={id} style={[k.tabItem, tab === id && k.tabItemOn]} onPress={() => onTab(id)} accessibilityRole="tab" accessibilityLabel={label} accessibilityState={{ selected: tab === id }} testID={`tab-${id}`}>
      <Ionicons name={tab === id ? iconOn : icon} size={22} color={tab === id ? T.teal : T.hint} accessible={false} />
      <Text style={[k.tabLabel, tab === id && k.tabOn]}>{label}</Text>
    </Pressable>
  )
  const insets = useSafeAreaInsets()
  return (
    <View style={[k.tabDockWrap, { paddingBottom: Math.max(12, insets.bottom) }]} pointerEvents="box-none">
      <BlurView intensity={28} tint={T.name === 'dark' ? 'dark' : 'light'} style={k.tabBar}>
        {item('groups', 'people-outline', 'people', 'Groups')}{item('activity', 'pulse-outline', 'pulse', 'Activity')}{item('account', 'person-outline', 'person', 'Account')}
      </BlurView>
    </View>
  )
}

function Eyebrow({ children }: { children: ReactNode }) { return <Text style={k.eye}>{children}</Text> }

// ───────────────────────── Groups home ─────────────────────────

export function GroupsHome({ home, onOpen, onCreate, onPaste, onJoinLink }: {
  home: Home; onOpen: (id: string) => void; onCreate: () => void; onPaste: () => void; onJoinLink?: ReactNode
}) {
  const groups = home.groups.filter((group) => !group.archived)
  const today = todayIso()
  const overall = overallUsd(home.groups)
  if (groups.length === 0) return <EmptyGroups onCreate={onCreate} onPaste={onPaste} />
  const tone = netTone(overall.net)
  useTheme()
  return (
    <>
      <View style={k.top}>
        <View style={k.grow}>
          <Text style={k.brandMark}>DIVVY</Text>
          <Text style={k.h1} accessibilityRole="header">Groups</Text>
        </View>
      </View>
      <View style={k.hero} testID="overall">
        <Text style={k.heroK}>Overall balance · across {overall.groupCount} {overall.groupCount === 1 ? 'group' : 'groups'}</Text>
        {overall.net === 0
          ? <Text style={k.heroV} testID="overall-net">$0.00</Text>
          : <CountMoney minor={overall.net} signed style={k.heroV} testID="overall-net" />}
        <View style={[k.pill, { backgroundColor: tone === 'owe' ? T.heroOweBg : T.heroOwedBg }]}>
          <Text style={[k.pillText, { color: tone === 'owe' ? T.heroOwe : tone === 'owed' ? T.heroOwed : T.heroInk }]}>
            {tone === 'owe' ? '↓ You owe net' : tone === 'owed' ? '↑ Owed to you net' : '✓ All settled'}
          </Text>
        </View>
        <View style={k.heroSplit}>
          <View style={k.heroCol}>
            <Text style={k.heroNote}>You owe</Text>
            <Text style={[k.amt, { color: T.heroOwe }]}>{formatMoney(overall.owe, 'USD')}</Text>
          </View>
          <View style={k.heroCol}>
            <Text style={k.heroNote}>Owed to you</Text>
            <Text style={[k.amt, { color: T.heroOwed }]}>{formatMoney(overall.owed, 'USD')}</Text>
          </View>
        </View>
        {overall.leftOut > 0 && <Text style={k.heroNote}>USD groups only. {overall.leftOut} in other currencies not counted.</Text>}
      </View>
      <Eyebrow>Your groups</Eyebrow>
      <View style={{ gap: 10 }}>
        {groups.map((group, i) => <GroupRow key={group.id} group={group} index={i} today={today} first={i === 0} onPress={() => onOpen(group.id)} />)}
      </View>
      <Pressable style={k.dashed} onPress={() => onCreate()} accessibilityRole="button" accessibilityLabel="Create a group" testID="create-group-card">
        <Text style={k.dashedText}>+  Create a group</Text>
      </Pressable>
      {onJoinLink}
    </>
  )
}

function GroupRow({ group, index, today, first, onPress }: { group: HomeGroup; index: number; today: string; first: boolean; onPress: () => void }) {
  const { emoji, title } = groupIcon(group)
  const tone = netTone(group.yourNetMinor)
  const count = group.members?.length
  const sub = [count ? peopleCount(count) : null, updatedPhrase(group.latest?.date, today)].filter(Boolean).join(' · ')
  const [bg] = AVATARS()[index % AVATARS().length]!
  return (
    <Pressable style={[k.card, k.groupRow, { minHeight: 78 }]} onPress={onPress} accessibilityRole="button" accessibilityLabel={`${title}, ${tone === 'settled' ? 'settled up' : `${NET_WORDS[tone]} ${formatMoney(Math.abs(group.yourNetMinor), group.currency)}`}`} testID={`group-${group.id}`}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <View style={[k.groupIcon, { backgroundColor: bg }]}><Text style={k.groupEmoji} accessible={false}>{emoji}</Text></View>
        <View style={k.grow}>
          <Text style={k.t} numberOfLines={1}>{title}</Text>
          <Text style={k.m} numberOfLines={1}>{sub}</Text>
        </View>
        <View style={k.right}>
          <Text style={[k.sm, tone === 'owed' ? k.pos : tone === 'owe' ? k.neg : k.zero]}>{tone === 'settled' ? 'Settled up' : tone === 'owe' ? 'You owe' : 'Owed to you'}</Text>
          <Text style={[k.amt, tone === 'owed' ? k.pos : tone === 'owe' ? k.neg : k.zero]}>
            {tone === 'settled' ? formatMoney(0, group.currency) : formatMoney(Math.abs(group.yourNetMinor), group.currency)}
          </Text>
        </View>
      </View>
    </Pressable>
  )
}

export function EmptyGroups({ onCreate, onPaste }: { onCreate: () => void; onPaste: () => void }) {
  return (
    <View style={k.empty} testID="no-groups">
      <View style={k.emptyArt}><Text style={k.emptyEmoji} accessible={false}>🧾</Text></View>
      <Text style={k.h1c} accessibilityRole="header">Split your first bill</Text>
      <Text style={k.emptyCopy}>Make a group for a trip, your home or a dinner, then add what each of you owes. Divvy keeps the running total.</Text>
      <Pressable style={k.btn} onPress={() => onCreate()} accessibilityRole="button" testID="empty-create"><Text style={k.btnText}>Create a group</Text></Pressable>
      <Pressable style={[k.btn, k.ghost]} onPress={onPaste} accessibilityRole="button" testID="empty-invite"><Text style={[k.btnText, { color: T.teal }]}>I have an invite link</Text></Pressable>
    </View>
  )
}

/** Search-and-pick list of currencies (ECB-published ones), for the Add sheet (dark) and New group (light). */
export function CurrencyPicker({ value, onPick, dark, prefix, pinned, tiles }: { value: string; onPick: (code: string) => void; dark?: boolean; prefix: string
  /** The group's currency, shown first with the group's name (the Add sheet's picker). */
  pinned?: { code: string; label: string }
  /** The v3 look (the Add sheet's picker): a symbol tile in front of each row, the code over the name, and sections. */
  tiles?: boolean }) {
  const [query, setQuery] = useState('')
  const found = useMemo(() => searchCurrencies(query), [query])
  const searching = query.trim() !== ''
  const top = pinned ? found.find((row) => row.code === pinned.code) : undefined
  // Sectioned only while not searching: the group's currency on its own, then every other one. A search is one plain list of matches.
  const sectioned = !!tiles && !!top && !searching
  const rows = top && !sectioned ? [top, ...found.filter((row) => row !== top)] : found.filter((row) => !(sectioned && row === top))
  const row = (item: (typeof found)[number]) => {
    const on = item.code === value
    const label = pinned && item.code === pinned.code ? ` · ${pinned.label}` : ''
    return tiles ? (
      <Pressable key={item.code} style={k.cpRowV3} onPress={() => onPick(item.code)} accessibilityRole="button" accessibilityState={{ selected: on }} accessibilityLabel={`${item.code}, ${item.name}${pinned && item.code === pinned.code ? `, ${pinned.label}` : ''}`} testID={`${prefix}-${item.code}`}>
        <View style={[k.cpTileV3, on && k.cpTileOn]} accessible={false}><Text style={[k.cpTileTextV3, on && { color: T.onTeal }]} numberOfLines={1} adjustsFontSizeToFit>{symbolOf(item.code)}</Text></View>
        <View style={k.grow}>
          <Text style={k.cpCodeV3}>{item.code}</Text>
          <Text style={k.cpNameV3} numberOfLines={1}>{item.name}{label}</Text>
        </View>
        {on && <Text style={k.cpTick} accessible={false}>✓</Text>}
      </Pressable>
    ) : (
      <Pressable key={item.code} style={k.cpRow} onPress={() => onPick(item.code)} accessibilityRole="button" accessibilityState={{ selected: on }} accessibilityLabel={`${item.code}, ${item.name}${pinned && item.code === pinned.code ? `, ${pinned.label}` : ''}`} testID={`${prefix}-${item.code}`}>
        <Text style={[k.cpCode, dark && { color: '#e6efe9' }]}>{item.code}</Text>
        <Text style={[k.cpName, dark && { color: '#b9c9c1' }]} numberOfLines={1}>{item.name}{label}</Text>
        <Text style={[k.cpCode, dark && { color: T.ok }]} accessible={false}>{on ? '✓' : ''}</Text>
      </Pressable>
    )
  }
  return (
    <View style={tiles ? k.cpBoxV3 : [k.cpBox, dark && k.cpBoxDark]} testID={`${prefix}-picker`}>
      <TextInput testID={`${prefix}-search`} value={query} onChangeText={setQuery} autoCapitalize="characters" autoCorrect={false} placeholder={tiles ? 'Search currency or code' : 'Search currency'} placeholderTextColor={dark ? '#ffffff59' : T.hint} style={[tiles ? k.cpSearchV3 : k.cpSearch, dark && k.cpSearchDark, noOutline]} accessibilityLabel="Search currency" />
      <ScrollView style={{ maxHeight: tiles ? 460 : 220 }} nestedScrollEnabled keyboardShouldPersistTaps="handled">
        {rows.length === 0 && !sectioned && <Text style={dark ? k.inkHint : k.m}>No currency matches “{query}”.</Text>}
        {sectioned && (
          <>
            <Text style={k.cpSection} accessibilityRole="header">Group currency</Text>
            {row(top!)}
            <Text style={k.cpSection} accessibilityRole="header">All currencies · ECB rates</Text>
          </>
        )}
        {rows.map(row)}
      </ScrollView>
    </View>
  )
}

export function CreateGroupSheet({ busy, error, onCreate, onClose }: {
  busy: boolean; error: string | null; onCreate: (name: string, currency: string, emoji: string) => void; onClose: () => void
}) {
  const [name, setName] = useState('')
  const [emoji, setEmoji] = useState<string>(DEFAULT_EMOJI)
  const [currency, setCurrency] = useState<string>(NEW_GROUP_CURRENCY)
  const [pickCurrency, setPickCurrency] = useState(false)
  const create = () => onCreate(name.trim(), currency, emoji)
  const valid = name.trim().length > 0 && name.trim().length <= 80
  return (
    <BottomSheet onClose={onClose} panelStyle={[k.lightSheet, web && k.sheetWeb]} pillColor="#14221c26" resizable testID="create-group-sheet">
      <ScrollView style={k.sheetScroll} contentContainerStyle={k.sheetScrollBody} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        <View style={k.sheetHeadL}>
          <Pressable onPress={onClose} accessibilityRole="button" testID="create-group-cancel"><Text style={k.lightCancel}>Cancel</Text></Pressable>
          <Text style={k.sheetTitleC} accessibilityRole="header">New group</Text>
          <View style={{ width: 52 }} />
        </View>
        <Text style={k.label}>Group name</Text>
        <TextInput testID="group-name" autoFocus value={name} onChangeText={setName} maxLength={80} placeholder="Tahoe weekend" placeholderTextColor={T.hint} style={[k.input, noOutline]} returnKeyType="done" onSubmitEditing={() => valid && !busy && create()} />
        <Text style={k.label}>Icon</Text>
        <View style={k.chips} testID="emoji-picker">
          {PICKER_EMOJIS.map((e) => (
            <Pressable key={e} style={[k.emojiCell, emoji === e && k.emojiOn]} onPress={() => setEmoji(e)} accessibilityRole="button" accessibilityLabel={`Icon ${e}`} accessibilityState={{ selected: emoji === e }} testID={`emoji-${e}`}>
              <Text style={{ fontSize: 20 }}>{e}</Text>
            </Pressable>
          ))}
        </View>
        <Text style={k.label}>Currency</Text>
        <Pressable style={k.curRow} onPress={() => setPickCurrency((v) => !v)} accessibilityRole="button" accessibilityState={{ expanded: pickCurrency }} accessibilityLabel={`Group currency, ${currency}`} testID="group-currency">
          <Text style={k.t}>{currency}</Text>
          <Text style={k.m}>{pickCurrency ? 'Choose one' : 'Balances and settle-up are in this currency'}</Text>
          <Text style={k.caret} accessible={false}>▾</Text>
        </Pressable>
        {pickCurrency && <CurrencyPicker value={currency} onPick={(code) => { setCurrency(code); setPickCurrency(false) }} prefix="group-currency" />}
        {error && <Text style={k.error} testID="create-group-error">{error}</Text>}
        <Text style={k.helper}>You'll get an invite link to share as soon as the group is created.</Text>
        <View style={{ marginTop: 'auto', paddingTop: 8 }}>
          <Pressable style={[k.btn, (!valid || busy) && k.btnOff]} disabled={!valid || busy} onPress={create} accessibilityRole="button" accessibilityState={{ disabled: !valid || busy, busy }} testID="create-group-save">
            <Text style={k.btnText}>{busy ? 'Creating…' : 'Create group'}</Text>
          </Pressable>
        </View>
      </ScrollView>
    </BottomSheet>
  )
}

export function SwitcherSheet({ groups, currentId, onPick, onAll, onClose }: {
  groups: HomeGroup[]; currentId: string | null; onPick: (id: string) => void; onAll: () => void; onClose: () => void
}) {
  return (
    <BottomSheet onClose={onClose} panelStyle={[k.lightSheet, web && k.sheetWeb]} pillColor="#14221c26" testID="switcher">
      <View style={{ gap: 10 }}>
        <Text style={k.sheetTitle} accessibilityRole="header">Switch group</Text>
        <ScrollView style={{ maxHeight: 360 }}>
          {groups.filter((g) => !g.archived).map((group, i) => {
            const { emoji, title } = groupIcon(group)
            const tone = netTone(group.yourNetMinor)
            return (
              <Pressable key={group.id} style={[k.row, i > 0 && k.rowLine]} onPress={() => onPick(group.id)} accessibilityRole="button" accessibilityState={{ selected: group.id === currentId }} accessibilityLabel={`${title} group`} testID={`switch-${group.id}`}>
                <Text style={k.groupEmojiSm} accessible={false}>{emoji}</Text>
                <Text style={[k.t, k.grow]} numberOfLines={1}>{title}</Text>
                <Text style={[k.amt, tone === 'owed' ? k.pos : tone === 'owe' ? k.neg : k.zero]}>{tone === 'settled' ? 'Settled' : formatMoney(Math.abs(group.yourNetMinor), group.currency)}</Text>
                <Text style={k.check} accessible={false}>{group.id === currentId ? '✓' : ''}</Text>
              </Pressable>
            )
          })}
        </ScrollView>
        <Pressable style={[k.btn, k.ghost]} onPress={onAll} accessibilityRole="button" testID="switch-all"><Text style={[k.btnText, { color: T.teal }]}>All groups</Text></Pressable>
      </View>
    </BottomSheet>
  )
}

// ───────────────────────── Activity ─────────────────────────

/** Tile colours per tone: teal, neutral and red only. `solid` fills the tile (payments, the one event that matters most); `border` is the white undo tile. */
function toneStyle(): Record<FeedTone, { bg: string; fg: string; border?: string }> {
  return {
    add: { bg: T.soft, fg: T.teal },
    edit: { bg: T.elevated, fg: T.ink },
    delete: { bg: T.redS, fg: T.red },
    settle: { bg: T.cta, fg: T.onTeal },
    undo: { bg: T.card, fg: T.muted, border: T.line },
    move: { bg: T.elevated, fg: T.ink },
    photo: { bg: T.elevated, fg: T.ink },
  }
}
type IconName = ComponentProps<typeof Ionicons>['name']
const ROW_MIN = 64

function FeedSkeleton() {
  const block = (w: number | `${number}%`, h: number, extra?: object) => <View style={[k.skel, { width: w, height: h }, extra]} />
  const row = (i: number) => (
    <View key={i} style={[k.feedRow, i > 0 && k.rowLine]}>
      {block(36, 36, { borderRadius: 12 })}
      <View style={k.grow}>{block('70%', 14)}{block('45%', 11, { marginTop: 8 })}</View>
      {block(52, 16)}
    </View>
  )
  return (
    <View testID="activity-loading" accessible accessibilityLabel="Loading activity" accessibilityLiveRegion="polite">
      {[2, 3].map((n, section) => (
        <View key={section}>
          <View style={[k.skel, { width: 120, height: 11, marginTop: 20, marginBottom: 8, marginLeft: 4 }]} />
          <View style={k.feedCard}>{Array.from({ length: n }, (_, i) => row(i))}</View>
        </View>
      ))}
    </View>
  )
}

function FeedMessage({ icon, tone, title, body, action, onAction, testID, actionTestID }: {
  icon: IconName; tone: 'teal' | 'red'; title: string; body: string; action: string; onAction: () => void; testID: string; actionTestID: string
}) {
  const red = tone === 'red'
  return (
    <View style={[k.feedMsg, red && k.feedMsgCard]} testID={testID} accessibilityLiveRegion="polite">
      <View style={[k.feedMsgIcon, red ? { backgroundColor: T.redS, borderColor: '#f3d6da' } : { backgroundColor: T.soft, borderColor: T.mint }]}>
        <Ionicons name={icon} size={30} color={red ? T.red : T.teal} accessible={false} />
      </View>
      <Text style={k.feedMsgTitle} accessibilityRole="header">{title}</Text>
      <Text style={k.feedMsgBody}>{body}</Text>
      <Pressable style={[k.btn, k.ghost, { marginTop: 18, minHeight: 46, paddingVertical: 12, alignSelf: 'stretch' }]} onPress={onAction} accessibilityRole="button" testID={actionTestID}>
        <Text style={[k.btnText, { color: T.teal, fontSize: 15 }]}>{action}</Text>
      </Pressable>
    </View>
  )
}

/**
 * The Activity feed: who did what, how much, and when, newest first, a page at a time. Three shapes:
 *  - `group` set: one group's own feed (opened from the group), a back arrow and the group as a chip;
 *  - `chips` set, `filter` null: all your groups, split into one section per group (the group with the latest activity first);
 *  - `chips` set, `filter` a group id: only that group, by day. The chips row on top switches between them.
 * Paging is by scrolling (App watches the scroll position); the states are skeleton rows, a friendly error, and an empty state with a button.
 */
export function ActivityScreen({ group, feed, youId, today, chips, filter = null, sections = [], flat = false, onFilter, onSeeAll, onSectionMore, onSectionLess, onBack, onOpen, onMore, onRetry, onEmptyAction }: {
  group?: { emoji: string; title: string }; feed: FeedState; youId: string | null; today: string
  chips?: FeedChip[]; filter?: string | null; sections?: FeedSection[]; /** The All view as one plain feed (no sections to show). */ flat?: boolean; onFilter?: (id: string | null) => void; /** A section's "See all": narrows to that group like its chip, and Back returns to the All view. */ onSeeAll?: (id: string) => void; onSectionMore?: (id: string) => void; onSectionLess?: (id: string) => void
  onBack?: () => void; onOpen: (entry: FeedEntry) => void; onMore: () => void; onRetry: () => void; onEmptyAction: () => void
}) {
  const view = feedView(feed)
  const showChips = !group && !!chips && chips.length > 1 && !!onFilter
  const sectioned = false
  const filtered = !group && filter !== null
  const chipRef = useRef<ScrollView>(null)
  const chipWidth = useRef<Record<string, number>>({})
  const chipScroll = useRef({ x: 0, w: 0, placed: false })
  const pickedKey = filter ?? 'all'
  // The picked chip is always in view: when the filter changes (a chip, "See all", or coming back to a filter already set) the row scrolls just far enough to show it.
  const reveal = (key: string) => {
    // Where a chip sits is worked out from the widths of the chips before it: onLayout only reports when a size changes, so a chip that was merely pushed along by a new one would still carry its old x.
    const edge = 18, gap = 8
    const order = (chips ?? []).map((chip) => chip.id ?? 'all')
    const at = order.includes(key) && order.every((chipKey) => chipWidth.current[chipKey] !== undefined)
      ? { x: edge + order.slice(0, order.indexOf(key)).reduce((sum, chipKey) => sum + chipWidth.current[chipKey]! + gap, 0), w: chipWidth.current[key]! }
      : null
    const view = chipScroll.current
    if (!at || view.w === 0) return
    const target = at.x < view.x + edge ? Math.max(0, at.x - edge) : at.x + at.w > view.x + view.w - edge ? at.x + at.w - view.w + edge : null
    if (target === null) { view.placed = true; return }
    chipRef.current?.scrollTo({ x: target, animated: view.placed })
    view.x = target; view.placed = true
  }
  useEffect(() => { reveal(pickedKey) }, [pickedKey, chips?.length])
  const days = sectioned ? [] : groupFeedByDay(feed.items, today)
  const chosen = filtered ? chips?.find((chip) => chip.id === filter) : undefined
  return (
    <>
      <View style={k.top}>
        {onBack ? <IconButton label="Back to the group" glyph="‹" onPress={onBack} testID="back-from-activity" /> : null}
        <Text style={[k.h1, k.grow]} accessibilityRole="header" numberOfLines={1}>Activity</Text>
      </View>
      {group ? (
        <View style={k.feedChip} testID="activity-group-chip"><Text style={k.groupEmojiSm} accessible={false}>{group.emoji}</Text><Text style={k.feedChipText} numberOfLines={1}>{group.title}</Text></View>
      ) : (
        <Text style={[k.m, { marginHorizontal: 4, marginBottom: 2 }]}>
          {chosen ? `Everything that happened in ${chosen.title}, newest first.` : 'Everything that happened in your groups, newest first.'}
        </Text>
      )}
      {showChips && (
        <ScrollView ref={chipRef} horizontal showsHorizontalScrollIndicator={false} style={k.chipScroll} scrollEventThrottle={16}
          onLayout={(e) => { chipScroll.current.w = e.nativeEvent.layout.width; reveal(pickedKey) }} onScroll={(e) => { chipScroll.current.x = e.nativeEvent.contentOffset.x }} contentContainerStyle={k.chipRow} accessibilityRole="tablist" testID="activity-filter">
          {chips!.map((chip) => {
            const on = chip.id === filter
            return (
              <Pressable key={chip.id ?? 'all'} onPress={() => onFilter!(chip.id)} accessibilityRole="tab" accessibilityState={{ selected: on }} aria-selected={on}
                accessibilityLabel={chip.id === null ? 'All groups' : `${chip.title} only`} testID={`activity-chip-${chip.id ?? 'all'}`}
                onLayout={(e) => { const key = chip.id ?? 'all'; chipWidth.current[key] = e.nativeEvent.layout.width; if (key === pickedKey) reveal(key) }}
                style={[k.filterChip, on && k.filterChipOn]}>
                {chip.emoji ? <Text style={k.groupEmojiSm} accessible={false}>{chip.emoji}</Text> : null}
                <Text style={[k.filterChipText, on && k.filterChipTextOn]} numberOfLines={1}>{chip.title}</Text>
              </Pressable>
            )
          })}
        </ScrollView>
      )}
      {view === 'loading' && <FeedSkeleton />}
      {view === 'error' && (
        <View style={{ marginTop: 14 }}>
          <FeedMessage icon="alert-circle-outline" tone="red" title="Couldn’t load activity" body="Check your connection and try again." action="Try again" onAction={onRetry} testID="activity-error" actionTestID="activity-retry" />
        </View>
      )}
      {view === 'empty' && (
        <FeedMessage
          icon="time-outline" tone="teal" title={filtered ? 'Nothing’s happened here yet' : 'Nothing’s happened yet'} testID="activity-empty" actionTestID="activity-empty-action"
          body={group || filtered ? 'Add an expense and it shows up here.' : 'Adds, edits, deletes and payments from all your groups show up here as they happen.'}
          action={group ? 'Add expense' : filtered ? 'Open group' : 'Go to Groups'} onAction={onEmptyAction} />
      )}
      {(sectioned ? sections : []).map((section) => <FeedSectionView key={section.group.id} section={section} youId={youId} today={today} onOpen={onOpen} onMore={onSectionMore} onLess={onSectionLess} onSeeAll={onSeeAll ?? onFilter} />)}
      {days.map((day) => (
        <View key={day.day || 'unknown'}>
          <Text style={k.date} accessibilityRole="header">{day.heading}</Text>
          <View style={k.feedCard}>
            {day.items.map((entry, i) => <FeedRowView key={entry.id} entry={entry} first={i === 0} youId={youId} today={today} showGroup={!group && !filtered} onOpen={onOpen} />)}
          </View>
        </View>
      ))}
      {feed.loadingMore && <ActivityIndicator style={{ marginTop: 16 }} color={T.teal} accessibilityLabel="Loading older activity" testID="activity-loading-more" />}
      {view === 'list' && feed.error !== null && canLoadMore(feed) && (
        <Pressable style={[k.btn, k.ghost, { marginTop: 16, minHeight: 46, paddingVertical: 12 }]} onPress={onMore} accessibilityRole="button" testID="activity-more">
          <Text style={[k.btnText, { color: T.teal, fontSize: 15 }]}>Show older</Text>
        </Pressable>
      )}
      {feed.loaded && feed.items.length > 0 && feed.nextCursor === null && feed.error === null && <Text style={[k.m, { textAlign: 'center', marginTop: 16, color: T.hint }]} testID="activity-end">That’s everything.</Text>}
    </>
  )
}

/** One group's section on the all-groups feed: the group's name with "See all (N)", its newest few entries, and "Show N more" / "Show less". */
function FeedSectionView({ section, youId, today, onOpen, onMore, onLess, onSeeAll }: {
  section: FeedSection; youId: string | null; today: string; onOpen: (entry: FeedEntry) => void
  onMore?: (id: string) => void; onLess?: (id: string) => void; onSeeAll?: (id: string) => void
}) {
  const icon = groupIcon(section.group)
  const id = section.group.id
  const more = section.hidden > 0 && !!onMore
  const less = section.expanded && !!onLess
  const moreText = section.failed ? 'Couldn’t load. Try again' : section.loadingMore ? 'Loading…' : `Show ${section.hidden} more`
  return (
    <View testID={`activity-section-${id}`}>
      <View style={k.sectionHead}>
        <View style={k.sectionName}>
          {icon.emoji ? <Text style={k.groupEmojiSm} accessible={false}>{icon.emoji}</Text> : null}
          <Text style={k.sectionTitle} numberOfLines={1} accessibilityRole="header">{icon.title}</Text>
        </View>
        {onSeeAll && (
          <Pressable onPress={() => onSeeAll(id)} accessibilityRole="button" accessibilityLabel={`See all ${section.total} ${section.total === 1 ? 'entry' : 'entries'} in ${icon.title}`} testID={`activity-seeall-${id}`} style={k.seeAll} hitSlop={6}>
            <Text style={k.seeAllText}>{`See all (${section.total})`}</Text>
            <Ionicons name="chevron-forward" size={14} color={T.teal} accessible={false} />
          </Pressable>
        )}
      </View>
      <View style={k.feedCard}>
        {section.shown.map((entry, i) => <FeedRowView key={entry.id} entry={entry} first={i === 0} youId={youId} today={today} showGroup={false} showDay onOpen={onOpen} />)}
        {(more || less) && (
          <View style={[k.sectionFoot, k.rowLine]}>
            {more && (
              <Pressable onPress={() => onMore!(id)} disabled={section.loadingMore} accessibilityRole="button" accessibilityState={{ busy: section.loadingMore }}
                accessibilityLabel={`Show ${section.hidden} more in ${icon.title}`} testID={`activity-section-more-${id}`} style={k.sectionMore}>
                <Text style={k.sectionMoreText}>{moreText}</Text>
                {!section.loadingMore && <Ionicons name="chevron-down" size={16} color={T.teal} accessible={false} />}
              </Pressable>
            )}
            {less && (
              <Pressable onPress={() => onLess!(id)} accessibilityRole="button" accessibilityState={{ expanded: true }}
                accessibilityLabel={`Show fewer in ${icon.title}`} testID={`activity-section-less-${id}`} style={k.sectionMore}>
                <Text style={k.sectionMoreText}>Show less</Text>
                <Ionicons name="chevron-up" size={16} color={T.teal} accessible={false} />
              </Pressable>
            )}
          </View>
        )}
      </View>
    </View>
  )
}

function FeedRowView({ entry, first, youId, today, showGroup, showDay, onOpen }: { entry: FeedEntry; first: boolean; youId: string | null; today: string; showGroup: boolean; showDay?: boolean; onOpen: (entry: FeedEntry) => void }) {
  const row = feedRow(entry, youId, { showGroup, showDay, today })
  const tone = toneStyle()[row.tone]
  return (
    <Pressable style={[k.feedRow, !first && k.rowLine]} onPress={() => onOpen(entry)} accessibilityRole="button" accessibilityLabel={row.label} testID={`feed-${entry.id}`}>
      <View style={[k.feedTile, { backgroundColor: tone.bg }, tone.border ? { borderWidth: 1.5, borderColor: tone.border } : null]} accessible={false}>
        <Ionicons name={row.icon as IconName} size={19} color={tone.fg} accessible={false} testID={`feed-icon-${row.icon}`} />
      </View>
      <View style={k.grow}>
        <Text style={k.feedTitle} numberOfLines={2}>
          {row.segments.map((part, i) => (
            <Text key={i} style={part.style === 'plain' ? k.feedVerb : [k.feedStrong, part.style === 'label' && row.struckLabel && k.struck]}>{part.text}</Text>
          ))}
        </Text>
        {row.details.map((line) => <Text key={line} style={k.feedDetail}>{line}</Text>)}
        <Text style={k.feedMeta} numberOfLines={1}>{row.meta}</Text>
      </View>
      {row.amount && (
        <View style={k.feedAmtCol}>
          <Text style={[k.feedAmt, row.struckAmount && k.struckAmt]} testID={`feed-amount-${entry.id}`}>{row.amount}</Text>
          {row.originalAmount && <Text style={k.feedOrig} testID={`feed-original-${entry.id}`}>{row.originalAmount}</Text>}
          {row.previousAmount && <Text style={k.feedWas} testID={`feed-was-${entry.id}`}>{row.previousAmount}</Text>}
        </View>
      )}
    </Pressable>
  )
}

/** A deleted expense, read only: what it was and a Restore button. Built from the feed row, since deleted expenses are not in the group's list. */
export function DeletedExpense({ entry, youId, timeText, busy, onBack, onRestore }: {
  entry: FeedEntry; youId: string | null; timeText: (iso: string) => string; busy: boolean; onBack: () => void; onRestore: () => void
}) {
  const label = entry.target.label.trim() || 'Expense'
  const { emoji, title } = groupIcon({ name: entry.group.name, emoji: entry.group.emoji })
  const who = entry.actor.id && entry.actor.id === youId ? 'You' : entry.actor.name?.trim() || 'Someone'
  return (
    <>
      <View style={k.top}>
        <IconButton label="Back" glyph="‹" onPress={onBack} testID="back-from-deleted" />
        <Text style={k.topTitle} accessibilityRole="header">Deleted expense</Text>
        <View style={{ width: 44 }} />
      </View>
      <View style={[k.card, { alignItems: 'center', gap: 4 }]} testID="deleted-header">
        <View style={[k.expIcon, { width: 52, height: 52, borderRadius: 16, backgroundColor: T.redS }]}><Ionicons name="trash-outline" size={24} color={T.red} accessible={false} /></View>
        <Text style={[k.detailTitle, k.struck]}>{label}</Text>
        {entry.amountMinor !== null && <Text style={[k.detailAmt, k.struckAmt]} testID="deleted-total">{formatMoney(entry.amountMinor, entry.currency)}</Text>}
        <Text style={k.m}>{emoji} {title}</Text>
        <Text style={[k.m, { textAlign: 'center', marginTop: 6 }]}>This expense was deleted. It no longer counts toward balances. Restore it to bring it back as it was.</Text>
        <Text style={[k.m, { color: T.hint }]}>{`${who} ${entry.kind === 'expense.deleted' ? 'deleted it' : 'last changed it'} · ${timeText(entry.at)}`}</Text>
      </View>
      <Pressable style={[k.btn, { marginTop: 14, minHeight: 50 }, busy && { opacity: 0.6 }]} disabled={busy} onPress={onRestore} accessibilityRole="button" accessibilityLabel="Restore expense" testID="restore-deleted">
        <Text style={k.btnText}>{busy ? 'Restoring…' : 'Restore'}</Text>
      </Pressable>
    </>
  )
}

export function AccountScreen({ name, email, pay, onEditName, onPayNames, onSignOut, onDeleteAccount }: { name: string; email?: string | null; pay?: PayHandles; onEditName: () => void; onPayNames?: () => void; onSignOut: () => void; onDeleteAccount?: () => void }) {
  const { name: theme, setTheme } = useTheme()
  return (
    <>
      <View style={k.top}>
        <View>
          <Text style={k.brandMark}>SETTINGS</Text>
          <Text style={k.h1} accessibilityRole="header">Account</Text>
        </View>
      </View>
      <View style={k.card}>
        <Pressable style={k.row} onPress={onEditName} accessibilityRole="button" accessibilityLabel={`Your name, ${name}. Edit`} testID="name-chip">
          <Avatar name={name} size={42} />
          <View style={k.grow}><Text style={k.t}>{name}</Text><Text style={k.m}>{email ?? 'Friends see this name in every group'}</Text></View>
          <Ionicons name="create-outline" size={20} color={T.muted} accessible={false} />
        </Pressable>
        {onPayNames && (
          <Pressable style={[k.row, k.rowLine]} onPress={onPayNames} accessibilityRole="button" accessibilityLabel={`Payment names. ${paySummary(pay)}`} testID="pay-names-row">
            <View style={k.grow}><Text style={k.t}>Payment names</Text><Text style={k.m} testID="pay-names-summary">{paySummary(pay)}</Text></View>
            <Ionicons name="chevron-forward" size={18} color={T.muted} accessible={false} />
          </Pressable>
        )}
      </View>
      <Eyebrow>Appearance</Eyebrow>
      <View style={k.card} testID="theme-picker">
        <Text style={k.t}>Theme</Text>
        <Text style={k.m}>Dark is the default. Light stays available here.</Text>
        <View style={{ flexDirection: 'row', gap: 8, marginTop: 12 }}>
          {(['dark', 'light'] as const).map((choice) => {
            const on = theme === choice
            return (
              <Pressable key={choice} style={[k.filterChip, on && k.filterChipOn, { flex: 1, justifyContent: 'center' }]} onPress={() => setTheme(choice)} accessibilityRole="button" accessibilityState={{ selected: on }} accessibilityLabel={`${choice === 'dark' ? 'Dark' : 'Light'} theme`} testID={`theme-${choice}`}>
                <Text style={[k.filterChipText, on && k.filterChipTextOn]}>{choice === 'dark' ? 'Dark' : 'Light'}</Text>
              </Pressable>
            )
          })}
        </View>
      </View>
      <Pressable style={[k.btn, k.ghost, { marginTop: 16 }]} onPress={onSignOut} accessibilityRole="button" testID="sign-out"><Text style={[k.btnText, { color: T.red }]}>Sign out</Text></Pressable>
      {onDeleteAccount && (
        <Pressable style={[k.card, { marginTop: 28, backgroundColor: T.dangerBg, borderColor: T.red }]} onPress={onDeleteAccount} accessibilityRole="button" accessibilityLabel="Delete account" testID="delete-account-row">
          <Text style={[k.t, { color: T.red }]}>Delete account</Text>
        </Pressable>
      )}
    </>
  )
}

export function DeleteAccountScreen({ preview, warning, soloNotice, applePrompt, error, busy, onDelete, onCancel }: {
  preview: { appleLinked: boolean } | null
  warning: string | null
  soloNotice: string | null
  applePrompt: boolean
  error: string | null
  busy: boolean
  onDelete: () => void
  onCancel: () => void
}) {
  return (
    <>
      <View style={k.top}><Text style={k.h1} accessibilityRole="header">Delete your Divvy account?</Text></View>
      <View style={k.card}>
        <Text style={k.m}>Your sign-in, payment links and profile will be removed right away. In shared groups you'll show as ‘Deleted user’, and your expenses and settle-ups stay so no one else's balances change. This can't be undone.</Text>
        {warning && <Text style={[k.m, { marginTop: 12 }]} testID="delete-balance-warning">{warning}</Text>}
        {soloNotice && <Text style={[k.m, { marginTop: 12 }]} testID="delete-solo-notice">{soloNotice}</Text>}
        {(applePrompt || preview?.appleLinked) && <Text style={[k.m, { marginTop: 12 }]} testID="delete-apple-prompt">To finish, confirm with Apple one more time.</Text>}
        {error && <Text style={[k.m, { color: T.red, marginTop: 12 }]} testID="delete-account-error">{error}</Text>}
      </View>
      <Pressable style={[k.btn, { marginTop: 16, backgroundColor: T.red }, busy && { opacity: 0.6 }]} disabled={busy} onPress={onDelete} accessibilityRole="button" testID="confirm-delete-account">
        <Text style={k.btnText}>{busy ? 'Deleting…' : 'Delete account'}</Text>
      </Pressable>
      <Pressable style={[k.btn, k.ghost, { marginTop: 10 }]} disabled={busy} onPress={onCancel} accessibilityRole="button" testID="cancel-delete-account">
        <Text style={[k.btnText, { color: T.ink }]}>Cancel</Text>
      </Pressable>
    </>
  )
}

// ───────────────────────── Group view (read-only) ─────────────────────────

export function memberName(detail: GroupDetail, id: string, you = 'You') {
  if (id === detail.yourParticipantId) return you
  return detail.members.find((m) => m.id === id)?.name ?? 'Someone'
}

export function GroupView({ detail, today, banner, footer, onBack, onSwitcher, onShare, onOpenExpense, onSettle, onAdd, onActivity, onToggleSimplify, simplifyBusy }: {
  detail: GroupDetail; today: string; banner?: ReactNode; footer?: ReactNode; onActivity?: () => void
  onBack: () => void; onSwitcher: () => void; onShare: () => void; onOpenExpense: (id: string) => void; onSettle: () => void; onAdd: () => void
  onToggleSimplify?: () => void; simplifyBusy?: boolean
}) {
  const { emoji, title } = groupIcon(detail.group)
  const youNet = detail.nets.find((n) => n.participantId === detail.yourParticipantId)?.netMinor ?? 0
  const spend = detail.expenses.filter((e) => e.kind !== 'reimbursement').reduce((a, e) => a + e.settlementMinor, 0)
  const active = detail.members.filter((m) => !m.removed)
  const days = groupByDate(detail.expenses.map((e) => ({ ...e, payers: e.payers, shares: e.shares })), today)
  const payments = [...detail.payments].sort((a, b) => b.minor - a.minor)
  useTheme()
  const flowMembers = detail.members.filter((m) => !m.removed).map((m) => ({ id: m.id, name: memberName(detail, m.id) }))
  return (
    <>
      <View style={k.groupTop}>
        <IconButton compact label="Back to Groups" glyph="‹" onPress={onBack} testID="back-to-groups" />
        <Pressable style={k.titleChip} onPress={onSwitcher} accessibilityRole="button" accessibilityLabel={`${title}. Switch group`} testID="group-title-chip">
          <Text style={k.groupEmojiSm} accessible={false}>{emoji}</Text>
          <Text style={k.titleChipText} numberOfLines={1}>{title}</Text>
          <Text style={k.caret} accessible={false}>▾</Text>
        </Pressable>
        {onActivity && <IconButton compact label="Activity in this group" glyph="◷" onPress={onActivity} testID="group-activity" />}
        <IconButton compact label="Share group link" glyph="⇪" onPress={onShare} testID="share-group-link" />
        <Pressable style={[k.ib, k.ibCompact, { backgroundColor: T.cta, borderColor: T.cta }]} hitSlop={{ top: 0, bottom: 0, left: 2, right: 2 }} onPress={onAdd} accessibilityRole="button" accessibilityLabel="Add expense" testID="add-expense">
          <Text style={{ color: T.onTeal, fontSize: 24, fontWeight: '800', lineHeight: 26 }}>+</Text>
        </Pressable>
      </View>
      {banner}
      <View style={k.hero}>
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <View style={k.grow}>
            <Text style={k.heroK}>{youNet < 0 ? 'You owe in this group' : youNet > 0 ? 'Owed to you here' : 'Your balance'}</Text>
            {youNet === 0
              ? <Text style={k.heroV} testID="group-balance">Settled up</Text>
              : <CountMoney minor={Math.abs(youNet)} currency={detail.currency} style={[k.heroV, { color: youNet < 0 ? T.heroOwe : T.heroOwed }]} testID="group-balance" />}
            <Text style={k.heroS}>
              {youNet === 0 ? `Group spend ${formatMoney(spend, detail.currency)}` : `${youNet > 0 ? 'You are owed' : 'You owe'} · Group spend ${formatMoney(spend, detail.currency)}`}
            </Text>
          </View>
          {(payments.length > 0 || detail.settlements.length > 0) && (
            <Pressable style={[k.btn, { minHeight: 44, paddingVertical: 10, paddingHorizontal: 16, alignSelf: 'center' }]} onPress={onSettle} accessibilityRole="button" testID="settle-up">
              <Text style={k.btnText}>{payments.length > 0 ? 'Settle up' : 'See recorded payments'}</Text>
            </Pressable>
          )}
        </View>
      </View>
      <View style={{ marginTop: 14 }}>
        <DebtFlow members={flowMembers} edges={payments} youId={detail.yourParticipantId} currency={detail.currency} onSelect={() => onSettle()}>
          {payments.length > 0 && (
            <View style={{ marginTop: 8 }} testID="debt-rows">
              {payments.map((p, i) => (
                <Pressable key={`${p.fromId}-${p.toId}`} style={[k.row, i > 0 && k.rowLine, { paddingVertical: 8, minHeight: 44 }]} onPress={onSettle} accessibilityRole="button" accessibilityLabel={`${memberName(detail, p.fromId)} pays ${memberName(detail, p.toId)} ${formatMoney(p.minor, detail.currency)}`}>
                  <Avatar name={memberName(detail, p.fromId)} index={i} size={30} />
                  <Text style={[k.grow, k.payText]} numberOfLines={1}>{memberName(detail, p.fromId)} <Text style={k.arrow}>→</Text> {memberName(detail, p.toId)}</Text>
                  <Text style={k.amt}>{formatMoney(p.minor, detail.currency)}</Text>
                </Pressable>
              ))}
            </View>
          )}
        </DebtFlow>
        {payments.length === 0 && detail.expenses.length > 0 && <Text style={[k.m, { marginTop: 8, marginHorizontal: 4 }]}>Everyone is settled up.</Text>}
      </View>
      <SimplifyCard detail={detail} onToggle={onToggleSimplify} busy={simplifyBusy} />
      {detail.expenses.length === 0 && (
        <View style={[k.card, { marginTop: 14 }]}>
          <Text style={k.t}>No expenses yet</Text>
          <Text style={k.m}>{active.length < 2 ? 'Share the group link so a friend can join, then add the first expense.' : 'Tap Add expense to log the first one.'}</Text>
        </View>
      )}
      {days.map((day) => (
        <View key={day.date}>
          <Text style={k.date}>{day.heading}</Text>
          <View style={k.card}>
            {day.items.map((expense, i) => {
              const pos = yourPosition(expense, detail.yourParticipantId)
              const original = rowOriginalText(expense, detail.currency)
              return (
                <Pressable key={expense.id} style={[k.row, i > 0 && k.rowLine]} onPress={() => onOpenExpense(expense.id)} accessibilityRole="button" accessibilityLabel={`${expense.description || 'Expense'}, ${formatMoney(expense.settlementMinor, detail.currency)}${original ? `, ${original} total` : ''}`} testID={`expense-${expense.id}`}>
                  <View style={k.expIcon}><Text style={{ fontSize: 18 }} accessible={false}>🧾</Text></View>
                  <View style={k.grow}>
                    <Text style={k.t} numberOfLines={1}>{expense.description.trim() || 'Expense'}</Text>
                    <Text style={k.m} numberOfLines={2}>{rowSubtitle(expense, detail.yourParticipantId, detail.currency)}</Text>
                  </View>
                  <View style={k.right}>
                    {pos.kind === 'none' ? <Text style={[k.amt, k.zero]}>not involved</Text> : (
                      <>
                        <Text style={[k.amt, pos.kind === 'lent' ? k.pos : k.neg]}>{formatMoney(pos.minor, detail.currency)}</Text>
                        <Text style={k.sm}>you {pos.kind}</Text>
                      </>
                    )}
                    {original && <Text style={k.rowWas} testID={`expense-original-${expense.id}`} accessibilityLabel={`${original} total`}>{original}</Text>}
                  </View>
                </Pressable>
              )
            })}
          </View>
        </View>
      ))}
      {footer}
    </>
  )
}

export function Fab({ onPress }: { onPress: () => void }) {
  return <Pressable style={k.fab} onPress={onPress} accessibilityRole="button" accessibilityLabel="Add expense" testID="add-expense"><Text style={k.fabText}>+  Add expense</Text></Pressable>
}

export function InviteCard({ url, onShare }: { url: string | null; onShare: () => void }) {
  return (
    <View style={[k.card, { marginTop: 16 }]}>
      <Text style={k.t}>Group link</Text>
      <Text selectable numberOfLines={1} style={k.link} testID="group-link" accessibilityLabel={url ?? undefined}>{url ? middleEllipsis(url, 36) : 'Preparing a link…'}</Text>
      <Text style={k.m}>Anyone already signed in can open this.</Text>
      {url && <Pressable style={[k.btn, k.ghost, { marginTop: 10, paddingVertical: 12 }]} onPress={onShare} accessibilityRole="button" testID="share-group-link-card"><Text style={[k.btnText, { color: T.teal, fontSize: 15 }]}>Share</Text></Pressable>}
    </View>
  )
}

// ───────────────────────── Add / edit expense (ink sheet) ─────────────────────────

export type SheetInitial = { amountText: string; description: string; draft: Draft; payerId: string; date: string | null; currency?: string; quote?: Quote | null }
/** `minor` is in `currency` (the currency the expense was entered in); `manualRate` is set only when the rate was typed by hand. */
export type SheetSave = { description: string; minor: number; currency: string; manualRate: string | null; payerId: string; spec: SplitSpec; date: string | null; photo: PhotoDraft }
export type RateState = { state: 'idle' } | { state: 'loading' } | { state: 'ok'; quote: Quote } | { state: 'error' }

export function AddSheet({ members, youId, currency, groupName, initial, fetchRate, photo = null, photoSource = null, onClose, onSave, backRef }: {
  /** Browser Back (web): the host calls this to close the topmost layer of the sheet. */
  backRef?: { current: (() => void) | null }
  members: { id: string; name: string }[]; youId: string; currency: string; groupName: string
  /** The receipt already on the expense being edited, and where to fetch it from. */
  photo?: PhotoInfo | null; photoSource?: ReceiptSource | null
  initial: SheetInitial | null; fetchRate?: (from: string, date: string) => Promise<Quote>; onClose: () => void; onSave: (value: SheetSave) => Promise<void>
}) {
  const ids = useMemo(() => members.map((m) => m.id), [members])
  const nameOf = (id: string) => (id === youId ? 'You' : members.find((m) => m.id === id)?.name ?? 'Someone')
  const [amountText, setAmount] = useState(initial?.amountText ?? '')
  const [description, setDescription] = useState(initial?.description ?? '')
  const [draft, setDraft] = useState<Draft>(() => initial?.draft ?? newDraft(ids))
  const [payerId, setPayer] = useState(initial?.payerId ?? youId)
  const [today] = useState(() => todayIso())
  const [date, setDate] = useState<string>(initial?.date ?? today)
  const [pickPayer, setPickPayer] = useState(false)
  // `currency` is the group's. The expense itself can be in any currency; it is converted at the rate for its date.
  const [expCurrency, setExpCurrency] = useState(initial?.currency ?? currency)
  const [pickDate, setPickDate] = useState(false)
  const [pickCurrency, setPickCurrency] = useState(false)
  const [rateState, setRateState] = useState<RateState>({ state: 'idle' })
  const [manualText, setManualText] = useState<string | null>(null)
  const [rateAttempt, setRateAttempt] = useState(0)
  const foreign = expCurrency !== currency
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [focused, setFocused] = useState<string | null>(null)
  const [amountFocused, setAmountFocused] = useState(false)
  const [lastEdited, setLastEdited] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [photoDraft, setPhotoDraft] = useState<PhotoDraft>(KEEP_PHOTO)
  const [choosingPhoto, setChoosingPhoto] = useState(false)
  const [viewingPhoto, setViewingPhoto] = useState(false)
  const [photoError, setPhotoError] = useState<PhotoUiError | null>(null)
  const shown = shownPhoto(photo, photoDraft)
  const shownSource: ReceiptSource | null = shown.kind === 'new' ? { kind: 'local', uri: shown.photo.uri } : shown.kind === 'current' ? photoSource : null
  const photoChanged = photoDirty(photo, photoDraft)
  const byHand = manualText !== null
  const manualRate = byHand ? manualRateOrNull(manualText) : null
  const rate = foreign ? (byHand ? manualRate : rateState.state === 'ok' ? rateState.quote.rate : null) : null
  const money = useMemo(() => sheetMoney(amountText, expCurrency, currency, rate), [amountText, expCurrency, currency, rate])
  // The split works in the group currency, on the converted total; the rest of the sheet is unchanged.
  const splitText = foreign ? (money.converted === null ? '' : majorString(money.converted, currency)) : amountText
  const ev = useMemo(() => evaluate(draft, ids, splitText, currency, payerId, nameOf), [draft, ids, splitText, currency, payerId])
  const alone = ids.length < 2
  // With an amount typed but no rate yet, the button says what is missing instead of asking for an amount again.
  const rateCta = foreign && money.original !== null && money.converted === null && !money.error
    ? (manualText !== null ? 'Enter the rate to save' : rateState.state === 'error' ? 'Get the rate to save' : 'Getting the rate…')
    : null
  // No rate to convert with (the lookup failed): the split cannot be worked out, and the sheet says so instead of showing blanks.
  const rateMissing = foreign && !byHand && rateState.state === 'error' && money.original !== null && money.converted === null && !money.error
  const bar = rateMissing ? { tone: 'bad' as const, left: 'Needs a rate to split', right: 'Rate missing' } : ev.bar
  const canSave = ev.ok && !saving && !alone && money.original !== null && (!foreign || money.converted !== null)
  useEffect(() => {
    if (!foreign || byHand) { setRateState({ state: 'idle' }); return }
    if (initial?.quote && expCurrency === initial.currency && date === (initial.date ?? today)) { setRateState({ state: 'ok', quote: initial.quote }); return }
    if (!fetchRate) { setRateState({ state: 'error' }); return }
    let live = true
    setRateState({ state: 'loading' })
    fetchRate(expCurrency, date).then((quote) => { if (live) setRateState({ state: 'ok', quote }) }, () => { if (live) setRateState({ state: 'error' }) })
    return () => { live = false }
  }, [foreign, byHand, expCurrency, date, rateAttempt])
  const dirty = useMemo(() => {
    if (photoChanged) return true
    if (initial) return JSON.stringify([amountText, description, draft, payerId, date, expCurrency, manualText]) !== JSON.stringify([initial.amountText, initial.description, initial.draft, initial.payerId, initial.date ?? today, initial.currency ?? currency, null])
    return expCurrency !== currency || !!amountText.trim() || !!description.trim() || payerId !== youId || date !== today || draft.method !== 'equal' || ids.some((id) => !draft.included[id] || draft.shares[id] !== 1 || draft.exact[id] || draft.percent[id] || draft.adjust[id])
  }, [initial, amountText, description, draft, payerId, date, today, ids, youId, expCurrency, manualText, currency, photoChanged])
  const tryClose = () => (dirty && !saving ? setConfirmDiscard(true) : onClose())
  // Back peels the sheet one layer at a time: a picker or viewer on top, then the discard question, then the sheet.
  // Used for web history (backRef) and Android hardware Back (BottomSheet onRequestClose). B-4: confirm first.
  const peelBack = () => {
    if (pickCurrency) setPickCurrency(false)
    else if (pickDate) setPickDate(false)
    else if (viewingPhoto) setViewingPhoto(false)
    else if (choosingPhoto) setChoosingPhoto(false)
    else if (confirmDiscard) setConfirmDiscard(false)
    else tryClose()
  }
  if (backRef) backRef.current = peelBack
  useEffect(() => () => { if (backRef) backRef.current = null }, [backRef])
  const patch = (key: 'exact' | 'percent' | 'adjust', id: string, text: string) => {
    setLastEdited(id)
    setError(null)
    setDraft((d) => ({ ...d, [key]: { ...d[key], [id]: text } }))
  }
  const save = async () => {
    if (!canSave || !ev.spec) return
    const minor = money.original
    if (minor === null) return
    setSaving(true)
    setError(null)
    try {
      await onSave({ description: description.trim(), minor, currency: expCurrency, manualRate: byHand ? manualRate : null, payerId, spec: ev.spec, date: dateToSave(date, initial?.date ?? null, today), photo: photoDraft })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save that')
      setSaving(false)
    }
  }
  // A server error describes what was sent; once anything in the form changes it no longer applies.
  useEffect(() => { setError(null) }, [amountText, description, draft, payerId, date, expCurrency, manualText])
  const barBad = ev.bar.tone === 'bad'
  // Under 360 px the success bar would wrap: smaller text and a bare check (its label still reads "Adds up").
  const narrow = useWindowDimensions().width < 360
  const overField = barBad && !ev.amountBad ? lastEdited : null
  // Fixing a person's amount can leave the explanation below the fold, against the Save button: bring it into view.
  const bodyScroll = useRef<ScrollView | null>(null)
  useEffect(() => {
    if (!overField) return
    const timer = setTimeout(() => bodyScroll.current?.scrollToEnd({ animated: true }), 60)
    return () => clearTimeout(timer)
  }, [overField, ev.bar.left, ev.bar.right])
  const title = initial ? 'Edit expense' : `New expense · ${groupName}`
  return (
    <BottomSheet onClose={tryClose} onRequestClose={peelBack} panelStyle={[k.ink, web && k.sheetWeb]} pillColor={T.line} fixedHeight testID="add-sheet">
      <>
          {/* On web the keyboard order follows the DOM: amount … inputs, Save, then Cancel. The header is last in the DOM and
              the CSS `order` puts everything back where it looks right. Native keeps the plain top-to-bottom order. */}
          {(web ? ['body', 'foot', 'head'] : ['head', 'body', 'foot']).map((part) => ({
            head: <View key="head" style={[k.sheetHead, ord(-1)]}>
            <Pressable style={k.sheetHeadBtn} onPress={tryClose} accessibilityRole="button" testID="sheet-cancel"><Text style={k.inkCancel}>Cancel</Text></Pressable>
            <Text style={k.inkTitle} numberOfLines={1} accessibilityRole="header">{title}</Text>
            <Pressable style={k.sheetHeadBtn} onPress={save} disabled={!canSave} accessibilityRole="button" accessibilityState={{ disabled: !canSave }} tabIndex={-1} testID="sheet-save">
              <Text style={[k.inkSave, !canSave && k.inkSaveOff]}>{saving ? 'Saving…' : 'Save'}</Text>
            </Pressable>
          </View>, body: <ScrollView key="body" ref={bodyScroll} style={ord(0)} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 24 }}>
            <View style={k.bigRow}>
              <Pressable style={[k.ccyPill, foreign && k.dpRing]} onPress={() => setPickCurrency((v) => !v)} accessibilityRole="button" accessibilityState={{ expanded: pickCurrency }} accessibilityLabel={`Currency, ${expCurrency}`} testID="currency-chip"><Text style={k.ccyPillText}>{expCurrency} <Text style={k.ccyCaret}>▾</Text></Text></Pressable>
              <Text style={k.bigC}>{symbolOf(expCurrency)}</Text>
              <TextInput testID="expense-amount" autoFocus value={amountText} onChangeText={(text) => { setError(null); setAmount(text) }} onFocus={() => setAmountFocused(true)} onBlur={() => setAmountFocused(false)} placeholder={amountPlaceholder(expCurrency)} placeholderTextColor={T.placeholder} keyboardType="decimal-pad" inputMode="decimal" style={[k.big, noOutline, { width: amountWidth(amountText, amountPlaceholder(expCurrency), 54) }, amountFocused && k.bigFocus]} accessibilityLabel={`Amount in ${expCurrency}`} />
            </View>
            <TextInput testID="expense-description" value={description} onChangeText={setDescription} maxLength={80} placeholder="What was it for?" placeholderTextColor={T.placeholder} style={[k.desc, noOutline]} accessibilityLabel="Description" />
            <View style={k.pick}>
              <Pressable style={k.dp} onPress={() => setPickPayer((v) => !v)} accessibilityRole="button" testID="payer-chip"><Text style={k.dpText}>Paid by <Text style={k.dpB}>{nameOf(payerId)} ▾</Text></Text></Pressable>
              <DateChip value={date} today={today} onChange={setDate} style={k.dp} activeStyle={k.dpRing} textStyle={k.dpText} boldStyle={k.dpB} testID="date-chip" open={pickDate} onOpenChange={setPickDate} />
            </View>
            {pickCurrency && (
              // The v3 picker: a light bottom list over the sheet, the group's currency pinned first.
              <Modal transparent animationType="fade" visible onRequestClose={() => setPickCurrency(false)} statusBarTranslucent>
                <View style={k.cpScrim} testID="currency-sheet">
                  <EscapeLayer onEscape={() => setPickCurrency(false)} />
                  <Pressable style={StyleSheet.absoluteFillObject} onPress={() => setPickCurrency(false)} accessibilityRole="button" accessibilityLabel="Close" />
                  <View style={k.cpPanel}>
                    <View style={k.cpHeadRow}>
                      <Text style={k.cpHead} accessibilityRole="header">Currency</Text>
                      <Pressable onPress={() => setPickCurrency(false)} accessibilityRole="button" accessibilityLabel="Done, close the currency list" testID="currency-close"><Text style={k.cpDone}>Done</Text></Pressable>
                    </View>
                    <CurrencyPicker tiles value={expCurrency} prefix="currency" pinned={{ code: currency, label: groupName }} onPick={(code) => { setExpCurrency(code); setPickCurrency(false); setManualText(null) }} />
                  </View>
                </View>
              </Modal>
            )}
            {foreign && (
              <View style={[k.fx, !byHand && rateState.state === 'error' && k.fxBad]} testID="fx-box">
                {(byHand || rateState.state !== 'error' || money.converted !== null || !!money.error) && (
                  <Text style={k.fxMain} accessibilityLiveRegion="polite" testID="fx-converted">
                    {money.converted !== null ? `≈ ${formatMoney(money.converted, currency)}` : money.error ?? `Converted to ${currency} at the rate for ${monthDay(date)}`}
                  </Text>
                )}
                {!byHand && rateState.state === 'loading' && <Text style={k.fxSub} testID="fx-loading">Getting the {monthDay(date)} rate…</Text>}
                {!byHand && rateState.state === 'ok' && (
                  <View style={k.fxLine}>
                    <Text style={[k.fxSub, k.grow]} testID="fx-rate">{rateLabel(expCurrency, currency, rateState.quote.rate)} · {rateSourceText(rateState.quote.source, rateState.quote.rateDate, date)}</Text>
                    <Pressable onPress={() => setManualText(rateState.quote.rate)} accessibilityRole="button" accessibilityLabel="Change the exchange rate" testID="fx-rate-edit"><Text style={k.fxLink}>Change</Text></Pressable>
                  </View>
                )}
                {!byHand && rateState.state === 'error' && (
                  <>
                    <Text style={k.fxErr} accessibilityLiveRegion="polite" testID="fx-error">{RATE_DOWN_MESSAGE}</Text>
                    <View style={k.fxLine}>
                      <Pressable onPress={() => setRateAttempt((n) => n + 1)} accessibilityRole="button" testID="fx-retry"><Text style={k.fxLink}>Try again</Text></Pressable>
                      <Pressable onPress={() => setManualText('')} accessibilityRole="button" accessibilityLabel="Enter the exchange rate yourself" testID="fx-rate-edit"><Text style={k.fxLink}>Enter rate</Text></Pressable>
                    </View>
                  </>
                )}
                {byHand && (
                  <>
                    <View style={k.fxLine}>
                      <Text style={k.fxSub}>1 {expCurrency} =</Text>
                      <TextInput testID="fx-rate-input" value={manualText ?? ''} onChangeText={setManualText} keyboardType="decimal-pad" inputMode="decimal" autoFocus placeholder="0.0000" placeholderTextColor={T.placeholder} style={[k.fxInput, noOutline]} accessibilityLabel={`Exchange rate, ${currency} per 1 ${expCurrency}`} />
                      <Text style={k.fxSub}>{currency}</Text>
                    </View>
                    <View style={k.fxLine}>
                      <Text style={[k.fxSub, k.grow]}>{manualText && !manualRate ? 'Enter a positive number like 1.0765' : 'Entered by hand'}</Text>
                      <Pressable onPress={() => { setManualText(null); setRateAttempt((n) => n + 1) }} accessibilityRole="button" testID="fx-rate-auto"><Text style={k.fxLink}>Use the ECB rate</Text></Pressable>
                    </View>
                  </>
                )}
                {(draft.method === 'exact' || draft.method === 'adjust') && <Text style={k.fxSub}>Amounts below are in {currency}.</Text>}
              </View>
            )}
            {pickPayer && (
              <View style={k.payerList}>
                {members.map((m) => (
                  <Pressable key={m.id} style={[k.dp, m.id === payerId && k.dpOn]} onPress={() => { setPayer(m.id); setPickPayer(false) }} accessibilityRole="button" accessibilityState={{ selected: m.id === payerId }} testID={`payer-${m.id}`}>
                    <Text style={[k.dpText, m.id === payerId && { color: T.onTeal }]}>{nameOf(m.id)}</Text>
                  </Pressable>
                ))}
              </View>
            )}
            <ReceiptRow source={shownSource}
              bytes={shown.kind === 'new' ? shown.photo.bytes : shown.kind === 'current' ? shown.info.bytes : undefined}
              fileName={shown.kind === 'new' ? shown.photo.fileName : null}
              contentType={shown.kind === 'current' ? shown.info.contentType : shown.kind === 'new' ? 'image/jpeg' : null}
              error={photoError}
              onAdd={() => { setPhotoError(null); setChoosingPhoto(true) }} onView={() => setViewingPhoto(true)}
              onRemove={() => { setPhotoError(null); setPhotoDraft(removeDraft(photo, photoDraft)) }} />
            <View style={k.seg} accessibilityRole="tablist">
              {METHODS.map((method) => (
                <Pressable key={method} style={[k.segItem, draft.method === method && k.segOn]} onPress={() => { setLastEdited(null); setDraft((d) => switchMethod(d, method as SplitMethod, ids, splitText, currency, payerId)) }} accessibilityRole="tab" accessibilityState={{ selected: draft.method === method }} testID={`method-${method}`}>
                  <Text style={[k.segText, draft.method === method && k.segTextOn]}>{METHOD_LABELS[method]}</Text>
                </Pressable>
              ))}
            </View>
            <View style={k.ppl}>
              {members.map((m, i) => {
                const result = ev.results[m.id]
                const money = rateMissing ? '—' : result === undefined ? '' : formatMoney(Math.abs(result), currency)
                const off = draft.method === 'equal' && !draft.included[m.id]
                const left = (
                  <>
                    <Avatar name={nameOf(m.id)} index={i} size={34} />
                    <View style={k.grow}>
                      <Text style={k.t} numberOfLines={1}>{nameOf(m.id)}</Text>
                      {draft.method === 'percent' && <View style={k.bar}><View style={[k.barFill, { width: `${Math.min(100, Math.max(0, (parsePct(draft.percent[m.id]) ?? 0) / 100))}%` }]} /></View>}
                      {draft.method !== 'exact' && draft.method !== 'equal' && money !== '' && <Text style={k.m}>{draft.method === 'adjust' ? `= ${money}` : money}</Text>}
                      {draft.method === 'equal' && <Text style={[k.m, rateMissing && !off && { color: T.hint }]}>{off ? 'Not included' : money}</Text>}
                    </View>
                  </>
                )
                const line = [k.pRow, i > 0 && k.rowLine]
                if (draft.method === 'equal') {
                  return (
                    <Pressable key={m.id} style={line} onPress={() => setDraft((d) => ({ ...d, included: { ...d.included, [m.id]: !d.included[m.id] } }))} accessibilityRole="checkbox" accessibilityState={{ checked: !off }} accessibilityLabel={nameOf(m.id)} testID={`person-${m.id}`}>
                      {left}
                      <View style={[k.tog, off && k.togOff]}><Text style={k.togTick} accessible={false}>{off ? '' : '✓'}</Text></View>
                    </Pressable>
                  )
                }
                if (draft.method === 'shares') {
                  const n = draft.shares[m.id] ?? 0
                  const step = (by: number) => setDraft((d) => ({ ...d, shares: { ...d.shares, [m.id]: Math.max(0, Math.min(99, (d.shares[m.id] ?? 0) + by)) } }))
                  return (
                    <View key={m.id} style={line}>
                      {left}
                      <View style={k.step}>
                        <Pressable style={k.stepBtn} onPress={() => step(-1)} accessibilityRole="button" accessibilityLabel={`Fewer shares for ${nameOf(m.id)}`} testID={`share-minus-${m.id}`}><Text style={k.stepText}>−</Text></Pressable>
                        <Text style={k.stepN} testID={`share-n-${m.id}`}>{n}</Text>
                        <Pressable style={k.stepBtn} onPress={() => step(1)} accessibilityRole="button" accessibilityLabel={`More shares for ${nameOf(m.id)}`} testID={`share-plus-${m.id}`}><Text style={k.stepText}>+</Text></Pressable>
                      </View>
                    </View>
                  )
                }
                const key = draft.method as 'exact' | 'percent' | 'adjust'
                const value = draft[key][m.id] ?? ''
                const bad = overField === m.id
                const field = (
                  <View style={[k.inpWrap, focused === m.id && k.inpF, bad && k.inpBad]}>
                    {key === 'exact' && <Text style={k.inpPre}>{symbolOf(currency)}</Text>}
                    <SelectInput
                      testID={`${key}-${m.id}`}
                      value={key === 'adjust' ? adjustDisplay(value) : value}
                      onChangeText={(text) => patch(key, m.id, key === 'adjust' ? adjustTyped(value, text, exponentOf(currency)) : key === 'exact' ? sanitizeAmountText(text, exponentOf(currency)) : text)}
                      onFocus={() => setFocused(m.id)}
                      onBlur={() => setFocused((f) => (f === m.id ? null : f))}
                      keyboardType="decimal-pad"
                      inputMode="decimal"
                      placeholder="0.00"
                      placeholderTextColor={T.hint}
                      accessibilityLabel={`${nameOf(m.id)} ${key === 'percent' ? 'percent' : key === 'adjust' ? 'adjustment' : 'amount'}`}
                      style={[k.inp, noOutline]}
                    />
                    {key === 'percent' && <Text style={k.inpPre}>%</Text>}
                  </View>
                )
                return (
                  <View key={m.id} style={line}>
                    {left}
                    {key === 'adjust' && (
                      <Pressable style={k.signBtn} onPress={() => patch('adjust', m.id, toggleAdjustSign(value))} accessibilityRole="button" accessibilityLabel={`${nameOf(m.id)} adjustment sign`} testID={`adjust-sign-${m.id}`}>
                        <Text style={k.signText}>{adjustSign(value) === '-' ? '−' : '+'}</Text>
                      </Pressable>
                    )}
                    {field}
                  </View>
                )
              })}
            </View>
            {draft.method === 'adjust' && <Text style={k.inkHint}>Adjustments come off the top; the rest is split equally.</Text>}
            <View style={[k.val, narrow && k.valNarrow, bar.tone === 'ok' ? k.valOk : bar.tone === 'bad' ? k.valBad : k.valIdle]} accessibilityLiveRegion="polite" testID="validation-bar">
              <Text style={[k.valText, bar.tone === 'ok' ? { color: T.ok } : bar.tone === 'bad' ? { color: T.bad } : { color: T.muted }, narrow && k.valTextNarrow]} numberOfLines={narrow ? 1 : undefined}>{alone ? 'Invite someone to split with' : bar.left}</Text>
              {alone ? <Text style={[k.valText, k.valRight]} /> : narrow && bar.tone === 'ok' ? (
                // Under 360px show a bare ✓; the accessible name is the visually-hidden "Adds up" via role=img + aria-label (NA-56/57).
                // A clipped text node was tried and broke the one-line bar layout check (scrollWidth > clientWidth).
                <Text style={[k.valText, k.valRight, { color: T.ok }, k.valTextNarrow]} numberOfLines={1} accessibilityRole="image" accessibilityLabel="Adds up">✓</Text>
              ) : (
                <Text style={[k.valText, k.valRight, bar.tone === 'ok' ? { color: T.ok } : bar.tone === 'bad' ? { color: T.bad } : { color: T.muted }, narrow && k.valTextNarrow]} numberOfLines={narrow ? 1 : undefined} accessibilityLabel={bar.right.replace(/^✓ /, '')}>{bar.right}</Text>
              )}
            </View>
            {error && <Text style={k.inkError} testID="sheet-error">{error}</Text>}
          </ScrollView>, foot: <View key="foot" style={[k.foot, ord(1)]}>
            <Pressable style={[k.inkBtn, !canSave && k.inkBtnOff]} disabled={!canSave} onPress={save} accessibilityRole="button" accessibilityState={{ disabled: !canSave, busy: saving }} testID="sheet-cta">
              <Text style={[k.inkBtnText, !canSave && k.inkBtnTextOff]}>{saving ? 'Saving…' : alone ? 'Needs two people' : rateCta ?? (initial && ev.cta === 'Add expense' ? 'Save changes' : ev.cta)}</Text>
            </Pressable>
          </View>,
          })[part])}
          {choosingPhoto && <ReceiptSourceSheet onClose={() => setChoosingPhoto(false)} onError={setPhotoError} onPicked={(picked: PickedPhoto) => { setPhotoError(null); setPhotoDraft({ kind: 'set', photo: picked }) }} />}
          {viewingPhoto && shownSource && (
            <ReceiptViewer source={shownSource} title={description.trim() || 'Receipt'} subtitle={`Receipt · ${monthDay(date)}`} canEdit onClose={() => setViewingPhoto(false)}
              onReplace={() => { setViewingPhoto(false); setChoosingPhoto(true) }} onRemove={() => { setViewingPhoto(false); setPhotoDraft(removeDraft(photo, photoDraft)) }} />
          )}
          {confirmDiscard && (
            <View style={k.discardWrap} testID="discard-confirm">
              <EscapeLayer onEscape={() => setConfirmDiscard(false)} />
              <View style={k.discard}>
                <Text style={k.discardTitle} accessibilityRole="header">Discard expense?</Text>
                <Text style={k.discardCopy}>{initial ? 'Your changes to this expense will be lost.' : 'What you typed will be lost.'}</Text>
                <Pressable style={[k.inkBtn, { marginTop: 14 }]} onPress={() => setConfirmDiscard(false)} accessibilityRole="button" testID="discard-keep"><Text style={k.inkBtnText}>Keep editing</Text></Pressable>
                <Pressable style={[k.inkBtn, k.discardBtn]} onPress={onClose} accessibilityRole="button" testID="discard-yes"><Text style={[k.inkBtnText, { color: T.bad }]}>Discard</Text></Pressable>
              </View>
            </View>
          )}
      </>
    </BottomSheet>
  )
}

function parsePct(text: string | undefined) {
  const n = Number((text ?? '').replace('%', '').trim())
  return Number.isFinite(n) ? n * 100 : null
}

// ───────────────────────── Expense detail ─────────────────────────

export type ReceiptProps = {
  /** undefined while loading, null when the expense has no photo. */
  photo: PhotoInfo | null | undefined; source: ReceiptSource | null; busy: boolean; error: PhotoUiError | null
  onPick: (photo: PickedPhoto) => void; onRemove: () => void; onError: (error: PhotoUiError) => void
}

export function ExpenseDetail({ detail, expense, history, canEdit, whyNoEdit, busy, receipt, onBack, onEdit, onDelete, timeText, backRef, onLayerChange }: {
  detail: GroupDetail; expense: Expense; history: HistoryEntry[] | null; canEdit: boolean; whyNoEdit: string | null; busy: boolean
  receipt?: ReceiptProps
  /** Back (browser or hardware): closes the photo viewer, the photo source sheet or the delete question first. Returns false when nothing was open. */
  backRef?: { current: (() => boolean) | null }
  /** Tells the host when one of those layers is open, so browser history holds a step for it. */
  onLayerChange?: (open: boolean) => void
  onBack: () => void; onEdit: () => void; onDelete: () => void; timeText: (iso: string) => string
}) {
  const [confirm, setConfirm] = useState(false)
  const [choosingPhoto, setChoosingPhoto] = useState(false)
  const [viewingPhoto, setViewingPhoto] = useState(false)
  if (backRef) {
    backRef.current = () => {
      if (viewingPhoto) setViewingPhoto(false)
      else if (choosingPhoto) setChoosingPhoto(false)
      else if (confirm) setConfirm(false)
      else return false
      return true
    }
  }
  useEffect(() => () => { if (backRef) backRef.current = null }, [backRef])
  const layerOpen = viewingPhoto || choosingPhoto || confirm
  useEffect(() => { onLayerChange?.(layerOpen) }, [layerOpen])
  useEffect(() => () => { onLayerChange?.(false) }, [])
  // The on-screen arrow always leaves the expense (layers close with it).
  const leave = () => { setViewingPhoto(false); setChoosingPhoto(false); setConfirm(false); if (backRef) backRef.current = null; onBack() }
  const you = detail.yourParticipantId
  const nameOf = (id: string) => memberName(detail, id)
  const method = expense.splitMethod ?? 'exact'
  const rows = breakdown(expense, nameOf, method, expense.splitInputs, detail.members.map((m) => m.id))
  const pos = yourPosition(expense, you)
  const conv = conversionLines(expense, detail.currency)
  const lines = history ? historyLines(history, you, detail.currency, nameOf, timeText) : null
  const payerText = (() => {
    const paying = expense.payers.filter((p) => p.minor > 0)
    return paying.map((p) => (p.participantId === you ? 'You' : p.name)).join(', ') || 'Someone'
  })()
  const { emoji, title } = groupIcon(detail.group)
  return (
    <>
      <View style={k.top}>
        <IconButton label="Back to group" glyph="‹" onPress={leave} testID="back-to-group" />
        <Text style={k.topTitle} accessibilityRole="header">Expense</Text>
        {canEdit ? <IconButton label="Edit expense" glyph="✎" onPress={onEdit} testID="edit-expense" /> : <View style={{ width: 44 }} />}
      </View>
      <View style={[k.card, { alignItems: 'center', gap: 4 }]} testID="expense-header">
        <View style={[k.expIcon, { width: 52, height: 52, borderRadius: 16 }]}><Text style={{ fontSize: 24 }} accessible={false}>🧾</Text></View>
        <Text style={k.detailTitle}>{expense.description.trim() || 'Expense'}</Text>
        <Text style={k.detailAmt} testID="expense-total">{formatMoney(expense.settlementMinor, detail.currency)}</Text>
        {conv && (
          <View style={k.convBox} testID="expense-conversion">
            <Text style={k.convMain} testID="expense-original">{conv.original} <Text style={k.convArrow}>→</Text> {conv.converted}</Text>
            <Text style={k.m} testID="expense-rate">{conv.rate}</Text>
            <Text style={k.m} testID="expense-rate-source">{conv.source}</Text>
          </View>
        )}
        <Text style={k.m}>Paid by {payerText} · {monthDay(expense.date)} · {emoji} {title}</Text>
        <View style={k.methodChip}><Text style={k.methodChipText} testID="method-chip">Split {methodPhrase(method).replace(/^split /, '')}</Text></View>
      </View>
      {!canEdit && whyNoEdit && <Text style={[k.m, { marginTop: 8, textAlign: 'center' }]}>{whyNoEdit}</Text>}
      {receipt && (
        <ReceiptCard youId={you} photo={receipt.photo} source={receipt.source} canEdit={canEdit} busy={receipt.busy} error={receipt.error}
          onAdd={() => setChoosingPhoto(true)} onView={() => setViewingPhoto(true)} />
      )}
      {receipt && choosingPhoto && <ReceiptSourceSheet onClose={() => setChoosingPhoto(false)} onError={receipt.onError} onPicked={receipt.onPick} />}
      {receipt && viewingPhoto && receipt.photo && receipt.source && (
        <ReceiptViewer source={receipt.source} title={expense.description.trim() || 'Expense'} subtitle={`Receipt · ${monthDay(expense.date)}`}
          canEdit={canEdit} busy={receipt.busy} onClose={() => setViewingPhoto(false)}
          onReplace={() => { setViewingPhoto(false); setChoosingPhoto(true) }} onRemove={() => { setViewingPhoto(false); receipt.onRemove() }} />
      )}
      <Eyebrow>Split breakdown</Eyebrow>
      <View style={k.card} testID="breakdown">
        {rows.map((row, i) => (
          <View key={row.id} style={[k.row, i > 0 && k.rowLine]}>
            <Avatar name={row.name} index={i} size={34} />
            <View style={k.grow}>
              <Text style={k.t}>{row.name}</Text>
              <Text style={k.m}>{[row.paid > 0 ? `Paid ${formatMoney(row.paid, detail.currency)}` : null, row.note || null].filter(Boolean).join(' · ') || 'No payment'}</Text>
            </View>
            <View style={k.right}>
              <Text style={k.amt}>{formatMoney(row.share, detail.currency)}</Text>
              <Text style={k.sm}>owes</Text>
            </View>
          </View>
        ))}
        {pos.kind !== 'none' && (
          <View style={k.lent} testID="your-position">
            <Text style={[k.lentText, pos.kind === 'lent' ? k.pos : k.neg]}>You {pos.kind} {formatMoney(pos.minor, detail.currency)}</Text>
          </View>
        )}
      </View>
      <Eyebrow>History</Eyebrow>
      <View style={k.card} testID="history">
        {!lines && <Text style={k.m}>Loading…</Text>}
        {lines && lines.length === 0 && <Text style={k.m}>No history yet.</Text>}
        {lines && lines.map((line, i) => (
          <View key={line.id} style={[k.histRow, i > 0 && k.rowLine]}>
            <Text style={k.histText}>{line.text}</Text>
            <Text style={k.histTime}>{line.time}</Text>
          </View>
        ))}
      </View>
      {!confirm ? (
        <Pressable style={k.del} onPress={() => setConfirm(true)} accessibilityRole="button" testID="delete-expense"><Text style={k.delText}>Delete expense</Text></Pressable>
      ) : (
        <View style={k.delBox} testID="delete-confirm">
          <EscapeLayer onEscape={() => setConfirm(false)} />
          <Text style={k.t}>Delete this expense?</Text>
          <Text style={k.m}>Balances update right away. You can undo for a few seconds after.</Text>
          <View style={k.sheetButtons}>
            <Pressable style={[k.btn, k.ghost, k.flex1]} onPress={() => setConfirm(false)} accessibilityRole="button"><Text style={[k.btnText, { color: T.teal }]}>Keep it</Text></Pressable>
            <Pressable style={[k.btn, k.btnRed, k.flex1, busy && k.btnOff]} disabled={busy} onPress={onDelete} accessibilityRole="button" testID="delete-yes"><Text style={k.btnText}>{busy ? 'Deleting…' : 'Delete'}</Text></Pressable>
          </View>
        </View>
      )}
    </>
  )
}

// ───────────────────────── Settle up ─────────────────────────

export function SettleScreen({ detail, busyKey, youPay, onBack, onRecord, onUndo, onPayLink, onAddPayNames }: {
  detail: GroupDetail; busyKey: string | null; /** Your own saved payment names; undefined from older callers. */ youPay?: PayHandles
  onBack: () => void; onRecord: (payment: Payment) => void; onUndo: (settlementId: string) => void
  /** Open a payment link for this payment (the amount is what the hero shows). Does not record anything. */
  onPayLink?: (row: PayRow, payment: Payment) => void; onAddPayNames?: () => void
}) {
  const payments = [...detail.payments].sort((a, b) => b.minor - a.minor)
  const [selKey, setSel] = useState<string | null>(null)
  const [amountText, setAmountText] = useState<string | null>(null)
  const [heroFocused, setHeroFocused] = useState(false)
  const keyOf = (p: Payment) => `${p.fromId}:${p.toId}`
  const current = payments.find((p) => keyOf(p) === selKey) ?? defaultPayment(payments, detail.yourParticipantId)
  const others = payments.filter((p) => p !== current)
  const name = (id: string) => memberName(detail, id)
  let minor = current?.minor ?? 0
  let amountError: string | null = null
  if (current && amountText !== null) {
    try {
      minor = parseMajor(amountText, detail.currency)
      if (minor > current.minor) amountError = `That is more than the ${formatMoney(current.minor, detail.currency)} owed`
    } catch (reason) { amountError = reason instanceof Error ? reason.message : 'Enter an amount' }
  }
  // Shown as currency at rest (48,862.24); the plain digits only while it is being edited.
  const heroPlain = amountText ?? majorStringLocal(current?.minor ?? 0, detail.currency)
  const heroText = heroFocused || (amountText !== null && amountError !== null) ? heroPlain : amountText === null ? groupedMajor(current?.minor ?? 0, detail.currency) : groupedMajor(minor, detail.currency)
  // Sized to what it shows: an <input> is ~20 characters wide by default (pushed the $ out of the card) and a stretched Android field strands the caret.
  const heroWidth = amountWidth(heroText, '0.00', 44)
  const busy = busyKey !== null
  const youArePayer = !!current && current.fromId === detail.yourParticipantId
  const youGetPaid = !!current && current.toId === detail.yourParticipantId
  const payee = current ? detail.members.find((m) => m.id === current.toId) : undefined
  const canPay = !!onPayLink && youArePayer && !amountError && minor > 0
  const payRows = canPay && current ? payRowsFor(payee?.pay, minor, detail.currency, detail.group.name) : null
  const nudge = !!onAddPayNames && youGetPaid && !(youPay && Object.keys(youPay).length > 0)
  const label = (s: Settlement) => `${s.fromId === detail.yourParticipantId ? 'You' : s.fromName} paid ${s.toId === detail.yourParticipantId ? 'you' : s.toName}`
  return (
    <>
      <View style={k.top}>
        <IconButton label="Back to group" glyph="‹" onPress={onBack} testID="back-to-group" />
        <Text style={k.topTitle} accessibilityRole="header">Settle up</Text>
        <View style={{ width: 44 }} />
      </View>
      {current ? (
        <View style={[k.card, { alignItems: 'center', gap: 6 }]} testID="settle-card">
          <View style={k.pair}>
            <Avatar name={name(current.fromId)} index={0} size={46} />
            <Text style={k.pairArrow} accessible={false}>→</Text>
            <Avatar name={name(current.toId)} index={1} size={46} />
          </View>
          <Text style={k.t}>{current.fromId === detail.yourParticipantId ? 'You pay' : `${name(current.fromId)} pays`} {current.toId === detail.yourParticipantId ? 'you' : name(current.toId)}</Text>
          <View style={k.settleAmtRow}>
            <Text style={k.settleC}>{symbolOf(detail.currency)}</Text>
            <SelectInput testID="settle-amount" value={heroText} onChangeText={setAmountText} onFocus={() => setHeroFocused(true)} onBlur={() => setHeroFocused(false)} keyboardType="decimal-pad" inputMode="decimal" style={[k.settleAmt, noOutline, { width: heroWidth }]} accessibilityLabel="Amount to record" />
          </View>
          <Text style={k.m}>{amountText === null ? 'Full balance · tap to change' : amountError ?? 'Part payment'}</Text>
        </View>
      ) : (
        <View style={k.card}><Text style={k.t}>Everyone is settled up.</Text></View>
      )}
      {payRows && current && (
        <>
          <Eyebrow>{`Pay ${name(current.toId).split(' ')[0]} with`}</Eyebrow>
          <PayRowsSection payeeName={name(current.toId)} pay={payRows} onOpen={(row) => onPayLink?.(row, { ...current, minor })} />
        </>
      )}
      {nudge && <PayNudge onAdd={() => onAddPayNames?.()} />}
      <View style={k.notice} testID="no-money-notice"><Text style={k.noticeText}>{
        payRows && !payRows.nothing ? 'Divvy doesn’t move money. These buttons open the other app; you pay there, then come back and record it.'
          : youGetPaid && current ? `Divvy doesn’t move money. Once ${name(current.fromId)} pays you, record it here.`
          : 'Divvy doesn’t move money. Pay each other however you like, then record it here so balances update.'
      }</Text></View>
      {others.length > 0 && (
        <>
          <Eyebrow>Or record another</Eyebrow>
          <View style={k.card}>
            {others.map((p, i) => (
              <Pressable key={keyOf(p)} style={[k.row, i > 0 && k.rowLine]} onPress={() => { setSel(keyOf(p)); setAmountText(null) }} accessibilityRole="button" accessibilityLabel={`Record: ${name(p.fromId)} pays ${name(p.toId)}`} testID={`pick-${p.fromId}-${p.toId}`}>
                <Avatar name={name(p.fromId)} index={i + 1} size={30} />
                <Text style={[k.grow, k.payText]} numberOfLines={1}>{name(p.fromId)} <Text style={k.arrow}>→</Text> {name(p.toId)}</Text>
                <Text style={k.amt}>{formatMoney(p.minor, detail.currency)}</Text>
              </Pressable>
            ))}
          </View>
        </>
      )}
      {current && (
        <Pressable style={[k.btn, { marginTop: 18 }, payRows && k.ghost, (busy || !!amountError || minor <= 0) && k.btnOff]} disabled={busy || !!amountError || minor <= 0}
          onPress={() => { onRecord({ ...current, minor }); setAmountText(null); setSel(null) }} accessibilityRole="button" accessibilityState={{ busy, disabled: busy || !!amountError || minor <= 0 }} testID={`record-${current.fromId}-${current.toId}`}>
          <Text style={[k.btnText, payRows && !(busy || !!amountError || minor <= 0) && { color: T.teal }]}>{busyKey === keyOf(current) ? 'Recording…' : `${payRows ? 'I paid another way · ' : ''}Record ${formatMoney(minor, detail.currency)}`}</Text>
        </Pressable>
      )}
      <SimplifyCard detail={detail} startCollapsed />
      {detail.settlements.length > 0 && (
        <>
          <Eyebrow>Recorded payments</Eyebrow>
          <View style={k.card}>
            {detail.settlements.map((s, i) => (
              <View key={s.id} style={[k.row, i > 0 && k.rowLine]}>
                <Text style={[k.grow, k.payText]}>{label(s)}</Text>
                <Text style={k.amt}>{formatMoney(s.minor, detail.currency)}</Text>
                <Pressable style={k.undo} onPress={() => onUndo(s.id)} disabled={busy} accessibilityRole="button" accessibilityLabel={`Undo: ${label(s)}`} accessibilityState={{ busy: busyKey === s.id, disabled: busy }} testID={`undo-${s.id}`}>
                  <Text style={k.undoText}>{busyKey === s.id ? 'Undoing' : 'Undo'}</Text>
                </Pressable>
              </View>
            ))}
          </View>
        </>
      )}
    </>
  )
}

const majorStringLocal = (minor: number, currency: string) => majorString(minor, currency)

export function Snack({ text, action, onAction }: { text: string | null; action?: string; onAction?: () => void }) {
  if (!text) return null
  return (
    <View style={[k.snack, web && k.snackWeb]} testID="snack" accessibilityLiveRegion="polite">
      <Text style={k.snackText}>{text}</Text>
      {action && onAction && <Pressable onPress={onAction} accessibilityRole="button" accessibilityLabel={action} testID="snack-action"><Text style={k.snackAction}>{action}</Text></Pressable>}
    </View>
  )
}

export function PasteCard({ show, value, onChange, onOpen, onToggle }: { show: boolean; value: string; onChange: (v: string) => void; onOpen: () => void; onToggle: (v: boolean) => void }) {
  return (
    <View style={[k.card, { marginTop: 14 }]} testID="paste-card">
      {show ? (
        <>
          <TextInput testID="invite-paste" autoCapitalize="none" autoCorrect={false} value={value} onChangeText={onChange} placeholder="Paste a group link" placeholderTextColor={T.hint} style={[k.input, noOutline]} />
          <View style={k.sheetButtons}>
            <Pressable testID="invite-open" style={[k.btn, k.flex1]} accessibilityRole="button" onPress={onOpen}><Text style={k.btnText}>Open</Text></Pressable>
            <Pressable style={[k.btn, k.ghost, k.flex1]} onPress={() => onToggle(false)} accessibilityRole="button"><Text style={[k.btnText, { color: T.teal }]}>Close</Text></Pressable>
          </View>
        </>
      ) : (
        <Pressable onPress={() => onToggle(true)} accessibilityRole="button" testID="open-link"><Text style={k.openLink}>Open a group link</Text></Pressable>
      )}
    </View>
  )
}

function makeK(T: Ui) { return StyleSheet.create({
  flex1: { flex: 1 },
  grow: { flex: 1, minWidth: 0 },
  top: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingTop: 8, paddingBottom: 8 },
  groupTop: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingTop: 8, paddingBottom: 8, marginHorizontal: -8 },
  topTitle: { fontSize: 17, fontWeight: '900', color: T.ink },
  h1: { fontSize: 26, fontWeight: '800', letterSpacing: -0.5, color: T.ink },
  brandMark: { fontSize: 12, color: T.teal, fontWeight: '700', letterSpacing: 1.2, textTransform: 'uppercase' },
  h1c: { fontSize: 28, fontWeight: '900', letterSpacing: -0.8, color: T.ink, textAlign: 'center' },
  ib: { width: 44, height: 44, flexShrink: 0, borderRadius: 14, backgroundColor: T.card, borderWidth: 1, borderColor: T.line, alignItems: 'center', justifyContent: 'center' },
  ibCompact: { width: 40, height: 44, borderRadius: 13 },
  ibText: { fontSize: 20, lineHeight: 24, fontWeight: '800', color: T.ink, textAlign: 'center', textAlignVertical: 'center', includeFontPadding: false },
  card: { backgroundColor: T.card, borderWidth: 1, borderColor: T.line, borderRadius: 20, paddingHorizontal: 16, paddingVertical: 14 },
  hero: { backgroundColor: T.hero, borderRadius: 24, paddingVertical: 20, paddingHorizontal: 20, borderWidth: 1, borderColor: T.glow },
  heroK: { color: T.heroMuted, fontSize: 12, fontWeight: '700', letterSpacing: 0.6, textTransform: 'uppercase' },
  heroV: { color: T.heroInk, fontSize: 38, fontWeight: '800', letterSpacing: -1.2, marginVertical: 6, fontVariant: ['tabular-nums'] },
  heroS: { color: T.heroInk, fontSize: 14, fontWeight: '600' },
  heroNote: { color: T.heroMuted, fontSize: 12, fontWeight: '600', marginTop: 6 },
  heroSplit: { flexDirection: 'row', gap: 10, marginTop: 16, paddingTop: 14, borderTopWidth: 1, borderTopColor: T.line },
  heroCol: { flex: 1 },
  pill: { alignSelf: 'flex-start', marginTop: 8, paddingVertical: 4, paddingHorizontal: 10, borderRadius: 999 },
  pillText: { fontSize: 13, fontWeight: '700' },
  eye: { fontSize: 12, fontWeight: '800', letterSpacing: 1.1, textTransform: 'uppercase', color: T.muted, marginTop: 20, marginBottom: 8, marginHorizontal: 4 },
  date: { fontSize: 12, fontWeight: '800', color: T.muted, letterSpacing: 0.7, textTransform: 'uppercase', marginTop: 16, marginBottom: 6, marginHorizontal: 4 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12 },
  groupRow: { borderRadius: 12 },
  rowLine: { borderTopWidth: 1, borderTopColor: T.line },
  groupIcon: { width: 42, height: 42, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  groupEmoji: { fontSize: 22 },
  groupEmojiSm: { fontSize: 18 },
  t: { fontWeight: '800', fontSize: 16, color: T.ink },
  m: { fontSize: 13, color: T.muted, fontWeight: '600', marginTop: 2 },
  right: { alignItems: 'flex-end' },
  amt: { fontSize: 16, fontWeight: '800', color: T.ink, textAlign: 'right' },
  sm: { fontSize: 12, fontWeight: '700', color: T.muted },
  rowWas: { fontSize: 12, fontWeight: '600', color: T.hint, fontVariant: ['tabular-nums'], marginTop: 2 },
  pos: { color: T.ok },
  neg: { color: T.red },
  zero: { color: T.hint },
  dashed: { marginTop: 14, borderWidth: 1.5, borderStyle: 'dashed', borderColor: T.mint, borderRadius: 20, paddingVertical: 16, alignItems: 'center', gap: 2 },
  dashedText: { color: T.teal, fontWeight: '900', fontSize: 16 },
  empty: { alignItems: 'center', gap: 12, paddingTop: 40, paddingHorizontal: 6 },
  emptyArt: { width: 96, height: 96, borderRadius: 30, backgroundColor: T.soft, borderWidth: 1, borderColor: T.mint, alignItems: 'center', justifyContent: 'center', marginBottom: 6 },
  emptyEmoji: { fontSize: 44 },
  emptyCopy: { color: T.body, fontSize: 15, textAlign: 'center', lineHeight: 21, marginBottom: 6 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, justifyContent: 'center' },
  emojiCell: { width: 44, height: 40, borderRadius: 12, borderWidth: 1, borderColor: T.line, backgroundColor: T.card, alignItems: 'center', justifyContent: 'center' },
  chip: { backgroundColor: T.card, borderWidth: 1, borderColor: T.line, borderRadius: 999, paddingVertical: 8, paddingHorizontal: 14 },
  chipOn: { backgroundColor: T.ink, borderColor: T.ink },
  chipText: { fontWeight: '800', fontSize: 14, color: T.ink },
  chipTextOn: { color: 'white' },
  btn: { backgroundColor: T.cta, borderRadius: 16, minHeight: 52, paddingVertical: 16, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center', alignSelf: 'stretch' },
  btnText: { color: T.onTeal, fontWeight: '800', fontSize: 16 },
  btnOff: { backgroundColor: T.elevated },
  btnRed: { backgroundColor: T.red },
  ghost: { backgroundColor: T.card, borderWidth: 1.5, borderColor: T.glow },
  lightSheet: { backgroundColor: T.bg, borderTopLeftRadius: 28, borderTopRightRadius: 28, padding: 18, paddingBottom: 28, gap: 10, maxHeight: '92%', borderWidth: 1, borderColor: T.line },
  sheetScroll: { flexShrink: 1 },
  sheetScrollBody: { gap: 10, flexGrow: 1 },
  sheetWeb: { width: '100%', maxWidth: 480, alignSelf: 'center' },
  sheetHeadL: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingBottom: 4 },
  sheetTitleC: { fontSize: 17, fontWeight: '900', color: T.ink },
  lightCancel: { color: T.muted, fontWeight: '700', fontSize: 16, width: 52 },
  emojiOn: { borderColor: T.teal, borderWidth: 2, backgroundColor: '#e3f1ed' },
  helper: { color: T.muted, fontSize: 14, lineHeight: 20, marginTop: 4 },
  sheetTitle: { fontSize: 20, fontWeight: '900', color: T.ink },
  sheetButtons: { flexDirection: 'row', gap: 10, marginTop: 8 },
  label: { fontSize: 12, fontWeight: '800', letterSpacing: 1, textTransform: 'uppercase', color: T.muted, marginTop: 6 },
  input: { backgroundColor: T.card, borderWidth: 1.5, borderColor: T.line, borderRadius: 12, padding: 14, color: T.ink, fontSize: 16 },
  hintSmall: { fontSize: 12, color: T.muted },
  error: { color: T.red, fontWeight: '600' },
  check: { width: 20, color: T.teal, fontWeight: '900', fontSize: 16 },
  edit: { fontSize: 18, color: T.muted },
  titleChip: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: T.card, borderWidth: 1, borderColor: T.line, borderRadius: 999, paddingVertical: 8, paddingHorizontal: 8 },
  titleChipText: { fontWeight: '900', fontSize: 15, color: T.ink, flexShrink: 1, flexGrow: 1 },
  caret: { color: T.muted, fontSize: 12 },
  payText: { fontWeight: '800', fontSize: 15, color: T.ink },
  arrow: { color: T.hint },
  expIcon: { width: 42, height: 42, borderRadius: 14, backgroundColor: T.soft, borderWidth: 1, borderColor: T.mint, alignItems: 'center', justifyContent: 'center' },
  link: { color: T.ink, fontSize: 14, marginTop: 6 },
  fab: { position: 'absolute', right: 18, bottom: 108, backgroundColor: T.cta, borderRadius: 16, minHeight: 52, paddingVertical: 14, paddingHorizontal: 20, justifyContent: 'center' },
  fabText: { color: T.onTeal, fontWeight: '800', fontSize: 16 },
  tabDockWrap: { position: 'absolute', left: 18, right: 18, bottom: 0, paddingTop: 8, zIndex: 20 },
  tabBar: { flexDirection: 'row', justifyContent: 'space-around', backgroundColor: T.dock, borderWidth: 1, borderColor: T.glow, borderRadius: 24, padding: 6, minHeight: 64, overflow: 'hidden' },
  feedCard: { backgroundColor: T.card, borderWidth: 1, borderColor: T.line, borderRadius: 20, overflow: 'hidden' },
  feedRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, minHeight: ROW_MIN, paddingVertical: 12, paddingHorizontal: 16 },
  feedTile: { width: 36, height: 36, borderRadius: 12, alignItems: 'center', justifyContent: 'center', marginTop: 1 },
  feedTitle: { fontSize: 15, lineHeight: 20, color: T.body },
  feedStrong: { fontWeight: '800', color: T.ink },
  feedVerb: { fontWeight: '500', color: T.body },
  feedDetail: { fontSize: 13, color: T.muted, fontWeight: '600', marginTop: 2 },
  feedMeta: { fontSize: 12.5, color: T.hint, fontWeight: '600', marginTop: 3 },
  feedAmtCol: { alignItems: 'flex-end', flexShrink: 0, paddingTop: 1 },
  feedAmt: { fontSize: 16, fontWeight: '900', color: T.ink, fontVariant: ['tabular-nums'] },
  feedOrig: { fontSize: 12, color: T.hint, fontWeight: '600', fontVariant: ['tabular-nums'], marginTop: 2 },
  feedWas: { fontSize: 12, color: T.hint, fontWeight: '600', textDecorationLine: 'line-through', fontVariant: ['tabular-nums'], marginTop: 2 },
  struck: { textDecorationLine: 'line-through', color: T.muted },
  struckAmt: { textDecorationLine: 'line-through', color: T.muted },
  skel: { backgroundColor: '#e9eeea', borderRadius: 8 },
  feedChip: { flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', backgroundColor: T.card, borderWidth: 1, borderColor: T.line, borderRadius: 16, paddingVertical: 6, paddingHorizontal: 12, marginTop: 2, marginBottom: 2, maxWidth: '100%' },
  chipScroll: { marginHorizontal: -18, flexGrow: 0, marginTop: 8, marginBottom: 2 },
  chipRow: { paddingHorizontal: 18, gap: 8, alignItems: 'center' },
  filterChip: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 40, paddingHorizontal: 14, borderRadius: 20, backgroundColor: T.card, borderWidth: 1, borderColor: T.line, maxWidth: 220 },
  filterChipOn: { backgroundColor: T.cta, borderColor: T.cta },
  filterChipText: { fontSize: 14, fontWeight: '800', color: T.ink, flexShrink: 1 },
  filterChipTextOn: { color: T.onTeal },
  sectionHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginTop: 20, marginBottom: 8, marginHorizontal: 4 },
  sectionName: { flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1, minWidth: 0 },
  sectionTitle: { fontSize: 18, fontWeight: '900', color: T.ink, letterSpacing: -0.3, flexShrink: 1 },
  seeAll: { flexDirection: 'row', alignItems: 'center', gap: 2, minHeight: 36, paddingLeft: 10, justifyContent: 'center' },
  seeAllText: { fontSize: 14, fontWeight: '800', color: T.teal },
  sectionFoot: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', flexWrap: 'wrap' },
  sectionMore: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, minHeight: 48, paddingVertical: 12, paddingHorizontal: 8 },
  sectionMoreText: { fontSize: 14.5, fontWeight: '800', color: T.teal },
  feedChipText: { fontSize: 13.5, fontWeight: '800', color: T.ink, flexShrink: 1 },
  feedMsg: { alignItems: 'center', paddingHorizontal: 22, paddingTop: 56, paddingBottom: 24 },
  feedMsgCard: { backgroundColor: T.card, borderWidth: 1, borderColor: T.line, borderRadius: 20, paddingTop: 28 },
  feedMsgIcon: { width: 68, height: 68, borderRadius: 22, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  feedMsgTitle: { fontSize: 20, fontWeight: '900', color: T.ink, marginTop: 16, textAlign: 'center' },
  feedMsgBody: { fontSize: 14.5, color: T.body, fontWeight: '500', marginTop: 6, textAlign: 'center', lineHeight: 21 },
  tabItem: { flex: 1, alignItems: 'center', justifyContent: 'center', minHeight: 52, borderRadius: 18, paddingVertical: 4 },
  tabItemOn: { backgroundColor: T.name === 'dark' ? 'rgba(45, 212, 191, 0.16)' : 'rgba(15, 118, 110, 0.12)' },
  tabGlyph: { fontSize: 20, color: T.hint },
  tabLabel: { fontSize: 11, fontWeight: '700', color: T.hint, marginTop: 2 },
  tabOn: { color: T.teal },
  // ink sheet
  ink: { height: '92%', backgroundColor: T.bg, borderTopLeftRadius: 28, borderTopRightRadius: 28, overflow: 'hidden', borderWidth: 1, borderColor: T.glow },
  sheetHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 18, paddingVertical: 8, gap: 10 },
  sheetHeadBtn: { minHeight: 44, minWidth: 44, justifyContent: 'center', paddingHorizontal: 4 },
  inkCancel: { color: T.muted, fontWeight: '700', fontSize: 16 },
  inkTitle: { color: T.ink, fontWeight: '800', fontSize: 16, flexShrink: 1 },
  inkSave: { color: T.teal, fontWeight: '800', fontSize: 16 },
  inkSaveOff: { color: T.hint },
  bigRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', marginTop: 8, paddingHorizontal: 14 },
  ccyPill: { backgroundColor: T.elevated, borderWidth: 1, borderColor: T.line, borderRadius: 12, paddingVertical: 10, paddingHorizontal: 14, marginRight: 8, minHeight: 44, justifyContent: 'center' },
  ccyPillText: { color: T.teal, fontSize: 15, fontWeight: '800' },
  ccyCaret: { color: T.teal, fontSize: 12 },
  bigC: { color: T.muted, fontSize: 34, fontWeight: '800', marginRight: 3 },
  big: { color: T.ink, fontSize: 38, fontWeight: '800', letterSpacing: -1.2, flexShrink: 1, minWidth: 0, textAlign: 'center', padding: 0, borderBottomWidth: 2, borderBottomColor: 'transparent' },
  bigFocus: { borderBottomColor: T.teal },
  desc: { marginHorizontal: 18, marginTop: 6, textAlign: 'center', fontSize: 16, fontWeight: '700', color: T.ink, borderBottomWidth: 1, borderBottomColor: T.line, paddingTop: 8, paddingBottom: 12 },
  cpBox: { backgroundColor: T.card, borderWidth: 1, borderColor: T.line, borderRadius: 14, padding: 8, gap: 4 },
  cpBoxDark: { backgroundColor: '#ffffff10', borderColor: '#ffffff22' },
  cpSearch: { borderWidth: 1, borderColor: T.line, borderRadius: 10, paddingVertical: 8, paddingHorizontal: 12, color: T.ink, fontSize: 15 },
  cpSearchDark: { borderColor: '#ffffff22', color: '#ffffff' },
  cpRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 9, paddingHorizontal: 6, minHeight: 40 },
  cpTile: { width: 32, height: 32, borderRadius: 10, backgroundColor: '#e7f2ef', alignItems: 'center', justifyContent: 'center' },
  cpTileText: { color: T.teal, fontWeight: '800', fontSize: 13 },
  cpBoxV3: { gap: 4 },
  cpSearchV3: { backgroundColor: T.bg, borderWidth: 1, borderColor: T.line, borderRadius: 14, paddingVertical: 11, paddingHorizontal: 14, color: T.ink, fontSize: 16 },
  cpSection: { fontSize: 12, fontWeight: '800', letterSpacing: 1.1, textTransform: 'uppercase', color: T.muted, marginTop: 12, marginBottom: 4, marginHorizontal: 2 },
  cpRowV3: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingVertical: 8, minHeight: 56, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: T.line },
  cpTileV3: { width: 40, height: 40, borderRadius: 12, backgroundColor: T.bg, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 2 },
  cpTileOn: { backgroundColor: T.teal },
  cpTileTextV3: { color: T.ink, fontWeight: '900', fontSize: 16 },
  cpCodeV3: { fontWeight: '900', fontSize: 16, color: T.ink },
  cpNameV3: { fontSize: 13, color: T.muted, fontWeight: '600' },
  cpTick: { color: T.teal, fontWeight: '900', fontSize: 18 },
  cpScrim: { flex: 1, backgroundColor: '#00000066', justifyContent: 'flex-end' },
  cpPanel: { backgroundColor: T.card, borderTopLeftRadius: 28, borderTopRightRadius: 28, paddingHorizontal: 18, paddingTop: 16, paddingBottom: 26, width: '100%', maxWidth: 480, alignSelf: 'center', gap: 8 },
  cpHeadRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  cpHead: { fontSize: 19, fontWeight: '900', color: T.ink },
  cpDone: { fontSize: 16, fontWeight: '800', color: T.teal, paddingVertical: 8, paddingLeft: 12 },
  cpCode: { fontWeight: '800', fontSize: 14, color: T.ink, width: 44 },
  cpName: { flex: 1, fontSize: 14, color: T.muted },
  curRow: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: T.card, borderWidth: 1.5, borderColor: T.line, borderRadius: 12, padding: 14 },
  fx: { marginHorizontal: 18, marginTop: 10, padding: 12, borderRadius: 14, backgroundColor: T.elevated, gap: 4 },
  fxMain: { color: T.ink, fontSize: 17, fontWeight: '800' },
  fxSub: { color: T.muted, fontSize: 13 },
  fxBad: { backgroundColor: T.oweBg, borderWidth: 1, borderColor: T.red },
  fxErr: { color: T.bad, fontSize: 14, lineHeight: 19, fontWeight: '700' },
  fxLine: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 32 },
  fxLink: { color: T.ok, fontWeight: '800', fontSize: 13, paddingVertical: 6 },
  fxInput: { flex: 1, minWidth: 90, color: T.ink, fontSize: 16, fontWeight: '800', borderBottomWidth: 1, borderBottomColor: T.line, paddingVertical: 4 },
  convBox: { alignItems: 'center', gap: 2, marginTop: 2 },
  convMain: { fontSize: 16, fontWeight: '800', color: T.body },
  convArrow: { color: T.muted },
  pick: { flexDirection: 'row', gap: 8, paddingHorizontal: 18, paddingTop: 12, paddingBottom: 4, justifyContent: 'center', flexWrap: 'wrap' },
  payerList: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: 18, paddingTop: 4, justifyContent: 'center' },
  dp: { backgroundColor: T.elevated, borderWidth: 1, borderColor: T.line, borderRadius: 12, paddingVertical: 10, paddingHorizontal: 14, minHeight: 44, justifyContent: 'center' },
  dpRing: { borderColor: T.teal, backgroundColor: T.name === 'dark' ? 'rgba(45, 212, 191, 0.12)' : 'rgba(15, 118, 110, 0.10)' },
  dpOn: { backgroundColor: T.cta, borderColor: T.cta },
  dpText: { color: T.ink, fontSize: 13, fontWeight: '800' },
  dpB: { color: T.teal },
  seg: { flexDirection: 'row', marginHorizontal: 14, marginTop: 12, backgroundColor: T.card, borderRadius: 14, padding: 4, borderWidth: 1, borderColor: T.line },
  segItem: { flex: 1, alignItems: 'center', justifyContent: 'center', minHeight: 44, paddingVertical: 9, borderRadius: 11 },
  segOn: { backgroundColor: T.cta },
  segText: { color: T.muted, fontSize: 12.5, fontWeight: '800' },
  segTextOn: { color: T.onTeal },
  ppl: { backgroundColor: T.card, marginHorizontal: 14, marginTop: 12, borderRadius: 20, paddingHorizontal: 14, paddingVertical: 4, borderWidth: 1, borderColor: T.line },
  pRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10 },
  tog: { width: 44, height: 44, borderRadius: 12, backgroundColor: T.cta, alignItems: 'center', justifyContent: 'center' },
  togOff: { backgroundColor: T.elevated, borderWidth: 1, borderColor: T.line },
  togTick: { color: T.onTeal, fontWeight: '900', fontSize: 15 },
  step: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  stepBtn: { width: 32, height: 32, borderRadius: 10, borderWidth: 1.5, borderColor: T.line, alignItems: 'center', justifyContent: 'center' },
  stepText: { fontWeight: '900', fontSize: 18, color: T.teal },
  stepN: { minWidth: 22, textAlign: 'center', fontWeight: '900', fontSize: 16, color: T.ink },
  inpWrap: { flexDirection: 'row', alignItems: 'center', width: 104, borderWidth: 1.5, borderColor: T.line, borderRadius: 12, backgroundColor: T.bg, paddingHorizontal: 8 },
  inpF: { borderColor: T.teal, backgroundColor: 'white' },
  inpBad: { borderColor: T.red, backgroundColor: T.redS },
  inpPre: { color: T.muted, fontWeight: '800' },
  inp: { flex: 1, minWidth: 0, paddingVertical: 9, paddingHorizontal: 2, textAlign: 'right', fontWeight: '800', fontSize: 16, color: T.ink },
  signBtn: { width: 30, height: 36, borderRadius: 10, backgroundColor: T.soft, borderWidth: 1, borderColor: T.mint, alignItems: 'center', justifyContent: 'center' },
  signText: { fontWeight: '900', fontSize: 18, color: T.teal },
  bar: { height: 8, borderRadius: 4, backgroundColor: '#eef2ee', overflow: 'hidden', marginTop: 6 },
  barFill: { height: '100%', backgroundColor: T.teal },
  inkHint: { color: T.muted, fontSize: 12, marginHorizontal: 18, marginTop: 8 },
  val: { marginHorizontal: 14, marginTop: 10, borderRadius: 14, paddingVertical: 11, paddingHorizontal: 14, flexDirection: 'row', justifyContent: 'space-between', gap: 8 },
  valOk: { backgroundColor: T.owedBg },
  valBad: { backgroundColor: T.oweBg },
  valIdle: { backgroundColor: T.elevated },
  valText: { fontWeight: '800', fontSize: 14, flexShrink: 1 },
  valRight: { textAlign: 'right', flexShrink: 0 },
  valNarrow: { paddingHorizontal: 10, gap: 6 },
  valTextNarrow: { fontSize: 13 },
  inkError: { color: T.bad, marginHorizontal: 18, marginTop: 8, fontWeight: '600' },
  foot: { paddingHorizontal: 14, paddingTop: 12, paddingBottom: 26 },
  inkBtn: { backgroundColor: T.cta, borderRadius: 16, minHeight: 52, paddingVertical: 16, alignItems: 'center', justifyContent: 'center' },
  inkBtnOff: { backgroundColor: T.elevated },
  inkBtnText: { color: T.onTeal, fontWeight: '800', fontSize: 16 },
  inkBtnTextOff: { color: T.hint },
  discardWrap: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, backgroundColor: T.overlay, justifyContent: 'center', padding: 24 },
  discard: { backgroundColor: T.elevated, borderRadius: 20, padding: 20, gap: 4, borderWidth: 1, borderColor: T.line },
  discardTitle: { color: T.ink, fontWeight: '800', fontSize: 20 },
  discardCopy: { color: T.muted, fontSize: 14 },
  discardBtn: { backgroundColor: T.card, marginTop: 8 },
  // detail
  detailTitle: { fontSize: 22, fontWeight: '900', color: T.ink, textAlign: 'center' },
  detailAmt: { fontSize: 40, fontWeight: '900', letterSpacing: -1.5, color: T.ink },
  methodChip: { backgroundColor: T.soft, borderWidth: 1, borderColor: T.mint, borderRadius: 999, paddingVertical: 5, paddingHorizontal: 12, marginTop: 6 },
  methodChipText: { color: T.teal, fontWeight: '800', fontSize: 13 },
  lent: { borderTopWidth: 1, borderTopColor: T.line, paddingTop: 10, paddingBottom: 2 },
  lentText: { fontWeight: '900', fontSize: 15, textAlign: 'right' },
  histRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingVertical: 10, width: '100%', maxWidth: '100%' },
  histText: { color: T.ink, fontWeight: '700', fontSize: 14, flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, ...(Platform.OS === 'web' ? ({ whiteSpace: 'normal', overflowWrap: 'anywhere' } as object) : null) },
  histTime: { color: T.muted, fontSize: 12, fontWeight: '700', flexShrink: 0, paddingTop: 1 },
  del: { alignItems: 'center', paddingVertical: 16, marginTop: 16, borderRadius: 16, backgroundColor: T.redS, borderWidth: 1, borderColor: '#f1c9cf' },
  delText: { color: T.red, fontWeight: '900', fontSize: 16 },
  delBox: { marginTop: 16, backgroundColor: T.redS, borderRadius: 16, borderWidth: 1, borderColor: '#f1c9cf', padding: 14, gap: 4 },
  // settle
  pair: { flexDirection: 'row', alignItems: 'center', gap: 14, marginTop: 4 },
  pairArrow: { fontSize: 22, color: T.hint, fontWeight: '800' },
  settleAmtRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', maxWidth: '100%' },
  settleC: { fontSize: 28, fontWeight: '900', color: T.hint, marginRight: 4, flexShrink: 0 },
  settleAmt: { fontSize: 44, fontWeight: '900', letterSpacing: -1.5, color: T.ink, flexShrink: 1, textAlign: 'center', padding: 0 },
  notice: { marginTop: 14, backgroundColor: T.amberS, borderWidth: 1, borderColor: '#f0dcb4', borderRadius: 14, padding: 12 },
  noticeText: { color: T.amber, fontWeight: '700', fontSize: 13, lineHeight: 18 },
  undo: { borderRadius: 999, paddingVertical: 6, paddingHorizontal: 12, borderWidth: 1, borderColor: T.mint, backgroundColor: T.soft },
  undoText: { color: T.teal, fontWeight: '800' },
  snack: { position: 'absolute', left: 16, right: 16, bottom: 108, backgroundColor: T.hero, borderRadius: 14, paddingVertical: 14, paddingHorizontal: 16, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 12, borderWidth: 1, borderColor: T.teal },
  snackWeb: { alignSelf: 'center', width: 'auto', maxWidth: 448 },
  snackText: { color: T.heroInk, fontWeight: '700', flexShrink: 1 },
  snackAction: { color: T.aqua, fontWeight: '900' },
  openLink: { color: T.teal, fontWeight: '800', textAlign: 'center' },
  pairDummy: {},
}) }

let k = makeK(T)
registerThemeBinder((tokens) => {
  Object.assign(T, uiFrom(tokens))
  k = makeK(T)
})
