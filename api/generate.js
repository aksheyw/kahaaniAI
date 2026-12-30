// Vercel Serverless Function — Kahaani AI Script Generator
// Pipeline: RSS fetch → Research Agent → Writer Agent → Format
// LLM provider: OpenRouter (https://openrouter.ai) — namespaced key per project.

const VALID_MODES = ['inform', 'imagine', 'both']
const VALID_LANGUAGES = ['en', 'hi', 'hinglish']

// Per-call timeout for LLM requests. The research call runs first, then the
// writer calls run side by side, so two 75s windows fit the 180s function budget.
const LLM_CALL_TIMEOUT_MS = 75000

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions'

// The models, in the order the app tries them. If one returns an error (rate
// limit, outage, no credit) or no text, the same prompt goes to the next.
// Each model has its own thinking setting, because one value does not fit both:
// Claude cannot turn thinking off, and DeepSeek at "low" spent about 6,000
// tokens thinking per script and ran out of room (measured 30 Dec 2026).
const PRIMARY_MODEL = 'anthropic/claude-sonnet-5.6'
const FALLBACK_MODEL = 'deepseek/deepseek-v4.1-flash-1214'
const MODEL_CHAIN = [
  { id: PRIMARY_MODEL, reasoning: { effort: 'low' } },
  { id: FALLBACK_MODEL, reasoning: { effort: 'none' } },
]

// List prices in US dollars per million tokens, from the OpenRouter models API
// on 30 Dec 2026. ponytail: a hand-kept table of two models; read prices from
// that API at build time if the list grows or a price changes.
const MODEL_PRICES = {
  [PRIMARY_MODEL]: { label: 'Claude Sonnet 5.6', input: 2, output: 10 },
  [FALLBACK_MODEL]: { label: 'DeepSeek V4.1 Flash', input: 0.15, output: 0.6 },
}
const USD_TO_INR = 90 // fixed rate used for the rupee figures
const HUMAN_RATE_INR_PER_SCRIPT = 650
const SCRIPTS_PER_RUN = 3
const ESTIMATE_CONFIDENCE = 85

// Thinking counts toward max_tokens, so these leave room for it.
const RESEARCH_MAX_TOKENS = 4000
const WRITER_MAX_TOKENS = 10000 // one script; Hindi in Devanagari needs the most

// Limits on the caller's "topics to skip" list. It goes into the prompt, so an
// unbounded list would let one request run up a large input bill.
const MAX_EXCLUDED_TOPICS = 30
const MAX_EXCLUDED_TOPIC_LENGTH = 200

/**
 * Keeps only short text entries, each on one line, from the caller's list.
 */
export function sanitiseExcludedTopics(list) {
  if (!Array.isArray(list)) return []
  return list
    .filter(item => typeof item === 'string')
    .map(item => item.replace(/\s+/g, ' ').trim().slice(0, MAX_EXCLUDED_TOPIC_LENGTH))
    .filter(Boolean)
    .slice(0, MAX_EXCLUDED_TOPICS)
}

// Pace used to turn a word count into audio minutes.
// ponytail: one fixed pace for all three languages. Measure a real narration
// per language if the minutes figure ever feeds a decision.
const NARRATION_WORDS_PER_MINUTE = 150

// The feeds carry the day's real news, including tragedies. The Research Agent
// must not pick those, and the Writer Agent must not dramatise them.
const TOPIC_SAFETY_RULES = `TOPICS YOU MUST NOT SELECT:
- A death, killing, suicide, accident, disaster or attack, or the people affected by one
- A crime, an arrest, a missing person, or a live police or court case
- A private individual who is named or identifiable in the news
Skip every headline that falls under these rules, even if it is the top story.
If fewer than 3 safe headlines remain, choose evergreen Indian themes instead (culture, science, sport, business, history, food, travel).
For "imagine" topics, the angle must use invented characters and invented events. A fictional story must never retell a real recent event that involved real people.`

const WRITER_SAFETY_RULE = 'Never dramatise a real death, crime or accident, and never invent details about a real private individual. If a topic would need that, write about the wider theme instead.'

const SCRIPT_TEXT_RULE = 'The "script" value must contain only the words to be read aloud. Put no labels in it (such as "Hook:" or "Closing line:"), no headings, no word count and no notes.'

