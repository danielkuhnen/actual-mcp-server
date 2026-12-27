// The two pages people see: the permission screen and an error page. Portuguese,
// Fiwell colours, no external assets. Everything that comes from a client's own
// registration (its name, its redirect address) is escaped: anyone can register.

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

function layout(title, body) {
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
  :root { --navy: #334E68; --green: #35A18A; --bg: #F5F1EA; --text: #243B53; --muted: #627D98; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg);
    color: var(--text); font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 16px; }
  main { width: 100%; max-width: 440px; background: #fff; border-radius: 12px; padding: 28px;
    box-shadow: 0 6px 24px rgba(36, 59, 83, .12); }
  .brand { font-weight: 700; color: var(--navy); font-size: 20px; margin-bottom: 18px; }
  h1 { font-size: 20px; margin: 0 0 12px; }
  p { margin: 0 0 12px; }
  .muted { color: var(--muted); font-size: 14px; }
  ul { margin: 0 0 16px; padding-left: 20px; }
  .who { background: var(--bg); border-radius: 8px; padding: 10px 12px; margin: 0 0 16px; font-size: 14px; word-break: break-word; }
  .actions { display: flex; gap: 12px; margin-top: 20px; }
  button { flex: 1; font: inherit; font-weight: 600; border: 0; border-radius: 8px; padding: 12px; cursor: pointer; }
  .allow { background: var(--green); color: #fff; }
  .deny { background: #E4E7EB; color: var(--text); }
</style>
</head>
<body><main><div class="brand">Fiwell</div>${body}</main></body>
</html>`;
}

export function consentPage({ uid, clientName, redirectHost, email, isNewClient }) {
  const name = clientName ? escapeHtml(clientName) : 'Um aplicativo sem nome';
  return layout('Permitir acesso ao Fiwell', `
<h1>${name} quer acessar seu Fiwell</h1>
<div class="who">
  Conta: <strong>${escapeHtml(email)}</strong><br>
  Endereço do aplicativo: <strong>${escapeHtml(redirectHost)}</strong>
</div>
<p>Se você permitir, esse assistente de IA poderá, em seu nome:</p>
<ul>
  <li>ler os orçamentos que você tem no Fiwell;</li>
  <li>criar, alterar e apagar lançamentos, categorias e valores desses orçamentos.</li>
</ul>
${isNewClient ? '<p class="muted">É a primeira vez que este aplicativo pede acesso. Só permita se foi você quem acabou de conectar o Fiwell a um assistente de IA.</p>' : ''}
<form method="post" action="/interaction/${escapeHtml(uid)}/confirm">
  <div class="actions">
    <button class="deny" type="submit" name="decision" value="deny">Negar</button>
    <button class="allow" type="submit" name="decision" value="allow">Permitir</button>
  </div>
</form>`);
}

export function errorPage(message) {
  return layout('Não foi possível entrar', `
<h1>Não foi possível entrar</h1>
<p>${escapeHtml(message)}</p>
<p class="muted">Volte ao seu assistente de IA e tente conectar o Fiwell de novo.</p>`);
}
