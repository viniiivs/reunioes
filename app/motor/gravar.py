#!/usr/bin/env python3
"""Grava uma reuniao em dois arquivos separados, direto em FLAC (sem perda):

  <nome>.eu.flac     -> seu microfone        (tudo aqui e voce)
  <nome>.outros.flac -> audio do sistema     (loopback: o que o app da reuniao toca)

Para quando aparece <nome>.parar na pasta (o app e o atalho fazem isso) ou com Ctrl+C.
Ao parar, gera <nome>.sha256 com o hash dos dois arquivos e <nome>.apps.json.

Uso:  gravar.py [nome]          (padrao: data-hora)
      gravar.py --listar        (mostra os dispositivos)
      gravar.py --mic "USB" --saida "Fone"   (parte do nome; padrao: o da configuracao do app,
                                              senao o dispositivo padrao do Windows)

A pasta das gravacoes vem da configuracao do app (comum.py).
"""
import argparse
import collections
import datetime as dt
import hashlib
import json
import os
import queue
import sys
import threading
import time

import numpy as np
import pyaudiowpatch as pa
import soundfile as sf

import comum  # noqa: E402

# Gravacao esquecida para sozinha: SILENCIO_MIN minutos em que no maximo SILENCIO_TOLERA janelas de
# 10 s passaram de SILENCIO_PCT% de pico nos dois lados. Simulado nos 102 logs de 10-12/2026: so
# parariam as 3 gravacoes esquecidas (9 h, 20 h e 24 h); nenhuma reuniao normal.
SILENCIO_MIN = 60
SILENCIO_TOLERA = 6
SILENCIO_PCT = 3


