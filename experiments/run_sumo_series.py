"""
Lance la serie complete avec les positions SUMO (commande courte) :
    python experiments/run_sumo_series.py
Equivalent a :
    python experiments/run_experiments.py --sumo --jobs 4
(fleets, duree et graines : config/simulation.yaml)
Options facultatives : python experiments/run_sumo_series.py 50 200      (tailles de flotte)
"""
import os, sys

from run_experiments import main

if __name__ == "__main__":      # obligatoire sous Windows (processus paralleles en mode "spawn")
    sizes = [a for a in sys.argv[1:] if a.isdigit()]
    # 4 simulations en parallele au plus : ~260 Mo de memoire chacune a 500 vehicules
    argv = ["--sumo", "--jobs", str(min(4, os.cpu_count() or 1))]
    if sizes:
        argv += ["--vehicles"] + sizes
    main(argv)