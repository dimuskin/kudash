# Local test cluster (k3d)

k3s in Docker, for trying the dashboard in-cluster (ServiceAccount, RBAC,
Traefik ingress, local-path volumes) without touching a real cluster.

Needs Docker Desktop and k3d (`winget install k3d.k3d`). Git Bash:

```sh
# cluster: 1 server + 2 agents, Traefik on localhost:8090; kubectl's current context is left alone
k3d cluster create k8sdash --agents 2 -p "8090:80@loadbalancer" --kubeconfig-switch-context=false --wait
KC="kubectl --context k3d-k8sdash"

# the dashboard: same image and RBAC as in a real cluster
docker build -t kudash:<ver> . && k3d image import kudash:<ver> -c k8sdash
$KC apply -f deploy/rbac.yaml -f deploy/k3d/dashboard.yaml

# demo workloads: a healthy web app (HPA, PDB, NetworkPolicy, ingress),
# a StatefulSet on local-path + CronJob, and broken ones on purpose
# (CrashLoopBackOff, ImagePullBackOff, OOMKilled, Pending, ingress to nothing, PDB that blocks drains)
$KC apply -f deploy/k3d/demo.yaml
```

Prometheus (kube-prometheus-stack, same release name and namespace as on the real clusters; no Grafana; etcd / scheduler / controller-manager / kube-proxy monitors off, k3s does not expose them):

```sh
helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm upgrade --install kube-prometheus-stack prometheus-community/kube-prometheus-stack --version 94.4.0 \
  --kube-context k3d-k8sdash -n monitoring --create-namespace -f deploy/k3d/prometheus-values.yaml --wait
```

For charts with some shape (screenshots), add synthetic load: HTTP traffic through Traefik on a 20-minute wave, CPU workers, a memory saw-tooth, a volume that grows, and services that reserve much more than they use. It also adds a PodMonitor for Traefik's metrics. Give it 30–60 minutes before taking screenshots of the 1h range:

```sh
$KC apply -f deploy/k3d/load.yaml      # stop: $KC delete -f deploy/k3d/load.yaml
```

The dashboard in `dashboard.yaml` already points `PROM_URL` at it; remove that env var to try the no-Prometheus mode. Alerts on the broken demo workloads start firing after their rules' `for:` (10–15 min).

Open http://dash.localhost:8090 (Chrome and curl resolve `*.localhost` to 127.0.0.1).

A new build: `docker build -t kudash:<ver> .`, `k3d image import kudash:<ver> -c k8sdash`, then
`$KC -n kudash set image deploy/kudash kudash=kudash:<ver>`.

Stop / start / remove: `k3d cluster stop k8sdash`, `k3d cluster start k8sdash`, `k3d cluster delete k8sdash`.
