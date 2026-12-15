/**
 * Usage accounts-store self-test (usage-accounts.mjs).
 *
 * Bundles src/main/usage/accountsStore.ts against the in-memory electron stub
 * and drives it over a temp file. Pinned here:
 *
 *   - CRUD, id assignment on create, label/region truncation and the strict
 *     providerId requirement;
 *   - the public/secret split: no `apiKey` and no `apiKey_enc` value ever
 *     leaves through listAccounts/saveAccount, and an omitted/empty apiKey on
 *     update keeps the stored key;
 *   - gateway fields: baseUrl/userId are trimmed, persisted, and an omitted
 *     field is removed on update (no stale value on disk); currency override
 *     accepts only CNY/USD and clears the same way;
 *   - `plain:` migration: with a packaged build AND a working keychain the
 *     record is rewritten as ciphertext on load; without one it stays readable
 *     (and the process warns once);
 *   - a corrupt or wrongly-shaped file is copied to `.bak` before the store
 *     falls back to an empty list.
 *
 * Build: node tests/build-bundles.cjs
 * Run:   node tests/usage-accounts.mjs   (must exit 0)
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createRequire } from 'module'

const require_ = createRequire(import.meta.url)
const userData = mkdtempSync(join(tmpdir(), 'ot-usage-accounts-'))
process.env.OT_STUB_USERDATA = userData
const stub = require_('./electron-stub.cjs')

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
}
const throws = (fn, msg) => {
  try {
    fn()
    ok(false, msg)
  } catch {
    ok(true, msg)
  }
}

const mod = require_('./.usage-accounts.cjs')
const file = join(userData, 'usage-accounts.json')
const raw = () => JSON.parse(readFileSync(file, 'utf8'))

ok(mod.defaultUsageAccountsPath(userData) === `${userData}/usage-accounts.json`, 'default path is <userData>/usage-accounts.json')

// ---- 1. empty store -------------------------------------------------------------
const store = new mod.UsageAccountsStore(file)
ok(store.listAccounts().length === 0, 'missing file -> empty list, no throw')

// ---- 2. create + public/secret split -------------------------------------------
const created = store.saveAccount({
  id: '',
  providerId: 'deepseek',
  label: '  work  ',
  regionId: 'cn',
  apiKey: '  sk-deepseek  '
})
ok(typeof created.id === 'string' && created.id.length > 0, 'create assigns an id')
ok(created.label === 'work', 'label is trimmed')
ok(created.regionId === 'cn', 'regionId round-trips')
ok(created.enabled === true, 'enabled defaults to true')
ok(created.hasKey === true, 'hasKey reflects the stored secret')
ok(!('apiKey' in created) && !('apiKey_enc' in created) && !('createdAt' in created), 'public shape carries no key/ciphertext/createdAt')
ok(!('baseUrl' in created) && !('userId' in created), 'a provider without gateway fields carries no baseUrl/userId key')

const persisted = raw().find((a) => a.id === created.id)
ok(persisted.apiKey_enc.startsWith('plain:'), 'no keychain -> safeStorage fallback marker is used')
ok(!('apiKey' in persisted), 'plaintext key is never written to disk')
ok(store.getSecret(created.id) === 'sk-deepseek', 'getSecret decrypts the stored key')
ok(store.getSecret('missing') === undefined, 'getSecret of an unknown id is undefined')

// ---- 3. update semantics -------------------------------------------------------
const renamed = store.saveAccount({ id: created.id, providerId: 'deepseek', label: 'renamed', enabled: false })
ok(renamed.id === created.id && renamed.label === 'renamed' && renamed.enabled === false, 'update is in place')
ok(renamed.hasKey === true, 'omitted apiKey keeps the old key')
ok(store.getSecret(created.id) === 'sk-deepseek', 'omitted apiKey leaves the stored secret untouched')

const stillOld = store.saveAccount({ id: created.id, providerId: 'deepseek', label: 'renamed', apiKey: '   ' })
ok(stillOld.hasKey === true && store.getSecret(created.id) === 'sk-deepseek', 'empty/whitespace apiKey keeps the old key')

const rotated = store.saveAccount({ id: created.id, providerId: 'deepseek', label: 'renamed', apiKey: 'sk-new' })
ok(rotated.hasKey === true && store.getSecret(created.id) === 'sk-new', 'non-empty apiKey replaces the stored key')

const longLabel = store.saveAccount({ id: created.id, providerId: 'deepseek', label: 'L'.repeat(90) })
ok(longLabel.label.length === 60, 'label is truncated at 60 on write')

throws(() => store.saveAccount({ providerId: '   ' }), 'empty providerId is rejected')
throws(() => store.saveAccount({ providerId: 42 }), 'non-string providerId is rejected')

// ---- 4. delete -----------------------------------------------------------------
const second = store.saveAccount({ providerId: 'kimi', apiKey: 'sk-kimi' })
ok(store.listAccounts().length === 2, 'second account is listed')
store.deleteAccount(second.id)
ok(store.listAccounts().length === 1, 'deleteAccount removes the record')
ok(!raw().some((a) => a.id === second.id), 'deleted record is gone from disk')
store.deleteAccount('does-not-exist')
ok(store.listAccounts().length === 1, 'deleting an unknown id is a no-op')

// ---- 4b. gateway fields (baseUrl / userId) -------------------------------------
const gateway = store.saveAccount({
  id: '',
  providerId: 'newapi',
  label: 'gateway',
  baseUrl: '  https://relay.example.com/v1  ',
  userId: ' 42 ',
  currency: 'CNY',
  apiKey: 'access-token'
})
ok(
  gateway.baseUrl === 'https://relay.example.com/v1' &&
    gateway.userId === '42' &&
    gateway.currency === 'CNY',
  'baseUrl/userId/currency are trimmed and returned by the public shape'
)
const storedGateway = raw().find((a) => a.id === gateway.id)
ok(
  storedGateway.baseUrl === 'https://relay.example.com/v1' &&
    storedGateway.userId === '42' &&
    storedGateway.currency === 'CNY',
  'baseUrl/userId/currency are persisted next to the account'
)
const switchedGateway = store.saveAccount({
  id: gateway.id,
  providerId: 'newapi',
  label: 'gateway',
  baseUrl: 'https://relay.example.com/v1',
  userId: '42',
  currency: 'USD'
})
ok(switchedGateway.currency === 'USD', 'currency override updates to another valid value')
const invalidGateway = store.saveAccount({
  id: gateway.id,
  providerId: 'newapi',
  label: 'gateway',
  baseUrl: 'https://relay.example.com/v1',
  userId: '42',
  currency: 'EUR'
})
ok(!('currency' in invalidGateway), 'an invalid currency override is dropped on save')
ok(!('currency' in raw().find((a) => a.id === gateway.id)), 'the invalid currency leaves no stale value on disk')
const usdGateway = store.saveAccount({
  id: gateway.id,
  providerId: 'newapi',
  label: 'gateway',
  baseUrl: 'https://relay.example.com/v1',
  userId: '42',
  currency: 'USD'
})
ok(usdGateway.currency === 'USD', 'a valid currency override is stored again')
const clearedGateway = store.saveAccount({ id: gateway.id, providerId: 'newapi', label: 'gateway' })
ok(
  !('baseUrl' in clearedGateway) && !('userId' in clearedGateway) && !('currency' in clearedGateway),
  'omitting baseUrl/userId/currency clears them from the public shape'
)
ok(
  !('baseUrl' in raw().find((a) => a.id === gateway.id)) &&
    !('userId' in raw().find((a) => a.id === gateway.id)) &&
    !('currency' in raw().find((a) => a.id === gateway.id)),
  'the cleared fields leave no stale value on disk'
)
store.deleteAccount(gateway.id)

// ---- 5. plain: migration ------------------------------------------------------
const writePlain = (id, secret) => {
  const list = raw()
  list.push({
    id,
    providerId: 'kimi',
    enabled: true,
    createdAt: 1,
    apiKey_enc: 'plain:' + Buffer.from(secret, 'utf8').toString('base64')
  })
  writeFileSync(file, JSON.stringify(list, null, 2))
}

// keychain unavailable: the record must stay readable, not be rewritten
stub.__setPackaged(false)
stub.__setEncryptionAvailable(false)
writePlain('plain-dev', 'sk-plain-dev')
const devStore = new mod.UsageAccountsStore(file)
ok(devStore.getSecret('plain-dev') === 'sk-plain-dev', 'without a keychain the plain: record stays readable')
ok(
  raw().find((a) => a.id === 'plain-dev').apiKey_enc.startsWith('plain:'),
  'without a keychain the plain: record is left in place'
)

// packaged + keychain: load rewrites the record as ciphertext
stub.__setPackaged(true)
stub.__setEncryptionAvailable(true)
const prodStore = new mod.UsageAccountsStore(file)
ok(prodStore.getSecret('plain-dev') === 'sk-plain-dev', 'migrated record still decrypts to the same key')
const migrated = raw().find((a) => a.id === 'plain-dev')
ok(!migrated.apiKey_enc.startsWith('plain:'), 'packaged + keychain rewrites plain: as ciphertext')
ok(prodStore.listAccounts().find((a) => a.id === 'plain-dev').hasKey === true, 'migrated record still reports hasKey')
stub.__setPackaged(false)
stub.__setEncryptionAvailable(false)

// ---- 6. corrupt file -> .bak ---------------------------------------------------
const corruptFile = join(userData, 'usage-accounts-corrupt.json')
writeFileSync(corruptFile, '{ this is not json')
const corruptStore = new mod.UsageAccountsStore(corruptFile)
ok(corruptStore.listAccounts().length === 0, 'corrupt file -> empty list')
ok(existsSync(`${corruptFile}.bak`), 'corrupt file is copied to .bak before being abandoned')
ok(readFileSync(`${corruptFile}.bak`, 'utf8') === '{ this is not json', 'the .bak keeps the original bytes')

const shapeFile = join(userData, 'usage-accounts-shape.json')
writeFileSync(shapeFile, JSON.stringify({ not: 'an array' }))
const shapeStore = new mod.UsageAccountsStore(shapeFile)
ok(shapeStore.listAccounts().length === 0, 'wrong JSON shape -> empty list')
ok(existsSync(`${shapeFile}.bak`), 'wrong shape also gets a .bak')

if (failed > 0) {
  console.error(`FAILED: ${failed} assertion(s)`)
  process.exit(1)
}
console.log('usage-accounts: all assertions passed')
