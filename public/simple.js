// Simple mode: one screen for the person on call and for a wall screen.
//
//   1. one sentence: is the cluster OK, needs attention, or down (or: no fresh data);
//   2. up to a handful of problems in plain words — what broke, what it means,
//      what to do — grouped per affected thing, worst first;
//   3. one tile per application (namespace), green / yellow / red;
//   4. a few basics: nodes up, apps OK, capacity used, alerts firing;
//   5. what changed in the last hour (nodes, new versions, scaling, restarts, OOM);
//   6. three charts over time: CPU %, memory %, pods in trouble.
//
// A problem can be marked "known" (hidden for a few hours, in this browser
// only): it leaves the cards and the headline until it changes — gets worse,
// or a new item joins it — or the time runs out.
//
// Only critical and warning findings count here; "info" notes stay in the
// detailed view. Texts are derived from the same issues the detailed view
// shows, rewritten by the rules below; anything unknown falls back to the
// original title and hint.

import { h } from './charts.js';

const SEV = { critical: 0, warning: 1, info: 2 };
const short = (name, max = 40) => (name.length <= max ? name : `${name.slice(0, 12)}…${name.slice(-(max - 13))}`);

// ---- issue → plain words ----
// Each rule: a regex on the issue title, and a function returning
// { key, subject, what, impact, action } (key groups issues about one thing).
const WL = '(?:(deployment|statefulset|daemonset|job|cronjob|replicaset|static|pod) )?([\\w.-]+)\\/([\\w.-]+)';
const RULES = [
  [/^API server not ready/, () => ({ key: 'api', subject: 'Kubernetes control plane', what: 'The Kubernetes control plane is not healthy', impact: 'Deployments, scaling and self-healing may not work; running apps usually keep running.', action: 'Escalate to the platform team now.' })],
  [/^Node (\S+) is NotReady/, (m) => ({ key: `node:${m[1]}`, subject: `Node ${m[1]}`, what: `Node ${m[1]} is not responding`, impact: 'The apps on it are down until Kubernetes moves them elsewhere (data on its local disks stays unavailable).', action: 'Check the machine (VM / server) in the cloud or hosting console; restart it if it hangs.' })],
  [/^(MemoryPressure|DiskPressure|PIDPressure) on (\S+)/, (m) => ({ key: `node:${m[2]}`, subject: `Node ${m[2]}`, what: `Node ${m[2]} is running out of ${m[1] === 'MemoryPressure' ? 'memory' : m[1] === 'DiskPressure' ? 'disk space' : 'process slots'}`, impact: 'It starts stopping apps to free resources.', action: m[1] === 'DiskPressure' ? 'Free disk space (old images, logs) or add disk.' : 'Find what uses the most on this node (Nodes tab), or add capacity.' })],
  [/^(\S+): (CPU|memory) requests at (\d+)% of allocatable/, (m) => ({ key: `node:${m[1]}`, subject: `Node ${m[1]}`, what: `Node ${m[1]} is almost fully booked (${m[2]} ${m[3]}%)`, impact: 'New or restarted apps may not fit on it.', action: 'Not urgent. Plan more capacity or lower what apps reserve.' })],
  [/^(\S+): (\/\S*) (\d+)% full/, (m) => ({ key: `node:${m[1]}`, subject: `Node ${m[1]}`, what: `Disk ${m[2]} on node ${m[1]} is ${m[3]}% full`, impact: 'When it is full, apps on this node fail to write and get stopped.', action: 'Free space or grow the disk.' })],
  [/^PVC (\S+) is Lost/, (m) => ({ key: `vol:${m[1]}`, subject: `Storage ${m[1]}`, what: `Storage ${m[1]} is lost`, impact: 'The app using it cannot reach its data.', action: 'Escalate: restore from backup.' })],
  [/^PVC (\S+) Pending/, (m) => ({ key: `vol:${m[1]}`, subject: `Storage ${m[1]}`, what: `Storage ${m[1]} could not be created`, impact: 'The app waiting for it does not start.', action: 'Check the storage class / quota (details: Storage tab).' })],
  // Volumes: one card for "full", one for "filling up", each with the list of disks.
  [/^Volume (.+?) (\d+)% full/, (m) => ({ key: 'volfull', item: `${m[1]} (${m[2]}%)`, subject: 'Storage', what: 'Storage almost full', impact: 'When a volume is full, the app using it stops writing data.', action: 'Clean up data or grow the volume.' })],
  [/^Volume (.+?) fills up in ~(\d+)d/, (m) => ({ key: 'volsoon', item: `${m[1]} (${m[2] === '0' ? 'under a day' : `~${m[2]} day${m[2] === '1' ? '' : 's'}`})`, subject: 'Storage', what: 'Storage filling up at the current rate', impact: 'When a volume is full, the app using it stops writing data.', action: 'Clean up data, check what writes so much, or grow the volume before then.' })],
  [new RegExp(`^${WL}: (CrashLoopBackOff|Error|RunContainerError)`), (m) => wl(m, 'keeps crashing', 'It restarts again and again; while down, its requests fail.', `See why: kubectl -n ${m[2]} logs ${logTarget(m)} --previous`)],
  [new RegExp(`^${WL}: (ImagePullBackOff|ErrImagePull|InvalidImageName)`), (m) => wl(m, 'cannot start: its image cannot be downloaded', 'It is not running.', 'Check the image name / tag of the last release and registry access.')],
  [new RegExp(`^${WL}: (CreateContainerConfigError)`), (m) => wl(m, 'cannot start: a setting it needs is missing', 'It is not running.', 'A Secret or ConfigMap it refers to does not exist — check the last release.')],
  [new RegExp(`^${WL}: OOMKilled`), (m) => wl(m, 'ran out of memory and was restarted', 'Requests in flight were lost; it may happen again.', 'Raise its memory limit or look for a memory leak.')],
  [new RegExp(`^${WL}: memory at (\\d+)% of limit`), (m) => wl(m, `is close to its memory limit (${m[4]}%)`, 'It will be killed and restarted when it hits the limit.', 'Raise its memory limit or look for a memory leak.')],
  [new RegExp(`^${WL}: Pending`), (m) => wl(m, 'cannot be placed on any node', 'It is not running.', `Usually no node has enough free CPU / memory. Details: kubectl -n ${m[2]} describe pod`)],
  [new RegExp(`^${WL}: NotReady`), (m) => wl(m, 'is running but failing its health check', 'It gets no traffic.', `Check its logs: kubectl -n ${m[2]} logs ${logTarget(m)}`)],
  [new RegExp(`^${WL}: (\\d+) restarts in 1h`), (m) => wl(m, `restarted ${m[4]} times in the last hour`, 'Requests fail while it restarts.', `Check its logs: kubectl -n ${m[2]} logs ${logTarget(m)} --previous`)],
  [new RegExp(`^${WL}: no replicas (available|ready)`), (m) => wl(m, 'is down: no copy is running', 'Everything that depends on it fails.', 'Look at the related problems below; roll back the last release if it started then.')],
  [new RegExp(`^${WL}: rollout stuck`), (m) => wl(m, 'update is stuck', 'The new version does not come up; the old one may still be serving.', 'Check the new version (logs, image); roll back if needed.')],
  [new RegExp(`^${WL}: (\\d+)\\/(\\d+) (available|ready) for`), (m) => wl(m, `runs with fewer copies than it should (${m[4]} of ${m[5]})`, 'Less capacity, no spare if another copy fails.', 'See why the missing copies do not start (related problems).')],
  [new RegExp(`^${WL}: last run failed`), (m) => wl(m, 'failed its last scheduled run', 'Whatever it does on schedule (backup, cleanup, report) did not happen.', `Check the job's logs: kubectl -n ${m[2]} get jobs`)],
  [new RegExp(`^${WL}: failed`), (m) => wl(m, 'failed', 'Its task did not complete.', `Check its logs: kubectl -n ${m[2]} logs job/${m[3]}`)],
  [/^(\S+?)(\/\S*)?: no ready endpoints behind (\S+)/, (m) => ({ key: `host:${m[1]}`, subject: `Website ${m[1]}`, what: `Website ${m[1]}${m[2] ?? ''} is down — nothing behind it answers`, impact: 'Visitors get an error page (503).', action: `The app behind it (${m[3]}) has no healthy copy — see its problem above.` })],
  [/^(\S+?)(\/\S*)?: backend Service (\S+) does not exist/, (m) => ({ key: `host:${m[1]}`, subject: `Website ${m[1]}`, what: `Website ${m[1]}${m[2] ?? ''} points to a service that does not exist`, impact: 'Visitors get an error page.', action: 'A deployment probably removed or renamed the service.' })],
  [/^(\S+) does not resolve/, (m) => ({ key: 'dns', item: m[1], subject: 'DNS', what: 'Websites without a DNS record', impact: 'Nobody can reach them by name.', action: 'Check the DNS zone.' })],
  [/^(\S+) serves an older certificate than cert-manager issued/, (m) => ({ key: 'oldcert', item: m[1], subject: 'HTTPS', what: 'Websites still show an old HTTPS certificate', impact: 'A renewed certificate exists but is not in use; the old one will expire.', action: 'The ingress controller did not pick up the renewal: reload / restart it.' })],
  [/^TLS check failed for (\d+) host/, (m) => ({ key: 'tlsfail', subject: 'HTTPS', what: `HTTPS check failed for ${m[1]} website${m[1] === '1' ? '' : 's'}`, impact: 'They may not be reachable over HTTPS.', action: 'Open them in a browser; details in the Network tab → TLS.' })],
  [/^(\d+) ingress hosts do not resolve/, (m) => ({ key: 'dns', subject: 'DNS', what: `${m[1]} website names have no DNS record`, impact: 'Nobody can reach them by name.', action: 'Check the DNS zone (list in the Network tab).' })],
  [/^Certificate (\S+) is not trusted/, (m) => ({ key: `cert:${m[1]}`, subject: `HTTPS ${m[1]}`, what: `HTTPS certificate for ${m[1]} is not trusted`, impact: 'Browsers show a security warning.', action: 'Check the certificate source (Network tab → TLS).' })],
  [/^Certificate (\S+) does not cover/, (m) => ({ key: `cert:${m[1]}`, subject: `HTTPS ${m[1]}`, what: `HTTPS certificate ${m[1]} does not match the site name`, impact: 'Browsers show a security warning.', action: 'Check the certificate source (Network tab → TLS).' })],
  [/^Certificate (\S+) is not ready/, (m) => ({ key: `cert:${m[1]}`, subject: `HTTPS ${m[1]}`, what: `HTTPS certificate ${m[1]} could not be issued or renewed`, impact: 'When the current one expires, browsers show a security warning.', action: 'Check cert-manager (Network tab → certificates).' })],
  [/^Load balancer (\S+).* has no ready endpoints/, (m) => ({ key: `lb:${m[1]}`, subject: 'Load balancer', what: `Load balancer ${m[1]} has nothing behind it`, impact: 'Traffic sent to its address goes nowhere.', action: 'If unused, remove it; otherwise check the ingress controller.' })],
  [/^(\S+?)(\/\S*)?: no auth and no allow-list/, (m) => ({ key: 'open', item: `${m[1]}${m[2] ?? ''}`, subject: 'Security', what: 'Web paths open to the internet without a login', impact: 'Anyone who finds the address can use it.', action: 'Confirm it is meant to be public, or add the same protection as its other paths.' })],
  [/PodDisruptionBudgets? .*allows? no disruption/, () => ({ key: 'pdb', subject: 'Maintenance', what: 'Some apps block node maintenance', impact: 'Draining a node (updates, scale-down) hangs on them.', action: 'Not urgent. Run 2 copies of those apps or relax their disruption budget.' })],
  [/^HPA (\S+) (not scaling|cannot scale)/, (m) => ({ key: `hpa:${m[1]}`, subject: `Autoscaling ${m[1]}`, what: `Autoscaling of ${m[1]} does not work`, impact: 'It will not add copies under load.', action: 'Usually missing metrics; check metrics-server.' })],
];