// Lines the model sometimes adds after the script, despite the rule above.
const TRAILING_METADATA_LINE = /^\s*(word count|estimated audio minutes|audio minutes|hook)\s*:/i
const CLOSING_LINE_LABEL = /^\s*closing line\s*:\s*/i

/**
 * Returns only the words to be read aloud: drops metadata lines left at the
 * end of the script and removes a "Closing line:" label, keeping its sentence.
 */
export function cleanScript(text) {
  const lines = String(text ?? '').split('\n')
  const isNoise = line => line.trim() === '' || TRAILING_METADATA_LINE.test(line)
  const lastSpokenLine = lines.findLastIndex(line => !isNoise(line))
  return lines
    .slice(0, lastSpokenLine + 1)
    .map(line => line.replace(CLOSING_LINE_LABEL, ''))
    .join('\n')
    .trim()
}

function finaliseScript(entry) {
  if (typeof entry?.script !== 'string') return { ...entry, ...measureScript('') }
  const spokenText = cleanScript(entry.script)
  return { ...entry, script: spokenText, ...measureScript(spokenText) }
}

/**
 * Measures a script from its text. The model also reports a word count and a
 * duration, but it overstates both, so the app counts for itself.
 */
export function measureScript(text) {
  const words = String(text ?? '').trim().split(/\s+/).filter(Boolean).length
  const minutes = Math.round((words / NARRATION_WORDS_PER_MINUTE) * 10) / 10
  return { word_count: words, estimated_audio_minutes: minutes }
}

// Curated fallback topics for when RSS feeds return insufficient results
const FALLBACK_TOPICS = [
  'Indian Space Research Organisation (ISRO) latest mission updates',
  'UPI digital payments revolution in India',
  'Indian Premier League cricket season highlights',
  'Bollywood box office trends and upcoming releases',
  'Indian startup ecosystem funding and growth',
  'Monsoon season impact on Indian agriculture',
  'Ancient Indian mythology retold for modern audiences',
  'Indian street food culture across different states',
  'Indian classical music meets contemporary fusion',
  'Wildlife conservation efforts in Indian national parks',
  'Indian women breaking barriers in tech and business',
  'Festival celebrations across India — traditions and stories',
  'Indian railway journeys — untold stories from the tracks',
  'Rise of Indian gaming and esports community',
  'Traditional Ayurveda meets modern wellness trends',
]

/**
 * Reads the JSON object in a model reply. Handles a bare object, an object in
 * a Markdown code fence, and an object with text around it. Returns null when
 * none of these parses.
 */
function parseModelJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/)
  const braced = text.match(/\{[\s\S]*\}/)
  const candidates = [text, fenced?.[1], braced?.[0]].filter(Boolean)
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate)
    } catch {
      // try the next shape
    }
  }
  return null
}

// The scripts in one Writer reply. A reply that cannot be read becomes one
// entry with no text, so the run still returns the scripts that did work.
function scriptsFromReply(text) {
  const parsed = parseModelJson(text)
  if (!parsed) return [{ error: 'Parse failed', raw: text.substring(0, 500) }]
  return Array.isArray(parsed.scripts) ? parsed.scripts : []
}

function buildWriterPrompt(topic, language) {
  const langTextWriter = language === 'hi' ? 'Hindi (use Devanagari script)'
    : language === 'hinglish' ? 'Hinglish (Hindi words in Roman script mixed naturally with English, like how young Indians text)'
    : 'English'

  return `You are a world-class audio scriptwriter creating content for Indian audiences. Your scripts are known for magnetic openings, vivid storytelling, and perfect pacing for audio.

LANGUAGE: ${langTextWriter}
Write the script in this language.

TOPIC TO WRITE:
${JSON.stringify(topic, null, 2)}

SAFETY RULE: ${WRITER_SAFETY_RULE}

Write one audio script for this topic following these rules:
- 800-1200 words
- First 30 words MUST hook the listener instantly (question, bold claim, vivid scene)
- Conversational, warm tone — like a brilliant friend explaining over chai
- Short sentences. Varied rhythm. Pauses built in.
- For an "inform" script: Make complex topics fascinating and accessible. Use analogies. End with a surprising insight.
- For an "imagine" script: Rich characters, emotional arcs, sensory details. Draw from Indian cultural context. End with a twist or emotional payoff.
- End the script with a memorable closing line
- Rate your confidence in the script honestly

${SCRIPT_TEXT_RULE}

Respond with this JSON structure:
{"scripts":[{"topic":"Topic title","content_type":"inform or imagine","category":"category","title":"Creative compelling title","script":"Full script text...","word_count":950,"estimated_audio_minutes":7.5,"hook":"First 30 words","confidence_score":{"overall":82,"hook_strength":85,"narrative_flow":80,"emotional_engagement":78,"audio_readiness":84},"confidence_rationale":"Brief honest explanation of strengths and weaknesses"}]}`
}

