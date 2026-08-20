/**
 * Multi-user collaboration spec — verifies two users sign in into
 * separate browser contexts and the app distinguishes them.
 *
 * Pre-create the test accounts once (counted against your 10-cap):
 *   npx deepspace test-accounts create --email collab-a@deepspace.test --password TestPass123! --name "Collab A"
 *   npx deepspace test-accounts create --email collab-b@deepspace.test --password TestPass123! --name "Collab B"
 *
 * The `users` fixture handles sign-in caching (per-account storageState
 * persisted to `~/.deepspace/playwright-states/`), context creation, and
 * cleanup. No need to manage browser contexts manually.
 */
import { test, expect } from 'deepspace/testing'

test('two users render with their own names', async ({ users }) => {
  const [a, b] = await users(['Collab A', 'Collab B'])

  await Promise.all([a.page.goto('/'), b.page.goto('/')])

  // Signed-in Drawspace drops straight into the canvas editor.
  await expect(a.page.getByTestId('canvas-topbar')).toBeVisible({ timeout: 15_000 })
  await expect(b.page.getByTestId('canvas-topbar')).toBeVisible({ timeout: 15_000 })

  // The sidebar profile footer shows the signed-in user's own name.
  await expect(a.page.getByText('Collab A')).toBeVisible()
  await expect(b.page.getByText('Collab B')).toBeVisible()

  // Each context is its own session — no cross-contamination.
  await expect(a.page.getByText('Collab B')).toHaveCount(0)
  await expect(b.page.getByText('Collab A')).toHaveCount(0)
})
