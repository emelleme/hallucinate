/**
 * Zero-dependency ISO/IEC 18004 QR Code SVG encoder (Byte mode, ECC Level L, V1..V10).
 */

const VERSION_SPECS_L = [
  { size: 0, dataCodewords: 0, eccPerBlock: 0, numBlocks1: 0, dataPerBlock1: 0, numBlocks2: 0, dataPerBlock2: 0, alignment: [] as number[] },
  { size: 21, dataCodewords: 19, eccPerBlock: 7, numBlocks1: 1, dataPerBlock1: 19, numBlocks2: 0, dataPerBlock2: 0, alignment: [] as number[] },
  { size: 25, dataCodewords: 34, eccPerBlock: 10, numBlocks1: 1, dataPerBlock1: 34, numBlocks2: 0, dataPerBlock2: 0, alignment: [6, 18] },
  { size: 29, dataCodewords: 55, eccPerBlock: 15, numBlocks1: 1, dataPerBlock1: 55, numBlocks2: 0, dataPerBlock2: 0, alignment: [6, 22] },
  { size: 33, dataCodewords: 80, eccPerBlock: 20, numBlocks1: 1, dataPerBlock1: 80, numBlocks2: 0, dataPerBlock2: 0, alignment: [6, 26] },
  { size: 37, dataCodewords: 108, eccPerBlock: 26, numBlocks1: 1, dataPerBlock1: 108, numBlocks2: 0, dataPerBlock2: 0, alignment: [6, 30] },
  { size: 41, dataCodewords: 136, eccPerBlock: 18, numBlocks1: 2, dataPerBlock1: 68, numBlocks2: 0, dataPerBlock2: 0, alignment: [6, 34] },
  { size: 45, dataCodewords: 156, eccPerBlock: 20, numBlocks1: 2, dataPerBlock1: 78, numBlocks2: 0, dataPerBlock2: 0, alignment: [6, 22, 38] },
  { size: 49, dataCodewords: 194, eccPerBlock: 24, numBlocks1: 2, dataPerBlock1: 97, numBlocks2: 0, dataPerBlock2: 0, alignment: [6, 24, 42] },
  { size: 53, dataCodewords: 232, eccPerBlock: 30, numBlocks1: 2, dataPerBlock1: 116, numBlocks2: 0, dataPerBlock2: 0, alignment: [6, 26, 46] },
  { size: 57, dataCodewords: 274, eccPerBlock: 18, numBlocks1: 2, dataPerBlock1: 68, numBlocks2: 2, dataPerBlock2: 69, alignment: [6, 28, 50] },
] as const

type VersionSpec = (typeof VERSION_SPECS_L)[number]

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)

;(() => {
  let value = 1
  for (let index = 0; index < 255; index += 1) {
    GF_EXP[index] = value
    GF_LOG[value] = index
    value <<= 1
    if (value & 0x100) value ^= 0x11d
  }
  for (let index = 255; index < 512; index += 1) {
    GF_EXP[index] = GF_EXP[index - 255]!
  }
})()

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let index = 0; index < degree; index += 1) {
    const next = new Uint8Array(poly.length + 1)
    const root = GF_EXP[index]!
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = next[j]! ^ poly[j]!
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, root)
    }
    poly = next
  }
  return poly
}

function rsEncode(data: Uint8Array, eccLength: number): Uint8Array {
  const generator = rsGeneratorPoly(eccLength)
  const remainder = new Uint8Array(eccLength)
  for (let index = 0; index < data.length; index += 1) {
    const factor = data[index]! ^ remainder[0]!
    remainder.copyWithin(0, 1)
    remainder[eccLength - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < eccLength; j += 1) {
        remainder[j] = remainder[j]! ^ gfMul(generator[j + 1]!, factor)
      }
    }
  }
  return remainder
}

function encodeDataCodewords(bytes: Uint8Array, version: number, spec: VersionSpec): Uint8Array {
  const bits: number[] = []
  const pushBits = (val: number, len: number) => {
    for (let index = len - 1; index >= 0; index -= 1) {
      bits.push((val >>> index) & 1)
    }
  }
  pushBits(0b0100, 4)
  pushBits(bytes.length, version < 10 ? 8 : 16)
  for (let index = 0; index < bytes.length; index += 1) {
    pushBits(bytes[index]!, 8)
  }
  const maxBits = spec.dataCodewords * 8
  pushBits(0, Math.min(4, maxBits - bits.length))
  while (bits.length % 8 !== 0) bits.push(0)

  const codewords = new Uint8Array(spec.dataCodewords)
  for (let index = 0; index < bits.length / 8; index += 1) {
    let byte = 0
    for (let bitIndex = 0; bitIndex < 8; bitIndex += 1) {
      byte = (byte << 1) | bits[index * 8 + bitIndex]!
    }
    codewords[index] = byte
  }
  const pads = [0xec, 0x11]
  let padIndex = 0
  for (let index = bits.length / 8; index < spec.dataCodewords; index += 1) {
    codewords[index] = pads[padIndex]!
    padIndex ^= 1
  }
  return codewords
}

