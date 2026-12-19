// Legacy usage facade behind the deprecated prototype/usage.mjs entry point.
// Metrics live in metrics.mjs and limit evaluation lives in module.mjs; these
// wrappers keep the 0.1 call shape (task + directory, global configuration)
// working through 0.3.x. New callers use UsageModule directly.
import path from 'node:path';
import {PROTOTYPE_DIR, getConfig} from '../config/context.mjs';
import {UsageModule} from './module.mjs';

export {
    listSummaryOf,
    metricsForTask,
    usageViewFor,
} from './metrics.mjs';

function legacyModule() {
    const config = getConfig();
    return new UsageModule({
        configuration: {
            limits: config.usageLimits,
            providersDir: config.providersDir,
            pricingFile: path.join(PROTOTYPE_DIR, 'pricing.json'),
        },
    });
}

/** Legacy snapshot with limits composed by the module. Never throws. */
export function usageForTask(task, taskDir, options = {}) {
    return legacyModule().snapshot(task, taskDir, options);
}

/** Bounded list-level usage summary. Never throws. */
export function usageForList(task, taskDir) {
    return legacyModule().list(task, taskDir);
}

/** Default status summary: totals, cumulative limits, and per-round rows. Never throws. */
export function usageForStatus(task, taskDir) {
    return legacyModule().status(task, taskDir);
}

/** Full usage view payload. Never throws. */
export function usageForView(task, taskDir) {
    return legacyModule().view(task, taskDir);
}
