import { chamar, aoMudar, naWeb } from "./ponte.js";
import * as f from "./fmt.js";
import { animaSw } from "./controles.js";

const $ = (s) => document.querySelector(s);
const linhas = $("#linhas");
const filtro = $("#filtro");
let dados = [];
let carregou = false;

// ---------------------------------------------------------------- carregar

let emVoo = null;
async function carregar() {
  if (emVoo) return emVoo;
  emVoo = (async () => {
    try {
      dados = await chamar("listar");
      carregou = true;
      desenhar();
    } catch (e) {
      if (!carregou) erroGeral(e);
      else avisar("Não consegui atualizar a lista: " + e.message);
    } finally {
      $("#lista").setAttribute("aria-busy", "false");
      emVoo = null;
    }
  })();
  return emVoo;
}

function esqueleto() {
  linhas.innerHTML = `<div class="esqueleto" aria-hidden="true">${"<div></div>".repeat(6)}</div>`;
}

function erroGeral(e) {
  linhas.innerHTML = `
    <div class="vazio">
      <h2>Não consegui ler as gravações</h2>
      <p>${f.esc(e.message)}</p>
      <button class="btn" data-acao="recarregar"><i class="ph ph-arrows-clockwise" aria-hidden="true"></i> Tentar de novo</button>
    </div>`;
}

// ---------------------------------------------------------------- desenhar

function bate(g, termo) {
  if (!termo) return true;
  const d = new Date(g.inicio);
  const alvo = [
    f.dia(d), f.diaCurto(d), f.hora(d), g.base, g.rotulo || "",
    ...(g.apps || []).map((a) => f.nomeApp(a.exe)),
    ...(g.falantes || []),
  ].join(" ").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  return termo.split(/\s+/).every((t) => alvo.includes(t));
}

function desenhar() {
  const termo = filtro.value.trim().toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  const total = dados.reduce((s, g) => s + g.bytes, 0);
  $("#resumo").textContent = dados.length
    ? `${f.plural(dados.length, "gravação", "gravações")}, ${f.tamanho(total)}`
    : "";

  if (!dados.length) {
    linhas.innerHTML = `
      <div class="vazio">
        <h2>Nenhuma gravação ainda</h2>
        <p>${naWeb ? "Clique em Gravar e escolha a aba ou a tela da reunião, marcando “Compartilhar áudio”. Ou arraste para cá um arquivo de áudio que já tenha." : `Clique em Gravar no topo${est?.atalho ? `, use ${est.atalho.split("+").map((k) => `<kbd>${f.esc(k.length === 1 ? k.toUpperCase() : k[0].toUpperCase() + k.slice(1))}</kbd>`).join(" ")}` : ""} ou entre numa chamada com “Gravar automaticamente” ligado. As gravações aparecem aqui automaticamente.`}</p>
      </div>`;
    return;
  }

  const visiveis = dados.filter((g) => bate(g, termo));
  if (!visiveis.length) {
    linhas.innerHTML = `
      <div class="vazio">
        <h2>Nada encontrado</h2>
        <p>Nenhuma gravação bate com “${f.esc(filtro.value.trim())}”.</p>
        <button class="btn" data-acao="limpar">Limpar filtro</button>
      </div>`;
    return;
  }

  linhas.innerHTML = visiveis.map((g) => linha(g, new Date(g.inicio))).join("");
}