/**
 * The list price of a model, or null when the model is not in the table.
 * Accepts a dated version of a known model, for example "<id>-20261221".
 */
export function priceFor(modelId) {
  if (typeof modelId !== 'string') return null
  const known = Object.keys(MODEL_PRICES).find(id => modelId === id || modelId.startsWith(`${id}-`))
  return known ? MODEL_PRICES[known] : null
}

// One model call's tokens and cost. Uses the API's own token counts when it
// sends them, and a guess of 4 characters per token when it does not.
function costOfCall({ prompt, content, model, usage }) {
  const knownPrice = priceFor(model)
  const hasUsage = Number.isFinite(usage?.prompt_tokens) && Number.isFinite(usage?.completion_tokens)
  const price = knownPrice || MODEL_PRICES[PRIMARY_MODEL]
  const input = hasUsage ? usage.prompt_tokens : Math.ceil(prompt.length / 4)
  const output = hasUsage ? usage.completion_tokens : Math.ceil(content.length / 4)
  return {
    input,
    output,
    usd: (input * price.input + output * price.output) / 1000000,
    measured: hasUsage && knownPrice !== null,
    price,
  }
}

function describePrices(prices) {
  return [...new Set(prices)]
    .map(p => `${p.label} ($${p.input}/M input, $${p.output}/M output tokens)`)
    .join(' and ')
}

/**
 * The cost block of the response: what this run cost, what a freelancer would
 * charge, and the gap between the two.
 */
function buildCostAnalysis(calls) {
  const costs = calls.map(costOfCall)
  const inTokens = costs.reduce((sum, c) => sum + c.input, 0)
  const outTokens = costs.reduce((sum, c) => sum + c.output, 0)
  const totalUSD = costs.reduce((sum, c) => sum + c.usd, 0)
  const totalINR = totalUSD * USD_TO_INR
  const measured = costs.every(c => c.measured)
  const priceNote = `Priced at the list price of ${describePrices(costs.map(c => c.price))} at ₹${USD_TO_INR}/USD.`
  const humanTotal = HUMAN_RATE_INR_PER_SCRIPT * SCRIPTS_PER_RUN

  return {
    ai: {
      total_usd: Math.round(totalUSD * 10000) / 10000,
      total_inr: Math.round(totalINR * 100) / 100,
      per_script_inr: Math.round((totalINR / SCRIPTS_PER_RUN) * 100) / 100,
      tokens: { input: inTokens, output: outTokens, total: inTokens + outTokens },
      model: calls[calls.length - 1].model,
      provider: 'OpenRouter',
      used_fallback: calls.some(c => priceFor(c.model) !== MODEL_PRICES[PRIMARY_MODEL]),
      is_estimate: !measured,
      estimation_method: measured
        ? 'Token counts are the ones the API reported for this run.'
        : 'Token count approximated at ~4 characters per token. Actual API usage may vary ±15%.',
      confidence: measured ? null : ESTIMATE_CONFIDENCE,
      basis_note: measured
        ? `Token counts are the ones the API reported for this run. ${priceNote}`
        : `Token count approximated at ~4 chars/token from measured prompt and response lengths. ${priceNote} Actual cost may vary ±15%.`,
    },
    human: {
      total_inr: humanTotal,
      per_script_inr: HUMAN_RATE_INR_PER_SCRIPT,
      basis: 'Indian freelance content marketplace — entry-level rate (Pepper Content, Fiverr India)',
    },
    savings: {
      multiplier: totalINR > 0 ? Math.round(humanTotal / totalINR) + 'x' : 'N/A',
      saved_inr: Math.round(humanTotal - totalINR),
    },
  }
}

