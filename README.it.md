<p align="center"><img src="docs/logo.svg" alt="LighterDeck" width="420"></p>

<p align="center">
  <a href="https://lighterdeck.xyz"><img src="https://img.shields.io/badge/provalo-lighterdeck.xyz-2bd9a4?style=flat-square&labelColor=0f141b" alt="provalo: lighterdeck.xyz"></a>
  <a href="https://github.com/telcoray/LighterDeck/releases/latest"><img src="https://img.shields.io/github/v/release/telcoray/LighterDeck?style=flat-square&labelColor=0f141b&color=3c6296&label=release" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/telcoray/LighterDeck?style=flat-square&labelColor=0f141b&color=3c6296" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/engine-Go-00add8?style=flat-square&labelColor=0f141b" alt="Order engine in Go">
  <img src="https://img.shields.io/badge/lingue-EN%20%C2%B7%20IT%20%C2%B7%20%E4%B8%AD%E6%96%87%20%C2%B7%20%ED%95%9C%EA%B5%AD%EC%96%B4-8eabd0?style=flat-square&labelColor=0f141b" alt="English, Italiano, 中文, 한국어">
</p>

# LighterDeck

Terminale di trading per i perpetual di Lighter (lighter.xyz), su Lighter Core e Lighter Robinhood, con automazioni lato server.

