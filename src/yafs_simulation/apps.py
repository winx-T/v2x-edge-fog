"""
Les applications V2X pour YAFS (definies dans config/apps.yaml).
Chaque vehicule execute toutes les applications ; chaque application est
  Sensor (vehicule) -> Service (Edge/Fog/Cloud selon le placement) -> Actuator (vehicule)
"""
from yafs.application import Application, Message, fractional_selectivity

from common.config import load

_A = load("apps")

# name : (instructions_service, octets_requete, octets_reponse, periode_ms)
APPS = {name: (a["instructions_mi"] * 1e6, a["request_bytes"], a["response_bytes"], a["period_ms"])
        for name, a in _A.items()}
DEADLINE_MS = {name: a["deadline_ms"] for name, a in _A.items()}
PERIOD_MS = {name: a["period_ms"] for name, a in _A.items()}


def create_application(name):
    instr, req_bytes, resp_bytes, _ = APPS[name]
    a = Application(name=name)
    a.set_modules([
        {name + "Sensor":   {"Type": Application.TYPE_SOURCE}},
        {name + "Service":  {"RAM": 10, "Type": Application.TYPE_MODULE}},
        {name + "Actuator": {"Type": Application.TYPE_SINK}},
    ])
    m_a = Message(name + ".A", name + "Sensor", name + "Service",
                  instructions=instr, bytes=req_bytes)
    m_b = Message(name + ".B", name + "Service", name + "Actuator",
                  instructions=1, bytes=resp_bytes)
    a.add_source_messages(m_a)
    a.add_service_module(name + "Service", m_a, m_b, fractional_selectivity, threshold=1.0)
    return a
