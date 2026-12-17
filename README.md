# ReplyIA

SaaS multi-tenant de automação de WhatsApp com IA, em **um único servidor Node.js**:

- **Painel** (cliente + admin) servido pelo Express
- **WhatsApp** via Baileys, uma sessão por cliente, salva no Supabase
- **IA** via Groq, com contexto do negócio de cada cliente
- **Bloqueio por inadimplência**: antes de chamar a IA, o servidor confere `status` e `data_vencimento`

```
.
├── server.js          # backend completo
├── public/index.html  # painel (login, cliente, admin)
├── schema.sql         # tabelas do Supabase
├── package.json
├── render.yaml        # blueprint opcional do Render
├── .env.example
└── .gitignore
```

## 1. Configurar o Supabase

1. Crie um projeto em https://supabase.com.
2. Abra **SQL Editor → New query**, cole todo o conteúdo de `schema.sql` e clique em **Run**.
3. Vá em **Project Settings → API** e copie:
   - **Project URL** → será o `SUPABASE_URL`
   - **service_role key** (não a `anon`) → será o `SUPABASE_SERVICE_KEY`

> A `service_role` ignora o RLS e dá acesso total ao banco. Use apenas no servidor e nunca a coloque no front-end ou no GitHub. As tabelas já têm RLS ligado sem policies, então a chave `anon` não lê nada.

## 2. Pegar a chave do Groq

Crie uma API key em https://console.groq.com/keys → será o `GROQ_API_KEY`.

## 3. Subir para o GitHub

```bash
git init
git add .
git commit -m "ReplyIA"
git branch -M main
git remote add origin https://github.com/SEU_USUARIO/replyia.git
git push -u origin main
```

O `.gitignore` já exclui `.env` e `node_modules`.

## 4. Deploy no Render

1. Em https://render.com: **New → Web Service** e conecte o repositório. (Ou use **New → Blueprint** para ler o `render.yaml`.)
2. Configure:
   - **Runtime:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/health`
   - **Instance type:** **Starter ou superior** (veja o aviso abaixo)
3. Em **Environment**, adicione:

| Variável | Valor |
|---|---|
| `GROQ_API_KEY` | chave do Groq |
| `SUPABASE_URL` | URL do projeto Supabase |
| `SUPABASE_SERVICE_KEY` | chave `service_role` |
| `JWT_SECRET` | string aleatória de 32+ caracteres (`node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`) |
| `ADMIN_EMAIL` | e-mail do seu login de administrador |
| `ADMIN_PASSWORD` | senha forte (8+ caracteres) |
| `NODE_VERSION` | `20` |

`JWT_SECRET`, `ADMIN_EMAIL` e `ADMIN_PASSWORD` não estavam na sua lista original, mas são necessários: o primeiro assina os tokens de login e os outros dois criam a sua conta de dono no primeiro boot.

Opcionais: `GROQ_MODEL` (padrão `llama-3.3-70b-versatile`), `TRIAL_DAYS` (padrão `3`), `LOG_LEVEL`.

4. Clique em **Deploy**. Nos logs deve aparecer `ReplyIA rodando na porta ...` e `Conta de administrador criada`.

### Avisos importantes de produção

- **Plano gratuito do Render hiberna** após ~15 min sem tráfego, o que derruba os WhatsApps conectados. Use um plano pago, sempre ligado.
- **Rode somente 1 instância.** Duas instâncias usando a mesma sessão do WhatsApp se derrubam mutuamente.
- O Baileys é uma biblioteca **não oficial**. Há risco de bloqueio do número pelo WhatsApp, especialmente com spam. Avise seus clientes e não use o robô para mensagens em massa.
- Para guardar e tratar mensagens e dados de clientes finais, considere as obrigações da **LGPD** (este projeto não grava o conteúdo das conversas, só mantém as últimas mensagens em memória por 2 horas).

## 5. Testar o fluxo completo

1. Abra a URL do Render e entre com `ADMIN_EMAIL` / `ADMIN_PASSWORD`. Você verá a aba **Administração**.
2. Saia e use **Criar conta** para registrar um cliente de teste (ganha `TRIAL_DAYS` dias de teste).
3. Como cliente, abra **Meu Robô**:
   - preencha o nome do negócio e as informações (serviços, preços, horários) e salve;
   - clique em **Conectar WhatsApp**, e no celular vá em *Aparelhos conectados → Conectar um aparelho* e leia o QR Code. O status muda para "WhatsApp conectado".
4. De **outro número**, mande uma mensagem para o número conectado. O robô deve responder usando as informações cadastradas.
5. Peça um horário na conversa e confirme nome, serviço, data e hora. O agendamento aparece na aba **Agendamentos** com a origem "Robô".
6. **Teste o bloqueio:** entre como admin, clique em **Pausar** nesse cliente (ou defina um vencimento no passado) e mande outra mensagem. O robô responde só com o aviso de suspensão (no máximo uma vez a cada 6 h por contato). Clique em **Reativar** (ou **+30 dias**) e ele volta a responder.
7. **Teste a resiliência:** no Render use **Manual Deploy → Restart**. Aguarde o boot sem ler o QR de novo. Os logs mostram `Restaurando sessões do WhatsApp salvas no Supabase` e o cliente reconecta sozinho.

## Funcionalidades extras

- **"Pausar Robô e Eu Assumo":** botão vermelho no cabeçalho do painel. Chama `POST /api/pausar-robo` com `{ "pausado": true }`, pausa o robô por 30 minutos (colunas `robo_pausado` e `robo_pausado_ate` em `usuarios`) e ele volta sozinho depois, mesmo se o servidor reiniciar. Clicar de novo reativa na hora. Enquanto estiver pausado, mensagens recebidas são ignoradas, sem resposta e sem chamar a IA.
- **Horário comercial:** entre 22h e 08h (America/Sao_Paulo) a IA não é chamada. O robô responde apenas "Olá! No momento estamos fechados. Deixe sua mensagem que responderemos a partir das 8h.", no máximo uma vez a cada 6 h por contato. Para mudar os horários, edite `HORA_ABRE` e `HORA_FECHA` no `server.js`.

**Banco já existente?** Rode só estas linhas no SQL Editor do Supabase **antes** de publicar a nova versão:

```sql
alter table public.usuarios
  add column if not exists robo_pausado     boolean not null default false,
  add column if not exists robo_pausado_ate timestamptz;
