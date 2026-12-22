# Simulation parameters and why

All values live in `config/`. This page says where each one comes from. Values marked
**assumption** are our own modelling choice, not taken from a standard: say so on the slides.

## 1. Model fix (not a parameter): links are pipelined

YAFS 3.1 keeps a link busy for *transmission + propagation*. A link with an 85 ms delay
therefore accepts only one message every 85 ms (about 12 messages/s) whatever its bandwidth.
That bug, not the Cloud itself, is what made every Cloud placement collapse in the first
results (Alert in Cloud: 4.9 s). `src/yafs_simulation/network.py` (`V2XSim`) keeps the link
busy for the transmission time only and adds the propagation delay on top, as on a real link.
`LINK_MODEL = "yafs"` restores the original behaviour.

## 2. Network (`config/topology.yaml`, `links`)

| Link | Before | Now | Why |
|---|---|---|---|
| Vehicle - RSU bandwidth | 27 Mbit/s | 27 Mbit/s | Highest IEEE 802.11p rate in a 10 MHz channel (3 to 27 Mbit/s). Kept. Limitation: YAFS gives each car its own link, so radio contention between cars is **not** modelled. |
| Vehicle - RSU delay | 1 ms | 1 ms | One radio hop, a few hundred metres. |
| RSU - Fog delay | 15 ms | **5 ms** | The Fog server is in the same district, a few km of metro fibre and a couple of switches away. Measurements of edge servers give round trips around 10 ms (Charyyev et al., "Latency Comparison of Cloud Datacenters and Edge Servers", IEEE GLOBECOM 2020). 5 ms one way = 10 ms round trip. With 15 ms, a Fog alert needed 30 ms of pure travel and could never meet a 20 ms deadline. |
| RSU - Fog bandwidth | 1 Gbit/s | 1 Gbit/s | Ordinary metro fibre port. Kept. |
| Fog - Cloud delay | 85 ms | **30 ms** | RSU to Cloud is now 35 ms one way, about 70 ms round trip, inside the 50 to 100 ms cloud round trip given by the course guide and by cloud measurements in the same study. 85 ms (170 ms+ round trip) is intercontinental. |
| Fog - Cloud bandwidth | 100 Mbit/s | **1 Gbit/s** | A regional backhaul serving hundreds of cars is at least 1 Gbit/s; 100 Mbit/s is a small office line. **Assumption** (order of magnitude). |

## 3. Computing (`config/topology.yaml`, `tiers`)

| Tier | MIPS | Copies per node | Why |
|---|---|---|---|
| RSU (Edge) | 1000 | 2 | Kept from the teammate (EdgeCloudSim-style VM sizes). Small box at the roadside. |
| Fog | 4000 | 4 | Kept. A small district server: 4 x 4000 MIPS. |
| Cloud | 10000 | 8 | Kept. Each copy is the fastest of the three tiers. |

How YAFS uses them: each copy is an independent server with the node's full MIPS and its own
queue; service time = instructions / MIPS. These sizes are **assumptions**; their ratio
(Edge < Fog < Cloud) is what matters. The Fog size sets where Fog saturates (see results).

## 4. Applications (`config/apps.yaml`)

| App | Before | Now | Why |
|---|---|---|---|
| Alert: 500 B request, 200 B reply, every 500 ms, 5 MI | same | same | Size of an ETSI CAM/DENM safety message (a few hundred bytes); rate 2 Hz is inside the CAM range of 1 to 10 Hz (ETSI EN 302 637-2). |
| Alert deadline | 20 ms | 20 ms | 3GPP TS 22.185 asks 100 ms for most V2X messages and **20 ms for pre-crash sensing**. A collision alert is the pre-crash case. It is now reachable from the Edge and the Fog, not from the Cloud. |
| Traffic: 20 kB, 5 kB, every 2 s, 200 MI, 500 ms deadline | same | same | Non-safety service; 500 ms is the guide's deadline for non-critical tasks. |
| HDMap request | 3 MB | **50 kB** | A car does not upload 3 MB every 10 s: it reports detected changes (position, a few objects) and downloads the updated tile. 3 MB x 200 cars every 10 s = 480 Mbit/s, which flooded every link and delayed Alert messages queued behind it. **Assumption** (order of magnitude). |
| HDMap reply | 2 MB | **500 kB** | One map tile update, compressed. **Assumption**. Still big enough to show head-of-line blocking: while a car downloads it (about 150 ms at 27 Mbit/s), its Alert replies wait, which is why Edge Alert success is 98.6 % and not 100 %. |
| HDMap work | 2000 MI | **1000 MI** | Map matching of a tile delta. With 2000 MI the Cloud copies were over 100 % busy at 500 cars from HDMap alone. **Assumption**. |
| HDMap: every 10 s, 5 s deadline | same | same | Not safety-critical. |

## 5. Runs (`config/simulation.yaml`)

| Setting | Before | Now | Why |
|---|---|---|---|
| Duration | 10 s | **60 s** | Long enough for queues to reach a steady state; each HDMap request is sent about 6 times per car. |
| Measurement window | whole run | **5 s to 55 s** | Skip the empty start (warm-up) and the last 5 s (= largest deadline), so a request is not counted as lost just because the run ended. |
| Seeds | 1 | **1 to 5** | Results are mean +/- 95 % confidence interval (Student t) over 5 seeds. Seeds change the request times; car positions come from SUMO and are the same for every seed. |
| Positions | random | **SUMO** (`scenarios/road/zones_N.json`) | Exported by `python -m mobility.export_zones --vehicles 50 200 350 500 --at 202`: a 2.8 km road with 14 zones of 200 m, cars spread over 200 s; t = 202 s so the 500th car is on the road. |

## 6. What the re-tuned results show (`results/processed/sumo/`)

- **Alert (20 ms)**: Edge about 8 ms (98.6 % in time), Fog about 15 ms (98.5 %), Cloud about
  74 ms (0 %). Only Edge and Fog can serve a pre-crash alert.
- **Traffic (500 ms)**: Fog is fastest at low load (71 ms against 101 ms for Cloud) but
  saturates above about 300 cars (Fog copies 100 % busy, 3 s at 350 cars, 12 s at 500);
  the Cloud keeps about 100 ms up to 500 cars. Fog capacity is the limit, not distance.
- **HDMap**: about 345 ms everywhere, always in time.
- Before the fixes, Cloud latencies were in seconds because of the link bug and the 3 MB
  uploads, not because of the Cloud's distance.
