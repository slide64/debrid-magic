[![Developed with ChatGPT](https://img.shields.io/badge/Developed%20with-ChatGPT-10A37F)](https://chatgpt.com/)

# Debrid Magic v0.4

Gestionnaire de téléchargements Docker pour AllDebrid. Interface web, téléchargement autonome avec aria2 et choix du dossier de destination.

## Fonctionnalités

- Torrents AllDebrid avec sélection des fichiers et dossiers, individuellement ou en lot.
- Liens sauvegardés et historique AllDebrid (l’historique doit être activé sur le compte, et ne conserve que trois jours).
- Sélecteur de destination avec les derniers dossiers utilisés.
- File de préparation persistante : les liens sont débridés côté serveur et transmis à aria2 en arrière-plan.
- Téléchargements côté serveur via aria2 et tableau de bord.
- Explorateur des fichiers et dossiers : navigation, création, renommage, favoris et suppression avec confirmation.
- Historique et favoris persistants dans SQLite.

## Installation

Récupérer uniquement `docker-compose.yml` et `.env.example` dans un dossier de projet Docker Compose, puis :

```bash
cp .env.example .env
```

Renseigner les variables du fichier `.env` local :

- `ALLDEBRID_API_KEY` : clé API AllDebrid personnelle.
- `ARIA2_RPC_SECRET` : secret aléatoire pour aria2 (générable avec `openssl rand -hex 32`).
- `STORAGE_HOST_PATH` : dossier de téléchargement sur l'hôte (par défaut dans le modèle : `/DATA/Downloads`).
- `WEB_PORT` : port HTTP (8079 par défaut).

Ne jamais publier le fichier `.env`.

```bash
docker compose up -d --build
```

Le build récupère automatiquement le code depuis ce dépôt public, sans jeton GitHub. Les dossiers locaux `data/` et `aria2-config/` conservent les données et la configuration. Les fichiers téléchargés sont stockés sous `STORAGE_HOST_PATH`.

Interface : `http://IP_DU_SERVEUR:8079` (adapter le port si nécessaire).

L'application ne possède pas encore d'authentification intégrée. Réserver son accès au réseau local de confiance et ne pas l'exposer directement à Internet.

## Mise à jour

Depuis le même dossier de projet, conserver `.env` et les données, puis récupérer le Compose actualisé si nécessaire et lancer :

```bash
docker compose build --pull app
docker compose up -d
```

## Explorateur

- Double-clic : ouvrir un dossier.
- Clic simple : sélectionner ; boutons Renommer et Supprimer dans la barre d’actions.
- Clic droit : ouvrir, utiliser comme destination, ajouter aux favoris, renommer ou supprimer.
- Les favoris et dernières destinations sont enregistrés dans `data/app.db`. La suppression définitive et la suppression récursive d’un dossier non vide demandent une confirmation.
