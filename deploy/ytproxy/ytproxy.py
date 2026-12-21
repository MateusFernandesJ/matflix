#!/usr/bin/env python3
"""Minimal HTTP CONNECT proxy used by yt-dlp/Innertube on kora."""
import asyncio
import sys
import urllib.parse


async def pipe(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        while True:
            data = await reader.read(65536)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except Exception:
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        line = await reader.readline()
        if not line:
            writer.close()
            return
        method, target, _ = line.decode("latin1").split(" ", 2)
        headers = []
        while True:
            header = await reader.readline()
            if header in (b"\r\n", b"\n", b""):
                break
            headers.append(header)
        if method.upper() == "CONNECT":
            host, port = target.rsplit(":", 1)
            remote_r, remote_w = await asyncio.open_connection(host, int(port))
            writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            await writer.drain()
            await asyncio.gather(pipe(reader, remote_w), pipe(remote_r, writer))
        else:
            url = urllib.parse.urlsplit(target)
            remote_r, remote_w = await asyncio.open_connection(url.hostname, url.port or 80)
            path = url.path or "/"
            if url.query:
                path += "?" + url.query
            remote_w.write(f"{method} {path} HTTP/1.1\r\n".encode("latin1"))
            for header in headers:
                remote_w.write(header)
            remote_w.write(b"\r\n")
            await remote_w.drain()
            await asyncio.gather(pipe(reader, remote_w), pipe(remote_r, writer))
    except Exception:
        try:
            writer.close()
        except Exception:
            pass


async def main() -> None:
    server = await asyncio.start_server(handle, "127.0.0.1", int(sys.argv[1]))
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
