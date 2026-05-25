import { trimTrailingSlash } from '../../util.js';

export class HeadlessProviderRequestError extends Error {
    constructor(message = 'LLM provider request failed') {
        super(message);
        this.name = 'HeadlessProviderRequestError';
    }
}

const DEFAULT_SETTINGS = {
    temperature: 0.9,
    top_p: 0.9,
    max_tokens: 512,
    stream: false,
};

/**
 * @param {unknown} provider
 * @returns {{ type: string, baseUrl: string, apiKey: string, model: string } | null}
 */
export function normalizeOpenAICompatibleProvider(provider) {
    if (!provider || typeof provider !== 'object') {
        return null;
    }

    const { type, baseUrl, apiKey, model } = provider;
    if (type !== 'openai-compatible') {
        return null;
    }

    if (typeof baseUrl !== 'string' || baseUrl.trim().length === 0) {
        return null;
    }

    if (typeof model !== 'string' || model.trim().length === 0) {
        return null;
    }

    const normalizedBaseUrl = trimTrailingSlash(baseUrl.trim());

    try {
        const parsed = new URL(normalizedBaseUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return null;
        }
    } catch {
        return null;
    }

    const key = typeof apiKey === 'string' ? apiKey : '';

    return {
        type: 'openai-compatible',
        baseUrl: normalizedBaseUrl,
        apiKey: key,
        model: model.trim(),
    };
}

/**
 * Build provider config from HEADLESS_PROVIDER_* environment variables.
 * @returns {{ type: string, baseUrl: string, apiKey: string, model: string } | null}
 */
export function getDefaultHeadlessProviderFromEnv() {
    const baseUrl = process.env.HEADLESS_PROVIDER_BASE_URL?.trim();
    const model = process.env.HEADLESS_PROVIDER_MODEL?.trim();

    if (!baseUrl || !model) {
        return null;
    }

    const type = process.env.HEADLESS_PROVIDER_TYPE?.trim() || 'openai-compatible';
    const apiKey = process.env.HEADLESS_PROVIDER_API_KEY ?? '';

    return normalizeOpenAICompatibleProvider({
        type,
        baseUrl,
        model,
        apiKey: typeof apiKey === 'string' ? apiKey : '',
    });
}

/**
 * Resolve provider from request body or environment defaults.
 * @param {unknown} requestProvider req.body.provider when present
 * @returns {{ type: string, baseUrl: string, apiKey: string, model: string } | null}
 */
export function resolveHeadlessProvider(requestProvider) {
    if (requestProvider != null && typeof requestProvider === 'object') {
        return normalizeOpenAICompatibleProvider(requestProvider);
    }

    return getDefaultHeadlessProviderFromEnv();
}

/**
 * Safe status of HEADLESS_PROVIDER_* env defaults (no network calls, no apiKey).
 * @returns {{ configured: boolean, provider: object | null, missing: string[] }}
 */
export function getHeadlessProviderStatusFromEnv() {
    const missing = [];
    const baseUrl = process.env.HEADLESS_PROVIDER_BASE_URL?.trim();
    const model = process.env.HEADLESS_PROVIDER_MODEL?.trim();

    if (!baseUrl) {
        missing.push('HEADLESS_PROVIDER_BASE_URL');
    }
    if (!model) {
        missing.push('HEADLESS_PROVIDER_MODEL');
    }

    const provider = getDefaultHeadlessProviderFromEnv();
    if (!provider) {
        return {
            configured: false,
            provider: null,
            missing,
        };
    }

    return {
        configured: true,
        provider: {
            type: provider.type,
            baseUrl: provider.baseUrl,
            model: provider.model,
            hasApiKey: provider.apiKey.length > 0,
        },
    };
}

/**
 * @param {unknown} settings
 * @returns {{ temperature: number, top_p: number, max_tokens: number, stream: false }}
 */
export function normalizeGenerationSettings(settings) {
    const input = settings && typeof settings === 'object' ? settings : {};

    return {
        temperature: normalizeNumber(input.temperature, DEFAULT_SETTINGS.temperature),
        top_p: normalizeNumber(input.top_p, DEFAULT_SETTINGS.top_p),
        max_tokens: normalizeInteger(input.max_tokens, DEFAULT_SETTINGS.max_tokens),
        stream: false,
    };
}

/**
 * @param {object} provider Normalized provider (includes apiKey)
 * @returns {object} Provider safe for API responses
 */
export function sanitizeProviderForResponse(provider) {
    return {
        type: provider.type,
        baseUrl: provider.baseUrl,
        model: provider.model,
    };
}

/**
 * @param {object} settings Normalized settings
 * @returns {object} Settings safe for API responses
 */
export function sanitizeSettingsForResponse(settings) {
    return {
        temperature: settings.temperature,
        top_p: settings.top_p,
        max_tokens: settings.max_tokens,
    };
}

/**
 * @param {{ provider: object, settings: object, messages: object[] }} params
 * @returns {Promise<{ role: string, content: string }>}
 */
