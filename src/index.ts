import createDebug from 'debug'
import cors from 'cors'
import dotenv from 'dotenv'
import pm from 'picomatch'
import express, { Request, Response } from 'express'
import { anthropic } from '@ai-sdk/anthropic'
import { google } from '@ai-sdk/google'
import { openai } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import {
  type GenerateTextEndEvent,
  Output,
  consumeStream,
  convertToModelMessages,
  createUIMessageStream,
  jsonSchema,
  pipeTextStreamToResponse,
  pipeUIMessageStreamToResponse,
  streamText,
  toTextStream,
  toUIMessageStream,
} from 'ai'

dotenv.config({ path: 'settings.env' })

console.log('chat-server:', process.env.APP_VERSION)

console.log('DEBUG:', process.env.DEBUG)
createDebug.enable(process.env.DEBUG ?? '')
const debug = createDebug('app')
debug('debug enabled: app')

console.log('MODEL:', process.env.MODEL)
console.log('ANTHROPIC_API_KEY:', process.env.ANTHROPIC_API_KEY ? 'SET' : undefined)
console.log('OPENAI_API_KEY:', process.env.OPENAI_API_KEY ? 'SET' : undefined)
console.log(
  'GOOGLE_GENERATIVE_AI_API_KEY:',
  process.env.GOOGLE_GENERATIVE_AI_API_KEY ? 'SET' : undefined,
)

console.log('PROVIDER_API_KEY:', process.env.PROVIDER_API_KEY ? 'SET' : undefined)
const baseURL = process.env.BASE_URL || 'https://opencode.ai/zen/v1' // NOSONAR
console.log('BASE_URL:', baseURL)

const providerUserAgent = process.env.PROVIDER_USER_AGENT?.trim()
console.log('PROVIDER_USER_AGENT:', providerUserAgent)

console.log('AI_SDK_LOG_WARNINGS:', getBool(process.env.AI_SDK_LOG_WARNINGS))
if (!getBool(process.env.AI_SDK_LOG_WARNINGS)) globalThis.AI_SDK_LOG_WARNINGS = false

