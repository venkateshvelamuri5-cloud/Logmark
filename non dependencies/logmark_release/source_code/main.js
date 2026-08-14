const { app, BrowserWindow, Menu, session } = require('electron');
const path = require('path');
const http = require('http');
const fs = require('fs');

const { spawn, exec } = require('child_process');
const https = require('https');

let mainWindow;
let server;
const PORT = 49152; // Stable port to persist browser cache and IndexedDB origin across launches

let mcpProcesses = {}; // { serverName: { process, buffer, pendingCallbacks, nextId } }

// Helper to sanitize and spawn stdio processes
function spawnMcpServer(name, command, argsString) {
  if (mcpProcesses[name]) {
    // Already running, kill it first to restart clean
    try { mcpProcesses[name].process.kill(); } catch(e) {}
    delete mcpProcesses[name];
  }
  
  try {
    const args = argsString ? argsString.split(' ').filter(Boolean) : [];
    console.log(`[MCP Server Stdio] Spawning: ${command} ${args.join(' ')}`);
    const proc = spawn(command, args, { shell: true });
    
    const serverEntry = {
      process: proc,
      buffer: '',
      pendingCallbacks: {},
      nextId: 1
    };
    
    proc.stdout.on('data', (data) => {
      serverEntry.buffer += data.toString();
      let newlineIdx;
      while ((newlineIdx = serverEntry.buffer.indexOf('\n')) !== -1) {
        const line = serverEntry.buffer.slice(0, newlineIdx).trim();
        serverEntry.buffer = serverEntry.buffer.slice(newlineIdx + 1);
        if (line) {
          try {
            const msg = JSON.parse(line);
            if (msg.id && serverEntry.pendingCallbacks[msg.id]) {
              serverEntry.pendingCallbacks[msg.id](null, msg);
              delete serverEntry.pendingCallbacks[msg.id];
            }
          } catch(e) {
            console.warn('[MCP Server Stdio] Error parsing stdout line:', e.message, line);
          }
        }
      }
    });
    
    proc.stderr.on('data', (data) => {
      console.warn(`[MCP Server Stdio: ${name} STDERR]`, data.toString().trim());
    });
    
    proc.on('close', (code) => {
      console.log(`[MCP Server Stdio: ${name}] Process exited with code ${code}`);
      delete mcpProcesses[name];
    });
    
    mcpProcesses[name] = serverEntry;
    return true;
  } catch(e) {
    console.error(`[MCP Server Stdio] Failed to spawn ${name}:`, e.message);
    return false;
  }
}

// Helper to make JSON-RPC call over stdio
function callMcpStdio(name, method, params, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const srv = mcpProcesses[name];
    if (!srv) {
      return reject(new Error(`MCP server "${name}" is not running.`));
    }
    
    const id = srv.nextId++;
    const req = { jsonrpc: '2.0', method, params, id };
    
    const timeout = setTimeout(() => {
      if (srv.pendingCallbacks[id]) {
        delete srv.pendingCallbacks[id];
        reject(new Error(`MCP request timeout after ${timeoutMs}ms`));
      }
    }, timeoutMs);
    
    srv.pendingCallbacks[id] = (err, res) => {
      clearTimeout(timeout);
      if (err) reject(err);
      else resolve(res);
    };
    
    srv.process.stdin.write(JSON.stringify(req) + '\n');
  });
}

// ═══════════════════════════════════════════════════════════════
//  AUTOMATED NATIVE llama.cpp DOWNLOADER & LIFECYCLE MANAGER
// ═══════════════════════════════════════════════════════════════
const userDataDir = app.getPath('userData');
const binDir = path.join(userDataDir, 'bin');
const modelsDir = path.join(userDataDir, 'models');

if (!fs.existsSync(binDir)) fs.mkdirSync(binDir, { recursive: true });
if (!fs.existsSync(modelsDir)) fs.mkdirSync(modelsDir, { recursive: true });

const GGUF_URLS = {
  llama1b: 'https://huggingface.co/HuggingFaceTB/SmolLM2-360M-Instruct-GGUF/resolve/main/smollm2-360m-instruct-q4_k_m.gguf',
  smollm360: 'https://huggingface.co/HuggingFaceTB/SmolLM2-360M-Instruct-GGUF/resolve/main/smollm2-360m-instruct-q4_k_m.gguf',
  llama3b: 'https://huggingface.co/bartowski/Llama-3.2-3B-Instruct-GGUF/resolve/main/Llama-3.2-3B-Instruct-Q4_K_M.gguf',
  llama8b: 'https://huggingface.co/bartowski/Llama-3.1-8B-Instruct-GGUF/resolve/main/Llama-3.1-8B-Instruct-Q4_K_M.gguf',
  deepseekr1_7b: 'https://huggingface.co/bartowski/DeepSeek-R1-Distill-Qwen-7B-GGUF/resolve/main/DeepSeek-R1-Distill-Qwen-7B-Q4_K_M.gguf',
  deepseekr1_8b: 'https://huggingface.co/bartowski/DeepSeek-R1-Distill-Llama-8B-GGUF/resolve/main/DeepSeek-R1-Distill-Llama-8B-Q4_K_M.gguf'
};

