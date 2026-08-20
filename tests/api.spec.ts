import { test, expect } from '@playwright/test'

test.describe('API tests', () => {
  test('auth proxy forwards to auth worker', async ({ request }) => {
    const res = await request.get('/api/auth/ok')
    expect(res.ok()).toBeTruthy()
  })

  test('WebSocket endpoint exists', async ({ page }) => {
    // The app itself sits behind the sign-in gate, so open a socket directly:
    // record rooms accept anonymous connections, and a successful open proves
    // the /ws route is wired through to the Durable Object.
    await page.goto('/')
    const opened = await page.evaluate(
      () =>
        new Promise<boolean>((resolve) => {
          const ws = new WebSocket(`ws://${location.host}/ws/api-spec-endpoint-check`)
          const done = (ok: boolean) => {
            try {
              ws.close()
            } catch {
              /* already closed */
            }
            resolve(ok)
          }
          ws.onopen = () => done(true)
          ws.onerror = () => done(false)
          setTimeout(() => done(false), 10_000)
        }),
    )
    expect(opened).toBe(true)
  })
})
