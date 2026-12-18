export type Labels = Record<string, string>;

type MetricType = "counter" | "gauge" | "histogram";

type Series = {
  labelValues: string[];
  value: number;
  count: number;
  sum: number;
  buckets: number[];
};

export type MetricSeriesSnapshot = {
  labels: Record<string, string>;
  value?: number;
  count?: number;
  sum?: number;
  buckets?: Record<string, number>;
};

export type MetricsSnapshot = Record<string, { help: string; type: MetricType; series: MetricSeriesSnapshot[] }>;

type Metric = {
  name: string;
  help: string;
  type: MetricType;
  labelNames: string[];
  bucketBounds: number[];
  series: Map<string, Series>;
};

function formatNumber(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "+Inf";
  if (value === -Infinity) return "-Inf";
  return String(value);
}

function seriesLabels(metric: Metric, series: Series): string {
  if (metric.labelNames.length === 0) return "";
  const pairs = metric.labelNames.map((name, index) => {
    const value = (series.labelValues[index] ?? "").replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
    return `${name}="${value}"`;
  });
  return `{${pairs.join(",")}}`;
}

abstract class BaseMetric {
  constructor(protected readonly metric: Metric) {}

  protected series(labels: Labels): Series {
    const labelValues = this.metric.labelNames.map((name) => labels[name] ?? "");
    const key = JSON.stringify(labelValues);
    let entry = this.metric.series.get(key);
    if (!entry) {
      entry = { labelValues, value: 0, count: 0, sum: 0, buckets: this.metric.bucketBounds.map(() => 0) };
      this.metric.series.set(key, entry);
    }
    return entry;
  }
}

export class Counter extends BaseMetric {
  inc(labels: Labels = {}, amount = 1): void {
    if (!Number.isFinite(amount) || amount < 0) return;
    this.series(labels).value += amount;
  }
}

export class Gauge extends BaseMetric {
  set(labels: Labels, value: number): void {
    if (!Number.isFinite(value)) return;
    this.series(labels).value = value;
  }

  inc(labels: Labels = {}, amount = 1): void {
    this.series(labels).value += amount;
  }

  dec(labels: Labels = {}, amount = 1): void {
    this.series(labels).value -= amount;
  }
}

export class Histogram extends BaseMetric {
  observe(labels: Labels, seconds: number): void {
    if (!Number.isFinite(seconds)) return;
    const entry = this.series(labels);
    entry.count += 1;
    entry.sum += seconds;
    for (let index = 0; index < this.metric.bucketBounds.length; index += 1) {
      if (seconds <= this.metric.bucketBounds[index]!) entry.buckets[index] = (entry.buckets[index] ?? 0) + 1;
    }
  }
}

export class MetricsRegistry {
  private readonly metrics = new Map<string, Metric>();
  private readonly scrapeCallbacks = new Set<() => void>();

  counter(name: string, help: string, labelNames: string[] = []): Counter {
    return new Counter(this.register(name, help, "counter", labelNames));
  }

  gauge(name: string, help: string, labelNames: string[] = []): Gauge {
    return new Gauge(this.register(name, help, "gauge", labelNames));
  }

  histogram(name: string, help: string, buckets: number[], labelNames: string[] = []): Histogram {
    if (buckets.length === 0) throw new Error(`metric ${name} needs at least one bucket`);
    return new Histogram(this.register(name, help, "histogram", labelNames, buckets));
  }

  onScrape(callback: () => void): () => void {
    this.scrapeCallbacks.add(callback);
    return () => {
      this.scrapeCallbacks.delete(callback);
    };
  }

  render(): string {
    for (const callback of [...this.scrapeCallbacks]) {
      try {
        callback();
      } catch {
        // A failing collector must not drop the rest of the scrape.
      }
    }
    const lines: string[] = [];
    for (const name of [...this.metrics.keys()].sort()) {
      const metric = this.metrics.get(name)!;
      lines.push(`# HELP ${metric.name} ${metric.help.replace(/\\/g, "\\\\").replace(/\n/g, "\\n")}`);
      lines.push(`# TYPE ${metric.name} ${metric.type}`);
      const entries = [...metric.series.entries()].sort(([left], [right]) => left.localeCompare(right));
      for (const [, series] of entries) {
        const labels = seriesLabels(metric, series);
        if (metric.type === "histogram") {
          for (let index = 0; index < metric.bucketBounds.length; index += 1) {
            const bucketLabels = labels === ""
              ? `{le="${formatNumber(metric.bucketBounds[index]!)}"}`
              : `${labels.slice(0, -1)},le="${formatNumber(metric.bucketBounds[index]!)}"}`;
            lines.push(`${metric.name}_bucket${bucketLabels} ${series.buckets[index] ?? 0}`);
          }
          const infiniteLabels = labels === "" ? `{le="+Inf"}` : `${labels.slice(0, -1)},le="+Inf"}`;
          lines.push(`${metric.name}_bucket${infiniteLabels} ${series.count}`);
          lines.push(`${metric.name}_sum${labels} ${formatNumber(series.sum)}`);
          lines.push(`${metric.name}_count${labels} ${series.count}`);
        } else {
          lines.push(`${metric.name}${labels} ${formatNumber(series.value)}`);
        }
      }
    }
    return `${lines.join("\n")}\n`;
  }

  /** JSON snapshot for in-process inspection and tests. */
  snapshot(): MetricsSnapshot {
    const out: MetricsSnapshot = {};
    for (const name of [...this.metrics.keys()].sort()) {
      const metric = this.metrics.get(name)!;
      out[name] = {
        help: metric.help,
        type: metric.type,
        series: [...metric.series.values()]
          .sort((left, right) => JSON.stringify(left.labelValues).localeCompare(JSON.stringify(right.labelValues)))
          .map((series) => {
            const labels = Object.fromEntries(metric.labelNames.map((label, index) => [label, series.labelValues[index] ?? ""]));
            if (metric.type === "histogram") {
              const buckets: Record<string, number> = {};
              metric.bucketBounds.forEach((bound, index) => {
                buckets[formatNumber(bound)] = series.buckets[index] ?? 0;
              });
              buckets["+Inf"] = series.count;
              return { labels, count: series.count, sum: series.sum, buckets };
            }
            return { labels, value: series.value };
          }),
      };
    }
    return out;
  }

  private register(name: string, help: string, type: MetricType, labelNames: string[], bucketBounds: number[] = []): Metric {
    if (this.metrics.has(name)) throw new Error(`duplicate metric ${name}`);
    const metric: Metric = { name, help, type, labelNames, bucketBounds, series: new Map() };
    this.metrics.set(name, metric);
    return metric;
  }
}