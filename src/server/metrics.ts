// Prometheus-style text metrics (plan S04 / Performance "Metrics"). No labels carry input values.
export class Metrics {
  private counters = new Map<string, number>();
  private gauges = new Map<string, () => number>();
  private durations = new Map<string, { count: number; sum: number; buckets: number[] }>();
  static readonly BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500];

  inc(name: string, labels: Record<string, string | number> = {}, by = 1): void {
    const key = name + fmt(labels);
    this.counters.set(key, (this.counters.get(key) ?? 0) + by);
  }

  gauge(name: string, read: () => number): void {
    this.gauges.set(name, read);
  }

  observe(name: string, labels: Record<string, string | number>, ms: number): void {
    const key = name + fmt(labels);
    const d = this.durations.get(key) ?? { count: 0, sum: 0, buckets: Metrics.BUCKETS.map(() => 0) };
    d.count++;
    d.sum += ms;
    Metrics.BUCKETS.forEach((b, i) => { if (ms <= b) d.buckets[i]++; });
    this.durations.set(key, d);
  }

  value(name: string, labels: Record<string, string | number> = {}): number {
    return this.counters.get(name + fmt(labels)) ?? 0;
  }

  render(): string {
    const out: string[] = [];
    const typed = new Set<string>();
    const type = (name: string, t: string) => { if (!typed.has(name)) { typed.add(name); out.push(`# TYPE ${name} ${t}`); } };
    for (const [key, v] of [...this.counters].sort()) { const name = key.split('{')[0]; type(name, 'counter'); out.push(`${key} ${v}`); }
    for (const [name, read] of [...this.gauges].sort()) { type(name, 'gauge'); out.push(`${name} ${round(read())}`); }
    for (const [key, d] of [...this.durations].sort()) {
      const [name, rest] = splitKey(key);
      type(name, 'histogram');
      Metrics.BUCKETS.forEach((b, i) => out.push(`${name}_bucket${join(rest, `le="${b}"`)} ${d.buckets[i]}`));
      out.push(`${name}_bucket${join(rest, 'le="+Inf"')} ${d.count}`);
      out.push(`${name}_sum${rest} ${round(d.sum)}`);
      out.push(`${name}_count${rest} ${d.count}`);
    }
    return out.join('\n') + '\n';
  }
}

function fmt(labels: Record<string, string | number>): string {
  const keys = Object.keys(labels).sort();
  if (!keys.length) return '';
  return '{' + keys.map((k) => `${k}="${String(labels[k]).replace(/["\\\n]/g, '_')}"`).join(',') + '}';
}

function splitKey(key: string): [string, string] {
  const i = key.indexOf('{');
  return i < 0 ? [key, ''] : [key.slice(0, i), key.slice(i)];
}

function join(rest: string, extra: string): string {
  return rest ? rest.slice(0, -1) + ',' + extra + '}' : `{${extra}}`;
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
