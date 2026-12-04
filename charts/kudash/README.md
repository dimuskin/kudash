# KuDash

A read-only dashboard for one Kubernetes cluster: health, workloads, pods, network, storage, RBAC and events, with maps that trace traffic, data and rights from an ingress host down to a pod. One small container (Node, no npm dependencies). It never reads Secrets, ConfigMaps or logs.

**Live demo: https://kudash.terra.ee/** · Source and full documentation: https://github.com/dimuskin/kudash

![Overview](https://raw.githubusercontent.com/dimuskin/kudash/main/docs/screenshots/01-overview.png)

## Install

```sh
helm install kudash oci://ghcr.io/dimuskin/charts/kudash -n kudash --create-namespace \
  --set clusterName=my-cluster \
  --set prometheus.url=http://kube-prometheus-stack-prometheus.monitoring.svc:9090   # optional
kubectl -n kudash port-forward svc/kudash 8080:80     # http://localhost:8080
```

Try it without a cluster connection, on the bundled snapshot of a small demo cluster:

```sh
helm install kudash oci://ghcr.io/dimuskin/charts/kudash --set demo=true
```

The dashboard has no login. To expose it, enable the Ingress **with an IP allow-list or an auth proxy in front** (put those annotations in `ingress.annotations`).

## Values

| value | default | |
|---|---|---|
| `clusterName` | — | shown in the header |
| `prometheus.url` | — | optional: CPU / memory history, ingress traffic, alerts |
| `config` | `{}` | any env var of the app, e.g. `--set config.SIMPLE_MODE=true` ([list](https://github.com/dimuskin/kudash#configuration-env-vars)) |
| `ingress.enabled`, `.className`, `.hosts`, `.tls`, `.annotations` | off | |
| `rbac.create` / `rbac.extraRules` | `true` / `[]` | the read-only ClusterRole; extra read-only rules for custom resources (never a wildcard) |
| `demo` | `false` | run the `-demo` image on its bundled snapshot: no ServiceAccount token, no RBAC |
| `image.repository` / `image.tag` | `ghcr.io/dimuskin/kudash` / the chart's appVersion | |
| `resources`, `nodeSelector`, `tolerations`, `affinity`, `priorityClassName` | 50m / 128Mi requests | |
| `podSecurityContext`, `securityContext` | non-root, read-only root filesystem, all capabilities dropped | |

All values with comments: [values.yaml](https://github.com/dimuskin/kudash/blob/main/charts/kudash/values.yaml).

## What it can read

The chart creates a ServiceAccount and a ClusterRole with `get`, `list` and `watch` only. Secrets, ConfigMaps, pod logs, `exec` and `proxy` are not in it. Custom resources outside the role show as "Not readable (RBAC)"; add them one by one with `rbac.extraRules`.

The deployment runs one replica: the short history and the event store live in the process.
