/** Markdown for every comment Relay posts. One place, so the "voice" stays consistent. */
import type { Plan, Review } from '../agents/types.js';
import { headline, pct, probability, type Summary } from '../flagsmith/results.js';

const SIG = '\n\n<sub>🛰️ Relay Flags · agents earn their rollout</sub>';

export const ack = (runId: string) =>
  `👀 **Relay picked this up.** Planner → Coder → Reviewer are on it.\n\nRun \`${runId.slice(0, 8)}\`${SIG}`;

export const prBody = (p: Plan, agentBody: string, review: Review, issue: number, attempts: number) => `${agentBody}

---
### 🛰️ Relay
Closes #${issue}

| | |
|---|---|
| **Flag** | \`${p.flag_name}\` (created in Flagsmith, **off**) |
| **Task type** | ${p.task_type} |
| **Files in scope** | ${p.files_in_scope.map((f) => `\`${f}\``).join(', ')} |
| **Hypothesis** | ${p.hypothesis} |
| **Reviewer** | ✅ ${review.summary} (${attempts} attempt${attempts > 1 ? 's' : ''}) |

**What happens next**
1. A maintainer reviews and **merges** this PR. Merged code is safe: the flag is off, so users get the old path.
2. Relay redeploys the app and starts a Flagsmith experiment. The share of users on the new path comes from this agent's **trust score**.
3. If errors spike, the **kill switch** turns the flag off automatically.
4. At ≥95% win probability Relay posts a result card and **waits for \`/relay approve\` or \`/relay reject\`** from a maintainer. It never goes to 100% on its own.${SIG}`;

export const failed = (runId: string, step: string, why: string) =>
  `⚠️ **Relay stopped at \`${step}\`.**\n\n${why}\n\nRun \`${runId.slice(0, 8)}\`. Comment \`/relay ship\` to try again.${SIG}`;

export const reviewRejected = (issues: string[]) =>
  `🛑 **The Reviewer agent rejected the change** after the maximum number of attempts, so no PR was opened.\n\n${issues
    .map((i) => `- ${i}`)
    .join('\n')}${SIG}`;

export const experimentStarted = (a: {
  flag: string; weight: number; trust: number; tier: string; agent: string; taskType: string; dashboard: string; sha: string;
}) => `🧪 **Experiment live.** Merged \`${a.sha.slice(0, 7)}\` is deployed.

| | |
|---|---|
| **Flag** | \`${a.flag}\` |
| **New code path** | **${a.weight}%** of users (control: ${100 - a.weight}%) |
| **Why ${a.weight}%** | \`${a.agent}\` has trust **${a.trust.toFixed(3)}** for *${a.taskType}* tasks → tier "${a.tier}" |
| **Primary metric** | signup conversion (higher is better) |
| **Guardrail** | signup errors (must not increase) + kill switch |

The split is frozen for the life of this experiment. [Open in Flagsmith](${a.dashboard})${SIG}`;

export const deploySkipped = (why: string) =>
  `⚠️ **Deploy step skipped:** ${why}. The experiment may be running against old code.${SIG}`;

export function resultCard(s: Summary, weight: number, dashboard: string): string {
  const row = (name: string, v: Summary['control']) =>
    v ? `| ${name} | ${v.identities} | ${v.conversions} | ${pct(v.identities ? v.conversions / v.identities : 0)} |` : `| ${name} | n/a | n/a | n/a |`;
  return `## 📊 Result: ${headline(s, 'signups')}

| Variant | Users | Signups | Conversion |
|---|---|---|---|
${row('A: control (old code)', s.control)}
${row(`B: treatment (new code, ${weight}%)`, s.variant)}

**Lift:** ${s.lift !== null ? pct(s.lift) : 'n/a'} · **95% credible interval:** ${s.ciLow !== null ? `${pct(s.ciLow)} to ${pct(s.ciHigh!)}` : 'n/a'} · **Win probability:** ${s.winProbability !== null ? probability(s.winProbability) : 'n/a'}

### 🙋 A human decides
Relay will **not** roll this out to everyone without you. A maintainer, please comment:
- \`/relay approve\`: send 100% of users to version B, raise the agent's trust, and open a clean-up PR that removes the flag
- \`/relay reject\`: send everyone back to version A and lower the agent's trust

The experiment keeps collecting data until you decide. [Open in Flagsmith](${dashboard})${SIG}`;
}

export const lost = (s: Summary, before: number, after: number) =>
  `📉 **Control won.** ${headline(s, 'signups')}. Relay ended the experiment and **everyone is back on the old code path**.

Agent trust: ${before.toFixed(3)} → **${after.toFixed(3)}**${SIG}`;

export const killed = (a: { rate: number; controlRate: number | null; requests: number; windowS: number; threshold: number; before: number; after: number }) =>
  `🚨 **Kill switch fired.** The new code path errored on **${pct(a.rate)}** of ${a.requests} requests in the last ${a.windowS}s ` +
  `(control: ${a.controlRate === null ? 'n/a' : pct(a.controlRate)}, threshold ${pct(a.threshold)}).

Relay ended the experiment with the flag **disabled**, so every user is on the old code path again. No human action was needed.

Agent trust: ${a.before.toFixed(3)} → **${a.after.toFixed(3)}**${SIG}`;

export const approved = (login: string, before: number, after: number) =>
  `✅ **Approved by @${login}.** Version B is now served to **100%** of users.

Agent trust: ${before.toFixed(3)} → **${after.toFixed(3)}**. Opening a clean-up PR to remove the flag and the losing code path…${SIG}`;

export const rejected = (login: string, before: number, after: number) =>
  `↩️ **Rejected by @${login}.** Everyone is back on version A (old code path).

Agent trust: ${before.toFixed(3)} → **${after.toFixed(3)}**${SIG}`;

export const notAllowed = (login: string, roles: string[]) =>
  `🔒 @${login}, only repository ${roles.join(' / ')} users can approve or reject Relay rollouts.${SIG}`;

export const wrongState = (status: string) =>
  `ℹ️ Nothing to decide right now. This run is in state \`${status}\`. Relay asks for approval once the experiment reaches ≥95% win probability.${SIG}`;

export const cleanupOpened = (pr: number) => `🧹 Clean-up PR opened: #${pr}. Merging it removes the flag from the code, then Relay deletes it from Flagsmith.${SIG}`;
export const cleanupDone = (flag: string) => `🏁 **Done.** Flag \`${flag}\` was removed from the code and deleted from Flagsmith.${SIG}`;
export const cleanupFailed = (why: string) => `⚠️ Clean-up PR could not be created automatically: ${why}. The winner is still live at 100%.${SIG}`;
