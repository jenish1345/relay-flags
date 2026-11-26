/**
 * Live end-to-end check of everything Relay does in Flagsmith, against a real instance:
 *   warehouse → metrics → flag + variant → experiment (uneven split) → start →
 *   real SDK traffic (exposures + conversions) → refresh/read results → complete → delete.
 *
 *   npm run smoke:flagsmith -w @relay/backend          (uses .env / bootstrap file)
 *
 * Flags: --keep (don't complete/delete), --users=600, --weight=20, --cr-control=0.10, --cr-variant=0.25
 */
import { Flagsmith } from '@flagsmith/nodejs';
import { loadConfig } from '../src/config.js';
import { makeFlagsmithClient, RELAY_METRICS, summarizeResults, headline } from '../src/flagsmith/index.js';

const arg = (name: string, d: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? d;
const keep = process.argv.includes('--keep');
const USERS = Number(arg('users', '600'));
const WEIGHT = Number(arg('weight', '20'));
const CR_CONTROL = Number(arg('cr-control', '0.10'));
const CR_VARIANT = Number(arg('cr-variant', '0.25'));

const cfg = loadConfig();
const fs = makeFlagsmithClient(cfg.flagsmith);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const step = (msg: string) => console.log(`\n▶ ${msg}`);

async function main() {
  step('warehouse');
  console.log(await fs.ensureWarehouse());

  step('metrics');
  const p = RELAY_METRICS.primary, g = RELAY_METRICS.guardrail;
  const primary = await fs.ensureMetric(p.name, p.event, p.aggregation, p.direction);
  const guard = await fs.ensureMetric(g.name, g.event, g.aggregation, g.direction);
  console.log({ primary: primary.id, guardrail: guard.id });

  step('flag + variant');
  const name = `relay_smoke_${Date.now().toString(36)}`;
  const flag = await fs.createMultivariateFlag(name, 'Relay smoke test');
  const variant = await fs.addVariant(flag.id, 'treatment', 'treatment');
  console.log({ flag: flag.id, variant: variant.id });

  step(`experiment (variant weight ${WEIGHT}%)`);
  const exp = await fs.createExperiment({
    featureId: flag.id, variantOptionId: variant.id, variantWeight: WEIGHT,
    name: `smoke ${name}`, hypothesis: 'treatment lifts signups',
    metrics: [{ metricId: primary.id, expected: 'increase' }, { metricId: guard.id, expected: 'not_increase' }],
  });
  await fs.startExperiment(exp.id);
  console.log({ experiment: exp.id, status: (await fs.getExperiment(exp.id)).status });

  step(`SDK traffic: ${USERS} users, conversion control=${CR_CONTROL} variant=${CR_VARIANT}`);
  const sdk = new Flagsmith({
    environmentKey: cfg.flagsmith.environmentKey,
    apiUrl: `${cfg.flagsmith.apiUrl}/api/v1/`,
    enableEvents: true,
    eventProcessorConfig: { eventsApiUrl: `${cfg.flagsmith.apiUrl}/api/` },
  });
  const seen: Record<string, number> = {};
  for (let i = 0; i < USERS; i++) {
    const id = `${name}_user_${i}`;
    const f = await sdk.getExperimentFlag(name, id); // records the exposure
    const v = f.enabled ? String(f.value) : 'off';
    seen[v] = (seen[v] ?? 0) + 1;
    if (Math.random() < (v === 'treatment' ? CR_VARIANT : CR_CONTROL)) sdk.trackEvent('signup', { identifier: id });
  }
  await sdk.close();
  console.log('served:', seen);

  step('results (refresh is async, done by the task processor)');
  console.log(await fs.refreshResults(exp.id));
  let summary = summarizeResults(null, primary.id, 'treatment');
  for (let i = 0; i < 30; i++) {
    await sleep(2000);
    const r = await fs.getResults(exp.id);
    if (r?.as_of) {
      summary = summarizeResults(r, primary.id, 'treatment');
      break;
    }
  }
  console.log(summary);
  console.log('headline:', headline(summary, 'signups'));

  if (keep) return console.log(`\n--keep: experiment ${exp.id} left running`);
  step('complete (rollout winner) + delete flag');
  await fs.completeExperiment(exp.id, 'variant', variant.id);
  await fs.deleteFlag(flag.id);
  console.log('ok');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
