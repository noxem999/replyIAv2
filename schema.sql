-- ReplyIA - Schema do Supabase
-- Cole este script inteiro em: Supabase > SQL Editor > New query > Run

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

-- ---------------------------------------------------------------
-- "Eu Assumo": pausa manual do robô (expira sozinha em robo_pausado_ate)
-- Se o banco já existia, rode só estas duas linhas no SQL Editor.
-- ---------------------------------------------------------------
alter table public.usuarios
  add column if not exists robo_pausado     boolean not null default false,
  add column if not exists robo_pausado_ate timestamptz;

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
                      check (status in ('pendente', 'confirmado', 'concluido', 'cancelado')),
  origem            text not null default 'manual' check (origem in ('robo', 'manual')),
  criado_em         timestamptz not null default now(),
  unique (usuario_id, cliente_telefone, data_hora)
);

create index if not exists agendamentos_usuario_data_idx
  on public.agendamentos (usuario_id, data_hora);

-- ---------------------------------------------------------------
-- Segurança: RLS ligado e SEM policies.
-- Somente o backend (SUPABASE_SERVICE_KEY) acessa os dados.
-- A chave "anon" nunca consegue ler nada.
-- ---------------------------------------------------------------
alter table public.usuarios         enable row level security;
alter table public.sessoes_whatsapp enable row level security;
alter table public.config_robo      enable row level security;
alter table public.agendamentos     enable row level security;