let latestTag = 'b9521'; // stable fallback
let binaryState = { downloading: false, progress: 0, ready: false, error: null };
let modelStates = {}; // { llama1b: { downloading: false, progress: 0, error: null } }
let llamaProcess = null;

function downloadFile(url, dest, progressCb) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    function getUrl(targetUrl) {
      https.get(targetUrl, (res) => {
        if (res.statusCode === 302 || res.statusCode === 301) {
          getUrl(res.headers.location);
          return;
        }
        if (res.statusCode !== 200) {
          reject(new Error(`Failed to download file, status: ${res.statusCode}`));
          return;
        }
        const totalSize = parseInt(res.headers['content-length'] || '0', 10);
        let downloaded = 0;
        res.on('data', (chunk) => {
          downloaded += chunk.length;
          file.write(chunk);
          if (totalSize > 0 && progressCb) {
            progressCb(downloaded / totalSize);
          }
        });
        res.on('end', () => {
          file.end();
          resolve();
        });
      }).on('error', (err) => {
        fs.unlink(dest, () => {});
        reject(err);
      });
    }
    getUrl(url);
  });
}

function extractArchive(src, dest) {
  return new Promise((resolve, reject) => {
    let cmd = '';
    if (process.platform === 'win32') {
      cmd = `powershell -Command "Expand-Archive -Path '${src}' -DestinationPath '${dest}' -Force"`;
    } else {
      if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });
      cmd = `tar -xzf "${src}" -C "${dest}"`;
    }
    exec(cmd, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

// Helper to locate llama-server inside the extracted folders recursively
function findExecutable(dir, filename) {
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir);
  for (const file of files) {
    const p = path.join(dir, file);
    if (fs.statSync(p).isDirectory()) {
      const res = findExecutable(p, filename);
      if (res) return res;
    } else if (file === filename || file === filename + '.exe') {
      return p;
    }
  }
  return null;
}

async function resolveLatestTag() {
  try {
    const res = await fetch('https://api.github.com/repos/ggml-org/llama.cpp/releases/latest', {
      headers: { 'User-Agent': 'SLM-Forge' }
    });
    if (res.ok) {
      const data = await res.json();
      if (data.tag_name) {
        latestTag = data.tag_name;
        console.log('[Llama Server] Dynamically resolved latest tag:', latestTag);
      }
    }
  } catch(e) {
    console.warn('[Llama Server] Dynamic tag resolution failed, using fallback:', latestTag);
  }
}

function getBinaryUrl(tag) {
  let assetName = '';
  if (process.platform === 'win32') {
    assetName = `llama-${tag}-bin-win-vulkan-x64.zip`;
  } else if (process.platform === 'darwin') {
    assetName = process.arch === 'arm64'
      ? `llama-${tag}-bin-macos-arm64.tar.gz`
      : `llama-${tag}-bin-macos-x64.tar.gz`;
  } else {
    assetName = `llama-${tag}-bin-ubuntu-vulkan-x64.tar.gz`;
  }
  return `https://github.com/ggml-org/llama.cpp/releases/download/${tag}/${assetName}`;
}

async function checkAndDownloadBinary() {
  const exeName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const localExe = findExecutable(binDir, exeName);
  if (localExe) {
    binaryState.ready = true;
    console.log('[Llama Server] Binary already exists at:', localExe);
    return;
  }

  if (binaryState.downloading) return;
  binaryState.downloading = true;
  binaryState.progress = 0;
  binaryState.error = null;

  try {
    await resolveLatestTag();
    const url = getBinaryUrl(latestTag);
    const ext = process.platform === 'win32' ? '.zip' : '.tar.gz';
    const tempFile = path.join(userDataDir, `llama-temp${ext}`);
    const extractTempDir = path.join(userDataDir, 'llama-extract-temp');

    console.log('[Llama Server] Downloading binary from:', url);
    await downloadFile(url, tempFile, (p) => {
      binaryState.progress = Math.round(p * 100);
    });

    console.log('[Llama Server] Extracting archive...');
    await extractArchive(tempFile, extractTempDir);

    const extractedExe = findExecutable(extractTempDir, exeName);
    if (!extractedExe) {
      throw new Error('Could not find llama-server in the extracted archive');
    }

    const finalPath = path.join(binDir, exeName);
    fs.copyFileSync(extractedExe, finalPath);
    if (process.platform !== 'win32') {
      fs.chmodSync(finalPath, 0o755);
    }

    fs.unlinkSync(tempFile);
    fs.rmSync(extractTempDir, { recursive: true, force: true });

    binaryState.ready = true;
    binaryState.downloading = false;
    console.log('[Llama Server] Binary successfully installed at:', finalPath);
  } catch(err) {
    binaryState.downloading = false;
    binaryState.error = err.message;
    console.error('[Llama Server] Download/installation failed:', err.message);
  }
}

function getModelPath(modelKey) {
  const url = GGUF_URLS[modelKey];
  if (!url) return null;
  const fileName = url.substring(url.lastIndexOf('/') + 1);
  const p = path.join(modelsDir, fileName);
  if (fs.existsSync(p)) return p;
  return null;
}

async function downloadModel(modelKey) {
  const url = GGUF_URLS[modelKey];
  if (!url) throw new Error(`Model GGUF url not mapped for: ${modelKey}`);
  
  if (!modelStates[modelKey]) {
    modelStates[modelKey] = { downloading: false, progress: 0, error: null };
  }
  if (modelStates[modelKey].downloading) return;
  modelStates[modelKey].downloading = true;
  modelStates[modelKey].progress = 0;
  modelStates[modelKey].error = null;

  const fileName = url.substring(url.lastIndexOf('/') + 1);
  const destPath = path.join(modelsDir, fileName);

  try {
    console.log(`[Llama Server] Downloading GGUF model for ${modelKey} from:`, url);
    await downloadFile(url, destPath, (p) => {
      modelStates[modelKey].progress = Math.round(p * 100);
    });
    modelStates[modelKey].downloading = false;
    console.log(`[Llama Server] GGUF model successfully downloaded:`, destPath);
  } catch(err) {
    modelStates[modelKey].downloading = false;
    modelStates[modelKey].error = err.message;
    console.error(`[Llama Server] GGUF download failed for ${modelKey}:`, err.message);
  }
}

function stopLlamaServer() {
  if (llamaProcess) {
    try { llamaProcess.kill(); } catch(e) {}
    llamaProcess = null;
    console.log('[Llama Server] Subprocess terminated.');
  }
}

function startLlamaServer(modelPath) {
  stopLlamaServer();
  const exeName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const localExe = findExecutable(binDir, exeName);
  if (!localExe) {
    throw new Error('llama-server executable not found');
  }

  const os = require('os');
  const threads = Math.max(1, Math.floor(os.cpus().length / 2));
  const args = [
    '--host', '127.0.0.1',
    '-p', '49160',
    '-m', modelPath,
    '-ngl', '99',
    '-c', '4096',
    '-t', String(threads)
  ];

  console.log(`[Llama Server] Spawning process: ${localExe} ${args.join(' ')}`);
  llamaProcess = spawn(localExe, args, { shell: false });
  llamaProcess.stderr.on('data', (data) => {
    console.warn('[Llama Server STDERR]', data.toString().trim());
  });
  llamaProcess.on('close', (code) => {
    console.log(`[Llama Server] Process exited with code ${code}`);
    llamaProcess = null;
  });
}

async function waitForLlamaServer(timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch('http://127.0.0.1:49160/health');
      if (res.ok) {
        const body = await res.json();
        if (body.status === 'ok' || body.status === 'loading' || res.status === 200) {
          console.log('[Llama Server] Health check passed.');
          return true;
        }
      }
    } catch(e) {}
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('Llama server failed to start or pass health check in time.');
}