function linha(g, d) {
  const curta = g.duracao != null && g.duracao < 60;
  const fim = g.duracao != null ? new Date(d.getTime() + g.duracao * 1000) : null;
  const b = f.esc(g.base);

  const apps = g.apps == null
    ? `<span class="apagado" title="Gravada antes de o gravador registrar os apps">não registrado</span>`
    : g.apps.length === 0
      ? `<span class="apagado">nenhum app tocou som</span>`
      : `<span class="apps" title="${f.esc(g.apps.map((a) => `${f.nomeApp(a.exe)}: ${f.duracao(a.segundos)}`).join("\n"))}">${
          g.apps.slice(0, 3).map((a) => `<span class="app">${f.esc(f.nomeApp(a.exe))}</span>`).join("")}</span>`;

  // sem separar vozes os outros viram um bloco so ("Outros"): contar nao diz nada
  const falantes = g.falantes && g.vozes
    ? `<span class="falantes" title="${f.esc(g.falantes.join(", "))}"><i class="ph ph-users" aria-hidden="true"></i>${g.falantes.length}</span>`
    : `<span class="apagado sr">sem transcrição</span>`;

  return `
    <div class="linha${curta ? " curta" : ""}" data-base="${b}" role="row">
      <span class="cel data" title="${f.esc(f.dia(d))}">${f.esc(f.diaTabela(d))}</span>
      <div class="quando" title="${f.esc(g.base)}${g.auto ? `\nGravada automaticamente: ${f.esc(g.auto)} pegou o microfone` : ""}">
        <span class="hora">${f.hora(d)}</span>
        ${fim ? `<span class="ate">até ${f.hora(fim)}</span>` : ""}
        ${g.auto ? `<i class="ph ph-lightning raio" aria-label="gravada automaticamente"></i>` : ""}
      </div>
      <span class="num cel">${g.duracao != null ? f.duracao(g.duracao) : `<span class="apagado">?</span>`}</span>
      <span class="num cel col-tam">${f.tamanho(g.bytes)}</span>
      <span class="cel col-apps">${apps}</span>
      <span class="num">${falantes}</span>
      <span class="cel">${estado(g)}</span>
      <span class="cel cel-botao">${paraVoce(g)}</span>
      <div class="acoes">${acoes(g)}</div>
    </div>`;
}

function estado(g) {
  switch (g.estado) {
    case "pronta": return `<span class="estado pronta"><i class="ph ph-check" aria-hidden="true"></i>Transcrita</span>`;
    case "transcrevendo": {
      const p = progresso(g);
      return `<span class="estado transcrevendo" title="${f.esc(p.detalhe)}"><i class="ph ph-circle-notch girando" aria-hidden="true"></i>
        <span class="progresso"><span class="etapa">${f.esc(p.txt)}</span>
        <span class="barra${p.pct == null ? " indeterminada" : ""}" role="progressbar" aria-label="Transcrição" aria-valuemin="0" aria-valuemax="100"${p.pct != null ? ` aria-valuenow="${p.pct}"` : ""}><i${p.pct != null ? ` style="transform:scaleX(${p.pct / 100})"` : ""}></i></span></span></span>`;
    }
    case "fila": return `<span class="estado fila"><i class="ph ph-hourglass" aria-hidden="true"></i>Na fila</span>`;
    case "pausada": return `<span class="estado pausada" title="Continua de onde parou${g.etapa ? ` (${f.esc(g.etapa)})` : ""}"><i class="ph ph-pause-circle" aria-hidden="true"></i>Pausada</span>`;
    case "gravando": return `<span class="estado gravando"><i class="ph ph-record" aria-hidden="true"></i>Gravando agora</span>`;
    case "falhou": return `<span class="estado falhou" title="${f.esc(g.erro)}"><i class="ph ph-warning" aria-hidden="true"></i>Não gravou</span>`;
    case "incompleta": return `<span class="estado incompleta" title="O gravador foi interrompido e o arquivo FLAC ficou sem o fim. Precisa ser reparado antes de transcrever."><i class="ph ph-warning" aria-hidden="true"></i>Áudio incompleto</span>`;
    default: return `<span class="estado sem">Não transcrita</span>`;
  }
}

