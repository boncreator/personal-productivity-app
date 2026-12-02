import { createClient } from 'npm:@supabase/supabase-js@2';

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const publishableKey = Deno.env.get('SUPABASE_PUBLISHABLE_KEY') ?? Deno.env.get('SUPABASE_ANON_KEY')!;
const serviceKey = Deno.env.get('SUPABASE_SECRET_KEY') ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const model = Deno.env.get('GEMINI_MODEL') ?? 'gemini-3.5-flash-lite';
const allowedOrigins = new Set(
  (Deno.env.get('ALLOWED_ORIGINS') ?? 'http://localhost:5173,http://127.0.0.1:5173')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
);

const responseHeaders = (origin: string | null) => {
  if (origin && !allowedOrigins.has(origin)) throw new Error('Origin is not allowed.');
  return {
    'Access-Control-Allow-Origin': origin ?? 'null',
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
    'Content-Type': 'application/json',
  };
};

const json = (body: unknown, status: number, headers: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers });

const sha256 = async (value: string) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const categories = new Set(['personal', 'health', 'learning', 'work', 'planning', 'wellbeing', 'focus']);
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

class AiResponseError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function validateDraft(value: unknown, planDay: number) {
  if (!value || typeof value !== 'object')
    throw new Error('The routine draft was not valid. Please try again.');
  const draft = value as Record<string, unknown>;
  if (
    typeof draft.name !== 'string' ||
    draft.name.length < 1 ||
    draft.name.length > 100 ||
    !Array.isArray(draft.activities)
  ) {
    throw new Error('The routine draft was not valid. Please try again.');
  }
  if (draft.activities.length < 1 || draft.activities.length > 12)
    throw new Error('The daily plan has an invalid number of activities.');
  const activities = draft.activities.map((item) => {
    if (!item || typeof item !== 'object')
      throw new Error('The routine draft was not valid. Please try again.');
    const activity = item as Record<string, unknown>;
    if (
      !Number.isInteger(activity.day) ||
      Number(activity.day) !== planDay ||
      typeof activity.title !== 'string' ||
      activity.title.trim().length < 1 ||
      activity.title.length > 100 ||
      typeof activity.description !== 'string' ||
      activity.description.length > 300 ||
      typeof activity.time !== 'string' ||
      !timePattern.test(activity.time) ||
      (activity.endTime !== null &&
        (typeof activity.endTime !== 'string' || !timePattern.test(activity.endTime))) ||
      typeof activity.category !== 'string' ||
      !categories.has(activity.category) ||
      typeof activity.optional !== 'boolean'
    ) {
      throw new Error('The routine draft included an invalid activity. Please try again.');
    }
    if (typeof activity.endTime === 'string' && activity.endTime <= activity.time) {
      throw new Error('An activity end time must come after its start time. Please ask for another draft.');
    }
    return {
      day: Number(activity.day),
      title: activity.title.trim(),
      description: activity.description.trim(),
      time: activity.time,
      endTime: activity.endTime,
      category: activity.category === 'focus' ? 'foresite' : activity.category,
      optional: activity.optional,
    };
  });
  return { name: draft.name.trim(), activities };
}

const routineSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'activities'],
  properties: {
    name: { type: 'string' },
    activities: {
      type: 'array',
      minItems: 1,
      maxItems: 12,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['day', 'title', 'description', 'time', 'endTime', 'category', 'optional'],
        properties: {
          day: { type: 'integer' },
          title: { type: 'string' },
          description: { type: 'string' },
          time: { type: 'string' },
          endTime: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          category: { type: 'string', enum: [...categories] },
          optional: { type: 'boolean' },
        },
      },
    },
  },
};

