using System.Management;
using NAudio.CoreAudioApi;

namespace Reunioes;

/// <summary>O que o assistente precisa saber da maquina: placa de video, memoria, espaco em disco,
/// dispositivos de audio e qual IA esta instalada (Claude Code ou Codex, para o resumo e os addons).</summary>
public static class Sistema
{
    static string[]? gpus;

    public static string[] Gpus()
    {
        if (gpus != null) return gpus;
        try
        {
            using var q = new ManagementObjectSearcher("SELECT Name FROM Win32_VideoController");
            return gpus = q.Get().Cast<ManagementObject>().Select(o => o["Name"]?.ToString() ?? "").Where(n => n.Length > 0).ToArray();
        }
        catch (Exception) { return gpus = Array.Empty<string>(); }
    }

    public static bool TemNvidia() => Gpus().Any(n => n.Contains("NVIDIA", StringComparison.OrdinalIgnoreCase));

    public static double MemoriaGB()
    {
        try
        {
            using var q = new ManagementObjectSearcher("SELECT TotalPhysicalMemory FROM Win32_ComputerSystem");
            foreach (ManagementObject o in q.Get()) return Convert.ToDouble(o["TotalPhysicalMemory"]) / 1024 / 1024 / 1024;
        }
        catch (Exception) { }
        return 0;
    }

    public static double LivreGB(string pasta)
    {
        try { return new DriveInfo(Path.GetPathRoot(Path.GetFullPath(pasta))!).AvailableFreeSpace / 1024d / 1024 / 1024; }
        catch (Exception) { return -1; }
    }

    /// <summary>PATH de agora (processo + maquina + usuario), lido do registro a cada chamada: quem instala
    /// o Claude Code (npm, winget) com o app aberto nao precisa reinicia-lo.</summary>
    public static string PathAtual() => string.Join(';',
        new[] { EnvironmentVariableTarget.Process, EnvironmentVariableTarget.Machine, EnvironmentVariableTarget.User }
            .Select(t => Environment.ExpandEnvironmentVariables(Environment.GetEnvironmentVariable("PATH", t) ?? ""))
            .Where(p => p.Length > 0));

    static string Pasta(Environment.SpecialFolder f, params string[] resto) =>
        Path.Combine(new[] { Environment.GetFolderPath(f) }.Concat(resto).ToArray());

    /// <summary>Claude Code. Pelo npm, usa o claude.exe de dentro do pacote: o claude.cmd passaria os
    /// argumentos pelo cmd.exe, que estraga o --json-schema (aspas) e o resumo falhava sem resposta.</summary>
    public static string? Claude()
    {
        var npm = Pasta(Environment.SpecialFolder.ApplicationData, "npm");
        var fixos = new[]
        {
            Pasta(Environment.SpecialFolder.UserProfile, ".local", "bin", "claude.exe"),               // instalador oficial
            ExeDoClaude(npm),                                                                         // npm
            Pasta(Environment.SpecialFolder.LocalApplicationData, "Microsoft", "WinGet", "Links", "claude.exe"),
        };
        foreach (var f in fixos) if (f != null && File.Exists(f)) return f;
        foreach (var d in PathAtual().Split(';', StringSplitOptions.RemoveEmptyEntries))
            try
            {
                var pasta = d.Trim();
                var exe = Path.Combine(pasta, "claude.exe");
                if (File.Exists(exe)) return exe;
                var cmd = Path.Combine(pasta, "claude.cmd");
                if (File.Exists(cmd)) return ExeDoClaude(pasta) ?? cmd;
            }
            catch (ArgumentException) { }
        return null;
    }

