# proxy_edp.ps1: mesma coisa que o proxy_edp.py, para desktop Windows SEM Python.
# Proxy HTTPS minimo (metodo CONNECT) que so deixa passar conexoes para os hosts
# da EDP em $Permitidos. Escuta so em 127.0.0.1; chega na VM por tunel SSH
# reverso (ssh -R). Roda no Windows PowerShell 5.1 que ja vem no Windows.
#
# 24/10/2026: criado porque o desktop do relay nao tinha Python ("py nao e
# reconhecido"). So ASCII neste arquivo: o PowerShell 5.1 le .ps1 sem BOM como ANSI.
#
# 01/12/2026: relay generico para a VM. A lista de hosts liberados saiu do codigo
# e foi para relay_hosts.txt (mesma pasta): qualquer projeto da VM usa este relay,
# e liberar um host novo e uma linha no arquivo, sem reiniciar o proxy (ele
# recarrega o arquivo sozinho quando ele muda). Porta 3128 -> 18128, longe da
# faixa comum de proxy (3128/8080). O controle de destino continua aqui, no PC:
# a VM nao consegue liberar host nenhum.
#
# Uso: powershell -NoProfile -ExecutionPolicy Bypass -File proxy_edp.ps1
# Parar: Ctrl+C

$Porta = 18128
$ArqHosts = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'relay_hosts.txt'
# Se o arquivo nao existir, o relay nao pode ficar sem a EDP: usa estes dois.
$PadraoHosts = @('edp-wpa-po.azurewebsites.net', 'edp-wpa-web-api.azurewebsites.net')

function Log($msg) { Write-Host ('{0:yyyy-MM-dd HH:mm:ss} {1}' -f (Get-Date), $msg) }

# Lista liberada: cada item e @{ host; porta; curinga }. Formatos do arquivo:
#   host.exemplo.com          -> porta 443
#   host.exemplo.com:8443     -> porta 8443
#   *.exemplo.com             -> qualquer subdominio de exemplo.com (nao o dominio puro)
# "*" sozinho e recusado: relay aberto tem que ser decisao explicita, nao acidente.
$script:Liberados = @()
$script:HostsVistoEm = [datetime]::MinValue

function CarregarHosts {
    $lista = @()
    $origem = $PadraoHosts
    if (Test-Path $ArqHosts) {
        $mtime = (Get-Item $ArqHosts).LastWriteTime
        if ($mtime -eq $script:HostsVistoEm) { return }
        $script:HostsVistoEm = $mtime
        $origem = Get-Content $ArqHosts
    } elseif ($script:HostsVistoEm -eq [datetime]::MaxValue) {
        return
    } else {
        $script:HostsVistoEm = [datetime]::MaxValue
        Log "AVISO $ArqHosts nao existe: usando so os hosts da EDP"
    }
    foreach ($linha in $origem) {
        $t = (($linha -split '#')[0]).Trim().ToLower()
        if (-not $t) { continue }
        $porta = 443
        $nome = $t
        $i = $t.LastIndexOf(':')
        if ($i -gt 0) {
            $p = 0
            if (-not [int]::TryParse($t.Substring($i + 1), [ref]$p) -or $p -lt 1 -or $p -gt 65535) { Log "IGNORADO (porta invalida) $t"; continue }
            $porta = $p; $nome = $t.Substring(0, $i)
        }
        $curinga = $false
        if ($nome.StartsWith('*.')) { $curinga = $true; $nome = $nome.Substring(2) }
        if ($nome -notmatch '^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$' -or ($curinga -and $nome -notmatch '\.')) { Log "IGNORADO (host invalido ou curinga largo demais) $t"; continue }
        $lista += @{ host = $nome; porta = $porta; curinga = $curinga }
    }
    $script:Liberados = $lista
    Log ("hosts liberados ({0}): {1}" -f $lista.Count, (($lista | ForEach-Object { ($(if ($_.curinga) { '*.' } else { '' }) + $_.host + ':' + $_.porta) }) -join ', '))
}

