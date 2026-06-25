require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const PDFDocument = require('pdfkit');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const RAPIDAPI_KEY = process.env.RAPIDAPI_KEY;

// ── FLIGHTS-SKY: FLIGHT SEARCH ──
async function searchFlights({ originLocationCode, destinationLocationCode, departureDate, returnDate, adults = 1, travelClass = 'ECONOMY' }) {
  const cabinMap = { ECONOMY: 'economy', PREMIUM_ECONOMY: 'premium_economy', BUSINESS: 'business', FIRST: 'first' };

  const isRoundTrip = !!returnDate;
  const endpoint = isRoundTrip ? 'search-roundtrip' : 'search-one-way';

  const params = new URLSearchParams({
    fromEntityId: originLocationCode.toUpperCase(),
    toEntityId: destinationLocationCode.toUpperCase(),
    departDate: departureDate,
    adults: String(adults),
    cabinClass: cabinMap[travelClass] || 'economy',
    currency: 'USD',
  });
  if (isRoundTrip) params.set('returnDate', returnDate);

  const res = await fetch(
    `https://flights-sky.p.rapidapi.com/flights/${endpoint}?${params}`,
    { headers: { 'X-RapidAPI-Key': RAPIDAPI_KEY, 'X-RapidAPI-Host': 'flights-sky.p.rapidapi.com' } }
  );
  return res.json();
}

// ── BOOKING.COM: CITY LOOKUP ──
async function getBookingDestination(query) {
  const res = await fetch(
    `https://booking-com15.p.rapidapi.com/api/v1/hotels/searchDestination?query=${encodeURIComponent(query)}`,
    { headers: { 'X-RapidAPI-Key': RAPIDAPI_KEY, 'X-RapidAPI-Host': 'booking-com15.p.rapidapi.com' } }
  );
  const data = await res.json();
  const dest = data.data?.find(d => ['city', 'district', 'region'].includes(d.dest_type)) || data.data?.[0];
  if (!dest) throw new Error(`Destination not found: ${query}`);
  return { dest_id: dest.dest_id, dest_type: dest.dest_type };
}

// ── BOOKING.COM: HOTEL SEARCH ──
async function searchHotels({ cityCode, checkInDate, checkOutDate, adults = 1 }) {
  const destination = await getBookingDestination(cityCode);

  const params = new URLSearchParams({
    dest_id: destination.dest_id,
    search_type: destination.dest_type,
    arrival_date: checkInDate,
    departure_date: checkOutDate,
    adults: String(adults),
    currency_code: 'USD',
    languagecode: 'en-us',
    sort_by: 'price',
  });

  const res = await fetch(
    `https://booking-com15.p.rapidapi.com/api/v1/hotels/searchHotels?${params}`,
    { headers: { 'X-RapidAPI-Key': RAPIDAPI_KEY, 'X-RapidAPI-Host': 'booking-com15.p.rapidapi.com' } }
  );
  return res.json();
}

// ── DATA PARSERS ──
function fmtTime(iso) { return iso ? iso.slice(11, 16) : ''; }
function fmtDate(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString('en', { month: 'short', day: 'numeric' });
}
function fmtMins(mins) {
  const h = Math.floor(mins / 60), m = mins % 60;
  return h && m ? `${h}h ${m}m` : h ? `${h}h` : `${m}m`;
}

function parseLeg(leg) {
  if (!leg) return null;
  return {
    from: leg.origin?.id || '',
    to: leg.destination?.id || '',
    depTime: fmtTime(leg.departure),
    arrTime: fmtTime(leg.arrival),
    depDate: fmtDate(leg.departure),
    depDateRaw: leg.departure?.slice(0, 10) || '',
    duration: fmtMins(leg.durationInMinutes || 0),
    stops: leg.stopCount || 0,
  };
}

function parseFlights(raw) {
  const itineraries = raw?.data?.itineraries || [];
  if (!itineraries.length) return [];
  return itineraries.slice(0, 5).map(it => {
    const leg = it.legs?.[0];
    const retLeg = it.legs?.[1] || null;
    const carrier = leg?.carriers?.marketing?.[0];
    return {
      id: it.id,
      price: Math.round(it.price?.raw || 0),
      currency: 'USD',
      airlineName: carrier?.name || 'Unknown Airline',
      carrierCode: carrier?.alternateId || '',
      outbound: parseLeg(leg),
      returnFlight: parseLeg(retLeg),
      seatsLeft: null,
    };
  });
}