    static string? ExeDoClaude(string pastaNpm)
    {
        var exe = Path.Combine(pastaNpm, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
        return File.Exists(exe) ? exe : null;
    }

    /// <summary>Codex (conta do ChatGPT). Pelo npm, usa o codex.exe de dentro do pacote: o codex.cmd passaria
    /// os argumentos pelo cmd.exe, que estraga caminho com espaco ou acento.</summary>
    public static string? Codex()
    {
        var npm = Pasta(Environment.SpecialFolder.ApplicationData, "npm");
        if (ExeDoPacote(npm) is { } nativo) return nativo;
        var winget = Pasta(Environment.SpecialFolder.LocalApplicationData, "Microsoft", "WinGet", "Links", "codex.exe");
        if (File.Exists(winget)) return winget;
        foreach (var d in PathAtual().Split(';', StringSplitOptions.RemoveEmptyEntries))
            try
            {
                var exe = Path.Combine(d.Trim(), "codex.exe");
                if (File.Exists(exe)) return exe;
                var cmd = Path.Combine(d.Trim(), "codex.cmd");
                if (File.Exists(cmd)) return ExeDoPacote(d.Trim()) ?? cmd;
            }
            catch (ArgumentException) { }
        return null;
    }

    static string? ExeDoPacote(string pastaNpm)
    {
        // so nos pacotes oficiais: o npm deixa sobras de atualizacao em pastas ".codex-xxxx" com versao velha
        foreach (var pacote in new[] { "codex", "codex-win32-x64", "codex-win32-arm64" })
        {
            var dir = Path.Combine(pastaNpm, "node_modules", "@openai", pacote);
            if (!Directory.Exists(dir)) continue;
            try
            {
                var exe = Directory.EnumerateFiles(dir, "codex.exe", SearchOption.AllDirectories)
                    .FirstOrDefault(f => f.Contains(@"\vendor\") && !f.Contains(@"\.") && Path.GetFileName(Path.GetDirectoryName(f)) == "bin");
                if (exe != null) return exe;
            }
            catch (Exception) { }
        }
        return null;
    }

    /// <summary>App Claude (Desktop) instalado. Ele nao serve: o Claude Code que vem dentro dele fica numa
    /// pasta que muda a cada versao. Serve so para explicar por que "ja instalei o Claude" nao basta.</summary>
    public static bool ClaudeDesktop()
    {
        try
        {
            var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            return Directory.Exists(Path.Combine(local, "AnthropicClaude"))
                || Directory.EnumerateDirectories(Path.Combine(local, "Packages"), "Claude_*").Any();
        }
        catch (Exception) { return false; }
    }

    public const string AvisoMicrofoneBloqueado = "O Windows está bloqueando o microfone. Abra Configurações do Windows › Privacidade e segurança › "
        + "Microfone e ligue \"Acesso ao microfone\" e \"Permitir que aplicativos da área de trabalho acessem o microfone\".";

    /// <summary>Privacidade do Windows recusando o microfone para apps da área de trabalho (o gravar.py
    /// confere o mesmo): aí todo microfone falha e só o som do computador abre.</summary>
    public static bool MicrofoneBloqueado()
    {
        const string b = @"SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone";
        static string? Ler(Microsoft.Win32.RegistryKey raiz, string caminho, string nome)
        {
            try { using var k = raiz.OpenSubKey(caminho); return k?.GetValue(nome)?.ToString(); } catch (Exception) { return null; }
        }
        var lm = Microsoft.Win32.Registry.LocalMachine; var cu = Microsoft.Win32.Registry.CurrentUser;
        return new[] { Ler(lm, b, "Value"), Ler(cu, b, "Value"), Ler(cu, b + @"\NonPackaged", "Value") }
                   .Any(v => string.Equals(v, "Deny", StringComparison.OrdinalIgnoreCase))
            || Ler(lm, @"SOFTWARE\Policies\Microsoft\Windows\AppPrivacy", "LetAppsAccessMicrophone") == "2";
    }

    public record Dispositivo(string Nome, bool Padrao);

    public static object Dispositivos()
    {
        using var e = new MMDeviceEnumerator();
        List<Dispositivo> Listar(DataFlow f)
        {
            string? pad = null;
            // Multimedia: o padrão que o gravador (PortAudio/WASAPI) usa; Communications pode ser outro aparelho
            try { pad = e.GetDefaultAudioEndpoint(f, Role.Multimedia).FriendlyName; } catch (Exception) { }
            return e.EnumerateAudioEndPoints(f, DeviceState.Active).Select(d => new Dispositivo(d.FriendlyName, d.FriendlyName == pad)).ToList();
        }
        return new { mics = Listar(DataFlow.Capture), saidas = Listar(DataFlow.Render) };
    }

    public static object Info(Config c) => new
    {
        versao = Atualizador.Versao,
        gpus = Gpus(),
        nvidia = TemNvidia(),
        memoriaGB = Math.Round(MemoriaGB(), 1),
        livreGB = Math.Round(LivreGB(c.PastaMotor), 1),
        livreGravacoesGB = Math.Round(LivreGB(c.PastaGravacoes), 1),
        claude = Claude() != null,
        claudeDesktop = ClaudeDesktop(),
        codex = Codex() != null,
        ia = Ia.Escolhida(c),
    };
}
