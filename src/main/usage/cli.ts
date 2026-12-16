import { app } from 'electron'
import { parseArgs } from 'node:util'
import { UsageAccountsStore, defaultUsageAccountsPath } from './accountsStore'
import { getProvider, PROVIDERS } from './providers/registry'

const HELP = `OpenTerminal usage CLI

Commands:
  usage add --provider <id> --api-key <key> [options]
      Add an API-key account to the usage workspace.
      Options:
        --label <name>       Display name (optional)
        --base-url <url>     Gateway base URL (newapi / sub2api)
        --user-id <id>       Gateway user ID (newapi)
        --currency <CNY|USD> Currency override (newapi)

  usage list
      List configured accounts (id, provider, label, enabled, hasKey).

  usage remove --id <accountId>
      Remove an account by its id.

  usage providers
      List supported provider ids.

Examples:
  OpenTerminal.exe usage add --provider kimi --api-key sk-xxx --label "My Kimi"
  OpenTerminal.exe usage add --provider newapi --api-key sk-xxx --base-url https://api.example.com --user-id 42
  OpenTerminal.exe usage list
  OpenTerminal.exe usage remove --id 7f3a...`

function fail(message: string): number {
  console.error(message)
  return 1
}

function listProviders(): number {
  for (const p of PROVIDERS) {
    const extras: string[] = []
    if (p.requiresBaseUrl) extras.push('base-url required')
    if (p.requiresUserId) extras.push('user-id required')
    if (p.supportsCurrencyOverride) extras.push('currency override')
    console.log(`${p.id}\t${p.name}${extras.length > 0 ? `\t(${extras.join(', ')})` : ''}`)
  }
  return 0
}

function listAccounts(store: UsageAccountsStore): number {
  const accounts = store.listAccounts()
  if (accounts.length === 0) {
    console.log('No accounts configured.')
    return 0
  }
  for (const a of accounts) {
    const label = a.label ? ` (${a.label})` : ''
    const enabled = a.enabled ? 'enabled' : 'disabled'
    const hasKey = a.hasKey ? 'key: yes' : 'key: no'
    console.log(`${a.id}\t${a.providerId}${label}\t${enabled}\t${hasKey}`)
  }
  return 0
}

async function addAccount(store: UsageAccountsStore, args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      provider: { type: 'string' },
      'api-key': { type: 'string' },
      label: { type: 'string' },
      'base-url': { type: 'string' },
      'user-id': { type: 'string' },
      currency: { type: 'string' }
    },
    allowPositionals: false
  })

  const providerId = values.provider?.trim() ?? ''
  const apiKey = values['api-key']?.trim() ?? ''
  if (!providerId) return fail('usage add: --provider is required')
  if (!apiKey) return fail('usage add: --api-key is required')

  const provider = getProvider(providerId)
  if (!provider) {
    return fail(`usage add: unknown provider "${providerId}". Run "usage providers" to see supported ids.`)
  }
  if (provider.requiresBaseUrl && !values['base-url']?.trim()) {
    return fail(`usage add: provider "${providerId}" requires --base-url`)
  }
  if (provider.requiresUserId && !values['user-id']?.trim()) {
    return fail(`usage add: provider "${providerId}" requires --user-id`)
  }

  const currency = values.currency?.trim()
  if (currency && currency !== 'CNY' && currency !== 'USD') {
    return fail('usage add: --currency must be CNY or USD')
  }

  const account = store.saveAccount({
    providerId,
    apiKey,
    label: values.label,
    baseUrl: values['base-url'],
    userId: values['user-id'],
    currency: currency as 'CNY' | 'USD' | undefined,
    enabled: true
  })
  console.log(`Added account ${account.id} (${account.providerId}${account.label ? `, ${account.label}` : ''})`)
  return 0
}

async function removeAccount(store: UsageAccountsStore, args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { id: { type: 'string' } },
    allowPositionals: false
  })
  const id = values.id?.trim() ?? ''
  if (!id) return fail('usage remove: --id is required')
  const existing = store.listAccounts().find((a) => a.id === id)
  if (!existing) return fail(`usage remove: account "${id}" not found`)
  store.deleteAccount(id)
  console.log(`Removed account ${id} (${existing.providerId}${existing.label ? `, ${existing.label}` : ''})`)
  return 0
}

export async function runUsageCli(argv: string[]): Promise<number> {
  const command = argv[1]
  if (!command || command === '--help' || command === '-h') {
    console.log(HELP)
    return command ? 0 : 1
  }

  const store = new UsageAccountsStore(defaultUsageAccountsPath(app.getPath('userData')))
  switch (command) {
    case 'add':
      return addAccount(store, argv.slice(2))
    case 'list':
      return listAccounts(store)
    case 'remove':
      return removeAccount(store, argv.slice(2))
    case 'providers':
      return listProviders()
    default:
      console.error(`Unknown usage command: ${command}\n`)
      console.log(HELP)
      return 1
  }
}
