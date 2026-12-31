# Hermes: fatto e da fare

Aggiornato a ogni tranche. Le prove a mano sono in [TEST-TODO.md](TEST-TODO.md), le regole tecniche in
[../CLAUDE.md](../CLAUDE.md), la specifica in [SPEC.md](SPEC.md).

## Fatto

| Tranche | Cosa | Release |
|---|---|---|
| T0-T7 | Base dell'app, aggiornamenti, coda, Eagle, Video Downloader, Gallery, Background Removal, Upscale | v0.3.0 |
| T8-T12 | Tool nascondibili, tutto ricordato alla chiusura, Audible, Demucs, Subtitles, giro di feedback (info, statistiche, viewer...) | v0.4.0 |
| T13 | Pagina Downloads, console per ogni lavoro, Clear, download in parallelo, Spotify, Video Converter, risoluzioni/Premiere/Mix | v0.5.0 |
| T14 | Pallini nella sidebar, app più leggera, modalità Gentle, controllo aggiornamenti modelli AI, Thumbnail Tester | v0.6.0 |
| fix | Impostazioni non più perse riaprendo un tool durante un'operazione (tutti i tool) | v0.6.0 |
| T15 | Spotify: ogni fonte verificata (niente osu!/cover/fan upload), feedback durante la lettura del link, barra graduale | v0.6.0 |
| T16 | Video Downloader audio: copertina quadrata, testi ufficiali incorporati nell'MP3, WAV 48 kHz con pill "Montaggio" | v0.6.0 |
| T17a | Menu a tendina, tooltip, barre di scorrimento, campi numero/data/colore nello stile di Hermes; screenshot di ogni pagina controllati; regola UI in CLAUDE.md | v0.6.0 |
| T17b | Feedback dal vivo in ogni attesa (Video, Gallery, Thumbnail Tester, Audible, Binaries); ordine dei tool trascinabile nei Settings | v0.6.0 |
| T18 | Thumbnail Tester: ultimi canali e ricerche come scelte rapide, date vere dei video, Outliers (visualizzazioni ÷ iscritti), Find similar | v0.6.0 |
| T19 | Statistiche d'uso solo locali, esportabili da Settings per l'ottimizzazione, senza dati personali | v0.6.0 |
| T20a | Image Converter: PNG/JPG/WebP/AVIF/TIFF/BMP/GIF/ICO in tutte le direzioni, ridimensionamento, immagine → SVG vettoriale | v0.6.0 |
| T20b | Document Converter: DOCX, PDF, Markdown, LaTeX, HTML, EPUB, ODT, RTF, PPTX, XLSX in tutte le direzioni utili, PDF in immagini/testo; componenti scaricati solo con conferma; modelli e componenti eliminabili da Binaries | v0.6.0 |
| T21 | Pattern Generator: griglia di punti a onde (idea da Durves, scritto da zero), formati 1:1/16:9/9:16/4:5, Random, preset, PNG fino a 4K con o senza sfondo, SVG | v0.7.0 |
| T22 | Pixel Art: dimensione pixel, luminosità/contrasto/saturazione, palette incluse / Lospec / incollate / dall'immagine, dithering, griglia, export piccolo o fino a 4K, più immagini insieme | v0.7.0 |
| pulizia | Gallery: uscendo e rientrando durante la lettura l'elenco ora compare; playlist con video non disponibili ora si aggiungono (prima "Add to queue" non faceva niente); un solo avviso cookie invece di tre; errori di ffmpeg con il nome del file; test più affidabili (galleria locale) | v0.7.0 |
| fix | Pattern Generator: onde come su Durves (ogni punto si sposta di tutta l'ampiezza, il rumore decide solo la direzione; stessa scala di Durves, quindi gli stessi numeri danno lo stesso risultato) | v0.7.1 |
| fix | Pixel Art: l'anteprima resta della stessa grandezza qualunque sia la dimensione dei pixel | v0.8.0 |
| T23 | Sfondi per ogni tool: un PNG trasparente disegnato appena visibile dietro la pagina, editor dal pulsante Backdrop (9 stili, visibilità, grandezza, dettaglio, sfocatura, posizione, colore, specchio, "applica a tutti") | v0.8.0 |
| T24 | Anya, la compagna: faccia nel logo e nell'icona, pose per ogni tool con i colori di Hermes, wobble, schiacciata quando parla con la voce, idle che "lavora", consigli, citazioni dei videogiochi con commento suo, festa quando un lavoro finisce; impostazioni per grandezza, volume, posizione, wobble, quanto parla | v0.8.0 |
| fix | Aggiornamenti anche quando GitHub limita le richieste (Hermes legge la pagina della release); logo e icona di Windows dal tuo disegno con i colori di Hermes; Image Upscale senza la posa scura | v0.8.1 |
| T25 | Gallery più veloce: legge solo un'anteprima (60 file + il totale), poi scarica tutto in un solo passaggio con filtri e scelte; n / totale in coda e ripresa dopo la chiusura; cookie per E-Hentai/ExHentai (originali), utile anche per Pixiv e X; anteprime che non si sovrappongono più con gallerie grandi; il fumetto di Anya non blocca più i clic sotto | v0.9.0 |
| fix | Gallery: se i cookie del browser non si leggono (Chrome/Edge li cifrano o li bloccano) Hermes te lo dice e apre la finestra dei cookie, invece di scaricare in silenzio senza | v0.9.1 |
| fix | Gallery: la finestra dei cookie si apre dopo pochi secondi, non a fine lettura | v0.9.2 |
| fix | Stem Separation: niente più falso "rate limit" (era un avviso di Hugging Face) che faceva ripartire la separazione all'infinito; una sola barra per file anche con htdemucs_ft (4 modelli) | v0.9.2 |
| T26 | Gallery senza anteprima: incolli il link e premi **Download**, va subito in coda (pausa/stop lì) con i filtri; cookie per ogni sito, chiesti una sola volta al primo download da quel sito | v0.10.0 |
| T27 | Gallery: "già scaricati" contati e mostrati, limiti/GP di e-hentai = pausa con timer e motivo, riprende da sola; ogni box di drop mostra subito "Reading…"; Thumbnail Tester: skeleton mentre carica, 60 video, Discover (100 video, la tua thumbnail in un punto a caso); BG Removal | v0.11.0 |
| T28 | Coda in pausa ("Pause all") ora visibile con banner e Resume all, invece del falso "waiting for a free slot"; Eagle opzionale: domanda al primo avvio, interruttore in Settings | v0.12.0 |
| T29 | Un solo Hermes alla volta: riaprirlo porta avanti la finestra già aperta (niente download ripartiti); controllo aggiornamenti senza errore "rate limit" anche per FFmpeg, Real-ESRGAN e Tectonic | v0.13.0 |
| T30 | Audio dai video sul PC: Video Converter "Original audio" (copia la traccia così com'è, istantaneo, senza perdita) + MP3/WAV; pulsante **Folder** in ogni zona di trascinamento per aggiungere una cartella intera (anche sottocartelle) | v0.14.0 |
| T31 | Gallery: tipo **Archives** (zip, rar, 7z…) nei filtri; i link **MediaFire** scritti nei post (file e cartelle) vengono scaricati in una cartella MediaFire | v0.15.0 |
| T32 | Nuovo tool **Twitch** (twitch-dlp): VOD veloci, live scaricate dall'inizio mentre sono ancora in onda, clip, VOD nascosti; **From / To** per scaricare solo un pezzo; qualità, smutare le parti mute, aspetta che il canale vada live; MP4 pronto per Premiere | v0.16.0 |
| T33 | Gallery: i file MediaFire tengono il nome vero (spazi, non "+"); l'avviso pawchive "Incomplete/Missing file import (pending)" diventa una nota "n not on the site yet" (file non ancora copiati dal sito, riprova più tardi). Provato su pawchive con link MediaFire veri | v0.17.0 |
| T34 | Twitch: scarica anche i **VOD solo-abbonati** (li legge dall'API pubblica e li prende dallo stream pubblico, come l'estensione TwitchNoSub, senza bisogno di abbonamento); li segnala con "Subscriber-only · bypassed" | v0.18.0 |
| T35 | Video Downloader: **From / To** per scaricare solo una clip (video o audio) senza scaricare tutto il video; "Precise cut" taglia al secondo esatto e salva in MP4 pronto per Premiere, spento tiene la qualità originale ma può iniziare qualche secondo prima. **Several links**: incolli tanti link insieme e vanno tutti in coda; quelli che non si leggono restano nella lista col motivo | v0.19.0 |
| T36 | Hermes tutto in una cartella: la copi o la sposti (anche su un altro PC) e funziona con le stesse impostazioni; niente più file in AppData; Deno incluso (serve a yt-dlp per YouTube); guida in docs/GUIDA.txt; chiudere Hermes durante un download non lo segna più come fallito: riprende al riavvio | v0.20.0 |
| T37 | Conversioni **senza NVIDIA**: Hermes prova cosa sa fare il PC (NVIDIA, AMD, Intel o processore) e usa il migliore, scelta modificabile in Settings; Video Converter: **volume uniforme** (-14 LUFS, il livello di YouTube); Video Downloader: **taglia gli sponsor** (SponsorBlock); **notifica di Windows** quando la coda finisce e sei in un'altra app | v0.21.0 |
| T38 | Twitch: **momenti migliori** trovati dalla chat (dove accelera di colpo) con Watch / Use / Clip, e **chat come video** trasparente per Premiere o con sfondo scuro | v0.21.0 |
| T39 | Nuovo tool **Silence Cutter**: toglie le pause da una registrazione, come timeline di Premiere (tagli modificabili) o come file nuovo; anteprima di quanto taglia | v0.21.0 |
| T40 | Spotify: ogni brano mostra **formato e bitrate reale** (e la lista l'intervallo), secondo il formato scelto; un brano che YouTube rifiuta viene riprovato e, se manca ancora, il lavoro risulta fallito (prima diceva "Done") | da pubblicare |

Provato e scartato: FLAC da SpotiFLAC (server non funzionanti), Mornye (app per telefono, estensioni di terzi).
FLAC abbandonato per scelta (ottobre 2026).

## Da fare (in ordine)

Niente in coda: dimmi tu il prossimo tool o le correzioni.