function wl(m, verb, impact, action) {
  const kind = m[1];
  const ns = m[2];
  const name = m[3];
  const label = kind === 'pod' || !kind ? `Pod ${short(name)}` : `${short(name)}`;
  return { key: `wl:${ns}/${name}`, ns, subject: `${label} (${ns})`, what: `${label} ${verb}`, impact, action };
}
const logTarget = (m) => (m[1] && m[1] !== 'pod' && m[1] !== 'static' ? `${m[1] === 'statefulset' ? 'sts' : m[1] === 'daemonset' ? 'ds' : m[1]}/${m[3]}` : m[3]);

function plain(i) {
  for (const [re, fn] of RULES) {
    const m = re.exec(i.title);
    if (m) return { ...fn(m), severity: i.severity, ref: i.ref ?? null, source: i, since: i.since ?? null, sinceStart: Boolean(i.sinceStart) };
  }
  return { key: `raw:${i.title}`, subject: i.source, what: i.title, impact: i.detail ?? '', action: i.hint ?? 'Open the detailed view for more.', severity: i.severity, ref: i.ref ?? null, source: i, since: i.since ?? null, sinceStart: Boolean(i.sinceStart) };
}

// Merge findings about the same thing: one card, worst severity, the first
// (most severe) wording; the rest become "also: …".
function problems(d) {
  const byKey = new Map();
  const list = d.issues.filter((i) => i.severity === 'critical' || i.severity === 'warning').map(plain);
  list.sort((a, b) => SEV[a.severity] - SEV[b.severity]);
  for (const p of list) {
    if (!byKey.has(p.key)) byKey.set(p.key, { ...p, also: [], items: p.item ? [p.item] : [] });
    else {
      const g = byKey.get(p.key);
      if (p.item && !g.items.includes(p.item)) g.items.push(p.item);
      else if (!p.item && !g.also.includes(p.what) && g.what !== p.what) g.also.push(p.what);
      if (SEV[p.severity] < SEV[g.severity]) g.severity = p.severity;
      if (p.since != null && (g.since == null || p.since < g.since)) {
        g.since = p.since;
        g.sinceStart = p.sinceStart;
      }
    }
  }
  // Critical Prometheus alerts are problems too (warnings stay a count).
  const alerts = new Map();
  for (const a of d.alerts ?? []) if (a.severity === 'critical') (alerts.get(a.name) ?? alerts.set(a.name, []).get(a.name)).push(a);
  for (const [name, as] of alerts) byKey.set(`alert:${name}`, { key: `alert:${name}`, items: [], since: Math.min(...as.map((a) => a.since ?? Infinity)) === Infinity ? null : Math.min(...as.map((a) => a.since ?? Infinity)), sinceStart: false, subject: 'Monitoring alert', what: `Alert ${name}${as.length > 1 ? ` (${as.length}×)` : ''}`, impact: as[0].summary ?? '', action: as[0].runbook ? 'See its runbook.' : 'See Prometheus alerts in the detailed view.', runbook: as[0].runbook, severity: 'critical', also: [] });
  // Warning alerts: one card with the list (critical ones are cards of their own above).
  const warn = (d.alerts ?? []).filter((a) => a.severity === 'warning');
  if (warn.length) {
    const byName = new Map();
    for (const a of warn) byName.set(a.name, (byName.get(a.name) ?? 0) + 1);
    const sinces = warn.map((a) => a.since).filter((x) => x != null);
    byKey.set('alerts:warning', {
      key: 'alerts:warning',
      items: [...byName].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([n, k]) => (k > 1 ? `${n} ×${k}` : n)),
      since: sinces.length ? Math.min(...sinces) : null,
      sinceStart: false,
      subject: 'Monitoring alerts',
      what: `Warning alert${warn.length === 1 ? '' : 's'} firing`,
      impact: 'Monitoring sees something off; nothing is down because of it yet.',
      action: 'Look through them when there is time (detailed view → Prometheus alerts).',
      alertsLink: true,
      severity: 'warning',
      also: [],
    });
  }
  return [...byKey.values()].sort((a, b) => SEV[a.severity] - SEV[b.severity]);
}