const corsOrigins = process.env.CORS_ORIGINS?.split(/[, \n\r]+/)
  .map((s) => s.trim())
  .filter(Boolean)
  .map((p) => p.replace(/^https?:\/\//i, ''))
console.log('corsOrigins:', corsOrigins)

const maxOutputTokens = process.env.MAX_TOKENS
  ? Number.parseInt(process.env.MAX_TOKENS)
  : undefined
console.log('maxOutputTokens:', maxOutputTokens)

const flexFallback = getBool(process.env.FLEX_FALLBACK)
console.log('flexFallback:', flexFallback)

const disableInstructions = getBool(process.env.DISABLE_CLIENT_INSTRUCTIONS)
console.log('disableInstructions:', disableInstructions)

const instructionsChat = process.env.INSTRUCTIONS_CHAT || process.env.INSTRUCTIONS // NOSONAR
console.log('INSTRUCTIONS_CHAT:', instructionsChat)
console.log('INSTRUCTIONS_COMPLETION:', process.env.INSTRUCTIONS_COMPLETION)
console.log('INSTRUCTIONS_OBJECT:', process.env.INSTRUCTIONS_OBJECT)

const model = getModel()
console.log('Loaded modelId:', model.modelId)

const providerOptions = getProviderOptions() as any
console.log('providerOptions:', providerOptions)

const app = express()
const port = process.env.PORT || 3000 // NOSONAR

app.use(express.json({ limit: '10mb' }))
app.use(cors({ origin: corsCallback }))
app.listen(port, () => console.log(`Listening on PORT: ${port}`))

// app.get('/app-health-check', (_req, res) => res.sendStatus(200))

type StreamTextArgs = Parameters<typeof streamText>[0]

function shouldRetryFlex(error: unknown, options: JsonRecord | undefined, enabled: boolean, sentContent: boolean) {
  return !sentContent && enabled && hasFlexServiceTier(options) && isFlexUnavailableError(error)
}

async function mergeUIStreamWithFlexFallback(
  writer: { write: (part: any) => void },
  makeArgs: (options: JsonRecord | undefined) => any,
  options: JsonRecord | undefined,
  enabled: boolean,
) {
  let currentOptions = options
  for (let attempt = 0; attempt < 2; attempt++) {
    const seen = { content: false, error: null as unknown }
    const result = streamText({
      ...makeArgs(currentOptions),
      providerOptions: currentOptions as any,
      onError: ({ error }) => {
        seen.error = error
        onStreamError({ error })
      },
    })
    const buffer: unknown[] = []
    let retry = false
    try {
      for await (const part of toUIMessageStream({
        stream: result.stream,
        onError: (error) => (error instanceof Error ? error.message : String(error)),
      })) {
        const p = part as { type?: string }
        const isContent =
          p.type === 'text-start' ||
          p.type === 'text-delta' ||
          p.type === 'reasoning-start' ||
          p.type === 'reasoning-delta' ||
          p.type === 'tool-input-start' ||
          p.type === 'tool-input-delta' ||
          p.type === 'source-url' ||
          p.type === 'source-document'
        if (isContent) {
          seen.content = true
          if (buffer.length) {
            for (const b of buffer) writer.write(b)
            buffer.length = 0
          }
          writer.write(part)
          continue
        }
        if (
          p.type === 'error' &&
          shouldRetryFlex(seen.error ?? part, currentOptions, enabled, seen.content)
        ) {
          const next = withoutFlex(currentOptions)
          if (next !== currentOptions) {
            console.warn('flex unavailable, retrying without flex service tier')
            currentOptions = next
            retry = true
            break
          }
        }
        if (seen.content) {
          writer.write(part)
        } else {
          buffer.push(part)
        }
      }
    } catch (error) {
      if (shouldRetryFlex(error ?? seen.error, currentOptions, enabled, seen.content)) {
        const next = withoutFlex(currentOptions)
        if (next !== currentOptions) {
          console.warn('flex unavailable, retrying without flex service tier')
          currentOptions = next
          continue
        }
      }
      throw error
    }
    if (retry) continue
    // flush buffered non-content parts (normal finish/start metadata)
    for (const b of buffer) writer.write(b)
    return
  }
}

app.post(['/', '/chat'], async (req: Request, res: Response) => {
  // debug('req.headers:', req.headers)
  // debug('authorization:', req.headers.authorization)
  const { instructions, messages, system, flexFallback: flexFallbackBody } = req.body
  debug('instructions:', (instructions || system)?.length)
  // debug('instructions:', (instructions || system)?.substring(0, 128))
  const modelMessages = await convertToModelMessages(messages)
  debug('modelMessages:', modelMessages.length)
  const resolvedFlexFallback = getFlexFallbackEnabled(flexFallbackBody)
  const stream = createUIMessageStream({
    execute: async ({ writer }) => {
      await mergeUIStreamWithFlexFallback(
        writer,
        (options) => ({
          model: model,
          messages: modelMessages,
          instructions: (!disableInstructions && (instructions || system)) || instructionsChat,
          maxOutputTokens,
          providerOptions: options,
          onEnd: onStreamEnd,
        }),
        providerOptions,
        resolvedFlexFallback,
      )
    },
  })
  return pipeUIMessageStreamToResponse({ response: res, stream })
})

app.post('/completion', async (req: Request, res: Response) => {
  const { instructions, prompt, system, flexFallback: flexFallbackBody } = req.body
  debug('instructions:', (instructions || system)?.length)
  debug('prompt:', prompt?.length)
  const resolvedFlexFallback = getFlexFallbackEnabled(flexFallbackBody)
  const stream = createUIMessageStream({
    execute: async ({ writer }) => {
      await mergeUIStreamWithFlexFallback(
        writer,
        (options) => ({
          model: model,
          prompt,
          instructions:
            (!disableInstructions && (instructions || system)) || process.env.INSTRUCTIONS_COMPLETION,
          maxOutputTokens,
          providerOptions: options,
          onEnd: onStreamEnd,
        }),
        providerOptions,
        resolvedFlexFallback,
      )
    },
  })
  return pipeUIMessageStreamToResponse({
    response: res,
    stream,
    consumeSseStream: consumeStream,
  })
})

async function* textStreamWithFlexFallback(
  makeArgs: (options: JsonRecord | undefined) => any,
  options: JsonRecord | undefined,
  enabled: boolean,
): AsyncGenerator<string> {
  let currentOptions = options
  for (let attempt = 0; attempt < 2; attempt++) {
    const seen = { text: false, error: null as unknown }
    const result = streamText({
      ...makeArgs(currentOptions),
      providerOptions: currentOptions as any,
      onError: ({ error }) => {
        seen.error = error
        onStreamError({ error })
      },
    })
    const buffer: string[] = []
    let retry = false
    try {
      for await (const chunk of toTextStream({ stream: result.stream })) {
        if (chunk) {
          seen.text = true
          if (buffer.length) {
            for (const b of buffer) yield b
            buffer.length = 0
          }
          yield chunk
        } else if (!seen.text) {
          buffer.push(chunk)
        }
      }
    } catch (error) {
      if (shouldRetryFlex(error ?? seen.error, currentOptions, enabled, seen.text)) {
        const next = withoutFlex(currentOptions)
        if (next !== currentOptions) {
          console.warn('flex unavailable, retrying without flex service tier')
          currentOptions = next
          continue
        }
      }
      throw error
    }
    // If stream ended with an error and no text was emitted, retry on flex_unavailable.
    if (!seen.text && shouldRetryFlex(seen.error, currentOptions, enabled, seen.text)) {
      const next = withoutFlex(currentOptions)
      if (next !== currentOptions) {
        console.warn('flex unavailable, retrying without flex service tier')
        currentOptions = next
        continue
      }
    }
    // flush buffered empty chunks (unlikely) - nothing meaningful
    for (const b of buffer) yield b
    if (!retry) return
  }
}

app.post('/object', async (req: Request, res: Response) => {
  const { instructions, output, prompt, system, flexFallback: flexFallbackBody } = req.body
  debug('instructions:', (instructions || system)?.length)
  // NOTE: output is an Object due to - app.use(express.json({ limit: '10mb' }))
  // debug('output:', output?.length)
  debug('prompt:', prompt?.length)
  const resolvedFlexFallback = getFlexFallbackEnabled(flexFallbackBody)
  const iter = textStreamWithFlexFallback(
    (options) => ({
      model: model,
      prompt,
      instructions:
        (!disableInstructions && (instructions || system)) || process.env.INSTRUCTIONS_OBJECT,
      maxOutputTokens,
      providerOptions: options,
      output: output ? Output.object({ schema: jsonSchema(output) }) : Output.json(),
      onEnd: onStreamEnd,
    }),
    providerOptions,
    resolvedFlexFallback,
  )
  const stream = new ReadableStream<string>({
    async start(controller) {
      try {
        for await (const chunk of iter) {
          controller.enqueue(chunk)
        }
        controller.close()
      } catch (error) {
        controller.error(error)
      }
    },
  })
  // NOTE: pipe the raw stream - erroring the stream here would create an unhandled
  // rejection (crashing the process) and pipeTextStreamToResponse already sent a 200.
  // Model errors are still logged via onError and the stream simply ends.
  return pipeTextStreamToResponse({
    response: res,
    stream,
  })
})

function getBool(value: string | undefined): boolean {
  if (!value) return false
  return ['1', 't', 'true', 'y', 'yes', 'on'].includes(value.trim().toLowerCase())
}

function corsCallback(
  origin: string | undefined,
  callback: (err: Error | null, origin?: boolean) => void,
) {
  if (!origin || !corsOrigins) return callback(null, true)
  try {
    callback(null, pm.isMatch(new URL(origin).host, corsOrigins))
  } catch {
    callback(null, false)
  }
}

function getModel() {
  if (process.env.MODEL?.startsWith('gemini')) {
    if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY)
      throw new Error('Missing GOOGLE_GENERATIVE_AI_API_KEY')
    return google(process.env.MODEL)
  } else if (process.env.MODEL?.includes('gpt')) {
    if (!process.env.OPENAI_API_KEY) throw new Error('Missing OPENAI_API_KEY')
    return openai(process.env.MODEL)
  } else if (process.env.MODEL?.startsWith('claude')) {
    if (!process.env.ANTHROPIC_API_KEY) throw new Error('Missing ANTHROPIC_API_KEY')
    return anthropic(process.env.MODEL)
  } else {
    const isDefaultZen =
      baseURL === 'https://opencode.ai/zen/v1' &&
      !process.env.MODEL &&
      !process.env.PROVIDER_API_KEY
    debug('Default Zen Configuration:', isDefaultZen)
    // NOTE: AI SDK appends a suffix to the UA: '<userAgent> ai-sdk/provider-utils/x runtime/node'
    const userAgent = providerUserAgent ?? (isDefaultZen ? 'opencode/version' : undefined)
    debug('User-Agent:', userAgent)
    const provider = createOpenAICompatible({
      name: 'zen',
      baseURL: baseURL,
      apiKey: process.env.PROVIDER_API_KEY,
      includeUsage: true,
      ...(userAgent ? { headers: { 'User-Agent': userAgent } } : {}),
    })
    return provider(process.env.MODEL || 'big-pickle') // NOSONAR
  }
}

type JsonRecord = Record<string, any>

function getProviderOptions(): JsonRecord | undefined {
  if (!process.env.PROVIDER_OPTIONS) return
  try {
    return JSON.parse(process.env.PROVIDER_OPTIONS) as JsonRecord
  } catch (e) {
    console.error('error parsing PROVIDER_OPTIONS as JSON:', e)
  }
}

function isFlexUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const e = error as JsonRecord
  if (e.code === 'flex_unavailable') return true
  const nested = e.error
  if (nested && typeof nested === 'object') {
    const n = nested as JsonRecord
    if (n.code === 'flex_unavailable') return true
  }
  // Some SDK/provider wrappers include the code in data/body
  const data = e.data
  if (data && typeof data === 'object') {
    const d = data as JsonRecord
    if (d.code === 'flex_unavailable') return true
    const de = d.error
    if (de && typeof de === 'object' && (de as JsonRecord).code === 'flex_unavailable') return true
  }
  return false
}

