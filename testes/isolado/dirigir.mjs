// Dirige o app instalado como uma pessoa faria, pelo WebView2 (CDP na porta 9222).
// Uso: node dirigir.mjs <evidencia> assistente
//      node dirigir.mjs <evidencia> gravar <rotulo> <segundos>
// Registra tudo em <evidencia>/dirigir.log: passos, avisos (toasts), erros de JS e console.
import { chromium } from "playwright-core";
import fs from "node:fs";
import path from "node:path";

const [ev, modo, rotulo = "", segs = "20"] = process.argv.slice(2);
fs.mkdirSync(ev, { recursive: true });
const t0 = Date.now();
const log = (...a) => {
  const l = `[${((Date.now() - t0) / 1000).toFixed(0).padStart(5)}s] ${a.join(" ")}`;
  console.log(l);
  fs.appendFileSync(path.join(ev, "dirigir.log"), l + "\n");
};
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
let nPrint = 0;
async function print(p, nome) {
  const arq = path.join(ev, `${String(++nPrint).padStart(2, "0")}-${modo}${rotulo ? "-" + rotulo : ""}-${nome}.png`);
  try { await p.screenshot({ path: arq }); log("print", path.basename(arq)); } catch (e) { log("print falhou", e.message); }
}

async function conectar() {
  for (let i = 0; i < 90; i++) {
    try { return await chromium.connectOverCDP("http://127.0.0.1:9222"); } catch { await dormir(2000); }
  }
  throw new Error("WebView2 não abriu a porta 9222 em 3 min");
}

async function pagina(b, quer, ms = 120000) {
  const fim = Date.now() + ms;
  while (Date.now() < fim) {
    for (const c of b.contexts()) for (const p of c.pages()) if (quer.test(p.url())) return p;
    await dormir(1000);
  }
  throw new Error(`nenhuma página com ${quer} (abertas: ${b.contexts().flatMap((c) => c.pages().map((p) => p.url())).join(", ")})`);
}

const vigiadas = new WeakSet();
const avisos = [];
let problemas = 0;
const problema = (...a) => { problemas++; log("PROBLEMA:", ...a); };
function vigiar(p) {
  if (vigiadas.has(p)) return;
  vigiadas.add(p);
  p.on("console", (m) => { if (["error", "warning"].includes(m.type())) log(`[console ${m.type()}]`, m.text()); });
  p.on("pageerror", (e) => log("[ERRO JS]", e.message));
  // avisos (toast #aviso): anota cada texto novo
  let ultimo = "";
  const t = setInterval(async () => {
    try {
      const s = await p.evaluate(() => document.getElementById("aviso")?.textContent || "");
      if (s && s !== ultimo) { log("[AVISO]", JSON.stringify(s)); avisos.push(s); }
      ultimo = s;
    } catch { clearInterval(t); }
  }, 250);
}

const texto = (p, sel) => p.evaluate((s) => document.querySelector(s)?.innerText ?? "", sel).catch(() => "");

async function assistente(b) {
  const p = await pagina(b, /config\.html/);
  vigiar(p);
  await p.waitForSelector(".secao", { timeout: 60000 });
  let anterior = "", repet = 0;
  for (let volta = 0; volta < 20; volta++) {
    const id = await p.evaluate(() => document.querySelector(".secao")?.dataset.secao);
    log("passo:", id);
    if (id === anterior) {
      if (++repet >= 3) {
        log("TRAVOU no passo", id, "\n" + (await texto(p, "body")));
        await print(p, `travou-${id}`);
        throw new Error("assistente travado em " + id);
      }
    } else repet = 0;
    anterior = id;
    await print(p, id);
    if (id === "audio") log("dispositivos no assistente:\n" + (await texto(p, ".secao")));
    if (id === "instalar") {
      await p.click("#instalarAgora");
      log("instalação do motor começou");
      const fim = Date.now() + 50 * 60000;
      let ult = "";
      while (Date.now() < fim) {
        const estado = await p.evaluate(() => ({
          ok: !!document.querySelector('#rodape [data-nav="prox"]'),
          erro: document.querySelector(".erro-caixa")?.innerText || "",
          etapas: document.querySelector("#instalacao")?.innerText || "",
        }));
        const resumo = estado.etapas.replace(/\s+/g, " ").slice(0, 300);
        if (resumo !== ult) { log("instalação:", resumo); ult = resumo; }
        if (estado.erro) { await print(p, "instalacao-erro"); throw new Error("instalação falhou: " + estado.erro); }
        if (estado.ok) break;
        await dormir(5000);
      }
      await print(p, "instalacao-ok");
      await p.click('#rodape [data-nav="prox"]');
    } else if (id === "pronto") {
      await p.click("#concluir");
      log("assistente concluído");
      break;
    } else {
      await p.click('#rodape [data-nav="prox"]');
    }
    await dormir(1500);
  }
  const app = await pagina(b, /index\.html/, 60000);
  vigiar(app);
  await app.waitForSelector("#gravar", { timeout: 60000 });
  await dormir(3000);
  await print(app, "tela-principal");
}

