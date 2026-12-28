# Changelog

## 0.5.14

- Sélection et copie des noms, chemins, tailles, dates et autres informations dans les listes et fenêtres de Debrid Magic, avec conservation du clic/Ctrl/Maj.
- Dans l’explorateur, l’icône du dossier permet de l’ouvrir et son nom reste du texte sélectionnable. La progression aria2 n’interrompt plus une sélection de texte en cours.

## 0.5.13

- Noms des torrents sélectionnables et copiables en texte, sans perdre la sélection des lignes par clic, Ctrl ou Maj. La flèche reste le contrôle d’ouverture des fichiers.

## 0.5.12

- Téléchargement groupé sur PC : choix d’un dossier via Chrome/Edge en contexte sécurisé, avec arborescence et nom des torrents, suivi et annulation.
- Alternative HTTP : une seule archive ZIP64 sans compression, générée en flux sans fichier temporaire serveur, avec le même classement.
- Détection des conflits de noms et conservation des fichiers déjà présents.

## 0.5.11

- Menu Liens débridés simplifié : uniquement les liens sauvegardés, avec téléchargement et suppression par lots.
- Suppression de la consultation et de la purge de l’historique AllDebrid, sans effacer les données distantes ni l’historique local des téléchargements.

## 0.5.10

- Suppression individuelle ou groupée des torrents AllDebrid, y compris les torrents non prêts, avec protection des préparations identifiables.
- Suppression des liens sauvegardés sélectionnés et bouton distinct de purge globale de l’historique, selon les capacités de l’API officielle.
- Confirmation et actualisation des listes, sans suppression des fichiers locaux.

## 0.5.9

- Décompression individuelle ou groupée dans l’explorateur : choix du dossier et suivi serveur, archives originales conservées.
- Lecture ZIP, 7z, RAR, TAR et compressions courantes via libarchive ; détection des volumes numérotés et protection des chemins, doublons et espace disque.

## 0.5.8

- Correction de l’erreur 22 (EINVAL) sur les volumes ne prenant pas en charge le renommage atomique sans écrasement. Repli sécurisé par lien physique ou copie exclusive vérifiée.
- Résultat des déplacements compact avec détails déroulants, sans saturer l’explorateur lors d’un échec groupé.

## 0.5.7

- Création d’un dossier directement dans la fenêtre de déplacement, avec ouverture automatique du nouveau dossier et conservation de la sélection.

## 0.5.6

- Déplacement groupé de fichiers et dossiers entre stockages locaux nommés, sans écrasement, avec confirmation et suivi en arrière-plan.
- Clic, Ctrl+clic, Maj+clic et cases à cocher dans les listes de fichiers et téléchargements.
- Actions groupées compatibles dans Téléchargements et sélection dans la liste de téléchargement PC.
- Protection des fichiers actifs et des racines de stockage pendant un déplacement.

## 0.5.5

- Explorateur : arborescence déroulante chargée à la demande, cases à cocher, renommage et suppression groupée avec confirmation.
- Retrait des favoris, du choix de destination et du téléchargement de l’explorateur.
- Thème clair par défaut, thème sombre facultatif.
- Stockages locaux uniquement ; retrait du service de montage réseau SMB/NFS des Compose.

## 0.5.4

- Seuls les stockages nommés sont proposés dans le sélecteur, l’explorateur et les favoris ; aucun retour au stockage historique.
- Bouton Télécharger sur ce PC vert, de même style que Télécharger ici.
- Choix /media/Download par défaut lors de l’ajout d’un stockage.

## 0.5.3

- Deux sources locales seulement : /DATA et /media/Download, configurables dans .env.
- Retrait d'« Autres dossiers locaux » et des sources supplémentaires du sélecteur.
- Conservation du chemin historique /storage et des données existantes.

## 0.5.2

- Accès direct aux volumes locaux /DATA et /media dans les Compose principaux.
- Aucun service de montage ni privilège supplémentaire requis pour le stockage local.
- Variables facultatives pour adapter les chemins des volumes aux autres hôtes Linux.

## 0.5.1

- Compose dédié à ZimaOS : accès aux données /DATA, disques /media et /DATA/.media si présent.
- Sélecteur de dossiers locaux avec résolution des liens symboliques ZimaOS autorisés.
- Conservation de tous les anciens chemins et noms de stockage.

## 0.5.0

- Stockages nommés locaux, SMB et NFS, avec gestion depuis l’interface.
- Téléchargement navigateur individuel et par lot, en flux HTTP.
- Compose réseau optionnel, sans modification des données existantes.


## 0.4.0

- Interface Debrid Magic : Torrents et Liens débridés, sélection individuelle ou par lots.
- Arborescence déroulante et sélection des dossiers.
- Catalogue des liens sauvegardés et récents AllDebrid.
- Destination commune avec historique persisté et navigation légère.
- File de préparation SQLite et travailleurs asynchrones ; liens différés gérés.
- Actualisations limitées à la vue active, annulation des réponses obsolètes et mise à jour ciblée des téléchargements.
- Suppression visible dans l’explorateur avec confirmation.
- Volumes, noms Docker et données existantes conservés.

## 0.3.0

- Explorateur affichant dossiers et fichiers.
- Navigation par double-clic.
- Fil d’Ariane.
- Sélection visuelle des éléments.
- Menu contextuel.
- Renommage des fichiers et dossiers.
- Suppression avec confirmation et gestion des dossiers non vides.
- Destinations favorites persistées dans SQLite.
- Icônes suivant les extensions.
- Migration SQLite automatique.

## 0.2.0

- Ajout du shell SPA.
- Ajout du tableau de bord.
- Ajout des contrôles aria2.
- Refonte complète de l’interface.
- Navigation sans rechargement.

## 0.1.0

- Architecture modulaire initiale.
