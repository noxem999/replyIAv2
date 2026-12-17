'use strict';

/**
 * Agendamentos feitos pela IA, com proteção contra overbooking.
 * A IA termina a resposta com [[AGENDAR|Nome|AAAA-MM-DD|HH:MM|Serviço]];
 * o servidor valida, checa o horário e só então grava.
 */

const { TZ, DAY_MS, str, phoneFromJid } = require('./regras');

const AGENDAR_RE = /\[\[AGENDAR\|([^|\]]{1,80})\|(\d{4}-\d{2}-\d{2})\|(\d{2}:\d{2})\|([^\]]{1,120})\]\]/;
const AGENDAR_STRIP_RE = /\[\[AGENDAR[^\]]*\]\]/g;
const MSG_ERRO_AGENDA = 'Tive um problema para registrar seu agendamento. Pode tentar novamente em instantes, por favor?';

function criarAgenda({ supabase, log, agendaInicio = 9, agendaFim = 18 }) {
  // Existe agendamento ativo (não cancelado) exatamente nesse horário?
  async function buscarConflito(userId, iso) {
    const { data, error } = await supabase
      .from('agendamentos')
      .select('id, cliente_telefone')
      .eq('usuario_id', userId)
      .eq('data_hora', iso)
      .neq('status', 'cancelado')
      .limit(1);
    if (error) throw error;
    return data && data.length ? data[0] : null;
  }

  // Até 2 horas livres no mesmo dia, as mais próximas do horário pedido
  async function sugerirHorariosLivres(userId, dataHora) {
    const dia = dataHora.toLocaleDateString('en-CA', { timeZone: TZ });
    const { data, error } = await supabase
      .from('agendamentos')
      .select('data_hora')
      .eq('usuario_id', userId)
      .gte('data_hora', new Date(`${dia}T00:00:00-03:00`).toISOString())
      .lte('data_hora', new Date(`${dia}T23:59:59-03:00`).toISOString())
      .neq('status', 'cancelado');
    if (error) throw error;

    const ocupados = new Set(data.map((r) => new Date(r.data_hora).getTime()));
    const agora = Date.now();
    const horaPedida = Number(
      new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(dataHora)
    );

    const livres = [];
    for (let h = agendaInicio; h < agendaFim; h += 1) {
      const t = new Date(`${dia}T${String(h).padStart(2, '0')}:00:00-03:00`).getTime();
      if (t > agora && !ocupados.has(t)) livres.push(h);
    }
    return livres
      .sort((a, b) => Math.abs(a - horaPedida) - Math.abs(b - horaPedida))
      .slice(0, 2)
      .sort((a, b) => a - b);
  }

  async function mensagemHorarioOcupado(userId, dataHora) {
    const livres = await sugerirHorariosLivres(userId, dataHora);
    if (livres.length >= 2) {
      return `Esse horário já está ocupado. Temos vaga às ${livres[0]}h ou às ${livres[1]}h, qual prefere?`;
    }
    if (livres.length === 1) return `Esse horário já está ocupado. Temos vaga às ${livres[0]}h. Pode ser?`;
    return 'Esse horário já está ocupado e não temos mais vagas nesse dia. Prefere outro dia?';
  }

  // Retorna: null (sem tag), { ok: true }, { ocupado: true, mensagem } ou { erro: true }
  async function saveAppointmentFromReply(userId, jid, pushName, reply) {
    const m = reply.match(AGENDAR_RE);
    if (!m) return null;
    const [, nome, dia, hora, servico] = m;
    const dataHora = new Date(`${dia}T${hora}:00-03:00`);
    const now = Date.now();
    if (Number.isNaN(dataHora.getTime()) || dataHora.getTime() < now - 60 * 60 * 1000 || dataHora.getTime() > now + 366 * DAY_MS) {
      log.warn({ userId, dia, hora }, 'Agendamento da IA ignorado: data inválida');
      return { erro: true };
    }

    const iso = dataHora.toISOString();
    const telefone = phoneFromJid(jid);

    try {
      let conflito = await buscarConflito(userId, iso);
      if (!conflito) {
        const { error } = await supabase.from('agendamentos').upsert(
          {
            usuario_id: userId,
            cliente_nome: str(nome, 80) || pushName || 'Cliente',
            cliente_telefone: telefone,
            servico: str(servico, 120),
            data_hora: iso,
            status: 'pendente',
            origem: 'robo',
          },
          { onConflict: 'usuario_id,cliente_telefone,data_hora' }
        );
        if (!error) return { ok: true };
        if (error.code !== '23505') throw error;
        // Outro cliente pegou o horário no mesmo instante (índice único do banco)
        conflito = await buscarConflito(userId, iso);
      }
      if (conflito && conflito.cliente_telefone === telefone) return { ok: true }; // já era dele
      return { ocupado: true, mensagem: await mensagemHorarioOcupado(userId, dataHora) };
    } catch (e) {
      log.error({ userId, err: e.message }, 'Falha ao registrar agendamento');
      return { erro: true };
    }
  }

  return { buscarConflito, sugerirHorariosLivres, mensagemHorarioOcupado, saveAppointmentFromReply };
}

module.exports = { criarAgenda, AGENDAR_RE, AGENDAR_STRIP_RE, MSG_ERRO_AGENDA };
