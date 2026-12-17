'use strict';

/**
 * Regras de negócio puras (sem rede e sem banco), fáceis de testar.
 */

const TZ = 'America/Sao_Paulo';
const DAY_MS = 24 * 60 * 60 * 1000;

const PAUSA_MINUTOS = 30; // "Eu Assumo"
const HORA_ABRE = 8; // o robô volta a responder às 08h
const HORA_FECHA = 22; // e para às 22h
const MSG_FECHADO = 'Olá! No momento estamos fechados. Deixe sua mensagem que responderemos a partir das 8h.';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;

const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function phoneFromJid(jid) {
  return String(jid || '').split('@')[0].split(':')[0];
}

/** 'AAAA-MM-DD' -> fim desse dia em Brasília, ou null */
function endOfDayBR(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const d = new Date(`${dateStr}T23:59:59-03:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Data de hoje em Brasília no formato 'AAAA-MM-DD' */
function hojeBR(date = new Date()) {
  return date.toLocaleDateString('en-CA', { timeZone: TZ });
}

/** Dias de tolerância depois do vencimento para quem tem assinatura ativa (padrão 3) */
function diasTolerancia(env = process.env) {
  const n = Number(env.DIAS_TOLERANCIA);
  return env.DIAS_TOLERANCIA !== undefined && Number.isInteger(n) && n >= 0 && n <= 30 ? n : 3;
}

/**
 * 'pausado' (admin pausou) | 'vencido' | 'ativo'.
 * Quem tem assinatura ativa ganha `tolerancia` dias depois do vencimento,
 * porque Pix/boleto podem levar algumas horas para compensar.
 */
function accountState(u, now = Date.now(), tolerancia = diasTolerancia()) {
  if (u.status !== 'ativo') return 'pausado';
  if (!u.data_vencimento) return 'vencido';
  const folga = u.assinatura_status === 'ativa' ? tolerancia * DAY_MS : 0;
  if (new Date(u.data_vencimento).getTime() + folga < now) return 'vencido';
  return 'ativo';
}
const isAccountActive = (u, now, tolerancia) => accountState(u, now, tolerancia) === 'ativo';

/** Passou do vencimento, mas ainda está dentro da tolerância */
function emTolerancia(u, now = Date.now(), tolerancia = diasTolerancia()) {
  if (u.status !== 'ativo' || !u.data_vencimento || u.assinatura_status !== 'ativa') return false;
  const venc = new Date(u.data_vencimento).getTime();
  return venc < now && accountState(u, now, tolerancia) === 'ativo';
}

/** "Eu Assumo": robô pausado manualmente e a pausa ainda não expirou */
function isRoboPausado(u, now = Date.now()) {
  if (!u || u.robo_pausado !== true) return false;
  if (!u.robo_pausado_ate) return true;
  return new Date(u.robo_pausado_ate).getTime() > now;
}

/** Entre 22h e 08h (America/Sao_Paulo) */
function foraDoHorario(date = new Date()) {
  const hora = Number(
    new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(date)
  );
  return hora >= HORA_FECHA || hora < HORA_ABRE;
}

/** Valida CPF ou CNPJ (dígitos verificadores). Devolve só os dígitos, ou null. */
function validarCpfCnpj(valor) {
  const d = String(valor || '').replace(/\D/g, '');
  if (/^(\d)\1+$/.test(d)) return null; // 111.111.111-11 etc.

  if (d.length === 11) {
    const dv = (len) => {
      let soma = 0;
      for (let i = 0; i < len; i += 1) soma += Number(d[i]) * (len + 1 - i);
      return ((soma * 10) % 11) % 10;
    };
    return dv(9) === Number(d[9]) && dv(10) === Number(d[10]) ? d : null;
  }

  if (d.length === 14) {
    const dv = (pesos) => {
      let soma = 0;
      for (let i = 0; i < pesos.length; i += 1) soma += Number(d[i]) * pesos[i];
      const r = soma % 11;
      return r < 2 ? 0 : 11 - r;
    };
    const p1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const p2 = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    return dv(p1) === Number(d[12]) && dv(p2) === Number(d[13]) ? d : null;
  }

  return null;
}

module.exports = {
  TZ,
  DAY_MS,
  PAUSA_MINUTOS,
  HORA_ABRE,
  HORA_FECHA,
  MSG_FECHADO,
  EMAIL_RE,
  isUuid,
  str,
  phoneFromJid,
  endOfDayBR,
  hojeBR,
  diasTolerancia,
  accountState,
  isAccountActive,
  emTolerancia,
  isRoboPausado,
  foraDoHorario,
  validarCpfCnpj,
};
