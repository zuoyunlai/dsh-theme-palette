#!/usr/bin/env node
/**
 * 宿主契约测试：插件依赖的 token 名与 DOM/CSS 钩子，在当前 DSH 构建里是否仍然存在。
 *
 * 为什么需要：这些关系没有类型或运行时保证，宿主改名不会报错，只会静默失效
 * （覆盖层照收，样式不生效，配色悄悄跳回默认）。
 *
 * **取证来源有两个**（审计 2026-10-29 P1-4）：
 *   1. `app.asar`（本机桌面端，最贴近真机；Windows 默认路径 / --asar / DSH_ASAR）；
 *   2. `node_modules/@deepseek-ai/` 里的宿主 peer 包（**CI 用这条**）。
 *
 * 0.4.0-rc.1 适配（2026-12-28）：
 *   宿主把组件 CSS 从 `dsh-web-frontend/dist/assets/index-*.css` 搬进了各客户端包的
 *   `lib/client.js`（内嵌 CSS Modules 字符串）与 `lib/client.css.js`，前端 index CSS 只剩
 *   4KB 启动样式。此前脚本只读那个 index CSS：颜色覆盖审计从 160+ 个 token 缩水到 6 个，
 *   `_markdown_` / `md-code-block` 两条断言也会因为读错产物而误红。
 *   现在：组件 CSS 汇总全部 `@deepseek-ai/<pkg>/lib/client*.js` + index CSS；
 *   devDependencies 增加 `@deepseek-ai/dsh-web-app`（它依赖全部客户端包，CI 才拿得到同样的 CSS）。
 *
 * 用法：
 *   node tools/check-host-contract.mjs
 *   node tools/check-host-contract.mjs --asar "D:/Programs/DeepSeek Harness/resources/app.asar"
 *   DSH_ASAR="D:/Programs/DeepSeek Harness/resources/app.asar" node tools/check-host-contract.mjs
 *   node tools/check-host-contract.mjs --strict     # 两个来源都拿不到时判失败（CI/发版用）
 *
 * 退出码：0 = 跑了且全过 / 78 = SKIP（两个来源都没有，非 --strict）/ 1 = 有契约失效。
 * 2026-10-28 修：原先 SKIP 走退出码 0，发版门把它当「✓ 通过」打印出来 —— 那一层其实 0 条断言。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const ai = argv.indexOf('--asar')
const STRICT = argv.includes('--strict')
const ASAR = (ai >= 0 ? argv[ai + 1]
  : (process.env.DSH_ASAR && process.env.DSH_ASAR.trim()) ? process.env.DSH_ASAR.trim()
    : 'D:/Programs/DeepSeek Harness/resources/app.asar')?.replace(/\\/g, '/')

/** 从 asar 读全部相关文本；拿到 asar 但缺文件时返回 null（要报缺失，不能静默降级）。 */
function readFromAsar(asarPath) {
  const fd = fs.openSync(asarPath, 'r')
  try {
    const head = Buffer.alloc(16)
    fs.readSync(fd, head, 0, 16, 0)
    const jsonSize = head.readUInt32LE(12)
    const jsonBuf = Buffer.alloc(jsonSize)
    fs.readSync(fd, jsonBuf, 0, jsonSize, 16)
    const header = JSON.parse(jsonBuf.toString('utf8').replace(/\0+$/, ''))
    const base = 16 + head.readUInt32LE(4)
    const files = []
    ;(function walk(node, prefix) {
      for (const [name, entry] of Object.entries(node.files || {})) {
        const p = prefix + '/' + name
        if (entry.files) walk(entry, p)
        else files.push({ path: p, offset: Number(entry.offset), size: Number(entry.size) })
      }
    })(header, '')
    const read = (f) => {
      const buf = Buffer.alloc(f.size)
      fs.readSync(fd, buf, 0, f.size, base + f.offset)
      return buf.toString('utf8')
    }
    const findOne = (re) => files.find((f) => re.test(f.path) && !f.path.includes('/.pnpm/'))
    const pick = (re) => { const f = findOne(re); return f ? read(f) : null }
    // 0.4.0 起组件 CSS 分散在各客户端包的 lib/client.js（CSS Modules 字符串）与 lib/client.css.js
    const cssSources = []
    for (const f of files) {
      if (f.path.includes('/.pnpm/')) continue
      if (!Number.isFinite(f.size) || !Number.isFinite(f.offset) || f.size > 8 * 1024 * 1024) continue
      if (/\/dsh\/node_modules\/@deepseek-ai\/[^/]+\/lib\/client(\.css)?\.js$/.test(f.path)
        || /\/dsh-web-frontend\/dist\/assets\/index-.*\.css$/.test(f.path)) {
        cssSources.push({ path: f.path, text: read(f) })
      }
    }
    return {
      source: 'asar:' + asarPath,
      theme: pick(/dsh-client-ui-theme\/lib\/client\.js$/),
      layout: pick(/dsh-client-ui-layout\/lib\/client\.js$/),
      cssSources,
    }
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * 从 node_modules 的宿主 peer 包取证（CI 路径）。
 * 0.4.0 起宿主把组件拆成各 `@deepseek-ai/dsh-client-*` 动态包，CSS 随包分发；
 * `@deepseek-ai/dsh-web-app` 是聚合 bundle，devDependencies 里带上它，
 * `npm install` 后这些包会平铺在 `node_modules/@deepseek-ai/` 下。
 */
function readFromNodeModules() {
  const nm = path.join(root, 'node_modules', '@deepseek-ai')
  if (!fs.existsSync(nm)) return null
  const readIf = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null)
  const theme = readIf(path.join(nm, 'dsh-client-ui-theme', 'lib', 'client.js'))
  const layout = readIf(path.join(nm, 'dsh-client-ui-layout', 'lib', 'client.js'))
  const cssSources = []
  for (const name of fs.readdirSync(nm)) {
    if (name.startsWith('.')) continue
    const lib = path.join(nm, name, 'lib')
    if (!fs.existsSync(lib)) continue
    for (const file of ['client.js', 'client.css.js']) {
      const p = path.join(lib, file)
      const text = readIf(p)
      if (text !== null) cssSources.push({ path: `node_modules/@deepseek-ai/${name}/lib/${file}`, text })
    }
  }
  const assetsDir = path.join(nm, 'dsh-web-frontend', 'dist', 'assets')
  if (fs.existsSync(assetsDir)) {
    for (const f of fs.readdirSync(assetsDir)) {
      if (/^index-.*\.css$/.test(f)) {
        cssSources.push({ path: `node_modules/@deepseek-ai/dsh-web-frontend/dist/assets/${f}`, text: fs.readFileSync(path.join(assetsDir, f), 'utf8') })
      }
    }
  }
  if (!theme && !layout && cssSources.length === 0) return null
  return { source: 'node_modules/@deepseek-ai（宿主 peer 包）', theme, layout, cssSources }
}

const texts = fs.existsSync(ASAR) ? readFromAsar(ASAR) : readFromNodeModules()
if (!texts) {
  console.log('SKIP: 既拿不到宿主 asar（' + ASAR + '），也没有 node_modules 里的宿主 peer 包')
  if (STRICT) {
    console.error('  ✗ --strict：两个来源都没有，契约检查无法执行（CI 上请先 npm install）')
    process.exit(1)
  }
  process.exit(78)
}
console.log('取证来源：' + texts.source + '（CSS 源 ' + texts.cssSources.length + ' 个）')

/** 取 body 级 token 声明：先收集 body{...}（含 html[data-platform=darwin] body 覆盖）与
 *  body[data-ds-dark-theme]{...} 两个大块；宿主 0.4.0 的 token 表在 ui-theme/lib/client.js 里，
 *  块体可达 20KB+（旧脚本 [^}]* 的写法没问题，这里用括号配平更稳）。 */
function collectTokenBlocks(text, tail) {
  const blocks = []
  let idx = 0
  while ((idx = text.indexOf(tail, idx)) >= 0) {
    const prev = idx > 0 ? text[idx - 1] : ''
    const next = text[idx + tail.length]
    if (/[A-Za-z0-9_-]/.test(prev) || next !== '{') { idx += tail.length; continue }
    let depth = 0
    let j = idx + tail.length
    for (; j < text.length; j++) {
      if (text[j] === '{') depth++
      else if (text[j] === '}') { depth--; if (depth === 0) { j++; break } }
    }
    blocks.push(text.slice(idx + tail.length + 1, j - 1))
    idx = j
  }
  return blocks
}
function tokenMapFromTheme(text) {
  const light = new Map()
  const dark = new Map()
  const parse = (block, map) => {
    for (const d of block.split(';')) {
      const t = d.trim()
      if (!t.startsWith('--')) continue
      const i = t.indexOf(':')
      if (i < 0) continue
      const name = t.slice(0, i).trim()
      if (!/^--dsw-(alias|static|specific)-/.test(name)) continue
      if (!map.has(name)) map.set(name, t.slice(i + 1).trim())
    }
  }
  for (const b of collectTokenBlocks(text, 'body')) parse(b, light)
  for (const b of collectTokenBlocks(text, 'body[data-ds-dark-theme]')) parse(b, dark)
  return { light, dark }
}

let failed = 0
const check = (ok, msg) => { if (ok) console.log('  ✓ ' + msg); else { failed++; console.log('  ✗ ' + msg) } }

// ---- 2. ui-theme：插件依赖的 token 名与画布链 ----
if (!texts.theme) { console.log('  ✗ 找不到 ui-theme/lib/client.js'); failed++ }
else {
  const text = texts.theme
  const tokens = [
    '--dsw-alias-link',
    '--dsw-alias-label-caption',
    '--dsw-alias-button-info-fill',
    '--dsw-specific-sidebar-fill',
    '--dsw-static-neutral-bluish-800',
    '--dsw-static-deepseek-500',
    '--dsw-alias-markdown-code-block',
    '--dsw-specific-menu',
    '--dsw-alias-brand-primary-new-colorprimary-new-color',
    '--dsw-alias-file-diff-added-bg',
  ]
  for (const name of tokens) check(text.includes(name), 'ui-theme 仍有 ' + name)
  // 可见性探针（2026-10-28 P0-C）依赖这条链：body 的背景色走 --dsw-alias-bg-base，
  // 而 alias-bg-base 指向色阶 00（浅）/ 950（深）—— 也就是说「body 实际背景色」一定经过我们覆盖的色阶。
  // 宿主若改名或改画布来源，插件的可见性判据就会一直失配（假警报）。
  check(/--dsw-alias-bg-base:\s*var\(--dsw-static-neutral-bluish-00\)/.test(text), '画布底色走 --dsw-static-neutral-bluish-00（浅色）')
  check(/--dsw-alias-bg-base:\s*var\(--dsw-static-neutral-bluish-950\)/.test(text), '画布底色走 --dsw-static-neutral-bluish-950（深色）')
  check(/background-color:\s*var\(--dsw-alias-bg-base\)/.test(text), 'body 背景色取自 --dsw-alias-bg-base')
}

// ---- 3. ui-layout：presenter 把 snapshot token 写入 body 并清理 ----
if (!texts.layout) { console.log('  ✗ 找不到 ui-layout/lib/client.js'); failed++ }
else {
  // Structural evidence only: match the token loop, not an unrelated font write.
  const compact = texts.layout.replace(/\s+/g, '')
  const writeLoop = /for\(const\[name,value\]ofObject\.entries\(snapshot\.active\.tokens\)\)\{body\.style\.setProperty\(name,value\);?this\.appliedTokens\.push\(name\)/
  const clearLoop = /for\(constnameofthis\.appliedTokens\)\{?body\.style\.removeProperty\(name\);?\}?this\.appliedTokens=\[\];?/
  const writeAt = compact.search(writeLoop)
  const clearAt = compact.search(clearLoop)
  check(writeAt >= 0, 'presenter 源码：快照 token 写入 body 并登记')
  check(clearAt >= 0 && writeAt > clearAt, 'presenter 源码：先清理旧 token，再写入快照')
  if (argv.includes('--test-presenter-controls') && writeAt >= 0 && clearAt >= 0) {
    const brokenWrite = compact.replace(writeLoop, '')
    check(!writeLoop.test(brokenWrite), '负对照：移除写入循环后检测失败')
    const brokenClear = compact.slice(0, writeAt).replace(clearLoop, '')
    check(!clearLoop.test(brokenClear), '负对照：移除重写前的清除循环后检测失败')
  }
  // 右栏底色 1.9.10 起不再接管（宿主面板是整高透明覆盖层，染色要么看不见、要么盖住主栏），
  // 所以这里也不再用 data-sidebar-right-panel 做契约 —— 依赖消失，断言一并撤除。
}

const allCss = texts.cssSources.map((s) => s.text).join('\n')
const themeText = texts.theme || ''

// ---- 4. DOM / CSS 钩子：插件注入的补丁样式能命中宿主当前构建 ----
check(/_markdown_/.test(allCss) || /["'`][A-Za-z0-9$_-]*_markdown["'`]/.test(allCss),
  '构建产物仍含 Markdown 容器模块类名（_markdown_<hash>_<n> 或 <hash>_markdown）')
check(allCss.includes('md-code-block'), '构建产物仍含 md-code-block 类名')
{
  // 0.2.x：SegmentedControl 的 tab 带 _segment 类 + aria-checked；
  // 0.4.0+：role="tablist"（内联 style 带 --dsh-segment-count）+ 独立 span[aria-hidden] 指示器 + tab aria-selected。
  const segLegacy = /_segment/.test(allCss) && /aria-checked/.test(allCss)
  const segCurrent = /_indicator/.test(allCss) && /aria-selected/.test(allCss) && /--dsh-segment-count/.test(allCss)
  check(segLegacy || segCurrent,
    '分段控件仍提供插件补丁可命中的结构（_segment+aria-checked 或 _indicator+aria-selected+--dsh-segment-count）')
  check(/--dsw-alias-hovercard-bg:/.test(themeText) || /--dsw-hovercard-bg:/.test(themeText),
    '宿主悬停卡底色 token 仍存在（--dsw-alias-hovercard-bg 新名或 --dsw-hovercard-bg 旧名）')
}

// ---- 5. 表面别名映射：宿主把别名声成 var(--dsw-static-neutral-bluish-NN)，插件必须逐条对上 ----
// 2026-10-29：左侧会话行的悬停卡拿到的仍是宿主原始色阶（#2c2c2e），因为插件只覆盖色阶、
// 指望 var 链生效。插件改成把这些别名直接写成色阶值后，**映射必须与宿主一致**，
// 否则会出现「层 1 用了层 2 的档」这种静默错色。这里从宿主真实构建里解出映射并对表。
if (texts.theme) {
  const grabBlock = (sel) => {
    const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp('(?:^|[};"])' + esc + '\\{([^}]*)\\}', 'g')
    let acc = ''
    let m
    while ((m = re.exec(texts.theme))) acc += ';' + m[1]
    return acc
  }
  const lightCss = grabBlock('body')
  const darkCss = grabBlock('body[data-ds-dark-theme]')
  const stepOf = (css, name) => {
    const m = new RegExp(name.replace(/[-]/g, '\\-') + ':var\\(--dsw-static-neutral-bluish-(\\d+)\\)').exec(css)
    return m ? m[1] : null
  }
  // 插件侧的期望表：从 client.js 的 dev 钩子取（与生产同一份表）
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  let expected = null
  try {
    const src = fs.readFileSync(path.join(repoRoot, 'client.js'), 'utf8')
    const win = {
      __ModuleLoader__: { load: (d) => { globalThis.__def = d } },
      __DSH_THEME_PALETTE_DEV__: (api) => { globalThis.__api = api },
      __DSH_THEME_PALETTE_DEV_REQUEST__: true,
    }
    new Function('window', 'localStorage', 'document', 'navigator', src)(
      win,
      { getItem: () => null, setItem: () => {} },
      { documentElement: { lang: 'zh' } },
      { language: 'zh' },
    )
    globalThis.__def.factory(() => ({ createElement: () => null, useState: (v) => [v, () => {}], useSyncExternalStore: () => 'mono' }))
    expected = globalThis.__api.SURFACE_ALIAS_STEPS
  } catch (err) {
    console.log('  ! 读不到 client.js 的 SURFACE_ALIAS_STEPS，跳过别名映射核对：' + (err && err.message))
  }
  if (STRICT) check(Boolean(expected && Object.keys(expected).length), '别名期望表非空')
  if (expected) {
    let drift = 0
    let sample = ''
    for (const [name, steps] of Object.entries(expected)) {
      const hostLight = stepOf(lightCss, name)
      const hostDark = stepOf(darkCss, name)
      if (hostLight !== steps.light || hostDark !== steps.dark) {
        drift++
        sample = `${name}：宿主 ${hostLight}/${hostDark} vs 插件 ${steps.light}/${steps.dark}`
      }
    }
    check(drift === 0, `表面别名映射与宿主一致（${Object.keys(expected).length} 条，漂移 ${drift}${sample ? '：' + sample : ''}）`)
  }
}

/**
 * 颜色覆盖守卫（2026-10-30 / 0.4.0 重写）：
 * 组件构建 CSS 实际 `var()` 消费的颜色 token，必须要么被插件**声明**，要么其 `var()` 链
 * 最终落到插件声明过的 token 上，要么在允许的例外里。
 *
 * 为什么需要：宿主 token 表有 400+ 个名字，插件只声明 200 来个，靠肉眼看不出差集。真实缺陷
 * 就是这么漏的 —— 红/绿/琥珀三族语义色阶从没被重建，于是「步骤点 / data-tone 标签 /
 * 文件 diff 的 +− 行 / 危险悬停 / 无效输入边框」在自定义配色下一直是宿主原色。
 *
 * 判定：`var()` 链在宿主自己的 body / body[data-ds-dark-theme] token 表（含 onboarding、
 * darwin sidebar 等附加 body 块）里展开 —— 插件把 override 层写成 body 的内联自定义属性，
 * 所以链条末尾一旦是插件声明的 token，实际渲染值就跟着配色走。
 */
function auditColourCoverage(texts, api) {
  if (!texts.theme || !texts.cssSources.length || !api) return
  if (argv.includes('--json-tree-css')) {
    for (const src of texts.cssSources) {
      const rules = src.text.match(/[^{}]+\{[^{}]*var\(\s*--(?:dsw-alias-)?json-tree-[^{}]*\}/g) || []
      for (const rule of rules) console.log('JSON_TREE_CSS ' + rule.trim())
    }
  }
  const declared = new Set()
  for (const scheme of api.SCHEMES) {
    for (const hc of [false, true]) {
      let tokens
      try { tokens = api.buildTokens(scheme, 'deep', 'tinted', 'tinted', 'accent', 'on', hc) } catch { continue }
      for (const name of Object.keys(tokens)) declared.add(name)
    }
  }
  const { light, dark } = tokenMapFromTheme(texts.theme)
  if (argv.includes('--json-tree-css')) {
    const pairs = api.buildTokens(api.SCHEMES.find(s => s.id === 'warm'), 'deep', 'tinted', 'tinted', 'accent', 'on', false)
    for (const [mode, map] of [['light', light], ['dark', dark]]) {
      const vars = Object.fromEntries([...map].filter(([k]) => k.startsWith('--dsw-alias-json-tree-')))
      vars['--dsw-alias-bg-layer-1'] = pairs['--dsw-alias-bg-layer-1'][mode]
      console.log('TREE_INPUT ' + JSON.stringify({ mode, vars }))
    }
  }
  // 宿主只在使用处给值的 token（焦点环由 [data-input-modality] 规则逐元素下发，兜底走
  // --dsw-alias-state-business-primary，已覆盖）
  // onboarding-accent：宿主只在浅色 body 定义（字面量 #3964fe），深色 body 不声明；
  // 它是首次引导页的装饰色，不在本插件 200 个声明 token 的范围内（浅色已按字面量放行）。
  const ALLOW_UNDEFINED = new Set(['--dsw-focus-ring-color', '--dsw-alias-onboarding-accent'])
  // 宿主写成字面量、任何 token 覆盖都碰不到的面：遮罩/透明分隔线/首次引导页/旧悬停卡
  // （悬停卡由 host-patch.css 用 !important 接回配色，见 check-audit 第 28 组）
  const ALLOW_LITERAL = new Set([
    '--dsw-alias-bg-mask-1', '--dsw-alias-bg-mask-2', '--dsw-alias-bg-mask-3', '--dsw-alias-bg-mask-photo',
    '--dsw-alias-border-inverted', '--dsw-alias-border-inverted2',
    '--dsw-alias-onboarding-accent', '--dsw-alias-onboarding-secondary-fill',
    '--dsw-hovercard-bg',
  ])
  const COLORISH = /^--dsw-(alias|static|specific)-/
  // 消费方 = 所有客户端包 CSS（ui-theme 自身只作为 token 表，不计入消费方，避免把定义里的 var 引用当消费）
  const usedSet = new Set()
  for (const src of texts.cssSources) {
    if (/dsh-client-ui-theme\/lib\/client\.js$/.test(src.path)) continue
    for (const m of src.text.matchAll(/var\(\s*(--[a-z0-9-]+)/g)) {
      if (COLORISH.test(m[1])) usedSet.add(m[1])
    }
  }
  const used = [...usedSet]

  const classify = (name, mode, seen = new Set()) => {
    if (declared.has(name)) return 'covered'
    if (seen.has(name)) return 'cycle'
    seen.add(name)
    const map = mode === 'dark' ? dark : light
    const value = map.get(name)
    if (value === undefined) return 'undefined'
    const refs = [...value.matchAll(/var\(\s*(--[a-z0-9-]+)/g)].map((m) => m[1])
    if (refs.length === 0) return /#|rgb|hsl|color-mix/.test(value) ? 'literal' : 'undefined'
    const kinds = refs.map((ref) => classify(ref, mode, new Set(seen)))
    if (kinds.every((k) => k === 'covered')) return 'indirect'
    if (kinds.includes('cycle')) return 'cycle'
    if (kinds.includes('literal')) return 'literal'
    if (kinds.includes('undefined')) return 'undefined'
    return 'indirect'
  }

  if (STRICT) check(used.length > 0 && declared.size > 0, '消费集与声明集非空')
  if (STRICT) check(used.length >= 50, `组件 CSS 取源完整（消费 ${used.length} 个 token；0.4.0 的组件 CSS 在各包 lib/client*.js）`)
  const counts = { covered: 0, indirect: 0, exception: 0 }
  const leaks = []
  for (const name of used) {
    const modes = [classify(name, 'light'), classify(name, 'dark')]
    for (const [i, kind] of modes.entries()) {
      const mode = i === 0 ? 'light' : 'dark'
      if (kind === 'covered' || kind === 'indirect') { counts[kind]++; continue }
      if ((kind === 'literal' && ALLOW_LITERAL.has(name)) || (kind === 'undefined' && ALLOW_UNDEFINED.has(name))) {
        counts.exception++
        continue
      }
      leaks.push(`${name}（${mode}: ${kind}）`)
    }
  }
  console.log('  token×模式: ' + JSON.stringify({ total: used.length * 2, ...counts, unresolved: leaks.length }))
  check(leaks.length === 0,
    `构建 CSS 消费的 ${used.length} 个颜色 token：检查未批准的例外`
    + (leaks.length ? `：漏 ${leaks.length} 处 → ${[...new Set(leaks)].join('、')}` : ''))
}

if (typeof globalThis.__api === 'object' && globalThis.__api) auditColourCoverage(texts, globalThis.__api)
else check(!STRICT, '无法取得 dev 钩子，颜色覆盖未验证')

console.log(failed === 0 ? '\n契约检查通过' : `\n${failed} 项契约失效`)
process.exit(failed === 0 ? 0 : 1)
