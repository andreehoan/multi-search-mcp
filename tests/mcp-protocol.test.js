#!/usr/bin/env node
'use strict';
/**
 * MCP protocol smoke test — spawns the MCP server as a subprocess, speaks
 * stdio JSONRPC, asserts:
 *   - initialize handshake succeeds
 *   - tools/list returns expected tools (search, search_tech, search_and_extract, get_content, get_extracted, download_image, list_engines)
 *   - tools/call against `list_engines` returns valid response
 *
 * Doesn't hit the network — `list_engines` is a pure metadata call.
 *
 * Run: node tests/mcp-protocol.test.js
 */

const { spawn } = require('child_process');
const path = require('path');
const assert = require('assert');

const SERVER = path.join(__dirname, '..', 'src', 'mcp', 'server.js');

function jrpc(id, method, params) {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }) + '\n';
}

function jrpcNotify(method, params) {
  return JSON.stringify({ jsonrpc: '2.0', method, params: params || {} }) + '\n';
}

class MCPClient {
  constructor() {
    this.proc = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.buffer = '';
    this.pending = new Map();
    this.proc.stdout.on('data', d => this._onData(d));
    this.proc.stderr.on('data', d => process.stderr.write(d));
    this.proc.on('exit', (code) => {
      if (this.exited) return;
      console.error(`[mcp-proto-test] server exited unexpectedly: ${code}`);
    });
  }

  _onData(d) {
    this.buffer += d.toString('utf8');
    let nl;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id != null && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(`JSONRPC error ${msg.error.code}: ${msg.error.message}`));
          else resolve(msg.result);
        }
      } catch (e) {
        console.error(`[mcp-proto-test] parse fail: ${e.message} on line: ${line.slice(0, 80)}`);
      }
    }
  }

  call(method, params) {
    const id = Math.floor(Math.random() * 1e9);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(jrpc(id, method, params));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`Timeout waiting for ${method}`));
        }
      }, 10000);
    });
  }

  notify(method, params) {
    this.proc.stdin.write(jrpcNotify(method, params));
  }

  close() {
    this.exited = true;
    try { this.proc.kill('SIGTERM'); } catch { /* */ }
  }
}

async function main() {
  console.log('mcp protocol test');
  console.log('─'.repeat(60));

  const client = new MCPClient();

  try {
    // Initialize
    const init = await client.call('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'multi-search-mcp-test', version: '0.1.0' },
    });
    console.log('initialize OK:', JSON.stringify({
      serverInfo: init.serverInfo,
      protocolVersion: init.protocolVersion,
      hasTools: !!init.capabilities?.tools,
    }));
    assert.equal(init.serverInfo.name, 'multi-search-mcp', 'server name');

    client.notify('notifications/initialized');

    // tools/list — v0.3.7 surface: 8 tools (added download_image)
    const tools = await client.call('tools/list');
    const names = tools.tools.map(t => t.name).sort();
    console.log('tools:', names.join(', '));
    const expected = ['download_image', 'get_content', 'get_extracted', 'list_engines', 'search', 'search_and_extract', 'search_tech'];
    assert.deepEqual(names, expected, `tool list matches: ${names} vs ${expected}`);

    // tools/call list_engines (no network)
    const callRes = await client.call('tools/call', {
      name: 'list_engines',
      arguments: {},
    });
    assert.ok(Array.isArray(callRes.content), 'response.content is array');
    assert.equal(callRes.content[0].type, 'text', 'response.content[0].type is text');
    const data = JSON.parse(callRes.content[0].text);
    assert.ok(Array.isArray(data.engines), 'engines array present');
    // 9 engines registered.
    assert.ok(data.engines.length === 9, `expected 9 engines, got ${data.engines.length}`);
    const engineNames = data.engines.map(e => e.name).sort();
    console.log('engines via list_engines tool:', engineNames.join(', '));
    for (const must of ['google', 'ddg', 'brave', 'bing', 'wikipedia', 'stackoverflow', 'github', 'startpage']) {
      assert.ok(engineNames.includes(must), `engine ${must} present`);
    }
    assert.ok(data.presets.general, 'preset general present');
    assert.ok(['stls', 'undici'].includes(data.httpBackend.backend), 'backend is stls, or undici when stls is unavailable');
    assert.ok(data.persistentCache && data.persistentCache.dbPath, 'persistent cache reported');
    assert.ok(data.serverVersion, 'server version reported');

    console.log('─'.repeat(60));
    console.log('PASS — initialize + tools/list + tools/call all succeeded');
  } finally {
    client.close();
  }
}

main().then(() => process.exit(0)).catch(err => {
  console.error('FAIL:', err.message);
  if (err.stack) console.error(err.stack);
  process.exit(1);
});
