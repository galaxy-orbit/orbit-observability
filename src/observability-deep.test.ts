import { describe, test, expect, spyOn } from 'bun:test';
import {
  Tracer,
  ConsoleExporter,
  BatchExporter,
  AlwaysSampler,
  RatioSampler,
  initTracer,
  getTracer,
  trace,
  type Span,
  type SpanExporter,
  type SpanContext,
} from './tracing';
import {
  Counter,
  Gauge,
  Histogram,
  MetricsRegistry,
  globalRegistry,
  metricsMiddleware,
  createMetricsEndpoint,
  type Metric,
} from './metrics';
import {
  Logger,
  generateCorrelationId,
  setCorrelationId,
  getCorrelationId,
  clearCorrelationId,
  createRequestLogger,
  initLogger,
  getLogger,
  log,
  type LogEntry,
} from './logger';

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Observability tracing — exporter and lifecycle paths', () => {
  test('withSpan handles async success and rejection, restoring active span', async () => {
    const tracer = new Tracer({ serviceName: 'svc' });
    const parent = tracer.startSpan({ name: 'parent' });
    tracer.recordSpan(parent);

    const value = await tracer.withSpan({ name: 'async-ok' }, async (span) => {
      expect(tracer.getActiveSpan()).toBe(span);
      await wait(1);
      return 42;
    });
    expect(value).toBe(42);
    expect(tracer.getActiveSpan()).toBeNull();

    await expect(tracer.withSpan({ name: 'async-fail' }, async () => {
      await wait(1);
      throw new Error('async boom');
    })).rejects.toThrow('async boom');
    expect(tracer.getActiveSpan()).toBeNull();

    expect(() => tracer.withSpan({ name: 'sync-fail' }, () => {
      throw new Error('sync boom');
    })).toThrow('sync boom');
    expect(tracer.getActiveSpan()).toBeNull();
  });

  test('withSpan records error status and ends the span on async rejection', async () => {
    const exported: Span[] = [];
    const exporter: SpanExporter = {
      export: async (spans) => { exported.push(...spans); },
      shutdown: async () => {},
    };
    const tracer = new Tracer({ serviceName: 'svc', exporter });
    await tracer.withSpan({ name: 'failing' }, async () => {
      throw new Error('async failure');
    }).catch(() => {});
    await tracer.flush();
    expect(exported).toHaveLength(1);
    expect(exported[0].status).toEqual({ code: 'error', message: 'async failure' });
    await tracer.shutdown();
  });

  test('flush with no spans or no exporter is a no-op; flush exports and clears', async () => {
    const noExporter = new Tracer({ serviceName: 'svc' });
    await noExporter.flush();
    noExporter.startSpan({ name: 'pending' }).end();
    await noExporter.flush();
    expect(noExporter.getActiveSpan()).toBeNull();

    const exported: Span[] = [];
    const withExporter = new Tracer({
      serviceName: 'svc',
      exporter: { export: async (spans) => { exported.push(...spans); }, shutdown: async () => {} },
    });
    withExporter.startSpan({ name: 'one' }).end();
    withExporter.startSpan({ name: 'two' }).end();
    await withExporter.flush();
    expect(exported.map((s) => s.name)).toEqual(['one', 'two']);
    await withExporter.flush();
    expect(exported).toHaveLength(2);
    await withExporter.shutdown();
  });

  test('end is idempotent and mutations after end are ignored', () => {
    const tracer = new Tracer({ serviceName: 'svc' });
    const span = tracer.startSpan({ name: 'op' });
    span.end();
    const firstEnd = span.endTime;
    span.setAttribute('late', true);
    span.addEvent('late-event');
    span.setStatus({ code: 'error' });
    span.end();
    expect(span.attributes.late).toBeUndefined();
    expect(span.events).toHaveLength(0);
    expect(span.status.code).toBe('unset');
    expect(span.endTime).toBe(firstEnd);
  });

  test('shutdown on tracer without exporter is safe and clears interval', async () => {
    const tracer = new Tracer({ serviceName: 'svc' });
    await tracer.shutdown();
    expect(tracer.getActiveSpan()).toBeNull();
  });

  test('NoopSpan returned by sampler is inert', () => {
    const tracer = new Tracer({ serviceName: 'svc', sampler: { shouldSample: () => false } });
    const span = tracer.startSpan({ name: 'dropped' });
    span.setAttribute('k', 'v');
    span.addEvent('e');
    span.setStatus({ code: 'ok' });
    span.end();
    expect(span.context).toEqual({ traceId: '', spanId: '', traceFlags: 0 });
    expect(span.attributes).toEqual({});
    expect(span.name).toBe('');
  });
});

