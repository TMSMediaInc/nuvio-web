function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] || char
  );
}

export function renderLoginPage({ error, next }: { error: boolean; next: string }): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="theme-color" content="#0e0f12" />
<title>Nuvio · Sign in</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: radial-gradient(1200px 600px at 30% -10%, #1b1d26 0%, #0d0d0d 55%); color: #f5f5f5; font-family: "Inter", "Segoe UI", system-ui, sans-serif; }
  main { width: min(92vw, 420px); padding: 36px 32px 32px; border-radius: 24px; background: rgba(26, 26, 26, 0.92); box-shadow: 0 24px 80px rgba(0,0,0,0.55); }
  .brand { display: flex; align-items: center; gap: 12px; margin-bottom: 26px; }
  .brand img { width: 44px; height: 44px; border-radius: 12px; }
  .brand span { font-size: 26px; font-weight: 700; letter-spacing: 0.02em; }
  h1 { font-size: 20px; margin: 0 0 6px; font-weight: 600; }
  p { margin: 0 0 22px; color: #b3b3b3; font-size: 15px; line-height: 1.45; }
  label { display: block; font-size: 13px; color: #b3b3b3; margin-bottom: 8px; }
  input[type=password] { width: 100%; font-size: 18px; padding: 14px 16px; border-radius: 14px; border: 1px solid #333; background: #111; color: #fff; outline: none; }
  input[type=password]:focus { border-color: #f5f5f5; }
  .remember { display: flex; align-items: center; gap: 10px; margin: 16px 0 22px; font-size: 14px; color: #d0d0d0; }
  button { width: 100%; font-size: 17px; font-weight: 700; padding: 14px; border: none; border-radius: 999px; background: #f5f5f5; color: #111; cursor: pointer; }
  button:hover { background: #fff; }
  .error { margin: 0 0 16px; padding: 10px 14px; border-radius: 12px; background: rgba(207, 102, 121, 0.18); color: #ffb4c0; font-size: 14px; }
</style>
</head>
<body>
<main>
  <div class="brand"><img src="/icons/icon-192.png" alt="" /><span>Nuvio</span></div>
  <h1>Family sign-in</h1>
  <p>Enter the shared password to open the library.</p>
  ${error ? '<div class="error" role="alert">That password is not right. Try again.</div>' : ""}
  <form method="post" action="/login" autocomplete="on">
    <input type="hidden" name="next" value="${escapeHtml(next)}" />
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required autofocus />
    <label class="remember"><input type="checkbox" name="remember" checked /> Keep me signed in for 30 days</label>
    <button type="submit">Open Nuvio</button>
  </form>
</main>
</body>
</html>`;
}
