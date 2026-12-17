'use strict';

/**
 * Cobrança recorrente com Asaas (https://docs.asaas.com).
 *
 * Fluxo: o cliente informa CPF/CNPJ em "Meu plano" -> criamos o cliente e a assinatura mensal
 * no Asaas (billingType UNDEFINED: ele escolhe Pix, boleto ou cartão na fatura) -> o Asaas chama
 * o nosso webhook quando o pagamento é confirmado -> renovamos data_vencimento em 30 dias.
 *
 * Variáveis: ASAAS_API_KEY, ASAAS_WEBHOOK_TOKEN, PLANO_VALOR (ex.: 97.00), PLANO_NOME (opcional),
 * ASAAS_ENV=production|sandbox (opcional: a chave já indica o ambiente).
 */

const crypto = require('crypto');
const { validarCpfCnpj, hojeBR, isUuid } = require('./regras');

const CICLO_DIAS = 30;
const EVENTOS_PAGO = new Set(['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED']);
const EVENTOS_ESTORNO = new Set(['PAYMENT_REFUNDED', 'PAYMENT_CHARGEBACK_REQUESTED']);
const EVENTOS_ASSINATURA_FIM = new Set(['SUBSCRIPTION_DELETED', 'SUBSCRIPTION_INACTIVATED']);

/** Erro com mensagem segura para mostrar ao usuário */
class ErroNegocio extends Error {
  constructor(mensagem, status = 400) {
    super(mensagem);
    this.name = 'ErroNegocio';
    this.status = status;
  }
}

const hashCurto = (s) => crypto.createHash('sha256').update(String(s)).digest();
function igualSeguro(a, b) {
  return crypto.timingSafeEqual(hashCurto(a), hashCurto(b));
}