describe('Observability exporters and samplers', () => {
  test('ConsoleExporter logs JSON span summaries', async () => {
    const spy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const tracer = new Tracer({ serviceName: 'svc' });
      const span = tracer.startSpan({ name: 'console-op', kind: 'server' });
      span.end();
      const exporter = new ConsoleExporter();
      await exporter.export([span]);
      await exporter.shutdown();
      expect(spy).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(String(spy.mock.calls[0][0]));
      expect(payload.name).toBe('console-op');
      expect(payload.kind).toBe('server');
      expect(payload.duration).toBeGreaterThanOrEqual(0);
    } finally {
      spy.mockRestore();
    }
  });

  test('BatchExporter batches until batchSize, posts JSON, and retries on failure', async () => {
    const originalFetch = globalThis.fetch;
    const originalError = console.error;
    const requests: any[] = [];
    let failNext = true;
    globalThis.fetch = (async (url: any, init: any) => {
      if (failNext) {
        failNext = false;
        throw new Error('network down');
      }
      requests.push({ url: String(url), init });
      return new Response('{}', { status: 200 });
    }) as any;
    console.error = () => {};
    try {
      const exporter = new BatchExporter({
        endpoint: 'http://collector/spans',
        headers: { 'X-Token': 't' },
        batchSize: 2,
      });
      const tracer = new Tracer({ serviceName: 'svc' });
      const span1 = tracer.startSpan({ name: 'one' });
      const span2 = tracer.startSpan({ name: 'two' });
      span1.end();
      span2.end();

      // one span does not trigger a send
      await exporter.export([span1]);
      expect(requests).toHaveLength(0);

      // batchSize reached: first send fails and spans are re-queued
      await exporter.export([span2]);
      expect(requests).toHaveLength(0);

      // retry succeeds on shutdown
      await exporter.shutdown();
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toBe('http://collector/spans');
      expect(requests[0].init.method).toBe('POST');
      expect(requests[0].init.headers['X-Token']).toBe('t');
      const body = JSON.parse(requests[0].init.body);
      expect(body.spans.map((s: any) => s.name).sort()).toEqual(['one', 'two']);
      expect(body.spans[0].traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(body.spans[0].status).toBeDefined();

      // shutdown with empty batch does not fetch again
      await exporter.shutdown();
      expect(requests).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
      console.error = originalError;
    }
  });

  test('AlwaysSampler and RatioSampler validation', () => {
    expect(new AlwaysSampler().shouldSample()).toBe(true);
    expect(new RatioSampler(0).shouldSample()).toBe(false);
    expect(new RatioSampler(1).shouldSample()).toBe(true);
    expect(() => new RatioSampler(-0.1)).toThrow('between 0 and 1');
    expect(() => new RatioSampler(1.1)).toThrow('between 0 and 1');
  });

  test('global tracer init/get/trace helpers', () => {
    const tracer = initTracer({ serviceName: 'global-svc' });
    expect(getTracer()).toBe(tracer);
    const result = trace('global-op', (span) => {
      expect(span.name).toBe('global-op');
      return 'done';
    });
    expect(result).toBe('done');
  });
});

