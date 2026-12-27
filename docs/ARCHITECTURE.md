# Architecture v0.4

- `api/routers` : contrats HTTP et catalogue AllDebrid.
- `providers` : clients AllDebrid et aria2 avec connexions HTTP réutilisées.
- `services` : stockage sécurisé, arborescence des torrents, tâches de préparation.
- `db` : SQLite, migrations additives et mode WAL.
- `static` : interface monopage, annulation des requêtes obsolètes et polling aria2 uniquement dans la vue Téléchargements.

La table `download_queue` conserve les lots avant leur envoi à aria2. Deux workers préparent indépendamment les tâches et déplient les torrents complets. Après un redémarrage, les tâches en attente reprennent ; les tâches interrompues sont signalées avant toute nouvelle tentative afin d’éviter les doublons potentiels. `recent_destinations` mémorise les répertoires choisis, sans effacer l’historique ni les favoris.
