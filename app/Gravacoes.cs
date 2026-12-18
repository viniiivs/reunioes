using System.Diagnostics;
using System.Management;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.VisualBasic.FileIO;

namespace Reunioes;

public record App(string Exe, int Segundos);

public record Gravacao(
    string Base,
    string Inicio,           // ISO 8601
    double? Duracao,         // segundos; null = FLAC sem cabecalho final (gravacao interrompida)
    long Bytes,
    string Estado,           // gravando | falhou | incompleta | sem | fila | transcrevendo | pausada | pronta
    string? Etapa,           // "2/3 transcrevendo os outros"; na pausada, o que ja ficou pronto
    string[]? Falantes,      // nomes na transcricao
    App[]? Apps,             // apps que tocaram som durante a gravacao
    Resumo? Resumo,
    string? Auto,            // app que fez o servico comecar a gravar (null = gravacao manual)
    bool Vozes,              // tem .falantes.json (da para nomear as vozes)
    int? Pct = null,         // transcrevendo: quanto da transcricao inteira ja foi (0-99); null = preparando
    string? Erro = null,     // falhou: por que o gravador parou (do gravar.log)
    bool NaFila = false);    // pausada com a fila: Continuar retoma a fila toda

/// <summary>Resumo da IA: estado gerando | fila | pronto | erro.</summary>
public record Resumo(string Estado, string? Veredito, bool? PrecisaAgir, int? Acoes, string? Erro, int? Feitas = null);

/// <summary>Le a pasta das gravacoes e roda o motor: gravar, transcrever (fila, uma por vez: a GPU
/// e uma so), nomear vozes e resumir com IA (Claude Code ou Codex).</summary>
public sealed partial class Gravacoes
{
    readonly Func<Config> cfg;
    readonly object trava = new();
    readonly List<string> fila = new();
    bool filaParada;   // pausou a que transcrevia: a fila inteira espera, nao passa para a proxima
    Process? atual;
    string? atualBase;
    readonly System.Threading.Timer relogio;
    FileSystemWatcher? vigia;
    string? pastaVigiada;
    DateTime ultimoAviso;

    public event Action? Mudou;

    public Gravacoes(Func<Config> cfg)
    {
        this.cfg = cfg;
        relogio = new System.Threading.Timer(_ => { Proximo(); AvisarAndamento(); }, null, 5000, 5000);
        Vigiar();
    }

    string Dir => cfg().PastaGravacoes;

    /// <summary>(Re)aponta o observador de arquivos quando a pasta das gravacoes muda.</summary>
    public void Vigiar()
    {
        var d = Dir;
        if (d == pastaVigiada) return;
        Directory.CreateDirectory(d);
        vigia?.Dispose();
        vigia = new FileSystemWatcher(d)
        {
            NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.Size | NotifyFilters.LastWrite,
            IncludeSubdirectories = true,   // uma subpasta por gravacao
            EnableRaisingEvents = true,
        };
        FileSystemEventHandler h = (_, _) => AvisarLogo();
        vigia.Created += h; vigia.Deleted += h; vigia.Changed += h;
        vigia.Renamed += (_, _) => AvisarLogo();
        pastaVigiada = d;
    }

    // Arquivos mudam varias vezes por segundo durante gravacao/transcricao: agrupa os avisos.
    int pendente;
    void AvisarLogo()
    {
        if (Interlocked.Exchange(ref pendente, 1) == 1) return;
        var espera = Math.Max(400, 1500 - (int)(DateTime.Now - ultimoAviso).TotalMilliseconds);
        Task.Delay(espera).ContinueWith(_ =>
        {
            Interlocked.Exchange(ref pendente, 0);
            ultimoAviso = DateTime.Now;
            Mudou?.Invoke();
        });
    }

    // O Windows nem sempre avisa que um arquivo aberto cresceu: sem isto a porcentagem parava na
    // lista enquanto o motor andava. A cada volta do relogio, relê o log de quem esta transcrevendo.
    string? andamentoVisto;
    void AvisarAndamento()
    {
        string? b;
        // atualBase: iniciada por este app; vistasTranscrevendo: tambem a que ja rodava quando ele abriu
        lock (trava) b = atualBase ?? vistasTranscrevendo.FirstOrDefault();
        var agora = b == null ? null : $"{b} {Etapa(b)}";
        if (agora == andamentoVisto) return;
        andamentoVisto = agora;
        Mudou?.Invoke();
    }

