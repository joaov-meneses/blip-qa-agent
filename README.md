# blip-qa

Skill para um agente de IA testar chatbots [Blip](https://www.blip.ai/) pelo WhatsApp e diagnosticar onde e por que o fluxo falhou.

O agente:

1. sobe uma conexão local de WhatsApp e entrega um QR Code para o cliente conectar um número de teste. Sem Docker, usa um modo leve com [Baileys](https://github.com/WhiskeySockets/Baileys) (só Node). Com Docker, pode usar a [Evolution API](https://github.com/EvolutionAPI/evolution-api);
2. conversa com o bot a partir desse número, seguindo casos tirados do Figma ou do fluxo;
3. em cada falha, lê pelo SDK [`@whitewall/blip-sdk`](https://www.npmjs.com/package/@whitewall/blip-sdk) o histórico da conversa e o contexto de variáveis no roteador, e identifica o serviço e o bloco onde o usuário parou;
4. se o cliente fornecer uma credencial de usuário Blip, lê também o JSON publicado do sub-bot para explicar a decisão do bloco;
5. entrega um relatório com evidência para cada conclusão.

Na Blip, o agente só faz leituras (`get`). Os scripts bloqueiam qualquer outra operação antes de ela sair da máquina.

## Como usar com um agente

Mande ao agente:

> Clone https://github.com/joaov-meneses/blip-qa-agent, siga o `AGENTS.md` e me peça o que faltar para testar o bot.

O agente precisa de terminal, Git e Node.js 20+. Docker é opcional. Para agentes sem Git, entregue o arquivo [`dist/blip-qa-autocontido.md`](dist/blip-qa-autocontido.md), que embute os scripts.

## Uso manual

```powershell
git clone https://github.com/joaov-meneses/blip-qa-agent.git blip-qa
cd blip-qa
npm install
npm test
```

Depois siga o [`SKILL.md`](SKILL.md) a partir da seção 1.

## Conteúdo

| Caminho | Conteúdo |
|---|---|
| [`SKILL.md`](SKILL.md) | Procedimento completo do agente |
| [`AGENTS.md`](AGENTS.md) | Ponto de entrada para agentes |
| [`scripts/qa-blip.mjs`](scripts/qa-blip.mjs) | Leituras Blip pelo SDK (somente `get`) |
| [`scripts/qa-wa.mjs`](scripts/qa-wa.mjs) | WhatsApp de teste: QR, envio e leitura |
| [`scripts/wa-lite.mjs`](scripts/wa-lite.mjs) | Modo leve sem Docker (Baileys) |
| [`evolution/`](evolution/) | Docker Compose e modelo de `.env` (modo com Docker) |
| [`tests/`](tests/) | Testes offline com dados sintéticos |
| [`dist/blip-qa-autocontido.md`](dist/blip-qa-autocontido.md) | Skill em arquivo único |

## Avisos

- Os dois modos conectam o número como dispositivo vinculado do WhatsApp, por uma via não oficial. Use um chip dedicado a testes.
- Testes exercitam a versão publicada do bot e podem disparar integrações reais (leads, tickets, planilhas). Combine o ambiente com o responsável pelo bot.
- Nunca faça commit de `evolution/.env`, `sessoes/` ou de qualquer chave.

Este projeto não tem vínculo oficial com a Blip, com a White Wall, com a Evolution Foundation nem com o projeto Baileys.