// Coluna "Para você": o veredito do resumo da IA.
function paraVoce(g) {
  if (g.estado !== "pronta") return "";
  const r = g.resumo;
  if (!r && est && !est.resumoAtivo) return "";
  if (!r) return `<button class="link" data-acao="resumir" title="Resumo com IA"><i class="ph ph-sparkle" aria-hidden="true"></i>Resumir</button>`;
  switch (r.estado) {
    case "gerando": return `<span class="veredito espera"><i class="ph ph-circle-notch girando" aria-hidden="true"></i>Resumindo…</span>`;
    case "fila": return `<span class="veredito espera"><i class="ph ph-hourglass" aria-hidden="true"></i>Na fila do resumo</span>`;
    case "erro": return `<button class="link erro" data-acao="resumir" title="${f.esc(r.erro || "")}"><i class="ph ph-warning" aria-hidden="true"></i>Resumo falhou, tentar de novo</button>`;
    default: {
      // ações marcadas como feitas no leitor: tudo feito vira verde; parte feita mostra a conta
      const feitas = r.feitas || 0, total = r.acoes || 0;
      if (r.precisaAgir && total && feitas >= total)
        return `<button class="veredito nada" data-acao="resumo" title="${f.esc(r.veredito)}"><i class="ph ph-check-circle" aria-hidden="true"></i><span>Tudo feito · ${f.esc(r.veredito)}</span></button>`;
      if (r.precisaAgir && feitas)
        return `<button class="veredito agir" data-acao="resumo" title="${f.esc(r.veredito)}\n${feitas} de ${total} feitas"><i class="ph ph-flag" aria-hidden="true"></i><span>${f.esc(r.veredito)}</span><small class="feitas">${feitas}/${total}</small></button>`;
      return r.precisaAgir
        ? `<button class="veredito agir" data-acao="resumo" title="${f.esc(r.veredito)}"><i class="ph ph-flag" aria-hidden="true"></i><span>${f.esc(r.veredito)}</span></button>`
        : `<button class="veredito nada" data-acao="resumo" title="${f.esc(r.veredito)}"><i class="ph ph-check-circle" aria-hidden="true"></i><span>${f.esc(r.veredito)}</span></button>`;
    }
  }
}

// "Transcrevendo 42%" da transcrição inteira (o motor soma as etapas); a etapa vai para o title.
function progresso(g) {
  const e = g.etapa || "";
  const baixando = e.match(/^baixando o modelo (\d+)%/);
  if (baixando) return { txt: `Baixando o modelo ${baixando[1]}%`, pct: +baixando[1], detalhe: "Baixando o modelo de transcrição (só na primeira vez)" };
  const m = e.match(/^(\d)\/(\d) (.*)$/);
  const detalhe = m ? `Etapa ${m[1]} de ${m[2]}: ${m[3]}` : "Carregando os modelos de transcrição";
  if (g.pct != null) return { txt: `Transcrevendo ${g.pct}%`, pct: g.pct, detalhe };
  return { txt: m ? "Transcrevendo" : "Preparando", pct: null, detalhe };
}

function acoes(g) {
  let principal;
  if (g.estado === "pronta") principal = `<button class="btn" data-acao="ler"><i class="ph ph-file-text acento" aria-hidden="true"></i> Ler</button>`;
  else if (g.estado === "transcrevendo") principal = `<button class="btn" data-acao="cancelar" title="Pausa e guarda o que já ficou pronto"><i class="ph ph-pause" aria-hidden="true"></i> Pausar</button>`;
  else if (g.estado === "fila") principal = `<button class="btn" data-acao="priorizar" title="Transcrever esta agora: pausa a que está rodando e retoma depois"><i class="ph ph-arrow-line-up" aria-hidden="true"></i> Primeiro</button>`;
  else if (g.estado === "pausada") principal = `<button class="btn" data-acao="transcrever" title="Continua de onde parou${g.etapa ? ` (${f.esc(g.etapa)})` : ""}"><i class="ph ph-play" aria-hidden="true"></i> Continuar</button>`;
  else if (g.estado === "sem") principal = `<button class="btn" data-acao="transcrever"><i class="ph ph-waveform" aria-hidden="true"></i> Transcrever</button>`;
  else principal = `<button class="btn" disabled><i class="ph ph-waveform" aria-hidden="true"></i> Transcrever</button>`;
  const ocupada = g.estado === "gravando" || g.estado === "transcrevendo" || g.estado === "fila";
  if (naWeb && g.estado === "gravando") return "";
  return `${principal}
    ${naWeb
      ? `<button class="btn icone" data-acao="baixar" title="Baixar o áudio e a transcrição" aria-label="Baixar o áudio e a transcrição"><i class="ph ph-download-simple" aria-hidden="true"></i></button>`
      : `<button class="btn icone" data-acao="pasta" title="Mostrar os arquivos na pasta" aria-label="Mostrar os arquivos na pasta"><i class="ph ph-folder-open" aria-hidden="true"></i></button>`}
    ${g.estado === "fila" || g.naFila
      ? `<button class="btn icone" data-acao="cancelar" title="Tirar da fila" aria-label="Tirar da fila"><i class="ph ph-x" aria-hidden="true"></i></button>`
      : `<button class="btn icone perigo-hover" data-acao="excluir" ${ocupada ? "disabled" : ""} title="${ocupada ? "Não dá para excluir agora" : naWeb ? "Excluir" : "Excluir (vai para a Lixeira)"}" aria-label="Excluir gravação"><i class="ph ph-trash" aria-hidden="true"></i></button>`}`;
}

