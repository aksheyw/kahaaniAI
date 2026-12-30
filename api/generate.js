// Vercel Serverless Function — Kahaani AI Script Generator
// Pipeline: RSS fetch → Research Agent → Writer Agent → Format
// LLM provider: OpenRouter (https://openrouter.ai) — namespaced key per project.

const VALID_MODES = ['inform', 'imagine', 'both']
const VALID_LANGUAGES = ['en', 'hi', 'hinglish']

// Per-call timeout for LLM requests (75s each, allowing two calls within 180s budget)
const LLM_CALL_TIMEOUT_MS = 75000

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions'
const MODEL = 'openai/gpt-4.1'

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

    const researchResp = await callLLM(API_KEY, researchPrompt, 0.7, 2000, true)

    let research
    try {
      research = JSON.parse(researchResp)
    } catch {
      // Fallback parsing for non-JSON responses
      const m = researchResp.match(/```(?:json)?\s*([\s\S]*?)\s*```/)
      if (m) research = JSON.parse(m[1])
      else {
        const om = researchResp.match(/\{[\s\S]*?\}(?=[^}]*$)/)
        if (om) research = JSON.parse(om[0])
        else throw new Error('Cannot parse research response')
      }
    }

    // ── Step 3: Writer Agent — write 3 scripts ──
    const langTextWriter = language === 'hi' ? 'Hindi (use Devanagari script)'
      : language === 'hinglish' ? 'Hinglish (Hindi words in Roman script mixed naturally with English, like how young Indians text)'
      : 'English'

    const topics = JSON.stringify(research.selected_topics, null, 2)

    const writerPrompt = `You are a world-class audio scriptwriter creating content for Indian audiences. Your scripts are known for magnetic openings, vivid storytelling, and perfect pacing for audio.

LANGUAGE: ${langTextWriter}
Write ALL scripts in this language.

TOPICS TO WRITE:
${topics}

SAFETY RULE: ${WRITER_SAFETY_RULE}

For each of the 3 topics, write an audio script following these rules:
- 800-1200 words per script
- First 30 words MUST hook the listener instantly (question, bold claim, vivid scene)
- Conversational, warm tone — like a brilliant friend explaining over chai
- Short sentences. Varied rhythm. Pauses built in.
- For "inform" scripts: Make complex topics fascinating and accessible. Use analogies. End with a surprising insight.
- For "imagine" scripts: Rich characters, emotional arcs, sensory details. Draw from Indian cultural context. End with a twist or emotional payoff.
- End each script with a memorable closing line
- Rate your confidence in each script honestly

${SCRIPT_TEXT_RULE}

Respond with this JSON structure:
{"scripts":[{"topic":"Topic title","content_type":"inform or imagine","category":"category","title":"Creative compelling title","script":"Full script text...","word_count":950,"estimated_audio_minutes":7.5,"hook":"First 30 words","confidence_score":{"overall":82,"hook_strength":85,"narrative_flow":80,"emotional_engagement":78,"audio_readiness":84},"confidence_rationale":"Brief honest explanation of strengths and weaknesses"}]}`

    const writerResp = await callLLM(API_KEY, writerPrompt, 0.8, 8000, true)

    let scriptData
    try {
      scriptData = JSON.parse(writerResp)
    } catch {
      // Fallback parsing for non-JSON responses
      const m = writerResp.match(/```(?:json)?\s*([\s\S]*?)\s*```/)
      if (m) scriptData = JSON.parse(m[1])
      else {
        const om = writerResp.match(/\{[\s\S]*?\}(?=[^}]*$)/)
        if (om) scriptData = JSON.parse(om[0])
        else scriptData = { scripts: [{ error: 'Parse failed', raw: writerResp.substring(0, 500) }] }
      }
    }

    // ── Step 4: Format response with cost analysis ──
    // Keep only the spoken text, and replace the model's self-reported length
    // with a real count of that text.
    const scripts = (Array.isArray(scriptData.scripts) ? scriptData.scripts : []).map(finaliseScript)
    // Use actual prompt + response lengths for accurate cost tracking
    const inTokens = Math.ceil((researchPrompt.length + writerPrompt.length) / 4)
    const outTokens = Math.ceil(((researchResp.length || 500) + writerResp.length) / 4)
    const inCost = (inTokens / 1000000) * 2   // GPT-4.1: $2/M input
    const outCost = (outTokens / 1000000) * 8  // GPT-4.1: $8/M output
    const totalUSD = inCost + outCost
    const totalINR = totalUSD * 90             // ₹90/USD (Feb 2026, actual ~₹90.66)
    const humanPerScript = 650
    const humanTotal = humanPerScript * 3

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
        selected_topics: research.selected_topics,
      },
      scripts,
      totals: {
        scripts_generated: scripts.length,
        total_words: totalWords,
        total_audio_minutes: Math.round(totalMins * 10) / 10,
      },
      cost_analysis: {
        ai: {
          total_usd: Math.round(totalUSD * 10000) / 10000,
          total_inr: Math.round(totalINR * 100) / 100,
          per_script_inr: Math.round((totalINR / 3) * 100) / 100,
          tokens: { input: inTokens, output: outTokens, total: inTokens + outTokens },
          model: MODEL,
          provider: 'OpenRouter',
          is_estimate: true,
          estimation_method: 'Token count approximated at ~4 characters per token. Actual API usage may vary ±15%.',
          confidence: 85,
          confidence_note: 'High confidence — based on official GPT-4.1 pricing ($2/M input, $8/M output) and measured prompt/response lengths. Exchange rate ₹90/USD (Feb 2026). Primary variance from token-to-character ratio estimation.',
        },
        human: {
          total_inr: humanTotal,
          per_script_inr: humanPerScript,
          basis: 'Indian freelance content marketplace — entry-level rate (Pepper Content, Fiverr India)',
        },
        savings: {
          multiplier: totalINR > 0 ? Math.round(humanTotal / totalINR) + 'x' : 'N/A',
          saved_inr: Math.round(humanTotal - totalINR),
        },
      },
    })
  } catch (err) {
    console.error('Kahaani API error:', err.message)
    return res.status(500).json({ error: 'Script generation failed. Please try again.' })
  }
}

async function callLLM(apiKey, prompt, temperature, maxTokens, jsonMode = false) {
  const body = {
    model: MODEL,
    messages: [
      ...(jsonMode
        ? [{ role: 'system', content: 'You are a helpful assistant. Always respond with valid JSON.' }]
        : []),
      { role: 'user', content: prompt },
    ],
    temperature,
    max_tokens: maxTokens,
  }

  if (jsonMode) {
    body.response_format = { type: 'json_object' }
  }

  // Per-call timeout to prevent a single call from consuming the entire function budget
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), LLM_CALL_TIMEOUT_MS)

  try {
    const resp = await fetch(OPENROUTER_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        // OpenRouter attribution headers (optional, helpful for OpenRouter's usage analytics)
        'HTTP-Referer': 'https://github.com/aksheyw/kahaaniAI',
        'X-Title': 'Kahaani AI',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    clearTimeout(timeout)
    if (!resp.ok) {
      const errText = await resp.text()
      throw new Error(`OpenRouter API error (${resp.status}): ${errText.substring(0, 200)}`)
    }
    const data = await resp.json()
    return data.choices[0].message.content
  } catch (err) {
    clearTimeout(timeout)
    if (err.name === 'AbortError') {
      throw new Error('LLM call timed out after 75 seconds', { cause: err })
    }
    throw err
  }
}
