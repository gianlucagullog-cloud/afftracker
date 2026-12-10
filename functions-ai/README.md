# Claude per il Performance Tracker (funzione `claudeAsk`)

Le analisi AI del Tracker (VIP, Affiliati, Operatori, P&L e chat del P&L) chiamano questa funzione Firebase (regione europe-west8, Milano) invece dell'API Anthropic direttamente dal browser.

- La chiave API Anthropic sta **solo in Secret Manager** (`ANTHROPIC_API_KEY`): non è nel browser, nel repository o su Firestore.
- Possono usarla l'amministratore e gli utenti del Tracker creati da lui (`userPermissions/<uid>.ownerUid`).
- Limite di 200 richieste al giorno per utente (`AI_DAILY_LIMIT`), contate in `aiUsage/<uid>_<data>`.
- Accetta solo modello, messaggi, system, max_tokens (massimo 4000) e thinking.

## Installazione (una volta sola, senza Terminale)

1. Crea una nuova chiave in console.anthropic.com (e revoca quella usata finora nel browser).
2. GitHub → repository → Settings → Secrets and variables → Actions → New repository secret: nome `ANTHROPIC_API_KEY`, valore la chiave.
3. GitHub → Actions → "Pubblica funzione Claude" → Run workflow.

Il workflow copia la chiave in Secret Manager (solo se è cambiata) e pubblica la funzione. Per cambiare chiave basta aggiornare il segreto su GitHub e rilanciare il workflow.
