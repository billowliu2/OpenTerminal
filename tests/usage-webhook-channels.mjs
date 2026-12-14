/**
 * Push channel adapters self-test (usage-webhook-channels.mjs).
 *
 * Drives the real `src/main/usage/webhookChannels.ts` over the nine channels:
 * payload shape, signing, length caps, Slack URL binding, ntfy's JSON receipt
 * and WeChat iLink's fail-closed delivery ack. Also locks the shared channel
 * catalogue against the four dictionaries so a new key can never ship in only
 * one language.
 *
 * Build: node tests/build-bundles.cjs
 * Run:   node tests/usage-webhook-channels.mjs   (must exit 0)
 */
import { createRequire } from 'node:module'

import {
  PUSH_CHANNELS,
  PUSH_CHANNEL_META
} from '../src/shared/usage/push.ts'
import zhCN from '../src/shared/i18n/dicts/zh-CN/usage.ts'
import zhTW from '../src/shared/i18n/dicts/zh-TW/usage.ts'
import en from '../src/shared/i18n/dicts/en/usage.ts'
import ja from '../src/shared/i18n/dicts/ja/usage.ts'

const require_ = createRequire(import.meta.url)
const wc = require_('./.usage-webhook-channels.cjs')

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
}

const parse = (request) => JSON.parse(request.body)
const DICTS = { 'zh-CN': zhCN, 'zh-TW': zhTW, en, ja }

// ---- 1. catalogue + dictionary parity --------------------------------------
console.log('channel catalogue:')
ok(PUSH_CHANNELS.length === 9, 'exactly nine channels')
ok(new Set(PUSH_CHANNELS).size === 9, 'channel ids are unique')
ok(PUSH_CHANNEL_META.map((meta) => meta.id).join(',') === PUSH_CHANNELS.join(','), 'meta order matches PUSH_CHANNELS')
for (const channel of PUSH_CHANNELS) {
  const meta = PUSH_CHANNEL_META.find((entry) => entry.id === channel)
  ok(meta !== undefined && meta.fields.length > 0, `${channel}: has a display name, hint and fields`)
}

console.log('dictionary keys are identical across four languages:')
const keySets = Object.fromEntries(
  Object.entries(DICTS).map(([lang, dict]) => [lang, new Set(Object.keys(dict))])
)
const baseKeys = keySets['zh-CN']
for (const lang of ['zh-TW', 'en', 'ja']) {
  const missing = [...baseKeys].filter((key) => !keySets[lang].has(key)).sort()
  const extra = [...keySets[lang]].filter((key) => !baseKeys.has(key)).sort()
  ok(missing.length === 0 && extra.length === 0, `${lang}: key set matches zh-CN${missing.length || extra.length ? ` (missing: ${missing.join(',')} extra: ${extra.join(',')})` : ''}`)
}
const catalogueKeys = new Set()
for (const meta of PUSH_CHANNEL_META) {
  catalogueKeys.add(meta.nameKey)
  catalogueKeys.add(meta.hintKey)
  for (const field of meta.fields) {
    catalogueKeys.add(field.labelKey)
    catalogueKeys.add(field.placeholderKey)
  }
}
for (const lang of Object.keys(DICTS)) {
  const missing = [...catalogueKeys].filter((key) => !keySets[lang].has(key)).sort()
  ok(missing.length === 0, `${lang}: every catalogue key exists${missing.length ? ` (missing: ${missing.join(',')})` : ''}`)
}

// ---- 2. per-channel payloads ------------------------------------------------
console.log('payload shapes:')
const longTitle = 'T'
const longBody = 'x'.repeat(6_000)

const wecom = wc.buildChannelRequest('wecom', { url: 'https://qyapi.weixin.qq.com/hook?key=k' }, 'Alert', 'line1\nline2')
ok(wecom !== null, 'wecom: request built')
ok(parse(wecom).msgtype === 'markdown', 'wecom: markdown message')
ok(parse(wecom).markdown.content.startsWith('**Alert**\n> line1\n> line2'), 'wecom: title bold, body quoted per line')
ok(
  wc.buildChannelRequest('wecom', { url: 'https://qyapi.weixin.qq.com/hook?key=k' }, longTitle, longBody)
    .body.length <= 4_000,
  'wecom: content capped at 3800 chars'
)
ok(parse(wc.buildChannelRequest('wecom', { url: 'https://x' }, longTitle, longBody)).markdown.content.length === wc.WECOM_CONTENT_LIMIT, 'wecom: exact content limit')
ok(wc.buildChannelRequest('wecom', { url: 'http://insecure' }, 'A', 'B') === null, 'wecom: non-https URL rejected')