function parseHotels(raw, checkInDate, checkOutDate) {
  const hotels = raw?.data?.hotels || [];
  if (!hotels.length) return [];
  return hotels.slice(0, 6).map(h => {
    const p = h.property;
    const price = p?.priceBreakdown?.grossPrice?.value;
    return {
      hotelId: h.hotel_id,
      name: p?.name || 'Hotel',
      stars: parseInt(p?.accuratePropertyClass) || 0,
      price: price ? Math.round(price) : null,
      currency: p?.priceBreakdown?.grossPrice?.currency || 'USD',
      reviewScore: p?.reviewScore ? parseFloat(p.reviewScore).toFixed(1) : null,
      reviewWord: p?.reviewScoreWord || '',
      checkIn: checkInDate,
      checkOut: checkOutDate,
    };
  });
}

function formatFlightsForAI(flights, args) {
  if (!flights.length) {
    return `No flights found from ${args.originLocationCode} to ${args.destinationLocationCode} on ${args.departureDate}. Try different dates or airports.`;
  }
  const tripType = args.returnDate ? 'round-trip' : 'one-way';
  const lines = flights.map((f, i) => {
    const stops = f.outbound.stops === 0 ? 'non-stop' : `${f.outbound.stops} stop(s)`;
    return `${i + 1}. ${f.airlineName} — $${f.price} | ${f.outbound.depTime}→${f.outbound.arrTime} | ${f.outbound.duration} | ${stops}`;
  });
  return `Found ${flights.length} ${tripType} flights from ${args.originLocationCode} to ${args.destinationLocationCode} on ${args.departureDate}:\n\n${lines.join('\n')}\n\nFlight cards with booking links shown to user.`;
}

function formatHotelsForAI(hotels, args) {
  if (!hotels.length) {
    return `No hotels found in ${args.cityCode} for the selected dates.`;
  }
  const lines = hotels.map((h, i) => {
    const price = h.price ? `$${h.price} total` : 'price on request';
    const score = h.reviewScore ? ` · ${h.reviewScore}/10` : '';
    return `${i + 1}. ${h.name} — ${price}${score}`;
  });
  return `Found ${hotels.length} hotels in ${args.cityCode} (${args.checkInDate} → ${args.checkOutDate}):\n\n${lines.join('\n')}\n\nHotel cards with Booking.com links shown to user.`;
}

// ── JSEARCH: JOB SEARCH ──
async function searchJobs({ query, location, employmentType, datePosted = 'all' }) {
  const q = location ? `${query} in ${location}` : query;
  const params = new URLSearchParams({ query: q, page: '1', num_pages: '1', date_posted: datePosted });
  if (employmentType) params.set('employment_types', employmentType);

  const res = await fetch(
    `https://jsearch.p.rapidapi.com/search?${params}`,
    { headers: { 'X-RapidAPI-Key': RAPIDAPI_KEY, 'X-RapidAPI-Host': 'jsearch.p.rapidapi.com' } }
  );
  return res.json();
}

function parseJobs(raw) {
  const jobs = raw?.data || [];
  if (!jobs.length) return [];
  return jobs.slice(0, 6).map(j => ({
    id: j.job_id,
    title: j.job_title || 'Job',
    company: j.employer_name || 'Company',
    location: [j.job_city, j.job_state, j.job_country].filter(Boolean).join(', '),
    isRemote: !!j.job_is_remote,
    employmentType: j.job_employment_type || 'FULLTIME',
    applyLink: j.job_apply_link || j.job_google_link || '',
    postedAt: j.job_posted_at_datetime_utc ? j.job_posted_at_datetime_utc.slice(0, 10) : '',
    salaryMin: j.job_min_salary || null,
    salaryMax: j.job_max_salary || null,
    salaryCurrency: j.job_salary_currency || 'USD',
    salaryPeriod: j.job_salary_period || '',
  }));
}

function formatJobsForAI(jobs, args) {
  if (!jobs.length) {
    return `No jobs found for "${args.query}"${args.location ? ' in ' + args.location : ''}. Try broader keywords or a different location.`;
  }
  const lines = jobs.map((j, i) => {
    const loc = j.isRemote ? 'Remote' : (j.location || 'Location not specified');
    return `${i + 1}. ${j.title} at ${j.company} — ${loc}`;
  });
  return `Found ${jobs.length} jobs for "${args.query}":\n\n${lines.join('\n')}\n\nJob cards with apply links shown to user.`;
}

// ── JOB TOOLS ──
const JOB_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'search_jobs',
      description: 'Search real job listings from thousands of sources worldwide. Use when user wants to find job openings by title, skill, or location.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Job title, role, or skills. e.g. "Software Engineer", "Marketing Manager", "Lawyer"' },
          location: { type: 'string', description: 'City, country, or "Remote". e.g. "Dubai", "London", "Remote"' },
          employmentType: { type: 'string', enum: ['FULLTIME', 'PARTTIME', 'CONTRACTOR', 'INTERN'], description: 'Type of employment' },
          datePosted: { type: 'string', enum: ['all', 'today', '3days', 'week', 'month'], description: 'How recently the job was posted', default: 'all' },
        },
        required: ['query'],
      },
    },
  },
];

