# Architecture V0.3

- `api/routers` : contrats HTTP uniquement ;
- `providers` : clients externes AllDebrid et aria2 ;
- `services` : logique métier et sécurité des chemins ;
- `db` : connexion et schéma SQLite ;
- `core` : configuration et erreurs communes.

- `storage_favorites` : favoris du navigateur de stockage.
