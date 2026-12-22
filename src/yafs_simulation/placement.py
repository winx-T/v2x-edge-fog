"""
Placement des modules de service selon la configuration A, B, C, D ou E.
Meme principe que CloudPlacement (simplePlacement.py) mais sur la/les couche(s) choisie(s).

 - TierPlacement      : UNE couche (architectures statiques A-D).
 - MultiTierPlacement : PLUSIEURS couches (architecture E adaptative) : le service
                        est deploie sur chaque couche autorisee avec le nombre de
                        repliques de cette couche ; le choix de l'instance se fait
                        au routage (AdaptiveSelection).
"""
from yafs_simulation.topology import REPLICAS
from yafs_simulation.architectures import CONFIGS   # noqa: F401  (reexporte)

from yafs.placement import Placement


class TierPlacement(Placement):
    """Deploie les modules du service sur TOUS les noeuds d'une couche."""

    def set_tier(self, tier):
        self.tier = tier

    def initial_allocation(self, sim, app_name):
        ids = sim.topology.find_IDs({"mytag": self.tier})
        app = sim.apps[app_name]
        for module in app.services:
            if module in self.scaleServices:
                for rep in range(0, self.scaleServices[module]):
                    sim.deploy_module(app_name, module, app.services[module], ids)


class MultiTierPlacement(Placement):
    """Deploie les modules du service sur tous les noeuds de CHAQUE couche autorisee.

    Exemple E : Alert sur [rsu, fog] -> 14 RSU x 2 repliques + 2 Fog x 4 repliques.
    Le nombre de repliques par noeud est celui de la couche (config/topology.yaml).
    """

    def set_tiers(self, tiers):
        self.tiers = list(tiers)

    def initial_allocation(self, sim, app_name):
        app = sim.apps[app_name]
        for tier in self.tiers:
            ids = sim.topology.find_IDs({"mytag": tier})
            for module in app.services:
                if module in self.scaleServices:
                    for rep in range(0, REPLICAS.get(tier, 1)):
                        sim.deploy_module(app_name, module, app.services[module], ids)
