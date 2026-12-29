import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

const html = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8')
const source = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf8')
const consoleSource = source.slice(source.indexOf('// ---------- API 控制台 ----------'), source.indexOf('function renderApiTable'))

function ui() {
  const nodes = new Map<string, any>()
  const $ = (selector: string) => {
    if (!nodes.has(selector)) {
      nodes.set(selector, {
        hidden: false, disabled: false, textContent: '', value: '', dataset: {}, onclick: undefined,
        style: {}, readOnly: false,
        select() { this.selected = true },
        remove() { this.removed = true },
      })
    }
    return nodes.get(selector)
  }
  const clipboardWrites: string[] = []
  const messages: string[] = []
  let clipboardFails = false
  let execCopy = false
  const fields: any[] = []
  const context = vm.createContext({
    $,
    fetchJSON: async (url: string) => {
      assert.equal(url, '/api/v1/settings/apikey')
      return { apiKey: 'ro_revealed_fixture' }
    },
    toast: (message: string) => messages.push(message),
    confirm: () => true,
    navigator: {
      clipboard: {
        writeText: async (value: string) => {
          if (clipboardFails) throw new Error('clipboard denied')
          clipboardWrites.push(value)
        },
      },
    },
    document: {
      createElement: () => {
        const field = { value: '', style: {}, readOnly: false, selected: false, removed: false, select() { this.selected = true }, remove() { this.removed = true } }
        fields.push(field)
        return field
      },
      body: { append() {} },
      execCommand: () => execCopy,
    },
  })
  vm.runInContext(consoleSource, context)
  return {
    $, context, clipboardWrites, messages,
    setClipboardFails: (value: boolean) => { clipboardFails = value },
    setExecCopy: (value: boolean) => { execCopy = value },
    fields,
  }
}

test('existing APPKEY has an accessible copy control only while the server reports one', () => {
  assert.match(html, /id="apikey-copy-current"[^>]*aria-label="复制已有 APPKEY"[^>]*title="复制已有 APPKEY"/)
  assert.match(html, /id="apikey-copy-current"[^>]*hidden/)
  assert.match(html, /id="apikey-copy"[^>]*aria-label="复制新生成的 APPKEY"/)
  const { $, context } = ui()
  vm.runInContext('renderApiKeyStatus(true, false)', context)
  assert.equal($('#apikey-copy-current').hidden, false)
  assert.equal($('#apikey-status').textContent, '已设置')
  vm.runInContext('renderApiKeyStatus(false, false)', context)
  assert.equal($('#apikey-copy-current').hidden, true)
  assert.equal($('#apikey-status').textContent, '未设置')
})

test('re-copying fetches the existing APPKEY only on click, copies without showing it, and has a manual fallback', async () => {
  const { $, context, clipboardWrites, messages, setClipboardFails, setExecCopy, fields } = ui()
  $('#apikey-reveal-row').hidden = true
  vm.runInContext('renderApiKeyStatus(true, false)', context)
  await $('#apikey-copy-current').onclick()
  assert.deepEqual(clipboardWrites, ['ro_revealed_fixture'])
  assert.equal($('#apikey-reveal-row').hidden, true)
  assert.equal($('#apikey-value').textContent, '')
  assert.equal(messages.at(-1), '已复制')

  setClipboardFails(true)
  await $('#apikey-copy-current').onclick()
  assert.equal($('#apikey-reveal-row').hidden, false)
  assert.equal($('#apikey-value').textContent, 'ro_revealed_fixture')
  assert.equal(messages.at(-1), '无法自动复制，请手动选择密钥复制')
  assert.ok(fields.at(-1).removed)

  $('#apikey-reveal-row').hidden = true
  $('#apikey-value').textContent = ''
  setExecCopy(true)
  await $('#apikey-copy-current').onclick()
  assert.equal(messages.at(-1), '已复制')
  assert.equal($('#apikey-reveal-row').hidden, true)
})
