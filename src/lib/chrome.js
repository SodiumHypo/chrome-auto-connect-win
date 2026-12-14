'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { execFile: nodeExecFile } = require('child_process');
const { promisify } = require('util');
const { CacError } = require('./errors');
const { getDefaultPortFile, getPortFileCandidates } = require('./defaults');

const execFileAsync = promisify(nodeExecFile);

function parseTasklistCsv(text) {
  const processes = [];
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^"([^"]+)","(\d+)"/);
    if (!match) continue;
    processes.push({ name: match[1], pid: Number(match[2]) });
  }
  return processes;
}

function imageNameForProcessName(name) {
  const base = path.basename(String(name).trim());
  return /\.exe$/i.test(base) ? base : `${base}.exe`;
}

async function listProcesses(processNames, options = {}) {
  const run = options.execFile || execFileAsync;
  const processes = [];
  const seen = new Set();

  for (const processName of processNames) {
    const imageName = imageNameForProcessName(processName);
    let stdout;
    try {
      const result = await run('tasklist.exe', ['/FI', `IMAGENAME eq ${imageName}`, '/FO', 'CSV', '/NH'], {
        windowsHide: true,
        maxBuffer: 1024 * 1024
      });
      stdout = typeof result === 'string' ? result : result.stdout;
    } catch (error) {
      throw new CacError(`Unable to query running processes with tasklist: ${error.message}`, {
        code: 'tasklist_failed',
        hint: 'Run this command on Windows 10/11 where tasklist.exe is available.',
        details: { imageName }
      });
    }

    for (const item of parseTasklistCsv(stdout)) {
      if (seen.has(item.pid)) continue;
      seen.add(item.pid);
      processes.push({ ...item, imageName });
    }
  }

  return processes;
}

function parseDevToolsActivePort(content, portFile = 'DevToolsActivePort') {
  const lines = String(content || '')
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length < 2) {
    throw new CacError(`Invalid DevToolsActivePort file: ${portFile}`, {
      code: 'invalid_port_file',
      hint: 'Open chrome://inspect/#remote-debugging and enable "Allow remote debugging for this browser instance".'
    });
  }

  const port = Number(lines[0]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new CacError(`Invalid port in DevToolsActivePort: ${lines[0]}`, {
      code: 'invalid_port_file'
    });
  }

  const wsPath = lines[1];
  if (!wsPath.startsWith('/')) {
    throw new CacError(`Invalid WebSocket path in DevToolsActivePort: ${wsPath}`, {
      code: 'invalid_port_file'
    });
  }

  return {
    port,
    wsPath,
    wsEndpoint: `ws://127.0.0.1:${port}${wsPath}`
  };
}

function readDevToolsActivePort(portFile = getDefaultPortFile()) {
  let content;
  try {
    content = fs.readFileSync(portFile, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { exists: false, path: portFile, available: false, reason: 'missing' };
    }
    throw error;
  }
  const parsed = parseDevToolsActivePort(content, portFile);
  return { exists: true, path: portFile, available: true, ...parsed };
}

