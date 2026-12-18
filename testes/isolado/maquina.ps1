# Ajudante do teste isolado. Uso: maquina.ps1 <acao>
#   antes / audio-depois : registra Windows, memoria e dispositivos de audio
#   tela-*               : print da tela inteira (pega caixas de erro nativas, que o robo do WebView2 nao ve)
#   coletar              : logs do app, do motor e do instalador, arquivos gravados e erros do Windows
param([Parameter(Mandatory)][string]$Acao)
$ev = $env:EV
New-Item -ItemType Directory -Force $ev | Out-Null

function Audio($arq) {
    "--- servico de audio" | Out-File $arq -Append -Encoding utf8
    Get-Service Audiosrv, AudioEndpointBuilder -ErrorAction SilentlyContinue | Format-Table -AutoSize | Out-File $arq -Append -Encoding utf8
    "--- dispositivos de audio" | Out-File $arq -Append -Encoding utf8
    Get-PnpDevice -Class AudioEndpoint -ErrorAction SilentlyContinue | Select-Object Status, FriendlyName | Format-Table -AutoSize | Out-File $arq -Append -Encoding utf8
}

function Tela($nome) {
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
    $bmp.Save((Join-Path $ev "$nome.png"), [System.Drawing.Imaging.ImageFormat]::Png)
    # janelas abertas (titulo) e processos do app/motor
    Get-Process | Where-Object { $_.MainWindowTitle } | Select-Object ProcessName, Id, MainWindowTitle |
        Format-Table -AutoSize | Out-File (Join-Path $ev "$nome.txt") -Encoding utf8
    Get-CimInstance Win32_Process -Filter "Name='python.exe' or Name='Reunioes.exe' or Name='uv.exe' or Name='msedgewebview2.exe'" |
        Select-Object ProcessId, Name, CommandLine | Format-List | Out-String -Width 600 | Out-File (Join-Path $ev "$nome.txt") -Append -Encoding utf8
    netstat -ano | Select-String 'LISTENING' | Select-String ':92' | Out-File (Join-Path $ev "$nome.txt") -Append -Encoding utf8
}

switch -Wildcard ($Acao) {
    'antes' {
        $arq = Join-Path $ev 'maquina.txt'
        Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version, OSArchitecture, TotalVisibleMemorySize | Format-List | Out-File $arq -Encoding utf8
        Get-CimInstance Win32_VideoController | Select-Object Name | Format-Table | Out-File $arq -Append -Encoding utf8
        "WebView2: " + (Get-ItemProperty 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}' -ErrorAction SilentlyContinue).pv | Out-File $arq -Append -Encoding utf8
        Audio $arq
    }
    'audio-depois' { Audio (Join-Path $ev 'maquina-audio-depois.txt') }
    'tela-*' { Tela $Acao }
    'coletar' {
        $dest = Join-Path $ev 'logs'
        New-Item -ItemType Directory -Force $dest | Out-Null
        $fontes = @{
            app        = "$env:APPDATA\Reunioes"
            local      = "$env:LOCALAPPDATA\Reunioes-app"
            instalado  = "$env:LOCALAPPDATA\Reunioes"
            motor      = "$env:LOCALAPPDATA\Reunioes-motor"
            gravacoes  = [Environment]::GetFolderPath('MyDocuments') + '\Reuniões'
        }
        $lista = Join-Path $ev 'arquivos.txt'
        foreach ($k in $fontes.Keys) {
            $f = $fontes[$k]
            "=== $k ($f): existe=$(Test-Path $f)" | Out-File $lista -Append -Encoding utf8
            if (-not (Test-Path $f)) { continue }
            # o motor tem milhares de arquivos: lista so o primeiro nivel dele
            $itens = if ($k -eq 'motor') { Get-ChildItem $f -Force } else { Get-ChildItem $f -Recurse -Force -File -ErrorAction SilentlyContinue | Where-Object { $_.FullName -notlike '*\webview\*' -and $_.FullName -notlike '*\packages\*' } }
            $itens | Select-Object @{n='KB';e={[math]::Round($_.Length/1kb,1)}}, LastWriteTime, FullName | Format-Table -AutoSize | Out-String -Width 400 | Out-File $lista -Append -Encoding utf8
            $copiar = if ($k -eq 'motor') { Get-ChildItem $f -File -Filter *.log -ErrorAction SilentlyContinue; Get-ChildItem $f -File -Filter *.json -ErrorAction SilentlyContinue } else { Get-ChildItem $f -Recurse -File -Include *.log, *.json, *.txt, *.gravar -ErrorAction SilentlyContinue | Where-Object { $_.FullName -notlike '*\webview\*' -and $_.FullName -notlike '*\packages\*' } }
            foreach ($c in $copiar) { Copy-Item $c.FullName (Join-Path $dest "$k-$($c.Directory.Name)-$($c.Name)") -Force -ErrorAction SilentlyContinue }
        }
        # erros do .NET / de aplicativo no log do Windows (app que caiu sem mostrar nada)
        Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Level = 1, 2, 3; StartTime = (Get-Date).AddHours(-3) } -ErrorAction SilentlyContinue |
            Where-Object { $_.Message -match 'Reunioes|python|uv\.exe|WebView' } |
            Select-Object TimeCreated, ProviderName, Id, Message | Format-List | Out-String -Width 400 | Out-File (Join-Path $ev 'eventos-windows.txt') -Encoding utf8
        Tela 'tela-final'
    }
}