describe('Observability metrics — edges', () => {
  test('Counter and Gauge label-less and default label handling', () => {
    const counter = new Counter({ name: 'c', help: 'h' });
    counter.inc();
    counter.inc({}, 2);
    expect(counter.collect()[0].value).toBe(3);
    expect(counter.collect()[0].labels).toEqual({});

    const gauge = new Gauge({ name: 'g', help: 'h' });
    gauge.set({}, 5);
    gauge.inc({}, 1);
    gauge.dec({}, 2);
    expect(gauge.collect()[0].value).toBe(4);
    gauge.reset();
    expect(gauge.collect()).toEqual([]);
  });

  test('Histogram startTimer records one observation and reset clears maps', async () => {
    const h = new Histogram({ name: 'h', help: 'h', labels: ['route'], buckets: [0.01, 1] });
    const stop = h.startTimer({ route: '/x' });
    await wait(5);
    stop();
    const values = h.collect();
    expect(values.find((v) => v.labels.route === '/x' && v.labels._type === 'count')?.value).toBe(1);
    h.reset();
    expect(h.collect()).toEqual([]);
  });

  test('MetricsRegistry register conflicts, get, reset, default labels isolation', () => {
    const registry = new MetricsRegistry();
    const metric: Metric = new Counter({ name: 'dup', help: 'h' });
    registry.register(metric);
    expect(() => registry.register(new Gauge({ name: 'dup', help: 'h' }))).toThrow('already registered');
    expect((registry as any).get('dup')).toBe(metric);
    expect(registry.get('missing')).toBeUndefined();

    registry.setDefaultLabels({ env: 'prod' });
    const c = registry.createCounter({ name: 'with_default', help: 'h' });
    c.inc({}, 2);
    registry.setDefaultLabels({ zone: 'eu' });
    expect(registry.toPrometheusFormat()).toContain('zone="eu"');
    expect(registry.toPrometheusFormat()).not.toContain('env="prod"');

    registry.reset();
    expect(registry.get<Counter>('with_default')!.collect()).toEqual([]);
  });

  test('toPrometheusFormat omits _type labels and renders unlabeled lines', () => {
    const registry = new MetricsRegistry();
    const h = registry.createHistogram({ name: 'lat', help: 'Latency', buckets: [0.1] });
    h.observe({}, 0.05);
    const output = registry.toPrometheusFormat();
    expect(output).toContain('lat_bucket{le="0.1"} 1');
    expect(output).toContain('lat_bucket{le="+Inf"} 1');
    expect(output).toContain('lat_sum 0.05');
    expect(output).toContain('lat_count 1');
    expect(output).not.toContain('_type=');
  });

  test('global metrics and metricsMiddleware track success and errors', async () => {
    const mw = metricsMiddleware();
    const before = globalRegistry.get<Counter>('http_requests_total')!.collect()
      .reduce((acc, v) => acc + v.value, 0);

    const ok = await mw(new Request('http://localhost/api/items'), async () => new Response('ok', { status: 200 }));
    expect(ok.status).toBe(200);

    await expect(mw(new Request('http://localhost/api/fail'), async () => {
      throw new Error('downstream failure');
    })).rejects.toThrow('downstream failure');

    const after = globalRegistry.get<Counter>('http_requests_total')!.collect()
      .reduce((acc, v) => acc + v.value, 0);
    expect(after - before).toBe(2);

    const duration = globalRegistry.get<Histogram>('http_request_duration_seconds')!;
    expect(duration.collect().some((v) => v.value > 0)).toBe(true);
    const active = globalRegistry.get<Gauge>('http_active_connections')!;
    expect(active.collect()[0].value).toBe(0);
  });

  test('createMetricsEndpoint returns Prometheus text response', async () => {
    const registry = new MetricsRegistry();
    registry.createCounter({ name: 'endpoint_total', help: 'Endpoint' }).inc({}, 4);
    const endpoint = createMetricsEndpoint(registry);
    const res = await endpoint();
    expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(await res.text()).toContain('endpoint_total 4');
  });
});

