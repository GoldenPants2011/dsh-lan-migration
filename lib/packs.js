/** Deterministic, uncompressed small-file pack format. */
import { createHash } from 'node:crypto'

export const PACK_MAGIC = Buffer.from('DSHMPK1\0', 'ascii')
export const PACK_MAX_BYTES = 8 * 1024 * 1024
export const PACK_MAX_ENTRIES = 512
export const SMALL_FILE_MAX_BYTES = 64 * 1024
const PACK_HEADER_MAX_BYTES = 16 * 1024 * 1024
const HEX64 = /^[a-f0-9]{64}$/

function packError(code, message) {
  const error = new Error(message)
  error.name = 'MigrationError'
  error.code = code
  return error
}

/**
 * Encode already-read small files into one deterministic pack buffer.
 * Entries must have: path, buffer, sha256, mode, mtimeMs.
 */
export function encodePack(entries) {
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > PACK_MAX_ENTRIES) {
    throw packError('invalid_pack_entries', '小文件包条目数量无效。')
  }
  const prefixLength = PACK_MAGIC.length + 4
  let dataLength = 0
  for (const entry of entries) {
    if (!Buffer.isBuffer(entry.buffer) || entry.buffer.length > SMALL_FILE_MAX_BYTES || typeof entry.path !== 'string') {
      throw packError('invalid_pack_entry', '小文件包条目无效。')
    }
    dataLength += entry.buffer.length
  }
  if (dataLength > PACK_MAX_BYTES) throw packError('pack_too_large', '小文件包超过大小上限。')

  let headerLength = 0
  for (let pass = 0; pass < 6; pass += 1) {
    const headerEntries = []
    let offset = prefixLength + headerLength
    for (const entry of entries) {
      headerEntries.push({
        path: entry.path,
        offset,
        length: entry.buffer.length,
        sha256: entry.sha256,
        mode: entry.mode,
        mtimeMs: entry.mtimeMs,
      })
      offset += entry.buffer.length
    }
    const header = Buffer.from(JSON.stringify({ version: 1, entries: headerEntries }), 'utf8')
    if (header.length > PACK_HEADER_MAX_BYTES) throw packError('pack_header_too_large', '小文件包索引过大。')
    if (header.length === headerLength) {
      const prefix = Buffer.alloc(prefixLength)
      PACK_MAGIC.copy(prefix, 0)
      prefix.writeUInt32LE(header.length, PACK_MAGIC.length)
      return {
        buffer: Buffer.concat([prefix, header, ...entries.map(entry => entry.buffer)], header.length + prefixLength + dataLength),
        entries: headerEntries,
      }
    }
    headerLength = header.length
  }
  throw packError('pack_encode_failed', '小文件包编码失败。')
}

/** Decode and structurally validate one whole pack buffer. */
export function decodePack(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < PACK_MAGIC.length + 4) {
    throw packError('invalid_pack', '小文件包为空或长度不足。')
  }
  if (!buffer.subarray(0, PACK_MAGIC.length).equals(PACK_MAGIC)) throw packError('invalid_pack', '小文件包魔数不正确。')
  const headerLength = buffer.readUInt32LE(PACK_MAGIC.length)
  const dataStart = PACK_MAGIC.length + 4 + headerLength
  if (headerLength <= 0 || headerLength > PACK_HEADER_MAX_BYTES || dataStart > buffer.length) {
    throw packError('invalid_pack', '小文件包索引长度无效。')
  }
  let parsed
  try { parsed = JSON.parse(buffer.subarray(PACK_MAGIC.length + 4, dataStart).toString('utf8')) } catch {
    throw packError('invalid_pack', '小文件包索引不是有效 JSON。')
  }
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)
    || parsed.entries.length === 0 || parsed.entries.length > PACK_MAX_ENTRIES) {
    throw packError('invalid_pack', '小文件包头结构无效。')
  }
  const seen = new Set()
  const ranges = []
  for (const entry of parsed.entries) {
    if (!entry || typeof entry !== 'object' || typeof entry.path !== 'string' || !entry.path
      || !Number.isInteger(entry.offset) || !Number.isInteger(entry.length)
      || entry.offset < dataStart || entry.length < 0 || entry.length > SMALL_FILE_MAX_BYTES
      || entry.offset + entry.length > buffer.length || typeof entry.sha256 !== 'string' || !HEX64.test(entry.sha256)) {
      throw packError('invalid_pack', '小文件包条目字段无效。')
    }
    if (seen.has(entry.path)) throw packError('invalid_pack', '小文件包包含重复路径。')
    seen.add(entry.path)
    ranges.push([entry.offset, entry.offset + entry.length])
  }
  ranges.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]))
  let end = dataStart
  for (const [start, stop] of ranges) {
    if (start !== end) throw packError('invalid_pack', '小文件包数据区间不连续或发生重叠。')
    end = stop
  }
  if (end !== buffer.length) throw packError('invalid_pack', '小文件包包含尾部多余数据。')
  return { entries: parsed.entries, dataStart, byteLength: buffer.length }
}

export function verifyPackEntry(buffer, decoded, entry) {
  const index = decoded.entries.find(item => item.path === entry.path)
  if (!index || index.offset !== entry.offset || index.length !== entry.length || index.sha256 !== entry.sha256) {
    throw packError('pack_manifest_mismatch', `小文件包条目与清单不一致：${entry.path}`)
  }
  const slice = buffer.subarray(index.offset, index.offset + index.length)
  const digest = createHash('sha256').update(slice).digest('hex')
  if (digest !== entry.sha256 || slice.length !== entry.length) {
    throw packError('pack_file_hash_mismatch', `小文件包内的文件摘要校验失败：${entry.path}`)
  }
  return slice
}
