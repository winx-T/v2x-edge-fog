# Journal des changements

## Etape 0 — audit

- `src/yafs_simulation/selection.py` : retrait du texte de debogage dans l'exception de routage.
- `requirements.txt` : dependances explicites, alignees sur `pyproject.toml`.
- `README.md` : explication de l'artefact d'occupation des liens YAFS et de l'absence des traces SUMO historiques.
- `results/processed/step0-smoke/` : resultats reels du smoke run A / 50 vehicules / graine 1 / 12 000 ms.
- `results/processed/step0-smoke/` contient aussi les resultats reels d'un run de controle graine 2.
- `results/processed/sumo/` : resume historique regenere depuis les 48 traces SUMO completes (144 lignes detaillees, 48 lignes agregees) ; graphiques actualises.

## Etapes en cours

- `src/yafs_simulation/runner.py`, `experiments/run_experiments.py` : scenario accident one-shot, selection TraCI dans le rayon et injection par la RSU la plus proche ; chaque alerte YAFS est reliee a l'actionneur de sa cible.
- `results_accident/<CONFIG>_50/seed_1/` : executions reelles pour A/B/C/D, 48 cibles notifiees sur 48 dans chaque configuration.
- `src/yafs_simulation/selection.py`, `src/integration/live_sync.py` : table mutable vehicule-RSU et journal de changements ; pas encore integres dans une boucle co-simulee SUMO/YAFS.
- `src/yafs_simulation/runner.py`, `experiments/run_experiments.py` : option `--sync live` et avance successive de SimPy alignee sur SUMO. Prototype reel 50 vehicules / 60 s / pas 0,5 s : 88 handovers journalises.
- `tests/test_live_sync.py` : test du rattachement initial et d'un handover.
- `src/metrics/analyze.py`, `src/metrics/aggregate.py`, `analysis/plot_results.py` : metriques par couche, octets et occupation reseau, agregation multi-graines et graphes supplementaires.
- `results_full/` : campagne snapshot YAFS executee pour 50/200/350/500 vehicules, 4 configurations et graines 1/2/3. Ces donnees sont des sorties d'execution reelles.
- `results_full_sumo/` : seconde campagne complete avec positions SUMO, 48 runs (4 flottes x 4 configurations x 3 graines), resumes et graphiques ; reanalyse validee sur 144 lignes.
- `results_accident/<CONFIG>_50/seed_1/` : executions live reelles des quatre configurations ; 48 cibles recues par run et delais par ID de message YAFS.

## Decisions et limites

- La serie `results_full/` utilise les positions aleatoires ; `results_full_sumo/` utilise les zones SUMO exportees.
- Le mode live a ete valide avec un run YAFS ; la table de routage mobile est utilisee par la selection de chemins.
- Les delais accident sont mesures par ID de message YAFS et apparies a l'actionneur cible.

## Etape 3 — campagne 5 graines + architecture E + tableau de bord temps reel

- `src/yafs_simulation/selection.py` : `AdaptiveSelection` (architecture E) — routage par delai estime minimal (propagation + file + service), file FIFO virtuelle par noeud.
- `experiments/run_experiments.py`, `src/yafs_simulation/runner.py` : accident PHYSIQUE SUMO (setSpeed 0 + interdiction de changer de voie), journalisation positions.csv, pipeline parallele + aggregation CI95 sur 5 graines.
- Campagne generale : 5 architectures x 4 flottes (50/100/350/500) x 5 graines = 100 runs reels dans `results/processed/sumo/summary_agg.csv`. A 350 vehicules, Traffic explose sur C/D (~3041 ms, 0 % de succes) tandis que E reste a ~86 ms.
- Campagne accident : 5 architectures x 50 vehicules x 5 graines = 25 runs dans `results_accident/` — E a le meilleur delai d'alerte (38,0 ms ± 7,5 contre 73,5 pour A).
- `src/api/` : serveur FastAPI (REST + WebSocket rejeu/live, export statique du tableau de bord servi sur le port 3000).
- `v2x-dashboard/` : Next.js + React + ECharts — 3 pages (Telemetrie, Comparaison, Architectures).

