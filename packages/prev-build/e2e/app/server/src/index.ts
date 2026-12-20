import express from 'express'

interface User {
  id: number
  name: string
}

export function createApp() {
  const users: User[] = [{ id: 1, name: 'ada' }]
  let nextId = 2
  const app = express()
  app.use(express.json())

  app.get('/health', (_req, res) => {
    res.json({ ok: true })
  })

  app.get('/users', (_req, res) => {
    res.json(users)
  })

  app.get('/users/:id', (req, res) => {
    const id = Number(req.params.id)
    const user = users.find((item) => item.id === id)
    if (!user) {
      res.status(404).json({ error: 'not found' })
      return
    }
    res.json(user)
  })

  app.post('/users', (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
    if (!name) {
      res.status(400).json({ error: 'name required' })
      return
    }
    const user = { id: nextId++, name }
    users.push(user)
    res.status(201).json(user)
  })

  return app
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3100
  createApp().listen(port, () => {
    console.log(`listening on ${port}`)
  })
}
