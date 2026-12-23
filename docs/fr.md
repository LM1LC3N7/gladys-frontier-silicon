# Radios Frontier Silicon

**Connecteur non officiel, sans lien avec Frontier Smart Technologies ni avec
les marques des radios.** Il fait entrer dans Gladys les radios internet
équipées d'un module Frontier Silicon : Roberts, Hama, Medion, Revo, Lenco,
Auna et bien d'autres, en général celles que pilote l'application **UNDOK**.
Tout reste sur votre réseau local : ni compte, ni cloud.

**Testeurs recherchés** : l'intégration a été vérifiée sur une Pure Evoke
C-F6 ; les autres modèles suivent le protocole tel que l'intégration Home
Assistant l'utilise. Dites-nous sur le forum ce qui marche sur votre modèle,
et ce qui ne marche pas.

Gladys 5.3 ou plus récent est nécessaire.

## Ce que vous obtenez

| Surface                     | Contenu                                                                                                                                                                                                                                                  |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Un appareil par **radio**   | alimentation, volume (l'échelle de la radio, 0-32 sur la plupart des modèles), sourdine, source (DAB, FM, radio internet, Spotify, Bluetooth, AUX… telles que la radio les liste), lecture, pause, précédent, suivant, état de lecture, lecture en cours |
| Lecteur de musique          | le widget **Musique** de Gladys : station ou titre, artiste, album, pochette, lecture et pause, précédent, suivant, aléatoire, répétition, volume, et la bibliothèque (préréglages et sources)                                                           |
| Déclencheur de scène        | **la lecture a changé** : la radio s'est mise à jouer, a changé de station ou de source, ou son titre a changé ; filtre sur la radio, sur « station » ou « titre », sur la source                                                                        |
| Actions de scène            | **jouer un préréglage** (son numéro sur la radio ou son nom, éventuellement sur une autre source d'abord), **changer de source**, **lecture en cours** (station, texte, artiste, album, volume…)                                                         |
| Widget                      | **Radio internet** : lecture en cours, volume, alimentation, et les préréglages en boutons                                                                                                                                                               |
| Boutons de la configuration | **Tester les radios**, **Lister les préréglages** d'une radio                                                                                                                                                                                            |

## Mise en route

1. Installez l'intégration et ouvrez **Découverte** : les radios qui
   répondent sur votre réseau sont listées (Gladys les interroge en SSDP).
   Ajoutez la vôtre.
2. Une radio manque ? Son adresse va dans **Adresses des radios** (une IP ou
   un nom d'hôte, plusieurs séparées par des virgules), puis relancez la
   recherche. Donnez une adresse fixe à vos radios dans votre box : une radio
   qui a changé d'adresse est retrouvée par une nouvelle recherche dans
   Découverte.
3. Le **code PIN** : les radios sortent d'usine avec 1234 ; laissez alors le
   champ vide. Si vous l'avez changé (menu Réglages > Réseau > Configuration
   PIN NetRemote), saisissez-le ici.
4. Placez le widget **Musique** ou le widget **Radio internet** sur un tableau
   de bord et choisissez une radio.

Une radio ajoutée avec une version précédente ? Ouvrez **Découverte**, lancez
la recherche, puis cliquez sur **Mettre à jour** sur la radio : elle reçoit
les fonctions du lecteur de musique, et vos scènes sont conservées.

Chaque radio est lue toutes les 30 secondes (option **Intervalle de
rafraîchissement**), toutes les 5 secondes pendant une minute après une
commande. Certains modèles quittent le réseau en veille : ils apparaissent
**hors ligne** (et éteints) et sont réessayés une fois par minute, sans bruit.

## Lecteur de musique

Le widget **Musique** de Gladys pilote la radio comme un lecteur :

- **Ce qui joue** : en radio, le titre est la station et la ligne du dessous
  ce qu'elle diffuse ; en Spotify ou en lecture de fichiers, le titre,
  l'artiste, l'album et la progression.
- **Lecture et pause** : une source en direct (radio internet, DAB, FM, AUX)
  n'a pas de pause ; Gladys coupe alors le son, et **lecture** le remet. La
  radio continue de recevoir la station pendant ce temps. Radio en veille,
  **lecture** l'allume.
- **Précédent, suivant, aléatoire, répétition, avance rapide** : selon la
  source. En DAB et en FM, précédent et suivant cherchent une autre station ;
  la radio internet n'en a pas. Une commande que la source n'a pas affiche une
  erreur.
- **Toutes les radios Internet** : quand la radio est sur sa source radio
  Internet, le dossier qui porte le nom de cette source (**Radio internet**
  par exemple) ouvre ses menus (par pays, par genre, stations populaires…), et
  la recherche trouve aussi les stations de son annuaire. Ces menus ne se
  lisent que radio allumée et sur cette source. Ouvrir un dossier ne change pas
  ce que vous écoutez.
- **Bibliothèque et recherche** : les préréglages de la source actuelle, et
  le dossier **Sources**. La radio ne donne que les préréglages de sa source
  actuelle : ceux des autres apparaissent après y être passé une fois.
- **Pochettes** : les logos des stations et les pochettes sont en général sur
  Internet. Ils ne s'affichent que si vous activez **Afficher les pochettes
  depuis Internet** dans la configuration.

L'action de scène **Lancer une musique sur une enceinte** joue un préréglage,
une station ou une source de cette bibliothèque. Pour une scène, préférez un
préréglage : une station peut changer de nom ou quitter l'annuaire. Les radios n'ont pas de file d'attente.

## Scènes

- **La lecture a changé** : choisissez une radio (ou aucune pour toutes), et
  éventuellement ce qui a changé (**la station ou la source**, ou **le titre
  sur la même station**) et la source. Variables : le nom de la radio, la
  station ou le titre (`name`), le texte (le morceau en radio internet, le
  texte défilant en DAB), l'artiste, l'album, la source et un résumé sur une
  ligne. Les changements faits depuis Gladys (un préréglage joué par une
  scène, une source choisie depuis le tableau de bord) ne le déclenchent
  pas : une scène ne peut jamais boucler à travers la radio. En DAB, le texte
  défilant change souvent : filtrez sur « station » si seule la station vous
  intéresse.
- **Jouer un préréglage** : la radio, le préréglage (`3` comme sur la radio,
  ou un nom comme `France Inter`), et éventuellement la source à prendre
  d'abord (`DAB`, `FM`, `radio internet`… : chaque source a ses propres
  préréglages). La radio est allumée si besoin. Le bouton **Lister les
  préréglages** montre ce qu'une radio a enregistré.
- **Changer de source** : la radio et la source, par le nom que la radio
  affiche ou `DAB`, `FM`, `radio internet`, `Spotify`, `Bluetooth`, `AUX`.
- **Lecture en cours** donne `power`, `playing`, `name`, `text`, `artist`,
  `summary`, `volume`… pour un message ou une condition. Les actions
  suivantes de la scène les trouvent dans leur liste de variables (écrites
  `{{<étape>.<action>.<clé>}}`, par exemple `{{0.0.summary}}` quand cette
  action est la première de la scène).

L'état de lecture vaut 0 en pause, 1 en lecture, 2 à l'arrêt ou en veille, 3
pendant le chargement.

L'action générique **Contrôler un appareil** pilote aussi l'alimentation, le
volume, la source et les boutons de lecture. **Sourdine** est affichée par
Gladys comme un bouton : chaque appui active ou coupe la sourdine.

## Bon à savoir

- Aucune session n'est ouverte sur la radio : l'application UNDOK continue de
  fonctionner à côté de Gladys (une session l'expulserait, les radios n'en
  acceptent qu'une).
- Les préréglages ne sont lus qu'au besoin (un widget, une scène, le bouton),
  jamais en tâche de fond : les lire met la radio en mode « navigation »,
  comme le fait l'application UNDOK.
- Les radios traitent une requête à la fois : Gladys n'en envoie jamais deux
  en même temps, et attend un instant après chaque changement.

## Dépannage

- **Aucune radio dans Découverte** : la recherche demande un réseau qui
  laisse passer le multicast (pas de VLAN entre Gladys et la radio) ;
  saisissez plutôt l'adresse de la radio dans la configuration. Vérifiez qu'elle répond : **Tester les
  radios**.
- **« Aucune valeur enregistrée »** dans la liste d'appareils : pour lecture
  et pause, mettez la radio à jour dans Découverte (voir plus haut).
  Précédent et suivant ne s'affichent en boutons que dans le widget
  **Musique**.
- **« refuse le code PIN »** : saisissez le PIN de la radio dans la
  configuration.
- **Hors ligne** : la radio est débranchée, en veille profonde (certains
  modèles coupent leur Wi-Fi ; cherchez une option « veille réseau » ou
  « garder le réseau connecté » dans leur menu), ou elle a changé d'adresse :
  relancez la recherche dans Découverte.
- Journaux : le niveau de log de l'intégration se règle avec la variable
  `LOG_LEVEL`. Le code PIN n'y apparaît jamais.

## Confidentialité

L'intégration ne parle qu'à vos radios, sur votre réseau local. Rien ne
quitte votre maison, sauf si vous activez **Afficher les pochettes depuis
Internet** : elle télécharge alors les images à l'adresse que donne la radio,
et le serveur qui les héberge voit votre adresse publique et l'image
demandée.

Frontier Silicon et son logo sont des marques de Frontier Smart Technologies Ltd. Cette intégration est non officielle, sans lien avec Frontier Smart Technologies Ltd ni approuvée par Frontier Smart Technologies Ltd.