    // ------------------------------------------------------------------ listar

    static readonly Regex reNome = new(@"^(\d{4})-(\d\d)-(\d\d)_(\d\d)-(\d\d)");
    static readonly Regex reFalante = new(@"^\*\*\[\d\d:\d\d:\d\d\] (.+?):\*\*", RegexOptions.Multiline);
    static readonly Regex reEtapa = new(@"\[(\d)/(\d)\] ([^\r\n]+)");
    static readonly Regex rePct = new(@"\[pct\] (\d+)");

    record Proc(int Pid, string Linha);

    // A consulta ao WMI custa ~240 ms; a lista, o estado do topo e a fila pedem quase juntas.
    static List<Proc>? cacheProcs;
    static DateTime cacheProcsEm;
    static readonly object travaProcs = new();

    static List<Proc> Pythons()
    {
        lock (travaProcs)
        {
            if (cacheProcs != null && (DateTime.UtcNow - cacheProcsEm).TotalMilliseconds < 1500) return cacheProcs;
            cacheProcs = ConsultarPythons();
            cacheProcsEm = DateTime.UtcNow;
            return cacheProcs;
        }
    }

    /// <summary>Esquece a consulta guardada (depois de iniciar ou matar um processo).</summary>
    public static void EsquecerProcessos() { lock (travaProcs) cacheProcs = null; }

    static List<Proc> ConsultarPythons()
    {
        var r = new List<Proc>();
        try
        {
            using var q = new ManagementObjectSearcher("SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name LIKE 'python%'");
            foreach (ManagementObject o in q.Get())
                r.Add(new Proc(Convert.ToInt32(o["ProcessId"]), o["CommandLine"]?.ToString() ?? ""));
        }
        catch (Exception) { }
        return r;
    }

    static bool Cita(string linha, string b) => Regex.IsMatch(linha, Regex.Escape(b) + @"(?=[""\s]|$)");

    public bool GravandoAgora() => Pythons().Any(p => p.Linha.Contains("gravar.py"));

    /// <summary>Transcricoes rodando agora (para os testes).</summary>
    public static IEnumerable<int> TranscreverPythons() { EsquecerProcessos(); return Pythons().Where(p => p.Linha.Contains("transcrever.py")).Select(p => p.Pid); }

    public bool TranscrevendoAgora()
    {
        lock (trava) if (atualBase != null || fila.Count > 0 && !filaParada) return true;   // fila pausada nao segura atualizacao
        return Pythons().Any(p => p.Linha.Contains("transcrever.py"));
    }

    /// <summary>Gravações que um gravar.py está escrevendo agora. O app e o serviço passam o nome na
    /// linha de comando; uma gravação sem .sha256 que nenhum gravador cita ficou de uma sessão
    /// interrompida e não está gravando (antes, qualquer gravação aberta virava "gravando").</summary>
    HashSet<string> EmGravacao(List<Proc> procs)
    {
        var linhas = procs.Where(p => p.Linha.Contains("gravar.py")).Select(p => p.Linha).ToList();
        if (linhas.Count == 0) return new();
        return Bases().Where(b => !File.Exists(Caminho(b, "sha256")) && linhas.Any(l => Cita(l, b))).ToHashSet();
    }

