"""Sonda do teste isolado: com o Python do motor, lista os dispositivos de entrada e tenta abrir
cada um com várias combinações (formato, canais, taxa, callback ou bloqueante). Mostra o que o
PortAudio aceita na máquina, para o gravar.py usar a combinação certa."""
import pyaudiowpatch as pa

p = pa.PyAudio()
apis = {p.get_host_api_info_by_index(i)["index"]: p.get_host_api_info_by_index(i)["name"] for i in range(p.get_host_api_count())}
print("APIs:", apis)
w = p.get_host_api_info_by_type(pa.paWASAPI)
print("WASAPI padrão: entrada", w["defaultInputDevice"], "saída", w["defaultOutputDevice"])
for i in range(p.get_device_count()):
    d = p.get_device_info_by_index(i)
    print(f"#{i} [{apis.get(d['hostApi'])}] {d['name']!r} in={d['maxInputChannels']} out={d['maxOutputChannels']} "
          f"taxa={d['defaultSampleRate']} loopback={d.get('isLoopbackDevice')}")

FORMATOS = {"int16": pa.paInt16, "float32": pa.paFloat32, "int24": pa.paInt24}
print("\n--- tentativas de abrir as entradas")
for i in range(p.get_device_count()):
    d = p.get_device_info_by_index(i)
    if d["maxInputChannels"] <= 0:
        continue
    ok = []
    falhas = {}
    for fn, f in FORMATOS.items():
        for ch in dict.fromkeys((1, 2, d["maxInputChannels"])):
            for taxa in dict.fromkeys((int(d["defaultSampleRate"]), 48000, 44100, 16000)):
                for cb in (True, False):
                    try:
                        s = p.open(format=f, channels=ch, rate=taxa, input=True, input_device_index=i,
                                   frames_per_buffer=taxa // 20, stream_callback=(lambda *a: (None, pa.paContinue)) if cb else None)
                        s.close()
                        ok.append(f"{fn}/{ch}ch/{taxa}/{'cb' if cb else 'bloq'}")
                    except Exception as e:  # noqa: BLE001
                        falhas[str(e)] = falhas.get(str(e), 0) + 1
    print(f"#{i} [{apis.get(d['hostApi'])}] {d['name']!r}: {len(ok)} abriram {ok[:6]}; falhas {falhas}")
p.terminate()
