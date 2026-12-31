import { defineConfig } from '@playwright/test'
import { chromiumLaunchOptions } from 'deepspace/testing'

// `deepspace test run [--port N]` sets DEEPSPACE_PORT. --strictPort and
// reuseExistingServer: false make a busy port fail instead of testing another app.
const PORT = Number(process.env.DEEPSPACE_PORT ?? 5173)
const BASE_URL = `http://127.0.0.1:${PORT}`

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  timeout: 30_000,
  retries: 0,
  // The signed-in specs share two test accounts, so files run one at a time.
  workers: 1,
  use: {
    baseURL: BASE_URL,
    headless: true,
    launchOptions: chromiumLaunchOptions(),
  },
  webServer: {
    command: `npx vite --port ${PORT} --strictPort --host 127.0.0.1`,
    cwd: '..',
    // Ready once the worker behind /api/* answers, not just vite.
    url: `${BASE_URL}/api/auth/ok`,
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
})
