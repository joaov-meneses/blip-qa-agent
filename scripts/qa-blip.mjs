// qa-blip.mjs: leituras de QA na Blip pelo SDK @whitewall/blip-sdk, somente commands `get`.
//
// Uso (Node 20+):
//   node qa-blip.mjs conta
//   node qa-blip.mjs topologia
//   node qa-blip.mjs identidade <numero-ou-identidade> [marcador]
//   node qa-blip.mjs historico <identidade> [desdeISO]
//   node qa-blip.mjs contexto <identidade> [filtro]
//   node qa-blip.mjs localizar <identidade> [desdeISO]
//   node qa-blip.mjs publicado <botId>
//   node qa-blip.mjs localizar-arquivos <thread.json> <context.json> [desdeISO]
//   node qa-blip.mjs blocos <published-bot.json>
//   node qa-blip.mjs bloco <published-bot.json> <id-ou-titulo>
// Os três últimos são offline: não usam rede nem credencial.
//
// Ambiente:
//   BLIP_QA_TENANT, BLIP_QA_ROUTER_ID e BLIP_QA_ROUTER_KEY (access key) ou BLIP_QA_ROUTER_TOKEN (valor após "Key ").
//   Opcional para JSON publicado: BLIP_QA_USER_EMAIL + BLIP_QA_USER_KEY (credencial de usuário Blip)
//   ou BLIP_QA_BOT_KEY (access key do próprio sub-bot pedido).
//   BLIP_QA_OUT: pasta privada de saída (padrão .local/qa/sessao).
//   BLIP_SDK_PATH: caminho/URL do index ESM do SDK, quando não estiver instalado ao lado do script.

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const OUT = resolve(process.env.BLIP_QA_OUT || '.local/qa/sessao');
const CHATSTATE = 'application/vnd.lime.chatstate+json';
const SPECIAL_STATES = new Set(['onboarding', 'fallback', 'welcome', 'end']);
const TZ = process.env.BLIP_QA_TZ || 'America/Sao_Paulo';

function env(name) {
  const value = process.env[name];

  if (!value) {
    throw new Error(`Defina ${name} no ambiente do processo.`);
  }

  return value;
}

function save(file, data) {
  mkdirSync(OUT, { recursive: true });
  const path = join(OUT, file);
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n');
  return path;
}

function mask(identity) {
  const text = String(identity ?? '');
  const [name, domain] = text.split('@');

  if (!domain) {
    return text;
  }

  return `…${name.slice(-4)}@${domain}`;
}

function local(date) {
  if (!date) {
    return '';
  }

  return new Date(date).toLocaleString('pt-BR', { timeZone: TZ });
}

function parseValue(value) {
  if (typeof value !== 'string') {
    return value;
  }

  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

// Bloqueio de transporte: só HTTPS, só /commands, só method get. Mensagens (/messages) e escritas são recusadas.
export function installReadOnlyGuard() {
  const nativeFetch = globalThis.fetch;

  globalThis.fetch = async (address, options = {}) => {
    const url = new URL(address);
    let command = {};

    try {
      command = JSON.parse(options.body ?? '{}');
    } catch {
      command = {};
    }

    const host = url.hostname;
    const hostOk = host === 'http.msging.net'
      || host.endsWith('.http.msging.net')
      || host === 'http.blip.ai'
      || host.endsWith('.http.blip.ai');

    if (url.protocol !== 'https:' || !hostOk || url.pathname !== '/commands' || command.method !== 'get') {
      throw new Error('Bloqueado: o agente de QA executa somente commands get em /commands.');
    }

    return nativeFetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(20000) });
  };
}

export async function loadSdk() {
  const path = process.env.BLIP_SDK_PATH;

  if (!path) {
    return import('@whitewall/blip-sdk');
  }

  const target = /^(file|https?):/.test(path) ? path : pathToFileURL(resolve(path)).href;
  return import(target);
}

async function get(sender, uri, to = 'postmaster@msging.net') {
  try {
    const resource = await sender.sendCommand({ id: randomUUID(), method: 'get', to, uri });
    return { ok: true, resource };
  } catch (error) {
    const code = Number(error?.code ?? error?.cause?.code);
    return {
      ok: false,
      code: Number.isFinite(code) ? code : null,
      description: error?.cause?.description ?? error?.message ?? String(error),
    };
  }
}