    public List<Gravacao> Listar()
    {
        var procs = Pythons();
        var gravando = EmGravacao(procs);
        var externos = procs.Where(p => p.Linha.Contains("transcrever.py")).ToList();
        string[] filaAgora; string? rodando; bool parada;
        lock (trava) { filaAgora = fila.ToArray(); rodando = atualBase; parada = filaParada; }

        var lista = new List<Gravacao>();
        if (!Directory.Exists(Dir)) return lista;
        foreach (var b in Bases())
        {
            var eu = Caminho(b, "eu.flac");
            var arqs = Arquivos(b);
            long bytes = arqs.Where(a => !a.EndsWith(".parar")).Sum(a => new FileInfo(a).Length);

            string? inicio = null;
            var sha = Caminho(b, "sha256");
            bool fechada = File.Exists(sha);
            if (fechada)
                foreach (var l in File.ReadLines(sha).Take(2))
                {
                    var mi = Regex.Match(l, @"# inicio (\S+)");
                    if (mi.Success) inicio = mi.Groups[1].Value;
                }
            var mn = reNome.Match(b);
            inicio ??= mn.Success
                ? new DateTime(int.Parse(mn.Groups[1].Value), int.Parse(mn.Groups[2].Value), int.Parse(mn.Groups[3].Value),
                    int.Parse(mn.Groups[4].Value), int.Parse(mn.Groups[5].Value), 0).ToString("s")
                : File.GetCreationTime(eu).ToString("s");

            var duracao = new[] { DuracaoFlac(eu), DuracaoFlac(Caminho(b, "outros.flac")) }.Max();
            var erro = !fechada && duracao == null && !gravando.Contains(b) ? ErroGravacao(Caminho(b, "gravar.log")) : null;

            var md = Caminho(b, "transcricao.md");
            string[]? falantes = null;
            if (File.Exists(md))
                falantes = reFalante.Matches(LerCompartilhado(md)).Select(m => m.Groups[1].Value).Distinct().ToArray();

            App[]? apps = null;
            try
            {
                var aj = Caminho(b, "apps.json");
                if (File.Exists(aj))
                {
                    using var d = JsonDocument.Parse(File.ReadAllText(aj));
                    apps = d.RootElement.GetProperty("apps").EnumerateArray()
                        .Select(a => new App(a.GetProperty("exe").GetString()!, a.GetProperty("segundos").GetInt32())).ToArray();
                }
            }
            catch (Exception) { }

            string? auto = null;
            try
            {
                var oj = Caminho(b, "origem.json");
                if (File.Exists(oj)) { using var d = JsonDocument.Parse(File.ReadAllText(oj)); auto = d.RootElement.GetProperty("app").GetString(); }
            }
            catch (Exception) { }

            string estado; string? etapa = null; int? pct = null;
            if (!fechada && gravando.Contains(b)) estado = "gravando";
            else if (rodando == b || externos.Any(p => Cita(p.Linha, b))) { estado = "transcrevendo"; (etapa, pct) = Etapa(b); }
            else if (filaAgora.Contains(b) && !parada) estado = "fila";
            else if (filaAgora.Contains(b)) { estado = "pausada"; etapa = Pausada(b); }
            else if (falantes != null) estado = "pronta";
            else if (Pausada(b) is { } feito) { estado = "pausada"; etapa = feito; }
            else if (erro != null) estado = "falhou";
            else if (duracao == null) estado = "incompleta";
            else estado = "sem";

            // Transcricao que terminou enquanto o painel olhava: resume sozinho.
            if (estado == "transcrevendo") lock (trava) vistasTranscrevendo.Add(b);
            else if (estado == "pronta")
            {
                bool viu;
                lock (trava) viu = vistasTranscrevendo.Remove(b);
                if (viu && cfg().Resumo.Ativo && !File.Exists(Caminho(b, "resumo.json"))) TentarResumir(b);
            }
            else lock (trava) vistasTranscrevendo.Remove(b);   // pausada ou voltou para a fila

            lista.Add(new Gravacao(b, inicio, duracao, bytes, estado, etapa, falantes, apps,
                falantes != null ? EstadoResumo(b) : null, auto, File.Exists(Caminho(b, "falantes.json")), pct, erro, parada && filaAgora.Contains(b)));
        }
        return lista.OrderByDescending(g => g.Inicio, StringComparer.Ordinal).ToList();
    }

    /// <summary>Transcricao pausada: o motor guardou etapas prontas (parcial.*.json) e retoma delas.
    /// Devolve o que ja esta pronto, para mostrar; null se nao ha nada guardado.</summary>
    string? Pausada(string b)
    {
        var prontas = new List<string>();
        if (File.Exists(Caminho(b, "parcial.eu.json"))) prontas.Add("sua voz");
        if (File.Exists(Caminho(b, "parcial.outros.json"))) prontas.Add("a voz dos outros");
        return prontas.Count == 0 ? null : "já tem " + string.Join(" e ", prontas);
    }

