// wa-lite.mjs: conexão WhatsApp temporária, sem Docker e sem banco, para testes de QA.
//
// Usa a biblioteca Baileys (a mesma da Evolution API) e responde, em 127.0.0.1, ao subconjunto de
// endpoints da Evolution usado por qa-wa.mjs. O agente usa os mesmos comandos de qa-wa.mjs nos dois modos.
//
// Uso:
//   node scripts/wa-lite.mjs          (fica em execução; rode em segundo plano)
//
// Ambiente:
//   EVOLUTION_API_KEY   chave aleatória da sessão; qa-wa.mjs envia a mesma no header apikey
//   QA_BOT_NUMBER       único número para o qual o servidor aceita enviar e do qual guarda mensagens
//   WA_LITE_PORT        porta local (padrão 8081)
//   WA_LITE_DIR         pasta da sessão do WhatsApp (padrão sessoes/.wa-lite)
//
// Encerramento: `node scripts/qa-wa.mjs desconectar` desvincula o aparelho, apaga a sessão e encerra o processo.

import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';

const PORT = Number(process.env.WA_LITE_PORT || 8081);
const DIR = resolve(process.env.WA_LITE_DIR || 'sessoes/.wa-lite');
const AUTH_DIR = join(DIR, 'auth');
const LOG = join(DIR, 'mensagens.jsonl');
const MAX_QR_ROUNDS = 5;

function required(name) {
  const value = process.env[name];

  if (!value) {
    console.error(`Defina ${name} no ambiente do processo.`);
    process.exit(1);
  }

  return value;
}

const API_KEY = required('EVOLUTION_API_KEY');
const BOT_DIGITS = required('QA_BOT_NUMBER').replace(/\D/g, '');

let baileys;
let QRCode;
let pino;

try {
  baileys = await import('baileys');
  QRCode = (await import('qrcode')).default;
  pino = (await import('pino')).default;
} catch {
  console.error('Dependências ausentes. Rode npm install na pasta do pacote.');
  process.exit(1);
}

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  jidNormalizedUser,
} = baileys;

const state = {
  instanceName: null,
  sock: null,
  status: 'close',
  qr: null,
  qrCount: 0,
  qrRounds: 0,
  pairingCode: null,
  botJids: new Set(),
  messages: new Map(),
  stopping: false,
};

function userPart(jid) {
  return String(jid ?? '').split('@')[0].split(':')[0];
}

// Guarda só mensagens da conversa com o bot. Outras conversas do aparelho são ignoradas.
function isBotChat(key) {
  const candidates = [key?.remoteJid, key?.remoteJidAlt].filter(Boolean);
  return candidates.some((jid) => state.botJids.has(jidNormalizedUser(jid)) || userPart(jid) === BOT_DIGITS);
}

function unwrap(message) {
  let current = message ?? {};

  for (let depth = 0; depth < 5; depth += 1) {
    const inner = current.ephemeralMessage?.message
      ?? current.viewOnceMessage?.message
      ?? current.viewOnceMessageV2?.message
      ?? current.documentWithCaptionMessage?.message
      ?? current.deviceSentMessage?.message;

    if (!inner) {
      break;
    }

    current = inner;
  }

  return current;
}

function seconds(value) {
  if (value && typeof value === 'object') {
    return typeof value.toNumber === 'function' ? value.toNumber() : Number(value.low ?? 0);
  }

  return Number(value ?? 0);
}

function store(message) {
  if (!message?.key?.id || !message.message || !isBotChat(message.key)) {
    return;
  }

  const content = unwrap(message.message);
  const record = {
    key: {
      id: message.key.id,
      fromMe: Boolean(message.key.fromMe),
      remoteJid: message.key.remoteJid,
      remoteJidAlt: message.key.remoteJidAlt ?? null,
    },
    messageType: Object.keys(content).find((name) => name !== 'messageContextInfo') ?? 'unknown',
    message: content,
    messageTimestamp: seconds(message.messageTimestamp) || Math.floor(Date.now() / 1000),
  };

  if (!state.messages.has(record.key.id)) {
    state.messages.set(record.key.id, record);
    appendFileSync(LOG, JSON.stringify(record) + '\n');
  }
}