async function routerTarget(sdk) {
  const tenantId = env('BLIP_QA_TENANT');
  const id = env('BLIP_QA_ROUTER_ID');
  const key = process.env.BLIP_QA_ROUTER_KEY;
  const token = process.env.BLIP_QA_ROUTER_TOKEN;

  if (!key && !token) {
    throw new Error('Defina BLIP_QA_ROUTER_KEY (access key) ou BLIP_QA_ROUTER_TOKEN (valor após "Key ").');
  }

  const authentication = key ? { scheme: 'key', key } : { scheme: 'token', token };
  const sender = new sdk.HttpSender({ node: sdk.Node.from(`${id}@msging.net`), tenantId, authentication });
  return { id, tenantId, sender };
}

async function childTarget(sdk, botId) {
  const tenantId = env('BLIP_QA_TENANT');
  const identity = `${botId}@msging.net`;
  const directKey = process.env.BLIP_QA_BOT_KEY;

  if (directKey) {
    const sender = new sdk.HttpSender({
      node: sdk.Node.from(identity),
      tenantId,
      authentication: { scheme: 'key', key: directKey },
    });
    return { id: botId, tenantId, sender };
  }

  const email = env('BLIP_QA_USER_EMAIL');
  const key = env('BLIP_QA_USER_KEY');
  const user = new sdk.BlipClient(new sdk.HttpSender({
    node: new sdk.Node(email, 'blip.ai'),
    authentication: { scheme: 'key', key },
  }));
  const app = await user.portal.getApplication(identity);

  if (!app || app.tenantId !== tenantId || !app.accessKey) {
    throw new Error(`Aplicação ${botId} fora do contrato ${tenantId} ou sem chave acessível para este usuário.`);
  }

  // A chave do sub-bot fica apenas em memória.
  const sender = new sdk.HttpSender({
    node: sdk.Node.from(identity),
    tenantId,
    authentication: { scheme: 'key', key: app.accessKey },
  });
  return { id: botId, tenantId, sender };
}

async function verifyAccount(target) {
  const account = await get(target.sender, '/account');
  const expected = `${target.id}@msging.net`;

  if (!account.ok || account.resource?.identity !== expected) {
    const reason = account.ok ? 'identidade divergente' : `LIME ${account.code ?? '?'} ${account.description ?? ''}`.trim();
    throw new Error(`Credencial não confirmada para ${expected}: ${reason}.`);
  }

  return account.resource;
}

export function identityCandidates(raw) {
  if (raw.includes('@')) {
    return [raw];
  }

  const digits = raw.replace(/\D/g, '');
  const list = [`${digits}@wa.gw.msging.net`];

  // Brasil: o WhatsApp pode registrar celulares com ou sem o nono dígito.
  if (/^55\d{2}9\d{8}$/.test(digits)) {
    list.push(`${digits.slice(0, 4)}${digits.slice(5)}@wa.gw.msging.net`);
  }

  if (/^55\d{2}[2-8]\d{7}$/.test(digits)) {
    list.push(`${digits.slice(0, 4)}9${digits.slice(4)}@wa.gw.msging.net`);
  }

  return list;
}

function contentText(content, type) {
  if (typeof content === 'string') {
    return content;
  }

  if (!content) {
    return '';
  }

  if (type === CHATSTATE || content.state) {
    return `[digitando ${content.state ?? ''} ${content.interval ?? ''}]`.trim();
  }

  if (content.replied) {
    return `[resposta] ${contentText(content.replied.value, content.replied.type)}`;
  }

  if (content.interactive) {
    const interactive = content.interactive;
    const buttons = interactive.action?.buttons?.map((button) => button.reply?.title) ?? [];
    const rows = interactive.action?.sections?.flatMap((section) => (section.rows ?? []).map((row) => `${row.id}:${row.title}`)) ?? [];
    const options = [...buttons, ...rows].join(', ');
    return `[interativo ${interactive.type ?? ''}] ${interactive.body?.text ?? ''} {${options}}`;
  }

  if (content.type === 'interactive' || content.recipient_type) {
    return contentText({ interactive: content.interactive }, '');
  }

  if (content.text && Array.isArray(content.options)) {
    return `[menu] ${content.text} {${content.options.map((option) => option.text).join(', ')}}`;
  }

  if (content.uri) {
    return `[mídia ${content.type ?? ''}] ${content.title ?? ''}`.trim();
  }

  if (content.template) {
    return `[template] ${content.template.name ?? ''}`;
  }

  if (content.type && content.value !== undefined) {
    return contentText(content.value, content.type);
  }

  return JSON.stringify(content).slice(0, 300);
}

