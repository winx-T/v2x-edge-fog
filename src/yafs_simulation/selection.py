"""
Routage V2X pour YAFS.

Classes :
 - V2XSelection      : socle commun (attachement vehicule-RSU, graphe de routage,
                       reponses vers le vehicule d'origine).
 - NearestSelection  : requete vers le deploiement le PLUS PROCHE (nombre de sauts
                       minimal), repartition tournante entre repliques a egalite.
                       (architectures statiques A, B, C, D)
 - AdaptiveSelection : architecture E adaptative : chaque requete est dirigee vers
                       l'instance qui minimise le DELAI TOTAL ESTIME
                       (propagation + attente de file + service) parmi les couches
                       autorisees pour l'application. Les files sont estimees a partir
                       de l'historique de routage et des temps de service deterministes
                       (instructions / IPT du noeud) : politique de type
                       "Join-Shortest-Queue / Least-Work-Left".

Reponse (xxx.B) : vers le vehicule d'origine, identifie par message.original_DES_src.
(MinimumPath du tutoriel garde le DERNIER deploiement : inutilisable avec 14 RSU.)
"""
import heapq
import math

import networkx as nx
from yafs.selection import Selection


class V2XSelection(Selection):
    """Socle commun aux politiques de routage du projet."""

    def __init__(self, vehicle_rsu=None):
        self.rr = {}          # compteurs de repartition tournante
        self.cache = {}       # (src, dst) -> chemin
        self.origin = {}      # (app, id du message) -> DES du capteur d'origine
        self.vehicle_rsu = vehicle_rsu if vehicle_rsu is not None else {}
        self._G = None        # graphe de routage courant (reconstruit apres handover)
        self._physical = None

    # ------------------------------------------------------------ attachements
    def update_vehicle_rsu(self, vehicle_node, rsu_node):
        """Met a jour l'attachement courant et invalide les chemins calcules."""
        if self.vehicle_rsu.get(vehicle_node) != rsu_node:
            self.vehicle_rsu[vehicle_node] = rsu_node
            self.cache.clear()
            self._G = None

    def update_vehicle_rsu_batch(self, assignments):
        """Applique une serie d'attachements (noeud vehicule -> noeud RSU)."""
        changed = []
        for vehicle, rsu in assignments.items():
            previous = self.vehicle_rsu.get(vehicle)
            if previous != rsu:
                self.vehicle_rsu[vehicle] = rsu
                changed.append((vehicle, previous, rsu))
        if changed:
            self.cache.clear()
            self._G = None       # le graphe ne sera reconstruit qu'au prochain message
        return changed

    # ------------------------------------------------------------ graphe
    def _current_graph(self, sim):
        """Graphe de routage courant (liens radio pointes vers la RSU de rattachement).

        Optimisation v2 : le graphe n'est plus copie a chaque message mais seulement
        lorsqu'un handover a eu lieu depuis la derniere construction.
        """
        if self._G is not None:
            return self._G
        physical = self._physical if self._physical is not None else sim.topology.G
        self._physical = physical
        G = nx.Graph(physical)            # copie legere (une seule par handover) ; graphe NON oriente
        for vehicle, rsu in self.vehicle_rsu.items():
            parents = list(G.neighbors(vehicle))
            if parents == [rsu]:
                continue
            physical_parents = list(physical.neighbors(vehicle))
            attrs = dict(physical.edges[physical_parents[0], vehicle]) if physical_parents else {}
            # Conserve tous les liens physiques pour les messages deja en vol.
            physical.add_edge(rsu, vehicle, **attrs)
            for parent in parents:
                G.remove_edge(parent, vehicle)
            G.add_edge(rsu, vehicle, **attrs)
        self._G = G
        return G

    def _path(self, G, src, dst):
        key = (src, dst)
        if key not in self.cache:
            self.cache[key] = list(nx.shortest_path(G, source=src, target=dst))
        return self.cache[key]

    # ------------------------------------------------------------ reponses
    def _reply_path(self, sim, app_name, message, topology_src, alloc_DES, DES_dst, G):
        """Route la reponse (xxx.B) vers l'actionneur du vehicule d'origine."""
        origin = message.original_DES_src
        if origin is None:
            # YAFS 3.x ne recopie pas original_DES_src dans la reponse ;
            # on retrouve l'origine grace a l'id du message (conserve par YAFS).
            origin = self.origin.pop((app_name, message.id), None)
        if origin is None:
            raise RuntimeError(
                "message.original_DES_src est vide pour %s : le coeur de YAFS ne "
                "propage pas l'origine." % message.name)
        target_node = alloc_DES[origin]
        for des in DES_dst:
            if alloc_DES[des] == target_node:
                return [self._path(G, topology_src, target_node)], [des]
        raise RuntimeError("Aucun actionneur sur le noeud %s" % target_node)

    def _record_origin(self, app_name, message):
        if message.original_DES_src is not None:
            self.origin[(app_name, message.id)] = message.original_DES_src


class NearestSelection(V2XSelection):
    """Routage statique (A-D) : deploiement le plus proche, round-robin a egalite."""

    def get_path(self, sim, app_name, message, topology_src, alloc_DES,
                 alloc_module, traffic, from_des):
        G = self._current_graph(sim)
        DES_dst = alloc_module[app_name][message.dst]

        # ---- reponse vers le vehicule d'origine ----
        if message.name.endswith(".B"):
            return self._reply_path(sim, app_name, message, topology_src, alloc_DES, DES_dst, G)

        # ---- requete vers le deploiement le plus proche ----
        self._record_origin(app_name, message)
        cands = []
        for des in DES_dst:
            node = alloc_DES[des]
            p = self._path(G, topology_src, node)
            cands.append((len(p), des, node, p))
        shortest = min(c[0] for c in cands)
        ties = sorted([c for c in cands if c[0] == shortest], key=lambda c: c[1])
        key = (message.dst, ties[0][2])
        k = self.rr.get(key, 0)
        self.rr[key] = (k + 1) % len(ties)
        _, des, _, path = ties[k % len(ties)]
        return [path], [des]


