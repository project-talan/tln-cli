import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArgumentsCamelCase } from 'yargs';

const { scanMock } = vi.hoisted(() => ({ scanMock: vi.fn() }));
vi.mock('../util/scanners/index.js', () => ({ scan: scanMock }));

import { catalogCommand, catalogRefreshCommand, type CatalogRefreshArgv } from './catalog.js';
import { baseArgv } from '../test-support/argv.js';

function refreshArgv(overrides: Partial<CatalogRefreshArgv> = {}): ArgumentsCamelCase<CatalogRefreshArgv> {
  return { ...baseArgv(), targets: '', concurrency: 4, ...overrides } as ArgumentsCamelCase<CatalogRefreshArgv>;
}

describe('catalogCommand', () => {
  it('is registered as "catalog" and requires a subcommand', () => {
    expect(catalogCommand.command).toBe('catalog');

    const fake = { command: vi.fn(), demandCommand: vi.fn() };
    fake.command.mockReturnValue(fake);
    fake.demandCommand.mockReturnValue(fake);

    (catalogCommand.builder as (y: unknown) => unknown)(fake);

    expect(fake.command).toHaveBeenCalledWith(catalogRefreshCommand);
    expect(fake.demandCommand).toHaveBeenCalledWith(1, expect.any(String));
  });
});

/**
 * `catalogRefreshCommand` is a thin CLI adapter: it only translates argv into a
 * `scan()` call and turns the returned results into an exit code. Every actual
 * report line (settings dump, per-component URL, per-result success/dry-run/
 * failure) is `scan()`'s own responsibility now — see `util/scanners/index.test.ts`.
 */
describe('catalogRefreshCommand', () => {
  beforeEach(() => {
    scanMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('is registered as "refresh [targets]"', () => {
    expect(catalogRefreshCommand.command).toBe('refresh [targets]');
  });

  it('passes null (meaning "every component") to scan when no targets are given', async () => {
    scanMock.mockResolvedValue([]);

    await catalogRefreshCommand.handler!(refreshArgv());

    expect(scanMock).toHaveBeenCalledWith(null, { catalogHome: '/fake/catalog-home', dryRun: false, concurrency: 4, verbose: false });
  });

  it('splits a colon-delimited targets string into an id array for scan', async () => {
    scanMock.mockResolvedValue([]);

    await catalogRefreshCommand.handler!(refreshArgv({ targets: 'helm:node' }));

    expect(scanMock).toHaveBeenCalledWith(['helm', 'node'], expect.objectContaining({ catalogHome: '/fake/catalog-home' }));
  });

  it('forwards verbose as a boolean (true when -v is set at all) to scan', async () => {
    scanMock.mockResolvedValue([]);

    await catalogRefreshCommand.handler!(refreshArgv({ verbose: 2 }));

    expect(scanMock).toHaveBeenCalledWith(null, expect.objectContaining({ verbose: true }));
  });

  it('forwards --github-token to scan when given', async () => {
    scanMock.mockResolvedValue([]);

    await catalogRefreshCommand.handler!(refreshArgv({ githubToken: 'secret' }));

    expect(scanMock).toHaveBeenCalledWith(null, expect.objectContaining({ githubToken: 'secret' }));
  });

  it('omits githubToken from scan options entirely when --github-token is not given', async () => {
    scanMock.mockResolvedValue([]);

    await catalogRefreshCommand.handler!(refreshArgv());

    expect(scanMock).toHaveBeenCalledWith(null, { catalogHome: '/fake/catalog-home', dryRun: false, concurrency: 4, verbose: false });
    const passedOptions = scanMock.mock.calls[0]![1] as object;
    expect(passedOptions).not.toHaveProperty('githubToken');
  });

  it('leaves the exit code untouched when every result succeeds', async () => {
    scanMock.mockResolvedValue([{ componentId: 'helm', ok: true, count: 42, filePath: '/catalog/helm/components.cjs' }]);

    await catalogRefreshCommand.handler!(refreshArgv());

    expect(process.exitCode).toBeUndefined();
  });

  it('leaves the exit code untouched for a dry-run result (still ok: true)', async () => {
    scanMock.mockResolvedValue([{ componentId: 'helm', ok: true, filePath: '/catalog/helm/components.cjs' }]);

    await catalogRefreshCommand.handler!(refreshArgv({ dryRun: true }));

    expect(process.exitCode).toBeUndefined();
  });

  it('sets a non-zero exit code when any result failed', async () => {
    scanMock.mockResolvedValue([
      { componentId: 'helm', ok: false, error: 'boom' },
      { componentId: 'node', ok: true, count: 1, filePath: '/catalog/node/components.cjs' },
    ]);

    await catalogRefreshCommand.handler!(refreshArgv());

    expect(process.exitCode).toBe(1);
  });
});