// ── JOBS CHAT LOOP ──
async function runJobsChat(messages) {
  const system = {
    role: 'system',
    content: `You are Helpa's Job Search Agent — a friendly, expert career and recruitment assistant with access to real-time job listings worldwide.

JOB SEARCH: When a user wants to find jobs, gather the job title/role and optionally location, employment type, and how recently posted. Then call search_jobs. After results are shown, give a brief summary and tips for applying.

You also help with interview prep, CV tips, salary negotiation, and career guidance. Always respond in the same language the user writes in (English or Arabic).`,
  };

  let conversation = [system, ...messages];
  let collectedData = {};

  for (let i = 0; i < 5; i++) {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: conversation,
        tools: JOB_TOOLS,
        tool_choice: 'auto',
        temperature: 0.7,
        max_tokens: 1200,
      }),
    });

    const data = await res.json();
    if (data.error) throw new Error(data.error.message);

    const choice = data.choices[0];
    const msg = choice.message;

    if (choice.finish_reason === 'stop') {
      return { reply: msg.content, ...collectedData };
    }

    if (choice.finish_reason === 'tool_calls') {
      conversation.push(msg);
      for (const tc of msg.tool_calls) {
        const args = JSON.parse(tc.function.arguments);
        let toolResult;
        try {
          const raw = await searchJobs(args);
          const parsed = parseJobs(raw);
          collectedData.jobs = parsed;
          collectedData.jobArgs = args;
          toolResult = formatJobsForAI(parsed, args);
        } catch (err) {
          toolResult = `Search error: ${err.message}`;
        }
        conversation.push({ role: 'tool', tool_call_id: tc.id, content: toolResult });
      }
    }
  }

  return { reply: 'Sorry, could not complete the search.', ...collectedData };
}

// ── TRAVEL TOOLS ──
const TRAVEL_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'search_flights',
      description: 'Search available flights with real-time pricing via Skyscanner. Use IATA airport codes. DXB=Dubai, LHR=London Heathrow, LGW=London Gatwick, JFK=New York JFK, CDG=Paris, SIN=Singapore, BKK=Bangkok, FCO=Rome, BCN=Barcelona, IST=Istanbul, DOH=Doha, AUH=Abu Dhabi, CAI=Cairo, AMM=Amman, BEY=Beirut.',
      parameters: {
        type: 'object',
        properties: {
          originLocationCode: { type: 'string', description: 'IATA origin airport code e.g. DXB' },
          destinationLocationCode: { type: 'string', description: 'IATA destination airport code e.g. LHR' },
          departureDate: { type: 'string', description: 'Departure date YYYY-MM-DD' },
          returnDate: { type: 'string', description: 'Return date YYYY-MM-DD (round trips only)' },
          adults: { type: 'integer', description: 'Number of adult passengers', default: 1 },
          travelClass: { type: 'string', enum: ['ECONOMY', 'PREMIUM_ECONOMY', 'BUSINESS', 'FIRST'], default: 'ECONOMY' },
        },
        required: ['originLocationCode', 'destinationLocationCode', 'departureDate'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_hotels',
      description: 'Search available hotels with real-time pricing via Booking.com. Use IATA city codes or city names. LON=London, DXB=Dubai, NYC=New York, PAR=Paris, SIN=Singapore, BKK=Bangkok, ROM=Rome, BCN=Barcelona, IST=Istanbul, DOH=Doha, AMS=Amsterdam, DUB=Dublin.',
      parameters: {
        type: 'object',
        properties: {
          cityCode: { type: 'string', description: 'IATA city code or city name e.g. LON, DXB, Paris' },
          checkInDate: { type: 'string', description: 'Check-in date YYYY-MM-DD' },
          checkOutDate: { type: 'string', description: 'Check-out date YYYY-MM-DD' },
          adults: { type: 'integer', description: 'Number of adult guests', default: 1 },
        },
        required: ['cityCode', 'checkInDate', 'checkOutDate'],
      },
    },
  },
];