function serviceOf(message) {
  const from = String(message.metadata?.['#tunnel.originalFrom'] ?? '');

  if (!from) {
    return message.direction === 'sent' ? 'roteador' : 'usuario';
  }

  return from.split('/')[0];
}

export function timelineRows(items) {
  return items
    .filter((message) => message.type !== CHATSTATE)
    .map((message) => {
      const metadata = message.metadata ?? {};
      return {
        date: message.date,
        local: local(message.date),
        direction: message.direction,
        status: message.status,
        service: message.direction === 'sent' ? serviceOf(message) : null,
        stateName: metadata['#stateName'] ?? null,
        stateId: metadata['#stateId'] ?? null,
        previousStateName: metadata['#previousStateName'] ?? null,
        previousStateId: metadata['#previousStateId'] ?? null,
        buttonId: metadata['#wa.interactive.button.id'] ?? metadata['#wa.interactive.list.id'] ?? null,
        reason: message.reason ?? null,
        text: contentText(message.content, message.type).replace(/\s+/g, ' ').slice(0, 300),
      };
    });
}

function printTimeline(rows) {
  for (const row of rows) {
    const who = row.direction === 'received' ? 'USUÁRIO' : 'BOT    ';
    const where = row.direction === 'sent' ? ` <${row.service}> [${row.stateName ?? '-'}]` : '';
    const status = row.status === 'failed' ? ` FALHOU ${JSON.stringify(row.reason)}` : '';
    console.log(`${row.local} ${who}${where}${status} ${row.text}`);
  }
}

async function readThread(sender, identity, since) {
  const items = new Map();
  let storageDate = null;

  for (let page = 0; page < 10; page += 1) {
    const query = new URLSearchParams({ $take: '100', direction: 'desc' });

    if (storageDate) {
      query.set('storageDate', storageDate);
    }

    const result = await get(sender, `/threads/${encodeURIComponent(identity)}?${query}`);

    if (!result.ok) {
      return { error: result, items: [...items.values()] };
    }

    const batch = result.resource?.items ?? [];

    for (const item of batch) {
      items.set(item.id, item);
    }

    const oldest = batch.at(-1)?.date;

    if (batch.length < 100 || !oldest || (since && oldest < since)) {
      break;
    }

    storageDate = oldest;
  }

  const sorted = [...items.values()]
    .filter((message) => !since || message.date >= since)
    .sort((a, b) => a.date.localeCompare(b.date));
  return { items: sorted };
}

async function readContext(sender, identity) {
  const uri = `/contexts/${encodeURIComponent(identity)}?withContextValues=true&$take=1000`;
  let result = await get(sender, uri);

  if (!result.ok) {
    result = await get(sender, uri, 'postmaster@builder.msging.net');
  }

  if (!result.ok) {
    return { error: result, items: [] };
  }

  const items = (result.resource?.items ?? []).map((item) => ({
    name: item.name,
    type: item.type,
    value: parseValue(item.value),
  }));
  return { total: result.resource?.total ?? items.length, items };
}

