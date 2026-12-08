# Sync automatica webanagrafica → Performance Tracker

Cloud Functions (regione **europe-west8, Milano**) che entrano in webanagrafica con l'**utente tecnico**, generano da sole il codice del Google Authenticator e aggiornano i dati dei VIP nel Tracker:

- limiti di deposito (autolimitazioni)
- consensi marketing (email, SMS, chat, profilazione)
- autoesclusione (trasversale o per prodotto)

Gira **ogni giorno alle 5:00** (ora italiana) e si può lanciare dal Tracker (scheda VIP → "↻ Aggiorna ora").

La funzione può chiamare solo gli endpoint di lettura elencati in `READ_ONLY_API` (`index.js`): qualsiasi altro endpoint viene bloccato prima della chiamata. Da webanagrafica escono solo i campi elencati sopra, nessun dato anagrafico.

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

## Se Exalogic limita gli accessi per IP

Le funzioni escono da IP Google di Milano, che cambiano. Se l'utente tecnico va legato a un IP fisso servono un connettore VPC e un Cloud NAT con IP statico in `europe-west8`, poi `vpcConnector` ed `vpcConnectorEgressSettings: 'ALL_TRAFFIC'` nelle opzioni `OPTS` di `index.js`. Il costo è di qualche euro al mese.

## Stato

Ogni esecuzione scrive l'esito in `operatorData/<uid>_wa_status`, che il Tracker mostra nella scheda VIP. Se meno del 90% dei VIP viene letto, non salva nulla e segnala l'errore.