// What a "known" mark is tied to: the problem as it is now. Numbers are masked
// (91% → 92% is the same problem); a new item or a worse severity is not.
export const ackSig = (p) => `${p.severity}|${p.what}|${[...p.items].sort().join(',')}`.replace(/\d+(\.\d+)?/g, '#');
export const ACK_HOURS = 4;

// ---- the page ----
export function simpleView(d, { openDetails, openDrawer, fmtDur, charts = '', now = Date.now(), acks = {}, onAck = null, onUnack = null }) {
  const c = d.cluster;
  const all = problems(d);
  const isKnown = (p) => acks[p.key] && acks[p.key].until > now && acks[p.key].sig === ackSig(p);
  const known = all.filter(isKnown);
  const ps = all.filter((p) => !isKnown(p));
  const crit = ps.filter((p) => p.severity === 'critical');
  const pollMs = (d.pollSeconds ?? 20) * 1000;
  const ageMs = d.fetchedAt ? now - d.fetchedAt * 1000 : 0;
  const stale = ageMs > Math.max(3 * pollMs, 120_000);

  // 1. one sentence
  const state = stale ? 'stale' : crit.length ? 'red' : ps.length ? 'yellow' : 'green';
  const HEAD = {
    green: ['Everything is working', 'No problems found.'],
    yellow: [`Needs attention: ${ps.length} thing${ps.length === 1 ? '' : 's'}`, 'Nothing is down right now.'],
    red: [crit.length === 1 ? crit[0].what : `${crit.length} serious problems`, crit.length === 1 ? crit[0].impact : crit.slice(0, 3).map((p) => p.what).join(' · ')],
    stale: ['No fresh data', `The dashboard has not reached the cluster for ${fmtDur(ageMs)} — what you see below may be out of date.`],
  };
  const [title, sub0] = HEAD[state];
  const sub = known.length && !stale ? `${sub0} ${known.length} known problem${known.length === 1 ? ' is' : 's are'} hidden (below).` : sub0;
  const head = h(
    'section',
    { class: `sm-head sm-${state}`, role: 'status', 'aria-live': 'polite' },
    h('div', { class: 'sm-light', 'aria-hidden': 'true' }),
    h('div', {}, h('h2', {}, title), h('p', {}, sub)),
  );

  // 2. basics
  const apps = d.namespaces.filter((n) => !n.system && (n.counts.workloads ?? 0) > 0);
  const appState = (n) => (n.issueTone === 'critical' ? 'red' : n.issueTone === 'warning' || n.counts.badWorkloads || n.counts.badPods ? 'yellow' : 'green');
  const appsOk = apps.filter((n) => appState(n) === 'green').length;
  const pct = (a, b) => (a != null && b ? Math.round((a / b) * 100) : null);
  const cpu = pct(c.cpu.usage, c.cpu.allocatable);
  const mem = pct(c.mem.usage, c.mem.allocatable);
  const alertsN = (d.alerts ?? []).filter((a) => a.severity === 'critical' || a.severity === 'warning').length;
  const fact = (label, value, tone, note) => h('div', { class: `sm-fact sm-${tone}` }, h('span', { class: 'sm-fact-v' }, value), h('span', { class: 'sm-fact-k' }, label), note ? h('span', { class: 'sm-fact-n' }, note) : '');
  const capTone = (v) => (v == null ? 'none' : v >= 90 ? 'red' : v >= 75 ? 'yellow' : 'green');
  const facts = h(
    'section',
    { class: 'sm-facts' },
    fact('nodes up', `${c.nodes.ready}/${c.nodes.total}`, c.nodes.ready < c.nodes.total ? 'red' : 'green'),
    fact('apps OK', `${appsOk}/${apps.length}`, appsOk < apps.length ? (apps.some((n) => appState(n) === 'red') ? 'red' : 'yellow') : 'green'),
    fact('CPU in use', cpu == null ? '—' : `${cpu}%`, capTone(cpu)),
    fact('memory in use', mem == null ? '—' : `${mem}%`, capTone(mem)),
    c.promEnabled ? fact('alerts firing', String(alertsN), alertsN ? ((d.alerts ?? []).some((a) => a.severity === 'critical') ? 'red' : 'yellow') : 'green') : '',
  );

  // 3. problems in plain words; "new" = first seen in the last 15 minutes (not at the dashboard's start)
  const isNew = (p) => p.since != null && !p.sinceStart && now - p.since < 15 * 60_000;
  const MAX = 6;
  const card = (p) =>
    h(
      'article',
      { class: `sm-card sm-${p.severity === 'critical' ? 'red' : 'yellow'}` },
      h(
        'div',
        { class: 'sm-card-sev' },
        p.severity === 'critical' ? 'Serious' : 'Attention',
        isNew(p) ? h('span', { class: 'sm-new' }, 'new') : '',
        p.since != null ? h('span', { class: 'sm-dur', title: p.sinceStart ? 'It was already there when the dashboard started; it may be older.' : `since ${new Date(p.since).toLocaleString()}` }, p.sinceStart ? (now - p.since < 120_000 ? 'already there' : `for ${fmtDur(now - p.since)}+`) : `for ${fmtDur(now - p.since)}`) : '',
      ),
      h('h3', {}, p.items.length > 1 ? `${p.what} (${p.items.length})` : p.items.length === 1 ? `${p.what}: ${p.items[0]}` : p.what),
      p.items.length > 1 ? h('p', { class: 'sm-items' }, `${p.items.slice(0, 4).join(', ')}${p.items.length > 4 ? `, +${p.items.length - 4} more` : ''}`) : '',
      p.impact ? h('p', { class: 'sm-impact' }, p.impact) : '',
      p.also.length ? h('p', { class: 'sm-also' }, `Also: ${p.also.slice(0, 2).join(' · ')}${p.also.length > 2 ? ` · +${p.also.length - 2}` : ''}`) : '',
      h('p', { class: 'sm-action' }, h('b', {}, 'What to do: '), p.action),
      p.runbook ? h('a', { href: p.runbook, target: '_blank', rel: 'noopener noreferrer', class: 'sm-link' }, 'Runbook ↗') : '',
      h(
        'div',
        { class: 'sm-card-links' },
        p.ref ? h('button', { class: 'sm-link', onclick: () => openDrawer(p.ref.kind, p.ref.key) }, 'Details →') : '',
        p.alertsLink ? h('button', { class: 'sm-link', onclick: () => openDetails('overview') }, 'Prometheus alerts →') : '',
        onAck ? h('button', { class: 'sm-link sm-ack', title: `Hide it for ${ACK_HOURS} hours in this browser. It comes back earlier if it gets worse or something new joins it.`, onclick: () => onAck(p.key, ackSig(p), now + ACK_HOURS * 3600_000) }, 'Known, hide') : '',
      ),
    );
  const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const knownSec = known.length
    ? h(
        'div',
        { class: 'sm-known' },
        h('span', { class: 'sm-known-h' }, `Known, hidden (${known.length}):`),
        known.map((p) =>
          h(
            'span',
            { class: `sm-known-i sm-${p.severity === 'critical' ? 'red' : 'yellow'}` },
            p.items.length > 1 ? `${p.what} (${p.items.length})` : p.items.length === 1 ? `${p.what}: ${p.items[0]}` : p.what,
            h('span', { class: 'sm-known-until' }, ` until ${fmtTime(acks[p.key].until)}`),
            onUnack ? h('button', { class: 'sm-link', title: 'Show it again', onclick: () => onUnack(p.key) }, 'show') : '',
          ),
        ),
      )
    : '';
  const list = ps.length || known.length
    ? h(
        'section',
        { class: 'sm-problems' },
        h('h2', { class: 'sm-h' }, 'What is wrong', h('span', {}, ps.length > MAX ? ` · ${MAX} of ${ps.length}, serious first` : '')),
        ps.length ? h('div', { class: 'sm-cards' }, ps.slice(0, MAX).map(card)) : '',
        knownSec,
        ps.length > MAX ? h('button', { class: 'sm-link', onclick: () => openDetails('overview') }, `All ${ps.length} in the detailed view →`) : '',
      )
    : '';

  // 5. what changed in the last hour
  const ch = d.changes;
  const MAXC = 10;
  const changesSec = ch
    ? h(
        'section',
        { class: 'sm-changes' },
        h('h2', { class: 'sm-h' }, 'Last hour', h('span', {}, ch.coveredMs < ch.windowMs ? ` · the dashboard has been running for ${fmtDur(ch.coveredMs)}: restarts and nodes that left are counted from then` : ' · what changed')),
        ch.items.length
          ? h(
              'ol',
              { class: 'sm-timeline' },
              ch.items.slice(0, MAXC).map((it) =>
                h(
                  'li',
                  { class: `sm-tl-${it.tone}` },
                  h('span', { class: 'sm-tl-when' }, it.summary ? 'last hour' : `${fmtDur(Math.max(0, now - it.at))} ago`),
                  h('span', { class: 'sm-tl-dot', 'aria-hidden': 'true' }),
                  it.ref ? h('button', { class: 'sm-tl-text sm-link', onclick: () => openDrawer(it.ref.kind, it.ref.key) }, it.text) : h('span', { class: 'sm-tl-text' }, it.text),
                ),
              ),
            )
          : h('p', { class: 'sm-quiet' }, 'Nothing changed: no new versions, no nodes joined or left, no restarts.'),
        ch.items.length > MAXC ? h('p', { class: 'sm-quiet' }, `+${ch.items.length - MAXC} older`) : '',
      )
    : '';

  // 4. apps
  const order = { red: 0, yellow: 1, green: 2 };
  const appsSec = h(
    'section',
    { class: 'sm-apps' },
    h('h2', { class: 'sm-h' }, 'Applications', h('span', {}, ` · one per namespace`)),
    h(
      'div',
      { class: 'sm-app-grid' },
      [...apps]
        .sort((a, b) => order[appState(a)] - order[appState(b)] || a.name.localeCompare(b.name))
        .map((n) => {
          const st = appState(n);
          const bad = (n.counts.badWorkloads ?? 0) + (n.counts.badPods ?? 0);
          return h(
            'button',
            { class: `sm-app sm-${st}`, onclick: () => openDrawer('namespace', n.name), title: `${n.name}: ${n.counts.workloads ?? 0} workloads, ${n.pods} pods — click for details` },
            h('span', { class: 'sm-app-name' }, n.name),
            h('span', { class: 'sm-app-state' }, st === 'green' ? 'OK' : st === 'red' ? 'Down / failing' : bad ? `${bad} not healthy` : 'Needs attention'),
          );
        }),
    ),
  );

  const foot = h(
    'p',
    { class: 'sm-foot' },
    `Updated ${fmtDur(ageMs)} ago · ${c.name ?? 'cluster'}${c.promEnabled ? '' : ' · Prometheus not connected: no alerts or disk fill here'} · `,
    h('button', { class: 'sm-link', onclick: () => openDetails('overview') }, 'Detailed view →'),
  );
  // Wide screens: problems on the left, the last hour and the apps on the right, charts below.
  const body = h('div', { class: `sm-body${list ? '' : ' sm-body-ok'}` }, list ? h('div', { class: 'sm-main' }, list) : '', h('div', { class: 'sm-side' }, changesSec, appsSec));
  const el = h('div', { class: 'sm' }, head, facts, body, charts, foot);
  // For the caller: flash the screen when a serious problem appears.
  el.smState = { state, critical: crit.map((p) => p.key) };
  return el;
}

export const _test = { plain, problems, ackSig };
