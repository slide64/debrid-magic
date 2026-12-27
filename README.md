[![Developed with ChatGPT](https://img.shields.io/badge/Developed%20with-ChatGPT-10A37F)](https://chatgpt.com/)

# Debrid Magic v0.5.2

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

## Stockages locaux et réseau (v0.5)

Dans **Stockages**, ajoute un dossier local ou un partage SMB/NFS, donne-lui un nom.
Les stockages disponibles sont proposés dans **Explorateur** et dans **Télécharger**.
Tu peux les renommer et retirer un stockage sans supprimer son contenu. Le stockage
initial reste protégé pour conserver les chemins de téléchargement existants.

### Dossiers locaux complémentaires

Le Compose principal donne directement accès aux volumes locaux sous
`/DATA` et `/media` dans app et aria2. Le dossier initial `STORAGE_HOST_PATH`
reste inchangé ; un dossier complémentaire `STORAGE_LOCAL_HOST_PATH` reste
facultatif. Pour un autre système Linux, adapte `STORAGE_DATA_HOST_PATH`
et `STORAGE_MEDIA_HOST_PATH` aux deux arbres de données autorisés.
Ne monte pas la racine système `/`.

### Monter SMB/NFS directement depuis Debrid Magic (Linux)

Utilise à la place **`docker-compose.mounts.yml`**, qui reprend les mêmes chemins
de données et noms de conteneurs. Dans Arcane, remplace le Compose du projet
existant par ce fichier ; conserve `.env`, `data/` et `aria2-config/`.

Une préparation unique du dossier dédié sur l'hôte Docker est indispensable pour
la propagation des montages entre conteneurs. Exemple (en root sur ZimaOS/Linux) :

```bash
MOUNT_DIR=/DATA/AppData/debrid-magic/mounts
mkdir -p "$MOUNT_DIR"
mountpoint -q "$MOUNT_DIR" || mount --bind "$MOUNT_DIR" "$MOUNT_DIR"
mount --make-rshared "$MOUNT_DIR"
chmod 0555 "$MOUNT_DIR"
findmnt -T "$MOUNT_DIR" -o TARGET,PROPAGATION
```

Le résultat doit indiquer `shared`. Ne modifie pas la propagation de la racine
du système. Il faut que ce montage partagé soit rétabli avant le démarrage du
projet après un redémarrage de l'hôte (persistance selon la distribution).
Dans les variables Arcane / .env :
`MOUNT_HOST_PATH=/DATA/AppData/debrid-magic/mounts`.
Rebuild des services `app` et `mounts`, puis déploiement du projet existant.

Depuis le menu Stockages :
- SMB : IPv4 ou DNS du serveur, nom du partage (sans `//serveur/`),
  utilisateur/mot de passe et domaine facultatif, version SMB2.1/3.x.
  Sans utilisateur, le service tente une connexion invité.
- NFS : IPv4 ou DNS, export absolu (ex. `/volume1/Downloads`), NFS 4.1/4/3.
  Le serveur NFS doit autoriser le client et l'écriture (UID/GID, root_squash).
- Reconnecter réessaie un montage configuré après une indisponibilité.
  Si les identifiants sont erronés, retire puis recrée le stockage.
- Le retrait refuse les téléchargements actifs, en attente ou en préparation.
  Le démontage est normal, jamais forcé ni récursif.

Le noyau Linux de l'hôte doit prendre en charge CIFS/NFS et Docker doit être
rootful, avec support de la propagation des bind mounts.
Seul le service `mounts` reçoit SYS_ADMIN et le profil AppArmor non confiné.
Il n'a ni socket Docker, ni port publié. Cette capacité reste sensible :
réserve le service à un réseau local de confiance. Les identifiants SMB sont
conservés sur l'hôte dans `mount-config/` (répertoire 0700, fichiers 0600,
**non chiffrés**), jamais dans Git. Le service tente de remonter les partages
au démarrage. Le chemin de repli vide est protégé en écriture ; aria2 perd
DAC_OVERRIDE et DAC_READ_SEARCH dans ce Compose, donc les permissions locales
et distantes doivent autoriser les écritures nécessaires.

Le statut « Monté » confirme la présence du montage, pas la disponibilité
instantanée du serveur. Un NFS hard indisponible peut bloquer les opérations
sur ce partage jusqu'au retour du serveur ; ne force pas son démontage
pendant un transfert.

### Télécharger sur ce PC

Sélectionne les fichiers dans Torrents ou Liens débridés, clique Télécharger puis
**Télécharger sur ce PC**. Le navigateur reçoit les fichiers via Debrid Magic
en flux HTTP, sans fichier temporaire enregistré sur le serveur et sans aria2.
Les liens sont valables deux heures (ou jusqu'au redémarrage de l'application).
Le navigateur choisit le dossier de téléchargement et peut demander
l'autorisation de téléchargements multiples. Les fichiers d'un torrent
sont téléchargés séparément : le navigateur ne reconstitue pas ses dossiers.
La bande passante du serveur est utilisée pour le transfert vers le PC.
Un proxy inverse doit permettre les flux longs et les gros fichiers.

Documentation Docker : [propagation des bind mounts](https://docs.docker.com/engine/storage/bind-mounts/#configure-bind-propagation).

Dans l’Explorateur, sélectionne un fichier existant puis **Télécharger sur ce PC** pour le récupérer depuis le stockage.


### ZimaOS : accéder aux disques locaux

Le **`docker-compose.yml`** principal suffit pour accéder aux volumes locaux
de ZimaOS. Le **`docker-compose.mounts.yml`** ajoute la possibilité de monter
des partages SMB/NFS depuis Debrid Magic. Les deux fichiers historiques
`docker-compose.zimaos-local.yml` et `docker-compose.zimaos.yml` restent disponibles
avec les mêmes configurations respectives. Utilise le même projet Arcane.
Aucun changement des variables existantes n'est nécessaire : les anciens
stockages restent inchangés.

Les deux Compose montent `/DATA` et `/media` dans app et aria2 aux mêmes
chemins que sur l'hôte. Dans **Stockages → Ajouter → Dossier local → Source**,
choisis « ZimaOS – données (/DATA) » ou « ZimaOS – disques (/media) ».
Si `/DATA/.media` existe, une troisième source permet d'y accéder.
Choisis le dossier ou le disque, donne-lui un nom et ajoute-le.
Les liens symboliques ZimaOS vers d'autres dossiers de données autorisés
sont suivis dans ce sélecteur. Les racines générales et les dossiers
AppData ne sont pas proposés comme destinations ; les autres chemins
système ne sont pas montés. Les deux arbres de données sont accessibles
en lecture/écriture aux conteneurs : ce Compose est prévu uniquement
pour un réseau local de confiance. Après ajout d'un nouveau disque ou
modification des montages de l'hôte, redéploie les conteneurs pour actualiser
les bind mounts. Vérifie que le disque est monté sur l'hôte avant d'écrire.
