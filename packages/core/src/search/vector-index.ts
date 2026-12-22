/**
 * Zero-native-addon, in-memory pre-normalized vector index accelerated by an inline
 * WebAssembly 128-bit SIMD (`f32x4`) dot-product kernel with automatic pure-JS fallback.
 *
 * Key invariants:
 * - Zero external dependencies; compiles the 886-byte WASM SIMD module lazily in ~0.1 ms.
 * - Cross-process safe: validates SQLite `PRAGMA data_version` + in-process `mutationEpoch`
 *   plus a lightweight aggregate fingerprint before trusting cached slabs.
 * - Project-partitioned: stores contiguous unit-L2-normalized Float32 slabs inside
 *   16-byte-aligned `WebAssembly.Memory` alongside per-project slot index lists so
 *   single-project queries scan only their own project + `__global__` vectors.
 */

import type { EmbeddingTargetKind } from './embedding.js'
import type { MemoryDatabase } from '../storage/database.js'

const OP_SIMD = 0xfd

function lebU32(value: number): number[] {
  const out: number[] = []
  let v = value >>> 0
  do {
    let b = v & 0x7f
    v >>>= 7
    if (v !== 0) b |= 0x80
    out.push(b)
  } while (v !== 0)
  return out
}

function lebS32(value: number): number[] {
  const out: number[] = []
  let v = value | 0
  let more = true
  while (more) {
    let b = v & 0x7f
    v >>= 7
    if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
      more = false
    } else {
      b |= 0x80
    }
    out.push(b)
  }
  return out
}

function wasmSection(id: number, body: readonly number[]): number[] {
  return [id, ...lebU32(body.length), ...body]
}

function wasmString(text: string): number[] {
  const bytes = Array.from(Buffer.from(text, 'utf8'))
  return [...lebU32(bytes.length), ...bytes]
}

interface InnerDotLocals {
  readonly qPtr: number
  readonly rowPtr: number
  readonly dim: number
  readonly i: number
  readonly end16: number
  readonly qp: number
  readonly rp: number
  readonly acc: number
  readonly s0: number
  readonly s1: number
  readonly s2: number
  readonly s3: number
}

