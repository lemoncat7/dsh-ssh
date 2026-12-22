import assert from 'node:assert/strict'
import test from 'node:test'
import { terminalDesk, TerminalDeskState, deskLayoutMode } from '../lib/terminal-desk-state.js'
import { readTerminalStorage, writeTerminalStorage } from '../lib/terminal-workspace-state.js'

test('one browser desk merges older chats once and preserves split layout, focus and remote handles', async () => {
  const target = { profileId: 'host', path: '/work' }
  const other = new TerminalDeskState('other')
  const tab = other.open(target, true, true, 'other-left')
  await other.applyLayout(tab.id, 'vertical', async () => assert.fail('unexpected removal'))
  tab.panes[1].handle.id = 'other-right'
  other.setDirectory(tab.panes[1].id, '/work/subdir')
  other.focusPane(tab.id, tab.panes[1].id)
  other.open(target, true, true, 'already-present')

  const original = new TerminalDeskState('first')
  original.open(target, true, true, 'already-present')
  original.open(target, true, false)
  original.focus(original.tabs[0].id)
  const shared = terminalDesk('first')
  assert.equal(terminalDesk('other'), shared)
  assert.equal(shared.currentPane.handle.id, 'already-present')
  assert.equal(shared.tabs.length, 3)
  assert.equal(shared.tabs[1].filesOnly, true)
  assert.equal(new Set(shared.tabs.map(item => item.id)).size, 3)
  const panes = shared.tabs.flatMap(item => item.panes)
  assert.equal(new Set(panes.map(pane => pane.id)).size, 4)
  assert.ok(panes.every(pane => !pane.autoConnect))
  shared.focus(shared.tabs[2].id)
  assert.equal(deskLayoutMode(shared.activeTab), 'vertical')
  assert.equal(shared.currentPane.handle.id, 'other-right')
  assert.equal(shared.currentPane.directory, '/work/subdir')
  const temporary = shared.open({ ...target, temporary: { host: 'temp', username: 'test', port: 22 } }, true, true, 'temporary')
  assert.equal(terminalDesk('first').activeTab, temporary)
  assert.equal(readTerminalStorage('dsh-ssh:terminal-desk:v3').tabs.length, 3)

  const removed = []
  await shared.close(shared.tabs.map(item => item.id), async id => removed.push(id))
  assert.deepEqual(removed.sort(), ['already-present', 'other-left', 'other-right', 'temporary'])
  assert.equal(new TerminalDeskState('other', 'browser').tabs.length, 0)
})

test('migration prioritises the current chat within the existing 32-tab limit', () => {
  const source = new TerminalDeskState('full')
  for (let i = 0; i < 32; i++) source.open({ profileId: 'saved', path: '~' }, true, true, 'original-' + i)
  writeTerminalStorage('dsh-ssh:terminal-desk:v3', null)
  const restored = new TerminalDeskState('full', 'browser')
  assert.equal(restored.tabs.length, 32)
  assert.equal(restored.currentPane.handle.id, 'original-31')
  assert.throws(() => restored.open({ profileId: 'extra', path: '~' }), /32/)
})
