/**
 * Background loops. Each loop never overlaps itself (a slow tick skips the next
 * interval instead of piling up) and one failing experiment never stops the loop.
 */
import type { Ctx } from '../pipeline/context.js';
import { componentLogger } from '../logger.js';
import { killSwitchTick } from './killSwitch.js';
import { resultsTick } from './resultsPoller.js';

const log = componentLogger('workers');

function loop(name: string, everyS: number, tick: () => Promise<void>) {
  let busy = false;
  const t = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await tick();
    } catch (err) {
      log.error({ worker: name, err: (err as Error).message }, 'worker tick failed');
    } finally {
      busy = false;
    }
  }, everyS * 1000);
  log.info({ worker: name, everyS }, 'worker started');
  return t;
}

export function startWorkers(ctx: Ctx) {
  const timers = [
    loop('kill-switch', ctx.config.kill.pollS, () => killSwitchTick(ctx)),
    loop('results', ctx.config.resultsPollS, () => resultsTick(ctx)),
  ];
  return () => timers.forEach(clearInterval);
}