export default async function handler(req, res) {
  // CORS — restrict to same origin in production
  const allowedOrigin = process.env.ALLOWED_ORIGIN || '*'
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin)
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  if (req.method === 'OPTIONS') return res.status(200).end()
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' })

  // Input validation
  const rawMode = req.body?.mode || 'both'
  const rawLang = req.body?.language || 'en'
  const mode = VALID_MODES.includes(rawMode) ? rawMode : 'both'
  const language = VALID_LANGUAGES.includes(rawLang) ? rawLang : 'en'
  const excludeTopics = sanitiseExcludedTopics(req.body?.exclude_topics)

  const API_KEY = process.env.KAHAANI_AI_OPENROUTER_API_KEY
  if (!API_KEY) return res.status(500).json({ error: 'Service not configured' })

  try {
    // ── Step 1: Fetch RSS feeds in parallel ──
    const [newsResp, trendsResp] = await Promise.all([
      fetch('https://news.google.com/rss?hl=en-IN&gl=IN&ceid=IN:en').then(r => r.text()).catch(() => ''),
      fetch('https://trends.google.com/trending/rss?geo=IN').then(r => r.text()).catch(() => ''),
    ])

    function getTitles(xml) {
      const titles = []
      if (!xml) return titles
      const parts = xml.split('<item>')
      for (let i = 1; i < parts.length && titles.length < 15; i++) {
        const a = parts[i].indexOf('<title>')
        const b = parts[i].indexOf('</title>')
        if (a > -1 && b > a) {
          const t = parts[i].substring(a + 7, b)
            .replace(/<!\\[CDATA\\[/g, '').replace(/\\]\\]>/g, '')
            .replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"')
            .trim()
          if (t.length > 3) titles.push(t)
        }
      }
      return titles
    }

    let news = getTitles(newsResp)
    let trends = getTitles(trendsResp)

    // RSS fallback — if feeds return fewer than 5 total items, supplement with curated topics
    const totalFeedItems = news.length + trends.length
    if (totalFeedItems < 5) {
      const shuffled = [...FALLBACK_TOPICS].sort(() => Math.random() - 0.5)
      const needed = Math.max(10 - totalFeedItems, 5)
      const fallbackSlice = shuffled.slice(0, needed)
      news = [...news, ...fallbackSlice]
    }

    const modeText = mode === 'inform' ? 'Educational/Knowledge content only'
      : mode === 'imagine' ? 'Fiction/Drama stories only'
      : 'Mix of both educational and fiction'
    const langText = language === 'hi' ? 'Hindi (Devanagari)'
      : language === 'hinglish' ? 'Hinglish (Hindi-English mix in Roman script)'
      : 'English'

    const newsStr = news.map((t, i) => `${i + 1}. ${t}`).join('\n')
    const trendsStr = trends.map((t, i) => `${i + 1}. ${t}`).join('\n')

    // Build exclusion instruction if there are previously used topics
    const exclusionBlock = excludeTopics.length > 0
      ? `\n\nPREVIOUSLY USED TOPICS (do NOT select any of these or closely related topics):\n${excludeTopics.map((t) => `- ${t}`).join('\n')}\n`
      : ''

    // ── Step 2: Research Agent — select 3 topics ──
    const researchPrompt = `You are a senior content strategist for a premium Indian audio platform. Analyze these trending topics and select 3 for audio scripts.

MODE: ${modeText}
LANGUAGE: ${langText}

NEWS TOPICS (Google News India):
${newsStr}

TRENDING SEARCHES (Google Trends India):
${trendsStr}
${exclusionBlock}
${TOPIC_SAFETY_RULES}

Select exactly 3 topics with highest audio content potential for Indian audiences. Consider cultural relevance, emotional resonance, and timeliness.

Respond with this JSON structure:
{"selected_topics":[{"topic":"Topic title","content_type":"inform or imagine","category":"news|culture|mythology|drama|technology|sports|politics|entertainment|finance|health","angle":"Suggested creative angle","rationale":"Why high potential"}],"research_summary":"2-line summary of trending landscape","topics_analyzed":${news.length + trends.length}}`

    const researchCall = await callLLM(API_KEY, researchPrompt, RESEARCH_MAX_TOKENS)
    const researchResp = researchCall.content

    const research = parseModelJson(researchResp)
    if (!research) throw new Error('Cannot parse research response')

    const selectedTopics = (Array.isArray(research.selected_topics) ? research.selected_topics : [])
      .slice(0, SCRIPTS_PER_RUN)
    if (selectedTopics.length === 0) throw new Error('Research returned no topics')

    // ── Step 3: Writer Agent — one call per topic, all at the same time ──
    // One long call for all three scripts took about a minute. Three short
    // calls side by side finish in the time of the slowest one.
    const writerPrompts = selectedTopics.map(topic => buildWriterPrompt(topic, language))
    const writerCalls = await Promise.all(
      writerPrompts.map(prompt => callLLM(API_KEY, prompt, WRITER_MAX_TOKENS))
    )

    // ── Step 4: Format response with cost analysis ──
    // Keep only the spoken text, and replace the model's self-reported length
    // with a real count of that text.
    const scripts = writerCalls.flatMap(call => scriptsFromReply(call.content)).map(finaliseScript)
    const { totalWords, totalMins } = scripts.reduce(
      (acc, s) => ({
        totalWords: acc.totalWords + (s.word_count || 0),
        totalMins: acc.totalMins + (s.estimated_audio_minutes || 0),
      }),
      { totalWords: 0, totalMins: 0 }
    )

    return res.status(200).json({
      status: 'success',
      product: 'Kahaani AI',
      generated_at: new Date().toISOString(),
      params: { mode, language },
      research: {
        summary: research.research_summary,
        topics_analyzed: research.topics_analyzed,
        sources: ['Google News India', 'Google Trends India'],
        selected_topics: selectedTopics,
      },
      scripts,
      totals: {
        scripts_generated: scripts.length,
        total_words: totalWords,
        total_audio_minutes: Math.round(totalMins * 10) / 10,
      },
      cost_analysis: buildCostAnalysis([
        { prompt: researchPrompt, ...researchCall },
        ...writerCalls.map((call, i) => ({ prompt: writerPrompts[i], ...call })),
      ]),
    })
  } catch (err) {
    console.error('Kahaani API error:', err.message)
    return res.status(500).json({ error: 'Script generation failed. Please try again.' })
  }
}

