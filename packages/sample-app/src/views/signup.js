/**
 * The signup page body. Relay's agents change THIS file (and other files in
 * src/views/) behind flags. See RELAY.md for the rules.
 */

export async function signupPage(req) {
  const headline = 'Create your account';
  const subline = 'Join Acme Notes to keep your ideas in one place.';
  const cta = 'Sign up';

  return `
    <h1>${headline}</h1>
    <p class="sub">${subline}</p>
    <form method="post" action="/signup">
      <label>Email <input type="email" name="email" required placeholder="you@example.com"></label>
      <button type="submit">${cta}</button>
    </form>`;
}