const feishuPlain = wc.buildChannelRequest('feishu', { url: 'https://open.feishu.cn/hook' }, 'A', 'B', 1_700_000_000_000)
const feishuPlainBody = parse(feishuPlain)
ok(feishuPlainBody.msg_type === 'text' && feishuPlainBody.content.text === 'A\nB', 'feishu: text message')
ok(!('timestamp' in feishuPlainBody) && !('sign' in feishuPlainBody), 'feishu: unsigned bot adds no signature fields')
const feishuSigned = parse(
  wc.buildChannelRequest('feishu', { url: 'https://open.feishu.cn/hook', secret: 'sec' }, 'A', 'B', 1_700_000_000_000)
)
ok(feishuSigned.timestamp === 1_700_000_000, 'feishu: timestamp is whole seconds')
ok(feishuSigned.sign === wc.feishuSign(1_700_000_000, 'sec'), 'feishu: sign = HmacSHA256(key=timestamp+"\\n"+secret, msg="")')

const dingtalkPlain = wc.buildChannelRequest('dingtalk', { url: 'https://oapi.dingtalk.com/robot/send?access_token=t' }, 'A', 'B', 1)
ok(dingtalkPlain.url === 'https://oapi.dingtalk.com/robot/send?access_token=t', 'dingtalk: unsigned URL unchanged')
ok(parse(dingtalkPlain).markdown.text === '**A**\nB', 'dingtalk: markdown text')
const ms = 1_700_000_000_000
const dingtalkSigned = wc.buildChannelRequest('dingtalk', { url: 'https://oapi.dingtalk.com/robot/send?access_token=t', secret: 'sec' }, 'A', 'B', ms)
ok(dingtalkSigned.url.startsWith('https://oapi.dingtalk.com/robot/send?access_token=t&timestamp='), 'dingtalk: signed params appended after an existing query')
ok(dingtalkSigned.url.includes(`timestamp=${ms}`), 'dingtalk: timestamp is milliseconds')
ok(dingtalkSigned.url.includes(`sign=${wc.dingtalkSign(ms, 'sec')}`), 'dingtalk: sign = urlEncode(base64(HmacSHA256(key=secret, msg=ms+"\\n"+secret)))')

const discord = wc.buildChannelRequest('discord', { url: 'https://discord.com/api/webhooks/1/x' }, 'A', longBody)
ok(parse(discord).content.length === wc.DISCORD_CONTENT_LIMIT, 'discord: content capped at 2000')
ok(parse(discord).content.startsWith('A\n'), 'discord: title on the first line')

const slack = wc.buildChannelRequest('slack', { url: 'https://hooks.slack.com/services/T/B/X' }, 'A', 'B')
ok(parse(slack).text === 'A\nB', 'slack: text payload')
ok(wc.buildChannelRequest('slack', { url: 'https://example.com/services/T/B/X' }, 'A', 'B') === null, 'slack: non hooks.slack.com URL rejected')

const barkDefault = wc.buildChannelRequest('bark', { key: 'device key/1' }, 'A', 'B')
ok(barkDefault.url === 'https://api.day.app/device%20key%2F1', 'bark: default server + encoded key path')
const barkCustom = wc.buildChannelRequest('bark', { url: 'https://bark.example.com/', key: 'k' }, 'A', 'B')
ok(barkCustom.url === 'https://bark.example.com/k', 'bark: custom server trailing slash trimmed')
ok(barkDefault.headers === undefined, 'bark: no extra headers')

const ntfy = wc.buildChannelRequest('ntfy', { topic: 'my topic' }, 'Title', 'Body')
ok(ntfy.url === 'https://ntfy.sh/my%20topic', 'ntfy: default server + encoded topic')
ok(ntfy.headers['Content-Type'] === 'text/plain' && ntfy.headers['X-Title'] === 'Title', 'ntfy: text/plain + X-Title header')
ok(ntfy.body === 'Body', 'ntfy: body is the plain alert text')
ok(wc.buildChannelRequest('ntfy', { topic: 't' }, 'A', longBody).body.length === wc.NTFY_BODY_LIMIT, 'ntfy: body capped at 4096')
ok(wc.buildChannelRequest('ntfy', { topic: '' }, 'A', 'B') === null, 'ntfy: empty topic rejected')

const telegram = wc.buildChannelRequest('telegram', { token: '123456:ABC-DEF_gh', chatId: '-100' }, 'A', longBody)
ok(telegram.url === 'https://api.telegram.org/bot123456:ABC-DEF_gh/sendMessage', 'telegram: bot URL from token')
ok(parse(telegram).chat_id === '-100', 'telegram: chat_id carried')
ok(parse(telegram).text.length === wc.TELEGRAM_TEXT_LIMIT, 'telegram: text capped at 4000')
ok(wc.buildChannelRequest('telegram', { token: 'not-a-token', chatId: '1' }, 'A', 'B') === null, 'telegram: malformed token rejected')
ok(wc.buildChannelRequest('telegram', { token: '1:A', chatId: '' }, 'A', 'B') === null, 'telegram: empty chat id rejected')

