/**
 * Multi-user collaboration spec — verifies two users sign in into
 * separate browser contexts and the app distinguishes them.
 *
 * The `users` fixture handles sign-in caching (per-account storageState
 * persisted to `~/.deepspace/playwright-states/`), context creation, and
 * cleanup. No need to manage browser contexts manually.
 */
import { test, expect } from 'deepspace/testing'
import { callIntegration } from './helpers/api'

test('two users render with their own names', async ({ users }) => {
  const [a, b] = await users(2)

  await Promise.all([a.page.goto('/'), b.page.goto('/')])

  // Signed-in Drawspace drops straight into the canvas editor.
  await expect(a.page.getByTestId('canvas-topbar')).toBeVisible({ timeout: 15_000 })
  await expect(b.page.getByTestId('canvas-topbar')).toBeVisible({ timeout: 15_000 })

  // The sidebar profile footer shows the signed-in user's own name.
  await expect(a.page.getByText(a.name!).first()).toBeVisible()
  await expect(b.page.getByText(b.name!).first()).toBeVisible()

  // Each context is its own session — no cross-contamination.
  await expect(a.page.getByText(b.name!)).toHaveCount(0)
  await expect(b.page.getByText(a.name!)).toHaveCount(0)
})

test('integrations the app does not list are refused for signed-in users too', async ({ users }) => {
  const [user] = await users(1)
  await user.page.goto('/')
  await expect(user.page.getByTestId('canvas-topbar')).toBeVisible({ timeout: 15_000 })
  expect((await callIntegration(user.page, 'fal/run-model')).status).toBe(404)
})