class Canal:
    """Um dispositivo -> um FLAC mono. O loopback do WASAPI nao entrega nada enquanto o
    sistema esta em silencio; para os dois arquivos ficarem alinhados no tempo, os buracos
    sao preenchidos com zeros pelo relogio de parede."""

    def __init__(self, p, info, caminho):
        self.taxa = int(info["defaultSampleRate"])
        self.fila = queue.Queue()
        self.escrito = 0
        self.pico = 0
        self.stream = self._abrir(p, info)   # antes do arquivo: dispositivo que nao abre nao deixa FLAC vazio
        self.arq = sf.SoundFile(caminho, "w", samplerate=self.taxa, channels=1,
                                format="FLAC", subtype="PCM_16")

    def _abrir(self, p, info):
        """O WASAPI compartilhado so aceita certos numeros de canais (caixa/fone 5.1 ou 7.1, microfone
        em matriz, alguns so o proprio): tenta o do dispositivo, depois 2, 1 e os de surround. Tudo vira mono."""
        n = max(1, info["maxInputChannels"])
        erros = []
        for ch in dict.fromkeys((n, 2, 1, 8, 6, 4, 16)):   # Realtek em 5.1/7.1 recusa 2 (-9998); cabos virtuais usam 16
            try:
                s = p.open(format=pa.paInt16, channels=ch, rate=self.taxa,
                           input=True, input_device_index=info["index"],
                           frames_per_buffer=self.taxa // 20, stream_callback=self._cb)
                self.canais = ch
                return s
            except OSError as e:
                erros.append((ch, e))
        # o motivo de verdade é o primeiro que não seja "número de canais" (16 canais sempre dá -9998
        # e escondia, por exemplo, um aparelho ocupado); a lista inteira vai junto para o log
        principal = next((e for _, e in erros if e.errno != -9998), erros[0][1])
        raise OSError(principal.errno, f"{principal.strerror or principal} [canais: "
                      + ", ".join(f"{ch}={e.errno}" for ch, e in erros) + "]")

    def _cb(self, dados, n, _t, _s):
        self.fila.put(dados)
        return (None, pa.paContinue)

    def bombear(self, decorrido):
        veio = False
        while True:
            try:
                d = self.fila.get_nowait()
            except queue.Empty:
                break
            x = np.frombuffer(d, dtype=np.int16).reshape(-1, self.canais)
            x = x.mean(axis=1).astype(np.int16) if self.canais > 1 else x[:, 0]
            self.arq.write(x)
            self.escrito += len(x)
            self.pico = max(self.pico, int(np.abs(x.astype(np.int32)).max(initial=0)))
            veio = True
        falta = int(decorrido * self.taxa) - self.escrito
        if not veio and falta > self.taxa * 0.3:  # silencio de verdade, nao so atraso
            z = falta - self.taxa // 10
            self.arq.write(np.zeros(z, dtype=np.int16))
            self.escrito += z

    def vivo(self):
        try:
            return self.stream.is_active()
        except Exception:  # noqa: BLE001
            return False

    def reabrir(self, p, info):
        """Dispositivo caiu (fone desconectado, Bluetooth trocando de perfil): tenta abrir de novo.
        Enquanto nao volta, bombear() completa com silencio e o arquivo segue no tempo certo."""
        try:
            self.stream.close()
        except Exception:  # noqa: BLE001
            pass
        try:
            self.stream = self._abrir(p, info)
            return True
        except Exception:  # noqa: BLE001
            return False

    def fechar(self):
        # dispositivo que caiu pode dar erro ao parar: o arquivo fecha de qualquer jeito
        for f in (self.stream.stop_stream, self.stream.close):
            try:
                f()
            except Exception:  # noqa: BLE001
                pass
        self.bombear(self.escrito / self.taxa)
        self.arq.close()


class MonitorApps(threading.Thread):
    """Anota quais apps estao tocando som enquanto grava (o loopback mistura tudo, entao
    depois nao da para separar). A cada 2 s le o medidor de pico de cada sessao de audio
    do Windows; app com pico > 0 soma 2 s. Qualquer falha aqui e engolida: nunca pode
    derrubar a gravacao."""

    PASSO = 2.0

    def __init__(self):
        super().__init__(daemon=True)
        self.segundos = {}
        self.parar = threading.Event()

    def run(self):
        try:
            import comtypes
            from pycaw.pycaw import AudioUtilities, IAudioMeterInformation
            comtypes.CoInitialize()
        except Exception:
            return
        while not self.parar.wait(self.PASSO):
            try:
                for s in AudioUtilities.GetAllSessions():
                    if not s.Process or s.Process.pid == os.getpid():  # o proprio gravador
                        continue
                    pico = s._ctl.QueryInterface(IAudioMeterInformation).GetPeakValue()
                    if pico > 0.001:
                        nome = s.Process.name()
                        self.segundos[nome] = self.segundos.get(nome, 0) + self.PASSO
            except Exception:
                pass

    def salvar(self, caminho):
        self.parar.set()
        try:
            apps = sorted(({"exe": k, "segundos": int(v)} for k, v in self.segundos.items()),
                          key=lambda a: -a["segundos"])
            with open(caminho, "w", encoding="utf-8") as f:
                json.dump({"apps": apps}, f, ensure_ascii=False, indent=1)
        except Exception:
            pass


def achar(lista, trecho, padrao):
    if not trecho:
        return padrao
    for d in lista:
        if trecho.lower() in d["name"].lower():
            return d
    raise SystemExit(f"[erro] dispositivo com '{trecho}' nao encontrado. Use --listar.")


def achar_ou_padrao(lista, trecho, padrao):
    try:
        return achar(lista, trecho, padrao)
    except SystemExit:
        print(f"[aviso] '{trecho}' nao esta conectado; usando o padrao do Windows", flush=True)
        return padrao


def alternativas(todos, info, apis):
    """O mesmo microfone pelo DirectSound e pelo MME, que convertem canais e taxa sozinhos: o WASAPI
    compartilhado recusa alguns aparelhos (cabo virtual, driver de fabricante) com -9998. O MME corta
    o nome em 31 letras. Loopback (som do computador) so existe no WASAPI: sem alternativa."""
    if not info or info.get("isLoopbackDevice"):
        return []
    nome = info["name"]
    return [d for d in todos if d["hostApi"] in apis and d["maxInputChannels"] > 0
            and (d["name"].startswith(nome[:31]) or nome.startswith(d["name"]))]


def microfone_bloqueado():
    """Privacidade do Windows: "Acesso ao microfone" ou "Permitir que aplicativos da área de trabalho
    acessem o microfone" desligado (ou política da empresa). Aí o Windows recusa todo microfone, por
    qualquer API (-9996/-9999), e o som do computador continua abrindo."""
    try:
        import winreg
    except ImportError:
        return False
    base = r"SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone"
    chaves = ((winreg.HKEY_LOCAL_MACHINE, base, "Value"), (winreg.HKEY_CURRENT_USER, base, "Value"),
              (winreg.HKEY_CURRENT_USER, base + r"\NonPackaged", "Value"))
    for raiz, caminho, nome in chaves:
        try:
            with winreg.OpenKey(raiz, caminho) as k:
                if str(winreg.QueryValueEx(k, nome)[0]).lower() == "deny":
                    return True
        except OSError:
            pass
    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Policies\Microsoft\Windows\AppPrivacy") as k:
            return winreg.QueryValueEx(k, "LetAppsAccessMicrophone")[0] == 2
    except OSError:
        return False


def dizer(texto):
    """Aviso no log. Falha ao escrever (log cheio, saida fechada) nunca pode derrubar a gravacao."""
    try:
        print(texto, flush=True)
    except Exception:  # noqa: BLE001
        pass


def sha256(caminho):
    h = hashlib.sha256()
    with open(caminho, "rb") as f:
        for bloco in iter(lambda: f.read(1 << 20), b""):
            h.update(bloco)
    return h.hexdigest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("nome", nargs="?")
    ap.add_argument("--mic", help="parte do nome do microfone")
    ap.add_argument("--saida", help="parte do nome da saida de audio a capturar")
    ap.add_argument("--duracao", type=float, help="para sozinho apos N segundos")
    ap.add_argument("--listar", action="store_true")
    a = ap.parse_args()
    if os.environ.get("REUNIOES_LOG"):
        comum.log_proprio()   # o app passa o log: a gravacao segue mesmo se o app fechar
    else:
        comum.utf8_stdout()
    cfg = comum.config()

    p = pa.PyAudio()
    w = p.get_host_api_info_by_type(pa.paWASAPI)
    todos = [p.get_device_info_by_index(i) for i in range(p.get_device_count())]
    mics = [d for d in todos if d["hostApi"] == w["index"] and d["maxInputChannels"] > 0
            and not d.get("isLoopbackDevice")]
    loops = list(p.get_loopback_device_info_generator())
    apis = set()
    for tipo in (pa.paDirectSound, pa.paMME):
        try:
            apis.add(p.get_host_api_info_by_type(tipo)["index"])
        except Exception:  # noqa: BLE001
            pass
    def padrao(i):   # -1 = o Windows nao tem nenhum (PC sem microfone, saida desativada)
        try:
            return p.get_device_info_by_index(i) if i is not None and i >= 0 else None
        except Exception:  # noqa: BLE001
            return None
    mic_pad = padrao(w["defaultInputDevice"]) or (mics[0] if mics else None)
    saida_pad = padrao(w["defaultOutputDevice"])
    loop_pad = next((d for d in loops if saida_pad and d["name"].startswith(saida_pad["name"])), loops[0] if loops else None)

    if a.listar:
        print("Microfones:")
        for d in mics:
            print("  ", d["name"])
        print("Saidas (loopback):")
        for d in loops:
            print("  ", d["name"].replace(" [Loopback]", ""))
        print(f"\nPadrao: mic='{mic_pad and mic_pad['name']}'  saida='{saida_pad and saida_pad['name']}'")
        return

    # Dispositivo da configuracao que sumiu (fone desplugado) cai no padrao do Windows em vez de falhar.
    mic = achar(mics, a.mic, mic_pad) if a.mic else achar_ou_padrao(mics, cfg.get("mic"), mic_pad)
    loop = achar(loops, a.saida, loop_pad) if a.saida else achar_ou_padrao(loops, cfg.get("saida"), loop_pad)
    if mic is None:
        dizer("[erro] Nenhum microfone ligado no Windows. Conecte um e confira em Configurações › Áudio.")
        raise SystemExit(1)
    if loop is None:
        dizer("[erro] Nenhuma saída de som ligada no Windows (fone ou caixa). Conecte uma e confira em Configurações › Áudio.")
        raise SystemExit(1)

    nome = a.nome or dt.datetime.now().strftime("%Y-%m-%d_%H-%M")
    base = comum.base_de(nome, criar=True)   # uma subpasta por gravacao
    arq_eu, arq_outros = base + ".eu.flac", base + ".outros.flac"
    if os.path.exists(arq_eu):
        raise SystemExit(f"[erro] ja existe: {arq_eu}")

    # dispositivo escolhido; se nao abrir, o padrao do Windows; se nada abrir, erro claro no log (o app mostra)
    canais = []
    for qual, info, pad, arq in (("o microfone", mic, mic_pad, arq_eu), ("a saida de som", loop, loop_pad, arq_outros)):
        erro = None
        tentar = [info] + alternativas(todos, info, apis)
        if pad and pad["index"] != info["index"]:
            tentar += [pad] + alternativas(todos, pad, apis)
        for d in dict((x["index"], x) for x in tentar).values():
            try:
                canais.append(Canal(p, d, arq))
                break
            except OSError as e:
                erro = erro or e
                dizer(f"[diag] {d['name']} (api {d['hostApi']}, {d['maxInputChannels'] or d['maxOutputChannels']} canais, "
                      f"{int(d['defaultSampleRate'])} Hz): {e}")
        else:
            for c in canais:
                c.fechar()
            p.terminate()
            for f in (arq_eu, arq_outros):
                if os.path.exists(f):
                    os.remove(f)
            if arq == arq_eu and microfone_bloqueado():
                dizer("[erro] O Windows está bloqueando o microfone. Abra Configurações do Windows › Privacidade e segurança › "
                      "Microfone e ligue \"Acesso ao microfone\" e \"Permitir que aplicativos da área de trabalho acessem o microfone\".")
            else:
                dizer(f"[erro] Não consegui abrir {qual} ({info['name']}): {erro}")   # dizer: sai em UTF-8
            raise SystemExit(1)
        if d["index"] != info["index"]:
            dizer(f"[aviso] {info['name']} nao abriu pelo WASAPI ({erro}); usando {d['name']} (api {d['hostApi']})")
        if arq == arq_eu:
            mic = d
        else:
            loop = d
    dizer(f"[mic]   {mic['name']}\n[saida] {loop['name']}\n[grava] {base}.*.flac")
    apps = MonitorApps()
    apps.start()
    inicio = dt.datetime.now().astimezone()
    t0 = time.monotonic()
    dizer(f"[inicio] {inicio.isoformat(timespec='seconds')}  --  Ctrl+C para parar\n")
    infos, caidos, conferido = (mic, loop), [False, False], 0.0
    som = collections.deque(maxlen=SILENCIO_MIN * 6)   # uma entrada a cada 10 s
    try:
        while True:
            time.sleep(0.1)
            dec = time.monotonic() - t0
            for c in canais:
                c.bombear(dec)
            if (a.duracao and dec >= a.duracao) or os.path.exists(base + ".parar"):
                break
            if dec - conferido >= 2:   # dispositivo que caiu: avisa e tenta de novo a cada 2 s
                conferido = dec
                for i, (n, c) in enumerate(zip(("eu", "outros"), canais)):
                    if c.vivo():
                        continue
                    if not caidos[i]:
                        dizer(f"[aviso] {n}: {infos[i]['name']} parou de mandar audio; tentando de novo")
                    caidos[i] = True
                    if c.reabrir(p, infos[i]) and c.vivo():
                        dizer(f"[aviso] {n}: voltou")
                        caidos[i] = False
            s = int(dec)
            if s % 10 == 0 and int(dec - 0.1) != s:  # a cada 10 s: tempo + pico de cada canal
                pcts = [c.pico * 100 // 32767 for c in canais]
                niveis = "  ".join(f"{n}={v}%" for n, v in zip(("eu", "outros"), pcts))
                dizer(f"  {s // 3600:02d}:{s % 3600 // 60:02d}:{s % 60:02d}  {niveis}")
                for c in canais:
                    c.pico = 0
                # gravacao esquecida: 1 h sem som dos dois lados (tolera 1 min de barulho solto) para sozinha
                som.append(max(pcts) >= SILENCIO_PCT)
                if len(som) == som.maxlen and sum(som) <= SILENCIO_TOLERA:
                    dizer(f"[aviso] {SILENCIO_MIN} min sem som dos dois lados: parando sozinho")
                    break
    except KeyboardInterrupt:
        pass
    for c in canais:
        c.fechar()
    p.terminate()
    apps.salvar(base + ".apps.json")
    if os.path.exists(base + ".parar"):
        os.remove(base + ".parar")
    fim = dt.datetime.now().astimezone()

    with open(base + ".sha256", "w", encoding="utf-8") as f:
        f.write(f"# inicio {inicio.isoformat(timespec='seconds')}  fim {fim.isoformat(timespec='seconds')}\n")
        f.write(f"# mic: {mic['name']} | saida: {loop['name']}\n")
        for arq in (arq_eu, arq_outros):
            f.write(f"{sha256(arq)}  {os.path.basename(arq)}\n")
    dizer(f"\n[pronto] {base}.eu.flac / .outros.flac / .sha256")


if __name__ == "__main__":
    sys.exit(main())