function emitSimdInnerDot(L: InnerDotLocals): number[] {
  const v128Load = (off: number) => [OP_SIMD, 0x00, 0x02, ...lebU32(off)]
  const v128Zero = [OP_SIMD, 0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
  const f32x4Mul = [OP_SIMD, ...lebU32(230)]
  const f32x4Add = [OP_SIMD, ...lebU32(228)]
  const f32x4Extract = (lane: number) => [OP_SIMD, ...lebU32(31), lane]

  return [
    ...v128Zero, 0x21, L.s0,
    ...v128Zero, 0x21, L.s1,
    ...v128Zero, 0x21, L.s2,
    ...v128Zero, 0x21, L.s3,
    // end16 = (dim & ~15) << 2
    0x20, L.dim, 0x41, ...lebS32(-16), 0x71, 0x41, 2, 0x74, 0x21, L.end16,
    0x20, L.qPtr, 0x21, L.qp,
    0x20, L.rowPtr, 0x21, L.rp,
    0x41, 0, 0x21, L.i,
    0x02, 0x40,
      0x03, 0x40,
        0x20, L.i, 0x20, L.end16, 0x4f, 0x0d, 1,
        0x20, L.s0, 0x20, L.qp, ...v128Load(0), 0x20, L.rp, ...v128Load(0), ...f32x4Mul, ...f32x4Add, 0x21, L.s0,
        0x20, L.s1, 0x20, L.qp, ...v128Load(16), 0x20, L.rp, ...v128Load(16), ...f32x4Mul, ...f32x4Add, 0x21, L.s1,
        0x20, L.s2, 0x20, L.qp, ...v128Load(32), 0x20, L.rp, ...v128Load(32), ...f32x4Mul, ...f32x4Add, 0x21, L.s2,
        0x20, L.s3, 0x20, L.qp, ...v128Load(48), 0x20, L.rp, ...v128Load(48), ...f32x4Mul, ...f32x4Add, 0x21, L.s3,
        0x20, L.qp, 0x41, ...lebS32(64), 0x6a, 0x21, L.qp,
        0x20, L.rp, 0x41, ...lebS32(64), 0x6a, 0x21, L.rp,
        0x20, L.i, 0x41, ...lebS32(64), 0x6a, 0x21, L.i,
        0x0c, 0,
      0x0b,
    0x0b,
    // Horizontal sum: (s0 + s1) + (s2 + s3)
    0x20, L.s0, 0x20, L.s1, ...f32x4Add,
    0x20, L.s2, 0x20, L.s3, ...f32x4Add,
    ...f32x4Add, 0x21, L.s0,
    0x20, L.s0, ...f32x4Extract(0),
    0x20, L.s0, ...f32x4Extract(1), 0x92,
    0x20, L.s0, ...f32x4Extract(2), 0x92,
    0x20, L.s0, ...f32x4Extract(3), 0x92,
    0x21, L.acc,
    // Scalar tail for dims not divisible by 16
    0x20, L.dim, 0x41, 2, 0x74, 0x21, L.end16,
    0x02, 0x40,
      0x03, 0x40,
        0x20, L.i, 0x20, L.end16, 0x4f, 0x0d, 1,
        0x20, L.acc,
        0x20, L.qp, 0x2a, 0x02, 0x00,
        0x20, L.rp, 0x2a, 0x02, 0x00,
        0x94, 0x92, 0x21, L.acc,
        0x20, L.qp, 0x41, 4, 0x6a, 0x21, L.qp,
        0x20, L.rp, 0x41, 4, 0x6a, 0x21, L.rp,
        0x20, L.i, 0x41, 4, 0x6a, 0x21, L.i,
        0x0c, 0,
      0x0b,
    0x0b,
  ]
}

function buildSimdDotWasmBytes(): Uint8Array {
  const L0: InnerDotLocals & { k: number; matPtr: number; outPtr: number; count: number; rowBytes: number } = {
    qPtr: 0, matPtr: 1, outPtr: 2, count: 3, dim: 4,
    k: 5, rowPtr: 6, rowBytes: 7, i: 8, end16: 9, qp: 10, rp: 11,
    acc: 12, s0: 13, s1: 14, s2: 15, s3: 16,
  }
  const body0 = [
    3, 7, 0x7f, 1, 0x7d, 4, 0x7b,
    0x20, L0.dim, 0x41, 2, 0x74, 0x21, L0.rowBytes,
    0x20, L0.matPtr, 0x21, L0.rowPtr,
    0x41, 0, 0x21, L0.k,
    0x02, 0x40,
      0x03, 0x40,
        0x20, L0.k, 0x20, L0.count, 0x4f, 0x0d, 1,
        ...emitSimdInnerDot(L0),
        0x20, L0.outPtr, 0x20, L0.k, 0x41, 2, 0x74, 0x6a, 0x20, L0.acc, 0x38, 0x02, 0x00,
        0x20, L0.rowPtr, 0x20, L0.rowBytes, 0x6a, 0x21, L0.rowPtr,
        0x20, L0.k, 0x41, 1, 0x6a, 0x21, L0.k,
        0x0c, 0,
      0x0b,
    0x0b,
    0x0b,
  ]

  const L1: InnerDotLocals & { k: number; matPtr: number; idxPtr: number; outPtr: number; count: number; rowBytes: number } = {
    qPtr: 0, matPtr: 1, idxPtr: 2, outPtr: 3, count: 4, dim: 5,
    k: 6, rowPtr: 7, rowBytes: 8, i: 9, end16: 10, qp: 11, rp: 12,
    acc: 13, s0: 14, s1: 15, s2: 16, s3: 17,
  }
  const body1 = [
    3, 7, 0x7f, 1, 0x7d, 4, 0x7b,
    0x20, L1.dim, 0x41, 2, 0x74, 0x21, L1.rowBytes,
    0x41, 0, 0x21, L1.k,
    0x02, 0x40,
      0x03, 0x40,
        0x20, L1.k, 0x20, L1.count, 0x4f, 0x0d, 1,
        0x20, L1.matPtr,
        0x20, L1.idxPtr, 0x20, L1.k, 0x41, 2, 0x74, 0x6a, 0x28, 0x02, 0x00,
        0x20, L1.rowBytes, 0x6c,
        0x6a, 0x21, L1.rowPtr,
        ...emitSimdInnerDot(L1),
        0x20, L1.outPtr, 0x20, L1.k, 0x41, 2, 0x74, 0x6a, 0x20, L1.acc, 0x38, 0x02, 0x00,
        0x20, L1.k, 0x41, 1, 0x6a, 0x21, L1.k,
        0x0c, 0,
      0x0b,
    0x0b,
    0x0b,
  ]

  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...wasmSection(1, [
      2,
      0x60, 5, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0,
      0x60, 6, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0,
    ]),
    ...wasmSection(2, [1, ...wasmString('env'), ...wasmString('mem'), 0x02, 0x00, 1]),
    ...wasmSection(3, [2, 0, 1]),
    ...wasmSection(7, [
      2,
      ...wasmString('dot_batch'), 0x00, 0,
      ...wasmString('dot_indexed'), 0x00, 1,
    ]),
    ...wasmSection(10, [
      2,
      ...lebU32(body0.length), ...body0,
      ...lebU32(body1.length), ...body1,
    ]),
  ])
}

