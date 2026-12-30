# Sync automatica webanagrafica → Performance Tracker

Cloud Functions (regione **europe-west8, Milano**) che entrano in webanagrafica con l'**utente tecnico**, generano da sole il codice del Google Authenticator e aggiornano il Tracker **ogni giorno alle 5:00** (ora italiana), con i dati fino a ieri:

**VIP** (scheda ⭐ VIP)
- elenco dei VIP: i conti con etichetta VIP Casino, VIP Sport, VIP Cross, POTENTIAL VIP CASINO o POTENTIAL VIP SPORT in "gestione etichette" (nuovi aggiunti, etichette cambiate aggiornate, chi la perde esce dall elenco)
- limiti di deposito (autolimitazioni)
- consensi marketing (email, SMS, chat, profilazione)
- autoesclusione (trasversale o per prodotto)
- cifre del mese in corso: depositi, prelievi, giocato, vinto, bonus e GGR sport e casino (statistica giochi multi-livello per conto e piattaforma; statistica movimenti per conto e data)
- nei primi 5 giorni del mese anche il mese appena chiuso
- lifetime (somma dei mesi da marzo 2025, inizio dello storico), depositi giornalieri, giorni senza deposito, primo deposito e registrazione

**Affiliati** (schede Affiliati, Categorie, Performance, Overview)
- mese in corso (e nei primi 5 giorni il mese chiuso) per i tre promoter: marathonbet_pvr-skin, marathonbet-skin, marathonbettipster-skin, con raggruppamento padre + categoria (come il file `export_grid_stat_all`)

**Utenti diretti** (scheda 🎯 Utenti diretti, `direct.js`)
- conti con punto MARATHONBET e padre marathonbet.it: rake, GGR, bonus, giocato e conti attivi per mese di primo deposito (coorti FTD) e mese di gioco; ogni giorno si rifanno mese in corso e mese precedente, i mesi mancanti si recuperano da soli. Si salvano solo totali per coorte

**Copia condivisa** (collezione `shared/`)
- alla fine di ogni esecuzione copia i mesi degli affiliati, aggregati e senza dati dei giocatori, in `shared/affiliates_<YYYY-MM>` e `shared/index`, per la dashboard in sola lettura di un collega (accesso dato dalle regole di Firestore)

Si può lanciare anche dal Tracker (scheda VIP → "↻ Aggiorna ora"). Un'esecuzione completa dura alcuni minuti.

La funzione può chiamare solo gli endpoint di lettura elencati in `READ_ONLY_API` (`index.js`): qualsiasi altro endpoint viene bloccato prima della chiamata. Da webanagrafica escono solo importi, nickname, date e i campi elencati sopra, nessun altro dato anagrafico.

## Credenziali

Utente, password e seme del Google Authenticator stanno **solo in Secret Manager** (Google Cloud). Non vanno nel repository né su Firestore.

Il **seme** è il codice testuale di configurazione (lettere A–Z e numeri 2–7, per esempio `JBSW Y3DP EHPK 3PXP`) che webanagrafica mostra quando si attiva la 2FA. Se avete usato solo il QR code, il seme è il parametro `secret=` del link `otpauth://` contenuto nel QR. Se non è più disponibile, va riattivata la 2FA dell'utente tecnico salvando il codice testuale.

## Installazione (una volta sola)

1. **Piano Blaze.** Console Firebase → progetto *affiliates-tracker-8cd32* → Upgrade a Blaze. Serve per Cloud Functions, Secret Manager e le chiamate verso l'esterno. Consiglio un avviso di budget a 5 €: l'uso previsto rientra quasi tutto nella quota gratuita.
2. **Strumenti sul computer.** Node.js 22 o successivo, poi:
   ```
   npm install -g firebase-tools
   firebase login
   ```
3. **Codice.**
   ```
   git clone https://github.com/gianlucagullog-cloud/afftracker
   cd afftracker
   ```
4. **Segreti.** Ogni comando chiede il valore, che si digita senza che venga mostrato:
   ```
   firebase functions:secrets:set WA_USER
   firebase functions:secrets:set WA_PASS
   firebase functions:secrets:set WA_TOTP_SECRET
   ```
5. **Pubblicazione.**
   ```
   firebase deploy --only functions:webanagrafica
   ```
6. **Prova.** Nel Tracker, scheda ⭐ VIP: "Prova login" (fa solo login e logout), poi "↻ Aggiorna ora".

## IP statico verso Exalogic

Tutte le funzioni che chiamano webanagrafica escono dall'IP statico **34.154.194.130** (`webanagrafica-ip`, regione `europe-west8`): è quello da far autorizzare a Exalogic. Il percorso è rete `default` → Cloud Router `webanagrafica-router` → Cloud NAT `webanagrafica-nat`, impostato con `networkInterface` e `vpcEgress: 'ALL_TRAFFIC'` nelle opzioni `OPTS` di `index.js`. Ogni nuova funzione che chiama webanagrafica deve usare `OPTS`.

"Prova login" mostra l'IP di uscita. Se si cancellano il NAT o l'IP, le funzioni non raggiungono più internet; un IP rilasciato non si recupera.

## Stato

Ogni esecuzione scrive l'esito in `operatorData/<uid>_wa_status`, con il risultato di ogni parte (anagrafica, cifre VIP, affiliati), che il Tracker mostra nella scheda VIP. Ogni parte si salva solo se supera i suoi controlli (per esempio almeno il 90% dei VIP letti, NGR lifetime positivo, skin PVR non vuota); se una parte fallisce, le altre vengono salvate lo stesso.

## Aggiornare la funzione dopo una modifica

```
cd afftracker
git pull
firebase deploy --only functions:webanagrafica
```

## Pubblicazione automatica

Ogni modifica a `functions/` salvata sul ramo `main` viene pubblicata da GitHub Actions (`.github/workflows/deploy-functions.yml`), senza usare il Terminale. Si può anche lanciare a mano da GitHub → Actions → "Pubblica funzione Firebase" → Run workflow.

Serve, una volta sola, il segreto `FIREBASE_SERVICE_ACCOUNT` nel repository: la chiave JSON di un account di servizio Google Cloud (`github-deploy`) con i ruoli Cloud Functions Admin, Cloud Scheduler Admin, Secret Manager Admin, Service Account User, Artifact Registry Administrator, Firebase Admin e Service Usage Consumer.
