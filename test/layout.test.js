import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Config } from '../index.js'
import { DEFAULTS, BOUNDS, CONFIG_SCHEMA, normalizeConfig } from '../src/config.js'

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = file => fs.readFileSync(path.join(dir, file), 'utf8')

test('package manifest names an installable, dependency-free ESM bundle', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.name, '@local/dsh-codex-memory')
  assert.equal(pkg.private, true)
  assert.equal(pkg.type, 'module')
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/)
  assert.equal(pkg.engines.dsh, '^0.4.0-rc.1')
  assert.equal(pkg.exports['.'], './index.js')
  assert.deepEqual(pkg.dsh.bundle, { patch: './cordis.patch.yml' })
  assert.equal(pkg.dependencies, undefined)
  assert.equal(pkg.peerDependencies, undefined)
  for (const script of ['test', 'test:unit', 'test:host', 'test:layout']) assert.equal(typeof pkg.scripts[script], 'string', script)
  assert.match(pkg.scripts['test:unit'], /test\/memory\.test\.js/)
  assert.match(pkg.scripts['test:unit'], /test\/engine\.test\.js/)
  assert.match(pkg.scripts['test:unit'], /test\/plugin\.test\.js/)
  assert.match(pkg.scripts['test:host'], /test\/host\.test\.js/)
  assert.match(pkg.scripts['test:layout'], /test\/layout\.test\.js/)

  // Only runtime files are packed. Research notes, tests and package metadata must not leak into the bundle.
  for (const required of ['index.js', 'src', 'README.md', 'cordis.patch.yml', 'locale', 'docs', 'icon.svg', 'LICENSE']) assert.ok(pkg.files.includes(required), required)
  for (const required of ['index.js', 'src/config.js', 'src/pathing.js', 'src/sanitize.js', 'src/store.js', 'src/ledger.js', 'src/engine.js', 'cordis.patch.yml', 'README.md', 'icon.svg', 'LICENSE', 'locale/en.json', 'locale/zh.json', 'docs/DETAIL.md', 'docs/DETAIL.zh.md', 'docs/preview.svg']) {
    assert.ok(fs.statSync(path.join(dir, required)).isFile(), required)
  }
  assert.ok(fs.statSync(path.join(dir, 'src')).isDirectory())
  assert.ok(fs.statSync(path.join(dir, 'locale')).isDirectory())
  assert.ok(fs.statSync(path.join(dir, 'docs')).isDirectory())
  assert.equal(typeof pkg.exports['./locale/*.json'], 'string')
  assert.equal(pkg.exports['./icon'], './icon.svg')
  assert.equal(pkg.exports['./package.json'], './package.json')
  assert.equal(pkg.license, 'MIT')
  for (const forbidden of ['test', 'tools', 'package-lock.json', 'node_modules']) {
    assert.ok(!pkg.files.some(entry => entry === forbidden || entry.startsWith(forbidden + '/')), forbidden)
  }
})

test('standard schema exposes every default and rejects invalid configuration', () => {
  assert.equal(Config['~standard'].version, 1)
  assert.equal(typeof Config['~standard'].vendor, 'string')
  assert.deepEqual(Config['~standard'].validate({}).value, DEFAULTS)
  assert.deepEqual(Config['~standard'].validate(undefined).value, DEFAULTS)
  assert.deepEqual(normalizeConfig({}), DEFAULTS)

  const cases = [
    [{ unknown_field: true }, /unknown_config_field/],
    [{ enabled: 'yes' }, /invalid_config_enabled/],
    [{ max_entries: 0 }, /out_of_range_max_entries/],
    [{ max_retries: 2 }, /out_of_range_max_retries/],
    [{ min_idle_minutes: 1.5 }, /out_of_range_min_idle_minutes/],
    [{ profile: '../escape' }, /invalid_profile/],
    [{ phase1_model: 'provider-only' }, /invalid_model_route_phase1_model/],
    [{ phase2_model: 'a/b/../c' }, /invalid_model_route_phase2_model/],
    [{ memories_root: 'bad\u0000path' }, /invalid_memories_root/],
    [[], /invalid_config/],
  ]
  for (const [input, message] of cases) {
    const result = Config['~standard'].validate(input)
    assert.ok(Array.isArray(result.issues) && result.issues.length > 0, JSON.stringify(input))
    assert.match(result.issues[0].message, message)
  }
})