async function gravar(b) {
  const p = await pagina(b, /index\.html/);
  vigiar(p);
  await p.waitForSelector("#gravar", { timeout: 60000 });
  await dormir(2000);
  log("lista antes:\n" + (await texto(p, "main")));
  avisos.length = 0;
  await p.click("#gravar");
  log("clicou Gravar");
  await dormir(4000);
  await print(p, "gravando");
  const botao = (await texto(p, "#gravar")).trim();
  log("botão:", JSON.stringify(botao));
  // conferências do que a pessoa vê: gravou = botão Parar + "Gravando"; não gravou = aviso com o motivo
  if (botao === "Parar" && !avisos.some((a) => a.startsWith("Gravando"))) problema("gravando, mas o aviso foi", JSON.stringify(avisos));
  if (botao !== "Parar" && !avisos.some((a) => a.startsWith("Não deu para gravar"))) problema("não gravou e não avisou o motivo", JSON.stringify(avisos));
  if (avisos.some((a) => /\bnull\b|undefined|NoneType/.test(a))) problema("aviso com null/undefined", JSON.stringify(avisos));
  if (botao !== "Parar") { log("RESULTADO: não gravou (motivo mostrado)"); return; }
  await dormir(+segs * 1000);
  log("botão antes de parar:", JSON.stringify(await texto(p, "#gravar")));
  await p.click("#gravar");
  log("clicou Parar");
  // Parar só volta quando o gravador fechou: o botão tem de mostrar "Gravar" ao destravar (antes
  // seguia em "Parar" e o clique seguinte abria uma gravação manual que ninguém parava)
  await dormir(500);
  await p.waitForFunction(() => !document.querySelector("#gravar")?.disabled, null, { timeout: 90000 }).catch(() => {});
  await dormir(1000);
  const depois = (await texto(p, "#gravar")).trim();
  log("botão depois de parar:", JSON.stringify(depois));
  if (depois !== "Gravar") problema("depois de parar o botão ficou", JSON.stringify(depois));
  // clique repetido logo depois de parar: não pode abrir outra gravação
  avisos.length = 0;
  await p.click("#gravar");
  await dormir(3000);
  const repetido = (await texto(p, "#gravar")).trim();
  log("clique repetido:", JSON.stringify(repetido), JSON.stringify(avisos));
  if (repetido !== "Gravar") { problema("clique logo depois de parar abriu outra gravação"); await p.click("#gravar"); }
  await dormir(12000);
  await print(p, "depois");
  const lista = await texto(p, "main");
  log("lista depois:\n" + lista);
  if (/\bnull\b|undefined|NaN/.test(lista)) problema("lista com null/undefined/NaN");
  log("RESULTADO: gravou");
}

const b = await conectar();
log("conectado; páginas:", b.contexts().flatMap((c) => c.pages().map((p) => p.url())).join(", "));
try {
  if (modo === "assistente") await assistente(b);
  else if (modo === "gravar") await gravar(b);
  else throw new Error("modo desconhecido: " + modo);
  if (problemas) throw new Error(problemas + " problema(s) na tela");
  log("FIM OK");
} catch (e) {
  log("FALHOU:", e.message);
  process.exitCode = 1;
} finally {
  await dormir(1500);
  process.exit();
}
