// Provider adapter interface.
// Every provider type implements this class and registers in registry.mjs.
// New protocol adapters (e.g. anthropic-native, openai-responses) should
// subclass ProviderAdapter and register in registry.mjs.

/** Normalized provider event types consumed by the runtime and usage metrics. */
export const PROVIDER_EVENTS = Object.freeze({
    stepStart: 'provider/step-start',
    usage: 'provider/usage',
});

function tokenCount(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function optionalText(value) {
    return typeof value === 'string' && value ? value : null;
}

function optionalStep(value) {
    return Number.isSafeInteger(value) ? value : null;
}

/**
 * A provider starts one model request. Usage metrics pairs this marker with
 * the next usage event in the same round to derive request latency.
 */
export function stepStartEvent({time = Date.now(), turn = null, step = null} = {}) {
    return {
        type: PROVIDER_EVENTS.stepStart,
        time,
        data: {turn: optionalStep(turn), step: optionalStep(step)},
    };
}

/**
 * The normalized usage contract every adapter emits for one assistant response.
 * `usage` is null when the upstream response carried no token record; metrics
 * still records the response so missing usage stays visible.
 */
export function usageEvent({
    time = Date.now(),
    id = null,
    provider = null,
    model = null,
    turn = null,
    step = null,
    usage = null,
} = {}) {
    let normalized = null;
    if (usage && typeof usage === 'object' && !Array.isArray(usage)) {
        const inputTokens = tokenCount(usage.inputTokens);
        const cacheReadTokens = tokenCount(usage.cacheReadTokens);
        const cacheWriteTokens = tokenCount(usage.cacheWriteTokens);
        const outputTokens = tokenCount(usage.outputTokens);
        const reportedTotal = typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)
            ? usage.totalTokens
            : null;
        normalized = {
            inputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            outputTokens,
            totalTokens: reportedTotal ?? inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens,
        };
    }
    return {
        type: PROVIDER_EVENTS.usage,
        time,
        data: {
            id: typeof id === 'string' && id ? id : null,
            provider: optionalText(provider),
            model: optionalText(model),
            turn: optionalStep(turn),
            step: optionalStep(step),
            usage: normalized,
        },
    };
}

export class ProviderAdapter {
    /**
     * Declarative capabilities for one provider config. The manager reads these
     * instead of branching on a provider type name, and the round spec builder
     * supplies only the inputs the adapter declares.
     *
     * effort: reasoning effort is sent to the endpoint
     * tools: the round carries the tool list and the adapter may call onToolCall
     * sessionContinuity: how a rework round sees earlier rounds — false (it
     *   does not), 'process' (a session held by this Worker process), or
     *   'file' (the task's conversation file, which any Worker can read; the
     *   manager names it in the round spec)
     * budgetPatch: the task needs a runtime patch plus a per-round budget file
     */
    static capabilities() {
        return {effort: false, tools: false, sessionContinuity: false, budgetPatch: false};
    }

    /**
     * @param {object} config - Provider configuration from providers/*.json
     * @param {string} config.name - Unique provider name
     * @param {string} config.type - Provider type identifier
     */
    constructor(config) {
        if (!config || typeof config !== 'object') {
            throw new Error('Provider config must be an object');
        }
        if (!config.name || typeof config.name !== 'string') {
            throw new Error('Provider config requires a name');
        }
        this.config = config;
        this.name = config.name;
    }

    /** Capabilities of this instance, resolved from its config. */
    get capabilities() {
        return this.constructor.capabilities(this.config);
    }

    /**
     * Execute one round of conversation.
     * @param {object} params
     * @param {RoundSpec} params.round - complete inputs for this round:
     *   prompt, maxTokens, effort, tools, budgetFile, conversationFile. Fields
     *   whose capability is false are null.
     * @param {object} params.task - The task record the round belongs to
     * @param {string} params.roundId - The round being run
     * @param {AbortSignal} params.signal - Cancellation signal
     * @param {function} [params.onEvent] - Receives one normalized provider
     *   event (including PROVIDER_EVENTS usage events) per Provider activity.
     * @param {function} [params.onToolCall] - Executes one tool call when the
     *   adapter declares the tools capability
     * @param {function} [params.onStart] - Called once when a session starts
     * @returns {Promise<{text: string, finishReason: string}>}
     *   text: Final assistant response text
     *   finishReason: 'completed' | 'error' | 'max_tokens' | etc.
     */
    async run(params) {
        throw new Error('ProviderAdapter.run() must be implemented by subclass');
    }

    /**
     * Release any process, socket, or session this adapter owns. Called once
     * when the Worker closes; the default does nothing.
     */
    async close() {
        // Nothing to release.
    }

    /**
     * Validate that this provider is properly configured.
     * Called before first use. Should throw on invalid config.
     */
    validate() {
        // Default: no additional validation
    }
}

export default ProviderAdapter;
