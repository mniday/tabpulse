#!/usr/bin/env node
/**
 * TabPulse - 零第三方依赖标准本地 MCP Server (v2.0 · Chrome & Edge 通用)
 * 协议：MCP JSON-RPC 2.0 over stdio (自动兼容换行 JSON 与 Content-Length 帧格式)
 * 桥接：本地回环 WebSocket (ws://127.0.0.1:17321) 连接 Chrome / Edge 扩展后台 Service Worker
 * 多实例容错：若多个外部 AI 客户端同时启动本脚本，后续实例自动通过本地 HTTP 回环代理复用主实例连接，零端口冲突！
 * 安全保证：严格仅绑定 127.0.0.1；所有写操作均在浏览器侧边栏强制经过用户人工审批后才执行。
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { MCP_TOOL_DEFINITIONS, isReadOnlyTool } from '../src/shared/mcp-tools.js';

const PORT = Number(process.env.TABPULSE_WS_PORT) || 17321;
const HOST = '127.0.0.1';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

let isPrimaryHub = false;
const activeExtensionSockets = new Set();
const pendingWsRequests = new Map(); // requestId -> { resolve, reject, timer }

/* ==================== RFC 6455 极简安全 WebSocket 帧编解码 ==================== */

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81; // FIN + Text
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function attachWsConnection(socket) {
  activeExtensionSockets.add(socket);
  let recvBuf = Buffer.alloc(0);

  socket.on('data', (chunk) => {
    recvBuf = Buffer.concat([recvBuf, chunk]);

    while (recvBuf.length >= 2) {
      const firstByte = recvBuf[0];
      const secondByte = recvBuf[1];
      const opcode = firstByte & 0x0f;
      const isMasked = (secondByte & 0x80) !== 0;
      let payloadLen = secondByte & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (recvBuf.length < 4) return;
        payloadLen = recvBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (recvBuf.length < 10) return;
        payloadLen = Number(recvBuf.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = isMasked ? 4 : 0;
      if (recvBuf.length < offset + maskLen + payloadLen) return;

      const payload = Buffer.alloc(payloadLen);
      if (isMasked) {
        const mask = recvBuf.subarray(offset, offset + 4);
        const dataStart = offset + 4;
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = recvBuf[dataStart + i] ^ mask[i & 3];
        }
      } else {
        recvBuf.copy(payload, 0, offset, offset + payloadLen);
      }

      recvBuf = recvBuf.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x8) {
        // Close
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        const pong = Buffer.from([0x8a, 0x00]);
        socket.write(pong);
        continue;
      }
      if (opcode === 0x1) {
        // Text JSON message from Edge Extension
        try {
          const msg = JSON.parse(payload.toString('utf8'));
          if (msg?.type === 'PING') {
            socket.write(encodeWsTextFrame(JSON.stringify({ type: 'PONG' })));
            continue;
          }
          if (msg?.requestId && pendingWsRequests.has(msg.requestId)) {
            const entry = pendingWsRequests.get(msg.requestId);
            clearTimeout(entry.timer);
            pendingWsRequests.delete(msg.requestId);
            if (msg.ok) entry.resolve(msg.result);
            else entry.reject(new Error(msg.error || '浏览器扩展执行失败'));
          }
        } catch {
          // ignore malformed json
        }
      }
    }
  });

  const cleanup = () => {
    activeExtensionSockets.delete(socket);
  };
  socket.on('close', cleanup);
  socket.on('error', cleanup);
}

function dispatchToExtensionDirect(toolName, args) {
  const wsSocket = [...activeExtensionSockets][0];
  if (!wsSocket || wsSocket.destroyed) {
    return Promise.reject(
      new Error(
        `尚未检测到 Chrome / Edge 浏览器中的 TabPulse 扩展连接 (ws://${HOST}:${PORT})。请确认浏览器已打开且在 TabPulse 侧边栏或设置中开启了“本地 MCP 桥接”。`
      )
    );
  }

  const requestId = `mcp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  // 只读工具 25 秒超时；写工具因需用户在侧边栏人工审批，给足 5 分钟等待时间
  const timeoutMs = isReadOnlyTool(toolName) ? 25_000 : 300_000;

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingWsRequests.delete(requestId);
      reject(
        new Error(
          isReadOnlyTool(toolName)
            ? '读取浏览器标签超时，请确认 Chrome / Edge 处于运行状态'
            : '等待人工审批超时（5分钟未在浏览器侧边栏点击批准或拒绝）'
        )
      );
    }, timeoutMs);

    pendingWsRequests.set(requestId, { resolve, reject, timer });
    wsSocket.write(
      encodeWsTextFrame(
        JSON.stringify({
          type: 'MCP_TOOL_CALL',
          requestId,
          toolName,
          args: args || {}
        })
      )
    );
  });
}

function forwardViaPrimaryHttp(toolName, args) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ toolName, args: args || {} });
    const req = http.request(
      {
        hostname: HOST,
        port: PORT,
        path: '/mcp-proxy',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        },
        timeout: isReadOnlyTool(toolName) ? 28_000 : 310_000
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (d) => { raw += d; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(raw);
            if (parsed.ok) resolve(parsed.result);
            else reject(new Error(parsed.error || 'MCP 代理转发调用失败'));
          } catch {
            reject(new Error(`MCP 代理返回异常: ${raw.slice(0, 120)}`));
          }
        });
      }
    );
    req.on('error', (err) => reject(err));
    req.write(body);
    req.end();
  });
}

async function callExtensionTool(toolName, args) {
  if (isPrimaryHub) {
    return dispatchToExtensionDirect(toolName, args);
  }
  return forwardViaPrimaryHttp(toolName, args);
}

function startLocalBridgeHub() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(
          JSON.stringify({
            ok: true,
            connectedClients: activeExtensionSockets.size
          })
        );
        return;
      }

      if (req.method === 'POST' && req.url === '/mcp-proxy') {
        let raw = '';
        req.setEncoding('utf8');
        req.on('data', (d) => { raw += d; });
        req.on('end', async () => {
          try {
            const { toolName, args } = JSON.parse(raw);
            const result = await dispatchToExtensionDirect(toolName, args);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, result }));
          } catch (err) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err.message || String(err) }));
          }
        });
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
    });

    server.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key'];
      if (!key) {
        socket.destroy();
        return;
      }
      const accept = crypto
        .createHash('sha1')
        .update(key + WS_GUID)
        .digest('base64');

      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-Websocket-Accept: ${accept}`,
          '\r\n'
        ].join('\r\n')
      );
      attachWsConnection(socket);
    });

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        // 已有另一个 MCP Server 实例占用了 17321 端口并连接着浏览器，自动切换为从属代理模式
        isPrimaryHub = false;
        resolve();
      } else {
        isPrimaryHub = false;
        resolve();
      }
    });

    server.listen(PORT, HOST, () => {
      isPrimaryHub = true;
      resolve();
    });

    // 非 --hub / --daemon 常驻模式时，不阻止 stdio 关闭后进程自然退出
    if (!process.argv.includes('--hub') && !process.argv.includes('--daemon')) {
      server.unref();
    }
  });
}

