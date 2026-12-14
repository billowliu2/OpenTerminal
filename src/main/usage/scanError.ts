/**
 * 本地智能体扫描与模型列表请求的失败文案，可安全交给渲染层。
 *
 * 这些字符串会显示在用量卡片/智能体卡片旁边的提示里，所以不能带用户主目录或
 * 恰好混进错误信息的凭据。路径与形似凭据的值被掩码，留下诊断部分；宁可多遮
 * 也不泄，结果还会截断，防止超长消息把卡片撑变形。
 *
 * 纯函数：空输入保持为空，调用方各自保留兜底文案。
 */

/**
 * Windows 盘符路径、UNC 共享、`~` 开头路径，或常见 POSIX 主目录根。路径可能含
 * 空格（`C:\Users\John Doe\…`），所以后续仍像路径段时空格保留 —— 只遮到第一个
 * 空格会留下 `Doe\.tokscale\usage.db`。盘符不能从单词中间开始，否则 `https://…`
 * 会被当路径遮掉，连诊断 URL 一起丢失。
 */
const PATH =
  /(?:(?<![\w])[A-Za-z]:[\\/](?:[^\s"']|\s(?=[\w.~$-]+[\\/]))*|\\\\[\w.-]+\\[^\s"']*|~[\\/](?:[^\s"']|\s(?=[\w.~$-]+[\\/]))*|\/(?:Users|home|root|var|tmp|private|opt|mnt)\/(?:[^\s"']|\s(?=[\w.~$-]+\/))*)/g

/**
 * 凭据样式标签后的值，不论长度：`?token=…`、`api_key=…`、`Authorization: Bearer …`。
 * 只看长度的阈值曾放过 32 字符密钥。更长的候选排前面，避免 `api_key` 被当成
 * 裸 `key`；裸 `key` 刻意不列 —— 在扫描诊断里它通常只是字段名，遮它弊大于利。
 */
const LABELLED_SECRET =
  /((?:api[_-]?key|secret[_-]?key|private[_-]?key|pub[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?id|token|secret|password|passwd|authorization|cookie|auth)\s*[=:]\s*(?:bearer\s+)?)[^\s"'&,;]{6,}/gi

/** 常见的 `sk-…` provider key */
const SK_KEY = /sk-[A-Za-z0-9_-]{8,}/g

/** 其余长到不像单词的值 */
const LONG_TOKEN = /[A-Za-z0-9_-]{40,}/g

const MAX_CHARS = 300

export function sanitizeScanError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text
    .replace(PATH, '<path>')
    .replace(LABELLED_SECRET, '$1***')
    .replace(SK_KEY, 'sk-***')
    .replace(LONG_TOKEN, '***')
    .slice(0, MAX_CHARS)
}