export function locate(threadItems, contextItems, since) {
  const thread = threadItems.filter((message) => !since || message.date >= since);
  const context = Object.fromEntries(contextItems.map((item) => [String(item.name).toLowerCase(), item.value]));
  const flows = {};

  for (const [name, value] of Object.entries(context)) {
    const match = name.match(/^(previous-)?stateid@(.+)$/);

    if (match) {
      flows[match[2]] ??= {};
      flows[match[2]][match[1] ? 'previous' : 'current'] = value;
    }

    const session = name.match(/^currentflowsession@(.+)$/);

    if (session) {
      flows[session[1]] ??= {};
      flows[session[1]].subflowSession = value;
    }
  }

  const sent = thread.filter((message) => message.direction === 'sent' && message.type !== CHATSTATE);
  const received = thread.filter((message) => message.direction === 'received');
  const owners = new Map();

  for (const message of sent) {
    const metadata = message.metadata ?? {};

    for (const id of [metadata['#stateId'], metadata['#previousStateId']]) {
      if (id && !SPECIAL_STATES.has(id)) {
        owners.set(id, serviceOf(message));
      }
    }
  }

  for (const flow of Object.values(flows)) {
    flow.serviceGuess = owners.get(flow.current) ?? owners.get(flow.previous) ?? null;
  }

  const lastSent = sent.at(-1);
  const lastReceived = received.at(-1);
  const summary = (message) => {
    if (!message) {
      return null;
    }

    const metadata = message.metadata ?? {};
    return {
      date: message.date,
      local: local(message.date),
      service: message.direction === 'sent' ? serviceOf(message) : null,
      stateName: metadata['#stateName'] ?? null,
      stateId: metadata['#stateId'] ?? null,
      previousStateName: metadata['#previousStateName'] ?? null,
      status: message.status,
      text: contentText(message.content, message.type).replace(/\s+/g, ' ').slice(0, 200),
    };
  };

  return {
    masterState: context['master-state'] ?? null,
    lastReceived: summary(lastReceived),
    lastSent: summary(lastSent),
    unanswered: Boolean(lastReceived && (!lastSent || lastReceived.date > lastSent.date)),
    failedDeliveries: sent.filter((message) => message.status === 'failed').map((message) => ({
      date: message.date,
      stateName: message.metadata?.['#stateName'] ?? null,
      reason: message.reason ?? null,
    })),
    flows,
  };
}

function printLocate(result) {
  console.log(JSON.stringify(result, null, 2));
}

