// One definition of what a Provider can accept and one place that computes
// every input for a round. Adapters declare their needs as capabilities; the
// manager, rework, settlement, and Worker read that declaration only through
// here instead of deriving budget, effort, files, or tools at each call site.
import {budgetFileFor, resolveRoundBudget} from '../tasks/budget.mjs';
import {DEFAULT_EFFORT, resolveRoundEffort} from '../tasks/effort.mjs';
import {conversationFileFor} from './conversation.mjs';

export const CAPABILITY_DEFAULTS = Object.freeze({
    effort: false,
    tools: false,
    sessionContinuity: false,
    budgetPatch: false,
});

const BOOLEAN_CAPABILITIES = ['effort', 'tools', 'budgetPatch'];
const SESSION_CONTINUITIES = [false, 'process', 'file'];

/** Validate and freeze one adapter capability declaration. */
export function normalizeCapabilities(declared, label = 'Provider') {
    if (!declared || typeof declared !== 'object' || Array.isArray(declared)) {
        throw new Error(`${label} capabilities must be an object`);
    }
    for (const key of Object.keys(declared)) {
        if (!(key in CAPABILITY_DEFAULTS)) {
            throw new Error(`${label} capabilities contain unknown field "${key}"`);
        }
    }
    const capabilities = {...CAPABILITY_DEFAULTS, ...declared};
    for (const key of BOOLEAN_CAPABILITIES) {
        if (typeof capabilities[key] !== 'boolean') {
            throw new Error(`${label} capability "${key}" must be a boolean`);
        }
    }
    if (!SESSION_CONTINUITIES.includes(capabilities.sessionContinuity)) {
        throw new Error(
            `${label} capability "sessionContinuity" must be false, "process", or "file"`);
    }
    return Object.freeze(capabilities);
}

/** The complete input of one round. Fields the provider does not declare are null. */
export class RoundSpec {
    constructor({prompt, maxTokens, effort, tools, budgetFile, conversationFile}) {
        if (typeof prompt !== 'string' || !prompt) throw new Error('round prompt is required');
        this.prompt = prompt;
        this.maxTokens = maxTokens;
        this.effort = effort ?? null;
        this.tools = tools ?? null;
        this.budgetFile = budgetFile ?? null;
        this.conversationFile = conversationFile ?? null;
        Object.freeze(this);
    }
}

export class RoundSpecBuilder {
    /**
     * @param options.capabilities - provider config -> normalized capabilities
     * @param options.maxTokens - manager-wide output budget default
     * @param options.defaultEffort - manager-wide reasoning effort default
     * @param options.tools - returns the tool list a round exposes
     */
    constructor({
        capabilities,
        maxTokens,
        defaultEffort = DEFAULT_EFFORT,
        tools = () => [],
    } = {}) {
        if (typeof capabilities !== 'function') throw new Error('capabilities dependency is required');
        if (typeof tools !== 'function') throw new Error('tools dependency must be a function');
        this.readCapabilities = capabilities;
        this.maxTokens = maxTokens;
        this.defaultEffort = defaultEffort;
        this.readTools = tools;
    }

    capabilitiesFor(provider) {
        return this.readCapabilities(provider);
    }

    resolveBudget({requested, inherited, fallback = this.maxTokens} = {}) {
        return resolveRoundBudget({requested, inherited, fallback});
    }

    /**
     * Effective effort for a provider: unsupported providers have none, an
     * explicit request is validated against the capability, and otherwise the
     * task's previous effort or the configured default wins.
     */
    resolveEffort(provider, {requested, inherited} = {}) {
        const capabilities = this.capabilitiesFor(provider);
        if (requested !== undefined && !capabilities.effort) {
            const error = new Error(
                `effort is not supported by provider "${provider?.name ?? 'unknown'}" (${provider?.type ?? 'unknown'})`);
            error.code = 'EFFORT_NOT_SUPPORTED';
            throw error;
        }
        if (!capabilities.effort) return null;
        return resolveRoundEffort({
            requested,
            inherited: inherited ?? undefined,
            fallback: this.defaultEffort,
        });
    }

    /** Complete inputs for one round of a persisted task record. */
    forTask(task, {prompt, taskDirectory} = {}) {
        if (!task || typeof task !== 'object') throw new Error('task record is required');
        if (typeof prompt !== 'string' || !prompt) throw new Error('round prompt is required');
        if (typeof taskDirectory !== 'string' || !taskDirectory) {
            throw new Error('task directory is required');
        }
        const capabilities = this.capabilitiesFor(task.provider);
        return new RoundSpec({
            prompt,
            maxTokens: resolveRoundBudget({inherited: task.maxTokens, fallback: this.maxTokens}),
            effort: this.resolveEffort(task.provider, {inherited: task.effort}),
            tools: capabilities.tools ? this.readTools() : null,
            budgetFile: capabilities.budgetPatch ? budgetFileFor(taskDirectory) : null,
            conversationFile: capabilities.sessionContinuity === 'file'
                ? conversationFileFor(taskDirectory)
                : null,
        });
    }
}
