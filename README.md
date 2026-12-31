<div align="center">
  <img src="https://raw.githubusercontent.com/Gryt-chat/client/main/public/logo.svg" width="80" alt="Gryt logo" />
  <h1>Gryt Signaling Server</h1>
  <p>Node.js signalling server for <a href="https://github.com/Gryt-chat/gryt">Gryt</a>, the voice, video and text chat platform.<br />Handles WebRTC signalling, rooms, text chat and file uploads.</p>
  <p>
    <a href="https://github.com/Gryt-chat/server/releases/latest"><img src="https://img.shields.io/github/v/release/Gryt-chat/server?style=flat-square&label=release&color=968FF8&cacheSeconds=3600" alt="GitHub Release" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-PolyForm%20Noncommercial-968FF8?style=flat-square" alt="License: PolyForm Noncommercial 1.0.0" /></a>
    <a href="https://docs.gryt.chat"><img src="https://img.shields.io/badge/docs-docs.gryt.chat-968FF8?style=flat-square" alt="Docs" /></a>
    <a href="https://ghcr.io/gryt-chat/server"><img src="https://img.shields.io/badge/docker-ghcr.io-968FF8?style=flat-square&logo=docker&logoColor=white" alt="Docker" /></a>
  </p>
</div>

<br />

## Docker

```bash
docker pull ghcr.io/gryt-chat/server:latest
docker run -p 5000:5000 --env-file .env ghcr.io/gryt-chat/server:latest
```

Browse tags at [ghcr.io/gryt-chat/server](https://github.com/Gryt-chat/server/pkgs/container/server).

## Quick start (development)

```bash
yarn install
cp example.env .env
yarn dev
```

Starts on **http://localhost:5000**.

## Documentation

Full docs at **[docs.gryt.chat/docs/host/server](https://docs.gryt.chat/docs/host/server)**:

- [API Reference](https://docs.gryt.chat/docs/build/server-api) — WebSocket events, REST endpoints, data structures
- [Rate Limiting](https://docs.gryt.chat/docs/host/rate-limiting) — score-based system, configuration
- [Multi-Server](https://docs.gryt.chat/docs/host/multi-server) — server isolation, room IDs
- [Deployment](https://docs.gryt.chat/docs/host) — Docker Compose, Kubernetes

## Issues

Please report bugs and request features in the [main Gryt repository](https://github.com/Gryt-chat/gryt/issues).

## Sponsors

What sponsoring pays for, the tiers, and everyone who has sponsored:
[gryt.chat/sponsors](https://gryt.chat/sponsors). To sponsor:
[GitHub Sponsors](https://github.com/sponsors/Gryt-chat).

The list itself lives in the [Gryt README](https://github.com/Gryt-chat/gryt#sponsors),
in one place rather than ten, so it cannot fall out of step across repositories.

## License

[PolyForm Noncommercial 1.0.0](LICENSE) — Part of [Gryt](https://github.com/Gryt-chat/gryt)

Free for personal and other noncommercial use. Making money with it needs a commercial licence. See [licensing](https://docs.gryt.chat/docs/about/licensing).
