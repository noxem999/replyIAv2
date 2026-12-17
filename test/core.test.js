'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../lib/regras');
const { criarFila } = require('../lib/fila');
const { criarEmail } = require('../lib/email');
const { criarAsaas, ErroNegocio } = require('../lib/asaas');

const log = { info() {}, warn() {}, error() {} };
const DAY = R.DAY_MS;

test('accountState: ativo, vencido, pausado e tolerância só para assinantes', () => {
  const now = Date.now();
  const venc = new Date(now - DAY).toISOString();
  assert.equal(R.accountState({ status: 'ativo', data_vencimento: new Date(now + DAY).toISOString() }, now, 3), 'ativo');
  assert.equal(R.accountState({ status: 'ativo', data_vencimento: venc }, now, 3), 'vencido');
  assert.equal(R.accountState({ status: 'ativo', data_vencimento: venc, assinatura_status: 'ativa' }, now, 3), 'ativo');
  assert.equal(R.accountState({ status: 'ativo', data_vencimento: new Date(now - 4 * DAY).toISOString(), assinatura_status: 'ativa' }, now, 3), 'vencido');
  assert.equal(R.accountState({ status: 'pausado', data_vencimento: new Date(now + DAY).toISOString() }, now, 3), 'pausado');
  assert.equal(R.accountState({ status: 'ativo' }, now, 3), 'vencido');
});

test('validarCpfCnpj aceita válidos e rejeita inválidos', () => {
  assert.ok(R.validarCpfCnpj('529.982.247-25'));
  assert.ok(R.validarCpfCnpj('11.222.333/0001-81'));
  assert.ok(!R.validarCpfCnpj('111.111.111-11'));
  assert.ok(!R.validarCpfCnpj('123'));
  assert.ok(!R.validarCpfCnpj(''));
});

test('fila: envia em ordem e respeita o limite', async () => {
  const f = criarFila({ delayMinMs: 5, delayMaxMs: 10, maxFila: 2 });
  const enviados = [];
  const s = { sock: { sendPresenceUpdate: async () => {}, sendMessage: async (j, c) => enviados.push(c.text) } };
  await Promise.all([f.sendHumanized(s, 'a@s', { text: '1' }), f.sendHumanized(s, 'a@s', { text: '2' })]);
  assert.deepEqual(enviados, ['1', '2']);
  const d = f.randomDelay();
  assert.ok(d >= 5 && d <= 10);
});

test('email: escapa HTML nos parágrafos', () => {
  const e = criarEmail({ log, env: {}, fetchImpl: async () => { throw new Error('sem rede'); } });
  const m = e.montarMensagem({ para: 'x@y.com', assunto: 'a', titulo: '<b>t</b>', paragrafos: ['<script>alert(1)</script>'], botao: { texto: 'Ir', url: 'https://x.com' } });
  const html = m.html;
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
});

test('asaas: webhook sem token configurado = 503; token errado = 401', async () => {
  const res = () => { const r = { code: 0, body: null, status(c) { r.code = c; return r; }, json(b) { r.body = b; return r; } }; return r; };
  const a1 = criarAsaas({ supabase: {}, log, env: {} });
  const r1 = res();
  await a1.webhookHandler({ get: () => '', body: {} }, r1);
  assert.equal(r1.code, 503);
  const a2 = criarAsaas({ supabase: {}, log, env: { ASAAS_WEBHOOK_TOKEN: 'a'.repeat(40) } });
  const r2 = res();
  await a2.webhookHandler({ get: () => 'errado', body: {} }, r2);
  assert.equal(r2.code, 401);
});

test('asaas: evento duplicado é ignorado e falha no banco vira 500', async () => {
  const token = 'b'.repeat(40);
  const dup = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: 'e1' } }) }) }) }) };
  const a = criarAsaas({ supabase: dup, log, env: { ASAAS_WEBHOOK_TOKEN: token } });
  assert.equal((await a.processarEvento({ id: 'e1', event: 'PAYMENT_RECEIVED', payment: {} })).status, 'duplicado');
  const quebrado = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ error: new Error('db') }) }) }) }) };
  const b = criarAsaas({ supabase: quebrado, log, env: { ASAAS_WEBHOOK_TOKEN: token } });
  const r = { code: 0, status(c) { this.code = c; return this; }, json() { return this; } };
  await b.webhookHandler({ get: () => token, body: { id: 'e2', event: 'PAYMENT_RECEIVED', payment: {} } }, r);
  assert.equal(r.code, 500);
});

test('asaas: assinar valida configuração e CPF/CNPJ antes de chamar a API', async () => {
  const semChave = criarAsaas({ supabase: {}, log, env: {} });
  await assert.rejects(() => semChave.assinar({ id: 'u' }, '52998224725'), (e) => e instanceof ErroNegocio && e.status === 503);
  const a = criarAsaas({ supabase: {}, log, env: { ASAAS_API_KEY: '$aact_hmlg_x', PLANO_VALOR: '49.9' }, fetchImpl: async () => { throw new Error('não deveria chamar'); } });
  await assert.rejects(() => a.assinar({ id: 'u' }, '111'), (e) => e instanceof ErroNegocio && e.status === 400);
});