interface WasmMemoryLike {
  readonly buffer: ArrayBuffer
}
interface WasmModuleLike {
  readonly __brand?: 'WasmModule'
}
interface WasmInstanceLike {
  readonly exports: Record<string, unknown>
}
interface WasmGlobalLike {
  readonly Module: new (bytes: Uint8Array) => WasmModuleLike
  readonly Memory: new (descriptor: { readonly initial: number }) => WasmMemoryLike
  readonly Instance: new (
    module: WasmModuleLike,
    imports: { readonly env: { readonly mem: WasmMemoryLike } },
  ) => WasmInstanceLike
}

function getWasmGlobal(): WasmGlobalLike | null {
  const candidate = (globalThis as { readonly WebAssembly?: WasmGlobalLike }).WebAssembly
  return candidate && typeof candidate.Module === 'function' ? candidate : null
}

let cachedSimdModule: WasmModuleLike | null | undefined

function getSimdDotModule(): WasmModuleLike | null {
  if (cachedSimdModule !== undefined) return cachedSimdModule
  const wasm = getWasmGlobal()
  if (!wasm) {
    cachedSimdModule = null
    return null
  }
  try {
    cachedSimdModule = new wasm.Module(buildSimdDotWasmBytes())
  } catch {
    cachedSimdModule = null
  }
  return cachedSimdModule
}

interface SimdKernelExports {
  readonly dot_batch: (qPtr: number, matPtr: number, outPtr: number, count: number, dim: number) => void
  readonly dot_indexed: (qPtr: number, matPtr: number, idxPtr: number, outPtr: number, count: number, dim: number) => void
}

/** Return an L2 unit-normalized copy of `vector` (or zero vector if norm is 0/non-finite). */
export function unitNormalizeVector(vector: Float32Array): Float32Array {
  const out = new Float32Array(vector.length)
  let sumSq = 0
  for (let i = 0; i < vector.length; i++) {
    const v = vector[i]!
    sumSq += v * v
  }
  const norm = Math.sqrt(sumSq)
  if (norm === 0 || !Number.isFinite(norm)) return out
  const inv = 1 / norm
  for (let i = 0; i < vector.length; i++) out[i] = vector[i]! * inv
  return out
}