function isPortListening(port, options = {}) {
  const timeoutMs = options.timeoutMs === undefined ? 1000 : options.timeoutMs;
  const netImpl = options.net || net;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(value);
    };

    const socket = netImpl.connect({ host: '127.0.0.1', port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function buildEndpointCandidates(options = {}) {
  if (options.portFile) {
    return [{
      channel: 'explicit',
      path: options.portFile
    }];
  }
  if (options.userDataDir) {
    return getPortFileCandidates(options.userDataDir);
  }
  return getPortFileCandidates();
}

function publicCandidates(candidates) {
  return candidates.map((candidate) => ({
    channel: candidate.channel,
    path: candidate.path
  }));
}

async function inspectEndpoint(options = {}) {
  const candidates = buildEndpointCandidates(options);
  const candidateSummary = publicCandidates(candidates);
  let firstExisting = null;
  let firstInvalid = null;

  for (const candidate of candidates) {
    let parsed;
    try {
      parsed = readDevToolsActivePort(candidate.path);
    } catch (error) {
      if (!firstInvalid) firstInvalid = { candidate, error };
      continue;
    }

    if (!parsed.exists) continue;

    const base = {
      ...parsed,
      channel: candidate.channel,
      userDataDir: candidate.userDataDir,
      candidates: candidateSummary
    };
    if (!firstExisting) firstExisting = base;

    const listening = await isPortListening(parsed.port, { timeoutMs: options.timeoutMs });
    if (listening) {
      return {
        ...base,
        listening: true,
        available: true,
        reason: 'ok'
      };
    }
  }

  if (firstExisting) {
    return {
      ...firstExisting,
      listening: false,
      available: false,
      reason: 'stale',
      stale: true
    };
  }

  if (firstInvalid) {
    return {
      exists: true,
      available: false,
      path: firstInvalid.candidate.path,
      channel: firstInvalid.candidate.channel,
      candidates: candidateSummary,
      reason: 'invalid',
      error: firstInvalid.error.message
    };
  }

  return {
    exists: false,
    available: false,
    path: candidates[0].path,
    channel: candidates[0].channel,
    candidates: candidateSummary,
    reason: 'missing'
  };
}

async function findExecutable(command, options = {}) {
  const run = options.execFile || execFileAsync;
  if (path.isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    return fs.existsSync(command) ? command : null;
  }
  try {
    const result = await run('where.exe', [command], { windowsHide: true, maxBuffer: 1024 * 1024 });
    const stdout = typeof result === 'string' ? result : result.stdout;
    const first = String(stdout || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    return first || null;
  } catch {
    return null;
  }
}

async function checkDevtoolsCli(command = 'chrome-devtools', options = {}) {
  const resolved = await findExecutable(command, options);
  if (resolved) {
    return { available: true, command, path: resolved };
  }

  const local = path.join(
    __dirname,
    '..',
    '..',
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'chrome-devtools.cmd' : 'chrome-devtools'
  );
  if (fs.existsSync(local)) {
    return { available: true, command, path: local, local: true };
  }

  return {
    available: false,
    command,
    path: null,
    install: 'npm install -g chrome-devtools-mcp@latest',
    github: 'https://github.com/ChromeDevTools/chrome-devtools-mcp'
  };
}

async function resolvePowerShell(explicitPath, options = {}) {
  const requested = explicitPath || process.env.CAC_WIN_PS_PATH || null;
  if (requested) {
    const resolved = await findExecutable(requested, options);
    return resolved
      ? { path: resolved, flavor: 'explicit', explicit: true }
      : null;
  }

  const windowsPowerShell = await findExecutable('powershell.exe', options);
  if (windowsPowerShell) {
    return { path: windowsPowerShell, flavor: 'windows-powershell' };
  }

  // Windows PowerShell 5.1 may be absent from trimmed Windows images. Only
  // fall back when the user did not pin --ps-path. PowerShell 7 can load the
  // .NET Framework UIAutomationClient when .NET Framework 4.x is installed.
  const pwsh = await findExecutable('pwsh.exe', options);
  if (pwsh) {
    return {
      path: pwsh,
      flavor: 'pwsh',
      fallback: true,
      warning: '未找到 Windows PowerShell 5.1，已回退到 PowerShell 7；UI Automation 需要 .NET Framework 4.x 的 UIAutomationClient。'
    };
  }

  return null;
}

async function checkPowerShell(explicitPath, options = {}) {
  const requested = explicitPath || process.env.CAC_WIN_PS_PATH || null;
  const resolved = await resolvePowerShell(explicitPath, options);
  if (resolved) {
    return { available: true, ...resolved };
  }

  return {
    available: false,
    path: requested,
    explicit: Boolean(requested)
  };
}

module.exports = {
  parseTasklistCsv,
  imageNameForProcessName,
  listProcesses,
  parseDevToolsActivePort,
  readDevToolsActivePort,
  isPortListening,
  buildEndpointCandidates,
  inspectEndpoint,
  findExecutable,
  checkDevtoolsCli,
  resolvePowerShell,
  checkPowerShell
};