// Pure JS font coverage & subsetting engine for font-subset (dsh-font-subset).
// font_coverage parses cmap tables with zero dependencies; font_subset loads subset-font lazily.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const expandHome = (p) => String(p).replace(/^~/, process.env.USERPROFILE ?? os.homedir())

function readTableDirectory(buf) {
  if (buf.length < 12) return null
  const version = buf.readUInt32BE(0)
  if (version !== 0x00010000 && version !== 0x74727565 && buf.toString('latin1', 0, 4) !== 'OTTO') {
    return null
  }
  const numTables = buf.readUInt16BE(4)
  if (12 + numTables * 16 > buf.length) return null
  const tables = new Map()
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16
    const tag = buf.toString('latin1', rec, rec + 4)
    tables.set(tag, { offset: buf.readUInt32BE(rec + 8), length: buf.readUInt32BE(rec + 12) })
  }
  return tables
}

export function readCodePointRanges(buf) {
  const table = readTableDirectory(buf)?.get('cmap')
  if (!table || table.length < 4 || table.offset + table.length > buf.length) return null
  const cmap = table.offset
  const cmapEnd = cmap + table.length
  const numSub = buf.readUInt16BE(cmap + 2)
  if (cmap + 4 + numSub * 8 > cmapEnd) return null
  let best = null
  for (let i = 0; i < numSub; i++) {
    const rec = cmap + 4 + i * 8
    const platform = buf.readUInt16BE(rec)
    const encoding = buf.readUInt16BE(rec + 2)
    // Only a Unicode mapping can prove that a Unicode character has a glyph.
    if (platform !== 0 && !(platform === 3 && (encoding === 1 || encoding === 10))) continue
    const sub = cmap + buf.readUInt32BE(rec + 4)
    if (sub + 2 > cmapEnd) return null
    const format = buf.readUInt16BE(sub)
    const rank = format === 12 ? 2 : format === 4 ? 1 : 0
    if (rank && (!best || rank > best.rank)) best = { sub, format, rank }
  }
  if (!best) return null

  const ranges = []
  const add = (start, end) => {
    if (start > end) return
    const last = ranges[ranges.length - 1]
    if (last && last[1] + 1 === start) last[1] = end
    else ranges.push([start, end])
  }
  const sub = best.sub
  if (best.format === 12) {
    if (sub + 16 > cmapEnd) return null
    const length = buf.readUInt32BE(sub + 4)
    const count = buf.readUInt32BE(sub + 12)
    if (length < 16 || sub + length > cmapEnd || count > (length - 16) / 12) return null
    let prev = -1
    for (let i = 0; i < count; i++) {
      const g = sub + 16 + i * 12
      const start = buf.readUInt32BE(g), end = buf.readUInt32BE(g + 4), glyph = buf.readUInt32BE(g + 8)
      if (start <= prev || end < start || end > 0x10ffff || glyph + end - start > 0xffff) return null
      // Glyph ID zero is .notdef, not coverage.
      add(glyph === 0 ? start + 1 : start, end)
      prev = end
    }
  } else {
    if (sub + 14 > cmapEnd) return null
    const length = buf.readUInt16BE(sub + 2), segCountX2 = buf.readUInt16BE(sub + 6)
    if (segCountX2 === 0 || segCountX2 % 2 || length < 16 + 4 * segCountX2 || sub + length > cmapEnd) return null
    const segCount = segCountX2 / 2
    const endBase = sub + 14, startBase = endBase + segCountX2 + 2
    const deltaBase = startBase + segCountX2, rangeBase = deltaBase + segCountX2
    const glyphBase = rangeBase + segCountX2, subEnd = sub + length
    let prev = -1
    for (let i = 0; i < segCount; i++) {
      const end = buf.readUInt16BE(endBase + i * 2), start = buf.readUInt16BE(startBase + i * 2)
      if (start <= prev || end < start) return null
      prev = end
      if (start === 0xffff && end === 0xffff) continue
      const delta = buf.readInt16BE(deltaBase + i * 2)
      const rangeOffset = buf.readUInt16BE(rangeBase + i * 2)
      if (rangeOffset % 2) return null
      for (let cp = start; cp <= end; cp++) {
        let glyph
        if (rangeOffset === 0) glyph = (cp + delta) & 0xffff
        else {
          const address = rangeBase + i * 2 + rangeOffset + (cp - start) * 2
          if (address < glyphBase || address + 2 > subEnd) return null
          const rawGlyph = buf.readUInt16BE(address)
          glyph = rawGlyph === 0 ? 0 : (rawGlyph + delta) & 0xffff
        }
        if (glyph !== 0) add(cp, cp)
      }
    }
  }
  return ranges
}

function rangeHas(ranges, cp) {
  let lo = 0
  let hi = ranges.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const [s, e] = ranges[mid]
    if (cp < s) hi = mid - 1
    else if (cp > e) lo = mid + 1
    else return true
  }
  return false
}

