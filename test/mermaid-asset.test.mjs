import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { registerSshApi } from '../lib/api.js'

test('Mermaid browser asset is served offline in plain and gzip form with the same module bytes', async t => {
  let route
  registerSshApi({ register(v) { route = v; return () => {} } }, '/ssh-local/v1', {})
  const server = createServer((req,res) => { void route.handler(req,res) })
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  const url = `http://127.0.0.1:${server.address().port}/ssh-local/v1/assets/mermaid-renderer.js`
  const expected = await readFile(new URL('../lib/mermaid-renderer.js',import.meta.url))
  for (const encoding of ['identity','gzip']) {
    const response = await fetch(url,{headers:{'Accept-Encoding':encoding}})
    assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/javascript/)
    assert.equal(response.headers.get('content-encoding'),encoding==='gzip'?'gzip':null)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),expected)
  }
  assert.equal((await fetch(url,{headers:{Origin:'https://unrelated.test'}})).status,403)
})