class AdaptiveSelection(V2XSelection):
    """Architecture E adaptative : routage a moindre delai estime.

    Pour chaque requete, parmi les instances de service des couches autorisees
    pour l'application (ex. Alert sur [rsu, fog], Traffic sur [fog, cloud]), on
    choisit celle qui minimise :

        delai_estime = 2 x propagation(vehicule -> instance)
                       + attente_estimee_de_file
                       + temps_de_service

    L'attente est estimee par une file FIFO virtuelle par instance : le temps de
    service est deterministe (instructions / IPT du noeud) et le routeur connait
    tout ce qu'il a deja envoye. En pratique, la requete reste sur la couche la
    plus proche tant que ses files sont courtes, puis deborde vers la couche
    suivante quand la charge monte (ex. rafale d'alertes de l'accident sur une
    seule RSU, saturation du Fog au-dela de ~300 vehicules).
    """

    def __init__(self, tiers_by_app=None, vehicle_rsu=None, overflow_bias_ms=1.0):
        """
        tiers_by_app : {application: [noms de couches autorisees]} ; None = tout.
        overflow_bias_ms : marge (ms) en faveur de la couche la plus proche :
                           on ne deborde que si l'on gagne au moins ce gain.
        """
        super().__init__(vehicle_rsu=vehicle_rsu)
        self.tiers_by_app = tiers_by_app or {}
        self.overflow_bias_ms = overflow_bias_ms
        self.free_at = {}          # DES instance -> instant (ms) de fin de service estime
        self.choices = {}          # (app, couche) -> nombre de requetes routed (stats)

    def _allowed_nodes(self, sim, app_name):
        """Ensemble des noeuds autorises pour l'application (via les tags mytag)."""
        allowed = self.tiers_by_app.get(app_name)
        if not allowed:
            return None
        nodes = set()
        for tier in allowed:
            nodes.update(sim.topology.find_IDs({"mytag": tier}))
        return nodes

    def get_path(self, sim, app_name, message, topology_src, alloc_DES,
                 alloc_module, traffic, from_des):
        G = self._current_graph(sim)
        DES_dst = alloc_module[app_name][message.dst]

        # ---- reponse vers le vehicule d'origine ----
        if message.name.endswith(".B"):
            return self._reply_path(sim, app_name, message, topology_src, alloc_DES, DES_dst, G)

        # ---- requete : choix de l'instance a moindre delai estime ----
        self._record_origin(app_name, message)
        allowed = self._allowed_nodes(sim, app_name)
        now = sim.env.now
        best = None        # (estimation, sauts, des, node, path, propagation)
        nearest = None     # (sauts, des, node, path, propagation) : couche la plus proche
        for des in DES_dst:
            node = alloc_DES[des]
            if allowed is not None and node not in allowed:
                continue
            path = self._path(G, topology_src, node)
            hops = len(path)
            # propagation aller = somme des delais PR des liens du chemin
            prop = 0.0
            for a, b in zip(path, path[1:]):
                prop += G.edges[a, b].get("PR", 0.0)
            if nearest is None or hops < nearest[0]:
                nearest = (hops, des, node, path, prop)
            # estimation de file pour cette instance
            ipt = sim.topology.nodeAttributes[node].get("IPT", 1)
            service = message.inst / ipt if ipt else 0.0
            arrival = now + prop                     # arrivee estimee au noeud de service
            free = self.free_at.get(des, 0.0)
            wait = max(0.0, free - arrival)
            estimate = 2.0 * prop + wait + service    # aller + service + retour (meme propagation)
            if best is None or estimate < best[0]:
                best = (estimate, hops, des, node, path, prop, wait, service)
        if best is None:
            raise RuntimeError("Aucune instance autorisee pour %s" % app_name)

        # preference pour la couche la plus proche : on ne debordE que si le gain
        # depasse la marge (evite les micro-allees-retours entre couches).
        chosen = best
        if nearest is not None and nearest[1] != best[1]:
            hops_n, des_n, node_n, path_n, prop_n = nearest
            ipt_n = sim.topology.nodeAttributes[node_n].get("IPT", 1)
            service_n = message.inst / ipt_n if ipt_n else 0.0
            free_n = self.free_at.get(des_n, 0.0)
            wait_n = max(0.0, free_n - (now + prop_n))
            estimate_n = 2.0 * prop_n + wait_n + service_n
            if estimate_n <= best[0] + self.overflow_bias_ms:
                chosen = (estimate_n, hops_n, des_n, node_n, path_n, prop_n, wait_n, service_n)

        # mise a jour de la file virtuelle de l'instance choisie
        _, _, des, node, path, prop, _, service = chosen
        arrival = now + prop
        free = self.free_at.get(des, 0.0)
        self.free_at[des] = max(free, arrival) + service
        # stats : quelle couche a servi cette requete
        tag = sim.topology.nodeAttributes[node].get("mytag", "?")
        self.choices[(app_name, tag)] = self.choices.get((app_name, tag), 0) + 1
        return [path], [des]