const weixin = wc.buildChannelRequest('weixin', { token: 'bot-token', userId: 'user@im.wechat' }, 'A', 'line1\nline2')
ok(weixin.url === wc.WEIXIN_SEND_URL, 'weixin: iLink sendmessage URL')
ok(weixin.headers.Authorization === 'Bearer bot-token', 'weixin: Bearer token header')
ok(weixin.headers.AuthorizationType === 'ilink_bot_token', 'weixin: AuthorizationType header')
const weixinBody = parse(weixin)
ok(weixinBody.msg.from_user_id === 'user@im.wechat' && weixinBody.msg.to_user_id === 'user@im.wechat', 'weixin: user id used for both ends')
ok(weixinBody.msg.item_list[0].text_item.text === 'A\r\nline1\r\nline2', 'weixin: CRLF line breaks')
ok(
  parse(wc.buildChannelRequest('weixin', { token: 't', userId: 'u' }, 'A', longBody)).msg.item_list[0].text_item.text.length ===
    wc.WEIXIN_TEXT_LIMIT,
  'weixin: text capped at 3500'
)

// ---- 3. success semantics ---------------------------------------------------
console.log('success semantics:')
const success = wc.isChannelSuccess
ok(success('wecom', true, { errcode: 0 }), 'wecom: errcode 0 success')
ok(!success('wecom', true, { errcode: 93000, errmsg: 'invalid' }), 'wecom: errcode nonzero failure')
ok(!success('wecom', true, null), 'wecom: unparseable 200 body failure')
ok(success('feishu', true, { code: 0 }), 'feishu: code 0 success')
ok(success('feishu', true, { StatusCode: 0 }), 'feishu: legacy StatusCode 0 success')
ok(!success('feishu', true, { code: 19021 }), 'feishu: nonzero code failure')
ok(success('dingtalk', true, { errcode: 0 }), 'dingtalk: errcode 0 success')
ok(success('discord', true, null), 'discord: HTTP 2xx alone is success (204 has no body)')
ok(!success('discord', false, null), 'discord: HTTP failure stays failure')
ok(success('slack', true, null, 'ok\n'), 'slack: plain-text ok success')
ok(!success('slack', true, null, 'invalid_payload'), 'slack: non-ok body failure')
ok(success('bark', true, { code: 200 }), 'bark: code 200 success')
ok(!success('bark', true, { code: 400 }), 'bark: code 400 failure')
ok(success('ntfy', true, { id: 'abc' }), 'ntfy: JSON receipt success')
ok(!success('ntfy', true, null, ''), 'ntfy: unparseable 200 body failure (fail-closed)')
ok(success('telegram', true, { ok: true }), 'telegram: ok true success')
ok(!success('telegram', true, { ok: false, description: 'bad' }), 'telegram: ok false failure')

ok(success('weixin', true, { ret: 0, message_id: 'm1' }), 'weixin: zero code + message_id success')
ok(success('weixin', true, { data: { message_id: 'm2' } }), 'weixin: message_id inside data envelope')
ok(success('weixin', true, { result: { msgid: 42 } }), 'weixin: numeric msgid inside result envelope')
ok(!success('weixin', true, { ret: 0 }), 'weixin: zero code without ack id is failure (silent drop)')
ok(!success('weixin', true, { ret: -2, errmsg: 'prepare failed' }), 'weixin: nonzero ret failure')
ok(!success('weixin', true, { ret: '3' }), 'weixin: numeric-string nonzero code failure')

console.log('error detail:')
ok(wc.channelErrorDetail('weixin', 200, { ret: 0 }) === 'weixin-noack', 'weixin: no ack reports weixin-noack')
ok(wc.channelErrorDetail('weixin', 200, { ret: -2, errmsg: 'prepare failed' }).includes('prepare failed'), 'weixin: platform message surfaced')
ok(wc.channelErrorDetail('wecom', 500, null) === 'HTTP 500', 'unparseable body falls back to HTTP status')
ok(wc.channelErrorDetail('feishu', 200, { code: 19021, msg: 'ip not allowed' }) === 'feishu-19021: ip not allowed', 'nested message + code detail')

if (failed > 0) {
  console.error(`FAILED: ${failed} assertion(s)`)
  process.exit(1)
}
console.log('usage-webhook-channels: all assertions passed')
