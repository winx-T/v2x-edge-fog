"""
YAFS Sim with a corrected link model.

In YAFS 3.1 (core.Sim.__network_process) a link stays busy for
transmission + propagation time. So a link with a 85 ms delay can only start
one message every 85 ms (about 12 messages/s, whatever its bandwidth), and every
long-delay link becomes a bottleneck. A real link is busy only while it pushes the
bits out (transmission); the propagation delay is added to each message but
messages travel one behind the other in the fibre.

V2XSim overrides that one process:
    start    = max(now, link free time)          (FIFO queue on the link)
    link free time = start + transmission
    arrival  = start + transmission + propagation
Everything else (metrics, rerouting on failure) is unchanged.
Set LINK_MODEL = "yafs" to get the original behaviour back.
"""
from yafs.core import Sim
from yafs.topology import Topology

LINK_MODEL = "pipelined"     # "pipelined" (corrected) or "yafs" (original)


class V2XSim(Sim):

    def _Sim__network_process(self):          # replaces Sim.__network_process
        if LINK_MODEL == "yafs":
            yield from Sim._Sim__network_process(self)
            return
        self.last_busy_time = {}
        while not self.stop:
            message = yield self.network_ctrl_pipe.get()

            if not message.path or message.path[-1] == message.dst_int or len(message.path) == 1:
                pipe_id = "%s%s%i" % (message.app_name, message.dst, message.idDES)
                message.timestamp_rec = self.env.now
                self.consumer_pipes[pipe_id].put(message)
                continue

            if (isinstance(message.dst_int, str) and len(message.dst_int) == 0) or \
                    (isinstance(message.dst_int, int) and message.dst_int < 0):
                src_int = message.path[0]
                message.dst_int = message.path[1]
            else:
                src_int = message.dst_int
                message.dst_int = message.path[message.path.index(message.dst_int) + 1]
            link = (src_int, message.dst_int)

            edge = self.topology.get_edge(link)
            transmit = message.bytes / (edge[Topology.LINK_BW] * 1000000.0)   # ms
            propagation = edge[Topology.LINK_PR]                              # ms
            self.metrics.insert_link(
                {"id": message.id, "type": self.LINK_METRIC, "src": link[0], "dst": link[1],
                 "app": message.app_name, "latency": transmit + propagation,
                 "message": message.name, "ctime": self.env.now, "size": message.bytes,
                 "buffer": self.network_pump})

            free_at = self.last_busy_time.get(link, 0.0)
            wait = max(0.0, free_at - self.env.now)                 # queueing on the link
            self.last_busy_time[link] = self.env.now + wait + transmit
            self.env.process(self._Sim__wait_message(message, transmit + propagation, wait))
