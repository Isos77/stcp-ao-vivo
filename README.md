# STCP ao vivo

Mapa dos autocarros da STCP e da UNIR em tempo real, com chegadas por paragem, e do Metro do Porto e dos comboios da CP pelo horário. Projeto não oficial, sem ligação aos operadores.

Na UNIR, nem todos os autocarros enviam sempre a localização, sobretudo em Gaia e Espinho. A CP não publica posições: são estimadas pelo horário e pelos atrasos comunicados, quando os há, e só para comboios que servem a zona do Porto. O Metro não publica tempo real: posições e partidas são calculadas pelo horário oficial, e desaparecem quando este caduca.

Mostra também os postos de carregamento de veículos elétricos de todo o país (Mobi.E, Tesla e Continente), com as tomadas livres e as tarifas publicadas pelos operadores.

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
| GO Hub da TML (`go.tmlmobilidade.pt`, CC BY 4.0) | UNIR: posições, previsões de chegada, linhas, paragens e percursos (API não documentada, pode mudar) |
| Site do Metro do Porto | Horários (GTFS) e estado das linhas, lido da página inicial |
| GTFS da CP, com traçados de [cp-gtfs-enhanced](https://github.com/joaodcp/cp-gtfs-enhanced) (OpenStreetMap) | Linhas, estações e horários dos comboios |
| `rt.gtfs.baguette.pirnet.si` | Atrasos da CP (feed comunitário, não oficial) |
| [carregadores-portugal-dados](https://github.com/awik-git/carregadores-portugal-dados) | Postos de carregamento: cópia compacta dos dados da Mobi.E no Ponto de Acesso Nacional |
| `pgm.mobie.pt/integration/nap/evActualStatus` | Estado das tomadas, só quando a cópia falha (38 MB) |
| OpenFreeMap / OpenStreetMap | Mapa de base |

## Estrutura

- `scripts/build-data.js`: converte os horários em `public/data.json`, `data-unir.json`, `data-metro.json`, `data-cp.json` e `data-ev.json`.
- `server.js`: serve a app e consulta as APIs, com cache de 4 a 20 segundos nos dados ao vivo.
- `public/`: interface, com MapLibre carregado do unpkg.

Por omissão, o servidor só aceita ligações deste computador. `HOST` e `PORT` alteram isso.

## Instalar no Umbrel

Este repositório é também uma loja comunitária do umbrelOS (`umbrel-app-store.yml`). Na App Store do Umbrel, abre o menu das lojas comunitárias, adiciona o endereço deste repositório e instala "STCP ao vivo".

A imagem Docker é construída pelo GitHub Actions. Para lançar uma versão, muda o número em três sítios: `package.json`, `stcp-ao-vivo/umbrel-app.yml` e `stcp-ao-vivo/docker-compose.yml`.

No Umbrel, linhas e paragens atualizam-se sozinhas todos os dias (`REFRESH_HOURS`).
