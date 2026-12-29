import { expect, test } from 'claude-code/testing'

import { addEdit, applyEdits, editPrompt, siblingCount } from '../hooks/edits'
import { buildRows } from '../hooks/flow'
import type { Edit } from '../types'

const STAMP = '\n[vome-instance] target=748d339f-ae52-4cc3-81d7-f7c93f1a8852 home="Home" ha=2026.12.4 components=158'
const light = (name: string) => ({ action: 'light.turn_on', target: { entity_id: `light.${name}` } })
const CONFIG = {
  id: 'demo',
  alias: 'Demo',
  triggers: [{ trigger: 'state', entity_id: 'binary_sensor.hall', to: 'on' }],
  actions: [
    light('one'),
    { if: { condition: 'state', entity_id: 'sun.sun', state: 'below_horizon' }, then: [light('two'), light('three')] },
    light('four'),
  ],
}
const PANE_PROPS = {
  title: 'Automation',
  isFocused: false,
  bodyColumns: 80,
  placement: 'dock' as const,
  scroll: { offset: 0, bodyRows: 40 },
  view: {},
}

test('edits are made on a copy, in order, inside branches and in a list of one written bare', () => {
  const edits: Edit[] = [
    { kind: 'move', parent: 'action', index: 2, to: 0, text: 'four' },
    { kind: 'remove', parent: 'action/2/then', index: 0, text: 'two' },
    { kind: 'enable', parent: 'action/2/if', index: 0, enabled: false, text: 'sun' },
  ]
  const draft = applyEdits(CONFIG, edits)
  expect(draft.actions).toEqual([
    light('four'),
    light('one'),
    { if: [{ condition: 'state', entity_id: 'sun.sun', state: 'below_horizon', enabled: false }], then: [light('three')] },
  ])
  expect(CONFIG.actions.length).toBe(3)
  expect(CONFIG.actions[0]).toEqual(light('one'))
  expect(siblingCount(CONFIG, 'action/1/then/0')).toBe(2)
  // The spelling from before 2024.10 is the same automation.
  expect(applyEdits({ action: [light('one'), light('two')] }, [{ kind: 'remove', parent: 'action', index: 0, text: '' }]).action).toEqual([light('two')])
})

test('moving a step on is one move, and moving it back is none', () => {
  const move = (index: number, to: number): Edit => ({ kind: 'move', parent: 'action', index, to, text: 'x' })
  const twice = addEdit(addEdit([], move(2, 1)), move(1, 0))
  expect(twice).toEqual([move(2, 0)])
  expect(addEdit(addEdit(twice, move(0, 1)), move(1, 2))).toEqual([])
  expect(editPrompt({ id: 'demo', alias: 'Demo', home: null }, twice)).toBe(
    'In the automation "Demo" (demo), move step 3 (x) to be step 1. Change nothing else.',
  )
})

for (const surface of ['terminal', 'vscode', 'desktop'] as const) {
  test(`clicking a step up plans it, and the plan goes to the prompt unsent (${surface})`, async ($, on) => {
    on('tool.call', { tool: 'mcp__vome__ha_get_automation' }, () => {
      const text = JSON.stringify({ id: 'demo', config: CONFIG }) + STAMP
      return { result: [{ type: 'text', text }], text }
    })
    on('ui.open', () => ({ value: { isPlaced: true } }))
    on('ui.log', () => ({ value: undefined }))
    const filled: { text: string; mode?: string }[] = []
    let sent = 0
    on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
    on('prompt.fill', (_, e) => {
      filled.push({ text: e.text, mode: e.mode })
      return { isFilled: true }
    })
    on('prompt.submit', ($$, e, next) => {
      sent++
      return next(e)
    })
    await $.tool.call({ tool: 'mcp__vome__ha_get_automation', automation: 'demo' })
    const ui = await $.ui.mount({
      plugin: 'vome-automation',
      surface,
      component: 'Pane',
      requestId: 'vome-automation',
      props: PANE_PROPS,
      viewport: { columns: 160, rows: 60 },
    })
    // Nothing is planned until a line is clicked and something chosen under it.
    expect((await ui.find({ key: 'up' })) === undefined).toBe(true)
    await ui.press({ key: 'row/action/2' })
    // The last step can only go up.
    expect((await ui.find({ key: 'down' })) === undefined).toBe(true)
    await ui.press({ key: 'up' })
    await ui.press({ key: 'up' })
    expect((await ui.find({ text: /Planned, not saved/ })) !== undefined).toBe(true)
    // It is now first, still chosen, and marked as changed.
    expect((await ui.find({ key: 'up' })) === undefined).toBe(true)
    await ui.press({ key: 'ask-plan' })
    expect(filled.length).toBe(1)
    expect(filled[0]!.text).toMatch(/In the automation "Demo" \(demo, home Home\), move step 3 \(.*light\.four.*\) to be step 1\. Change nothing else\./)
    expect(sent).toBe(0)

    await ui.press({ key: 'clear-plan' })
    await ui.press({ key: 'trial' })
    expect(filled[1]!.text).toMatch(/what would it do\?.*Don't run it/)
  })
}

test('a save clears the plan, and a prompt box that cannot be filled gets a copy', async ($, on) => {
  const NEXT = { ...CONFIG, actions: [CONFIG.actions[2], CONFIG.actions[0], CONFIG.actions[1]] }
  on('tool.call', { tool: 'mcp__vome__ha_get_automation' }, () => {
    const text = JSON.stringify({ id: 'demo', config: CONFIG }) + STAMP
    return { result: [{ type: 'text', text }], text }
  })
  on('tool.call', { tool: 'mcp__vome__ha_set_automation' }, () => {
    const text = JSON.stringify({ saved: true }) + STAMP
    return { result: [{ type: 'text', text }], text }
  })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('prompt.read', () => ({ value: { text: 'half a thought', cursor: 0 } }))
  on('prompt.fill', () => ({ isFilled: false, refusal: 'dialog' as const }))
  const copied: string[] = []
  on('ui.copy', (_, e) => {
    copied.push(e.text)
    return { value: { isCopied: true } } as never
  })
  await $.tool.call({ tool: 'mcp__vome__ha_get_automation', automation: 'demo' })
  const ui = await $.ui.mount({
    plugin: 'vome-automation',
    surface: 'vscode',
    component: 'Pane',
    requestId: 'vome-automation',
    props: PANE_PROPS,
    viewport: { columns: 160, rows: 60 },
  })
  await ui.press({ key: 'row/action/0' })
  await ui.press({ key: 'remove' })
  await ui.press({ key: 'ask-plan' })
  expect(copied.length).toBe(1)
  expect(copied[0]!).toMatch(/remove step 1 \(.*light\.one/)
  await $.tool.call({ tool: 'mcp__vome__ha_set_automation', automation_id: 'demo', config: NEXT })
  expect((await ui.find({ text: /Planned, not saved/ })) === undefined).toBe(true)
})

test('an automation from a blueprint shows what was filled in, not "no triggers"', () => {
  const rows = buildRows({ alias: 'x', use_blueprint: { path: 'housefly/notify.yaml', input: { hour: true } } }, null, null)
  expect(rows.map(row => row.text)).toEqual(['From a blueprint', 'housefly/notify.yaml', 'hour: true'])
})