// ---------------------------------------------------------------- acoes

function titulo(g) {
  const d = new Date(g.inicio);
  return `${f.diaCurto(d)} às ${f.hora(d)}`;
}

async function agir(acao, g, botao) {
  try {
    switch (acao) {
      case "ler":
      case "resumo":
        return abrirLeitor(g.base, acao === "ler" ? "texto" : "resumo");
      case "resumir":
        botao.disabled = true;
        await chamar("resumir", { base: g.base });
        return carregar();
      case "transcrever":
        botao.disabled = true;
        await chamar("transcrever", { base: g.base });
        const retoma = dados.filter((x) => x.naFila && x.base !== g.base).length;
        avisar(retoma ? `Continuando as transcrições, começando por ${titulo(g)}.`
          : dados.some((x) => x.estado === "transcrevendo" && x.base !== g.base)
          ? `${titulo(g)} entrou na fila. Para passar na frente, clique em Primeiro.`
          : g.estado === "pausada" ? `Continuando a transcrição de ${titulo(g)} de onde parou.` : `Transcrição de ${titulo(g)} começou. Leva mais ou menos o tempo do áudio.`);
        return carregar();
      case "cancelar":
        botao.disabled = true;
        await chamar("cancelar", { base: g.base });
        if (g.estado === "transcrevendo") {
          const naFila = dados.filter((x) => x.estado === "fila").length;
          avisar(naFila
            ? `Transcrições pausadas: ${titulo(g)} e ${naFila === 1 ? "mais 1 na fila" : `mais ${naFila} na fila`}. Continuar retoma de onde parou.`
            : `Transcrição de ${titulo(g)} pausada. O que já ficou pronto está guardado: Continuar retoma dali.`);
        }
        return carregar();
      case "priorizar": {
        botao.disabled = true;
        const rodando = dados.find((x) => x.estado === "transcrevendo" && x.base !== g.base);
        await chamar("priorizar", { base: g.base });
        avisar(rodando ? `Transcrevendo ${titulo(g)} agora. A de ${titulo(rodando)} foi pausada e continua logo depois.` : `Transcrevendo ${titulo(g)} agora.`);
        return carregar();
      }
      case "pasta":
        return await chamar("pasta", { base: g.base });
      case "baixar":
        return await chamar("baixar", { base: g.base });
      case "excluir": {
        const tem = g.estado === "pronta" ? "o áudio e a transcrição" : "o áudio";
        $("#conf-titulo").textContent = `Excluir a gravação de ${titulo(g)}?`;
        $("#conf-texto").textContent = naWeb
          ? `Apaga ${tem} (${f.tamanho(g.bytes)}) deste navegador. Não dá para desfazer: baixe antes se quiser guardar.`
          : `Os arquivos (${tem}, ${f.tamanho(g.bytes)}) vão para a Lixeira do Windows.`;
        const dlg = $("#confirmar");
        dlg.returnValue = "";
        dlg.showModal();
        const r = await new Promise((ok) => dlg.addEventListener("close", () => ok(dlg.returnValue), { once: true }));
        if (r !== "sim") return;
        await chamar("excluir", { base: g.base });
        avisar(naWeb ? `Gravação de ${titulo(g)} excluída.` : `Gravação de ${titulo(g)} enviada para a Lixeira.`);
        return carregar();
      }
    }
  } catch (e) {
    if (botao) botao.disabled = false;
    avisar(e.message);
  }
}

linhas.addEventListener("click", (e) => {
  const botao = e.target.closest("[data-acao]");
  if (!botao) return;
  const acao = botao.dataset.acao;
  if (acao === "recarregar") { esqueleto(); return carregar(); }
  if (acao === "limpar") { filtro.value = ""; desenhar(); return filtro.focus(); }
  const base = botao.closest(".linha")?.dataset.base;
  const g = dados.find((x) => x.base === base);
  if (g) agir(acao, g, botao);
});