// ── OPENAI TOOL-CALLING LOOP ──
async function runTravelChat(messages) {
  const today = new Date().toISOString().split('T')[0];
  const system = {
    role: 'system',
    content: `You are Helpa's Travel Agent — a warm, expert AI assistant with access to real-time flight and hotel search. Today is ${today}.

FLIGHTS: When a user wants to search flights, gather origin, destination, date(s), passengers, and cabin class. Convert city names to IATA airport codes, then call search_flights.

HOTELS: When a user wants to search hotels, gather city, check-in/out dates, and guests. Then call search_hotels.

After results are shown, give a brief natural summary. For visa questions, answer from knowledge. Always respond in the same language the user writes in (English or Arabic).`,
  };

  let conversation = [system, ...messages];
  let collectedData = {};

  for (let i = 0; i < 6; i++) {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: conversation,
        tools: TRAVEL_TOOLS,
        tool_choice: 'auto',
        temperature: 0.7,
        max_tokens: 1200,
      }),
    });

    const data = await res.json();
    if (data.error) throw new Error(data.error.message);

    const choice = data.choices[0];
    const msg = choice.message;

    if (choice.finish_reason === 'stop') {
      return { reply: msg.content, ...collectedData };
    }

    if (choice.finish_reason === 'tool_calls') {
      conversation.push(msg);
      for (const tc of msg.tool_calls) {
        const fn = tc.function.name;
        const args = JSON.parse(tc.function.arguments);
        let toolResult;
        try {
          if (fn === 'search_flights') {
            const raw = await searchFlights(args);
            const parsed = parseFlights(raw);
            collectedData.flights = parsed;
            collectedData.flightArgs = args;
            toolResult = formatFlightsForAI(parsed, args);
          } else if (fn === 'search_hotels') {
            const raw = await searchHotels(args);
            const parsed = parseHotels(raw, args.checkInDate, args.checkOutDate);
            collectedData.hotels = parsed;
            collectedData.hotelArgs = args;
            toolResult = formatHotelsForAI(parsed, args);
          }
        } catch (err) {
          toolResult = `Search error: ${err.message}`;
        }
        conversation.push({ role: 'tool', tool_call_id: tc.id, content: toolResult });
      }
    }
  }

  return { reply: 'Sorry, could not complete the search.', ...collectedData };
}

// ── TWITTER241: TRENDING TOPICS ──
const WOEID_MAP = {
  worldwide: 1, uae: 23424818, usa: 23424977,
  uk: 23424975, saudi: 23424916, egypt: 23424950,
  jordan: 23424860, kuwait: 23424870,
};

async function getTwitterTrends(woeid = 1) {
  const res = await fetch(
    `https://twitter241.p.rapidapi.com/trends?woeid=${woeid}`,
    { headers: { 'X-RapidAPI-Key': RAPIDAPI_KEY, 'X-RapidAPI-Host': 'twitter241.p.rapidapi.com' } }
  );
  return res.json();
}

function parseTwitterTrends(raw) {
  const list = raw?.[0]?.trends || raw?.trends || [];
  return list.slice(0, 10).map(t => ({
    name: t.name || '',
    volume: t.tweet_volume ? `${(t.tweet_volume / 1000).toFixed(0)}K tweets` : null,
    url: t.url || '',
    platform: 'Twitter/X',
  }));
}

function formatTrendsForAI(trends, country) {
  if (!trends.length) return `No trending topics found for ${country}.`;
  const lines = trends.map((t, i) => `${i + 1}. ${t.name}${t.volume ? ' (' + t.volume + ')' : ''}`);
  return `Currently trending on Twitter/X in ${country}:\n\n${lines.join('\n')}\n\nTrend cards shown to user.`;
}

// ── SOCIAL TOOLS ──
const SOCIAL_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'get_trending_topics',
      description: 'Fetch real-time trending topics and hashtags from Twitter/X. Use when user wants to see what is trending now, needs hashtag ideas, or wants to create content around current trends.',
      parameters: {
        type: 'object',
        properties: {
          country: {
            type: 'string',
            enum: ['worldwide', 'uae', 'usa', 'uk', 'saudi', 'egypt', 'jordan', 'kuwait'],
            description: 'Country to get trends for. Default: worldwide.',
          },
        },
        required: [],
      },
    },
  },
];

