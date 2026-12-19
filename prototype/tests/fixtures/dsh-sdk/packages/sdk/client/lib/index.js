// Fixture DSH SDK checkout for the manager -> Worker -> DSH adapter -> budget
// plugin chain test. It implements the small DeepSeekHarness surface the
// adapter imports and mounts inserted patch plugins through their real apply().
// The runtime child process and model endpoint of a real DSH install are not
// part of this fixture; the plugin reads the real budget file the Worker writes.
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';

function plainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export class DeepSeekHarness {
    constructor(options) {
        if (!plainObject(options)) throw new Error('DeepSeekHarness options must be an object');
        if (typeof options.dshBin !== 'string' || !fs.existsSync(options.dshBin)) {
            throw new Error(`DeepSeekHarness dshBin does not exist: ${options.dshBin}`);
        }
        if (!Array.isArray(options.patches) || options.patches.length === 0) {
            throw new Error('DeepSeekHarness requires at least one runtime patch');
        }
        this.options = options;
        this.listeners = new Map();
        this.started = false;
        this.closed = false;
        this.runCount = 0;
        this.sessionId = null;
    }

    #context() {
        return {
            on: (event, listener) => {
                const list = this.listeners.get(event) ?? [];
                list.push(listener);
                this.listeners.set(event, list);
            },
        };
    }

    async #mountPlugins() {
        const ctx = this.#context();
        for (const patchPath of this.options.patches) {
            const rows = JSON.parse(fs.readFileSync(patchPath, 'utf8'));
            if (!Array.isArray(rows)) throw new Error(`runtime patch is not a list: ${patchPath}`);
            for (const row of rows) {
                for (const inserted of row?.insert ?? []) {
                    if (!inserted || typeof inserted.name !== 'string' || !inserted.name) {
                        throw new Error(`runtime patch insert row requires a plugin module: ${JSON.stringify(inserted)}`);
                    }
                    const module = await import(pathToFileURL(inserted.name).href);
                    if (typeof module.apply !== 'function') {
                        throw new Error(`plugin ${inserted.name} exports no apply()`);
                    }
                    module.apply(ctx, inserted.config ?? {});
                }
            }
        }
    }

    async start() {
        if (this.closed) throw new Error('DeepSeekHarness is closed');
        if (this.started) return;
        await this.#mountPlugins();
        this.started = true;
    }

    async #resolveRequest(payload) {
        const handlers = this.listeners.get('agent/request') ?? [];
        const base = {
            maxTokens: 1,
            model: this.options.model,
            provider: this.options.provider,
        };
        const dispatch = index => index >= handlers.length
            ? base
            : handlers[index](payload, () => dispatch(index + 1));
        return dispatch(0);
    }

    async run(prompt, {sessionId, onNotification} = {}) {
        if (this.closed) throw new Error('DeepSeekHarness is closed');
        await this.start();
        this.runCount += 1;
        this.sessionId = sessionId ?? `session-local-${this.runCount}`;
        const resolved = await this.#resolveRequest({prompt, sessionId: this.sessionId});
        const text = `maxTokens=${resolved.maxTokens};session=${this.sessionId};run=${this.runCount}`;
        const events = [];
        const emit = event => {
            events.push(event);
            onNotification?.({method: 'session.event', params: {sessionId: this.sessionId, event}});
        };
        emit({type: 'step/start', time: Date.now(), data: {turn: this.runCount, step: 1}});
        emit({
            type: 'assistant/message',
            time: Date.now(),
            data: {
                turn: this.runCount,
                step: 1,
                message: {
                    id: `msg-${this.runCount}`,
                    source: {provider: 'deepseek-official', model: this.options.model},
                    content: [{type: 'text', text}],
                },
                usage: {inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 3, totalTokens: 13},
            },
        });
        emit({type: 'turn/end', time: Date.now(), data: {reason: {kind: 'completed'}}});
        return {sessionId: this.sessionId, finalResponse: text, events, notifications: []};
    }

    async close() {
        this.closed = true;
    }
}

export default {DeepSeekHarness};
