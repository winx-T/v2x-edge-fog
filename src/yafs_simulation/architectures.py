"""Les 4 architectures A-D (config/architectures.yaml), sans dependance a YAFS
(utilisable par la demo SUMO)."""
from common.config import load

# couche ("mytag" des noeuds) ou chaque application est deployee
CONFIGS = dict(load("architectures"))
