// Testes offline do pacote blip-qa. Não usam rede, credencial nem WhatsApp.
// Executar: npm test (ou node --test tests/offline.test.mjs)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = join(root, 'tests', 'fixtures');
const qa = await import(pathToFileURL(join(root, 'scripts', 'qa-blip.mjs')).href);
const read = (name) => JSON.parse(readFileSync(join(fixtures, name), 'utf8'));

test('identidade: candidatos com e sem nono dígito', () => {
  assert.deepEqual(qa.identityCandidates('5531999990000'), ['5531999990000@wa.gw.msging.net', '553199990000@wa.gw.msging.net']);
  assert.ok(qa.identityCandidates('553133330000').includes('5531933330000@wa.gw.msging.net'));
  assert.deepEqual(qa.identityCandidates('abc@tunnel.msging.net'), ['abc@tunnel.msging.net']);
});

test('linha do tempo: omite digitando e mostra serviço, bloco e falha', () => {
  const rows = qa.timelineRows(read('thread.json').items);
  assert.equal(rows.length, 5);
  assert.ok(rows.every((row) => !row.text.startsWith('[digitando')));
  const failed = rows.find((row) => row.status === 'failed');
  assert.equal(failed.stateName, 'Lista de planos');
  assert.equal(failed.service, 'captacaoprd1@msging.net');
  assert.equal(failed.reason.code, 81);
  assert.match(rows.find((row) => row.stateName === 'Menu principal').text, /^\[menu\] Como posso ajudar\?/);
});

test('localizar: serviço atual, sem resposta, falha e bloco por fluxo', () => {
  const context = read('context.json').items;
  const result = qa.locate(read('thread.json').items, context, null);
  assert.equal(result.masterState, 'captacaoprd1@msging.net');
  assert.equal(result.unanswered, true);
  assert.equal(result.lastSent.stateName, 'Lista de planos');
  assert.equal(result.failedDeliveries.length, 1);
  const flow = result.flows['f0f0f0f0-0000-4000-8000-000000000001'];
  assert.equal(flow.current, '22222222-2222-4222-8222-222222222222');
  assert.equal(flow.previous, '33333333-3333-4333-8333-333333333333');
  assert.equal(flow.subflowSession, 'menudinamico1');
  assert.equal(flow.serviceGuess, 'captacaoprd1@msging.net');
  assert.equal(result.flows['f0f0f0f0-0000-4000-8000-000000000002'].serviceGuess, null);
});

test('localizar: filtro por data ignora mensagens anteriores', () => {
  const result = qa.locate(read('thread.json').items, [], '2026-01-10T12:00:30.000Z');
  assert.equal(result.lastSent, null);
  assert.equal(result.unanswered, true);
});

test('bloco: resumo com conteúdo, input e saídas em ordem', () => {
  const flow = read('published.json').flow;
  const menu = qa.describeBlock(flow, 'Menu principal');
  assert.equal(menu.id, '11111111-1111-4111-8111-111111111111');
  assert.equal(menu.content.at(-1).input.variable, 'opcaoMenu');
  assert.equal(menu.outputs[0].toTitle, '[API] Busca planos');
  assert.equal(menu.defaultOutput.toTitle, 'Exceções');
  const api = qa.describeBlock(flow, '33333333-3333-4333-8333-333333333333');
  assert.equal(api.entering[0].type, 'ProcessHttp');
  assert.equal(api.entering[0].responseStatusVariable, 'planosStatus');
  assert.equal(qa.describeBlock(flow, 'inexistente'), null);
});

