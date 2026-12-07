// qa-wa.mjs: Evolution API local para testes de QA no WhatsApp. Node 20+, sem dependências.
//
// Uso:
//   node qa-wa.mjs criar
//   node qa-wa.mjs qr [numeroParaCodigoDePareamento]
//   node qa-wa.mjs estado
//   node qa-wa.mjs bot
//   node qa-wa.mjs enviar "<texto>"
//   node qa-wa.mjs aguardar <desdeISO> [silencioSeg=10] [limiteSeg=90]
//   node qa-wa.mjs mensagens [desdeISO]
//   node qa-wa.mjs desconectar
//
// Ambiente:
//   EVOLUTION_URL (padrão http://127.0.0.1:8080), EVOLUTION_API_KEY, EVOLUTION_INSTANCE,
//   QA_BOT_NUMBER (número do canal WhatsApp do roteador, só dígitos com DDI),
//   QA_TESTER_NUMBER (número de teste informado pelo cliente, só dígitos com DDI),
//   BLIP_QA_OUT (pasta privada, padrão .local/qa/sessao).

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const OUT = resolve(process.env.BLIP_QA_OUT || '.local/qa/sessao');
const BASE = (process.env.EVOLUTION_URL || 'http://127.0.0.1:8080').replace(/\/$/, '');
const TZ = process.env.BLIP_QA_TZ || 'America/Sao_Paulo';

function env(name) {
  const value = process.env[name];

  if (!value) {
    throw new Error(`Defina ${name} no ambiente do processo.`);
  }

  return value;
}

function digits(value) {
  return String(value ?? '').replace(/\D/g, '');
}

function ensureOut() {
  mkdirSync(OUT, { recursive: true });
}

function local(seconds) {
  return new Date(seconds * 1000).toLocaleString('pt-BR', { timeZone: TZ });
}