describe('Observability logger', () => {
  test('levels filter output and child inherits options/context', () => {
    const entries: LogEntry[] = [];
    const logger = new Logger({ level: 'warn', service: 'svc', output: (e) => entries.push(e) });
    logger.trace('t');
    logger.debug('d');
    logger.info('i');
    logger.warn('w');
    logger.error('e');
    logger.fatal('f');
    expect(entries.map((e) => e.level)).toEqual(['warn', 'error', 'fatal']);

    const child = logger.child({ userId: 'u1', correlationId: 'c1' });
    child.warn('child warning', { extra: true });
    expect(entries[entries.length - 1]).toMatchObject({
      message: 'child warning',
      service: 'svc',
      userId: 'u1',
      correlationId: 'c1',
      extra: true,
    });
  });

  test('setContext merges and data overlays context', () => {
    const entries: LogEntry[] = [];
    const logger = new Logger({ output: (e) => entries.push(e) });
    logger.setContext({ service: 'overridden', requestId: 'r1' });
    logger.info('hello', { requestId: 'r2', detail: { a: 1 } });
    expect(entries[0].service).toBe('overridden');
    expect(entries[0].requestId).toBe('r2');
    expect(entries[0].detail).toEqual({ a: 1 });
    expect(entries[0].timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  test('pretty output includes timestamp, padded level, message and extra JSON', () => {
    const spy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const logger = new Logger({ pretty: true, level: 'debug', service: 'svc' });
      logger.info('pretty message', { key: 'value' });
      const line = String(spy.mock.calls[0][0]);
      expect(line).toContain('INFO ');
      expect(line).toContain('pretty message');
      expect(line).toContain('"key":"value"');
      expect(line).not.toContain('"service"');

      logger.debug('no extras');
      const plain = String(spy.mock.calls[1][0]);
      expect(plain).toContain('DEBUG');
      expect(plain).not.toContain('{');
    } finally {
      spy.mockRestore();
    }
  });

  test('pretty output covers all level colors', () => {
    const spy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const logger = new Logger({ pretty: true, level: 'trace' });
      logger.trace('a');
      logger.debug('b');
      logger.info('c');
      logger.warn('d');
      logger.error('e');
      logger.fatal('f');
      expect(spy).toHaveBeenCalledTimes(6);
    } finally {
      spy.mockRestore();
    }
  });

  test('correlation id store and generators', () => {
    const id1 = generateCorrelationId();
    const id2 = generateCorrelationId();
    expect(id1).not.toBe(id2);
    expect(id1).toMatch(/^[0-9a-f-]{36}$/);

    const asyncId = setCorrelationId('corr-1');
    expect(getCorrelationId(asyncId)).toBe('corr-1');
    expect(getCorrelationId()).toBeUndefined();
    expect(getCorrelationId(999999)).toBeUndefined();
    clearCorrelationId(asyncId);
    expect(getCorrelationId(asyncId)).toBeUndefined();
  });

  test('createRequestLogger logs start/completion and sets correlation headers', async () => {
    const entries: LogEntry[] = [];
    const base = new Logger({ output: (e) => entries.push(e) });
    const mw = createRequestLogger(base);

    const res = await mw(
      new Request('http://localhost/orders?page=1', { headers: { 'x-correlation-id': 'corr-abc' } }),
      async () => new Response('body', { status: 201 })
    );
    expect(res.status).toBe(201);
    expect(res.headers.get('x-correlation-id')).toBe('corr-abc');
    expect(res.headers.get('x-request-id')).toBeTruthy();
    expect(await res.text()).toBe('body');
    expect(entries.map((e) => e.message)).toEqual(['Request started', 'Request completed']);
    expect(entries[0]).toMatchObject({ correlationId: 'corr-abc', method: 'GET', path: '/orders' });
    expect(entries[1].status).toBe(201);
    expect(typeof entries[1].duration).toBe('string');
  });

  test('createRequestLogger generates correlation id and logs failures', async () => {
    const entries: LogEntry[] = [];
    const base = new Logger({ output: (e) => entries.push(e) });
    const mw = createRequestLogger(base);

    const res = await mw(new Request('http://localhost/x'), async () => new Response('ok'));
    expect(res.headers.get('x-correlation-id')).toBeTruthy();

    await expect(mw(new Request('http://localhost/fail'), async () => {
      throw new Error('handler died');
    })).rejects.toThrow('handler died');
    const failure = entries[entries.length - 1];
    expect(failure.level).toBe('error');
    expect(failure.message).toBe('Request failed');
    expect(failure.error).toBe('handler died');
    expect(typeof failure.stack).toBe('string');
  });

  test('global logger init/get/log helpers', () => {
    const entries: LogEntry[] = [];
    const logger = initLogger({ level: 'debug', output: (e) => entries.push(e) });
    expect(getLogger()).toBe(logger);
    log('info', 'global message', { a: 1 });
    expect(entries[0]).toMatchObject({ level: 'info', message: 'global message', a: 1 });
  });
});