Deno.serve(async (request) => {
  const origin = request.headers.get('origin');
  let headers: Record<string, string>;
  try {
    headers = responseHeaders(origin);
  } catch {
    return json({ error: 'Origin is not allowed.' }, 403, { 'Content-Type': 'application/json' });
  }
  if (request.method === 'OPTIONS') return new Response('ok', { headers });
  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, headers);

  const authorization = request.headers.get('authorization');
  if (!authorization?.startsWith('Bearer '))
    return json({ error: 'Sign in to use AI features.' }, 401, headers);
  const userClient = createClient(supabaseUrl, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: authorization } },
  });
  const { data: userResult, error: userError } = await userClient.auth.getUser();
  if (userError || !userResult.user)
    return json({ error: 'Your session expired. Sign in again.' }, 401, headers);
  const userId = userResult.user.id;

  let body: Record<string, unknown>;
  try {
    const declaredLength = Number(request.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > 8000)
      return json({ error: 'Request is too long.' }, 413, headers);
    const reader = request.body?.getReader();
    if (!reader) return json({ error: 'Request body must be valid JSON.' }, 400, headers);
    const chunks: Uint8Array[] = [];
    let byteLength = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > 8000) {
        await reader.cancel();
        return json({ error: 'Request is too long.' }, 413, headers);
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(byteLength);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const raw = new TextDecoder().decode(bytes);
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return json({ error: 'Request body must be a JSON object.' }, 400, headers);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ error: 'Request body must be valid JSON.' }, 400, headers);
  }
  const task = body.task;
  const question = body.question;
  const planDate = body.planDate;
  const validPlanDate =
    typeof planDate === 'string' &&
    datePattern.test(planDate) &&
    Number.isFinite(Date.parse(`${planDate}T12:00:00Z`)) &&
    new Date(`${planDate}T12:00:00Z`).toISOString().slice(0, 10) === planDate;
  const requestId = body.requestId;
  const idempotencyKey = body.idempotencyKey;
  if (
    (task !== 'coach' && task !== 'routine_draft') ||
    typeof question !== 'string' ||
    question.trim().length < 3 ||
    question.length > 1600 ||
    (task === 'routine_draft' && !validPlanDate) ||
    typeof requestId !== 'string' ||
    !uuidPattern.test(requestId) ||
    typeof idempotencyKey !== 'string' ||
    !uuidPattern.test(idempotencyKey) ||
    idempotencyKey !== requestId
  ) {
    return json({ error: 'Please check the request and try again.' }, 400, headers);
  }
  const context = task === 'coach' && body.context && typeof body.context === 'object' ? body.context : {};
  const safeContext: Record<string, number> = {};
  if (context && typeof context === 'object') {
    for (const [key, value] of Object.entries(context as Record<string, unknown>).slice(0, 12)) {
      if (/^[a-zA-Z0-9_]{1,40}$/.test(key) && typeof value === 'number' && Number.isFinite(value)) {
        safeContext[key] = Math.max(0, Math.min(100000, Math.round(value)));
      }
    }
  }
  const planDay =
    task === 'routine_draft' ? ((new Date(`${planDate as string}T12:00:00Z`).getUTCDay() + 6) % 7) + 1 : null;
  const canonicalRequest = JSON.stringify({
    task,
    question: question.trim(),
    context: safeContext,
    planDate: planDate ?? null,
  });
  const requestHash = await sha256(canonicalRequest);
  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const reservationResult = await admin.rpc('reserve_ai_request', {
    p_user_id: userId,
    p_request_id: requestId,
    p_idempotency_key: idempotencyKey,
    p_request_hash: requestHash,
    p_task: task,
    p_provider: 'gemini',
    p_model: model,
    p_estimated_tokens: task === 'routine_draft' ? 4000 : 1200,
  });
  if (reservationResult.error) {
    const limited = reservationResult.error.code === 'P0001';
    return json(
      {
        error: limited
          ? 'You have reached the current AI usage limit. Try again later.'
          : 'AI service is not ready. Please try again later.',
      },
      limited ? 429 : 503,
      headers,
    );
  }
  const reservation = reservationResult.data as {
    status: string;
    result: unknown;
    request_id: string;
    existing: boolean;
  };
  if (reservation.status === 'completed' && reservation.result) return json(reservation.result, 200, headers);
  if (reservation.status === 'reserved' && reservation.existing) {
    return json({ error: 'This request is already being processed. Please wait a moment.' }, 409, headers);
  }
  if (reservation.status !== 'reserved')
    return json({ error: 'This request could not be retried. Send it again.' }, 409, headers);

  let promptTokens = 0;
  let completionTokens = 0;
  try {
    const geminiKey = Deno.env.get('GEMINI_API_KEY');
    if (!geminiKey) throw new Error('AI provider is not configured.');
    const isDraft = task === 'routine_draft';
    const userInput = isDraft
      ? `Create a practical plan for one day only: ${planDate} (weekday number ${planDay}, where Monday is 1 and Sunday is 7). Return 3 to 8 useful activities, never more than 12. Respect the user's commitments, open time, energy, and priorities. Do not invent personal facts. Description: ${question.trim()}`
      : `User request: ${question.trim()}\n\nRecent activity totals (counts only): ${JSON.stringify(safeContext)}`;
    const providerRequest = {
      method: 'POST',
      headers: { 'x-goog-api-key': geminiKey, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(45000),
      body: JSON.stringify({
        systemInstruction: {
          parts: [
            {
              text: isDraft
                ? 'Create an editable plan for the specified date only. Return only the structured data. Use the specified weekday number for every activity. Respect commitments, leave realistic gaps and rest, and do not invent personal facts.'
                : 'You are a supportive routine coach. Give a short, practical answer based on the user’s request and anonymous aggregate counts. Do not diagnose, give financial or medical advice, or claim certainty. Do not suggest actions that send messages or change external systems.',
            },
          ],
        },
        contents: [{ role: 'user', parts: [{ text: userInput }] }],
        generationConfig: {
          maxOutputTokens: isDraft ? 2800 : 600,
          thinkingConfig: { thinkingLevel: 'low' },
          ...(isDraft ? { responseMimeType: 'application/json', responseJsonSchema: routineSchema } : {}),
        },
      }),
    };
    let providerResponse: Response;
    for (let attempt = 0; ; attempt += 1) {
      providerResponse = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        providerRequest,
      );
      if (providerResponse.status !== 503 || attempt >= 2) break;
      await providerResponse.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, 700 * 2 ** attempt + Math.random() * 300));
    }
    if (!providerResponse.ok) {
      const upstreamError = await providerResponse.json().catch(() => null);
      const providerCode = typeof upstreamError?.error?.status === 'string' ? upstreamError.error.status : '';
      console.error(
        `Gemini API request failed with HTTP ${providerResponse.status}${providerCode ? ` (${providerCode})` : ''}.`,
      );
      if (providerResponse.status === 429)
        throw new AiResponseError(
          429,
          'Gemini usage is temporarily rate limited. Please wait and try again.',
        );
      if (providerResponse.status === 401 || providerResponse.status === 403) {
        throw new AiResponseError(
          503,
          'Gemini API access is not configured correctly. Check the server-side key and project access.',
        );
      }
      if (providerResponse.status === 400) {
        throw new AiResponseError(
          502,
          `Gemini rejected the request format (HTTP 400${providerCode ? `, ${providerCode}` : ''}).`,
        );
      }
      if (providerResponse.status === 503 || providerResponse.status === 504) {
        throw new AiResponseError(
          providerResponse.status,
          'Gemini is temporarily unavailable. Please try again shortly.',
        );
      }
      throw new AiResponseError(
        502,
        `Gemini request failed (HTTP ${providerResponse.status}${providerCode ? `, ${providerCode}` : ''}).`,
      );
    }
    const providerData = await providerResponse.json();
    promptTokens = Number(providerData.usageMetadata?.promptTokenCount) || 0;
    completionTokens =
      (Number(providerData.usageMetadata?.candidatesTokenCount) || 0) +
      (Number(providerData.usageMetadata?.thoughtsTokenCount) || 0);
    const candidate = providerData.candidates?.[0];
    if (!candidate || (candidate.finishReason && candidate.finishReason !== 'STOP'))
      throw new Error('AI response was incomplete.');
    const text = (candidate.content?.parts ?? [])
      .map((part: { text?: unknown }) => (typeof part.text === 'string' ? part.text : ''))
      .join('');
    if (!text) throw new Error('AI returned an empty response.');
    const result = isDraft
      ? { draft: validateDraft(JSON.parse(text), planDay!) }
      : { answer: text.slice(0, 6000) };
    const { error: finishError } = await admin.rpc('finish_ai_request', {
      p_user_id: userId,
      p_request_id: requestId,
      p_status: 'completed',
      p_prompt_tokens: promptTokens,
      p_completion_tokens: completionTokens,
      p_result: result,
      p_error_code: null,
    });
    if (finishError) throw new Error('AI result could not be saved. Please try once more.');
    return json(result, 200, headers);
  } catch (error) {
    await admin.rpc('finish_ai_request', {
      p_user_id: userId,
      p_request_id: requestId,
      p_status: 'failed',
      p_prompt_tokens: promptTokens,
      p_completion_tokens: completionTokens,
      p_result: null,
      p_error_code: 'provider_or_validation_error',
    });
    const message = error instanceof Error ? error.message : 'AI request failed.';
    const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
    const status =
      error instanceof AiResponseError
        ? error.status
        : message.includes('not configured')
          ? 503
          : timedOut
            ? 504
            : 502;
    return json(
      { error: timedOut ? 'Gemini took too long to respond. Please try again.' : message },
      status,
      headers,
    );
  }
});
