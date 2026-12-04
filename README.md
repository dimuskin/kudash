<p align="center"><img src="docs/icon.svg" alt="" width="112"></p>

<h1 align="center">kudash</h1>

<p align="center">
  <a href="https://github.com/dimuskin/kudash/actions/workflows/ci.yml"><img src="https://github.com/dimuskin/kudash/actions/workflows/ci.yml/badge.svg" alt="ci"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/dimuskin/kudash" alt="license"></a>
  <a href="https://kudash.terra.ee/"><img src="https://img.shields.io/badge/demo-live-brightgreen" alt="demo"></a>
</p>

A read-only dashboard for one Kubernetes cluster: health, workloads, pods, network, storage, RBAC and events, with maps that trace traffic, data and rights from an ingress host down to a pod. It runs on Node ≥ 20 with no npm dependencies, as one small container, and has been used on RKE2, k3s, AKS, EKS and GKE (Autopilot included).

**Live demo: https://kudash.terra.ee/** (the demo image below, on a snapshot of a small cluster).

![Overview](docs/screenshots/01-overview.png)

![Network traffic over time](docs/screenshots/12-network.png)

More screenshots in [docs/screenshots](docs/screenshots/): [network map](docs/screenshots/13-network-map.png), [storage](docs/screenshots/15-storage.png), [node panel](docs/screenshots/06-node-detail.png), [workloads](docs/screenshots/09-workloads.png), [security](docs/screenshots/17-security.png), [what roles allow](docs/screenshots/18-security-full.png).

**Try it without a cluster:** `docker run --rm -p 8080:8080 ghcr.io/dimuskin/kudash:demo`, then open http://localhost:8080. The demo image carries a snapshot of a small k3d cluster with some things broken on purpose.

Or with Docker Compose, a `docker-compose.yml` like this (or the [compose.yaml](compose.yaml) in this repo) and `docker compose up -d`:

```yaml
services:
  kudash:
    image: ghcr.io/dimuskin/kudash:demo
    ports:
      - "8080:8080"
    environment:
      CLUSTER_NAME: demo
    read_only: true
    restart: unless-stopped
```

It reads from three sources:

- the **API server**, through its own read-only ServiceAccount ([deploy/rbac.yaml](deploy/rbac.yaml));
- **metrics-server**, for current CPU and memory;
- optionally, the cluster's **own Prometheus** (kube-prometheus-stack), for things the API doesn't know: restarts over time, CPU throttling, memory against the limit, node disks and firing alerts.
  Without it everything from the API still works (current CPU / memory come from metrics-server); a blue note on Overview, Nodes, Pods and Storage says what is missing there: firing alerts, history charts, restarts over a full hour, memory near the limit, throttling, node disk and volume fill. If `PROM_URL` is set but most queries fail, the same note is yellow and quotes the error.

> **Tabs:** Overview (with Prometheus charts up to 7 days), Nodes, Workloads, Pods, Network (map of hosts → load balancers → ingress controllers → services → workloads), Storage (volume fill, growth and forecast, and a map of where data lives), Security (RBAC: who may do what, with a map from workloads to rights) and Events, with detail panels for pods, nodes, workloads, PVCs, namespaces, Services, Ingresses, ServiceAccounts / users / groups, roles and bindings. The maps share one small renderer ([public/flowmap.js](public/flowmap.js)).

## What it shows