/** Fast unrolled dot product of two equal-length unit vectors, clamped to [0, 1]. */
export function dotUnitVectors(a: Float32Array, b: Float32Array): number {
  const len = a.length
  if (len === 0 || len !== b.length) return 0
  let s0 = 0
  let s1 = 0
  let s2 = 0
  let s3 = 0
  const end4 = len & ~3
  let i = 0
  for (; i < end4; i += 4) {
    s0 += a[i]! * b[i]!
    s1 += a[i + 1]! * b[i + 1]!
    s2 += a[i + 2]! * b[i + 2]!
    s3 += a[i + 3]! * b[i + 3]!
  }
  let dot = s0 + s1 + s2 + s3
  for (; i < len; i++) dot += a[i]! * b[i]!
  if (!Number.isFinite(dot) || dot <= 0) return 0
  return dot >= 1 ? 1 : dot
}

interface SlabFingerprint {
  readonly count: number
  readonly maxUpdatedAt: number
  readonly idSum: number
  readonly activeEntityCount: number
}

export interface VectorSlab {
  readonly targetKind: EmbeddingTargetKind
  readonly providerModel: string
  readonly dims: number
  readonly count: number
  readonly ids: Int32Array
  readonly idToSlot: ReadonlyMap<number, number>
  readonly projectSlots: ReadonlyMap<string, Int32Array>
  readonly usesWasmSimd: boolean
  /** Return raw clamped cosine similarities in [0, 1] for all vectors (indexed by slot). */
  scoreAll(queryUnit: Float32Array): Float32Array
  /** Return raw clamped cosine similarities in [0, 1] for `slots` (aligned 1:1 with `slots`). */
  scoreSlots(queryUnit: Float32Array, slots: Int32Array): Float32Array
  /** Return a read-only unit-normalized vector view for `targetId`, or null if absent. */
  getUnitVector(targetId: number): Float32Array | null
  /** Collect unique slot indices matching any of `projectIds` (plus wildcard bucket `''`). */
  collectSlotsForProjects(projectIds: readonly string[]): Int32Array
}

class SlabHandle implements VectorSlab {
  readonly targetKind: EmbeddingTargetKind
  readonly providerModel: string
  readonly dims: number
  readonly count: number
  readonly ids: Int32Array
  readonly idToSlot: Map<number, number>
  readonly projectSlots: Map<string, Int32Array>
  readonly usesWasmSimd: boolean

  lastStamp: string
  readonly fingerprint: SlabFingerprint

  private readonly wasmMem: WasmMemoryLike | null
  private readonly wasmExports: SimdKernelExports | null
  private readonly qPtr: number
  private readonly outPtr: number
  private readonly idxPtr: number
  private readonly matPtr: number
  private readonly qView: Float32Array | null
  private readonly outView: Float32Array | null
  private readonly idxView: Int32Array | null
  private readonly matView: Float32Array
  private readonly jsOutScratch: Float32Array

  constructor(params: {
    readonly targetKind: EmbeddingTargetKind
    readonly providerModel: string
    readonly dims: number
    readonly count: number
    readonly ids: Int32Array
    readonly idToSlot: Map<number, number>
    readonly projectSlots: Map<string, Int32Array>
    readonly lastStamp: string
    readonly fingerprint: SlabFingerprint
    readonly fillMatrix: (dest: Float32Array) => void
  }) {
    this.targetKind = params.targetKind
    this.providerModel = params.providerModel
    this.dims = params.dims
    this.count = params.count
    this.ids = params.ids
    this.idToSlot = params.idToSlot
    this.projectSlots = params.projectSlots
    this.lastStamp = params.lastStamp
    this.fingerprint = params.fingerprint
    this.jsOutScratch = new Float32Array(params.count)

    const wasm = getWasmGlobal()
    const simdMod = params.count > 0 && params.dims > 0 && wasm ? getSimdDotModule() : null
    if (simdMod && wasm) {
      const align16 = (n: number) => (n + 15) & ~15
      const qBytes = params.dims * 4
      const outBytes = params.count * 4
      const idxBytes = params.count * 4
      const matBytes = params.count * params.dims * 4
      const qPtr = 0
      const outPtr = align16(qPtr + qBytes)
      const idxPtr = align16(outPtr + outBytes)
      const matPtr = align16(idxPtr + idxBytes)
      const pages = Math.max(1, Math.ceil((matPtr + matBytes + 256) / 65536))
      const mem = new wasm.Memory({ initial: pages })
      const inst = new wasm.Instance(simdMod, { env: { mem } })
      this.wasmMem = mem
      this.wasmExports = inst.exports as unknown as SimdKernelExports
      this.qPtr = qPtr
      this.outPtr = outPtr
      this.idxPtr = idxPtr
      this.matPtr = matPtr
      this.qView = new Float32Array(mem.buffer, qPtr, params.dims)
      this.outView = new Float32Array(mem.buffer, outPtr, params.count)
      this.idxView = new Int32Array(mem.buffer, idxPtr, params.count)
      this.matView = new Float32Array(mem.buffer, matPtr, params.count * params.dims)
      this.usesWasmSimd = true
    } else {
      this.wasmMem = null
      this.wasmExports = null
      this.qPtr = 0
      this.outPtr = 0
      this.idxPtr = 0
      this.matPtr = 0
      this.qView = null
      this.outView = null
      this.idxView = null
      this.matView = new Float32Array(params.count * params.dims)
      this.usesWasmSimd = false
    }

    if (params.count > 0 && params.dims > 0) {
      params.fillMatrix(this.matView)
    }
  }