test('bloqueio Blip: só get em /commands de hosts Blip por HTTPS', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}');

  try {
    qa.installReadOnlyGuard();
    const attempt = async (url, body) => {
      try {
        await fetch(url, { method: 'POST', body: JSON.stringify(body) });
        return 'passou';
      } catch (error) {
        return error.message;
      }
    };
    assert.match(await attempt('https://t.http.msging.net/messages', { method: 'get' }), /^Bloqueado/);
    assert.match(await attempt('https://t.http.msging.net/commands', { method: 'set' }), /^Bloqueado/);
    assert.match(await attempt('https://t.http.msging.net/commands', { method: 'delete' }), /^Bloqueado/);
    assert.match(await attempt('https://exemplo.com/commands', { method: 'get' }), /^Bloqueado/);
    assert.match(await attempt('http://t.http.msging.net/commands', { method: 'get' }), /^Bloqueado/);
    assert.equal(await attempt('https://t.http.msging.net/commands', { method: 'get', uri: '/account' }), 'passou');
  } finally {
    globalThis.fetch = original;
  }
});

test('comandos offline pela linha de comando', () => {
  const script = join(root, 'scripts', 'qa-blip.mjs');
  const blocks = spawnSync(process.execPath, [script, 'blocos', join(fixtures, 'published.json')], { encoding: 'utf8' });
  assert.equal(blocks.status, 0, blocks.stderr);
  assert.equal(JSON.parse(blocks.stdout).length, 5);
  const located = spawnSync(process.execPath, [script, 'localizar-arquivos', join(fixtures, 'thread.json'), join(fixtures, 'context.json')], { encoding: 'utf8' });
  assert.equal(located.status, 0, located.stderr);
  assert.equal(JSON.parse(located.stdout).masterState, 'captacaoprd1@msging.net');
});

test('Evolution: recusa URL que não seja local', () => {
  const result = spawnSync(process.execPath, [join(root, 'scripts', 'qa-wa.mjs'), 'estado'], {
    encoding: 'utf8',
    env: { ...process.env, EVOLUTION_URL: 'https://exemplo.com', EVOLUTION_API_KEY: 'x', EVOLUTION_INSTANCE: 'teste' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /deve apontar para a instância local/);
});

test('SDK instalado expõe HttpSender, Node e BlipClient', async (t) => {
  let sdk;

  try {
    sdk = await qa.loadSdk();
  } catch {
    t.skip('SDK não instalado (rode npm install).');
    return;
  }

  assert.equal(typeof sdk.HttpSender, 'function');
  assert.equal(typeof sdk.Node?.from, 'function');
  assert.equal(typeof sdk.BlipClient, 'function');
});

test('modo leve: rotas locais, chave e travas sem conectar ao WhatsApp', async (t) => {
  try {
    await import('baileys');
  } catch {
    t.skip('Baileys não instalado (rode npm install).');
    return;
  }

  const { spawn } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'wa-lite-'));
  const port = String(18000 + Math.floor(Math.random() * 2000));
  const child = spawn(process.execPath, [join(root, 'scripts', 'wa-lite.mjs')], {
    cwd: root,
    env: { ...process.env, EVOLUTION_API_KEY: 'chave-teste', QA_BOT_NUMBER: '5511900000000', WA_LITE_PORT: port, WA_LITE_DIR: dir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const base = `http://127.0.0.1:${port}`;
    let ready = false;

    for (let attempt = 0; attempt < 50 && !ready; attempt += 1) {
      try {
        ready = (await fetch(base + '/')).ok;
      } catch {
        await new Promise((done) => setTimeout(done, 200));
      }
    }

    assert.ok(ready, 'servidor não respondeu');
    const call = (method, path, body, key = 'chave-teste') => fetch(base + path, {
      method,
      headers: { apikey: key, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal((await call('GET', '/instance/connectionState/qa', undefined, 'errada')).status, 401);
    const state = await (await call('GET', '/instance/connectionState/qa')).json();
    assert.equal(state.instance.state, 'close');
    assert.equal((await call('POST', '/message/sendText/qa', { number: '5511900000000', text: 'oi' })).status, 409);
    const found = await (await call('POST', '/chat/findMessages/qa', { where: { key: { remoteJid: '5511900000000@s.whatsapp.net' } }, page: 1, offset: 100 })).json();
    assert.equal(found.messages.total, 0);
    assert.equal((await call('GET', '/rota/inexistente')).status, 404);
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});