function hasFlexServiceTier(options: unknown): boolean {
  if (!options || typeof options !== 'object') return false
  for (const value of Object.values(options as JsonRecord)) {
    if (value && typeof value === 'object') {
      const v = value as JsonRecord
      if (String(v.serviceTier).toLowerCase() === 'flex') return true
    }
  }
  return false
}

function withoutFlex(options: JsonRecord | undefined): JsonRecord | undefined {
  if (!options) return options
  let changed = false
  const next: JsonRecord = {}
  for (const [provider, value] of Object.entries(options)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const v = { ...(value as JsonRecord) }
      if (String(v.serviceTier).toLowerCase() === 'flex') {
        delete v.serviceTier
        changed = true
      }
      next[provider] = v
    } else {
      next[provider] = value
    }
  }
  return changed ? next : options
}

function getFlexFallbackEnabled(bodyValue: unknown): boolean {
  if (typeof bodyValue === 'boolean') return bodyValue
  return flexFallback
}

function logProviderOptions(options: JsonRecord | undefined) {
  debug('providerOptions:', options)
}

async function onStreamError({ error }: { error: unknown }) {
  console.error('error:', error)
}

async function onStreamEnd({ finalStep, finishReason, text, usage }: GenerateTextEndEvent) {
  debug('reasoning:', finalStep.reasoningText)
  debug('response:', text)
  debug('usage:', usage)
  debug('finishReason:', finishReason)
}
