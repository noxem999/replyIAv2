-- ReplyIA - Schema completo do Supabase (idempotente)
-- Cole este script inteiro em: Supabase > SQL Editor > New query > Run
-- Serve para criar um banco novo E para atualizar um banco que já existe: pode rodar de novo sem medo.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------
-- Usuários (donos do SaaS = admin, clientes = cliente)
-- status + data_vencimento controlam o bloqueio do robô
-- ---------------------------------------------------------------
create table if not exists public.usuarios (
  id               uuid primary key default gen_random_uuid(),
  nome             text not null,
  email            text not null unique,
  senha            text not null,
  role             text not null default 'cliente' check (role in ('admin', 'cliente')),
  status           text not null default 'ativo'   check (status in ('ativo', 'pausado')),
  data_vencimento  timestamptz,
  criado_em        timestamptz not null default now()
);

-- "Eu Assumo": pausa manual do robô (expira sozinha em robo_pausado_ate)
alter table public.usuarios
  add column if not exists robo_pausado     boolean not null default false,
  add column if not exists robo_pausado_ate timestamptz;

-- Cobrança (Asaas), segurança da conta e avisos
alter table public.usuarios
  add column if not exists asaas_customer_id     text,
  add column if not exists asaas_subscription_id text,
  add column if not exists assinatura_status     text,
  add column if not exists senha_alterada_em     timestamptz,
  add column if not exists aviso_vencimento_em   date;

-- Quem já existia é considerado verificado (default true só na criação da coluna);
-- depois o default passa a ser false: contas novas precisam confirmar o e-mail.
alter table public.usuarios add column if not exists email_verificado boolean not null default true;
alter table public.usuarios alter column email_verificado set default false;

alter table public.usuarios drop constraint if exists usuarios_assinatura_status_check;
alter table public.usuarios
  add constraint usuarios_assinatura_status_check
  check (assinatura_status is null or assinatura_status in ('ativa', 'cancelada'));

create index if not exists usuarios_asaas_subscription_idx on public.usuarios (asaas_subscription_id);
create index if not exists usuarios_asaas_customer_idx on public.usuarios (asaas_customer_id);

-- ---------------------------------------------------------------
-- Sessão do Baileys por cliente (sobrevive a reinícios do servidor)
-- ---------------------------------------------------------------
create table if not exists public.sessoes_whatsapp (
  id                   uuid primary key default gen_random_uuid(),
  usuario_id           uuid not null unique references public.usuarios(id) on delete cascade,
  credenciais_baileys  jsonb not null default '{}'::jsonb,
  atualizado_em        timestamptz not null default now()
);

-- ---------------------------------------------------------------
-- Configuração do robô (contexto enviado para a IA)
-- ---------------------------------------------------------------
create table if not exists public.config_robo (
  usuario_id     uuid primary key references public.usuarios(id) on delete cascade,
  nome_negocio   text not null default '',
  instrucoes     text not null default '',
  robo_ativo     boolean not null default true,
  atualizado_em  timestamptz not null default now()
);

-- ---------------------------------------------------------------
-- Agendamentos (criados pelo robô ou manualmente no painel)
-- ---------------------------------------------------------------
create table if not exists public.agendamentos (
  id                uuid primary key default gen_random_uuid(),
  usuario_id        uuid not null references public.usuarios(id) on delete cascade,
  cliente_nome      text not null,
  cliente_telefone  text not null default '',
  servico           text not null default '',
  data_hora         timestamptz not null,
  status            text not null default 'pendente'
                      check (status in ('pendente', 'confirmado', 'concluido', 'cancelado', 'faltou')),
  origem            text not null default 'manual' check (origem in ('robo', 'manual')),
  criado_em         timestamptz not null default now(),
  unique (usuario_id, cliente_telefone, data_hora)
);

-- bancos antigos não tinham o status "faltou"
alter table public.agendamentos drop constraint if exists agendamentos_status_check;
alter table public.agendamentos
  add constraint agendamentos_status_check
  check (status in ('pendente', 'confirmado', 'concluido', 'cancelado', 'faltou'));

create index if not exists agendamentos_usuario_data_idx
  on public.agendamentos (usuario_id, data_hora);

-- Anti-overbooking no banco: no máximo 1 agendamento ativo por cliente SaaS e horário.
-- Se der erro "could not create unique index", já existem horários duplicados. Descubra quais:
--   select usuario_id, data_hora, count(*) from public.agendamentos
--   where status <> 'cancelado' group by 1, 2 having count(*) > 1;
-- Cancele ou ajuste os duplicados e rode este script de novo.
create unique index if not exists agendamentos_horario_unico
  on public.agendamentos (usuario_id, data_hora)
  where status <> 'cancelado';

