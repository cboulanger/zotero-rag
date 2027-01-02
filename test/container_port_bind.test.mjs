/**
 * Tests for the host address the app container's port is published on.
 *
 * The deployed app sits behind nginx, which proxies to 127.0.0.1:<port>, so the
 * generated units must publish the port on loopback only. Publishing on 0.0.0.0
 * left the backend reachable directly (bypassing nginx/TLS) whenever the host
 * firewall's routed policy did not happen to block it.
 *
 * Run: node --test test/
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

const {
  DEFAULT_BIND_ADDRESS,
  publishSpec,
  healthCheckHost,
  buildLegacyUnitContent,
  buildQuadletContent,
} = await import('../bin/container.mjs');

function appCfg(extra = {}) {
  return {
    name: 'zotero-rag-example-com',
    imageName: 'localhost/zotero-rag:latest',
    port: 9119,
    network: 'zotero-rag-net',
    ...extra,
  };
}

test('default bind address is loopback', () => {
  assert.equal(DEFAULT_BIND_ADDRESS, '127.0.0.1');
});

test('publishSpec binds to loopback by default', () => {
  assert.equal(publishSpec(9119), '127.0.0.1:9119:8119');
});

test('publishSpec honours an explicit bind address', () => {
  assert.equal(publishSpec(9119, '0.0.0.0'), '0.0.0.0:9119:8119');
  assert.equal(publishSpec(9119, '10.0.0.5'), '10.0.0.5:9119:8119');
});

test('publishSpec brackets IPv6 addresses', () => {
  assert.equal(publishSpec(9119, '::1'), '[::1]:9119:8119');
});

test('healthCheckHost probes the bound address, or loopback for wildcards', () => {
  assert.equal(healthCheckHost('127.0.0.1'), '127.0.0.1');
  assert.equal(healthCheckHost('0.0.0.0'), '127.0.0.1');
  assert.equal(healthCheckHost('::'), '127.0.0.1');
  assert.equal(healthCheckHost('::1'), '[::1]');
  assert.equal(healthCheckHost('10.0.0.5'), '10.0.0.5');
});

test('legacy unit publishes the app port on loopback only', () => {
  const unit = buildLegacyUnitContent(appCfg(), null, null, null, null, null);
  const execStart = unit.split('\n').find(l => l.startsWith('ExecStart='));
  assert.ok(execStart.includes(' -p 127.0.0.1:9119:8119 '), execStart);
  assert.ok(!/ -p 9119:8119 /.test(execStart), 'must not publish on all interfaces');
});

test('quadlet unit publishes the app port on loopback only', () => {
  const unit = buildQuadletContent(appCfg(), null, null, null, null, null);
  assert.ok(unit.includes('PublishPort=127.0.0.1:9119:8119\n'), unit);
});

test('units honour an explicit bind address', () => {
  const cfg = appCfg({ bindAddress: '0.0.0.0' });
  assert.ok(buildLegacyUnitContent(cfg, null, null, null, null, null).includes(' -p 0.0.0.0:9119:8119 '));
  assert.ok(buildQuadletContent(cfg, null, null, null, null, null).includes('PublishPort=0.0.0.0:9119:8119\n'));
});
