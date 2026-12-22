"""Reads the YAML files of config/ (cached: each file is read once)."""
import os
from functools import lru_cache

import yaml

from common.paths import CONFIG_DIR


@lru_cache(maxsize=None)
def load(name):
    """load("topology") -> contents of config/topology.yaml as a dict."""
    with open(os.path.join(CONFIG_DIR, name + ".yaml"), encoding="utf-8") as f:
        return yaml.safe_load(f)
