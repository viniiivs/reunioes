// Conversa com o host (.NET) pelo WebView2. Fora do app (navegador comum, testes de tela),
// cai num simulador com dados ficticios para as telas poderem ser vistas e verificadas.
const wv = window.chrome && window.chrome.webview;
const pendentes = new Map();
const ouvintes = new Set();
let seq = 0;
let simNiveis = null;   // simulador: níveis falsos do teste de áudio

if (wv) {
  wv.addEventListener("message", (e) => {
    const m = e.data;
    if (m.id && pendentes.has(m.id)) {
      const { ok, falha } = pendentes.get(m.id);
      pendentes.delete(m.id);
      m.ok ? ok(m.dados) : falha(new Error(m.erro));
    } else if (m.evento) {
      ouvintes.forEach((f) => f(m));
    }
  });
}

// Uma tela embutida (Configurações por cima da lista) usa a ponte da janela que a contém:
// assim abrir e fechar não recarrega nada e os avisos do app chegam às duas.
// Atenção: dentro do WebView2 o iframe TAMBÉM tem chrome.webview, mas o host só recebe mensagens
// do documento principal. Embutida, a tela precisa sempre usar a ponte da janela principal.
const pai = window.parent !== window ? window.parent.ponteReunioes || null : null;

// Versão web (build/web.ps1 marca as páginas): os comandos rodam no próprio navegador.
export const naWeb = !!window.REUNIOES_WEB;
const web = naWeb && !pai ? await import("./web/backend.js") : null;
if (web) web.ligar((m) => ouvintes.forEach((f) => f(m)));

export function chamar(cmd, args = {}) {
  if (pai) return pai.chamar(cmd, args);
  if (web) return web.chamar(cmd, args);
  if (!wv) return simular(cmd, args);
  return new Promise((ok, falha) => {
    const id = ++seq;
    pendentes.set(id, { ok, falha });
    wv.postMessage({ id, cmd, args });
  });
}

export function aoMudar(f) { pai ? pai.aoMudar(f) : ouvintes.add(f); }

export const embutida = !!pai || (window.parent !== window);
if (!pai) window.ponteReunioes = { chamar, aoMudar };

export const noApp = !!wv;