**Provalo su [lighterdeck.xyz](https://lighterdeck.xyz)**: grafici, calendario per mercato, funding e paper trading sui prezzi veri di Lighter, senza account. Per il trading reale collega lì un'API key di Lighter (resta nel tuo browser, che firma gli ordini) o avvia una tua copia (sotto).

<p align="center"><a href="https://lighterdeck.xyz"><img src="docs/screenshots/trade.png" alt="La schermata Trade: quattro grafici e il ticket con SL e TP" width="100%"></a></p>
<p align="center">
  <img src="docs/screenshots/calendar.png" alt="Il calendario degli eventi che muovono ogni mercato" width="49%">
  <img src="docs/screenshots/markets.png" alt="Tutti i mercati con prezzo, volume, open interest e funding" width="49%">
</p>

[Read in English](README.md)

## Funzioni

- **Ordini avanzati**: TWAP, scale, Chase Limit, Iceberg, basket e ordini condizionati, eseguiti da un motore in Go accanto a Lighter
- **SL / TP nativi**: inviati con l'entrata, come prezzo o come distanza in % o $, con trailing stop e uscite scalari
- **Fino a quattro grafici**: ordini e alert da trascinare sul grafico, i tuoi eseguiti, entrata e liquidazione; indicatori, strumenti di disegno e grandi trade in Avanzato
- **Un calendario eventi per ogni mercato**: dati macro, report energetici, trimestrali, dividendi, scadenze delle opzioni e orari delle borse, e trade sulle uscite dei dati
- **Pair trading**: grafici dello spread con bande di z-score, entrambe le gambe in un clic
- **Paper trading**: la stessa schermata con soldi simulati sui prezzi veri, senza account
- **La chiave resta tua**: gli ordini sono firmati nel tuo browser e vanno dritti a Lighter

<details>
<summary><b>Tutte le funzioni</b></summary>

| Area | Cosa c'è |
| --- | --- |
| Grafici | 1, 2 o 4 grafici (affiancati o sovrapposti) nel tuo fuso orario, legenda OHLC, volumi, linee di entry, liquidazione, ordini aperti (SL/TP/limit, trascinabili per spostarli) e dello stop gestito che si muove sul grafico, prezzo mark, eventi macro, i tuoi fill (frecce di acquisto e vendita, dettagli al passaggio del mouse), alert di prezzo; ognuno si accende o spegne da **Elementi**. Click destro su un prezzo per un limit, SL/TP del ticket, SL/TP della posizione o un alert; click destro su una linea per annullare quell'ordine, togliere l'alert, fermare il trailing o chiudere la posizione. **Avanzato**, grafico per grafico, aggiunge gli indicatori (SMA, EMA, Bollinger, VWAP, RSI, MACD, ATR e Funding, con i tuoi pagamenti di funding), gli strumenti di disegno (trendline, linea orizzontale e verticale, rettangolo, Fibonacci, righello), i grandi trade e le liquidazioni come cerchi sulle candele, l'etichetta della posizione aperta sulla linea d'entrata con il PnL e le maniglie di TP / SL da trascinare, un crosshair (spento, normale o magnete) sincronizzato fra i grafici, e il prezzo di Binance Futures con lo spread da Lighter in punti base, letto direttamente dal tuo browser |
| Mercati | Prezzi live di tutti i perpetual, mark/index, funding (cliccandolo: tasso orario su settimana, mese e anno, conto alla rovescia, quanto paga la tua posizione e storico 24H/1W/1M/3M, con a fianco il funding di Binance Futures se vuoi), open interest, il funding delle ultime 6 ore (quante ore sopra lo 0,01% e quanto rende al giorno su $1.000 al lato che incassa) nella pagina Mercati (con le schede e le categorie del selettore dei mercati), order book con spread (entrambi i lati, solo bid o solo ask; size in coin o USD; raggruppamento dei prezzi per mercato), gli ultimi trade di Lighter in un pannello a sé (acquisti/vendite, size minima, solo liquidazioni), preferiti, selettore dei mercati con ricerca e categorie (si allarga trascinando il bordo o la colonna dei mercati); badge di contesto nella barra del mercato e su ogni grafico: un evento ad alto impatto entro un'ora, funding insolito (e se la tua posizione lo paga), la borsa del sottostante chiusa o in chiusura, la tua posizione vicina alla liquidazione |
| Ordini | Market e limit, e sotto **Avanzati**: ordini condizionati (un prezzo di attivazione, poi market o limit), TWAP (quello di Lighter, oppure passivo / medio / aggressivo con ordini limite gestiti dal motore), scale, Chase Limit e Iceberg (gestiti dal motore), Basket (ordini market su più mercati in un solo invio) e RFQ. Post-only, reduce-only, size in USD / quantità / % capitale / rischio $ allo stop con uno slider, la leva su una rotella tra Long e Short, Cross o Isolated. Un riepilogo con margine, commissioni, liquidazione stimata, slippage massimo (cliccalo per cambiarlo) e il risultato in $ al TP e allo SL; prezzo limite, SL, TP e trailing in anteprima sul grafico mentre compili il ticket; ordini e chiusure totali confermati con un secondo click, senza finestre |
| Protezione | SL/TP nativi inviati insieme all'entrata (OTO/OTOCO), ognuno come prezzo o come distanza in % del margine (leva compresa) o in $, eseguiti a market o come stop-limit; una distanza scritta resta fissa mentre il prezzo si muove; uscite scalari (da 2 a 5 livelli di take-profit, ognuno chiude la sua quota della posizione, stop a breakeven quando si esegue TP1); TP e SL nella tabella posizioni, da aggiungere o modificare lì; chiusura parziale 25/50/75/100%, reverse, leva e cross/isolated |
| Posizioni | Size con la sua unità, valore, margine con la leva, entry, mark, liquidazione, PnL in $ e in % del margine, funding da quando è aperta, TP / SL (una finestrella con valori pronti, uno slider e il risultato in $) e trailing SL; il nome del mercato apre il suo grafico. Una PnL card da condividere per posizioni, coppie e trade chiusi, in PNG o GIF animata |
| Pair trading | Grafici spread di un mercato diviso un altro (cerca "ETH/BTC", la tab **Spread** o **÷ Spread**), con bande dello z-score; la tab Spread ordina le coppie classiche da quella più tirata. Sul grafico spread il ticket compra un mercato e vende l'altro per lo stesso valore in dollari, controlla prima entrambe le gambe e, se la seconda fallisce, propone di chiudere la prima. La coppia compare come una riga sola (sue quantità, rapporto d'entrata e attuale, PnL combinato, funding, liquidazione più vicina), si chiude con un click e ha SL/TP sul rapporto. La legenda mostra l'hedge ratio β, la correlazione e l'half-life; Avanzato aggiunge un pannello dello z-score, e le gambe si possono pesare con β invece che 50/50 |
| Alert | Alert di prezzo dal click destro sul grafico o con il tasto A, come linee trascinabili; messaggio, suono e notifica del browser quando il prezzo li raggiunge, con LighterDeck aperto |
| Paper trading | La stessa schermata con soldi simulati sui prezzi veri: esecuzioni market e limit, SL/TP, uscite scalari, trailing stop, funding orario e liquidazione girano nel browser, e il tempo in cui eri via viene rigiocato dalle candele. Sempre attivo su lighterdeck.xyz, un interruttore sul tuo deck |
| Tastiera | B / S lato, M / L tipo di ordine, Invio per inviare, F chiude, H chiude metà, R reverse, C annulla i limit (gli ultimi quattro vanno premuti due volte), A alert al prezzo sotto il mouse, U dettagli del funding, 1–9 e 0 caricano i preferiti nel grafico selezionato, Shift+1–4 selezionano il grafico, [ ] o Ctrl con le frecce il timeframe (tra quelli nella barra), / cerca, ? l'elenco completo; ogni tasto compare anche nel suggerimento del suo bottone |
| Rischio (facoltativo) | Spenti di default, ognuno si attiva da solo: limiti per ordine, mercato ed esposizione totale in % del capitale, perdita giornaliera in % del capitale alle 00:00 UTC (posizioni aperte incluse), leva, numero posizioni, stop-loss obbligatorio, niente inversioni |
| Automazioni | Stop gestito (iniziale, breakeven, trailing, in % di PnL con la leva della posizione) e trade su eventi macro (orario o breakout del range, disegnato sul grafico), con kill switch. Girano in un motore degli ordini scritto in Go che segue il book; sul sito pubblico si attivano con una firma nel wallet |
| Agenti AI (MCP) | Un server MCP in sola lettura su `/mcp` (https://lighterdeck.xyz/mcp, https://rh.lighterdeck.xyz/mcp): Claude, ChatGPT o qualsiasi client MCP legge mercati, ticker, funding, book, candele, storico del funding e calendario, e calcola l'anteprima di un ordine con i numeri del ticket. Niente chiavi, niente dati dell'account, niente ordini |
| Calendario | Pagina dedicata con filtri per mercato (una casella che apre un pannello come il selettore dei mercati, con preferiti propri), tipo (macro, energia, trimestrali, dividendi, crypto, tuoi), impatto, periodo e testo, più una breve lista per il mercato selezionato accanto al ticket. Eventi economici della settimana (Forex Factory), rilasci BEA e riunioni Fed ufficiali, report sull'energia (scorte EIA di greggio e gas con il calendario festività EIA, bollettino API, rig count Baker Hughes), trimestrali delle azioni su Lighter e delle maggiori società USA (calendario Nasdaq, con stima EPS), scadenze mensili e trimestrali delle opzioni BTC/ETH su Deribit, eventi tuoi per qualsiasi mercato (uno sblocco di token, un aggiornamento), aperture delle principali borse con festività, mezze giornate e pause pranzo; calendario, punti sul grafico e trade su evento seguono il mercato selezionato (report sul petrolio per WTI e Brent, la trimestrale di ogni azione, quelle delle maggiori società per gli indici, entrambe le valute per una coppia forex) |
| Account | Una pagina per tutti, paper compreso: equity, PnL di oggi, margine disponibile, leva e margine usato; curva del PnL senza depositi e prelievi (o dell'equity con i movimenti segnati), statistiche del periodo (rendimento, massimo drawdown, giorno migliore e peggiore, giorni verdi e rossi, volume), calendario del PnL dove un click mostra i trade del giorno, PnL realizzato e funding per mercato |
| Storico | Trade raggruppati per ordine o come singoli fill, PnL realizzato calcolato da ogni fill |
| Link | Ogni pagina ha il suo indirizzo (`/trade/WTI`, `/calendar`, `/markets`, `/account`…): condividi un mercato (l'anteprima del link mostra grafico, prezzo e variazione 24h di quel mercato), salva una pagina tra i preferiti, usa il tasto indietro del browser |
| Aspetto | Sette temi, italiano, inglese, cinese e coreano, layout che funziona in finestre strette e sul telefono. Preferiti su una riga o a capo, nel tuo ordine o per variazione 24h; una campanella tiene le ultime 50 notifiche; un occhio nasconde posizioni e saldo dallo schermo |
| I tuoi dispositivi | Con una API key di Lighter le preferenze (preferiti, indicatori, disegni, alert, tema, lingua, impostazioni del ticket) ti seguono su tutti i dispositivi dello stesso account — anche quando ogni dispositivo usa la propria API key (autenticate con Lighter auth token e cifrate a riposo sul server, oppure cifrate lato client con AES-GCM in self-hosting senza vault key). **Gestisci le chiavi** mostra anche tutte le API key attive su Lighter con nomi dispositivo modificabili e avvisa se la stessa chiave viene usata su più dispositivi |

</details>

```
frontend/   pagina web (HTML/CSS/JS, TradingView Lightweight Charts)
backend/    FastAPI: dati Lighter, calendario, rischio, firma ordini (SDK ufficiale)
engine/     il motore degli ordini in Go: tutte le automazioni, vicino a Lighter
deploy/     servizi systemd, sito nginx per l'istanza pubblica, esempio di configurazione
tools/      immagine di anteprima dei link (og.png), anteprima social del repository (docs/social-preview.png), sessioni delle borse per le aperture (exchange_hours.json)
```

## In locale (sola lettura)

```
python -m venv .venv
.venv\Scripts\pip install -r backend\requirements.txt
.venv\Scripts\python backend\main.py
```
Poi apri http://127.0.0.1:8200

Per fare trading clicca **Sola lettura** in alto e collega un'API key: il server la verifica con
Lighter e la salva in `data/credentials.json` (mai inviata di nuovo al browser). Se l'API key è
nel file env del server, quella ha la precedenza e dall'interfaccia non si può cambiare.

## Su un server

Il backend ascolta solo su 127.0.0.1:8200. Non è esposto su internet e ci si arriva con un tunnel SSH:

```
ssh -N -L 8200:127.0.0.1:8200 utente@tuo-server
```
Poi apri http://127.0.0.1:8200 sul PC.

Installazione (una volta sola):

```
adduser --system --group --home /opt/lighterdeck lighterdeck
mkdir -p /var/lib/lighterdeck /etc/lighterdeck && chown lighterdeck: /var/lib/lighterdeck
# copia backend/, frontend/, deploy/ in /opt/lighterdeck
python3 -m venv /opt/lighterdeck/.venv && /opt/lighterdeck/.venv/bin/pip install -r /opt/lighterdeck/backend/requirements.txt
cp /opt/lighterdeck/deploy/lighterdeck.env.example /etc/lighterdeck/lighterdeck.env   # poi compila
chown root:lighterdeck /etc/lighterdeck/lighterdeck.env && chmod 640 /etc/lighterdeck/lighterdeck.env
cp /opt/lighterdeck/deploy/lighterdeck.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now lighterdeck
```

Per i dividendi nel calendario serve una chiave gratuita di [Alpha Vantage](https://www.alphavantage.co/support/#api-key)
nel file env (`ALPHAVANTAGE_API_KEY`). Il piano gratuito legge 25 titoli al giorno, quindi l'elenco si riempie in qualche
giorno. Senza chiave i dividendi non compaiono.

## Changelog

Le novità arrivano nella pagina Changelog del sito da `frontend/changelog.json`. Una modifica che si nota aggiunge una riga
alla prima voce (`"v": null`, online dopo l'ultima release) nello stesso commit, in inglese e in parole semplici: cosa cambia
per chi fa trading, non come è fatta. Una release dà a quella voce versione, `date`, `intro` e `tags`; la modifica dopo ne apre una nuova.

## Test

```
python tests/run_offline.py     # finti al posto di Lighter: non esce nulla dal tuo computer
python tests/testnet.py         # ordini veri sulla testnet di Lighter, senza soldi veri
cd engine && go test ./...      # il motore Go, con dei finti
```

`tests/offline/test_go.py` fa girare il motore Go come lo fa il server (compilalo prima, vedi sotto)
contro un Lighter finto in locale, REST e websocket, e stampa quanto ci mette un nuovo miglior prezzo a
diventare uno stop spostato.

`tests/testnet.py` manda gli ordini più piccoli che ogni mercato accetta, con lo stesso codice con cui
il deck fa trading, e alla fine ripulisce: leva con i decimali, cross/isolated, ordini limit spostati e
annullati, un ingresso market con SL e TP, ordini condizionali, TWAP, un basket, Chase e Iceberg sul
motore, RFQ, storico dei trade e del funding. Si rifiuta di partire su qualsiasi indirizzo che non sia
una testnet. Metti l'API key di un account testnet in `data/testnet.env` (ignorato da git):

```
TESTNET_ACCOUNT_INDEX=...
TESTNET_API_KEY_INDEX=...
TESTNET_API_PRIVATE_KEY=...
```

Indica uno o più scenari per eseguire solo quelli (`python tests/testnet.py limit twap`, `--list` per i nomi).

Il percorso con la chiave nel browser (ordini firmati nella pagina) ha la sua prova,
`tests/browser_testnet.js`. Avvia un'istanza sulla testnet con
`LIGHTER_URL=https://testnet.zklighter.elliot.ai`, `PUBLIC_MODE=1` e `BROWSER_TRADING=1`, collega la
chiave testnet nella pagina, poi nella console del browser:

```
await (await import("/tests/browser_testnet.js")).run()
```

## Sito pubblico

Con `PUBLIC_MODE=1` nel file env il deck funziona come sito pubblico (lighterdeck.xyz): non carica mai
un'API key, rifiuta ogni richiesta di scrittura e fa girare la schermata di trading in paper trading
(soldi simulati, salvati nel browser di ogni visitatore). Accoglie chi
arriva la prima volta con una barra sottile (link a questo repository e per aprire un account Lighter,
`REFERRAL_URL`) e la conferma della residenza. Chi si collega da Stati Uniti, Regno Unito e Canada,
dove Lighter non è disponibile, vede una pagina che lo spiega (paese dall'header `CF-IPCountry` di
Cloudflare). Gli eventi personali del calendario restano nel browser di ogni visitatore. Va avviato
come istanza separata dal tuo deck personale.

Aggiungendo `BROWSER_TRADING=1` il trading reale passa al primo posto: ogni visitatore collega la propria
API key di Lighter, che resta nel suo browser (gli ordini vengono firmati lì con il firmatario ufficiale
di Lighter e vanno direttamente a Lighter; il server non riceve mai la chiave). Il paper trading diventa
una scelta, a un clic sotto il ticket, ricordata in ogni browser. `LD_VAULT_KEY` (un segreto tuo, fuori
dal repository) permette inoltre di affidare al server, cifrata, una seconda API key per le automazioni
che devono funzionare a pagina chiusa.

`INTEGRATOR_ACCOUNT_INDEX` (facoltativo) attribuisce gli ordini inviati dal deck a un tuo account partner di Lighter.
Gli account Standard sono attribuiti a fee zero. Gli account Plus e Advanced pagano una fee integratore
(`INTEGRATOR_TAKER_FEE_BPS` e `INTEGRATOR_MAKER_FEE_BPS`, 1 bp ciascuna di default, al massimo 10) solo dopo averla
approvata una volta con una firma del wallet, che possono revocare su Lighter in qualsiasi momento.
Con entrambe a 0 si conta solo il volume: nessun account paga e non serve la firma del wallet.
Un account senza approvazione ne riceve una a fee zero, firmata con la sua API key, così i suoi ordini vengono contati: dal
browser, dalle automazioni e da un deck con la propria chiave. Su Plus e Advanced conta ciò che parte prima di approvare la fee.

Le automazioni girano nel motore degli ordini di LighterDeck, scritto in Go (`engine/`). Reagisce al book dei mercati
con una regola attiva (il canale `order_book` di Lighter, un aggiornamento ogni pochi millisecondi), sposta uno stop al
massimo una volta al secondo e firma gli ordini con il firmatario Go ufficiale di Lighter. Il server lo avvia, gli passa
le chiavi su una connessione locale (127.0.0.1, con un token nuovo a ogni avvio) e lo riavvia se si ferma. Si compila una
volta, con Go 1.26 o successivo:

```
cd engine && go build -o bin/ldengine ./cmd/ldengine      # bin/ldengine.exe su Windows
```

Per un server Linux, compilando da un altro computer: `GOOS=linux GOARCH=amd64 go build -o bin/ldengine ./cmd/ldengine`
(`GOARCH=arm64` su un server ARM). `engine/bin/` è ignorata da git, quindi al deploy copia il binario accanto al codice,
e di nuovo ogni volta che cambia `engine/`. `ENGINE_GO_BIN` lo indica se sta altrove.

GitHub lo compila anche per Linux (amd64) a ogni modifica di `engine/`, nel branch `engine-bin`. `deploy/update.sh`, lanciato
come root sul server del sito pubblico, prende l'ultimo codice con il motore che gli corrisponde e riavvia i siti.

Il vecchio motore Python (`backend/engine.py`) resta di scorta, con le stesse regole e lo stesso `rules.json`: gira quando
`ldengine` non è compilato, o con `ENGINE_GO=0`. Con `ENGINE_FAST=1` segue anche lui il book, invece di guardare ogni 3
secondi. `SERVER_LOCATION` (es. `Tokyo`) indica dove gira il server nella pagina Automazioni, accanto alla latenza
misurata verso Lighter.

## MCP per agenti AI

Ogni istanza offre un server [MCP](https://modelcontextprotocol.io) in sola lettura su `/mcp` (Streamable HTTP,
risposte JSON, protocollo dalla 2025-03-26 alla 2025-11-25), dentro lo stesso processo: nessun servizio in più da
avviare. Aggiungi `https://lighterdeck.xyz/mcp` (o `https://rh.lighterdeck.xyz/mcp` per Lighter Robinhood) come
connettore MCP remoto in Claude, ChatGPT o qualsiasi client MCP; non serve nessuna chiave. Per Claude Code:

```
claude mcp add --transport http lighterdeck https://lighterdeck.xyz/mcp
```

| Tool | Cosa restituisce |
| --- | --- |
| `list_markets` | I mercati con mark, variazione 24h, funding, volume, open interest e leva; per volume, rialzi, ribassi o open interest; filtro per testo, tipo di asset o volume minimo; `detail: full` per tutti i campi |
| `get_ticker` | Un mercato: mark, variazione, massimo e minimo 24h, index, bid/ask, spread, funding orario e annuo, volume 24h, open interest in USD, decimali |
| `get_funding_rates` | Il funding attuale dei mercati, per grandezza, più alto o più basso |
| `get_economic_calendar` | Eventi macro, report energetici, trimestrali e dividendi dal calendario del deck, per giorni e impatto |
| `get_network_status` | Rete, andata e ritorno del server verso Lighter, latenza dell'API di Lighter, freschezza del feed |
| `preview_order` | Un ordine calcolato come fa il ticket, senza inviarlo: market, limit o scale; size in USD, in quantità o come $ di rischio allo stop; decimali e minimi, margine, fee, liquidazione stimata (isolata), prezzo peggiore, risultato di SL/TP in $ e in % del margine, R:R, ogni livello dello scale; un avviso se lo stop è oltre la liquidazione; `ticket_url`, un link che apre il deck con il ticket già compilato |
| `get_orderbook` | La cima del book, fino a 25 livelli (in cache 2 s) |
| `get_candles` | OHLCV in uno dei 14 timeframe del deck, fino a 200 candele, con variazione, massimo e minimo del periodo |
| `get_funding_history` | Il funding orario fino a 7 giorni, con media e somma (in cache 5 min) |

I mercati si indicano con il simbolo o con un nome comune (`gold`, `bitcoin`, `S&P 500`); se un nome non corrisponde a
nessuno o a più di uno, la risposta propone i simboli probabili e non tira a indovinare. Le risposte arrivano come testo e
come dati strutturati (`outputSchema`); candele e storico del funding sono righe sotto un solo elenco di colonne, per
restare brevi.

Un `ticket_url` compila soltanto il ticket: l'ordine parte quando lo controlli e lo confermi nel deck, con la tua leva e il
tuo slippage massimo. L'ordine sta dopo il `#` dell'indirizzo, che i browser non mandano al server. Un'istanza su una rete
diversa da mainnet ha bisogno di `SITE_URL` per dare questi link.

Non vede mai API key né account e non ha nessun tool che scrive. I primi sei rispondono con i dati che il server
ha già (nessuna richiesta a Lighter); gli ultimi tre passano da piccole cache e conta solo ciò che non è in cache:
20 richieste a Lighter al minuto per indirizzo, 40 per tutti insieme. In più, 120 messaggi MCP al minuto per indirizzo. Dietro Cloudflare installa
`deploy/nginx-cloudflare-realip.conf`, così nginx e l'app vedono l'indirizzo del visitatore e non quello di
Cloudflare, e passalo come `X-Real-IP` (vedi `deploy/nginx-lighterdeck-public.conf`).

## Sicurezza

- Funzionano entrambi i tipi di API key di Lighter, quelle originali e quelle ECDSA, nel browser, nel server e nel motore Go.
- La API key di Lighter può aprire e chiudere posizioni e prelevare verso il **tuo** wallet,
  ma non trasferire fondi ad altri (serve la firma del wallet). Usa un indice di API key
  dedicato (es. 5), non quello usato dall'app web.
- Tetti facoltativi nel file env: `MAX_NOTIONAL_USD`, `MAX_ORDERS_PER_DAY` (vuoti = nessun tetto).
  Anche i limiti di rischio della pagina Automazioni sono facoltativi: vale solo quello che spunti (salvati in `data/limits.json`).
- Il pulsante **AUTOMAZIONI ON/OFF** è il kill switch: con OFF il motore non invia nessun ordine.
  Gli stop già piazzati restano su Lighter.

## Automazioni

- **Stop gestito** (per mercato): stop iniziale a -X% dall'entry, breakeven quando il PnL
  raggiunge +Y%, trailing dal prezzo migliore (attivo da un PnL di +W%). La % di PnL è sul margine,
  quindi include la leva della posizione, come nella tabella posizioni. Lo stop non viene mai allargato.
  Su Lighter è un vero ordine stop-loss reduce-only, quindi resta attivo anche se il server cade.
  La distanza del trailing è in % di PnL di default, oppure in % di prezzo, in $ fissi o un multiplo dell'ATR(14) su candele da 15 minuti.
  Si attiva direttamente dal ticket (**Trailing stop**) o dal bottone **Trailing** di una posizione aperta.
- **Uscite scalari**: **+ TP** nel ticket divide il take-profit in 2-5 livelli, ognuno un ordine
  reduce-only per la sua quota della posizione. Con un'entrata market partono subito; con un limit
  partono quando viene eseguito. Con **Dopo TP1 stop a breakeven** lo stop va al prezzo d'entrata quando
  si esegue il primo livello. Queste ultime due cose richiedono Auto ON.
- **SL/TP della coppia**: stop-loss e take-profit sul rapporto di una coppia (gamba long divisa gamba short).
  Lighter non sa fare trigger su un rapporto, quindi LighterDeck lo controlla ogni 2 secondi con Auto ON e
  chiude le quantità della coppia su entrambe le gambe quando ne raggiunge uno.
- **Trade su evento**: long/short N secondi dopo l'evento, oppure breakout del range
  dei minuti precedenti. L'entrata parte con SL/TP nativi; trailing e breakeven poi stringono lo stop.
  Con uno spread massimo (facoltativo), l'entrata aspetta fino a 10 secondi che lo spread si restringa, poi rinuncia.
  Ogni entrata automatica passa dagli stessi controlli degli ordini manuali, compresi i limiti di rischio che hai attivato.

Il calendario gratuito (Forex Factory) ha orari, impatto, previsto e precedente, ma **non il dato effettivo**.
Le regole quindi reagiscono all'orario e al movimento del prezzo, non al numero pubblicato.

## Note di progetto

[Wiki del pannello ordini](docs/order-ticket.it.md): inventario e decisioni aperte per il ticket definitivo.

## Crediti

Le immagini di anteprima dei link usano i font Inter e JetBrains Mono (SIL Open Font License, licenze in `backend/fonts/`).

Formule di margine, prezzo di liquidazione e SL/TP (`frontend/formulas.js`), conversioni del
`multiplier` e validazione dei trigger SL/TP sono adattate da
[elliottech/lighter-ts](https://github.com/elliottech/lighter-ts), MIT License, Copyright (c) 2026 Elliot Technologies, Inc.

L'icona di traduzione del pulsante della lingua viene dai [Material Symbols](https://github.com/google/material-design-icons) di Google (Apache-2.0).

Gli ordini firmati nel browser usano il firmatario ufficiale di Lighter, compilato senza modifiche da
[elliottech/lighter-go](https://github.com/elliottech/lighter-go) (Apache-2.0) in WebAssembly, con `wasm_exec.js` di Go
(licenza in stile BSD): vedi `frontend/signer/README.md`. Il motore Go (`engine/`) usa lo stesso firmatario.

Il progetto del motore Go ha preso spunto dal backend Go di Hyperway, condiviso dal suo autore.

## Licenza

LighterDeck è distribuito con [licenza MIT](LICENSE).
