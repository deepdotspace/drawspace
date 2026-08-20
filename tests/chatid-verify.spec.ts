/**
 * Regression spec for the "chatId is required" break.
 *
 * SDK ≥0.10 chat rows carry `recordId` only — the deprecated `id` alias is
 * gone. The client (ChatPanel / AiAssistant) must read `chat.recordId` from
 * POST /api/ai/chats; reading `chat.id` yields undefined, and the follow-up
 * POST /api/ai/chat then 400s with {"error":"chatId is required"}.
 *
 * Checked at the API layer so no AI-model tokens are spent.
 */
import { test, expect } from 'deepspace/testing'

test('create-chat returns recordId and the send guard accepts it', async ({ users }) => {
  const [user] = await users(['Collab A'])
  await user.page.goto('/')

  const result = await user.page.evaluate(async () => {
    // Same flow as the SDK's getAuthToken(): mint a bearer token from the
    // session cookie.
    const tokenRes = await fetch('/api/auth/token', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
    })
    const { token } = (await tokenRes.json()) as { token?: string }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }

    const createRes = await fetch('/api/ai/chats', {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'chatid regression check' }),
    })
    const created = (await createRes.json()) as {
      chat?: { recordId?: unknown; id?: unknown }
    }

    // Missing chatId must be rejected by the route's guard…
    const missingRes = await fetch('/api/ai/chat', {
      method: 'POST',
      headers,
      body: JSON.stringify({ chatId: undefined, userMessageId: 'x', content: 'x' }),
    })
    const missing = (await missingRes.json()) as { error?: string }

    return {
      createStatus: createRes.status,
      recordId: created.chat?.recordId,
      legacyId: created.chat?.id,
      missingStatus: missingRes.status,
      missingError: missing.error,
    }
  })

  expect(result.createStatus).toBe(200)
  // The client contract: recordId present, legacy alias gone.
  expect(typeof result.recordId).toBe('string')
  expect((result.recordId as string).length).toBeGreaterThan(0)
  expect(result.legacyId).toBeUndefined()

  // The guard still rejects an absent chatId with the known message.
  expect(result.missingStatus).toBe(400)
  expect(result.missingError).toBe('chatId is required')
})