test('inspectable schema mirrors defaults and bounds, and the bundle patch points at this package', () => {
  assert.equal(CONFIG_SCHEMA.type, 'object')
  assert.equal(CONFIG_SCHEMA.additionalProperties, false)
  assert.deepEqual(Object.keys(CONFIG_SCHEMA.properties).sort(), Object.keys(DEFAULTS).sort())
  for (const [key, [minimum, maximum]] of Object.entries(BOUNDS)) {
    const property = CONFIG_SCHEMA.properties[key]
    assert.equal(property.type, 'integer', key)
    assert.equal(property.default, DEFAULTS[key], key)
    assert.equal(property.minimum, minimum, key)
    assert.equal(property.maximum, maximum, key)
  }
  for (const [key, value] of Object.entries(DEFAULTS)) {
    if (typeof value === 'boolean') assert.equal(CONFIG_SCHEMA.properties[key].type, 'boolean', key)
    if (typeof value === 'string') assert.equal(CONFIG_SCHEMA.properties[key].type, 'string', key)
  }
  assert.equal(CONFIG_SCHEMA.properties.max_concurrent_jobs.maximum, 4)

  const patch = read('cordis.patch.yml')
  assert.match(patch, /^-\s+insert:\s*$/m)
  assert.match(patch, /^\s+-\s+id:\s*codex-memory\s*$/m)
  assert.match(patch, /^\s+name:\s*['"]?@local\/dsh-codex-memory['"]?\s*$/m)

  const readme = read('README.md')
  assert.ok(readme.length > 6000, 'README must document installation, configuration, behavior and limits')
  for (const needle of [
    '# dsh-codex-memory', '安装', '配置', '作用域', '两阶段', 'memory_search', 'memory_consolidate',
    'APPROVAL_UNAVAILABLE', 'max_concurrent_jobs', 'DSH_HOME', '已知限制', 'CODEX_MEMORY_HOST_RUNTIME',
    '为 DSH 提供 Codex 风格的长期记忆', '为什么值得装', 'https://github.com/xiaofang1998/dsh-codex-memory',
  ]) assert.ok(readme.includes(needle), `README missing ${needle}`)

  for (const locale of ['en', 'zh']) {
    const meta = JSON.parse(read(`locale/${locale}.json`)).meta
    assert.ok(meta.title && meta.description, locale)
    assert.equal(meta.detail, locale === 'zh' ? 'docs/DETAIL.zh.md' : 'docs/DETAIL.md')
  }
  assert.ok(JSON.parse(read('locale/zh.json')).meta.description.startsWith('为 DSH 提供 Codex 风格的长期记忆'))
  for (const [file, detail] of [['docs/DETAIL.md', 'preview.svg'], ['docs/DETAIL.zh.md', 'preview.svg']]) {
    assert.match(read(file), new RegExp(`^!\\[[^\\]]*\\]\\(${detail.replace('.', '\\.')}\\)\\s*$`, 'm'))
  }
  for (const [file, max] of [['icon.svg', 256 * 1024], ['docs/preview.svg', 1024 * 1024]]) {
    const svg = read(file)
    assert.ok(Buffer.byteLength(svg) <= max, file)
    assert.match(svg, /^<svg\b/)
    assert.match(svg, /viewBox=/)
    assert.ok(!/<(script|style|text|foreignObject|image)\b/i.test(svg), `${file} must stay self-contained`)
  }
})