    /// <summary>Cada gravacao mora em &lt;pasta&gt;\&lt;nome&gt;\&lt;nome&gt;.*; versoes antigas deixavam tudo solto
    /// na raiz (a migracao move; ate la, as duas formas funcionam).</summary>
    string DirDe(string b)
    {
        var sub = Path.Combine(Dir, b);
        return Directory.Exists(sub) ? sub : Dir;
    }

    string Caminho(string b, string ext) => Path.Combine(DirDe(b), b + "." + ext);

    // "2026-10-14_17-08.*" nao pega "2026-10-14_17-08_x.*": o ponto logo depois do nome separa.
    string[] Arquivos(string b) => Directory.GetFiles(DirDe(b), b + ".*");

    IEnumerable<string> Bases()
    {
        if (!Directory.Exists(Dir)) yield break;
        foreach (var eu in Directory.GetFiles(Dir, "*.eu.flac")) yield return Path.GetFileName(eu)[..^".eu.flac".Length];
        foreach (var sub in Directory.GetDirectories(Dir))
        {
            var n = Path.GetFileName(sub);
            // so o log: o gravador nao conseguiu abrir o microfone ou a saida (a lista mostra o motivo)
            if (File.Exists(Path.Combine(sub, n + ".eu.flac")) || File.Exists(Path.Combine(sub, n + ".gravar.log"))) yield return n;
        }
    }

    /// <summary>Move gravacoes soltas na raiz para uma subpasta cada. Pula a que ainda esta sendo
    /// gravada ou transcrita (arquivos abertos); ela e migrada na proxima abertura.</summary>
    public int Migrar()
    {
        if (!Directory.Exists(Dir)) return 0;
        var procs = Pythons();
        bool gravando = procs.Any(p => p.Linha.Contains("gravar.py"));
        int n = 0;
        foreach (var eu in Directory.GetFiles(Dir, "*.eu.flac"))
        {
            var b = Path.GetFileName(eu)[..^".eu.flac".Length];
            if (gravando && !File.Exists(Path.Combine(Dir, b + ".sha256"))) continue;
            if (procs.Any(p => (p.Linha.Contains("transcrever.py") || p.Linha.Contains("nomear.py")) && Cita(p.Linha, b))) continue;
            var sub = Path.Combine(Dir, b);
            Directory.CreateDirectory(sub);
            try
            {
                foreach (var a in Directory.GetFiles(Dir, b + ".*"))
                    File.Move(a, Path.Combine(sub, Path.GetFileName(a)));
                n++;
            }
            catch (IOException) { }   // arquivo em uso: tenta de novo na proxima abertura
        }
        return n;
    }