function Permitido($hostAlvo, $portaAlvo) {
    CarregarHosts
    $p = 0
    if (-not [int]::TryParse($portaAlvo, [ref]$p)) { return $false }
    foreach ($e in $script:Liberados) {
        if ($e.porta -ne $p) { continue }
        if ($e.curinga) { if ($hostAlvo.EndsWith('.' + $e.host)) { return $true } }
        elseif ($hostAlvo -eq $e.host) { return $true }
    }
    return $false
}

function Enviar($stream, $texto) {
    $b = [System.Text.Encoding]::ASCII.GetBytes($texto)
    $stream.Write($b, 0, $b.Length)
}

# Pares de conexao em uso; fechados quando um dos lados termina.
$ativos = New-Object System.Collections.ArrayList

function Limpar {
    foreach ($a in @($ativos)) {
        if ($a.ida.IsCompleted -or $a.volta.IsCompleted) {
            $a.cliente.Close(); $a.remoto.Close()
            $ativos.Remove($a)
        }
    }
}

function Atender($cliente) {
    $s = $cliente.GetStream()
    $s.ReadTimeout = 5000

    # Le o cabecalho byte a byte ate a linha em branco, sem consumir nada alem dele.
    $um = New-Object byte[] 1
    $sb = New-Object System.Text.StringBuilder
    while (-not $sb.ToString().EndsWith("`r`n`r`n")) {
        if ($s.Read($um, 0, 1) -le 0) { throw 'cliente fechou antes do cabecalho' }
        [void]$sb.Append([char]$um[0])
        if ($sb.Length -gt 8192) { throw 'cabecalho grande demais' }
    }
    $linha = ($sb.ToString() -split "`r`n")[0]
    $partes = $linha -split ' '
    $metodo = $partes[0]
    $alvo = $partes[1]
    $i = $alvo.LastIndexOf(':')
    $hostAlvo = if ($i -gt 0) { $alvo.Substring(0, $i).ToLower() } else { '' }
    $portaAlvo = if ($i -gt 0) { $alvo.Substring($i + 1) } else { '' }

    if ($metodo -ne 'CONNECT' -or -not (Permitido $hostAlvo $portaAlvo)) {
        Log "RECUSADO $metodo $alvo"
        Enviar $s "HTTP/1.1 403 Forbidden`r`n`r`n"
        $cliente.Close()
        return
    }

    $remoto = New-Object System.Net.Sockets.TcpClient
    try {
        if (-not $remoto.ConnectAsync($hostAlvo, [int]$portaAlvo).Wait(15000)) { throw "sem conexao em 15s" }
    } catch {
        # Esta maquina nao alcanca a EDP (VPN caida, DNS, rede): 502, como o proxy_edp.py.
        # Na VM vira WPA_PROXY_SEM_ROTA, diferente de proxy parado (INDISPONIVEL).
        $remoto.Close()
        Log "SEM ROTA $hostAlvo : $($_.Exception.GetBaseException().Message)"
        Enviar $s "HTTP/1.1 502 Bad Gateway`r`n`r`n"
        $cliente.Close()
        return
    }
    Enviar $s "HTTP/1.1 200 Connection Established`r`n`r`n"
    $s.ReadTimeout = -1
    $r = $remoto.GetStream()
    [void]$ativos.Add(@{ cliente = $cliente; remoto = $remoto; ida = $s.CopyToAsync($r); volta = $r.CopyToAsync($s) })
    Log "OK $hostAlvo"
}

$listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $Porta)
$listener.Start()
Log "proxy em 127.0.0.1:$Porta (hosts liberados lidos de $ArqHosts)"
CarregarHosts
try {
    $aceite = $listener.AcceptTcpClientAsync()
    while ($true) {
        # Espera em fatias de 1 s: deixa o Ctrl+C funcionar e limpa conexoes encerradas.
        if ($aceite.Wait(1000)) {
            $cliente = $aceite.Result
            $aceite = $listener.AcceptTcpClientAsync()
            try { Atender $cliente } catch {
                Log "ERRO $($_.Exception.GetBaseException().Message)"
                $cliente.Close()
            }
        }
        Limpar
    }
} finally {
    $listener.Stop()
}