// Create a lightweight static server to prevent file:// protocol ESM and Worker restrictions
function startLocalServer() {
  server = http.createServer((req, res) => {
    let rawUrl = req.url.split('?')[0];

    // llama.cpp native status and management endpoints
    if (req.method === 'GET' && rawUrl === '/llama-status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(binaryState));
      return;
    }
    
    if (req.method === 'GET' && rawUrl === '/model-status') {
      const urlParams = new URLSearchParams(req.url.split('?')[1] || '');
      const modelKey = urlParams.get('modelKey');
      if (!modelKey) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing modelKey parameter' }));
        return;
      }
      const modelPath = getModelPath(modelKey);
      const state = modelStates[modelKey] || { downloading: false, progress: 0, error: null };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ready: !!modelPath,
        downloading: state.downloading,
        progress: state.progress,
        error: state.error
      }));
      return;
    }
    
    if (req.method === 'POST' && rawUrl === '/load-model') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', async () => {
        try {
          const { modelKey } = JSON.parse(body);
          if (!modelKey) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Missing modelKey' }));
            return;
          }
          
          if (!GGUF_URLS[modelKey]) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'No GGUF mapping for this model' }));
            return;
          }

          const modelPath = getModelPath(modelKey);
          if (modelPath) {
            startLlamaServer(modelPath);
            await waitForLlamaServer();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
          } else {
            downloadModel(modelKey).catch(() => {});
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, downloading: true }));
          }
        } catch(e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }

    if (req.method === 'POST' && rawUrl === '/stop-llama') {
      stopLlamaServer();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
      return;
    }
    
    // Add custom endpoints for developer MCP connection bridge
    if (req.method === 'POST' && rawUrl === '/mcp-initialize') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', async () => {
        try {
          const { servers } = JSON.parse(body);
          if (!Array.isArray(servers)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Missing servers array' }));
            return;
          }
          
          let initializedList = [];
          for (const srv of servers) {
            if (srv.type === 'stdio') {
              const success = spawnMcpServer(srv.name, srv.cmd, srv.args);
              if (success) {
                try {
                  const toolsRes = await callMcpStdio(srv.name, 'tools/list', {}, 3000);
                  initializedList.push({
                    name: srv.name,
                    type: 'stdio',
                    status: 'connected',
                    tools: toolsRes.result?.tools || []
                  });
                } catch(err) {
                  initializedList.push({
                    name: srv.name,
                    type: 'stdio',
                    status: 'error',
                    error: err.message,
                    tools: []
                  });
                }
              } else {
                initializedList.push({
                  name: srv.name,
                  type: 'stdio',
                  status: 'failed_to_spawn',
                  tools: []
                });
              }
            } else if (srv.type === 'sse') {
              try {
                const sseUrl = srv.cmd || '';
                const toolsUrl = sseUrl.replace(/\/sse\/?$/, '/tools').replace(/\/$/, '') + '/tools';
                const tRes = await fetch(toolsUrl, { method: 'GET' });
                const tJson = await tRes.json();
                initializedList.push({
                  name: srv.name,
                  type: 'sse',
                  status: 'connected',
                  tools: tJson.tools || []
                });
              } catch(err) {
                initializedList.push({
                  name: srv.name,
                  type: 'sse',
                  status: 'error',
                  error: err.message,
                  tools: []
                });
              }
            }
          }
          
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, servers: initializedList }));
        } catch(e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }
    
    if (req.method === 'POST' && rawUrl === '/mcp-call-tool') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', async () => {
        try {
          const { serverName, serverType, toolName, arguments: toolArgs, sseUrl } = JSON.parse(body);
          if (!serverName || !toolName) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Missing parameters' }));
            return;
          }
          
          if (serverType === 'stdio') {
            try {
              const callRes = await callMcpStdio(serverName, 'tools/call', { name: toolName, arguments: toolArgs || {} });
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: true, result: callRes.result }));
            } catch(err) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: err.message }));
            }
          } else if (serverType === 'sse') {
            try {
              const targetUrl = sseUrl || '';
              const callUrl = targetUrl.replace(/\/sse\/?$/, '').replace(/\/$/, '') + `/tools/${toolName}/call`;
              const sseRes = await fetch(callUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ arguments: toolArgs || {} })
              });
              const sseJson = await sseRes.json();
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: true, result: sseJson }));
            } catch(err) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: err.message }));
            }
          } else {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Unknown server type' }));
          }
        } catch(e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }

    // Add custom endpoints for conversation history
    if (req.method === 'POST' && rawUrl === '/save-history') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          const { assistantId, assistantName, history } = JSON.parse(body);
          if (!assistantName || !history) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Missing parameters' }));
            return;
          }
          const conversationsDir = path.join(__dirname, 'conversations');
          if (!fs.existsSync(conversationsDir)) {
            fs.mkdirSync(conversationsDir);
          }
          const safeName = assistantName.replace(/[^a-zA-Z0-9_\-]/g, '_');
          const jsonPath = path.join(conversationsDir, `${safeName}_history.json`);
          const txtPath = path.join(conversationsDir, `${safeName}_history.txt`);
          
          fs.writeFileSync(jsonPath, JSON.stringify(history, null, 2), 'utf8');
          
          let txtContent = `Conversation with Assistant: ${assistantName}\n`;
          txtContent += `Last Updated: ${new Date().toLocaleString()}\n`;
          txtContent += `==================================================\n\n`;
          history.forEach(msg => {
            const roleLabel = msg.role === 'user' ? 'USER' : 'ASSISTANT';
            txtContent += `${roleLabel}:\n${msg.content}\n`;
            txtContent += `--------------------------------------------------\n\n`;
          });
          fs.writeFileSync(txtPath, txtContent, 'utf8');
          
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }
    
    if (req.method === 'POST' && rawUrl === '/delete-history') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          const { assistantName } = JSON.parse(body);
          if (!assistantName) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Missing parameters' }));
            return;
          }
          const conversationsDir = path.join(__dirname, 'conversations');
          const safeName = assistantName.replace(/[^a-zA-Z0-9_\-]/g, '_');
          const jsonPath = path.join(conversationsDir, `${safeName}_history.json`);
          const txtPath = path.join(conversationsDir, `${safeName}_history.txt`);
          
          if (fs.existsSync(jsonPath)) fs.unlinkSync(jsonPath);
          if (fs.existsSync(txtPath)) fs.unlinkSync(txtPath);
          
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }
    
    if (req.method === 'GET' && rawUrl === '/load-history') {
      const urlParams = new URLSearchParams(req.url.split('?')[1] || '');
      const assistantName = urlParams.get('assistantName');
      if (!assistantName) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing parameters' }));
        return;
      }
      const conversationsDir = path.join(__dirname, 'conversations');
      const safeName = assistantName.replace(/[^a-zA-Z0-9_\-]/g, '_');
      const jsonPath = path.join(conversationsDir, `${safeName}_history.json`);
      
      let history = [];
      if (fs.existsSync(jsonPath)) {
        try {
          history = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        } catch(e) {
          console.error('[load-history] error parsing:', e.message);
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, history }));
      return;
    }

    let filePath = path.join(__dirname, decodeURIComponent(rawUrl));
    
    if (filePath === __dirname || filePath.endsWith(path.sep)) {
      filePath = path.join(filePath, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes = {
      '.html': 'text/html',
      '.js': 'text/javascript',
      '.css': 'text/css',
      '.json': 'application/json',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.gif': 'image/gif',
      '.svg': 'image/svg+xml',
    };

    const contentType = mimeTypes[ext] || 'application/octet-stream';

    fs.readFile(filePath, (error, content) => {
      if (error) {
        if (error.code === 'ENOENT') {
          res.writeHead(404, { 'Content-Type': 'text/html' });
          res.end('<h1>404 Not Found</h1>', 'utf-8');
        } else {
          res.writeHead(500);
          res.end(`Server Error: ${error.code}`);
        }
      } else {
        res.writeHead(200, { 'Content-Type': contentType });
        res.end(content, 'utf-8');
      }
    });
  });

  server.listen(PORT, '127.0.0.1');
}