    static string LerCompartilhado(string p)
    {
        using var f = new FileStream(p, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var r = new StreamReader(f);
        return r.ReadToEnd();
    }

    /// <summary>Etapa ("2/3 transcrevendo os outros") e porcentagem da transcricao inteira, pelo log do motor.</summary>
    (string? Etapa, int? Pct) Etapa(string b)
    {
        var log = Caminho(b, "log");
        if (!File.Exists(log)) return (null, null);
        try
        {
            var txt = LerCompartilhado(log);
            var ms = reEtapa.Matches(txt);
            var ps = rePct.Matches(txt);
            int? pct = ps.Count > 0 ? int.Parse(ps[^1].Groups[1].Value) : null;
            if (ms.Count == 0) return ("carregando modelos", pct);
            var m = ms[^1];
            return ($"{m.Groups[1].Value}/{m.Groups[2].Value} {m.Groups[3].Value.Trim()}", pct);
        }
        catch (IOException) { return (null, null); }
    }

    /// <summary>Duracao pelo STREAMINFO do FLAC. Total de amostras 0 = arquivo nao finalizado.</summary>
    /// <summary>Motivo de o gravador ter parado: a linha "[erro]" dele ou o fim do traceback do Python.</summary>
    static string? ErroGravacao(string log)
    {
        if (!File.Exists(log)) return null;
        try
        {
            var linhas = LerCompartilhado(log).Split('\n').Select(l => l.Trim()).Where(l => l.Length > 0).ToList();
            var e = linhas.LastOrDefault(l => l.StartsWith("[erro]"))?[6..].Trim()
                ?? (linhas.Any(l => l.StartsWith("Traceback")) ? linhas[^1] : null);
            return e is { Length: > 300 } ? e[..300] + "…" : e;
        }
        catch (IOException) { return null; }
    }

    static double? DuracaoFlac(string p)
    {
        if (!File.Exists(p)) return null;
        try
        {
            using var f = new FileStream(p, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var h = new byte[26];
            if (f.Read(h, 0, 26) < 26 || h[0] != 'f' || h[1] != 'L' || h[2] != 'a' || h[3] != 'C') return null;
            ulong x = 0;
            for (int i = 18; i < 26; i++) x = (x << 8) | h[i];
            var taxa = x >> 44;
            var total = x & 0xF_FFFF_FFFFUL;
            return taxa == 0 || total == 0 ? null : (double)total / taxa;
        }
        catch (IOException) { return null; }
    }

    // ------------------------------------------------------------------ acoes

    void Validar(string b)
    {
        if (b.Contains('/') || b.Contains('\\') || b.Contains("..") || !File.Exists(Caminho(b, "eu.flac")) && !File.Exists(Caminho(b, "gravar.log")))
            throw new InvalidOperationException("Gravação não encontrada.");
    }

    public string[] Pasta(string? b)
    {
        Directory.CreateDirectory(Dir);
        if (b == null) return new[] { "explorer.exe", $"\"{Dir}\"" };
        Validar(b);
        var sub = Path.Combine(Dir, b);
        return Directory.Exists(sub)
            ? new[] { "explorer.exe", $"\"{sub}\"" }
            : new[] { "explorer.exe", $"/select,\"{Caminho(b, "eu.flac")}\"" };
    }

    public string[] Arquivo(string b, string ext)
    {
        Validar(b);
        if (ext != "transcricao.md") throw new InvalidOperationException("Tipo de arquivo não permitido.");
        return new[] { Caminho(b, ext) };
    }

    public object Ler(string b)
    {
        Validar(b);
        var md = Caminho(b, "transcricao.md");
        if (!File.Exists(md)) throw new InvalidOperationException("Essa gravação ainda não foi transcrita.");
        var g = Listar().FirstOrDefault(x => x.Base == b);
        var rj = Caminho(b, "resumo.json");
        JsonNode? resumo = null;
        try { if (File.Exists(rj)) resumo = JsonNode.Parse(LerCompartilhado(rj)); }
        catch (Exception) { }   // resumo corrompido nao pode impedir de ler a transcricao
        var nome = cfg().Resumo.Nome?.Trim();
        return new
        {
            texto = LerCompartilhado(md), gravacao = g, resumo, resumoAtivo = cfg().Resumo.Ativo, nome = string.IsNullOrEmpty(nome) ? null : nome,
            addons = AddonsDe(b),
        };
    }

    ProcessStartInfo Py(string script, bool comToken)
    {
        var c = cfg();
        if (!File.Exists(c.Python)) throw new InvalidOperationException("O motor de transcrição não está instalado. Abra Configurações.");
        var psi = new ProcessStartInfo(c.Python) { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = c.Scripts };
        psi.ArgumentList.Add(Path.Combine(c.Scripts, script));
        c.Ambiente(psi, comToken);
        return psi;
    }

    DateTime paradaEm = DateTime.MinValue;

    /// <summary>Grava agora (botao do app). Para parar, cria .parar nas gravacoes abertas e so volta
    /// quando o gravador fechou: antes o botao seguia em "Parar" enquanto ele fechava os arquivos, e o
    /// clique seguinte abria uma gravacao manual que ninguem parava (18/12/2026: 24 h gravando).</summary>
    public void GravarOuParar()
    {
        var procs = Pythons();
        if (procs.Any(p => p.Linha.Contains("gravar.py")))
        {
            foreach (var b in EmGravacao(procs))
                File.WriteAllText(Caminho(b, "parar"), "");
            var fimParar = DateTime.Now.AddSeconds(60);
            foreach (var pr in procs.Where(p => p.Linha.Contains("gravar.py")))
            {
                try
                {
                    using var proc = Process.GetProcessById(pr.Pid);
                    proc.WaitForExit((int)Math.Max(0, (fimParar - DateTime.Now).TotalMilliseconds));
                }
                catch (ArgumentException) { }   // ja saiu
                catch (InvalidOperationException) { }
            }
            paradaEm = DateTime.Now;
            EsquecerProcessos();
            Mudou?.Invoke();
            return;
        }
        // clique repetido logo depois de parar: nao abre outra gravacao
        if ((DateTime.Now - paradaEm).TotalSeconds < 5) throw new InvalidOperationException("A gravação acabou de parar.");
        Directory.CreateDirectory(Dir);
        var nome = DateTime.Now.ToString("yyyy-MM-dd_HH-mm");
        if (File.Exists(Caminho(nome, "eu.flac"))) nome = DateTime.Now.ToString("yyyy-MM-dd_HH-mm-ss");
        Directory.CreateDirectory(Path.Combine(Dir, nome));   // o gravar.py usa a mesma subpasta
        var psi = Py("gravar.py", false);
        psi.ArgumentList.Add(nome);
        // O gravador escreve o próprio log. Antes o app lia a saída por pipe: fechar a janela no meio
        // quebrava o pipe e o gravador morria no aviso seguinte (gravação cortada e sem fechar).
        var log = Caminho(nome, "gravar.log");
        psi.Environment["REUNIOES_LOG"] = log;
        using var p = Process.Start(psi)!;
        EsquecerProcessos();
        // Só diz "Gravando" quando o gravador abriu os dois dispositivos ([grava] no log). Se ele morrer
        // antes (sem microfone, dispositivo recusado), o motivo vira o aviso, e o botão não fica
        // em "Gravar" com o próximo clique começando outra gravação que também falha.
        var fim = DateTime.Now.AddSeconds(20);
        while (DateTime.Now < fim)
        {
            if (File.Exists(log) && LerCompartilhado(log).Contains("[grava]")) return;
            if (p.WaitForExit(250))
            {
                EsquecerProcessos();
                Mudou?.Invoke();
                throw new InvalidOperationException("Não deu para gravar: " + (ErroGravacao(log) ?? "o gravador fechou sem explicar. Veja o registro na pasta da gravação."));
            }
        }
    }

    public void Transcrever(string b)
    {
        Validar(b);
        lock (trava)
        {
            if (filaParada)
            {
                // Continuar com a fila pausada: retoma a fila toda, comecando por esta
                filaParada = false;
                fila.Remove(b);
                fila.Insert(0, b);
            }
            else if (atualBase == b || fila.Contains(b)) return;
            else fila.Add(b);
        }
        Proximo();
        Mudou?.Invoke();
    }

    /// <summary>Pausa a que esta transcrevendo e, com ela, a fila toda (ela volta para a frente da fila;
    /// nada comeca ate Continuar). Numa que so esta na fila, tira da fila. As etapas prontas ficam
    /// guardadas: transcrever de novo continua de onde parou.</summary>
    public void Cancelar(string b)
    {
        var externos = Pythons().Where(p => p.Linha.Contains("transcrever.py") && Cita(p.Linha, b)).ToList();
        lock (trava)
        {
            fila.Remove(b);
            if (atualBase == b || externos.Count > 0)
            {
                filaParada = true;
                fila.Insert(0, b);
                try { if (atualBase == b) atual?.Kill(true); } catch (Exception) { }
            }
            else if (fila.Count == 0) filaParada = false;
        }
        foreach (var p in externos)
            try { Process.GetProcessById(p.Pid).Kill(true); } catch (Exception) { }
        EsquecerProcessos();
        Mudou?.Invoke();
    }

    /// <summary>"Transcrever esta primeiro": pausa a que esta rodando, faz esta e depois retoma a pausada.</summary>
    public void Priorizar(string b)
    {
        Validar(b);
        lock (trava)
        {
            if (atualBase == b) return;
            filaParada = false;
            fila.Remove(b);
            fila.Insert(0, b);
            if (atualBase != null)
            {
                fila.Remove(atualBase);
                fila.Insert(1, atualBase);   // volta logo depois, do ponto em que parou
                try { atual?.Kill(true); } catch (Exception) { }
            }
        }
        EsquecerProcessos();
        Proximo();
        Mudou?.Invoke();
    }

    /// <summary>Marca uma acao do resumo como feita (ou nao). Fica no proprio resumo.json; gerar o
    /// resumo de novo recomeca as marcas, porque as acoes podem mudar.</summary>
    public void MarcarAcao(string b, int i, bool feita)
    {
        Validar(b);
        var j = Caminho(b, "resumo.json");
        if (!File.Exists(j)) throw new InvalidOperationException("Esta reunião ainda não tem resumo.");
        var no = JsonNode.Parse(LerCompartilhado(j)) as JsonObject ?? throw new InvalidOperationException("Resumo ilegível.");
        if (no["acoes"] is not JsonArray acoes || i < 0 || i >= acoes.Count || acoes[i] is not JsonObject acao)
            throw new InvalidOperationException("Ação não encontrada.");
        acao["feita"] = feita;
        File.WriteAllText(j, no.ToJsonString(Config.Json));
        Mudou?.Invoke();
    }

    public void Excluir(string b)
    {
        Validar(b);
        var g = Listar().First(x => x.Base == b);
        if (g.Estado is "gravando" or "transcrevendo" or "fila")
            throw new InvalidOperationException("Não dá para excluir enquanto grava ou transcreve.");
        lock (trava) { fila.Remove(b); if (fila.Count == 0) filaParada = false; }   // pausada com a fila
        foreach (var a in Arquivos(b))
        {
            var fi = new FileInfo(a);
            if (fi.IsReadOnly) fi.IsReadOnly = false; // arquivo somente leitura: a lixeira recusa
        }
        var sub = Path.Combine(Dir, b);
        if (Directory.Exists(sub))
            FileSystem.DeleteDirectory(sub, UIOption.OnlyErrorDialogs, RecycleOption.SendToRecycleBin);
        else
            foreach (var a in Arquivos(b))
                FileSystem.DeleteFile(a, UIOption.OnlyErrorDialogs, RecycleOption.SendToRecycleBin);
    }

    /// <summary>Da nome a uma voz ("Falante 1" -> "Ana") e memoriza para as proximas reunioes.</summary>
    public async Task Nomear(string b, string de, string para)
    {
        Validar(b);
        para = para.Trim();
        if (para.Length == 0 || para.Length > 60 || para.Contains('=') || para.Contains('*'))
            throw new InvalidOperationException("Nome inválido.");
        if (!File.Exists(Caminho(b, "falantes.json")))
            throw new InvalidOperationException("Esta gravação foi transcrita sem separar as vozes.");
        var psi = Py("nomear.py", false);
        psi.ArgumentList.Add(b);
        psi.ArgumentList.Add($"{de}={para}");
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        using var p = Process.Start(psi)!;
        var saida = await p.StandardOutput.ReadToEndAsync() + await p.StandardError.ReadToEndAsync();
        await p.WaitForExitAsync();
        if (p.ExitCode != 0)
            throw new InvalidOperationException(saida.Split('\n').LastOrDefault(l => l.Contains("[erro]"))?.Replace("[erro]", "").Trim() ?? "Não consegui renomear.");
        Mudou?.Invoke();
    }

    void Proximo()
    {
        lock (trava)
        {
            if (atual != null || fila.Count == 0 || filaParada) return;
            // Transcricao iniciada fora do app: espera ela acabar.
            if (Pythons().Any(p => p.Linha.Contains("transcrever.py"))) return;
            var b = fila[0];
            fila.RemoveAt(0);
            ProcessStartInfo psi;
            try { psi = Py("transcrever.py", true); }
            catch (Exception ex) { File.WriteAllText(Caminho(b, "log"), "[erro] " + ex.Message); return; }
            psi.ArgumentList.Add(b);
            // O motor escreve o proprio log: fechar ou atualizar o app no meio nao corta o andamento.
            psi.Environment["REUNIOES_LOG"] = Caminho(b, "log");
            var p = Process.Start(psi)!;
            EsquecerProcessos();
            p.EnableRaisingEvents = true;
            p.Exited += (_, _) =>
            {
                p.WaitForExit();
                lock (trava) { atual = null; atualBase = null; }
                EsquecerProcessos();
                if (p.ExitCode == 0 && cfg().Resumo.Ativo && File.Exists(Caminho(b, "transcricao.md")) && !File.Exists(Caminho(b, "resumo.json")))
                    TentarResumir(b);
                Proximo();
                Mudou?.Invoke();
            };
            atual = p;
            atualBase = b;
        }
    }

    // ------------------------------------------------------------------ resumo com IA (Claude Code ou Codex)

    readonly List<string> filaResumo = new();
    readonly HashSet<string> vistasTranscrevendo = new();
    string? resumindo;

    Resumo? EstadoResumo(string b)
    {
        lock (trava)
        {
            if (resumindo == b) return new Resumo("gerando", null, null, null, null);
            if (filaResumo.Contains(b)) return new Resumo("fila", null, null, null, null);
        }
        var j = Caminho(b, "resumo.json");
        if (File.Exists(j))
        {
            try
            {
                using var d = JsonDocument.Parse(LerCompartilhado(j));
                var r = d.RootElement;
                var acoes = r.GetProperty("acoes");
                int feitas = acoes.EnumerateArray().Count(a => a.TryGetProperty("feita", out var x) && x.ValueKind == JsonValueKind.True);
                return new Resumo("pronto", r.GetProperty("veredito").GetString(), r.GetProperty("precisa_agir").GetBoolean(),
                    acoes.GetArrayLength(), null, feitas);
            }
            catch (Exception ex) { return new Resumo("erro", null, null, null, "resumo.json ilegível: " + ex.Message); }
        }
        var e = Caminho(b, "resumo.erro");
        return File.Exists(e) ? new Resumo("erro", null, null, null, File.ReadAllText(e)) : null;
    }

    void TentarResumir(string b)
    {
        try { Resumir(b, avisar: false); } catch (Exception) { }
    }

    public void Resumir(string b, bool avisar = true)
    {
        Validar(b);
        if (!cfg().Resumo.Ativo) throw new InvalidOperationException("Ligue o resumo com IA em Configurações.");
        if (Ia.Escolhida(cfg()) == null) throw new InvalidOperationException(Ia.Falta(null));
        if (!File.Exists(Caminho(b, "transcricao.md"))) throw new InvalidOperationException("Transcreva antes de resumir.");
        lock (trava)
        {
            if (resumindo == b || filaResumo.Contains(b)) return;
            filaResumo.Add(b);
            if (resumindo != null) { if (avisar) Mudou?.Invoke(); return; }
        }
        _ = Task.Run(RodarResumos);
        if (avisar) Mudou?.Invoke();
    }

    async Task RodarResumos()
    {
        while (true)
        {
            string b;
            lock (trava)
            {
                if (resumindo != null || filaResumo.Count == 0) return;
                b = filaResumo[0];
                filaResumo.RemoveAt(0);
                resumindo = b;
            }
            Mudou?.Invoke();
            try
            {
                File.Delete(Caminho(b, "resumo.erro"));
                var prompt = Path.Combine(Config.DirApp, "resumo-prompt.md");
                File.WriteAllText(prompt, PromptResumo.Montar(cfg().Resumo));
                var res = await Ia.Rodar(cfg(), null, prompt, "resumo-schema.json", LerCompartilhado(Caminho(b, "transcricao.md")), "", TimeSpan.FromMinutes(5));
                var so = res.Estruturado!;
                so["gerado_em"] = DateTime.Now.ToString("s");
                so["modelo"] = res.Modelo;
                so["ia"] = res.Ia;
                File.WriteAllText(Caminho(b, "resumo.json"), so.ToJsonString(Config.Json));
            }
            catch (Exception ex)
            {
                try { File.WriteAllText(Caminho(b, "resumo.erro"), ex.Message); } catch (IOException) { }
            }
            finally
            {
                lock (trava) resumindo = null;
                Mudou?.Invoke();
            }
        }
    }
}
