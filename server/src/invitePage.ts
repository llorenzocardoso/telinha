export const RELEASES_URL = "https://github.com/llorenzocardoso/telinha/releases/latest";

// O mesmo ícone de src/assets/telinha-logo.svg, embutido para a página não depender de arquivos.
const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" aria-hidden="true"><rect width="1024" height="1024" rx="236" fill="#18181B"/><g transform="translate(112 92) scale(4)"><path d="M62 46L44 14M138 46L156 14" stroke="#FAFAFA" stroke-width="16" stroke-linecap="round"/><rect x="10" y="44" width="180" height="142" rx="44" fill="#FAFAFA"/><rect x="32" y="66" width="136" height="98" rx="26" fill="#18181B"/><ellipse cx="72" cy="106" rx="13" ry="17" fill="#F4D31F"/><ellipse cx="128" cy="106" rx="13" ry="17" fill="#F4D31F"/><path d="M84 138Q100 152 116 138" fill="none" stroke="#F4D31F" stroke-width="10" stroke-linecap="round"/></g></svg>`;

/**
 * Página do link de convite. Com `webAppUrl`, quem não está num Windows de mesa (Mac, Linux,
 * celular) vai direto para a versão web, e no Windows o app abre com a web como alternativa.
 */
export function renderInvitePage(code: string, webAppUrl?: string): string {
  const deepLink = `telinha://join/${code}`;
  const webLink = webAppUrl ? `${webAppUrl.replace(/\/+$/, "")}/j/${code}` : null;
  const openApp = `window.location.href = ${JSON.stringify(deepLink)};`;
  const script = webLink
    ? `var ua = navigator.userAgent;
var windowsDesktop = /Windows NT/.test(ua) && !/Mobile|Android/.test(ua);
if (windowsDesktop) { ${openApp} } else { window.location.replace(${JSON.stringify(webLink)}); }`
    : openApp;
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Entrar na sala ${code} - Telinha</title>
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(LOGO_SVG)}">
<style>
  /* Mesmos tokens do app (src/styles/tokens.css), sem as fontes embutidas. */
  :root {
    color-scheme: dark;
    --bg: #18181b; --surface-1: #232327; --surface-4: #3e3e46; --line: #4a4a52;
    --text: #fafafa; --text-2: #dcdce1; --muted: #b4b4bd; --primary: #f4d31f; --primary-hover: #ffe34d;
    --font-sans: "Onest", "Segoe UI", system-ui, -apple-system, sans-serif;
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; background: var(--bg); color: var(--text); font-family: var(--font-sans); -webkit-font-smoothing: antialiased; }
  main { display: flex; width: 100%; max-width: 400px; flex-direction: column; gap: 24px; }
  header { display: flex; flex-direction: column; align-items: center; gap: 8px; text-align: center; }
  header svg { width: 72px; height: 72px; margin-bottom: 8px; }
  h1 { margin: 0; font-size: 34px; font-weight: 800; letter-spacing: -0.04em; }
  header p { margin: 0; color: var(--muted); font-size: 14px; }
  .card { display: flex; flex-direction: column; gap: 12px; padding: 24px; border-radius: 28px; background: var(--surface-1); }
  .label { color: var(--muted); font-size: 14px; font-weight: 600; }
  .code { font-size: 28px; font-weight: 800; letter-spacing: 0.1em; }
  .status { margin: 0 0 4px; color: var(--muted); font-size: 13px; line-height: 1.45; }
  .button { display: flex; align-items: center; justify-content: center; height: 52px; padding: 0 24px; border: 2px solid transparent; border-radius: 999px; font-size: 16px; font-weight: 700; text-decoration: none; transition: background 0.15s ease; }
  .button.primary { background: var(--primary); color: var(--bg); }
  .button.primary:hover { background: var(--primary-hover); }
  .button.outline { border-color: var(--line); color: var(--text); }
  .button.outline:hover { background: var(--surface-4); }
  .note { margin: 0; color: var(--muted); font-size: 14px; text-align: center; }
  .note a { color: var(--text-2); }
</style>
</head>
<body>
<main>
  <header>
    ${LOGO_SVG}
    <h1>telinha</h1>
    <p>Todo mundo na mesma tela.</p>
  </header>
  <section class="card" aria-labelledby="sala">
    <span class="label" id="sala">Convite para a sala</span>
    <span class="code">${code}</span>
    <p class="status" aria-live="polite">Abrindo o Telinha...</p>
    <a class="button primary" href="${deepLink}">Abrir no Telinha</a>${webLink ? `
    <a class="button outline" href="${webLink}">Entrar pelo navegador</a>` : ""}
  </section>
  <p class="note">Não abriu? <a href="${RELEASES_URL}">Baixe o Telinha</a></p>
</main>
<script>${script}</script>
</body>
</html>
`;
}