function buildFinalMessage(dataCodewords: Uint8Array, spec: VersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = []
  const eccBlocks: Uint8Array[] = []
  let offset = 0
  for (let index = 0; index < spec.numBlocks1; index += 1) {
    const block = dataCodewords.subarray(offset, offset + spec.dataPerBlock1)
    offset += spec.dataPerBlock1
    dataBlocks.push(block)
    eccBlocks.push(rsEncode(block, spec.eccPerBlock))
  }
  for (let index = 0; index < spec.numBlocks2; index += 1) {
    const block = dataCodewords.subarray(offset, offset + spec.dataPerBlock2)
    offset += spec.dataPerBlock2
    dataBlocks.push(block)
    eccBlocks.push(rsEncode(block, spec.eccPerBlock))
  }
  const totalBlocks = dataBlocks.length
  const maxDataLength = Math.max(spec.dataPerBlock1, spec.dataPerBlock2)
  const output = new Uint8Array(spec.dataCodewords + totalBlocks * spec.eccPerBlock)
  let pos = 0
  for (let index = 0; index < maxDataLength; index += 1) {
    for (let blockIndex = 0; blockIndex < totalBlocks; blockIndex += 1) {
      const block = dataBlocks[blockIndex]!
      if (index < block.length) output[pos++] = block[index]!
    }
  }
  for (let index = 0; index < spec.eccPerBlock; index += 1) {
    for (let blockIndex = 0; blockIndex < totalBlocks; blockIndex += 1) {
      output[pos++] = eccBlocks[blockIndex]![index]!
    }
  }
  return output
}

function formatBitsL(mask: number): number {
  const data = (0b01 << 3) | mask
  let remainder = data << 10
  for (let index = 14; index >= 10; index -= 1) {
    if ((remainder >>> index) & 1) remainder ^= 0x537 << (index - 10)
  }
  return ((data << 10) | remainder) ^ 0x5412
}

export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(String(text || ''))
  let version = 1
  while (version <= 10) {
    const spec = VERSION_SPECS_L[version]!
    const headerBytes = version < 10 ? 2 : 3
    if (bytes.length + headerBytes <= spec.dataCodewords) break
    version += 1
  }
  if (version > 10) version = 10
  const spec = VERSION_SPECS_L[version]!
  const size = spec.size

  const modules = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
  const isFunction = Array.from({ length: size }, () => Array<boolean>(size).fill(false))

  const setFunctionModule = (row: number, col: number, dark: boolean) => {
    if (row < 0 || row >= size || col < 0 || col >= size) return
    modules[row]![col] = dark
    isFunction[row]![col] = true
  }

  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6
        const inInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
        setFunctionModule(top + dr, left + dc, inOuter && (onBorder || inInner))
      }
    }
  }
  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  for (let index = 8; index < size - 8; index += 1) {
    setFunctionModule(6, index, index % 2 === 0)
    setFunctionModule(index, 6, index % 2 === 0)
  }

  const alignment = spec.alignment
  for (let i = 0; i < alignment.length; i += 1) {
    for (let j = 0; j < alignment.length; j += 1) {
      if ((i === 0 && j === 0) || (i === 0 && j === alignment.length - 1) || (i === alignment.length - 1 && j === 0)) {
        continue
      }
      const centerRow = alignment[i]!
      const centerCol = alignment[j]!
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          setFunctionModule(centerRow + dr, centerCol + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1)
        }
      }
    }
  }

  setFunctionModule(size - 8, 8, true)
  for (let index = 0; index < 9; index += 1) {
    if (!isFunction[8]![index]) isFunction[8]![index] = true
    if (!isFunction[index]![8]) isFunction[index]![8] = true
  }
  for (let index = 0; index < 8; index += 1) {
    if (!isFunction[8]![size - 1 - index]) isFunction[8]![size - 1 - index] = true
    if (!isFunction[size - 1 - index]![8]) isFunction[size - 1 - index]![8] = true
  }

  const dataCw = encodeDataCodewords(bytes.subarray(0, spec.dataCodewords - 2), version, spec)
  const fullMessage = buildFinalMessage(dataCw, spec)

  let bitIndex = 0
  const totalBits = fullMessage.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const col = right - j
        const upward = ((right + 1) & 2) === 0
        const row = upward ? size - 1 - vert : vert
        if (!isFunction[row]![col] && bitIndex < totalBits) {
          modules[row]![col] = ((fullMessage[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1) === 1
          bitIndex += 1
        }
      }
    }
  }

  const mask = 0
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      if (!isFunction[row]![col] && (row + col) % 2 === 0) {
        modules[row]![col] = !modules[row]![col]
      }
    }
  }

  const fmt = formatBitsL(mask)
  const bit = (index: number) => ((fmt >>> index) & 1) === 1
  for (let index = 0; index <= 5; index += 1) setFunctionModule(8, index, bit(index))
  setFunctionModule(8, 7, bit(6))
  setFunctionModule(8, 8, bit(7))
  setFunctionModule(7, 8, bit(8))
  for (let index = 9; index < 15; index += 1) setFunctionModule(14 - index, 8, bit(index))
  for (let index = 0; index < 8; index += 1) setFunctionModule(size - 1 - index, 8, bit(index))
  for (let index = 8; index < 15; index += 1) setFunctionModule(8, size - 15 + index, bit(index))

  return modules
}

export function renderQrSvg(value: string, label = 'HeartCode Pairing QR Code'): string {
  const matrix = encodeQrMatrix(value)
  const size = matrix.length
  const quiet = 2
  const viewBoxSize = size + quiet * 2
  let path = ''
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      if (matrix[row]![col]) path += `M${col + quiet},${row + quiet}h1v1h-1z`
    }
  }
  const safeLabel = String(label).replace(/["<>]/g, '')
  return `<svg aria-label="${safeLabel}" role="img" shape-rendering="crispEdges" viewBox="0 0 ${viewBoxSize} ${viewBoxSize}" xmlns="http://www.w3.org/2000/svg"><rect fill="#ffffff" width="${viewBoxSize}" height="${viewBoxSize}" rx="2"/><path d="${path}" fill="#111315"/></svg>`
}
