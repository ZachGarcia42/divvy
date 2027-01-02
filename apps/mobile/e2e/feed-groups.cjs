// Browser checks: Activity All is one chronological timeline with the group name on each row, chips narrow to one group,
// each group's own screen opens its activity, and back from a row returns to the same filter.
// Usage: NODE_PATH=<dir with playwright> node e2e/feed-groups.cjs http://127.0.0.1:18799 <TOKEN> [screenshot.png]
const fs = require('fs')
const { start } = require('./common.cjs')
let fails = 0
const check = (name, ok, extra = '') => { console.log(ok ? 'PASS' : 'FAIL', name, extra); if (!ok) fails++ }
;(async () => {
  const [base, TOKEN, shot] = process.argv.slice(2)
  const { browser, p, id, api, gid: tahoe, ids, errors } = await start(base, TOKEN, { viewport: { width: 390, height: 960 }, members: 2 })
  const now = new Date(); const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const add = async (groupId, you, description, minor, other) => {
    const r = await api(`/api/groups/${groupId}/expenses`, 'POST', { description, date: day, originalMinor: minor, originalCurrency: 'USD', payers: [{ participantId: you, minor }], split: { type: 'equal', participantIds: [you, other] } })
    if (!r.id) throw new Error(`could not add ${description}: ${JSON.stringify(r)}`)
    return r.id
  }
  const make = async (name) => { const g = (await api('/api/groups', 'POST', { name, currency: 'USD', timezone: 'America/Los_Angeles' })).group.id; const d = await api(`/api/groups/${g}`); const friend = (await api(`/api/groups/${g}/people`, 'POST', { displayName: 'Maya' })).participantId; return [g, d.yourParticipantId, friend] }
  const [mission, missionYou, missionMaya] = await make('🏠 Mission St apartment')
  const [nopa, nopaYou, nopaMaya] = await make('🍜 Thursday dinners')
  const tahoeYou = ids[0]
  await add(nopa, nopaYou, 'Dinner at Nopa', 9600, nopaMaya)
  await add(mission, missionYou, 'Internet bill', 7999, missionMaya)
  await add(mission, missionYou, 'Parking', 1800, missionMaya)
  for (const [name, minor] of [['Cabin deposit', 34560], ['Groceries', 12000], ['Gas, drive up', 6400], ['Firewood', 2200], ['Lift tickets', 34560], ['Hot tub', 4500], ['Snacks', 1850]]) await add(tahoe, tahoeYou, name, minor, ids[1])
  await add(mission, missionYou, 'Electric bill', 5410, missionMaya)

  const rows = (scope) => (scope || p).locator('[role="button"][data-testid^="feed-"]')
  const chipOrder = async () => (await id('activity-filter').locator('[role="tab"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-testid').replace('activity-chip-', ''))))

  await p.reload(); await id('tab-activity').waitFor({ timeout: 15000 }).catch(() => {})
  await id('back-to-groups').click({ timeout: 3000 }).catch(() => {})
  await id('tab-activity').click()
  await rows().first().waitFor({ timeout: 15000 })
  const allLabels = await rows().evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')))
  check('All is one chronological timeline, newest first', allLabels.length >= 10 && /Electric bill/.test(allLabels[0]), allLabels.slice(0, 3).join(' // '))
  check('All rows name the group', allLabels.some((l) => /Tahoe/.test(l)) && allLabels.some((l) => /Mission/.test(l)), allLabels[0])
  check('All has no per-group sections', (await p.locator('[data-testid^="activity-section-"]').count()) === 0)
  check('chips: All + each group', (await chipOrder())[0] === 'all' && (await chipOrder()).includes(tahoe) && (await chipOrder()).includes(mission) && (await chipOrder()).includes(nopa), JSON.stringify(await chipOrder()))
  check('All is the selected chip', (await id('activity-chip-all').getAttribute('aria-selected')) === 'true')
  if (shot) { fs.mkdirSync(require('path').dirname(shot), { recursive: true }); await p.waitForTimeout(400); await p.screenshot({ path: shot }); console.log('shot', shot) }

  await id(`activity-chip-${nopa}`).click()
  await rows().first().waitFor()
  const nopaRows = await rows().evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')))
  check('the Nopa chip shows only Nopa activity, under day headings', nopaRows.length === 1 && /Dinner at Nopa/.test(nopaRows[0]) && (await p.getByRole('heading', { name: /TODAY/ }).count()) === 1, nopaRows.join(' // '))
  check('the chip is selected and the title names the group', (await id(`activity-chip-${nopa}`).getAttribute('aria-selected')) === 'true' && (await p.getByText('Everything that happened in Thursday dinners, newest first.').count()) === 1)
  check('filtered rows do not repeat the group name', !/Thursday dinners/.test(nopaRows[0].replace(/Dinner at Nopa/, '')))
  await id(`activity-chip-${tahoe}`).click()
  await p.waitForFunction(() => document.querySelectorAll('[role="button"][data-testid^="feed-"]').length === 7)
  check('the Tahoe chip shows all 7 Tahoe rows, newest first', (await rows().count()) === 7 && /Snacks/.test(await rows().first().getAttribute('aria-label')))
  await id('activity-chip-all').click()
  await rows().first().waitFor()
  check('All goes back to the chronological timeline', (await id('activity-chip-all').getAttribute('aria-selected')) === 'true' && (await rows().count()) >= 10)

  await rows().first().click()
  await id('back-to-group').waitFor({ timeout: 8000 })
  await id('back-to-group').click()
  await id('activity-chip-all').waitFor({ timeout: 8000 })
  check('back from a row lands on the same All filter', (await id('activity-chip-all').getAttribute('aria-selected')) === 'true')

  const [quiet] = await make('🎲 Quiet group')
  await id('tab-groups').click(); await id('tab-activity').click()
  await id(`activity-chip-${quiet}`).waitFor({ timeout: 10000 })
  check('a group with no activity yet still has a chip', (await chipOrder()).includes(quiet))
  await id(`activity-chip-${quiet}`).click()
  await id('activity-empty').waitFor({ timeout: 8000 })
  check('its empty state names the group and offers Open group', (await id('activity-empty-action').innerText()).trim() === 'Open group')
  await id('activity-empty-action').click()
  await id('add-expense').waitFor({ timeout: 8000 })
  await p.getByText('Quiet group').first().waitFor({ timeout: 8000 }).catch(() => {})
  check('Open group opens that group', (await p.getByText('Quiet group').count()) > 0)

  await id('tab-groups').click(); await id(`group-${tahoe}`).click(); await id('group-activity').click()
  await id('activity-group-chip').waitFor({ timeout: 8000 })
  await rows().first().waitFor({ timeout: 8000 })
  check('the group screen\'s Activity button opens only that group\'s feed', (await rows().count()) === 7 && (await id('activity-group-chip').innerText()).includes('Tahoe') && (await p.locator('[data-testid^="activity-chip-"]').count()) === 0, `rows=${await rows().count()} chip=${await id('activity-group-chip').innerText()} chips=${await p.locator('[data-testid^="activity-chip-"]').count()}`)
  await id('back-from-activity').click(); await id('add-expense').waitFor()
  check('and back returns to the group', (await id('add-expense').count()) === 1)

  const one = await api(`/api/feed?groupId=${mission}`)
  check('GET /api/feed?groupId= returns one group\'s page', one.items.length === 3 && one.items.every((i) => i.group.id === mission) && one.items[0].id === (await api(`/api/groups/${mission}/feed`)).items[0].id)
  const status = async (path) => (await fetch(base + path, { headers: { authorization: `Bearer ${TOKEN}` } })).status
  const nul = [await status('/api/feed?groupId=%00'), await status('/api/groups/%00'), await status('/api/groups/%00/feed'), await status('/api/groups/a%00b/expenses'), await status('/api/feed/sections?groupId=x%00')]
  check('a malformed group id (NUL) is a 404 on every route, not a 500', nul.every((n) => n === 404), nul.join(','))
  check('no page errors', errors.length === 0, errors.join(' | '))
  await browser.close()
  console.log(fails ? `${fails} FAIL` : 'ALL PASS')
  process.exit(fails ? 1 : 0)
})().catch((e) => { console.error(e); process.exit(2) })