**Simple mode** (header button "◉ Simple", or `?simple` in the URL; with `?simple&tv` for a wall screen) is one page for the person on call: is the cluster OK, and what to do if not. No tabs, no jargon:
1. one sentence with a traffic light — "Everything is working", "Needs attention: N things", or the worst problem itself ("api keeps crashing"); grey "No fresh data" when the dashboard has not reached the cluster for 3 polls;
2. nodes up, apps OK, CPU / memory in use, alerts firing;
3. up to 6 problem cards, serious first: what broke, what it means, **what to do** (with the `kubectl` command where one helps). Findings about one thing are one card (a crash-looping Deployment's restarts, stuck rollout and missing replicas), the same finding on many sites is one card with a list (old certificates, open paths). Only critical and warning findings; info notes stay in the detailed view. Critical Prometheus alerts are cards too; warning alerts are one card with the list of alert names. Each card says how long it has been going on (`for 25m`; `for 2h+` / `already there` when it predates the dashboard's start) and is tagged **new** in its first 15 minutes. **Known, hide** on a card hides it for 4 hours, in this browser only (localStorage): it moves to a "Known, hidden" line under the cards (with "show" to undo) and stops counting in the headline. It comes back earlier when it changes: a worse severity, or a new item joins it (another volume, another alert); a moving number (91% → 93%) does not count as a change;
4. **Last hour** — what changed, newest first: nodes that joined, left (from the dashboard's own history) or stopped responding; Deployments with a new version (a ReplicaSet created in the hour, with the image tag) and whether it is healthy; StatefulSet / DaemonSet pods recreated; new workloads (several in one namespace within 15 minutes are one line); HPA scaling; out-of-memory kills, evictions; container restarts. Built in [src/changes.js](src/changes.js);
5. three charts over time, in plain units: CPU and memory in use as % of what the nodes can give to apps, and pods in trouble (pending pods and container restarts); from Prometheus with its 1h–7d range, else from the dashboard's own metrics-server history;
6. one tile per application (namespace), green / yellow / red; click for its panel.

On a wide screen (1400px+) problems are on the left, Last hour and applications on the right, charts below. On a wall screen (`?simple&tv`) the page is dark unless a theme was picked explicitly, and it is scaled to fit the screen with no scrolling (down to 40%; the largest zoom at which it fits, re-checked on every refresh and resize). In Simple mode, when a serious problem appears that was not there on the previous refresh, the screen edge flashes red for a few seconds (a steady frame with reduced motion).

The wording comes from rules in [public/simple.js](public/simple.js) over the same issues the detailed view shows; a finding no rule knows keeps its original title and hint.

**Overview**
- **Tiles:**
  - cluster state (worst issue), plus whether the API server's `/readyz` passes;
  - nodes ready;
  - pods by phase;
  - CPU and memory: used / requested / allocatable, with sparklines;
  - container restarts in the last hour;
  - warning events in the last hour;
  - firing Prometheus alerts.
- **Attention** (at the bottom of the page; the Cluster tile has the counts): one list, worst first. Pod problems are grouped by workload, so one broken Deployment is one line.
  - **critical:** node NotReady; API server not ready; a pod in `CrashLoopBackOff`, `ImagePullBackOff`, `CreateContainerConfigError` and similar; a Deployment or StatefulSet with no available replicas.
  - **warning:**
    - node pressure (Memory / Disk / PID) or `NetworkUnavailable`;
    - a pod Pending longer than `POD_PENDING_MINUTES`, with the scheduler's message;
    - `OOMKilled` in the last hour;
    - ≥ `RESTARTS_WARN` restarts in an hour;
    - a pod Running but NotReady for over 2 minutes;
    - replicas short for longer than `ROLLOUT_STUCK_MINUTES`, or `ProgressDeadlineExceeded`;
    - a DaemonSet not ready on every node;
    - a failed Job, or a CronJob whose newest run failed;
    - memory (RSS) ≥ `MEMORY_LIMIT_WARN_PERCENT` of the limit;
    - a node's requests ≥ `NODE_REQUESTS_WARN_PERCENT` of allocatable;
    - a node filesystem ≥ `DISK_WARN_PERCENT`;
    - PodDisruptionBudgets that allow no disruption while pods exist (one line for all; usually `minAvailable: 1` on a single replica): a node drain waits on them;
    - an HPA that cannot scale (`ScalingActive` / `AbleToScale` false).
  - **info:** cordoned node; CPU throttled ≥ `THROTTLING_INFO_PERCENT`; Evicted pods; pods without a memory limit (one line for all of them); workloads whose replicas (≥ 2) all run on one node.
  - Deliberately **not** flagged: `:latest` images, a missing PDB, single replicas, and distribution-specific node conditions (RKE2's `EtcdIsVoter=True` is normal).
- **Prometheus alerts:** what the cluster's own Prometheus is firing, minus `Watchdog` and `InfoInhibitor`. These are listed beside the dashboard's own findings, not merged with them. One card per rule, critical first: severity, how many objects, how long it has been firing (oldest `activeAt`), the rule's summary (or, for one object, its description), a runbook link, and a chip per object it fires for (click opens the workload / pod / node / PVC; hover for its own description). The object is taken from object labels first (`deployment`, `daemonset`, `horizontalpodautoscaler`, `poddisruptionbudget`, …), then `pod`, then `node`: kube-state-metrics alerts also carry `pod=<the kube-state-metrics pod>`, which is the scrape target, not the subject.
- **Topology:**
  - one column per role (control-plane, worker);
  - each node has CPU and memory meters with a requests tick;
  - each pod on it is a square coloured by status;
  - click a node to open its card.
- **Load:** with Prometheus, five charts over 1h / 6h / 24h / 7d (`?range=7d` links straight to one):
  - **cluster CPU and memory**, used against requested, with allocatable in the subtitle (as a line it would flatten everything else). Requested comes from kube-state-metrics, which counts app containers only; the tile above counts like the scheduler, `max(containers, largest init container)`, so it can be a little higher;
  - **network**: traffic in / out of all nodes on their physical interfaces (pod, CNI and tunnel devices left out, as on the Network tab);
  - **CPU of the busiest three nodes** over the window, the rest summed as *other*;
  - **pending pods and container restarts**, restarts as a count per window (per 2m at 1h, per 30m at 7d), which shows restart storms an hour-long view would miss.

  Without Prometheus, the same place shows the in-memory metrics-server history over 15m / 1h / 3h.
- **Requested vs used**, per node pool: all nodes of the pool together, CPU and memory as two bars on one scale — requested on top, used now below, one colour per namespace — or per workload, with the **colour by namespace / workload** switch (the 8 biggest by share of the pool, the rest grey) — a band joining each one's two pieces (narrowing = reserved but idle), and a legend with each one's share of CPU / memory (click to open it). It says so in plain words when the pool is **booked but idle** (requests ≥ 80% of allocatable, pods using under a third of them: new pods may not fit although the nodes are idle) and counts pods with no requests at all. A link opens the Workloads list sorted by CPU requested. On GKE Autopilot the balloon pods are left out.

**Nodes** shows a card per node, grouped by role:
- kubelet version, IP, zone and instance type;
- meters for CPU and memory used; under each, a strip of what each namespace requested (top) and uses now (thin, below), in the same namespace colours as the Overview, with the requested and limits %;
- **kernel**: CPU the node spends outside its pods (network, disks, system daemons) — node-exporter busy minus cAdvisor pod CPU, or roughly from metrics-server without Prometheus; amber from 0.5 core and a third of what the node is busy with; the node panel has the breakdown;
- pods against max-pods with the slots left once 80% are used (a finding from 90%: a full node takes no new pods, whatever CPU and memory are free — on EKS max-pods follows the instance type's network interfaces), and every real filesystem from node-exporter;
- conditions, taints and sparklines;
- its pods, with how many have problems (OS, kernel version and runtime are in the node panel).

**Nodes** shows the node cards per node pool (AKS / EKS / GKE pool, or role); the pool's head line says how much of it is requested and what the nodes use.

**GKE Autopilot** is detected (balloon pods, `autopilot.gke.io/*` annotations, `gk3-` nodes; see [src/autopilot.js](src/autopilot.js)) and read differently: Google sizes the nodes to the requests, so "node requests near 100%" is not reported there, and a banner on Nodes says so. Balloon pods (`component=gke-system-balloon-pod`, spare capacity) are left out of node, pool, namespace and cluster requests and shown as "held" instead. Workloads whose containers set no requests run on Autopilot's defaults (0.5 CPU / 2 GiB on the default class), which Autopilot bills for: they get an **AP default** badge and one finding listing them with what they request vs use; requests Autopilot only adjusted (minimums, CPU:memory ratio) get an **AP adjusted** badge with before → after.

**Namespaces** is a table of every namespace (kube-system and friends behind a checkbox), sortable: issues that name it (coloured by the worst), workloads and pods (with how many have problems), Services, Ingresses, PVCs (count and total size), Secrets / ConfigMaps referenced by its workloads, policies (HPA, PDB, NetworkPolicy, ResourceQuota), CPU and memory used / requested, age. Click a row for a panel with everything in it:
- header: phase, Pod Security Admission labels, age, totals, CPU / memory, warning events in the last hour, labels;
- **Attention**: the issues of this namespace;
- **Objects**, one collapsible block per kind (open when small or with problems): workloads (with their risk badges), pods, Services (endpoints, which workloads), Ingresses (hosts link to the Network tab), Certificates, PVCs (fill, local or not, who mounts them), Secrets & ConfigMaps (**only those workloads reference, by name — the dashboard cannot list or read them**), External secrets (ExternalSecret, SecretStore, AzureKeyVaultSecret), policies and monitoring (HPA, PDB, NetworkPolicy, ServiceMonitor, PodMonitor), access (ServiceAccounts, Roles, RoleBindings);
- **Quotas and limits**: ResourceQuota used vs hard, with a bar; LimitRange defaults;
- warning events of the last 24h, and CPU / memory charts of the whole namespace (Prometheus).
- **All objects**: every object of every kind in the namespace, built-in and custom resources (Argo CD Applications, cert-manager Orders, ECK Elasticsearch, PrometheusRules, Cilium endpoints, …), found through API discovery when the panel opens (discovery is cached for 10 minutes). Each kind is listed as a server-side **Table** (`as=Table`, `includeObject=Metadata`): the columns `kubectl get` prints for it — for custom resources the CRD's own printer columns (Certificate READY, Elasticsearch HEALTH / PHASE, Argo CD Application SYNC / HEALTH, Velero Schedule STATUS, …) — plus name, owner and age. No spec, status or data object reaches the dashboard, only those column values; annotations are dropped; a server that cannot render a Table answers with metadata only. A row is coloured only from well-known columns and values: READY / SYNCED / AVAILABLE `False`, HEALTH `Degraded` / `red` (critical) / `yellow`, STATUS / PHASE / STATE `Failed`, `Error`, `PartiallyFailed`, `invalid`, `CrashLoopBackOff`, …, a `n/m` READY below m (not for `Completed` pods); its REASON / MESSAGE column, if it has one, is the tooltip. Kinds with problems open first, problems first inside; the header shows "N custom not ok". Nothing from here goes to Attention yet. Kinds without printer columns (PrometheusRule, ServiceMonitor, Velero Backup) show names only. **Secrets and ConfigMaps are never requested**; Events, Endpoints / EndpointSlices and ControllerRevisions are skipped as noise. Kinds the dashboard may not list are named under "Not readable (RBAC)". With the read-only ClusterRole in `deploy/rbac.yaml` most custom kinds are not readable: listing them needs list on each custom resource (never a wildcard rule, which would include Secrets).

Needs list on `resourcequotas` and `limitranges` (core API) besides what the other tabs use.

**Workloads** has two views, switched at the left of the filter bar: **List** (the sortable table: ready, status, restarts, CPU and memory requested / used / used as % of the request — under 10% amber, over 120% red — images, age) and **Group by namespace** (tiles, the default). Both share the filters and open the same detail panel; the choice is remembered in the browser. The tiles show how workloads are wired to secrets, config and identity, **by name only, never a value**.
- **Tiles:** one per workload, in a framed block per namespace (with its workload count; the frame turns yellow when a source there is not synced): kind (Deployment, StatefulSet, …) and badges (hover one for details). Orange, worth a look: `local PV` (data on one node's disk), `PDB blocks` (a PodDisruptionBudget allows no eviction, a drain hangs), `OOM` (OOMKilled in the event window). Grey, what it is: `ING` (exposed by an Ingress), `PVC` (keeps data in network volumes), `HPA min–max` (autoscaled), and cloud identity (`IAM`, `WI`). The detail panel shows the same badges next to the kind, plus two that are too common to be useful on a tile: `1 replica` (Deployment / StatefulSet with one replica and no HPA above 1; not for ECK node sets, Elasticsearch replicates across them) and `no limits` (a container without a memory limit). A yellow edge with `not synced` means a source has failed. A yellow edge without it: some of its pods are failing (e.g. CrashLoopBackOff while the Deployment still counts as available). Long generated names (`x-7k2p9q4mz81wq0hd-n5c3vj6rt2y8l4s9-media-service`) are shown as `x-7k2p9q…media-service`: hash-like segments cut, the meaningful end kept; the full name is in the tooltip. A namespace with more than 30 workloads is folded to 24 tiles, those with problems first, with a "show all" link; search or a namespace filter shows everything. The filter bar at the top of the tab (search, namespace, kind, only problems, kube-system) applies to both views; in this view search also matches Secret names, remote keys, stores and roles.
- **Click a tile** to open the workload in the detail panel on the right; its **Configuration** section has:
  - a map **Secrets / ConfigMaps / ServiceAccount → remote keys / vault objects → stores**; each remote key shows how many Secrets and workloads use it **across the whole cluster** (hover it to see them);
  - a table **Also used by**: for each Secret and each remote key, the other workloads that a change or rotation touches. One shared credential (an OAuth client secret, say) can feed a dozen Secrets and workloads; this lists them all.
- Its **Access** section: the ServiceAccount, whether the API token is mounted in the pods, cloud identity, image pull secrets, and every Role / ClusterRole bound to that ServiceAccount (by name or through `system:serviceaccounts[:ns]`), with scope (cluster-wide / namespace) and rules. Rules are flagged when they reach beyond the app: `full access`, `reads Secrets`, `exec into pods`, `creates pods`, `escalate` / `bind roles`, `impersonate`, `mints tokens`, `nodes/proxy`, `wildcard`. Grants every ServiceAccount has (`system:authenticated`, OIDC discovery) are left out. Needs list on roles, clusterroles, rolebindings, clusterrolebindings.
- **Where the data comes from:**
  - References come from the pod template: env `secretKeyRef` / `configMapKeyRef`, `envFrom`, volumes (also projected), `imagePullSecrets` (also the ServiceAccount's). The automatic token volume is ignored.
  - A Secret's source is one of:
    - an **ExternalSecret**: its remote keys (e.g. AWS Parameter Store paths) and the SecretStore / ClusterSecretStore (provider, service, region);
    - **akv2k8s**: Azure Key Vault vault/object; several entries writing into one Secret are merged;
    - a **cert-manager** Certificate;
    - none (`no source`): created by hand, by Helm or by another tool.
  - A ServiceAccount's **cloud identity**: IRSA (`eks.amazonaws.com/role-arn`), Azure Workload Identity, GKE Workload Identity.
- **Attention:**
  - warning: an ExternalSecret / Certificate that does not sync, with the workloads using its Secret;
  - critical: a SecretStore that is not ready.

Then the workloads table: Deployments, StatefulSets, DaemonSets, CronJobs and standalone Jobs, with filters and sorting:
- ready and up-to-date;
- status, including why it is stuck;
- restarts in the last hour;
- CPU and memory used, summed over its pods;
- images and age.

CronJobs show their schedule, last run and last success. Jobs owned by a CronJob are folded into it. Click a name to see its pods.

**Pods:** every pod, with filters (namespace, node, only problems, no memory limit, kube-system) and sorting:
- status, worked out like `kubectl`'s STATUS column, with the reason: scheduler message, waiting message, a recent last exit, memory near the limit, throttling;
- ready, restarts (total and in the last hour), node and QoS;
- CPU and memory as used / request / limit, with a bar against the limit. Using more than the request is normal, so a pod with no limit gets no bar.

**Storage:** PersistentVolumeClaims, the PersistentVolumes behind them, StorageClasses, and how full and how fast-growing each volume is.
- **Tiles:**
  - claims bound, and released or available PVs;
  - requested size;
  - used space of the filesystems behind the volumes;
  - total growth at the 7-day trend;
  - the volume that fills up soonest (click it for its panel).
- **Map:** where the data lives, as **nodes → filesystems → volumes (PV + claim) → workloads**. Every volume is a route; hover a node, disk, volume or workload to trace it.
  - filesystems are coloured by fill;
  - volumes are coloured by fill and forecast, and show declared size, growth and "full in";
  - root filesystems are tagged `root`, disks without a volume `empty` (e.g. an idle 4 TiB `/mnt/disks/hdd0`), claims on one filesystem `shared×N`;
  - *show all filesystems* adds disks and nodes without volumes;
  - volumes that are not on a node disk (CSI, NFS) hang off a box for their StorageClass.
- **Claims table** (sortable):
  - status, class;
  - location (node and path for local PVs);
  - declared size: PV capacity and request;
  - **filesystem used / size**, free;
  - **growth per day** over 7 days and 24h;
  - **full in** N days.

  A claim that shares a filesystem with others is tagged `shared ×N`; one whose filesystem holds more than its PV declares is tagged `> declared`.
- **PersistentVolumes** (status, reclaim, source, node and filesystem, claim) and **StorageClasses** (provisioner, binding mode, expansion, claims, requested).
- **PVC panel:**
  - sizes, fill, inodes, both growth rates;
  - the forecast date;
  - **used space over 1h–7d against the filesystem size**;
  - which pods and workloads mount it, events;
  - the PVC and PV as JSON.
- **Local volumes are directories, not disks.** With `kubernetes.io/no-provisioner` PVs, a PV's capacity is only a declaration, and kubelet reports the whole filesystem the directory lives on. So the dashboard resolves each local PV's path to its node filesystem: the longest mount point from node-exporter, or `/` if no dedicated mount covers it. It then groups claims by filesystem, and raises fill and forecast issues once per filesystem. Typical finds:
  - small "2Gi" volumes that are really directories on each node's root filesystem, shared with the OS, logs and images;
  - two claims of one app sharing one data disk.
- **Forecast:** `deriv()` (least-squares slope) of `kubelet_volume_stats_used_bytes` over 7 days. Daily retention and ILM make the 24h slope swing between large positive and negative values, so it is shown but not used to forecast. Under 10 MB/day counts as flat. No forecast for a claim younger than 2 days: its growth is the initial fill (a restore, a new Elasticsearch node receiving shards), and extrapolating it says "full in hours" — new data nodes an hour old, with disks a few percent used, would be flagged critical that way.
- **Attention:**
  - critical: a PVC Lost;
  - warning: a PVC Pending past `POD_PENDING_MINUTES`, with its last event. A `WaitForFirstConsumer` claim that no pod uses yet is normal and is not flagged;
  - warning (critical ≥ 95%): a filesystem ≥ `PVC_WARN_PERCENT` full;
  - warning (critical < 3 days): a filesystem that fills up within `PVC_FULL_DAYS` at the 7-day trend;
  - warning: inodes ≥ 90%;
  - warning: a PV Failed;
  - info: volumes on nodes' root filesystems;
  - info: a PV Released (with Retain the data and the disk space stay until the PV is deleted);
  - info: a PV Available and unclaimed for over a day;
  - info: a bound claim no pod mounts.

  Without Prometheus, the lists stay but fill, growth and forecast are empty.

**Security:** who may do what in the Kubernetes API, from Roles, ClusterRoles, their bindings and ServiceAccounts. Nothing extra is read: these lists were already fetched for the workload panel's Access section.
- **Subjects** is the RBAC term for whoever a binding names: ServiceAccounts, users and groups. Users and groups exist only as names in bindings, since they come from the identity provider.
- **Rights** are flags on rules, the same ones as in the workload panel:
  - full access;
  - escalate / bind roles;
  - impersonate;
  - mints tokens;
  - nodes/proxy;
  - reads Secrets;
  - exec into pods;
  - creates pods;
  - wildcard.

  A flag reaches either every namespace (ClusterRoleBinding) or one namespace (RoleBinding, even to a ClusterRole). Rules on `nonResourceURLs` and token requests limited to named accounts are not flagged.
- **Built-in bindings are hidden** by default and shown with *include built-in (Kubernetes, RKE2, cloud)*. These are the rights the cluster gives itself: Kubernetes defaults, the distribution's bundled charts, the cloud's add-ons.
  - A binding counts as built-in by its name (`system:…`) or by the labels these tools put on what they manage: `kubernetes.io/` / `rke2.io/` / `k3s.io/bootstrapping`, `addonmanager.kubernetes.io/mode`, `kubernetes.azure.com/managedby`, and the owner annotation RKE2 / k3s put on their bundled charts and manifests (HelmChart, Addon).
  - The namespace does not count, so a hand-made binding in kube-system stays visible.
- **Findings** go to Attention:
  - full access in every namespace;
  - grants to `system:authenticated` / `system:unauthenticated` / `system:serviceaccounts[:ns]`, which reach many identities at once;
  - rights that raise their own rights;
  - roles on a `default` ServiceAccount;
  - bindings to a missing role or ServiceAccount;
  - who reads Secrets in every namespace.
- **Map:** **workloads → subjects → roles → rights**. Hover a right to see everyone who has it and through which role; click a right to filter the tables by it. A solid edge is a ClusterRoleBinding, a dashed one a RoleBinding.
- **Flagged / Full overview** switch for the map and the tables:
  - *Flagged* (the default) shows what needs a look: flagged rights, unbound roles, broken bindings.
  - *Full overview* shows every ServiceAccount (unused ones too), user, group, role and binding, and what each role allows: read / write / delete by area. Areas are pods, workloads, network, config, secrets, storage, nodes, RBAC and so on; custom resources go by the tool's domain (`elastic.co`, `cert-manager.io`). This shows on the map, in an *Allows* column and in the role panel.
  - *include built-in (Kubernetes, RKE2, cloud)* adds the built-in objects in either mode.
- **Tables:** subjects, roles and bindings, plus panels for each, including the rules spelled out, grants a ServiceAccount gets through its groups, and the workloads that run as it.
- **Not visible:** cloud IAM that grants cluster access by itself (GKE IAM, Azure RBAC for Kubernetes) and webhook authorizers.

**Events:** warning events (Normal ones behind a checkbox), with the top reasons as quick filters. The API server keeps events for an hour; the dashboard folds every list into its own store and keeps them for `EVENTS_HISTORY_HOURS` (6h).

**Network:** how traffic gets from a hostname to a pod.

**Traffic over time** (with Prometheus; cluster-wide, at the top above the filter, 1h–7d like the Overview charts; [src/netcharts.js](src/netcharts.js)): nodes on their physical interfaces, in + out per node (busiest 5 + other; the cluster total in / out under the title) (pod, CNI, Azure VF and tunnel devices left out so nothing is counted twice); what pods send per namespace, busiest 6 + other (hostNetwork pods left out: they report the whole host); ingress requests by response class when ingress-nginx or Traefik metrics are scraped; CoreDNS answers by rcode; dropped packets and errors on the nodes. A chart whose metric is not scraped is left out. Fetched only while the Network tab is open, cached per range like the Overview charts.
- **Load balancers** follow the map, in a dashed "Cluster-wide · not filtered" frame: they are the entry points every host and namespace shares, so they are always shown whole.
- **Filter bar** below them (search, namespace, only problems, show internal services) applies to everything under it: Attention, the map, Routes, TLS, cert-manager certificates, Services. "Only problems" keeps routes whose backend is down / missing or whose host's TLS is bad or expiring, TLS hosts with a bad or expiring certificate, certificates not ready or expiring within 14 days, and Services with fewer ready endpoints than total.
- **Map:** one diagram in five columns: **hosts → load balancers → ingress controllers → Services → workloads**. Every ingress path is a route through it:
  - **hover** any box to light up the routes through it; the rest fades;
  - **click** any box to open its panel: a host opens its Ingress (other ingresses on the same host are listed there), a Service, workload or controller its own; narrow the map with the filter bar. The Service panel shows a **Traffic** block (requests by class, p50 / p95, bytes, status codes, 1h–7d) when an ingress controller reports per Service (Traefik service metrics, ingress-nginx's `service` label); otherwise the block is left out;
  - hosts share their common domain in the column head (`*.prod.example.net`);
  - tags show TLS and access: `allow-list`, `auth`, `open`, or `mixed` when a host's paths differ;
  - **requests per second** (last 5 minutes, with Prometheus; [src/maptraffic.js](src/maptraffic.js)) on the box the metric is about: Traefik **router** metrics on hosts (they need `metrics.prometheus.addRoutersLabels`, off by default), Traefik **service** metrics on Services, ingress-nginx on both (its metrics carry host and Service). Both Traefik providers' names are read (plain `<ns>-<name>-<host>…@kubernetes`, and the ingress-nginx compat provider's length-prefixed `…@kubernetesingressnginx`), and `exported_service` / `exported_namespace` when the ServiceMonitor has no `honorLabels`. Amber at ≥ 1% 5xx, red at ≥ 5%; `0/s` = the controller knows the route but nothing came; no tag = no metric for it. A line above the map says where the numbers come from, or why there are none (no Traefik / ingress-nginx metrics scraped, or no router metrics);
  - a red line is a backend without ready endpoints. A dashed line is a host placed by its ingress status, used when DNS gave no answer. A dotted red line is a **stale ingress status**: the old address a host still advertises.
  - *show internal services* adds the Services no ingress exposes.
- **How a host finds its load balancer:** the dashboard **resolves every ingress host** (A/AAAA, every `DNS_POLL_SECONDS`, from the pod's resolver) and matches the answer against the external IPs of `type=LoadBalancer` Services. Ingress status is not used for this, because it holds whatever the controller last published, and some controllers never publish. Only when DNS gives no answer does it fall back to the status. The controller is the workload behind that load balancer's endpoints; cloud LB settings (Hetzner name, type, location, PROXY protocol) come from its annotations.
- **Tables:**
  - **Load balancers:** addresses, ports, ready endpoints and their nodes, what is behind them, and which hosts DNS sends to each.
  - **Routes:** host and path, backend Service and port with ready endpoints and workloads, certificate days left, access, DNS answer → load balancer, ingress. Paths of one host with the same backend and access are grouped into one row (e.g. one ingress per VictoriaMetrics tenant).
  - **Services:** exposed and non-ClusterIP ones, or all with *show internal services*; type, cluster IP, ports, ready endpoints, workloads, ingress.
  - **TLS: what clients get:** one row per TLS host.
    - **Source** of its Secret: a cert-manager Certificate; **akv2k8s** (Azure Key Vault vault/object, and when it last synced); a Secret neither manages (uploaded by hand or by another tool); or the controller default.
    - **The certificate actually served**, read by a **TLS handshake through this cluster's load balancer with the host as SNI**, every `TLS_POLL_SECONDS`: issuer, CN and SANs, expiry, whether the name matches, whether the chain is trusted.

    This covers certificates from any source **without reading Secrets** (the ServiceAccount cannot). The probe goes to the load balancer DNS sends the host to, else the one in its ingress status, so it also checks what this cluster would serve for a name DNS sends elsewhere.
  - **cert-manager certificates** (if installed): DNS names, issuer, ready, expiry and renewal.
- **Attention** (also on the Overview):
  - warning: a `LoadBalancer` Service with no ready endpoints. It accepts traffic it cannot deliver, and it is a paid cloud LB;
  - warning: an ingress backend Service that is missing, has no ready endpoints, or lacks the port;
  - info, grouped: ingress paths whose Service only selects a Deployment / StatefulSet scaled to zero (`replicas: 0`): a parked environment, not a broken one;
  - warning: a host that does not resolve;
  - warning: **a path with neither auth nor allow-list on a host whose other paths have one**, which is almost always a forgotten annotation. Hosts that are open as a whole (an app with its own login) are not flagged, and neither is the auth endpoint itself (what `auth-url` / `auth-signin` point at, e.g. oauth2-proxy);
  - warning / critical: a cert-manager Certificate not Ready, or expiring within `CERT_WARN_DAYS` (critical under 3 days, or already expired);
  - warning / critical: a **served** certificate expiring within `CERT_WARN_DAYS` or expired. There is one line per certificate, listing every host it covers (a wildcard is one line), and nothing extra when cert-manager already reports the same expiry;
  - warning: a served certificate that does not cover the host (name mismatch), or is not trusted (self-signed, e.g. ingress-nginx's "Fake Certificate" when it cannot use the Secret; missing intermediate);
  - warning: a host serving an older certificate than cert-manager has issued (the controller did not pick up the renewal);
  - info: TLS handshakes that failed;
  - info: hosts whose ingress status names another load balancer than DNS does;
  - info: a host resolving outside the cluster's load balancers;
  - info: a Service whose selector matches no pods.

  Typical finds:
  - after switching ingress controllers, the old controller's cloud LB with 0 endpoints, still named in every ingress status (the new controller does not publish status);
  - one tenant path without the basic auth all its sibling paths have;
  - a leftover `kube-proxy` Service on a cluster where Cilium replaces kube-proxy.

### Detail panels (click-only)

Clicking a pod, a node or a workload anywhere on the page opens a panel on the right. That includes Attention lines, topology squares, table rows, events and Prometheus alerts.

The panel loads a **fresh copy of the object** from the API server, sanitized like everything else, and only when it opens or when you press ↻. It is never polled. It is cached on the server for 10s per object and time range, and concurrent opens share one call. The URL records the open panel (`?d=pod:<ns>/<name>`, `?d=node:<name>`, `?d=workload:<Kind>/<ns>/<name>`, `?d=service:<ns>/<name>`, `?d=ingress:<ns>/<name>`), so a link opens straight on it. Esc closes it.

Services and Ingresses are the exception: their panels are built from the lists the dashboard already polls (no extra API call), in [src/netdetail.js](src/netdetail.js). Open them from a row in Network (Load balancers, Routes, Services), from a namespace panel, or from a link in another panel:

- **Service:** type, cluster / external addresses, traffic policy, cloud LB; ports; selector; the workloads behind it; **every endpoint** (pod, address, node, ready / not ready / terminating, ports) plus pods the selector matches that are not endpoints; the ingress paths in front of it; for a LoadBalancer, the hosts whose DNS points at it; findings that name it, events, labels, annotations, JSON;
- **Ingress:** **served by**: the controller that really gets the traffic (behind the LB its hosts resolve to, else the one in its status), told apart by image: Traefik, ingress-nginx, HAProxy, …; marked "compat" when the class names a different controller (e.g. class `nginx` served by Traefik's ingress-nginx provider). Then the class's own controller, address in status; **Traffic** (Prometheus, range buttons): requests/s by response class with the 5xx share, response time p50 / p95, bytes in / out, and a table of status codes over the range with a hint per code (401, 499, 502, 504, …) — from Traefik's per-router metrics (router name → ingress, see [src/ingresstraffic.js](src/ingresstraffic.js)) or ingress-nginx's per-ingress ones; when neither has data it says why (other controller, not scraped, or no requests yet); **every host / path** with its backend Service (clickable), ready endpoints, workloads and access (open / auth / allow-list / middlewares); per host the DNS answer and which load balancer it reaches, where the TLS secret comes from, the certificate clients actually get, and other ingresses serving the same host; findings that name it or its hosts, events, labels, annotations, JSON.

- **Pod:**
  - status, node and workload (both clickable), restarts, IPs;
  - used / request / limit, RSS against the limit, throttling;
  - **CPU and memory per container over 1h / 6h / 24h / 7d**, with the limit drawn as a line;
  - one card per container (init and sidecar ones included):
    - state and why, last termination, image;
    - used / request / limit, probes, ports, security context;
    - environment **names and their sources only**;
    - command and args with secrets masked;
    - mounts;
  - conditions, events, scheduling (service account, node selector, tolerations, affinity), volumes, labels;
  - the sanitized object as JSON.
- **Node:**
  - addresses, kubelet, OS, kernel, runtime, pod CIDR;
  - node image (AKS node image / EKS AMI / GKE OS), kubelet version skew against the API server, **heartbeat** (when the kubelet last renewed its Lease), cloud **volumes attached vs the per-VM limit** (CSINode), OOM kills and evictions in the event window;
  - **Outside pods** (needs Prometheus with node_exporter and cAdvisor; [src/hostusage.js](src/hostusage.js)): CPU the node uses that no pod is charged for — busy cores, pods, the rest, split into kernel system / softirq / iowait; a chart of pods vs kernel over the drawer's range (when it started); network per interface (tunnels such as `wg0` tagged: the kernel encrypts every byte) and disks (busy %, read, write). A plain-words line names the likely cause: network processing through an encrypted tunnel, or disk I/O. For example, a node spending 1.5 cores on WireGuard while Elasticsearch moved shards;
  - **Requested vs used, by workload or by pod** (a **by workload / pod** switch, remembered; by pod tells apart several replicas of one StatefulSet on the same node): for CPU and for memory two bars on one scale (the node's allocatable): what is requested on top, what the pods use now (metrics-server) below, one colour per workload or pod (the 8 largest, the rest grey). A band joins each workload's two pieces — narrowing means reserved but idle, widening means using more than it asked for. A dashed line on the used bar marks what the whole node uses (pods plus system daemons). Hover a workload to single it out, click it to open it; then a table per workload or pod — its status (for a workload the worst of its pods on this node), restarts, requested (with % of allocatable and the limit), used, and a tag — `over-requested` (≥ 5% of the node requested, using under 20% CPU / 30% memory of it: room nobody else can get), `above request` (memory used over 1.5× the request: the node is fuller than the scheduler sees), `no requests` (BestEffort). This is what decides whether a new pod fits, not usage. It shows the 12 biggest plus every one with a problem; the rest under "more". (It replaces the old per-pod list.)
  - **Drain check**, one verdict and why: PodDisruptionBudgets that would block the drain; pods that stay Pending until the node returns (local PV, or a zonal disk with no other node in its zone); pods with app data in a hostPath (system paths like `/etc`, `/var/run`, `/var/lib/kubelet` are ignored); workloads with all ready replicas here, down while they move (StatefulSets move on a drain, unlike a failure); whether the requests of what moves fit on the other nodes of the pool; DaemonSet pods that stay;
  - **Tied to this node**: etcd / control-plane members, load-balancer endpoints (its only one?), local volumes, host-network / host-port pods (DaemonSets only as a count);
  - capacity / allocatable / requests / limits / used for CPU, memory, pods and ephemeral storage;
  - every filesystem with its free space;
  - **CPU and memory over time against allocatable**;
  - conditions, taints;
  - events, the largest images, labels.
- **Workload** (Deployment, StatefulSet, DaemonSet, CronJob, Job):
  - replicas and update strategy;
  - **Related objects**: a small map **ingress hosts → Services → the workload → PVCs** (hover for paths, LB, certificate, what a TLS probe got; click a host to open its Ingress, a Service or a PVC to open it), with every Service and Ingress also listed as links under it, then a table of HPA (replicas, min/max, metrics now vs target), PodDisruptionBudget (allowed disruptions, "blocks node drain"), NetworkPolicies (in / out peers and ports) and ServiceMonitor / PodMonitor (is it scraped?). PDBs, policies and monitors are matched by the pod template's labels, so a workload scaled to zero still finds them. A missing one is shown as "none" with what that means, not flagged;
  - **Configuration**: Secrets / ConfigMaps / ServiceAccount → remote keys / vault objects → stores, and who else uses each (see Workloads → Configuration);
  - **CPU and memory of all its pods over time**. Pods are matched by the controller's naming pattern, so pods replaced by a rollout still count;
  - its pods;
  - per kind:
    - Deployment: rollout history (revision, ReplicaSet, images, current);
    - CronJob: its runs with result and duration;
    - StatefulSet: volume claim templates;
  - conditions, events of the workload and of its pods, ReplicaSets and Jobs;
  - the pod template's containers and volumes.

The server only accepts pods, nodes and workloads that are in its current model, so the panels can't be used to read arbitrary objects.

The page re-reads the server every `POLL_SECONDS` while the tab is visible. It has a theme toggle (`?theme=dark`), TV mode (`⛶` or `?tv`) and per-tab links (`/#pods`). Filters and sort orders are remembered per browser.

## What it never shows

The dashboard has no login of its own: put it behind an ingress IP allow-list or an auth proxy (oauth2-proxy, the ingress controller's auth). Everything read from the API therefore goes through [src/sanitize.js](src/sanitize.js) **before** it is cached, served or written to a fixture:

- **literal env values** are dropped and only the variable name is kept. References (`secretKeyRef`, `configMapKeyRef`, `fieldRef`) are kept, because they only name a source;
- **args, command, exec probes and lifecycle hooks** have secret-looking parts masked: `--password=…`, `--token X`, `user:pass@` in URLs, `Bearer …`, `SECRET_KEY=…`. Set `SHOW_ARGS=0` to hide them entirely;
- HTTP probe header values are masked;
- `kubectl.kubernetes.io/last-applied-configuration` is dropped (a full copy of the manifest, env included), and so is `managedFields`;
- annotations with a credential-looking key are masked. Annotations that hold a command line (`rke2.io/node-args`) are masked like args.

The ServiceAccount cannot read Secrets, ConfigMaps or logs, and cannot exec. The server accepts only GET, and only its own fixed endpoints. [test/sanitize.test.js](test/sanitize.test.js) plants secrets in every one of those places and checks that none survive.

## Where the numbers come from

| loop | calls |
|---|---|
| fast, `POLL_SECONDS` (20s) | `nodes`, `pods`, `events` (all with `resourceVersion=0`, answered from the API server's watch cache rather than etcd), `metrics.k8s.io` nodes and pods |
| slow, `SLOW_POLL_SECONDS` (60s) | `deployments`, `statefulsets`, `daemonsets`, `replicasets` (for pod → Deployment ownership), `jobs`, `cronjobs`, `namespaces`, `/version`, `/readyz?verbose`, `services`, `endpointslices`, `ingresses`, `ingressclasses`, cert-manager `certificates` (a 404 means not installed, not an error); and six Prometheus instant queries (below) |
| storage (in the slow loop) | `persistentvolumeclaims`, `persistentvolumes`, `storageclasses`; Prometheus: `kubelet_volume_stats_{used,capacity,available}_bytes`, inodes, and `deriv()` of used bytes over 7d and 24h |
| DNS, `DNS_POLL_SECONDS` (300s) | A/AAAA for every concrete ingress host (no wildcards, at most 200, 8 at a time, 3s timeout) |
| TLS, `TLS_POLL_SECONDS` (900s) | one TLS handshake per TLS ingress host (SNI), to its load balancer's IP; at most 200, 6 at a time, 5s timeout. It starts after the first DNS round. 23 hosts take about a second. Optional: akv2k8s `azurekeyvaultsecrets` (in the slow loop; names only) |
| workload wiring (slow loop) | `serviceaccounts`; optional external-secrets `externalsecrets`, `secretstores`, `clustersecretstores` (v1, falling back to v1beta1). Target templates and provider settings are stripped on read, because they can hold literal values |
| Overview charts | nine Prometheus range queries per range ([src/clustercharts.js](src/clustercharts.js)) at a 30s / 2m / 5m / 30m step. They are run by the server and shared by all viewers, cached for 30s at 1h up to 5 min at 7d. On a 9-node cluster, 7d takes ~0.9s and 1h ~0.1s |
| on click only | one GET of the pod, node or workload; two Prometheus range queries (CPU, memory) over 1h / 6h / 24h / 7d at a 30s / 2m / 5m / 30m step |

Prometheus queries (see [src/prom.js](src/prom.js)). Local series have no `cluster` label, because that label is only added on remote-write.

- `ALERTS{alertstate="firing"}` without Watchdog and InfoInhibitor, plus `/api/v1/alerts` for annotations and `activeAt` (optional: without it the cards have no summary or duration);
- `increase(kube_pod_container_status_restarts_total[1h])`;
- CFS throttled periods / periods over 5 min;
- **RSS** / memory limit, as a 5-minute average. This is not the working set: the working set counts active page cache, which the kernel reclaims before an OOM kill. An Elasticsearch node can sit at 92% working set and 55% RSS;
- `node_filesystem_size_bytes` / `avail_bytes` for real filesystems. node-exporter's `instance` is `<IP>:9100`, which is matched to the node's InternalIP.

**Restarts in the last hour.** Per pod, this is the larger of two counts:
- Prometheus' `increase()`, which covers the whole hour, even for pods that are gone;
- the dashboard's own count of `restartCount` going up between samples, which is fresher but only covers the time since the dashboard started.

Without Prometheus, the tile says so until an hour has passed.

On a 9-node cluster a list of all pods is ~1.4 MB of JSON, about 0.7 MB after managedFields are dropped. Everything together is roughly 5 MB a minute from the API server's cache. If one call fails (a missing RBAC rule, metrics-server down, Prometheus unreachable), only its section degrades, and the failure is listed in the page footer.

**In memory (lost on restart):**
- **History:** metrics-server samples for `HISTORY_MINUTES` (3h), behind the sparklines, the node cards and, without Prometheus, the Load charts.
- **Restart log:** 24h of observed restarts.
- **Events:** `EVENTS_HISTORY_HOURS` of events, capped at `EVENTS_MAX`.

This is why the deployment runs a single replica.

## Running locally

Against the real cluster, through `kubectl proxy`. It authenticates with your own kubeconfig, and the dashboard talks plain http to it:

```sh
kubectl proxy --port 8001

# Git Bash: MSYS_NO_PATHCONV=1 stops it rewriting the /api/... path
PROM_URL=http://localhost:8001/api/v1/namespaces/monitoring/services/kube-prometheus-stack-prometheus:9090/proxy \
CLUSTER_NAME=my-cluster npm start            # http://localhost:8080
```

Without a cluster, run on the fixtures in `mock/`. They are a snapshot of the k3d demo cluster ([deploy/k3d](deploy/k3d/)), sanitized as above, with every IPv4 address replaced. The `demo` image is the same thing in a container. Timestamps are moved to "now", metrics-server usage moves on a wave, and the last 90 minutes are backfilled at startup:

```sh
npm run mock                                 # http://localhost:8082
KUBE_MOCK_TROUBLE=1 npm run mock             # plus a crash-looping pod, a pending pod, a stuck rollout, an OOMKill, a node under memory pressure
```

To refresh the fixtures, start the proxy as above, then:

```sh
PROM_URL=... node scripts/capture.js mock-real --scrub    # mock-real/ is gitignored
KUBE_MOCK_DIR=mock-real npm start                          # check it
```

Tests: `npm test`.

## Install

**With Helm** ([charts/kudash](charts/kudash/), published to GHCR with every release):

```sh
helm install kudash oci://ghcr.io/dimuskin/charts/kudash -n kudash --create-namespace \
  --set clusterName=my-cluster \
  --set prometheus.url=http://kube-prometheus-stack-prometheus.monitoring.svc:9090   # optional
kubectl -n kudash port-forward svc/kudash 8080:80     # http://localhost:8080
```

Main values ([values.yaml](charts/kudash/values.yaml) has them all):

| value | default | |
|---|---|---|
| `clusterName` | — | shown in the header |
| `prometheus.url` | — | optional, see above |
| `config` | `{}` | any env var from the table below, e.g. `--set config.SIMPLE_MODE=true` |
| `ingress.enabled`, `.className`, `.hosts`, `.tls`, `.annotations` | off | put the IP allow-list or auth proxy annotations here: the dashboard has no login |
| `rbac.create` / `rbac.extraRules` | `true` / `[]` | the read-only ClusterRole; extra read-only rules for custom resources (never a wildcard) |
| `demo` | `false` | run the demo image on its bundled snapshot: no ServiceAccount token, no RBAC |
| `image.repository` / `image.tag` | `ghcr.io/dimuskin/kudash` / the chart's appVersion | |
| `resources`, `nodeSelector`, `tolerations`, `affinity`, `podSecurityContext`, `securityContext` | non-root, read-only root filesystem, all capabilities dropped | |

**With plain manifests:**

```sh
kubectl apply -f deploy/rbac.yaml -f deploy/deployment.yaml
kubectl -n kudash port-forward svc/kudash 8080:80     # http://localhost:8080
```

- [deploy/rbac.yaml](deploy/rbac.yaml): the namespace, a ServiceAccount and a **read-only** ClusterRole (get / list / watch; no Secrets, ConfigMaps, logs, exec or proxy).
- [deploy/deployment.yaml](deploy/deployment.yaml): one replica (the short history and the event store live in the process), non-root, read-only root filesystem, and a ClusterIP Service. Set `CLUSTER_NAME` and, if you run kube-prometheus-stack, `PROM_URL` there.
- To expose it, add an Ingress **with an IP allow-list or an auth proxy in front**: the dashboard has no login.
- Custom resources outside the ClusterRole show as "Not readable (RBAC)" under a namespace's All objects. Add them one by one; never grant a wildcard, which would include Secrets.

Images: `ghcr.io/dimuskin/kudash:<version>` (linux/amd64 and arm64) and `…:<version>-demo` with the mock data built in.

## Configuration (env vars)

| var | default | |
|---|---|---|
| `CLUSTER_NAME` | — | shown in the header and the tab title |
| `KUBE_URL` | in a pod: `https://$KUBERNETES_SERVICE_HOST:$KUBERNETES_SERVICE_PORT`; else `http://localhost:8001` | |
| `KUBE_TOKEN_FILE` / `KUBE_CA_FILE` | the mounted ServiceAccount token and CA, in a pod | the token is re-read every minute (projected tokens rotate) |
| `KUBE_TLS_INSECURE` | `false` | |
| `KUBE_TIMEOUT_MS` | `10000` | also used for Prometheus |
| `PROM_URL` | — | optional; see above |
| `PORT` | `8080` | |
| `POLL_SECONDS` / `SLOW_POLL_SECONDS` | `20` / `60` | 5–600 / 10–3600 s, slow ≥ fast |
| `HISTORY_MINUTES` | `180` | metrics-server history in memory (1–1440) |
| `EVENTS_HISTORY_HOURS` / `EVENTS_MAX` | `6` / `5000` | |
| `POD_PENDING_MINUTES` | `5` | |
| `RESTARTS_WARN` | `3` | restarts in an hour |
| `ROLLOUT_STUCK_MINUTES` | `10` | replicas short this long → warning |
| `NODE_REQUESTS_WARN_PERCENT` | `90` | requests / allocatable |
| `MEMORY_LIMIT_WARN_PERCENT` | `90` | RSS / limit, 5-minute average |
| `THROTTLING_INFO_PERCENT` | `25` | |
| `DISK_WARN_PERCENT` | `85` | node filesystems; ≥ 95% is critical |
| `CERT_WARN_DAYS` | `14` | certificate expiry warning; under 3 days is critical |
| `DNS_LOOKUP` | `true` | resolve ingress hosts; `0` = place hosts by ingress status only |
| `DNS_POLL_SECONDS` | `300` | |
| `TLS_PROBE` | `true` | handshake with TLS ingress hosts to read the served certificates; `0` = off |
| `TLS_POLL_SECONDS` | `900` | |
| `PVC_WARN_PERCENT` | `85` | volume filesystem fill; ≥ 95% is critical |
| `PVC_FULL_DAYS` | `14` | "fills up within N days" at the 7-day trend; under 3 days is critical |
| `SHOW_ARGS` | `true` | `0` hides container args and command entirely |
| `GZIP` | `true` | gzip responses over 1 KiB when the browser accepts it (`/api/state` ~440 KiB → ~40 KiB); `0` = send them as is |
| `SIMPLE_MODE` | `false` | open in Simple mode; a viewer's own choice (header button, remembered per browser) or `?simple` wins |
| `KUBE_MOCK_DIR` | — | read fixtures instead of calling the cluster |
| `KUBE_MOCK_TROUBLE` | `false` | mock only: inject problems |
