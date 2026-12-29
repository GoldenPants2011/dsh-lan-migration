/** Small, bounded Node LAN helpers for the Phase 0 migration discovery channel. */
import dgram from 'node:dgram'
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import { networkInterfaces as osNetworkInterfaces } from 'node:os'
import {
  PROTOCOL_MAGIC,
  PROTOCOL_VERSION,
  broadcastAddress,
  isPrivateIPv4,
  sanitizeDevice,
} from './protocol.js'

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
  }
}

export function writeJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return
  const text = JSON.stringify(payload)
  const bytes = Buffer.byteLength(text)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': bytes,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(text)
}

export function readJsonBody(req, limitBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
    if (!contentType.startsWith('application/json')) {
      reject(new HttpError(415, 'unsupported_media_type', 'Content-Type must be application/json'))
      req.resume()
      return
    }
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > limitBytes) {
      reject(new HttpError(413, 'payload_too_large', 'request body is too large'))
      req.resume()
      return
    }
    const chunks = []
    let size = 0
    let settled = false
    const fail = error => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', chunk => {
      if (settled) return
      size += chunk.length
      if (size > limitBytes) {
        fail(new HttpError(413, 'payload_too_large', 'request body is too large'))
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('error', error => fail(new HttpError(400, 'bad_request', error.message)))
    req.on('aborted', () => fail(new HttpError(400, 'request_aborted', 'request was aborted')))
    req.on('end', () => {
      if (settled) return
      if (chunks.length === 0) {
        fail(new HttpError(400, 'invalid_json', 'request body is empty'))
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
        settled = true
        resolve(parsed)
      } catch {
        fail(new HttpError(400, 'invalid_json', 'request body is not valid JSON'))
      }
    })
  })
}

/** Bounded binary body reader used by the binary chunk endpoint. */
export function readRawBody(req, limitBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > limitBytes) {
      reject(new HttpError(413, 'payload_too_large', 'request body is too large'))
      req.resume()
      return
    }
    const chunks = []
    let size = 0
    let settled = false
    const fail = error => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', chunk => {
      if (settled) return
      size += chunk.length
      if (size > limitBytes) {
        fail(new HttpError(413, 'payload_too_large', 'request body is too large'))
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('error', error => fail(new HttpError(400, 'bad_request', error.message)))
    req.on('aborted', () => fail(new HttpError(400, 'request_aborted', 'request was aborted')))
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks))
    })
  })
}

/**
 * One-shot request to a literal LAN IPv4 address. Redirects are ignored.
 * A plain object body is sent as JSON; a Buffer body is sent as an opaque
 * application/octet-stream (used for binary AES-GCM transfer chunks).
 */
export function postJson({ address, port, path, headers = {}, body, timeoutMs = 8000, maxResponseBytes = 2 * 1024 * 1024, agent = false }) {
  return new Promise((resolve, reject) => {
    if (!isPrivateIPv4(address, { allowLoopback: true })) {
      reject(new Error('target address must be a private or loopback IPv4 literal'))
      return
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      reject(new Error('target port is invalid'))
      return
    }
    const binary = Buffer.isBuffer(body)
    const text = binary ? null : JSON.stringify(body)
    const request = http.request({
      hostname: address,
      port,
      path,
      method: 'POST',
      family: 4,
      agent,
      timeout: timeoutMs,
      headers: {
        accept: 'application/json',
        'content-type': binary ? 'application/octet-stream' : 'application/json',
        'content-length': binary ? body.length : Buffer.byteLength(text),
        ...headers,
      },
    }, response => {
      const chunks = []
      let size = 0
      response.on('data', chunk => {
        size += chunk.length
        if (size > maxResponseBytes) {
          response.destroy(new Error('response body is too large'))
          return
        }
        chunks.push(chunk)
      })
      response.on('error', reject)
      response.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let parsed = null
        try { parsed = raw ? JSON.parse(raw) : null } catch { parsed = null }
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body: parsed })
      })
    })
    request.on('timeout', () => request.destroy(Object.assign(new Error('LAN request timed out'), { code: 'ETIMEDOUT' })))
    request.on('error', reject)
    request.end(binary ? body : text)
  })
}

