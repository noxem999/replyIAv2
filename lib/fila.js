'use strict';

/**
 * Anti-ban: fila de envio por cliente (uma sessão de WhatsApp).
 * Toda mensagem sai uma por vez, depois de 2 a 5 segundos "digitando".
 */

function criarFila({ delayMinMs = 2000, delayMaxMs = 5000, maxFila = 50 } = {}) {
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const randomDelay = () => delayMinMs + Math.floor(Math.random() * (delayMaxMs - delayMinMs + 1));

  // `s` é o objeto da sessão do cliente ({ sock, sendChain, pendingSends }).
  function sendHumanized(s, jid, content) {
    if ((s.pendingSends || 0) >= maxFila) {
      return Promise.reject(new Error('Fila de envio cheia'));
    }
    s.pendingSends = (s.pendingSends || 0) + 1;

    const task = (s.sendChain || Promise.resolve()).then(async () => {
      if (!s.sock) throw new Error('WhatsApp desconectado');
      try {
        await s.sock.sendPresenceUpdate('composing', jid);
      } catch (e) {
        /* presença é opcional */
      }
      await delay(randomDelay());
      const sock = s.sock; // pode ter reconectado durante a espera
      if (!sock) throw new Error('WhatsApp desconectado');
      try {
        await sock.sendPresenceUpdate('paused', jid);
      } catch (e) {
        /* presença é opcional */
      }
      return sock.sendMessage(jid, content);
    });

    s.sendChain = task
      .catch(() => {})
      .finally(() => {
        s.pendingSends -= 1;
      });
    return task;
  }

  return { sendHumanized, randomDelay, delay };
}

module.exports = { criarFila };
