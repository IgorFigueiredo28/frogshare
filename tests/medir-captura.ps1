<#
  Mede quanto cada captura da tela custa ao jogo e quantos fps a transmissão manda (FrogShare 1.8.4).
  O passo a passo está em tests\README.md, em "Medir com um jogo de verdade".

  Uso, num PowerShell comum (não precisa ser administrador), com o jogo aberto:
    powershell -ExecutionPolicy Bypass -File tests\medir-captura.ps1 -Jogo "League of Legends.exe" -PresentMon "$env:USERPROFILE\Downloads\PresentMon-2.3.0-x64.exe"

  São 8 medições de cerca de 1,5 min: jogo sozinho, captura antiga, captura direta e a captura de hoje
  deste PC, duas vezes cada, em ordem trocada. Tudo fica neste PC: o FrogShare de teste e quem assiste
  falam com um servidor local, e os resultados ficam em tests\resultados (fora do Git).
  -Tela 1: mede a segunda tela, se o jogo estiver nela.
  -Ensaio: confere o roteiro sem jogo, sem PresentMon e sem capturar a tela (cartão de teste no lugar).
#>
param(
  [string]$Jogo = '',
  [string]$PresentMon = '',
  [int]$Tela = 0,
  [switch]$Ensaio
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$electron = Join-Path $repo 'node_modules\electron\dist\electron.exe'
$out = Join-Path $PSScriptRoot ('resultados\captura-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
$manifesto = Join-Path $out 'manifesto.jsonl'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$ordem = @('S0', 'antiga', 'direta', 'chromium', 'direta', 'antiga', 'chromium', 'S0')
$textos = @{
  'S0'       = 'Jogo sozinho. Nada do FrogShare de teste aberto.'
  'antiga'   = 'Transmitindo a tela com a captura antiga (a de quem tem Windows 10).'
  'direta'   = 'Transmitindo a tela com a captura direta (a nova).'
  'chromium' = 'Transmitindo a tela com a captura de hoje deste PC.'
}
# Seconds before PresentMon starts measuring (time to click Yes and go back to the game), then measured
$preparo = 25
$medido = 60
if ($Ensaio) { $preparo = 4; $medido = 12 }

function Registrar($obj) {
  [System.IO.File]::AppendAllText($manifesto, ($obj | ConvertTo-Json -Compress -Depth 5) + "`n", $utf8)
}
function Fechar-Medidor {
  Get-CimInstance Win32_Process -Filter "Name='electron.exe'" |
    Where-Object { $_.CommandLine -like '*medir-captura.js*' } |
    ForEach-Object { try { & taskkill /PID $_.ProcessId /T /F 2>&1 | Out-Null } catch {} }
}

# ---- Conferências antes de começar ----
if (-not (Test-Path $electron)) { throw 'Falta o node_modules do projeto: rode "npm install" na pasta do projeto.' }
if (-not $Ensaio) {
  if (-not $Jogo) { throw 'Diga o executável do jogo: -Jogo "nome.exe" (veja o passo a passo em tests\README.md).' }
  if (-not $PresentMon -or -not (Test-Path $PresentMon)) { throw "Indique o PresentMon: -PresentMon `"C:\caminho\PresentMon.exe`"" }
  $ajuda = (& $PresentMon --help 2>&1 | Out-String)
  foreach ($op in '--process_name', '--output_file', '--delay', '--timed', '--terminate_after_timed') {
    if ($ajuda -notmatch [regex]::Escape($op)) { throw "Este PresentMon não tem a opção $op. Me mande a saída de: `"$PresentMon`" --help" }
  }
  $v1 = $ajuda -match '--v1_metrics'
  $semConsole = $ajuda -match '--no_console_stats'
  $nomeJogo = [System.IO.Path]::GetFileNameWithoutExtension($Jogo)
  if (-not (Get-Process -Name $nomeJogo -ErrorAction SilentlyContinue)) { throw "O jogo ($Jogo) não está aberto. Abra o jogo e rode de novo." }
  if (Get-Process -Name FrogShare -ErrorAction SilentlyContinue) {
    Write-Host 'Feche o FrogShare instalado antes de medir (ícone perto do relógio > Sair). Ele pesaria nas medições.' -ForegroundColor Yellow
    Read-Host 'Aperte Enter quando ele estiver fechado' | Out-Null
  }
}
New-Item -ItemType Directory -Force -Path $out | Out-Null

# ---- Servidor local, numa porta livre ----
$porta = 3061..3080 | Where-Object { -not (Get-NetTCPConnection -LocalPort $_ -State Listen -ErrorAction SilentlyContinue) } | Select-Object -First 1
if (-not $porta) { throw 'Nenhuma porta livre entre 3061 e 3080.' }
$base = "http://127.0.0.1:$porta"
$env:PORT = "$porta"
$servidor = Start-Process -FilePath 'node' -ArgumentList 'server/index.js' -WorkingDirectory $repo -WindowStyle Hidden -PassThru
Remove-Item Env:PORT -ErrorAction SilentlyContinue
$noAr = $false
for ($k = 0; $k -lt 40 -and -not $noAr; $k++) {
  try { Invoke-WebRequest -UseBasicParsing -Uri "$base/" -TimeoutSec 2 | Out-Null; $noAr = $true } catch { Start-Sleep -Milliseconds 500 }
}
if (-not $noAr) { try { Stop-Process -Id $servidor.Id -Force } catch {}; throw 'O servidor local não subiu.' }

try {
  $total = $ordem.Count
  Write-Host ''
  Write-Host "Medição das capturas: $total medições de cerca de 1,5 min" -ForegroundColor Green
  if (-not $Ensaio) {
    Write-Host "Jogo medido: $Jogo   Resultados: $out"
    Write-Host 'Durante cada medição: no jogo, fique parado no mesmo lugar, olhando para o mesmo ponto.'
  }
  Write-Host ''

  for ($i = 1; $i -le $total; $i++) {
    $nome = $ordem[$i - 1]
    Write-Host ('=' * 70)
    Write-Host "Medição $i de $total : $($textos[$nome])" -ForegroundColor Cyan
    Fechar-Medidor
    $log = $null; $parar = $null; $medidor = $null
    if ($nome -ne 'S0') {
      $log = Join-Path $out ('{0:D2}-{1}-app.jsonl' -f $i, $nome)
      $parar = Join-Path $out ('{0:D2}-parar' -f $i)
      $argumentos = @('tests/medir-captura.js', "--modo=$nome", "--base=$base", "--log=`"$log`"", "--parar=`"$parar`"", "--tela=$Tela")
      if ($Ensaio) { $argumentos += '--ensaio' }
      $medidor = Start-Process -FilePath $electron -ArgumentList $argumentos -WorkingDirectory $repo -WindowStyle Hidden -PassThru
      # Live, and the test viewer already sees the picture
      $limite = (Get-Date).AddSeconds(90)
      $pronto = $false
      while ((Get-Date) -lt $limite) {
        if (Test-Path $log) {
          $texto = [System.IO.File]::ReadAllText($log)
          if ($texto -match '"evento":"ao-vivo"') { $pronto = $true; break }
          if ($texto -match '"evento":"erro"') { break }
        }
        if ($medidor.HasExited) { break }
        Start-Sleep -Milliseconds 500
      }
      if (-not $pronto) {
        $erro = 'o FrogShare de teste não respondeu'
        if (Test-Path $log) { $erro = [System.IO.File]::ReadAllLines($log) | Select-Object -Last 1 }
        Write-Host "  O FrogShare de teste não entrou ao vivo: $erro" -ForegroundColor Red
        Fechar-Medidor
        Registrar ([ordered]@{ run = $i; cenario = $nome; erro = "$erro"; log = (Split-Path $log -Leaf); ensaio = [bool]$Ensaio })
        continue
      }
      Write-Host '  O FrogShare de teste está transmitindo (escondido), com um espectador de teste.'
    }

    $csv = Join-Path $out ('{0:D2}-{1}-presentmon.csv' -f $i, $nome)
    $inicio = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
    if (-not $Ensaio) {
      $pm = @('--process_name', "`"$Jogo`"", '--output_file', "`"$csv`"", '--delay', "$preparo", '--timed', "$medido", '--terminate_after_timed')
      if ($semConsole) { $pm += '--no_console_stats' }
      if ($v1) { $pm += '--v1_metrics' }
      Write-Host '  >> Clique em SIM no aviso do Windows (o PresentMon precisa de administrador).' -ForegroundColor Yellow
      Start-Process -FilePath $PresentMon -ArgumentList $pm -Verb RunAs -WindowStyle Minimized | Out-Null
      Write-Host '  >> VOLTE PARA O JOGO AGORA (Alt+Tab) e fique parado. Volte aqui em 1,5 minuto.' -ForegroundColor Green
    }
    $espera = $preparo + $medido + 5
    for ($s = $espera; $s -gt 0; $s--) {
      Write-Progress -Activity "Medição $i de $total ($nome)" -Status "$s s restantes" -PercentComplete ((($espera - $s) * 100) / $espera)
      Start-Sleep -Seconds 1
    }
    Write-Progress -Activity 'Medição' -Completed
    if ($medidor) {
      New-Item -ItemType File -Force -Path $parar | Out-Null
      if (-not $medidor.WaitForExit(20000)) { Fechar-Medidor }
    }
    Registrar ([ordered]@{
      run = $i; cenario = $nome; inicio = $inicio
      medidoDe = $inicio + ($preparo * 1000) + 3000; medidoAte = $inicio + (($preparo + $medido) * 1000)
      presentmon = $(if ($Ensaio) { $null } else { Split-Path $csv -Leaf })
      log = $(if ($log) { Split-Path $log -Leaf } else { $null }); ensaio = [bool]$Ensaio
    })
    if (-not $Ensaio -and -not (Test-Path $csv)) { Write-Host '  ATENÇÃO: o PresentMon não gerou o arquivo desta medição (o aviso de administrador foi aceito?).' -ForegroundColor Red }
    Write-Host "  Medição $i concluída." -ForegroundColor Green
    if (-not $Ensaio -and $i -lt $total) { Read-Host 'Aperte Enter para a próxima medição' | Out-Null }
  }
} finally {
  Fechar-Medidor
  try { Stop-Process -Id $servidor.Id -Force } catch {}
}

Write-Host ''
& node (Join-Path $PSScriptRoot 'medir-captura-analise.js') $out
Write-Host ''
Write-Host "Pronto. O relatório está em $out\relatorio.md. Me avise que eu leio." -ForegroundColor Green
