// Isolated Chromium renderer for provider DOM regression tests.
const { app, BrowserWindow, session } = require("electron");
const { createInterface } = require("node:readline");
const { Socket } = require("node:net");

app.setPath("userData", process.argv[2]);
app.commandLine.appendSwitch("disable-gpu");

let html = "";
let window;
let exiting = false;
const queuedLines = [];
let lineWaiter = null;

function isPipeClosedError(error) {
  return Boolean(
    error &&
      typeof error === "object" &&
      (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED"),
  );
}

const lines = createInterface({ input: process.stdin });
// child_process.spawn uses a duplex pipe for fixture stdout. The default
// process.stdout is write-only: when idle it never sees the reader disappear.
// Own fd 1 as a readable/writable socket so EOF also ends an idle fixture.
const output = new Socket({ fd: 1, readable: true, writable: true });

function shutdown(code = 0) {
  if (exiting) return;
  exiting = true;
  if (lineWaiter) {
    const resolve = lineWaiter;
    lineWaiter = null;
    resolve(null);
  }
  try { lines.close(); } catch {}
  if (window && !window.isDestroyed()) {
    try { window.destroy(); } catch {}
  }
  app.exit(code);
}

lines.on("line", line => {
  if (exiting) return;
  if (lineWaiter) {
    const resolve = lineWaiter;
    lineWaiter = null;
    resolve(line);
  } else {
    queuedLines.push(line);
  }
});
lines.once("close", () => shutdown(0));

process.stdin.on("error", error => shutdown(isPipeClosedError(error) ? 0 : 1));
process.stdin.once("end", () => shutdown(0));
process.stdin.once("close", () => shutdown(0));
output.on("error", error => shutdown(isPipeClosedError(error) ? 0 : 1));
output.once("end", () => shutdown(0));
output.once("close", () => shutdown(0));
output.resume();
process.stderr.on("error", error => {
  if (isPipeClosedError(error)) shutdown(0);
});
process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));
process.on("uncaughtException", error => {
  if (isPipeClosedError(error)) {
    shutdown(0);
    return;
  }
  try { process.stderr.write(String(error && error.stack ? error.stack : error) + "\n"); } catch {}
  shutdown(1);
});
process.on("unhandledRejection", error => {
  if (isPipeClosedError(error)) {
    shutdown(0);
    return;
  }
  try { process.stderr.write(String(error && error.stack ? error.stack : error) + "\n"); } catch {}
  shutdown(1);
});

function nextLine() {
  if (queuedLines.length > 0) return Promise.resolve(queuedLines.shift());
  if (exiting) return Promise.resolve(null);
  return new Promise(resolve => { lineWaiter = resolve; });
}

function reply(id, value, error) {
  if (exiting || output.destroyed || !output.writable) {
    shutdown(0);
    return;
  }
  try {
    output.write("DOM_FIXTURE " + JSON.stringify({ id, value, error }) + "\n", writeError => {
      if (writeError) shutdown(isPipeClosedError(writeError) ? 0 : 1);
    });
  } catch (writeError) {
    shutdown(isPipeClosedError(writeError) ? 0 : 1);
  }
}

async function start() {
  await app.whenReady();
  if (exiting) return;
  session.defaultSession.protocol.handle("https", () => new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8" },
  }));
  window = new BrowserWindow({
    show: false,
    width: 900,
    height: 700,
    webPreferences: { backgroundThrottling: false, sandbox: true, contextIsolation: true },
  });
  while (!exiting) {
    const line = await nextLine();
    if (line === null || exiting) break;
    const request = JSON.parse(line);
    try {
      if (request.url) {
        html = request.html;
        await window.loadURL(request.url);
        if (exiting) break;
        reply(request.id, null);
      } else {
        const argument = JSON.stringify(request.argument) ?? "undefined";
        const result = await window.webContents.executeJavaScript("(" + request.source + ")(" + argument + ")");
        if (exiting) break;
        reply(request.id, result);
      }
    } catch (error) {
      if (exiting) break;
      reply(request.id, undefined, String(error));
    }
  }
  shutdown(0);
}

start().catch(error => {
  if (isPipeClosedError(error)) {
    shutdown(0);
    return;
  }
  try { process.stderr.write(String(error && error.stack ? error.stack : error) + "\n"); } catch {}
  shutdown(1);
});
