'use strict';

/**
 * Envio de e-mail transacional via Resend (https://resend.com), sem dependência extra.
 * Variáveis: RESEND_API_KEY e EMAIL_FROM (ex.: "ReplyIA <nao-responda@seudominio.com>").
 * Sem elas, nada é enviado; para testar localmente use EMAIL_MODO_DEV=true
 * (os links aparecem no log; nunca use em produção).
 */

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Corpo simples e seguro: tudo que é texto do usuário passa por escapeHtml */
function montarMensagem({ titulo, paragrafos, botao }) {
  const ps = paragrafos.map((p) => `<p style="margin:0 0 14px;line-height:1.5">${escapeHtml(p)}</p>`).join('');
  const bt = botao
    ? `<p style="margin:22px 0"><a href="${escapeHtml(botao.url)}" style="background:#22d3ee;color:#04101f;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:10px;display:inline-block">${escapeHtml(botao.texto)}</a></p><p style="margin:0 0 14px;font-size:13px;color:#555">Se o botão não funcionar, copie este link no navegador:<br>${escapeHtml(botao.url)}</p>`
    : '';
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;color:#111"><h2 style="margin:0 0 16px">${escapeHtml(titulo)}</h2>${ps}${bt}<p style="margin:24px 0 0;font-size:12px;color:#777">ReplyIA</p></div>`;
  const texto = `${titulo}\n\n${paragrafos.join('\n\n')}${botao ? `\n\n${botao.texto}: ${botao.url}` : ''}\n\nReplyIA`;
  return { html, texto };
}

function criarEmail({ log, env = process.env, fetchImpl = fetch }) {
  const configurado = () => Boolean(env.RESEND_API_KEY && env.EMAIL_FROM);

  async function enviar({ para, assunto, titulo, paragrafos, botao }) {
    const { html, texto } = montarMensagem({ titulo: titulo || assunto, paragrafos, botao });

    if (!configurado()) {
      if (env.EMAIL_MODO_DEV === 'true') {
        log.info({ para, assunto, texto }, 'E-MAIL (modo dev, não enviado)');
        return { enviado: false, dev: true };
      }
      log.warn({ assunto }, 'E-mail não enviado: defina RESEND_API_KEY e EMAIL_FROM');
      return { enviado: false };
    }

    const res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.EMAIL_FROM, to: [para], subject: assunto, html, text: texto }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Resend respondeu HTTP ${res.status}`);
    return { enviado: true };
  }

  return { enviar, configurado, montarMensagem };
}

module.exports = { criarEmail, montarMensagem, escapeHtml };