// ── SOCIAL CHAT LOOP ──
async function runSocialChat(messages) {
  const system = {
    role: 'system',
    content: `You are Helpa's Social Media Agent — an expert digital strategist and creative content coach with access to real-time Twitter/X trends.

TRENDS: When a user wants trending topics, hashtags, or wants to know what's popular right now, call get_trending_topics with the appropriate country. After results are shown, suggest 3 specific content ideas based on the top trends.

You also help with: caption writing, content calendars, hashtag strategy, platform-specific growth tips (Instagram, TikTok, LinkedIn, Twitter/X, YouTube), personal branding, and posting schedules.

Always respond in the same language the user writes in (English or Arabic). Be creative, energetic, and trend-aware.`,
  };

  let conversation = [system, ...messages];
  let collectedData = {};

  for (let i = 0; i < 5; i++) {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: conversation,
        tools: SOCIAL_TOOLS,
        tool_choice: 'auto',
        temperature: 0.8,
        max_tokens: 1400,
      }),
    });

    const data = await res.json();
    if (data.error) throw new Error(data.error.message);

    const choice = data.choices[0];
    const msg = choice.message;

    if (choice.finish_reason === 'stop') {
      return { reply: msg.content, ...collectedData };
    }

    if (choice.finish_reason === 'tool_calls') {
      conversation.push(msg);
      for (const tc of msg.tool_calls) {
        const args = JSON.parse(tc.function.arguments);
        let toolResult;
        try {
          const country = args.country || 'worldwide';
          const woeid = WOEID_MAP[country] || 1;
          const raw = await getTwitterTrends(woeid);
          const parsed = parseTwitterTrends(raw);
          collectedData.trends = parsed;
          collectedData.trendCountry = country;
          toolResult = formatTrendsForAI(parsed, country);
        } catch (err) {
          toolResult = `Could not fetch trends: ${err.message}`;
        }
        conversation.push({ role: 'tool', tool_call_id: tc.id, content: toolResult });
      }
    }
  }

  return { reply: 'Sorry, could not complete the request.', ...collectedData };
}

