# Rules for Relay agents in this repo

This file is read by Relay's Planner, Coder and Reviewer agents. Humans: it's also the contract.

## How to gate a change behind a flag

Import the helper and wrap the NEW behaviour; keep the OLD behaviour as the `else` path, unchanged:

```js
import { isTreatment } from '../flags.js';

export async function signupPage(req) {
  if (await isTreatment(req, 'relay_signup_cta_copy')) {
    // new code (treatment)
  } else {
    // old code (control), exactly as before
  }
}
```

- `isTreatment(req, '<flag>')` is async and needs the `req` object. Use the exact flag name from the plan as a string literal.
- It fails closed: if Flagsmith is unreachable or the flag is missing, the old code runs.
- Prefer computing the differing values (text, markup) inside the branch rather than duplicating whole templates.

## Where agents may edit

Only files under `src/views/`. Never edit `src/flags.js`, `src/telemetry.js`, `src/server.js` or `package.json`.

## What the experiment measures

- **Primary metric:** signup conversion. A visitor who submits the form counts once (`signup` event).
- **Guardrail:** server errors (`signup_error`) plus Relay's kill switch on the error rate of the new path.