### Carte « plan de ville » (telemetrie)

- `v2x-dashboard/src/components/CityMap.tsx` : refonte complete en plan de ville realiste (style carte de navigation sombre) :
  - couche statique offscreen reconstruite au redimensionnement : ilots avec trottoirs, batiments generes de facon deterministe (PRNG seme), deux parcs arbore + etang, rues avec bordures sombres et marquage axial pointille, rond-point centrale (anneau, terre-plein vert, chevrons de sens, passages pieton aux 4 entrees) ;
  - couche dynamique : etat du trafic par segment de rue (vert fluide / ambre ralenti / rouge bloque, calcule depuis la vitesse des vehicules rapportee a la limite du troncon), vehicules orientes (cap par delta de position) et interpoler entre les frames, phares / feux stop selon la vitesse, zones de couverture des deux Fog, rattachements RSU, ondes d'alerte V2X, boussole, echelle 100 m et legende de trafic integrees.
- `v2x-dashboard/src/app/page.tsx` : correction du bug de perte d'evenements — un paquet WebSocket peut contenir plusieurs frames ; TOUTES les nouvelles frames sont desormais traitees (l'accident n'apparait que sur une seule frame, les notifications arrivent en rafale). Verifie en rejeu x16. Cartes KPI : derniere fenetre KPI disponible (les dernieres frames d'une run peuvent etre vides) ; journal : handovers echantillonnes (1/12) pour ne pas noyer les alertes.
- `v2x-dashboard/src/lib/ws.ts` : memoire de flux portee a 2000 frames (une run complete = 300 frames a 0,5 s/pas).

### Mode live : cadencement temps reel + notifications corrigees

- `src/yafs_simulation/runner.py` : nouveau parametre `realtime` — la boucle SUMO est cadencee sur l'horloge murale (1 s simulee = 1 s reelle) pour la demonstration ; les campagnes restent a la vitesse machine. Les handovers du pas sont desormais transmis a l'observer (rattachement initial exclu).
- `src/api/live.py` : `LiveRunner` passe `realtime=True`. Correction de l'appariement des notifications live : la cle utilisait `TOPO.src` (la RSU passerelle) alors que le SINK_M d'une cible porte `TOPO.dst` = vehicule cible et `time_emit == time_out` du COMP_M (logique alignee sur `_write_accident_metrics`) — verifie 46/46 notifications appariees en live. Les frames live portent maintenant aussi les handovers.
- `src/api/replay.py` : les lignes d'initialisation de handovers.csv (`old_rsu` vide -> NaN) produisaient du JSON invalide (`NaN`), silencieusement jete par `JSON.parse` cote navigateur — la frame entiere etait perdue ; elles sont desormais filtrees.

## Livraison Docker — projet complet en une commande

- `Dockerfile` + `docker-compose.yml` + `.dockerignore` : image `python:3.12-slim` (bibliothèques système requises par le binaire sumo du paquet pip : libGL, libX11, etc.), dépendances figées, code + données + tableau de bord pré-construit. `docker compose up --build` suffit ; aucune étape npm, aucun SUMO système.
- `requirements.txt` : pile figée sur l'environnement testé. Piège documenté : `sumo-data` doit rester 1.29.0 (1.29.0.1 embarque une libFOX incompatible, sumo refuse de démarrer).
- `vendor/yafs-3.1.0-py3-none-any.whl` : YAFS 3.1.0 est absent de PyPI ; la roue est construite depuis le commit GitHub épinglé (acsicuib/YAFS@98425c1, branche YAFS3.1) pour une installation reproductible hors ligne.
- `tests/test_live_sync.py` : test unitaire du HandoverTracker (rattachement initial, handover, départ/ré-entrée, compteur et format CSV).
- `README.md` : réécrit en français — démarrage Docker en une commande, pages du tableau de bord, arborescence, installation manuelle, commandes des expériences.