const TEXT_EXT = new Set(['.html', '.htm', '.vue', '.jsx', '.tsx', '.js', '.ts', '.mjs', '.cjs', '.css', '.json', '.md', '.txt', '.svelte', '.astro'])

function harvest(target, out, seen, budget) {
  let st
  try { st = fs.statSync(target) } catch { return }
  if (st.isDirectory()) {
    for (const e of fs.readdirSync(target, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue
      if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist') continue
      harvest(path.join(target, e.name), out, seen, budget)
      if (out.size > budget) return
    }
    return
  }
  if (!TEXT_EXT.has(path.extname(target).toLowerCase())) return
  if (st.size > 4 * 1024 * 1024) return
  let real
  try { real = fs.realpathSync(target) } catch { return }
  if (seen.has(real)) return
  seen.add(real)
  const text = fs.readFileSync(target, 'utf8')
  for (const ch of text) out.add(ch)
}

function fmtSize(n) {
  if (n < 1024) return `${n} B`
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1048576).toFixed(2)} MB`
}

function pct(before, after) {
  if (!before) return '—'
  const saved = (1 - after / before) * 100
  const digits = Math.abs(saved) >= 99 ? 2 : 1
  return `${saved >= 0 ? '-' : '+'}${Math.abs(saved).toFixed(digits)}%`
}

export function resolveFont(raw) {
  if (!raw) return { error: 'ERROR: font is required.' }
  const p = path.resolve(expandHome(raw))
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return { error: `ERROR: 字体文件不存在: ${p}` }
  return { p }
}

export function gatherText(args, config = {}) {
  const chars = new Set()
  const sources = []
  if (args.text) {
    for (const ch of String(args.text)) chars.add(ch)
    sources.push(`text（${[...new Set(String(args.text))].length} 个不同字符）`)
  }
  if (args.textFile) {
    const p = path.resolve(expandHome(args.textFile))
    if (fs.existsSync(p)) {
      for (const ch of fs.readFileSync(p, 'utf8')) chars.add(ch)
      sources.push(`${path.basename(p)}`)
    }
  }
  if (args.paths) {
    const list = Array.isArray(args.paths) ? args.paths : [args.paths]
    const seen = new Set()
    for (const raw of list) {
      const p = path.resolve(expandHome(raw))
      if (!fs.existsSync(p)) continue
      harvest(p, chars, seen, config.maxChars ?? 20000)
      sources.push(path.basename(p))
    }
  }
  return { chars: [...chars], sources }
}

const TARGET_FORMATS = new Map([
  ['woff2', 'woff2'],
  ['woff', 'woff'],
  ['ttf', 'truetype'],
])
const FORMAT_NAMES = [...TARGET_FORMATS.keys()]

export function resolveFormats(raw) {
  if (raw === undefined || raw === null) raw = ['woff2']
  if (!Array.isArray(raw)) {
    return { error: `ERROR: formats 必须是数组，例如 ["woff2", "ttf"]；收到的是 ${typeof raw}。` }
  }
  if (raw.length === 0) {
    return { error: `ERROR: 没有指定格式（formats 是空数组）。给至少一个：${FORMAT_NAMES.join(' / ')}。` }
  }
  const formats = []
  const bad = []
  for (const item of raw) {
    const name = String(item).toLowerCase()
    const targetFormat = TARGET_FORMATS.get(name)
    if (!targetFormat) bad.push(name)
    else formats.push({ name, targetFormat })
  }
  if (bad.length) return { error: `ERROR: 不支持的格式 ${bad.join(', ')}（只支持 ${FORMAT_NAMES.join(' / ')}）` }
  return { formats }
}

export function coverageReport(fontPath, fontBuf, chars) {
  const ext = path.extname(fontPath).toLowerCase()
  const ranges = readCodePointRanges(fontBuf)
  if (!ranges) {
    return {
      known: false,
      text:
        ext === '.woff' || ext === '.woff2'
          ? '这是压缩包装的字体，无法直接读 cmap。缺字检查需要 .ttf / .otf 原件。'
          : '字体结构无法识别（可能不是 TrueType/OpenType），无法判定缺字。',
      missing: [],
    }
  }
  const visible = chars.filter((ch) => ch.codePointAt(0) >= 0x20)
  const missing = visible.filter((ch) => !rangeHas(ranges, ch.codePointAt(0)))
  return { known: true, missing, ranges: ranges.length, checked: visible.length }
}

export function runCoverage(args) {
  const font = resolveFont(args.font)
  if (font.error) return font.error
  const { chars, sources } = gatherText(args, { maxChars: 20000 })
  if (chars.length === 0) return 'ERROR: 没有可检查的字符。给 text / textFile / paths 之一。'

  const buf = fs.readFileSync(font.p)
  const cov = coverageReport(font.p, buf, chars)
  const lines = [`font_coverage ${path.basename(font.p)}`, `${chars.length} 个不同字符 · 来源 ${sources.join(' + ')}`, '']
  if (!cov.known) {
    lines.push(`  ${cov.text}`)
    return lines.join('\n')
  }
  if (cov.missing.length === 0) {
    lines.push('  全部覆盖 ✅')
  } else {
    lines.push(`  缺 ${cov.missing.length} 个（${((cov.missing.length / Math.max(1, cov.checked)) * 100).toFixed(1)}%）：`)
    lines.push(`    ${cov.missing.slice(0, 120).join(' ')}`)
    if (cov.missing.length > 120) lines.push(`    … 另 ${cov.missing.length - 120} 个`)
  }
  return lines.join('\n')
}

export async function runSubset(args, config = {}, subsetFn = null) {
  const font = resolveFont(args.font)
  if (font.error) return font.error
  const { chars, sources } = gatherText(args, config)
  if (chars.length === 0) return 'ERROR: 没有可裁剪的字符。给 text / textFile / paths 之一。'
  const maxChars = config.maxChars ?? 20000
  if (chars.length > maxChars) {
    return `ERROR: 不同字符数 ${chars.length} 超过上限 ${maxChars}。字符太多时子集化收益消失，请确认输入。`
  }

  const fmt = resolveFormats(args.formats ?? config.formats)
  if (fmt.error) return fmt.error

  let subsetFont = subsetFn
  if (!subsetFont) {
    try {
      subsetFont = (await import('subset-font')).default
    } catch (e) {
      return `ERROR: 缺少依赖 subset-font（${e.message}）。请先运行 npm install / pnpm install。`
    }
  }

  const fontBuf = fs.readFileSync(font.p)
  const cov = coverageReport(font.p, fontBuf, chars)

  const nonEmpty = [args.outDir, config.outputDir].find((v) => v !== undefined && v !== null && String(v).trim() !== '')
  const outDir = path.resolve(expandHome(nonEmpty ?? path.join(process.cwd(), 'font-subsets')))
  const base = path.basename(font.p, path.extname(font.p))

  if (!args.dryRun) {
    const sourceReal = fs.realpathSync(font.p)
    const sourceStat = fs.statSync(sourceReal)
    for (const format of fmt.formats) {
      const target = path.join(outDir, base + '.' + format.name)
      if (!fs.existsSync(target)) continue
      const targetStat = fs.statSync(target)
      if (fs.realpathSync(target) === sourceReal
          || (sourceStat.ino !== 0 && targetStat.dev === sourceStat.dev && targetStat.ino === sourceStat.ino)) {
        return 'ERROR: 输出文件与源字体相同，请选择其他输出目录，原字体未修改。'
      }
    }
  }

  const lines = [
    `font_subset ${font.p}`,
    `原文 ${fmtSize(fontBuf.length)} · 不同字符 ${chars.length} · 来源 ${sources.join(' + ') || '(未注明)'}`,
    '',
  ]

  const results = []
  for (const format of fmt.formats) {
    let out
    try {
      out = await subsetFont(fontBuf, chars.join(''), { targetFormat: format.targetFormat })
    } catch (e) {
      lines.push(`  ✗ ${format.name}: ${e.message}`)
      continue
    }
    results.push({ format: format.name, size: out.length, buf: out })
  }

  if (results.length === 0) return lines.concat(['', '所有格式都失败，未写出任何文件。']).join('\n')

  lines.push('## 体积')
  for (const r of results) {
    lines.push(`  ${r.format.padEnd(6)} ${fmtSize(r.size).padStart(10)}  ${pct(fontBuf.length, r.size).padStart(8)}`)
  }
  lines.push('')

  if (!args.dryRun) {
    fs.mkdirSync(outDir, { recursive: true })
    for (const r of results) {
      const target = path.join(outDir, `${base}.${r.format}`)
      fs.writeFileSync(target, r.buf)
      lines.push(`  写出 ${target}`)
    }
    lines.push('')
  } else {
    lines.push(`  dry run：将写到 ${outDir}，未改动任何文件。`)
    lines.push('')
  }

  lines.push('## 缺字')
  if (!cov.known) {
    lines.push(`  ${cov.text}`)
  } else if (cov.missing.length === 0) {
    lines.push(`  无 ✅ 这 ${cov.checked} 个可见字符字体里都有（cmap 分 ${cov.ranges} 段）`)
  } else {
    lines.push(`  ${cov.missing.length} 个字符字体里没有，取子集后它们会丢：`)
    lines.push(`    ${cov.missing.slice(0, 80).join(' ')}`)
    if (cov.missing.length > 80) lines.push(`    … 另 ${cov.missing.length - 80} 个`)
    lines.push('')
    lines.push('  这些字在页面上会显示成豆腐块。要么换字体，要么为它们指定 fallback 字体。')
  }

  return lines.join('\n')
}
