# STCP ao vivo

Mapa dos autocarros da STCP em tempo real, com chegadas por paragem. Projeto não oficial, sem ligação à STCP.

## Usar

Requer Node 20 ou superior. Não há dependências para instalar.

```
npm run data    # descarrega paragens, linhas e percursos
npm start       # abre em http://localhost:5178
```

Volta a correr `npm run data` quando a STCP mudar linhas ou paragens.

## Fontes

| Fonte | Uso |
|---|---|
| `stcp.pt/api/network/vehicles` | Posição dos autocarros, a cada 10 segundos (API não documentada, pode mudar) |
| FIWARE do Porto Digital | Número de frota, e posições de reserva (uma vez por minuto) |
| `stcp.pt/api/stops/{id}/realtime` | Chegadas por paragem (API não documentada, pode mudar) |
| GTFS da STCP, Dados Abertos do Porto (CC0) | Paragens, linhas e percursos |
| OpenFreeMap / OpenStreetMap | Mapa de base |

## Estrutura

- `scripts/build-data.js`: converte o GTFS em `public/data.json`.
- `server.js`: serve a app e consulta as APIs, com cache de 4 a 20 segundos.
- `public/`: interface, com MapLibre carregado do unpkg.

Por omissão, o servidor só aceita ligações deste computador. `HOST` e `PORT` alteram isso.

## Instalar no Umbrel

Este repositório é também uma loja comunitária do umbrelOS (`umbrel-app-store.yml`). Na App Store do Umbrel, abre o menu das lojas comunitárias, adiciona o endereço deste repositório e instala "STCP ao vivo".

A imagem Docker é construída pelo GitHub Actions. Para lançar uma versão, muda o número em três sítios: `package.json`, `stcp-ao-vivo/umbrel-app.yml` e `stcp-ao-vivo/docker-compose.yml`.

No Umbrel, linhas e paragens atualizam-se sozinhas todos os dias (`REFRESH_HOURS`).