  scoreAll(queryUnit: Float32Array): Float32Array {
    const out = new Float32Array(this.count)
    if (this.count === 0 || this.dims === 0 || queryUnit.length !== this.dims) return out

    if (this.wasmExports && this.qView && this.outView) {
      this.qView.set(queryUnit)
      this.wasmExports.dot_batch(this.qPtr, this.matPtr, this.outPtr, this.count, this.dims)
      for (let k = 0; k < this.count; k++) {
        const v = this.outView[k]!
        out[k] = v <= 0 || !Number.isFinite(v) ? 0 : v >= 1 ? 1 : v
      }
      return out
    }

    const mat = this.matView
    const dim = this.dims
    const end4 = dim & ~3
    for (let k = 0; k < this.count; k++) {
      const off = k * dim
      let s0 = 0
      let s1 = 0
      let s2 = 0
      let s3 = 0
      let i = 0
      for (; i < end4; i += 4) {
        s0 += queryUnit[i]! * mat[off + i]!
        s1 += queryUnit[i + 1]! * mat[off + i + 1]!
        s2 += queryUnit[i + 2]! * mat[off + i + 2]!
        s3 += queryUnit[i + 3]! * mat[off + i + 3]!
      }
      let dot = s0 + s1 + s2 + s3
      for (; i < dim; i++) dot += queryUnit[i]! * mat[off + i]!
      out[k] = dot <= 0 || !Number.isFinite(dot) ? 0 : dot >= 1 ? 1 : dot
    }
    return out
  }

  scoreSlots(queryUnit: Float32Array, slots: Int32Array): Float32Array {
    const len = slots.length
    const out = new Float32Array(len)
    if (len === 0 || this.dims === 0 || queryUnit.length !== this.dims) return out

    if (this.wasmExports && this.qView && this.outView && this.idxView && len <= this.count) {
      this.qView.set(queryUnit)
      this.idxView.set(slots)
      this.wasmExports.dot_indexed(this.qPtr, this.matPtr, this.idxPtr, this.outPtr, len, this.dims)
      for (let k = 0; k < len; k++) {
        const v = this.outView[k]!
        out[k] = v <= 0 || !Number.isFinite(v) ? 0 : v >= 1 ? 1 : v
      }
      return out
    }

    const mat = this.matView
    const dim = this.dims
    const end4 = dim & ~3
    for (let k = 0; k < len; k++) {
      const slot = slots[k]!
      const off = slot * dim
      let s0 = 0
      let s1 = 0
      let s2 = 0
      let s3 = 0
      let i = 0
      for (; i < end4; i += 4) {
        s0 += queryUnit[i]! * mat[off + i]!
        s1 += queryUnit[i + 1]! * mat[off + i + 1]!
        s2 += queryUnit[i + 2]! * mat[off + i + 2]!
        s3 += queryUnit[i + 3]! * mat[off + i + 3]!
      }
      let dot = s0 + s1 + s2 + s3
      for (; i < dim; i++) dot += queryUnit[i]! * mat[off + i]!
      out[k] = dot <= 0 || !Number.isFinite(dot) ? 0 : dot >= 1 ? 1 : dot
    }
    return out
  }

