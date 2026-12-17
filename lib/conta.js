'use strict';

/**
 * Conta do usuário: recuperação de senha, verificação de e-mail e avisos de vencimento.
 * Tokens: 32 bytes aleatórios; no banco fica só o SHA-256; uso único; com expiração.
 */

const crypto = require('crypto');
const { EMAIL_RE, DAY_MS, str, hojeBR } = require('./regras');

const TTL_RESET_MS = 60 * 60 * 1000; // 1 hora
const TTL_VERIFICACAO_MS = 24 * 60 * 60 * 1000; // 24 horas
const COOLDOWN_MS = 60 * 1000; // no máximo 1 e-mail por minuto por tipo
const TOKEN_RE = /^[0-9a-f]{64}$/;

const novoToken = () => crypto.randomBytes(32).toString('hex');
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');

/**
 * @param {object} deps
 * @param {() => (string|null)} deps.appUrl  URL pública do app (vem de APP_URL, nunca do cabeçalho Host)
 * @param {(senha: string) => Promise<string>} deps.hashSenha
 */
function criarConta({ supabase, log, email, hashSenha, appUrl }) {
  async function emitirToken(usuarioId, tipo, ttlMs) {
    await supabase
      .from('tokens_conta')
      .update({ usado_em: new Date().toISOString() })
      .eq('usuario_id', usuarioId)
      .eq('tipo', tipo)
      .is('usado_em', null);

    const token = novoToken();
    const { error } = await supabase.from('tokens_conta').insert({
      usuario_id: usuarioId,
      tipo,
      token_hash: hashToken(token),
      expira_em: new Date(Date.now() + ttlMs).toISOString(),
    });
    if (error) throw error;
    return token;
  }

  // Marca como usado e devolve o usuário, tudo numa única operação (uso único mesmo com cliques simultâneos)
  async function consumirToken(token, tipo) {
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
    const agora = new Date().toISOString();
    const { data, error } = await supabase
      .from('tokens_conta')
      .update({ usado_em: agora })
      .eq('token_hash', hashToken(token))
      .eq('tipo', tipo)
      .is('usado_em', null)
      .gt('expira_em', agora)
      .select('usuario_id');
    if (error) throw error;
    return data && data.length ? data[0].usuario_id : null;
  }

  async function emCooldown(usuarioId, tipo) {
    const { data, error } = await supabase
      .from('tokens_conta')
      .select('criado_em')
      .eq('usuario_id', usuarioId)
      .eq('tipo', tipo)
      .order('criado_em', { ascending: false })
      .limit(1);
    if (error) throw error;
    return Boolean(data && data[0] && Date.now() - new Date(data[0].criado_em).getTime() < COOLDOWN_MS);
  }

  /** Esqueci minha senha. Quem chama responde igual exista o e-mail ou não. */
  async function solicitarReset(emailInformado) {
    const mail = str(emailInformado, 254).toLowerCase();
    if (!EMAIL_RE.test(mail)) return { enviado: false };
    const base = appUrl();
    if (!base) {
      log.warn('Recuperação de senha indisponível: defina APP_URL');
      return { enviado: false };
    }

    const { data: user, error } = await supabase.from('usuarios').select('id, nome, email').eq('email', mail).maybeSingle();
    if (error) throw error;
    if (!user) return { enviado: false };
    if (await emCooldown(user.id, 'reset')) return { enviado: false, cooldown: true };

    const token = await emitirToken(user.id, 'reset', TTL_RESET_MS);
    await email.enviar({
      para: user.email,
      assunto: 'Redefinir sua senha do ReplyIA',
      titulo: 'Redefinir sua senha',
      paragrafos: [
        `Olá, ${user.nome}. Recebemos um pedido para redefinir a senha da sua conta.`,
        'O link vale por 1 hora e só pode ser usado uma vez. Se não foi você, ignore este e-mail: sua senha continua a mesma.',
      ],
      botao: { texto: 'Criar nova senha', url: `${base}/#redefinir=${token}` },
    });
    return { enviado: true };
  }

  async function redefinirSenha(token, novaSenha) {
    if (typeof novaSenha !== 'string' || novaSenha.length < 8 || novaSenha.length > 72) {
      return { ok: false, erro: 'A senha deve ter entre 8 e 72 caracteres.' };
    }
    const usuarioId = await consumirToken(token, 'reset');
    if (!usuarioId) return { ok: false, erro: 'Link inválido ou expirado. Peça um novo.' };

    const hash = await hashSenha(novaSenha);
    const { error } = await supabase
      .from('usuarios')
      .update({ senha: hash, senha_alterada_em: new Date().toISOString(), email_verificado: true })
      .eq('id', usuarioId);
    if (error) throw error;
    return { ok: true };
  }

  async function enviarVerificacao(user) {
    const base = appUrl();
    if (!base) {
      log.warn('Verificação de e-mail indisponível: defina APP_URL');
      return { enviado: false };
    }
    if (await emCooldown(user.id, 'verificacao')) return { enviado: false, cooldown: true };

    const token = await emitirToken(user.id, 'verificacao', TTL_VERIFICACAO_MS);
    await email.enviar({
      para: user.email,
      assunto: 'Confirme seu e-mail no ReplyIA',
      titulo: 'Confirme seu e-mail',
      paragrafos: [
        `Olá, ${user.nome}. Falta só confirmar seu e-mail para conectar o seu WhatsApp ao ReplyIA.`,
        'O link vale por 24 horas.',
      ],
      botao: { texto: 'Confirmar e-mail', url: `${base}/#verificar=${token}` },
    });
    return { enviado: true };
  }

  async function verificarEmail(token) {
    const usuarioId = await consumirToken(token, 'verificacao');
    if (!usuarioId) return { ok: false, erro: 'Link inválido ou expirado. Peça um novo.' };
    const { error } = await supabase.from('usuarios').update({ email_verificado: true }).eq('id', usuarioId);
    if (error) throw error;
    return { ok: true };
  }

  /** Rodar 1x por dia: avisa quem não assina e vence em até 2 dias (1 aviso por dia) */
  async function avisarVencimentos() {
    const base = appUrl();
    if (!base) return { avisados: 0 };
    const agora = Date.now();
    const { data, error } = await supabase
      .from('usuarios')
      .select('id, nome, email, data_vencimento, assinatura_status, aviso_vencimento_em')
      .eq('role', 'cliente')
      .eq('status', 'ativo')
      .gt('data_vencimento', new Date(agora).toISOString())
      .lte('data_vencimento', new Date(agora + 2 * DAY_MS).toISOString())
      .limit(500);
    if (error) throw error;

    const hoje = hojeBR();
    let avisados = 0;
    for (const u of data) {
      if (u.assinatura_status === 'ativa' || u.aviso_vencimento_em === hoje) continue;
      const dias = Math.max(1, Math.ceil((new Date(u.data_vencimento).getTime() - agora) / DAY_MS));
      try {
        await email.enviar({
          para: u.email,
          assunto: 'Seu acesso ao ReplyIA está acabando',
          titulo: 'Seu acesso está acabando',
          paragrafos: [
            `Olá, ${u.nome}. Seu acesso ao ReplyIA termina em ${dias} ${dias === 1 ? 'dia' : 'dias'}.`,
            'Assine para o robô continuar atendendo seus clientes sem interrupção.',
          ],
          botao: { texto: 'Assinar agora', url: base },
        });
        await supabase.from('usuarios').update({ aviso_vencimento_em: hoje }).eq('id', u.id);
        avisados += 1;
      } catch (e) {
        log.error({ userId: u.id, err: e.message }, 'Falha ao enviar aviso de vencimento');
      }
    }
    return { avisados };
  }

  return { solicitarReset, redefinirSenha, enviarVerificacao, verificarEmail, avisarVencimentos, emitirToken, consumirToken };
}

module.exports = { criarConta, hashToken, TTL_RESET_MS, TTL_VERIFICACAO_MS };