// ---------------------------------------------------------------- simulador (dados ficticios)
const hoje = new Date();
const dia = (d, h, m) => { const x = new Date(hoje); x.setDate(x.getDate() - d); x.setHours(h, m, 0, 0); return x.toISOString(); };
const exemplo = [
  { base: "a", inicio: dia(0, 10, 0), duracao: 1712, bytes: 84211000, estado: "transcrevendo", etapa: "2/3 transcrevendo os outros", pct: 42, falantes: null, apps: [{ exe: "zoom.exe", segundos: 1690 }], auto: "Zoom", vozes: false },
  { base: "b", inicio: dia(1, 14, 30), duracao: 2290, bytes: 101300000, estado: "pronta", falantes: ["Ana", "Eu", "Bruno", "Falante 3"], apps: null, vozes: true,
    resumo: { estado: "pronto", veredito: "2 ações: revisar a proposta e marcar a demo com a Ana", precisaAgir: true, acoes: 2, feitas: 1 } },
  { base: "c", inicio: dia(2, 9, 15), duracao: 640, bytes: 27100000, estado: "pronta", falantes: ["Outros", "Eu"], apps: null, vozes: false,
    resumo: { estado: "pronto", veredito: "Nada pra você fazer", precisaAgir: false, acoes: 0 } },
  { base: "d", inicio: dia(3, 16, 5), duracao: 3920, bytes: 190400000, estado: "pronta", falantes: ["Ana", "Eu"], apps: null, vozes: true, resumo: null },
  { base: "g", inicio: dia(3, 9, 0), duracao: 2710, bytes: 120000000, estado: "pausada", etapa: "já tem sua voz", falantes: null, apps: null },
  { base: "h", inicio: dia(3, 8, 0), duracao: 1500, bytes: 70000000, estado: "fila", falantes: null, apps: null },
  { base: "e", inicio: dia(4, 11, 40), duracao: 15, bytes: 52000, estado: "sem", falantes: null, apps: null },
  { base: "f", inicio: dia(6, 15, 0), duracao: null, bytes: 88000000, estado: "incompleta", falantes: null, apps: null },
  { base: "i", inicio: dia(6, 9, 30), duracao: null, bytes: 400, estado: "falhou", falantes: null, apps: null, auto: "Discord",
    erro: "Não consegui abrir o microfone (Microfone (Realtek Audio)): [Errno -9999] Unanticipated host error" },
];
const textoExemplo = `# Reuniao exemplo

**[00:00:00] Ana:** Bom dia. Vamos começar pela proposta do cliente novo.

**[00:00:07] Bruno:** Eu mandei ontem à noite. Falta alguém revisar os valores.

**[00:00:15] Eu:** Eu reviso hoje à tarde e devolvo comentado.

**[00:00:22] Eu:** Obrigado.

**[00:00:26] Ana:** Ótimo. E a demo, consegue marcar comigo para quinta?

**[00:00:31] Eu:** Consigo, te mando o convite.
`;
const resumoExemplo = {
  precisa_agir: true,
  veredito: "2 ações: revisar a proposta e marcar a demo com a Ana",
  acoes: [
    { acao: "Revisar os valores da proposta do cliente novo e devolver comentada", prazo: "hoje à tarde", pedido_por: "Bruno", tempo: "00:00:15", feita: true },
    { acao: "Mandar o convite da demo para a Ana", prazo: "quinta", pedido_por: "Ana", tempo: "00:00:26" },
  ],
  atencao: ["A proposta já foi enviada pelo Bruno; só falta a revisão."],
  resumo: ["Proposta do cliente novo pronta, aguardando revisão de valores.", "Demo com a Ana combinada para quinta."],
  gerado_em: hoje.toISOString(), modelo: "claude-sonnet",
};
// addons fictícios: "ata" já tem resultado (?addons), "riscos" nunca rodou; ?muitosaddons soma mais 4 abas
const ataExemplo = `## Ata da reunião

**Participantes:** Ana, Bruno e Eu

### Decisões
1. A proposta do cliente novo vai com os valores revisados [00:00:15].
2. Demo com a Ana na **quinta** [00:00:26].

### Pendências
- [x] Revisar os valores da proposta (Eu)
- [ ] Mandar o convite da demo (Eu)

| Assunto | Responsável | Prazo |
|---|---|---|
| Proposta | Eu | hoje à tarde |
| Demo | Ana | quinta |

> Próxima reunião: segunda, mesmo horário.

Modelo de ata: https://www.gov.br/pt-br`;
const riscoTrecho = (t) => `[[alerta: Risco]] **${t.slice(0, 80)}**\nDepende de outra pessoa para andar.`;
const riscosExemplo = `## 2 riscos

[[erro: Alto]] **Prazo apertado da proposta**
A revisão só acontece hoje à tarde [00:00:15].

[[alerta: Médio]] **Demo depende da agenda da Ana**
Ainda sem convite enviado [00:00:26].`;
const addonsSim = [
  { id: "ata", nome: "Ata formal", icone: "file-text", descricao: "Ata com participantes, decisões e pendências.", botao: "Gerar ata", versao: "1.0", tipo: "claude", ligado: true },
  { id: "riscos", nome: "Riscos", icone: "warning-diamond", descricao: "Aponta riscos e dependências citados na conversa.", botao: "Procurar riscos", botaoTrecho: "Ver risco", versao: "0.2", tipo: "comando", ligado: true },
  { id: "quebrado", nome: "quebrado", icone: "puzzle-piece", descricao: null, botao: "Rodar", tipo: "claude", ligado: true, erro: "Falta o arquivo do prompt (prompt.md)." },
];
const extrasSim = ["Tradução", "Perguntas", "E-mail de follow-up", "Pontos de atrito"].map((nome, i) => ({ id: `extra${i}`, nome, icone: "puzzle-piece", descricao: null, botao: "Rodar", tipo: "claude", ligado: true }));
const resultadosSim = {};
const configExemplo = {
  pastaGravacoes: "C:\\Users\\voce\\Documents\\Reuniões", pastaMotor: "C:\\Users\\voce\\AppData\\Local\\Reunioes-motor",
  idioma: "pt", modelo: "large-v3", usarGpu: true, separarVozes: false, mic: null, saida: null,
  gravarSozinho: true, atalho: "ctrl+alt+g", iniciarComWindows: true, atualizarSozinho: true,
  resumo: { ativo: false, nome: "", apelidos: "", contexto: "" }, temToken: false, configuracaoConcluida: false,
};
const etapasExemplo = [
  { id: "python", titulo: "Baixando o Python" }, { id: "venv", titulo: "Criando o ambiente" },
  { id: "libs", titulo: "Instalando as bibliotecas de IA (cerca de 3 GB, com suporte à placa de vídeo)" },
  { id: "modelos", titulo: "Baixando os modelos" }, { id: "limpar", titulo: "Limpando arquivos temporários" },
];