### Tableau de bord — thème clair, icônes, carte

- Dashboard en thème clair uniquement (panneaux blancs, fond `#f1f5f9`), toutes les icônes passées aux pictogrammes Lucide (`lucide-react`) ; plus aucun emoji.
- `CityMap.tsx` : voierie en asphalte sombre (`#3b4454`/`#454f63`) bordée de gris clair — marquages axals dorés, passages piéton blancs, halos de lampadaires chauds ; noms de voies et de parcs décoratifs supprimés (« BD SUMO », « AV. YAFS », …) ; boussole, échelle et légende de trafic restylées en pastilles claires ; info-bulle claire avec ombre ; libellés CLOUD et zone d'alerte recolorés pour le fond clair.

## Jumeau numérique 3D (Three.js) — vue « Ville 3D » sur la télémétrie

- `v2x-dashboard/src/components/CityMap3D.tsx` (nouveau, three@0.188) : scène de nuit synchronisée sur les coordonnées SUMO réelles — grille 5×5 + rond-point (anneau, terre-plein arboré, passages piéton), marquages axiaux dorés et doubles lignes sur les boulevards, îlots surélevés, bâtiments procéduraux déterministes (mêmes graines mulberry32 que le plan 2D) avec fenêtres allumées (texture émissive), deux parcs + étang, lampadaires, arbres instanciés ; zones Fog teintées + frontière centrale, 14 mâts RSU à balise verte, serveurs Fog 1/2, datacenter CLOUD au nord relié par fibres.
- Mêmes flux que le plan 2D : rejeu **et** live. Véhicules instanciés (≤ 520) interpolés entre frames, cap par delta de position ; état du trafic par segment (bandes verte/ambre/rouge) ; accident (balise rouge pulsante + zone d'alerte + ondes), véhicules alertés en ambre, paquets animés le long du chemin de la requête selon l'architecture (A : RSU→Cloud, B : RSU (Edge), C/D/E : RSU→Fog).
- Interaction : OrbitControls (orbite/zoom/panoramique), vues enregistrées Orbite/Haut/Isométrique, survol avec info-bulles (véhicule, RSU, Fog, Cloud, accident), clic sur un véhicule → sélection + **suivi caméra**, clic sur un RSU → couverture + liens vers les véhicules rattachés.
- `page.tsx` : bascule « Plan 2D / Ville 3D » dans l'en-tête de la carte (3D par défaut, chargée dynamiquement, `ssr: false`).
- Correctif three.js décisif (trouvé par bisection Node vs navigateur) : la sphère englobante d'un `InstancedMesh` est calculée au **premier** raycast puis cachée pour toujours — si ce premier raycast arrive avant l'arrivée des véhicules (`count = 0`), la sphère reste vide et le survol des voitures ne marche jamais. Une sphère fixe couvrant la ville (rayon 330 m) est affectée dès la création. Sonde de diagnostic `window.__city3dProbe` conservée pour les tests.

## Ville 3D — bascule en thème clair « journée ensoleillée » + mise à l'échelle

- `CityMap3D.tsx` réécrit : la scène de nuit devient une **scène de jour claire** alignée sur le reste du tableau de bord — ciel bleu clair (`#d7e8f7`) avec brume d'horizon assortie, soleil directionnel chaud **avec ombres portées PCF** (2048², couvrant ville + datacenter), hémisphérique jour + contre-jour bleuté, tone mapping ACES ; la campagne verte claire remplace le sol sombre, la ville pose sur une dalle urbaine claire, les façades passent au clair avec **vitres bleutées** (texture recréée, plus d'émissive « fenêtres allumées »).
- Mise à l'échelle / lisibilité : **véhicules ×1,25** (carrosserie + habitacle vitré + 4 roues fusionnés en une géométrie multi-sommets : la couleur d'instance teinte la carrosserie, pas les pneus) avec **8 peintures réalistes** (blanc, argent, anthracite, rouge, bleu, gris, vert, sable) ; immeubles du centre-ville surélevés (étages bonus par distance au rond-point) + édicules de toit (clim/gaines) ; étiquettes flottantes agrandies, **rendues toujours au-dessus de la géométrie** (`depthTest: false` + `renderOrder` 999) pour ne jamais être masquées par les bâtiments ; lampadaires discrets de jour (halos nocturnes supprimés) ; arbres instanciés à houppiers verts variés.
- Accident renforcé dans la scène claire : rayon d'alerte + faisceau vertical rouge + **sphère d'origine pulsante + étiquette « ACCIDENT V2X »** ; ondes V2X ambre et paquets dorés passés en mélange normal (l'additif se lavait sur fond clair).
- Superposition UI du composant en verre clair (boutons de vues, info-bulle, pastilles d'aide) — plus aucun `slate-950` ; le repli de chargement 3D de `page.tsx` passe aussi au clair.
- Ombres : `PCFSoftShadowMap` a été retiré de three 0.188 (avertissement console) → `PCFShadowMap` explicite.
- Régression complète navigateur (rejeu E_ADAPTIVE) : thème clair confirmé, 50 véhicules instanciés en mouvement, accident (faisceau + marqueur + rayon 300 m) visible, info-bulle véhicule au survol (vitesse/RSU/état), vues Orbite/Haut/Isométrique, bascule 2D/3D intacte, console sans erreur.

## Ville 3D — correctifs de rendu : toits, rond-point, serveurs Fog, véhicules

- **Toits des bâtiments** : les murs posent désormais leur base sur le trottoir (`0,32 + hauteur/2`) et la dalle de toit vient affleurer le sommet du mur — plus aucune dalle qui « flotte » au-dessus du bâtiment ; l'édicule de toit (clim/gaine) repose sur la dalle.
- **Rond-point central reconstruit** : les 4 îlots centraux sont **chanfrinés** au coin qui regarde l'anneau (26 m, équivalent 3D de l'écrêtage circulaire du plan 2D) — l'asphalte annulaire (20,5→31,5 m, un cran plus sombre que les boulevards) n'est plus recouverte par les trottoirs, les 4 bâtiments d'angle qui chevauchaient l'anneau sont exclus (règle déterministe commune 2D/3D, tirages PRNG inchangés) ; chaussée annulaire plane avec **pointillés de voie blancs + ligne de rive**, bordure béton visible, pelouse + tertre engazonné, passages piéton des entrées déplacés **à l'extérieur de l'anneau** (rayon 38 m).
- **Serveurs Fog relogés et restylés** : positions déplacées dans `scenarios/road/city_geometry.json` (Fog 1 → 118,224 ; Fog 2 → 282,176) sur des lots entièrement dégagés (plus de bâtiment à cheval sur la chaussée) ; nouvelle silhouette « mini-datacenter » : dalle béton 16 m, socle coloré lisible à toute échelle, hall clair à arêtes colorées, débord de toit avec bandeau LED, annexe technique, climatiseurs de toit, mât à balise de zone, anneau au sol ; exclusion de bâtiments générés étendue aux lots Fog (2D et 3D, ordre des tirages PRNG strictement préservé).
- **Véhicules agrandis et améliorés** : géométrie plus détaillée (carrosserie, habitacle vitré plus sombre, 4 roues, **phares chauds à l'avant et feux arrière rouges** peints par sommet), échelle ×1,32 (fourgons plus hauts en silhouette ×1,48 verticale), palette étendue à 10 peintures, clignotement ambré doux des véhicules alertés V2X.
- Vérifié au navigateur sur rejeu E_ADAPTIVE : toits collés, rond-point conforme (anneau sombre + îlot vert + marquages), deux serveurs Fog distincts avec bandes colorées sur lots dégagés, 50 véhicules lisibles, aucune erreur console (mis à part les événements synthétiques des tests).