/* ==================== MCP JSON-RPC 2.0 over Stdio ==================== */

let useContentLengthFraming = null; // 自动根据首包帧格式自适应回复格式

function sendRpcMessage(obj) {
  const json = JSON.stringify(obj);
  if (useContentLengthFraming) {
    const byteLen = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

async function handleJsonRpcRequest(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // Notifications (no id)
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      sendRpcMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: {
            tools: {}
          },
          serverInfo: {
            name: 'tabpulse-mcp',
            version: '2.0.0'
          }
        }
      });
      return;
    }

    if (method === 'ping') {
      sendRpcMessage({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      sendRpcMessage({
        jsonrpc: '2.0',
        id,
        result: {
          tools: MCP_TOOL_DEFINITIONS
        }
      });
      return;
    }

    if (method === 'resources/list') {
      sendRpcMessage({ jsonrpc: '2.0', id, result: { resources: [] } });
      return;
    }

    if (method === 'prompts/list') {
      sendRpcMessage({ jsonrpc: '2.0', id, result: { prompts: [] } });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const validTool = MCP_TOOL_DEFINITIONS.some((t) => t.name === toolName);
      if (!validTool) {
        sendRpcMessage({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `未知的标签管理工具: ${toolName}` }
        });
        return;
      }

      try {
        const execResult = await callExtensionTool(toolName, toolArgs);
        sendRpcMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(execResult, null, 2)
              }
            ],
            isError: execResult?.rejectedByUser === true
          }
        });
      } catch (toolErr) {
        sendRpcMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: `执行失败: ${toolErr.message || String(toolErr)}`
              }
            ],
            isError: true
          }
        });
      }
      return;
    }

    sendRpcMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    });
  } catch (err) {
    sendRpcMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err.message || String(err) }
    });
  }
}

async function main() {
  await startLocalBridgeHub();

  let stdioBuf = Buffer.alloc(0);
  process.stdin.on('data', (chunk) => {
    stdioBuf = Buffer.concat([stdioBuf, chunk]);

    while (stdioBuf.length > 0) {
      // 自动嗅探首帧是 Content-Length 头还是换行分隔 JSON
      if (useContentLengthFraming === null) {
        const preview = stdioBuf.subarray(0, Math.min(32, stdioBuf.length)).toString('utf8').trimStart();
        if (!preview) return;
        useContentLengthFraming = /^content-length:/i.test(preview);
      }

      if (useContentLengthFraming) {
        const headerEnd = stdioBuf.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const headerStr = stdioBuf.subarray(0, headerEnd).toString('utf8');
        const m = headerStr.match(/content-length:\s*(\d+)/i);
        if (!m) {
          stdioBuf = stdioBuf.subarray(headerEnd + 4);
          continue;
        }
        const bodyLen = Number(m[1]);
        const totalNeeded = headerEnd + 4 + bodyLen;
        if (stdioBuf.length < totalNeeded) return;
        const jsonStr = stdioBuf.subarray(headerEnd + 4, totalNeeded).toString('utf8');
        stdioBuf = stdioBuf.subarray(totalNeeded);
        try {
          handleJsonRpcRequest(JSON.parse(jsonStr));
        } catch {
          // ignore invalid frame
        }
      } else {
        const nlIdx = stdioBuf.indexOf(0x0a); // '\n'
        if (nlIdx === -1) return;
        const line = stdioBuf.subarray(0, nlIdx).toString('utf8').trim();
        stdioBuf = stdioBuf.subarray(nlIdx + 1);
        if (!line) continue;
        try {
          handleJsonRpcRequest(JSON.parse(line));
        } catch {
          // ignore invalid line
        }
      }
    }
  });

  process.stdin.on('end', () => {
    process.exit(0);
  });
}

main();