linhas.addEventListener("dblclick", (e) => {
  if (e.target.closest("button")) return;
  const base = e.target.closest(".linha")?.dataset.base;
  const g = dados.find((x) => x.base === base);
  if (g?.estado === "pronta") agir("ler", g);
});

$("#pasta").addEventListener("click", () => chamar("pasta").catch((e) => avisar(e.message)));
$("#atualizar").addEventListener("click", () => carregar());
filtro.addEventListener("input", desenhar);

document.addEventListener("keydown", (e) => {
  if (e.key === "F5") { e.preventDefault(); carregar(); }
  else if ((e.ctrlKey && e.key.toLowerCase() === "f") || (e.key === "/" && document.activeElement !== filtro)) {
    e.preventDefault(); filtro.focus(); filtro.select();
  } else if (e.key === "Escape" && document.activeElement === filtro && filtro.value) {
    filtro.value = ""; desenhar();
  }
});

let tempoAviso;
function avisar(msg) {
  const a = $("#aviso");
  a.textContent = msg;
  a.classList.add("visivel");
  clearTimeout(tempoAviso);
  tempoAviso = setTimeout(() => a.classList.remove("visivel"), 4200);
}


// ---------------------------------------------------------------- estado geral: gravar, servico, avisos

const botaoAuto = $("#auto");
const botaoGravar = $("#gravar");
let est = null;
const ATALHO_NOME = (a) => (a || "").split("+").map((p) => p.length === 1 ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1)).join(" + ");

async function lerEstado() {
  const resumoAntes = est?.resumoAtivo;
  try { est = await chamar("estado"); } catch { return; }
  if (!est) return;
  if (carregou && resumoAntes !== est.resumoAtivo) desenhar();   // a coluna "Para você" depende disso

  botaoGravar.classList.toggle("ativo", est.gravando);
  botaoGravar.querySelector("i").className = `ph ${est.gravando ? "ph-stop" : "ph-record"}`;
  botaoGravar.querySelector("span").textContent = est.gravando ? "Parar" : "Gravar";
  botaoGravar.title = est.gravando ? "Para a gravação" : `Começa a gravar agora${est.atalho ? ` (${ATALHO_NOME(est.atalho)})` : ""}`;

    if (!naWeb) {   // a versão web não tem gravação automática
    const on = est.gravarSozinho && est.servico.rodando;
    const mudou = botaoAuto.getAttribute("aria-checked") !== String(est.gravarSozinho);
    botaoAuto.setAttribute("aria-checked", String(est.gravarSozinho));
    if (mudou) animaSw(botaoAuto.querySelector(".sw i"), est.gravarSozinho, false);
    botaoAuto.classList.toggle("alerta", est.gravarSozinho && !est.servico.rodando);
    botaoAuto.classList.toggle("no-mic", on && !!est.servico.app);
    $("#auto-status").textContent = est.gravarSozinho && !est.servico.rodando ? "serviço parado"
      : on && est.servico.app && est.servico.parandoEm != null ? `${est.servico.app} saiu da chamada, paro em ${est.servico.parandoEm} s`
      : on && est.servico.app && est.gravando ? `gravando ${est.servico.app}`
      : on && est.servico.app ? `${est.servico.app} no microfone`
    : on ? "ao entrar numa chamada" : "desligado";
  }

  // faixa de aviso: motor pendente tem prioridade sobre atualizacao pronta
  const faixa = $("#faixa");
  if (!est.motorPronto) {
    faixa.innerHTML = `<i class="ph ph-warning" aria-hidden="true"></i><span>${naWeb ? "O modelo de transcrição ainda não foi baixado neste navegador." : "O motor de transcrição precisa ser instalado ou atualizado."}</span><button class="btn" data-config="motor">Abrir Configurações</button>`;
    faixa.hidden = false;
  } else if (est.atualizacao?.estado === "pronta") {
    faixa.innerHTML = `<i class="ph ph-arrow-circle-up" aria-hidden="true"></i><span>A versão ${f.esc(est.atualizacao.nova)} está pronta.</span><button class="btn primario" data-acao="atualizar">Reiniciar e atualizar</button>`;
    faixa.hidden = false;
  } else if (est.atalho && est.servico.rodando && est.servico.atalhoOk === false) {
    faixa.innerHTML = `<i class="ph ph-keyboard" aria-hidden="true"></i><span>O atalho ${f.esc(ATALHO_NOME(est.atalho))} já é usado por outro programa. Escolha outro.</span><button class="btn" data-config="extras">Trocar atalho</button>`;
    faixa.hidden = false;
  } else faixa.hidden = true;
  if (carregou && !dados.length && !filtro.value) desenhar();   // o vazio mostra o atalho
}

