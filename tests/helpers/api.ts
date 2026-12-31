import type { Page } from '@playwright/test'

/** POST to an integration as the signed-in user of `page`, past any stubs. */
export async function callIntegration(page: Page, path: string) {
  return page.evaluate(async (target) => {
    const { token } = await (await fetch('/api/auth/token', { method: 'POST' })).json()
    const res = await fetch(`/api/integrations/${target}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: '{}',
    })
    return { status: res.status, body: await res.text() }
  }, path)
}