function simularInstalacao() {
  const q = new URLSearchParams(location.search);
  const off = q.has("pend") ? 3 : 0;   // ?pend: só as 2 últimas etapas faltam
  let i = 1 + off, pct = 0;
  const t = setInterval(() => {
    pct += 20;
    ouvintes.forEach((f) => f({ evento: "instalacao", etapa: i - off, total: 5 - off, titulo: etapasExemplo[i - 1].titulo, detalhe: i === 4 ? `${(pct * 0.031).toFixed(2)} de 3,10 GB` : "Downloading torch", pct: i === 4 ? pct : null, estado: "rodando" }));
    if (pct >= 100) { pct = 0; i++; }
    if (q.has("insterro") && i === 4 && pct === 40) {
      clearInterval(t);
      ouvintes.forEach((f) => f({ evento: "instalacao", etapa: 1, total: 2, estado: "erro", erro: "OSError: [WinError 1314] O cliente não tem o privilégio necessário" }));
      return;
    }
    if (i > 5) { clearInterval(t); ouvintes.forEach((f) => f({ evento: "instalacao", etapa: 5, total: 5, estado: "fim" })); }
  }, 300);
}

async function simular(cmd, args) {
  await new Promise((r) => setTimeout(r, 150));
  const q = new URLSearchParams(location.search);
  if (q.has("vazio") && cmd === "listar") return [];
  if (q.has("erro")) throw new Error("Falha simulada ao falar com o app.");
  switch (cmd) {
    case "listar":
      // fila pausada: a que transcrevia e a da fila ficam pausadas juntas
      if (q.has("filapausada")) return exemplo.map((g) => g.estado === "transcrevendo" || g.estado === "fila"
        ? { ...g, estado: "pausada", etapa: g.estado === "transcrevendo" ? "já tem sua voz" : null, pct: null, naFila: true } : g);
      if (!q.has("muitas")) return exemplo;
      // lista longa para testes de tela (rolagem, material translucido)
      return Array.from({ length: 4 }, (_, k) => exemplo.map((g) => ({
        ...g, base: g.base + k, inicio: new Date(new Date(g.inicio).getTime() - k * 7 * 86400000).toISOString(),
        estado: k > 0 && g.estado === "transcrevendo" ? "pronta" : g.estado,
        falantes: k > 0 && g.estado === "transcrevendo" ? ["Ana", "Eu"] : g.falantes,
      }))).flat();
    case "ler":
      return { texto: textoExemplo, gravacao: exemplo.find((g) => g.base === args.base) || exemplo[1], resumo: q.has("semresumo") ? null : resumoExemplo, resumoAtivo: true,
        addons: !q.has("addons") && !q.has("muitosaddons") ? [] : [...addonsSim, ...(q.has("muitosaddons") ? extrasSim : [])].filter((a) => !a.erro).map((a) => {
          if (!(a.id in resultadosSim)) resultadosSim[a.id] = { rodando: false, resultado: a.id === "ata" ? { markdown: ataExemplo, gerado_em: hoje.toISOString(), modelo: "claude-sonnet", versao: a.versao }
            : a.id === "riscos" && q.has("trechos") ? { markdown: riscosExemplo, gerado_em: hoje.toISOString(), versao: a.versao, trechos: [{ texto: "consegue marcar comigo para quinta", quem: "Ana", tempo: "00:00:26", markdown: riscoTrecho("Demo marcada para quinta"), gerado_em: hoje.toISOString() }] } : null };
          return { ...a, pode: a.tipo !== "claude" || !q.has("semclaude"), ...resultadosSim[a.id], erro: q.has("addonerro") && a.id === "riscos" ? "O addon não terminou em 10 minutos." : null };
        }) };
    case "rodarAddon":
      resultadosSim[args.id] = { ...resultadosSim[args.id], rodando: true };
      setTimeout(() => {
        const antes = resultadosSim[args.id].resultado || {};
        const agora = new Date().toISOString();
        const md = args.id === "ata" ? ataExemplo : riscosExemplo;
        resultadosSim[args.id] = { rodando: false, resultado: args.trecho
          ? { ...antes, trechos: [{ texto: args.trecho, quem: args.quem, tempo: args.tempo, markdown: riscoTrecho(args.trecho), gerado_em: agora }, ...(antes.trechos || [])] }
          : { markdown: md, gerado_em: agora, modelo: args.id === "ata" ? "claude-sonnet" : null, trechos: antes.trechos || [] } };
        ouvintes.forEach((f) => f({ evento: "mudou" }));
      }, 1200);
      return null;
    case "addons": return q.has("semaddons") ? [] : addonsSim;
    case "instalarAddon": return null;
    case "estado": return { gravando: q.has("gravando"), servico: { rodando: true, app: q.has("nomic") ? "Zoom" : null, atalhoOk: true }, gravarSozinho: !q.has("auto0"), atalho: "ctrl+alt+g", motorPronto: true, atualizacao: { estado: q.has("upd") ? "pronta" : "atual", nova: "1.1.0", versao: "1.0.0" } };
    case "config": return { ...configExemplo };
    case "sistema": return { versao: "1.0.0", gpus: q.has("semgpu") ? ["Intel UHD Graphics"] : ["NVIDIA GeForce RTX 4060"], nvidia: !q.has("semgpu"), memoriaGB: 16, livreGB: 120.4, livreGravacoesGB: 120.4, claude: !q.has("semclaude") && !q.has("socodex"), claudeDesktop: q.has("sodesktop"), codex: q.has("comcodex") || q.has("socodex") };
    case "dispositivos": return { mics: [{ nome: "Microfone (USB Audio)", padrao: true }, { nome: "Microfone (Webcam)", padrao: false }], saidas: [{ nome: "Fones de ouvido (USB Audio)", padrao: true }, { nome: "Alto-falantes (Realtek)", padrao: false }] };
    case "medirAudio":
      if (!simNiveis) simNiveis = setInterval(() => ouvintes.forEach((f) => f({ evento: "niveis", mic: q.has("semnivel") ? 0 : 0.05 + Math.random() * 0.4, saida: q.has("semnivel") ? 0 : Math.random() * 0.3 })), 50);
      return { mic: !q.has("semmic"), saida: true };
    case "testarMicrofone":
      for (let resta = 5; resta > 0; resta--) { ouvintes.forEach((f) => f({ evento: "testeAudio", etapa: "gravando", resta })); await new Promise((r) => setTimeout(r, q.has("testelento") ? 4000 : 1000)); }
      ouvintes.forEach((f) => f({ evento: "testeAudio", etapa: "tocando" })); await new Promise((r) => setTimeout(r, 1500));
      ouvintes.forEach((f) => f({ evento: "testeAudio", etapa: "fim" })); return null;
    case "somDeTeste": await new Promise((r) => setTimeout(r, 1600)); return null;
    case "livre": return 120.4;
    case "pendentes": return q.has("pend") ? etapasExemplo.slice(3) : [];
    case "salvarConfig": return etapasExemplo;
    case "instalar": simularInstalacao(); return null;
    case "atualizacao": return { versao: "1.0.0", estado: "atual", instalado: true };
    case "procurarAtualizacao":
      if (!q.has("updsetup")) return { versao: "1.0.0", estado: "atual", instalado: true };
      [10, 55, 100].forEach((pct, k) => setTimeout(() => ouvintes.forEach((f) => f({ evento: "atualizacao",
        status: { versao: "1.0.22", nova: "1.0.23", pct, estado: pct < 100 ? "baixando" : "pronta", instalado: true } })), 600 * (k + 1)));
      return { versao: "1.0.22", nova: "1.0.23", pct: 0, estado: "baixando", instalado: true };
    case "testarToken": return { ok: false, msg: "O token funciona, mas falta aceitar os termos do modelo (link acima)." };
    default: console.log("[simulado]", cmd, args); return null;
  }
}