function createWindow() {
  Menu.setApplicationMenu(null);
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    title: "SLM Forge",
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: false,
    },
  });

  // Load the app through the local server
  mainWindow.loadURL(`http://127.0.0.1:${PORT}/app.html`);
  
  // Forward console messages to terminal for debugging
  mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    console.log(`[Browser Console] ${message} (at ${sourceId}:${line})`);
  });

  // Handle new windows (e.g. target="_blank" links)
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // If it is a local page (e.g., hitl.html), open it in a new Electron window
    if (url.startsWith(`http://127.0.0.1:${PORT}/`)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1280,
          height: 800,
          icon: path.join(__dirname, 'icon.png'),
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            webSecurity: false,
          }
        }
      };
    }
    // External links (like online models/docs) open in the system default web browser
    const { shell } = require('electron');
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  startLocalServer();
  // Start silent background downloader for llama.cpp binary
  checkAndDownloadBinary().catch(() => {});

  // Intercept and sanitize external network requests to bypass CORS/automated client blocks
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const url = details.url;
    const headers = { ...details.requestHeaders };
    if (!url.startsWith(`http://127.0.0.1:${PORT}`) && !url.startsWith('chrome-extension://')) {
      delete headers['Origin'];
      delete headers['origin'];
      delete headers['Referer'];
      delete headers['referer'];
      headers['User-Agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
    }
    callback({ cancel: false, requestHeaders: headers });
  });

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('will-quit', () => {
  if (server) server.close();
  stopLlamaServer();
  // Terminate all MCP child processes
  for (const name in mcpProcesses) {
    try { mcpProcesses[name].process.kill(); } catch(e) {}
  }
});
