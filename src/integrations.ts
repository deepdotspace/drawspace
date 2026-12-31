/**
 * Integrations this app may call, and who pays for each.
 *
 * - 'developer': the app owner pays (the default). Callers still need to sign in.
 * - 'user': the signed-in caller pays with their own credits.
 *
 * Only the integrations listed here can be called through /api/integrations;
 * any other name answers 404. Drawspace uses none.
 */

import type { AppIntegrations } from 'deepspace/worker'

export const integrations: AppIntegrations = {}
