/** Page shell. `data-relay` lists the variants this request saw (used by the traffic simulator). */
export function layout(req, body) {
  const seen = Object.entries(req.relayFlags ?? {}).map(([f, v]) => `${f}=${v}`).join(';');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Acme Notes</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 28rem; margin: 4rem auto; padding: 0 1rem; color: #1f2328; }
    .sub { color: #57606a; }
    form { display: grid; gap: .75rem; margin-top: 1.5rem; }
    input { display: block; width: 100%; padding: .5rem; margin-top: .25rem; font-size: 1rem; }
    button { padding: .6rem 1rem; font-size: 1rem; background: #1f6feb; color: #fff; border: 0; border-radius: 6px; cursor: pointer; }
    footer { margin-top: 3rem; font-size: .75rem; color: #8c959f; }
  </style>
</head>
<body data-relay="${seen}">
  ${body}
  <footer>build ${process.env.GIT_SHA?.slice(0, 7) ?? 'local'}</footer>
</body>
</html>`;
}
