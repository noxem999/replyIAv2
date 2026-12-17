'use strict';

/**
 * Relatório diário (20h): quem faltou e quais agendamentos seguem pendentes.
 * Vai para o próprio número conectado do cliente (aparece em "Conversa comigo mesmo").
 */

const { TZ, str, isAccountActive } = require('./regras');

function criarRelatorio({ supabase, log, sessions, sendHumanized }) {
  function listaDeNomes(registros, max = 15) {
    const nomes = registros.map((a) => str(a.cliente_nome, 40) || 'Sem nome');
    const mostrados = nomes.slice(0, max).join(', ');
    return nomes.length > max ? `${mostrados} e mais ${nomes.length - max}` : mostrados;
  }

  async function montarRelatorio(userId) {
    const dia = new Date().toLocaleDateString('en-CA', { timeZone: TZ });
    const { data, error } = await supabase
      .from('agendamentos')
      .select('cliente_nome, status, data_hora')
      .eq('usuario_id', userId)
      .gte('data_hora', new Date(`${dia}T00:00:00-03:00`).toISOString())
      .lte('data_hora', new Date(`${dia}T23:59:59-03:00`).toISOString())
      .in('status', ['faltou', 'pendente'])
      .order('data_hora', { ascending: true });
    if (error) throw error;

    const agora = Date.now();
    const faltaram = data.filter((a) => a.status === 'faltou');
    // pendente só conta se o horário já passou (um agendamento das 21h ainda não é calote)
    const pendentes = data.filter((a) => a.status === 'pendente' && new Date(a.data_hora).getTime() <= agora);

    const nf = faltaram.length;
    const np = pendentes.length;
    const linhaFaltas =
      nf === 0
        ? 'Hoje nenhum cliente faltou.'
        : `Hoje ${nf} ${nf === 1 ? 'cliente faltou' : 'clientes faltaram'}: ${listaDeNomes(faltaram)}.`;
    const linhaPendentes =
      np === 0
        ? 'Nenhum agendamento está pendente de pagamento.'
        : `${np} ${np === 1 ? 'agendamento está pendente' : 'agendamentos estão pendentes'} de pagamento${np <= 15 ? `: ${listaDeNomes(pendentes)}` : ''}.`;

    return `📋 Relatório do dia\n${linhaFaltas}\n${linhaPendentes}`;
  }

  async function enviarRelatorioDe(s) {
    try {
      const { data: user, error } = await supabase
        .from('usuarios')
        .select('id, status, data_vencimento, assinatura_status')
        .eq('id', s.userId)
        .maybeSingle();
      if (error) throw error;
      if (!user || !isAccountActive(user)) return; // conta pausada/vencida não recebe
      const texto = await montarRelatorio(s.userId);
      await sendHumanized(s, `${s.phone}@s.whatsapp.net`, { text: texto });
      log.info({ userId: s.userId }, 'Relatório diário enviado');
    } catch (e) {
      log.error({ userId: s.userId, err: e.message }, 'Falha ao enviar relatório diário');
    }
  }

  async function enviarRelatoriosDiarios() {
    const ativas = [...sessions.values()].filter((s) => s.status === 'connected' && s.sock && s.phone);
    await Promise.allSettled(ativas.map(enviarRelatorioDe));
  }

  return { listaDeNomes, montarRelatorio, enviarRelatorioDe, enviarRelatoriosDiarios };
}

module.exports = { criarRelatorio };
