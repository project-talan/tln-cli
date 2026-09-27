import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { runScannerMock, writeCatalogFileMock, catalogFilePathMock, resolveSourceUrlMock, runWithConcurrencyMock } = vi.hoisted(() => ({
  runScannerMock: vi.fn(),
  writeCatalogFileMock: vi.fn(),
  catalogFilePathMock: vi.fn((catalogHome: string, relativePath: string) => `${catalogHome}/${relativePath}/components.cjs`),
  resolveSourceUrlMock: vi.fn(() => 'https://example.test/resolved'),
  runWithConcurrencyMock: vi.fn(async (items: unknown[], _limit: number, task: (item: unknown) => Promise<void>) => {
    for (const item of items) await task(item);
  }),
}));
vi.mock('./engine.js', () => ({
  runScanner: runScannerMock,
  writeCatalogFile: writeCatalogFileMock,
  catalogFilePath: catalogFilePathMock,
  resolveSourceUrl: resolveSourceUrlMock,
  runWithConcurrency: runWithConcurrencyMock,
}));

import { scan } from './index.js';

const KNOWN_COMPONENT_IDS = ['node', 'gradle', 'maven', 'helm', 'grunt', 'java', 'knative', 'kubectl', 'terraform', 'aws-cli', 'bundletool', 'gcloud'];

/**
 * `scan` owns every report line for a refresh — the verbose settings dump, each
 * component's resolved URL, and each result (success/dry-run/failure) — so the
 * CLI command that calls it (see `commands/catalog.test.ts`) doesn't print
 * anything itself. `console.log`/`console.error` are mocked throughout so tests
 * stay quiet; individual tests assert on the mock where the log content matters.
 */