botaoAuto.addEventListener("click", async () => {
  const ligar = botaoAuto.getAttribute("aria-checked") !== "true";
  botaoAuto.setAttribute("aria-checked", String(ligar));
  animaSw(botaoAuto.querySelector(".sw i"), ligar, true);
  try {
    await chamar("gravarSozinho", { ligado: ligar });
    avisar(ligar ? "Gravação automática ligada." : `Gravação automática desligada.${est?.atalho ? ` Use ${ATALHO_NOME(est.atalho)} para gravar na mão.` : ""}`);
  } catch (e) { avisar(e.message); }
  setTimeout(lerEstado, 1500);
});

botaoGravar.addEventListener("click", async () => {
  botaoGravar.disabled = true;
  const estava = est?.gravando;   // antes do clique: a espera do gravador abrir atualiza "est" no meio
  try {
    await chamar("gravar");
    avisar(estava ?(naWeb ? "Gravação parada. A transcrição já começou." : "Gravação parada.") : naWeb ? "Gravando. Deixe esta aba aberta e clique em Parar quando a reunião acabar." : "Gravando. Clique em Parar quando a reunião acabar.");
  } catch (e) { avisar(e.message); }
  setTimeout(() => { botaoGravar.disabled = false; lerEstado(); carregar(); }, 1500);
});

$("#faixa").addEventListener("click", async (e) => {
  const cfgBtn = e.target.closest("[data-config]");
  if (cfgBtn) return abrirConfiguracoes(cfgBtn.dataset.config);
  if (!e.target.closest("[data-acao=atualizar]")) return;
  try { await chamar("aplicarAtualizacao"); } catch (er) { avisar(er.message); }
});

// ---------------------------------------------------------------- Configurações por cima da lista

const camada = $("#configuracoes");
let quadro = null;
function prepararConfiguracoes() {
  if (quadro) return quadro;
  quadro = document.createElement("iframe");
  quadro.title = "Configurações";
  quadro.src = "config.html";
  camada.append(quadro);
  return quadro;
}
async function abrirConfiguracoes(secao) {
  const q = prepararConfiguracoes();
  camada.hidden = false;
  requestAnimationFrame(() => camada.classList.add("aberta"));
  // na primeira vez espera a tela carregar; nas outras, só relê os dados e troca de seção
  const pronta = () => q.contentWindow?.abrirSecao;
  if (!pronta()) await new Promise((ok) => { const t = setInterval(() => { if (pronta()) { clearInterval(t); ok(); } }, 30); });
  q.contentWindow.abrirSecao(secao);
  q.contentWindow.focus();
}
window.fecharConfiguracoes = () => {
  camada.classList.remove("aberta");
  setTimeout(() => { camada.hidden = true; }, 160);
  lerEstado();
  $("#filtro").focus();
};
$("#engrenagem").addEventListener("click", () => abrirConfiguracoes());
addEventListener("keydown", (e) => { if (e.key === "," && e.ctrlKey) { e.preventDefault(); abrirConfiguracoes(); } });

// ---------------------------------------------------------------- resumo e transcrição por cima da lista
// Cada reunião abre num quadro novo na mesma janela. Entra no histórico: o voltar do mouse, Alt+←
// e o voltar do navegador/celular (versão web) fecham o leitor em vez de sair do app.