// Sends one prompt and returns the reply text, the model that answered and the
// token counts. Tries each model in MODEL_CHAIN in turn. Every call asks for a
// JSON reply.
async function callLLM(apiKey, prompt, maxTokens) {
  // One deadline covers every attempt, so a call cannot use more than its
  // share of the function's time budget.
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), LLM_CALL_TIMEOUT_MS)
  const failures = []

  try {
    for (const model of MODEL_CHAIN) {
      try {
        return await askModel(apiKey, model, prompt, maxTokens, controller.signal)
      } catch (err) {
        // A timeout has used the whole budget. Do not start another attempt.
        if (err.name === 'AbortError') {
          throw new Error(`LLM call timed out after ${LLM_CALL_TIMEOUT_MS / 1000} seconds`, { cause: err })
        }
        failures.push(`${model.id}: ${err.message}`)
      }
    }
    throw new Error(`Every model failed. ${failures.join(' | ')}`)
  } finally {
    clearTimeout(timeout)
  }
}

async function askModel(apiKey, model, prompt, maxTokens, signal) {
  const resp = await fetch(OPENROUTER_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
      // OpenRouter attribution headers (optional, helpful for OpenRouter's usage analytics)
      'HTTP-Referer': 'https://github.com/aksheyw/kahaaniAI',
      'X-Title': 'Kahaani AI',
    },
    body: JSON.stringify({
      model: model.id,
      messages: [
        { role: 'system', content: 'You are a helpful assistant. Always respond with valid JSON.' },
        { role: 'user', content: prompt },
      ],
      max_tokens: maxTokens,
      reasoning: model.reasoning,
      response_format: { type: 'json_object' },
    }),
    signal,
  })
  if (!resp.ok) {
    const errText = await resp.text()
    throw new Error(`OpenRouter API error (${resp.status}): ${errText.substring(0, 200)}`)
  }
  const data = await resp.json()
  const content = data.choices?.[0]?.message?.content
  if (typeof content !== 'string' || !content.trim()) {
    // A thinking model can spend its whole token budget before it writes.
    throw new Error(`Model returned no text (finish_reason: ${data.choices?.[0]?.finish_reason})`)
  }
  return { content, model: data.model || model.id, usage: data.usage || null }
}
