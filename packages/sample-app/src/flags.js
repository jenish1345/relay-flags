/**
 * The ONE way this app reads Relay flags:
 *
 *   if (await isTreatment(req, 'relay_some_flag')) { new code } else { old code }
 *
 * - Uses Flagsmith's getExperimentFlag, which records an exposure for the experiment.
 * - Fails closed: any error (flag missing, Flagsmith down) → false → old code path.
 * - Remembers which variant each request saw, so telemetry and the page can report it.
 */
import { Flagsmith } from '@flagsmith/nodejs';

const apiUrl = (process.env.FLAGSMITH_API_URL ?? 'http://localhost:8000').replace(/\/+$/, '');

export const flagsmith = new Flagsmith({
  environmentKey: process.env.FLAGSMITH_ENVIRONMENT_KEY ?? '',
  apiUrl: `${apiUrl}/api/v1/`,
  enableEvents: true, // exposures + trackEvent go to Flagsmith's experiment warehouse
  eventProcessorConfig: { eventsApiUrl: `${apiUrl}/api/` },
  requestTimeoutSeconds: 3,
});

export async function isTreatment(req, flagName) {
  req.relayFlags ??= {};
  if (flagName in req.relayFlags) return req.relayFlags[flagName] === 'treatment';
  let variant = 'control';
  try {
    const flag = await flagsmith.getExperimentFlag(flagName, req.identity);
    if (flag.enabled && flag.value === 'treatment') variant = 'treatment';
  } catch (err) {
    console.warn(JSON.stringify({ msg: 'flag check failed, using control', flag: flagName, err: String(err) }));
  }
  req.relayFlags[flagName] = variant;
  return variant === 'treatment';
}

/** Conversion / guardrail events for Flagsmith experiments (names must match Relay's metrics). */
export function track(req, event) {
  try {
    flagsmith.trackEvent(event, { identifier: req.identity });
  } catch (err) {
    console.warn(JSON.stringify({ msg: 'trackEvent failed', event, err: String(err) }));
  }
}
