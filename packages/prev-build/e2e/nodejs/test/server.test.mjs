import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { createApp } from '../dist/index.js'

async function withServer(run) {
  const server = createApp().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  try {
    await run(port)
  } finally {
    server.close()
    await once(server, 'close')
  }
}

test('GET /health', async () => {
  await withServer(async (port) => {
    const res = await fetch(`http://127.0.0.1:${port}/health`)
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
  })
})

test('GET /users/:id returns 404 when missing', async () => {
  await withServer(async (port) => {
    const res = await fetch(`http://127.0.0.1:${port}/users/99`)
    assert.equal(res.status, 404)
    assert.deepEqual(await res.json(), { error: 'not found' })
  })
})

test('POST /users rejects an empty name and creates a user', async () => {
  await withServer(async (port) => {
    const rejected = await fetch(`http://127.0.0.1:${port}/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '  ' }),
    })
    assert.equal(rejected.status, 400)

    const created = await fetch(`http://127.0.0.1:${port}/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: ' grace ' }),
    })
    assert.equal(created.status, 201)
    assert.deepEqual(await created.json(), { id: 2, name: 'grace' })
  })
})
