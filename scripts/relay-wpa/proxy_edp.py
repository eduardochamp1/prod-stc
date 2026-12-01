#!/usr/bin/env python3
"""
proxy_edp.py: proxy HTTPS mínimo (método CONNECT) que só deixa passar
conexões para os hosts listados em relay_hosts.txt (padrão: os da EDP).

Roda numa máquina cuja saída para a internet a EDP aceita (rede da Engelmig,
ou um computador com a VPN conectada) e é exposto à VM por um túnel SSH
reverso (ssh -R). Escuta apenas em 127.0.0.1, então não fica acessível pela
rede local. Só usa a biblioteca padrão do Python (3.8 ou superior).

Uso: python proxy_edp.py
"""
import asyncio
import datetime
import os
import re

PORTA = 18128

# 01/12/2026: relay generico. Os hosts liberados saem do codigo e vao para
# relay_hosts.txt (mesma pasta), recarregado sozinho quando o arquivo muda. Formatos:
#   host.exemplo.com  (porta 443) | host.exemplo.com:8443 | *.exemplo.com
# "*" sozinho e recusado. Sem o arquivo, so os dois hosts da EDP.
ARQ_HOSTS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "relay_hosts.txt")
PADRAO = ["edp-wpa-web-api.azurewebsites.net", "edp-wpa-po.azurewebsites.net"]
_liberados = []   # itens (host, porta, curinga)
_visto = None     # mtime do arquivo na ultima leitura


def log(msg):
    print(f"{datetime.datetime.now():%Y-%m-%d %H:%M:%S} {msg}", flush=True)


def carregar_hosts():
    global _liberados, _visto
    try:
        mtime = os.path.getmtime(ARQ_HOSTS)
        linhas = None
    except OSError:
        mtime, linhas = -1, PADRAO
        if _visto == mtime:
            return
        log(f"AVISO {ARQ_HOSTS} nao existe: usando so os hosts da EDP")
    if _visto == mtime:
        return
    _visto = mtime
    if linhas is None:
        with open(ARQ_HOSTS, encoding="utf-8") as f:
            linhas = f.read().splitlines()
    lista = []
    for linha in linhas:
        t = linha.split("#", 1)[0].strip().lower()
        if not t:
            continue
        nome, _, p = t.rpartition(":") if ":" in t else (t, "", "443")
        if ":" in t:
            if not p.isdigit() or not 1 <= int(p) <= 65535:
                log(f"IGNORADO (porta invalida) {t}")
                continue
        else:
            nome = t
        curinga = nome.startswith("*.")
        if curinga:
            nome = nome[2:]
        if not re.fullmatch(r"[a-z0-9]([a-z0-9.-]*[a-z0-9])?", nome) or (curinga and "." not in nome):
            log(f"IGNORADO (host invalido ou curinga largo demais) {t}")
            continue
        lista.append((nome, int(p), curinga))
    _liberados = lista
    log("hosts liberados ({}): {}".format(len(lista), ", ".join(
        f"{'*.' if c else ''}{h}:{p}" for h, p, c in lista)))


def permitido(host, porta):
    carregar_hosts()
    if not porta.isdigit():
        return False
    for h, p, curinga in _liberados:
        if p == int(porta) and (host.endswith("." + h) if curinga else host == h):
            return True
    return False


async def bombear(origem, destino):
    """Copia bytes de um lado do túnel para o outro até alguém fechar."""
    try:
        while dados := await origem.read(65536):
            destino.write(dados)
            await destino.drain()
    except OSError:
        pass
    finally:
        destino.close()


async def atender(cliente_r, cliente_w):
    try:
        linha = (await cliente_r.readline()).decode("latin-1").strip()
        metodo, alvo, _ = linha.split(" ", 2)
        while (await cliente_r.readline()) not in (b"\r\n", b"\n", b""):
            pass  # descarta os cabeçalhos da requisição CONNECT

        host, _, porta = alvo.rpartition(":")
        host = host.lower()
        if metodo.upper() != "CONNECT" or not permitido(host, porta):
            log(f"RECUSADO {metodo} {alvo}")
            cliente_w.write(b"HTTP/1.1 403 Forbidden\r\n\r\n")
            await cliente_w.drain()
            cliente_w.close()
            return

        try:
            remoto_r, remoto_w = await asyncio.wait_for(
                asyncio.open_connection(host, int(porta)), timeout=15)
        except (OSError, asyncio.TimeoutError) as erro:
            # esta máquina não alcança a EDP (VPN caída, DNS, rede)
            log(f"SEM ROTA {host}: {type(erro).__name__}: {erro}")
            cliente_w.write(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
            await cliente_w.drain()
            cliente_w.close()
            return
        cliente_w.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        await cliente_w.drain()
        log(f"OK {host}")
        await asyncio.gather(bombear(cliente_r, remoto_w),
                             bombear(remoto_r, cliente_w))
    except Exception as erro:
        log(f"ERRO {type(erro).__name__}: {erro}")
        cliente_w.close()


async def main():
    servidor = await asyncio.start_server(atender, "127.0.0.1", PORTA)
    log(f"proxy em 127.0.0.1:{PORTA} (hosts liberados lidos de {ARQ_HOSTS})")
    carregar_hosts()
    async with servidor:
        await servidor.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