/** Private LAN IPv4 interfaces shown in the receiver picker. */
export function listPrivateInterfaces(networkInterfaces = osNetworkInterfaces()) {
  const result = []
  for (const [name, addresses] of Object.entries(networkInterfaces ?? {})) {
    for (const info of addresses ?? []) {
      if (info.internal || info.family !== 'IPv4') continue
      if (!isPrivateIPv4(info.address)) continue
      const broadcast = broadcastAddress(info.address, info.netmask)
      if (!broadcast) continue
      result.push({
        name,
        address: info.address,
        netmask: info.netmask,
        cidr: info.cidr ?? null,
        broadcast,
      })
    }
  }
  return result
}

export function parseJsonBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length > 8192) return null
  try {
    const value = JSON.parse(buffer.toString('utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

/**
 * Send an unauthenticated UDP hint probe and collect announcements. Discovery
 * never grants trust; pairing still requires the one-time code and target UI
 * approval. Only matching probe IDs and sanitized device metadata are returned.
 */
export function probeLan({ targets, discoveryPort, timeoutMs = 1400 }) {
  return new Promise(resolve => {
    const probeId = randomBytes(9).toString('hex')
    const socket = dgram.createSocket('udp4')
    const found = new Map()
    let finished = false
    let timer = null
    const finish = () => {
      if (finished) return
      finished = true
      if (timer !== null) clearTimeout(timer)
      try { socket.close() } catch {}
      resolve({ probeId, devices: [...found.values()] })
    }
    socket.on('error', () => finish())
    socket.on('message', (message, rinfo) => {
      const parsed = parseJsonBuffer(message)
      if (!parsed || parsed.magic !== PROTOCOL_MAGIC || parsed.v !== PROTOCOL_VERSION
        || parsed.type !== 'announcement' || parsed.probeId !== probeId) return
      if (!isPrivateIPv4(rinfo.address, { allowLoopback: true })) return
      let device
      try { device = sanitizeDevice(parsed.device) } catch { return }
      if (!Number.isInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535) return
      const key = `${device.instanceId}|${rinfo.address}|${parsed.port}`
      if (found.has(key)) return
      found.set(key, {
        device,
        address: rinfo.address,
        port: parsed.port,
        discoveredAt: new Date().toISOString(),
      })
    })
    socket.bind(0, '0.0.0.0', () => {
      try { socket.setBroadcast(true) } catch {}
      const probe = Buffer.from(JSON.stringify({
        magic: PROTOCOL_MAGIC,
        v: PROTOCOL_VERSION,
        type: 'probe',
        probeId,
      }))
      const unique = [...new Set((targets ?? []).filter(target => typeof target === 'string'))]
      for (const target of unique) {
        try {
          socket.send(probe, discoveryPort, target, () => {})
        } catch {}
      }
    })
    timer = setTimeout(finish, timeoutMs)
  })
}

/** UDP responder owned by a running receiver; disposed together with its HTTP server. */
export class DiscoveryResponder {
  constructor({ bindAddress, port, getAnnouncement, isAllowedPeer }) {
    this.bindAddress = bindAddress
    this.port = port
    this.getAnnouncement = getAnnouncement
    this.isAllowedPeer = isAllowedPeer
    this.socket = null
  }

  start() {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket('udp4')
      this.socket = socket
      let ready = false
      const startupError = error => {
        if (ready) return
        ready = true
        try { socket.close() } catch {}
        if (this.socket === socket) this.socket = null
        reject(error)
      }
      socket.once('error', startupError)
      socket.on('message', (message, rinfo) => {
        const parsed = parseJsonBuffer(message)
        if (!parsed || parsed.magic !== PROTOCOL_MAGIC || parsed.v !== PROTOCOL_VERSION || parsed.type !== 'probe') return
        if (typeof parsed.probeId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(parsed.probeId)) return
        let allowed = false
        try { allowed = this.isAllowedPeer(rinfo.address) } catch { allowed = false }
        if (!allowed) return
        let announcement
        try { announcement = this.getAnnouncement(parsed.probeId) } catch { return }
        const data = Buffer.from(JSON.stringify(announcement))
        try { socket.send(data, rinfo.port, rinfo.address, () => {}) } catch {}
      })
      socket.bind({ address: this.bindAddress, port: this.port }, () => {
        if (ready) return
        ready = true
        socket.removeListener('error', startupError)
        socket.on('error', () => {})
        resolve()
      })
    })
  }

  close() {
    const socket = this.socket
    this.socket = null
    if (socket === null) return Promise.resolve()
    return new Promise(resolve => {
      try {
        socket.close(() => resolve())
      } catch {
        resolve()
      }
    })
  }
}