export async function generateOpenAICompatibleChatCompletion({ provider, settings, messages }) {
    const apiUrl = `${provider.baseUrl}/chat/completions`;
    const headers = {
        'Content-Type': 'application/json',
    };

    if (provider.apiKey.length > 0) {
        headers.Authorization = `Bearer ${provider.apiKey}`;
    }

    const body = {
        model: provider.model,
        messages,
        temperature: settings.temperature,
        top_p: settings.top_p,
        max_tokens: settings.max_tokens,
        stream: false,
    };

    let response;
    try {
        response = await fetch(apiUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
        });
    } catch (err) {
        console.warn('Headless LLM fetch failed:', err?.message ?? err);
        throw new HeadlessProviderRequestError();
    }

    if (!response.ok) {
        console.warn('Headless LLM request failed:', response.status, response.statusText);
        throw new HeadlessProviderRequestError();
    }

    /** @type {any} */
    let data;
    try {
        data = await response.json();
    } catch (err) {
        console.warn('Headless LLM response parse failed:', err?.message ?? err);
        throw new HeadlessProviderRequestError();
    }

    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || content.length === 0) {
        console.warn('Headless LLM response missing assistant content');
        throw new HeadlessProviderRequestError();
    }

    return {
        role: 'assistant',
        content,
    };
}

/**
 * @param {ReadableStream<Uint8Array>} body
 * @returns {AsyncGenerator<string>}
 */
async function* readStreamLines(body) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }
            buffer += decoder.decode(value, { stream: true });

            let newlineIndex;
            while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, newlineIndex);
                buffer = buffer.slice(newlineIndex + 1);
                yield line;
            }
        }

        if (buffer.length > 0) {
            yield buffer;
        }
    } finally {
        reader.releaseLock();
    }
}

/**
 * @param {string} line
 * @returns {string | null} Parsed SSE data payload, or null to skip
 */
function parseOpenAIStreamDataLine(line) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) {
        return null;
    }

    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') {
        return null;
    }

    return payload;
}

/**
 * @param {string} payload
 * @returns {string | null} Content delta, if any
 */
function extractOpenAIStreamContentDelta(payload) {
    /** @type {any} */
    let json;
    try {
        json = JSON.parse(payload);
    } catch {
        throw new HeadlessProviderRequestError();
    }

    const delta = json?.choices?.[0]?.delta?.content;
    if (typeof delta === 'string' && delta.length > 0) {
        return delta;
    }

    return null;
}

/**
 * @param {{ provider: object, settings: object, messages: object[], onToken: (delta: string) => void | Promise<void>, signal?: AbortSignal }} params
 * @returns {Promise<{ role: string, content: string }>}
 */
export async function generateOpenAICompatibleChatCompletionStream({ provider, settings, messages, onToken, signal }) {
    const apiUrl = `${provider.baseUrl}/chat/completions`;
    const headers = {
        'Content-Type': 'application/json',
    };

    if (provider.apiKey.length > 0) {
        headers.Authorization = `Bearer ${provider.apiKey}`;
    }

    const body = {
        model: provider.model,
        messages,
        temperature: settings.temperature,
        top_p: settings.top_p,
        max_tokens: settings.max_tokens,
        stream: true,
    };

    let response;
    try {
        response = await fetch(apiUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal,
        });
    } catch (err) {
        if (signal?.aborted) {
            throw new HeadlessProviderRequestError();
        }
        console.warn('Headless LLM stream fetch failed:', err?.message ?? err);
        throw new HeadlessProviderRequestError();
    }

    if (!response.ok) {
        console.warn('Headless LLM stream request failed:', response.status, response.statusText);
        throw new HeadlessProviderRequestError();
    }

    if (!response.body) {
        throw new HeadlessProviderRequestError();
    }

    let accumulated = '';

    for await (const line of readStreamLines(response.body)) {
        if (signal?.aborted) {
            throw new HeadlessProviderRequestError();
        }

        const payload = parseOpenAIStreamDataLine(line);
        if (!payload) {
            continue;
        }

        const delta = extractOpenAIStreamContentDelta(payload);
        if (delta) {
            accumulated += delta;
            await onToken(delta);
        }
    }

    if (accumulated.length === 0) {
        console.warn('Headless LLM stream missing assistant content');
        throw new HeadlessProviderRequestError();
    }

    return {
        role: 'assistant',
        content: accumulated,
    };
}

/**
 * @param {unknown} value
 * @param {number} defaultValue
 * @returns {number}
 */
function normalizeNumber(value, defaultValue) {
    if (typeof value !== 'number' || Number.isNaN(value)) {
        return defaultValue;
    }
    return value;
}

/**
 * @param {unknown} value
 * @param {number} defaultValue
 * @returns {number}
 */
function normalizeInteger(value, defaultValue) {
    if (typeof value !== 'number' || Number.isNaN(value) || !Number.isFinite(value)) {
        return defaultValue;
    }
    return Math.max(1, Math.floor(value));
}
