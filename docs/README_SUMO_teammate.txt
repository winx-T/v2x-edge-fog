PARTIE SUMO
1) python sumo_setup.py --vehicles 50          -> cree sumo/v2x.net.xml, v2x.rou.xml, v2x.sumocfg
2) python sumo_demo.py                         -> demo SUMO-GUI (config D, 3 applications en boucle)
   python sumo_demo.py --config ALL            -> A, B, C puis D
   python sumo_demo.py --config A_CLOUD_ONLY --app Alert
3) python sumo_export_zones.py --vehicles 50 200 350 500 --at 100   -> sumo/zones_N.json
4) python run_experiments.py --vehicles 50 200 350 500 --time 10000 --zones-dir sumo --out results_sumo
5) python plot_results.py results_sumo\summary.csv
Couleurs : vert = Edge (RSU) ; orange = Fog ; rouge = Cloud.

ROND-POINT (demo visuelle)
python sumo_demo.py --config ALL                 -> route avec rond-point au centre + trafic nord/sud
python sumo_demo.py --scenario straight          -> route droite
(les chiffres YAFS et l'export des zones utilisent la route droite)

VILLE COMPACTE (demo par defaut)
python sumo_demo.py --config ALL         -> ville 400 m x 400 m, rond-point central, 60 vehicules agrandis
python sumo_demo.py --scenario straight  -> ancienne route droite de 2,8 km