```

## Rodando localmente

```bash
cp .env.example .env   # preencha os valores
npm install
npm run dev
# http://localhost:3000
```

## Como funciona (resumo técnico)

- **Sessão do Baileys:** credenciais e chaves de criptografia ficam em `sessoes_whatsapp.credenciais_baileys` (JSON), gravadas com debounce de 1,5 s e ao desligar o servidor (SIGTERM).
- **Reconexão:** queda comum → reconecta com backoff (até 30 s). `restartRequired` → reconecta na hora. `loggedOut` (aparelho removido no celular) → apaga a sessão e pede novo QR. Se o QR nunca for lido, para após 3 tentativas.
- **Bloqueio:** a cada mensagem o servidor relê `usuarios` no Supabase. Se `status != 'ativo'` ou `data_vencimento` passou, a IA não é chamada.
- **Agendamento pela IA:** o prompt instrui o modelo a anexar uma linha `[[AGENDAR|...]]` após a confirmação do cliente; o servidor valida, grava em `agendamentos` e remove a linha antes de enviar a resposta.
- **Segurança:** senhas com bcrypt, JWT HS256 de 7 dias revalidado no banco a cada requisição, rate limit, Helmet, CSP com nonce, validação de entradas e front-end montado apenas com `textContent`/nós de texto (sem `innerHTML`).

---

## Novidades da versão 4

### Atualizando um projeto que já está no ar
1. No Supabase, abra **SQL Editor** e rode o `schema.sql` de novo. Ele é idempotente: não apaga dados e só adiciona o que falta. Quem já tinha conta continua com o e-mail como confirmado.
2. Faça o deploy do novo código (`git push`). O Render roda `npm install`, que instala o `node-cron`.
3. Configure as variáveis novas abaixo, se for usar cobrança e e-mail.

### Anti-ban, anti-overbooking e relatório diário
- **Fila anti-ban**: toda mensagem sai com "digitando…" e um atraso aleatório de 2 a 5 segundos.
- **Anti-overbooking**: se o horário pedido já está ocupado, o robô responde "Esse horário já está ocupado. Temos vaga às 14h ou às 16h, qual prefere?" (com os horários livres mais próximos). O banco também bloqueia duplicidade.
- **Relatório às 20h** (Brasília) no WhatsApp do dono: faltas do dia e agendamentos pendentes de pagamento. Para testar, use `RELATORIO_CRON='* * * * *'`.

### Cobrança automática com Asaas
1. Crie a conta no Asaas (comece pelo **sandbox**) e gere a chave de API em *Integrações*.
2. No Render, defina `ASAAS_API_KEY`, `PLANO_VALOR` (ex.: `49.90`), `PLANO_NOME` e `ASAAS_WEBHOOK_TOKEN` (invente um texto de 32 a 255 caracteres).
3. No Asaas, em *Integrações → Webhooks*, crie um webhook para `https://SEU-APP.onrender.com/webhooks/asaas`, com **token de autenticação** igual ao `ASAAS_WEBHOOK_TOKEN`, e marque os eventos de **cobrança** (`PAYMENT_*`) e de **assinatura**.
4. O cliente abre a aba **Meu plano**, informa CPF/CNPJ e paga por Pix, boleto ou cartão. Quando o Asaas avisa que o pagamento foi recebido, o vencimento avança 30 dias automaticamente. Estorno e chargeback retiram os dias.
5. **Tolerância**: assinantes com pagamento atrasado continuam ativos por `DIAS_TOLERANCIA` dias (padrão 3) antes da suspensão. Quem não assina não tem tolerância.

### Recuperação de senha e confirmação de e-mail
- Defina `RESEND_API_KEY` e `EMAIL_FROM` (domínio verificado no Resend) e `APP_URL`.
- "Esqueci minha senha" envia um link válido por 1 hora, de uso único. Ao redefinir, as sessões antigas deixam de valer.
- Novas contas precisam confirmar o e-mail (link válido por 24 horas) para conectar o WhatsApp.
- O sistema avisa por e-mail 2 dias antes do vencimento de quem ainda não assina.

### Testes
`npm test` roda os testes automáticos (regras de conta, fila, e-mail, webhook e validações do Asaas).

### O que ainda NÃO foi testado de verdade
Foi tudo verificado com simulações, não com os serviços reais: WhatsApp, Supabase, Groq, Asaas e Resend. Faça o primeiro teste no **sandbox do Asaas** antes de cobrar clientes. Em especial, o link da 2ª via (`invoiceUrl`) não foi confirmado na API real; se ele vier vazio, o sistema usa o link do boleto.