async function call(method, path, body) {
  const url = new URL(BASE + path);

  // A Evolution deste procedimento roda só na máquina local.
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) {
    throw new Error('EVOLUTION_URL deve apontar para a instância local (127.0.0.1/localhost).');
  }

  const response = await fetch(url, {
    method,
    headers: { apikey: env('EVOLUTION_API_KEY'), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await response.text();
  let data = text;

  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  if (!response.ok) {
    throw new Error(`Evolution ${method} ${path} → HTTP ${response.status}: ${JSON.stringify(data).slice(0, 400)}`);
  }

  return data;
}

function saveQr(qr) {
  ensureOut();
  const result = { pairingCode: qr?.pairingCode ?? null, count: qr?.count ?? null, file: null };

  if (qr?.base64) {
    const file = join(OUT, 'qrcode.png');
    writeFileSync(file, Buffer.from(qr.base64.replace(/^data:image\/\w+;base64,/, ''), 'base64'));
    result.file = file;
  }

  return result;
}

async function botJid() {
  const cache = join(OUT, 'bot-jid.txt');

  if (existsSync(cache)) {
    return readFileSync(cache, 'utf8').trim();
  }

  const instance = env('EVOLUTION_INSTANCE');
  const number = digits(env('QA_BOT_NUMBER'));
  const data = await call('POST', `/chat/whatsappNumbers/${instance}`, { numbers: [number] });
  const list = Array.isArray(data) ? data : data?.numbers ?? [];
  const found = list.find((item) => item.exists);

  if (!found?.jid) {
    throw new Error('O número do bot não foi encontrado no WhatsApp pela instância de teste.');
  }

  ensureOut();
  writeFileSync(cache, found.jid + '\n');
  return found.jid;
}

function messageText(message) {
  const m = message ?? {};
  const candidates = [
    m.conversation,
    m.extendedTextMessage?.text,
    m.imageMessage?.caption,
    m.videoMessage?.caption,
    m.documentMessage?.caption ?? m.documentMessage?.fileName ?? m.documentWithCaptionMessage?.caption,
    m.buttonsMessage?.contentText,
    m.listMessage?.description,
    m.interactiveMessage?.body?.text,
    m.templateMessage?.hydratedTemplate?.hydratedContentText,
    m.buttonsResponseMessage?.selectedDisplayText,
    m.listResponseMessage?.title,
    m.contactMessage?.displayName,
  ];
  const text = candidates.find((value) => typeof value === 'string' && value.length > 0);
  return text ?? JSON.stringify(m).slice(0, 200);
}

async function fetchSince(sinceIso) {
  const instance = env('EVOLUTION_INSTANCE');
  const jid = await botJid();
  const where = { key: { remoteJid: jid } };

  if (sinceIso) {
    where.messageTimestamp = { gte: sinceIso, lte: new Date(Date.now() + 60000).toISOString() };
  }

  const data = await call('POST', `/chat/findMessages/${instance}`, { where, page: 1, offset: 100 });
  const records = data?.messages?.records ?? [];
  return records
    .map((record) => ({
      id: record.key?.id,
      fromMe: Boolean(record.key?.fromMe),
      timestamp: Number(record.messageTimestamp ?? record.timestamp ?? 0),
      type: record.messageType,
      text: messageText(record.message).replace(/\s+/g, ' ').slice(0, 300),
    }))
    .sort((a, b) => a.timestamp - b.timestamp);
}

function print(rows) {
  for (const row of rows) {
    console.log(`${local(row.timestamp)} ${row.fromMe ? 'TESTE' : 'BOT  '} [${row.type}] ${row.text}`);
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const instance = env('EVOLUTION_INSTANCE');

  if (command === 'criar') {
    const data = await call('POST', '/instance/create', {
      instanceName: instance,
      integration: 'WHATSAPP-BAILEYS',
      qrcode: true,
      groupsIgnore: true,
      readMessages: false,
      readStatus: false,
      alwaysOnline: false,
      syncFullHistory: false,
      rejectCall: false,
    });
    const qr = saveQr(data?.qrcode);
    console.log(JSON.stringify({ instance: data?.instance?.instanceName, status: data?.instance?.status, ...qr }, null, 2));
    return;
  }

  if (command === 'qr') {
    const pairing = args[0] ? `?number=${digits(args[0])}` : '';
    const data = await call('GET', `/instance/connect/${instance}${pairing}`);
    console.log(JSON.stringify(saveQr(data), null, 2));
    return;
  }

  if (command === 'estado') {
    const state = await call('GET', `/instance/connectionState/${instance}`);
    const list = await call('GET', `/instance/fetchInstances?instanceName=${encodeURIComponent(instance)}`);
    const info = (Array.isArray(list) ? list : [list])[0] ?? {};
    const owner = digits(String(info.ownerJid ?? info.owner ?? '').split('@')[0]);
    const expected = digits(process.env.QA_TESTER_NUMBER);
    console.log(JSON.stringify({
      state: state?.instance?.state ?? state?.state ?? null,
      ownerEnd: owner ? owner.slice(-4) : null,
      matchesTester: expected ? Boolean(owner) && (owner.endsWith(expected.slice(-8))) : null,
    }, null, 2));
    return;
  }

  if (command === 'bot') {
    console.log(await botJid());
    return;
  }

  if (command === 'enviar') {
    const text = args.join(' ').trim();

    if (!text) {
      throw new Error('Informe o texto a enviar.');
    }

    // Destino fixo: somente o número do bot configurado para o teste.
    const number = digits(env('QA_BOT_NUMBER'));
    const sentAt = new Date().toISOString();
    const data = await call('POST', `/message/sendText/${instance}`, { number, text });
    ensureOut();
    const log = join(OUT, 'envios.jsonl');
    const line = JSON.stringify({ sentAt, id: data?.key?.id ?? null, text }) + '\n';
    writeFileSync(log, (existsSync(log) ? readFileSync(log, 'utf8') : '') + line);
    console.log(JSON.stringify({ sentAt, id: data?.key?.id ?? null, status: data?.status ?? null }, null, 2));
    return;
  }

  if (command === 'aguardar') {
    const [since, quietArg, limitArg] = args;

    if (!since) {
      throw new Error('Informe o instante ISO do envio (saída de "enviar").');
    }

    const quietMs = Number(quietArg ?? 10) * 1000;
    const limitMs = Number(limitArg ?? 90) * 1000;
    const started = Date.now();
    let lastCount = 0;
    let lastChange = Date.now();
    let rows = [];

    while (Date.now() - started < limitMs) {
      rows = (await fetchSince(since)).filter((row) => !row.fromMe);

      if (rows.length !== lastCount) {
        lastCount = rows.length;
        lastChange = Date.now();
      }

      if (rows.length > 0 && Date.now() - lastChange >= quietMs) {
        break;
      }

      await new Promise((done) => setTimeout(done, 2000));
    }

    print(rows);
    console.error(rows.length ? `Respostas: ${rows.length}.` : `Sem resposta do bot em ${limitMs / 1000}s.`);
    return;
  }

  if (command === 'mensagens') {
    print(await fetchSince(args[0]));
    return;
  }

  if (command === 'desconectar') {
    await call('DELETE', `/instance/logout/${instance}`);
    console.log('Sessão encerrada. O aparelho deixa de listar este dispositivo conectado.');
    return;
  }

  throw new Error('Comando desconhecido. Veja o cabeçalho do script.');
}

try {
  await main();
} catch (error) {
  console.error(error?.message ?? String(error));
  process.exitCode = 1;
}
