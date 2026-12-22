"""Folders of the repository, found from this file so scripts work from any directory."""
import os

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
CONFIG_DIR = os.path.join(ROOT, "config")
ROAD_DIR = os.path.join(ROOT, "scenarios", "road")      # SUMO network, routes, zones_N.json
RAW_DIR = os.path.join(ROOT, "results", "raw")          # YAFS traces (not in git)
PROCESSED_DIR = os.path.join(ROOT, "results", "processed")  # summaries and charts