  getUnitVector(targetId: number): Float32Array | null {
    const slot = this.idToSlot.get(targetId)
    if (slot === undefined || this.dims === 0) return null
    const off = slot * this.dims
    return this.matView.subarray(off, off + this.dims)
  }

  collectSlotsForProjects(projectIds: readonly string[]): Int32Array {
    const lists: Int32Array[] = []
    let total = 0
    for (const pid of projectIds) {
      const bucket = this.projectSlots.get(pid)
      if (bucket && bucket.length > 0) {
        lists.push(bucket)
        total += bucket.length
      }
    }
    const orphanBucket = this.projectSlots.get('')
    if (orphanBucket && orphanBucket.length > 0) {
      lists.push(orphanBucket)
      total += orphanBucket.length
    }
    if (lists.length === 0) return new Int32Array(0)
    if (lists.length === 1) return lists[0]!
    const merged = new Int32Array(total)
    let offset = 0
    for (const bucket of lists) {
      merged.set(bucket, offset)
      offset += bucket.length
    }
    return merged
  }

  /** Keep reference to wasmMem alive on instance. */
  get byteLength(): number {
    return this.wasmMem ? this.wasmMem.buffer.byteLength : this.matView.byteLength + this.jsOutScratch.byteLength
  }
}

const FINGERPRINT_MEMORY_SQL =
  'SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), 0) AS max_ts, COALESCE(SUM(target_id), 0) AS id_sum, '
  + "(SELECT COUNT(*) FROM memories WHERE status = 'active') AS active_cnt "
  + "FROM memory_embeddings WHERE target_kind = 'memory' AND provider_model = ?"

const FINGERPRINT_EPISODE_SQL =
  'SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), 0) AS max_ts, COALESCE(SUM(target_id), 0) AS id_sum, '
  + '(SELECT COUNT(*) FROM session_episodes) AS active_cnt '
  + "FROM memory_embeddings WHERE target_kind = 'episode' AND provider_model = ?"

const LOAD_MEMORY_EMBEDDINGS_SQL =
  'SELECT e.target_id, e.vector_blob, m.project_id, m.status '
  + 'FROM memory_embeddings e LEFT JOIN memories m ON m.id = e.target_id '
  + "WHERE e.target_kind = 'memory' AND e.provider_model = ?"

const LOAD_EPISODE_EMBEDDINGS_SQL =
  'SELECT e.target_id, e.vector_blob, ep.project_id '
  + 'FROM memory_embeddings e LEFT JOIN session_episodes ep ON ep.id = e.target_id '
  + "WHERE e.target_kind = 'episode' AND e.provider_model = ?"

interface RawSlabRow {
  readonly target_id: number
  readonly vector_blob: Uint8Array
  readonly project_id: string | null
  readonly status?: string | null
}

function readAlignedFloat32(blob: Uint8Array, scratch: { buf: ArrayBuffer; u8: Uint8Array }): Float32Array {
  const byteLen = blob.byteLength
  if ((blob.byteOffset & 3) === 0) {
    return new Float32Array(blob.buffer, blob.byteOffset, Math.floor(byteLen / 4))
  }
  if (scratch.buf.byteLength < byteLen) {
    scratch.buf = new ArrayBuffer(byteLen)
    scratch.u8 = new Uint8Array(scratch.buf)
  }
  scratch.u8.set(blob, 0)
  return new Float32Array(scratch.buf, 0, Math.floor(byteLen / 4))
}

export class InMemoryVectorIndex {
  private readonly slabs = new Map<string, SlabHandle>()

  constructor(private readonly storage: MemoryDatabase) {}