async function start() {
  if (state.sock && state.status !== 'close') {
    return;
  }

  mkdirSync(AUTH_DIR, { recursive: true });
  const { state: auth, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version;

  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {
    version = undefined;
  }

  const sock = makeWASocket({
    auth,
    version,
    logger: pino({ level: 'silent' }),
    browser: Browsers.windows('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
  });

  state.sock = sock;
  state.status = 'connecting';
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    if (update.qr) {
      state.qr = update.qr;
      state.qrCount += 1;
    }

    if (update.connection === 'open') {
      state.status = 'open';
      state.qr = null;
      state.pairingCode = null;
      state.qrRounds = 0;
      console.log('Conectado como final', userPart(sock.user?.id).slice(-4));
    }

    if (update.connection === 'close') {
      const code = update.lastDisconnect?.error?.output?.statusCode;
      state.status = 'close';
      state.sock = null;
      state.qr = null;

      if (state.stopping) {
        return;
      }

      if (code === DisconnectReason.loggedOut) {
        rmSync(AUTH_DIR, { recursive: true, force: true });
        console.log('Sessão desvinculada pelo aparelho.');
        return;
      }

      if (!sock.authState.creds.registered) {
        state.qrRounds += 1;

        if (state.qrRounds >= MAX_QR_ROUNDS) {
          console.log('QR Code não escaneado a tempo. Gere outro com qa-wa.mjs qr.');
          return;
        }
      }

      setTimeout(() => start().catch((error) => console.error('Falha ao reconectar:', error.message)), 1500);
    }
  });

  sock.ev.on('messages.upsert', ({ messages }) => {
    for (const message of messages) {
      store(message);
    }
  });
}

async function waitFor(check, ms) {
  const limit = Date.now() + ms;

  while (Date.now() < limit) {
    if (check()) {
      return true;
    }

    await new Promise((done) => setTimeout(done, 300));
  }

  return check();
}

async function qrPayload() {
  if (state.pairingCode) {
    return { pairingCode: state.pairingCode, code: null, base64: null, count: state.qrCount };
  }

  if (!state.qr) {
    return { pairingCode: null, code: null, base64: null, count: state.qrCount };
  }

  return {
    pairingCode: null,
    code: state.qr,
    base64: await QRCode.toDataURL(state.qr, { margin: 2, width: 360 }),
    count: state.qrCount,
  };
}

function ownerJid() {
  return state.sock?.user?.id ? jidNormalizedUser(state.sock.user.id) : null;
}

function filterMessages(query) {
  const where = query?.where ?? {};
  const wanted = where.key?.remoteJid ? jidNormalizedUser(where.key.remoteJid) : null;
  const gte = where.messageTimestamp?.gte ? Math.floor(new Date(where.messageTimestamp.gte).getTime() / 1000) : null;
  const lte = where.messageTimestamp?.lte ? Math.floor(new Date(where.messageTimestamp.lte).getTime() / 1000) : null;
  const offset = Math.max(1, Number(query?.offset ?? 50));
  const page = Math.max(1, Number(query?.page ?? 1));
  const all = [...state.messages.values()]
    .filter((record) => {
      if (wanted) {
        const jids = [record.key.remoteJid, record.key.remoteJidAlt].filter(Boolean).map(jidNormalizedUser);
        const matches = jids.includes(wanted) || jids.some((jid) => userPart(jid) === userPart(wanted));

        if (!matches && !(state.botJids.has(wanted) && isBotChat(record.key))) {
          return false;
        }
      }

      if (gte !== null && record.messageTimestamp < gte) {
        return false;
      }

      return !(lte !== null && record.messageTimestamp > lte);
    })
    .sort((a, b) => b.messageTimestamp - a.messageTimestamp);

  return {
    messages: {
      total: all.length,
      pages: Math.ceil(all.length / offset),
      currentPage: page,
      records: all.slice((page - 1) * offset, page * offset),
    },
  };
}

async function readBody(request) {
  const chunks = [];

  for await (const chunk of request) {
    chunks.push(chunk);
  }

  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function send(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(data));
}

function requireOpen() {
  if (state.status !== 'open' || !state.sock) {
    const error = new Error('WhatsApp não conectado. Escaneie o QR Code primeiro.');
    error.status = 409;
    throw error;
  }
}