-- ---------------------------------------------------------------
-- Pagamentos recebidos do Asaas (um registro por cobrança: garante crédito uma única vez)
-- ---------------------------------------------------------------
create table if not exists public.pagamentos_asaas (
  payment_id   text primary key,
  usuario_id   uuid not null references public.usuarios(id) on delete cascade,
  valor        numeric(12, 2) not null default 0,
  evento       text not null,
  vencimento   date,
  creditado_em timestamptz not null default now(),
  estornado_em timestamptz
);
create index if not exists pagamentos_asaas_usuario_idx on public.pagamentos_asaas (usuario_id, creditado_em desc);

-- Eventos de webhook já processados (o Asaas entrega "pelo menos uma vez")
create table if not exists public.eventos_asaas (
  id           text primary key,
  tipo         text not null,
  recebido_em  timestamptz not null default now()
);

-- ---------------------------------------------------------------
-- Tokens de recuperação de senha e verificação de e-mail (só o hash é guardado)
-- ---------------------------------------------------------------
create table if not exists public.tokens_conta (
  id          uuid primary key default gen_random_uuid(),
  usuario_id  uuid not null references public.usuarios(id) on delete cascade,
  tipo        text not null check (tipo in ('reset', 'verificacao')),
  token_hash  text not null unique,
  expira_em   timestamptz not null,
  usado_em    timestamptz,
  criado_em   timestamptz not null default now()
);
create index if not exists tokens_conta_usuario_idx on public.tokens_conta (usuario_id, tipo, criado_em desc);

-- ---------------------------------------------------------------
-- Funções atômicas de crédito e estorno (chamadas só pelo backend)
-- ---------------------------------------------------------------

-- Registra o pagamento e soma os dias numa única transação.
-- Devolve o novo vencimento, ou NULL se esse pagamento já tinha sido creditado.
create or replace function public.registrar_pagamento_asaas(
  p_payment_id text,
  p_usuario_id uuid,
  p_valor      numeric,
  p_evento     text,
  p_vencimento date,
  p_dias       integer
) returns timestamptz
language plpgsql
security definer
set search_path = public
as $$
declare
  novo timestamptz;
begin
  insert into public.pagamentos_asaas (payment_id, usuario_id, valor, evento, vencimento)
  values (p_payment_id, p_usuario_id, p_valor, p_evento, p_vencimento)
  on conflict (payment_id) do nothing;

  if not found then
    return null;
  end if;

  update public.usuarios
     set data_vencimento = greatest(coalesce(data_vencimento, now()), now()) + make_interval(days => p_dias)
   where id = p_usuario_id
  returning data_vencimento into novo;

  return novo;
end;
$$;

-- Desfaz o crédito de um pagamento estornado ou contestado (chargeback). Só uma vez por pagamento.
create or replace function public.estornar_pagamento_asaas(
  p_payment_id text,
  p_dias       integer
) returns timestamptz
language plpgsql
security definer
set search_path = public
as $$
declare
  uid  uuid;
  novo timestamptz;
begin
  update public.pagamentos_asaas
     set estornado_em = now()
   where payment_id = p_payment_id and estornado_em is null
  returning usuario_id into uid;

  if uid is null then
    return null;
  end if;

  update public.usuarios
     set data_vencimento = data_vencimento - make_interval(days => p_dias)
   where id = uid
  returning data_vencimento into novo;

  return novo;
end;
$$;

revoke all on function public.registrar_pagamento_asaas(text, uuid, numeric, text, date, integer) from public, anon, authenticated;
revoke all on function public.estornar_pagamento_asaas(text, integer) from public, anon, authenticated;
grant execute on function public.registrar_pagamento_asaas(text, uuid, numeric, text, date, integer) to service_role;
grant execute on function public.estornar_pagamento_asaas(text, integer) to service_role;

-- ---------------------------------------------------------------
-- Segurança: RLS ligado e SEM policies.
-- Somente o backend (SUPABASE_SERVICE_KEY) acessa os dados.
-- A chave "anon" nunca consegue ler nada.
-- ---------------------------------------------------------------
alter table public.usuarios         enable row level security;
alter table public.sessoes_whatsapp enable row level security;
alter table public.config_robo      enable row level security;
alter table public.agendamentos     enable row level security;
alter table public.pagamentos_asaas enable row level security;
alter table public.eventos_asaas    enable row level security;
alter table public.tokens_conta     enable row level security;
