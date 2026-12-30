import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { beforeEach, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import './edit-listing-register.mjs'
import { editListingState, resetEditListingState } from './edit-listing-register.mjs'
import type { ApiListing } from '../../src/types'

// Install module stubs before loading the client component.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { EditListingForm } = require('../../src/components/EditListingForm') as typeof import('../../src/components/EditListingForm')

const listing: ApiListing = {
  id: 'ioscope', name: 'ioscope', description: 'Stored description', category: 'Data', price_per_call: 0.0011,
  payment_model: 'pay-per-call', seller_wallet: `0x${'11'.repeat(20)}`, auth_type: 'bearer',
  encrypted_key: 'must-never-render', credential_configured: true, auth_param_name: null,
  endpoint_url: 'https://seller.example/ioscope', method: 'POST', example_request: '{"query":"stored"}',
  example_response: '{"stored":true}', score: 9, uptime: 100, created_at: '2026-01-01T00:00:00.000Z',
  is_active: true, verified_at: '2026-01-01T00:00:00.000Z', expected_status_codes: null,
  body_required: true, dynamic_path_supported: false, path_parameters: [],
  query_parameters: [{ name: 'limit', type: 'integer', required: false, example: 10 }],
}

beforeEach(resetEditListingState)

test('existing listing renders exact stored edit values without analysis or mutation on open', () => {
  const html = renderToStaticMarkup(React.createElement(EditListingForm, {
    listing, onClose: () => {}, onListingChange: () => {},
  }))
  assert.equal(editListingState.requests.length, 0)
  for (const value of ['ioscope', 'Stored description', 'https://seller.example/ioscope',
    '{&quot;query&quot;:&quot;stored&quot;}', '{&quot;stored&quot;:true}', '0.0011']) assert.ok(html.includes(value), value)
  assert.match(html, /Configured · leave blank to keep/)
  assert.doesNotMatch(html, /must-never-render/)
})

test('edit workspace mirrors Seller structure but exposes existing-listing lifecycle actions', () => {
  const html = renderToStaticMarkup(React.createElement(EditListingForm, {
    listing, onClose: () => {}, onListingChange: () => {},
  }))
  for (const label of ['API Setup', 'Request &amp; Response', 'Pricing &amp; Publish', 'Mahshar Assistant',
    'Analyze', 'Save changes', 'Deactivate', 'Preview']) assert.ok(html.includes(label), label)
  assert.doesNotMatch(html, />Publish API</)
})

test('Edit Listing places its one primary Analyze action with Preview and Save at the bottom', () => {
  const html = renderToStaticMarkup(React.createElement(EditListingForm, {
    listing, onClose: () => {}, onListingChange: () => {},
  }))
  const setup = html.slice(html.indexOf('API Setup'), html.indexOf('Request &amp; Response'))
  const publish = html.slice(html.indexOf('Pricing &amp; Publish'))
  assert.doesNotMatch(setup, />Analyze<\/button>/)
  assert.equal(html.match(/>Analyze<\/button>/g)?.length, 1)
  assert.ok(publish.indexOf('>Preview</button>') < publish.indexOf('>Analyze</button>'))
  assert.ok(publish.indexOf('>Analyze</button>') < publish.indexOf('>Save changes</button>'))
  assert.match(publish, /No unsaved changes/)
})

test('draft analysis and preview are explicit, advisory, and non-publishing in source', () => {
  const source = readFileSync('src/components/EditListingForm.tsx', 'utf8')
  assert.match(source, /draft: true/)
  assert.match(source, /Apply suggestions/)
  assert.match(source, /setShowPreview\(true\)/)
  assert.match(source, /onClick=\{\(\) => void analyzeEndpoint\(\)\}/)
  assert.match(source, /Suggestions applied to this draft/)
  assert.doesNotMatch(source, /useEffect\([^)]*analyzeEndpoint/)
  assert.doesNotMatch(source, /is_active: true[\s\S]*PreviewModal/)
})

type Element = { type: unknown; props: Record<string, unknown> & { children?: unknown } }
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!node || typeof node !== 'object' || !('props' in node)) return []
  return [node as Element, ...elements((node as Element).props.children)]
}

// Runs the real component with stored hook state so its buttons can be pressed without a browser.
function interactiveEditForm(initial: ApiListing) {
  const slots: unknown[] = []
  let cursor = 0
  const hooks = React as unknown as Record<string, unknown>
  const original = { useState: hooks.useState, useMemo: hooks.useMemo, useRef: hooks.useRef }
  const render = () => {
    cursor = 0
    hooks.useState = (value: unknown) => {
      const slot = cursor++
      if (!(slot in slots)) slots[slot] = typeof value === 'function' ? value() : value
      return [slots[slot], (next: unknown) => { slots[slot] = typeof next === 'function' ? next(slots[slot]) : next }]
    }
    hooks.useMemo = (factory: () => unknown) => factory()
    hooks.useRef = (value: unknown) => ({ current: value })
    try { return elements(EditListingForm({ listing: initial, onClose: () => {}, onListingChange: () => {} })) }
    finally { Object.assign(hooks, original) }
  }
  return {
    messages: () => render().filter(item => item.type === 'div' && item.props.role === 'status').map(item => item.props.children),
    async press(label: string) {
      const button = render().find(item => item.type === 'button' && item.props.children === label)
      assert.ok(button, label)
      ;(button.props.onClick as () => void)()
      await new Promise(resolve => setTimeout(resolve, 10))
    },
    async renameAndSave(name: string) {
      const input = render().find(item => item.type === 'input' && item.props.maxLength === 120)!
      ;(input.props.onChange as (event: unknown) => void)({ target: { value: name } })
      await (render()[0].props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault() {} })
    },
  }
}

test('a failed verification that answers HTTP 200 shows the reason and never the verified message', async () => {
  const unverified = { ...listing, is_active: false, verified_at: null }
  const failed = interactiveEditForm(unverified)
  editListingState.respond = () => Response.json({ success: false, verified: false, error: 'Endpoint failed verification test' })
  await failed.press('Verify saved setup')
  assert.deepEqual(failed.messages(), ['Endpoint failed verification test'])
  assert.equal(editListingState.requests.length, 1)

  const passed = interactiveEditForm(unverified)
  editListingState.respond = (url: string) => url.endsWith('/verify')
    ? Response.json({ success: true, verified: true }) : Response.json({ api: { ...unverified, verified_at: '2026-02-01T00:00:00.000Z' } })
  await passed.press('Verify saved setup')
  assert.deepEqual(passed.messages(), ['This exact stored configuration is verified.'])
})

test('a refused activation or an oversized save shows the server text to the seller', async () => {
  const form = interactiveEditForm({ ...listing, is_active: false })
  editListingState.respond = () => Response.json({ error: 'Verify the endpoint before activation' }, { status: 409 })
  await form.press('Activate listing')
  assert.deepEqual(form.messages(), ['Verify the endpoint before activation'])

  editListingState.respond = () => Response.json({ error: 'Name is too long. The limit is 200 characters.', field: 'name' }, { status: 400 })
  await form.renameAndSave('New name')
  assert.deepEqual(form.messages(), ['Name is too long. The limit is 200 characters.'])
})