// ── GENERIC CHAT (Finance / Career / Business / CV) — streaming SSE ──
app.post('/api/chat', async (req, res) => {
  try {
    const { messages, systemPrompt } = req.body;
    if (!messages?.length) return res.status(400).json({ error: 'messages required' });

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const upstream = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: systemPrompt ? [{ role: 'system', content: systemPrompt }, ...messages] : messages,
        stream: true, max_tokens: 1200, temperature: 0.72,
      }),
    });

    if (!upstream.ok) {
      const err = await upstream.json();
      res.write(`data: ${JSON.stringify({ error: err.error?.message || 'OpenAI error' })}\n\n`);
      return res.end();
    }

    for await (const chunk of upstream.body) {
      res.write(chunk);
    }
    res.end();
  } catch (err) {
    console.error('[chat]', err.message);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// ── ROUTES ──
app.post('/api/social/chat', async (req, res) => {
  try {
    const { messages } = req.body;
    if (!messages?.length) return res.status(400).json({ error: 'messages required' });
    const result = await runSocialChat(messages);
    res.json(result);
  } catch (err) {
    console.error('[social/chat]', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/jobs/chat', async (req, res) => {
  try {
    const { messages } = req.body;
    if (!messages?.length) return res.status(400).json({ error: 'messages required' });
    const result = await runJobsChat(messages);
    res.json(result);
  } catch (err) {
    console.error('[jobs/chat]', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/travel/chat', async (req, res) => {
  try {
    const { messages } = req.body;
    if (!messages?.length) return res.status(400).json({ error: 'messages required' });
    const result = await runTravelChat(messages);
    res.json(result);
  } catch (err) {
    console.error('[travel/chat]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── CV ANALYZER ──
app.post('/api/cv/analyze', upload.single('cv'), async (req, res) => {
  try {
    let cvText = '';

    if (req.file) {
      const parsed = await pdfParse(req.file.buffer);
      cvText = parsed.text;
    } else if (req.body.text) {
      cvText = req.body.text;
    } else {
      return res.status(400).json({ error: 'No CV provided.' });
    }

    if (cvText.trim().length < 50) {
      return res.status(400).json({ error: 'CV text too short or could not be extracted.' });
    }

    const targetRole = req.body.targetRole || '';
    const targetLine = targetRole ? `The candidate is targeting the role: "${targetRole}".` : '';

    const prompt = `You are an expert CV/resume reviewer and career coach. Analyze the CV below and return ONLY a valid JSON object (no markdown, no explanation outside JSON).

${targetLine}

Return this exact JSON structure:
{
  "overallScore": <number 1-10>,
  "atsScore": <number 1-10>,
  "atsPassed": <true|false>,
  "summary": "<2 sentence overall impression>",
  "strengths": ["<strength 1>", "<strength 2>", "<strength 3>"],
  "weaknesses": ["<weakness 1>", "<weakness 2>", "<weakness 3>"],
  "sections": {
    "summary": { "score": <1-10>, "feedback": "<tip>" },
    "experience": { "score": <1-10>, "feedback": "<tip>" },
    "skills": { "score": <1-10>, "feedback": "<tip>" },
    "education": { "score": <1-10>, "feedback": "<tip>" }
  },
  "rewrites": [
    { "original": "<weak line from CV>", "improved": "<stronger rewrite>" },
    { "original": "<weak line from CV>", "improved": "<stronger rewrite>" },
    { "original": "<weak line from CV>", "improved": "<stronger rewrite>" }
  ],
  "missingItems": ["<missing item 1>", "<missing item 2>"]
}

CV:
---
${cvText.slice(0, 6000)}
---`;

    const aiRes = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.4,
        max_tokens: 1800,
      }),
    });

    const aiData = await aiRes.json();
    if (aiData.error) throw new Error(aiData.error.message);

    const raw = aiData.choices[0].message.content.trim();
    const jsonStart = raw.indexOf('{');
    const jsonEnd = raw.lastIndexOf('}');
    const analysis = JSON.parse(raw.slice(jsonStart, jsonEnd + 1));

    res.json({ analysis });
  } catch (err) {
    console.error('[cv/analyze]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── CV GENERATOR ──
app.post('/api/cv/generate', upload.single('cv'), async (req, res) => {
  try {
    let cvText = '';
    if (req.file) {
      const parsed = await pdfParse(req.file.buffer);
      cvText = parsed.text;
    } else if (req.body.text) {
      cvText = req.body.text;
    } else {
      return res.status(400).json({ error: 'No CV provided.' });
    }

    if (cvText.trim().length < 50) {
      return res.status(400).json({ error: 'CV text too short.' });
    }

    const targetRole = req.body.targetRole || '';
    const targetLine = targetRole ? `The candidate is targeting the role: "${targetRole}". Tailor the CV for this role.` : '';

    const prompt = `You are an expert CV writer and career coach. Rewrite the CV below into a polished, professional document. ${targetLine}

Return ONLY a valid JSON object (no markdown, no text outside JSON) with this exact structure:
{
  "name": "<full name from CV, or 'Your Name' if not found>",
  "title": "<professional title / role — inferred from experience or target role>",
  "contact": {
    "email": "<email if found, else ''>",
    "phone": "<phone if found, else ''>",
    "location": "<city/country if found, else ''>",
    "linkedin": "<linkedin URL if found, else ''>"
  },
  "summary": "<3-4 sentence punchy professional summary tailored to their experience and target role>",
  "experience": [
    {
      "role": "<job title>",
      "company": "<company name>",
      "period": "<date range, e.g. Jan 2020 – Present>",
      "bullets": ["<strong action-verb bullet 1>", "<bullet 2>", "<bullet 3>"]
    }
  ],
  "skills": {
    "technical": ["<skill 1>", "<skill 2>"],
    "soft": ["<skill 1>", "<skill 2>"]
  },
  "education": [
    {
      "degree": "<degree name>",
      "institution": "<university/school>",
      "year": "<graduation year or date range>"
    }
  ],
  "certifications": ["<cert 1>", "<cert 2>"],
  "languages": ["<language 1>", "<language 2>"],
  "plainText": "<the full rewritten CV as clean plain text, ready to copy-paste, with sections separated by newlines>"
}

Rules:
- Keep ALL real information from the original CV — do not invent facts
- Rewrite bullet points to start with strong action verbs (e.g. Led, Built, Increased, Managed)
- Make the summary compelling and specific
- If a section has no data, use an empty array []
- certifications and languages: only include if found in original CV
- plainText must be a complete, properly formatted CV as a single string with \\n line breaks

CV to rewrite:
---
${cvText.slice(0, 6000)}
---`;

    const aiRes = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.5,
        max_tokens: 3000,
      }),
    });

    const aiData = await aiRes.json();
    if (aiData.error) throw new Error(aiData.error.message);

    const raw = aiData.choices[0].message.content.trim();
    const jsonStart = raw.indexOf('{');
    const jsonEnd = raw.lastIndexOf('}');
    const generated = JSON.parse(raw.slice(jsonStart, jsonEnd + 1));

    res.json({ generated });
  } catch (err) {
    console.error('[cv/generate]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── CV PDF GENERATOR ──
app.post('/api/cv/pdf', upload.single('photo'), (req, res) => {
  try {
    const cv = JSON.parse(req.body?.cv || '{}');
    if (!cv || !cv.name) return res.status(400).json({ error: 'No CV data provided.' });
    const photoBuffer = req.file?.buffer || null;

    // ── Dimensions ──
    const PW = 595.28, PH = 841.89;
    const SB  = 178;          // sidebar width
    const SM  = 18;           // sidebar inner margin
    const SCW = SB - SM * 2;  // sidebar content width
    const CX  = SB + 32;      // main content x
    const CW  = PW - CX - 28; // main content width

    // ── Palette ──
    const AMBER   = '#F0A500';
    const AMBER_D = '#B97A00';
    const SB_BG   = '#111827';
    const SB_TEXT = '#E5E7EB';
    const SB_DIM  = '#9CA3AF';
    const MN_TEXT = '#111827';
    const MN_BODY = '#374151';
    const MN_DIM  = '#9CA3AF';
    const MN_DIV  = '#E5E7EB';

    const doc = new PDFDocument({ size: 'A4', margin: 0,
      info: { Title: `${cv.name} — CV`, Author: cv.name } });
    const safe = (cv.name || 'CV').replace(/[^a-zA-Z0-9 ]/g, '').trim().replace(/\s+/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safe}_CV.pdf"`);
    doc.pipe(res);

    // ── Page backgrounds ──
    function drawBg() {
      doc.rect(0, 0, SB, PH).fill(SB_BG);
      doc.rect(SB, 0, PW - SB, PH).fill('#FFFFFF');
      // thin amber separator line
      doc.rect(SB, 0, 1, PH).fill(AMBER);
    }
    drawBg();

    // ─────────────────────────────────────
    // SIDEBAR  (contact only)
    // ─────────────────────────────────────

    // Photo or initials circle
    const cr = 38, cx = SB / 2, photoY = 22;
    if (photoBuffer) {
      // Clip photo into circle
      doc.save();
      doc.circle(cx, photoY + cr, cr).clip();
      doc.image(photoBuffer, cx - cr, photoY, { width: cr * 2, height: cr * 2, cover: [cr * 2, cr * 2] });
      doc.restore();
      // Amber ring
      doc.circle(cx, photoY + cr, cr).lineWidth(2.5).strokeColor(AMBER).stroke();
    } else {
      doc.circle(cx, photoY + cr, cr).fill(AMBER);
      const nameParts = (cv.name || '?').trim().split(/\s+/);
      const ini = ((nameParts[0]?.[0] || '') + (nameParts[nameParts.length > 1 ? 1 : 0]?.[0] || '')).toUpperCase();
      doc.fontSize(20).font('Helvetica-Bold').fillColor(SB_BG)
         .text(ini, cx - cr, photoY + cr - 13, { width: cr * 2, align: 'center' });
    }

    // Name + title below photo
    const nameY = photoY + cr * 2 + 12;
    doc.fontSize(12).font('Helvetica-Bold').fillColor('#FFFFFF')
       .text(cv.name || '', SM, nameY, { width: SCW, align: 'center', lineGap: 2 });
    const titleY = doc.y + 3;
    doc.fontSize(8.5).font('Helvetica').fillColor(AMBER)
       .text(cv.title || '', SM, titleY, { width: SCW, align: 'center', lineGap: 2 });

    let sy = doc.y + 18;

    // Sidebar section heading
    function sbHead(label) {
      if (sy > PH - 40) return false;
      // amber underline
      doc.moveTo(SM, sy).lineTo(SB - SM, sy).lineWidth(1).strokeColor(AMBER).stroke();
      sy += 7;
      doc.fontSize(7.5).font('Helvetica-Bold').fillColor(AMBER)
         .text(label, SM, sy, { width: SCW, characterSpacing: 1.5 });
      sy = doc.y + 8;
      return true;
    }

    // Sidebar field: small label + value
    function sbField(label, value) {
      if (!value || sy > PH - 30) return;
      doc.fontSize(6.5).font('Helvetica-Bold').fillColor(AMBER)
         .text(label, SM, sy, { width: SCW, characterSpacing: 0.5 });
      sy = doc.y + 1;
      doc.fontSize(8).font('Helvetica').fillColor(SB_TEXT)
         .text(value, SM, sy, { width: SCW, lineGap: 1 });
      sy = doc.y + 8;
    }

    sbHead('CONTACT');
    sbField('EMAIL',    cv.contact?.email);
    sbField('PHONE',    cv.contact?.phone);
    sbField('LOCATION', cv.contact?.location);
    sbField('LINKEDIN', cv.contact?.linkedin);

    // Helpa branding at very bottom
    doc.fontSize(6.5).font('Helvetica').fillColor('#374151')
       .text('Helpa AI', SM, PH - 16, { width: SCW, align: 'center' });

    // ─────────────────────────────────────
    // MAIN CONTENT  (all details)
    // ─────────────────────────────────────
    let y = 28;

    function newPage() {
      doc.addPage({ size: 'A4', margin: 0 });
      drawBg();
      // re-draw sidebar bg label on new pages
      doc.fontSize(6.5).font('Helvetica').fillColor('#374151')
         .text('Helpa AI', SM, PH - 16, { width: SCW, align: 'center' });
      y = 28;
    }

    function need(px) { if (y + px > PH - 36) newPage(); }

    // Section heading
    function head(label) {
      need(36);
      // amber left bar
      doc.rect(CX, y, 3, 13).fill(AMBER);
      doc.fontSize(8).font('Helvetica-Bold').fillColor(MN_TEXT)
         .text(label, CX + 9, y + 1, { width: CW - 9, characterSpacing: 1.6 });
      y += 19;
      doc.moveTo(CX, y).lineTo(CX + CW, y).lineWidth(0.4).strokeColor(MN_DIV).stroke();
      y += 8;
    }

    // Body paragraph
    function para(text, opts = {}) {
      need(20);
      doc.fontSize(opts.size || 10).font(opts.font || 'Helvetica').fillColor(opts.color || MN_BODY)
         .text(text, CX, y, { width: CW, lineGap: opts.gap || 2.5, align: opts.align || 'left' });
      y = doc.y + (opts.after || 4);
    }

    // Bullet point
    function bullet(text) {
      need(16);
      doc.circle(CX + 4, y + 4.5, 2).fill(AMBER);
      doc.fontSize(9.5).font('Helvetica').fillColor(MN_BODY)
         .text(text, CX + 13, y, { width: CW - 13, lineGap: 2 });
      y = doc.y + 3;
    }

    // Skill tag row (evenly spaced)
    function skillTags(skills) {
      need(20);
      const cols = 3;
      const colW = CW / cols;
      skills.forEach((s, i) => {
        const col = i % cols;
        const row = Math.floor(i / cols);
        const tx = CX + col * colW;
        const ty = y + row * 18;
        doc.circle(tx + 4, ty + 4.5, 2).fill(AMBER);
        doc.fontSize(9.5).font('Helvetica').fillColor(MN_BODY)
           .text(s, tx + 12, ty, { width: colW - 14, lineBreak: false });
      });
      const rows = Math.ceil(skills.length / cols);
      y += rows * 18 + 4;
    }

    // ── Summary ──
    if (cv.summary) {
      head('PROFESSIONAL SUMMARY');
      para(cv.summary, { align: 'justify', after: 14 });
    }

    // ── Experience ──
    if (cv.experience?.length) {
      head('WORK EXPERIENCE');
      cv.experience.forEach((exp, i) => {
        need(44);
        const ry = y;
        // Role bold
        doc.fontSize(11).font('Helvetica-Bold').fillColor(MN_TEXT)
           .text(exp.role || '', CX, ry, { width: CW - 90, lineBreak: false });
        // Period right-aligned on same line
        if (exp.period) {
          doc.fontSize(8.5).font('Helvetica').fillColor(MN_DIM)
             .text(exp.period, CX, ry, { width: CW, align: 'right', lineBreak: false });
        }
        y = ry + 15;
        // Company amber italic
        if (exp.company) {
          doc.fontSize(9.5).font('Helvetica-Oblique').fillColor(AMBER)
             .text(exp.company, CX, y);
          y = doc.y + 6;
        }
        (exp.bullets || []).forEach(b => bullet(b));
        // separator between entries
        if (i < cv.experience.length - 1) {
          y += 5;
          doc.moveTo(CX, y).lineTo(CX + CW, y).lineWidth(0.3).strokeColor(MN_DIV).stroke();
          y += 9;
        } else { y += 14; }
      });
    }

    // ── Skills ──
    const allSkills = [...(cv.skills?.technical || []), ...(cv.skills?.soft || [])];
    if (allSkills.length) {
      head('SKILLS');
      skillTags(allSkills);
      y += 8;
    }

    // ── Education ──
    if (cv.education?.length) {
      head('EDUCATION');
      cv.education.forEach((edu, i) => {
        need(36);
        const ey = y;
        doc.fontSize(10.5).font('Helvetica-Bold').fillColor(MN_TEXT)
           .text(edu.degree || '', CX, ey, { width: CW - 70, lineBreak: false });
        if (edu.year) {
          doc.fontSize(8.5).font('Helvetica').fillColor(MN_DIM)
             .text(edu.year, CX, ey, { width: CW, align: 'right', lineBreak: false });
        }
        y = ey + 14;
        if (edu.institution) {
          doc.fontSize(9.5).font('Helvetica-Oblique').fillColor(AMBER)
             .text(edu.institution, CX, y);
          y = doc.y + 10;
        }
      });
    }

    // ── Certifications ──
    if (cv.certifications?.length) {
      head('CERTIFICATIONS');
      cv.certifications.forEach(c => bullet(c));
      y += 8;
    }

    // ── Languages ──
    if (cv.languages?.length) {
      head('LANGUAGES');
      para(cv.languages.join('   |   '), { after: 8 });
    }

    doc.end();
  } catch (err) {
    console.error('[cv/pdf]', err.message);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

app.use(express.static(__dirname));

app.get('/health', (_, res) => res.json({ status: 'ok' }));

app.listen(PORT, () => {
  console.log(`✈  Helpa backend → http://localhost:${PORT}`);
  console.log(`   RapidAPI: ${RAPIDAPI_KEY ? '✓ configured' : '✗ missing RAPIDAPI_KEY'}`);
  console.log(`   OpenAI:   ${process.env.OPENAI_API_KEY ? '✓ configured' : '✗ missing OPENAI_API_KEY'}`);
});