function criarAsaas({ supabase, log, env = process.env, fetchImpl = fetch }) {
  const apiKey = env.ASAAS_API_KEY || '';
  const valor = Number(String(env.PLANO_VALOR || '').replace(',', '.'));
  const nomePlano = env.PLANO_NOME || 'ReplyIA';
  const producao = apiKey.startsWith('$aact_prod_') || (!apiKey.startsWith('$aact_hmlg_') && env.ASAAS_ENV === 'production');
  const baseUrl = producao ? 'https://api.asaas.com/v3' : 'https://api-sandbox.asaas.com/v3';
  const emAndamento = new Set();

  const configurado = () => Boolean(apiKey) && Number.isFinite(valor) && valor > 0;
  const info = () => ({ configurado: configurado(), valor: configurado() ? valor : null, nome: nomePlano, ambiente: producao ? 'producao' : 'sandbox' });

  async function chamar(metodo, caminho, corpo) {
    let res;
    try {
      res = await fetchImpl(baseUrl + caminho, {
        method: metodo,
        headers: { access_token: apiKey, 'Content-Type': 'application/json', 'User-Agent': 'ReplyIA/1.0' },
        body: corpo ? JSON.stringify(corpo) : undefined,
        signal: AbortSignal.timeout(15000),
      });
    } catch (e) {
      log.error({ caminho, err: e.message }, 'Asaas inacessível');
      throw new ErroNegocio('Não foi possível falar com o serviço de cobrança agora. Tente novamente em instantes.', 502);
    }

    let json = {};
    try {
      json = await res.json();
    } catch (e) {
      /* resposta sem corpo */
    }

    if (!res.ok) {
      const desc = json && json.errors && json.errors[0] && json.errors[0].description;
      log.error({ status: res.status, caminho, desc }, 'Erro na API do Asaas');
      if (res.status === 401 || res.status === 403) {
        throw new ErroNegocio('A cobrança está indisponível no momento. Fale com o suporte.', 502);
      }
      const erro = new ErroNegocio(desc || `Erro no serviço de cobrança (${res.status}).`, 400);
      erro.statusAsaas = res.status;
      throw erro;
    }
    return json;
  }

  async function salvar(usuarioId, campos) {
    const { error } = await supabase.from('usuarios').update(campos).eq('id', usuarioId);
    if (error) throw error;
  }

  /** Link da fatura em aberto (vencida primeiro, depois a pendente) */
  async function linkCobranca(user) {
    if (!user.asaas_subscription_id) return null;
    const id = encodeURIComponent(user.asaas_subscription_id);
    for (const status of ['OVERDUE', 'PENDING']) {
      const r = await chamar('GET', `/subscriptions/${id}/payments?status=${status}&limit=10`);
      const lista = Array.isArray(r.data) ? r.data.slice() : [];
      lista.sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate)));
      if (lista[0]) return lista[0].invoiceUrl || lista[0].bankSlipUrl || null;
    }
    return null;
  }

  async function assinar(user, cpfCnpj) {
    if (!configurado()) throw new ErroNegocio('A cobrança ainda não está configurada.', 503);
    const doc = validarCpfCnpj(cpfCnpj);
    if (!doc) throw new ErroNegocio('CPF ou CNPJ inválido.');
    if (emAndamento.has(user.id)) throw new ErroNegocio('Já estamos criando sua assinatura. Aguarde alguns segundos.', 409);

    emAndamento.add(user.id);
    try {
      if (user.assinatura_status === 'ativa' && user.asaas_subscription_id) {
        return { url: await linkCobranca(user), jaAssinante: true };
      }

      let customerId = user.asaas_customer_id;
      if (!customerId) {
        const c = await chamar('POST', '/customers', {
          name: user.nome,
          cpfCnpj: doc,
          email: user.email,
          externalReference: user.id,
        });
        customerId = c.id;
        await salvar(user.id, { asaas_customer_id: customerId });
      }

      const sub = await chamar('POST', '/subscriptions', {
        customer: customerId,
        billingType: 'UNDEFINED',
        value: valor,
        nextDueDate: hojeBR(),
        cycle: 'MONTHLY',
        description: `${nomePlano} - plano mensal`,
        externalReference: user.id,
      });
      await salvar(user.id, { asaas_subscription_id: sub.id, assinatura_status: 'ativa' });

      let url = null;
      try {
        url = await linkCobranca({ asaas_subscription_id: sub.id });
      } catch (e) {
        log.warn({ err: e.message }, 'Não foi possível buscar o link da primeira fatura');
      }
      return { url: url || sub.paymentLink || null };
    } finally {
      emAndamento.delete(user.id);
    }
  }

  async function cancelar(user) {
    if (!user.asaas_subscription_id || user.assinatura_status !== 'ativa') {
      throw new ErroNegocio('Você não tem uma assinatura ativa.');
    }
    try {
      await chamar('DELETE', `/subscriptions/${encodeURIComponent(user.asaas_subscription_id)}`);
    } catch (e) {
      if (!(e instanceof ErroNegocio) || e.statusAsaas !== 404) throw e; // 404 = já removida no Asaas
    }
    await salvar(user.id, { assinatura_status: 'cancelada' });
    return { ok: true };
  }

  /* ---------------- Webhook ---------------- */

  async function acharUsuario(payment) {
    const colunas = 'id, data_vencimento, assinatura_status';
    const tentativas = [];
    if (payment.subscription) tentativas.push(['asaas_subscription_id', payment.subscription]);
    if (payment.customer) tentativas.push(['asaas_customer_id', payment.customer]);
    if (isUuid(payment.externalReference)) tentativas.push(['id', payment.externalReference]);

    for (const [coluna, valorBusca] of tentativas) {
      const { data, error } = await supabase.from('usuarios').select(colunas).eq(coluna, valorBusca).maybeSingle();
      if (error) throw error;
      if (data) return data;
    }
    return null;
  }

  async function tratarPagamento(evento, payment) {
    if (!payment || typeof payment.id !== 'string') return { status: 'ignorado' };

    if (EVENTOS_PAGO.has(evento)) {
      const user = await acharUsuario(payment);
      if (!user) {
        log.warn({ paymentId: payment.id }, 'Pagamento do Asaas sem usuário correspondente');
        return { status: 'usuario-nao-encontrado' };
      }
      // Função SQL atômica: grava o pagamento e soma os dias numa só transação, uma única vez por pagamento
      const { data, error } = await supabase.rpc('registrar_pagamento_asaas', {
        p_payment_id: payment.id,
        p_usuario_id: user.id,
        p_valor: Number(payment.value) || 0,
        p_evento: evento,
        p_vencimento: payment.dueDate || null,
        p_dias: CICLO_DIAS,
      });
      if (error) throw error;
      if (!data) return { status: 'duplicado' }; // CONFIRMED seguido de RECEIVED, ou reenvio do Asaas
      log.info({ userId: user.id, paymentId: payment.id, ate: data }, 'Assinatura renovada');
      return { status: 'renovado', ate: data };
    }

    if (EVENTOS_ESTORNO.has(evento)) {
      const { data, error } = await supabase.rpc('estornar_pagamento_asaas', {
        p_payment_id: payment.id,
        p_dias: CICLO_DIAS,
      });
      if (error) throw error;
      if (!data) return { status: 'ignorado' }; // pagamento que nunca creditamos, ou já estornado
      log.warn({ paymentId: payment.id, ate: data }, 'Pagamento estornado: dias removidos');
      return { status: 'estornado', ate: data };
    }

    return { status: 'ignorado' };
  }

  async function tratarAssinatura(evento, subscription) {
    if (!subscription || typeof subscription.id !== 'string') return { status: 'ignorado' };
    const { error } = await supabase
      .from('usuarios')
      .update({ assinatura_status: 'cancelada' })
      .eq('asaas_subscription_id', subscription.id);
    if (error) throw error;
    return { status: 'assinatura-cancelada' };
  }

  async function processarEvento(body) {
    const evento = body && body.event;
    if (typeof evento !== 'string') return { status: 'ignorado' };
    const eventoId = typeof body.id === 'string' ? body.id : null;

    if (eventoId) {
      const { data, error } = await supabase.from('eventos_asaas').select('id').eq('id', eventoId).maybeSingle();
      if (error) throw error;
      if (data) return { status: 'duplicado' };
    }

    let resultado;
    if (evento.startsWith('PAYMENT_')) resultado = await tratarPagamento(evento, body.payment);
    else if (EVENTOS_ASSINATURA_FIM.has(evento)) resultado = await tratarAssinatura(evento, body.subscription);
    else resultado = { status: 'ignorado' };

    // Só marca como processado depois de dar certo: se algo falhar, o Asaas reenvia
    if (eventoId) {
      const { error } = await supabase.from('eventos_asaas').insert({ id: eventoId, tipo: evento });
      if (error && error.code !== '23505') log.error({ eventoId, err: error.message }, 'Falha ao registrar evento do Asaas');
    }
    return resultado;
  }

  async function webhookHandler(req, res) {
    const esperado = env.ASAAS_WEBHOOK_TOKEN || '';
    if (!esperado) return res.status(503).json({ erro: 'Webhook não configurado.' });

    const recebido = req.get('asaas-access-token') || '';
    if (!igualSeguro(recebido, esperado)) return res.status(401).json({ erro: 'Token inválido.' });

    try {
      const r = await processarEvento(req.body || {});
      return res.status(200).json({ ok: true, resultado: r.status });
    } catch (e) {
      log.error({ err: e.message }, 'Falha ao processar webhook do Asaas');
      return res.status(500).json({ erro: 'Falha ao processar.' }); // o Asaas tenta de novo
    }
  }

  return { configurado, info, assinar, cancelar, linkCobranca, processarEvento, webhookHandler };
}

module.exports = { criarAsaas, ErroNegocio, CICLO_DIAS };
