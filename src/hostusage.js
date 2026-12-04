// What a node spends outside its pods (node drawer). metrics-server gives the
// node total and the pods; the difference is the kernel (network processing,
// WireGuard / IPsec encryption, disk I/O, RAID), kubelet, containerd and
// anything run on the host. node_exporter splits it by CPU mode, and the
// network and disk counters usually say why.
//
// Needs Prometheus with node_exporter (instance = <node IP>:<port>) and
// cAdvisor (container_cpu_usage_seconds_total with a node label).

const VIRTUAL = 'lo|lxc.*|cilium_(host|net|vxlan)|veth.*|cni.*|flannel.*|vxlan.*|kube-ipvs.*|docker.*|br-.*|nodelocaldns|genev.*|tunl.*';

export async function hostUsage(prom, { name, ip, reEscape, q, span, step }) {
  const inst = `instance=~"${reEscape(ip)}:[0-9]+"`;
  const node = `node="${q(name)}"`;
  const pods = `sum(rate(container_cpu_usage_seconds_total{${node},container!="",container!="POD"}[5m]))`;
  const [modes, podCpu, cores, rx, tx, busy, rd, wr] = await Promise.all([
    prom.instant(`sum by (mode) (rate(node_cpu_seconds_total{${inst}}[5m]))`),
    prom.instant(pods),
    prom.instant(`count(node_cpu_seconds_total{${inst},mode="idle"})`),
    prom.instant(`sum by (device) (rate(node_network_receive_bytes_total{${inst},device!~"${VIRTUAL}"}[5m]))`),
    prom.instant(`sum by (device) (rate(node_network_transmit_bytes_total{${inst},device!~"${VIRTUAL}"}[5m]))`),
    prom.instant(`sum by (device) (rate(node_disk_io_time_seconds_total{${inst}}[5m]))`),
    prom.instant(`sum by (device) (rate(node_disk_read_bytes_total{${inst}}[5m]))`),
    prom.instant(`sum by (device) (rate(node_disk_written_bytes_total{${inst}}[5m]))`),
  ]);
  if (!modes.length) return { error: `no node_exporter series for ${ip}` };
  const mode = Object.fromEntries(modes.map((m) => [m.labels.mode, m.value]));
  const byDev = (rows) => new Map(rows.map((r) => [r.labels.device, r.value]));
  const rxM = byDev(rx);
  const txM = byDev(tx);
  const net = [...new Set([...rxM.keys(), ...txM.keys()])]
    .map((device) => ({ device, rx: rxM.get(device) ?? 0, tx: txM.get(device) ?? 0, tunnel: /^(wg|cilium_wg|tun|ipsec|xfrm)/.test(device) }))
    .filter((d) => d.rx + d.tx > 0)
    .sort((a, b) => b.rx + b.tx - (a.rx + a.tx));
  const rdM = byDev(rd);
  const wrM = byDev(wr);
  const disks = busy
    .map((b) => ({ device: b.labels.device, busy: b.value, read: rdM.get(b.labels.device) ?? 0, write: wrM.get(b.labels.device) ?? 0 }))
    .filter((d) => d.busy > 0.005 || d.read + d.write > 1e5)
    .sort((a, b) => b.busy - a.busy);

  // Over the drawer's range: pods vs the kernel modes, to see when it started.
  const end = Math.floor(Date.now() / 1000 / step) * step;
  const start = end - span;
  const win = `${Math.max(120, step * 2)}s`;
  let chart = null;
  try {
    const [m, p] = await Promise.all([
      prom.queryRange(`sum by (mode) (rate(node_cpu_seconds_total{${inst},mode=~"system|softirq|irq|iowait|user"}[${win}]))`, start, end, step),
      prom.queryRange(`sum(rate(container_cpu_usage_seconds_total{${node},container!="",container!="POD"}[${win}]))`, start, end, step),
    ]);
    const series = (k) => m.find((s) => s.labels.mode === k)?.points ?? [];
    chart = { start: start * 1000, end: end * 1000, step: step * 1000, pods: p[0]?.points ?? [], system: series('system'), softirq: series('softirq'), irq: series('irq'), iowait: series('iowait'), user: series('user') };
  } catch (err) {
    chart = { error: err.message };
  }

  const busyCores = Object.entries(mode).filter(([k]) => !['idle', 'iowait', 'steal'].includes(k)).reduce((s, [, v]) => s + v, 0);
  const podCores = podCpu[0]?.value ?? null;
  return {
    cores: cores[0]?.value ?? null,
    modes: mode,
    busy: busyCores,
    pods: podCores,
    outside: podCores != null ? Math.max(0, busyCores - podCores) : null,
    kernel: (mode.system ?? 0) + (mode.softirq ?? 0) + (mode.irq ?? 0),
    net,
    disks,
    chart,
    hints: hints(mode, net, disks),
  };
}

// Plain-words guesses at where the time outside pods goes.
export function hints(mode, net, disks) {
  const out = [];
  const softirq = mode.softirq ?? 0;
  const system = mode.system ?? 0;
  const totalNet = net.filter((d) => !d.tunnel).reduce((s, d) => s + d.rx + d.tx, 0);
  const tunnel = net.filter((d) => d.tunnel).sort((a, b) => b.rx + b.tx - (a.rx + a.tx))[0];
  if (softirq >= 0.3 || (system >= 0.5 && totalNet > 20e6)) {
    if (tunnel && tunnel.rx + tunnel.tx > 10e6)
      out.push(`Network processing in the kernel: ${fmtRate(tunnel.tx)} out / ${fmtRate(tunnel.rx)} in through the ${tunnel.device} tunnel. Encrypting it (WireGuard / IPsec) is kernel CPU, counted as system and softirq — no pod is charged for it.`);
    else if (totalNet > 20e6) out.push(`Network processing in the kernel: ${fmtRate(totalNet)} through the network cards. Packet handling is softirq, not charged to any pod.`);
  }
  const iowait = mode.iowait ?? 0;
  // A little iowait is normal on any busy node; say something only when it is a real share of time.
  const hot = disks.filter((d) => d.busy > 0.6);
  if (iowait >= 0.5 || hot.length) out.push(`Disk I/O: iowait ${iowait.toFixed(2)} cores${hot.length ? `; busy: ${hot.map((d) => `${d.device} ${Math.round(d.busy * 100)}%`).join(', ')}` : ''}. RAID (md) and LVM / dm-crypt work is kernel time too.`);
  return out;
}

const fmtRate = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB/s` : b >= 1e6 ? `${(b / 1e6).toFixed(0)} MB/s` : `${(b / 1e3).toFixed(0)} kB/s`);
