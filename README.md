[![Developed with ChatGPT](https://img.shields.io/badge/Developed%20with-ChatGPT-10A37F)](https://chatgpt.com/)

# Debrid Magic v0.5.13

Gestionnaire de téléchargements Docker pour AllDebrid. Interface web, téléchargement autonome avec aria2 et choix du dossier de destination.

## Fonctionnalités

- Torrents AllDebrid avec sélection des fichiers et dossiers, individuellement ou en lot.
- Liens sauvegardés sur AllDebrid, sans affichage ni consultation de l’historique distant.
- Suppression des torrents entiers et liens sauvegardés sélectionnés, individuellement ou par lot. Les torrents non prêts peuvent être sélectionnés pour suppression mais pas téléchargés. Une sélection partielle de fichiers ne supprime pas le torrent entier.
- Suppression des éléments visibles et sélectionnés uniquement ; les fichiers locaux ne sont jamais supprimés par ces actions. La suppression d’un torrent peut invalider ses liens encore utilisés : termine les téléchargements associés, les préparations identifiables sont protégées.
- Sélecteur de destination avec les derniers dossiers utilisés.
- File de préparation persistante : les liens sont débridés côté serveur et transmis à aria2 en arrière-plan.
- Téléchargements côté serveur via aria2 et tableau de bord.
- Explorateur des fichiers et dossiers : arborescence déroulante, création, renommage, déplacement, décompression et suppression par lots avec confirmation.
- Historique persistant dans SQLite.

## Installation

Récupérer uniquement `docker-compose.yml` et `.env.example` dans un dossier de projet Docker Compose, puis :

```bash
cp .env.example .env
```

Renseigner les variables du fichier `.env` local :

- `ALLDEBRID_API_KEY` : clé API AllDebrid personnelle.
- `ARIA2_RPC_SECRET` : secret aléatoire pour aria2 (générable avec `openssl rand -hex 32`).
- `STORAGE_DATA_HOST_PATH` : premier stockage local (par défaut `/DATA`).
- `STORAGE_DOWNLOAD_HOST_PATH` : deuxième stockage local (par défaut `/media/Download`).
- `WEB_PORT` : port HTTP (8079 par défaut).

Ne jamais publier le fichier `.env`.

```bash
docker compose up -d --build
```

Le build récupère automatiquement le code depuis ce dépôt public, sans jeton GitHub. Les dossiers locaux `data/` et `aria2-config/` conservent les données et la configuration. Les fichiers sont téléchargés dans le stockage sélectionné. Le chemin historique `/storage` reste associé à `/DATA/Downloads` par défaut, ou à l’ancienne variable `STORAGE_HOST_PATH` si elle est encore définie.

Interface : `http://IP_DU_SERVEUR:8079` (adapter le port si nécessaire).

L'application ne possède pas encore d'authentification intégrée. Réserver son accès au réseau local de confiance et ne pas l'exposer directement à Internet.

## Mise à jour

Depuis le même dossier de projet, conserver `.env` et les données, puis récupérer le Compose actualisé si nécessaire et lancer :

```bash
docker compose build --pull app
docker compose up -d
```

## Explorateur

- La flèche devant un dossier déplie son contenu ; un double-clic sur son nom ouvre le dossier.
- Dans les Torrents, Liens débridés, Téléchargements, Explorateur et la liste de téléchargement PC : clic simple = sélection unique, Ctrl+clic = ajouter/retirer, Maj+clic = sélectionner une plage visible. Les cases à cocher restent utilisables. Sur Mac, Cmd remplace Ctrl.
- Dans Téléchargements, les actions groupées ne s’appliquent qu’aux tâches compatibles avec l’action choisie.
- Un dossier coché sélectionne tout son contenu ; décocher un enfant retire
  sa branche de la sélection récursive.
- Les boutons permettent de créer un dossier, de renommer un seul élément
  ou de déplacer/supprimer la sélection après confirmation.
- **Déplacer** permet de choisir un dossier du stockage actuel ou d’un autre stockage nommé. Aucun fichier existant n’est écrasé. Le renommage atomique est privilégié ; sur un volume qui ne le prend pas en charge, un lien physique sans écrasement ou une copie exclusive est utilisé. En cas de copie, l’inventaire et les tailles sont vérifiés ainsi que l’absence de modification de la source, avant suppression de l’original. Si le volume ne permet pas la publication atomique, une copie en cours peut être visible à destination ; en cas d’interruption, vérifie les deux emplacements avant de relancer.
- Dans la fenêtre **Déplacer**, crée un nouveau dossier avec **Créer ici** ; le sélecteur ouvre automatiquement ce dossier, puis **Déplacer ici** confirme la destination.
- **Décompresser** : sélectionne un ou plusieurs fichiers d’archive, choisis le stockage et le dossier de destination. Chaque archive est extraite dans un nouveau sous-dossier portant son nom ; les originaux sont conservés. Formats : ZIP, 7z, RAR, TAR (y compris gzip, bzip2, xz, zstd), gzip/bzip2/xz seuls. Les parties numérotées sont recherchées dans le même dossier ; la prise en charge des variantes RAR dépend de libarchive. Les archives protégées par mot de passe, les liens, les chemins dangereux, les archives incomplètes ou corrompues sont refusés. Aucun écrasement ; une réserve d’espace de 64 Mio est maintenue. Une extraction interrompue par un redémarrage peut laisser un dossier partiel.
- Le déplacement ou la décompression continue côté serveur pendant la navigation. Évite de reconstruire le conteneur pendant un déplacement ; après une interruption, vérifie les deux emplacements avant de relancer. Les nouveaux téléchargements attendent la fin du déplacement pour leur préparation.
- Les téléchargements actifs et les points de montage imbriqués sont protégés.
- Le thème clair est utilisé par défaut ; le thème sombre est disponible via
  le bouton en haut de page.

## Stockages locaux

Dans **Stockages**, ajoute un dossier local et donne-lui un nom.
Les stockages disponibles sont proposés dans **Explorateur** et dans **Télécharger**.
Tu peux les renommer et retirer un stockage sans supprimer son contenu. Seuls
les stockages nommés sont affichés comme destinations. Le stockage initial
historique est conservé en arrière-plan pour les anciens téléchargements.

### Les deux stockages locaux

Les Compose exposent par défaut uniquement les dossiers de données `/DATA`
et `/media/Download` dans le sélecteur. Les deux répertoires doivent exister
sur l'hôte. Dans `.env` :

```env
STORAGE_DATA_HOST_PATH=/DATA
STORAGE_DOWNLOAD_HOST_PATH=/media/Download
```

Le chemin historique des téléchargements reste conservé pour ne pas déplacer
les fichiers ni casser les téléchargements enregistrés. Si tu avais un
`STORAGE_HOST_PATH` personnalisé, conserve-le ; sinon le dossier Downloads
du premier stockage est utilisé pour les anciens chemins.
Les anciens stockages en dehors de ces deux arbres ne seront plus accessibles ;
leurs fichiers ne sont pas supprimés. Ne monte pas la racine système `/`.

### Montages existants

Les montages SMB/NFS doivent être effectués par le système hôte avant le
déploiement, sous l'un des deux dossiers locaux autorisés. Le service de
montage dédié a été retiré des Compose. Les anciens enregistrements réseau
sont conservés sans être proposés dans l'interface et aucun fichier n'est
supprimé. Termine les transferts existants avant de retirer l'ancien service
de montage. Les volumes locaux et les montages déjà effectués par l'hôte
restent accessibles.

### Télécharger sur ce PC

Sélectionne les fichiers dans Torrents ou Liens débridés, clique Télécharger puis
**Télécharger sur ce PC**. Le navigateur reçoit les fichiers via Debrid Magic
en flux HTTP, sans fichier temporaire enregistré sur le serveur et sans aria2.
Les liens sont valables deux heures d'inactivité (ou jusqu'au redémarrage de l'application).

- **Télécharger dans un dossier** : dans Chrome ou Edge, depuis une adresse HTTPS
  (ou un contexte local sécurisé), sélectionne une seule fois un dossier sur le PC.
  Debrid Magic crée un dossier au nom de chaque torrent et conserve les sous-dossiers.
  Un dossier déjà présent n'est pas réutilisé : un suffixe est ajouté. Le transfert
  est suivi dans la fenêtre et peut être annulé ; garde cette fenêtre ouverte.
- **Télécharger en ZIP** : compatible également avec HTTP. L'archive unique
  conserve la même arborescence et porte le nom du torrent si un seul est choisi.
  Le ZIP est produit en flux, sans compression et avec ZIP64 pour les gros fichiers,
  sans constituer toute l'archive en mémoire ou sur le disque du serveur.
  Le navigateur gère l'enregistrement et l'annulation ; la décompression est à faire sur le PC.
- Le téléchargement individuel reste disponible sur chaque ligne.

La bande passante du serveur est utilisée pour le transfert vers le PC.
Un proxy inverse doit permettre les flux longs et les gros fichiers.

Documentation Docker : [propagation des bind mounts](https://docs.docker.com/engine/storage/bind-mounts/#configure-bind-propagation).



### ZimaOS : accéder aux stockages locaux

Utilise `docker-compose.yml` pour les stockages locaux. Les anciens noms de Compose restent compatibles et utilisent la même configuration sans service de montage.
Dans **Stockages → Ajouter → Dossier local → Source**, seuls
« /DATA » et « /media/Download » sont proposés. Choisis leur racine ou un
sous-dossier, donne-lui un nom et ajoute-le.
Les liens symboliques sont suivis lorsqu'ils mènent à un emplacement autorisé.
Les dossiers AppData restent protégés dans le sélecteur. Les deux arbres de
données sont accessibles en lecture/écriture aux conteneurs : ce Compose est
prévu uniquement pour un réseau local de confiance. Redéploie les conteneurs
après une modification des montages de l'hôte et vérifie que les dossiers
sont effectivement montés avant d'écrire.
