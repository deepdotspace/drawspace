import { test, expect } from '@playwright/test'

test.describe('API tests (signed out)', () => {
  test('auth proxy forwards to auth worker', async ({ request }) => {
    expect((await request.get('/api/auth/ok')).ok()).toBeTruthy()
  })

  test('integrations that are not listed answer 404', async ({ request }) => {
    for (const path of ['not-a-real-integration/none', 'openai/chat-completion', 'google/gmail-list']) {
      const res = await request.post(`/api/integrations/${path}`, { data: {} })
      expect(res.status(), path).toBe(404)
      expect((await res.json()).error, path).toContain('not enabled for this app')
    }
  })

  test('an encoded path cannot reach another API route', async ({ request }) => {
    const res = await request.post('/api/integrations/not-a-real-integration/..%2F..%2Fusers%2Fme', { data: {} })
    expect(res.status()).toBe(404)
  })

  test('actions and debug routes need sign-in', async ({ request }) => {
    expect((await request.post('/api/actions/constructor', { data: {} })).status()).toBe(401)
    expect((await request.get('/api/debug/state')).status()).toBe(401)
  })

  test('missing API routes and files are 404, client routes load the app', async ({ request }) => {
    const api = await request.post('/api/nope', { data: {} })
    expect(api.status()).toBe(404)
    expect(await api.json()).toEqual({ error: 'not_found' })
    expect((await request.get('/assets/missing-abc123.js')).status()).toBe(404)
    const page = await request.get('/board')
    expect(page.status()).toBe(200)
    expect(await page.text()).toContain('<div id="root">')
  })
})
