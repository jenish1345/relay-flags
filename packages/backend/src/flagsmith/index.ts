import type { Config } from '../config.js';
import { FlagsmithClient } from './client.js';

export * from './client.js';
export * from './results.js';
export type * from './types.js';

export const makeFlagsmithClient = (cfg: Config['flagsmith']) =>
  new FlagsmithClient({
    apiUrl: cfg.apiUrl,
    adminApiKey: cfg.adminApiKey,
    projectId: cfg.projectId,
    environmentKey: cfg.environmentKey,
  });

/** Metric names Relay creates once per environment. Event names must match the sample app's trackEvent calls. */
export const RELAY_METRICS = {
  primary: { name: 'relay_signup', event: 'signup', aggregation: 'occurrence', direction: 'up' },
  guardrail: { name: 'relay_signup_error', event: 'signup_error', aggregation: 'occurrence', direction: 'down' },
} as const;
