// What a click in the pane plans: moves, removals and steps switched off, tried
// on a copy of the automation, and the words that ask Claude to make them. The
// pane saves nothing itself. Pure: no `$` here.

import type { AutomationConfig, Edit, Json } from '../types'
import { describePath, isObj } from './flow'
import type { Row } from './flow'

type Obj = { [key: string]: Json }

/** Where Home Assistant's trace path starts in the config, plural spelling first. */
const ROOTS: Record<string, [string, string]> = {
  trigger: ['triggers', 'trigger'],
  condition: ['conditions', 'condition'],
  action: ['actions', 'action'],
}
const CONDITION_KEYS = ['conditions', 'and', 'or', 'not']

/** `action/1/then/0` as its list (`action/1/then`) and place in it; null for a branch's own row. */
export function splitPath(path: string): { parent: string; index: number } | null {
  const at = path.lastIndexOf('/')
  const last = path.slice(at + 1)
  return at > 0 && /^\d+$/.test(last) ? { parent: path.slice(0, at), index: Number(last) } : null
}

function keyIn(node: Obj, segment: string, isRoot: boolean): string | null {
  const names = isRoot ? ROOTS[segment] ?? [] : segment === 'conditions' ? CONDITION_KEYS : [segment]
  return names.find(name => node[name] != null) ?? null
}

/**
 * The list at `parent` inside `config`, for changing in place. Home Assistant
 * lets a list of one be written without the list; that is turned into one here.
 */
function listAt(config: AutomationConfig, parent: string): Json[] | null {
  let node: Json = config
  const segments = parent.split('/')
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!
    if (/^\d+$/.test(segment)) {
      if (!Array.isArray(node)) return null
      node = node[Number(segment)] ?? null
      continue
    }
    if (!isObj(node)) return null
    const key = keyIn(node, segment, i === 0)
    if (key === null) return null
    const isList = i === segments.length - 1 || /^\d+$/.test(segments[i + 1]!)
    if (isList && !Array.isArray(node[key])) node[key] = [node[key]!]
    node = node[key]!
  }
  return Array.isArray(node) ? node : null
}

/** How many steps share this one's list. */
export function siblingCount(config: AutomationConfig, path: string): number {
  const place = splitPath(path)
  return place ? listAt(structured(config), place.parent)?.length ?? 0 : 0
}

/** The automation with the planned edits made, in order; `config` is left alone. */
export function applyEdits(config: AutomationConfig, edits: readonly Edit[]): AutomationConfig {
  const draft = structured(config)
  for (const edit of edits) {
    const list = listAt(draft, edit.parent)
    if (!list || edit.index >= list.length) continue
    if (edit.kind === 'move') {
      const [item] = list.splice(edit.index, 1)
      list.splice(edit.to, 0, item!)
    } else if (edit.kind === 'remove') {
      list.splice(edit.index, 1)
    } else {
      const item = list[edit.index]
      if (!isObj(item!)) continue
      if (edit.enabled) delete item.enabled
      else item.enabled = false
    }
  }
  return draft
}

/** `edits` with one more; moving the same step on again stays one move, and moving it back is none. */
export function addEdit(edits: readonly Edit[], edit: Edit): Edit[] {
  const last = edits[edits.length - 1]
  if (last && last.parent === edit.parent) {
    if (last.kind === 'move' && edit.kind === 'move' && last.to === edit.index) {
      const rest = edits.slice(0, -1)
      return last.index === edit.to ? rest : [...rest, { ...last, to: edit.to }]
    }
    if (last.kind === 'enable' && edit.kind === 'enable' && last.index === edit.index) return edits.slice(0, -1)
  }
  return [...edits, edit]
}

/** One edit as a line somebody can read and Claude can act on. */
export function describeEdit(edit: Edit): string {
  const at = describePath(`${edit.parent}/${edit.index}`)
  if (edit.kind === 'move') return `move ${at} (${edit.text}) to be ${describePath(`${edit.parent}/${edit.to}`)}`
  if (edit.kind === 'remove') return `remove ${at} (${edit.text})`
  return `${edit.enabled ? 'switch on' : 'switch off, without removing,'} ${at} (${edit.text})`
}

export type Subject = { id: string; alias: string; home: string | null }

function named(on: Subject): string {
  return `the automation "${on.alias}" (${on.id}${on.home ? `, home ${on.home}` : ''})`
}

/** The planned edits as a prompt. */
export function editPrompt(on: Subject, edits: readonly Edit[]): string {
  if (edits.length === 1) return `In ${named(on)}, ${describeEdit(edits[0]!)}. Change nothing else.`
  const lines = edits.map((edit, i) => `${i + 1}. ${describeEdit(edit)}`)
  return `In ${named(on)}, make these changes in this order, each counted after the one before, and nothing else:\n${lines.join('\n')}`
}

/** The start of a request about one step, for the person to finish. */
export function changePrompt(on: Subject, row: Row): string {
  return `In ${named(on)}, change ${describePath(row.path)} (${row.text}) so that `
}

export function addPrompt(on: Subject, row: Row): string {
  const what = { '#trigger': 'a trigger', '#condition': 'a condition', '#action': 'a step' }[row.path]
  return what ? `In ${named(on)}, add ${what}: ` : `In ${named(on)}, add a step under "${describePath(row.path)}": `
}

/** The question worth asking about a step, by what the latest run did with it. */
export function stepQuestion(on: Subject, row: Row, runId: string | null): { label: string; text: string } {
  const step = `${describePath(row.path)} (${row.text})`
  const inRun = runId ? ` in run ${runId}` : ''
  const only = " Don't change anything."
  switch (row.tone) {
    case 'skipped':
      return { label: 'Why not reached?', text: `In ${named(on)}, why was ${step} not reached${inRun}?${only}` }
    case 'false':
      return { label: 'Why false?', text: `In ${named(on)}, why was ${step} false${inRun}? Show the values it compared.${only}` }
    case 'error':
      return { label: 'Why did it fail?', text: `In ${named(on)}, why did ${step} fail${inRun}, and what would fix it?${only}` }
    case 'ran':
      return { label: 'What did it do?', text: `In ${named(on)}, what did ${step} do${inRun}, and did the device follow?${only}` }
    default:
      return { label: 'What does it do?', text: `In ${named(on)}, what does ${step} do, and would it work right now?${only}` }
  }
}

export function whyNotPrompt(on: Subject): string {
  return (
    `Why did ${named(on)} not run when I expected it to? Compare its triggers with the history of those entities, ` +
    `then check its conditions, whether it is switched on, its mode and its recent runs. Don't change anything. I expected it `
  )
}

export function trialPrompt(on: Subject): string {
  return (
    `If ${named(on)} were triggered now, what would it do? Check each condition against the current states and go ` +
    `through the steps in order. Don't run it and don't change anything.`
  )
}

function structured(config: AutomationConfig): AutomationConfig {
  return JSON.parse(JSON.stringify(config)) as AutomationConfig
}