const camadaLeitor = $("#leitor");
let leitorDe = null;   // base aberta, para devolver o foco à linha ao voltar
function abrirLeitor(base, aba) {
  leitorDe = base;
  camadaLeitor.replaceChildren(Object.assign(document.createElement("iframe"), {
    title: "Reunião", src: `leitor.html?b=${encodeURIComponent(base)}&aba=${aba}`,
  }));
  camadaLeitor.hidden = false;
  requestAnimationFrame(() => camadaLeitor.classList.add("aberta"));
  camadaLeitor.firstChild.addEventListener("load", () => camadaLeitor.firstChild?.contentWindow.focus(), { once: true });
  if (history.state?.leitor) history.replaceState({ leitor: base }, "");
  else history.pushState({ leitor: base }, "");
}
function esconderLeitor() {
  if (camadaLeitor.hidden) return;
  camadaLeitor.classList.remove("aberta");
  setTimeout(() => { camadaLeitor.hidden = true; camadaLeitor.replaceChildren(); }, 160);
  const linha = [...linhas.querySelectorAll(".linha")].find((l) => l.dataset.base === leitorDe);
  (linha?.querySelector("[data-acao=ler]") || filtro).focus();
}
window.fecharLeitor = () => (history.state?.leitor ? history.back() : esconderLeitor());
addEventListener("popstate", () => { if (!history.state?.leitor) esconderLeitor(); });
if (history.state?.leitor) history.replaceState(null, "");   // recarregou com o leitor aberto: começa na lista

lerEstado();
setInterval(lerEstado, 3000);
// pré-carrega as Configurações quando a lista já apareceu: abrir fica instantâneo
setTimeout(() => (window.requestIdleCallback || setTimeout)(prepararConfiguracoes), 1200);

aoMudar((m) => {
  if (m.evento === "mudou") { carregar(); if (naWeb) lerEstado(); }
  else if (m.evento === "atualizacao") lerEstado();
  else if (m.evento === "aviso") avisar(m.msg);
});

// ---------------------------------------------------------------- versão web: sem pasta nem gravação automática; importa arquivos

if (naWeb) {
  if (!(await chamar("config")).configuracaoConcluida) location.replace("config.html?modo=setup");
  botaoAuto.remove();
  // "Pasta" vira "Importar" (troca o botão para soltar o clique de abrir pasta do desktop)
  const imp = $("#pasta").cloneNode(false);
  imp.innerHTML = `<i class="ph ph-upload-simple" aria-hidden="true"></i> Importar`;
  imp.title = "Transcrever um arquivo de áudio ou vídeo que você já tem";
  $("#pasta").replaceWith(imp);
  const entrada = Object.assign(document.createElement("input"), { type: "file", accept: "audio/*,video/*", multiple: true, hidden: true });
  document.body.append(entrada);
  imp.addEventListener("click", () => entrada.click());
  const importar = async (arquivos) => {
    for (const a of arquivos) {
      try { avisar(`Lendo ${a.name}...`); await chamar("importar", { arquivo: a }); avisar(`${a.name} importado. A transcrição já começou.`); }
      catch (e) { avisar(e.message); }
    }
  };
  entrada.addEventListener("change", () => { importar([...entrada.files]); entrada.value = ""; });
  addEventListener("dragover", (e) => { if (e.dataTransfer?.types.includes("Files")) { e.preventDefault(); document.body.classList.add("soltar"); } });
  addEventListener("dragleave", (e) => { if (!e.relatedTarget) document.body.classList.remove("soltar"); });
  addEventListener("drop", (e) => {
    document.body.classList.remove("soltar");
    if (!e.dataTransfer?.files.length) return;
    e.preventDefault();
    importar([...e.dataTransfer.files]);
  });
}

// O topo e a faixa flutuam por cima da lista; em janela estreita o topo cresce (duas linhas).
// A lista desce o quanto eles ocupam.
const medir = () => {
  const raiz = document.documentElement.style;
  raiz.setProperty("--topo-h", $(".topo").offsetHeight + "px");
  const fx = $("#faixa");
  raiz.setProperty("--faixa-h", fx.hidden ? "0px" : fx.offsetHeight + 6 + "px");
};
const observador = new ResizeObserver(medir);
observador.observe($(".topo"));
observador.observe($("#faixa"));
new MutationObserver(medir).observe($("#faixa"), { attributes: true, attributeFilter: ["hidden"] });

esqueleto();
carregar();