async function route(request, response) {
  const url = new URL(request.url, `http://127.0.0.1:${PORT}`);
  const path = url.pathname;

  if (path === '/' && request.method === 'GET') {
    return send(response, 200, { status: 200, message: 'wa-lite em execução', state: state.status });
  }

  if (request.headers.apikey !== API_KEY) {
    return send(response, 401, { error: 'apikey inválida' });
  }

  if (request.method === 'POST' && path === '/instance/create') {
    const body = await readBody(request);
    state.instanceName = body.instanceName ?? 'qa';
    await start();
    await waitFor(() => state.qr || state.status === 'open', 20000);
    return send(response, 201, {
      instance: { instanceName: state.instanceName, status: state.status },
      qrcode: await qrPayload(),
    });
  }

  if (request.method === 'GET' && path.startsWith('/instance/connect/')) {
    state.qrRounds = 0;
    await start();
    await waitFor(() => state.qr || state.status === 'open', 20000);
    const number = (url.searchParams.get('number') ?? '').replace(/\D/g, '');

    if (number && state.sock && !state.sock.authState.creds.registered && !state.pairingCode) {
      state.pairingCode = await state.sock.requestPairingCode(number);
    }

    return send(response, 200, await qrPayload());
  }

  if (request.method === 'GET' && path.startsWith('/instance/connectionState/')) {
    return send(response, 200, { instance: { instanceName: state.instanceName, state: state.status } });
  }

  if (request.method === 'GET' && path === '/instance/fetchInstances') {
    return send(response, 200, [{ name: state.instanceName, connectionStatus: state.status, ownerJid: ownerJid() }]);
  }

  if (request.method === 'POST' && path.startsWith('/chat/whatsappNumbers/')) {
    requireOpen();
    const body = await readBody(request);
    const numbers = (body.numbers ?? []).map((value) => String(value).replace(/\D/g, ''));
    const result = [];

    for (const number of numbers) {
      const [found] = (await state.sock.onWhatsApp(number)) ?? [];
      const jid = found?.jid ? jidNormalizedUser(found.jid) : null;

      if (jid && number === BOT_DIGITS) {
        state.botJids.add(jid);
      }

      result.push({ number, exists: Boolean(found?.exists), jid });
    }

    return send(response, 200, result);
  }

  if (request.method === 'POST' && path.startsWith('/message/sendText/')) {
    requireOpen();
    const body = await readBody(request);
    const number = String(body.number ?? '').replace(/\D/g, '');

    // Segunda trava, além da de qa-wa.mjs: só o número do bot.
    if (number !== BOT_DIGITS) {
      return send(response, 403, { error: 'Destino diferente de QA_BOT_NUMBER.' });
    }

    const text = String(body.text ?? body.textMessage?.text ?? '').trim();

    if (!text) {
      return send(response, 400, { error: 'Texto vazio.' });
    }

    if (state.botJids.size === 0) {
      const [found] = (await state.sock.onWhatsApp(number)) ?? [];

      if (!found?.exists) {
        return send(response, 404, { error: 'Número do bot não encontrado no WhatsApp.' });
      }

      state.botJids.add(jidNormalizedUser(found.jid));
    }

    const [jid] = [...state.botJids];
    const sent = await state.sock.sendMessage(jid, { text });
    store(sent);
    return send(response, 200, { key: sent?.key ?? null, status: 'PENDING' });
  }

  if (request.method === 'POST' && path.startsWith('/chat/findMessages/')) {
    return send(response, 200, filterMessages(await readBody(request)));
  }

  if (request.method === 'DELETE' && path.startsWith('/instance/logout/')) {
    state.stopping = true;

    try {
      await state.sock?.logout();
    } catch {
      // A sessão pode já estar fechada.
    }

    rmSync(AUTH_DIR, { recursive: true, force: true });
    send(response, 200, { status: 'SUCCESS', message: 'Sessão encerrada e apagada.' });
    setTimeout(() => process.exit(0), 300);
    return undefined;
  }

  return send(response, 404, { error: `Rota não suportada no modo leve: ${request.method} ${path}` });
}

mkdirSync(DIR, { recursive: true });

const server = createServer((request, response) => {
  route(request, response).catch((error) => {
    send(response, error.status ?? 500, { error: error.message });
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`wa-lite ouvindo em http://127.0.0.1:${PORT} (sessão em ${DIR})`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    state.stopping = true;
    state.sock?.end?.(undefined);
    server.close(() => process.exit(0));
  });
}
