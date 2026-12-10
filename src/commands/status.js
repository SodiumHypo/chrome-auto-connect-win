'use strict';

const {
  APP_NAME,
  VERSION
} = require('../lib/defaults');
const { inspectPidFile } = require('../lib/pidfile');
const {
  listProcesses,
  inspectEndpoint,
  checkPowerShell,
  checkDevtoolsCli
} = require('../lib/chrome');
const { checkPages } = require('../lib/pages');
const { runProbe } = require('../lib/uia');
const { readLastJsonLine } = require('../lib/logtail');

function safeErrorMessage(error) {
  return error && error.message ? error.message : String(error);
}

async function runStatus(options, deps = {}) {
  const inspectPid = deps.inspectPidFile || inspectPidFile;
  const list = deps.listProcesses || listProcesses;
  const inspectEp = deps.inspectEndpoint || inspectEndpoint;
  const psCheck = deps.checkPowerShell || checkPowerShell;
  const devtoolsCheck = deps.checkDevtoolsCli || checkDevtoolsCli;
  const probe = deps.runProbe || runProbe;
  const pageCheck = deps.checkPages || checkPages;
  const lastLine = deps.readLastJsonLine || readLastJsonLine;

  const daemonInspect = inspectPid(options.pidFile);
  const allowInspect = inspectPid(options.allowPidFile);
  const watcherRunning = Boolean(daemonInspect.alive || allowInspect.alive);

  const report = {
    status: 'ok',
    app: APP_NAME,
    version: VERSION,
    platform: process.platform,
    node: process.version,
    daemon: {
      running: daemonInspect.alive,
      stale: daemonInspect.stale,
      pid: daemonInspect.record ? daemonInspect.record.pid : null,
      record: daemonInspect.record,
      pidFile: options.pidFile,
      logFile: options.logFile,
      lastEvent: lastLine(options.logFile)
    },
    allow: {
      running: allowInspect.alive,
      stale: allowInspect.stale,
      pid: allowInspect.record ? allowInspect.record.pid : null,
      record: allowInspect.record,
      pidFile: options.allowPidFile
    },
    watcher: {
      running: watcherRunning
    }
  };

  const [chromeResult, endpointResult, psResult, devtoolsResult, probeResult] = await Promise.all([
    list(options.processNames).then(
      (processes) => ({ ok: true, processes }),
      (error) => ({ ok: false, error })
    ),
    inspectEp({
      portFile: options.portFile,
      userDataDir: options.userDataDir,
      timeoutMs: 1500
    }).then(
      (endpoint) => ({ ok: true, endpoint }),
      (error) => ({ ok: false, error })
    ),
    psCheck(options.psPath).then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error })
    ),
    devtoolsCheck(options.devtoolsCommand).then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error })
    ),
    probe(options).then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error })
    )
  ]);

  if (chromeResult.ok) {
    const processes = chromeResult.processes;
    report.chrome = {
      running: processes.length > 0,
      count: processes.length,
      processes: processes.map((item) => ({ name: item.name, pid: item.pid }))
    };
  } else {
    report.chrome = {
      running: false,
      count: 0,
      processes: [],
      error: safeErrorMessage(chromeResult.error),
      code: chromeResult.error && chromeResult.error.code
    };
  }

  if (!watcherRunning && report.chrome.running) {
    report.hint = '守护进程未运行：Chrome 的“允许远程调试”弹窗不会被自动点击。'
      + '运行 "chrome-auto-connect-win start --no-connect" 启动自动点击，或使用 "once" 处理一次。';
  }

  if (endpointResult.ok) {
    report.endpoint = endpointResult.endpoint;
  } else {
    report.endpoint = {
      exists: false,
      available: false,
      path: options.portFile,
      reason: 'error',
      error: safeErrorMessage(endpointResult.error)
    };
  }

  if (psResult.ok) {
    report.powershell = psResult.value;
  } else {
    report.powershell = {
      available: false,
      path: options.psPath || null,
      error: safeErrorMessage(psResult.error)
    };
  }

  if (devtoolsResult.ok) {
    report.devtools = devtoolsResult.value;
  } else {
    report.devtools = {
      available: false,
      path: null,
      error: safeErrorMessage(devtoolsResult.error)
    };
  }

  if (probeResult.ok) {
    const value = probeResult.value;
    if (value.ok) {
      report.uia = {
        ...value,
        candidateCount: Array.isArray(value.candidates) ? value.candidates.length : 0
      };
      if (!options.probe && report.uia.candidates) {
        report.uia.candidates = undefined;
      }
    } else {
      report.uia = {
        ok: false,
        error: value.error,
        code: value.code,
        hint: value.hint
      };
    }
  } else {
    report.uia = {
      ok: false,
      error: safeErrorMessage(probeResult.error),
      code: probeResult.error && probeResult.error.code,
      hint: probeResult.error && probeResult.error.hint
    };
  }

  const pageCheckAllowed = !options.noPageCheck
    && report.endpoint.available
    && (watcherRunning || Boolean(options.pageCheck));

  if (pageCheckAllowed) {
    try {
      const pages = await pageCheck(report.endpoint.wsEndpoint, { timeoutMs: 5000 });
      report.pages = {
        checked: true,
        ok: true,
        targetCount: pages.targetCount,
        pageCount: pages.pageCount,
        problemCount: pages.problems.length,
        problems: pages.problems
      };
    } catch (error) {
      const pages = {
        checked: true,
        ok: false,
        error: safeErrorMessage(error),
        code: error && error.code,
        hint: error && error.hint
      };
      // A fresh CDP connection can itself trigger Chrome's "Allow remote
      // debugging?" prompt. Re-probe only after a timeout so a pending
      // permission dialog is reported as such instead of a generic failure.
      if (pages.code === 'ws_timeout') {
        try {
          const pending = await probe(options);
          if (pending && pending.ok && pending.selected) {
            pages.reason = 'allow_dialog_pending';
            pages.hint = '新的 CDP 连接正在等待“允许”弹窗；请运行 "chrome-auto-connect-win once" 或保持守护进程运行。';
          }
        } catch {
          // Classification is best-effort; keep the original timeout error.
        }
      }
      report.pages = pages;
    }
  } else {
    const skipped = { checked: false };
    if (options.noPageCheck) {
      skipped.reason = '--no-page-check';
    } else if (!report.endpoint.available) {
      skipped.reason = 'endpoint_unavailable';
    } else {
      skipped.reason = 'watcher_not_running';
      skipped.hint = '页面检查会新建 CDP 连接并触发新的“允许”弹窗；请先运行 start/allow，或加 --page-check 强制检查。';
    }
    report.pages = skipped;
  }

  return { exitCode: 0, report };
}

module.exports = {
  runStatus
};