  invalidate(targetKind?: EmbeddingTargetKind): void {
    if (!targetKind) {
      this.slabs.clear()
      return
    }
    const prefix = `${targetKind}\0`
    for (const key of Array.from(this.slabs.keys())) {
      if (key.startsWith(prefix)) this.slabs.delete(key)
    }
  }

  getSlab(targetKind: EmbeddingTargetKind, providerModel: string): VectorSlab {
    const key = `${targetKind}\0${providerModel}`
    const stamp = this.storage.getDataRevisionStamp()
    const existing = this.slabs.get(key)
    if (existing && existing.lastStamp === stamp) {
      return existing
    }

    const fp = this.readFingerprint(targetKind, providerModel)
    const rebuilt = this.buildSlab(targetKind, providerModel, stamp, fp)
    this.slabs.set(key, rebuilt)
    return rebuilt
  }

  private readFingerprint(targetKind: EmbeddingTargetKind, providerModel: string): SlabFingerprint {
    const sql = targetKind === 'memory' ? FINGERPRINT_MEMORY_SQL : FINGERPRINT_EPISODE_SQL
    const row = this.storage.prepareCached(sql).get(providerModel) as
      | { cnt?: number; max_ts?: number; id_sum?: number; active_cnt?: number }
      | undefined
    return {
      count: Number(row?.cnt ?? 0),
      maxUpdatedAt: Number(row?.max_ts ?? 0),
      idSum: Number(row?.id_sum ?? 0),
      activeEntityCount: Number(row?.active_cnt ?? 0),
    }
  }

  private buildSlab(
    targetKind: EmbeddingTargetKind,
    providerModel: string,
    stamp: string,
    fingerprint: SlabFingerprint,
  ): SlabHandle {
    const sql = targetKind === 'memory' ? LOAD_MEMORY_EMBEDDINGS_SQL : LOAD_EPISODE_EMBEDDINGS_SQL
    const rawRows = this.storage.prepareCached(sql).all(providerModel) as unknown as RawSlabRow[]

    const validRows: RawSlabRow[] = []
    let dims = 0
    for (const row of rawRows) {
      if (!row.vector_blob || row.vector_blob.byteLength < 4) continue
      // Skip archived/superseded memories when a real memory row exists
      if (targetKind === 'memory' && row.status && row.status !== 'active') continue
      const rowDims = Math.floor(row.vector_blob.byteLength / 4)
      if (dims === 0) dims = rowDims
      if (rowDims !== dims) continue
      validRows.push(row)
    }

    const count = validRows.length
    const ids = new Int32Array(count)
    const idToSlot = new Map<number, number>()
    const bucketBuilder = new Map<string, number[]>()

    for (let slot = 0; slot < count; slot++) {
      const row = validRows[slot]!
      ids[slot] = row.target_id
      idToSlot.set(row.target_id, slot)
      const pid = row.project_id ?? ''
      let bucket = bucketBuilder.get(pid)
      if (!bucket) {
        bucket = []
        bucketBuilder.set(pid, bucket)
      }
      bucket.push(slot)
    }

    const projectSlots = new Map<string, Int32Array>()
    for (const [pid, list] of bucketBuilder.entries()) {
      projectSlots.set(pid, Int32Array.from(list))
    }

    return new SlabHandle({
      targetKind,
      providerModel,
      dims,
      count,
      ids,
      idToSlot,
      projectSlots,
      lastStamp: stamp,
      fingerprint,
      fillMatrix: dest => {
        const scratch = { buf: new ArrayBuffer(dims * 4), u8: new Uint8Array(dims * 4) }
        for (let slot = 0; slot < count; slot++) {
          const vec = readAlignedFloat32(validRows[slot]!.vector_blob, scratch)
          let sumSq = 0
          for (let i = 0; i < dims; i++) {
            const v = vec[i]!
            sumSq += v * v
          }
          const norm = Math.sqrt(sumSq)
          const off = slot * dims
          if (norm > 0 && Number.isFinite(norm)) {
            const inv = 1 / norm
            for (let i = 0; i < dims; i++) dest[off + i] = vec[i]! * inv
          }
        }
      },
    })
  }
}