describe('scan', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => vi.clearAllMocks());

  it('scans every registered component when ids is null', async () => {
    runScannerMock.mockResolvedValue([{ id: 'x' }]);

    const results = await scan(null, { catalogHome: '/catalog' });

    expect(results).toHaveLength(KNOWN_COMPONENT_IDS.length);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(runScannerMock).toHaveBeenCalledTimes(KNOWN_COMPONENT_IDS.length);
  });

  it('scans only the requested ids and reports an error for an unknown one, without calling the engine for it', async () => {
    runScannerMock.mockResolvedValue([{ id: 'helm@1.0.0' }]);

    const results = await scan(['helm', 'bogus'], { catalogHome: '/catalog' });

    expect(runScannerMock).toHaveBeenCalledTimes(1);
    const helmResult = results.find((r) => r.componentId === 'helm');
    const bogusResult = results.find((r) => r.componentId === 'bogus');
    expect(helmResult).toMatchObject({ ok: true, count: 1 });
    expect(bogusResult).toMatchObject({ ok: false });
    expect(bogusResult && !bogusResult.ok && bogusResult.error).toMatch(/unknown catalog component/);
  });

  it('logs an unknown id as a failure line immediately, not just in the returned results', async () => {
    const errorSpy = vi.spyOn(console, 'error');

    await scan(['bogus'], { catalogHome: '/catalog' });

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('bogus: failed — unknown catalog component'));
  });

  it('resolves by componentId, not by relativePath (e.g. knative lives at k8s/knative)', async () => {
    runScannerMock.mockResolvedValue([{ id: 'knative@1.0.0' }]);

    const results = await scan(['knative'], { catalogHome: '/catalog' });

    expect(runScannerMock).toHaveBeenCalledTimes(1);
    expect(results[0]).toMatchObject({ componentId: 'knative', ok: true });
    expect(writeCatalogFileMock).toHaveBeenCalledWith('/catalog/k8s/knative/components.cjs', [{ id: 'knative@1.0.0' }]);
  });

  it('writes the file on success when dryRun is not set, and logs a success line', async () => {
    runScannerMock.mockResolvedValue([{ id: 'helm@1.0.0' }]);
    const logSpy = vi.spyOn(console, 'log');

    await scan(['helm'], { catalogHome: '/catalog' });

    expect(writeCatalogFileMock).toHaveBeenCalledWith('/catalog/helm/components.cjs', [{ id: 'helm@1.0.0' }]);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('helm: wrote 1 version(s) -> /catalog/helm/components.cjs'));
  });

  it('does not scan or write the file when dryRun is set, but still reports a success result without a count, and logs a [dry-run] line', async () => {
    const logSpy = vi.spyOn(console, 'log');

    const results = await scan(['helm'], { catalogHome: '/catalog', dryRun: true });

    expect(runScannerMock).not.toHaveBeenCalled();
    expect(writeCatalogFileMock).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({ componentId: 'helm', ok: true, filePath: '/catalog/helm/components.cjs' });
    expect(results[0]).not.toHaveProperty('count');
    expect(logSpy).toHaveBeenCalledWith('[dry-run] helm: https://example.test/resolved -> /catalog/helm/components.cjs');
  });

  it('isolates a failing component: reports its error without touching the others, and logs a failure line', async () => {
    runScannerMock.mockImplementation(async (config: { componentId: string }) => {
      if (config.componentId === 'helm') throw new Error('boom');
      return [{ id: 'x' }];
    });
    const errorSpy = vi.spyOn(console, 'error');

    const results = await scan(['helm', 'node'], { catalogHome: '/catalog' });

    const helmResult = results.find((r) => r.componentId === 'helm');
    const nodeResult = results.find((r) => r.componentId === 'node');
    expect(helmResult).toMatchObject({ ok: false, error: 'boom' });
    expect(nodeResult).toMatchObject({ ok: true });
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('helm: failed — boom'));
  });

  it('passes the requested concurrency through to the scheduler', async () => {
    runScannerMock.mockResolvedValue([]);

    await scan(['helm'], { catalogHome: '/catalog', concurrency: 7 });

    expect(runWithConcurrencyMock).toHaveBeenCalledWith(expect.any(Array), 7, expect.any(Function));
  });

  it('logs one "* componentId: url -> path" line per component, resolving the URL, when verbose is set (and not dry-run)', async () => {
    runScannerMock.mockResolvedValue([]);
    const logSpy = vi.spyOn(console, 'log');

    await scan(['helm'], { catalogHome: '/catalog', verbose: true });

    expect(resolveSourceUrlMock).toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith('* helm: https://example.test/resolved -> /catalog/helm/components.cjs');
  });

  it('does not log the per-component pre-scan line when verbose is not set (and not dry-run)', async () => {
    runScannerMock.mockResolvedValue([]);
    const logSpy = vi.spyOn(console, 'log');

    await scan(['helm'], { catalogHome: '/catalog' });

    expect(resolveSourceUrlMock).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('https://example.test/resolved'));
  });

  it('prints the verbose settings dump (catalogHome, targets, concurrency, dryRun, githubToken) when verbose is set', async () => {
    runScannerMock.mockResolvedValue([]);
    const logSpy = vi.spyOn(console, 'log');

    await scan(['helm', 'node'], { catalogHome: '/catalog', verbose: true, dryRun: true, concurrency: 2 });

    expect(logSpy).toHaveBeenCalledWith('* catalogHome:', '/catalog');
    expect(logSpy).toHaveBeenCalledWith('* targets:', 'helm:node');
    expect(logSpy).toHaveBeenCalledWith('* concurrency:', 2);
    expect(logSpy).toHaveBeenCalledWith('* dryRun:', true);
    expect(logSpy).toHaveBeenCalledWith('* githubToken:', '(not set)');
  });

  it('prints (all) for targets when ids is null, in the verbose settings dump', async () => {
    runScannerMock.mockResolvedValue([]);
    const logSpy = vi.spyOn(console, 'log');

    await scan(null, { catalogHome: '/catalog', verbose: true });

    expect(logSpy).toHaveBeenCalledWith('* targets:', '(all)');
  });

  it('does not print the verbose settings dump when verbose is not set', async () => {
    runScannerMock.mockResolvedValue([]);
    const logSpy = vi.spyOn(console, 'log');

    await scan(['helm'], { catalogHome: '/catalog' });

    expect(logSpy).not.toHaveBeenCalledWith('* catalogHome:', expect.anything());
  });
});