function short(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text && text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

function loadFlow(file) {
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const flow = parseValue(raw.flow ?? raw);

  if (!flow || typeof flow !== 'object') {
    throw new Error('Arquivo sem mapa de blocos. Use o export {flow, configuration, globalActions}.');
  }

  return flow;
}

function describeAction(item) {
  const settings = item?.settings ?? {};
  const result = { type: item?.type ?? null, title: item?.$title ?? null };
  const fields = [
    'variable', 'value', 'expiration', 'function', 'inputVariables', 'outputVariable',
    'method', 'uri', 'to', 'responseStatusVariable', 'responseBodyVariable',
    'address', 'context', 'category', 'action',
  ];

  for (const field of fields) {
    if (settings[field] !== undefined) {
      result[field] = field === 'inputVariables' ? settings[field] : short(settings[field]);
    }
  }

  if (item?.conditions?.length) {
    result.conditions = item.conditions;
  }

  return result;
}

// Resumo de um bloco do export publicado: conteúdo, input, ações e saídas em ordem. Não mostra código de script.
export function describeBlock(flow, key) {
  const states = Object.values(flow).filter((state) => state && typeof state === 'object' && state.id);
  const needle = String(key).toLowerCase();
  const state = flow[key]
    ?? states.find((item) => item.$title === key)
    ?? states.find((item) => String(item.$title ?? '').toLowerCase().includes(needle));

  if (!state) {
    return null;
  }

  const title = (id) => flow[id]?.$title ?? id;
  const content = (state.$contentActions ?? []).map((entry) => {
    if (entry.input) {
      return {
        input: {
          bypass: entry.input.bypass,
          variable: entry.input.variable ?? null,
          validation: entry.input.validation ?? null,
        },
      };
    }

    const action = entry.action ?? {};
    const settings = action.settings ?? {};

    if (action.type === 'SendMessage') {
      return { message: settings.type, text: short(contentText(settings.content, settings.type)) };
    }

    return describeAction(action);
  });

  return {
    id: state.id,
    title: state.$title ?? null,
    root: Boolean(state.root),
    entering: (state.$enteringCustomActions ?? []).map(describeAction),
    content,
    leaving: (state.$leavingCustomActions ?? []).map(describeAction),
    outputs: (state.$conditionOutputs ?? []).map((output, index) => ({
      order: index + 1,
      to: output.stateId,
      toTitle: output.typeOfStateId === 'variable' ? 'destino dinâmico (variável)' : title(output.stateId),
      conditions: output.conditions ?? [],
    })),
    defaultOutput: state.$defaultOutput?.stateId
      ? { to: state.$defaultOutput.stateId, toTitle: title(state.$defaultOutput.stateId) }
      : null,
  };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);

  if (command === 'localizar-arquivos') {
    const [threadFile, contextFile, since] = args;
    const threadRaw = JSON.parse(readFileSync(threadFile, 'utf8'));
    const contextRaw = JSON.parse(readFileSync(contextFile, 'utf8'));
    const threadItems = threadRaw.items ?? threadRaw.resource?.items ?? threadRaw;
    const contextItems = (contextRaw.items ?? contextRaw.resource?.items ?? contextRaw)
      .map((item) => ({ name: item.name, value: parseValue(item.value) }));
    printLocate(locate([...threadItems].sort((a, b) => a.date.localeCompare(b.date)), contextItems, since));
    return;
  }

  if (command === 'blocos') {
    const flow = loadFlow(args[0]);
    const rows = Object.values(flow)
      .filter((state) => state && typeof state === 'object' && state.id)
      .map((state) => ({
        id: state.id,
        title: state.$title ?? null,
        root: Boolean(state.root),
        waitsInput: (state.$contentActions ?? []).some((entry) => entry.input && entry.input.bypass === false),
      }));
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  if (command === 'bloco') {
    const [file, key] = args;
    const result = describeBlock(loadFlow(file), key);

    if (!result) {
      throw new Error(`Bloco "${key}" não encontrado por ID nem por título.`);
    }

    console.log(JSON.stringify(result, null, 2));
    return;
  }

  installReadOnlyGuard();
  const sdk = await loadSdk();
  const router = await routerTarget(sdk);

  if (command === 'conta') {
    const account = await verifyAccount(router);
    console.log(JSON.stringify({ identity: account.identity, tenant: router.tenantId }, null, 2));
    return;
  }

  await verifyAccount(router);

  if (command === 'topologia') {
    const caller = await get(router.sender, '/configuration/caller');

    if (!caller.ok) {
      throw new Error(`Falha ao ler /configuration/caller: ${caller.code} ${caller.description}`);
    }

    const items = caller.resource?.items ?? [];
    const entry = items.find((item) => item.name === 'Application' && /master\.hosting@msging\.net$/.test(item.owner));
    const application = parseValue(entry?.value) ?? {};
    const whatsapp = Object.fromEntries(items
      .filter((item) => item.owner === 'postmaster@wa.gw.msging.net')
      .filter((item) => ['PhoneNumber', 'CountryCode', 'IsChannelActive'].includes(item.name))
      .map((item) => [item.name, item.value]));
    const resources = await get(router.sender, '/resources');
    const result = {
      host: entry?.owner ?? null,
      whatsapp,
      services: (application.settings?.children ?? []).map((child) => ({
        service: child.service,
        longName: child.longName,
        shortName: child.shortName,
        identity: child.identity,
        isDefault: Boolean(child.isDefault),
        isOnline: child.isOnline,
      })),
      resources: resources.ok ? resources.resource?.items ?? [] : { error: resources.code },
    };
    save('topologia.json', { caller: caller.resource, result });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'identidade') {
    const [raw, marker] = args;
    const found = [];

    for (const identity of identityCandidates(raw)) {
      const thread = await get(router.sender, `/threads/${encodeURIComponent(identity)}?$take=1`);
      const contact = await get(router.sender, `/contacts/${encodeURIComponent(identity)}`);
      found.push({
        identity,
        masked: mask(identity),
        thread: thread.ok ? (thread.resource?.items?.[0]?.date ?? 'vazio') : `erro ${thread.code}`,
        contact: contact.ok ? 'existe' : `erro ${contact.code}`,
      });
    }

    let byMarker = null;

    if (marker) {
      const recent = await get(router.sender, '/threads?$take=30');
      byMarker = (recent.resource?.items ?? [])
        .filter((row) => contentText(row.lastMessage?.content, row.lastMessage?.type).includes(marker))
        .map((row) => ({ identity: row.identity, masked: mask(row.identity), date: row.lastMessage?.date }));
    }

    console.log(JSON.stringify({ candidates: found, byMarker }, null, 2));
    return;
  }

  if (command === 'historico') {
    const [identity, since] = args;
    const thread = await readThread(router.sender, identity, since);
    const rows = timelineRows(thread.items);
    const file = save(`thread-${identity.split('@')[0].slice(-4)}.json`, { identity, since, items: thread.items, error: thread.error });

    if (thread.error) {
      console.error('Falha parcial:', JSON.stringify(thread.error));
    }

    printTimeline(rows);
    console.error(`Bruto salvo em ${file}`);
    return;
  }

  if (command === 'contexto') {
    const [identity, filter] = args;
    const context = await readContext(router.sender, identity);
    const file = save(`context-${identity.split('@')[0].slice(-4)}.json`, { identity, ...context });

    if (context.error) {
      throw new Error(`Falha ao ler contexto: ${context.error.code} ${context.error.description}`);
    }

    const pattern = filter ? new RegExp(filter, 'i') : null;

    for (const item of context.items) {
      if (!pattern || pattern.test(item.name)) {
        const text = typeof item.value === 'string' ? item.value : JSON.stringify(item.value);
        console.log(`${item.name} = ${text.slice(0, 300)}`);
      }
    }

    console.error(`Total ${context.total}. Bruto salvo em ${file}`);
    return;
  }

  if (command === 'localizar') {
    const [identity, since] = args;
    const thread = await readThread(router.sender, identity, null);
    const context = await readContext(router.sender, identity);
    const suffix = identity.split('@')[0].slice(-4);
    save(`thread-${suffix}.json`, { identity, items: thread.items, error: thread.error });
    save(`context-${suffix}.json`, { identity, ...context });
    printLocate(locate(thread.items, context.items, since));
    return;
  }

  if (command === 'publicado') {
    const [botId] = args;
    const child = await childTarget(sdk, botId);
    await verifyAccount(child);
    const prefix = '/buckets/blip_portal:builder_';
    const flow = await get(child.sender, `${prefix}published_flow`);
    const configuration = await get(child.sender, `${prefix}published_configuration`);
    const globalActions = await get(child.sender, `${prefix}published_global_actions`);
    const history = await get(child.sender, `${prefix}latestpublications`);
    const caller = await get(child.sender, '/configuration/caller');
    const hostEntry = (caller.resource?.items ?? [])
      .find((item) => item.name === 'Application' && /builder\.hosting@msging\.net$/.test(item.owner));
    const application = parseValue(hostEntry?.value);
    const exported = {
      flow: parseValue(flow.resource) ?? null,
      configuration: parseValue(configuration.resource) ?? null,
      globalActions: parseValue(globalActions.resource) ?? null,
    };
    const exportFile = save(`published-${botId}.json`, exported);
    save(`runtime-${botId}.json`, { owner: hostEntry?.owner ?? null, application });
    save(`history-${botId}.json`, history.ok ? history.resource : { error: history });
    const publications = history.resource?.publications ?? [];
    const current = publications.find((item) => item.index === history.resource?.lastInsertedIndex);
    const runtimeFlow = application?.settings?.flow;
    console.log(JSON.stringify({
      bot: botId,
      reads: {
        flow: flow.ok || flow.code,
        configuration: configuration.ok || configuration.code,
        globalActions: globalActions.ok || globalActions.code,
        history: history.ok || history.code,
        runtime: Boolean(runtimeFlow) || caller.code,
      },
      blocks: exported.flow ? Object.keys(exported.flow).length : 0,
      publicationIndex: history.resource?.lastInsertedIndex ?? null,
      publishedAt: current?.publishedAt ?? null,
      runtimeHost: hostEntry?.owner ?? null,
      flowIdentifier: runtimeFlow?.id ?? null,
      runtimeStates: runtimeFlow?.states?.length ?? 0,
      useTunnelOwnerContext: runtimeFlow?.configuration?.['builder:useTunnelOwnerContext'] ?? null,
      exportFile,
    }, null, 2));
    return;
  }

  throw new Error('Comando desconhecido. Veja o cabeçalho do script.');
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  try {
    await main();
  } catch (error) {
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
  }
}
